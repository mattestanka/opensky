// Linux input is deliberately unprivileged. Never interpolate a prompt into a shell.
const { execFile, spawn } = require("node:child_process");
const { accessSync, constants } = require("node:fs");
const net = require("node:net");
const { homedir } = require("node:os");
const path = require("node:path");
const { gnome, isGnomeWayland } = require("./gnome");
const { normalizeShortcut } = require("./commands");
const { waylandCommands, scrollSteps } = require("./wayland");

function available(file, env = process.env) {
  return (env.PATH || "").split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      accessSync(path.join(dir, file), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function mangoSocket(sock, command, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sock);
    let data = "";
    let settled = false;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      client.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => done(signal.reason || Error("Cancelled"));
    const timer = setTimeout(() => done(Error("Mango IPC timed out.")), 3000);
    signal?.addEventListener("abort", onAbort, { once: true });
    client.setEncoding("utf8");
    client.on("connect", () => client.write(command + "\n"));
    client.on("data", (chunk) => {
      data += chunk;
    });
    client.on("end", () => done(null, data));
    client.on("error", (error) => done(error));
  });
}

function run(file, args, stdin, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        encoding: "buffer",
        timeout: 6000,
        maxBuffer: 48 * 1024 * 1024,
        signal,
      },
      (error, out) => {
        // execFile reports an abort before the helper exits. Its key events
        // must finish before the caller can safely release a partial chord.
        if (signal?.aborted && error?.code === "ABORT_ERR")
          return child.once("close", () => reject(signal.reason));
        if (signal?.aborted) return reject(signal.reason);
        if (error)
          return reject(
            Error(
              error.code === "ENOENT"
                ? "Install " + file + " to use this command."
                : file + " failed. Check your desktop session and permissions.",
            ),
          );
        resolve(out);
      },
    );
    // The clipboard owner outlives wl-copy and inherits its stderr pipe.
    if (file === "wl-copy") child.stderr.destroy();
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}
const symbols = {
  enter: "Return",
  tab: "Tab",
  backspace: "BackSpace",
  space: "space",
  escape: "Escape",
  delete: "Delete",
  home: "Home",
  end: "End",
  left: "Left",
  up: "Up",
  down: "Down",
  right: "Right",
  pageup: "Prior",
  pagedown: "Next",
  "-": "minus",
  "=": "equal",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "[": "bracketleft",
  "]": "bracketright",
};
const modifiers = {
  ctrl: "ctrl",
  primary: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "super",
};
// Standard Linux evdev keycodes (input-event-codes.h) used by ydotool on Mango
// so shortcuts send real physical keycodes instead of wtype's synthetic keymap
// (which maps the first key to keycode 1 / KEY_ESC and trips compositor binds).
const evdevModifiers = {
  ctrl: 29,
  alt: 56,
  shift: 42,
  super: 125,
};
const evdevKeys = {
  1: 2,
  2: 3,
  3: 4,
  4: 5,
  5: 6,
  6: 7,
  7: 8,
  8: 9,
  9: 10,
  0: 11,
  minus: 12,
  equal: 13,
  BackSpace: 14,
  Tab: 15,
  q: 16,
  w: 17,
  e: 18,
  r: 19,
  t: 20,
  y: 21,
  u: 22,
  i: 23,
  o: 24,
  p: 25,
  bracketleft: 26,
  bracketright: 27,
  Return: 28,
  a: 30,
  s: 31,
  d: 32,
  f: 33,
  g: 34,
  h: 35,
  j: 36,
  k: 37,
  l: 38,
  z: 44,
  x: 45,
  c: 46,
  v: 47,
  b: 48,
  n: 49,
  m: 50,
  comma: 51,
  period: 52,
  slash: 53,
  space: 57,
  Escape: 1,
  Home: 102,
  Up: 103,
  Prior: 104,
  Left: 105,
  Right: 106,
  End: 107,
  Down: 108,
  Next: 109,
  Delete: 111,
};
function chord(value) {
  const parts = normalizeShortcut(value)
    .split("+")
    .map((s) => s.trim());
  const key = parts.pop();
  if (
    parts.length > 4 ||
    parts.some((k) => !Object.hasOwn(modifiers, k)) ||
    (!/^[a-z0-9]$/.test(key) && !Object.hasOwn(symbols, key))
  )
    throw Error("Unsupported shortcut");
  return { mods: parts.map((k) => modifiers[k]), key: symbols[key] || key };
}
const apps = {
  files: ["xdg-open", homedir()],
  browser: ["xdg-open", "https://www.google.com"],
  mail: ["xdg-email"],
  calculator: ["gnome-calculator"],
  calendar: ["gnome-calendar"],
  notes: ["obsidian"],
  chrome: ["chromium"],
  music: ["spotify"],
  spotify: ["spotify"],
  slack: ["slack"],
  camera: ["snapshot"],
  settings: ["omarchy-menu"],
  textedit: ["gnome-text-editor"],
  notepad: ["gnome-text-editor"],
};
const gnomeApps = { ...apps, settings: ["gnome-control-center"] };
function launch(name, list = apps) {
  if (!Object.hasOwn(list, name)) throw Error("Unknown Linux application");
  const [bin, ...args] = list[name];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: "ignore", detached: true });
    child.once("error", () =>
      reject(Error("Could not open " + bin + ". Is it installed?")),
    );
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
function linux(
  env = process.env,
  exec = run,
  has = (bin) => available(bin, env),
) {
  if (isGnomeWayland(env)) {
    const driver = gnome();
    return {
      ...driver,
      launch: (name) => launch(name, gnomeApps),
      async press(value) {
        const names = normalizeShortcut(value).split("+");
        chord(names.join("+"));
        await driver.press(names);
      },
    };
  }
  const hypr = Boolean(env.HYPRLAND_INSTANCE_SIGNATURE);
  const mango = Boolean(env.MANGO_INSTANCE_SIGNATURE) && !hypr;
  let mangoGain = null;
  let mangoBounds = null;
  let mangoFront = null;
  let useMangoSocket = exec === run && Boolean(env.MANGO_INSTANCE_SIGNATURE);
  function rememberMangoFocus(client) {
    const id = client?.id;
    const pid = client?.pid;
    const appid = typeof client?.appid === "string" ? client.appid.trim() : "";
    if (
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      pid === process.pid ||
      appid.toLowerCase().includes("opensky")
    ) {
      mangoFront = null;
      return null;
    }
    mangoFront = appid ? { id: appid, name: appid, pid } : null;
    return String(id);
  }
  function pointerTool() {
    if (env.OPENSKY_MANGO_POINTER === "wlrctl") return "wlrctl";
    if (env.OPENSKY_MANGO_POINTER === "ydotool") return "ydotool";
    if (has("wlrctl")) return "wlrctl";
    if (has("ydotool")) return "ydotool";
    throw Error("Install wlrctl or ydotool to use this command.");
  }
  function keyboardTool() {
    if (env.OPENSKY_MANGO_KEYBOARD === "wtype") return "wtype";
    if (env.OPENSKY_MANGO_KEYBOARD === "ydotool") return "ydotool";
    if (has("ydotool")) return "ydotool";
    if (has("wtype")) return "wtype";
    throw Error("Install ydotool or wtype to use this command.");
  }
  function supported() {
    if (!hypr && !mango && env.WAYLAND_DISPLAY)
      throw Error("Input requires GNOME, Hyprland, Mango or an X11 session.");
  }
  async function dispatch(expr) {
    const output = await exec("hyprctl", ["dispatch", expr]);
    if (output.toString().trim() !== "ok")
      throw Error("Hyprland rejected the action. Check your Hyprland version.");
  }
  async function mangoIpc(args, signal) {
    signal?.throwIfAborted();
    if (useMangoSocket) {
      try {
        return await mangoSocket(
          env.MANGO_INSTANCE_SIGNATURE,
          args.join(" "),
          signal,
        );
      } catch (error) {
        if (signal?.aborted) throw signal.reason || error;
        useMangoSocket = false;
      }
    }
    return (await exec("mmsg", args, undefined, signal)).toString();
  }
  async function mangoJson(args, label, signal) {
    let parsed;
    try {
      parsed = JSON.parse(await mangoIpc(args, signal));
    } catch {
      throw Error("Cannot read " + label + ".");
    }
    if (parsed && typeof parsed.error === "string")
      throw Error("Mango rejected the action.");
    return parsed;
  }
  async function mangoCursor(signal) {
    const { x, y } = await mangoJson(
      ["get", "cursorpos"],
      "the Mango pointer",
      signal,
    );
    if (!Number.isFinite(x) || !Number.isFinite(y))
      throw Error("Cannot read the Mango pointer.");
    return { x, y };
  }
  const driver = {
    hypr,
    mango,
    get bounds() {
      return mangoBounds;
    },
    frontApp: () => mangoFront,
    wayland: waylandCommands(env, exec),
    launch,
    typing: () => false,
    // Ask the compositor or X for the actual input focus so keystrokes never
    // reach a window that took focus after approval.
    keyboardTarget: mango
      ? async (signal) => {
          let client;
          try {
            client = await mangoJson(
              ["get", "focusing-client"],
              "the Mango window",
              signal,
            );
          } catch (error) {
            if (signal?.aborted) throw signal.reason || error;
            mangoFront = null;
            return null;
          }
          return rememberMangoFocus(client);
        }
      : env.WAYLAND_DISPLAY || hypr
        ? undefined
        : async (signal) => {
            const id = (
              await exec("xdotool", ["getwindowfocus", "-f"], undefined, signal)
            )
              .toString()
              .trim();
            // X11 reserves None (0) and PointerRoot (1) for non-window focus.
            return /^[1-9]\d{0,9}$/.test(id) &&
              Number(id) > 1 &&
              Number(id) <= 0xffffffff
              ? id
              : null;
          },
    async release(signal) {
      if (hypr) return dispatch("hl.dsp.focus({ last = true })");
      if (!mango) return;
      try {
        const [{ monitors }, { clients }] = await Promise.all([
          mangoJson(["get", "all-monitors"], "Mango monitors", signal),
          mangoJson(["get", "all-clients"], "Mango windows", signal),
        ]);
        const active =
          (Array.isArray(monitors) && monitors.find((m) => m.active)) ||
          monitors?.[0];
        if (active && Array.isArray(clients)) {
          const isOwn = (c) =>
            c.pid === process.pid ||
            String(c.appid || "")
              .toLowerCase()
              .includes("opensky");
          const visibleOnActive = clients.filter(
            (c) =>
              c &&
              c.monitor === active.name &&
              c.is_visible &&
              !c.is_minimized &&
              !isOwn(c),
          );
          const preferred =
            (active.active_client?.id != null &&
              visibleOnActive.find((c) => c.id === active.active_client.id)) ||
            visibleOnActive[0];
          if (preferred) {
            rememberMangoFocus(preferred);
            await mangoJson(
              ["dispatch", "focusid," + preferred.id],
              "Mango focus",
              signal,
            );
            return true;
          }
          // Empty workspace on active monitor: never call focuslast, because
          // Mango's focuslast jumps back to the previous workspace/monitor.
          mangoFront = null;
          return false;
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason || error;
      }
      await mangoJson(["dispatch", "focuslast"], "Mango focus", signal);
      return true;
    },
    async workspace(signal) {
      if (!mango) return null;
      try {
        const { monitors } = await mangoJson(
          ["get", "all-monitors"],
          "Mango monitors",
          signal,
        );
        const active =
          (Array.isArray(monitors) && monitors.find((m) => m.active)) ||
          monitors?.[0];
        if (!active?.name || !Array.isArray(active.active_tags)) return null;
        return active.name + ":" + active.active_tags.join(",");
      } catch (error) {
        if (signal?.aborted) throw signal.reason || error;
        return null;
      }
    },
    async cursor(signal) {
      if (mango) return mangoCursor(signal);
      const { x, y } = JSON.parse(await exec("hyprctl", ["-j", "cursorpos"]));
      if (!Number.isFinite(x) || !Number.isFinite(y))
        throw Error("Cannot read the Hyprland pointer.");
      return { x, y };
    },
    async monitor(signal) {
      if (mango) {
        const list = await driver.monitors(signal);
        const active = list.find((m) => m.active) || list[0];
        mangoBounds = {
          name: active.name,
          x: active.x,
          y: active.y,
          width: active.width,
          height: active.height,
        };
        return mangoBounds;
      }
      const monitors = JSON.parse(await exec("hyprctl", ["-j", "monitors"]));
      if (monitors.length !== 1)
        throw Error(
          "Hyprland control currently requires a single active output.",
        );
      const { x, y, width, height, scale, transform, name } = monitors[0];
      const rotated = transform % 2 === 1;
      return {
        name,
        x,
        y,
        width: Math.round((rotated ? height : width) / scale),
        height: Math.round((rotated ? width : height) / scale),
      };
    },
    async monitors(signal) {
      if (!mango) {
        const single = await driver.monitor(signal);
        return [{ ...single, active: true, scale: 1 }];
      }
      const { monitors } = await mangoJson(
        ["get", "all-monitors"],
        "Mango monitors",
        signal,
      );
      if (!Array.isArray(monitors) || !monitors.length)
        throw Error("Cannot read Mango monitors.");
      return monitors.map((m) => {
        const { x, y, width, height, name, active, scale } = m;
        if (
          typeof name !== "string" ||
          !name ||
          ![x, y, width, height].every(Number.isFinite) ||
          !(width > 0 && height > 0)
        )
          throw Error("Cannot read Mango monitors.");
        return {
          name,
          active: Boolean(active),
          x,
          y,
          width: Math.round(width),
          height: Math.round(height),
          scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
        };
      });
    },
    async windows(signal) {
      if (!mango) throw Error("Window listing requires Mango.");
      const { clients } = await mangoJson(
        ["get", "all-clients"],
        "Mango windows",
        signal,
      );
      return Array.isArray(clients) ? clients : [];
    },
    async focusedWindow(signal) {
      if (!mango) return null;
      try {
        const client = await mangoJson(
          ["get", "focusing-client"],
          "the Mango window",
          signal,
        );
        rememberMangoFocus(client);
        return client;
      } catch (error) {
        if (signal?.aborted) throw signal.reason || error;
        mangoFront = null;
        return null;
      }
    },
    async focusMonitor(name, signal) {
      if (!mango) throw Error("Monitor switching requires Mango.");
      if (typeof name !== "string" || !/^[\w.-]+$/.test(name))
        throw Error("Invalid monitor name.");
      return mangoJson(
        ["dispatch", "focusmon," + name],
        "Mango monitor focus",
        signal,
      );
    },
    async switchTag(tag, signal) {
      if (!mango) throw Error("Tag switching requires Mango.");
      const n = Number(tag);
      if (!Number.isSafeInteger(n) || n < 1 || n > 9)
        throw Error("Invalid tag number.");
      return mangoJson(["dispatch", `view,${n},0`], "Mango tag switch", signal);
    },
    async windowAction(action, id, args = [], signal) {
      if (!mango) throw Error("Window actions require Mango.");
      const safeInt = (v) => {
        const n = Number(v);
        if (!Number.isSafeInteger(n)) throw Error("Invalid window parameter.");
        return String(n);
      };
      const target = id != null ? ["client," + safeInt(id)] : [];
      switch (action) {
        case "focus": {
          if (id == null) throw Error("focus requires a window id.");
          const wid = safeInt(id);
          const clients = await driver.windows(signal).catch(() => []);
          const targetClient = clients.find((c) => c.id === Number(wid));
          if (targetClient?.monitor) {
            const focused = await driver.focusedWindow(signal);
            if (focused?.monitor !== targetClient.monitor) {
              await mangoJson(
                ["dispatch", "focusmon," + targetClient.monitor],
                "Mango monitor focus",
                signal,
              );
            }
            if (
              !targetClient.is_visible &&
              Array.isArray(targetClient.tags) &&
              Number.isSafeInteger(targetClient.tags[0])
            ) {
              await mangoJson(
                ["dispatch", `view,${targetClient.tags[0]},0`],
                "Mango tag switch",
                signal,
              );
            }
          }
          return mangoJson(
            ["dispatch", "focusid," + wid],
            "Mango focus",
            signal,
          );
        }
        case "focus_last":
          return mangoJson(["dispatch", "focuslast"], "Mango focus", signal);
        case "move":
          return mangoJson(
            [
              "dispatch",
              `movewin,${safeInt(args[0])},${safeInt(args[1])}`,
              ...target,
            ],
            "Mango window move",
            signal,
          );
        case "resize":
          return mangoJson(
            [
              "dispatch",
              `resizewin,${safeInt(args[0])},${safeInt(args[1])}`,
              ...target,
            ],
            "Mango window resize",
            signal,
          );
        case "toggle_floating":
          return mangoJson(
            ["dispatch", "togglefloating", ...target],
            "Mango window",
            signal,
          );
        case "toggle_fullscreen":
          return mangoJson(
            ["dispatch", "togglefullscreen", ...target],
            "Mango window",
            signal,
          );
        case "toggle_maximize":
          return mangoJson(
            ["dispatch", "togglemaximizescreen", ...target],
            "Mango window",
            signal,
          );
        case "center":
          return mangoJson(
            ["dispatch", "centerwin", ...target],
            "Mango window",
            signal,
          );
        case "close":
          return mangoJson(
            ["dispatch", "killclient", ...target],
            "Mango window",
            signal,
          );
        default:
          throw Error("Unsupported window action: " + action);
      }
    },
    async screenshot(output, signal) {
      return exec(
        "grim",
        ["-o", output, "-t", "png", "-l", "1", "-"],
        undefined,
        signal,
      );
    },
    async frame(output, signal) {
      const scale = Math.min(1, 1440 / Math.max(output.width, output.height));
      return exec(
        "grim",
        ["-o", output.name, "-s", String(scale), "-t", "jpeg", "-q", "78", "-"],
        undefined,
        signal,
      );
    },
    async crop(output, rect, signal) {
      const left = Math.min(
        output.width - 1,
        Math.max(0, Math.floor((output.width * rect.x) / 1000)),
      );
      const top = Math.min(
        output.height - 1,
        Math.max(0, Math.floor((output.height * rect.y) / 1000)),
      );
      const width = Math.max(
        1,
        Math.min(
          output.width - left,
          Math.floor((output.width * rect.w) / 1000),
        ),
      );
      const height = Math.max(
        1,
        Math.min(
          output.height - top,
          Math.floor((output.height * rect.h) / 1000),
        ),
      );
      const geometry =
        output.x + left + "," + (output.y + top) + " " + width + "x" + height;
      return exec(
        "grim",
        ["-g", geometry, "-t", "png", "-l", "1", "-"],
        undefined,
        signal,
      );
    },
    async move({ x, y }, signal) {
      supported();
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y))
        throw Error("Invalid pointer coordinates.");
      const call = (file, args, sig) =>
        sig ? exec(file, args, undefined, sig) : exec(file, args);
      if (hypr)
        return dispatch("hl.dsp.cursor.move({ x = " + x + ", y = " + y + " })");
      if (mango) {
        const tool = pointerTool();
        let gain = mangoGain ?? (tool === "wlrctl" ? 1 : 0.5);
        let cur = await mangoCursor(signal);
        for (let i = 0; i < 10; i++) {
          signal?.throwIfAborted();
          const dx = x - cur.x,
            dy = y - cur.y;
          if (Math.hypot(dx, dy) <= 1.5) return;
          const sx = Math.round(dx * gain),
            sy = Math.round(dy * gain);
          const mx = sx || Math.sign(dx),
            my = sy || Math.sign(dy);
          if (tool === "wlrctl")
            await call(
              "wlrctl",
              ["pointer", "move", String(mx), String(my)],
              signal,
            );
          else
            await call(
              "ydotool",
              ["mousemove", "--", String(mx), String(my)],
              signal,
            );
          const next = await mangoCursor(signal);
          const adx = next.x - cur.x,
            ady = next.y - cur.y;
          const sent = Math.hypot(mx, my),
            moved = Math.hypot(adx, ady);
          if (moved < 0.25) return;
          if (
            tool !== "wlrctl" &&
            sent >= 4 &&
            moved >= Math.max(4, sent * 0.25)
          ) {
            gain = Math.min(2, Math.max(0.1, sent / moved));
            mangoGain = gain;
          }
          cur = next;
        }
        return;
      }
      await call("xdotool", ["mousemove", String(x), String(y)], signal);
    },
    async click(_, button, count, signal) {
      supported();
      signal?.throwIfAborted();
      const call = (file, args) =>
        signal ? exec(file, args, undefined, signal) : exec(file, args);
      if (hypr) {
        for (let i = 0; i < count; i++)
          await call("wlrctl", ["pointer", "click", button]);
      } else if (mango) {
        if (pointerTool() === "wlrctl") {
          for (let i = 0; i < count; i++)
            await call("wlrctl", ["pointer", "click", button]);
        } else {
          const code =
            button === "right" ? "0xC1" : button === "middle" ? "0xC2" : "0xC0";
          await call(
            "ydotool",
            count > 1 ? ["click", "-r", String(count), code] : ["click", code],
          );
        }
      } else
        await call("xdotool", [
          "click",
          "--repeat",
          String(count),
          button === "right" ? "3" : "1",
        ]);
    },
    async scroll(dy, signal, dx = 0) {
      supported();
      signal?.throwIfAborted();
      if (!dy && !dx) return;
      const call = (file, args) =>
        signal ? exec(file, args, undefined, signal) : exec(file, args);
      const stepsY = dy ? scrollSteps(dy) : 0;
      const stepsX = dx ? scrollSteps(dx) : 0;
      if (hypr)
        await call("wlrctl", [
          "pointer",
          "scroll",
          String(stepsY),
          String(stepsX),
        ]);
      else if (mango) {
        if (pointerTool() === "wlrctl")
          await call("wlrctl", [
            "pointer",
            "scroll",
            String(stepsY),
            String(stepsX),
          ]);
        else
          await call("ydotool", [
            "mousemove",
            "-w",
            "--",
            String(stepsX),
            String(-stepsY),
          ]);
      } else if (stepsY)
        await call("xdotool", [
          "click",
          "--repeat",
          String(Math.abs(stepsY)),
          "--delay",
          "12",
          dy > 0 ? "5" : "4",
        ]);
    },
    async drag(from, to, { button = "left", steps = 10 } = {}, signal) {
      supported();
      signal?.throwIfAborted();
      if (
        !Number.isSafeInteger(from?.x) ||
        !Number.isSafeInteger(from?.y) ||
        !Number.isSafeInteger(to?.x) ||
        !Number.isSafeInteger(to?.y)
      )
        throw Error("Invalid drag coordinates.");
      if (mango) {
        if (!has("ydotool")) throw Error("Dragging on Mango requires ydotool.");
        const down =
          button === "right" ? "0x41" : button === "middle" ? "0x42" : "0x40";
        const up =
          button === "right" ? "0x81" : button === "middle" ? "0x82" : "0x80";
        await driver.move(from, signal);
        await exec("ydotool", ["click", down], undefined, signal);
        try {
          const count = Math.max(1, Math.min(40, Math.round(steps)));
          for (let i = 1; i <= count; i++) {
            signal?.throwIfAborted();
            await driver.move(
              {
                x: Math.round(from.x + ((to.x - from.x) * i) / count),
                y: Math.round(from.y + ((to.y - from.y) * i) / count),
              },
              signal,
            );
          }
        } finally {
          await exec("ydotool", ["click", up]);
        }
        return;
      }
      if (!hypr) {
        const btn = button === "right" ? "3" : button === "middle" ? "2" : "1";
        await exec("xdotool", [
          "mousemove",
          String(from.x),
          String(from.y),
          "mousedown",
          btn,
          "mousemove",
          String(to.x),
          String(to.y),
          "mouseup",
          btn,
        ]);
        return;
      }
      throw Error("Dragging is not supported on this backend.");
    },
    async press(value, signal) {
      supported();
      signal?.throwIfAborted();
      const { mods, key } = chord(value);
      if (mango && keyboardTool() === "ydotool") {
        const modCodes = mods.map((m) => evdevModifiers[m]);
        const keyCode = evdevKeys[key];
        if (!keyCode || modCodes.some((c) => !c))
          throw Error("Unsupported shortcut");
        const down = [...modCodes.map((c) => c + ":1"), keyCode + ":1"];
        const up = [
          keyCode + ":0",
          ...modCodes
            .slice()
            .reverse()
            .map((c) => c + ":0"),
        ];
        try {
          await (signal
            ? exec(
                "ydotool",
                ["key", "-d", "12", ...down, ...up],
                undefined,
                signal,
              )
            : exec("ydotool", ["key", "-d", "12", ...down, ...up]));
        } catch (error) {
          if (signal?.aborted) {
            try {
              await exec("ydotool", ["key", "-d", "4", ...up]);
            } catch {}
          }
          throw error;
        }
        return;
      }
      if (hypr || mango) {
        const wtypeMods = mods.map((m) => (m === "super" ? "logo" : m));
        const args = [
          ...wtypeMods.flatMap((m) => ["-M", m]),
          "-k",
          key,
          ...wtypeMods.reverse().flatMap((m) => ["-m", m]),
        ];
        await (signal
          ? exec("wtype", args, undefined, signal)
          : exec("wtype", args));
        return;
      }
      try {
        await exec(
          "xdotool",
          ["key", "--clearmodifiers", [...mods, key].join("+")],
          undefined,
          signal,
        );
      } catch (error) {
        // Stop can land between key down and key up. Only release keys in
        // this shortcut, in reverse order, without the cancelled signal.
        if (signal?.aborted)
          await exec("xdotool", ["keyup", key, ...mods.reverse()]);
        throw error;
      }
    },
    async type(text, signal) {
      supported();
      if (mango && keyboardTool() === "ydotool") {
        if (/^[\x09\x0a\x20-\x7e]+$/.test(text)) {
          await exec(
            "ydotool",
            ["type", "-d", "4", "-H", "4", "-f", "-"],
            text,
            signal,
          );
          return;
        }
        if (has("wl-copy")) {
          let previous = null;
          if (has("wl-paste")) {
            try {
              previous = (
                await exec(
                  "wl-paste",
                  ["--no-newline", "--type", "text/plain;charset=utf-8"],
                  undefined,
                  signal,
                )
              ).toString("utf8");
            } catch {}
          }
          await exec(
            "wl-copy",
            ["--type", "text/plain;charset=utf-8"],
            text,
            signal,
          );
          const focused = await driver.focusedWindow(signal);
          const isTerminal =
            /ghostty|kitty|alacritty|wezterm|foot|konsole|terminal/i.test(
              focused?.appid || "",
            );
          await driver.press(
            isTerminal ? "primary+shift+v" : "primary+v",
            signal,
          );
          if (previous !== null && has("wl-paste")) {
            await new Promise((r) => setTimeout(r, 70));
            try {
              const current = (
                await exec(
                  "wl-paste",
                  ["--no-newline", "--type", "text/plain;charset=utf-8"],
                  undefined,
                )
              ).toString("utf8");
              if (current === text)
                await exec(
                  "wl-copy",
                  ["--type", "text/plain;charset=utf-8"],
                  previous,
                );
            } catch {}
          }
          return;
        }
      }
      if (hypr || mango) await exec("wtype", ["-"], text, signal);
      else
        await exec(
          "xdotool",
          ["type", "--delay", "0", "--file", "-"],
          text,
          signal,
        );
    },
  };
  return driver;
}
module.exports = { linux, chord, mangoSocket };
