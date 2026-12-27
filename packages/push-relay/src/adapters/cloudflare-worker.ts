// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import * as A from "../core/apns.js";
import * as H from "../core/handler.js";
import * as S from "../core/schema.js";

export type { CfDurableObjectNamespace, CfDurableObjectState, CfDurableObjectStub, CfExecutionContext } from "@kulo/edge-core";
export interface CloudflareWorkerEnv extends H.RelayEnvironment {
  ATTEST_STATE: E.CfDurableObjectNamespace;
  RL_PUSH_DEVICE?: E.CfRateLimiter;
  RL_PUSH_IP?: E.CfRateLimiter;
  RL_AUTH_IP?: E.CfRateLimiter;
}
export interface CachedApnsJwt { readonly token: string; readonly issuedAt: number }
export const APNS_SHARED_JWT_TTL_MS = 45 * 60_000;
export const APNS_SHARED_JWT_REFRESH_MARGIN_MS = 60_000;
export const REVOCATION_SHARD_COUNT = 16;
export const REVOCATION_CACHE_TTL_MS = 60_000;
export const apnsJwtShardName = (teamId: string, keyId: string, fp: string) => `apns-jwt:${teamId}:${keyId}:${fp}`;

export function revocationShardIndex(grantKey: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < grantKey.length; i++) {
    h ^= grantKey.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) & (REVOCATION_SHARD_COUNT - 1);
}
export const revocationShardName = (grantKey: string) => `revocations:${revocationShardIndex(grantKey)}`;

export interface RevocationCacheEntry { fetchedAt: number; entries: Record<string, number> }
export type RevocationShardCache = Map<number, RevocationCacheEntry>;

const isCachedJwt = (v: unknown): v is CachedApnsJwt =>
  E.isRecord(v) && typeof v.token === "string" && !!v.token && Number.isSafeInteger(v.issuedAt) && (v.issuedAt as number) >= 0;
const isReusableJwt = (e: CachedApnsJwt | undefined, nowMs: number): e is CachedApnsJwt =>
  !!e && nowMs >= e.issuedAt && (e.issuedAt + APNS_SHARED_JWT_TTL_MS - nowMs) > APNS_SHARED_JWT_REFRESH_MARGIN_MS;
const isRevocationMap = (v: unknown): v is Record<string, number> =>
  E.isRecord(v) && Object.values(v).every(x => typeof x === "number" && Number.isSafeInteger(x) && x >= 0);

function pruneRevocationEntries(map: Record<string, number> | undefined, now: number) {
  const kept: Record<string, number> = {};
  let earliest = Infinity;
  let dirty = false;
  if (map) {
    for (const [k, exp] of Object.entries(map)) {
      if (exp > now) {
        kept[k] = exp;
        earliest = Math.min(earliest, exp);
      } else dirty = true;
    }
  }
  return { kept, earliest, dirty };
}

type StateCommand =
  | E.BaseAuthDoCommand<S.RelayEnv, S.RelayPlatform, S.RelayBundleId>
  | { op: "isGrantRevoked"; now: number }
  | { op: "revokeGrant"; now: number; expiresAt: number }
  | { op: "getRevocationShard"; now: number }
  | { op: "addRevocationEntry"; grantKey: string; now: number; expiresAt: number };
type JwtCommand =
  | { op: "getOrMintApnsJwt"; now: number; invalidateToken?: string }
  | { op: "invalidateApnsJwt"; expectedToken?: string };
type DoCommand = StateCommand | JwtCommand;
type RpcResult = void | boolean | H.AttestKeyRecord | E.SaveAttestResult | E.AdvanceAssertionResult | E.RateLimitResult | CachedApnsJwt | Record<string, number>;

const RPC_URL = "https://relay-state.invalid/operation";
const APNS_JWT_KEY = "apnsJwt";
const REVOCATIONS_KEY = "revocations";
const RPC_LIMIT = 65_536;
const UNAVAILABLE = "relay_state_unavailable";
const decoder = new TextDecoder();

export interface CloudflareRelayStateStoreOptions {
  edgeRateLimiters?: ReadonlyMap<string, E.EdgeRateLimitRule>;
  revocationCache?: RevocationShardCache;
  revocationCacheTtlMs?: number;
}

export class CloudflareRelayStateStore
  extends E.BaseCloudflareAttestStore<S.RelayEnv, S.RelayPlatform, S.RelayBundleId>
  implements H.RelayAttestStateStore {
  readonly #revocationCache: RevocationShardCache;
  readonly #revocationTtlMs: number;
  constructor(objects: E.CfDurableObjectNamespace, opts: CloudflareRelayStateStoreOptions = {}) {
    super(objects, RPC_URL, RPC_LIMIT, UNAVAILABLE, opts.edgeRateLimiters);
    this.#revocationCache = opts.revocationCache ?? new Map();
    this.#revocationTtlMs = opts.revocationCacheTtlMs ?? REVOCATION_CACHE_TTL_MS;
  }
  async isGrantRevoked(grantKey: string, now: number): Promise<boolean> {
    E.checkStateTime(now);
    const shardIdx = revocationShardIndex(grantKey);
    const cached = this.#revocationCache.get(shardIdx);
    if (cached && now >= cached.fetchedAt && (now - cached.fetchedAt) < this.#revocationTtlMs) {
      const exp = Object.hasOwn(cached.entries, grantKey) ? cached.entries[grantKey] : undefined;
      return exp !== undefined && exp > now;
    }
    const entries = await this.callRpc<Record<string, number>>(
      `revocations:${shardIdx}`,
      { op: "getRevocationShard", now },
      isRevocationMap,
    );
    this.#revocationCache.set(shardIdx, { fetchedAt: now, entries });
    const exp = Object.hasOwn(entries, grantKey) ? entries[grantKey] : undefined;
    return exp !== undefined && exp > now;
  }
  async revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void> {
    E.checkStateTime(now, expiresAt);
    const shardIdx = revocationShardIndex(grantKey);
    const entries = await this.callRpc<Record<string, number>>(
      `revocations:${shardIdx}`,
      { op: "addRevocationEntry", grantKey, expiresAt, now },
      isRevocationMap,
    );
    this.#revocationCache.set(shardIdx, { fetchedAt: now, entries });
  }
}

interface IsolateJwtSlot { readonly shard: string; entry?: CachedApnsJwt; epoch: number }
let isolateJwtSlot: IsolateJwtSlot | undefined;
const isolateRevocationCache: RevocationShardCache = new Map();
const getIsolateJwtSlot = (shard: string) =>
  isolateJwtSlot?.shard === shard ? isolateJwtSlot : (isolateJwtSlot = { shard, epoch: 0 });
export interface CloudflareApnsJwtProvider extends A.ApnsJwtProvider {
  readonly shard: string; refreshToken(nowMs?: number, invalidateToken?: string): Promise<string>;
}
export function createCloudflareApnsJwtProvider(opts: {
  objects: E.CfDurableObjectNamespace; teamId: string; keyId: string; keyFingerprint: string; slot?: IsolateJwtSlot;
}): CloudflareApnsJwtProvider {
  const { objects, teamId, keyId } = opts;
  const shard = apnsJwtShardName(teamId, keyId, opts.keyFingerprint);
  const slot = opts.slot ?? { shard, epoch: 0 };
  async function fetchFromDo(nowMs: number, invalidateToken?: string): Promise<string> {
    A.checkJwtTime(nowMs);
    const epoch = slot.epoch;
    const cmd: JwtCommand = { op: "getOrMintApnsJwt", now: nowMs, ...(invalidateToken !== undefined ? { invalidateToken } : {}) };
    const minted = await E.callDoRpc<CachedApnsJwt>(objects, shard, RPC_URL, cmd, { rpcLimit: RPC_LIMIT, unavailableError: UNAVAILABLE, validate: isCachedJwt });
    const frozen = Object.freeze({ token: minted.token, issuedAt: minted.issuedAt });
    if (slot.epoch === epoch) slot.entry = frozen;
    return frozen.token;
  }
  const clearSlot = (expected?: string) => {
    slot.epoch++;
    if (expected === undefined || slot.entry?.token === expected) slot.entry = undefined;
  };
  return {
    shard,
    async getToken(nowMs = Date.now()) {
      A.checkJwtTime(nowMs);
      return isReusableJwt(slot.entry, nowMs) ? slot.entry.token : fetchFromDo(nowMs);
    },
    async refreshToken(nowMs = Date.now(), invalidateToken?: string) {
      A.checkJwtTime(nowMs);
      clearSlot(invalidateToken);
      return fetchFromDo(nowMs, invalidateToken);
    },
    async invalidate(team, kid, expected) {
      if (team !== teamId || kid !== keyId) return;
      clearSlot(expected);
      await E.callDoRpc<void>(objects, shard, RPC_URL, { op: "invalidateApnsJwt", ...(expected !== undefined ? { expectedToken: expected } : {}) }, { rpcLimit: RPC_LIMIT, unavailableError: UNAVAILABLE });
    },
  };
}

/** Each named object owns one attestation, challenge, revocation shard, rate window, or shared APNs JWT singleton. */
export class AttestKeyDurableObject {
  readonly #enqueueJwt = E.createSerialQueue();
  #cachedJwt?: CachedApnsJwt;
  #cachedSigner?: A.ApnsJwtSigner;
  constructor(private readonly ctx: E.CfDurableObjectState, private readonly env?: H.RelayEnvironment) {}
  fetch(request: Request) {
    return E.handleDoRpc<DoCommand>(request, RPC_URL, RPC_LIMIT, cmd =>
      cmd.op === "getOrMintApnsJwt" || cmd.op === "invalidateApnsJwt"
        ? this.#enqueueJwt(() => this.#executeJwt(cmd))
        : this.ctx.storage.transaction(tx => this.#executeState(tx, cmd)),
    );
  }
  async #readJwt(): Promise<CachedApnsJwt | undefined> {
    if (this.#cachedJwt) return this.#cachedJwt;
    const stored = await this.ctx.storage.get<unknown>(APNS_JWT_KEY);
    return isCachedJwt(stored) ? (this.#cachedJwt = Object.freeze({ token: stored.token, issuedAt: stored.issuedAt })) : undefined;
  }
  async #clearJwt(): Promise<void> {
    this.#cachedJwt = undefined;
    if (this.ctx.storage.delete) await this.ctx.storage.delete(APNS_JWT_KEY);
    else await this.ctx.storage.put(APNS_JWT_KEY, null);
  }
  async #executeJwt(cmd: JwtCommand): Promise<CachedApnsJwt | void> {
    if (cmd.op === "invalidateApnsJwt") {
      if (cmd.expectedToken !== undefined && typeof cmd.expectedToken !== "string") throw new TypeError("invalid_apns_jwt_command");
      const cur = await this.#readJwt();
      if (cmd.expectedToken === undefined || cur?.token === cmd.expectedToken) await this.#clearJwt();
      return;
    }
    E.checkStateTime(cmd.now);
    if (cmd.invalidateToken !== undefined && typeof cmd.invalidateToken !== "string") throw new TypeError("invalid_apns_jwt_command");
    const cur = await this.#readJwt();
    const invalidated = cmd.invalidateToken !== undefined && cur?.token === cmd.invalidateToken;
    if (invalidated) this.#cachedJwt = undefined;
    else if (isReusableJwt(cur, cmd.now)) return cur;
    try {
      if (!this.#cachedSigner) {
        const { APPLE_TEAM_ID: teamId, APNS_KEY_ID: keyId, APNS_PRIVATE_KEY_P8: privateKeyPem } = this.env ?? {};
        if (!teamId || !keyId || !privateKeyPem) throw new Error("missing_apns_signing_config");
        this.#cachedSigner = await A.createApnsJwtSigner({ teamId, keyId, privateKeyPem });
      }
      const minted: CachedApnsJwt = Object.freeze({ token: await this.#cachedSigner.sign(cmd.now), issuedAt: cmd.now });
      await this.ctx.storage.put(APNS_JWT_KEY, { token: minted.token, issuedAt: minted.issuedAt });
      return (this.#cachedJwt = minted);
    } catch (err) {
      if (invalidated) await this.#clearJwt();
      throw err;
    }
  }
  async #executeState(tx: E.CfDurableObjectTransaction, cmd: StateCommand): Promise<RpcResult> {
    if ("now" in cmd) E.checkStateTime(cmd.now);
    if (cmd.op === "getRevocationShard") {
      const cur = await tx.get<Record<string, number>>(REVOCATIONS_KEY);
      return pruneRevocationEntries(cur, cmd.now).kept;
    }
    if (cmd.op === "addRevocationEntry") {
      E.checkStateTime(cmd.expiresAt);
      const cur = await tx.get<Record<string, number>>(REVOCATIONS_KEY);
      const { kept, earliest, dirty } = pruneRevocationEntries(cur, cmd.now);
      let nextAlarm = earliest;
      let changed = dirty;
      if (cmd.expiresAt > cmd.now) {
        const prev = Object.hasOwn(kept, cmd.grantKey) ? kept[cmd.grantKey]! : 0;
        if (cmd.expiresAt > prev) {
          kept[cmd.grantKey] = cmd.expiresAt;
          changed = true;
        }
        nextAlarm = Math.min(nextAlarm, kept[cmd.grantKey]!);
      }
      if (changed) {
        await tx.put(REVOCATIONS_KEY, kept);
        if (Number.isFinite(nextAlarm)) await tx.setAlarm(nextAlarm);
      }
      return kept;
    }
    if (cmd.op === "isGrantRevoked" || cmd.op === "revokeGrant") {
      const cur = await tx.get<E.TemporaryEntry>("temporary");
      if (cmd.op === "isGrantRevoked") return cur !== undefined && cur.expiresAt > cmd.now;
      E.checkStateTime(cmd.expiresAt);
      if (cmd.expiresAt <= cmd.now || (cur && cur.expiresAt >= cmd.expiresAt)) return;
      return E.putDoTemp(tx, { expiresAt: cmd.expiresAt });
    }
    return E.executeBaseAuthDoCommand(tx, cmd);
  }
  alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const rev = await this.ctx.storage.get<Record<string, number>>(REVOCATIONS_KEY);
      if (rev !== undefined) {
        const { kept, earliest, dirty } = pruneRevocationEntries(rev, Date.now());
        if (!Number.isFinite(earliest)) {
          await this.ctx.storage.deleteAlarm();
          await this.ctx.storage.deleteAll();
          return;
        }
        if (dirty) await this.ctx.storage.put(REVOCATIONS_KEY, kept);
        await this.ctx.storage.setAlarm(earliest);
        return;
      }
      await E.runTemporaryExpiryAlarm(this.ctx);
    });
  }
}

export class CloudflareApnsTransport implements A.ApnsTransport {
  constructor(private readonly fetcher?: typeof fetch) {}
  async send(input: Parameters<A.ApnsTransport["send"]>[0]): Promise<S.PushRelaySendResponse> {
    if (!/^(?:[a-f0-9]{2}){32,128}$/.test(input.apnsToken)) return { ok: false, status: 400, reason: "BadDeviceToken" };
    const host = input.env === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
    const body = JSON.stringify(input.payload);
    if (!S.fitsApnsPayloadBudget(body)) return { ok: false, status: 413, reason: "PayloadTooLarge" };
    const headers = new Headers({ "content-type": "application/json", authorization: `bearer ${input.jwt}` });
    for (const [k, v] of Object.entries(input.headers)) if (k.toLowerCase().startsWith("apns-")) headers.set(k, v);
    try {
      if (input.canSend && !input.canSend()) return { ok: false, status: 409, reason: "EventExpired" };
      const res = await (this.fetcher ?? fetch)(`https://${host}/3/device/${input.apnsToken}`, {
        method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(10_000),
      });
      return A.parseApnsResponse(res.status, res.headers, decoder.decode(await E.readBoundedBody(res, 8192)));
    } catch { return { ok: false, status: 502, reason: "ApnsDeliveryUnknown" }; }
  }
}

function buildPushEdgeRateLimiters(env: Pick<CloudflareWorkerEnv, "RL_PUSH_DEVICE" | "RL_PUSH_IP" | "RL_AUTH_IP">): Map<string, E.EdgeRateLimitRule> | undefined {
  const rules = new Map<string, E.EdgeRateLimitRule>();
  if (env.RL_PUSH_DEVICE) rules.set("device", { limiter: env.RL_PUSH_DEVICE, retryAfterMs: 60_000 });
  if (env.RL_PUSH_IP) rules.set("client", { limiter: env.RL_PUSH_IP, retryAfterMs: 60_000 });
  if (env.RL_AUTH_IP) {
    rules.set("challenge", { limiter: env.RL_AUTH_IP, retryAfterMs: 60_000 });
    rules.set("register", { limiter: env.RL_AUTH_IP, retryAfterMs: 60_000 });
    rules.set("revoke", { limiter: env.RL_AUTH_IP, retryAfterMs: 60_000 });
  }
  return rules.size > 0 ? rules : undefined;
}

const resolveIsolateConfig = E.createIsolateCache(H.parseRelaySettings, async parsed => ({
  ...parsed, sealKeys: await E.parseSealKeyRing(parsed.sealKeysRaw, parsed.activeSealKid), circuitState: { until: 0 } as H.PushRelayCircuitState,
}));
export interface CloudflareWorkerHandlerOptions {
  now?: () => number; trustedRoots?: readonly Uint8Array[]; rateLimits?: H.PushRelayHandlerDeps["rateLimits"];
  revocationCache?: RevocationShardCache; revocationCacheTtlMs?: number;
}
const buildWorkerHandler = (
  objects: E.CfDurableObjectNamespace,
  cfg: H.ParsedRelaySettings & { sealKeys: H.PushRelayHandlerDeps["sealKeys"]; circuitState?: H.PushRelayCircuitState },
  apnsTransport: A.ApnsTransport,
  { slot, edgeRateLimiters, revocationCache, revocationCacheTtlMs, ...rest }: CloudflareWorkerHandlerOptions & {
    slot?: IsolateJwtSlot; edgeRateLimiters?: ReadonlyMap<string, E.EdgeRateLimitRule>;
  } = {},
) => H.createPushRelayHandler({
  ...cfg,
  stateStore: new CloudflareRelayStateStore(objects, { edgeRateLimiters, revocationCache, revocationCacheTtlMs }),
  apnsTransport, ...rest,
  apnsJwt: createCloudflareApnsJwtProvider({ objects, teamId: cfg.teamId, keyId: cfg.keyId, keyFingerprint: cfg.keyFingerprint, slot }),
});
function requireAttestState(env: CloudflareWorkerEnv) {
  const { ATTEST_STATE, RL_PUSH_DEVICE, RL_PUSH_IP, RL_AUTH_IP, ...settings } = env;
  if (!ATTEST_STATE) throw new Error("missing_attest_state_binding");
  return { ATTEST_STATE, edgeRateLimiters: buildPushEdgeRateLimiters({ RL_PUSH_DEVICE, RL_PUSH_IP, RL_AUTH_IP }), settings };
}
export async function createCloudflareWorkerHandler(
  env: CloudflareWorkerEnv, transport: A.ApnsTransport = new CloudflareApnsTransport(), options: CloudflareWorkerHandlerOptions = {},
): Promise<(request: Request) => Promise<Response>> {
  const { ATTEST_STATE, edgeRateLimiters, settings } = requireAttestState(env);
  const parsed = await H.parseRelaySettings(settings);
  const handler = buildWorkerHandler(
    ATTEST_STATE,
    { ...parsed, sealKeys: await E.parseSealKeyRing(parsed.sealKeysRaw, parsed.activeSealKid) },
    transport,
    { ...options, edgeRateLimiters },
  );
  return req => handler(req, { clientKey: E.cfClientKey(req) });
}
const defaultApnsTransport = new CloudflareApnsTransport();
export default E.createCfWorkerEntry<CloudflareWorkerEnv>("relay_unavailable", async (req, env, clientKey) => {
  const { ATTEST_STATE, edgeRateLimiters, settings } = requireAttestState(env);
  const cfg = await resolveIsolateConfig(settings);
  const slot = getIsolateJwtSlot(apnsJwtShardName(cfg.teamId, cfg.keyId, cfg.keyFingerprint));
  return buildWorkerHandler(ATTEST_STATE, cfg, defaultApnsTransport, {
    slot, edgeRateLimiters, revocationCache: isolateRevocationCache,
  })(req, { clientKey });
});
