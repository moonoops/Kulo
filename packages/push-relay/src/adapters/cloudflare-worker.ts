// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import * as A from "../core/apns.js";
import * as H from "../core/handler.js";
import * as S from "../core/schema.js";

export type { CfDurableObjectNamespace, CfDurableObjectState, CfDurableObjectStub, CfExecutionContext } from "@kulo/edge-core";
export interface CloudflareWorkerEnv extends H.RelayEnvironment { ATTEST_STATE: E.CfDurableObjectNamespace }
export interface CachedApnsJwt { readonly token: string; readonly issuedAt: number }
export const APNS_SHARED_JWT_TTL_MS = 45 * 60_000;
export const APNS_SHARED_JWT_REFRESH_MARGIN_MS = 60_000;
export const apnsJwtShardName = (teamId: string, keyId: string, fp: string) => `apns-jwt:${teamId}:${keyId}:${fp}`;

const isCachedJwt = (v: unknown): v is CachedApnsJwt =>
  E.isRecord(v) && typeof v.token === "string" && !!v.token && Number.isSafeInteger(v.issuedAt) && (v.issuedAt as number) >= 0;
const isReusableJwt = (e: CachedApnsJwt | undefined, nowMs: number): e is CachedApnsJwt =>
  !!e && nowMs >= e.issuedAt && (e.issuedAt + APNS_SHARED_JWT_TTL_MS - nowMs) > APNS_SHARED_JWT_REFRESH_MARGIN_MS;

type StateCommand =
  | E.BaseAuthDoCommand<S.RelayEnv, S.RelayPlatform, S.RelayBundleId>
  | { op: "isGrantRevoked"; now: number }
  | { op: "revokeGrant"; now: number; expiresAt: number };
type JwtCommand =
  | { op: "getOrMintApnsJwt"; now: number; invalidateToken?: string }
  | { op: "invalidateApnsJwt"; expectedToken?: string };
type DoCommand = StateCommand | JwtCommand;
type RpcResult = void | boolean | H.AttestKeyRecord | E.SaveAttestResult | E.AdvanceAssertionResult | E.RateLimitResult | CachedApnsJwt;

const RPC_URL = "https://relay-state.invalid/operation";
const APNS_JWT_KEY = "apnsJwt";
const RPC_LIMIT = 8192;
const UNAVAILABLE = "relay_state_unavailable";
const decoder = new TextDecoder();

export class CloudflareRelayStateStore
  extends E.BaseCloudflareAttestStore<S.RelayEnv, S.RelayPlatform, S.RelayBundleId>
  implements H.RelayAttestStateStore {
  constructor(objects: E.CfDurableObjectNamespace) { super(objects, RPC_URL, RPC_LIMIT, UNAVAILABLE); }
  isGrantRevoked(grantKey: string, now: number) { return this.callRpc<boolean>(`grant:${grantKey}`, { op: "isGrantRevoked", now }, v => typeof v === "boolean"); }
  revokeGrant(grantKey: string, expiresAt: number, now: number) { return this.callRpc<void>(`grant:${grantKey}`, { op: "revokeGrant", expiresAt, now }); }
}

interface IsolateJwtSlot { readonly shard: string; entry?: CachedApnsJwt; epoch: number }
let isolateJwtSlot: IsolateJwtSlot | undefined;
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

/** Each named object owns one attestation, challenge, revocation, rate window, or shared APNs JWT singleton. */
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
    if (cmd.op === "isGrantRevoked" || cmd.op === "revokeGrant") {
      const cur = await tx.get<E.TemporaryEntry>("temporary");
      if (cmd.op === "isGrantRevoked") return cur !== undefined && cur.expiresAt > cmd.now;
      E.checkStateTime(cmd.expiresAt);
      if (cmd.expiresAt <= cmd.now || (cur && cur.expiresAt >= cmd.expiresAt)) return;
      return E.putDoTemp(tx, { expiresAt: cmd.expiresAt });
    }
    return E.executeBaseAuthDoCommand(tx, cmd);
  }
  alarm() { return E.runTemporaryExpiryAlarm(this.ctx); }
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
      const res = await (this.fetcher ?? fetch)(`https://${host}/3/device/${input.apnsToken}`, {
        method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(10_000),
      });
      return A.parseApnsResponse(res.status, res.headers, decoder.decode(await E.readBoundedBody(res, 8192)));
    } catch { return { ok: false, status: 502, reason: "ApnsDeliveryUnknown" }; }
  }
}

const resolveIsolateConfig = E.createIsolateCache(H.parseRelaySettings, async parsed => ({
  ...parsed, sealKeys: await E.parseSealKeyRing(parsed.sealKeysRaw, parsed.activeSealKid), circuitState: { until: 0 } as H.PushRelayCircuitState,
}));
export interface CloudflareWorkerHandlerOptions {
  now?: () => number; trustedRoots?: readonly Uint8Array[]; rateLimits?: H.PushRelayHandlerDeps["rateLimits"];
}
const buildWorkerHandler = (
  objects: E.CfDurableObjectNamespace,
  cfg: H.ParsedRelaySettings & { sealKeys: H.PushRelayHandlerDeps["sealKeys"]; circuitState?: H.PushRelayCircuitState },
  apnsTransport: A.ApnsTransport, { slot, ...rest }: CloudflareWorkerHandlerOptions & { slot?: IsolateJwtSlot } = {},
) => H.createPushRelayHandler({
  ...cfg, stateStore: new CloudflareRelayStateStore(objects), apnsTransport, ...rest,
  apnsJwt: createCloudflareApnsJwtProvider({ objects, teamId: cfg.teamId, keyId: cfg.keyId, keyFingerprint: cfg.keyFingerprint, slot }),
});
function requireAttestState(env: CloudflareWorkerEnv) {
  const { ATTEST_STATE, ...settings } = env;
  if (!ATTEST_STATE) throw new Error("missing_attest_state_binding");
  return { ATTEST_STATE, settings };
}
export async function createCloudflareWorkerHandler(
  env: CloudflareWorkerEnv, transport: A.ApnsTransport = new CloudflareApnsTransport(), options: CloudflareWorkerHandlerOptions = {},
): Promise<(request: Request) => Promise<Response>> {
  const { ATTEST_STATE, settings } = requireAttestState(env);
  const parsed = await H.parseRelaySettings(settings);
  const handler = buildWorkerHandler(ATTEST_STATE, { ...parsed, sealKeys: await E.parseSealKeyRing(parsed.sealKeysRaw, parsed.activeSealKid) }, transport, options);
  return req => handler(req, { clientKey: E.cfClientKey(req) });
}
const defaultApnsTransport = new CloudflareApnsTransport();
export default E.createCfWorkerEntry<CloudflareWorkerEnv>("relay_unavailable", async (req, env, clientKey) => {
  const { ATTEST_STATE, settings } = requireAttestState(env);
  const cfg = await resolveIsolateConfig(settings);
  const slot = getIsolateJwtSlot(apnsJwtShardName(cfg.teamId, cfg.keyId, cfg.keyFingerprint));
  return buildWorkerHandler(ATTEST_STATE, cfg, defaultApnsTransport, { slot })(req, { clientKey });
});
