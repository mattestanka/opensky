// Mango-native zero-token app switcher and .desktop launcher.
// Focuses already-open Mango windows across monitors/tags in <1ms, or launches
// installed desktop applications safely without shell interpolation.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { takeProviderEnvironment } = require("./providers");

const EN_OPEN =
  /^(?:(?:hey,?\s+)?open\s*sky,?\s+)?(?:please,?\s+)?(?:open|launch|start|switch\s+to|go\s+to|focus|show)\s+(?:the\s+)?(.+?)(?:\s+please)?[.!?]*$/i;
const IT_OPEN =
  /^(?:(?:hey,?\s+)?open\s*sky,?\s+)?(?:per\s+favore,?\s+)?(?:apri|aprimi|avvia|lancia|vai\s+su|passa\s+a|mostra|metti)\s+(?:il\s+|la\s+|lo\s+|l['’]|i\s+|gli\s+|le\s+)?(.+?)(?:\s+per\s+favore)?[.!?]*$/i;
const COMPOUND =
  /[,;?\n]|\b(?:and|then|to|with|for|in|on|at|e|ed|poi|per|con|su|nel|nella|nello)\b|https?:\/\/|\.[a-z]{2,4}\b/i;

function norm(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function parseOpenApp(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 80) return null;
  const match = EN_OPEN.exec(trimmed) || IT_OPEN.exec(trimmed);
  if (!match) return null;
  const target = match[1].trim();
  if (!target || target.split(/\s+/).length > 4 || COMPOUND.test(target))
    return null;
  const key = norm(target);
  return key.length >= 2 ? { raw: target, key } : null;
}

function findMangoWindow(clients, queryKey) {
  if (!Array.isArray(clients) || !queryKey) return null;
  let best = null;
  let bestScore = 0;
  for (const c of clients) {
    if (!c || c.id == null) continue;
    const appid = String(c.appid || "");
    if (appid.toLowerCase().includes("opensky")) continue;
    const appNorm = norm(appid);
    const appBase = norm(appid.split(".").pop());
    const titleNorm = norm(c.title || "");
    let score = 0;
    if (appBase === queryKey || appNorm === queryKey) score = 100;
    else if (
      appBase &&
      (appBase.includes(queryKey) || queryKey.includes(appBase))
    )
      score = 80;
    else if (appNorm && appNorm.includes(queryKey)) score = 70;
    else if (titleNorm && titleNorm.includes(queryKey)) score = 50;
    if (score > 0 && c.is_visible && !c.is_minimized) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

function splitExec(execLine) {
  const args = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < execLine.length; i++) {
    const ch = execLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < execLine.length) {
        cur += execLine[++i];
      } else if (ch === quote) {
        quote = "";
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = "";
      }
    } else if (ch === "\\" && i + 1 < execLine.length) {
      cur += execLine[++i];
    } else {
      cur += ch;
    }
  }
  if (cur) args.push(cur);
  // Strip Desktop Entry field codes (%u, %U, %f, %F, %i, %c, %k, etc.).
  const cleaned = args
    .filter((token) => !/^%[fFuUdDnNickvm]$/.test(token))
    .map((token) => token.replace(/%%/g, "%"));
  // Reject shell wrappers or empty commands.
  if (!cleaned.length || cleaned[0] === "env") return null;
  return cleaned;
}

function defaultDesktopDirs(env = process.env) {
  const home = env.HOME || os.homedir();
  return [
    path.join(home, ".local/share/applications"),
    "/usr/local/share/applications",
    "/usr/share/applications",
    "/var/lib/flatpak/exports/share/applications",
  ];
}

function parseDesktopFile(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  let inEntry = false;
  let name = "";
  let genericName = "";
  let wmClass = "";
  let execLine = "";
  let type = "";
  let noDisplay = false;
  let hidden = false;
  let terminal = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      if (inEntry) break;
      inEntry = line === "[Desktop Entry]";
      continue;
    }
    if (!inEntry) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k === "Name") name = v;
    else if (k === "GenericName") genericName = v;
    else if (k === "StartupWMClass") wmClass = v;
    else if (k === "Exec") execLine = v;
    else if (k === "Type") type = v;
    else if (k === "NoDisplay") noDisplay = v.toLowerCase() === "true";
    else if (k === "Hidden") hidden = v.toLowerCase() === "true";
    else if (k === "Terminal") terminal = v.toLowerCase() === "true";
  }
  if (type !== "Application" || noDisplay || hidden || terminal || !execLine)
    return null;
  const argv = splitExec(execLine);
  if (!argv) return null;
  const base = path.basename(filePath, ".desktop");
  return {
    name: name || base,
    genericName,
    wmClass,
    base,
    argv,
  };
}

function findDesktopEntry(queryKey, dirs = defaultDesktopDirs()) {
  if (!queryKey) return null;
  let best = null;
  let bestScore = 0;
  for (const dir of dirs) {
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".desktop")) continue;
      const entry = parseDesktopFile(path.join(dir, file));
      if (!entry) continue;
      const candidates = [
        norm(entry.name),
        norm(entry.wmClass),
        norm(entry.base.split(".").pop()),
        norm(entry.base),
        norm(entry.genericName),
      ].filter(Boolean);
      let score = 0;
      if (candidates.some((c) => c === queryKey)) score = 100;
      else if (
        candidates.some(
          (c) =>
            c.startsWith(queryKey) || (c.length >= 3 && queryKey.includes(c)),
        )
      )
        score = 75;
      else if (candidates.some((c) => c.includes(queryKey))) score = 60;
      if (score > bestScore) {
        bestScore = score;
        best = entry;
      }
    }
  }
  return best;
}

async function openMangoApp(
  input,
  { driver, env = process.env, dirs, spawnProcess = spawn, signal } = {},
) {
  if (!driver?.mango) return null;
  const parsed = parseOpenApp(input);
  if (!parsed) return null;
  try {
    const clients = await driver.windows(signal);
    const win = findMangoWindow(clients, parsed.key);
    if (win) {
      await driver.windowAction("focus", win.id, [], signal);
      const label = win.appid?.split(".").pop() || win.title || parsed.raw;
      return `Switched to ${label}`;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  const entry = findDesktopEntry(parsed.key, dirs || defaultDesktopDirs(env));
  if (!entry) return null;
  const childEnv = { ...env };
  takeProviderEnvironment(childEnv);
  await new Promise((resolve, reject) => {
    const [bin, ...args] = entry.argv;
    const child = spawnProcess(bin, args, {
      env: childEnv,
      stdio: "ignore",
      detached: true,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
  return `Opened ${entry.name}`;
}

module.exports = {
  parseOpenApp,
  findMangoWindow,
  findDesktopEntry,
  splitExec,
  openMangoApp,
};
