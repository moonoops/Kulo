import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import path from "node:path";
import { Dispatcher1Wrapper, ProxyAgent } from "undici";
import * as P from "@kulo/protocol";
import type { ConnectionSecretFields, LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError } from "./connection-vault-errors.js";
import { KuloHttpError, isKuloHttpError } from "./core/errors.js";
import { hubFetch, readBoundedResponseText } from "./core/http-client.js";
import { SerialQueue, cloneJson, readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import type { MobileConnector, MobileConnectorCloudP2pConfig } from "./mobile-connector.js";
import { isLoopbackHost } from "./net-policy.js";

export const CLOUD_P2P_CONFIG_FILE = "kulo-cloud-p2p.json";
export const CLOUD_P2P_VAULT_REF = "cloud-p2p:room";

export class CloudP2pStoreError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "CloudP2pStoreError"; }
}
type Vault = Pick<LocalConnectionVault, "get" | "set" | "delete" | "ready"> & { storedRefs?(): Promise<string[]> };
export interface CloudP2pStoreOptions {
  stateDir: string; connectionManager: { readonly localVault?: Vault; rememberSecrets(v: readonly string[]): void };
  onPersist?: (info: { vaultChanged: boolean }) => void;
  signalOrigin?: string; allowInsecureSignalOriginForTest?: boolean; env?: NodeJS.ProcessEnv; now?: () => number;
}
export interface CloudP2pRoomSecrets { roomPrivateKeyPem: string; privateKey: KeyObject; roomPublicKey: string; roomId: string; hubSignalToken?: string }
export interface SignedHubRevokeRequest {
  hubSignalToken: string; roomId: string; roomPublicKey: string;
  target?: { deviceHash: string; grantGeneration: number; expiresAt?: number };
  bumpRoomEpoch?: boolean; minRoomEpoch?: number; ts: number; nonce: string; signature: string;
}
export type CloudP2pUpdatedBroadcast = { enabled: boolean; signalOrigin?: string; hubGrantReady: boolean; roomId?: string; roomEpoch?: number; updatedAt?: number };
export type CloudP2pSignalFetch = (input: Request) => Promise<Response>;
export interface CloudP2pCoordinatorOptions extends CloudP2pStoreOptions {
  hubId: string; mobileConnector?: Pick<MobileConnector, "configureCloudP2P" | "activeStatus" | "status">;
  ensureMobileConnector?: () => Promise<unknown> | void; getClusterEpoch?: () => number; getProxyUrl?: () => string | undefined;
  isStandby?: () => boolean; isHandoverBarrierActive?: () => boolean;
  broadcastCloudP2pUpdated?: (e: CloudP2pUpdatedBroadcast) => void; signalFetch?: CloudP2pSignalFetch; ioTimeoutMs?: number;
}
interface Pairing { invitationId?: string; sessionId: string; hubPairingToken: string; joinSecret: string; expiresAt: number; signalOrigin: string }

const OFFICIAL = P.KULO_OFFICIAL_P2P_SIGNAL_ORIGIN;
const VAULT_CODES = ["connection_vault_locked", "connection_vault_key_missing", "connection_vault_corrupt", "connection_vault_io", "connection_vault_invalid_input", "connection_vault_busy"] as const;
const SESSION_RE = /^[A-Za-z0-9_-]{22}$/;
const ROOM_MISMATCH_CODE = "cloud_p2p_room_mismatch";
const ROOM_MISMATCH_MSG = "Grant room does not match this Hub.";
const PROXY_CODE = "cloud_p2p_signal_proxy_invalid";
const PROXY_MSG = "Invalid signaling proxy URL.";
function fail(status: number, code: string, msg: string): never { throw new CloudP2pStoreError(status, code, msg); }
const signB64 = (msg: string | Uint8Array, key: KeyObject) => sign(null, Buffer.from(msg), key).toString("base64url");
const nonce18 = () => randomBytes(18).toString("base64url");

function validOrigin(raw: string, insecure: boolean) {
  if (P.CloudP2pSignalOriginSchema.safeParse(raw).success) return true;
  if (!insecure || process.env.NODE_ENV === "production" || !URL.canParse(raw)) return false;
  const u = new URL(raw);
  return u.protocol === "http:" && u.origin === raw && u.port !== "0" && isLoopbackHost(u.hostname);
}

export function resolveCloudP2pSignalOrigin(o?: { signalOrigin?: string; allowInsecureSignalOriginForTest?: boolean; env?: NodeJS.ProcessEnv }): string {
  const ins = o?.allowInsecureSignalOriginForTest === true;
  if (o?.signalOrigin !== undefined) return validOrigin(o.signalOrigin, ins) ? o.signalOrigin : fail(400, "invalid_cloud_p2p_signal_origin", "Expected a canonical HTTPS signaling origin.");
  const envO = (o?.env ?? process.env).KULO_P2P_SIGNAL_ORIGIN?.trim();
  return envO && validOrigin(envO, ins) ? envO : OFFICIAL;
}

function vaultErr(e?: unknown) {
  const code = e instanceof ConnectionVaultError ? e.code : VAULT_CODES.find((c) => e === c || e === new ConnectionVaultError(c).message) ?? "connection_vault_unavailable";
  return new CloudP2pStoreError(503, code, new ConnectionVaultError(code).message);
}

function deriveRoomId(key: KeyObject) {
  const der = createPublicKey(key).export({ format: "der", type: "spki" }), raw = der.subarray(der.length - 32);
  if (raw.length !== 32) fail(500, "cloud_p2p_key_invalid", "Invalid Ed25519 room key.");
  return { roomPublicKey: raw.toString("base64url"), roomId: createHash("sha256").update(raw).digest("base64url") };
}

function parseRoomSecrets(f?: ConnectionSecretFields): CloudP2pRoomSecrets | undefined {
  if (!f?.roomPrivateKeyPem) return;
  try {
    const privateKey = createPrivateKey(f.roomPrivateKeyPem);
    if (privateKey.asymmetricKeyType !== "ed25519") return;
    return compact({ roomPrivateKeyPem: f.roomPrivateKeyPem, privateKey, ...deriveRoomId(privateKey), hubSignalToken: f.hubSignalToken?.trim() || undefined });
  } catch { return; }
}

function readConfig(file: string): P.CloudP2pConfig | undefined {
  try { const raw = readJsonFile(file, { noFollow: true }); return raw === undefined ? undefined : P.CloudP2pConfigSchema.parse(raw); }
  catch { fail(500, "cloud_p2p_state_invalid", "The stored P2P configuration could not be verified."); }
}

export class CloudP2pStore {
  readonly ready: Promise<void>;
  readonly #o: CloudP2pStoreOptions;
  readonly #file: string;
  readonly #origin: string;
  readonly #now: () => number;
  readonly #q = new SerialQueue();
  #c: P.CloudP2pConfig = cloneJson(P.DEFAULT_CLOUD_P2P_CONFIG);
  #s?: CloudP2pRoomSecrets;
  #vOk = false; #vErr?: string;

  constructor(opts: CloudP2pStoreOptions) {
    this.#o = opts; this.#file = path.join(opts.stateDir, CLOUD_P2P_CONFIG_FILE);
    this.#origin = resolveCloudP2pSignalOrigin(opts); this.#now = opts.now ?? Date.now;
    this.ready = this.reloadFromDisk();
  }

  get signalOrigin() { return this.#origin; }
  get enabled() { return this.#c.enabled; }
  get roomId() { return this.#c.roomId ?? this.#s?.roomId; }
  get roomPublicKey() { return this.#c.roomPublicKey ?? this.#s?.roomPublicKey; }
  get roomEpoch() { return this.#c.roomEpoch; }
  get vaultAvailable() { return this.#vOk; }
  get vaultError() { return this.#vErr; }
  get hubGrantReady() { return this.#vOk && !!this.#s?.hubSignalToken && !!this.roomId; }
  getConfig(): P.CloudP2pConfig { return cloneJson(this.#c); }
  #https(fb?: string) { return this.#origin.startsWith("https://") ? this.#origin : fb; }

  getPolicy(): P.CloudP2pPolicy {
    return !this.#c.enabled ? { enabled: false, hubGrantReady: false }
      : compact({ enabled: true as const, signalOrigin: this.#https(), hubGrantReady: this.hubGrantReady, roomId: this.roomId, roomPublicKey: this.roomPublicKey, roomEpoch: this.#c.roomEpoch });
  }

  getView(canManageCloudP2p: boolean, conn?: { state?: string; staleClusterEpoch?: boolean }): P.CloudP2pView {
    const c = this.#c;
    return compact({
      enabled: c.enabled, signalOrigin: this.#https(OFFICIAL)!, canManageCloudP2p,
      hubGrantReady: this.hubGrantReady, vaultAvailable: this.#vOk, vaultError: this.#vErr,
      roomId: this.roomId, roomPublicKey: this.roomPublicKey, roomEpoch: c.roomEpoch,
      pairedGrantCount: Object.keys(c.devices).length, connectorState: conn?.state, staleClusterEpoch: conn?.staleClusterEpoch, updatedAt: c.updatedAt,
    });
  }

  getConnectorCredentials() {
    const s = this.#s;
    return this.#vOk && s ? compact({ roomId: s.roomId, roomPrivateKeyPem: s.roomPrivateKeyPem, hubSignalToken: s.hubSignalToken }) : undefined;
  }

  #remember(s?: CloudP2pRoomSecrets) { if (s) this.#o.connectionManager.rememberSecrets(s.hubSignalToken ? [s.roomPrivateKeyPem, s.hubSignalToken] : [s.roomPrivateKeyPem]); }
  #markDown(e?: unknown) { const f = vaultErr(e); this.#vOk = false; this.#vErr = f.code; this.#s = undefined; return f; }
  async #withVault<T>(op: (v: Vault) => Promise<T>): Promise<T> {
    const v = this.#o.connectionManager.localVault;
    if (!v) throw this.#markDown();
    try { return await op(v); } catch (e) { if (e instanceof ConnectionVaultError) throw this.#markDown(e); throw e; }
  }
  async #loadSecrets(v: Vault) { this.#s = parseRoomSecrets(await v.get(CLOUD_P2P_VAULT_REF)); this.#remember(this.#s); this.#vOk = true; this.#vErr = undefined; }

  reloadFromDisk(): Promise<void> {
    return this.#q.run(async () => {
      this.#s = undefined; this.#vOk = false;
      this.#c = readConfig(this.#file) ?? cloneJson(P.DEFAULT_CLOUD_P2P_CONFIG);
      const v = this.#o.connectionManager.localVault;
      try {
        const st = await v?.ready();
        if (!v || !st?.available) { this.#markDown(st?.error); return; }
        await this.#loadSecrets(v);
      } catch (e) {
        if (!(e instanceof ConnectionVaultError)) throw e;
        const f = this.#markDown(e);
        if (!["connection_vault_locked", "connection_vault_unavailable", "connection_vault_key_missing"].includes(e.code)) throw f;
      }
    });
  }

  #ts() { return Math.max(this.#now(), (this.#c.updatedAt ?? -1) + 1); }
  #commit(next: P.CloudP2pConfig, vaultChanged = false) {
    const valid = P.CloudP2pConfigSchema.parse(next);
    writeJsonFileAtomic(this.#file, valid, { mode: 0o600 });
    this.#c = valid; this.#o.onPersist?.({ vaultChanged });
    return this.getConfig();
  }

  async #ensureKey(v: Vault) {
    if (!this.#vOk) await this.#loadSecrets(v);
    if (this.#s) {
      if (this.#c.roomId !== this.#s.roomId || this.#c.roomPublicKey !== this.#s.roomPublicKey) {
        this.#commit({ ...this.#c, roomId: this.#s.roomId, roomPublicKey: this.#s.roomPublicKey, updatedAt: this.#ts() });
      }
      return { secrets: this.#s, created: false };
    }
    const { privateKey } = generateKeyPairSync("ed25519"), roomPrivateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const created: CloudP2pRoomSecrets = { roomPrivateKeyPem, privateKey, ...deriveRoomId(privateKey) };
    this.#remember(created); await v.set(CLOUD_P2P_VAULT_REF, { roomPrivateKeyPem });
    this.#s = created;
    this.#commit({ ...this.#c, roomId: created.roomId, roomPublicKey: created.roomPublicKey, updatedAt: this.#ts() }, true);
    return { secrets: created, created: true };
  }

  ensureRoomKeyPair() {
    return this.#q.run(() => this.#withVault(async (v) => { const { secrets: s } = await this.#ensureKey(v); return { roomId: s.roomId, roomPublicKey: s.roomPublicKey, roomEpoch: this.#c.roomEpoch }; }));
  }

  setEnabled(enabled: boolean): Promise<P.CloudP2pConfig> {
    return this.#q.run(async () => {
      if (typeof enabled !== "boolean") fail(400, "invalid_cloud_p2p_config", "Expected a boolean P2P setting.");
      const disk = readConfig(this.#file);
      this.#c = disk ?? cloneJson(P.DEFAULT_CLOUD_P2P_CONFIG);
      let vaultChanged = false;
      const v = this.#o.connectionManager.localVault;
      if (enabled && v) {
        try { if ((await v.ready()).available) vaultChanged = (await this.#withVault((x) => this.#ensureKey(x))).created; }
        catch (e) { if (!(e instanceof CloudP2pStoreError && e.status === 503)) throw e; }
      }
      return disk && this.#c.enabled === enabled && !vaultChanged ? this.getConfig() : this.#commit({ ...this.#c, enabled, updatedAt: this.#ts() }, vaultChanged);
    });
  }

  issueGrantVoucher(i: { hubId: string; deviceId: string; spkiSHA256: string; ttlMs?: number }): Promise<P.MobileCloudP2pVoucherResponse> {
    return this.#q.run(() => this.#withVault(async (v) => {
      const { secrets: s } = await this.#ensureKey(v), roomEpoch = this.#c.roomEpoch;
      const voucherExp = this.#now() + Math.max(1_000, Math.min(i.ttlMs ?? P.CLOUD_P2P_VOUCHER_TTL_MS, P.CLOUD_P2P_MAX_VOUCHER_TTL_MS));
      const msg = P.buildCloudP2pGrantVoucherMessage({ roomId: s.roomId, hubId: i.hubId, deviceId: i.deviceId, spkiSHA256: i.spkiSHA256, roomEpoch, voucherExp });
      return { signalOrigin: this.#https(OFFICIAL)!, roomId: s.roomId, roomPublicKey: s.roomPublicKey, hubId: i.hubId, deviceId: i.deviceId, spkiSHA256: i.spkiSHA256, roomEpoch, voucherExp, hubGrantVoucher: signB64(msg, s.privateKey) };
    }));
  }

  saveDeviceGrant(deviceId: string, raw: P.MobileCloudP2pGrantRequest) {
    const parsed = P.MobileCloudP2pGrantRequestSchema.safeParse(raw);
    if (!parsed.success) fail(400, "invalid_cloud_p2p_grant", "Invalid P2P grant payload.");
    const i = parsed.data;
    if (i.hubSignalToken) this.#o.connectionManager.rememberSecrets([i.hubSignalToken]);
    return this.#q.run(async () => {
      const rid = this.roomId, c = this.#c;
      if (!rid || i.roomId !== rid) fail(409, ROOM_MISMATCH_CODE, ROOM_MISMATCH_MSG);
      if (i.roomEpoch < c.roomEpoch) fail(409, "stale_cloud_p2p_room_epoch", "Grant room epoch is outdated.");
      const ex = c.devices[deviceId];
      if (ex && i.roomEpoch === c.roomEpoch && i.grantGeneration < ex.grantGeneration) fail(409, "stale_cloud_p2p_grant", "A newer grant generation already exists.");
      let vaultChanged = false;
      if (i.hubSignalToken) {
        await this.#withVault(async (v) => {
          const { secrets: s } = await this.#ensureKey(v);
          if (s.roomId !== i.roomId) fail(409, ROOM_MISMATCH_CODE, ROOM_MISMATCH_MSG);
          if (s.hubSignalToken !== i.hubSignalToken) {
            await v.set(CLOUD_P2P_VAULT_REF, { roomPrivateKeyPem: s.roomPrivateKeyPem, hubSignalToken: i.hubSignalToken! });
            this.#remember((this.#s = { ...s, hubSignalToken: i.hubSignalToken }));
            vaultChanged = true;
          }
        });
      }
      this.#commit(compact({
        ...this.#c, roomId: rid, roomPublicKey: this.roomPublicKey, roomEpoch: Math.max(this.#c.roomEpoch, i.roomEpoch),
        devices: { ...this.#c.devices, [deviceId]: { deviceHash: i.deviceHash, grantGeneration: i.grantGeneration, expiresAt: i.expiresAt } },
        updatedAt: this.#ts(),
      }), vaultChanged);
      return { roomId: rid, roomEpoch: this.#c.roomEpoch, hubGrantReady: this.hubGrantReady };
    });
  }

  revokeDeviceGrant(deviceId: string, o: { bumpRoomEpoch?: boolean } = {}): Promise<{ removed?: P.CloudP2pDeviceGrantRecord; roomEpoch: number; revokeRequest?: SignedHubRevokeRequest }> {
    return this.#q.run(async () => {
      const removed = this.#c.devices[deviceId];
      if (!removed) return { roomEpoch: this.#c.roomEpoch };
      const bump = o.bumpRoomEpoch === true, nextEpoch = bump ? this.#c.roomEpoch + 1 : this.#c.roomEpoch, s = this.#s;
      let revokeRequest: SignedHubRevokeRequest | undefined;
      if (this.#vOk && s?.hubSignalToken) {
        const ts = this.#now(), nonce = nonce18(), bf = bump ? { bumpRoomEpoch: true, minRoomEpoch: nextEpoch } : {};
        const msg = P.buildCloudP2pHubRevokeProofMessage({ roomId: s.roomId, targetDeviceHash: removed.deviceHash, targetGrantGeneration: removed.grantGeneration, ...bf, ts, nonce });
        revokeRequest = { hubSignalToken: s.hubSignalToken, roomId: s.roomId, roomPublicKey: s.roomPublicKey, target: { ...removed }, ...bf, ts, nonce, signature: signB64(msg, s.privateKey) };
      }
      const devices = { ...this.#c.devices }; delete devices[deviceId];
      this.#commit({ ...this.#c, roomEpoch: nextEpoch, devices, updatedAt: this.#ts() });
      return { removed: { ...removed }, roomEpoch: nextEpoch, revokeRequest };
    });
  }

  signHubWsProof(clusterEpoch: number): string | undefined {
    const s = this.#s;
    if (!this.#vOk || !s) return;
    const ts = this.#now(), nonce = nonce18();
    return `${ts}.${nonce}.${signB64(P.buildCloudP2pHubWsProofMessage({ roomId: s.roomId, clusterEpoch, ts, nonce }), s.privateKey)}`;
  }
}

async function signalHttp(
  url: URL, init: { method: "POST" | "DELETE"; headers?: Record<string, string>; body?: string },
  o: { proxyUrl?: string; signalFetch?: CloudP2pSignalFetch; timeoutMs: number },
): Promise<{ status: number; json?: Record<string, unknown> }> {
  const headers: Record<string, string> = { accept: "application/json", ...(init.body !== undefined && { "content-type": "application/json; charset=utf-8" }), ...init.headers };
  let res: Response;
  if (o.signalFetch) res = await o.signalFetch(new Request(url.href, { method: init.method, headers, ...(init.body !== undefined && { body: init.body }) }));
  else if (o.proxyUrl) {
    let proxy: URL;
    try { proxy = new URL(o.proxyUrl); } catch { fail(502, PROXY_CODE, PROXY_MSG); }
    res = await fetch(url.href, { method: init.method, headers, redirect: "error", signal: AbortSignal.timeout(o.timeoutMs), ...(init.body !== undefined && { body: init.body }), dispatcher: new Dispatcher1Wrapper(new ProxyAgent({ uri: proxy.href, proxyTunnel: true })) } as unknown as RequestInit);
  } else {
    try { res = await hubFetch(url, { method: init.method, headers, body: init.body, timeoutMs: o.timeoutMs, redirect: "error", policy: { allowHttp: url.protocol === "http:", allowPrivateNetwork: true, dnsCheck: false } }); }
    catch (e) { if (isKuloHttpError(e) && e.code === "http_proxy_invalid") fail(502, PROXY_CODE, PROXY_MSG); throw e; }
  }
  const text = await readBoundedResponseText(res, 32 * 1024);
  let json: Record<string, unknown> | undefined;
  try { json = text ? (JSON.parse(text) as Record<string, unknown>) : undefined; } catch { /* non-json */ }
  return { status: res.status, json };
}

export class CloudP2pCoordinator {
  readonly store: CloudP2pStore;
  readonly #o: CloudP2pCoordinatorOptions;
  readonly #now: () => number;
  readonly #tmo: number;
  readonly #p = new Map<string, Pairing>();
  #latest?: Pairing;
  #closed = false;

  constructor(opts: CloudP2pCoordinatorOptions) {
    this.#o = opts; this.#now = opts.now ?? Date.now; this.#tmo = opts.ioTimeoutMs ?? 10_000;
    this.store = new CloudP2pStore(opts);
    void this.store.ready.then(() => this.syncConnector()).catch(() => undefined);
  }

  get ready() { return this.store.ready; }
  get enabled() { return this.store.enabled; }
  get signalOrigin() { return this.store.signalOrigin; }
  hasActiveTransportNeed(): boolean {
    return this.store.enabled && (this.store.hubGrantReady || Boolean(this.#activePairing()));
  }
  getPolicy(): P.CloudP2pPolicy { return this.store.getPolicy(); }
  getView(canManage: boolean): P.CloudP2pView {
    const s = this.#o.mobileConnector?.activeStatus?.p2p;
    return this.store.getView(canManage, s && { state: s.state, staleClusterEpoch: s.staleClusterEpoch });
  }

  #broadcast() {
    const p = this.store.getPolicy();
    this.#o.broadcastCloudP2pUpdated?.(compact({ enabled: p.enabled, signalOrigin: p.signalOrigin, hubGrantReady: p.hubGrantReady, roomId: p.roomId, roomEpoch: p.roomEpoch, updatedAt: this.store.getConfig().updatedAt ?? this.#now() }));
  }

  #activePairing() {
    const now = this.#now();
    for (const [id, s] of this.#p) if (s.expiresAt <= now) this.#p.delete(id);
    if (this.#latest && this.#latest.expiresAt <= now) this.#latest = undefined;
    if (this.#latest) return this.#latest;
    let best: Pairing | undefined;
    for (const s of this.#p.values()) if (!best || s.expiresAt > best.expiresAt) best = s;
    return (this.#latest = best);
  }

  buildDesiredConnectorConfig(): MobileConnectorCloudP2pConfig {
    const st = this.store, signalOrigin = st.signalOrigin;
    if (this.#closed || !st.enabled || this.#o.isStandby?.() || this.#o.isHandoverBarrierActive?.()) return { enabled: false, signalOrigin };
    const creds = st.getConnectorCredentials(), p = this.#activePairing();
    return compact({
      enabled: true as const, signalOrigin, roomId: creds?.roomId, roomPrivateKey: creds?.roomPrivateKeyPem, hubSignalToken: creds?.hubSignalToken,
      clusterEpoch: Math.max(0, this.#o.getClusterEpoch?.() ?? 0),
      pairingSession: p && { sessionId: p.sessionId, hubPairingToken: p.hubPairingToken, expiresAt: p.expiresAt },
    });
  }

  async syncConnector(): Promise<void> {
    if (this.#o.mobileConnector) try { await this.#o.mobileConnector.configureCloudP2P(this.buildDesiredConnectorConfig()); } catch { /* not started */ }
  }

  async #syncAndBroadcast() { await this.syncConnector(); this.#broadcast(); }
  async #requireEnabled(allowStandby = true) {
    await this.store.ready;
    if (!this.store.enabled || (!allowStandby && this.#o.isStandby?.())) fail(409, "cloud_p2p_disabled", "P2P direct access is disabled.");
  }
  #httpOpts() { return { proxyUrl: this.#o.getProxyUrl?.(), signalFetch: this.#o.signalFetch, timeoutMs: this.#tmo }; }
  async #deleteRemote(s: Pairing) {
    try { await signalHttp(new URL("/v1/pairing/session", s.signalOrigin), { method: "DELETE", headers: { authorization: `Bearer ${s.hubPairingToken}` } }, this.#httpOpts()); } catch { /* best-effort */ }
  }
  async #dropPairing(s: Pairing) {
    if (s.invitationId) this.#p.delete(s.invitationId);
    if (this.#latest === s) this.#latest = undefined;
    await this.#deleteRemote(s); await this.syncConnector();
  }

  async setEnabled(enabled: boolean): Promise<P.CloudP2pView> {
    await this.store.ready; await this.store.setEnabled(enabled);
    if (!enabled) {
      const all = new Set(this.#p.values()); if (this.#latest) all.add(this.#latest);
      this.#p.clear(); this.#latest = undefined;
      await Promise.all([...all].map((s) => this.#deleteRemote(s)));
    } else if (!this.#o.isStandby?.()) void this.#o.ensureMobileConnector?.();
    await this.#syncAndBroadcast();
    return this.getView(true);
  }

  async createPairingSession(i: { hubId?: string; spkiSHA256: string }): Promise<{ pairing: P.MobileP2pPairing; bindInvitation(id: string): void; cancel(): Promise<void> }> {
    await this.#requireEnabled(false);
    const joinSecret = randomBytes(16).toString("base64url"), orig = this.store.signalOrigin;
    this.#o.connectionManager.rememberSecrets([joinSecret]);
    let reply: { status: number; json?: Record<string, unknown> };
    try {
      reply = await signalHttp(new URL("/v1/pairing/session", orig), {
        method: "POST", body: JSON.stringify({ hubId: i.hubId ?? this.#o.hubId, spkiSHA256: i.spkiSHA256, joinSecretHash: createHash("sha256").update(joinSecret, "utf8").digest("hex") }),
      }, this.#httpOpts());
    } catch { fail(503, "cloud_p2p_signal_unreachable", "Could not reach the P2P signaling service."); }
    const { sessionId, hubPairingToken, expiresAt } = reply.json ?? {};
    if (reply.status !== 200 || typeof sessionId !== "string" || !SESSION_RE.test(sessionId) ||
        typeof hubPairingToken !== "string" || !P.CloudP2pPairingTokenSchema.safeParse(hubPairingToken).success ||
        typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
      fail(502, "cloud_p2p_pairing_session_failed", "Failed to create P2P pairing session.");
    }
    this.#o.connectionManager.rememberSecrets([hubPairingToken]);
    const session: Pairing = { sessionId, hubPairingToken, joinSecret, expiresAt, signalOrigin: orig };
    this.#latest = session; await this.syncConnector();
    return {
      pairing: compact({ sessionId, joinSecret, expiresAt, signalOrigin: orig !== OFFICIAL && orig.startsWith("https://") ? orig : undefined }),
      bindInvitation: (id) => { session.invitationId = id; this.#p.set(id, session); },
      cancel: () => this.#dropPairing(session),
    };
  }

  async cancelPairingSession(id: string): Promise<void> { const s = this.#p.get(id); if (s) await this.#dropPairing(s); }

  async issueVoucher(deviceId: string, spkiSHA256?: string): Promise<P.MobileCloudP2pVoucherResponse> {
    await this.#requireEnabled();
    const mc = this.#o.mobileConnector;
    const pin = spkiSHA256 ?? (mc ? (mc.activeStatus ?? await mc.status()).spkiSHA256 : undefined);
    if (!pin || !/^[a-f0-9]{64}$/.test(pin)) fail(503, "connector_invalid_status", "Hub TLS identity is unavailable.");
    return this.store.issueGrantVoucher({ hubId: this.#o.hubId, deviceId, spkiSHA256: pin });
  }

  async saveMobileGrant(deviceId: string, body: P.MobileCloudP2pGrantRequest): Promise<P.MobileCloudP2pGrantResponse> {
    await this.#requireEnabled();
    const saved = await this.store.saveDeviceGrant(deviceId, body);
    await this.#syncAndBroadcast();
    return { ok: true, ...saved };
  }

  async onDeviceRemoved(deviceId: string): Promise<void> {
    await this.store.ready;
    const { removed, revokeRequest } = await this.store.revokeDeviceGrant(deviceId);
    if (!removed) return;
    if (revokeRequest) {
      try { await signalHttp(new URL("/v1/signal/revoke", this.store.signalOrigin), { method: "POST", body: JSON.stringify(revokeRequest) }, this.#httpOpts()); } catch { /* best-effort */ }
    }
    await this.#syncAndBroadcast();
  }

  async reloadFromDisk(): Promise<void> {
    await this.store.reloadFromDisk();
    if (this.store.enabled && !this.#o.isStandby?.()) void this.#o.ensureMobileConnector?.();
    await this.syncConnector();
  }

  close(): void { this.#closed = true; this.#p.clear(); this.#latest = undefined; }
}
