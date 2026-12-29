import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { redactSecrets, redactSensitiveText } from "@kulo/protocol";
import type { SorterHistoryEntry } from "./assistant-ledger.js";
import { AssistantDoc, plainJson, SORTER_BASELINE, type AssistantDurableState } from "./assistant-state.js";
import { isKuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { preferenceVersion, verifySamples } from "./evolver-cases.js";
import { runExperiment, type Inference } from "./evolver-experiment.js";
import {
  accessTopic, activeRun, bindingVersion, decisionProof, disabled, enabled, error, EvolverDoc, sameModels, samePolicy, stale, transition,
  type Attempt, type EvolverDeps, type EvolverModels, type EvolverRun, type EvolverState,
} from "./evolver-state.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";

export type Snapshot = { doc: EvolverState; state: Readonly<KuloDurableState>; assistant: Readonly<AssistantDurableState> };
export type Evidence = { rows: SorterHistoryEntry[]; models?: EvolverModels };
export const getRun = (doc: EvolverState, id: string) => {
  const run = Object.hasOwn(doc.runs, id) && doc.runs[id];
  if (!run) throw stale();
  return run;
};

// Reuse the durable call journal. A running sibling has first claim on the
// rest of its authorized comparison, even while waiting for its next receipt.
export function remainingScheduledCalls(doc: EvolverState, scheduleId: string, currentId?: string) {
  const cap = getRun(doc, scheduleId).scope.maxTotalCalls;
  if (cap === undefined) return Infinity;
  if (!Number.isSafeInteger(cap) || cap < 4) throw stale();
  let remaining = cap;
  for (const run of Object.values(doc.runs)) {
    if (run.scheduleId !== scheduleId) continue;
    remaining -= run.phase === "running" && run.id !== currentId ?
      Math.max(run.attempts.length, run.samples.length * 2 + 2) : run.attempts.length;
  }
  return remaining;
}

export function verifyRun(run: EvolverRun, snapshot: Snapshot, proof: Evidence, now: number) {
  const { doc, state, assistant } = snapshot;
  if (!enabled(state)) throw disabled();
  const active = activeRun(doc, run.scope.appId);
  const signedBaseline = run.kind !== "experiment" ||
    (active?.id === run.previousId && samePolicy(run.baseline, active?.candidate ?? SORTER_BASELINE));
  if (accessTopic(state, run.conversationId) !== run.topicId || run.binding !== bindingVersion(state) ||
    run.preferenceVersion !== preferenceVersion(assistant, run.scope.appId, now) ||
    (run.scheduleId && doc.runs[run.scheduleId]?.phase !== "scheduled") ||
    !samePolicy(run.vendor, SORTER_BASELINE) || !signedBaseline) throw stale();
  if (run.phase !== "scheduled" && now >= run.expiresAt) throw stale();
  if (run.models && (!proof.models || !sameModels(run.models, proof.models)))
    throw error("模型或连接配置与原申请不一致，本次授权已失效。");
  return verifySamples(run, proof.rows, doc, assistant, now);
}

export function assertFreshValidation(run: EvolverRun, doc: EvolverState) {
  const held = new Set(run.samples.filter(s => s.split === "validation").map(s => s.group));
  if (Object.values(doc.runs).some(other => other.id !== run.id &&
    (other.attempts.length || other.phase === "running") && other.samples.some(s => held.has(s.group)))) throw stale();
}

function nonnegative(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

async function abortable<T>(job: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try { return await Promise.race([job, aborted]); }
  finally { signal.removeEventListener("abort", cancel); }
}

export class EvolverRuntime {
  constructor(readonly host: EvolverDeps) {}
  readonly #calls = new SerialQueue();
  readonly #waiting = new Map<string, "foreground" | "other_trial">();
  readonly controllers = new Map<string, AbortController>();
  closed = false;
  now = () => this.host.now?.() ?? Date.now();
  waitingFor(id: string) { return this.#waiting.get(id); }

  commit<T>(fn: (snapshot: Snapshot) => T): Promise<T> {
    return this.host.getHarness().commit(async tx => {
      const doc = await tx.doc(EvolverDoc) as EvolverState;
      const state = await tx.doc(KuloStateDoc), assistant = await tx.doc(AssistantDoc);
      return fn({ doc, state, assistant });
    }, BG);
  }

  async read(): Promise<Snapshot> {
    const h = this.host.getHarness();
    const [doc, state, assistant] = await Promise.all([
      h.snapshot(EvolverDoc, BG), h.snapshot(KuloStateDoc, BG), h.snapshot(AssistantDoc, BG),
    ]);
    if (doc && state && assistant) return { doc, state, assistant };
    return this.commit(snapshot => plainJson(snapshot));
  }

  async evidence(run: EvolverRun): Promise<Evidence> {
    const rows = run.samples.length ? await this.host.ledger.sorterHistory({
      digestIds: run.samples.map(ref => ref.digestId), appIds: [run.scope.appId], limit: run.samples.length,
    }) : [];
    const models = run.models && await this.host.resolveModels(run.pinnedInstructions !== undefined);
    return { rows, models };
  }

  #assertRunning(current: EvolverRun, authorized: EvolverRun) {
    if (this.closed || current.phase !== "running" || decisionProof(current) !== decisionProof(authorized)) throw stale();
  }

  // Wait outside the Harness transaction. Foreground work never waits for
  // this queue, and waiting does not extend a trial's wall-clock deadline.
  async #waitForIdle(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.host.isForegroundBusy?.()) return;
    this.#waiting.set(id, "foreground");
    try { do { await delay(250, undefined, { signal }); } while (this.host.isForegroundBusy()); }
    finally { this.#waiting.delete(id); }
  }

  #enqueue(run: EvolverRun, request: Inference, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.#calls.pending) this.#waiting.set(run.id, "other_trial");
    return abortable(this.#calls.run(() => {
      this.#waiting.delete(run.id);
      return this.#invoke(run, request, signal);
    }), signal);
  }

  // Authorizations and charges are recorded before an outbound request. An
  // unacknowledged call stays in the budget even if it timed out or crashed.
  async #reserve(run: EvolverRun, request: Inference, signal: AbortSignal) {
    await this.#waitForIdle(run.id, signal);
    const { role, policyVersion, digestId } = request, model = run.models![role];
    if (!model || (run.pinnedInstructions !== undefined && role === "evolver")) throw stale();
    const proof = await abortable(this.evidence(run), signal);
    return this.commit(snapshot => {
      const current = getRun(snapshot.doc, run.id);
      signal.throwIfAborted();
      this.#assertRunning(current, run);
      verifyRun(current, snapshot, proof, this.now());
      if (this.host.isForegroundBusy?.()) return;
      if (current.attempts.length >= current.scope.maxCalls) throw error("已达到本轮调用上限。");
      if (current.scheduleId && remainingScheduledCalls(snapshot.doc, current.scheduleId, current.id) <= 0) {
        throw error("周期复盘已达到累计调用上限。");
      }
      const attempt: Attempt = { role, model, at: this.now() };
      if (policyVersion) attempt.policyVersion = policyVersion;
      if (digestId) attempt.digestId = digestId;
      current.attempts.push(attempt);
      return current.attempts.length - 1;
    });
  }

  async #invoke(run: EvolverRun, request: Inference, signal: AbortSignal) {
    const role = request.role, model = run.models![role];
    if (!model) throw stale();
    let index: number | undefined;
    do { index = await this.#reserve(run, request, signal); } while (index === undefined);
    signal.throwIfAborted();
    const userContent = this.host.redact(redactSensitiveText(redactSecrets(request.userContent)));
    const reply = await abortable(this.host.complete({
      role, model, bindingKey: run.models!.bindingKey, signal, pinnedTrial: run.pinnedInstructions !== undefined,
      beforeSend: async () => {
        // A conversation can start during provider setup or between retries.
        while (this.host.isForegroundBusy?.()) {
          await this.#waitForIdle(run.id, signal);
          const proof = await abortable(this.evidence(run), signal);
          const snapshot = await this.read();
          const current = getRun(snapshot.doc, run.id);
          this.#assertRunning(current, run);
          verifyRun(current, snapshot, proof, this.now());
        }
        signal.throwIfAborted();
      },
      systemPrompt: request.systemPrompt, userContent, maxTokens: request.maxTokens,
    }), signal);
    const actualModel = reply.model === model ? model : this.host.redact(reply.model).slice(0, 200);
    await this.commit(({ doc }) => {
      const item = getRun(doc, run.id).attempts[index];
      if (!item) throw stale();
      item.completedAt = this.now();
      item.actualModel = actualModel;
      if (nonnegative(reply.tokens)) item.tokens = reply.tokens;
      if (nonnegative(reply.costUSD)) item.costUSD = reply.costUSD;
    });
    if (reply.model !== model) throw error("实际执行模型与授权不一致，本次结果无效。");
    signal.throwIfAborted();
    return reply.text;
  }

  async execute(run: EvolverRun, parentSignal?: AbortSignal): Promise<EvolverRun> {
    const controller = new AbortController();
    this.controllers.set(run.id, controller);
    const deadline = AbortSignal.timeout(run.scope.timeoutSeconds * 1000);
    const signal = AbortSignal.any([controller.signal, deadline, ...(parentSignal ? [parentSignal] : [])]);
    try {
      const proof = await abortable(this.evidence(run), signal);
      const cases = verifyRun(run, await this.read(), proof, this.now());
      const result = await runExperiment(run.baseline, cases, q => this.#enqueue(run, q, signal), this.host.redact,
        run.replayOrder, run.pinnedInstructions);
      const finalProof = await abortable(this.evidence(run), signal);
      return await this.commit(snapshot => {
        const current = getRun(snapshot.doc, run.id);
        signal.throwIfAborted();
        this.#assertRunning(current, run);
        verifyRun(current, snapshot, finalProof, this.now());
        const { reason, ...report } = result;
        Object.assign(current, plainJson(report));
        transition(current, result.comparison?.eligible && result.advice ? "proposed" : "unchanged", this.now(), reason);
        return plainJson(current);
      });
    } catch (failure) {
      return await this.commit(({ doc, state }) => {
        const current = getRun(doc, run.id);
        if (current.phase === "running") {
          const interrupted = signal.aborted || this.closed || !enabled(state);
          const reason = deadline.aborted ? "达到本轮时限，已停止。" :
            interrupted ? (current.attempts.length ? "已中断，已发出的请求可能产生费用。" : "已中断，尚未发出模型请求。") :
            isKuloHttpError(failure) && failure.code === "evolver_conflict" ? failure.message :
            "模型暂不可用或没有返回有效的分拣结果，本轮已停止。";
          transition(current, interrupted ? "interrupted" : "failed", this.now(), reason);
        }
        return plainJson(current);
      });
    } finally {
      this.#waiting.delete(run.id);
      this.controllers.delete(run.id);
    }
  }
}
