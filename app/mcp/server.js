// Zero-dependency MCP stdio JSON-RPC 2.0 server exposing Opensky's warm
// persistent AI-to-AI delegated worker AND Mango-native Raw Computer Use mode.
const { createInterface } = require("node:readline");
const pkg = require("../../package.json");
const { createDesktopTools } = require("./desktop");

const PROTOCOL_VERSION = "2025-03-26";

const INSTRUCTIONS =
  "Opensky MCP provides two modes on Mango Wayland:\n" +
  "1) Warm Persistent AI GUI Worker (ZERO screenshot bloat in your context): use `opensky_do` (pass `session_id` for fast multi-turn follow-ups on the same warm Terra worker) or `opensky_inspect` (read-only visual QA), plus `opensky_sessions`.\n" +
  "2) Mango-Native Raw Computer Use (faster & lighter than portal-based computer-use): `desktop_windows` (<1ms IPC), `desktop_window_action`, `desktop_launch` (reactive Mango window open wait), `desktop_wait_for` (0% CPU Mango watch stream / local OCR / AT-SPI / pixel-diff settle), `desktop_diff` (0-token before/after visual diff), `desktop_clipboard` (fast wl-copy/wl-paste + safe paste_text), `desktop_app_state` (Mango AT-SPI, 0 screenshots), `desktop_find_text` (local WASM OCR, 0 API tokens), `desktop_screenshot` (clean single-pass grim with optional sidecar grounding map `include_targets` and native-DPI `zoom`), `desktop_input`, and `desktop_batch`.\n" +
  "Live HUD & Kill Switch: when Opensky GUI is running, MCP actions highlight targets on the overlay; Super+Alt+Esc (`opensky --stop`) cancels any running MCP job in <1ms.";

const TOOLS = [
  {
    name: "opensky_do",
    description:
      "Delegate a multi-step desktop job to Opensky's warm persistent AI GUI worker (defaults to gpt-6.1-terra on your ChatGPT subscription) and receive a structured report of actions, observations, problems and solutions — without bloating your context with intermediate screenshots. Pass `session_id` to continue a previous multi-turn worker conversation.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "Clear description of the desktop job to perform and what to check/report back.",
        },
        session_id: {
          type: "string",
          description:
            "Optional session ID returned by a prior opensky_do call to continue on the same warm multi-turn thread.",
        },
        reset_session: {
          type: "boolean",
          description: "Start a fresh thread under the given session_id.",
        },
        approval: {
          type: "string",
          enum: ["matters", "strict", "inspect", "none"],
          description:
            "Safety policy. 'matters' (default) runs safe UI clicks/typing and pauses with needs_approval before risky actions (pay, delete, send, run, move, agree). 'strict' pauses on uncertain clicks/keys. 'inspect' is read-only. 'none' allows unattended execution (still stops on human takeover or Super+Alt+Esc).",
        },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        provider: {
          type: "string",
          enum: ["chatgpt", "ollama", "openrouter", "vercel", "custom"],
        },
        model: {
          type: "string",
          description: "Model ID (default: gpt-6.1-terra).",
        },
        max_rounds: {
          type: "integer",
          description: "Max tool rounds (default: 12, max: 20).",
        },
        pause_on_move: {
          type: "boolean",
          description:
            "Pause if the mouse moves (default: false — pauses only via Super+Alt+Esc / `opensky --stop` or cancel).",
        },
        save_screenshot_path: { type: "string" },
      },
      required: ["task"],
    },
  },
  {
    name: "opensky_inspect",
    description:
      "Fast read-only visual inspection on the warm gpt-6.1-terra worker. Captures the active monitor or a tightly cropped Mango window via single-pass grim JPEG, answers your question or diagnoses UI issues, and returns only concise text.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        session_id: {
          type: "string",
          description: "Optional session_id for multi-turn visual Q&A.",
        },
        reset_session: { type: "boolean" },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        monitor: { type: "string" },
        provider: {
          type: "string",
          enum: ["chatgpt", "ollama", "openrouter", "vercel", "custom"],
        },
        model: { type: "string" },
      },
      required: ["question"],
    },
  },
  {
    name: "opensky_sessions",
    description: "List or close persistent warm Opensky worker sessions.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "close"] },
        session_id: {
          type: "string",
          description: "Session ID to close when action is 'close'.",
        },
      },
    },
  },
  {
    name: "desktop_windows",
    description:
      "List all Mango windows, monitors, focused window and cursor position in <1ms over Mango's Unix IPC socket.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        visible_only: { type: "boolean" },
        monitor: { type: "string" },
        app_id: { type: "string" },
        title: { type: "string" },
      },
    },
  },
  {
    name: "desktop_window_action",
    description:
      "Control Mango windows directly via native compositor IPC: focus, focus_last, move, resize, toggle_floating, toggle_fullscreen, toggle_maximize, center, or close.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "focus",
            "focus_last",
            "move",
            "resize",
            "toggle_floating",
            "toggle_fullscreen",
            "toggle_maximize",
            "center",
            "close",
          ],
        },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        x: { type: "integer" },
        y: { type: "integer" },
        dx: { type: "integer" },
        dy: { type: "integer" },
        width: { type: "integer" },
        height: { type: "integer" },
        dw: { type: "integer" },
        dh: { type: "integer" },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_launch",
    description:
      "Launch a desktop application (with API keys stripped) and reactively wait via Mango's `watch all-clients` socket until its window appears, returning the new window's ID and bounds.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description:
            "Executable name or path (e.g. 'ghostty', 'zen-browser').",
        },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        wait: {
          type: "boolean",
          description: "Wait for the new window to appear (default true).",
        },
        wait_app_id: {
          type: "string",
          description:
            "Optional app_id substring to match (useful when app forks/reuses PID).",
        },
        wait_title: {
          type: "string",
          description: "Optional title substring to match.",
        },
        timeout_ms: { type: "integer", description: "Default 8000ms." },
      },
      required: ["command"],
    },
  },
  {
    name: "desktop_wait_for",
    description:
      "Zero-token reactive wait for a desktop condition (eliminates polling screenshot loops): `window_open`/`window_close`/`window_focus`/`window_title` stream directly from Mango's Unix socket (0% CPU, <1ms wakeup); `text`/`text_gone` use local WASM OCR; `element`/`element_gone` use Mango AT-SPI; `screen_changed`/`screen_settled` use fast raw PPM pixel diff.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        condition: {
          type: "string",
          enum: [
            "window_open",
            "window_close",
            "window_focus",
            "window_title",
            "text",
            "text_gone",
            "element",
            "element_gone",
            "screen_changed",
            "screen_settled",
          ],
        },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        monitor: { type: "string" },
        region: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        query: { type: "string", description: "OCR query for text/text_gone." },
        role: {
          type: "string",
          description: "AT-SPI role for element/element_gone.",
        },
        name: {
          type: "string",
          description: "AT-SPI name for element/element_gone.",
        },
        state: {
          type: "string",
          description: "Required AT-SPI state (e.g. 'enabled', 'focused').",
        },
        exact: { type: "boolean" },
        case_sensitive: { type: "boolean" },
        threshold_percent: {
          type: "number",
          description:
            "Pixel change % threshold for screen_changed/screen_settled.",
        },
        stable_ms: {
          type: "integer",
          description:
            "Required quiet duration for screen_settled (default 400ms).",
        },
        interval_ms: { type: "integer" },
        timeout_ms: {
          type: "integer",
          description: "Default 10000ms (max 60000ms).",
        },
      },
      required: ["condition"],
    },
  },
  {
    name: "desktop_diff",
    description:
      "Zero-token visual change detector using fast raw grim PPM pixel diffs. Call with action:'snapshot' before an action and action:'compare' after to get exact changed_percent and tight global changed_bounds without burning any vision tokens.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["snapshot", "compare"] },
        baseline_id: { type: "string" },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        monitor: { type: "string" },
        region: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        scale: {
          type: "number",
          description: "Capture scale (default 0.5 for ~10ms captures).",
        },
        threshold_percent: { type: "number", description: "Default 0.2%." },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_clipboard",
    description:
      "Fast Wayland clipboard tool (`wl-copy`/`wl-paste`): read, write, list_types, or `paste_text` (fast safe paste-and-restore for long/Unicode/multiline text — auto-selects Ctrl+Shift+V for terminals and restores prior clipboard).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["read", "write", "list_types", "paste_text"],
        },
        text: { type: "string" },
        mime_type: { type: "string" },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        auto_focus: { type: "boolean" },
        terminal: {
          type: "boolean",
          description:
            "Force Ctrl+Shift+V vs Ctrl+V (auto-detected by app_id if omitted).",
        },
        restore: {
          type: "boolean",
          description:
            "Restore previous clipboard after paste_text (default true).",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_app_state",
    description:
      "Inspect a Mango window's AT-SPI accessibility tree with verified global screen coordinates (0 screenshots, 0 vision tokens). Returns a snapshot_id and element indices usable in desktop_input/desktop_batch.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        interactive_only: { type: "boolean" },
        max_nodes: { type: "integer" },
        max_depth: { type: "integer" },
      },
    },
  },
  {
    name: "desktop_find_text",
    description:
      "Run local Tesseract WASM OCR on the active monitor, a specific Mango window, or a region (0 API tokens). Pass query to locate exact text coordinates for clicking, or omit query to read all visible text lines.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        monitor: { type: "string" },
        region: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        exact: { type: "boolean" },
        case_sensitive: { type: "boolean" },
        max_matches: { type: "integer" },
      },
    },
  },
  {
    name: "desktop_screenshot",
    description:
      "Capture a clean single-pass grim screenshot (zero portal prompts) of the active monitor, a tightly cropped Mango window, a monitor, a region, or a native 1:1 DPI `zoom` box. Pass `include_targets: 'atspi' | 'ocr' | 'both'` to attach a zero-occlusion structured grounding map alongside the clean image.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          enum: ["active_monitor", "window", "monitor", "region", "all"],
        },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        monitor: { type: "string" },
        region: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        zoom: {
          type: "object",
          description:
            "Capture this global box at native 1:1 DPI without downscaling.",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        include_targets: {
          type: "string",
          enum: ["atspi", "ocr", "both"],
          description:
            "Attach a zero-occlusion structured target coordinate table alongside the clean image.",
        },
        format: { type: "string", enum: ["jpeg", "png"] },
        quality: { type: "integer" },
        max_dimension: { type: "integer" },
        save_path: { type: "string" },
      },
    },
  },
  {
    name: "desktop_input",
    description:
      "Execute a fast raw desktop input action on Mango: move, click, double_click, right_click, middle_click, drag, scroll, type, paste_text, press, perform_action (AT-SPI), set_value (AT-SPI EditableText/Value), or wait. Supports targeting by (x, y), AT-SPI element_index/selector, or local OCR text, plus optional post-action `observe` ('diff' | 'window_screenshot' | 'screenshot' | 'app_state' | 'ocr').",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "move",
            "click",
            "double_click",
            "right_click",
            "middle_click",
            "drag",
            "scroll",
            "type",
            "paste_text",
            "press",
            "perform_action",
            "set_value",
            "wait",
          ],
        },
        x: { type: "number" },
        y: { type: "number" },
        from: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" } },
          required: ["x", "y"],
        },
        to: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" } },
          required: ["x", "y"],
        },
        steps: { type: "integer" },
        button: { type: "string", enum: ["left", "right", "middle"] },
        count: { type: "integer" },
        dx: {
          type: "number",
          description: "Horizontal scroll amount (100 ≈ 1 wheel notch).",
        },
        dy: {
          type: "number",
          description:
            "Vertical scroll amount (100 ≈ 1 wheel notch, positive = down, e.g. 500 for half a page).",
        },
        text: { type: "string" },
        value: { type: "number" },
        key: { type: "string" },
        snapshot_id: { type: "string" },
        element_index: { type: "integer" },
        selector: {
          type: "object",
          properties: {
            role: { type: "string" },
            name: { type: "string" },
            exact: { type: "boolean" },
          },
        },
        action_name: { type: "string" },
        match_index: { type: "integer" },
        exact: { type: "boolean" },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        auto_focus: { type: "boolean" },
        ms: { type: "integer" },
        observe: {
          type: "string",
          enum: [
            "none",
            "diff",
            "window_screenshot",
            "screenshot",
            "app_state",
            "ocr",
          ],
        },
        settle_ms: { type: "integer" },
        save_screenshot_path: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_batch",
    description:
      "Execute an ordered sequence of up to 30 raw desktop actions (focus_window, window_action, move, click, double_click, right_click, drag, scroll, type, paste_text, press, perform_action, set_value, wait) in a single tool call, with optional single post-batch `observe` ('diff' | 'window_screenshot' | 'screenshot' | 'app_state' | 'ocr').",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        steps: { type: "array", items: { type: "object" } },
        window_id: { type: "integer" },
        app_id: { type: "string" },
        title: { type: "string" },
        auto_focus: { type: "boolean" },
        observe: {
          type: "string",
          enum: [
            "none",
            "diff",
            "window_screenshot",
            "screenshot",
            "app_state",
            "ocr",
          ],
        },
        settle_ms: { type: "integer" },
        save_screenshot_path: { type: "string" },
      },
      required: ["steps"],
    },
  },
];

function formatToolResult(result) {
  if (result && typeof result === "object" && result._image) {
    const { _image, ...rest } = result;
    return {
      content: [
        { type: "text", text: JSON.stringify(rest) },
        { type: "image", data: _image.data, mimeType: _image.mimeType },
      ],
    };
  }
  return {
    content: [
      {
        type: "text",
        text: typeof result === "string" ? result : JSON.stringify(result),
      },
    ],
  };
}

function createServer({ desktop = createDesktopTools(), tools = TOOLS } = {}) {
  const dispatch = {
    opensky_do: (a, s) => desktop.openskyDo(a, s),
    opensky_inspect: (a, s) => desktop.openskyInspect(a, s),
    opensky_sessions: (a) => desktop.openskySessions(a),
    desktop_windows: (a, s) => desktop.desktopWindows(a, s),
    desktop_window_action: (a, s) => desktop.desktopWindowAction(a, s),
    desktop_launch: (a, s) => desktop.desktopLaunch(a, s),
    desktop_wait_for: (a, s) => desktop.desktopWaitFor(a, s),
    desktop_diff: (a, s) => desktop.desktopDiff(a, s),
    desktop_clipboard: (a, s) => desktop.desktopClipboard(a, s),
    desktop_app_state: (a, s) => desktop.desktopAppState(a, s),
    desktop_find_text: (a, s) => desktop.desktopFindText(a, s),
    desktop_screenshot: (a, s) => desktop.desktopScreenshot(a, s),
    desktop_input: (a, s) => desktop.desktopInput(a, s),
    desktop_batch: (a, s) => desktop.desktopBatch(a, s),
  };

  async function handleMessage(msg, signal) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }
    const { id, method, params } = msg;
    if (id === undefined) return null;
    try {
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "opensky-mcp", version: pkg.version },
            instructions: INSTRUCTIONS,
          },
        };
      }
      if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
      if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools } };
      }
      if (method === "tools/call") {
        const name = params?.name;
        const handler =
          name && Object.hasOwn(dispatch, name) ? dispatch[name] : null;
        if (!handler) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown tool: ${name}` },
          };
        }
        try {
          const out = await handler(params?.arguments || {}, signal);
          return { jsonrpc: "2.0", id, result: formatToolResult(out) };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: err?.message || String(err) }],
            },
          };
        }
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err?.message || "Internal error" },
      };
    }
  }

  function listen({ stdin = process.stdin, stdout = process.stdout } = {}) {
    const controller = new AbortController();
    const rl = createInterface({ input: stdin, crlfDelay: Infinity });
    const send = (obj) => {
      if (obj) stdout.write(JSON.stringify(obj) + "\n");
    };
    let chain = Promise.resolve();
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      chain = chain
        .then(() => handleMessage(parsed, controller.signal))
        .then((reply) => send(reply))
        .catch(() => {});
    });
    const shutdown = () => {
      controller.abort();
      desktop.close?.();
      rl.close();
    };
    rl.on("close", shutdown);
    return { close: shutdown };
  }

  return { handleMessage, listen, close: () => desktop.close?.() };
}

module.exports = { createServer, TOOLS, INSTRUCTIONS };
