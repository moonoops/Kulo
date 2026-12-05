// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { SignalWebSocket } from "../core/room-engine.js";
import { WS_CLOSE_MESSAGE_TOO_BIG } from "../core/schema.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HARD_LIMIT = 16_384;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface NodeWebSocketCallbacks {
  onMessage(ws: NodeSignalWebSocket, data: string | ArrayBuffer): void | Promise<void>;
  onClose(ws: NodeSignalWebSocket, code?: number, reason?: string): void;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) header = Buffer.from([0x80 | opcode, len]);
  else if (len < 65_536) header = Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff]);
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

function encodeClosePayload(code: number, reason: string): Buffer {
  const r = Buffer.from(reason, "utf8").subarray(0, 123);
  const out = Buffer.alloc(2 + r.length);
  out.writeUInt16BE(code, 0);
  r.copy(out, 2);
  return out;
}

/** Zero-dependency RFC 6455 server WebSocket adapter compatible with SignalWebSocket. */
export class NodeSignalWebSocket implements SignalWebSocket {
  #attachment: unknown = null;
  #buf: Buffer = Buffer.alloc(0);
  #closed = false;
  #fragOp = 0;
  #fragChunks: Buffer[] = [];
  #fragBytes = 0;
  #callbacks?: NodeWebSocketCallbacks;
  #queue: Promise<void> = Promise.resolve();

  constructor(private readonly socket: Duplex, initialHead?: Buffer) {
    if (initialHead?.length) this.#buf = Buffer.from(initialHead);
    this.socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    this.socket.on("close", () => this.#finishClose(1006, ""));
    this.socket.on("error", () => this.#finishClose(1006, ""));
  }

  attachCallbacks(callbacks: NodeWebSocketCallbacks): void { this.#callbacks = callbacks; if (this.#buf.length) this.#drain(); }
  accept(): void {}
  serializeAttachment(value: unknown): void { this.#attachment = structuredClone(value); }
  deserializeAttachment(): unknown { return structuredClone(this.#attachment); }
  send(data: string): void { if (!this.#closed && !this.socket.destroyed) this.socket.write(encodeFrame(0x1, Buffer.from(data, "utf8"))); }

  close(code = 1000, reason = ""): void {
    if (this.#closed) return;
    this.#closed = true;
    try { if (!this.socket.destroyed) this.socket.end(encodeFrame(0x8, encodeClosePayload(code, reason))); } catch { /* closing */ }
    this.#callbacks?.onClose(this, code, reason);
  }

  #finishClose(code: number, reason: string): void { if (!this.#closed) { this.#closed = true; this.#callbacks?.onClose(this, code, reason); } }

  #onData(chunk: Buffer): void {
    if (this.#closed) return;
    if (this.#buf.length + chunk.length > HARD_LIMIT * 2) { this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big"); return; }
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    this.#drain();
  }

  #drain(): void {
    while (!this.#closed && this.#buf.length >= 2) {
      const b0 = this.#buf[0]!;
      const b1 = this.#buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      if ((b0 & 0x70) !== 0 || (b1 & 0x80) === 0) { this.close(1002, "protocol_error"); return; }
      let off = 2;
      let len = b1 & 0x7f;
      if (len === 126) { if (this.#buf.length < 4) return; len = this.#buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (this.#buf.length < 10) return;
        const big = this.#buf.readBigUInt64BE(2);
        if (big > BigInt(HARD_LIMIT)) { this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big"); return; }
        len = Number(big); off = 10;
      }
      if (len > HARD_LIMIT) { this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big"); return; }
      const total = off + 4 + len;
      if (this.#buf.length < total) return;
      const mask = this.#buf.subarray(off, off + 4);
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = this.#buf[off + 4 + i]! ^ mask[i & 3]!;
      this.#buf = this.#buf.subarray(total);

      if (opcode === 0x8) {
        this.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000, payload.length > 2 ? payload.subarray(2).toString("utf8") : "");
        return;
      }
      if (opcode === 0x9) { if (!this.socket.destroyed) this.socket.write(encodeFrame(0xa, payload)); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (this.#fragOp !== 0) { this.close(1002, "protocol_error"); return; }
        if (fin) this.#dispatch(opcode, payload);
        else { this.#fragOp = opcode; this.#fragChunks = [payload]; this.#fragBytes = payload.length; }
        continue;
      }
      if (opcode === 0x0 && this.#fragOp !== 0) {
        this.#fragBytes += payload.length;
        if (this.#fragBytes > HARD_LIMIT) { this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big"); return; }
        this.#fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.#fragChunks);
          const op = this.#fragOp;
          this.#fragOp = 0; this.#fragChunks = []; this.#fragBytes = 0;
          this.#dispatch(op, full);
        }
        continue;
      }
      this.close(1002, "protocol_error"); return;
    }
  }

  #dispatch(opcode: number, payload: Buffer): void {
    let msg: string | ArrayBuffer;
    if (opcode === 0x2) msg = Uint8Array.from(payload).buffer;
    else { try { msg = utf8Decoder.decode(payload); } catch { this.close(1007, "invalid_utf8"); return; } }
    const cb = this.#callbacks;
    if (cb) this.#queue = this.#queue.then(() => cb.onMessage(this, msg)).catch(() => this.close(1011, "internal_error"));
  }
}

export function upgradeNodeWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer): NodeSignalWebSocket | undefined {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key.trim() || req.headers["sec-websocket-version"] !== "13") {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); return undefined;
  }
  const accept = createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return new NodeSignalWebSocket(socket, head);
}

const REASONS: Record<number, string> = {
  401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  405: "Method Not Allowed", 426: "Upgrade Required", 429: "Too Many Requests",
};
export function writeUpgradeRejection(socket: Duplex, status: number, body: object): void {
  const json = JSON.stringify(body);
  socket.end(
    `HTTP/1.1 ${status} ${REASONS[status] ?? "Bad Request"}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`,
  );
}
