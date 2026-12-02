import { parseApnsResponse, type ApnsTransport } from "../core/apns-transport.js";
import { createConfiguredRelayHandler, type RelayEnvironment } from "../core/config.js";
import { readBoundedBody } from "../core/http.js";
import { fitsApnsPayloadBudget, type PushRelaySendResponse } from "../core/schema.js";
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

type StateCommand =
  | { op: "issueChallenge"; now: number; expiresAt: number }
  | { op: "consumeChallenge"; now: number }
  | { op: "getAttestRecord" }
  | { op: "saveAttestRecord"; record: AttestKeyRecord }
  | { op: "advanceAssertionCounter"; update: AssertionCounterUpdate }
  | { op: "isGrantRevoked"; now: number }
  | { op: "revokeGrant"; now: number; expiresAt: number }
  | { op: "checkRateLimit"; now: number; limit: number; windowMs: number };

const rpcUrl = "https://relay-state.invalid/operation";
const decoder = new TextDecoder();
const rpcLimit = 8192;
type RpcResult = void | boolean | AttestKeyRecord | SaveAttestResult | AdvanceAssertionResult | RateLimitResult;

export class CloudflareRelayStateStore implements RelayAttestStateStore {
  constructor(private readonly objects: CfDurableObjectNamespace) {}

  async #call<T extends RpcResult>(shard: string, command: StateCommand): Promise<T> {
    // Create each stub in the current request's I/O context. Only the namespace is shared.
    const stub = this.objects.get(this.objects.idFromName(shard));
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
    return (reply.value === null ? undefined : reply.value) as T;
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

interface TemporaryEntry { expiresAt: number }
interface ChallengeEntry extends TemporaryEntry { consumed: boolean }

/** Each named object owns exactly one attestation, challenge, revocation or rate window. */
export class AttestKeyDurableObject {
  constructor(private readonly ctx: CfDurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || request.url !== rpcUrl) return new Response(null, { status: 404 });
    let command: StateCommand;
    try {
      command = JSON.parse(decoder.decode(await readBoundedBody(request, rpcLimit)));
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!command || typeof command !== "object") return new Response(null, { status: 400 });
    const value = await this.ctx.storage.transaction(tx => this.#execute(tx, command));
    return Response.json({ value: value ?? null });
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
  constructor(private readonly fetcher: typeof fetch = fetch) {}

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
      const fetcher = this.fetcher;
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

type WorkerHandler = (request: Request) => Promise<Response>;

export async function createCloudflareWorkerHandler(env: CloudflareWorkerEnv, transport: ApnsTransport = new CloudflareApnsTransport()):
  Promise<WorkerHandler> {
  const { ATTEST_STATE, ...settings } = env;
  if (!ATTEST_STATE) throw new Error("missing_attest_state_binding");
  const handler = await createConfiguredRelayHandler(settings, new CloudflareRelayStateStore(ATTEST_STATE), transport);
  return request => handler(request, { clientKey: request.headers.get("cf-connecting-ip") ?? undefined });
}

// Retain only initialized handlers. An in-flight promise or stub belongs to the request that created it.
const handlers = new WeakMap<CloudflareWorkerEnv, WorkerHandler>();
export default {
  async fetch(request: Request, env: CloudflareWorkerEnv, _ctx?: CfExecutionContext): Promise<Response> {
    try {
      let handler = handlers.get(env);
      if (!handler) {
        const initialized = await createCloudflareWorkerHandler(env);
        handler = handlers.get(env) ?? initialized;
        handlers.set(env, handler);
      }
      return await handler(request);
    } catch {
      return Response.json({ ok: false, code: "relay_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
    }
  },
};
