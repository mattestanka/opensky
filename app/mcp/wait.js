// Zero-token reactive wait primitives for Mango Wayland.
// Uses Mango's persistent `watch` Unix socket streams for instant <1ms window
// wakeups (0% CPU), plus local OCR, AT-SPI and raw PPM pixel diff waits.
const net = require("node:net");
const { setTimeout: sleep } = require("node:timers/promises");
const { diffImages } = require("./diff");

function watchMangoStream(sockPath, command, onData, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || Error("Cancelled"));
    const client = net.createConnection(sockPath);
    let buf = "";
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      client.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => done(signal.reason || Error("Cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    client.setEncoding("utf8");
    client.on("connect", () => client.write(command + "\n"));
    client.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        try {
          const hit = onData(parsed);
          if (hit !== undefined) {
            done(null, hit);
            return;
          }
        } catch (e) {
          done(e);
          return;
        }
      }
    });
    client.on("error", (err) => done(err));
    client.on("end", () => done(Error("Mango watch stream closed.")));
  });
}

function windowMatches(c, { window_id, app_id, title, monitor, pid } = {}) {
  if (!c || typeof c !== "object" || !c.id) return false;
  if (window_id != null && c.id !== Number(window_id)) return false;
  if (pid != null && c.pid !== Number(pid)) return false;
  if (monitor && c.monitor !== monitor) return false;
  if (
    app_id &&
    !(c.appid || "").toLowerCase().includes(String(app_id).toLowerCase())
  )
    return false;
  if (
    title &&
    !(c.title || "").toLowerCase().includes(String(title).toLowerCase())
  )
    return false;
  return Boolean(
    window_id != null || pid != null || app_id || title || monitor,
  );
}

function createWaiter({
  env = process.env,
  driver,
  diff,
  findText,
  appState,
  summarizeWindow,
  resolveScope,
  delay = sleep,
  watch = watchMangoStream,
}) {
  async function waitForWindow(args, signal) {
    const t0 = performance.now();
    const condition = args.condition;
    const timeoutMs = Math.max(
      100,
      Math.min(60_000, Number(args.timeout_ms ?? 10_000)),
    );
    const knownIds = new Set(
      Array.isArray(args.exclude_ids) ? args.exclude_ids : [],
    );

    const evalClients = (clients) => {
      const list = Array.isArray(clients) ? clients : [];
      const matching = list.filter(
        (c) => !knownIds.has(c.id) && windowMatches(c, args),
      );
      if (condition === "window_open" || condition === "window_title")
        return matching[0] ? summarizeWindow(matching[0]) : undefined;
      if (condition === "window_close")
        return matching.length === 0 ? { closed: true } : undefined;
      if (condition === "window_focus") {
        const focused = matching.find((c) => c.is_focused);
        return focused ? summarizeWindow(focused) : undefined;
      }
      return undefined;
    };

    // Fast immediate check (~0.2ms) before opening a watch stream.
    if (condition === "window_focus") {
      const focused = await driver.focusedWindow(signal);
      if (
        focused &&
        !knownIds.has(focused.id) &&
        windowMatches(focused, args)
      ) {
        return {
          matched: true,
          already_met: true,
          condition,
          window: summarizeWindow(focused),
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }
    } else {
      const current = await driver.windows(signal);
      const immediate = evalClients(current);
      if (immediate !== undefined) {
        return {
          matched: true,
          already_met: true,
          condition,
          ...(condition === "window_close" ? immediate : { window: immediate }),
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }
    }

    const controller = new AbortController();
    const onOuter = () => controller.abort();
    signal?.addEventListener("abort", onOuter, { once: true });
    const timer = setTimeout(
      () => controller.abort(Error("Timed out")),
      timeoutMs,
    );

    try {
      const sock = env.MANGO_INSTANCE_SIGNATURE;
      if (sock) {
        const cmd =
          condition === "window_focus"
            ? "watch focusing-client"
            : "watch all-clients";
        const result = await watch(
          sock,
          cmd,
          (payload) => {
            if (condition === "window_focus") {
              if (
                payload &&
                !knownIds.has(payload.id) &&
                windowMatches(payload, args)
              )
                return summarizeWindow(payload);
              return undefined;
            }
            return evalClients(payload?.clients);
          },
          controller.signal,
        );
        return {
          matched: true,
          already_met: false,
          reactive_stream: true,
          condition,
          ...(condition === "window_close" ? result : { window: result }),
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }
      // Fallback polling if socket path isn't directly available.
      const interval = Math.max(50, Number(args.interval_ms ?? 150));
      while (!controller.signal.aborted) {
        await delay(interval, undefined, { signal: controller.signal });
        const list = await driver.windows(controller.signal);
        const hit = evalClients(list);
        if (hit !== undefined) {
          return {
            matched: true,
            already_met: false,
            condition,
            ...(condition === "window_close" ? hit : { window: hit }),
            elapsed_ms: +(performance.now() - t0).toFixed(1),
          };
        }
      }
    } catch (err) {
      if (signal?.aborted) throw Error("Cancelled");
      return {
        matched: false,
        timed_out: true,
        condition,
        elapsed_ms: +(performance.now() - t0).toFixed(1),
        error: err.message,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuter);
    }
  }

  async function waitForText(args, signal) {
    if (!args.query) throw Error("text/text_gone wait requires query.");
    const gone = args.condition === "text_gone";
    const t0 = performance.now();
    const timeoutMs = Math.max(
      200,
      Math.min(60_000, Number(args.timeout_ms ?? 10_000)),
    );
    const intervalMs = Math.max(100, Number(args.interval_ms ?? 300));
    const deadline = Date.now() + timeoutMs;
    let checks = 0;
    while (true) {
      signal?.throwIfAborted();
      checks++;
      const res = await findText(args, signal);
      const ok = gone ? res.matches.length === 0 : res.matches.length > 0;
      if (ok) {
        return {
          matched: true,
          condition: args.condition,
          query: args.query,
          matches: res.matches,
          checks,
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }
      if (Date.now() >= deadline) {
        return {
          matched: false,
          timed_out: true,
          condition: args.condition,
          query: args.query,
          checks,
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }
      await delay(Math.min(intervalMs, Math.max(10, deadline - Date.now())));
    }
  }

  async function waitForElement(args, signal) {
    const gone = args.condition === "element_gone";
    const t0 = performance.now();
    const timeoutMs = Math.max(
      200,
      Math.min(60_000, Number(args.timeout_ms ?? 10_000)),
    );
    const intervalMs = Math.max(80, Number(args.interval_ms ?? 200));
    const deadline = Date.now() + timeoutMs;
    let checks = 0;
    while (true) {
      signal?.throwIfAborted();
      checks++;
      const snap = await appState(args, signal);
      const elements = Array.isArray(snap?.elements) ? snap.elements : [];
      const matches = elements.filter((el) => {
        if (
          args.role &&
          el.role.toLowerCase() !== String(args.role).toLowerCase()
        )
          return false;
        if (args.name) {
          const want = String(args.name).toLowerCase();
          const got = (el.name || "").toLowerCase();
          if (args.exact ? got !== want : !got.includes(want)) return false;
        }
        if (
          args.state &&
          !(el.states || []).includes(String(args.state).toLowerCase())
        )
          return false;
        return true;
      });
      const ok = gone ? matches.length === 0 : matches.length > 0;
      if (ok) {
        return {
          matched: true,
          condition: args.condition,
          snapshot_id: snap?.snapshot_id || null,
          matches: matches.slice(0, 10),
          checks,
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }
      if (Date.now() >= deadline) {
        return {
          matched: false,
          timed_out: true,
          condition: args.condition,
          checks,
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }
      await delay(Math.min(intervalMs, Math.max(10, deadline - Date.now())));
    }
  }

  async function waitForScreen(args, signal) {
    const t0 = performance.now();
    const settledMode = args.condition === "screen_settled";
    const timeoutMs = Math.max(
      200,
      Math.min(60_000, Number(args.timeout_ms ?? 10_000)),
    );
    const intervalMs = Math.max(60, Number(args.interval_ms ?? 150));
    const stableMs = Math.max(100, Number(args.stable_ms ?? 400));
    const threshold = Number(
      args.threshold_percent ?? (settledMode ? 0.2 : 0.5),
    );
    const scope = await resolveScope(args, signal);
    const scale = Number(args.scale ?? 0.5);
    const deadline = Date.now() + timeoutMs;

    let prev = await diff.capture({ ...scope, scale }, signal);
    let stableSince = Date.now();
    let checks = 1;

    while (true) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) {
        return {
          matched: false,
          timed_out: true,
          condition: args.condition,
          checks,
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }
      await delay(Math.min(intervalMs, Math.max(10, deadline - Date.now())));
      signal?.throwIfAborted();
      const next = await diff.capture({ ...scope, scale }, signal);
      checks++;
      const d = diffImages(prev.image, next.image, {
        originX: prev.originX,
        originY: prev.originY,
        scale: prev.scale,
      });
      if (!settledMode) {
        if (d.changed_percent >= threshold) {
          return {
            matched: true,
            condition: args.condition,
            changed_percent: d.changed_percent,
            changed_bounds: d.changed_bounds,
            checks,
            elapsed_ms: +(performance.now() - t0).toFixed(1),
          };
        }
      } else {
        if (d.changed_percent < threshold) {
          if (Date.now() - stableSince >= stableMs) {
            return {
              matched: true,
              condition: args.condition,
              stable_ms: Date.now() - stableSince,
              last_diff_percent: d.changed_percent,
              checks,
              elapsed_ms: +(performance.now() - t0).toFixed(1),
            };
          }
        } else {
          stableSince = Date.now();
        }
        prev = next;
      }
    }
  }

  async function waitFor(args = {}, signal) {
    const cond = args.condition;
    if (
      ["window_open", "window_close", "window_focus", "window_title"].includes(
        cond,
      )
    )
      return waitForWindow(args, signal);
    if (["text", "text_gone"].includes(cond)) return waitForText(args, signal);
    if (["element", "element_gone"].includes(cond))
      return waitForElement(args, signal);
    if (["screen_changed", "screen_settled"].includes(cond))
      return waitForScreen(args, signal);
    throw Error("Unsupported desktop_wait_for condition: " + cond);
  }

  return { waitFor, waitForWindow };
}

module.exports = { createWaiter, watchMangoStream, windowMatches };
