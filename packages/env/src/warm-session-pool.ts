import {
  KULO_VERSION, type ExternalAgentKind, type ExternalAgentModelInfo, type MainBrainPosture,
} from "@kulo/protocol";
import { extractModelsFromAcpInitialize } from "./external-agent-acp.js";
import {
  asObj, asStr, cleanupPipe, errMsg, ExternalAgentRpc,
  type ExternalAgentPipe, type ExternalAgentPipeFactory, type RpcValue,
} from "./external-agent-rpc.js";

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_CANCEL_TIMEOUT_MS = 2_000;
const STDERR_TAIL_MAX_CHARS = 4_096;
const OPENCLAW_GATEWAY_REFUSED_RE =
  /ECONNREFUSED[^\n]*(?:127\.0\.0\.1|localhost|\[?::1\]?):18789|(?:127\.0\.0\.1|localhost|\[?::1\]?):18789[^\n]*ECONNREFUSED/i;

export const OPENCLAW_GATEWAY_ERROR = "OpenClaw Gateway is not running; start `openclaw gateway` first" as const;

/** Maps low-level ACP transport failures into actionable errors (e.g. stopped OpenClaw gateway). */
export function formatAcpTransportError(kind: ExternalAgentKind, error: unknown, stderrTail = ""): Error {
  const msg = errMsg(error, typeof error === "string" ? error : "ACP transport failed");
  if (kind === "openclaw" && (OPENCLAW_GATEWAY_REFUSED_RE.test(msg) || OPENCLAW_GATEWAY_REFUSED_RE.test(stderrTail))) {
    return new Error(OPENCLAW_GATEWAY_ERROR);
  }
  return error instanceof Error ? error : new Error(msg);
}

/** Strips `--process-per-session` for Antigravity when running in resident warm ACP mode. */
export function resolveWarmAcpArgs(kind: ExternalAgentKind, baseArgs: readonly string[], warm = true): string[] {
  return warm && kind === "antigravity"
    ? baseArgs.filter((arg) => arg !== "--process-per-session")
    : [...baseArgs];
}

export interface WarmPoolKey {
  kind: ExternalAgentKind;
  posture: MainBrainPosture;
  executable: string;
  isolationKey: string;
}

export interface WarmSessionPoolOptions {
  idleTimeoutMs?: number;
  cancelTimeoutMs?: number;
  now?: () => number;
}

export interface WarmAcquireRequest {
  key: WarmPoolKey;
  args: readonly string[];
  cwd: string;
  env?: Record<string, string>;
  readOnly: boolean;
  noLocalClient: boolean;
  runtimePaths: readonly string[];
  pipeFactory: ExternalAgentPipeFactory;
  initializeMeta?: Record<string, unknown>;
  initializeTimeoutMs?: number;
  sessionId?: string;
  cancelMeta?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface WarmTurnHandlers {
  onRequest: (method: string, params: RpcValue, id: string | number) => Promise<unknown>;
  onNotification: (method: string, params: RpcValue) => void;
  onStderr?: (text: string) => void;
  onFailed: (error: Error) => void;
}

export interface WarmPrewarmResult {
  reused: boolean;
  initResult: RpcValue;
  initModels: { models: ExternalAgentModelInfo[]; currentModelId?: string };
  agentCapabilities: RpcValue;
}

export interface WarmTurnLease extends WarmPrewarmResult {
  readonly rpc: ExternalAgentRpc;
  beginHandshake: (requestedSessionId?: string) => Promise<void>;
  bindSession: (sessionId: string) => void;
  endHandshake: () => void;
  cancel: (sessionId?: string) => Promise<void>;
  release: () => void;
  abortAndEvict: () => void;
  stderrTail: () => string;
}

interface ActiveTurnSink extends WarmTurnHandlers {
  failed: boolean;
}

interface WarmEntry {
  readonly keyStr: string;
  readonly key: WarmPoolKey;
  readonly pipe: ExternalAgentPipe;
  readonly rpc: ExternalAgentRpc;
  readonly initResult: RpcValue;
  readonly initModels: { models: ExternalAgentModelInfo[]; currentModelId?: string };
  readonly agentCapabilities: RpcValue;
  alive: boolean;
  closing: boolean;
  activeCount: number;
  lastUsedAt: number;
  stderrTail: string;
  idleTimer?: NodeJS.Timeout;
  pendingSink?: ActiveTurnSink;
  pendingSessionId?: string;
  readonly activeTurns: Map<string, ActiveTurnSink>;
  readonly sessionQueues: Map<string, Promise<void>>;
  handshakeQueue: Promise<void>;
  evictPromise?: Promise<void>;
}

/** Resident warm ACP stdio process pool keyed by `(kind, posture, executable, isolationKey)`. */
export class WarmSessionPool {
  readonly #idleTimeoutMs: number;
  readonly #cancelTimeoutMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, WarmEntry>();
  readonly #spawning = new Map<string, Promise<WarmEntry>>();
  #closed = false;

  constructor(options: WarmSessionPoolOptions = {}) {
    this.#idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.#cancelTimeoutMs = Math.max(1, options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS);
    this.#now = options.now ?? (() => Date.now());
  }

  static keyString(key: WarmPoolKey): string {
    return JSON.stringify([key.kind, key.posture, key.executable, key.isolationKey]);
  }

  get size(): number {
    return this.#entries.size;
  }

  has(key: WarmPoolKey): boolean {
    const e = this.#entries.get(WarmSessionPool.keyString(key));
    return Boolean(e && e.alive && !e.closing);
  }

  /** Prewarms and caches an initialized ACP process for the given isolation key. */
  async prewarm(req: WarmAcquireRequest): Promise<WarmPrewarmResult> {
    if (this.#closed) throw new Error("Warm session pool is closed");
    if (req.signal?.aborted) throw new Error("Prewarm aborted");
    const { entry, reused } = await this.#getOrSpawn(req);
    if (entry.activeCount === 0 && entry.alive && !entry.closing) {
      this.#touchIdle(entry);
    }
    return {
      reused,
      initResult: entry.initResult,
      initModels: entry.initModels,
      agentCapabilities: entry.agentCapabilities,
    };
  }

  /** Acquires a serialized turn lease on a resident ACP process, spawning if needed. */
  async acquireTurn(req: WarmAcquireRequest, handlers: WarmTurnHandlers): Promise<WarmTurnLease> {
    while (true) {
      if (this.#closed) throw new Error("Warm session pool is closed");
      if (req.signal?.aborted) throw new Error("Warm ACP turn aborted");
      const { entry, reused } = await this.#getOrSpawn(req);
      this.#clearIdle(entry);

      if (req.sessionId) {
        while (entry.sessionQueues.has(req.sessionId)) {
          await entry.sessionQueues.get(req.sessionId)?.catch(() => {});
          if (this.#closed) throw new Error("Warm session pool is closed");
          if (req.signal?.aborted) throw new Error("Warm ACP turn aborted");
          if (!entry.alive || entry.closing) break;
        }
        if (!entry.alive || entry.closing) continue;
      }

      if (this.#closed) throw new Error("Warm session pool is closed");
      if (!entry.alive || entry.closing) continue;

      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => { resolveDone = resolve; });
      let boundSessionId = req.sessionId;
      if (boundSessionId) entry.sessionQueues.set(boundSessionId, donePromise);
      entry.activeCount += 1;
      entry.lastUsedAt = this.#now();

      const sink: ActiveTurnSink = { ...handlers, failed: false };
      let finished = false;
      let holdingHandshake = false;
      let releaseHandshake: (() => void) | undefined;
      let cancelTimer: NodeJS.Timeout | undefined;

      const clearCancelTimer = () => {
        if (!cancelTimer) return;
        clearTimeout(cancelTimer);
        cancelTimer = undefined;
      };

      const endHandshake = () => {
        if (entry.pendingSink === sink) {
          entry.pendingSink = undefined;
          entry.pendingSessionId = undefined;
        }
        if (holdingHandshake) {
          holdingHandshake = false;
          releaseHandshake?.();
          releaseHandshake = undefined;
        }
      };

      const beginHandshake = async (requestedSessionId?: string) => {
        const prev = entry.handshakeQueue;
        let nextRel!: () => void;
        const nextGate = new Promise<void>((resolve) => { nextRel = resolve; });
        entry.handshakeQueue = prev.then(() => nextGate, () => nextGate);
        await prev.catch(() => {});
        if (finished || this.#closed || !entry.alive || entry.closing) {
          nextRel();
          throw new Error("Warm ACP process unavailable during handshake");
        }
        holdingHandshake = true;
        releaseHandshake = nextRel;
        entry.pendingSink = sink;
        entry.pendingSessionId = requestedSessionId;
        if (requestedSessionId) entry.activeTurns.set(requestedSessionId, sink);
      };

      const bindSession = (sessionId: string) => {
        if (finished || !sessionId) return;
        if (boundSessionId && boundSessionId !== sessionId && entry.activeTurns.get(boundSessionId) === sink) {
          entry.activeTurns.delete(boundSessionId);
          if (entry.sessionQueues.get(boundSessionId) === donePromise) entry.sessionQueues.delete(boundSessionId);
        }
        boundSessionId = sessionId;
        entry.activeTurns.set(sessionId, sink);
        if (!entry.sessionQueues.has(sessionId)) entry.sessionQueues.set(sessionId, donePromise);
      };

      const finishTurn = (evict: boolean) => {
        if (finished) return;
        finished = true;
        clearCancelTimer();
        endHandshake();
        if (boundSessionId) {
          if (entry.activeTurns.get(boundSessionId) === sink) entry.activeTurns.delete(boundSessionId);
          if (entry.sessionQueues.get(boundSessionId) === donePromise) entry.sessionQueues.delete(boundSessionId);
        }
        entry.activeCount = Math.max(0, entry.activeCount - 1);
        entry.lastUsedAt = this.#now();
        resolveDone();
        if (evict) {
          void this.#evictEntry(entry, "aborted");
        } else if (entry.activeCount === 0 && entry.alive && !entry.closing && !this.#closed) {
          this.#touchIdle(entry);
        }
      };

      const cancel = async (sessionId?: string) => {
        if (finished) return;
        const targetSid = sessionId || boundSessionId;
        if (!entry.alive || entry.closing) {
          void this.#evictEntry(entry, "cancel-dead");
          return;
        }
        try {
          if (targetSid) {
            entry.rpc.notify("session/cancel", {
              sessionId: targetSid,
              ...(req.cancelMeta ? { _meta: req.cancelMeta } : {}),
            });
          }
        } catch {
          void this.#evictEntry(entry, "cancel-send-failed");
          return;
        }
        if (!cancelTimer) {
          cancelTimer = setTimeout(() => {
            cancelTimer = undefined;
            if (!finished) void this.#evictEntry(entry, "cancel-timeout");
          }, this.#cancelTimeoutMs);
        }
      };

      return {
        rpc: entry.rpc,
        initResult: entry.initResult,
        initModels: entry.initModels,
        agentCapabilities: entry.agentCapabilities,
        reused,
        beginHandshake,
        bindSession,
        endHandshake,
        cancel,
        release: () => finishTurn(false),
        abortAndEvict: () => finishTurn(true),
        stderrTail: () => entry.stderrTail,
      };
    }
  }

  async evictKey(key: WarmPoolKey): Promise<boolean> {
    const keyStr = WarmSessionPool.keyString(key);
    const entry = this.#entries.get(keyStr);
    if (!entry) return false;
    await this.#evictEntry(entry, "explicit");
    return true;
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    const inflight = [...this.#spawning.values()];
    const active = [...this.#entries.values()].map((e) => this.#evictEntry(e, "pool-close"));
    await Promise.allSettled([...active, ...inflight.map((p) => p.then((e) => this.#evictEntry(e, "pool-close"), () => {}))]);
    this.#entries.clear();
  }

  async #getOrSpawn(req: WarmAcquireRequest): Promise<{ entry: WarmEntry; reused: boolean }> {
    const keyStr = WarmSessionPool.keyString(req.key);
    const existing = this.#entries.get(keyStr);
    if (existing && existing.alive && !existing.closing) {
      this.#clearIdle(existing);
      return { entry: existing, reused: true };
    }
    let pending = this.#spawning.get(keyStr);
    let reused = Boolean(pending);
    if (!pending) {
      pending = this.#spawnEntry(keyStr, req).finally(() => {
        if (this.#spawning.get(keyStr) === pending) this.#spawning.delete(keyStr);
      });
      this.#spawning.set(keyStr, pending);
      reused = false;
    }
    const entry = await pending;
    if (this.#closed || !entry.alive || entry.closing) {
      await this.#evictEntry(entry, "stale-spawn");
      throw new Error("Warm ACP process closed before ready");
    }
    this.#clearIdle(entry);
    return { entry, reused };
  }

  async #spawnEntry(keyStr: string, req: WarmAcquireRequest): Promise<WarmEntry> {
    const args = resolveWarmAcpArgs(req.key.kind, req.args, true);
    let entry: WarmEntry | undefined;
    let stderrTail = "";
    const appendStderr = (text: string) => {
      if (!text) return;
      stderrTail = (stderrTail + text).slice(-STDERR_TAIL_MAX_CHARS);
      if (!entry) return;
      entry.stderrTail = stderrTail;
      if (entry.pendingSink) entry.pendingSink.onStderr?.(text);
      else for (const s of entry.activeTurns.values()) s.onStderr?.(text);
    };

    const routeSink = (sessionId: string): ActiveTurnSink | undefined => {
      if (!entry) return undefined;
      if (sessionId && entry.activeTurns.has(sessionId)) return entry.activeTurns.get(sessionId);
      if (entry.pendingSink && (!sessionId || !entry.pendingSessionId || sessionId === entry.pendingSessionId)) {
        return entry.pendingSink;
      }
      if (!sessionId && entry.activeTurns.size === 1) return [...entry.activeTurns.values()][0];
      return undefined;
    };

    const rpc = new ExternalAgentRpc({
      request: async (method, params, id) => {
        const sid = asStr(params.sessionId);
        const sink = routeSink(sid);
        if (!sink) throw new Error("Stale ACP session");
        return sink.onRequest(method, params, id);
      },
      notification: (method, params) => {
        const u = asObj(params.update);
        const sid = asStr(params.sessionId) || asStr(u.sessionId);
        routeSink(sid)?.onNotification(method, params);
      },
      failed: (error) => {
        if (!entry) return;
        const mapped = formatAcpTransportError(req.key.kind, error, entry.stderrTail);
        entry.alive = false;
        this.#clearIdle(entry);
        if (this.#entries.get(keyStr) === entry) this.#entries.delete(keyStr);
        const sinks = new Set<ActiveTurnSink>();
        if (entry.pendingSink) sinks.add(entry.pendingSink);
        for (const s of entry.activeTurns.values()) sinks.add(s);
        for (const s of sinks) {
          if (s.failed) continue;
          s.failed = true;
          s.onFailed(mapped);
        }
        void this.#evictEntry(entry, "failed");
      },
    });

    const pipe = await req.pipeFactory({
      executable: req.key.executable,
      args,
      cwd: req.cwd,
      env: req.env ?? {},
      isolated: false,
      readOnly: req.readOnly,
      runtimePaths: [...req.runtimePaths],
      onStdout: (data) => rpc.accept(data),
      onStderr: (data) => appendStderr(Buffer.from(data).toString("utf8")),
    });

    entry = {
      keyStr,
      key: req.key,
      pipe,
      rpc,
      initResult: {},
      initModels: { models: [] },
      agentCapabilities: {},
      alive: true,
      closing: false,
      activeCount: 0,
      lastUsedAt: this.#now(),
      stderrTail,
      activeTurns: new Map(),
      sessionQueues: new Map(),
      handshakeQueue: Promise.resolve(),
    };

    try {
      rpc.attach(pipe);
      const initResult = await rpc.call("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "kulo", version: KULO_VERSION },
        clientCapabilities: req.noLocalClient
          ? { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
          : { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        ...(req.initializeMeta ? { _meta: req.initializeMeta } : {}),
      }, req.initializeTimeoutMs ?? 30_000);
      if (this.#closed || !entry.alive) throw new Error("Warm ACP process exited during initialize");
      Object.assign(entry, {
        initResult,
        initModels: extractModelsFromAcpInitialize(initResult),
        agentCapabilities: asObj(initResult.agentCapabilities),
      });
      this.#entries.set(keyStr, entry);
      return entry;
    } catch (err) {
      await this.#evictEntry(entry, "init-failed");
      throw formatAcpTransportError(req.key.kind, err, entry.stderrTail);
    }
  }

  #clearIdle(entry: WarmEntry): void {
    if (!entry.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  #touchIdle(entry: WarmEntry): void {
    this.#clearIdle(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (entry.activeCount === 0) void this.#evictEntry(entry, "idle");
    }, this.#idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  #evictEntry(entry: WarmEntry, _reason: string): Promise<void> {
    return (entry.evictPromise ??= (async () => {
      entry.closing = true;
      entry.alive = false;
      this.#clearIdle(entry);
      if (this.#entries.get(entry.keyStr) === entry) this.#entries.delete(entry.keyStr);
      const err = formatAcpTransportError(entry.key.kind, new Error("Warm ACP process closed"), entry.stderrTail);
      const sinks = new Set<ActiveTurnSink>();
      if (entry.pendingSink) sinks.add(entry.pendingSink);
      for (const s of entry.activeTurns.values()) sinks.add(s);
      for (const s of sinks) {
        if (s.failed) continue;
        s.failed = true;
        s.onFailed(err);
      }
      try { entry.rpc.close(); } catch { /* ignore */ }
      try { entry.pipe.close(); } catch { /* ignore */ }
      await cleanupPipe(entry.pipe).catch(() => false);
    })());
  }
}
