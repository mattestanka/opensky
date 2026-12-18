// Zero-dependency MCP stdio JSON-RPC 2.0 server exposing Opensky's
// AI-to-AI delegated worker (opensky_do / opensky_inspect) AND blazing-fast
// Mango-native Raw Computer Use primitives.
const { createInterface } = require("node:readline");
const pkg = require("../../package.json");
const { createDesktopTools } = require("./desktop");

const PROTOCOL_VERSION = "2025-03-26";

const INSTRUCTIONS =
  "Opensky MCP provides two modes on Mango Wayland:\n" +
  "1) Delegated AI GUI Worker (ZERO screenshot bloat in your context): use `opensky_do` to instruct Opensky's fast gpt-6.1-terra worker to carry out a multi-step desktop job and report back problems/solutions, or `opensky_inspect` for read-only visual QA.\n" +
  "2) Raw Computer Use (faster & lighter than portal-based computer-use): use `desktop_windows` (0.12ms Mango IPC), `desktop_window_action`, `desktop_app_state` (Mango AT-SPI, 0 screenshots), `desktop_find_text` (local WASM OCR, 0 API tokens), `desktop_screenshot` (single-pass grim active-monitor or window-cropped JPEG), `desktop_input`, and `desktop_batch` (ordered multi-step execution + optional single post-action observation).";

const TOOLS = [
  {
    name: "opensky_do",
    description:
      "Delegate a multi-step desktop job to Opensky's isolated AI GUI worker (defaults to gpt-6.1-terra on your ChatGPT subscription) and receive a structured report of actions, observations, problems and solutions — without bloating your context with intermediate screenshots. Zero-token built-in commands run locally.",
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
        approval: {
          type: "string",
          enum: ["matters", "strict", "inspect", "none"],
          description:
            "Safety policy. 'matters' (default) runs normal UI navigation/clicks/typing and pauses with needs_approval before risky effects (pay, delete, send, run, move, agree). 'strict' pauses on any uncertain click/key. 'inspect' is read-only. 'none' allows unattended execution (still stops on human takeover).",
        },
        window_id: {
          type: "integer",
          description: "Optional Mango window ID to focus before starting.",
        },
        app_id: {
          type: "string",
          description: "Optional app_id substring to focus before starting.",
        },
        title: {
          type: "string",
          description:
            "Optional window title substring to focus before starting.",
        },
        provider: {
          type: "string",
          enum: ["chatgpt", "ollama", "openrouter", "vercel", "custom"],
          description: "Model provider (default: chatgpt).",
        },
        model: {
          type: "string",
          description: "Model ID (default: gpt-6.1-terra for chatgpt).",
        },
        max_rounds: {
          type: "integer",
          description: "Maximum model tool rounds (default: 12, max: 20).",
        },
        save_screenshot_path: {
          type: "string",
          description: "Optional path to save a final JPEG screenshot to disk.",
        },
      },
      required: ["task"],
    },
  },
  {
    name: "opensky_inspect",
    description:
      "Fast read-only visual inspection by Opensky's vision model (defaults to gpt-6.1-terra). Captures the active monitor or a specific Mango window via single-pass grim JPEG, answers your question or diagnoses UI problems, and returns only text (zero image bloat in your context, never clicks or types).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "What to inspect or check visually.",
        },
        window_id: {
          type: "integer",
          description: "Optional Mango window ID to capture tightly.",
        },
        app_id: {
          type: "string",
          description: "Optional app_id substring to capture tightly.",
        },
        title: {
          type: "string",
          description: "Optional window title substring to capture tightly.",
        },
        monitor: {
          type: "string",
          description: "Optional monitor name (e.g. DP-1, DP-2).",
        },
        provider: {
          type: "string",
          enum: ["chatgpt", "ollama", "openrouter", "vercel", "custom"],
        },
        model: {
          type: "string",
          description: "Model ID (default: gpt-6.1-terra).",
        },
      },
      required: ["question"],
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
        visible_only: {
          type: "boolean",
          description: "Only include visible, non-minimized windows.",
        },
        monitor: {
          type: "string",
          description: "Filter by monitor name (e.g. DP-1).",
        },
        app_id: {
          type: "string",
          description: "Case-insensitive app_id substring filter.",
        },
        title: {
          type: "string",
          description: "Case-insensitive title substring filter.",
        },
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
        x: { type: "integer", description: "Target X coordinate for move." },
        y: { type: "integer", description: "Target Y coordinate for move." },
        dx: { type: "integer", description: "Relative X delta for move." },
        dy: { type: "integer", description: "Relative Y delta for move." },
        width: { type: "integer", description: "Target width for resize." },
        height: { type: "integer", description: "Target height for resize." },
        dw: {
          type: "integer",
          description: "Relative width delta for resize.",
        },
        dh: {
          type: "integer",
          description: "Relative height delta for resize.",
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
        window_id: {
          type: "integer",
          description: "Target Mango window ID (default: focused window).",
        },
        app_id: { type: "string", description: "Optional app_id substring." },
        title: { type: "string", description: "Optional title substring." },
        interactive_only: {
          type: "boolean",
          description: "Default true: compact interactive controls only.",
        },
        max_nodes: {
          type: "integer",
          description: "Max elements returned (default 250, max 1000).",
        },
        max_depth: {
          type: "integer",
          description: "Max tree depth (default 32, max 64).",
        },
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
        query: {
          type: "string",
          description: "Text word or phrase to locate. Omit to read all lines.",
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
        exact: { type: "boolean" },
        case_sensitive: { type: "boolean" },
        max_matches: { type: "integer" },
      },
    },
  },
  {
    name: "desktop_screenshot",
    description:
      "Capture the active monitor, a specific Mango window (cropped tightly to save tokens), a monitor, a region, or all displays in a single grim pass — zero portal prompts. Returns inline image + global coordinate metadata, or saves to save_path.",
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
        format: { type: "string", enum: ["jpeg", "png"] },
        quality: {
          type: "integer",
          description: "JPEG quality 20-100 (default 78).",
        },
        max_dimension: {
          type: "integer",
          description: "Max width/height in px (default 1440).",
        },
        save_path: {
          type: "string",
          description: "Save image to this path instead of returning base64.",
        },
      },
    },
  },
  {
    name: "desktop_input",
    description:
      "Execute a fast raw desktop input action on Mango: move, click, double_click, right_click, middle_click, drag, scroll, type, press, perform_action (AT-SPI), set_value (AT-SPI EditableText/Value), or wait. Supports targeting by (x, y), AT-SPI element_index/selector, or local OCR text, plus optional post-action observation in the same call.",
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
            "press",
            "perform_action",
            "set_value",
            "wait",
          ],
        },
        x: { type: "number", description: "Global logical X coordinate." },
        y: { type: "number", description: "Global logical Y coordinate." },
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
        steps: {
          type: "integer",
          description: "Drag interpolation steps (default 10).",
        },
        button: { type: "string", enum: ["left", "right", "middle"] },
        count: { type: "integer" },
        dx: { type: "number", description: "Horizontal scroll delta." },
        dy: {
          type: "number",
          description: "Vertical scroll delta (positive=down, negative=up).",
        },
        text: {
          type: "string",
          description:
            "Text to type, set_value, or locate via local OCR for click/move.",
        },
        value: {
          type: "number",
          description: "Numeric value for AT-SPI set_value.",
        },
        key: {
          type: "string",
          description:
            "Key or shortcut chord (e.g. 'enter', 'primary+l', 'alt+tab').",
        },
        snapshot_id: {
          type: "string",
          description: "Optional AT-SPI snapshot_id from desktop_app_state.",
        },
        element_index: {
          type: "integer",
          description: "AT-SPI element index from desktop_app_state.",
        },
        selector: {
          type: "object",
          properties: {
            role: { type: "string" },
            name: { type: "string" },
            exact: { type: "boolean" },
          },
        },
        action_name: {
          type: "string",
          description: "AT-SPI action name for perform_action.",
        },
        match_index: {
          type: "integer",
          description: "Disambiguate OCR match index.",
        },
        exact: { type: "boolean" },
        window_id: {
          type: "integer",
          description: "Target/guard Mango window ID.",
        },
        app_id: { type: "string" },
        title: { type: "string" },
        auto_focus: {
          type: "boolean",
          description: "Focus target window automatically before input.",
        },
        ms: { type: "integer", description: "Wait duration in ms." },
        observe: {
          type: "string",
          enum: ["none", "window_screenshot", "screenshot", "app_state", "ocr"],
          description:
            "Optional post-action observation returned in the same call.",
        },
        settle_ms: {
          type: "integer",
          description: "Delay before observation (default 60ms).",
        },
        save_screenshot_path: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop_batch",
    description:
      "Execute an ordered sequence of up to 30 raw desktop actions (focus_window, window_action, move, click, double_click, right_click, drag, scroll, type, press, perform_action, set_value, wait) in a single tool call, with optional single post-batch observation.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          items: { type: "object" },
          description:
            "Ordered list of step objects using the same fields as desktop_input (plus focus_window/window_action).",
        },
        window_id: {
          type: "integer",
          description: "Optional Mango window guard for the batch.",
        },
        app_id: { type: "string" },
        title: { type: "string" },
        auto_focus: { type: "boolean" },
        observe: {
          type: "string",
          enum: ["none", "window_screenshot", "screenshot", "app_state", "ocr"],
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
    desktop_windows: (a, s) => desktop.desktopWindows(a, s),
    desktop_window_action: (a, s) => desktop.desktopWindowAction(a, s),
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
    // Notifications have no id and expect no reply.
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
