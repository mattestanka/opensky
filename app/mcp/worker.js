// Warm persistent Codex app-server pool with multi-turn session_id support.
// Avoids cold-spawning `codex app-server` (~1.5-2s) on every opensky_do /
// opensky_inspect call and lets callers continue a desktop worker conversation
// across turns without re-explaining context.
const { createHash, randomBytes } = require("node:crypto");
const { tmpdir } = require("node:os");
const { Server } = require("../codex");
const { tool, validate, maxSteps } = require("../commands");
const { instructions } = require("../realtime");
const { codexModels } = require("../providers");

const IDLE_SERVER_MS = 5 * 60_000;
const SESSION_TTL_MS = 15 * 60_000;
const MAX_SESSIONS = 8;

function frameHash(url) {
  if (
    typeof url !== "string" ||
    !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)
  )
    return null;
  return createHash("sha256").update(url).digest("hex");
}

class WorkerPool {
  constructor({
    Transport = Server,
    idleMs = IDLE_SERVER_MS,
    sessionTtlMs = SESSION_TTL_MS,
  } = {}) {
    this.Transport = Transport;
    this.idleMs = idleMs;
    this.sessionTtlMs = sessionTtlMs;
    this.server = null;
    this.readyPromise = null;
    this.models = null;
    this.sessions = new Map();
    this.activeTurns = new Map(); // threadId -> active turn handler
    this.idleTimer = null;
    this.closed = false;
  }

  _clearIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  _scheduleIdle() {
    this._clearIdle();
    if (this.activeTurns.size > 0 || !this.server) return;
    this.idleTimer = setTimeout(() => {
      if (this.activeTurns.size === 0) this._dropServer("Idle timeout");
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  _pruneSessions() {
    const now = Date.now();
    for (const [id, sess] of this.sessions) {
      if (
        now - sess.lastUsedAt > this.sessionTtlMs &&
        !this.activeTurns.has(sess.threadId)
      )
        this.sessions.delete(id);
    }
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      const sess = this.sessions.get(oldest);
      if (sess && this.activeTurns.has(sess.threadId)) break;
      this.sessions.delete(oldest);
    }
  }

  _dropServer(reason) {
    this._clearIdle();
    const srv = this.server;
    this.server = null;
    this.readyPromise = null;
    this.models = null;
    this.sessions.clear();
    const turns = [...this.activeTurns.values()];
    this.activeTurns.clear();
    for (const turn of turns) turn.fail(reason || "Codex server disconnected.");
    try {
      srv?.close();
    } catch {}
  }

  async ensureServer() {
    if (this.closed) throw Error("Worker pool is closed.");
    this._clearIdle();
    if (this.server && !this.server.closed && this.models) {
      return { server: this.server, models: this.models, warm: true };
    }
    if (!this.readyPromise) {
      this.readyPromise = (async () => {
        const srv = new this.Transport();
        this.server = srv;
        srv.onError = (message) => {
          if (this.server === srv) this._dropServer(message);
        };
        srv.onEvent = (msg) => {
          const threadId = msg.params?.threadId;
          const handler = threadId && this.activeTurns.get(threadId);
          if (!handler) {
            if (msg.id != null) {
              srv.send({
                id: msg.id,
                result: { success: false, contentItems: [] },
              });
            }
            return;
          }
          handler.receive(msg).catch((err) => handler.fail(err.message));
        };
        const signedIn = await srv.account();
        if (!signedIn) {
          this._dropServer("Sign in with ChatGPT first (run `codex login`).");
          throw Error("Sign in with ChatGPT first (run `codex login`).");
        }
        const { data } = await srv.request("model/list");
        this.models = codexModels(data);
        if (!this.models.length) {
          this._dropServer("No ChatGPT vision models available.");
          throw Error("No ChatGPT vision models available.");
        }
        return { server: srv, models: this.models, warm: false };
      })().finally(() => {
        this.readyPromise = null;
      });
    }
    return this.readyPromise;
  }

  async _getOrCreateSession(
    server,
    models,
    { sessionId, resetSession, model: requestedModel, preferences, readOnly },
  ) {
    this._pruneSessions();
    if (sessionId && resetSession) this.sessions.delete(sessionId);
    if (sessionId && this.sessions.has(sessionId)) {
      const existing = this.sessions.get(sessionId);
      if (!requestedModel || existing.model === requestedModel) {
        existing.lastUsedAt = Date.now();
        return { session: existing, reused: true };
      }
      // Model changed for same sessionId: start a fresh thread under that ID.
      this.sessions.delete(sessionId);
    }
    const chosen = requestedModel
      ? models.find((m) => m.id === requestedModel)
      : models.find((m) => m.id === "gpt-6.2-sol") ||
        models.find((m) => m.id === "gpt-6.1-terra") ||
        models[0];
    if (!chosen)
      throw Error(
        `ChatGPT vision model "${requestedModel}" is not available on this account.`,
      );
    const { thread } = await server.request("thread/start", {
      model: chosen.id,
      modelProvider: "openai",
      ephemeral: true,
      cwd: tmpdir(),
      sandbox: "read-only",
      approvalPolicy: "never",
      environments: [],
      baseInstructions:
        instructions +
        (readOnly
          ? " Read-only inspection mode: do NOT call any tools. Answer concisely from the screenshot."
          : " Only use the desktop function. Do not use shell, filesystem, other tools or agents."),
      developerInstructions: preferences || null,
      dynamicTools: readOnly
        ? []
        : [
            {
              type: "function",
              name: tool.name,
              description: tool.description,
              inputSchema: tool.parameters,
            },
          ],
    });
    const id = sessionId || "sky_" + randomBytes(5).toString("hex");
    const session = {
      id,
      threadId: thread.id,
      model: chosen.id,
      readOnly: Boolean(readOnly),
      turns: 0,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    if (!readOnly || sessionId) this.sessions.set(id, session);
    return { session, reused: false };
  }

  closeSession(sessionId) {
    return this.sessions.delete(sessionId);
  }

  listSessions() {
    this._pruneSessions();
    return [...this.sessions.values()].map((s) => ({
      session_id: s.id,
      model: s.model,
      turns: s.turns,
      read_only: s.readOnly,
      age_ms: Date.now() - s.createdAt,
      idle_ms: Date.now() - s.lastUsedAt,
    }));
  }

  async runTurn({
    prompt,
    model,
    sessionId,
    resetSession = false,
    preferences = "",
    readOnly = false,
    frame,
    observe,
    act,
    arm,
    onSession,
    signal,
  }) {
    signal?.throwIfAborted();
    const { server, models, warm } = await this.ensureServer();
    signal?.throwIfAborted();
    const { session, reused } = await this._getOrCreateSession(server, models, {
      sessionId,
      resetSession,
      model,
      preferences,
      readOnly,
    });
    onSession?.(session.id, reused, warm);
    if (this.activeTurns.has(session.threadId))
      throw Error(`Session "${session.id}" already has an active turn.`);

    const url = await frame();
    signal?.throwIfAborted();
    const hint = observe ? await observe(url) : "";
    signal?.throwIfAborted();

    const input = [
      ...(url ? [{ type: "image", url }] : []),
      ...(hint ? [{ type: "text", text: hint, text_elements: [] }] : []),
      { type: "text", text: prompt, text_elements: [] },
    ];

    return new Promise((resolve, reject) => {
      let settled = false;
      let turnId = null;
      const state = {
        reply: "",
        rounds: 0,
        pending: false,
        replanned: false,
        seen: new Set(),
        lastFrame: frameHash(url),
        frameChanged: false,
      };

      const cleanup = () => {
        this.activeTurns.delete(session.threadId);
        signal?.removeEventListener("abort", onAbort);
        session.lastUsedAt = Date.now();
        this._scheduleIdle();
      };

      const finish = (err, text) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else {
          session.turns++;
          resolve({
            text: text || "Done",
            model: session.model,
            session_id: session.id,
            session_reused: reused,
            server_warm: warm,
            session_turns: session.turns,
          });
        }
      };

      const abortTurn = () => {
        if (turnId && server && !server.closed) {
          server
            .request("turn/interrupt", {
              threadId: session.threadId,
              turnId,
            })
            .catch(() => {});
        }
      };

      const onAbort = () => {
        abortTurn();
        finish(signal.reason || Error("Cancelled"));
      };

      const handler = {
        fail: (message) => {
          abortTurn();
          finish(Error(message));
        },
        receive: async ({ id, method, params: p }) => {
          if (settled) return;
          if (turnId && (p?.turnId || p?.turn?.id) !== turnId) {
            if (id != null)
              server.send({
                id,
                result: { success: false, contentItems: [] },
              });
            return;
          }
          if (method === "item/tool/call") {
            if (readOnly) {
              server.send({
                id,
                result: {
                  success: false,
                  contentItems: [
                    {
                      type: "inputText",
                      text: "Read-only mode: do not call tools. Answer from the screenshot.",
                    },
                  ],
                },
              });
              return;
            }
            if (state.pending || id == null || state.seen.has(id))
              throw Error("Paused · Duplicate or overlapping tool request.");
            state.seen.add(id);
            if (p.tool !== "desktop" || ++state.rounds > 20)
              throw Error("Paused. Ask to continue.");
            const steps = p.arguments?.steps;
            if (
              Array.isArray(steps) &&
              steps.length > maxSteps &&
              !state.replanned
            ) {
              state.replanned = true;
              server.send({
                id,
                result: {
                  success: false,
                  contentItems: [
                    {
                      type: "inputText",
                      text: `No actions ran. Send at most ${maxSteps} actions including waits, then inspect the screen before continuing.`,
                    },
                  ],
                },
              });
              return;
            }
            let validated;
            try {
              validated = validate(steps);
            } catch (err) {
              if (!state.repaired && !/^Expected 1/.test(err.message)) {
                state.repaired = true;
                server.send({
                  id,
                  result: {
                    success: false,
                    contentItems: [
                      {
                        type: "inputText",
                        text: `No actions ran: ${err.message}. Use coordinates 0..1000 (both x and y together; omit x/y on type and press), valid shortcuts (never bare meta/super — e.g. meta+space to open search), and supported actions.`,
                      },
                    ],
                  },
                });
                return;
              }
              if (!settled) handler.fail(err.message);
              return;
            }
            state.pending = true;
            let actionResult;
            try {
              actionResult = await act(validated, false);
            } catch (err) {
              if (!settled) handler.fail(err.message);
              return;
            }
            if (settled) return;
            arm?.();
            const imageUrl = await frame();
            if (settled) return;
            const nextHint = observe ? await observe(imageUrl) : "";
            if (settled) return;
            const hash = frameHash(imageUrl);
            const unchanged = Boolean(hash && hash === state.lastFrame);
            const repeatForWait =
              unchanged &&
              state.frameChanged &&
              steps.every((step) => step.action === "wait");
            const contentItems = [
              {
                type: "inputText",
                text: [
                  actionResult || "Executed",
                  repeatForWait &&
                    "The screen stayed the same while waiting. Use the attached image.",
                  unchanged &&
                    !repeatForWait &&
                    "Fresh screenshot is unchanged. Refer to the last image in this turn.",
                  nextHint,
                ]
                  .filter(Boolean)
                  .join("\n"),
              },
            ];
            if (!unchanged || repeatForWait)
              contentItems.push({ type: "inputImage", imageUrl });
            state.pending = false;
            server.send({ id, result: { success: true, contentItems } });
            state.frameChanged = Boolean(hash && state.lastFrame && !unchanged);
            state.lastFrame = hash;
            return;
          }
          if (
            method === "item/agentMessage/delta" &&
            typeof p?.delta === "string"
          )
            state.reply += p.delta;
          if (
            method === "item/completed" &&
            p?.item?.type === "agentMessage" &&
            typeof p.item.text === "string"
          )
            state.reply = p.item.text;
          if (method === "turn/completed") {
            if (state.pending)
              return handler.fail("ChatGPT ended the turn during an action.");
            if (p?.turn?.status !== "completed")
              return handler.fail(
                p?.turn?.error?.message || "ChatGPT request interrupted.",
              );
            finish(null, state.reply || "Done");
          }
        },
      };

      this.activeTurns.set(session.threadId, handler);
      signal?.addEventListener("abort", onAbort, { once: true });
      arm?.();
      server
        .request("turn/start", {
          threadId: session.threadId,
          input,
          effort: "low",
        })
        .then(({ turn }) => {
          if (settled) {
            if (turn?.id) {
              turnId = turn.id;
              abortTurn();
            }
            return;
          }
          turnId = turn.id;
        })
        .catch((err) => handler.fail(err.message));
    });
  }

  close() {
    this.closed = true;
    this._dropServer("Worker pool closed.");
  }
}

module.exports = { WorkerPool };
