// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { MAX_WS_FRAME_BYTES, WS_CLOSE_MESSAGE_TOO_BIG } from "../core/schema.js";
import type { BridgeTunnelWebSocket } from "../core/tunnel-engine.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface NodeBridgeWebSocketCallbacks {
  onMessage(ws: NodeBridgeWebSocket, data: string | ArrayBuffer): void | Promise<void>;
  onClose(ws: NodeBridgeWebSocket, code?: number, reason?: string): void;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const b0 = 0x80 | opcode;
  let hdr: Buffer;
  if (len < 126) hdr = Buffer.from([b0, len]);
  else if (len < 65_536) hdr = Buffer.from([b0, 126, len >> 8, len & 0xff]);
  else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, payload]);
}

function encodeClosePayload(code: number, reason: string): Buffer {
  const r = Buffer.from(reason, "utf8").subarray(0, 123);
  const out = Buffer.alloc(2 + r.length);
  out.writeUInt16BE(code, 0);
  r.copy(out, 2);
  return out;
}

/** Zero-dependency RFC 6455 server WebSocket adapter supporting up to MAX_WS_FRAME_BYTES (512 KiB). */
export class NodeBridgeWebSocket implements BridgeTunnelWebSocket {
  #attachment: unknown = null;
  #buf: Buffer = Buffer.alloc(0);
  #closed = false;
  #fragOp = 0;
  #fragChunks: Buffer[] = [];
  #fragBytes = 0;
  #callbacks?: NodeBridgeWebSocketCallbacks;
  #earlyMessages: Array<string | ArrayBuffer> = [];
  #queue: Promise<void> = Promise.resolve();

  constructor(private readonly socket: Duplex, initialHead?: Buffer) {
    if (initialHead?.length) this.#buf = Buffer.from(initialHead);
    const drop = () => this.#end(1006, "", false);
    this.socket.on("data", (c: Buffer) => this.#onData(c)).on("close", drop).on("error", drop);
  }

  get isClosed(): boolean {
    return this.#closed || this.socket.destroyed;
  }

  preflight(): boolean {
    if (this.socket.destroyed) this.#end(1006, "", false);
    if (!this.#closed && this.#buf.length) this.#drain();
    return !this.isClosed;
  }

  attachCallbacks(cb: NodeBridgeWebSocketCallbacks): void {
    this.#callbacks = cb;
    if (this.isClosed) {
      this.#closed = true;
      this.#earlyMessages.length = 0;
      cb.onClose(this, 1006, "");
      return;
    }
    if (this.#buf.length) this.#drain();
    if (!this.#closed && this.#earlyMessages.length) {
      for (const msg of this.#earlyMessages.splice(0)) this.#enqueue(cb, msg);
    }
  }

  accept(): void {}
  serializeAttachment(v: unknown): void { this.#attachment = structuredClone(v); }
  deserializeAttachment(): unknown { return structuredClone(this.#attachment); }

  send(data: string): void {
    if (!this.#closed && !this.socket.destroyed) {
      this.socket.write(encodeFrame(0x1, Buffer.from(data, "utf8")));
    }
  }

  close(code = 1000, reason = ""): void {
    this.#end(code, reason, true);
  }

  #end(code: number, reason: string, sendFrame: boolean): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#earlyMessages.length = 0;
    if (sendFrame) {
      try {
        if (!this.socket.destroyed) this.socket.end(encodeFrame(0x8, encodeClosePayload(code, reason)));
      } catch { /* closing */ }
    }
    this.#callbacks?.onClose(this, code, reason);
  }

  #resetFrag(op = 0, first?: Buffer): void {
    this.#fragOp = op;
    this.#fragChunks = first ? [first] : [];
    this.#fragBytes = first ? first.length : 0;
  }

  #onData(chunk: Buffer): void {
    if (this.#closed) return;
    if (this.#buf.length + chunk.length > MAX_WS_FRAME_BYTES * 2) {
      return this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
    }
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    this.#drain();
  }

  #drain(): void {
    while (!this.#closed && this.#buf.length >= 2) {
      const [b0, b1] = [this.#buf[0]!, this.#buf[1]!];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      if ((b0 & 0x70) !== 0 || (b1 & 0x80) === 0) return this.close(1002, "protocol_error");
      let off = 2;
      let len = b1 & 0x7f;
      if (len >= 126) {
        off = len === 126 ? 4 : 10;
        if (this.#buf.length < off) return;
        const big = len === 126 ? BigInt(this.#buf.readUInt16BE(2)) : this.#buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_FRAME_BYTES)) return this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
        len = Number(big);
      }
      if (len > MAX_WS_FRAME_BYTES) return this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
      if (this.#buf.length < off + 4 + len) return;
      const mask = this.#buf.subarray(off, off + 4);
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = this.#buf[off + 4 + i]! ^ mask[i & 3]!;
      this.#buf = this.#buf.subarray(off + 4 + len);
      if (op === 0x8) {
        return this.close(
          payload.length >= 2 ? payload.readUInt16BE(0) : 1000,
          payload.length > 2 ? payload.subarray(2).toString("utf8") : "",
        );
      }
      if (op === 0x9) {
        if (!this.socket.destroyed) this.socket.write(encodeFrame(0xa, payload));
      } else if (op === 0x1 || op === 0x2) {
        if (this.#fragOp) return this.close(1002, "protocol_error");
        if (fin) this.#dispatch(op, payload);
        else this.#resetFrag(op, payload);
      } else if (op === 0x0 && this.#fragOp) {
        this.#fragBytes += payload.length;
        if (this.#fragBytes > MAX_WS_FRAME_BYTES) return this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
        this.#fragChunks.push(payload);
        if (fin) {
          const [fop, full] = [this.#fragOp, Buffer.concat(this.#fragChunks)];
          this.#resetFrag();
          this.#dispatch(fop, full);
        }
      } else if (op !== 0xa) {
        return this.close(1002, "protocol_error");
      }
    }
  }

  #enqueue(cb: NodeBridgeWebSocketCallbacks, msg: string | ArrayBuffer): void {
    this.#queue = this.#queue
      .then(() => { if (!this.#closed) return cb.onMessage(this, msg); })
      .catch(() => this.close(1011, "internal_error"));
  }

  #dispatch(op: number, payload: Buffer): void {
    let msg: string | ArrayBuffer;
    if (op === 0x2) msg = Uint8Array.from(payload).buffer;
    else {
      try { msg = utf8Decoder.decode(payload); } catch { return this.close(1007, "invalid_utf8"); }
    }
    const cb = this.#callbacks;
    if (cb) this.#enqueue(cb, msg);
    else if (!this.#closed) this.#earlyMessages.push(msg);
  }
}

export function upgradeNodeBridgeWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer): NodeBridgeWebSocket | undefined {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key.trim() || req.headers["sec-websocket-version"] !== "13") {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return undefined;
  }
  const accept = createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new NodeBridgeWebSocket(socket, head);
}

const REASONS: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  426: "Upgrade Required",
  429: "Too Many Requests",
};

export function writeBridgeUpgradeRejection(socket: Duplex, status: number, body: object): void {
  const json = JSON.stringify(body);
  socket.end(
    `HTTP/1.1 ${status} ${REASONS[status] ?? "Bad Request"}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`,
  );
}
