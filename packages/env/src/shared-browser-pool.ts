import { randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import { ComputerUseService } from "./computer-use.js";
import { CTRL_RE, defined, FORBIDDEN, sha256 } from "./external-agent-rpc.js";

export const DEFAULT_BROWSER_PROFILE_REF = "default" as const;
export const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const PROFILE_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export type SharedBrowserHandoffStatus = "awaiting_user_handoff" | "completed" | "resumed" | "cancelled" | "failed";
export interface SharedBrowserHandoffMeta { reason: string; url?: string; cardId?: string }
export interface SharedBrowserBeginHandoffResult {
  status: "awaiting_user_handoff"; cardId: string; resumeToken: string; profileRef: string;
}
export type SharedBrowserHandoffOutcome =
  | "completed" | "resumed" | "cancelled" | "failed"
  | { status?: "completed" | "resumed" | "cancelled" | "failed"; nextOwnerId?: string; ownerId?: string; note?: string };
export interface SharedBrowserHandoffState {
  status: SharedBrowserHandoffStatus; resumeToken: string; cardId: string; profileRef: string;
  reason: string; url?: string; requestedBy: string; requestedAt: number;
  completedAt?: number; nextOwnerId?: string; note?: string;
}
export interface SharedBrowserLease {
  profileRef: string; sessionId: string; ownerId: string;
  acquiredAt: number; lastActivityAt: number;
  status: "active" | "awaiting_user_handoff"; handoff?: SharedBrowserHandoffState;
}
export interface SharedBrowserExecutionPort {
  request(req: P.ComputerUseRequest, signal?: AbortSignal): Promise<P.ComputerUseResult>;
}
export type SharedBrowserRequestInput =
  | P.ComputerUseRequest
  | (Omit<Extract<P.ComputerUseRequest, { tool: "browser" }>, "sessionId"> & { sessionId?: string; profileRef?: string });
export interface SharedBrowserPoolOptions {
  port: SharedBrowserExecutionPort | ComputerUseService;
  idleTimeoutMs?: number; now?: () => number;
  onIdleExpired?: (lease: SharedBrowserLease) => void | Promise<void>;
}
export type SharedBrowserPoolErrorCode =
  | "POOL_CLOSED" | "INVALID_ARGUMENT" | "LEASE_NOT_FOUND" | "LEASE_CONFLICT" | "HANDOFF_PENDING" | "HANDOFF_NOT_FOUND";

export class SharedBrowserPoolError extends Error {
  constructor(readonly code: SharedBrowserPoolErrorCode, message: string) { super(message); this.name = "SharedBrowserPoolError"; }
}
const fail = (code: SharedBrowserPoolErrorCode, message: string): never => { throw new SharedBrowserPoolError(code, message); };

/** Adapts a ComputerUseService instance into a SharedBrowserExecutionPort. */
export const adaptComputerUseService = (service: Pick<ComputerUseService, "request">): SharedBrowserExecutionPort => ({
  request: (req, signal) => service.request(req, () => !signal?.aborted, signal),
});

function checkOwner(ownerId: string): string {
  if (typeof ownerId !== "string" || !ownerId.trim() || ownerId.length > 200 || CTRL_RE.test(ownerId) || FORBIDDEN.has(ownerId)) {
    fail("INVALID_ARGUMENT", "Invalid browser lease ownerId");
  }
  return ownerId.trim();
}
function checkProfile(profileRef?: string): string {
  const ref = profileRef === undefined ? DEFAULT_BROWSER_PROFILE_REF : profileRef.trim();
  if (!PROFILE_REF_RE.test(ref) || FORBIDDEN.has(ref)) fail("INVALID_ARGUMENT", `Invalid browser profileRef: ${String(profileRef)}`);
  return ref;
}
function sessionIdFor(profileRef: string): string {
  if (profileRef === DEFAULT_BROWSER_PROFILE_REF) return "kulo-pool-default";
  const cand = `kulo-pool-${profileRef}`;
  return cand.length <= 64 ? cand : `kulo-pool-${sha256(profileRef).slice(0, 24)}`;
}
const cloneLease = (l: SharedBrowserLease): SharedBrowserLease => ({ ...l, ...(l.handoff ? { handoff: { ...l.handoff } } : {}) });

interface InternalLease { lease: SharedBrowserLease; timer?: NodeJS.Timeout; inFlight: number; epoch: number }
interface HandoffWaiter { resolve: (l: SharedBrowserLease) => void; reject: (e: Error) => void }

/** Coordinates exclusive active-writer browser leases and non-blocking user handoffs across Main Brain and Workers. */
export class SharedBrowserPool {
  readonly #port: SharedBrowserExecutionPort;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #onIdleExpired?: (lease: SharedBrowserLease) => void | Promise<void>;
  readonly #leases = new Map<string, InternalLease>();
  readonly #handoffs = new Map<string, { profileRef: string; waiters: Set<HandoffWaiter> }>();
  readonly #queues = new Map<string, Promise<unknown>>();
  #closed = false;

  constructor(options: SharedBrowserPoolOptions);
  constructor(port: SharedBrowserExecutionPort | ComputerUseService, options?: Omit<SharedBrowserPoolOptions, "port">);
  constructor(arg0: SharedBrowserPoolOptions | SharedBrowserExecutionPort | ComputerUseService, arg1?: Omit<SharedBrowserPoolOptions, "port">) {
    const opts: SharedBrowserPoolOptions = "request" in arg0 && typeof arg0.request === "function" ? { port: arg0, ...arg1 } : (arg0 as SharedBrowserPoolOptions);
    this.#port = opts.port instanceof ComputerUseService ? adaptComputerUseService(opts.port) : opts.port;
    const ttl = opts.idleTimeoutMs ?? DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(ttl) || ttl <= 0) fail("INVALID_ARGUMENT", "idleTimeoutMs must be a positive finite number");
    this.#ttlMs = ttl;
    this.#now = opts.now ?? (() => Date.now());
    this.#onIdleExpired = opts.onIdleExpired;
  }

  #assertOpen(): void { if (this.#closed) fail("POOL_CLOSED", "Shared browser pool is closed"); }
  #clearTimer(e: InternalLease): void { if (e.timer) { clearTimeout(e.timer); e.timer = undefined; } }
  #armTimer(e: InternalLease): void {
    this.#clearTimer(e);
    if (this.#closed || e.inFlight > 0) return;
    const { profileRef } = e.lease;
    e.timer = setTimeout(() => {
      e.timer = undefined;
      if (this.#closed || this.#leases.get(profileRef) !== e || e.inFlight > 0) return;
      if (this.#now() - e.lease.lastActivityAt >= this.#ttlMs) void this.#expire(e);
      else this.#armTimer(e);
    }, Math.max(1, this.#ttlMs)).unref();
  }
  #dropHandoff(token: string | undefined, err?: Error): void {
    if (!token) return;
    const h = this.#handoffs.get(token);
    if (!h) return;
    this.#handoffs.delete(token);
    if (err) { for (const w of h.waiters) w.reject(err); h.waiters.clear(); }
  }
  async #expire(e: InternalLease): Promise<void> {
    const { profileRef, sessionId } = e.lease;
    if (this.#leases.get(profileRef) !== e) return;
    this.#clearTimer(e);
    this.#leases.delete(profileRef);
    this.#dropHandoff(e.lease.handoff?.resumeToken, new SharedBrowserPoolError("HANDOFF_NOT_FOUND", "Browser lease expired due to idle timeout"));
    const snap = cloneLease(e.lease);
    await this.#enqueue(profileRef, () => this.#port.request({ tool: "browser", action: "close", sessionId }).catch(() => undefined)).catch(() => undefined);
    await Promise.resolve(this.#onIdleExpired?.(snap)).catch(() => undefined);
  }
  #enqueue<T>(profileRef: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.#queues.get(profileRef) ?? Promise.resolve()).catch(() => undefined).then(fn);
    const tail = next.then(() => undefined, () => undefined);
    this.#queues.set(profileRef, tail);
    void tail.finally(() => { if (this.#queues.get(profileRef) === tail) this.#queues.delete(profileRef); });
    return next;
  }
  #resolveProfile(req: SharedBrowserRequestInput): string {
    if ("profileRef" in req && req.profileRef !== undefined) return checkProfile(req.profileRef);
    if ("sessionId" in req && typeof req.sessionId === "string" && req.sessionId) {
      for (const [ref, entry] of this.#leases) if (entry.lease.sessionId === req.sessionId) return ref;
    }
    return DEFAULT_BROWSER_PROFILE_REF;
  }

  pruneIdle(): string[] {
    const now = this.#now(), expired: string[] = [];
    for (const [ref, e] of [...this.#leases.entries()]) {
      if (e.inFlight === 0 && now - e.lease.lastActivityAt >= this.#ttlMs) { expired.push(ref); void this.#expire(e); }
    }
    return expired;
  }

  acquire(ownerId: string, profileRef?: string): SharedBrowserLease {
    this.#assertOpen();
    const owner = checkOwner(ownerId), profile = checkProfile(profileRef);
    this.pruneIdle();
    const cur = this.#leases.get(profile);
    if (cur) {
      if (cur.lease.ownerId !== owner) fail("LEASE_CONFLICT", `Browser profile '${profile}' is currently leased by '${cur.lease.ownerId}'`);
      if (cur.lease.status === "awaiting_user_handoff") fail("HANDOFF_PENDING", `Browser profile '${profile}' is awaiting user handoff`);
      cur.lease.lastActivityAt = this.#now();
      this.#armTimer(cur);
      return cloneLease(cur.lease);
    }
    const now = this.#now();
    const entry: InternalLease = {
      lease: { profileRef: profile, sessionId: sessionIdFor(profile), ownerId: owner, acquiredAt: now, lastActivityAt: now, status: "active" },
      inFlight: 0, epoch: 1,
    };
    this.#leases.set(profile, entry);
    this.#armTimer(entry);
    return cloneLease(entry.lease);
  }

  release(ownerId: string, profileRef?: string): boolean {
    this.#assertOpen();
    const owner = checkOwner(ownerId), profile = checkProfile(profileRef), cur = this.#leases.get(profile);
    if (!cur) return false;
    if (cur.lease.ownerId !== owner) fail("LEASE_CONFLICT", `Cannot release browser profile '${profile}' owned by '${cur.lease.ownerId}'`);
    this.#clearTimer(cur);
    this.#leases.delete(profile);
    this.#dropHandoff(cur.lease.handoff?.resumeToken, new SharedBrowserPoolError("HANDOFF_NOT_FOUND", "Browser lease was released"));
    return true;
  }

  transfer(fromOwnerId: string, toOwnerId: string, profileRef?: string): SharedBrowserLease {
    this.#assertOpen();
    const from = checkOwner(fromOwnerId), to = checkOwner(toOwnerId), profile = checkProfile(profileRef);
    this.pruneIdle();
    const cur = this.#leases.get(profile);
    if (!cur) fail("LEASE_NOT_FOUND", `No active browser lease for profile '${profile}'`);
    if (cur!.lease.ownerId !== from) fail("LEASE_CONFLICT", `Browser profile '${profile}' is owned by '${cur!.lease.ownerId}', not '${from}'`);
    if (cur!.lease.status === "awaiting_user_handoff") fail("HANDOFF_PENDING", `Cannot transfer browser profile '${profile}' while awaiting user handoff`);
    cur!.lease.ownerId = to;
    cur!.lease.lastActivityAt = this.#now();
    cur!.epoch += 1;
    this.#armTimer(cur!);
    return cloneLease(cur!.lease);
  }

  async execute(ownerId: string, req: SharedBrowserRequestInput, signal?: AbortSignal): Promise<P.ComputerUseResult> {
    this.#assertOpen();
    if (!req || req.tool !== "browser") fail("INVALID_ARGUMENT", "SharedBrowserPool only executes browser requests");
    if (signal?.aborted) fail("INVALID_ARGUMENT", "Browser operation aborted");
    const owner = checkOwner(ownerId), profile = this.#resolveProfile(req), acquired = this.acquire(owner, profile);
    const expectedEntry = this.#leases.get(profile)!, expectedEpoch = expectedEntry.epoch;
    return this.#enqueue(profile, async () => {
      this.#assertOpen();
      if (signal?.aborted) fail("INVALID_ARGUMENT", "Browser operation aborted");
      const cur = this.#leases.get(profile);
      if (!cur || cur !== expectedEntry || cur.epoch !== expectedEpoch || cur.lease.ownerId !== owner) {
        throw new SharedBrowserPoolError("LEASE_CONFLICT", `Browser lease for '${profile}' changed before execution`);
      }
      if (cur.lease.status === "awaiting_user_handoff") fail("HANDOFF_PENDING", `Browser profile '${profile}' is awaiting user handoff`);
      const raw = { ...(req as Record<string, unknown>) };
      delete raw.profileRef;
      if (req.action !== "status") raw.sessionId = acquired.sessionId;
      else delete raw.sessionId;
      if (!P.isComputerUseRequest(raw)) throw new SharedBrowserPoolError("INVALID_ARGUMENT", "Invalid browser ComputerUseRequest");
      cur.inFlight += 1;
      this.#clearTimer(cur);
      cur.lease.lastActivityAt = this.#now();
      try {
        const res = await this.#port.request(raw, signal);
        if (this.#leases.get(profile) === cur) {
          if (req.action === "close" && res.ok && cur.epoch === expectedEpoch && cur.lease.ownerId === owner) {
            this.#clearTimer(cur);
            this.#leases.delete(profile);
          } else {
            cur.lease.lastActivityAt = this.#now();
          }
        }
        return res;
      } catch (err) {
        if (this.#leases.get(profile) === cur) cur.lease.lastActivityAt = this.#now();
        throw err;
      } finally {
        cur.inFlight = Math.max(0, cur.inFlight - 1);
        if (this.#leases.get(profile) === cur) this.#armTimer(cur);
      }
    });
  }

  beginHandoff(ownerId: string, profileRef = DEFAULT_BROWSER_PROFILE_REF, meta: SharedBrowserHandoffMeta): SharedBrowserBeginHandoffResult {
    this.#assertOpen();
    const owner = checkOwner(ownerId), profile = checkProfile(profileRef);
    const reason = typeof meta?.reason === "string" ? meta.reason.trim() : "";
    if (!reason || reason.length > 500 || CTRL_RE.test(reason)) fail("INVALID_ARGUMENT", "Handoff reason is required");
    this.acquire(owner, profile);
    const cur = this.#leases.get(profile)!, resumeToken = randomUUID();
    const cardId = meta.cardId?.trim() || `handoff-${randomUUID().slice(0, 12)}`, now = this.#now();
    cur.lease.status = "awaiting_user_handoff";
    cur.lease.lastActivityAt = now;
    cur.lease.handoff = defined({
      status: "awaiting_user_handoff" as const, resumeToken, cardId, profileRef: profile,
      reason, url: meta.url?.trim() || undefined, requestedBy: owner, requestedAt: now,
    });
    this.#handoffs.set(resumeToken, { profileRef: profile, waiters: new Set() });
    this.#armTimer(cur);
    return { status: "awaiting_user_handoff", cardId, resumeToken, profileRef: profile };
  }

  completeHandoff(resumeToken: string, outcome?: SharedBrowserHandoffOutcome): SharedBrowserLease {
    this.#assertOpen();
    if (typeof resumeToken !== "string" || !resumeToken.trim()) fail("INVALID_ARGUMENT", "Invalid resumeToken");
    const h = this.#handoffs.get(resumeToken);
    if (!h) fail("HANDOFF_NOT_FOUND", "Unknown or expired handoff resumeToken");
    const cur = this.#leases.get(h!.profileRef);
    if (!cur || cur.lease.handoff?.resumeToken !== resumeToken) {
      this.#handoffs.delete(resumeToken);
      fail("HANDOFF_NOT_FOUND", "Handoff is no longer active");
    }
    const parsed = typeof outcome === "string" ? { status: outcome } : (outcome ?? {});
    const status = parsed.status ?? "completed";
    if (!["completed", "resumed", "cancelled", "failed"].includes(status)) fail("INVALID_ARGUMENT", `Invalid handoff outcome status: ${String(status)}`);
    const nextOwner = checkOwner(parsed.nextOwnerId ?? parsed.ownerId ?? cur!.lease.handoff!.requestedBy), now = this.#now();
    this.#handoffs.delete(resumeToken);
    cur!.lease.ownerId = nextOwner;
    cur!.lease.status = "active";
    cur!.lease.lastActivityAt = now;
    cur!.epoch += 1;
    cur!.lease.handoff = defined({
      ...cur!.lease.handoff!, status, completedAt: now, nextOwnerId: nextOwner,
      note: typeof parsed.note === "string" ? parsed.note.trim().slice(0, 500) || undefined : undefined,
    });
    this.#armTimer(cur!);
    const snap = cloneLease(cur!.lease);
    for (const w of h!.waiters) w.resolve(cloneLease(snap));
    h!.waiters.clear();
    return snap;
  }

  waitForHandoff(resumeToken: string, signal?: AbortSignal): Promise<SharedBrowserLease> {
    if (this.#closed) return Promise.reject(new SharedBrowserPoolError("POOL_CLOSED", "Shared browser pool is closed"));
    const h = this.#handoffs.get(resumeToken);
    if (!h) return Promise.reject(new SharedBrowserPoolError("HANDOFF_NOT_FOUND", "Unknown or expired handoff resumeToken"));
    if (signal?.aborted) return Promise.reject(new SharedBrowserPoolError("INVALID_ARGUMENT", "Wait for handoff aborted"));
    return new Promise<SharedBrowserLease>((resolve, reject) => {
      const waiter: HandoffWaiter = {
        resolve: (l) => { signal?.removeEventListener("abort", onAbort); resolve(l); },
        reject: (e) => { signal?.removeEventListener("abort", onAbort); reject(e); },
      };
      const onAbort = () => { h.waiters.delete(waiter); reject(new SharedBrowserPoolError("INVALID_ARGUMENT", "Wait for handoff aborted")); };
      signal?.addEventListener("abort", onAbort, { once: true });
      h.waiters.add(waiter);
    });
  }

  getLease(profileRef?: string): SharedBrowserLease | undefined {
    const cur = this.#leases.get(checkProfile(profileRef));
    return cur ? cloneLease(cur.lease) : undefined;
  }
  listLeases(): SharedBrowserLease[] { return [...this.#leases.values()].map((e) => cloneLease(e.lease)); }

  async closeProfile(profileRef?: string): Promise<void> {
    const profile = checkProfile(profileRef), cur = this.#leases.get(profile);
    if (!cur) return;
    this.#clearTimer(cur);
    this.#leases.delete(profile);
    this.#dropHandoff(cur.lease.handoff?.resumeToken, new SharedBrowserPoolError("POOL_CLOSED", "Browser profile closed"));
    await this.#enqueue(profile, () => this.#port.request({ tool: "browser", action: "close", sessionId: cur.lease.sessionId }).catch(() => undefined)).catch(() => undefined);
  }
  async closeAll(): Promise<void> {
    this.#closed = true;
    await Promise.allSettled([...this.#leases.keys()].map((p) => this.closeProfile(p)));
    for (const token of [...this.#handoffs.keys()]) {
      this.#dropHandoff(token, new SharedBrowserPoolError("POOL_CLOSED", "Shared browser pool is closed"));
    }
  }
}
