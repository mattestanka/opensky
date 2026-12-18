// Unified Mango-native Raw Computer Use engine + warm persistent AI-to-AI Opensky worker.
const { execFile, spawn } = require("node:child_process");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const { linux } = require("../linux");
const { createScreen, fit } = require("../headless/capture");
const { createRunner, supported } = require("../headless/runner");
const { selectProvider } = require("../headless/cli");
const { LocalCommands } = require("../commands");
const { cost } = require("../controls/cost");
const { watchMovement } = require("../input-guard");
const { takeProviderEnvironment } = require("../providers");
const { LocalOcr } = require("./ocr");
const { MangoAtspi } = require("./atspi");
const { VisualDiff, diffImages } = require("./diff");
const { createWaiter } = require("./wait");
const { WorkerPool } = require("./worker");
const { HudBridge } = require("./hud");

const RISKY_EFFECTS = new Set([
  "pay",
  "delete",
  "run",
  "send",
  "move",
  "agree",
]);

function readConfiguredChatgptModel(env = process.env) {
  try {
    const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    const raw = fsSync.readFileSync(
      path.join(base, "Opensky", "preferences.json"),
      "utf8",
    );
    const model = JSON.parse(raw)?.models?.chatgpt;
    return typeof model === "string" && model.trim() ? model.trim() : undefined;
  } catch {
    return undefined;
  }
}

function runCmd(
  file,
  args,
  { stdin, timeout = 15_000, maxBuffer = 64 * 1024 * 1024, signal } = {},
  exec = execFile,
) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = exec(
      file,
      args,
      {
        encoding: "buffer",
        timeout,
        maxBuffer,
        signal,
      },
      (error, out) => {
        if (!error) return resolve(out);
        if (signal?.aborted) return reject(Error("Cancelled"));
        reject(
          Error(
            error.code === "ENOENT"
              ? `Install ${file} to use this tool.`
              : `${file} failed. Check your Wayland session.`,
          ),
        );
      },
    );
    if (file === "wl-copy") child.stderr?.destroy();
    child.stdin?.on("error", () => {});
    if (stdin !== undefined) child.stdin?.end(stdin);
    else child.stdin?.end();
  });
}

function summarizeWindow(c) {
  return {
    id: c.id,
    pid: c.pid,
    appid: c.appid || "",
    title: c.title || "",
    monitor: c.monitor || "",
    tags: c.tags || [],
    x: Math.round(c.x),
    y: Math.round(c.y),
    width: Math.round(c.width),
    height: Math.round(c.height),
    is_focused: Boolean(c.is_focused),
    is_visible: Boolean(c.is_visible),
    is_floating: Boolean(c.is_floating),
    is_fullscreen: Boolean(c.is_fullscreen),
    is_minimized: Boolean(c.is_minimized),
    is_xwayland: Boolean(c.is_xwayland),
  };
}

function matchWindow(clients, { window_id, app_id, title } = {}) {
  if (window_id != null) {
    const exact = clients.find((c) => c.id === Number(window_id));
    if (!exact) throw Error(`No Mango window with id ${window_id}.`);
    return exact;
  }
  const matches = clients.filter((c) => {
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
    return Boolean(app_id || title);
  });
  if (!matches.length)
    throw Error("No Mango window matched the given app_id/title selector.");
  return (
    matches.find((c) => c.is_focused) ||
    matches.find((c) => c.is_visible && !c.is_minimized) ||
    matches[0]
  );
}

function clampRegion(r, bounds) {
  const x = Math.max(bounds.x, Math.round(r.x));
  const y = Math.max(bounds.y, Math.round(r.y));
  const right = Math.min(bounds.x + bounds.width, Math.round(r.x + r.width));
  const bottom = Math.min(bounds.y + bounds.height, Math.round(r.y + r.height));
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

function toGrid(point, bounds) {
  return {
    x: Math.max(
      0,
      Math.min(1000, Math.round(((point.x - bounds.x) * 1000) / bounds.width)),
    ),
    y: Math.max(
      0,
      Math.min(1000, Math.round(((point.y - bounds.y) * 1000) / bounds.height)),
    ),
  };
}

function createDesktopTools({
  env = process.env,
  driver = linux(env),
  screen = createScreen({ platform: process.platform, env }),
  ocr = new LocalOcr(),
  atspi = new MangoAtspi({ env }),
  diff = new VisualDiff(),
  pool = new WorkerPool(),
  hud,
  exec = execFile,
  spawnProcess = spawn,
  delay = sleep,
  select = selectProvider,
  watch,
} = {}) {
  const shortcuts = new LocalCommands();
  const activeJobs = new Set();
  const bridge =
    hud === null
      ? null
      : (hud ??
        new HudBridge({
          env,
          onStop(reason) {
            for (const job of activeJobs) job.abort(Error(reason));
          },
        }));

  function withJobSignal(outerSignal) {
    const controller = new AbortController();
    const onOuter = () =>
      controller.abort(outerSignal.reason || Error("Cancelled"));
    outerSignal?.addEventListener("abort", onOuter, { once: true });
    activeJobs.add(controller);
    return {
      signal: controller.signal,
      release() {
        activeJobs.delete(controller);
        outerSignal?.removeEventListener("abort", onOuter);
      },
    };
  }

  async function resolveWindow(selector, signal) {
    const clients = await driver.windows(signal);
    return matchWindow(clients, selector);
  }

  async function resolveScope(args = {}, signal) {
    if (args.zoom || args.region) {
      const r = args.zoom || args.region;
      const region = {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.max(1, Math.round(r.width)),
        height: Math.max(1, Math.round(r.height)),
      };
      return {
        region,
        monitor: null,
        originX: region.x,
        originY: region.y,
        bounds: region,
      };
    }
    if (args.window_id != null || args.app_id || args.title) {
      const win = await resolveWindow(args, signal);
      const mons = await driver.monitors(signal);
      const mon =
        mons.find((m) => m.name === win.monitor) ||
        mons.find((m) => m.active) ||
        mons[0];
      const region = clampRegion(win, mon);
      return {
        region,
        monitor: null,
        originX: region.x,
        originY: region.y,
        bounds: region,
        window: win,
      };
    }
    const mons = await driver.monitors(signal);
    const mon =
      (args.monitor && mons.find((m) => m.name === args.monitor)) ||
      mons.find((m) => m.active) ||
      mons[0];
    if (!mon) throw Error("No active Mango monitor found.");
    const bounds = { x: mon.x, y: mon.y, width: mon.width, height: mon.height };
    return {
      region: null,
      monitor: mon.name,
      originX: mon.x,
      originY: mon.y,
      bounds,
    };
  }

  async function ensureFocus(selector, autoFocus, signal) {
    if (
      !selector ||
      (selector.window_id == null && !selector.app_id && !selector.title)
    )
      return driver.mango ? await driver.focusedWindow(signal) : null;
    const target = await resolveWindow(selector, signal);
    const focused = await driver.focusedWindow(signal);
    if (focused?.id === target.id) return focused;
    if (!autoFocus)
      throw Error(
        `Target window "${target.appid || target.title}" (id=${target.id}) is not focused. Pass auto_focus: true or focus it first.`,
      );
    await driver.windowAction("focus", target.id, [], signal);
    await delay(40);
    const after = await driver.focusedWindow(signal);
    if (after?.id !== target.id)
      throw Error(
        `Could not verify focus on window "${target.appid || target.title}" (id=${target.id}).`,
      );
    return after;
  }

  async function desktopWindows(args = {}, signal) {
    const [clients, monitors, focused, cursor] = await Promise.all([
      driver.windows(signal),
      driver.monitors(signal),
      driver.focusedWindow(signal),
      driver.cursor(signal),
    ]);
    let list = clients.map(summarizeWindow);
    if (args.visible_only)
      list = list.filter((c) => c.is_visible && !c.is_minimized);
    if (args.monitor) list = list.filter((c) => c.monitor === args.monitor);
    if (args.app_id)
      list = list.filter((c) =>
        c.appid.toLowerCase().includes(String(args.app_id).toLowerCase()),
      );
    if (args.title)
      list = list.filter((c) =>
        c.title.toLowerCase().includes(String(args.title).toLowerCase()),
      );
    return {
      monitors,
      active_monitor:
        monitors.find((m) => m.active)?.name || monitors[0]?.name || null,
      cursor: { x: Math.round(cursor.x), y: Math.round(cursor.y) },
      focused_window: focused ? summarizeWindow(focused) : null,
      windows: list,
    };
  }

  async function desktopWindowAction(args = {}, signal) {
    const { action } = args;
    if (!action) throw Error("action is required.");
    if (action === "focus_last") {
      await driver.windowAction("focus_last", null, [], signal);
      await delay(30);
      const focused = await driver.focusedWindow(signal);
      return {
        ok: true,
        action,
        focused_window: focused ? summarizeWindow(focused) : null,
      };
    }
    const target =
      args.window_id != null || args.app_id || args.title
        ? await resolveWindow(args, signal)
        : await driver.focusedWindow(signal);
    if (!target) throw Error("No target Mango window found.");
    if (action === "move") {
      const dx =
        args.dx != null
          ? Math.round(args.dx)
          : args.x != null
            ? Math.round(args.x - target.x)
            : null;
      const dy =
        args.dy != null
          ? Math.round(args.dy)
          : args.y != null
            ? Math.round(args.y - target.y)
            : null;
      if (dx == null || dy == null)
        throw Error("move requires (dx, dy) or (x, y).");
      await driver.windowAction("move", target.id, [dx, dy], signal);
    } else if (action === "resize") {
      const dw =
        args.dw != null
          ? Math.round(args.dw)
          : args.width != null
            ? Math.round(args.width - target.width)
            : null;
      const dh =
        args.dh != null
          ? Math.round(args.dh)
          : args.height != null
            ? Math.round(args.height - target.height)
            : null;
      if (dw == null || dh == null)
        throw Error("resize requires (dw, dh) or (width, height).");
      await driver.windowAction("resize", target.id, [dw, dh], signal);
    } else {
      await driver.windowAction(action, target.id, [], signal);
    }
    await delay(30);
    const updated =
      action === "close"
        ? null
        : (await driver.windows(signal)).find((c) => c.id === target.id) ||
          null;
    return {
      ok: true,
      action,
      window: updated
        ? summarizeWindow(updated)
        : { id: target.id, closed: action === "close" },
    };
  }

  async function desktopAppState(args = {}, signal) {
    let windowId = args.window_id ?? null;
    if (windowId == null && (args.app_id || args.title)) {
      const win = await resolveWindow(args, signal);
      windowId = win.id;
    }
    return atspi.snapshot(
      {
        windowId,
        interactiveOnly: args.interactive_only !== false,
        maxNodes: args.max_nodes ?? 250,
        maxDepth: args.max_depth ?? 32,
      },
      signal,
    );
  }

  async function desktopFindText(args = {}, signal) {
    const scope = await resolveScope(args, signal);
    const maxDim = Math.max(scope.bounds.width, scope.bounds.height);
    const scale =
      args.scale ?? (maxDim > 1920 ? Math.min(1, 1600 / maxDim) : 1);
    if (args.query) {
      const res = await ocr.findText(
        {
          query: args.query,
          monitor: scope.monitor,
          region: scope.region,
          originX: scope.originX,
          originY: scope.originY,
          scale,
          caseSensitive: Boolean(args.case_sensitive),
          exact: Boolean(args.exact),
          maxMatches: args.max_matches ?? 20,
        },
        signal,
      );
      return { ...res, bounds: scope.bounds };
    }
    const scanned = await ocr.scan(
      {
        monitor: scope.monitor,
        region: scope.region,
        originX: scope.originX,
        originY: scope.originY,
        scale,
      },
      signal,
    );
    return {
      bounds: scope.bounds,
      total_lines: scanned.boxes.length,
      lines: scanned.boxes.slice(0, args.max_lines ?? 120),
    };
  }

  async function buildGroundingMap(mode, args, bounds, signal) {
    const targets = [];
    const wantAtspi = mode === "atspi" || mode === "both" || mode === true;
    const wantOcr = mode === "ocr" || mode === "both";
    let snapshotId = null;
    if (wantAtspi) {
      try {
        const snap = await desktopAppState(
          {
            window_id: args.window_id,
            app_id: args.app_id,
            title: args.title,
            interactive_only: true,
            max_nodes: 80,
          },
          signal,
        );
        if (snap?.atspi_available && snap.elements?.length) {
          snapshotId = snap.snapshot_id;
          for (const el of snap.elements) {
            targets.push({
              source: "atspi",
              element_index: el.index,
              role: el.role,
              text: el.name,
              x: el.bounds.x,
              y: el.bounds.y,
              width: el.bounds.width,
              height: el.bounds.height,
              center_x: el.center_x,
              center_y: el.center_y,
              editable: el.editable,
            });
          }
        }
      } catch {}
    }
    if (wantOcr || (wantAtspi && targets.length === 0 && mode !== "atspi")) {
      try {
        const scanned = await desktopFindText(
          {
            window_id: args.window_id,
            app_id: args.app_id,
            title: args.title,
            monitor: args.monitor,
            region: args.zoom || args.region,
            max_lines: 60,
          },
          signal,
        );
        for (const box of scanned.lines || []) {
          targets.push({
            source: "ocr",
            text: box.text,
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
            center_x: box.center_x,
            center_y: box.center_y,
            confidence: box.confidence,
          });
        }
      } catch {}
    }
    return {
      ...(snapshotId ? { snapshot_id: snapshotId } : {}),
      bounds,
      count: targets.length,
      targets,
    };
  }

  async function desktopScreenshot(args = {}, signal) {
    const isZoom = Boolean(args.zoom);
    const target = isZoom
      ? "region"
      : args.target ||
        (args.window_id != null || args.app_id || args.title
          ? "window"
          : args.region
            ? "region"
            : args.monitor
              ? "monitor"
              : "active_monitor");
    const format = args.format === "png" ? "png" : "jpeg";
    const quality = Math.max(20, Math.min(100, Number(args.quality ?? 78)));
    // Native 1:1 DPI magnification for zoom crops unless overridden.
    const maxDim = isZoom
      ? Math.max(320, Math.min(4096, Number(args.max_dimension ?? 4096)))
      : Math.max(320, Math.min(4096, Number(args.max_dimension ?? 1440)));
    const grimArgs = [];
    let bounds;
    let label = isZoom ? "zoom" : target;

    if (target === "window") {
      const win =
        args.window_id != null || args.app_id || args.title
          ? await resolveWindow(args, signal)
          : await driver.focusedWindow(signal);
      if (!win) throw Error("No focused or matching Mango window to capture.");
      const mons = await driver.monitors(signal);
      const mon =
        mons.find((m) => m.name === win.monitor) ||
        mons.find((m) => m.active) ||
        mons[0];
      bounds = clampRegion(win, mon);
      grimArgs.push(
        "-g",
        `${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`,
      );
      label = `window:${win.id}:${win.appid || win.title}`;
    } else if (target === "region") {
      const r = args.zoom || args.region;
      if (!r)
        throw Error("region/zoom target requires { x, y, width, height }.");
      bounds = {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.max(1, Math.round(r.width)),
        height: Math.max(1, Math.round(r.height)),
      };
      grimArgs.push(
        "-g",
        `${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`,
      );
    } else if (target === "all") {
      const mons = await driver.monitors(signal);
      const minX = Math.min(...mons.map((m) => m.x));
      const minY = Math.min(...mons.map((m) => m.y));
      const maxX = Math.max(...mons.map((m) => m.x + m.width));
      const maxY = Math.max(...mons.map((m) => m.y + m.height));
      bounds = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
    } else {
      const mons = await driver.monitors(signal);
      const mon =
        (args.monitor && mons.find((m) => m.name === args.monitor)) ||
        mons.find((m) => m.active) ||
        mons[0];
      if (!mon) throw Error("No active Mango monitor found.");
      bounds = { x: mon.x, y: mon.y, width: mon.width, height: mon.height };
      grimArgs.push("-o", mon.name);
      label = mon.name;
    }

    const scale = isZoom
      ? 1
      : Math.min(1, maxDim / Math.max(bounds.width, bounds.height));
    if (scale < 1) grimArgs.push("-s", String(scale));
    if (format === "png") grimArgs.push("-t", "png", "-l", "1", "-");
    else grimArgs.push("-t", "jpeg", "-q", String(quality), "-");

    const t0 = performance.now();
    const buf = await runCmd("grim", grimArgs, { signal }, exec);
    const ms = +(performance.now() - t0).toFixed(1);
    const imageSize = fit(bounds.width, bounds.height);
    const mimeType = format === "png" ? "image/png" : "image/jpeg";
    const meta = {
      target: label,
      bounds,
      image_width: Math.max(1, Math.round(bounds.width * scale)),
      image_height: Math.max(1, Math.round(bounds.height * scale)),
      scale,
      coordinate_space: "global_logical_pixels",
      mime_type: mimeType,
      bytes: buf.length,
      capture_ms: ms,
      recommended_width: imageSize.width,
    };
    if (args.include_targets) {
      meta.grounding = await buildGroundingMap(
        args.include_targets,
        args,
        bounds,
        signal,
      );
    }
    if (args.save_path) {
      const outPath = path.resolve(String(args.save_path));
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, buf);
      return { ...meta, saved_path: outPath };
    }
    return {
      ...meta,
      _image: { data: buf.toString("base64"), mimeType },
    };
  }

  async function desktopDiff(args = {}, signal) {
    const action = args.action || "snapshot";
    if (action === "snapshot") {
      const scope = await resolveScope(args, signal);
      const res = await diff.snapshot(
        {
          ...scope,
          scale: Number(args.scale ?? 0.5),
          baselineId: args.baseline_id,
        },
        signal,
      );
      return { ...res, bounds: scope.bounds };
    }
    if (action === "compare") {
      return diff.compare(
        {
          baselineId: args.baseline_id,
          thresholdPercent: Number(args.threshold_percent ?? 0.2),
          channelTolerance: Number(args.channel_tolerance ?? 12),
        },
        signal,
      );
    }
    throw Error("desktop_diff action must be 'snapshot' or 'compare'.");
  }

  async function desktopClipboard(args = {}, signal) {
    const action = args.action;
    if (!action)
      throw Error("action is required (read, write, list_types, paste_text).");
    if (action === "list_types") {
      const out = await runCmd("wl-paste", ["--list-types"], { signal }, exec);
      return {
        types: out
          .toString("utf8")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      };
    }
    if (action === "read") {
      const mime = args.mime_type || "text/plain;charset=utf-8";
      const out = await runCmd(
        "wl-paste",
        ["--no-newline", "--type", mime],
        { signal },
        exec,
      );
      if (mime.startsWith("image/")) {
        return {
          mime_type: mime,
          bytes: out.length,
          _image: { data: out.toString("base64"), mimeType: mime },
        };
      }
      const text = out.toString("utf8");
      return { mime_type: mime, length: text.length, text };
    }
    if (action === "write") {
      if (typeof args.text !== "string") throw Error("write requires text.");
      const mime = args.mime_type || "text/plain;charset=utf-8";
      await runCmd(
        "wl-copy",
        ["--type", mime],
        { stdin: Buffer.from(args.text, "utf8"), signal },
        exec,
      );
      return { ok: true, action, mime_type: mime, length: args.text.length };
    }
    if (action === "paste_text") {
      if (typeof args.text !== "string" || !args.text)
        throw Error("paste_text requires non-empty text.");
      if (args.window_id != null || args.app_id || args.title)
        await ensureFocus(args, Boolean(args.auto_focus), signal);
      let previous = null;
      try {
        previous = (
          await runCmd(
            "wl-paste",
            ["--no-newline", "--type", "text/plain;charset=utf-8"],
            { signal },
            exec,
          )
        ).toString("utf8");
      } catch {}
      await runCmd(
        "wl-copy",
        ["--type", "text/plain;charset=utf-8"],
        { stdin: Buffer.from(args.text, "utf8"), signal },
        exec,
      );
      await delay(30);
      const focused = driver.mango ? await driver.focusedWindow(signal) : null;
      const isTerminal =
        args.terminal ??
        /ghostty|kitty|alacritty|wezterm|foot|konsole|terminal/i.test(
          focused?.appid || "",
        );
      await driver.press(isTerminal ? "primary+shift+v" : "primary+v", signal);
      await delay(Number(args.restore_delay_ms ?? 90));
      let restored = false;
      if (args.restore !== false && previous !== null) {
        try {
          const current = (
            await runCmd(
              "wl-paste",
              ["--no-newline", "--type", "text/plain;charset=utf-8"],
              { signal },
              exec,
            )
          ).toString("utf8");
          if (current === args.text) {
            await runCmd(
              "wl-copy",
              ["--type", "text/plain;charset=utf-8"],
              { stdin: Buffer.from(previous, "utf8"), signal },
              exec,
            );
            restored = true;
          }
        } catch {}
      }
      return {
        ok: true,
        action,
        length: args.text.length,
        shortcut: isTerminal ? "primary+shift+v" : "primary+v",
        clipboard_restored: restored,
      };
    }
    throw Error("Unsupported desktop_clipboard action: " + action);
  }

  const waiter = createWaiter({
    env,
    driver,
    diff,
    findText: desktopFindText,
    appState: desktopAppState,
    summarizeWindow,
    resolveScope,
    delay,
    watch,
  });

  async function desktopWaitFor(args = {}, outerSignal) {
    const job = withJobSignal(outerSignal);
    try {
      return await waiter.waitFor(args, job.signal);
    } finally {
      job.release();
    }
  }

  async function desktopLaunch(args = {}, outerSignal) {
    const command = String(args.command || "").trim();
    if (!command) throw Error("command is required.");
    const cmdArgs = Array.isArray(args.args) ? args.args.map(String) : [];
    const job = withJobSignal(outerSignal);
    try {
      const existingIds = driver.mango
        ? (await driver.windows(job.signal)).map((c) => c.id)
        : [];
      const childEnv = { ...env };
      takeProviderEnvironment(childEnv);
      const pid = await new Promise((resolve, reject) => {
        const child = spawnProcess(command, cmdArgs, {
          env: childEnv,
          cwd: args.cwd || undefined,
          stdio: "ignore",
          detached: true,
        });
        child.once("error", (err) =>
          reject(
            Error(
              err.code === "ENOENT"
                ? `Could not launch "${command}": command not found.`
                : `Could not launch "${command}": ${err.message}`,
            ),
          ),
        );
        child.once("spawn", () => {
          const p = child.pid;
          child.unref();
          resolve(p);
        });
      });
      if (args.wait === false || !driver.mango) {
        return { ok: true, command, pid };
      }
      const waitRes = await waiter.waitForWindow(
        {
          condition: "window_open",
          exclude_ids: existingIds,
          app_id: args.wait_app_id,
          title: args.wait_title,
          pid: !args.wait_app_id && !args.wait_title ? pid : undefined,
          timeout_ms: Number(args.timeout_ms ?? 8000),
        },
        job.signal,
      );
      return {
        ok: true,
        command,
        pid,
        window_opened: Boolean(waitRes.matched),
        ...(waitRes.window ? { window: waitRes.window } : {}),
        elapsed_ms: waitRes.elapsed_ms,
      };
    } finally {
      job.release();
    }
  }

  async function resolvePoint(step, signal) {
    if (Number.isFinite(step.x) && Number.isFinite(step.y))
      return {
        x: Math.round(step.x),
        y: Math.round(step.y),
        source: "coordinates",
      };
    if (step.element_index != null || step.selector) {
      const { element } = atspi.resolveElement({
        snapshotId: step.snapshot_id,
        elementIndex: step.element_index,
        selector: step.selector,
      });
      return {
        x: element.center_x,
        y: element.center_y,
        source: "atspi",
        element,
      };
    }
    if (step.text) {
      const found = await desktopFindText(
        {
          query: step.text,
          window_id: step.window_id,
          app_id: step.app_id,
          title: step.title,
          exact: Boolean(step.exact),
          case_sensitive: Boolean(step.case_sensitive),
        },
        signal,
      );
      if (!found.matches.length)
        throw Error(`Local OCR could not find text "${step.text}".`);
      const pick =
        step.match_index != null
          ? found.matches[Number(step.match_index)]
          : found.matches.length === 1
            ? found.matches[0]
            : null;
      if (!pick)
        throw Error(
          `Local OCR found ${found.matches.length} matches for "${step.text}". Narrow the window/query or pass match_index.`,
        );
      return {
        x: pick.center_x,
        y: pick.center_y,
        source: "ocr",
        match: pick,
      };
    }
    return null;
  }

  async function hudPoint(point, label, signal) {
    if (!bridge) return;
    try {
      const mon = await driver.monitor(signal);
      const g = toGrid(point, mon);
      bridge.mark({
        action: "label",
        x: g.x,
        y: g.y,
        text: label,
        bounds: mon,
      });
    } catch {}
  }

  async function runSingleInput(step, signal) {
    const action = step.action;
    if (!action) throw Error("step.action is required.");
    if (action === "focus_window" || action === "window_action") {
      return desktopWindowAction(
        {
          ...step,
          action: action === "focus_window" ? "focus" : step.window_action,
        },
        signal,
      );
    }
    if (action === "wait") {
      const ms = Math.max(0, Math.min(10_000, Number(step.ms ?? 250)));
      await delay(ms);
      return { ok: true, action, ms };
    }
    if (action === "paste_text") {
      return desktopClipboard({ ...step, action: "paste_text" }, signal);
    }
    if (action === "perform_action") {
      return atspi.performAction(
        {
          snapshotId: step.snapshot_id,
          elementIndex: step.element_index,
          selector: step.selector,
          actionName: step.action_name,
        },
        signal,
      );
    }
    if (action === "set_value") {
      return atspi.setValue(
        {
          snapshotId: step.snapshot_id,
          elementIndex: step.element_index,
          selector: step.selector,
          text: step.text,
          value: step.value,
        },
        signal,
      );
    }
    const targetSelector =
      step.window_id != null || step.app_id || step.title
        ? { window_id: step.window_id, app_id: step.app_id, title: step.title }
        : null;
    if (targetSelector)
      await ensureFocus(targetSelector, Boolean(step.auto_focus), signal);

    if (action === "move") {
      const pt = await resolvePoint(step, signal);
      if (!pt)
        throw Error("move requires (x, y), element_index, selector or text.");
      await hudPoint(pt, "MCP · move", signal);
      await driver.move({ x: pt.x, y: pt.y }, signal);
      const after = await driver.cursor(signal);
      return {
        ok: true,
        action,
        target: pt,
        cursor: { x: Math.round(after.x), y: Math.round(after.y) },
      };
    }
    if (
      ["click", "double_click", "right_click", "middle_click"].includes(action)
    ) {
      const pt = await resolvePoint(step, signal);
      if (pt) {
        await hudPoint(pt, `MCP · ${action}`, signal);
        await driver.move({ x: pt.x, y: pt.y }, signal);
      }
      const button =
        action === "right_click"
          ? "right"
          : action === "middle_click"
            ? "middle"
            : step.button || "left";
      const count =
        action === "double_click"
          ? 2
          : Math.max(1, Math.min(3, Number(step.count ?? 1)));
      const place = pt || (await driver.cursor(signal));
      await driver.click(place, button, count, signal);
      return {
        ok: true,
        action,
        button,
        count,
        at: { x: Math.round(place.x), y: Math.round(place.y) },
        ...(pt?.source ? { resolved_via: pt.source } : {}),
      };
    }
    if (action === "drag") {
      const from = step.from
        ? { x: Math.round(step.from.x), y: Math.round(step.from.y) }
        : null;
      const to = step.to
        ? { x: Math.round(step.to.x), y: Math.round(step.to.y) }
        : null;
      if (!from || !to)
        throw Error("drag requires from: {x, y} and to: {x, y}.");
      await hudPoint(to, "MCP · drag", signal);
      await driver.drag(
        from,
        to,
        { button: step.button || "left", steps: step.steps ?? 10 },
        signal,
      );
      return { ok: true, action, from, to };
    }
    if (action === "scroll") {
      const pt = await resolvePoint(step, signal);
      if (pt) await driver.move({ x: pt.x, y: pt.y }, signal);
      const dy = Number(step.dy ?? 0);
      const dx = Number(step.dx ?? 0);
      if (!dy && !dx) throw Error("scroll requires non-zero dy or dx.");
      await driver.scroll(dy, signal, dx);
      return { ok: true, action, dx, dy };
    }
    if (action === "type") {
      if (typeof step.text !== "string" || !step.text)
        throw Error("type requires non-empty text.");
      if (targetSelector) await ensureFocus(targetSelector, false, signal);
      await driver.type(step.text, signal);
      return { ok: true, action, length: step.text.length };
    }
    if (action === "press") {
      if (typeof step.key !== "string" && typeof step.text !== "string")
        throw Error("press requires key (e.g. 'primary+l', 'enter').");
      const chord = step.key || step.text;
      if (targetSelector) await ensureFocus(targetSelector, false, signal);
      await driver.press(chord, signal);
      return { ok: true, action, key: chord };
    }
    throw Error("Unsupported desktop_input action: " + action);
  }

  async function collectObservation(observe, args, beforeDiff, signal) {
    if (!observe || observe === "none") return null;
    await delay(Number(args.settle_ms ?? 60));
    if (observe === "diff" && beforeDiff) {
      const after = await diff.capture(
        {
          monitor: beforeDiff.monitor,
          region: beforeDiff.region,
          originX: beforeDiff.originX,
          originY: beforeDiff.originY,
          scale: beforeDiff.scale,
        },
        signal,
      );
      return diffImages(beforeDiff.image, after.image, {
        originX: beforeDiff.originX,
        originY: beforeDiff.originY,
        scale: beforeDiff.scale,
      });
    }
    if (observe === "window_screenshot") {
      return desktopScreenshot(
        {
          target: "window",
          window_id: args.window_id,
          app_id: args.app_id,
          title: args.title,
          format: args.format || "jpeg",
          quality: args.quality ?? 78,
          max_dimension: args.max_dimension ?? 1440,
          save_path: args.save_screenshot_path,
        },
        signal,
      );
    }
    if (observe === "screenshot") {
      return desktopScreenshot(
        {
          target: "active_monitor",
          format: args.format || "jpeg",
          quality: args.quality ?? 78,
          max_dimension: args.max_dimension ?? 1440,
          save_path: args.save_screenshot_path,
        },
        signal,
      );
    }
    if (observe === "app_state") {
      return desktopAppState(
        {
          window_id: args.window_id,
          app_id: args.app_id,
          title: args.title,
          interactive_only: true,
        },
        signal,
      );
    }
    if (observe === "ocr") {
      return desktopFindText(
        {
          window_id: args.window_id,
          app_id: args.app_id,
          title: args.title,
        },
        signal,
      );
    }
    return null;
  }

  async function desktopInput(args = {}, outerSignal) {
    const job = withJobSignal(outerSignal);
    try {
      let beforeDiff = null;
      if (args.observe === "diff") {
        const scope = await resolveScope(args, job.signal);
        beforeDiff = await diff.capture({ ...scope, scale: 0.5 }, job.signal);
      }
      const result = await runSingleInput(args, job.signal);
      const observation = await collectObservation(
        args.observe,
        args,
        beforeDiff,
        job.signal,
      );
      const out = { ...result };
      if (observation) {
        if (observation._image) {
          out._image = observation._image;
          const { _image, ...obsMeta } = observation;
          out.observation = obsMeta;
        } else {
          out.observation = observation;
        }
      }
      return out;
    } finally {
      bridge?.done();
      job.release();
    }
  }

  async function desktopBatch(args = {}, outerSignal) {
    const steps = args.steps;
    if (!Array.isArray(steps) || !steps.length)
      throw Error("desktop_batch requires a non-empty steps array.");
    if (steps.length > 30)
      throw Error("At most 30 steps per desktop_batch call.");
    const job = withJobSignal(outerSignal);
    try {
      const defaultTarget =
        args.window_id != null || args.app_id || args.title
          ? {
              window_id: args.window_id,
              app_id: args.app_id,
              title: args.title,
              auto_focus: Boolean(args.auto_focus),
            }
          : null;
      if (defaultTarget?.auto_focus)
        await ensureFocus(defaultTarget, true, job.signal);
      let beforeDiff = null;
      if (args.observe === "diff") {
        const scope = await resolveScope(args, job.signal);
        beforeDiff = await diff.capture({ ...scope, scale: 0.5 }, job.signal);
      }
      bridge?.status(`Opensky MCP · running ${steps.length} steps…`);
      const results = [];
      for (let i = 0; i < steps.length; i++) {
        job.signal.throwIfAborted();
        const s =
          defaultTarget &&
          steps[i].window_id == null &&
          !steps[i].app_id &&
          !steps[i].title &&
          !["focus_window", "window_action", "wait"].includes(steps[i].action)
            ? { ...defaultTarget, auto_focus: false, ...steps[i] }
            : steps[i];
        const res = await runSingleInput(s, job.signal);
        results.push({ step: i, ...res });
        if (i < steps.length - 1 && s.action !== "wait") await delay(25);
      }
      const observation = await collectObservation(
        args.observe,
        args,
        beforeDiff,
        job.signal,
      );
      const out = { ok: true, completed: results.length, results };
      if (observation) {
        if (observation._image) {
          out._image = observation._image;
          const { _image, ...obsMeta } = observation;
          out.observation = obsMeta;
        } else {
          out.observation = observation;
        }
      }
      return out;
    } finally {
      bridge?.done();
      job.release();
    }
  }

  async function openskyInspect(args = {}, outerSignal) {
    const question = String(args.question || "").trim();
    if (!question) throw Error("question is required.");
    const job = withJobSignal(outerSignal);
    const t0 = performance.now();
    try {
      const shot = await desktopScreenshot(
        {
          target:
            args.window_id != null || args.app_id || args.title
              ? "window"
              : args.monitor
                ? "monitor"
                : "active_monitor",
          window_id: args.window_id,
          app_id: args.app_id,
          title: args.title,
          monitor: args.monitor,
          format: "jpeg",
          quality: 78,
          max_dimension: 1440,
        },
        job.signal,
      );
      const dataUrl = `data:${shot._image.mimeType};base64,${shot._image.data}`;
      const providerId = args.provider || "chatgpt";
      const model =
        args.model ||
        (providerId === "chatgpt"
          ? readConfiguredChatgptModel(env)
          : undefined);
      const { _image, ...shotMeta } = shot;

      if (providerId === "chatgpt" && pool) {
        const res = await pool.runTurn({
          prompt: question + " (Do not act; answer concisely.)",
          model,
          sessionId: args.session_id,
          resetSession: Boolean(args.reset_session),
          readOnly: true,
          preferences:
            "Read-only visual inspection delegated by another AI agent. Do NOT call any tools. Answer concisely and report any visible errors, layout bugs, or details.",
          frame: async () => dataUrl,
          signal: job.signal,
        });
        return {
          status: "done",
          model: res.model,
          session_id: res.session_id,
          session_reused: res.session_reused,
          server_warm: res.server_warm,
          answer: res.text,
          captured: shotMeta,
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }

      const chosen = select({ provider: providerId, model }, env);
      let selectedModel = chosen.model;
      const answer = await new Promise((resolve, reject) => {
        const Client = chosen.Client;
        let settled = false;
        const finish = (err, text) => {
          if (settled) return;
          settled = true;
          job.signal.removeEventListener("abort", onAbort);
          try {
            client.close();
          } catch {}
          if (err) reject(err);
          else resolve(text);
        };
        const onAbort = () => finish(Error("Cancelled"));
        job.signal.addEventListener("abort", onAbort, { once: true });
        const client = new Client(chosen.key, {
          provider: chosen.id,
          model: chosen.model,
          ...chosen.options,
          preferences:
            "Read-only visual inspection delegated by another AI agent. Do NOT call the desktop tool or perform any actions.",
          arm() {},
          cancel() {},
          status() {},
          selected(m) {
            selectedModel = m;
          },
          frame: async () => dataUrl,
          act: async () => {
            throw Error("Read-only inspection cannot perform desktop actions.");
          },
          done: (text) => finish(null, text),
          error: (msg) => finish(Error(msg)),
        });
        client
          .ask(question + " (Do not act; answer only.)")
          .catch((e) => finish(e));
      });
      return {
        status: "done",
        model: selectedModel,
        answer,
        captured: shotMeta,
        elapsed_ms: +(performance.now() - t0).toFixed(1),
      };
    } finally {
      job.release();
    }
  }

  async function openskyDo(args = {}, outerSignal) {
    const task = String(args.task || "").trim();
    if (!task) throw Error("task is required.");
    const job = withJobSignal(outerSignal);
    const t0 = performance.now();
    const approval = args.approval || "matters";
    if (!["matters", "strict", "inspect", "none"].includes(approval))
      throw Error("approval must be one of: matters, strict, inspect, none.");

    try {
      const targetSelector =
        args.window_id != null || args.app_id || args.title
          ? {
              window_id: args.window_id,
              app_id: args.app_id,
              title: args.title,
            }
          : null;
      const pauseOnMove = Boolean(args.pause_on_move);
      let pinnedMonitor = null;
      if (targetSelector) {
        const win = await ensureFocus(targetSelector, true, job.signal);
        if (win?.monitor && driver.mango) pinnedMonitor = win.monitor;
      }

      // Zero-token fast path for built-in local commands!
      const localStep = shortcuts.match(task);
      if (localStep && approval !== "inspect") {
        const runner = createRunner({
          driver,
          screen,
          delay,
          pauseOnMove,
        });
        await runner.act([localStep], { signal: job.signal });
        const focused = driver.mango
          ? await driver.focusedWindow(job.signal)
          : null;
        return {
          status: "done",
          zero_token_local: true,
          summary: `Executed local command: ${localStep.action}`,
          actions: [localStep],
          focused_window: focused ? summarizeWindow(focused) : null,
          elapsed_ms: +(performance.now() - t0).toFixed(1),
        };
      }

      const providerId = args.provider || "chatgpt";
      const model =
        args.model ||
        (providerId === "chatgpt"
          ? readConfiguredChatgptModel(env)
          : undefined);
      const maxRounds = Math.max(
        1,
        Math.min(20, Number(args.max_rounds ?? 12)),
      );
      const actions = [];
      const marks = [];
      let latestControls = [];
      let rounds = 0;
      let pendingApproval = null;
      let monitorTimer = null;

      const runner = createRunner({
        driver,
        screen,
        delay,
        pauseOnMove,
        onMark: (m) => {
          marks.push(m);
          bridge?.mark(m);
        },
      });
      const disarm = () => {
        clearInterval(monitorTimer);
        monitorTimer = null;
      };

      const turnController = new AbortController();
      const onJobAbort = () =>
        turnController.abort(job.signal.reason || Error("Cancelled"));
      job.signal.addEventListener("abort", onJobAbort, { once: true });

      const arm = () => {
        disarm();
        if (!pauseOnMove) return;
        const moved = watchMovement();
        let reading = false;
        const id = (monitorTimer = setInterval(async () => {
          if (reading || turnController.signal.aborted) return;
          reading = true;
          try {
            const pt = await screen.cursor();
            if (id === monitorTimer && (moved(pt) || driver.typing())) {
              turnController.abort(Error("Paused · You took control"));
            }
          } catch {
          } finally {
            reading = false;
          }
        }, 60));
      };

      const captureBounds = async (sig) => {
        if (pinnedMonitor && driver.mango) {
          const mons = await driver.monitors(sig);
          const mon = mons.find((m) => m.name === pinnedMonitor);
          if (mon)
            return {
              name: mon.name,
              x: mon.x,
              y: mon.y,
              width: mon.width,
              height: mon.height,
            };
        }
        return screen.bounds();
      };

      const captureFrame = async (sig) => {
        if (pinnedMonitor && driver.mango) {
          const shot = await desktopScreenshot(
            {
              target: "monitor",
              monitor: pinnedMonitor,
              format: "jpeg",
              quality: 78,
              max_dimension: 1440,
            },
            sig,
          );
          return `data:${shot._image.mimeType};base64,${shot._image.data}`;
        }
        return screen.frame(sig);
      };

      const observe = async () => {
        if (!driver.mango || turnController.signal.aborted) return "";
        try {
          const [snap, mon] = await Promise.all([
            atspi.snapshot(
              {
                windowId: args.window_id ?? null,
                interactiveOnly: true,
                maxNodes: 64,
                maxDepth: 24,
              },
              turnController.signal,
            ),
            captureBounds(turnController.signal),
          ]);
          if (!snap?.atspi_available || !snap.elements?.length) {
            latestControls = [];
            return "";
          }
          latestControls = snap.elements;
          const lines = snap.elements.slice(0, 48).map((el) => {
            const gx = Math.round(((el.center_x - mon.x) * 1000) / mon.width);
            const gy = Math.round(((el.center_y - mon.y) * 1000) / mon.height);
            return `- ${el.role} "${el.name}" (${gx},${gy})`;
          });
          return "Focused window controls (0-1000 grid):\n" + lines.join("\n");
        } catch {
          latestControls = [];
          return "";
        }
      };

      const act = async (steps, localOnly) => {
        disarm();
        supported(steps);
        if (approval === "inspect") {
          pendingApproval = { reason: "inspect_mode", steps };
          throw Error("Approval required: read-only inspect mode.");
        }
        if (++rounds > maxRounds)
          throw Error(`Reached max_rounds (${maxRounds}).`);
        if (targetSelector) {
          const win = await ensureFocus(
            targetSelector,
            true,
            turnController.signal,
          );
          if (win?.monitor && driver.mango) pinnedMonitor = win.monitor;
        }
        const bounds = await captureBounds(turnController.signal);
        if (!localOnly && approval !== "none") {
          const focused = driver.mango
            ? await driver.focusedWindow(turnController.signal)
            : null;
          const app = focused ? { id: focused.appid || "" } : null;
          for (const step of steps) {
            let item = null;
            if (step.x != null && step.y != null && latestControls.length) {
              const px = bounds.x + Math.round((step.x * bounds.width) / 1000);
              const py = bounds.y + Math.round((step.y * bounds.height) / 1000);
              item =
                latestControls.find(
                  (el) =>
                    px >= el.bounds.x &&
                    px <= el.bounds.x + el.bounds.width &&
                    py >= el.bounds.y &&
                    py <= el.bounds.y + el.bounds.height,
                ) || null;
            }
            const kind = cost(step, { app, item, platform: process.platform });
            const block =
              approval === "strict" ? Boolean(kind) : RISKY_EFFECTS.has(kind);
            if (block) {
              pendingApproval = {
                reason: kind,
                focused_app: app?.id || null,
                ...(item
                  ? { control: { role: item.role, name: item.name } }
                  : {}),
                steps,
              };
              throw Error(
                `Approval required before "${kind}" action (${step.action}${item?.name ? `: ${item.name}` : ""}).`,
              );
            }
          }
        }
        bridge?.status(
          `Opensky MCP · ${steps.map((s) => s.action).join(", ")}`,
          bounds,
        );
        const resultText = await runner.act(steps, {
          signal: turnController.signal,
          bounds,
        });
        actions.push(...steps);
        return resultText;
      };

      bridge?.status(`Opensky MCP · ${task.slice(0, 60)}`);
      const preferences =
        "You are a focused desktop worker delegated by another AI agent on Linux (Mango Wayland). " +
        "Complete the requested desktop job cleanly in as few rounds as possible. " +
        "NEVER press bare meta or super alone (unsupported); use meta+space to open the Mango app launcher. " +
        "For web browsers: primary+t opens a new tab and already focuses the URL bar (do NOT press primary+l right after primary+t); use primary+l only on an existing tab; use primary+w to close a tab; scroll dy of 400-700 for half a page (positive = down, negative = up); wait once (seconds: 2) after pressing enter on a URL and do not repeat wait once the page text is visible. " +
        "When done or blocked, report back concisely: (1) what you did, (2) what you observed, (3) any problems/errors and suggested solutions.";

      let outcome;
      let activeSessionId = args.session_id || null;
      try {
        if (providerId === "chatgpt" && pool) {
          const res = await pool.runTurn({
            prompt: task,
            model,
            sessionId: args.session_id,
            resetSession: Boolean(args.reset_session),
            readOnly: approval === "inspect",
            preferences,
            frame: () => captureFrame(turnController.signal),
            observe,
            act,
            arm,
            onSession: (id) => {
              activeSessionId = id;
            },
            signal: turnController.signal,
          });
          outcome = {
            status: "done",
            summary: res.text,
            model: res.model,
            session_id: res.session_id,
            session_reused: res.session_reused,
            server_warm: res.server_warm,
            session_turns: res.session_turns,
          };
        } else {
          const chosen = select({ provider: providerId, model }, env);
          let selectedModel = chosen.model;
          const fallback = await new Promise((resolve) => {
            let settled = false;
            const finish = (payload) => {
              if (settled) return;
              settled = true;
              try {
                client?.close();
              } catch {}
              resolve(payload);
            };
            let client;
            const onAbort = () => {
              client?.interrupt();
              finish({
                status: /took control|Stopped/i.test(
                  turnController.signal.reason?.message || "",
                )
                  ? "paused"
                  : "error",
                summary: turnController.signal.reason?.message || "Cancelled",
              });
            };
            turnController.signal.addEventListener("abort", onAbort, {
              once: true,
            });
            const Client = chosen.Client;
            client = new Client(chosen.key, {
              provider: chosen.id,
              model: chosen.model,
              ...chosen.options,
              preferences,
              arm,
              cancel: disarm,
              status() {},
              selected(m) {
                selectedModel = m;
              },
              frame: () => captureFrame(turnController.signal),
              observe,
              act,
              done: (text) => finish({ status: "done", summary: text }),
              error: (msg) => finish({ status: "error", summary: msg }),
            });
            client
              .ask(task)
              .catch((e) => finish({ status: "error", summary: e.message }));
          });
          outcome = { ...fallback, model: selectedModel };
        }
      } catch (err) {
        const msg = err?.message || String(err);
        if (pendingApproval) {
          outcome = {
            status: "needs_approval",
            summary: msg,
            pending_approval: pendingApproval,
            model: model || "gpt-6.2-sol",
          };
        } else if (/took control|Stopped via/i.test(msg)) {
          outcome = {
            status: "paused",
            summary: msg,
            model: model || "gpt-6.2-sol",
          };
        } else {
          outcome = {
            status: "error",
            summary: msg,
            model: model || "gpt-6.2-sol",
          };
        }
      } finally {
        disarm();
        job.signal.removeEventListener("abort", onJobAbort);
        bridge?.done();
      }

      if (pendingApproval && outcome.status !== "needs_approval") {
        outcome = {
          ...outcome,
          status: "needs_approval",
          pending_approval: pendingApproval,
        };
      }

      const [focused, mon] = await Promise.all([
        driver.mango
          ? driver.focusedWindow(job.signal).catch(() => null)
          : null,
        driver.monitor(job.signal).catch(() => null),
      ]);
      let savedPath = null;
      if (args.save_screenshot_path) {
        const shot = await desktopScreenshot(
          {
            target: "active_monitor",
            save_path: args.save_screenshot_path,
          },
          job.signal,
        );
        savedPath = shot.saved_path;
      }
      return {
        ...outcome,
        ...(activeSessionId && !outcome.session_id
          ? { session_id: activeSessionId }
          : {}),
        rounds,
        actions,
        ...(marks.length ? { marks } : {}),
        active_monitor: mon,
        focused_window: focused ? summarizeWindow(focused) : null,
        ...(savedPath ? { saved_screenshot_path: savedPath } : {}),
        elapsed_ms: +(performance.now() - t0).toFixed(1),
      };
    } finally {
      job.release();
    }
  }

  function openskySessions(args = {}) {
    if (!pool) return { sessions: [] };
    if (args.action === "close" && args.session_id) {
      return {
        closed: pool.closeSession(args.session_id),
        session_id: args.session_id,
      };
    }
    return {
      server_warm: Boolean(pool.server && !pool.server.closed),
      sessions: pool.listSessions(),
    };
  }

  return {
    desktopWindows,
    desktopWindowAction,
    desktopAppState,
    desktopFindText,
    desktopScreenshot,
    desktopInput,
    desktopBatch,
    desktopWaitFor,
    desktopDiff,
    desktopClipboard,
    desktopLaunch,
    openskyInspect,
    openskyDo,
    openskySessions,
    close() {
      for (const job of activeJobs) job.abort(Error("Server closing."));
      activeJobs.clear();
      bridge?.close();
      pool?.close();
      ocr.close();
    },
  };
}

module.exports = { createDesktopTools, matchWindow, clampRegion };
