import { randomBytes, timingSafeEqual } from "node:crypto";
import type { RawData, WebSocket } from "ws";
import type * as P from "@kulo/protocol";

export interface DeviceConnectionLeaseOptions { mode?: "replace" | "staged"; ttlMs?: number; }
export type HubMsg<T extends P.HubToEnvControlMessage["type"] = P.HubToEnvControlMessage["type"]> = Extract<P.HubToEnvControlMessage, { type: T }>;
export type EnvMsg<T extends P.EnvToHubControlMessage["type"] = P.EnvToHubControlMessage["type"]> = Extract<P.EnvToHubControlMessage, { type: T }>;

export const ENV_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/, HEX_32_RE = /^[a-f0-9]{32}$/;
export const isDesktopPlatform = (p: string) => p === "darwin" || p === "linux" || p === "win32";
export const abortErr = (m: string): Error => Object.assign(new Error(m), { name: "AbortError" });
export const codedErr = (m: string, code: string): Error => Object.assign(new Error(m), { code });
export const errMsg = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);
export const isConnectionLease = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/\s/.test(v);
export const isOpenWs = (ws: WebSocket | null | undefined): ws is WebSocket => Boolean(ws && ws.readyState === ws.OPEN);
export const rawWsToBuffer = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

export function omitUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as T;
}

export function pickDefined<T extends object>(obj: T, keys: readonly (keyof T)[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

export function sameToken(actual: unknown, expected: unknown): boolean {
  if (typeof actual !== "string" || typeof expected !== "string" || !actual || !expected) return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function sendWsJson(ws: WebSocket | null | undefined, payload: unknown): boolean {
  if (!isOpenWs(ws)) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

export class BridgeConnectionLeases {
  readonly #devices = new Map<string, { active?: { connectionLease?: string }; staged?: { lease: string; expiresAt: number } }>();

  issue(envId: string, lease: string, opts: DeviceConnectionLeaseOptions, peer?: { connectionLease?: string }): void {
    if (typeof envId !== "string" || !ENV_ID_RE.test(envId) || !isConnectionLease(lease)) throw new Error("Invalid device connection lease");
    const mode = opts.mode ?? "replace";
    if (mode === "replace") { this.#devices.set(envId, { active: { connectionLease: lease } }); return; }
    if (mode !== "staged") throw new Error("Invalid device connection lease mode");
    const ttlMs = opts.ttlMs ?? 60_000, expiresAt = Date.now() + ttlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || !Number.isSafeInteger(expiresAt)) throw new Error("Invalid staged lease TTL");
    const prev = this.#devices.get(envId);
    this.#devices.set(envId, { active: prev ? prev.active : peer && { connectionLease: peer.connectionLease }, staged: { lease, expiresAt } });
  }

  acceptsActive(envId: string, lease?: string): boolean {
    const st = this.#devices.get(envId);
    if (!st) return true;
    if (!st.active) return false;
    return st.active.connectionLease === undefined ? lease === undefined : sameToken(lease, st.active.connectionLease);
  }

  registration(envId: string, lease?: string): "active" | "staged" | undefined {
    const st = this.#devices.get(envId);
    if (st?.staged && Date.now() >= st.staged.expiresAt) delete st.staged;
    if (this.acceptsActive(envId, lease)) return "active";
    if (st?.staged && sameToken(lease, st.staged.lease)) return "staged";
  }

  acknowledgeHandoff(envId: string, lease: string | undefined, ws: WebSocket, ack: () => void): boolean {
    if (!isOpenWs(ws)) return false;
    const reg = this.registration(envId, lease);
    if (!reg) { ws.close(4009, "Stale connection lease"); return false; }
    const st = this.#devices.get(envId);
    try { ack(); } catch { ws.close(1011, "Registration acknowledgement failed"); return false; }
    if (!isOpenWs(ws)) return false;
    if (st !== this.#devices.get(envId) || this.registration(envId, lease) !== reg) { ws.close(4009, "Stale connection lease"); return false; }
    if (reg === "staged") this.#devices.set(envId, { active: { connectionLease: lease } });
    return true;
  }

  delete(envId: string): void { this.#devices.delete(envId); }
  clear(): void { this.#devices.clear(); }
}

type ErrSpec = string | (() => Error);
const toErr = (e: ErrSpec): Error => (typeof e === "string" ? new Error(e) : e());

export interface PendingRpcEntry<TResult, TMeta> {
  id: string; envId: string; ws?: WebSocket; meta: TMeta; controller: AbortController;
  resolve: (r: TResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; removeAbort: () => void;
  onCancel?: (e: PendingRpcEntry<TResult, TMeta>) => void; onError?: (e: PendingRpcEntry<TResult, TMeta>) => void;
}

export interface PendingRpcOpenOptions<TResult, TMeta> {
  id?: string; envId: string; ws?: WebSocket; meta: TMeta; timeoutMs: number; timeoutError: ErrSpec;
  signal?: AbortSignal; abortError?: ErrSpec; limit?: number; limitError?: string;
  onCancel?: (e: PendingRpcEntry<TResult, TMeta>) => void; onError?: (e: PendingRpcEntry<TResult, TMeta>) => void;
  dispatch: (e: PendingRpcEntry<TResult, TMeta>, isActive: () => boolean) => void;
  wrapDispatchError?: (err: unknown) => Error;
}

export class PendingRpcChannel<TResult, TMeta = undefined> {
  readonly #pending = new Map<string, PendingRpcEntry<TResult, TMeta>>();
  get size(): number { return this.#pending.size; }
  has(id: string): boolean { return this.#pending.has(id); }
  match(id: string, envId: string, ws?: WebSocket): PendingRpcEntry<TResult, TMeta> | undefined {
    const e = this.#pending.get(id);
    return e && e.envId === envId && (ws === undefined || e.ws === ws) ? e : undefined;
  }

  open(opts: PendingRpcOpenOptions<TResult, TMeta>): Promise<TResult> {
    if (opts.limit !== undefined && this.#pending.size >= opts.limit) throw new Error(opts.limitError ?? "Request limit reached");
    const id = opts.id ?? randomBytes(16).toString("hex");
    return new Promise<TResult>((resolve, reject) => {
      const controller = new AbortController();
      const onAbort = () => this.finish(id, undefined, opts.abortError ? toErr(opts.abortError) : new Error("Operation aborted"), true);
      const timer = setTimeout(() => this.finish(id, undefined, toErr(opts.timeoutError), true), opts.timeoutMs).unref();
      const entry: PendingRpcEntry<TResult, TMeta> = {
        id, envId: opts.envId, ws: opts.ws, meta: opts.meta, controller, resolve, reject, timer,
        removeAbort: () => opts.signal?.removeEventListener("abort", onAbort), onCancel: opts.onCancel, onError: opts.onError,
      };
      this.#pending.set(id, entry);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.signal?.aborted) { onAbort(); return; }
      try { opts.dispatch(entry, () => this.#pending.get(id) === entry && !controller.signal.aborted); }
      catch (err) { this.finish(id, undefined, opts.wrapDispatchError ? opts.wrapDispatchError(err) : err instanceof Error ? err : new Error(String(err))); }
    });
  }

  send(ws: WebSocket, type: string, payload: Record<string, unknown>, opts: Omit<PendingRpcOpenOptions<TResult, TMeta>, "ws" | "dispatch">): Promise<TResult> {
    return this.open({ ...opts, ws, dispatch: (e) => sendWsJson(ws, { type, requestId: e.id, ...payload }) });
  }

  finish(id: string, result?: TResult, error?: Error, triggerCancel = false): void {
    const e = this.#pending.get(id);
    if (!e) return;
    this.#pending.delete(id); clearTimeout(e.timer); e.removeAbort();
    if (error) { e.controller.abort(); if (triggerCancel) e.onCancel?.(e); e.onError?.(e); e.reject(error); }
    else e.resolve(result!);
  }

  resolveReply(id: string, envId: string, ws: WebSocket | undefined, opts: {
    error?: string; mapError?: (msg: string) => Error; parse: (meta: TMeta) => TResult | undefined; invalidError: string;
  }): void {
    const e = this.match(id, envId, ws);
    if (!e) return;
    if (opts.error) { this.finish(id, undefined, opts.mapError ? opts.mapError(opts.error) : new Error(opts.error)); return; }
    try { const parsed = opts.parse(e.meta); this.finish(id, parsed, parsed === undefined ? new Error(opts.invalidError) : undefined); }
    catch (err) { this.finish(id, undefined, err instanceof Error ? err : new Error(opts.invalidError)); }
  }

  #fail(pred: (e: PendingRpcEntry<TResult, TMeta>) => boolean, err: ErrSpec): void {
    for (const [id, e] of [...this.#pending]) if (pred(e)) this.finish(id, undefined, toErr(err));
  }
  failForEnv(envId: string, err: ErrSpec): void { this.#fail((e) => e.envId === envId, err); }
  failForWs(ws: WebSocket, err: ErrSpec): void { this.#fail((e) => e.ws === ws, err); }
  failAll(err: ErrSpec): void { this.#fail(() => true, err); }
}

export class PendingRpcRegistry<TChannels extends Record<string, PendingRpcChannel<any, any>>> {
  constructor(readonly channels: TChannels) {}
  failEnv(envId: string, msgs: Partial<Record<keyof TChannels, ErrSpec>>): void {
    for (const [k, m] of Object.entries(msgs)) if (m !== undefined) this.channels[k]?.failForEnv(envId, m);
  }
  failAll(msgs: Partial<Record<keyof TChannels, ErrSpec>>): void {
    for (const [k, m] of Object.entries(msgs)) if (m !== undefined) this.channels[k]?.failAll(m);
  }
}

export class AbortableTaskMap<TMeta = undefined> {
  readonly #tasks = new Map<string, { ws: WebSocket; controller: AbortController; meta: TMeta }>();
  get size(): number { return this.#tasks.size; }
  has(id: string): boolean { return this.#tasks.has(id); }
  countForWs(ws: WebSocket): number { let n = 0; for (const e of this.#tasks.values()) if (e.ws === ws) n += 1; return n; }
  start(id: string, ws: WebSocket, meta: TMeta): AbortController {
    const controller = new AbortController(); this.#tasks.set(id, { ws, controller, meta }); return controller;
  }
  abort(id: string, ws?: WebSocket, match?: (meta: TMeta) => boolean): void {
    const e = this.#tasks.get(id); if (e && (!ws || e.ws === ws) && (!match || match(e.meta))) e.controller.abort();
  }
  abortAll(ws?: WebSocket): void { for (const [id, e] of this.#tasks) if (!ws || e.ws === ws) { e.controller.abort(); this.#tasks.delete(id); } }
  release(id: string, controller: AbortController): void { if (this.#tasks.get(id)?.controller === controller) this.#tasks.delete(id); }
}
