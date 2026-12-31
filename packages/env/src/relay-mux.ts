import {
  decodeRelayFrame, decodeRelayUint32, encodeRelayFrame, encodeRelayUint32, ipFamilyOf,
  KULO_RELAY_SUBPROTOCOL, RELAY_MAX_FRAME_PAYLOAD_BYTES, RelayFrameType as F, type IpFamily, type RelayFrame,
} from "@kulo/protocol";
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import WebSocket, { type RawData } from "ws";
import { createPinnedWebSocket } from "./pinned-tls.js";
import type { PublicIngressConnection } from "./public-ingress.js";

const WIN = 128 * 1024, MARK = 32 * 1024, HWM = 512 * 1024, RESERVE = 64 * 1024;
const MAX_ID = 0x7fff_ffff, EMPTY = new Uint8Array(0), ERR_UP = 2, ERR_TO = 4, ERR_PROTO = 5;
export const RELAY_META_HEADER = "x-kulo-relay-meta" as const;
const metaCapableWs = new WeakSet<WebSocket>();

export interface WsRelayTarget { url: string; envToken: string; deviceId: string; spkiSHA256?: string }
export interface RelayOpenMeta { clientIpFamily?: IpFamily }
export type RelayUpstream = { socket: Socket; release(): void } | { reason: 1 | 2 | 3 };
interface Stream {
  id: number; sock: Socket; phase: "queued" | "opening" | "open"; pending: Uint8Array;
  sendWin: number; recvWin: number; consumed: number; drain: number; grantQ: boolean;
  local: "reading" | "ended" | "fin-queued" | "fin-sent"; rFin: boolean; closed: boolean;
  openT?: NodeJS.Timeout; halfT?: NodeJS.Timeout; detach: () => void;
}
interface Ctrl { connId: number; type: F; bytes: Uint8Array; sent?: () => void }

export function openRelayTunnel(t: WsRelayTarget): WebSocket {
  const u = new URL(t.url);
  if (u.username || u.password || !["ws:", "wss:", "http:", "https:"].includes(u.protocol)) throw new Error("Invalid relay target");
  u.protocol = u.protocol === "http:" ? "ws:" : u.protocol === "https:" ? "wss:" : u.protocol;
  u.pathname = "/ws/relay"; u.search = u.hash = "";
  const o = {
    headers: { Authorization: `Bearer ${t.envToken}`, "X-Kulo-Device-Id": t.deviceId, "X-Kulo-Relay-Epoch": randomUUID() },
    maxPayload: 5 + RELAY_MAX_FRAME_PAYLOAD_BYTES, perMessageDeflate: false, handshakeTimeout: 5_000,
  };
  const ws = u.protocol === "wss:" && t.spkiSHA256 !== undefined
    ? createPinnedWebSocket(u, { ...o, protocols: KULO_RELAY_SUBPROTOCOL, expectedSpkiSHA256: t.spkiSHA256 })
    : new WebSocket(u, KULO_RELAY_SUBPROTOCOL, { ...o, followRedirects: false });
  ws.once("upgrade", (res) => {
    if (res.headers[RELAY_META_HEADER] === "1") metaCapableWs.add(ws);
  });
  return ws;
}

export class RelayMux {
  readonly #streams = new Map<number, Stream>();
  readonly #ready = new Set<Stream>();
  readonly #ctrls = new Set<Ctrl>();
  #ctrlB = 0; #flushing = false; #nextId = 1; #closed = false; #cong = false;
  #imm?: NodeJS.Immediate; #drainT?: NodeJS.Timeout; #hb: NodeJS.Timeout; #waitHb = false; #seq = 0;

  constructor(private readonly ws: WebSocket, private readonly openUp?: (meta?: RelayOpenMeta) => RelayUpstream) {
    ws.on("message", this.#onMsg).on("close", () => this.close()).on("error", this.#abort);
    this.#hb = setTimeout(this.#ping, 20_000).unref();
  }

  accept(inc: PublicIngressConnection): void {
    const s = inc.clientSocket;
    if (this.openUp || this.#closed || this.ws.readyState !== this.ws.OPEN || s.destroyed || this.#nextId > MAX_ID) {
      s.destroy(); if (this.#nextId > MAX_ID) this.#abort(); return;
    }
    const st = this.#attach(this.#nextId++, s, inc.initialBuffer);
    const family = metaCapableWs.has(this.ws) ? ipFamilyOf(s.remoteAddress) : undefined;
    if (family) {
      const payload = new Uint8Array(5);
      payload.set(encodeRelayUint32(WIN), 0);
      payload[4] = family === "ipv6" ? 6 : 4;
      this.#ctrlPayload(F.OPEN, st.id, payload, () => { st.phase = "opening"; });
    } else {
      this.#ctrl(F.OPEN, st.id, WIN, () => { st.phase = "opening"; });
    }
  }

  #half(s: Stream) { s.halfT ??= setTimeout(() => this.#reset(s, ERR_TO), 15_000).unref(); }
  #attach(id: number, sock: Socket, pending: Uint8Array, sendWin = 0, rel?: () => void) {
    const s: Stream = {
      id, sock, phase: this.openUp ? "opening" : "queued", pending, sendWin, recvWin: WIN,
      consumed: 0, drain: 0, grantQ: false, local: sock.readableEnded ? "ended" : "reading", rFin: false, closed: false,
      detach: () => {
        sock.off("data", onData).off("end", onEnd).off("drain", onDrain).off("close", onClose).off("connect", onConn);
        if (s.closed) sock.off("error", onErr); else sock.once("close", () => sock.off("error", onErr));
        rel?.();
      },
    };
    const onConn = () => this.#ctrl(F.OPEN_OK, id, WIN, () => { clearTimeout(s.openT); s.phase = "open"; this.#advance(s); });
    const onData = (b: Buffer) => {
      sock.pause(); if (s.pending.byteLength) return sock.unshift(b);
      s.pending = b.subarray(0, WIN); if (b.byteLength > WIN) sock.unshift(b.subarray(WIN));
      this.#advance(s);
    };
    const onEnd = () => { s.local = "ended"; this.#half(s); this.#advance(s); };
    const onDrain = () => { s.consumed += s.drain; s.drain = 0; this.#grant(s); };
    const onErr = () => this.#reset(s, ERR_UP);
    const onClose = (err: boolean) => {
      s.closed = true;
      if (err || s.local === "reading" || !s.rFin || !sock.writableFinished) onErr();
      else if (s.local === "fin-sent") this.#drop(s);
    };
    this.#streams.set(id, s); sock.pause();
    if (this.openUp) sock.once("connect", onConn);
    sock.prependListener("end", onEnd).on("data", onData).on("drain", onDrain).on("error", onErr).on("close", onClose);
    s.openT = setTimeout(() => this.#reset(s, ERR_TO), 5_000).unref();
    return s;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true; this.ws.off("message", this.#onMsg).off("error", this.#abort);
    clearTimeout(this.#hb); clearTimeout(this.#drainT); if (this.#imm) clearImmediate(this.#imm);
    this.#ctrls.clear(); this.#ctrlB = 0;
    for (const s of this.#streams.values()) this.#drop(s);
  }
  #abort = () => { if (!this.#closed) { this.close(); this.ws.terminate(); } };
  #sched = () => { if (!this.#closed && !this.#imm) this.#imm = setImmediate(this.#pump); };
  #ping = () => { this.#waitHb = true; this.#hb = setTimeout(this.#abort, 15_000).unref(); this.#ctrl(F.PING, 0, (this.#seq = (this.#seq + 1) >>> 0)); };
  #touch() {
    if (this.#closed) return;
    if (!this.#waitHb) { this.#hb.refresh(); return; }
    this.#waitHb = false; this.#dropCtrls((c) => c.type === F.PING);
    clearTimeout(this.#hb); this.#hb = setTimeout(this.#ping, 20_000).unref();
  }

  #onMsg = (raw: RawData, bin: boolean) => {
    if (!bin) return this.#abort();
    let f: RelayFrame;
    try { f = decodeRelayFrame(Array.isArray(raw) ? Buffer.concat(raw) : raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw); }
    catch { return this.#abort(); }
    const { type, connId, payload } = f, v = payload.byteLength === 4 ? decodeRelayUint32(payload) : undefined;
    if (type === F.PING || type === F.PONG) {
      if (connId !== 0 || v === undefined) return this.#abort();
      this.#touch(); if (type === F.PING) this.#ctrl(F.PONG, 0, v);
      return;
    }
    if (!connId || connId > MAX_ID) return this.#abort();
    const s = this.#streams.get(connId);
    if (type === F.OPEN && this.openUp && !s) {
      const reused = connId < this.#nextId; this.#nextId = Math.max(this.#nextId, connId + 1);
      const openWin = payload.byteLength === 4 ? v : payload.byteLength === 5 ? decodeRelayUint32(payload.subarray(0, 4)) : undefined;
      const code = payload.byteLength === 5 ? payload[4] : undefined;
      const clientIpFamily: IpFamily | undefined = code === 6 ? "ipv6" : code === 4 ? "ipv4" : undefined;
      if (reused || !openWin || openWin > WIN || (code !== undefined && code !== 0 && code !== 4 && code !== 6)) return this.#ctrl(F.RST, connId, ERR_PROTO);
      this.#touch();
      const up = this.openUp(clientIpFamily ? { clientIpFamily } : undefined);
      if ("reason" in up) return this.#ctrl(F.RST, connId, up.reason);
      this.#attach(connId, up.socket, EMPTY, openWin, up.release); return;
    }
    if (!s) { if (connId >= this.#nextId && type !== F.RST) this.#ctrl(F.RST, connId, ERR_PROTO); return; }
    const ok = (() => {
      if (type === F.RST) { if (!v || v > ERR_PROTO) return false; this.#drop(s); return true; }
      if (type === F.OPEN_OK) {
        if (this.openUp || s.phase !== "opening" || !v || v > WIN) return false;
        clearTimeout(s.openT); s.phase = "open"; s.sendWin = v; this.#advance(s); return true;
      }
      if (s.phase !== "open") return false;
      if (type === F.WINDOW_UPDATE) { if (!v || v > WIN - s.sendWin) return false; s.sendWin += v; this.#advance(s); return true; }
      if (type === F.DATA) {
        if (s.rFin || payload.byteLength > s.recvWin) return false;
        s.recvWin -= payload.byteLength;
        try { if (s.sock.write(payload) && !s.drain) s.consumed += payload.byteLength; else s.drain += payload.byteLength; }
        catch { this.#reset(s, ERR_UP); return true; }
        this.#grant(s); return true;
      }
      if (type === F.FIN && !s.rFin && !payload.byteLength) {
        s.rFin = true; this.#half(s);
        try { s.sock.end(); } catch { this.#reset(s, ERR_UP); }
        return true;
      }
      return false;
    })();
    if (ok) this.#touch(); else this.#reset(s, ERR_PROTO);
  };

  #grant(s: Stream) {
    const n = s.consumed;
    if (!n || s.grantQ || s.rFin || (n < MARK && s.recvWin > MARK)) return;
    s.consumed = 0; s.grantQ = true;
    this.#ctrl(F.WINDOW_UPDATE, s.id, n, () => { s.recvWin += n; s.grantQ = false; this.#grant(s); });
  }
  #advance(s: Stream) {
    if (s.phase !== "open") return;
    if (s.pending.byteLength) { if (s.sendWin > 0) { this.#ready.add(s); this.#sched(); } }
    else if (s.local === "ended") {
      this.#half(s); s.local = "fin-queued";
      this.#ctrl(F.FIN, s.id, undefined, () => { s.local = "fin-sent"; if (s.closed) this.#drop(s); });
    } else this.#setRead(s);
  }
  #setRead(s: Stream) {
    if (s.phase !== "open" || s.local !== "reading" || s.sock.destroyed) return;
    if (s.pending.byteLength || !s.sendWin || this.ws.bufferedAmount >= HWM) s.sock.pause(); else s.sock.resume();
  }
  #pump = () => {
    this.#imm = undefined; if (this.#closed) return;
    this.#flush(); this.#pressure();
    for (let n = this.#ready.size; n && !this.#cong && !this.#closed; n--) {
      const s = this.#ready.values().next().value;
      if (!s) break;
      this.#ready.delete(s);
      const len = Math.min(RELAY_MAX_FRAME_PAYLOAD_BYTES, s.pending.byteLength, s.sendWin), payload = s.pending.subarray(0, len);
      s.pending = len === s.pending.byteLength ? EMPTY : s.pending.subarray(len); s.sendWin -= len;
      if (!this.#send(encodeRelayFrame({ type: F.DATA, connId: s.id, payload }))) return;
      this.#advance(s);
    }
  };
  #pressure() {
    const c = this.ws.bufferedAmount >= HWM;
    if (c !== this.#cong) { this.#cong = c; for (const s of this.#streams.values()) this.#setRead(s); }
    if (c && !this.#closed && !this.#drainT) this.#drainT = setTimeout(() => { this.#drainT = undefined; this.#sched(); }, 25).unref();
  }
  #ctrl(type: F, connId: number, val?: number, sent?: () => void) {
    this.#ctrlPayload(type, connId, val === undefined ? EMPTY : encodeRelayUint32(val), sent);
  }
  #ctrlPayload(type: F, connId: number, payload: Uint8Array, sent?: () => void) {
    if (this.#closed) return;
    const bytes = encodeRelayFrame({ type, connId, payload });
    if (this.#ctrlB + bytes.byteLength > RESERVE) return this.#abort();
    this.#ctrls.add({ type, connId, bytes, sent }); this.#ctrlB += bytes.byteLength; this.#flush();
  }
  #flush() {
    if (this.#flushing) return;
    this.#flushing = true;
    try {
      for (const c of this.#ctrls) {
        if (this.ws.bufferedAmount + c.bytes.byteLength > HWM + RESERVE) break;
        this.#ctrls.delete(c); this.#ctrlB -= c.bytes.byteLength;
        if (!this.#send(c.bytes)) return;
        c.sent?.();
      }
      if (this.#ctrls.size) this.#pressure();
    } finally { this.#flushing = false; }
  }
  #send(bytes: Uint8Array) {
    if (this.#closed) return false;
    if (this.ws.readyState !== this.ws.OPEN) { this.#abort(); return false; }
    try { this.ws.send(bytes, { binary: true, compress: false }, (e) => { if (e) this.#abort(); else if (this.#cong) this.#sched(); }); }
    catch { this.#abort(); return false; }
    this.#pressure(); return !this.#closed;
  }
  #dropCtrls(fn: (c: Ctrl) => boolean) { for (const c of this.#ctrls) if (fn(c)) { this.#ctrls.delete(c); this.#ctrlB -= c.bytes.byteLength; } }
  #reset(s: Stream, reason: number) { if (this.#streams.has(s.id)) { this.#drop(s); this.#ctrl(F.RST, s.id, reason); } }
  #drop(s: Stream) {
    if (!this.#streams.delete(s.id)) return;
    this.#ready.delete(s); this.#dropCtrls((c) => c.connId === s.id);
    clearTimeout(s.openT); clearTimeout(s.halfT); s.detach();
    if (!s.closed) s.sock.destroy();
  }
}
