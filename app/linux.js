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
  let useMangoSocket = exec === run && Boolean(env.MANGO_INSTANCE_SIGNATURE);
  function pointerTool() {
    if (env.OPENSKY_MANGO_POINTER === "wlrctl") return "wlrctl";
    if (env.OPENSKY_MANGO_POINTER === "ydotool") return "ydotool";
    if (has("wlrctl")) return "wlrctl";
    if (has("ydotool")) return "ydotool";
    throw Error("Install wlrctl or ydotool to use this command.");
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
            return null;
          }
          const id = client?.id;
          const pid = client?.pid;
          const appid = typeof client?.appid === "string" ? client.appid : "";
          if (
            !Number.isSafeInteger(id) ||
            id <= 0 ||
            !Number.isSafeInteger(pid) ||
            pid <= 0 ||
            pid === process.pid ||
            appid.toLowerCase().includes("opensky")
          )
            return null;
          return String(id);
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
    async release() {
      if (hypr) await dispatch("hl.dsp.focus({ last = true })");
      else if (mango) await mangoJson(["dispatch", "focuslast"], "Mango focus");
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
        const { monitors } = await mangoJson(
          ["get", "all-monitors"],
          "Mango monitors",
          signal,
        );
        if (!Array.isArray(monitors) || !monitors.length)
          throw Error("Cannot read Mango monitors.");
        const active = monitors.find((m) => m.active) || monitors[0];
        const { x, y, width, height, name } = active;
        if (
          typeof name !== "string" ||
          !name ||
          ![x, y, width, height].every(Number.isFinite) ||
          !(width > 0 && height > 0)
        )
          throw Error("Cannot read Mango monitors.");
        mangoBounds = {
          name,
          x,
          y,
          width: Math.round(width),
          height: Math.round(height),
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
        for (let i = 0; i < 6; i++) {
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
    async scroll(dy, signal) {
      supported();
      signal?.throwIfAborted();
      if (!dy) return;
      const call = (file, args) =>
        signal ? exec(file, args, undefined, signal) : exec(file, args);
      const steps = scrollSteps(dy);
      if (hypr) await call("wlrctl", ["pointer", "scroll", String(steps), "0"]);
      else if (mango) {
        if (pointerTool() === "wlrctl")
          await call("wlrctl", ["pointer", "scroll", String(steps), "0"]);
        else
          await call("ydotool", ["mousemove", "-w", "--", "0", String(-steps)]);
      } else
        await call("xdotool", [
          "click",
          "--repeat",
          String(Math.abs(steps)),
          "--delay",
          "12",
          dy > 0 ? "5" : "4",
        ]);
    },
    async press(value, signal) {
      supported();
      signal?.throwIfAborted();
      const { mods, key } = chord(value);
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
module.exports = { linux, chord };
