import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import {
  CloudP2pPairingTokenSchema,
  KULO_OFFICIAL_P2P_SIGNAL_ORIGIN,
  type CloudP2pPolicy,
  type CloudP2pView,
  type MobileCloudP2pGrantRequest,
  type MobileCloudP2pGrantResponse,
  type MobileCloudP2pVoucherResponse,
  type MobileP2pPairing,
} from "@kulo/protocol";
import {
  CloudP2pStore,
  CloudP2pStoreError,
  type CloudP2pStoreOptions,
} from "./cloud-p2p-store.js";
import type { MobileConnector, MobileConnectorCloudP2pConfig, MobileConnectorP2pStatus } from "./mobile-connector.js";

export type CloudP2pUpdatedBroadcast = {
  enabled: boolean;
  signalOrigin?: string;
  hubGrantReady: boolean;
  roomId?: string;
  roomEpoch?: number;
  updatedAt?: number;
};

export type CloudP2pSignalFetch = (input: Request) => Promise<Response>;

export interface CloudP2pCoordinatorOptions extends CloudP2pStoreOptions {
  hubId: string;
  mobileConnector?: Pick<MobileConnector, "configureCloudP2P" | "activeStatus" | "status">;
  ensureMobileConnector?: () => Promise<unknown> | void;
  getClusterEpoch?: () => number;
  getProxyUrl?: () => string | undefined;
  isStandby?: () => boolean;
  isHandoverBarrierActive?: () => boolean;
  broadcastCloudP2pUpdated?: (event: CloudP2pUpdatedBroadcast) => void;
  signalFetch?: CloudP2pSignalFetch;
  ioTimeoutMs?: number;
}

interface ActivePairingSession {
  invitationId?: string;
  sessionId: string;
  hubPairingToken: string;
  joinSecret: string;
  expiresAt: number;
  signalOrigin: string;
}

const MAX_RESPONSE_BYTES = 32 * 1024;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{22}$/;

function socketAddress(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return { host, port: Number(url.port || (url.protocol === "https:" ? 443 : 80)), servername: net.isIP(host) ? "" : host };
}

function connectProxyTunnel(proxy: URL, target: URL, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const authority = `${target.hostname}:${socketAddress(target).port}`;
    const headers: Record<string, string> = { host: authority };
    if (proxy.username || proxy.password) {
      const creds = decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password);
      headers["proxy-authorization"] = "Basic " + Buffer.from(creds).toString("base64");
    }
    const client = proxy.protocol === "https:" ? https : http;
    const req = client.request({
      ...socketAddress(proxy), method: "CONNECT", path: authority, headers, agent: false,
      rejectUnauthorized: true, timeout: timeoutMs,
    });
    req.once("error", reject);
    req.once("timeout", () => { req.destroy(); reject(new Error("proxy_timeout")); });
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy_connect_${res.statusCode ?? 0}`));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}

async function sendSignalHttp(
  url: URL,
  init: { method: "POST" | "DELETE"; headers?: Record<string, string>; body?: string },
  options: { proxyUrl?: string; signalFetch?: CloudP2pSignalFetch; timeoutMs: number },
): Promise<{ status: number; json?: Record<string, unknown> }> {
  if (options.signalFetch) {
    const req = new Request(url.href, {
      method: init.method,
      headers: {
        accept: "application/json",
        ...(init.body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
        ...init.headers,
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const response = await options.signalFetch(req);
    const text = await response.text();
    let parsed: Record<string, unknown> | undefined;
    try { parsed = text ? JSON.parse(text) as Record<string, unknown> : undefined; } catch { /* non-json */ }
    return { status: response.status, json: parsed };
  }

  let proxy: URL | undefined;
  try {
    proxy = options.proxyUrl ? new URL(options.proxyUrl) : resolveHttpProxyUrlForTarget(url);
  } catch {
    throw new CloudP2pStoreError(502, "cloud_p2p_signal_proxy_invalid", "Invalid signaling proxy URL.");
  }
  if (!proxy) {
    const response = await fetch(url.href, {
      method: init.method,
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: {
        accept: "application/json",
        ...(init.body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
        ...init.headers,
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | undefined;
    try { parsed = text ? JSON.parse(text) as Record<string, unknown> : undefined; } catch { /* non-json */ }
    return { status: response.status, json: parsed };
  }

  const tunnel = await connectProxyTunnel(proxy, url, options.timeoutMs);
  const secure = url.protocol === "https:";
  const bodyBuf = init.body !== undefined ? Buffer.from(init.body, "utf8") : undefined;
  return new Promise((resolve, reject) => {
    const address = socketAddress(url);
    const socket = secure
      ? tls.connect({ ...address, socket: tunnel, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] })
      : tunnel;
    const req = (secure ? https : http).request(url, {
      method: init.method,
      createConnection: () => socket,
      timeout: options.timeoutMs,
      headers: {
        host: url.host,
        accept: "application/json",
        ...(bodyBuf ? { "content-type": "application/json; charset=utf-8", "content-length": bodyBuf.length } : {}),
        ...init.headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) { req.destroy(new Error("signal_response_too_large")); return; }
        chunks.push(chunk);
      });
      res.once("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: Record<string, unknown> | undefined;
        try { parsed = text ? JSON.parse(text) as Record<string, unknown> : undefined; } catch { /* non-json */ }
        resolve({ status: res.statusCode ?? 0, json: parsed });
      });
      res.once("error", reject);
    });
    req.once("error", reject);
    req.once("timeout", () => { req.destroy(new Error("signal_timeout")); });
    req.end(bodyBuf);
  });
}

export class CloudP2pCoordinator {
  readonly store: CloudP2pStore;
  readonly #options: CloudP2pCoordinatorOptions;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #pairingById = new Map<string, ActivePairingSession>();
  #latestPairing?: ActivePairingSession;
  #closed = false;

  constructor(options: CloudP2pCoordinatorOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.ioTimeoutMs ?? 10_000;
    this.store = new CloudP2pStore(options);
    void this.store.ready.then(() => this.syncConnector()).catch(() => undefined);
  }

  get ready(): Promise<void> { return this.store.ready; }
  get enabled(): boolean { return this.store.enabled; }
  get signalOrigin(): string { return this.store.signalOrigin; }

  getPolicy(): CloudP2pPolicy { return this.store.getPolicy(); }

  getView(canManageCloudP2p: boolean): CloudP2pView {
    const status: MobileConnectorP2pStatus | undefined = this.#options.mobileConnector?.activeStatus?.p2p;
    return this.store.getView(canManageCloudP2p, status
      ? { state: status.state, staleClusterEpoch: status.staleClusterEpoch } : undefined);
  }

  #broadcastUpdated(): void {
    const policy = this.store.getPolicy();
    this.#options.broadcastCloudP2pUpdated?.({
      enabled: policy.enabled,
      ...(policy.signalOrigin ? { signalOrigin: policy.signalOrigin } : {}),
      hubGrantReady: policy.hubGrantReady,
      ...(policy.roomId ? { roomId: policy.roomId } : {}),
      ...(policy.roomEpoch !== undefined ? { roomEpoch: policy.roomEpoch } : {}),
      updatedAt: this.store.getConfig().updatedAt ?? this.#now(),
    });
  }

  #activePairingSession(): ActivePairingSession | undefined {
    const now = this.#now();
    for (const [id, session] of this.#pairingById) {
      if (session.expiresAt <= now) this.#pairingById.delete(id);
    }
    if (this.#latestPairing && this.#latestPairing.expiresAt <= now) this.#latestPairing = undefined;
    if (this.#latestPairing) return this.#latestPairing;
    let newest: ActivePairingSession | undefined;
    for (const session of this.#pairingById.values()) {
      if (!newest || session.expiresAt > newest.expiresAt) newest = session;
    }
    this.#latestPairing = newest;
    return newest;
  }

  buildDesiredConnectorConfig(): MobileConnectorCloudP2pConfig {
    const signalOrigin = this.store.signalOrigin;
    if (this.#closed || !this.store.enabled || this.#options.isStandby?.() || this.#options.isHandoverBarrierActive?.()) {
      return { enabled: false, signalOrigin };
    }
    const creds = this.store.getConnectorCredentials();
    const pairing = this.#activePairingSession();
    const clusterEpoch = Math.max(0, this.#options.getClusterEpoch?.() ?? 0);
    return {
      enabled: true,
      signalOrigin,
      ...(creds ? {
        roomId: creds.roomId,
        roomPrivateKey: creds.roomPrivateKeyPem,
        ...(creds.hubSignalToken ? { hubSignalToken: creds.hubSignalToken } : {}),
      } : {}),
      clusterEpoch,
      ...(pairing ? {
        pairingSession: {
          sessionId: pairing.sessionId,
          hubPairingToken: pairing.hubPairingToken,
          expiresAt: pairing.expiresAt,
        },
      } : {}),
    };
  }

  async syncConnector(): Promise<void> {
    if (!this.#options.mobileConnector) return;
    const config = this.buildDesiredConnectorConfig();
    try {
      await this.#options.mobileConnector.configureCloudP2P(config);
    } catch {
      // Connector may not be started yet or may be restarting; desired config is cached for replay.
    }
  }

  async setEnabled(enabled: boolean): Promise<CloudP2pView> {
    await this.store.ready;
    await this.store.setEnabled(enabled);
    if (!enabled) {
      await this.#cancelAllPairingSessions();
    } else if (!this.#options.isStandby?.()) {
      void this.#options.ensureMobileConnector?.();
    }
    await this.syncConnector();
    this.#broadcastUpdated();
    return this.getView(true);
  }

  async createPairingSession(input: { hubId?: string; spkiSHA256: string }): Promise<{
    pairing: MobileP2pPairing;
    bindInvitation(invitationId: string): void;
    cancel(): Promise<void>;
  }> {
    await this.store.ready;
    if (!this.store.enabled || this.#options.isStandby?.()) {
      throw new CloudP2pStoreError(409, "cloud_p2p_disabled", "P2P direct access is disabled.");
    }
    const joinSecret = randomBytes(16).toString("base64url");
    this.#options.connectionManager.rememberSecrets([joinSecret]);
    const joinSecretHash = createHash("sha256").update(joinSecret, "utf8").digest("hex");
    const url = new URL("/v1/pairing/session", this.store.signalOrigin);
    let reply: { status: number; json?: Record<string, unknown> };
    try {
      reply = await sendSignalHttp(url, {
        method: "POST",
        body: JSON.stringify({
          hubId: input.hubId ?? this.#options.hubId,
          spkiSHA256: input.spkiSHA256,
          joinSecretHash,
        }),
      }, { proxyUrl: this.#options.getProxyUrl?.(), signalFetch: this.#options.signalFetch, timeoutMs: this.#timeoutMs });
    } catch {
      throw new CloudP2pStoreError(503, "cloud_p2p_signal_unreachable", "Could not reach the P2P signaling service.");
    }
    const body = reply.json;
    const sessionId = typeof body?.sessionId === "string" ? body.sessionId : undefined;
    const hubPairingToken = typeof body?.hubPairingToken === "string" ? body.hubPairingToken : undefined;
    const expiresAt = typeof body?.expiresAt === "number" ? body.expiresAt : undefined;
    if (reply.status !== 200 || !sessionId || !SESSION_ID_RE.test(sessionId) ||
        !hubPairingToken || !CloudP2pPairingTokenSchema.safeParse(hubPairingToken).success ||
        expiresAt === undefined || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
      throw new CloudP2pStoreError(502, "cloud_p2p_pairing_session_failed", "Failed to create P2P pairing session.");
    }
    this.#options.connectionManager.rememberSecrets([hubPairingToken]);
    const session: ActivePairingSession = {
      sessionId,
      hubPairingToken,
      joinSecret,
      expiresAt,
      signalOrigin: this.store.signalOrigin,
    };
    this.#latestPairing = session;
    await this.syncConnector();
    const customOrigin = this.store.signalOrigin !== KULO_OFFICIAL_P2P_SIGNAL_ORIGIN && this.store.signalOrigin.startsWith("https://")
      ? this.store.signalOrigin : undefined;
    const pairing: MobileP2pPairing = {
      sessionId,
      joinSecret,
      expiresAt,
      ...(customOrigin ? { signalOrigin: customOrigin } : {}),
    };
    return {
      pairing,
      bindInvitation: (invitationId: string) => {
        session.invitationId = invitationId;
        this.#pairingById.set(invitationId, session);
      },
      cancel: async () => {
        if (session.invitationId) this.#pairingById.delete(session.invitationId);
        if (this.#latestPairing === session) this.#latestPairing = undefined;
        await this.#deleteRemotePairingSession(session);
        await this.syncConnector();
      },
    };
  }

  async #deleteRemotePairingSession(session: ActivePairingSession): Promise<void> {
    try {
      await sendSignalHttp(new URL("/v1/pairing/session", session.signalOrigin), {
        method: "DELETE",
        headers: { authorization: `Bearer ${session.hubPairingToken}` },
      }, { proxyUrl: this.#options.getProxyUrl?.(), signalFetch: this.#options.signalFetch, timeoutMs: this.#timeoutMs });
    } catch {
      // Best-effort cancellation; remote pairing rooms self-expire via DO alarm.
    }
  }

  async #cancelAllPairingSessions(): Promise<void> {
    const sessions = new Set<ActivePairingSession>(this.#pairingById.values());
    if (this.#latestPairing) sessions.add(this.#latestPairing);
    this.#pairingById.clear();
    this.#latestPairing = undefined;
    await Promise.all([...sessions].map(session => this.#deleteRemotePairingSession(session)));
  }

  async cancelPairingSession(invitationId: string): Promise<void> {
    const session = this.#pairingById.get(invitationId);
    if (!session) return;
    this.#pairingById.delete(invitationId);
    if (this.#latestPairing === session) this.#latestPairing = undefined;
    await this.#deleteRemotePairingSession(session);
    await this.syncConnector();
  }

  async issueVoucher(deviceId: string, spkiSHA256?: string): Promise<MobileCloudP2pVoucherResponse> {
    await this.store.ready;
    if (!this.store.enabled) {
      throw new CloudP2pStoreError(409, "cloud_p2p_disabled", "P2P direct access is disabled.");
    }
    let pin = spkiSHA256;
    if (!pin && this.#options.mobileConnector) {
      const status = this.#options.mobileConnector.activeStatus ?? await this.#options.mobileConnector.status();
      pin = status.spkiSHA256;
    }
    if (!pin || !/^[a-f0-9]{64}$/.test(pin)) {
      throw new CloudP2pStoreError(503, "connector_invalid_status", "Hub TLS identity is unavailable.");
    }
    return this.store.issueGrantVoucher({ hubId: this.#options.hubId, deviceId, spkiSHA256: pin });
  }

  async saveMobileGrant(deviceId: string, body: MobileCloudP2pGrantRequest): Promise<MobileCloudP2pGrantResponse> {
    await this.store.ready;
    if (!this.store.enabled) {
      throw new CloudP2pStoreError(409, "cloud_p2p_disabled", "P2P direct access is disabled.");
    }
    const saved = await this.store.saveDeviceGrant(deviceId, body);
    await this.syncConnector();
    this.#broadcastUpdated();
    return { ok: true, ...saved };
  }

  async onDeviceRemoved(deviceId: string): Promise<void> {
    await this.store.ready;
    const { removed, revokeRequest } = await this.store.revokeDeviceGrant(deviceId);
    if (!removed) return;
    if (revokeRequest) {
      try {
        await sendSignalHttp(new URL("/v1/signal/revoke", this.store.signalOrigin), {
          method: "POST",
          body: JSON.stringify(revokeRequest),
        }, { proxyUrl: this.#options.getProxyUrl?.(), signalFetch: this.#options.signalFetch, timeoutMs: this.#timeoutMs });
      } catch {
        // Best-effort remote revoke; local grant removal and roomEpoch bump are already persisted.
      }
    }
    await this.syncConnector();
    this.#broadcastUpdated();
  }

  async reloadFromDisk(): Promise<void> {
    await this.store.reloadFromDisk();
    if (this.store.enabled && !this.#options.isStandby?.()) {
      void this.#options.ensureMobileConnector?.();
    }
    await this.syncConnector();
  }

  close(): void {
    this.#closed = true;
    this.#pairingById.clear();
    this.#latestPairing = undefined;
  }
}
