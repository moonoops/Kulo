import { randomBytes, timingSafeEqual } from "node:crypto";
import type { RawData, WebSocket } from "ws";
import * as P from "@kulo/protocol";

export interface DeviceConnectionLeaseOptions { mode?: "replace" | "staged"; ttlMs?: number; }
export type HubMsg<T extends P.HubToEnvControlMessage["type"] = P.HubToEnvControlMessage["type"]> = Extract<P.HubToEnvControlMessage, { type: T }>;
export type EnvMsg<T extends P.EnvToHubControlMessage["type"] = P.EnvToHubControlMessage["type"]> = Extract<P.EnvToHubControlMessage, { type: T }>;
export interface MuxEntry<M> { readonly streamId: number; buffer?: StreamResumeBuffer; ackTx: number; ackTimer?: NodeJS.Timeout; meta: M; }
export type ErrSpec = string | (() => Error);

export const ENV_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;
/** An authenticated light peer was replaced by its own installed standby. */
export const SSH_PEER_RETIRED = 4010;
export const HEX_32_RE = /^[a-f0-9]{32}$/;
export const PROJECT_ERR_CODES = new Set(["project_directory_unavailable", "staged_workspace_conflict", "staged_workspace_oversized"]);
export const after = (ms: number, fn: () => void) => setTimeout(fn, ms).unref();
export function clearTimer(t?: NodeJS.Timeout | null): undefined { if (t) clearTimeout(t); }
export function closeWs(ws: WebSocket | null | undefined, code: number, reason: string): undefined { if (ws) tryOk(() => ws.close(code, reason)); }
export function tryOk(fn: () => void): boolean {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
}
export function tryCall<T>(fn: () => T): T | undefined;
export function tryCall<T, F>(fn: () => T, onErr: (err: unknown) => F): T | F;
export function tryCall<T, F>(fn: () => T, onErr?: (err: unknown) => F): T | F | undefined {
  try {
    return fn();
  } catch (err) {
    return onErr?.(err);
  }
}
export const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const isPort = (v: unknown, min = 1): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= 65535;
export const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
export const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
export const opt = <T>(v: T | undefined, ok: (x: T) => boolean) => v === undefined || ok(v);
export const isDesktopPlatform = (p: string) => p === "darwin" || p === "linux" || p === "win32";
export const abortErr = (m: string) => Object.assign(new Error(m), { name: "AbortError" });
export const codedErr = (m: string, code: string) => Object.assign(new Error(m), { code });
export const errMsg = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);
export const redactErr = (e: string) => P.redactSensitiveText(e).slice(0, 2000);
export const isConnectionLease = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/\s/.test(v);
export const isOpenWs = (ws: WebSocket | null | undefined): ws is WebSocket => Boolean(ws && ws.readyState === ws.OPEN);
export const rawWsToBuffer = (d: RawData): Buffer => Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d);
export const mainScopeMeta = (s: { scopeKind?: string; conversationId?: number; turnToken?: string } | object) =>
  "scopeKind" in s && s.scopeKind === "main"
    ? { scopeKind: "main" as const, conversationId: (s as { conversationId: number }).conversationId, turnToken: (s as { turnToken: string }).turnToken }
    : {};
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
export function sameToken(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
export function sendWsJson(ws: WebSocket | null | undefined, payload: unknown): boolean {
  if (!isOpenWs(ws)) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

type LeaseSlot = { active?: { connectionLease?: string }; staged?: { lease: string; exp: number } };
export class BridgeConnectionLeases {
  readonly #m = new Map<string, LeaseSlot>();
  issue(id: string, lease: string, opts: DeviceConnectionLeaseOptions, peer?: { connectionLease?: string }) {
    if (typeof id !== "string" || !ENV_ID_RE.test(id) || !isConnectionLease(lease)) throw new Error("Invalid device connection lease");
    const mode = opts.mode ?? "replace";
    if (mode === "replace") return void this.#m.set(id, { active: { connectionLease: lease } });
    if (mode !== "staged") throw new Error("Invalid device connection lease mode");
    const ttl = opts.ttlMs ?? 60_000;
    const exp = Date.now() + ttl;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || !Number.isSafeInteger(exp)) throw new Error("Invalid staged lease TTL");
    const prev = this.#m.get(id);
    this.#m.set(id, { active: prev ? prev.active : peer && { connectionLease: peer.connectionLease }, staged: { lease, exp } });
  }
  acceptsActive(id: string, lease?: string): boolean {
    const st = this.#m.get(id);
    if (!st) return true;
    if (!st.active) return false;
    return st.active.connectionLease === undefined ? lease === undefined : sameToken(lease, st.active.connectionLease);
  }
  registration(id: string, lease?: string): "active" | "staged" | undefined {
    const st = this.#m.get(id);
    if (st?.staged && Date.now() >= st.staged.exp) delete st.staged;
    return this.acceptsActive(id, lease) ? "active" : st?.staged && sameToken(lease, st.staged.lease) ? "staged" : undefined;
  }
  acknowledgeHandoff(id: string, lease: string | undefined, ws: WebSocket, ack: () => void): boolean {
    if (!isOpenWs(ws)) return false;
    const reg = this.registration(id, lease);
    if (!reg) return Boolean(closeWs(ws, 4009, "Stale connection lease"));
    const st = this.#m.get(id);
    if (!tryOk(ack)) return Boolean(closeWs(ws, 1011, "Registration acknowledgement failed"));
    if (!isOpenWs(ws)) return false;
    if (st !== this.#m.get(id) || this.registration(id, lease) !== reg) return Boolean(closeWs(ws, 4009, "Stale connection lease"));
    if (reg === "staged") this.#m.set(id, { active: { connectionLease: lease } });
    return true;
  }
  delete(id: string) { this.#m.delete(id); }
  clear() { this.#m.clear(); }
}

const toErr = (e: ErrSpec) => (typeof e === "string" ? new Error(e) : e());
type RpcEntry<R, M> = {
  id: string; envId: string; ws?: WebSocket; meta: M; controller: AbortController;
  resolve: (r: R) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; unsub: () => void;
  onCancel?: (e: RpcEntry<R, M>) => void; onError?: (e: RpcEntry<R, M>) => void;
};
export type RpcOpenOpts<R, M> = {
  id?: string; envId: string; ws?: WebSocket; meta: M; timeoutMs: number; timeoutError: ErrSpec;
  signal?: AbortSignal; abortError?: ErrSpec; limit?: number; limitError?: string;
  onCancel?: (e: RpcEntry<R, M>) => void; onError?: (e: RpcEntry<R, M>) => void;
  dispatch: (e: RpcEntry<R, M>, active: () => boolean) => void; wrapDispatchError?: (err: unknown) => Error;
};
export class PendingRpcChannel<R, M = undefined> {
  readonly #m = new Map<string, RpcEntry<R, M>>();
  get size() { return this.#m.size; }
  has(id: string) { return this.#m.has(id); }
  hasPendingFor(envId: string) {
    for (const e of this.#m.values()) if (e.envId === envId) return true;
    return false;
  }
  match(id: string, envId: string, ws?: WebSocket) {
    const e = this.#m.get(id);
    return e && e.envId === envId && (ws === undefined || e.ws === ws) ? e : undefined;
  }
  open(o: RpcOpenOpts<R, M>): Promise<R> {
    if (o.limit !== undefined && this.#m.size >= o.limit) throw new Error(o.limitError ?? "Request limit reached");
    const id = o.id ?? randomBytes(16).toString("hex");
    return new Promise<R>((resolve, reject) => {
      const controller = new AbortController();
      const onAbort = () => this.finish(id, undefined, toErr(o.abortError ?? "Operation aborted"), true);
      const e: RpcEntry<R, M> = {
        id, envId: o.envId, ws: o.ws, meta: o.meta, controller, resolve, reject,
        timer: after(o.timeoutMs, () => this.finish(id, undefined, toErr(o.timeoutError), true)),
        unsub: () => o.signal?.removeEventListener("abort", onAbort), onCancel: o.onCancel, onError: o.onError,
      };
      this.#m.set(id, e);
      o.signal?.addEventListener("abort", onAbort, { once: true });
      if (o.signal?.aborted) return onAbort();
      tryCall(
        () => o.dispatch(e, () => this.#m.get(id) === e && !controller.signal.aborted),
        (err) => this.finish(id, undefined, o.wrapDispatchError ? o.wrapDispatchError(err) : err instanceof Error ? err : new Error(String(err))),
      );
    });
  }
  send(ws: WebSocket, type: string, body: Record<string, unknown>, o: Omit<RpcOpenOpts<R, M>, "ws" | "dispatch">) {
    return this.open({ ...o, ws, dispatch: (e) => sendWsJson(ws, { type, requestId: e.id, ...body }) });
  }
  finish(id: string, res?: R, err?: Error, cancel = false) {
    const e = this.#m.get(id);
    if (!e) return;
    this.#m.delete(id);
    clearTimeout(e.timer);
    e.unsub();
    if (!err) return e.resolve(res!);
    e.controller.abort();
    if (cancel) e.onCancel?.(e);
    e.onError?.(e);
    e.reject(err);
  }
  resolveReply(id: string, envId: string, ws: WebSocket | undefined, o: { error?: string; mapError?: (m: string) => Error; parse: (meta: M) => R | undefined; invalidError: string; }) {
    const e = this.match(id, envId, ws);
    if (!e) return;
    if (o.error) return this.finish(id, undefined, o.mapError ? o.mapError(o.error) : new Error(o.error));
    tryCall(() => {
      const parsed = o.parse(e.meta);
      this.finish(id, parsed, parsed === undefined ? new Error(o.invalidError) : undefined);
    }, (err) => this.finish(id, undefined, err instanceof Error ? err : new Error(o.invalidError)));
  }
  fail(err: ErrSpec, target?: string | WebSocket) {
    for (const [id, e] of [...this.#m]) {
      if (!target || (typeof target === "string" ? e.envId === target : e.ws === target)) this.finish(id, undefined, toErr(err));
    }
  }
}

export function runDeviceRpc<Q, R>(
  owner: { readonly closed: boolean },
  ch: PendingRpcChannel<R, Q>, envId: string, ws: WebSocket | undefined, request: Q,
  c: {
    timeoutMs: number; signal?: AbortSignal; limit: number; limitError: string; abortMsg: string; timeoutMsg: string;
    reqType: "hub.computer_request" | "hub.host_action_request" | "hub.artifact_preview_request";
    cancelType: "hub.computer_cancel" | "hub.host_action_cancel" | "hub.artifact_preview_cancel";
    invalidMsg: string; localRun: (active: () => boolean, sig: AbortSignal) => Promise<R>; validate: (r: unknown, q: Q) => r is R; mapLocalErr: (e: unknown) => Error;
  },
) {
  return ch.open({
    envId, ws, meta: request, timeoutMs: c.timeoutMs, signal: c.signal, limit: c.limit, limitError: c.limitError,
    abortError: () => abortErr(c.abortMsg), timeoutError: c.timeoutMsg,
    onError: (e) => { if (e.ws) tryCall(() => sendWsJson(e.ws, { type: c.cancelType, requestId: e.id })); },
    dispatch: (e, isActive) => {
      if (e.ws) return void sendWsJson(e.ws, { type: c.reqType, requestId: e.id, request });
      const active = () => !owner.closed && isActive();
      void Promise.resolve().then(() => (active() ? c.localRun(active, e.controller.signal) : Promise.reject(new Error(c.abortMsg)))).then(
        (res) => {
          if (!active()) return;
          const ok = c.validate(res, request);
          ch.finish(e.id, ok ? res : undefined, ok ? undefined : new Error(c.invalidMsg));
        },
        (err) => ch.finish(e.id, undefined, c.mapLocalErr(err)),
      );
    },
  });
}

export function failRpcMap<T extends Record<string, PendingRpcChannel<any, any>>>(ch: T, msgs: Partial<Record<keyof T, ErrSpec>>, envId?: string) {
  for (const [k, m] of Object.entries(msgs)) if (m !== undefined) ch[k]?.fail(m, envId);
}

export class AbortableTaskMap<M = undefined> {
  readonly #m = new Map<string, { ws: WebSocket; c: AbortController; meta: M }>();
  get size() { return this.#m.size; }
  has(id: string) { return this.#m.has(id); }
  countForWs(ws: WebSocket) { return [...this.#m.values()].filter((e) => e.ws === ws).length; }
  start(id: string, ws: WebSocket, meta: M) {
    const c = new AbortController();
    this.#m.set(id, { ws, c, meta });
    return c;
  }
  abort(id: string, ws?: WebSocket, match?: (m: M) => boolean) {
    const e = this.#m.get(id);
    if (e && (!ws || e.ws === ws) && (!match || match(e.meta))) e.c.abort();
  }
  abortAll(ws?: WebSocket) {
    for (const [id, e] of this.#m) {
      if (ws && e.ws !== ws) continue;
      e.c.abort();
      this.#m.delete(id);
    }
  }
  release(id: string, c: AbortController) { if (this.#m.get(id)?.c === c) this.#m.delete(id); }
}

export class StreamResumeBuffer {
  txSeq = 0;
  rxSeq = 0;
  unackedBytes = 0;
  readonly #q: Array<{ seq: number; payload: Buffer }> = [];
  readonly #rx = { f: 0, b: 0, acked: 0 };
  enqueueOutgoing(chunk: Buffer, devUnacked: number, maxS = P.STREAM_UNACKED_MAX_BYTES, maxD = P.DEVICE_UNACKED_MAX_BYTES) {
    const payload = Buffer.from(chunk);
    if (this.unackedBytes + payload.byteLength > maxS) return { ok: false as const, reason: "stream_limit" as const };
    if (devUnacked + payload.byteLength > maxD) return { ok: false as const, reason: "device_limit" as const };
    const seq = ++this.txSeq;
    this.#q.push({ seq, payload });
    this.unackedBytes += payload.byteLength;
    return { ok: true as const, seq, payload };
  }
  ackOutgoing(rx: number): number {
    if (!Number.isSafeInteger(rx) || rx <= 0) return 0;
    let freed = 0;
    while (this.#q.length > 0 && this.#q[0]!.seq <= rx) freed += this.#q.shift()!.payload.byteLength;
    this.unackedBytes = Math.max(0, this.unackedBytes - freed);
    return freed;
  }
  replayFrom(rx: number) { return { freedBytes: this.ackOutgoing(rx), frames: this.#q.map((f) => ({ ...f })) }; }
  acceptIncoming(seq: number, payload: Buffer) {
    if (!Number.isSafeInteger(seq) || seq < 1 || (seq > this.rxSeq && seq !== this.rxSeq + 1)) return { status: "gap" as const };
    if (seq <= this.rxSeq) return { status: "duplicate" as const };
    this.rxSeq = seq;
    Object.assign(this.#rx, { f: this.#rx.f + 1, b: this.#rx.b + payload.byteLength });
    return { status: "deliver" as const, payload, shouldAckNow: this.#rx.f >= 16 || this.#rx.b >= 64 * 1024 };
  }
  needsAck() { return this.rxSeq > this.#rx.acked; }
  markAckSent() { Object.assign(this.#rx, { acked: this.rxSeq, f: 0, b: 0 }); }
  clear(): number {
    const freed = this.unackedBytes;
    this.#q.length = this.unackedBytes = 0;
    return freed;
  }
}

export class WsStreamMux<M> {
  readonly streams = new Map<number, MuxEntry<M>>();
  #unacked = 0;
  #free(n: number) { this.#unacked = Math.max(0, this.#unacked - n); }
  register(streamId: number, seq: boolean, meta: M): MuxEntry<M> {
    const e: MuxEntry<M> = { streamId, ...(seq ? { buffer: new StreamResumeBuffer() } : {}), ackTx: 0, meta };
    this.streams.set(streamId, e);
    return e;
  }
  activeStates(): P.StreamResumeState[] {
    return [...this.streams.values()].flatMap((e) => (e.buffer ? [{ streamId: e.streamId, rxSeq: e.buffer.rxSeq }] : []));
  }
  handleBinary(raw: RawData, seqMode: boolean, h: { canDeliver: (e: MuxEntry<M>) => boolean; deliver: (e: MuxEntry<M>, p: Buffer) => void; sendAck: (id: number, rx: number) => boolean; onGap: (e: MuxEntry<M>) => void; }) {
    tryCall(() => {
      const buf = rawWsToBuffer(raw);
      const dec = seqMode ? P.decodeSequencedStreamChunk(buf) : { ...P.decodeStreamChunk(buf), seq: 0 };
      const e = this.streams.get(dec.streamId);
      if (!e || !h.canDeliver(e)) return;
      if (!seqMode) return h.deliver(e, dec.payload);
      const res = e.buffer?.acceptIncoming(dec.seq, dec.payload);
      if (!res || res.status === "duplicate") return;
      if (res.status === "gap") return h.onGap(e);
      h.deliver(e, res.payload);
      const flush = () => {
        e.ackTimer = clearTimer(e.ackTimer);
        if (e.buffer?.needsAck() && this.streams.get(dec.streamId)?.buffer === e.buffer && h.sendAck(dec.streamId, e.buffer.rxSeq)) e.buffer.markAckSent();
      };
      if (res.shouldAckNow) flush();
      else if (!e.ackTimer) e.ackTimer = after(400, flush);
    });
  }
  sendChunk(id: number, chunk: Buffer, seq: boolean, ws: WebSocket | null | undefined, h: { onLimit: () => void; onDisconnected?: () => void }) {
    const e = this.streams.get(id);
    if (!e) return;
    if (!seq || !e.buffer) return void (isOpenWs(ws) && ws.send(P.encodeStreamChunk(id, chunk)));
    const r = e.buffer.enqueueOutgoing(chunk, this.#unacked);
    if (!r.ok) return h.onLimit();
    this.#unacked += r.payload.byteLength;
    if (isOpenWs(ws)) ws.send(P.encodeSequencedStreamChunk(id, r.seq, r.payload));
    else h.onDisconnected?.();
  }
  ackOutgoing(id: number, rx: number, strict = false) {
    const e = this.streams.get(id);
    if (!e?.buffer || !Number.isSafeInteger(rx) || rx < 0 || rx > e.buffer.txSeq || (strict && rx <= e.ackTx)) return;
    e.ackTx = Math.max(e.ackTx, rx);
    this.#free(e.buffer.ackOutgoing(rx));
  }
  replay(id: number, rx: number, ws: WebSocket | null | undefined) {
    const e = this.streams.get(id);
    if (!e?.buffer || !Number.isSafeInteger(rx) || rx < 0 || rx > e.buffer.txSeq) return undefined;
    const { freedBytes, frames } = e.buffer.replayFrom(rx);
    e.ackTx = Math.max(e.ackTx, rx);
    this.#free(freedBytes);
    for (const f of frames) if (isOpenWs(ws)) ws.send(P.encodeSequencedStreamChunk(id, f.seq, f.payload));
    return e;
  }
  release(id: number, del = false) {
    const e = this.streams.get(id);
    if (!e) return undefined;
    e.ackTimer = clearTimer(e.ackTimer);
    if (e.buffer) this.#free(e.buffer.clear());
    e.buffer = undefined;
    if (del) this.streams.delete(id);
    return e;
  }
  clearAll(onEach?: (e: MuxEntry<M>) => void) {
    for (const e of [...this.streams.values()]) onEach?.(this.release(e.streamId, true)!);
    this.#unacked = 0;
  }
}
