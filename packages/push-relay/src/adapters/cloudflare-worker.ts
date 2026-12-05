// SPDX-License-Identifier: Apache-2.0
import {
  BaseCloudflareAttestStore, callDoRpc, checkStateTime, createIsolateCache, executeBaseAuthDoCommand,
  parseDoRpcRequest, parseSealKeyRing, readBoundedBody, runTemporaryExpiryAlarm,
  type AdvanceAssertionResult, type BaseAuthDoCommand, type CfDurableObjectNamespace,
  type CfDurableObjectState, type CfDurableObjectStub, type CfDurableObjectTransaction,
  type CfExecutionContext, type RateLimitResult, type SaveAttestResult, type TemporaryEntry,
} from "@kulo/edge-core";
import { createApnsJwtSigner, parseApnsResponse, type ApnsJwtProvider, type ApnsJwtSigner, type ApnsTransport } from "../core/apns.js";
import {
  createPushRelayHandler, parseRelaySettings, type AttestKeyRecord, type PushRelayHandlerDeps,
  type RelayAttestStateStore, type RelayEnvironment,
} from "../core/handler.js";
import {
  fitsApnsPayloadBudget, type PushRelaySendResponse, type RelayBundleId, type RelayEnv, type RelayPlatform,
} from "../core/schema.js";

export type { CfDurableObjectNamespace, CfDurableObjectState, CfDurableObjectStub, CfExecutionContext };
export interface CloudflareWorkerEnv extends RelayEnvironment { ATTEST_STATE: CfDurableObjectNamespace }
export interface CachedApnsJwt { readonly token: string; readonly issuedAt: number }

export const APNS_SHARED_JWT_TTL_MS = 45 * 60_000;
export const APNS_SHARED_JWT_REFRESH_MARGIN_MS = 60_000;
export const apnsJwtShardName = (teamId: string, keyId: string, fp: string) => `apns-jwt:${teamId}:${keyId}:${fp}`;

const isCachedJwt = (v: unknown): v is CachedApnsJwt =>
  !!v && typeof v === "object"
  && typeof (v as Record<string, unknown>).token === "string" && ((v as Record<string, unknown>).token as string).length > 0
  && typeof (v as Record<string, unknown>).issuedAt === "number"
  && Number.isSafeInteger((v as Record<string, unknown>).issuedAt) && ((v as Record<string, unknown>).issuedAt as number) >= 0;

const isReusableJwt = (e: CachedApnsJwt | undefined, nowMs: number): e is CachedApnsJwt =>
  !!e && nowMs >= e.issuedAt && (e.issuedAt + APNS_SHARED_JWT_TTL_MS - nowMs) > APNS_SHARED_JWT_REFRESH_MARGIN_MS;

type StateCommand =
  | BaseAuthDoCommand<RelayEnv, RelayPlatform, RelayBundleId>
  | { op: "isGrantRevoked"; now: number }
  | { op: "revokeGrant"; now: number; expiresAt: number };
type JwtCommand =
  | { op: "getOrMintApnsJwt"; now: number; invalidateToken?: string }
  | { op: "invalidateApnsJwt"; expectedToken?: string };
type DoCommand = StateCommand | JwtCommand;
type RpcResult =
  | void | boolean | AttestKeyRecord | SaveAttestResult | AdvanceAssertionResult | RateLimitResult | CachedApnsJwt;

const RPC_URL = "https://relay-state.invalid/operation";
const APNS_JWT_KEY = "apnsJwt";
const RPC_LIMIT = 8192;
const UNAVAILABLE = "relay_state_unavailable";
const decoder = new TextDecoder();

export class CloudflareRelayStateStore
  extends BaseCloudflareAttestStore<RelayEnv, RelayPlatform, RelayBundleId>
  implements RelayAttestStateStore {
  constructor(objects: CfDurableObjectNamespace) { super(objects, RPC_URL, RPC_LIMIT, UNAVAILABLE); }
  isGrantRevoked(grantKey: string, now: number): Promise<boolean> {
    return this.callRpc(`grant:${grantKey}`, { op: "isGrantRevoked", now }, v => typeof v === "boolean");
  }
  revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void> {
    return this.callRpc(`grant:${grantKey}`, { op: "revokeGrant", expiresAt, now });
  }
}

interface IsolateJwtSlot { readonly shard: string; entry?: CachedApnsJwt; epoch: number }
let isolateJwtSlot: IsolateJwtSlot | undefined;
const getIsolateJwtSlot = (shard: string) =>
  isolateJwtSlot?.shard === shard ? isolateJwtSlot : (isolateJwtSlot = { shard, epoch: 0 });

export interface CloudflareApnsJwtProvider extends ApnsJwtProvider {
  readonly shard: string;
  refreshToken(nowMs?: number, invalidateToken?: string): Promise<string>;
}

export function createCloudflareApnsJwtProvider(options: {
  objects: CfDurableObjectNamespace; teamId: string; keyId: string; keyFingerprint: string; slot?: IsolateJwtSlot;
}): CloudflareApnsJwtProvider {
  const { objects, teamId, keyId } = options;
  const shard = apnsJwtShardName(teamId, keyId, options.keyFingerprint);
  const slot = options.slot ?? { shard, epoch: 0 };

  async function fetchFromDo(nowMs: number, invalidateToken?: string): Promise<string> {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
    const epoch = slot.epoch;
    const cmd: JwtCommand = invalidateToken === undefined
      ? { op: "getOrMintApnsJwt", now: nowMs }
      : { op: "getOrMintApnsJwt", now: nowMs, invalidateToken };
    const minted = await callDoRpc<CachedApnsJwt>(objects, shard, RPC_URL, cmd, {
      rpcLimit: RPC_LIMIT, unavailableError: UNAVAILABLE, validate: isCachedJwt,
    });
    const frozen = Object.freeze({ token: minted.token, issuedAt: minted.issuedAt });
    if (slot.epoch === epoch) slot.entry = frozen;
    return frozen.token;
  }

  return {
    shard,
    async getToken(nowMs = Date.now()) {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
      return isReusableJwt(slot.entry, nowMs) ? slot.entry.token : fetchFromDo(nowMs);
    },
    async refreshToken(nowMs = Date.now(), invalidateToken?: string) {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
      slot.epoch++;
      if (invalidateToken === undefined || slot.entry?.token === invalidateToken) slot.entry = undefined;
      return fetchFromDo(nowMs, invalidateToken);
    },
    async invalidate(team, kid, expected) {
      if (team !== teamId || kid !== keyId) return;
      slot.epoch++;
      if (expected === undefined || slot.entry?.token === expected) slot.entry = undefined;
      await callDoRpc<void>(objects, shard, RPC_URL,
        expected === undefined ? { op: "invalidateApnsJwt" } : { op: "invalidateApnsJwt", expectedToken: expected },
        { rpcLimit: RPC_LIMIT, unavailableError: UNAVAILABLE },
      );
    },
  };
}

/** Each named object owns one attestation, challenge, revocation, rate window, or shared APNs JWT singleton. */
export class AttestKeyDurableObject {
  #jwtQueue: Promise<void> = Promise.resolve();
  #cachedJwt?: CachedApnsJwt;
  #cachedSigner?: ApnsJwtSigner;

  constructor(private readonly ctx: CfDurableObjectState, private readonly env?: RelayEnvironment) {}

  async fetch(request: Request): Promise<Response> {
    const parsed = await parseDoRpcRequest<DoCommand>(request, RPC_URL, RPC_LIMIT);
    if (!parsed.ok) return new Response(null, { status: parsed.status });
    const cmd = parsed.command;
    if (cmd.op === "getOrMintApnsJwt" || cmd.op === "invalidateApnsJwt") {
      const task = this.#jwtQueue.then(() => this.#executeJwt(cmd), () => this.#executeJwt(cmd));
      this.#jwtQueue = task.then(() => undefined, () => undefined);
      return Response.json({ value: (await task) ?? null });
    }
    return Response.json({ value: (await this.ctx.storage.transaction(tx => this.#executeState(tx, cmd))) ?? null });
  }

  async #readJwt(): Promise<CachedApnsJwt | undefined> {
    if (this.#cachedJwt) return this.#cachedJwt;
    const stored = await this.ctx.storage.get<unknown>(APNS_JWT_KEY);
    if (!isCachedJwt(stored)) return undefined;
    return (this.#cachedJwt = Object.freeze({ token: stored.token, issuedAt: stored.issuedAt }));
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
    checkStateTime(cmd.now);
    if (cmd.invalidateToken !== undefined && typeof cmd.invalidateToken !== "string") throw new TypeError("invalid_apns_jwt_command");
    let cur = await this.#readJwt();
    const invalidated = cmd.invalidateToken !== undefined && cur?.token === cmd.invalidateToken;
    if (invalidated) { cur = undefined; this.#cachedJwt = undefined; }
    if (isReusableJwt(cur, cmd.now)) return cur;
    try {
      if (!this.#cachedSigner) {
        const { APPLE_TEAM_ID: teamId, APNS_KEY_ID: keyId, APNS_PRIVATE_KEY_P8: privateKeyPem } = this.env ?? {};
        if (!teamId || !keyId || !privateKeyPem) throw new Error("missing_apns_signing_config");
        this.#cachedSigner = await createApnsJwtSigner({ teamId, keyId, privateKeyPem });
      }
      const minted: CachedApnsJwt = Object.freeze({ token: await this.#cachedSigner.sign(cmd.now), issuedAt: cmd.now });
      await this.ctx.storage.put(APNS_JWT_KEY, { token: minted.token, issuedAt: minted.issuedAt });
      return (this.#cachedJwt = minted);
    } catch (err) {
      if (invalidated) await this.#clearJwt();
      throw err;
    }
  }

  async #executeState(tx: CfDurableObjectTransaction, cmd: StateCommand): Promise<RpcResult> {
    if ("now" in cmd) checkStateTime(cmd.now);
    if (cmd.op === "isGrantRevoked") {
      const cur = await tx.get<TemporaryEntry>("temporary");
      return cur !== undefined && cur.expiresAt > cmd.now;
    }
    if (cmd.op === "revokeGrant") {
      checkStateTime(cmd.expiresAt);
      if (cmd.expiresAt <= cmd.now) return;
      const cur = await tx.get<TemporaryEntry>("temporary");
      if (cur && cur.expiresAt >= cmd.expiresAt) return;
      await tx.put("temporary", { expiresAt: cmd.expiresAt });
      await tx.setAlarm(cmd.expiresAt);
      return;
    }
    return executeBaseAuthDoCommand(tx, cmd);
  }

  alarm(): Promise<void> { return runTemporaryExpiryAlarm(this.ctx); }
}

export class CloudflareApnsTransport implements ApnsTransport {
  constructor(private readonly fetcher?: typeof fetch) {}
  async send(input: Parameters<ApnsTransport["send"]>[0]): Promise<PushRelaySendResponse> {
    if (!/^(?:[a-f0-9]{2}){32,128}$/.test(input.apnsToken)) return { ok: false, status: 400, reason: "BadDeviceToken" };
    const host = input.env === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
    const body = JSON.stringify(input.payload);
    if (!fitsApnsPayloadBudget(body)) return { ok: false, status: 413, reason: "PayloadTooLarge" };
    const headers = new Headers();
    for (const [k, v] of Object.entries(input.headers)) if (k.toLowerCase().startsWith("apns-")) headers.set(k, v);
    headers.set("content-type", "application/json");
    headers.set("authorization", `bearer ${input.jwt}`);
    try {
      const res = await (this.fetcher ?? fetch)(`https://${host}/3/device/${input.apnsToken}`, {
        method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(10_000),
      });
      return parseApnsResponse(res.status, res.headers, decoder.decode(await readBoundedBody(res, 8192)));
    } catch { return { ok: false, status: 502, reason: "ApnsDeliveryUnknown" }; }
  }
}

const resolveIsolateConfig = createIsolateCache(parseRelaySettings, async parsed => ({
  ...parsed,
  sealKeys: await parseSealKeyRing(parsed.sealKeysRaw, parsed.activeSealKid),
  circuitState: { until: 0 },
}));

export interface CloudflareWorkerHandlerOptions {
  now?: () => number; trustedRoots?: readonly Uint8Array[]; rateLimits?: PushRelayHandlerDeps["rateLimits"];
}

export async function createCloudflareWorkerHandler(
  env: CloudflareWorkerEnv, transport: ApnsTransport = new CloudflareApnsTransport(), options: CloudflareWorkerHandlerOptions = {},
): Promise<(request: Request) => Promise<Response>> {
  const { ATTEST_STATE, ...settings } = env;
  if (!ATTEST_STATE) throw new Error("missing_attest_state_binding");
  const parsed = await parseRelaySettings(settings);
  const sealKeys = await parseSealKeyRing(parsed.sealKeysRaw, parsed.activeSealKid);
  const handler = createPushRelayHandler({
    ...parsed, sealKeys, stateStore: new CloudflareRelayStateStore(ATTEST_STATE),
    apnsJwt: createCloudflareApnsJwtProvider({
      objects: ATTEST_STATE, teamId: parsed.teamId, keyId: parsed.keyId, keyFingerprint: parsed.keyFingerprint,
    }),
    apnsTransport: transport, ...options,
  });
  return request => handler(request, { clientKey: request.headers.get("cf-connecting-ip") ?? undefined });
}

const defaultApnsTransport = new CloudflareApnsTransport();
export default {
  async fetch(request: Request, env: CloudflareWorkerEnv, _ctx?: CfExecutionContext): Promise<Response> {
    try {
      const { ATTEST_STATE, ...settings } = env;
      if (!ATTEST_STATE) throw new Error("missing_attest_state_binding");
      const cfg = await resolveIsolateConfig(settings);
      const shard = apnsJwtShardName(cfg.teamId, cfg.keyId, cfg.keyFingerprint);
      const handler = createPushRelayHandler({
        ...cfg, stateStore: new CloudflareRelayStateStore(ATTEST_STATE),
        apnsJwt: createCloudflareApnsJwtProvider({
          objects: ATTEST_STATE, teamId: cfg.teamId, keyId: cfg.keyId,
          keyFingerprint: cfg.keyFingerprint, slot: getIsolateJwtSlot(shard),
        }),
        apnsTransport: defaultApnsTransport,
      });
      return await handler(request, { clientKey: request.headers.get("cf-connecting-ip") ?? undefined });
    } catch {
      return Response.json({ ok: false, code: "relay_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
    }
  },
};
