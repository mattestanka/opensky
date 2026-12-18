const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFile, spawnSync } = require("node:child_process");
const { createAdapter } = require("../app/controls/linux");

const env = {
  DISPLAY: ":test",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/fake",
  OPENSKY_CUSTOM_API_KEY: "private",
};
const platform = "linux";

test("Linux requires X11, a session bus and an uncancelled request", async () => {
  let started = 0;
  const exec = () => {
    started++;
    throw Error();
  };
  for (const changes of [
    { DISPLAY: "" },
    { DBUS_SESSION_BUS_ADDRESS: "" },
    { WAYLAND_DISPLAY: "wayland-0" },
    { HYPRLAND_INSTANCE_SIGNATURE: "test" },
    { XDG_SESSION_TYPE: "wayland" },
  ]) {
    const driver = createAdapter({
      platform,
      env: { ...env, ...changes },
      exec,
    });
    assert.equal(await driver.snapshot(), null);
  }
  const driver = createAdapter({ platform, env, exec });
  assert.equal(await driver.snapshot({ signal: AbortSignal.abort() }), null);
  assert.equal(started, 0);
  assert.equal(await driver.snapshot(), null); // missing helper
  assert.equal(started, 1);
});

test("Linux isolates the helper, passes labels through stdin and bounds the process", async () => {
  const controller = new AbortController();
  const control = {
    id: "a".repeat(32),
    name: "Save '$(command)'",
    role: "button",
    x: 10,
    y: 20,
    width: 30,
    height: 40,
  };
  let call;
  const exec = (file, args, options, done) => {
    call = { file, args, options };
    return {
      stdin: {
        on() {},
        end(input) {
          call.input = JSON.parse(input);
          controller.abort();
          done(null, "true");
        },
      },
    };
  };
  const driver = createAdapter({ platform, env, exec });
  const window = "b".repeat(32);
  assert.equal(
    await driver.press({ window, control, signal: controller.signal }),
    false,
  );
  assert.equal(call.file, "/usr/bin/python3");
  assert.deepEqual(call.args.slice(0, -1), ["-I", "-B", "-c"]);
  assert.ok(!call.args.join(" ").includes(control.name));
  assert.equal(call.options.env.OPENSKY_CUSTOM_API_KEY, undefined);
  assert.equal(call.options.signal, controller.signal);
  assert.equal(call.options.killSignal, "SIGKILL");
  assert.ok(call.options.timeout <= 1000);
  assert.deepEqual(call.input, { op: "press", window, control });
});

// Run the actual helper against in-memory modules. No real X11 or D-Bus
// imports, connection details, or input events are involved.
const desktop = String.raw`
import os, sys
from types import SimpleNamespace as NS
scene = os.environ['SCENE']
pid = os.getppid() + (2 if scene == 'replaced' else 1)
window = NS(id=17, get_wm_class=lambda: ('demo', 'Demo'))
window.get_property = lambda *args: NS(value=[pid])
backdrop = NS(get_property=lambda *args: NS(value=[17]))
backdrop.translate_coords = lambda *args: NS(child=None if scene == 'covered' else window)
focus_checks = 0
def focus():
    global focus_checks
    focus_checks += 1
    return NS(focus=None if scene == 'blur' and focus_checks > 1 else window)
mock = NS(get_input_focus=focus, create_resource_object=lambda *args: window,
          intern_atom=lambda name, **kwargs: name,
          screen=lambda: NS(root=backdrop, width_in_pixels=800, height_in_pixels=600))
sys.modules['Xlib'] = NS(display=NS(Display=lambda: mock), Xatom=NS(WINDOW=1, CARDINAL=2))

def ref(path):
    return (':1.9', path)

def invoke(owner, path, interface, method, signature, args, timeout):
    assert 0 < timeout < 1
    if method == 'GetAddress': return 'fake'
    if method == 'GetConnectionUnixProcessID': return pid if args[0] == ':1.9' else pid + 1
    assert owner != ':1.2'
    if method == 'GetChildren':
        if owner == 'org.a11y.atspi.Registry': return [(':1.2', '/other'), ref('/app')]
        assert path not in ('/password', '/inactive', '/hidden', '/editable')
        return list(map(ref, {
            '/app': ['/win', '/inactive'],
            '/win': ['/panel', '/password', '/hidden', '/editable', '/outside', '/sensitive'],
            '/panel': ['/button', '/link']
        }.get(path, [])))
    if method == 'GetState':
        enabled = 1 << 8 | 1 << 24
        visible = 1 << 30 | 1 << 25
        flags = visible | enabled
        if path == '/win' or path == '/inactive' and scene == 'ambiguous': flags |= 2
        if path == '/hidden': flags &= ~(1 << 25)
        if path == '/editable': flags |= 1 << 7
        if path == '/button' and scene == 'disabled': flags &= ~enabled
        if path == scene: flags |= 1 << 12
        return [flags, 0]
    if method == 'GetRole':
        return {'/win':23, '/inactive':16, '/password':40, '/link':88, '/panel':39}.get(path, 43)
    if method == 'GetExtents':
        assert args == (0,)
        if path == '/win': return (10, 10, 780, 580)
        return ({'/link':180, '/outside':790, '/sensitive':300}.get(path, 31 if scene == 'moved' else 30), 50, 80, 24)
    if method == 'Get':
        if args[1] == 'NActions': return 2 if scene == 'multiple' else 1
        assert args[1] == 'Name'
        return {'/app':'Opensky' if scene == 'self' else 'Demo', '/link':'Help',
                '/sensitive':'sk-private', '/button':'Send' if scene == 'renamed' else 'Save'}[path]
    if method == 'GetAccessibleAtPoint':
        if path == '/win': return ref('/panel')
        if path != '/panel': return ('', '/org/a11y/atspi/null')
        if scene == 'overlay': return ref('/overlay')
        return ref('/link' if args[0] == 220 else '/button')
    if method == 'GetName': return 'delete' if scene == 'unsafe' else 'click'
    if method == 'DoAction':
        assert path == '/button' and interface == 'org.a11y.atspi.Action' and args == (0,)
        print('invoke', file=sys.stderr)
        return scene != 'failed'
    raise AssertionError(method)

fake_bus = NS(call_blocking=invoke)
sys.modules['dbus'] = NS(SessionBus=lambda: fake_bus, bus=NS(BusConnection=lambda _: fake_bus))
`;

// Resolve the interpreter once. A fresh Windows launcher per helper changes
// getppid() and can write warnings to the fixture's invocation log on stderr.
const probe = spawnSync(
  process.platform === "win32" ? "python" : "python3",
  ["-I", "-c", "import json, sys; print(json.dumps(sys.executable))"],
  { encoding: "utf8" },
);
const python = probe.status === 0 ? JSON.parse(probe.stdout) : null;

test(
  "Linux filters the focused tree, rechecks the live hit and invokes a button once",
  { skip: !python && "Python 3 unavailable" },
  async () => {
    let scene = "normal";
    const calls = [],
      errors = [];
    const driver = createAdapter({
      platform,
      env,
      exec(file, args, options, done) {
        const code = desktop + args.at(-1);
        return execFile(
          python,
          [...args.slice(0, -1), code],
          {
            ...options,
            // The fixture runs under the host's Python (including Xcode or
            // Windows launchers). The production timeout is tested separately.
            timeout: 15_000,
            env: {
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
              SCENE: scene,
            },
          },
          (err, out, stderr) => {
            if (err) errors.push(stderr || err.code || err.signal || err.name);
            else if (stderr) calls.push(stderr.trim());
            done(err, out);
          },
        );
      },
    });
    const first = await driver.snapshot();
    assert.deepEqual(errors, []);
    assert.deepEqual(first, await driver.snapshot());
    const { window, controls } = first;
    assert.match(window, /^[a-f0-9]{32}$/);
    assert.deepEqual(
      controls.map(({ id, ...rest }) => rest),
      [
        { role: "button", name: "Save", x: 30, y: 50, width: 80, height: 24 },
        { role: "link", name: "Help", x: 180, y: 50, width: 80, height: 24 },
      ],
    );
    const target = { window, control: controls[0] };
    assert.equal(await driver.matches(target), true);
    assert.equal(await driver.matches({ window, control: controls[1] }), true);
    assert.equal(await driver.press({ window, control: controls[1] }), false);
    assert.equal(
      await driver.press({ ...target, window: "f".repeat(32) }),
      false,
    );
    assert.equal(
      await driver.press({
        window,
        control: { ...target.control, id: controls[1].id },
      }),
      false,
    );
    // Where keys go is an opaque ID and a place, never a name. The fixture fails
    // if a name or the inside of a password field is asked for.
    scene = "/link";
    const at = await driver.focus();
    assert.deepEqual(at, {
      window,
      frame: { x: 10, y: 10, width: 780, height: 580 },
      field: { id: controls[1].id, x: 180, y: 50, width: 80, height: 24 },
    });
    scene = "/editable";
    assert.notEqual((await driver.focus()).field.id, at.field.id);
    for (scene of ["normal", "/win"])
      assert.deepEqual(await driver.focus(), { ...at, field: null });
    for (scene of ["blur", "self"]) assert.equal(await driver.focus(), null);
    assert.deepEqual(errors, []);
    for (scene of [
      "blur",
      "covered",
      "overlay",
      "ambiguous",
      "self",
      "replaced",
      "moved",
      "disabled",
      "renamed",
      "multiple",
      "unsafe",
    ]) {
      assert.equal(await driver.press(target), false, scene);
    }
    assert.deepEqual(calls, []);
    scene = "failed";
    assert.equal(await driver.press(target), false);
    assert.deepEqual(calls, ["invoke"]);
    scene = "normal";
    assert.equal(await driver.press(target), true);
    assert.deepEqual(calls, ["invoke", "invoke"]);
    assert.deepEqual(errors, []);
  },
);

test(
  "Linux AT-SPI controls work on Mango over Unix socket with global/relative offsets and occlusion checks",
  {
    skip:
      (!python || process.platform === "win32") && "Unix Python 3 unavailable",
  },
  async () => {
    const fs = require("node:fs");
    const net = require("node:net");
    const os = require("node:os");
    const path = require("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mango-ctl-"));
    const sock = path.join(dir, "mango.sock");
    let mode = "global";
    const server = net.createServer((conn) => {
      let req = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        req += chunk;
        if (!req.includes("\n")) return;
        const cmd = req.trim();
        const pid = process.pid + 1;
        let reply = { error: "unknown" };
        if (cmd === "get focusing-client") {
          reply = {
            id: 42,
            pid: mode === "self-pid" ? process.pid : pid,
            appid: mode === "self-app" ? "Opensky" : "demo-app",
            monitor: "DP-1",
            is_focused: mode !== "unfocused",
            is_floating: false,
            x: 1925,
            y: 40,
            width: 800,
            height: 600,
          };
        } else if (cmd === "get all-monitors") {
          reply = {
            monitors: [
              {
                name: "DP-1",
                active: true,
                x: 1920,
                y: 0,
                width: 2560,
                height: 1440,
              },
            ],
          };
        } else if (cmd === "get all-clients") {
          reply = {
            clients: [
              {
                id: 42,
                monitor: "DP-1",
                is_visible: true,
                is_minimized: false,
                is_floating: false,
                is_overlay: false,
                x: 1925,
                y: 40,
                width: 800,
                height: 600,
              },
              ...(mode === "covered"
                ? [
                    {
                      id: 99,
                      monitor: "DP-1",
                      is_visible: true,
                      is_minimized: false,
                      is_floating: true,
                      is_overlay: false,
                      x: 1930,
                      y: 60,
                      width: 150,
                      height: 80,
                    },
                  ]
                : []),
            ],
          };
        }
        conn.end(JSON.stringify(reply) + "\n");
      });
    });
    await new Promise((resolve) => server.listen(sock, resolve));
    const mockDbus = String.raw`
import os, sys
from types import SimpleNamespace as NS
mode = os.environ['MODE']
pid = os.getppid() + 1
rel = mode == 'relative'
ox, oy = (0, 0) if rel else (1925, 40)
def ref(p): return (':1.9', p)
def invoke(owner, path, interface, method, signature, args, timeout):
    assert 0 < timeout < 1
    if method == 'GetAddress': return 'fake'
    if method == 'GetConnectionUnixProcessID': return pid
    if method == 'GetChildren':
        if owner == 'org.a11y.atspi.Registry': return [ref('/app')]
        return list(map(ref, {'/app': ['/win'], '/win': ['/button']}.get(path, [])))
    if method == 'GetState':
        enabled = 1 << 8 | 1 << 24
        visible = 1 << 30 | 1 << 25
        focused = 1 << 12 if path == '/button' else 0
        active = 1 << 1 if path == '/win' else 0
        return [visible | enabled | active | focused, 0]
    if method == 'GetRole':
        return {'/win': 23, '/button': 43}[path]
    if method == 'GetExtents':
        if path == '/win':
            if mode == 'mismatch':
                return (500, 500, 300, 200)
            return (ox, oy, 800, 600)
        return (ox + 30, oy + 50, 80, 24)
    if method == 'GetAccessibleAtPoint':
        cx, cy = args[0], args[1]
        if ox + 30 <= cx < ox + 110 and oy + 50 <= cy < oy + 74:
            return ref('/button')
        return ref('/org/a11y/atspi/null')
    if method == 'Get':
        if args[1] == 'NActions': return 1
        return {'/app': 'Demo', '/button': 'Save'}.get(path, '')
    if method == 'GetName':
        return 'click'
    if method == 'DoAction':
        sys.stderr.write('invoke\n')
        return True
    raise AssertionError(method)
bus = NS(call_blocking=invoke)
sys.modules['dbus'] = NS(SessionBus=lambda: bus, bus=NS(BusConnection=lambda addr: bus))
`;
    const calls = [];
    const exec = (file, args, options, done) => {
      assert.equal(options.env.OPENSKY_CUSTOM_API_KEY, undefined);
      assert.equal(options.env.MANGO_INSTANCE_SIGNATURE, sock);
      const child = execFile(
        python,
        [...args.slice(0, -1), mockDbus + "\n" + args.at(-1)],
        {
          ...options,
          timeout: 15_000,
          env: {
            PATH: process.env.PATH,
            MANGO_INSTANCE_SIGNATURE: options.env.MANGO_INSTANCE_SIGNATURE,
            MODE: mode,
          },
        },
        (error, out, err) => {
          for (const line of String(err).split(/\r?\n/).filter(Boolean))
            calls.push(line);
          done(error, out);
        },
      );
      return child;
    };
    const driver = createAdapter({
      platform,
      env: {
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/fake",
        WAYLAND_DISPLAY: "wayland-0",
        MANGO_INSTANCE_SIGNATURE: sock,
        OPENSKY_CUSTOM_API_KEY: "private",
      },
      exec,
    });
    try {
      for (mode of ["global", "relative"]) {
        const snap = await driver.snapshot();
        assert.equal(snap.controls.length, 1, mode);
        assert.deepEqual(
          { ...snap.controls[0], id: "ok" },
          {
            id: "ok",
            role: "button",
            name: "Save",
            x: 1955,
            y: 90,
            width: 80,
            height: 24,
          },
          mode,
        );
        const target = { window: snap.window, control: snap.controls[0] };
        assert.equal(await driver.matches(target), true, mode);
        assert.equal(await driver.press(target), true, mode);
        const focus = await driver.focus();
        assert.deepEqual(focus.frame, {
          x: 1925,
          y: 40,
          width: 800,
          height: 600,
        });
        assert.deepEqual(
          { ...focus.field, id: "ok" },
          { id: "ok", x: 1955, y: 90, width: 80, height: 24 },
        );
      }
      assert.deepEqual(calls, ["invoke", "invoke"]);
      mode = "covered";
      const covered = await driver.snapshot();
      assert.deepEqual(covered.controls, []);
      for (mode of ["self-app", "self-pid", "unfocused", "mismatch"])
        assert.equal(await driver.snapshot(), null, mode);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
