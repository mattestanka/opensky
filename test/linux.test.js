const { test } = require("node:test");
const assert = require("node:assert/strict");
const { linux, chord } = require("../app/linux");
const hypr = {
  HYPRLAND_INSTANCE_SIGNATURE: "test",
  WAYLAND_DISPLAY: "wayland-1",
};
test("X11 reads the actual keyboard focus and rejects ambiguous window IDs", async () => {
  const controller = new AbortController();
  let output = "6291463\n";
  const driver = linux({}, async (file, args, input, signal) => {
    assert.equal(file, "xdotool");
    assert.deepEqual(args, ["getwindowfocus", "-f"]);
    assert.equal(input, undefined);
    assert.equal(signal, controller.signal);
    return Buffer.from(output);
  });
  assert.equal(await driver.keyboardTarget(controller.signal), "6291463");
  for (output of ["", "0", "1", "11\n22", "-42", "4294967296", "unknown"])
    assert.equal(await driver.keyboardTarget(controller.signal), null);
});
test("map a rotated, fractional-scale Hyprland monitor to logical coordinates", async () => {
  const output = {
    name: "DP-2",
    x: 12,
    y: 34,
    width: 2400,
    height: 1800,
    scale: 1.5,
    transform: 1,
  };
  const driver = linux(hypr, async () => JSON.stringify([output]));
  assert.deepEqual(await driver.monitor(), {
    name: "DP-2",
    x: 12,
    y: 34,
    width: 1200,
    height: 1600,
  });
  await assert.rejects(
    linux(hypr, async () => "[{},{}]").monitor(),
    /single active output/,
  );
});
test("Hyprland dispatch accepts integer coordinates only and keeps text on stdin", async () => {
  const calls = [];
  const driver = linux(hypr, async (...args) => {
    calls.push(args);
    return "ok";
  });
  const { signal } = new AbortController();
  await driver.move({ x: -42, y: 55 });
  await driver.type("--help $(id)", signal);
  await driver.press("primary+shift+v");
  await driver.click({}, "left", 2);
  await driver.scroll(-600);
  await assert.rejects(driver.move({ x: "0);", y: 20 }));
  assert.deepEqual(calls, [
    ["hyprctl", ["dispatch", "hl.dsp.cursor.move({ x = -42, y = 55 })"]],
    ["wtype", ["-"], "--help $(id)", signal],
    [
      "wtype",
      ["-M", "ctrl", "-M", "shift", "-k", "v", "-m", "shift", "-m", "ctrl"],
    ],
    ["wlrctl", ["pointer", "click", "left"]],
    ["wlrctl", ["pointer", "click", "left"]],
    ["wlrctl", ["pointer", "scroll", "-6", "0"]],
  ]);
});
test("X11 uses xdotool, other Wayland compositors never fall through to X11 input", async () => {
  const calls = [];
  const exec = async (...args) => calls.push(args);
  const driver = linux({}, exec);
  const { signal } = new AbortController();
  await driver.press("alt+tab", signal);
  await driver.type("hello", signal);
  await assert.rejects(
    linux({ WAYLAND_DISPLAY: "wayland-0" }, exec).type("no"),
    /Hyprland/,
  );
  assert.deepEqual(calls, [
    ["xdotool", ["key", "--clearmodifiers", "alt+Tab"], undefined, signal],
    ["xdotool", ["type", "--delay", "0", "--file", "-"], "hello", signal],
  ]);
  for (const name of ["ctrl+--help", "__proto__", "a+b", "alt+"])
    assert.throws(() => chord(name));
});
test("X11 never starts a cancelled shortcut or retries a failed key", async () => {
  const driver = linux({}, assert.fail);
  await assert.rejects(driver.press("alt+tab", AbortSignal.abort()), /aborted/);
  const calls = [];
  const broken = linux({}, async (_, args) => {
    calls.push(args);
    throw Error("Helper failed");
  });
  await assert.rejects(
    broken.press("enter", new AbortController().signal),
    /Helper failed/,
  );
  assert.deepEqual(calls, [["key", "--clearmodifiers", "Return"]]);
});
test("meta maps to logo for wtype on Hyprland and stays super for xdotool on X11", async () => {
  const hyprCalls = [];
  const hyprDriver = linux(hypr, async (...args) => {
    hyprCalls.push(args);
    return "ok";
  });
  await hyprDriver.press("meta+shift+enter");
  assert.deepEqual(hyprCalls, [
    [
      "wtype",
      [
        "-M",
        "logo",
        "-M",
        "shift",
        "-k",
        "Return",
        "-m",
        "shift",
        "-m",
        "logo",
      ],
    ],
  ]);

  const x11Calls = [];
  const x11Driver = linux({}, async (...args) => x11Calls.push(args));
  await x11Driver.press("meta+d");
  assert.deepEqual(x11Calls, [
    ["xdotool", ["key", "--clearmodifiers", "super+d"], undefined, undefined],
  ]);
});
test("Mango uses mmsg and ydotool for monitors, pointer, clicks, scroll, keys, capture and focus", async () => {
  const mangoEnv = {
    MANGO_INSTANCE_SIGNATURE: "/run/user/1000/mango.sock",
    WAYLAND_DISPLAY: "wayland-0",
  };
  let pos = { x: 100, y: 200 };
  let focusedClient = { id: 11, pid: process.pid + 5, appid: "zen" };
  const calls = [];
  const driver = linux(
    mangoEnv,
    async (file, args, stdin) => {
      calls.push([file, args, stdin]);
      if (file === "mmsg" && args[1] === "all-monitors")
        return JSON.stringify({
          monitors: [
            {
              name: "DP-1",
              active: false,
              x: 1920,
              y: 0,
              width: 2560,
              height: 1440,
            },
            {
              name: "DP-2",
              active: true,
              x: 0,
              y: 323,
              width: 1920,
              height: 1080,
            },
          ],
        });
      if (file === "mmsg" && args[1] === "cursorpos")
        return JSON.stringify(pos);
      if (file === "mmsg" && args[1] === "focusing-client")
        return JSON.stringify(focusedClient);
      if (file === "mmsg" && args[0] === "dispatch")
        return JSON.stringify({ success: true });
      if (file === "ydotool" && args[0] === "mousemove" && args[1] === "--") {
        pos = {
          x: pos.x + Number(args[2]) * 2,
          y: pos.y + Number(args[3]) * 2,
        };
      }
      return Buffer.from("img");
    },
    (bin) => bin === "ydotool" || bin === "wtype" || bin === "grim",
  );
  assert.equal(driver.mango, true);
  assert.equal(driver.hypr, false);
  const mon = await driver.monitor();
  assert.deepEqual(mon, {
    name: "DP-2",
    x: 0,
    y: 323,
    width: 1920,
    height: 1080,
  });
  assert.deepEqual(driver.bounds, mon);
  assert.equal(await driver.keyboardTarget(), "11");
  assert.deepEqual(driver.frontApp(), {
    id: "zen",
    name: "zen",
    pid: process.pid + 5,
  });
  const { cost } = require("../app/controls/cost");
  assert.equal(
    cost(
      { action: "press", text: "enter", effect: "none" },
      { app: driver.frontApp(), platform: "linux" },
    ),
    null,
  );
  focusedClient = { id: 14, pid: process.pid + 6, appid: "ghostty" };
  assert.equal(await driver.keyboardTarget(), "14");
  assert.equal(
    cost(
      { action: "press", text: "enter", effect: "none" },
      { app: driver.frontApp(), platform: "linux" },
    ),
    "run",
  );
  focusedClient = { id: 12, pid: process.pid, appid: "electron" };
  assert.equal(await driver.keyboardTarget(), null);
  assert.equal(driver.frontApp(), null);
  focusedClient = { id: 13, pid: process.pid + 5, appid: "Opensky" };
  assert.equal(await driver.keyboardTarget(), null);
  focusedClient = { error: "no focused client" };
  assert.equal(await driver.keyboardTarget(), null);
  await driver.frame(mon);
  await driver.crop(mon, { x: 500, y: 0, w: 500, h: 500 });
  await driver.move({ x: 300, y: 400 });
  assert.deepEqual(pos, { x: 300, y: 400 });
  await driver.click(null, "left", 2);
  await driver.click(null, "right", 1);
  await driver.click(null, "middle", 1);
  await driver.scroll(300);
  await driver.press("primary+c");
  await driver.type("hi");
  await driver.release();
  await assert.rejects(
    driver.move({ x: 10, y: 10 }, AbortSignal.abort()),
    /aborted/,
  );
  assert.deepEqual(
    calls.filter(
      ([f, a]) =>
        !(f === "mmsg" && (a[1] === "cursorpos" || a[1] === "focusing-client")),
    ),
    [
      ["mmsg", ["get", "all-monitors"], undefined],
      [
        "grim",
        ["-o", "DP-2", "-s", "0.75", "-t", "jpeg", "-q", "78", "-"],
        undefined,
      ],
      [
        "grim",
        ["-g", "960,323 960x540", "-t", "png", "-l", "1", "-"],
        undefined,
      ],
      ["ydotool", ["mousemove", "--", "100", "100"], undefined],
      ["ydotool", ["click", "-r", "2", "0xC0"], undefined],
      ["ydotool", ["click", "0xC1"], undefined],
      ["ydotool", ["click", "0xC2"], undefined],
      ["ydotool", ["mousemove", "-w", "--", "0", "-3"], undefined],
      [
        "ydotool",
        ["key", "-d", "12", "29:1", "46:1", "46:0", "29:0"],
        undefined,
      ],
      ["ydotool", ["type", "-d", "4", "-H", "4", "-f", "-"], "hi"],
      ["mmsg", ["get", "all-monitors"], undefined],
      ["mmsg", ["get", "all-clients"], undefined],
      ["mmsg", ["dispatch", "focuslast"], undefined],
    ],
  );
});
test("Mango ydotool keyboard handles Unicode via clipboard restore, releases modifiers on abort, and supports cross-monitor focus", async () => {
  const mangoEnv = {
    MANGO_INSTANCE_SIGNATURE: "/run/user/1000/mango.sock",
    WAYLAND_DISPLAY: "wayland-0",
  };
  const calls = [];
  let clip = "previous-clip";
  const driver = linux(
    mangoEnv,
    async (file, args, stdin, signal) => {
      calls.push([file, args, stdin]);
      if (file === "mmsg" && args[1] === "all-clients")
        return JSON.stringify({
          clients: [
            {
              id: 141,
              pid: 9999,
              appid: "zen",
              monitor: "DP-2",
              tags: [2],
              is_visible: false,
            },
          ],
        });
      if (file === "mmsg" && args[1] === "focusing-client")
        return JSON.stringify({
          id: 3,
          pid: 1111,
          appid: "t3",
          monitor: "DP-1",
        });
      if (file === "mmsg" && args[0] === "dispatch")
        return JSON.stringify({ success: true });
      if (file === "wl-paste") return Buffer.from(clip);
      if (file === "wl-copy") {
        clip = String(stdin);
        return Buffer.from("");
      }
      if (file === "ydotool" && signal) {
        return new Promise((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              const err = Error("aborted");
              err.code = "ABORT_ERR";
              reject(err);
            },
            { once: true },
          );
        });
      }
      return Buffer.from("");
    },
    (bin) => ["ydotool", "wl-copy", "wl-paste"].includes(bin),
  );
  await driver.windowAction("focus", 141);
  assert.deepEqual(
    calls
      .filter(([f, a]) => f === "mmsg" && a[0] === "dispatch")
      .map(([, a]) => a[1]),
    ["focusmon,DP-2", "view,2,0", "focusid,141"],
  );
  // workspace() reads active monitor + active_tags, and release() focuses
  // a visible non-Opensky window on the active monitor rather than jumping tags.
  const wsCalls = [];
  const wsDriver = linux(
    mangoEnv,
    async (file, args) => {
      wsCalls.push([file, args]);
      if (file === "mmsg" && args[1] === "all-monitors")
        return JSON.stringify({
          monitors: [
            {
              name: "DP-1",
              active: true,
              x: 1920,
              y: 0,
              width: 2560,
              height: 1440,
              active_tags: [2],
              active_client: { id: 55, appid: "zen" },
            },
          ],
        });
      if (file === "mmsg" && args[1] === "all-clients")
        return JSON.stringify({
          clients: [
            {
              id: 3,
              pid: 1111,
              appid: "T3Code",
              monitor: "DP-1",
              is_visible: false,
              is_minimized: false,
            },
            {
              id: 55,
              pid: 2222,
              appid: "zen",
              monitor: "DP-1",
              is_visible: true,
              is_minimized: false,
            },
          ],
        });
      return JSON.stringify({ success: true });
    },
    (bin) => bin === "ydotool",
  );
  assert.equal(await wsDriver.workspace(), "DP-1:2");
  await wsDriver.release();
  assert.ok(
    wsCalls.some(
      ([f, a]) => f === "mmsg" && a[0] === "dispatch" && a[1] === "focusid,55",
    ),
  );
  // Empty workspace: release() must NOT call focuslast (which jumps back to previous workspace).
  const emptyCalls = [];
  const emptyDriver = linux(
    mangoEnv,
    async (file, args) => {
      emptyCalls.push([file, args]);
      if (file === "mmsg" && args[1] === "all-monitors")
        return JSON.stringify({
          monitors: [
            {
              name: "DP-1",
              active: true,
              x: 1920,
              y: 0,
              width: 2560,
              height: 1440,
              active_tags: [2],
            },
          ],
        });
      if (file === "mmsg" && args[1] === "all-clients")
        return JSON.stringify({
          clients: [
            {
              id: 3,
              pid: 1111,
              appid: "T3Code",
              monitor: "DP-1",
              is_visible: false,
              is_minimized: false,
            },
          ],
        });
      return JSON.stringify({ success: true });
    },
    (bin) => bin === "ydotool",
  );
  assert.equal(await emptyDriver.release(), false);
  assert.equal(
    emptyCalls.some(([f, a]) => f === "mmsg" && a[0] === "dispatch"),
    false,
  );
  await driver.type("café");
  assert.equal(clip, "previous-clip");
  assert.ok(
    calls.some(
      ([f, a]) =>
        f === "ydotool" && a.join(" ") === "key -d 12 29:1 47:1 47:0 29:0",
    ),
  );
  const ctrl = new AbortController();
  const pending = driver.press("primary+t", ctrl.signal);
  ctrl.abort(Error("Cancelled"));
  await assert.rejects(pending);
  assert.ok(
    calls.some(
      ([f, a]) => f === "ydotool" && a.join(" ") === "key -d 4 20:0 29:0",
    ),
  );
  // Fallback to wtype when ydotool is not installed on Mango
  const wtypeCalls = [];
  const wtypeOnly = linux(
    mangoEnv,
    async (file, args, stdin) => {
      wtypeCalls.push([file, args, stdin]);
      return Buffer.from("");
    },
    (bin) => bin === "wtype" || bin === "wlrctl",
  );
  await wtypeOnly.press("primary+t");
  await wtypeOnly.type("ok");
  assert.deepEqual(wtypeCalls, [
    ["wtype", ["-M", "ctrl", "-k", "t", "-m", "ctrl"], undefined],
    ["wtype", ["-"], "ok"],
  ]);
});
test("Mango prefers unprivileged wlrctl when installed and handles boundary stalls", async () => {
  const mangoEnv = {
    MANGO_INSTANCE_SIGNATURE: "/run/user/1000/mango.sock",
    WAYLAND_DISPLAY: "wayland-0",
  };
  let pos = { x: 50, y: 60 };
  const calls = [];
  const driver = linux(
    mangoEnv,
    async (file, args) => {
      calls.push([file, args]);
      if (file === "mmsg" && args[1] === "cursorpos")
        return JSON.stringify(pos);
      if (file === "wlrctl" && args[1] === "move") {
        pos = {
          x: Math.min(100, pos.x + Number(args[2])),
          y: Math.min(100, pos.y + Number(args[3])),
        };
      }
      return "";
    },
    (bin) => bin === "wlrctl" || bin === "ydotool",
  );
  await driver.move({ x: 90, y: 80 });
  assert.deepEqual(pos, { x: 90, y: 80 });
  await driver.move({ x: 500, y: 500 });
  assert.deepEqual(pos, { x: 100, y: 100 });
  await driver.click(null, "left", 2);
  await driver.scroll(-200);
  assert.deepEqual(
    calls.filter(([f]) => f === "wlrctl"),
    [
      ["wlrctl", ["pointer", "move", "40", "20"]],
      ["wlrctl", ["pointer", "move", "410", "420"]],
      ["wlrctl", ["pointer", "move", "400", "400"]],
      ["wlrctl", ["pointer", "click", "left"]],
      ["wlrctl", ["pointer", "click", "left"]],
      ["wlrctl", ["pointer", "scroll", "-2", "0"]],
    ],
  );
  const missing = linux(
    mangoEnv,
    async () => "",
    () => false,
  );
  await assert.rejects(
    missing.click(null, "left", 1),
    /Install wlrctl or ydotool/,
  );
});
