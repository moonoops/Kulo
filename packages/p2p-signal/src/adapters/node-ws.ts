// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WS_CLOSE_MESSAGE_TOO_BIG } from "../core/errors.js";
import type { SignalWebSocket } from "../core/room-engine.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HARD_BUFFER_LIMIT = 16_384;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface NodeWebSocketCallbacks {
  onMessage(ws: NodeSignalWebSocket, data: string | ArrayBuffer): void | Promise<void>;
  onClose(ws: NodeSignalWebSocket, code?: number, reason?: string): void;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeClosePayload(code: number, reason: string): Buffer {
  const reasonBytes = Buffer.from(reason, "utf8").subarray(0, 123);
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  return payload;
}

/** Zero-dependency RFC 6455 server WebSocket adapter compatible with SignalWebSocket. */
export class NodeSignalWebSocket implements SignalWebSocket {
  #attachment: unknown = null;
  #buffer: Buffer = Buffer.alloc(0);
  #closed = false;
  #fragOpcode = 0;
  #fragChunks: Buffer[] = [];
  #fragBytes = 0;
  #callbacks?: NodeWebSocketCallbacks;
  #queue: Promise<void> = Promise.resolve();

  constructor(private readonly socket: Duplex, initialHead?: Buffer) {
    if (initialHead && initialHead.length > 0) {
      this.#buffer = Buffer.from(initialHead);
    }
    this.socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    this.socket.on("close", () => this.#finishClose(1006, ""));
    this.socket.on("error", () => this.#finishClose(1006, ""));
  }

  attachCallbacks(callbacks: NodeWebSocketCallbacks): void {
    this.#callbacks = callbacks;
    if (this.#buffer.length > 0) this.#drainFrames();
  }

  accept(): void {
    // Already upgraded during HTTP 101 handshake.
  }

  serializeAttachment(value: unknown): void {
    this.#attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.#attachment);
  }

  send(data: string): void {
    if (this.#closed || this.socket.destroyed) return;
    this.socket.write(encodeFrame(0x1, Buffer.from(data, "utf8")));
  }

  close(code = 1000, reason = ""): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      if (!this.socket.destroyed) {
        this.socket.end(encodeFrame(0x8, encodeClosePayload(code, reason)));
      }
    } catch { /* socket already closing */ }
    this.#callbacks?.onClose(this, code, reason);
  }

  #finishClose(code: number, reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#callbacks?.onClose(this, code, reason);
  }

  #onData(chunk: Buffer): void {
    if (this.#closed) return;
    if (this.#buffer.length + chunk.length > HARD_BUFFER_LIMIT * 2) {
      this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
      return;
    }
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    this.#drainFrames();
  }

  #drainFrames(): void {
    while (!this.#closed && this.#buffer.length >= 2) {
      const b0 = this.#buffer[0]!;
      const b1 = this.#buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (rsv !== 0 || !masked) {
        this.close(1002, "protocol_error");
        return;
      }

      let offset = 2;
      let length = b1 & 0x7f;
      if (length === 126) {
        if (this.#buffer.length < 4) return;
        length = this.#buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.#buffer.length < 10) return;
        const bigLen = this.#buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(HARD_BUFFER_LIMIT)) {
          this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
          return;
        }
        length = Number(bigLen);
        offset = 10;
      }

      if (length > HARD_BUFFER_LIMIT) {
        this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
        return;
      }

      const frameSize = offset + 4 + length;
      if (this.#buffer.length < frameSize) return;

      const mask = this.#buffer.subarray(offset, offset + 4);
      const payload = Buffer.alloc(length);
      for (let i = 0; i < length; i++) {
        payload[i] = this.#buffer[offset + 4 + i]! ^ mask[i & 3]!;
      }
      this.#buffer = this.#buffer.subarray(frameSize);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        this.close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        if (!this.socket.destroyed) this.socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) continue;

      if (opcode === 0x1 || opcode === 0x2) {
        if (this.#fragOpcode !== 0) {
          this.close(1002, "protocol_error");
          return;
        }
        if (fin) {
          this.#dispatchData(opcode, payload);
        } else {
          this.#fragOpcode = opcode;
          this.#fragChunks = [payload];
          this.#fragBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (this.#fragOpcode === 0) {
          this.close(1002, "protocol_error");
          return;
        }
        this.#fragBytes += payload.length;
        if (this.#fragBytes > HARD_BUFFER_LIMIT) {
          this.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
          return;
        }
        this.#fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.#fragChunks);
          const fullOpcode = this.#fragOpcode;
          this.#fragOpcode = 0;
          this.#fragChunks = [];
          this.#fragBytes = 0;
          this.#dispatchData(fullOpcode, full);
        }
        continue;
      }

      this.close(1002, "protocol_error");
      return;
    }
  }

  #dispatchData(opcode: number, payload: Buffer): void {
    let message: string | ArrayBuffer;
    if (opcode === 0x2) {
      message = Uint8Array.from(payload).buffer;
    } else {
      try {
        message = utf8Decoder.decode(payload);
      } catch {
        this.close(1007, "invalid_utf8");
        return;
      }
    }
    const callbacks = this.#callbacks;
    if (!callbacks) return;
    this.#queue = this.#queue.then(() => callbacks.onMessage(this, message)).catch(() => {
      this.close(1011, "internal_error");
    });
  }
}

export function upgradeNodeWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer): NodeSignalWebSocket | undefined {
  const key = req.headers["sec-websocket-key"];
  const version = req.headers["sec-websocket-version"];
  if (typeof key !== "string" || !key.trim() || version !== "13") {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return undefined;
  }
  const accept = createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n"
    + "Upgrade: websocket\r\n"
    + "Connection: Upgrade\r\n"
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new NodeSignalWebSocket(socket, head);
}

export function writeUpgradeRejection(socket: Duplex, status: number, body: object): void {
  const json = JSON.stringify(body);
  const reason = status === 401 ? "Unauthorized"
    : status === 403 ? "Forbidden"
    : status === 404 ? "Not Found"
    : status === 405 ? "Method Not Allowed"
    : status === 426 ? "Upgrade Required"
    : status === 429 ? "Too Many Requests"
    : "Bad Request";
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\n`
    + "Content-Type: application/json\r\n"
    + "Cache-Control: no-store\r\n"
    + `Content-Length: ${Buffer.byteLength(json)}\r\n`
    + "Connection: close\r\n\r\n"
    + json,
  );
}
