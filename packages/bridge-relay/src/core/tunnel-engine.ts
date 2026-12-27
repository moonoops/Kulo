// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import {
  BridgeRelayError,
  DEFAULT_FORWARD_TIMEOUT_MS,
  MAX_BRIDGE_BODY_BYTES,
  MAX_INFLIGHT_REQUESTS,
  MAX_WS_FRAME_BYTES,
  parseTunnelResponseFrame,
  WS_CLOSE_MESSAGE_TOO_BIG,
  WS_CLOSE_REPLACED,
  type TunnelHttpRequestFrame,
} from "./schema.js";

export interface BridgeTunnelWebSocket {
  accept?(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment?(value: unknown): void;
  deserializeAttachment?(): unknown;
}

export interface BridgeForwardRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface BridgeForwardResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

interface PendingForward {
  resolve: (res: BridgeForwardResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface BridgeTunnelEngineOptions {
  acceptWebSocket?: (ws: BridgeTunnelWebSocket, tags?: string[]) => void;
  getWebSockets?: () => BridgeTunnelWebSocket[];
  forwardTimeoutMs?: number;
  maxInFlight?: number;
  now?: () => number;
}

/**
 * Runtime-neutral HTTP-over-WSS tunnel engine for a single `routeId`.
 * Holds zero payload data on disk; forwards bounded (<=256 KiB) bridge requests to the active Hub WS.
 */
export class BridgeTunnelEngine {
  #activeSocket?: BridgeTunnelWebSocket;
  readonly #pending = new Map<string, PendingForward>();
  readonly #timeoutMs: number;
  readonly #maxInFlight: number;
  readonly #now: () => number;

  constructor(private readonly opts: BridgeTunnelEngineOptions = {}) {
    this.#timeoutMs = opts.forwardTimeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS;
    this.#maxInFlight = opts.maxInFlight ?? MAX_INFLIGHT_REQUESTS;
    this.#now = opts.now ?? Date.now;
  }

  #resolveActiveSocket(): BridgeTunnelWebSocket | undefined {
    if (this.#activeSocket) return this.#activeSocket;
    const sockets = this.opts.getWebSockets?.() ?? [];
    if (sockets.length > 0) {
      this.#activeSocket = sockets[sockets.length - 1];
      return this.#activeSocket;
    }
    return undefined;
  }

  hasActiveConnection(): boolean {
    return this.#resolveActiveSocket() !== undefined;
  }

  connectHubSocket(ws: BridgeTunnelWebSocket, meta: { routeId: string; hubId: string }): void {
    const existing = this.#resolveActiveSocket();
    // Fail any in-flight requests bound to the replaced socket before installing `ws`.
    this.#rejectAllPending(new BridgeRelayError(502, "hub_offline"));
    this.#activeSocket = ws;
    if (existing && existing !== ws) {
      try { existing.close(WS_CLOSE_REPLACED, "replaced"); } catch { /* ignore */ }
    }
    ws.serializeAttachment?.({ routeId: meta.routeId, hubId: meta.hubId, connectedAt: this.#now() });
    if (this.opts.acceptWebSocket) {
      this.opts.acceptWebSocket(ws, ["hub", meta.routeId]);
    } else {
      ws.accept?.();
    }
  }

  handleClose(ws: BridgeTunnelWebSocket): void {
    if (this.#activeSocket === ws) {
      this.#activeSocket = undefined;
      this.#rejectAllPending(new BridgeRelayError(502, "hub_offline"));
    }
  }

  handleMessage(ws: BridgeTunnelWebSocket, data: string | ArrayBuffer): void {
    if (ws !== this.#resolveActiveSocket()) {
      return;
    }
    if (typeof data !== "string") {
      ws.close(1003, "text_only");
      return;
    }
    if (data.length > MAX_WS_FRAME_BYTES) {
      ws.close(WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
      return;
    }
    if (data === "ping") {
      try {
        ws.send("pong");
      } catch { /* closing */ }
      return;
    }
    if (data === "pong") {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (E.isRecord(parsed) && parsed.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong", ts: typeof parsed.ts === "number" ? parsed.ts : this.#now() }));
      } catch { /* closing */ }
      return;
    }
    if (E.isRecord(parsed) && parsed.type === "pong") {
      return;
    }
    const frame = parseTunnelResponseFrame(parsed);
    if (!frame) return;

    const entry = this.#pending.get(frame.requestId);
    if (!entry) return;
    this.#pending.delete(frame.requestId);
    clearTimeout(entry.timer);

    let body: Uint8Array = new Uint8Array(0);
    if (frame.bodyBase64) {
      try {
        body = E.base64Decode(frame.bodyBase64);
      } catch {
        entry.reject(new BridgeRelayError(502, "bad_gateway"));
        return;
      }
      if (body.byteLength > MAX_BRIDGE_BODY_BYTES) {
        entry.reject(new BridgeRelayError(502, "payload_too_large"));
        return;
      }
    }
    entry.resolve({
      status: frame.status,
      headers: frame.headers,
      body,
    });
  }

  forwardHttp(req: BridgeForwardRequest): Promise<BridgeForwardResponse> {
    const ws = this.#resolveActiveSocket();
    if (!ws) {
      return Promise.reject(new BridgeRelayError(502, "hub_offline"));
    }
    if (req.body.byteLength > MAX_BRIDGE_BODY_BYTES) {
      return Promise.reject(new BridgeRelayError(413, "payload_too_large"));
    }
    if (this.#pending.size >= this.#maxInFlight) {
      return Promise.reject(new BridgeRelayError(429, "tunnel_busy"));
    }

    const requestId = E.base64UrlEncode(crypto.getRandomValues(new Uint8Array(12)));
    const frame: TunnelHttpRequestFrame = {
      type: "tunnel.req",
      requestId,
      method: req.method,
      path: req.path,
      headers: req.headers,
      ...(req.body.byteLength ? { bodyBase64: E.base64Encode(req.body) } : {}),
    };

    return new Promise<BridgeForwardResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new BridgeRelayError(504, "hub_timeout"));
      }, this.#timeoutMs);
      (timer as { unref?: () => void }).unref?.();

      this.#pending.set(requestId, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        clearTimeout(timer);
        this.#pending.delete(requestId);
        reject(new BridgeRelayError(502, "hub_offline"));
      }
    });
  }

  closeAll(code = 1001, reason = "server_shutdown"): void {
    const ws = this.#resolveActiveSocket();
    this.#activeSocket = undefined;
    if (ws) {
      try { ws.close(code, reason); } catch { /* ignore */ }
    }
    this.#rejectAllPending(new BridgeRelayError(502, "hub_offline"));
  }

  #rejectAllPending(err: Error): void {
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.#pending.delete(id);
    }
  }
}
