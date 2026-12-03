import {
  computeApnsKeyFingerprint, createApnsJwtSigner, type ApnsJwtProvider, type ApnsJwtSigner,
} from "../core/apns-jwt.js";
import { parseApnsResponse, type ApnsTransport } from "../core/apns-transport.js";
import { hexEncode, sha256, utf8Encode } from "../core/base64.js";
import type { RelayEnvironment } from "../core/config.js";
import { createPushRelayHandler, type PushRelayCircuitState, type PushRelayHandlerDeps } from "../core/handler.js";
import { readBoundedBody } from "../core/http.js";
import { fitsApnsPayloadBudget, type PushRelaySendResponse } from "../core/schema.js";
import { parseSealKeyRing, type SealKeyRing } from "../core/sealed-token.js";
import {
  checkStateTime, evaluateAssertionCounter, evaluateRateWindow, projectAttestRecord,
  type AdvanceAssertionResult, type AssertionCounterUpdate, type AttestKeyRecord, type IssuedChallenge,
  type RateLimitResult, type RateWindow, type RelayAttestStateStore, type SaveAttestResult,
} from "../core/state-store.js";

interface CfDurableObjectId { toString(): string }
export interface CfDurableObjectStub {
  fetch(request: Request): Promise<Response>;
}
export interface CfDurableObjectNamespace {
  idFromName(name: string): CfDurableObjectId;
  get(id: CfDurableObjectId): CfDurableObjectStub;
}

interface CfDurableObjectTransaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  setAlarm(time: number): Promise<void>;
}

interface CfDurableObjectStorage extends CfDurableObjectTransaction {
  transaction<T>(operation: (tx: CfDurableObjectTransaction) => Promise<T>): Promise<T>;
  delete?(key: string): Promise<boolean>;
  deleteAlarm(): Promise<void>;
  deleteAll(): Promise<void>;
}

export interface CfDurableObjectState {
  storage: CfDurableObjectStorage;
  blockConcurrencyWhile<T>(operation: () => Promise<T>): Promise<T>;
}

export interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface CloudflareWorkerEnv extends RelayEnvironment {
  ATTEST_STATE: CfDurableObjectNamespace;
}

export interface CachedApnsJwt {
  readonly token: string;
  readonly issuedAt: number;
}

export const APNS_SHARED_JWT_TTL_MS = 45 * 60_000;
export const APNS_SHARED_JWT_REFRESH_MARGIN_MS = 60_000;

export function apnsJwtShardName(teamId: string, keyId: string, keyFingerprint: string): string {
  return `apns-jwt:${teamId}:${keyId}:${keyFingerprint}`;
}

function isCachedApnsJwt(value: unknown): value is CachedApnsJwt {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.token === "string" && candidate.token.length > 0
    && typeof candidate.issuedAt === "number" && Number.isSafeInteger(candidate.issuedAt) && candidate.issuedAt >= 0;
}

function isReusableSharedApnsJwt(entry: CachedApnsJwt | undefined, nowMs: number): entry is CachedApnsJwt {
  if (!entry) return false;
  return nowMs >= entry.issuedAt
    && (entry.issuedAt + APNS_SHARED_JWT_TTL_MS - nowMs) > APNS_SHARED_JWT_REFRESH_MARGIN_MS;
}

type StateCommand =
  | { op: "issueChallenge"; now: number; expiresAt: number }
  | { op: "consumeChallenge"; now: number }
  | { op: "getAttestRecord" }
  | { op: "saveAttestRecord"; record: AttestKeyRecord }
  | { op: "advanceAssertionCounter"; update: AssertionCounterUpdate }
  | { op: "isGrantRevoked"; now: number }
  | { op: "revokeGrant"; now: number; expiresAt: number }
  | { op: "checkRateLimit"; now: number; limit: number; windowMs: number };

type JwtCommand =
  | { op: "getOrMintApnsJwt"; now: number; invalidateToken?: string }
  | { op: "invalidateApnsJwt"; expectedToken?: string };

type DurableObjectCommand = StateCommand | JwtCommand;

const rpcUrl = "https://relay-state.invalid/operation";
const apnsJwtStorageKey = "apnsJwt";
const decoder = new TextDecoder();
const rpcLimit = 8192;
type RpcResult = void | boolean | AttestKeyRecord | SaveAttestResult | AdvanceAssertionResult | RateLimitResult | CachedApnsJwt;

async function callDurableObjectRpc<T extends RpcResult>(
  objects: CfDurableObjectNamespace,
  shard: string,
  command: DurableObjectCommand,
): Promise<T> {
  // Create each stub in the current request's I/O context. Never cache stubs or in-flight fetch Promises.
  const stub = objects.get(objects.idFromName(shard));
  const response = await stub.fetch(new Request(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
  }));
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("relay_state_unavailable");
  }
  const reply: unknown = JSON.parse(decoder.decode(await readBoundedBody(response, rpcLimit)));
  if (!reply || typeof reply !== "object" || !("value" in reply)) throw new Error("invalid_state_response");
  if ((command.op === "consumeChallenge" || command.op === "isGrantRevoked") && typeof reply.value !== "boolean") {
    throw new Error("invalid_state_response");
  }
  if (command.op === "getOrMintApnsJwt" && !isCachedApnsJwt(reply.value)) {
    throw new Error("invalid_state_response");
  }
  return (reply.value === null ? undefined : reply.value) as T;
}

export class CloudflareRelayStateStore implements RelayAttestStateStore {
  constructor(private readonly objects: CfDurableObjectNamespace) {}

  #call<T extends RpcResult>(shard: string, command: StateCommand): Promise<T> {
    return callDurableObjectRpc<T>(this.objects, shard, command);
  }

  issueChallenge({ challenge, expiresAt, now }: IssuedChallenge): Promise<void> {
    return this.#call(`challenge:${challenge}`, { op: "issueChallenge", expiresAt, now });
  }
  consumeChallenge(challenge: string, now: number): Promise<boolean> {
    return this.#call(`challenge:${challenge}`, { op: "consumeChallenge", now });
  }
  getAttestRecord(keyId: string): Promise<AttestKeyRecord | undefined> {
    return this.#call(`key:${keyId}`, { op: "getAttestRecord" });
  }
  saveAttestRecord(record: AttestKeyRecord): Promise<SaveAttestResult> {
    return this.#call(`key:${record.keyId}`, { op: "saveAttestRecord", record: projectAttestRecord(record) });
  }
  advanceAssertionCounter(update: AssertionCounterUpdate): Promise<AdvanceAssertionResult> {
    return this.#call(`key:${update.keyId}`, { op: "advanceAssertionCounter", update });
  }
  isGrantRevoked(grantKey: string, now: number): Promise<boolean> {
    return this.#call(`grant:${grantKey}`, { op: "isGrantRevoked", now });
  }
  revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void> {
    return this.#call(`grant:${grantKey}`, { op: "revokeGrant", expiresAt, now });
  }
  checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult> {
    return this.#call(`rate:${bucket}`, { op: "checkRateLimit", limit, windowMs, now });
  }
}

interface IsolateJwtSlot {
  readonly shard: string;
  entry?: CachedApnsJwt;
  epoch: number;
}

// Module-level L1 cache holding only resolved plain { token, issuedAt } values (never a Promise or stub).
let isolateApnsJwtSlot: IsolateJwtSlot | undefined;

function getIsolateJwtSlot(shard: string): IsolateJwtSlot {
  if (isolateApnsJwtSlot?.shard === shard) return isolateApnsJwtSlot;
  isolateApnsJwtSlot = { shard, epoch: 0 };
  return isolateApnsJwtSlot;
}

export interface CloudflareApnsJwtProvider extends ApnsJwtProvider {
  readonly shard: string;
  refreshToken(nowMs?: number, invalidateToken?: string): Promise<string>;
}

export function createCloudflareApnsJwtProvider(options: {
  objects: CfDurableObjectNamespace;
  teamId: string;
  keyId: string;
  keyFingerprint: string;
  slot?: IsolateJwtSlot;
}): CloudflareApnsJwtProvider {
  const { objects, teamId, keyId } = options;
  const shard = apnsJwtShardName(teamId, keyId, options.keyFingerprint);
  const slot = options.slot ?? { shard, epoch: 0 };

  async function fetchFromDo(nowMs: number, invalidateToken?: string): Promise<string> {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
    const epoch = slot.epoch;
    const command: JwtCommand = invalidateToken === undefined
      ? { op: "getOrMintApnsJwt", now: nowMs }
      : { op: "getOrMintApnsJwt", now: nowMs, invalidateToken };
    const minted = await callDurableObjectRpc<CachedApnsJwt>(objects, shard, command);
    const frozen: CachedApnsJwt = Object.freeze({ token: minted.token, issuedAt: minted.issuedAt });
    if (slot.epoch === epoch) slot.entry = frozen;
    return frozen.token;
  }

  return {
    shard,
    async getToken(nowMs = Date.now()): Promise<string> {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
      if (isReusableSharedApnsJwt(slot.entry, nowMs)) return slot.entry.token;
      return fetchFromDo(nowMs);
    },
    async refreshToken(nowMs = Date.now(), invalidateToken?: string): Promise<string> {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
      slot.epoch++;
      if (invalidateToken === undefined || slot.entry?.token === invalidateToken) slot.entry = undefined;
      return fetchFromDo(nowMs, invalidateToken);
    },
    async invalidate(team: string, kid: string, expectedToken?: string): Promise<void> {
      if (team !== teamId || kid !== keyId) return;
      slot.epoch++;
      if (expectedToken === undefined || slot.entry?.token === expectedToken) slot.entry = undefined;
      await callDurableObjectRpc<void>(
        objects,
        shard,
        expectedToken === undefined ? { op: "invalidateApnsJwt" } : { op: "invalidateApnsJwt", expectedToken },
      );
    },
  };
}

interface TemporaryEntry { expiresAt: number }
interface ChallengeEntry extends TemporaryEntry { consumed: boolean }

/** Each named object owns one attestation, challenge, revocation, rate window, or shared APNs JWT singleton. */
export class AttestKeyDurableObject {
  #jwtQueue: Promise<void> = Promise.resolve();
  #cachedJwt?: CachedApnsJwt;
  #cachedSigner?: ApnsJwtSigner;

  constructor(private readonly ctx: CfDurableObjectState, private readonly env?: RelayEnvironment) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || request.url !== rpcUrl) return new Response(null, { status: 404 });
    let command: DurableObjectCommand;
    try {
      command = JSON.parse(decoder.decode(await readBoundedBody(request, rpcLimit)));
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!command || typeof command !== "object") return new Response(null, { status: 400 });
    if (command.op === "getOrMintApnsJwt" || command.op === "invalidateApnsJwt") {
      const value = await this.#serializeJwt(() => this.#executeJwtCommand(command));
      return Response.json({ value: value ?? null });
    }
    const value = await this.ctx.storage.transaction(tx => this.#execute(tx, command));
    return Response.json({ value: value ?? null });
  }

  #serializeJwt<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.#jwtQueue.then(operation, operation);
    this.#jwtQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  async #readStoredJwt(): Promise<CachedApnsJwt | undefined> {
    if (this.#cachedJwt) return this.#cachedJwt;
    const stored = await this.ctx.storage.get<unknown>(apnsJwtStorageKey);
    if (isCachedApnsJwt(stored)) {
      this.#cachedJwt = Object.freeze({ token: stored.token, issuedAt: stored.issuedAt });
      return this.#cachedJwt;
    }
    return undefined;
  }

  async #clearStoredJwt(): Promise<void> {
    this.#cachedJwt = undefined;
    if (this.ctx.storage.delete) await this.ctx.storage.delete(apnsJwtStorageKey);
    else await this.ctx.storage.put(apnsJwtStorageKey, null);
  }

  async #getSigner(): Promise<ApnsJwtSigner> {
    if (this.#cachedSigner) return this.#cachedSigner;
    const teamId = this.env?.APPLE_TEAM_ID;
    const keyId = this.env?.APNS_KEY_ID;
    const privateKeyPem = this.env?.APNS_PRIVATE_KEY_P8;
    if (!teamId || !keyId || !privateKeyPem) throw new Error("missing_apns_signing_config");
    const signer = await createApnsJwtSigner({ teamId, keyId, privateKeyPem });
    this.#cachedSigner = signer;
    return signer;
  }

  async #executeJwtCommand(command: JwtCommand): Promise<CachedApnsJwt | void> {
    // WebCrypto signing runs outside storage.transaction; persistence uses direct storage.get/put/delete.
    if (command.op === "invalidateApnsJwt") {
      if (command.expectedToken !== undefined && typeof command.expectedToken !== "string") {
        throw new TypeError("invalid_apns_jwt_command");
      }
      const current = await this.#readStoredJwt();
      if (command.expectedToken === undefined || current?.token === command.expectedToken) {
        await this.#clearStoredJwt();
      }
      return;
    }
    checkStateTime(command.now);
    if (command.invalidateToken !== undefined && typeof command.invalidateToken !== "string") {
      throw new TypeError("invalid_apns_jwt_command");
    }
    let current = await this.#readStoredJwt();
    const invalidated = command.invalidateToken !== undefined && current?.token === command.invalidateToken;
    if (invalidated) {
      current = undefined;
      this.#cachedJwt = undefined;
    }
    if (isReusableSharedApnsJwt(current, command.now)) return current;
    try {
      const signer = await this.#getSigner();
      const token = await signer.sign(command.now);
      const minted: CachedApnsJwt = Object.freeze({ token, issuedAt: command.now });
      await this.ctx.storage.put(apnsJwtStorageKey, { token: minted.token, issuedAt: minted.issuedAt });
      this.#cachedJwt = minted;
      return minted;
    } catch (error) {
      if (invalidated) await this.#clearStoredJwt();
      throw error;
    }
  }

  async #execute(tx: CfDurableObjectTransaction, command: StateCommand): Promise<RpcResult> {
    if ("now" in command) checkStateTime(command.now);
    switch (command.op) {
      case "issueChallenge": {
        checkStateTime(command.expiresAt);
        if (command.expiresAt <= command.now) return;
        const current = await tx.get<ChallengeEntry>("temporary");
        if (current && current.expiresAt > command.now) throw new Error("challenge_already_issued");
        await tx.put("temporary", { expiresAt: command.expiresAt, consumed: false });
        await tx.setAlarm(command.expiresAt);
        return;
      }
      case "consumeChallenge": {
        const current = await tx.get<ChallengeEntry>("temporary");
        if (!current || current.consumed || current.expiresAt <= command.now) return false;
        await tx.put("temporary", { expiresAt: current.expiresAt, consumed: true });
        return true;
      }
      case "getAttestRecord":
        return tx.get<AttestKeyRecord>("attestation");
      case "saveAttestRecord": {
        if (await tx.get("attestation")) return { ok: false, code: "key_already_attested" };
        await tx.put("attestation", projectAttestRecord(command.record));
        return { ok: true };
      }
      case "advanceAssertionCounter": {
        const record = await tx.get<AttestKeyRecord>("attestation");
        const result = evaluateAssertionCounter(record, command.update);
        if (record && result.ok) {
          await tx.put("attestation", { ...record, lastSignCount: command.update.nextSignCount, grantGeneration: result.grantGeneration });
        }
        return result;
      }
      case "isGrantRevoked": {
        const current = await tx.get<TemporaryEntry>("temporary");
        return current !== undefined && current.expiresAt > command.now;
      }
      case "revokeGrant": {
        checkStateTime(command.expiresAt);
        if (command.expiresAt <= command.now) return;
        const current = await tx.get<TemporaryEntry>("temporary");
        if (current && current.expiresAt >= command.expiresAt) return;
        await tx.put("temporary", { expiresAt: command.expiresAt });
        await tx.setAlarm(command.expiresAt);
        return;
      }
      case "checkRateLimit": {
        const current = await tx.get<RateWindow>("temporary");
        const { result, next } = evaluateRateWindow(current, command.limit, command.windowMs, command.now);
        if (next) {
          await tx.put("temporary", next);
          if (next.expiresAt !== current?.expiresAt) await tx.setAlarm(next.expiresAt);
        }
        return result;
      }
      default:
        throw new Error("unknown_state_operation");
    }
  }

  async alarm(): Promise<void> {
    // A delayed alarm can fire after a revocation was extended or a rate window was renewed.
    await this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage;
      const current = await storage.get<TemporaryEntry>("temporary");
      if (!current) return;
      if (current.expiresAt > Date.now()) {
        await storage.setAlarm(current.expiresAt);
        return;
      }
      // deleteAll releases the shard's persistent storage, including its SQLite metadata.
      await storage.deleteAlarm();
      await storage.deleteAll();
    });
  }
}

export class CloudflareApnsTransport implements ApnsTransport {
  constructor(private readonly fetcher?: typeof fetch) {}

  async send(input: Parameters<ApnsTransport["send"]>[0]): Promise<PushRelaySendResponse> {
    if (!/^(?:[a-f0-9]{2}){32,128}$/.test(input.apnsToken)) return { ok: false, status: 400, reason: "BadDeviceToken" };
    const host = input.env === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
    const body = JSON.stringify(input.payload);
    if (!fitsApnsPayloadBudget(body)) return { ok: false, status: 413, reason: "PayloadTooLarge" };
    const headers = new Headers();
    for (const [name, value] of Object.entries(input.headers)) {
      if (name.toLowerCase().startsWith("apns-")) headers.set(name, value);
    }
    headers.set("content-type", "application/json");
    headers.set("authorization", `bearer ${input.jwt}`);
    try {
      const fetcher = this.fetcher ?? fetch;
      const response = await fetcher(`https://${host}/3/device/${input.apnsToken}`, {
        method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(10_000),
      });
      const raw = decoder.decode(await readBoundedBody(response, 8192));
      return parseApnsResponse(response.status, response.headers, raw);
    } catch {
      // Runtime fetch errors may include the full device URL.
      return { ok: false, status: 502, reason: "ApnsDeliveryUnknown" };
    }
  }
}

interface ParsedWorkerSettings {
  readonly fingerprint: string;
  readonly teamId: string;
  readonly keyId: string;
  readonly keyFingerprint: string;
  readonly sealKeysRaw: string;
  readonly activeSealKid?: string;
  readonly attestMode: "strict" | "secret";
  readonly registerSecret?: string;
  readonly allowSandbox: boolean;
}

interface CachedWorkerConfig {
  readonly fingerprint: string;
  readonly teamId: string;
  readonly keyId: string;
  readonly keyFingerprint: string;
  readonly sealKeys: SealKeyRing;
  readonly attestMode: "strict" | "secret";
  readonly registerSecret?: string;
  readonly allowSandbox: boolean;
  readonly circuitState: PushRelayCircuitState;
}

async function parseWorkerSettings(env: RelayEnvironment): Promise<ParsedWorkerSettings> {
  const teamId = env.APPLE_TEAM_ID;
  const keyId = env.APNS_KEY_ID;
  const privateKeyPem = env.APNS_PRIVATE_KEY_P8;
  const sealKeysRaw = env.RELAY_SEAL_KEYS;
  if (!teamId || !keyId || !privateKeyPem || !sealKeysRaw) throw new TypeError("missing_relay_configuration");
  if (![teamId, keyId].every(id => /^[A-Z0-9]{10}$/.test(id))) throw new TypeError("invalid_apns_identity");
  const attestMode = env.ATTEST_MODE ?? "strict";
  if (attestMode !== "strict" && attestMode !== "secret") throw new TypeError("invalid_attest_mode");
  if (attestMode === "secret" && !env.RELAY_REGISTER_SECRET) throw new TypeError("missing_register_secret");
  const sandbox = env.ALLOW_SANDBOX_ATTEST ?? "false";
  if (!["0", "1", "false", "true"].includes(sandbox)) throw new TypeError("invalid_sandbox_setting");
  const allowSandbox = sandbox === "1" || sandbox === "true";
  const [keyFingerprint, sealKeysDigest, registerSecretDigest] = await Promise.all([
    computeApnsKeyFingerprint(privateKeyPem),
    sha256(utf8Encode(sealKeysRaw)).then(hexEncode),
    attestMode === "secret"
      ? sha256(utf8Encode(env.RELAY_REGISTER_SECRET!)).then(hexEncode)
      : Promise.resolve(""),
  ]);
  const fingerprint = [
    teamId, keyId, attestMode, allowSandbox ? "1" : "0",
    env.RELAY_ACTIVE_SEAL_KID ?? "", sealKeysDigest, keyFingerprint, registerSecretDigest,
  ].join("\0");
  return {
    fingerprint, teamId, keyId, keyFingerprint, sealKeysRaw,
    activeSealKid: env.RELAY_ACTIVE_SEAL_KID, attestMode, registerSecret: env.RELAY_REGISTER_SECRET, allowSandbox,
  };
}

// Single-slot isolate cache keyed by config fingerprint: retains imported SealKeyRing and circuitUntil across requests
// without caching env.ATTEST_STATE, DurableObjectStub, or in-flight Promises.
let cachedWorkerConfig: CachedWorkerConfig | undefined;

async function resolveIsolateWorkerConfig(env: RelayEnvironment): Promise<CachedWorkerConfig> {
  const parsed = await parseWorkerSettings(env);
  if (cachedWorkerConfig?.fingerprint === parsed.fingerprint) return cachedWorkerConfig;
  const sealKeys = await parseSealKeyRing(parsed.sealKeysRaw, parsed.activeSealKid);
  if (cachedWorkerConfig?.fingerprint === parsed.fingerprint) return cachedWorkerConfig;
  const config: CachedWorkerConfig = {
    fingerprint: parsed.fingerprint,
    teamId: parsed.teamId,
    keyId: parsed.keyId,
    keyFingerprint: parsed.keyFingerprint,
    sealKeys,
    attestMode: parsed.attestMode,
    registerSecret: parsed.registerSecret,
    allowSandbox: parsed.allowSandbox,
    circuitState: { until: 0 },
  };
  cachedWorkerConfig = config;
  return config;
}

type WorkerHandler = (request: Request) => Promise<Response>;

export interface CloudflareWorkerHandlerOptions {
  now?: () => number;
  trustedRoots?: readonly Uint8Array[];
  rateLimits?: PushRelayHandlerDeps["rateLimits"];
}

export async function createCloudflareWorkerHandler(
  env: CloudflareWorkerEnv,
  transport: ApnsTransport = new CloudflareApnsTransport(),
  options: CloudflareWorkerHandlerOptions = {},
): Promise<WorkerHandler> {
  const { ATTEST_STATE, ...settings } = env;
  if (!ATTEST_STATE) throw new Error("missing_attest_state_binding");
  const parsed = await parseWorkerSettings(settings);
  const sealKeys = await parseSealKeyRing(parsed.sealKeysRaw, parsed.activeSealKid);
  const handler = createPushRelayHandler({
    teamId: parsed.teamId,
    keyId: parsed.keyId,
    sealKeys,
    stateStore: new CloudflareRelayStateStore(ATTEST_STATE),
    apnsJwt: createCloudflareApnsJwtProvider({
      objects: ATTEST_STATE,
      teamId: parsed.teamId,
      keyId: parsed.keyId,
      keyFingerprint: parsed.keyFingerprint,
    }),
    apnsTransport: transport,
    attestMode: parsed.attestMode,
    registerSecret: parsed.registerSecret,
    allowSandbox: parsed.allowSandbox,
    now: options.now,
    trustedRoots: options.trustedRoots,
    rateLimits: options.rateLimits,
  });
  return request => handler(request, { clientKey: request.headers.get("cf-connecting-ip") ?? undefined });
}

const defaultApnsTransport = new CloudflareApnsTransport();

export default {
  async fetch(request: Request, env: CloudflareWorkerEnv, _ctx?: CfExecutionContext): Promise<Response> {
    try {
      const { ATTEST_STATE, ...settings } = env;
      if (!ATTEST_STATE) throw new Error("missing_attest_state_binding");
      const config = await resolveIsolateWorkerConfig(settings);
      const shard = apnsJwtShardName(config.teamId, config.keyId, config.keyFingerprint);
      const handler = createPushRelayHandler({
        teamId: config.teamId,
        keyId: config.keyId,
        sealKeys: config.sealKeys,
        stateStore: new CloudflareRelayStateStore(ATTEST_STATE),
        apnsJwt: createCloudflareApnsJwtProvider({
          objects: ATTEST_STATE,
          teamId: config.teamId,
          keyId: config.keyId,
          keyFingerprint: config.keyFingerprint,
          slot: getIsolateJwtSlot(shard),
        }),
        apnsTransport: defaultApnsTransport,
        attestMode: config.attestMode,
        registerSecret: config.registerSecret,
        allowSandbox: config.allowSandbox,
        circuitState: config.circuitState,
      });
      return await handler(request, { clientKey: request.headers.get("cf-connecting-ip") ?? undefined });
    } catch {
      return Response.json({ ok: false, code: "relay_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
    }
  },
};
