const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  parseModelSwitch,
  parseOpenApp,
  parseOpenUrl,
  parseMangoQuick,
  findMangoWindow,
  findDesktopEntry,
  splitExec,
  openMangoApp,
} = require("../app/mango-apps");

test("parseModelSwitch parses EN/IT model switches and queries", () => {
  assert.deepEqual(parseModelSwitch("usa astra"), {
    action: "set",
    model: "gpt-6.3-astra",
  });
  assert.deepEqual(parseModelSwitch("use astra 6.2"), {
    action: "set",
    model: "gpt-6.2-astra",
  });
  assert.deepEqual(parseModelSwitch("passa a sol"), {
    action: "set",
    model: "gpt-6.2-sol",
  });
  assert.deepEqual(parseModelSwitch("switch to terra"), {
    action: "set",
    model: "gpt-6.1-terra",
  });
  assert.deepEqual(parseModelSwitch("usa gpt-6-luna"), {
    action: "set",
    model: "gpt-6-luna",
  });
  assert.deepEqual(parseModelSwitch("che modello stai usando?"), {
    action: "query",
  });
  assert.deepEqual(parseModelSwitch("which model"), { action: "query" });
  assert.equal(parseModelSwitch("apri FreeCAD"), null);
});

test("parseOpenUrl handles Italian and English sites, explicit domains and searches", () => {
  assert.deepEqual(parseOpenUrl("Apri Wikipedia nel browser", "it"), {
    url: "https://it.wikipedia.org",
    label: "Wikipedia",
  });
  assert.deepEqual(parseOpenUrl("open wikipedia", "en"), {
    url: "https://en.wikipedia.org",
    label: "wikipedia",
  });
  assert.deepEqual(parseOpenUrl("vai su news.ycombinator.com", "it"), {
    url: "https://news.ycombinator.com",
    label: "news.ycombinator.com",
  });
  assert.deepEqual(parseOpenUrl("cerca Wayland su Wikipedia", "it"), {
    url: "https://it.wikipedia.org/w/index.php?search=Wayland",
    label: "wikipedia: Wayland",
  });
  assert.deepEqual(parseOpenUrl("cerca su youtube jazz", "it"), {
    url: "https://www.youtube.com/results?search_query=jazz",
    label: "youtube: jazz",
  });
  assert.deepEqual(parseOpenUrl("apri youtube e cerca CboysTV", "it"), {
    url: "https://www.youtube.com/results?search_query=CboysTV",
    label: "youtube: CboysTV",
  });
  assert.deepEqual(parseOpenUrl("open youtube and search CboysTV", "en"), {
    url: "https://www.youtube.com/results?search_query=CboysTV",
    label: "youtube: CboysTV",
  });
  assert.deepEqual(parseOpenUrl("search rust async on google", "en"), {
    url: "https://www.google.com/search?q=rust%20async",
    label: "google: rust async",
  });
  assert.equal(parseOpenUrl("apri FreeCAD", "it"), null);
});

test("parseMangoQuick handles Italian dictation, window/tag/monitor and browser shortcuts", () => {
  assert.deepEqual(parseMangoQuick("scrivi ciao mondo!"), {
    kind: "type",
    text: "ciao mondo",
  });
  assert.deepEqual(parseMangoQuick("digita test 123"), {
    kind: "type",
    text: "test 123",
  });
  assert.deepEqual(parseMangoQuick("chiudi scheda"), {
    kind: "press",
    key: "primary+w",
    label: "Closed tab",
  });
  assert.deepEqual(parseMangoQuick("nuova scheda"), {
    kind: "press",
    key: "primary+t",
    label: "New tab",
  });
  assert.deepEqual(parseMangoQuick("schermo intero"), {
    kind: "window",
    action: "toggle_fullscreen",
    label: "Toggled fullscreen",
  });
  assert.deepEqual(parseMangoQuick("vai allo spazio 3"), {
    kind: "tag",
    tag: 3,
    label: "Tag 3",
  });
  assert.deepEqual(parseMangoQuick("altro monitor"), {
    kind: "switch_monitor",
    label: "Switched monitor",
  });
});

test("parseOpenApp parses English and Italian app-open requests and skips multi-step tasks", () => {
  assert.deepEqual(parseOpenApp("open FreeCAD"), {
    raw: "FreeCAD",
    key: "freecad",
  });
  assert.deepEqual(parseOpenApp("Apri FreeCAD."), {
    raw: "FreeCAD",
    key: "freecad",
  });
  assert.deepEqual(parseOpenApp("apri la calcolatrice"), {
    raw: "calcolatrice",
    key: "calcolatrice",
  });
  assert.deepEqual(parseOpenApp("Vai su Obsidian!"), {
    raw: "Obsidian",
    key: "obsidian",
  });
  assert.deepEqual(parseOpenApp("Hey Opensky, switch to Zen please"), {
    raw: "Zen",
    key: "zen",
  });
  assert.equal(parseOpenApp("open FreeCAD and make a cube"), null);
  assert.equal(parseOpenApp("apri FreeCAD e ruota la vista"), null);
  assert.equal(parseOpenApp("open github.com"), null);
  assert.equal(parseOpenApp("scroll down"), null);
});

test("findMangoWindow matches open windows by appid or title and ignores Opensky", () => {
  const clients = [
    { id: 1, appid: "Opensky", title: "Opensky", is_visible: true },
    {
      id: 139,
      appid: "org.freecad.FreeCAD",
      title: "* Adattatore pilette - FreeCAD 26.3.0",
      is_visible: false,
    },
    {
      id: 141,
      appid: "zen",
      title: "Gmail — Zen Browser",
      is_visible: true,
    },
  ];
  assert.equal(findMangoWindow(clients, "freecad")?.id, 139);
  assert.equal(findMangoWindow(clients, "zen")?.id, 141);
  assert.equal(findMangoWindow(clients, "gmail")?.id, 141);
  assert.equal(findMangoWindow(clients, "opensky"), null);
});

test("splitExec strips Desktop Entry field codes and handles quoted paths", () => {
  assert.deepEqual(splitExec('"/usr/bin/FreeCAD" --single-instance %F'), [
    "/usr/bin/FreeCAD",
    "--single-instance",
  ]);
  assert.equal(splitExec("env FOO=1 bar"), null);
});

test("openMangoApp focuses an existing Mango window first and falls back to .desktop launch", async () => {
  const focused = [];
  const driver = {
    mango: true,
    async windows() {
      return [
        {
          id: 139,
          appid: "org.freecad.FreeCAD",
          title: "FreeCAD 26.3.0",
          is_visible: false,
        },
      ];
    },
    async windowAction(action, id) {
      focused.push([action, id]);
    },
  };

  const switched = await openMangoApp("apri FreeCAD", { driver });
  assert.equal(switched, "Switched to FreeCAD");
  assert.deepEqual(focused, [["focus", 139]]);

  // Fallback to .desktop entry when no window is currently open
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-desktop-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "org.example.Blender.desktop"),
      "[Desktop Entry]\nType=Application\nName=Blender\nExec=/usr/bin/blender %f\n",
    );
    const entry = findDesktopEntry("blender", [tmpDir]);
    assert.equal(entry?.name, "Blender");
    assert.deepEqual(entry?.argv, ["/usr/bin/blender"]);

    const spawned = [];
    const launched = await openMangoApp("open Blender", {
      driver: { mango: true, windows: async () => [] },
      dirs: [tmpDir],
      env: { PATH: "/usr/bin", OPENAI_API_KEY: "secret-should-be-stripped" },
      spawnProcess(bin, args, opts) {
        spawned.push({ bin, args, hasKey: "OPENAI_API_KEY" in opts.env });
        return {
          unref() {},
          once(ev, cb) {
            if (ev === "spawn") cb();
          },
        };
      },
    });
    assert.equal(launched, "Opened Blender");
    assert.deepEqual(spawned, [
      { bin: "/usr/bin/blender", args: [], hasKey: false },
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
