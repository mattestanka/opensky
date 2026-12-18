// Rich Mango AT-SPI accessibility inspector and actor.
// Reads scoped interactive trees, invokes native AT-SPI actions and sets
// values/text directly via D-Bus, using Mango's Unix socket for geometry.
const { execFile } = require("node:child_process");
const { randomBytes } = require("node:crypto");

const helper = String.raw`
import dbus, json, os, socket, sys, time
from collections import deque

MANGO_SOCK = os.environ.get('MANGO_INSTANCE_SIGNATURE') or ''
ACCESSIBLE = 'org.a11y.atspi.Accessible'
COMPONENT = 'org.a11y.atspi.Component'
ACTION = 'org.a11y.atspi.Action'
TEXT = 'org.a11y.atspi.Text'
EDITABLE = 'org.a11y.atspi.EditableText'
VALUE = 'org.a11y.atspi.Value'
REGISTRY = ('org.a11y.atspi.Registry', '/org/a11y/atspi/accessible/root')

ROLE_NAMES = {
    7: 'checkbox', 11: 'combobox', 16: 'dialog', 23: 'frame', 34: 'menu',
    35: 'menuitem', 37: 'tab', 39: 'panel', 40: 'password', 43: 'button',
    44: 'radio', 51: 'slider', 52: 'spinbutton', 61: 'text', 69: 'window',
    79: 'entry', 88: 'link', 100: 'heading', 102: 'listitem', 104: 'tablecell',
    130: 'switch',
}
INTERACTIVE_ROLES = {7, 11, 35, 37, 40, 43, 44, 51, 52, 61, 79, 88, 102, 130}
WINDOWS = {16, 23, 69}
ACTIVE = 1 << 1
CHECKED = 1 << 2
EDITABLE_BIT = 1 << 7
ENABLED = (1 << 8) | (1 << 24)
FOCUSED = 1 << 12
SELECTED = 1 << 23
VISIBLE = (1 << 25) | (1 << 30)
EXCLUDED = (1 << 6) | (1 << 15) | (1 << 27)  # defunct, iconified, stale

def mango_query(cmd):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(0.2)
    try:
        s.connect(MANGO_SOCK)
        s.sendall((cmd + '\n').encode())
        chunks = []
        total = 0
        while total < 524288:
            chunk = s.recv(8192)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        data = json.loads(b''.join(chunks).decode('utf-8'))
        if isinstance(data, dict) and 'error' in data:
            return None
        return data
    finally:
        s.close()

def find_client(req):
    wid = req.get('window_id')
    if wid is not None:
        c = mango_query(f'get client {int(wid)}')
        if isinstance(c, dict) and c.get('id'):
            return c
    c = mango_query('get focusing-client')
    return c if isinstance(c, dict) and c.get('id') else None

def mango_offset(win_ext, c):
    wx, wy, ww, wh = (int(v) for v in win_ext)
    cx, cy, cw, ch = int(round(c['x'])), int(round(c['y'])), int(round(c['width'])), int(round(c['height']))
    if ww <= 0 or wh <= 0:
        return None
    if abs(wx - cx) <= 48 and abs(wy - cy) <= 80 and abs(ww - cw) <= 96 and abs(wh - ch) <= 128:
        return (0, 0)
    if wx == 0 and wy == 0 and abs(ww - cw) <= 48 and abs(wh - ch) <= 80:
        return (cx, cy)
    return (0, 0) if (wx > 0 or wy > 0) else (cx, cy)

def call(obj, method, sig='', *args, iface=ACCESSIBLE):
    return bus.call_blocking(*obj, iface, method, sig, args, timeout=0.2)

def prop(obj, name, iface=ACCESSIBLE):
    return call(obj, 'Get', 'ss', iface, name, iface='org.freedesktop.DBus.Properties')

def safe_prop(obj, name, iface=ACCESSIBLE, default=None):
    try:
        return prop(obj, name, iface)
    except Exception:
        return default

def get_interfaces(obj):
    try:
        return set(call(obj, 'GetInterfaces'))
    except Exception:
        return set()

def get_actions(obj, ifaces):
    if ACTION not in ifaces:
        return []
    try:
        n = int(safe_prop(obj, 'NActions', ACTION, 0) or 0)
        return [str(call(obj, 'GetName', 'i', i, iface=ACTION)) for i in range(min(n, 8))]
    except Exception:
        return []

def get_value(obj, ifaces, role):
    if role == 40:
        return None  # Never read password fields.
    if TEXT in ifaces:
        try:
            n = int(safe_prop(obj, 'CharacterCount', TEXT, 0) or 0)
            if 0 < n <= 200:
                return str(call(obj, 'GetText', 'ii', 0, n, iface=TEXT))
            if n > 200:
                return str(call(obj, 'GetText', 'ii', 0, 200, iface=TEXT)) + '…'
        except Exception:
            pass
    if VALUE in ifaces:
        v = safe_prop(obj, 'CurrentValue', VALUE, None)
        if v is not None:
            return float(v)
    return None

def active_app_window(pid):
    try:
        apps = call(REGISTRY, 'GetChildren')
    except Exception:
        return None
    matches = []
    for app in apps:
        if not app[0].startswith(':'):
            continue
        try:
            owner = bus.call_blocking('org.freedesktop.DBus', '/org/freedesktop/DBus',
                                      'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
                                      's', (app[0],), timeout=0.15)
        except Exception:
            continue
        if int(owner) != int(pid):
            continue
        try:
            wins = call(app, 'GetChildren')
        except Exception:
            continue
        for w in wins:
            if w[0] != app[0]:
                continue
            try:
                bits = call(w, 'GetState')[0]
                role = int(call(w, 'GetRole'))
                if role in WINDOWS and bits & VISIBLE == VISIBLE and not bits & EXCLUDED:
                    matches.append((w, bool(bits & ACTIVE)))
            except Exception:
                continue
    for w, is_active in matches:
        if is_active:
            return w
    return matches[0][0] if matches else None

def op_snapshot(req):
    c = find_client(req)
    if not c:
        return {'error': 'No matching Mango window found.'}
    win = active_app_window(c['pid'])
    if not win:
        return {
            'window': {
                'id': c['id'], 'pid': c['pid'], 'appid': c.get('appid', ''),
                'title': c.get('title', ''), 'monitor': c.get('monitor', ''),
                'bounds': {'x': int(round(c['x'])), 'y': int(round(c['y'])),
                           'width': int(round(c['width'])), 'height': int(round(c['height']))},
            },
            'atspi_available': False,
            'elements': [],
            'note': 'This app does not expose an AT-SPI tree (use desktop_find_text OCR or desktop_screenshot).',
        }
    win_ext = call(win, 'GetExtents', 'u', 0, iface=COMPONENT)
    ox, oy = mango_offset(win_ext, c)
    interactive_only = bool(req.get('interactive_only', True))
    max_nodes = max(1, min(1000, int(req.get('max_nodes', 250))))
    max_depth = max(1, min(64, int(req.get('max_depth', 32))))
    deadline = time.monotonic() + 1.2
    pending = deque([(win, 0)])
    seen = set()
    elements = []
    focused_el = None
    truncated = False
    while pending:
        if time.monotonic() > deadline or len(elements) >= max_nodes:
            truncated = True
            break
        obj, depth = pending.popleft()
        if obj in seen:
            continue
        seen.add(obj)
        try:
            bits = int(call(obj, 'GetState')[0])
        except Exception:
            continue
        if bits & VISIBLE != VISIBLE or bits & EXCLUDED:
            continue
        try:
            role = int(call(obj, 'GetRole'))
        except Exception:
            continue
        if role in WINDOWS and obj != win:
            continue
        ifaces = get_interfaces(obj)
        actions = get_actions(obj, ifaces)
        editable = bool(bits & EDITABLE_BIT) or EDITABLE in ifaces
        is_focused = bool(bits & FOCUSED) and obj != win
        is_interactive = (role in INTERACTIVE_ROLES or bool(actions) or editable or is_focused)
        name = str(safe_prop(obj, 'Name', ACCESSIBLE, '') or '').strip()
        if not interactive_only or is_interactive or (role == 100 and name):
            try:
                lx, ly, lw, lh = (int(v) for v in call(obj, 'GetExtents', 'u', 0, iface=COMPONENT))
            except Exception:
                lx, ly, lw, lh = 0, 0, 0, 0
            if lw > 0 and lh > 0 and (name or editable or actions or is_focused):
                states = []
                if bits & ENABLED == ENABLED: states.append('enabled')
                if is_focused: states.append('focused')
                if bits & CHECKED: states.append('checked')
                if bits & SELECTED: states.append('selected')
                if editable: states.append('editable')
                role_name = ROLE_NAMES.get(role) or str(safe_prop(obj, 'RoleName', ACCESSIBLE, '') or f'role_{role}')
                val = get_value(obj, ifaces, role)
                bx, by = lx + ox, ly + oy
                item = {
                    'index': len(elements),
                    'ref': [obj[0], obj[1]],
                    'role': role_name,
                    'name': name[:160],
                    'bounds': {'x': bx, 'y': by, 'width': lw, 'height': lh},
                    'center_x': bx + lw // 2,
                    'center_y': by + lh // 2,
                    'states': states,
                    'editable': editable,
                }
                if actions:
                    item['actions'] = actions
                if val is not None:
                    item['value'] = val
                elements.append(item)
                if is_focused:
                    focused_el = item['index']
        if depth < max_depth and len(seen) < 2000:
            try:
                kids = call(obj, 'GetChildren')
                for kid in kids[:256]:
                    if kid[0] == win[0] and kid not in seen:
                        pending.append((kid, depth + 1))
            except Exception:
                pass
    return {
        'window': {
            'id': c['id'], 'pid': c['pid'], 'appid': c.get('appid', ''),
            'title': c.get('title', ''), 'monitor': c.get('monitor', ''),
            'bounds': {'x': int(round(c['x'])), 'y': int(round(c['y'])),
                       'width': int(round(c['width'])), 'height': int(round(c['height']))},
        },
        'atspi_available': True,
        'focused_index': focused_el,
        'truncated': truncated,
        'elements': elements,
    }

def op_action(req):
    obj = tuple(req['ref'])
    want = (req.get('action_name') or '').casefold()
    n = int(safe_prop(obj, 'NActions', ACTION, 0) or 0)
    if n <= 0:
        return {'ok': False, 'error': 'Element exposes no AT-SPI actions.'}
    chosen = 0
    if want:
        for i in range(n):
            if str(call(obj, 'GetName', 'i', i, iface=ACTION)).casefold() == want:
                chosen = i
                break
        else:
            return {'ok': False, 'error': f'Action "{want}" not found on element.'}
    action_name = str(call(obj, 'GetName', 'i', chosen, iface=ACTION))
    ok = bool(call(obj, 'DoAction', 'i', chosen, iface=ACTION))
    return {'ok': ok, 'action': action_name}

def op_set_value(req):
    obj = tuple(req['ref'])
    ifaces = get_interfaces(obj)
    if 'text' in req and req['text'] is not None:
        if EDITABLE not in ifaces:
            return {'ok': False, 'error': 'Element does not implement AT-SPI EditableText.'}
        text = str(req['text'])
        ok = bool(call(obj, 'SetTextContents', 's', text, iface=EDITABLE))
        readback = None
        if TEXT in ifaces:
            try:
                n = int(safe_prop(obj, 'CharacterCount', TEXT, 0) or 0)
                readback = str(call(obj, 'GetText', 'ii', 0, min(n, 400), iface=TEXT))
            except Exception:
                pass
        return {'ok': ok, 'verified': readback == text if readback is not None else None, 'readback': readback}
    if 'value' in req and req['value'] is not None:
        if VALUE not in ifaces:
            return {'ok': False, 'error': 'Element does not implement AT-SPI Value.'}
        val = float(req['value'])
        call(obj, 'Set', 'ssv', VALUE, 'CurrentValue', dbus.Double(val), iface='org.freedesktop.DBus.Properties')
        after = safe_prop(obj, 'CurrentValue', VALUE, None)
        return {'ok': True, 'value': float(after) if after is not None else val}
    return {'ok': False, 'error': 'Provide text or value.'}

def main(req):
    global bus
    if not MANGO_SOCK:
        return {'error': 'MANGO_INSTANCE_SIGNATURE is not set.'}
    address = dbus.SessionBus().call_blocking('org.a11y.Bus', '/org/a11y/bus',
              'org.a11y.Bus', 'GetAddress', '', (), timeout=0.2)
    bus = dbus.bus.BusConnection(address)
    op = req.get('op')
    if op == 'snapshot':
        return op_snapshot(req)
    if op == 'action':
        return op_action(req)
    if op == 'set_value':
        return op_set_value(req)
    return {'error': 'Unknown operation'}

print(json.dumps(main(json.load(sys.stdin))))
`;

class MangoAtspi {
  constructor({ env = process.env, exec = execFile } = {}) {
    this.env = env;
    this.exec = exec;
    this.snapshots = new Map();
    this.latestId = null;
  }

  _run(request, signal) {
    signal?.throwIfAborted();
    const {
      HOME,
      DBUS_SESSION_BUS_ADDRESS,
      XDG_RUNTIME_DIR,
      MANGO_INSTANCE_SIGNATURE,
    } = this.env;
    if (!MANGO_INSTANCE_SIGNATURE || !DBUS_SESSION_BUS_ADDRESS)
      return Promise.resolve({
        error: "Mango AT-SPI requires MANGO_INSTANCE_SIGNATURE and D-Bus.",
      });
    return new Promise((resolve, reject) => {
      const child = this.exec(
        "/usr/bin/python3",
        ["-I", "-B", "-c", helper],
        {
          env: {
            HOME,
            DBUS_SESSION_BUS_ADDRESS,
            XDG_RUNTIME_DIR,
            MANGO_INSTANCE_SIGNATURE,
          },
          timeout: 2500,
          killSignal: "SIGKILL",
          maxBuffer: 2 * 1024 * 1024,
          signal,
        },
        (error, out) => {
          if (signal?.aborted) return reject(Error("Cancelled"));
          if (error)
            return resolve({
              error:
                "AT-SPI helper failed (check python3-dbus and at-spi2-core).",
            });
          try {
            resolve(JSON.parse(String(out)));
          } catch {
            resolve({ error: "Invalid response from AT-SPI helper." });
          }
        },
      );
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(request));
    });
  }

  async snapshot(
    { windowId, interactiveOnly = true, maxNodes = 250, maxDepth = 32 } = {},
    signal,
  ) {
    const raw = await this._run(
      {
        op: "snapshot",
        window_id: windowId ?? null,
        interactive_only: interactiveOnly,
        max_nodes: maxNodes,
        max_depth: maxDepth,
      },
      signal,
    );
    if (raw.error) return raw;
    const snapshotId = randomBytes(6).toString("hex");
    const refs = new Map();
    const elements = (raw.elements || []).map(({ ref, ...pub }) => {
      refs.set(pub.index, { ref, element: pub });
      return pub;
    });
    this.snapshots.set(snapshotId, {
      id: snapshotId,
      window: raw.window,
      refs,
      elements,
    });
    this.latestId = snapshotId;
    if (this.snapshots.size > 8)
      this.snapshots.delete(this.snapshots.keys().next().value);
    return {
      snapshot_id: snapshotId,
      window: raw.window,
      atspi_available: raw.atspi_available,
      focused_index: raw.focused_index ?? null,
      truncated: Boolean(raw.truncated),
      ...(raw.note ? { note: raw.note } : {}),
      elements,
    };
  }

  resolveElement({ snapshotId, elementIndex, selector }) {
    const id = snapshotId || this.latestId;
    const snap = id && this.snapshots.get(id);
    if (!snap)
      throw Error("No cached AT-SPI snapshot. Call desktop_app_state first.");
    if (elementIndex != null) {
      const entry = snap.refs.get(Number(elementIndex));
      if (!entry)
        throw Error(
          `Element index ${elementIndex} not found in snapshot ${id}.`,
        );
      return { ...entry, snapshot: snap };
    }
    if (selector && typeof selector === "object") {
      const matches = snap.elements.filter((el) => {
        if (
          selector.role &&
          el.role.toLowerCase() !== String(selector.role).toLowerCase()
        )
          return false;
        if (selector.name) {
          const want = String(selector.name).toLowerCase();
          const got = el.name.toLowerCase();
          if (selector.exact ? got !== want : !got.includes(want)) return false;
        }
        return true;
      });
      if (!matches.length) throw Error("No AT-SPI element matched selector.");
      if (matches.length > 1)
        throw Error(
          `Selector matched ${matches.length} elements; narrow it or pass element_index.`,
        );
      return { ...snap.refs.get(matches[0].index), snapshot: snap };
    }
    throw Error("Provide element_index or selector.");
  }

  async performAction(
    { snapshotId, elementIndex, selector, actionName },
    signal,
  ) {
    const { ref, element } = this.resolveElement({
      snapshotId,
      elementIndex,
      selector,
    });
    const res = await this._run(
      { op: "action", ref, action_name: actionName || "" },
      signal,
    );
    return { ...res, element };
  }

  async setValue({ snapshotId, elementIndex, selector, text, value }, signal) {
    const { ref, element } = this.resolveElement({
      snapshotId,
      elementIndex,
      selector,
    });
    const res = await this._run({ op: "set_value", ref, text, value }, signal);
    return { ...res, element };
  }
}

module.exports = { MangoAtspi };
