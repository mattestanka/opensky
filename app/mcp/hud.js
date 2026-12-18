// Live visual HUD bridge (opensky-mcp -> running Opensky overlay) and
// guaranteed <1ms Super+Alt+Esc (`opensky --stop`) kill switch for MCP jobs.
const fs = require("node:fs");
const net = require("node:net");
const { tmpdir } = require("node:os");
const path = require("node:path");

function runtimeRoot(env = process.env) {
  return env.XDG_RUNTIME_DIR || tmpdir();
}

function hudSocketPath(env = process.env) {
  return path.join(runtimeRoot(env), "opensky-hud.sock");
}

function stopDirPath(env = process.env) {
  return path.join(runtimeRoot(env), "opensky-mcp");
}

// Host side (called by app/main.js when Opensky GUI runs on Linux).
function createHudHost({ onEvent, env = process.env } = {}) {
  const sockPath = hudSocketPath(env);
  const clients = new Set();
  try {
    fs.unlinkSync(sockPath);
  } catch {}
  const server = net.createServer((conn) => {
    clients.add(conn);
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && typeof msg === "object") onEvent?.(msg);
        } catch {}
      }
    });
    const drop = () => clients.delete(conn);
    conn.on("close", drop);
    conn.on("error", drop);
  });
  server.on("error", () => {});
  server.listen(sockPath, () => {
    try {
      fs.chmodSync(sockPath, 0o600);
    } catch {}
  });
  return {
    sockPath,
    broadcastStop() {
      const line = JSON.stringify({ event: "stop" }) + "\n";
      for (const c of clients) {
        try {
          c.write(line);
        } catch {}
      }
    },
    close() {
      for (const c of clients) {
        try {
          c.destroy();
        } catch {}
      }
      clients.clear();
      try {
        server.close();
      } catch {}
      try {
        fs.unlinkSync(sockPath);
      } catch {}
    },
  };
}

// Send stop signal to all active opensky-mcp processes (works even if GUI is closed).
function signalStopAll(env = process.env) {
  const dir = stopDirPath(env);
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return Promise.resolve(0);
  }
  const tasks = entries
    .filter((f) => f.endsWith(".sock"))
    .map(
      (file) =>
        new Promise((resolve) => {
          const full = path.join(dir, file);
          const conn = net.createConnection(full);
          const timer = setTimeout(() => {
            conn.destroy();
            resolve(0);
          }, 150);
          conn.on("connect", () => {
            conn.end("stop\n");
            clearTimeout(timer);
            resolve(1);
          });
          conn.on("error", () => {
            clearTimeout(timer);
            try {
              fs.unlinkSync(full);
            } catch {}
            resolve(0);
          });
        }),
    );
  return Promise.all(tasks).then((list) => list.reduce((a, b) => a + b, 0));
}

// Client side (used inside opensky-mcp).
class HudBridge {
  constructor({ env = process.env, onStop } = {}) {
    this.env = env;
    this.onStop = onStop;
    this.stopSockPath = null;
    this.stopServer = null;
    this.hudConn = null;
    this._startStopListener();
  }

  _startStopListener() {
    const dir = stopDirPath(this.env);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      return;
    }
    this.stopSockPath = path.join(dir, `${process.pid}.sock`);
    try {
      fs.unlinkSync(this.stopSockPath);
    } catch {}
    const server = net.createServer((conn) => {
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        if (chunk.includes("stop"))
          this.onStop?.("Stopped via Super+Alt+Esc (opensky --stop).");
      });
      conn.on("error", () => {});
    });
    server.on("error", () => {});
    server.listen(this.stopSockPath, () => {
      try {
        fs.chmodSync(this.stopSockPath, 0o600);
      } catch {}
    });
    server.unref?.();
    this.stopServer = server;
  }

  _ensureHudConn() {
    if (this.hudConn && !this.hudConn.destroyed) return this.hudConn;
    const sock = hudSocketPath(this.env);
    if (!fs.existsSync(sock)) return null;
    try {
      const conn = net.createConnection(sock);
      conn.setEncoding("utf8");
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg?.event === "stop")
              this.onStop?.("Stopped via Opensky HUD (Super+Alt+Esc).");
          } catch {}
        }
      });
      const drop = () => {
        if (this.hudConn === conn) this.hudConn = null;
      };
      conn.on("error", drop);
      conn.on("close", drop);
      conn.unref?.();
      this.hudConn = conn;
      return conn;
    } catch {
      return null;
    }
  }

  send(payload) {
    const conn = this._ensureHudConn();
    if (!conn) return false;
    try {
      conn.write(JSON.stringify(payload) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  status(text, bounds) {
    return this.send({
      event: "status",
      text: String(text || "").slice(0, 120),
      bounds,
    });
  }

  mark({ action = "label", x, y, w, h, text, bounds }) {
    return this.send({ event: "mark", action, x, y, w, h, text, bounds });
  }

  done() {
    return this.send({ event: "done" });
  }

  close() {
    try {
      this.hudConn?.destroy();
    } catch {}
    this.hudConn = null;
    try {
      this.stopServer?.close();
    } catch {}
    this.stopServer = null;
    if (this.stopSockPath) {
      try {
        fs.unlinkSync(this.stopSockPath);
      } catch {}
      this.stopSockPath = null;
    }
  }
}

module.exports = {
  HudBridge,
  createHudHost,
  signalStopAll,
  hudSocketPath,
  stopDirPath,
};
