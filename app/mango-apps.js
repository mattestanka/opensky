// Mango-native zero-token voice & text commands:
// - Direct websites & web searches (EN + IT) via xdg-open
// - Italian dictation ("scrivi …" / "digita …") via ydotool / clipboard paste
// - Instant Mango window/tag/monitor & browser shortcuts (EN + IT)
// - Already-open Mango window focus (<1ms) + installed .desktop app launcher
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { takeProviderEnvironment } = require("./providers");

const PREFIX =
  /^(?:(?:hey|ehi),?\s+)?(?:open\s*sky,?\s+)?(?:(?:please|per\s+favore),?\s+)?/i;
const SUFFIX = /(?:\s+(?:please|per\s+favore))?[.!?。]*$/i;

const EN_OPEN =
  /^(?:open|launch|start|switch\s+to|go\s+to|focus|show)\s+(?:the\s+)?(.+?)(?:\s+in\s+(?:the\s+)?browser)?$/i;
const IT_OPEN =
  /^(?:apri|aprimi|avvia|lancia|vai\s+su|passa\s+a|mostra|metti)\s+(?:il\s+|la\s+|lo\s+|l['’]|i\s+|gli\s+|le\s+)?(.+?)(?:\s+(?:nel|sul|col)\s+browser)?$/i;
const COMPOUND =
  /[,;?\n]|\b(?:and|then|to|with|for|in|on|at|e|ed|poi|per|con|su|nel|nella|nello)\b/i;

const KNOWN_SITES = {
  wikipedia: (it) =>
    it ? "https://it.wikipedia.org" : "https://en.wikipedia.org",
  youtube: () => "https://www.youtube.com",
  github: () => "https://github.com",
  gmail: () => "https://mail.google.com",
  google: () => "https://www.google.com",
  reddit: () => "https://www.reddit.com",
  chatgpt: () => "https://chatgpt.com",
  amazon: (it) => (it ? "https://www.amazon.it" : "https://www.amazon.com"),
  hackernews: () => "https://news.ycombinator.com",
  googlemaps: () => "https://maps.google.com",
  maps: () => "https://maps.google.com",
  translate: () => "https://translate.google.com",
  traduttore: () => "https://translate.google.com",
  googletranslate: () => "https://translate.google.com",
};

const SEARCH_ENGINES = {
  google: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  wikipedia: (q, it) =>
    `https://${it ? "it" : "en"}.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}`,
  youtube: (q) =>
    `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
  github: (q) => `https://github.com/search?q=${encodeURIComponent(q)}`,
  amazon: (q, it) =>
    `https://www.amazon.${it ? "it" : "com"}/s?k=${encodeURIComponent(q)}`,
};

function stripPolite(input) {
  return String(input || "")
    .trim()
    .replace(PREFIX, "")
    .replace(SUFFIX, "")
    .trim();
}

function norm(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function parseModelSwitch(input) {
  const clean = stripPolite(input);
  if (!clean || clean.length > 80) return null;
  const low = clean.toLowerCase();
  if (
    /^(?:che\s+modello(?:\s+stai\s+usando|\s+usi|\s+è)?|quale\s+modello(?:\s+stai\s+usando|\s+usi)?|modello\s+attuale|which\s+model|what\s+model|current\s+model|model)$/.test(
      low,
    )
  )
    return { action: "query" };

  const m =
    /^(?:(?:usa|use|utilizza|imposta|metti|scegli|passa\s+ad?|cambia(?:\s+modello)?(?:\s+(?:a|ad|in|su))?|switch(?:\s+model)?\s+to|set\s+model(?:\s+to)?|modello|model)\s+(?:il\s+modello\s+|the\s+model\s+)?)(.+)$/.exec(
      low,
    );
  if (!m) return null;
  const raw = m[1].trim().replace(/\s+/g, " ");
  if (/^gpt-[0-9.]+-[a-z0-9-]+$/.test(raw))
    return { action: "set", model: raw };
  const k = raw.replace(/[^a-z0-9.]+/g, " ").trim();
  if (/(?:^|\s)6\.3\s*astra|astra\s*6\.3|^astra$/.test(k))
    return { action: "set", model: "gpt-6.3-astra" };
  if (/6\.2\s*astra|astra\s*6\.2/.test(k))
    return { action: "set", model: "gpt-6.2-astra" };
  if (/(?:^|\s)6\s*astra|astra\s*6$/.test(k))
    return { action: "set", model: "gpt-6-astra" };
  if (/(?:^|\s)6\.2\s*sol|sol\s*6\.2|^sol$/.test(k))
    return { action: "set", model: "gpt-6.2-sol" };
  if (/6\.1\s*sol|sol\s*6\.1/.test(k))
    return { action: "set", model: "gpt-6.1-sol" };
  if (/(?:^|\s)6\s*sol|sol\s*6$/.test(k))
    return { action: "set", model: "gpt-6-sol" };
  if (/terra/.test(k)) return { action: "set", model: "gpt-6.1-terra" };
  if (/5\.6\s*luna|luna\s*5\.6/.test(k))
    return { action: "set", model: "gpt-5.6-luna" };
  if (/luna/.test(k)) return { action: "set", model: "gpt-6-luna" };
  return null;
}

function parseOpenUrl(input, language) {
  const clean = stripPolite(input);
  if (!clean || clean.length > 160) return null;
  const isItalian =
    language === "it" || /^(?:apri|aprimi|vai|cerca|cercami)/i.test(clean);

  // Search patterns: "cerca <q> su wikipedia" / "cerca su wikipedia <q>" /
  // "apri youtube e cerca <q>" / "search <q> on google" / "open youtube and search <q>"
  let m =
    /^(?:cerca|cercami)\s+(.+?)\s+su\s+(google|wikipedia|youtube|github|amazon)$/i.exec(
      clean,
    ) ||
    /^(?:cerca|cercami)\s+su\s+(google|wikipedia|youtube|github|amazon)\s+(.+)$/i.exec(
      clean,
    ) ||
    /^(?:apri|vai\s+su)\s+(google|wikipedia|youtube|github|amazon)\s+e\s+(?:cerca|cercami)\s+(.+)$/i.exec(
      clean,
    );
  if (m) {
    const engineFirst = Object.hasOwn(SEARCH_ENGINES, m[1].toLowerCase());
    const engine = (engineFirst ? m[1] : m[2]).toLowerCase();
    const query = (engineFirst ? m[2] : m[1]).trim();
    if (query) {
      return {
        url: SEARCH_ENGINES[engine](query, true),
        label: `${engine}: ${query}`,
      };
    }
  }
  m =
    /^search\s+(.+?)\s+on\s+(google|wikipedia|youtube|github|amazon)$/i.exec(
      clean,
    ) ||
    /^search\s+(google|wikipedia|youtube|github|amazon)\s+for\s+(.+)$/i.exec(
      clean,
    ) ||
    /^(?:open|go\s+to)\s+(google|wikipedia|youtube|github|amazon)\s+and\s+search(?:\s+for)?\s+(.+)$/i.exec(
      clean,
    );
  if (m) {
    const engineFirst = Object.hasOwn(SEARCH_ENGINES, m[1].toLowerCase());
    const engine = (engineFirst ? m[1] : m[2]).toLowerCase();
    const query = (engineFirst ? m[2] : m[1]).trim();
    if (query) {
      return {
        url: SEARCH_ENGINES[engine](query, isItalian),
        label: `${engine}: ${query}`,
      };
    }
  }

  // Open site / domain: "apri wikipedia", "vai su github.com", "open reddit"
  const openMatch = EN_OPEN.exec(clean) || IT_OPEN.exec(clean);
  if (!openMatch) return null;
  const target = openMatch[1].trim();
  if (!target || COMPOUND.test(target)) return null;

  const key = norm(target);
  if (Object.hasOwn(KNOWN_SITES, key)) {
    return { url: KNOWN_SITES[key](isItalian), label: target };
  }
  const explicitUrl =
    /^(?:https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(\/\S*)?$/i.exec(target);
  if (explicitUrl) {
    const url = /^https?:\/\//i.test(target) ? target : "https://" + target;
    return { url, label: explicitUrl[1] };
  }
  return null;
}

function parseOpenApp(input) {
  if (typeof input !== "string") return null;
  const clean = stripPolite(input);
  if (!clean || clean.length > 80) return null;
  const match = EN_OPEN.exec(clean) || IT_OPEN.exec(clean);
  if (!match) return null;
  const target = match[1].trim();
  if (
    !target ||
    target.split(/\s+/).length > 4 ||
    COMPOUND.test(target) ||
    /https?:\/\/|\.[a-z]{2,4}\b/i.test(target)
  )
    return null;
  const key = norm(target);
  return key.length >= 2 ? { raw: target, key } : null;
}

function parseMangoQuick(input) {
  const clean = stripPolite(input);
  if (!clean || clean.length > 240) return null;

  // Italian dictation: "scrivi <testo>" / "digita <testo>"
  const dict = /^(?:scrivi|digita)\s+([\s\S]+)$/i.exec(clean);
  if (dict && dict[1].trim()) return { kind: "type", text: dict[1].trim() };

  const low = clean.toLowerCase();
  if (
    /^(?:chiudi\s+(?:la\s+|questa\s+)?finestra|close\s+(?:the\s+|this\s+)?window)$/.test(
      low,
    )
  )
    return { kind: "window", action: "close", label: "Closed window" };
  if (
    /^(?:(?:metti\s+a\s+|attiva\s+)?schermo\s+intero|fullscreen|toggle\s+fullscreen)$/.test(
      low,
    )
  )
    return {
      kind: "window",
      action: "toggle_fullscreen",
      label: "Toggled fullscreen",
    };
  if (/^(?:massimizza(?:\s+la\s+finestra)?|maximize(?:\s+window)?)$/.test(low))
    return {
      kind: "window",
      action: "toggle_maximize",
      label: "Toggled maximize",
    };
  if (/^(?:(?:apri\s+(?:una\s+)?)?nuova\s+scheda|new\s+tab)$/.test(low))
    return { kind: "press", key: "primary+t", label: "New tab" };
  if (
    /^(?:chiudi\s+(?:la\s+|questa\s+)?scheda|close\s+(?:the\s+|this\s+)?tab)$/.test(
      low,
    )
  )
    return { kind: "press", key: "primary+w", label: "Closed tab" };
  if (/^(?:copia|copy)$/.test(low))
    return { kind: "press", key: "primary+c", label: "Copied" };
  if (/^(?:incolla|paste)$/.test(low))
    return { kind: "press", key: "primary+v", label: "Pasted" };
  if (/^(?:annulla|undo)$/.test(low))
    return { kind: "press", key: "primary+z", label: "Undone" };
  if (/^(?:torna\s+indietro|pagina\s+precedente|go\s+back)$/.test(low))
    return { kind: "press", key: "alt+left", label: "Back" };
  if (/^(?:vai\s+avanti|pagina\s+successiva|go\s+forward)$/.test(low))
    return { kind: "press", key: "alt+right", label: "Forward" };
  if (
    /^(?:ricarica(?:\s+la\s+pagina)?|aggiorna(?:\s+la\s+pagina)?|reload(?:\s+page)?|refresh(?:\s+page)?)$/.test(
      low,
    )
  )
    return { kind: "press", key: "primary+r", label: "Reloaded" };
  if (
    /^(?:altro\s+monitor|cambia\s+monitor|switch\s+monitor|other\s+monitor)$/.test(
      low,
    )
  )
    return { kind: "switch_monitor", label: "Switched monitor" };

  const tagMatch =
    /^(?:(?:vai\s+(?:allo|al|su|sullo)\s+|passa\s+(?:allo|al)\s+|switch\s+to\s+|go\s+to\s+)?(?:spazio|tag|workspace|desktop)\s+([1-9]))$/.exec(
      low,
    );
  if (tagMatch) {
    return {
      kind: "tag",
      tag: Number(tagMatch[1]),
      label: `Tag ${tagMatch[1]}`,
    };
  }
  return null;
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

function spawnDetached(bin, args, env, spawnProcess) {
  const childEnv = { ...env };
  takeProviderEnvironment(childEnv);
  return new Promise((resolve, reject) => {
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
}

async function openMangoApp(
  input,
  {
    driver,
    env = process.env,
    language,
    dirs,
    spawnProcess = spawn,
    signal,
  } = {},
) {
  if (!driver?.mango) return null;

  // 1. Instant local commands (dictation, window/tag/monitor, browser shortcuts)
  const quick = parseMangoQuick(input);
  if (quick) {
    if (quick.kind === "type") {
      await driver.type(quick.text, signal);
      return "Typed";
    }
    if (quick.kind === "press") {
      await driver.press(quick.key, signal);
      return quick.label;
    }
    if (quick.kind === "window") {
      await driver.windowAction(quick.action, null, [], signal);
      return quick.label;
    }
    if (quick.kind === "switch_monitor") {
      const mons = await driver.monitors(signal);
      const other = mons.find((m) => !m.active);
      if (other) {
        await driver.focusMonitor?.(other.name, signal);
        return `Monitor ${other.name}`;
      }
      return null;
    }
    if (quick.kind === "tag") {
      await driver.switchTag?.(quick.tag, signal);
      return quick.label;
    }
  }

  // 2. Direct websites & web searches via xdg-open
  const site = parseOpenUrl(input, language);
  if (site) {
    await spawnDetached("xdg-open", [site.url], env, spawnProcess);
    return `Opened ${site.label}`;
  }

  // 3. Focus an already-open Mango window, or launch an installed .desktop app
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
  const [bin, ...args] = entry.argv;
  await spawnDetached(bin, args, env, spawnProcess);
  return `Opened ${entry.name}`;
}

module.exports = {
  parseModelSwitch,
  parseOpenApp,
  parseOpenUrl,
  parseMangoQuick,
  findMangoWindow,
  findDesktopEntry,
  splitExec,
  openMangoApp,
};
