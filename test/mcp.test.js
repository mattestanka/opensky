const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { parsePpm, groupLines, matchQuery } = require("../app/mcp/ocr");
const { diffImages, VisualDiff } = require("../app/mcp/diff");
const { WorkerPool } = require("../app/mcp/worker");
const { HudBridge, createHudHost, signalStopAll } = require("../app/mcp/hud");
const { createDesktopTools } = require("../app/mcp/desktop");
const { createServer, TOOLS } = require("../app/mcp/server");
const { linux } = require("../app/linux");

test("OCR PPM parser and multi-word query matcher map coordinates accurately", () => {
  const header = Buffer.from("P6\n# comment\n2 1\n255\n");
  const pixels = Buffer.from([10, 20, 30, 40, 50, 60]);
  const img = parsePpm(Buffer.concat([header, pixels]));
  assert.equal(img.width, 2);
  assert.equal(img.height, 1);
  assert.deepEqual([...img.data], [10, 20, 30, 255, 40, 50, 60, 255]);
  assert.throws(() => parsePpm(Buffer.from("P5\n1 1\n255\n\x00")));

  const words = [
    {
      text: "Sign",
      confidence: 0.92,
      flags: 0,
      rect: { left: 20, top: 10, right: 60, bottom: 30 },
    },
    {
      text: "in",
      confidence: 0.96,
      flags: 2,
      rect: { left: 66, top: 10, right: 84, bottom: 30 },
    },
    {
      text: "Cancel",
      confidence: 0.9,
      flags: 2,
      rect: { left: 100, top: 10, right: 160, bottom: 30 },
    },
  ];
  const lines = groupLines(words);
  assert.equal(lines.length, 2);
  const matches = matchQuery(lines, "sign in", {
    originX: 1920,
    originY: 0,
    scale: 0.5,
  });
  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0], {
    text: "Sign in",
    x: 1960,
    y: 20,
    width: 128,
    height: 40,
    center_x: 2024,
    center_y: 40,
    confidence: 0.94,
  });
});

test("Mango driver supports window actions, horizontal scroll, and drag with safe button release", async () => {
  const calls = [];
  let pos = { x: 100, y: 100 };
  const driver = linux(
    {
      MANGO_INSTANCE_SIGNATURE: "/tmp/fake-mango.sock",
      WAYLAND_DISPLAY: "wayland-0",
    },
    async (file, args) => {
      calls.push([file, args]);
      if (file === "mmsg" && args[1] === "cursorpos")
        return JSON.stringify(pos);
      if (file === "mmsg" && args[1] === "all-clients")
        return JSON.stringify({
          clients: [{ id: 7, pid: 1234, appid: "zen" }],
        });
      if (file === "mmsg" && args[0] === "dispatch")
        return JSON.stringify({ success: true });
      if (file === "ydotool" && args[0] === "mousemove" && args[1] === "--") {
        pos = {
          x: pos.x + Number(args[2]) * 2,
          y: pos.y + Number(args[3]) * 2,
        };
      }
      return "";
    },
    (bin) => bin === "ydotool" || bin === "wtype",
  );
  assert.equal((await driver.windows()).length, 1);
  await driver.windowAction("focus", 7);
  await driver.windowAction("move", 7, [20, -10]);
  await driver.windowAction("resize", 7, [100, 50]);
  await driver.scroll(200, undefined, -100);
  await driver.drag({ x: 100, y: 100 }, { x: 200, y: 140 }, { steps: 2 });
  assert.deepEqual(pos, { x: 200, y: 140 });
  const dispatched = calls
    .filter(([f]) => f === "mmsg" && calls.length)
    .map(([, a]) => a);
  assert.ok(
    dispatched.some((a) => a[0] === "dispatch" && a[1] === "focusid,7"),
  );
  assert.ok(
    dispatched.some(
      (a) =>
        a[0] === "dispatch" && a[1] === "movewin,20,-10" && a[2] === "client,7",
    ),
  );
  assert.ok(
    dispatched.some(
      (a) =>
        a[0] === "dispatch" &&
        a[1] === "resizewin,100,50" &&
        a[2] === "client,7",
    ),
  );
  const yd = calls.filter(([f]) => f === "ydotool").map(([, a]) => a);
  assert.deepEqual(yd[0], ["mousemove", "-w", "--", "-1", "-2"]);
  assert.deepEqual(yd[1], ["click", "0x40"]);
  assert.deepEqual(yd.at(-1), ["click", "0x80"]);
});

function fakeFixture() {
  const monitors = [
    {
      name: "DP-1",
      active: true,
      x: 1920,
      y: 0,
      width: 2560,
      height: 1440,
      scale: 1,
    },
    {
      name: "DP-2",
      active: false,
      x: 0,
      y: 323,
      width: 1920,
      height: 1080,
      scale: 1,
    },
  ];
  let windows = [
    {
      id: 3,
      pid: 5000,
      appid: "zen",
      title: "App — Zen Browser",
      monitor: "DP-1",
      tags: [1],
      x: 1925,
      y: 44,
      width: 1200,
      height: 900,
      is_focused: true,
      is_visible: true,
      is_floating: false,
      is_fullscreen: false,
      is_minimized: false,
      is_xwayland: false,
    },
    {
      id: 9,
      pid: 6000,
      appid: "ghostty",
      title: "Terminal",
      monitor: "DP-2",
      tags: [2],
      x: 10,
      y: 330,
      width: 900,
      height: 700,
      is_focused: false,
      is_visible: true,
      is_floating: false,
      is_fullscreen: false,
      is_minimized: false,
      is_xwayland: false,
    },
  ];
  let pos = { x: 2100, y: 200 };
  const log = [];
  const driver = {
    mango: true,
    typing: () => false,
    cursor: async () => ({ ...pos }),
    monitor: async () => monitors.find((m) => m.active),
    monitors: async () => monitors,
    windows: async () => windows,
    focusedWindow: async () => windows.find((w) => w.is_focused) || null,
    windowAction: async (action, id, args = []) => {
      log.push(["windowAction", action, id, args]);
      if (action === "focus")
        windows = windows.map((w) => ({ ...w, is_focused: w.id === id }));
      if (action === "move")
        windows = windows.map((w) =>
          w.id === id ? { ...w, x: w.x + args[0], y: w.y + args[1] } : w,
        );
      return { success: true };
    },
    move: async (p) => {
      log.push(["move", p]);
      pos = { ...p };
    },
    click: async (p, button, count) => log.push(["click", p, button, count]),
    scroll: async (dy, _, dx = 0) => log.push(["scroll", dy, dx]),
    drag: async (from, to, opts) => {
      log.push(["drag", from, to, opts]);
      pos = { ...to };
    },
    type: async (text) => log.push(["type", text]),
    press: async (key) => log.push(["press", key]),
  };
  const screen = {
    bounds: () => driver.monitor(),
    cursor: () => driver.cursor(),
    focus: async () => String((await driver.focusedWindow())?.id || ""),
    frame: async () => "data:image/jpeg;base64,ZmFrZQ==",
    crop: async () => "data:image/png;base64,ZmFrZQ==",
  };
  const atspi = {
    snapshot: async () => ({
      snapshot_id: "snap1",
      window: { id: 3, appid: "zen" },
      atspi_available: true,
      focused_index: 0,
      truncated: false,
      elements: [
        {
          index: 0,
          role: "button",
          name: "Open tab",
          bounds: { x: 2000, y: 100, width: 100, height: 40 },
          center_x: 2050,
          center_y: 120,
          states: ["enabled"],
          editable: false,
          actions: ["click"],
        },
        {
          index: 1,
          role: "button",
          name: "Delete account",
          bounds: { x: 2200, y: 100, width: 140, height: 40 },
          center_x: 2270,
          center_y: 120,
          states: ["enabled"],
          editable: false,
          actions: ["click"],
        },
      ],
    }),
    resolveElement: ({ elementIndex }) => ({
      element: {
        index: elementIndex,
        role: "button",
        name: "Open tab",
        center_x: 2050,
        center_y: 120,
        bounds: { x: 2000, y: 100, width: 100, height: 40 },
      },
    }),
    performAction: async ({ elementIndex }) => {
      log.push(["atspi_action", elementIndex]);
      return { ok: true, action: "click" };
    },
    setValue: async ({ elementIndex, text }) => {
      log.push(["atspi_set_value", elementIndex, text]);
      return { ok: true, verified: true, readback: text };
    },
  };
  const ocr = {
    findText: async ({ query }) => ({
      query,
      matches: [
        {
          text: query,
          x: 2300,
          y: 300,
          width: 80,
          height: 24,
          center_x: 2340,
          center_y: 312,
          confidence: 0.95,
        },
      ],
      total_lines: 3,
    }),
    scan: async () => ({
      boxes: [{ text: "Hello", x: 2000, y: 100, width: 50, height: 20 }],
    }),
    close() {},
  };
  const grimCalls = [];
  const exec = (file, args, opts, cb) => {
    grimCalls.push([file, args]);
    cb(null, Buffer.from("fake-jpeg"));
  };
  return { driver, screen, atspi, ocr, exec, log, grimCalls };
}

test("Raw computer use tools work cleanly over MCP server JSON-RPC 2.0", async () => {
  const f = fakeFixture();
  const desktop = createDesktopTools({
    ...f,
    pool: null,
    hud: null,
    delay: async () => {},
  });
  const server = createServer({ desktop });

  const init = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assert.equal(init.result.serverInfo.name, "opensky-mcp");
  assert.equal(
    await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
    null,
  );
  const list = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.equal(list.result.tools.length, TOOLS.length);

  // desktop_windows
  const winsRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "desktop_windows", arguments: { app_id: "zen" } },
  });
  const wins = JSON.parse(winsRes.result.content[0].text);
  assert.equal(wins.windows.length, 1);
  assert.equal(wins.active_monitor, "DP-1");

  // desktop_screenshot tightly cropped to window + save_path mode
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-shot-"));
  try {
    const shotRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "desktop_screenshot",
        arguments: { target: "window", window_id: 3 },
      },
    });
    assert.equal(shotRes.result.content.length, 2);
    assert.equal(shotRes.result.content[1].type, "image");
    assert.equal(f.grimCalls[0][1][1], "1925,44 1200x900");

    const outPath = path.join(dir, "win.jpg");
    const savedRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "desktop_screenshot",
        arguments: { target: "window", window_id: 3, save_path: outPath },
      },
    });
    assert.equal(savedRes.result.content.length, 1);
    assert.ok(fs.existsSync(outPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // desktop_input via AT-SPI element_index, OCR text, and focus guard rejection
  await desktop.desktopInput({ action: "click", element_index: 0 });
  assert.deepEqual(f.log.at(-2), ["move", { x: 2050, y: 120 }]);
  await desktop.desktopInput({ action: "click", text: "Login", window_id: 3 });
  assert.deepEqual(f.log.at(-2), ["move", { x: 2340, y: 312 }]);
  await assert.rejects(
    desktop.desktopInput({ action: "type", text: "ls", window_id: 9 }),
    /not focused/,
  );

  // desktop_batch with auto_focus + post-batch window_screenshot
  const batch = await desktop.desktopBatch({
    window_id: 9,
    auto_focus: true,
    steps: [
      { action: "type", text: "echo hi" },
      { action: "press", key: "enter" },
    ],
    observe: "window_screenshot",
  });
  assert.equal(batch.completed, 2);
  assert.ok(batch._image);
  assert.ok(
    f.log.some(
      ([op, a, id]) => op === "windowAction" && a === "focus" && id === 9,
    ),
  );
});

test("opensky_do handles zero-token local commands, delegated worker reports, and approval gates", async () => {
  const f = fakeFixture();
  let mode = "safe";
  class FakeClient {
    constructor(_, callbacks) {
      this.cb = callbacks;
    }
    async ask() {
      const frame = await this.cb.frame();
      assert.ok(frame.startsWith("data:image/jpeg;base64,"));
      const hint = await this.cb.observe(frame);
      assert.match(hint, /Delete account/);
      if (mode === "safe") {
        await this.cb.act([{ action: "click", x: 51, y: 83 }]);
        this.cb.done("Clicked Open tab and confirmed the page loaded.");
      } else if (mode === "risky") {
        try {
          // Coordinates land inside "Delete account" button (x=2270 -> ~137/1000, y=120 -> 83/1000).
          await this.cb.act([{ action: "click", x: 137, y: 83 }]);
        } catch (e) {
          this.cb.error(e.message);
        }
      }
    }
    close() {}
    interrupt() {}
  }
  const desktop = createDesktopTools({
    ...f,
    pool: null,
    hud: null,
    delay: async () => {},
    select: () => ({
      id: "chatgpt",
      model: "gpt-6.1-terra",
      key: "",
      Client: FakeClient,
      options: {},
    }),
  });

  // 1. Zero-token local command bypasses model completely
  const local = await desktop.openskyDo({ task: "scroll down 200" });
  assert.equal(local.status, "done");
  assert.equal(local.zero_token_local, true);

  // 2. Delegated safe job executes and reports cleanly without returning image blobs
  const done = await desktop.openskyDo({
    task: "Click submit and report result",
  });
  assert.equal(done.status, "done");
  assert.equal(done.rounds, 1);
  assert.match(done.summary, /page loaded/);
  assert.equal(done._image, undefined);

  // 3. Risky AT-SPI button ("Delete account") is blocked under approval: "matters"
  mode = "risky";
  const blocked = await desktop.openskyDo({ task: "Delete the account" });
  assert.equal(blocked.status, "needs_approval");
  assert.equal(blocked.pending_approval.reason, "delete");
  assert.equal(blocked.pending_approval.control.name, "Delete account");

  // 4. opensky_inspect is strictly read-only
  const inspectDesktop = createDesktopTools({
    ...f,
    pool: null,
    hud: null,
    delay: async () => {},
    select: () => ({
      id: "chatgpt",
      model: "gpt-6.1-terra",
      key: "",
      Client: class {
        constructor(_, cb) {
          this.cb = cb;
        }
        async ask() {
          await this.cb.frame();
          this.cb.done("The login button is aligned properly.");
        }
        close() {}
      },
      options: {},
    }),
  });
  const qa = await inspectDesktop.openskyInspect({
    question: "Check button alignment",
    window_id: 3,
  });
  assert.equal(qa.status, "done");
  assert.match(qa.answer, /aligned properly/);
  assert.equal(qa._image, undefined);
});

test("WorkerPool keeps Codex warm across calls and reuses multi-turn session_id", async () => {
  let spawns = 0;
  let threadSeq = 0;
  const rpcs = [];
  class FakeTransport {
    constructor() {
      spawns++;
      this.closed = false;
    }
    async account() {
      rpcs.push("account");
      return true;
    }
    async request(method, params) {
      rpcs.push(method);
      if (method === "model/list") {
        return {
          data: [
            {
              model: "gpt-6.1-terra",
              inputModalities: ["text", "image"],
              isDefault: false,
            },
          ],
        };
      }
      if (method === "thread/start") {
        return { thread: { id: "thr_" + ++threadSeq } };
      }
      if (method === "turn/start") {
        const turnId = "turn_" + rpcs.length;
        queueMicrotask(() => {
          this.onEvent?.({
            method: "item/agentMessage/delta",
            params: {
              threadId: params.threadId,
              turnId,
              delta: "Reply to: " + params.input.at(-1).text,
            },
          });
          this.onEvent?.({
            method: "turn/completed",
            params: {
              threadId: params.threadId,
              turn: { id: turnId, status: "completed" },
            },
          });
        });
        return { turn: { id: turnId } };
      }
      return {};
    }
    send() {}
    close() {
      this.closed = true;
    }
  }
  const pool = new WorkerPool({ Transport: FakeTransport, idleMs: 60_000 });
  try {
    const t1 = await pool.runTurn({
      prompt: "First check",
      frame: async () => "data:image/jpeg;base64,ZmFrZQ==",
    });
    assert.equal(spawns, 1);
    assert.equal(t1.server_warm, false);
    assert.equal(t1.session_reused, false);
    assert.equal(t1.session_turns, 1);
    assert.match(t1.text, /First check/);

    const t2 = await pool.runTurn({
      prompt: "Follow up",
      sessionId: t1.session_id,
      frame: async () => "data:image/jpeg;base64,ZmFrZQ==",
    });
    assert.equal(spawns, 1);
    assert.equal(t2.server_warm, true);
    assert.equal(t2.session_reused, true);
    assert.equal(t2.session_turns, 2);
    assert.equal(t2.session_id, t1.session_id);
    assert.equal(rpcs.filter((m) => m === "thread/start").length, 1);
    assert.equal(pool.listSessions().length, 1);
    assert.equal(pool.closeSession(t1.session_id), true);
    assert.equal(pool.listSessions().length, 0);
  } finally {
    pool.close();
  }
});

test("VisualDiff computes pixel percent and global changed_bounds accurately", () => {
  const mk = (fill, patch) => {
    const data = new Uint8ClampedArray(10 * 10 * 4);
    for (let i = 0; i < 100; i++) {
      data[i * 4] = fill;
      data[i * 4 + 1] = fill;
      data[i * 4 + 2] = fill;
      data[i * 4 + 3] = 255;
    }
    if (patch) {
      for (let y = patch.y; y < patch.y + patch.h; y++)
        for (let x = patch.x; x < patch.x + patch.w; x++)
          data[(y * 10 + x) * 4] = 250;
    }
    return { width: 10, height: 10, data };
  };
  const base = mk(20);
  const same = diffImages(base, mk(20), {
    originX: 1920,
    originY: 0,
    scale: 0.5,
  });
  assert.equal(same.changed, false);
  assert.equal(same.changed_percent, 0);
  assert.equal(same.changed_bounds, null);

  const moved = diffImages(base, mk(20, { x: 2, y: 3, w: 4, h: 2 }), {
    originX: 1920,
    originY: 0,
    scale: 0.5,
  });
  assert.equal(moved.changed, true);
  assert.equal(moved.changed_pixels, 8);
  assert.equal(moved.changed_percent, 8);
  assert.deepEqual(moved.changed_bounds, {
    x: 1924,
    y: 6,
    width: 8,
    height: 4,
  });
});

test("Reactive desktop_wait_for streams Mango watch events and HUD kill-switch aborts active jobs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-live-"));
  const mangoSock = path.join(dir, "mango.sock");
  const srv = net.createServer((conn) => {
    conn.setEncoding("utf8");
    conn.on("data", (d) => {
      if (d.includes("watch all-clients")) {
        setTimeout(() => {
          conn.write(
            JSON.stringify({
              clients: [
                {
                  id: 77,
                  pid: 9999,
                  appid: "calculator",
                  title: "Calculator",
                  monitor: "DP-1",
                  tags: [1],
                  x: 2000,
                  y: 100,
                  width: 400,
                  height: 500,
                  is_focused: true,
                  is_visible: true,
                },
              ],
            }) + "\n",
          );
        }, 25);
      }
    });
  });
  await new Promise((r) => srv.listen(mangoSock, r));

  const hudEvents = [];
  const hudEnv = { XDG_RUNTIME_DIR: dir, MANGO_INSTANCE_SIGNATURE: mangoSock };
  const hudHost = createHudHost({
    env: hudEnv,
    onEvent: (e) => hudEvents.push(e),
  });
  const f = fakeFixture();
  const desktop = createDesktopTools({
    ...f,
    env: hudEnv,
    pool: null,
    delay: async () => {},
  });

  try {
    // 1. Reactive Mango window_open wait wakes up from Unix socket stream
    const waited = await desktop.desktopWaitFor({
      condition: "window_open",
      app_id: "calculator",
      timeout_ms: 2000,
    });
    assert.equal(waited.matched, true);
    assert.equal(waited.reactive_stream, true);
    assert.equal(waited.window.id, 77);

    // 2. Clean grounding map + native-DPI zoom in desktop_screenshot
    const zoomed = await desktop.desktopScreenshot({
      zoom: { x: 2000, y: 100, width: 300, height: 200 },
      include_targets: "both",
      window_id: 3,
    });
    assert.equal(zoomed.scale, 1);
    assert.equal(zoomed.grounding.count, 3);
    assert.equal(zoomed.grounding.snapshot_id, "snap1");

    // 3. HUD bridge delivers live marks & signalStopAll cancels an active wait!
    await desktop.desktopInput({ action: "click", x: 2050, y: 120 });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(hudEvents.some((e) => e.event === "mark"));

    const hangingWait = desktop.desktopWaitFor({
      condition: "window_open",
      app_id: "never-opens",
      timeout_ms: 10_000,
    });
    await new Promise((r) => setTimeout(r, 40));
    const signaled = await signalStopAll(hudEnv);
    assert.equal(signaled, 1);
    await assert.rejects(hangingWait, /Cancelled|Stopped/);
  } finally {
    desktop.close();
    hudHost.close();
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("desktop_clipboard supports read, write, list_types and safe paste_text with terminal auto-detect", async () => {
  const f = fakeFixture();
  let clip = "original-clip";
  const exec = (file, args, opts, cb) => {
    const child = {
      stderr: { destroy() {} },
      stdin: {
        on() {},
        end(data) {
          if (file === "wl-copy" && data)
            clip = Buffer.from(data).toString("utf8");
          if (file === "wl-paste" && args.includes("--list-types"))
            return cb(null, Buffer.from("text/plain;charset=utf-8\n"));
          if (file === "wl-paste") return cb(null, Buffer.from(clip));
          cb(null, Buffer.alloc(0));
        },
      },
    };
    return child;
  };
  const desktop = createDesktopTools({
    ...f,
    pool: null,
    hud: null,
    exec,
    delay: async () => {},
  });
  assert.deepEqual(
    (await desktop.desktopClipboard({ action: "list_types" })).types,
    ["text/plain;charset=utf-8"],
  );
  assert.equal(
    (await desktop.desktopClipboard({ action: "read" })).text,
    "original-clip",
  );
  const pasted = await desktop.desktopClipboard({
    action: "paste_text",
    text: "hello 🚀 multiline\nline2",
    window_id: 9,
    auto_focus: true,
  });
  assert.equal(pasted.shortcut, "primary+shift+v");
  assert.equal(pasted.clipboard_restored, true);
  assert.equal(clip, "original-clip");
});

test("opensky_do defaults pause_on_move to false so mouse motion does not abort", async () => {
  const { createRunner } = require("../app/headless/runner");
  let pos = { x: 100, y: 100 };
  let clicks = 0;
  const driver = {
    mango: true,
    typing: () => false,
    async move(p) {
      pos = { ...p };
    },
    async click() {
      clicks++;
    },
    async press() {},
    async type() {},
  };
  let reads = 0;
  const screen = {
    bounds: async () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
    cursor: async () => {
      // Simulate user moving mouse across the screen mid-action!
      reads++;
      if (reads === 2) pos = { x: 800, y: 800 };
      return { ...pos };
    },
  };
  const noPause = createRunner({
    driver,
    screen,
    platform: "linux",
    pauseOnMove: false,
    delay: async () => {},
  });
  await noPause.act([
    { action: "click", x: 500, y: 500, effect: "none" },
    { action: "type", text: "ok", effect: "none" },
  ]);
  assert.equal(clicks, 1);
  assert.deepEqual(pos, { x: 500, y: 500 });

  reads = 0;
  const withPause = createRunner({
    driver,
    screen,
    platform: "linux",
    pauseOnMove: true,
    delay: async () => {},
  });
  await assert.rejects(
    withPause.act([{ action: "click", x: 500, y: 500, effect: "none" }]),
    /Paused/,
  );
});
