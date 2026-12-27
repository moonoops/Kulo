import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { AssistantDoc } from "./assistant-state.js";
import { alarmSkipMessage, alarmSkipOutcome, isAlarmRequest } from "./schedule-quiet.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  claimCheckBack, completeCheckBackInTx, invalidateClaimedCheckBackInTx,
  normalizeContinuityTicketId, recoverCheckBacksInTx, registerCheckBackScheduleListener,
  verifyClaimedCheckBackBeforeDispatchInTx, WorkContinuityDoc,
  type CheckBackClaimant, type CheckBackRecord,
} from "./work-continuity.js";

const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 30_000;

function isPermanentCheckBackError(err: unknown): err is KuloHttpError {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "backup_restore_frozen") return false;
  if (err instanceof KuloHttpError) {
    return err.status === 400 || err.status === 403 || err.status === 404 || err.status === 409;
  }
  const status = (err as { status?: unknown } | null)?.status;
  return status === 400 || status === 403 || status === 404 || status === 409;
}

export interface CheckBackExecutionContext {
  record: CheckBackRecord;
  claimant: CheckBackClaimant;
  recoveredFromCrash?: boolean;
  earlySettlement?: { goalId?: string; ticketId?: string; runEpoch?: number; summary?: string };
}

export interface CheckBackRuntimeOptions {
  harness: Harness;
  executeCheckBack: (ctx: CheckBackExecutionContext) => Promise<{ outcome?: string } | string | void>;
  now?: () => number;
  setTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  canRun?: () => boolean;
  retryDelayMs?: number;
}

interface ArmedCheckBackTimer {
  generation: number;
  dueAt: number;
  handle: ReturnType<typeof setTimeout>;
}

interface ArmedCheckBackRetryTimer {
  generation: number;
  attempt: number;
  handle: ReturnType<typeof setTimeout>;
}

function resolvePersistedEarlySettlement(
  record: Readonly<CheckBackRecord>,
  claimant: CheckBackClaimant,
  explicit?: CheckBackExecutionContext["earlySettlement"],
): CheckBackExecutionContext["earlySettlement"] | undefined {
  if (explicit) return explicit;
  const pe = record.pendingExecution;
  if ((pe?.claimant ?? claimant) !== "receipt") return undefined;
  return compact({
    goalId: pe?.receiptGoalId ?? record.goalId,
    ticketId: pe?.receiptTicketId ?? record.ticketId,
    runEpoch: pe?.receiptRunEpoch ?? record.ticketRunEpoch,
    summary: pe?.receiptSummary ?? (record.title ? `${record.title} 已收到提前结算回执` : "已收到提前结算回执"),
  });
}

export class CheckBackRuntime {
  readonly #harness: Harness;
  readonly #exec: CheckBackRuntimeOptions["executeCheckBack"];
  readonly #nowFn: () => number;
  readonly #setTimer: NonNullable<CheckBackRuntimeOptions["setTimer"]>;
  readonly #clearTimer: NonNullable<CheckBackRuntimeOptions["clearTimer"]>;
  readonly #canRun?: () => boolean;
  readonly #retryDelayMs: number;
  readonly #timers = new Map<string, ArmedCheckBackTimer>();
  readonly #retryTimers = new Map<string, ArmedCheckBackRetryTimer>();
  readonly #executing = new Set<string>();
  readonly #inFlight = new Set<Promise<unknown>>();
  readonly #unsubSchedule: () => void;
  #closed = false;

  constructor(options: CheckBackRuntimeOptions) {
    this.#harness = options.harness;
    this.#exec = options.executeCheckBack;
    this.#nowFn = options.now ?? (() => Date.now());
    this.#setTimer = options.setTimer ?? ((fn, ms) => {
      const h = setTimeout(fn, ms);
      (h as { unref?: () => void }).unref?.();
      return h;
    });
    this.#clearTimer = options.clearTimer ?? ((h) => clearTimeout(h));
    this.#canRun = options.canRun;
    this.#retryDelayMs = Math.max(10, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    this.#unsubSchedule = registerCheckBackScheduleListener(this.#harness, (ctx) => this.onScheduleChanged(ctx));
  }

  #now(): number { return this.#nowFn(); }
  #blocked(): boolean { return this.#closed || this.#canRun?.() === false; }
  get armedTimerCount(): number { return this.#timers.size; }
  get armedRetryTimerCount(): number { return this.#retryTimers.size; }

  #track<T>(promise: Promise<T>): Promise<T> {
    this.#inFlight.add(promise);
    return promise.finally(() => this.#inFlight.delete(promise));
  }

  #disarm(id: string, expectedGeneration?: number): void {
    const cur = this.#timers.get(id);
    if (!cur || (expectedGeneration !== undefined && cur.generation !== expectedGeneration)) return;
    this.#clearTimer(cur.handle);
    this.#timers.delete(id);
  }

  #arm(record: CheckBackRecord): void {
    if (this.#closed || record.status !== "pending") return;
    const cur = this.#timers.get(record.id);
    if (cur && cur.generation === record.generation && cur.dueAt === record.dueAt) return;
    if (cur) this.#disarm(record.id);
    const remaining = Math.max(0, record.dueAt - this.#now());
    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    const expectedGen = record.generation;
    const handle = this.#setTimer(() => {
      this.#disarm(record.id, expectedGen);
      if (this.#closed) return;
      if (this.#now() < record.dueAt) {
        this.#arm(record);
        return;
      }
      void this.#track(this.#fireTimer(record.id, expectedGen).catch(() => false));
    }, delay);
    this.#timers.set(record.id, { generation: expectedGen, dueAt: record.dueAt, handle });
  }

  #disarmRetry(id: string, expectedGeneration?: number): void {
    const cur = this.#retryTimers.get(id);
    if (!cur || (expectedGeneration !== undefined && cur.generation !== expectedGeneration)) return;
    this.#clearTimer(cur.handle);
    this.#retryTimers.delete(id);
  }

  #armRetry(record: CheckBackRecord, attempt = 1): void {
    if (this.#closed || record.status !== "claimed") return;
    const claimedGen = record.pendingExecution?.claimedGeneration ?? record.generation;
    const cur = this.#retryTimers.get(record.id);
    if (cur && cur.generation === claimedGen) return;
    if (cur) this.#disarmRetry(record.id);
    const delay = Math.min(this.#retryDelayMs * Math.pow(2, Math.max(0, attempt - 1)), MAX_RETRY_DELAY_MS);
    const handle = this.#setTimer(() => {
      this.#disarmRetry(record.id, claimedGen);
      if (this.#closed) return;
      const effectiveClaimant = record.pendingExecution?.claimant ?? record.claimedBy ?? "timer";
      const earlySettlement = resolvePersistedEarlySettlement(record, effectiveClaimant);
      void this.#track(this.#runClaimed(record, effectiveClaimant, {
        recoveredFromCrash: true,
        retryAttempt: attempt + 1,
        ...(earlySettlement ? { earlySettlement } : {}),
      }).catch(() => false));
    }, delay);
    this.#retryTimers.set(record.id, { generation: claimedGen, attempt, handle });
  }

  async #runClaimed(
    record: CheckBackRecord, claimant: CheckBackClaimant,
    opts?: { recoveredFromCrash?: boolean; retryAttempt?: number; earlySettlement?: CheckBackExecutionContext["earlySettlement"] },
    ctx: Context = BG,
  ): Promise<boolean> {
    const claimedGen = record.pendingExecution?.claimedGeneration ?? record.generation;
    const effectiveClaimant = record.pendingExecution?.claimant ?? claimant;
    const execKey = `${record.id}:${claimedGen}`;
    if (this.#executing.has(execKey) || this.#blocked()) return false;
    this.#executing.add(execKey);
    try {
      const pre = await this.#harness.commit(async tx => {
        const input = { id: record.id, expectedGeneration: claimedGen, now: this.#now() };
        const verified = await verifyClaimedCheckBackBeforeDispatchInTx(tx, input);
        if (verified.ok && effectiveClaimant === "timer" && isAlarmRequest(verified.record.title)) {
          const skip = alarmSkipOutcome((await tx.doc(AssistantDoc)).quietHours, verified.record.dueAt, input.now);
          if (skip) {
            await completeCheckBackInTx(tx, { ...input, outcome: alarmSkipMessage[skip] });
            return { ok: false as const };
          }
        }
        return verified;
      }, ctx);
      if (!pre.ok || this.#blocked()) {
        if (!pre.ok) this.#disarmRetry(record.id, claimedGen);
        return false;
      }
      const verified = pre.record;
      const earlySettlement = resolvePersistedEarlySettlement(verified, effectiveClaimant, opts?.earlySettlement);
      let res: Awaited<ReturnType<CheckBackRuntimeOptions["executeCheckBack"]>>;
      try {
        res = await this.#exec({
          record: verified, claimant: effectiveClaimant,
          ...(opts?.recoveredFromCrash ? { recoveredFromCrash: true } : {}),
          ...(earlySettlement ? { earlySettlement } : {}),
        });
      } catch (err) {
        if (!this.#closed && isPermanentCheckBackError(err)) {
          this.#disarmRetry(record.id, claimedGen);
          const code = typeof err.code === "string" ? err.code : "";
          const outcome = code === "stale_ticket_epoch" || code === "ticket_unauthorized"
            ? "stale_ticket_authority"
            : "authority_revoked";
          await this.#harness.commit((tx) => invalidateClaimedCheckBackInTx(tx, {
            id: record.id, expectedGeneration: claimedGen, outcome, now: this.#now(),
          }), ctx).catch(() => null);
          return false;
        }
        if (!this.#closed && (err as { code?: unknown } | null)?.code !== "backup_restore_frozen") {
          this.#armRetry(verified, opts?.retryAttempt ?? 1);
        }
        throw err;
      }
      if (this.#closed) return false;
      this.#disarmRetry(record.id, claimedGen);
      const outcome = typeof res === "string" ? res : res?.outcome ?? earlySettlement?.summary;
      const completed = await this.#harness.commit((tx) => completeCheckBackInTx(tx, {
        id: record.id, expectedGeneration: claimedGen, outcome, now: this.#now(),
      }), ctx);
      return completed !== null;
    } finally {
      this.#executing.delete(execKey);
    }
  }

  async #fireTimer(id: string, expectedGeneration: number, ctx: Context = BG): Promise<boolean> {
    if (this.#blocked()) return false;
    const claimed = await claimCheckBack(this.#harness, {
      id, expectedGeneration, claimant: "timer", now: this.#now(),
    }, ctx);
    if (!claimed.claimed) {
      if (claimed.reason === "not_yet_due" && claimed.record?.status === "pending") this.#arm(claimed.record);
      return false;
    }
    this.#disarm(id);
    return this.#runClaimed(claimed.record, "timer", undefined, ctx);
  }

  async start(ctx: Context = BG): Promise<{ recoveredInterrupted: number; executedDue: number; armedUpcoming: number }> {
    if (this.#blocked()) return { recoveredInterrupted: 0, executedDue: 0, armedUpcoming: 0 };
    return this.#track(this.#syncAndRecover(true, ctx));
  }

  async onScheduleChanged(ctx: Context = BG): Promise<void> {
    if (this.#blocked()) return;
    await this.#track(this.#syncAndRecover(false, ctx));
  }

  async #syncAndRecover(
    includeInterrupted: boolean, ctx: Context,
  ): Promise<{ recoveredInterrupted: number; executedDue: number; armedUpcoming: number }> {
    const { due, upcoming, interruptedClaimed } = await this.#harness.commit(
      (tx) => recoverCheckBacksInTx(tx, this.#now()), ctx,
    );
    const activeUpcoming = new Map(upcoming.map((cb) => [cb.id, cb]));
    const activeClaimed = new Map(interruptedClaimed.map((cb) => [cb.id, cb.pendingExecution?.claimedGeneration ?? cb.generation]));
    for (const [id, timer] of [...this.#timers.entries()]) {
      const next = activeUpcoming.get(id);
      if (!next || next.generation !== timer.generation || next.dueAt !== timer.dueAt) this.#disarm(id);
    }
    for (const [id, rTimer] of [...this.#retryTimers.entries()]) {
      if (activeClaimed.get(id) !== rTimer.generation) this.#disarmRetry(id);
    }
    for (const cb of upcoming) this.#arm(cb);

    let recoveredInterrupted = 0;
    if (includeInterrupted) {
      for (const cb of interruptedClaimed) {
        if (this.#blocked()) break;
        try {
          const effectiveClaimant = cb.pendingExecution?.claimant ?? cb.claimedBy ?? "timer";
          const earlySettlement = resolvePersistedEarlySettlement(cb, effectiveClaimant);
          const ok = await this.#runClaimed(cb, effectiveClaimant, {
            recoveredFromCrash: true,
            ...(earlySettlement ? { earlySettlement } : {}),
          }, ctx);
          if (ok) recoveredInterrupted += 1;
        } catch {
          // Recoverable failure (e.g. external relay unavailable): preserve claimed record for retry without blocking startup.
        }
      }
    }
    let executedDue = 0;
    for (const cb of due) {
      if (this.#blocked()) break;
      try {
        if (await this.#fireTimer(cb.id, cb.generation, ctx)) executedDue += 1;
      } catch {
        // Isolate per-item failures so remaining due check-backs continue executing.
      }
    }
    return { recoveredInterrupted, executedDue, armedUpcoming: this.#timers.size };
  }

  async onGoalWorkerSettled(
    input: { goalId?: string; ticketId?: string; runEpoch?: number; checkBackId?: string; summary?: string; now?: number },
    ctx: Context = BG,
  ): Promise<{ settledIds: string[]; skipped: Array<{ id: string; reason: string }>; failed?: Array<{ id: string; error: string }> }> {
    if (this.#blocked()) return { settledIds: [], skipped: [] };
    return this.#track((async () => {
      const snap = await this.#harness.snapshot(WorkContinuityDoc, ctx);
      const normTid = normalizeContinuityTicketId(input.ticketId);
      const candidates = Object.values(snap?.checkBacks ?? {}).filter((cb) =>
        cb.status === "pending" && (
          (input.checkBackId !== undefined && cb.id === input.checkBackId)
          || (input.goalId !== undefined && cb.goalId === input.goalId)
          || (normTid !== undefined && (
            normalizeContinuityTicketId(cb.ticketId) === normTid
            || (!cb.ticketId && normalizeContinuityTicketId(snap?.goals?.[cb.goalId]?.ticketId) === normTid)
          ))
        ),
      );
      const settledIds: string[] = [], skipped: Array<{ id: string; reason: string }> = [], failed: Array<{ id: string; error: string }> = [];
      for (const cand of candidates) {
        if (this.#blocked()) break;
        try {
          const effGoalId = input.goalId ?? cand.goalId;
          const effTicketId = normTid ?? cand.ticketId ?? snap?.goals?.[cand.goalId]?.ticketId;
          const claimed = await claimCheckBack(this.#harness, {
            id: cand.id,
            expectedGeneration: cand.generation,
            claimant: "receipt",
            now: input.now ?? this.#now(),
            receiptGoalId: effGoalId,
            receiptTicketId: effTicketId,
            receiptRunEpoch: input.runEpoch,
            receiptSummary: input.summary,
          }, ctx);
          if (!claimed.claimed) {
            skipped.push({ id: cand.id, reason: claimed.reason });
            continue;
          }
          this.#disarm(cand.id);
          const earlySettlement = resolvePersistedEarlySettlement(claimed.record, "receipt", compact({
            goalId: effGoalId, ticketId: effTicketId, runEpoch: input.runEpoch, summary: input.summary,
          }));
          const ok = await this.#runClaimed(claimed.record, "receipt", { earlySettlement }, ctx);
          if (ok) settledIds.push(cand.id);
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          if (code === "backup_restore_frozen") {
            skipped.push({ id: cand.id, reason: "backup_restore_frozen" });
            continue;
          }
          failed.push({ id: cand.id, error: err instanceof Error ? err.message : String(err ?? "dispatch_failed") });
          const liveCb = (await this.#harness.snapshot(WorkContinuityDoc, ctx).catch(() => undefined))?.checkBacks?.[cand.id];
          if (liveCb?.status === "claimed") this.#armRetry(liveCb, 1);
        }
      }
      return { settledIds, skipped, ...(failed.length ? { failed } : {}) };
    })());
  }

  async waitIdle(): Promise<void> {
    while (this.#inFlight.size > 0) await Promise.allSettled([...this.#inFlight]);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#unsubSchedule();
    for (const id of [...this.#timers.keys()]) this.#disarm(id);
    for (const id of [...this.#retryTimers.keys()]) this.#disarmRetry(id);
    await this.waitIdle();
  }
}
