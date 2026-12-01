import {
  decodeRelayFrame, decodeRelayUint32, encodeRelayFrame, encodeRelayUint32,
  KULO_RELAY_SUBPROTOCOL, RELAY_MAX_FRAME_PAYLOAD_BYTES, RelayFrameType, type RelayFrame,
} from "@kulo/protocol";
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import WebSocket, { type RawData } from "ws";
import { createPinnedWebSocket } from "./pinned-tls.js";
import type { PublicIngressConnection } from "./public-ingress.js";

const WINDOW = 128 * 1024;
const WINDOW_WATERMARK = 32 * 1024;
const DATA_HIGH_WATER = 512 * 1024;
const CONTROL_RESERVE = 64 * 1024;
const MAX_CONN_ID = 0x7fff_ffff;
const EMPTY = new Uint8Array(0);
const UPSTREAM_FAILURE = 2;
const TIMEOUT = 4;
const PROTOCOL_ERROR = 5;

export interface WsRelayTarget {
  url: string;
  envToken: string;
  deviceId: string;
  spkiSHA256?: string;
}

export function openRelayTunnel(target: WsRelayTarget): WebSocket {
  const url = new URL(target.url);
  if (url.username || url.password || !["ws:", "wss:", "http:", "https:"].includes(url.protocol)) {
    throw new Error("Invalid relay WebSocket target");
  }
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  url.pathname = "/ws/relay";
  url.search = "";
  url.hash = "";
  const options = {
    headers: {
      Authorization: `Bearer ${target.envToken}`,
      "X-Kulo-Device-Id": target.deviceId,
      "X-Kulo-Relay-Epoch": randomUUID(),
    },
    maxPayload: 5 + RELAY_MAX_FRAME_PAYLOAD_BYTES, perMessageDeflate: false, handshakeTimeout: 5_000,
  };
  if (url.protocol === "wss:" && target.spkiSHA256 !== undefined) {
    return createPinnedWebSocket(url, {
      ...options, protocols: KULO_RELAY_SUBPROTOCOL, expectedSpkiSHA256: target.spkiSHA256,
    });
  }
  return new WebSocket(url, KULO_RELAY_SUBPROTOCOL, { ...options, followRedirects: false });
}

interface RelayStream {
  id: number;
  socket: Socket;
  phase: "queued" | "opening" | "open";
  pending: Uint8Array;
  sendWindow: number;
  receiveWindow: number;
  consumed: number;
  awaitingDrain: number;
  grantQueued: boolean;
  local: "reading" | "ended" | "fin-queued" | "fin-sent";
  remoteFin: boolean;
  socketClosed: boolean;
  openTimer?: NodeJS.Timeout;
  halfTimer?: NodeJS.Timeout;
  detach: () => void;
}

interface Control {
  connId: number;
  type: RelayFrameType;
  bytes: Uint8Array;
  sent?: () => void;
}

/** A responder reserves its connector slot until the mux drops this stream. */
export type RelayUpstream = { socket: Socket; release(): void } | { reason: 1 | 2 | 3 };

/** One authenticated, already-open WebSocket and all TCP streams belonging to its epoch. */
export class RelayMux {
  readonly #ws: WebSocket;
  readonly #openUpstream?: () => RelayUpstream;
  readonly #streams = new Map<number, RelayStream>();
  readonly #ready = new Set<RelayStream>();
  readonly #controls = new Set<Control>();
  #controlBytes = 0;
  #sendingControls = false;
  #nextId = 1;
  #closed = false;
  #congested = false;
  #scheduled?: NodeJS.Immediate;
  #drainCheck?: NodeJS.Timeout;
  #heartbeat: NodeJS.Timeout;
  #awaitingHeartbeat = false;
  #seq = 0;

  constructor(ws: WebSocket, openUpstream?: () => RelayUpstream) {
    this.#ws = ws;
    this.#openUpstream = openUpstream;
    ws.on("message", this.#onMessage);
    ws.on("close", this.#onClose);
    ws.on("error", this.#abort);
    this.#heartbeat = setTimeout(this.#ping, 20_000).unref();
  }

  accept(incoming: PublicIngressConnection): void {
    const socket = incoming.clientSocket;
    if (this.#openUpstream || this.#closed || this.#ws.readyState !== this.#ws.OPEN || socket.destroyed || this.#nextId > MAX_CONN_ID) {
      socket.destroy();
      if (this.#nextId > MAX_CONN_ID) this.#abort();
      return;
    }

    const stream = this.#attach(this.#nextId++, socket, incoming.initialBuffer);
    this.#control(RelayFrameType.OPEN, stream.id, WINDOW, () => { stream.phase = "opening"; });
  }

  #attach(id: number, socket: Socket, pending: Uint8Array, sendWindow = 0, release?: () => void): RelayStream {
    const stream: RelayStream = {
      id, socket, phase: this.#openUpstream ? "opening" : "queued", pending,
      sendWindow, receiveWindow: WINDOW, consumed: 0, awaitingDrain: 0, grantQueued: false,
      local: socket.readableEnded ? "ended" : "reading", remoteFin: false,
      socketClosed: false,
      detach: () => {
        socket.off("data", onData).off("end", onEnd).off("drain", onDrain);
        socket.off("close", onClose).off("connect", onConnect);
        // A pending connect or write can still emit an error after this stream is reset.
        if (stream.socketClosed) socket.off("error", onError);
        else socket.once("close", () => socket.off("error", onError));
        release?.();
      },
    };
    const onConnect = () => this.#control(RelayFrameType.OPEN_OK, id, WINDOW, () => {
      clearTimeout(stream.openTimer);
      stream.phase = "open";
      this.#advance(stream);
    });
    const onData = (chunk: Buffer) => {
      socket.pause();
      // Keep at most one window in the scheduler. Leave excess bytes on the paused TCP stream.
      if (stream.pending.byteLength) {
        socket.unshift(chunk);
        return;
      }
      stream.pending = chunk.subarray(0, WINDOW);
      if (chunk.byteLength > WINDOW) socket.unshift(chunk.subarray(WINDOW));
      this.#advance(stream);
    };
    const onEnd = () => {
      stream.local = "ended";
      this.#halfCloseTimer(stream);
      this.#advance(stream);
    };
    const onDrain = () => {
      stream.consumed += stream.awaitingDrain;
      stream.awaitingDrain = 0;
      this.#grant(stream);
    };
    const onError = () => this.#reset(stream, UPSTREAM_FAILURE);
    const onClose = (hadError: boolean) => {
      stream.socketClosed = true;
      // A fully closed TCP socket can still have outgoing DATA and FIN waiting for the WebSocket.
      if (hadError || stream.local === "reading" || !stream.remoteFin || !socket.writableFinished) onError();
      else if (stream.local === "fin-sent") this.#drop(stream);
    };
    this.#streams.set(stream.id, stream);
    socket.pause();
    if (this.#openUpstream) socket.once("connect", onConnect);
    // Arm the mux reset before ingress's generic half-close watchdog destroys the same socket.
    socket.prependListener("end", onEnd).on("data", onData).on("drain", onDrain);
    socket.on("error", onError).on("close", onClose);
    stream.openTimer = setTimeout(() => this.#reset(stream, TIMEOUT), 5_000).unref();
    return stream;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#ws.off("message", this.#onMessage).off("close", this.#onClose).off("error", this.#abort);
    clearTimeout(this.#heartbeat);
    clearTimeout(this.#drainCheck);
    if (this.#scheduled) clearImmediate(this.#scheduled);
    this.#controls.clear();
    this.#controlBytes = 0;
    for (const stream of this.#streams.values()) this.#drop(stream);
  }

  #onClose = (): void => this.close();

  #abort = (): void => {
    if (this.#closed) return;
    this.close();
    this.#ws.terminate();
  };

  #ping = (): void => {
    this.#awaitingHeartbeat = true;
    this.#heartbeat = setTimeout(this.#abort, 15_000).unref();
    this.#seq = (this.#seq + 1) >>> 0;
    this.#control(RelayFrameType.PING, 0, this.#seq);
  };

  #touch(): void {
    if (this.#closed) return;
    if (!this.#awaitingHeartbeat) {
      this.#heartbeat.refresh();
      return;
    }
    this.#awaitingHeartbeat = false;
    this.#discardControls((item) => item.type === RelayFrameType.PING);
    clearTimeout(this.#heartbeat);
    this.#heartbeat = setTimeout(this.#ping, 20_000).unref();
  }

  #onMessage = (raw: RawData, binary: boolean): void => {
    if (!binary) return this.#abort();
    let frame: RelayFrame;
    try {
      const bytes = Array.isArray(raw) ? Buffer.concat(raw) : raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
      frame = decodeRelayFrame(bytes);
    } catch {
      return this.#abort();
    }
    const { type, connId, payload } = frame;
    if (type === RelayFrameType.PING || type === RelayFrameType.PONG) {
      if (connId !== 0 || payload.byteLength !== 4) return this.#abort();
      this.#touch();
      if (type === RelayFrameType.PING) this.#control(RelayFrameType.PONG, 0, decodeRelayUint32(payload));
      return;
    }
    if (!connId || connId > MAX_CONN_ID) return this.#abort();
    const stream = this.#streams.get(connId);
    if (type === RelayFrameType.OPEN && this.#openUpstream && !stream) {
      const credit = payload.byteLength === 4 ? decodeRelayUint32(payload) : 0;
      const reused = connId < this.#nextId;
      this.#nextId = Math.max(this.#nextId, connId + 1);
      if (reused || !credit || credit > WINDOW) {
        this.#control(RelayFrameType.RST, connId, PROTOCOL_ERROR);
        return;
      }
      this.#touch();
      const upstream = this.#openUpstream();
      if ("reason" in upstream) return this.#control(RelayFrameType.RST, connId, upstream.reason);
      this.#attach(connId, upstream.socket, EMPTY, credit, upstream.release);
      return;
    }
    if (!stream) {
      // A peer may have already sent frames before our RST crossed the wire.
      if (connId >= this.#nextId && type !== RelayFrameType.RST) this.#control(RelayFrameType.RST, connId, PROTOCOL_ERROR);
      return;
    }
    if (this.#receive(stream, frame)) this.#touch();
    else this.#reset(stream, PROTOCOL_ERROR);
  };

  #receive(stream: RelayStream, { type, payload }: RelayFrame): boolean {
    const value = payload.byteLength === 4 ? decodeRelayUint32(payload) : undefined;
    if (type === RelayFrameType.RST) {
      if (!value || value > PROTOCOL_ERROR) return false;
      this.#drop(stream);
      return true;
    }
    if (type === RelayFrameType.OPEN_OK) {
      if (this.#openUpstream || stream.phase !== "opening" || !value || value > WINDOW) return false;
      clearTimeout(stream.openTimer);
      stream.phase = "open";
      stream.sendWindow = value;
      this.#advance(stream);
      return true;
    }
    if (stream.phase !== "open") return false;
    switch (type) {
      case RelayFrameType.WINDOW_UPDATE:
        if (!value || value > WINDOW - stream.sendWindow) return false;
        stream.sendWindow += value;
        this.#advance(stream);
        return true;
      case RelayFrameType.DATA: {
        if (stream.remoteFin || payload.byteLength > stream.receiveWindow) return false;
        stream.receiveWindow -= payload.byteLength;
        // Node's writable queue holds at most the outstanding advertised credit for this stream.
        // All writes following a false return share the same drain, without pausing the WebSocket.
        try {
          if (stream.socket.write(payload) && !stream.awaitingDrain) stream.consumed += payload.byteLength;
          else stream.awaitingDrain += payload.byteLength;
        } catch {
          this.#reset(stream, UPSTREAM_FAILURE);
          return true;
        }
        this.#grant(stream);
        return true;
      }
      case RelayFrameType.FIN:
        if (stream.remoteFin || payload.byteLength) return false;
        stream.remoteFin = true;
        this.#halfCloseTimer(stream);
        try { stream.socket.end(); }
        catch { this.#reset(stream, UPSTREAM_FAILURE); }
        return true;
      default:
        return false;
    }
  }

  #grant(stream: RelayStream): void {
    const bytes = stream.consumed;
    if (!bytes || stream.grantQueued || stream.remoteFin) return;
    if (bytes < WINDOW_WATERMARK && stream.receiveWindow > WINDOW_WATERMARK) return;
    stream.consumed = 0;
    stream.grantQueued = true;
    this.#control(RelayFrameType.WINDOW_UPDATE, stream.id, bytes, () => {
      // A grant queued behind transport backpressure has not reached the peer yet.
      stream.receiveWindow += bytes;
      stream.grantQueued = false;
      this.#grant(stream);
    });
  }

  #halfCloseTimer(stream: RelayStream): void {
    stream.halfTimer ??= setTimeout(() => this.#reset(stream, TIMEOUT), 15_000).unref();
  }

  #advance(stream: RelayStream): void {
    if (stream.phase !== "open") return;
    if (stream.pending.byteLength) {
      if (stream.sendWindow > 0) {
        this.#ready.add(stream);
        this.#schedule();
      }
    } else if (stream.local === "ended") {
      this.#halfCloseTimer(stream);
      stream.local = "fin-queued";
      this.#control(RelayFrameType.FIN, stream.id, undefined, () => {
        stream.local = "fin-sent";
        if (stream.socketClosed) this.#drop(stream);
      });
    } else {
      this.#updateRead(stream);
    }
  }

  #updateRead(stream: RelayStream): void {
    if (stream.phase !== "open" || stream.local !== "reading" || stream.socket.destroyed) return;
    if (stream.pending.byteLength || !stream.sendWindow || this.#ws.bufferedAmount >= DATA_HIGH_WATER) {
      stream.socket.pause();
    } else {
      stream.socket.resume();
    }
  }

  #schedule(): void {
    if (!this.#closed && !this.#scheduled) this.#scheduled = setImmediate(this.#pump);
  }

  #pump = (): void => {
    this.#scheduled = undefined;
    if (this.#closed) return;
    this.#sendControls();
    this.#checkPressure();
    // One slice per ready stream per turn lets incoming control frames preempt a busy upload.
    for (let count = this.#ready.size; count && !this.#congested && !this.#closed; count--) {
      const stream = this.#ready.values().next().value;
      if (!stream) break;
      this.#ready.delete(stream);
      const length = Math.min(RELAY_MAX_FRAME_PAYLOAD_BYTES, stream.pending.byteLength, stream.sendWindow);
      const payload = stream.pending.subarray(0, length);
      stream.pending = length === stream.pending.byteLength ? EMPTY : stream.pending.subarray(length);
      stream.sendWindow -= length;
      if (!this.#send(encodeRelayFrame({ type: RelayFrameType.DATA, connId: stream.id, payload }))) return;
      this.#advance(stream);
    }
  };

  #checkPressure(): void {
    const congested = this.#ws.bufferedAmount >= DATA_HIGH_WATER;
    if (congested !== this.#congested) {
      this.#congested = congested;
      for (const stream of this.#streams.values()) this.#updateRead(stream);
    }
    // ws has no public drain event. Send completions wake the pump; also recheck bufferedAmount
    // when a native WebSocket control write can be the last write holding the TCP high watermark.
    if (congested && !this.#closed && !this.#drainCheck) {
      this.#drainCheck = setTimeout(() => {
        this.#drainCheck = undefined;
        this.#schedule();
      }, 25).unref();
    }
  }

  #control(type: RelayFrameType, connId: number, value?: number, sent?: () => void): void {
    if (this.#closed) return;
    const bytes = encodeRelayFrame({ type, connId, payload: value === undefined ? EMPTY : encodeRelayUint32(value) });
    if (this.#controlBytes + bytes.byteLength > CONTROL_RESERVE) return this.#abort();
    this.#controls.add({ type, connId, bytes, sent });
    this.#controlBytes += bytes.byteLength;
    this.#sendControls();
  }

  #sendControls(): void {
    if (this.#sendingControls) return;
    this.#sendingControls = true;
    try {
      for (const item of this.#controls) {
        if (this.#ws.bufferedAmount + item.bytes.byteLength > DATA_HIGH_WATER + CONTROL_RESERVE) break;
        this.#controls.delete(item);
        this.#controlBytes -= item.bytes.byteLength;
        if (!this.#send(item.bytes)) return;
        item.sent?.();
      }
      if (this.#controls.size) this.#checkPressure();
    } finally {
      this.#sendingControls = false;
    }
  }

  #send(bytes: Uint8Array): boolean {
    if (this.#closed) return false;
    if (this.#ws.readyState !== this.#ws.OPEN) {
      this.#abort();
      return false;
    }
    try {
      this.#ws.send(bytes, { binary: true, compress: false }, this.#written);
    } catch {
      this.#abort();
      return false;
    }
    this.#checkPressure();
    return !this.#closed;
  }

  #written = (error?: Error): void => {
    if (error) this.#abort();
    else if (this.#congested) this.#schedule();
  };

  #discardControls(matches: (control: Control) => boolean): void {
    for (const item of this.#controls) {
      if (matches(item)) {
        this.#controls.delete(item);
        this.#controlBytes -= item.bytes.byteLength;
      }
    }
  }

  #reset(stream: RelayStream, reason: number): void {
    if (!this.#streams.has(stream.id)) return;
    this.#drop(stream);
    this.#control(RelayFrameType.RST, stream.id, reason);
  }

  #drop(stream: RelayStream): void {
    if (!this.#streams.delete(stream.id)) return;
    this.#ready.delete(stream);
    this.#discardControls((item) => item.connId === stream.id);
    clearTimeout(stream.openTimer);
    clearTimeout(stream.halfTimer);
    stream.detach();
    if (!stream.socketClosed) stream.socket.destroy();
  }
}
