import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import WebSocket from "ws";
import * as P from "@kulo/protocol";
import type { LocalConnectionVault } from "../connection-vault.js";
import { KuloHttpError } from "../core/errors.js";
import { hubFetch, readBoundedResponseText } from "../core/http-client.js";
import { compact } from "../core/validation.js";
import { validateTargetUrl } from "../net-policy.js";
import { REMOTE_BRIDGE_VAULT_PREFIX, remoteUrlPolicy } from "./types.js";

const HUB_ED25519_VAULT_REF = `${REMOTE_BRIDGE_VAULT_PREFIX}hub-ed25519`;
const ACCOUNT_SEG = "(?:\\/a\\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})?";
const OAUTH_OR_MCP_SUBPATH = `${ACCOUNT_SEG}\\/(?:mcp|\\.well-known\\/oauth-protected-resource(?:\\/mcp)?|\\.well-known\\/oauth-authorization-server|oauth\\/(?:register|authorize|token))`;
const ALLOWED_SUBPATH_RE = new RegExp(
  `^(?:${OAUTH_OR_MCP_SUBPATH}|\\/webhook\\/[a-z0-9_-]{1,64}|\\/artifacts\\/[A-Za-z0-9_-]{8,1024}\\.[A-Za-z0-9_-]{16,128})(?:\\?[^#]*)?$`,
);

export interface SyntheticBridgeRequest {
  method: string;
  subpath: string;
  headers: Record<string, string>;
  body: Buffer;
}

export interface SyntheticBridgeResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface RemoteBridgeIngressClientOptions {
  hubId: () => string;
  vault?: LocalConnectionVault;
  loadConfig: () => Promise<P.RemoteBridgeIngressConfig>;
  saveConfig: (config: P.RemoteBridgeIngressConfig) => Promise<P.RemoteBridgeIngressConfig>;
  dispatchBridgeRequest: (req: SyntheticBridgeRequest) => Promise<SyntheticBridgeResponse>;
  redact: (text: string) => string;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  now?: () => number;
}

interface Ed25519Identity {
  privateKeyPem: string;
  publicKeySpkiB64Url: string;
  privateKeyObj: KeyObject;
}

export function isAllowedBridgeTunnelSubpath(subpath: string): boolean {
  if (subpath.length === 0 || subpath.length > 4096 || subpath.includes("#") || /[\x00-\x1f\x7f]/.test(subpath)) {
    return false;
  }
  const qIdx = subpath.indexOf("?");
  const pathPart = qIdx === -1 ? subpath : subpath.slice(0, qIdx);
  if (!pathPart.startsWith("/") || pathPart.includes("..") || pathPart.includes("//")) {
    return false;
  }
  const lowerPath = pathPart.toLowerCase();
  if (lowerPath.includes("%2e") || lowerPath.includes("%2f") || lowerPath.includes("%5c") || lowerPath.includes("\\")) {
    return false;
  }
  return ALLOWED_SUBPATH_RE.test(subpath);
}

const TUNNEL_HEARTBEAT_MS = 45_000;
const TUNNEL_PONG_TIMEOUT_MS = 10_000;
const TUNNEL_RECONNECT_MAX_MS = 300_000;
const TUNNEL_TOKEN_REUSE_MARGIN_MS = 60 * 60_000;

interface CachedTunnelGrant {
  relayBase: string;
  routeId: string;
  tunnelToken: string;
  expiresAt: number;
}

function parseRetryAfterMs(raw: string | string[] | null | undefined, nowMs: number): number | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Math.ceil(Number(trimmed) * 1000));
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : Math.max(0, parsed - nowMs);
}

export class RemoteBridgeIngressClient {
  readonly #o: RemoteBridgeIngressClientOptions;
  #config: P.RemoteBridgeIngressConfig = { mode: "none" };
  #connected = false;
  #lastConnectedAt?: number;
  #lastError?: string;
  #ws?: WebSocket;
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #pongTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectDelayMs = 1_000;
  #closed = false;
  #identity?: Ed25519Identity;
  #cachedGrant?: CachedTunnelGrant;
  #epoch = 0;

  constructor(options: RemoteBridgeIngressClientOptions) {
    this.#o = options;
  }

  #now(): number { return this.#o.now ? this.#o.now() : Date.now(); }

  async start(): Promise<void> {
    if (this.#closed) return;
    this.#config = await this.#o.loadConfig();
    await this.#reconcileConnection();
  }

  getStatus(): P.RemoteBridgeIngressStatus {
    const mode = this.#config.mode;
    if (mode === "none") return { mode, connected: false };
    if (mode === "cloudflare_tunnel" || mode === "custom_https") {
      const base = this.#config.publicBaseUrl?.replace(/\/+$/, "");
      return compact({
        mode,
        connected: Boolean(base),
        publicBaseUrl: base,
        publicMcpUrl: base ? `${base}${P.PERSONAL_BRIDGE_BASE_PATH}/mcp` : undefined,
        publicWebhookBaseUrl: base ? `${base}${P.PERSONAL_BRIDGE_BASE_PATH}/webhook` : undefined,
        publicArtifactsBaseUrl: base ? `${base}${P.PERSONAL_BRIDGE_BASE_PATH}/artifacts` : undefined,
        lastConnectedAt: this.#lastConnectedAt,
        lastError: this.#lastError,
      });
    }
    const relayOrigin = (this.#config.relayUrl?.trim() || P.DEFAULT_OFFICIAL_BRIDGE_RELAY_URL).replace(/\/+$/, "");
    const routeId = this.#config.routeId;
    const routeBase = routeId ? `${relayOrigin}/b/${routeId}` : undefined;
    return compact({
      mode,
      connected: this.#connected && Boolean(routeBase),
      publicBaseUrl: routeBase,
      publicMcpUrl: routeBase ? `${routeBase}/mcp` : undefined,
      publicWebhookBaseUrl: routeBase ? `${routeBase}/webhook` : undefined,
      publicArtifactsBaseUrl: routeBase ? `${routeBase}/artifacts` : undefined,
      routeId,
      enforcedPrivacyTier: "public_safe" as const,
      lastConnectedAt: this.#lastConnectedAt,
      lastError: this.#lastError,
    });
  }

  getBridgeEndpointBase(): string | undefined {
    const status = this.getStatus();
    if (status.publicMcpUrl) return status.publicMcpUrl.replace(/\/mcp\/?$/, "");
    const clean = status.publicBaseUrl?.replace(/\/+$/, "");
    if (!clean) return undefined;
    return status.mode === "official_relay" || clean.endsWith(P.PERSONAL_BRIDGE_BASE_PATH)
      ? clean
      : `${clean}${P.PERSONAL_BRIDGE_BASE_PATH}`;
  }

  isOfficialRelayActive(): boolean {
    return this.#config.mode === "official_relay";
  }

  async configure(nextRaw: P.RemoteBridgeIngressConfig): Promise<P.RemoteBridgeIngressStatus> {
    if (!P.isRemoteBridgeIngressMode(nextRaw.mode)) {
      throw new KuloHttpError(400, "invalid_ingress_mode", "无效的公网入口接入模式。");
    }
    const policy = remoteUrlPolicy(this.#o.allowPrivateNetwork);
    let normalized: P.RemoteBridgeIngressConfig;
    if (nextRaw.mode === "none") {
      normalized = { mode: "none" };
    } else if (nextRaw.mode === "cloudflare_tunnel" || nextRaw.mode === "custom_https") {
      const rawUrl = nextRaw.publicBaseUrl?.trim();
      if (!rawUrl) {
        throw new KuloHttpError(400, "invalid_ingress_url", "请填写受信任的 HTTPS 公网域名（publicBaseUrl）。");
      }
      const parsed = validateTargetUrl(rawUrl, policy);
      normalized = { mode: nextRaw.mode, publicBaseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}` };
    } else {
      const relayUrlRaw = nextRaw.relayUrl?.trim() || P.DEFAULT_OFFICIAL_BRIDGE_RELAY_URL;
      const parsed = validateTargetUrl(relayUrlRaw, policy);
      const isOfficial = parsed.origin === new URL(P.DEFAULT_OFFICIAL_BRIDGE_RELAY_URL).origin;
      if (isOfficial && nextRaw.officialRelayOptIn !== true) {
        throw new KuloHttpError(
          400,
          "official_relay_opt_in_required",
          "启用官方中继 bridge.kulo.dev 前需明确确认（officialRelayOptIn=true）：任务经官方边缘 TLS 中转、不落盘日志，且强制启用 public_safe 隐私边界。",
        );
      }
      normalized = compact({
        mode: "official_relay" as const,
        relayUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`,
        officialRelayOptIn: nextRaw.officialRelayOptIn === true ? true : undefined,
        routeId: nextRaw.routeId?.trim() || this.#config.routeId,
      });
    }
    this.#config = await this.#o.saveConfig(normalized);
    this.#cachedGrant = undefined;
    this.#lastError = undefined;
    await this.#reconcileConnection();
    return this.getStatus();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#epoch += 1;
    this.#cachedGrant = undefined;
    this.#teardownSocket();
  }

  #clearHeartbeat(): void {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    if (this.#pongTimer) {
      clearTimeout(this.#pongTimer);
      this.#pongTimer = null;
    }
  }

  #startHeartbeat(ws: WebSocket): void {
    this.#clearHeartbeat();
    this.#heartbeatTimer = setInterval(() => {
      if (this.#ws !== ws || ws.readyState !== WebSocket.OPEN) {
        this.#clearHeartbeat();
        return;
      }
      if (this.#pongTimer) return;
      try {
        // RFC 6455 protocol ping: zero DO wakeups and zero 20:1 request billing on Cloudflare Hibernation.
        ws.ping();
      } catch {
        ws.terminate();
        return;
      }
      this.#pongTimer = setTimeout(() => {
        this.#pongTimer = null;
        if (this.#ws === ws) {
          this.#lastError = "Relay tunnel heartbeat timed out";
          ws.terminate();
        }
      }, TUNNEL_PONG_TIMEOUT_MS);
      this.#pongTimer.unref?.();
    }, TUNNEL_HEARTBEAT_MS);
    this.#heartbeatTimer.unref?.();
  }

  #teardownSocket(): void {
    this.#clearHeartbeat();
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    const ws = this.#ws;
    this.#ws = undefined;
    this.#connected = false;
    if (ws) {
      ws.removeAllListeners();
      try { ws.close(1000, "hub_closing"); } catch { /* ignore */ }
    }
  }

  async #loadOrCreateIdentity(): Promise<Ed25519Identity> {
    if (this.#identity) return this.#identity;
    const cryptoMod = await import("node:crypto");
    const stored = this.#o.vault ? await this.#o.vault.get(HUB_ED25519_VAULT_REF) : undefined;
    if (stored?.privateKeyPem && stored?.publicKeySpkiB64Url) {
      const privateKeyObj = cryptoMod.createPrivateKey(stored.privateKeyPem);
      this.#identity = {
        privateKeyPem: stored.privateKeyPem,
        publicKeySpkiB64Url: stored.publicKeySpkiB64Url,
        privateKeyObj,
      };
      return this.#identity;
    }
    const pair = generateKeyPairSync("ed25519");
    const privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const publicKeySpkiB64Url = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
    if (this.#o.vault) {
      await this.#o.vault.set(HUB_ED25519_VAULT_REF, { privateKeyPem, publicKeySpkiB64Url });
    }
    this.#identity = { privateKeyPem, publicKeySpkiB64Url, privateKeyObj: pair.privateKey };
    return this.#identity;
  }

  async #reconcileConnection(): Promise<void> {
    const myEpoch = ++this.#epoch;
    this.#teardownSocket();
    if (this.#closed) return;
    if (this.#config.mode !== "official_relay") {
      if (this.#config.mode !== "none" && this.#config.publicBaseUrl) {
        this.#connected = true;
        this.#lastConnectedAt = this.#now();
      }
      return;
    }
    await this.#connectOfficialRelay(myEpoch);
  }

  async #connectOfficialRelay(myEpoch: number): Promise<void> {
    if (this.#closed || myEpoch !== this.#epoch) return;
    const relayBase = (this.#config.relayUrl?.trim() || P.DEFAULT_OFFICIAL_BRIDGE_RELAY_URL).replace(/\/+$/, "");
    const policy = remoteUrlPolicy(this.#o.allowPrivateNetwork);
    let retryAfterMs: number | undefined;
    try {
      const nowMs = this.#now();
      let routeId: string;
      let tunnelToken: string;
      const reusable = this.#cachedGrant
        && this.#cachedGrant.relayBase === relayBase
        && (!this.#config.routeId || this.#cachedGrant.routeId === this.#config.routeId)
        && (this.#cachedGrant.expiresAt - nowMs) > TUNNEL_TOKEN_REUSE_MARGIN_MS;
      if (reusable) {
        routeId = this.#cachedGrant!.routeId;
        tunnelToken = this.#cachedGrant!.tunnelToken;
      } else {
        const identity = await this.#loadOrCreateIdentity();
        const hubId = this.#o.hubId() || "kulo-hub";
        const chRes = await hubFetch(`${relayBase}/v1/tunnels/challenge`, {
          method: "POST",
          json: { hubId },
          timeoutMs: 10_000,
          baseFetch: this.#o.baseFetch,
          policy,
          redact: this.#o.redact,
        });
        if (!chRes.ok) {
          retryAfterMs = parseRetryAfterMs(chRes.headers.get("retry-after"), this.#now());
          throw new Error(`Relay challenge failed (HTTP ${chRes.status})`);
        }
        const chBody = JSON.parse(await readBoundedResponseText(chRes, 16_384)) as { challenge?: string };
        if (!chBody.challenge) throw new Error("Relay challenge missing");

        const timestamp = this.#now();
        const payload = `kulo-bridge-register-v1\n${chBody.challenge}\n${hubId}\n${timestamp}`;
        const signature = sign(null, Buffer.from(payload, "utf8"), identity.privateKeyObj).toString("base64url");
        const regRes = await hubFetch(`${relayBase}/v1/tunnels/register`, {
          method: "POST",
          json: {
            hubId,
            challenge: chBody.challenge,
            timestamp,
            publicKeySpki: identity.publicKeySpkiB64Url,
            signature,
            ...(this.#config.routeId ? { preferredRouteId: this.#config.routeId } : {}),
          },
          timeoutMs: 10_000,
          baseFetch: this.#o.baseFetch,
          policy,
          redact: this.#o.redact,
        });
        if (!regRes.ok) {
          retryAfterMs = parseRetryAfterMs(regRes.headers.get("retry-after"), this.#now());
          throw new Error(`Relay registration failed (HTTP ${regRes.status})`);
        }
        const regBody = JSON.parse(await readBoundedResponseText(regRes, 16_384)) as {
          routeId?: string;
          tunnelToken?: string;
          expiresAt?: number;
        };
        if (!regBody.routeId || !regBody.tunnelToken) throw new Error("Relay registration response incomplete");
        if (this.#closed || myEpoch !== this.#epoch) return;
        routeId = regBody.routeId;
        tunnelToken = regBody.tunnelToken;
        if (typeof regBody.expiresAt === "number" && Number.isSafeInteger(regBody.expiresAt)) {
          this.#cachedGrant = { relayBase, routeId, tunnelToken, expiresAt: regBody.expiresAt };
        }
      }

      if (this.#config.routeId !== routeId) {
        this.#config = await this.#o.saveConfig({ ...this.#config, routeId });
      }
      const wsUrl = new URL(`${relayBase}/v1/tunnels/ws`);
      wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
      wsUrl.searchParams.set("routeId", routeId);

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl.href, {
          headers: { "x-kulo-tunnel-token": tunnelToken },
          handshakeTimeout: 10_000,
        });
        this.#ws = ws;
        let settled = false;
        ws.once("open", () => {
          if (this.#closed || myEpoch !== this.#epoch) {
            ws.close();
            return;
          }
          settled = true;
          this.#connected = true;
          this.#lastConnectedAt = this.#now();
          this.#lastError = undefined;
          this.#reconnectDelayMs = 1_000;
          this.#startHeartbeat(ws);
          resolve();
        });
        ws.on("pong", () => {
          if (this.#pongTimer) {
            clearTimeout(this.#pongTimer);
            this.#pongTimer = null;
          }
        });
        ws.on("message", (data) => {
          void this.#handleTunnelFrame(ws, data.toString("utf8"));
        });
        ws.once("unexpected-response", (_req, res) => {
          if (this.#ws === ws) {
            this.#clearHeartbeat();
            this.#ws = undefined;
          }
          const status = res.statusCode ?? 0;
          if (status === 401 || status === 403) this.#cachedGrant = undefined;
          if (status === 429 || status === 503) {
            retryAfterMs = parseRetryAfterMs(res.headers["retry-after"], this.#now());
          }
          res.resume();
          const err = new Error(`Relay WebSocket rejected (HTTP ${status})`);
          this.#lastError = this.#o.redact(err.message);
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
        ws.once("error", (err) => {
          this.#lastError = this.#o.redact(err.message);
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
        ws.once("close", (code) => {
          if (this.#ws === ws) {
            this.#clearHeartbeat();
            this.#ws = undefined;
          }
          if (code === 4001 || code === 4003) this.#cachedGrant = undefined;
          this.#connected = false;
          if (!this.#closed && myEpoch === this.#epoch) {
            this.#scheduleReconnect(myEpoch);
          }
        });
      });
    } catch (err) {
      this.#connected = false;
      this.#lastError = this.#o.redact(err instanceof Error ? err.message : String(err));
      if (!this.#closed && myEpoch === this.#epoch) {
        this.#scheduleReconnect(myEpoch, retryAfterMs);
      }
    }
  }

  #scheduleReconnect(myEpoch: number, minDelayMs?: number): void {
    if (this.#reconnectTimer || this.#closed || myEpoch !== this.#epoch) return;
    const base = this.#reconnectDelayMs;
    this.#reconnectDelayMs = Math.min(this.#reconnectDelayMs * 2, TUNNEL_RECONNECT_MAX_MS);
    const jittered = Math.round(base * (0.75 + Math.random() * 0.5));
    const delay = Math.min(
      TUNNEL_RECONNECT_MAX_MS,
      Math.max(jittered, minDelayMs ?? 0),
    );
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#connectOfficialRelay(myEpoch);
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  async #handleTunnelFrame(ws: WebSocket, raw: string): Promise<void> {
    if (raw === "pong") {
      if (this.#pongTimer) {
        clearTimeout(this.#pongTimer);
        this.#pongTimer = null;
      }
      return;
    }
    if (raw === "ping") {
      if (ws.readyState === WebSocket.OPEN) ws.send("pong");
      return;
    }
    let frame: P.BridgeRelayWireFrame;
    try {
      frame = JSON.parse(raw) as P.BridgeRelayWireFrame;
    } catch {
      return;
    }
    if (frame.type === "pong") {
      if (this.#pongTimer) {
        clearTimeout(this.#pongTimer);
        this.#pongTimer = null;
      }
      return;
    }
    if (frame.type === "ping") {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pong", ts: frame.ts ?? this.#now() }));
      return;
    }
    if (frame.type !== "tunnel.req") return;
    const sendRes = (res: P.BridgeRelayHttpResponseFrame) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(res));
    };
    if (!isAllowedBridgeTunnelSubpath(frame.path)) {
      return sendRes({
        type: "tunnel.res",
        requestId: frame.requestId,
        status: 403,
        headers: { "content-type": "application/json; charset=utf-8" },
        bodyBase64: Buffer.from(JSON.stringify({ error: "Forbidden bridge path" }), "utf8").toString("base64"),
      });
    }
    const reqBody = frame.bodyBase64 ? Buffer.from(frame.bodyBase64, "base64") : Buffer.alloc(0);
    if (reqBody.byteLength > P.OFFICIAL_BRIDGE_MAX_PAYLOAD_BYTES) {
      return sendRes({
        type: "tunnel.res",
        requestId: frame.requestId,
        status: 413,
        headers: { "content-type": "application/json; charset=utf-8" },
        bodyBase64: Buffer.from(JSON.stringify({ error: "Payload too large" }), "utf8").toString("base64"),
      });
    }
    try {
      const resp = await this.#o.dispatchBridgeRequest({
        method: frame.method,
        subpath: frame.path,
        headers: frame.headers,
        body: reqBody,
      });
      if (resp.body.byteLength > P.OFFICIAL_BRIDGE_MAX_PAYLOAD_BYTES) {
        return sendRes({
          type: "tunnel.res",
          requestId: frame.requestId,
          status: 413,
          headers: { "content-type": "application/json; charset=utf-8" },
          bodyBase64: Buffer.from(JSON.stringify({ error: "Response too large for relay" }), "utf8").toString("base64"),
        });
      }
      sendRes({
        type: "tunnel.res",
        requestId: frame.requestId,
        status: resp.status,
        headers: resp.headers,
        ...(resp.body.byteLength ? { bodyBase64: resp.body.toString("base64") } : {}),
      });
    } catch (err) {
      const status = err instanceof KuloHttpError ? err.status : 500;
      const msg = this.#o.redact(err instanceof Error ? err.message : "Bridge dispatch failed");
      sendRes({
        type: "tunnel.res",
        requestId: frame.requestId,
        status,
        headers: { "content-type": "application/json; charset=utf-8" },
        bodyBase64: Buffer.from(JSON.stringify({ error: msg }), "utf8").toString("base64"),
      });
    }
  }
}
