// Unified Mango-native Raw Computer Use engine + AI-to-AI Opensky worker.
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const { linux } = require("../linux");
const { createScreen, fit } = require("../headless/capture");
const { createRunner, supported } = require("../headless/runner");
const { selectProvider } = require("../headless/cli");
const { LocalCommands } = require("../commands");
const { cost } = require("../controls/cost");
const { watchMovement } = require("../input-guard");
const { LocalOcr } = require("./ocr");
const { MangoAtspi } = require("./atspi");

const RISKY_EFFECTS = new Set([
  "pay",
  "delete",
  "run",
  "send",
  "move",
  "agree",
]);

function runGrim(args, signal, exec = execFile) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    exec(
      "grim",
      args,
      {
        encoding: "buffer",
        timeout: 15_000,
        maxBuffer: 64 * 1024 * 1024,
        signal,
      },
      (error, out) => {
        if (!error) return resolve(out);
        if (signal?.aborted) return reject(Error("Cancelled"));
        reject(
          Error(
            error.code === "ENOENT"
              ? "Install grim to capture screenshots."
              : "grim failed. Check your Wayland session.",
          ),
        );
      },
    );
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
  // Prefer focused, then visible, then first match.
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

function createDesktopTools({
  env = process.env,
  driver = linux(env),
  screen = createScreen({ platform: process.platform, env }),
  ocr = new LocalOcr(),
  atspi = new MangoAtspi({ env }),
  exec = execFile,
  delay = sleep,
  select = selectProvider,
} = {}) {
  const shortcuts = new LocalCommands();

  async function resolveWindow(selector, signal) {
    const clients = await driver.windows(signal);
    return matchWindow(clients, selector);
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
    let region = args.region || null;
    let monitor = args.monitor || null;
    let originX = 0;
    let originY = 0;
    let scopeBounds;
    if (!region && (args.window_id != null || args.app_id || args.title)) {
      const win = await resolveWindow(args, signal);
      const mons = await driver.monitors(signal);
      const mon =
        mons.find((m) => m.name === win.monitor) ||
        mons.find((m) => m.active) ||
        mons[0];
      region = clampRegion(win, mon);
      scopeBounds = region;
    } else if (!region) {
      const mons = await driver.monitors(signal);
      const mon =
        (monitor && mons.find((m) => m.name === monitor)) ||
        mons.find((m) => m.active) ||
        mons[0];
      monitor = mon.name;
      originX = mon.x;
      originY = mon.y;
      scopeBounds = mon;
    } else {
      scopeBounds = region;
    }
    const maxDim = Math.max(scopeBounds.width, scopeBounds.height);
    const scale =
      args.scale ?? (maxDim > 1920 ? Math.min(1, 1600 / maxDim) : 1);
    if (args.query) {
      const res = await ocr.findText(
        {
          query: args.query,
          monitor: region ? null : monitor,
          region,
          originX,
          originY,
          scale,
          caseSensitive: Boolean(args.case_sensitive),
          exact: Boolean(args.exact),
          maxMatches: args.max_matches ?? 20,
        },
        signal,
      );
      return { ...res, bounds: scopeBounds };
    }
    const scanned = await ocr.scan(
      {
        monitor: region ? null : monitor,
        region,
        originX,
        originY,
        scale,
      },
      signal,
    );
    return {
      bounds: scopeBounds,
      total_lines: scanned.boxes.length,
      lines: scanned.boxes.slice(0, args.max_lines ?? 120),
    };
  }

  async function desktopScreenshot(args = {}, signal) {
    const target =
      args.target ||
      (args.window_id != null || args.app_id || args.title
        ? "window"
        : args.region
          ? "region"
          : args.monitor
            ? "monitor"
            : "active_monitor");
    const format = args.format === "png" ? "png" : "jpeg";
    const quality = Math.max(20, Math.min(100, Number(args.quality ?? 78)));
    const maxDim = Math.max(
      320,
      Math.min(4096, Number(args.max_dimension ?? 1440)),
    );
    const grimArgs = [];
    let bounds;
    let label = target;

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
      if (!args.region)
        throw Error("region target requires { x, y, width, height }.");
      bounds = {
        x: Math.round(args.region.x),
        y: Math.round(args.region.y),
        width: Math.max(1, Math.round(args.region.width)),
        height: Math.max(1, Math.round(args.region.height)),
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

    const scale = Math.min(1, maxDim / Math.max(bounds.width, bounds.height));
    if (scale < 1) grimArgs.push("-s", String(scale));
    if (format === "png") grimArgs.push("-t", "png", "-l", "1", "-");
    else grimArgs.push("-t", "jpeg", "-q", String(quality), "-");

    const t0 = performance.now();
    const buf = await runGrim(grimArgs, signal, exec);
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
      if (pt) await driver.move({ x: pt.x, y: pt.y }, signal);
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

  async function collectObservation(observe, args, signal) {
    if (!observe || observe === "none") return null;
    await delay(Number(args.settle_ms ?? 60));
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

  async function desktopInput(args = {}, signal) {
    const result = await runSingleInput(args, signal);
    const observation = await collectObservation(args.observe, args, signal);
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
  }

  async function desktopBatch(args = {}, signal) {
    const steps = args.steps;
    if (!Array.isArray(steps) || !steps.length)
      throw Error("desktop_batch requires a non-empty steps array.");
    if (steps.length > 30)
      throw Error("At most 30 steps per desktop_batch call.");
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
      await ensureFocus(defaultTarget, true, signal);
    const results = [];
    for (let i = 0; i < steps.length; i++) {
      signal?.throwIfAborted();
      const s =
        defaultTarget &&
        steps[i].window_id == null &&
        !steps[i].app_id &&
        !steps[i].title &&
        !["focus_window", "window_action", "wait"].includes(steps[i].action)
          ? { ...defaultTarget, auto_focus: false, ...steps[i] }
          : steps[i];
      const res = await runSingleInput(s, signal);
      results.push({ step: i, ...res });
      if (i < steps.length - 1 && s.action !== "wait") await delay(25);
    }
    const observation = await collectObservation(args.observe, args, signal);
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
  }

  async function openskyInspect(args = {}, signal) {
    const question = String(args.question || "").trim();
    if (!question) throw Error("question is required.");
    const t0 = performance.now();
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
      signal,
    );
    const dataUrl = `data:${shot._image.mimeType};base64,${shot._image.data}`;
    const providerId = args.provider || "chatgpt";
    const model =
      args.model || (providerId === "chatgpt" ? "gpt-6.1-terra" : undefined);
    const chosen = select({ provider: providerId, model }, env);
    let selectedModel = chosen.model;
    const answer = await new Promise((resolve, reject) => {
      const Client = chosen.Client;
      let settled = false;
      const finish = (err, text) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        try {
          client.close();
        } catch {}
        if (err) reject(err);
        else resolve(text);
      };
      const onAbort = () => finish(Error("Cancelled"));
      signal?.addEventListener("abort", onAbort, { once: true });
      const client = new Client(chosen.key, {
        provider: chosen.id,
        model: chosen.model,
        ...chosen.options,
        preferences:
          "Read-only visual inspection delegated by another AI agent. Do NOT call the desktop tool or perform any actions. Answer the question concisely and report any visible errors, UI issues, or relevant details.",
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
    const { _image, ...shotMeta } = shot;
    return {
      status: "done",
      model: selectedModel,
      answer,
      captured: shotMeta,
      elapsed_ms: +(performance.now() - t0).toFixed(1),
    };
  }

  async function openskyDo(args = {}, signal) {
    const task = String(args.task || "").trim();
    if (!task) throw Error("task is required.");
    const t0 = performance.now();
    const approval = args.approval || "matters";
    if (!["matters", "strict", "inspect", "none"].includes(approval))
      throw Error("approval must be one of: matters, strict, inspect, none.");
    if (args.window_id != null || args.app_id || args.title)
      await ensureFocus(args, true, signal);

    // Zero-token fast path for built-in local commands!
    const localStep = shortcuts.match(task);
    if (localStep && approval !== "inspect") {
      const runner = createRunner({ driver, screen, delay });
      await runner.act([localStep], { signal });
      const focused = driver.mango ? await driver.focusedWindow(signal) : null;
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
      args.model || (providerId === "chatgpt" ? "gpt-6.1-terra" : undefined);
    const chosen = select({ provider: providerId, model }, env);
    const maxRounds = Math.max(1, Math.min(20, Number(args.max_rounds ?? 12)));
    const runner = createRunner({
      driver,
      screen,
      delay,
      onMark: (m) => marks.push(m),
    });
    const actions = [];
    const marks = [];
    let latestControls = [];
    let latestBounds = null;
    let rounds = 0;
    let selectedModel = chosen.model;
    let pendingApproval = null;
    let monitorTimer = null;

    const disarm = () => {
      clearInterval(monitorTimer);
      monitorTimer = null;
    };

    const result = await new Promise((resolve) => {
      const controller = new AbortController();
      const onOuterAbort = () => controller.abort();
      signal?.addEventListener("abort", onOuterAbort, { once: true });
      let settled = false;
      const done = (payload) => {
        if (settled) return;
        settled = true;
        disarm();
        controller.abort();
        signal?.removeEventListener("abort", onOuterAbort);
        try {
          client?.close();
        } catch {}
        resolve(payload);
      };

      let client;
      const arm = () => {
        disarm();
        const moved = watchMovement();
        let reading = false;
        const id = (monitorTimer = setInterval(async () => {
          if (reading || settled) return;
          reading = true;
          try {
            const pt = await screen.cursor();
            if (id === monitorTimer && (moved(pt) || driver.typing())) {
              client?.interrupt();
              done({
                status: "paused",
                summary:
                  "Paused because the user moved the pointer or took control.",
              });
            }
          } catch {
          } finally {
            reading = false;
          }
        }, 60));
      };

      const Client = chosen.Client;
      client = new Client(chosen.key, {
        provider: chosen.id,
        model: chosen.model,
        ...chosen.options,
        preferences:
          "You are a focused desktop worker delegated by another AI agent on Linux (Mango Wayland). " +
          "Complete the requested desktop job cleanly in as few rounds as possible. " +
          "When done or blocked, report back concisely: (1) what you did, (2) what you observed, (3) any problems/errors and suggested solutions.",
        arm,
        cancel() {
          disarm();
          controller.abort();
        },
        status() {},
        selected(m) {
          selectedModel = m;
        },
        async frame() {
          if (controller.signal.aborted) return "";
          return screen.frame(controller.signal);
        },
        async observe() {
          if (!driver.mango || controller.signal.aborted) return "";
          try {
            const [snap, mon] = await Promise.all([
              atspi.snapshot(
                { interactiveOnly: true, maxNodes: 64, maxDepth: 24 },
                controller.signal,
              ),
              driver.monitor(controller.signal),
            ]);
            latestBounds = mon;
            if (!snap?.atspi_available || !snap.elements?.length) {
              latestControls = [];
              return "";
            }
            latestControls = snap.elements;
            const lines = snap.elements.slice(0, 48).map((el) => {
              const gx = Math.round(((el.center_x - mon.x) * 1000) / mon.width);
              const gy = Math.round(
                ((el.center_y - mon.y) * 1000) / mon.height,
              );
              return `- ${el.role} "${el.name}" (${gx},${gy})`;
            });
            return (
              "Focused window controls (0-1000 grid):\n" + lines.join("\n")
            );
          } catch {
            latestControls = [];
            return "";
          }
        },
        async act(steps, localOnly) {
          disarm();
          supported(steps);
          if (approval === "inspect") {
            pendingApproval = { reason: "inspect_mode", steps };
            throw Error("Approval required: read-only inspect mode.");
          }
          if (++rounds > maxRounds)
            throw Error(`Reached max_rounds (${maxRounds}).`);
          const bounds = await screen.bounds();
          latestBounds = bounds;
          if (!localOnly && approval !== "none") {
            const focused = driver.mango
              ? await driver.focusedWindow(controller.signal)
              : null;
            const app = focused ? { id: focused.appid || "" } : null;
            for (const step of steps) {
              let item = null;
              if (step.x != null && step.y != null && latestControls.length) {
                const px =
                  bounds.x + Math.round((step.x * bounds.width) / 1000);
                const py =
                  bounds.y + Math.round((step.y * bounds.height) / 1000);
                item =
                  latestControls.find(
                    (el) =>
                      px >= el.bounds.x &&
                      px <= el.bounds.x + el.bounds.width &&
                      py >= el.bounds.y &&
                      py <= el.bounds.y + el.bounds.height,
                  ) || null;
              }
              const kind = cost(step, {
                app,
                item,
                platform: process.platform,
              });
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
          const resultText = await runner.act(steps, {
            signal: controller.signal,
            bounds,
          });
          actions.push(...steps);
          return resultText;
        },
        done: (text) => done({ status: "done", summary: text }),
        error: (msg) => {
          if (pendingApproval)
            return done({
              status: "needs_approval",
              summary: msg,
              pending_approval: pendingApproval,
            });
          if (/You took control/i.test(msg))
            return done({ status: "paused", summary: msg });
          return done({ status: "error", summary: msg });
        },
      });
      client.ask(task).catch((e) => {
        if (pendingApproval)
          return done({
            status: "needs_approval",
            summary: e.message,
            pending_approval: pendingApproval,
          });
        done({ status: "error", summary: e.message });
      });
    });

    const [focused, mon] = await Promise.all([
      driver.mango ? driver.focusedWindow(signal).catch(() => null) : null,
      driver.monitor(signal).catch(() => null),
    ]);
    let savedPath = null;
    if (args.save_screenshot_path) {
      const shot = await desktopScreenshot(
        {
          target: "active_monitor",
          save_path: args.save_screenshot_path,
        },
        signal,
      );
      savedPath = shot.saved_path;
    }
    return {
      ...result,
      model: selectedModel,
      rounds,
      actions,
      ...(marks.length ? { marks } : {}),
      active_monitor: mon,
      focused_window: focused ? summarizeWindow(focused) : null,
      ...(savedPath ? { saved_screenshot_path: savedPath } : {}),
      elapsed_ms: +(performance.now() - t0).toFixed(1),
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
    openskyInspect,
    openskyDo,
    close() {
      ocr.close();
    },
  };
}

module.exports = { createDesktopTools, matchWindow, clampRegion };
