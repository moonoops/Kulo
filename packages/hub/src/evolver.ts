import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { isSensitiveNotificationPayload, MainCheckinScheduleSpecSchema, redactSensitiveText } from "@kulo/protocol";
import { plainJson, SORTER_BASELINE } from "./assistant-state.js";
import { parseWithSchema } from "./core/validation.js";
import {
  allowedApp, asCase, DAY, diagnose, feedbackFor, ids, intIn, MAX_CASES, preferenceVersion, scopeFor, selectCases, verifySamples,
} from "./evolver-cases.js";
import { assertFreshValidation, EvolverRuntime, getRun, verifyRun, type Evidence, type Snapshot } from "./evolver-runtime.js";
import type { SorterPolicy } from "./evolver-scoring.js";
import {
  accessTopic, activeRun, bindingVersion, compatible, disabled, enabled, error, EvolverDoc, labelKey,
  makeEvolverCard, samePolicy, sourceKey, stale, transition, unavailable, usageText, verifiedCandidate,
  type EvolverDecision, type EvolverDeps, type EvolverInput, type EvolverRun, type EvolverState,
} from "./evolver-state.js";

export { EvolverDoc };
export type {
  EvolverAction, EvolverCard, EvolverCompletion, EvolverCompletionRequest, EvolverDecision, EvolverDeps,
  EvolverInput, EvolverModels, EvolverPhase, EvolverRole, EvolverRun, EvolverSchedule, EvolverState,
} from "./evolver-state.js";

const status = (r: EvolverRun) => ({ id: r.id, revision: r.revision, phase: r.phase });
const pending = (r: EvolverRun) => ["authorization", "proposed", "deferred"].includes(r.phase);
function retirePending(doc: EvolverState, appId: string, now: number) {
  for (const r of Object.values(doc.runs)) {
    if (r.scope.appId === appId && r.kind === "experiment" && pending(r)) {
      transition(r, "stale", now, "当前策略已变化，请重新核对对照方案。");
    }
  }
}
const hasAccess = (snapshot: Snapshot, conversationId: number) => {
  const topicId = accessTopic(snapshot.state, conversationId);
  if (!topicId) throw error("仅限 Kulo 主对话和 Evolver 直聊。", 403);
  return topicId;
};
const rollback = (doc: EvolverState, r: EvolverRun, now: number) => {
  const key = sourceKey(r.scope.appId), previous = r.previousId && doc.runs[r.previousId];
  if (doc.active[key] !== r.id) throw stale();
  delete doc.active[key];
  let version: string = SORTER_BASELINE.version;
  if (previous && compatible(previous, r.models?.orchestrator)) {
    doc.active[key] = previous.id;
    version = previous.candidate!.version;
  }
  transition(r, "rolled-back", now, `已回退到 ${version}，仅影响以后的分拣。`);
  retirePending(doc, r.scope.appId, now);
};

/**
 * A model may request a card, never authorize it. Only the Hub's authenticated
 * card handler calls decide(). No worker, assistant entry or schedule can
 * provide a replacement label, policy, recipient list or budget at approval.
 */
export class EvolverService {
  readonly #runtime: EvolverRuntime;
  readonly #jobs = new Set<Promise<unknown>>();
  constructor(private readonly host: EvolverDeps) {
    this.#runtime = new EvolverRuntime(host);
  }
  #now = () => this.#runtime.now();

  async start() {
    await this.#invalidate(true);
    await this.#checkPolicies();
  }
  async invalidateGrants() {
    await this.#invalidate(true, true);
  }
  async changed() {
    if (this.#runtime.closed) return;
    await this.#invalidate(false);
    await this.#checkPolicies();
  }
  async stop() {
    this.#runtime.closed = true;
    this.#runtime.controllers.forEach(c => c.abort());
    await this.drain();
  }
  async drain() { await Promise.all([...this.#jobs]); }
  async #track<T>(job: Promise<T>) {
    this.#jobs.add(job);
    try { return await job; }
    finally { this.#jobs.delete(job); }
  }

  async #invalidate(restarted: boolean, revoked = false) {
    const affected = await this.#runtime.commit(({ doc, state, assistant }) => {
      const stop: string[] = [], pause: string[] = [];
      const now = this.#now(), binding = bindingVersion(state);
      for (const r of Object.values(doc.runs)) {
        if (!pending(r) && r.phase !== "running" && r.phase !== "scheduled" && r.phase !== "registering") continue;
        const invalid = revoked || !enabled(state) || r.binding !== binding || accessTopic(state, r.conversationId) !== r.topicId ||
          !samePolicy(r.vendor, SORTER_BASELINE) || !allowedApp(assistant, r.scope.appId) ||
          r.preferenceVersion !== preferenceVersion(assistant, r.scope.appId, now);
        if (r.phase === "running" && (invalid || restarted)) {
          transition(r, "interrupted", now, "实验已中断，不会自动补跑。已发出的请求可能产生费用。");
          stop.push(r.id);
        } else if (r.phase === "scheduled" && invalid || r.phase === "registering" && (invalid || restarted)) {
          transition(r, "paused", now, "周期复盘已暂停，需重新确认。");
          pause.push(r.id);
        } else if (pending(r) && (invalid || r.expiresAt <= now)) transition(r, "stale", now, "授权已失效。");
      }
      return { stop, pause };
    });
    for (const id of affected.stop) this.#runtime.controllers.get(id)?.abort();
    for (const id of affected.pause) await this.host.pauseSchedule?.(id);
  }

  async #checkPolicies() {
    const { doc } = await this.#runtime.read();
    for (const id of Object.values(doc.active)) {
      const run = doc.runs[id];
      if (run) await this.getSorterPolicy(run.scope.appId);
    }
  }

  getSorterPolicy = async (appId?: string): Promise<SorterPolicy> => {
    if (!appId) return SORTER_BASELINE;
    const doc = await this.host.getHarness().snapshot(EvolverDoc, BG);
    const run = doc && activeRun(doc, appId);
    if (!run) return SORTER_BASELINE;
    const actual = this.host.getOrchestratorVersion ? await this.host.getOrchestratorVersion() : run.models?.orchestrator;
    if (!actual) return SORTER_BASELINE;
    if (compatible(run, actual)) return plainJson(run.candidate!);
    const changed = await this.#runtime.commit(({ doc }) => {
      const key = sourceKey(run.scope.appId);
      if (doc.active[key] !== run.id) return;
      delete doc.active[key];
      const current = getRun(doc, run.id);
      transition(current, "stale", this.#now(), "分拣基线、模型或验证记录已变化。先使用内置策略，旧版保留供复核。");
      retirePending(doc, run.scope.appId, this.#now());
      return plainJson(current);
    });
    if (changed) await this.#publish(changed);
    return SORTER_BASELINE;
  };

  eventsDeleted = async (eventIds: readonly string[]) => {
    if (!eventIds.length) return;
    const gone = new Set(eventIds);
    const deleted = await this.#runtime.commit(({ doc }) => {
      const remove = new Set<string>();
      for (const r of Object.values(doc.runs)) {
        if (r.samples.some(s => s.eventIds.some(id => gone.has(id)))) remove.add(r.id);
      }
      // A later strategy may include text learned from the deleted parent.
      let count;
      do {
        count = remove.size;
        for (const r of Object.values(doc.runs)) if (r.previousId && remove.has(r.previousId)) remove.add(r.id);
      } while (count !== remove.size);
      const pause: string[] = [];
      for (const id of remove) {
        const r = getRun(doc, id);
        if (r.phase === "scheduled" || r.phase === "registering") pause.push(id);
        for (const sample of r.samples) {
          const key = labelKey(sample.digestId);
          if (doc.labels[key] === id) delete doc.labels[key];
        }
        const key = sourceKey(r.scope.appId);
        if (doc.active[key] === id) delete doc.active[key];
        r.samples = [];
        for (const attempt of r.attempts) delete attempt.digestId;
        delete r.feedback;
        delete r.candidate;
        delete r.observations;
        delete r.comparison;
        delete r.advice;
        r.baseline = plainJson(r.vendor);
        transition(r, "stale", this.#now(), "关联材料已删除，本轮结果已清除。");
      }
      return { ids: [...remove], pause };
    });
    for (const id of deleted.ids) this.#runtime.controllers.get(id)?.abort();
    if (deleted.ids.length) await this.host.removeCards?.(deleted.ids);
    for (const id of deleted.pause) await this.host.pauseSchedule?.(id);
  };

  async #publish(run: EvolverRun, cid = run.conversationId) {
    if (this.#runtime.closed) return;
    const snapshot = await this.#runtime.read();
    const current = snapshot.doc.runs[run.id];
    if (!current || current.revision !== run.revision || !accessTopic(snapshot.state, cid)) return;
    if (current.phase === "interrupted" && current.binding !== bindingVersion(snapshot.state)) return;
    if (!enabled(snapshot.state) && !["adopted", "rolled-back", "stale"].includes(current.phase)) return;
    // Show examples to the owner only in the decision UI. Never return the
    // text to the chatting model or persist it alongside the case index.
    const examples = new Map<string, string>();
    if (current.phase === "proposed" || current.phase === "unchanged" ||
      (current.phase === "authorization" && current.kind === "feedback")) {
      const rows = await this.host.ledger.sorterHistory({
        appIds: [current.scope.appId], digestIds: current.samples.map(s => s.digestId), limit: current.samples.length,
      });
      const fresh = await this.#runtime.read();
      if (fresh.doc.runs[run.id]?.revision !== run.revision || !enabled(fresh.state)) return;
      for (const { row } of verifySamples(current, rows, fresh.doc, fresh.assistant, this.#now())) {
        const excerpt = row.events.map(e => e.body || e.title).join(" · ").replace(/\s+/g, " ").slice(0, 80);
        examples.set(row.digest.id, `「${this.host.redact(redactSensitiveText(excerpt))}」`);
      }
    }
    await this.host.publish({ ...makeEvolverCard(current, examples), conversationId: cid });
  }

  async propose(conversationId: number, sourceEntryId: number, input: EvolverInput) {
    if (this.#runtime.closed || !Number.isSafeInteger(sourceEntryId) || sourceEntryId < 1) throw stale();
    const snapshot = await this.#runtime.read(), { state, assistant, doc } = snapshot;
    const topicId = hasAccess(snapshot, conversationId), now = this.#now();
    if (!enabled(state) && (topicId !== "root" || (input.action !== "rollback" && input.action !== "status"))) throw disabled();
    const apps = ids(input.appIds, 16), digestIds = ids(input.digestIds, MAX_CASES);
    if (input.action === "status") {
      const records = Object.values(doc.runs).filter(r => (!input.id || r.id === input.id) &&
        (!apps?.length || apps.includes(r.scope.appId)) && (r.conversationId === conversationId || r.phase === "adopted"));
      return {
        enabled: enabled(state), runs: records.reverse().slice(0, 20).map(r => ({
          ...status(r), kind: r.kind, appId: r.scope.appId, at: r.createdAt, usage: usageText(r),
          baseline: r.baseline.version, candidate: r.candidate?.version, current: activeRun(doc, r.scope.appId)?.id === r.id,
          summary: r.transitions.at(-1)?.reason,
        })),
      };
    }
    if (input.action === "rollback") {
      const current = Object.values(doc.active).filter(id => (!input.id || input.id === id) &&
        (!apps?.length || apps.includes(doc.runs[id]!.scope.appId)));
      if (current.length !== 1) throw error("请用当前生效的策略记录编号指定要回退的版本。");
      const r = getRun(doc, current[0]!);
      if (topicId !== "root" && r.conversationId !== conversationId) throw stale();
      await this.#publish(r, conversationId);
      return status(r);
    }
    if (input.action === "review") return this.#review(conversationId, input.id);
    const days = intIn(input.days, 30, 1, 3650);
    if (input.action === "diagnose") {
      const rows = await this.host.ledger.sorterHistory({ sinceMs: now - days * DAY, appIds: apps, digestIds, limit: 200 });
      const queued = digestIds ? [] : await this.host.ledger.listUndigestedEvents?.({ sinceMs: now - days * DAY, limit: 200 }) ?? [];
      const fresh = await this.#runtime.read();
      if (!enabled(fresh.state) || hasAccess(fresh, conversationId) !== topicId) throw disabled();
      const history = diagnose(rows, fresh.assistant, this.#now());
      const awaiting = queued.filter(e => allowedApp(fresh.assistant, e.appId) && !isSensitiveNotificationPayload(e) &&
        (!apps || apps.includes(e.appId)) && !e.messageMeta?.deleted && e.bodyPrunedAt == null)
        .slice(0, 20).map(e => ({ eventId: e.id, appId: e.appId, receivedAt: e.receivedAt }));
      return { history, awaiting, coverage: awaiting.length ? "已收到部分事件，尚未完成分拣。" :
        history.length ? "已保存的分拣记录，未确认的静默只供抽查。" : "没有可用记录，请先核对来源权限和同步状态。" };
    }
    if (input.action !== "feedback" && input.action !== "schedule" && input.action !== "experiment") {
      throw error("请使用原会话的确认卡作出决定。", 403);
    }
    if (input.action === "feedback" && digestIds?.length !== 1) throw error("纠正需要一条分拣记录。");
    if (input.action === "schedule" && (digestIds?.length || !this.host.schedule || !this.host.pauseSchedule)) {
      throw error("周期复盘需要调度服务和按来源限定的范围。");
    }
    if (apps?.length !== 1 && !digestIds?.length) throw error("请指定一个获准的来源。");
    const rows = input.action === "schedule" ? [] : await this.host.ledger.sorterHistory({
      sinceMs: now - days * DAY, appIds: apps, digestIds, limit: 200,
    });
    const appId = apps?.[0] ?? rows[0]?.digest.appId;
    if (!appId || (apps && apps.length !== 1) || rows.some(r => r.digest.appId !== appId) ||
      (digestIds && rows.length !== digestIds.length)) throw unavailable();
    const scope = scopeFor(input, appId), preference = preferenceVersion(assistant, appId, now);
    const previous = input.action === "experiment" ? activeRun(doc, appId) : undefined;
    const run: EvolverRun = {
      id: `evo-${randomUUID()}`, revision: 0, phase: "authorization", kind: input.action,
      sourceEntryId, topicId, conversationId, createdAt: now, expiresAt: now + DAY, scope,
      binding: bindingVersion(state), preferenceVersion: preference, vendor: SORTER_BASELINE,
      baseline: previous?.candidate ?? SORTER_BASELINE, previousId: previous?.id,
      attempts: [], samples: [], transitions: [],
    };
    if (input.action === "feedback") {
      const entry = rows[0] && asCase(rows[0], doc, assistant, now);
      if (!entry) throw error("这条记录缺少可复核的语义判断。先核对同步、订阅和投递状态。");
      run.feedback = feedbackFor(entry.row, input);
      run.samples = [entry.ref];
    } else {
      run.models = await this.host.resolveModels();
      if (input.action === "schedule") {
        run.schedule = parseWithSchema(MainCheckinScheduleSpecSchema, input.schedule, { message: "复盘时间或时区无效。" });
      } else {
        run.samples = selectCases(rows, doc, assistant, scope, now, run.models.orchestrator);
        if (!run.samples.length) return {
          phase: "unchanged", reason: "当前模型下没有已确认的语义误判。先核对来源、投递和纠正记录。未发起试验。", calls: 0,
        };
      }
    }
    transition(run, "authorization", now);
    const saved = await this.#runtime.commit(fresh => {
      verifyRun(run, fresh, { rows, models: run.models }, this.#now());
      fresh.doc.runs[run.id] = plainJson(run);
      return plainJson(run);
    });
    await this.#publish(saved);
    return status(saved);
  }

  async #review(cid: number, id?: string) {
    const run = getRun((await this.#runtime.read()).doc, id ?? "");
    if (run.conversationId !== cid || !pending(run)) throw stale();
    const proof = await this.#runtime.evidence(run);
    const fresh = await this.#runtime.commit(snapshot => {
      const current = getRun(snapshot.doc, run.id);
      if (current.revision !== run.revision) throw stale();
      verifyRun(current, snapshot, proof, this.#now());
      transition(current, current.phase === "authorization" ? "authorization" : "proposed", this.#now(), current.comparison?.reason);
      return plainJson(current);
    });
    await this.#publish(fresh);
    return status(fresh);
  }

  #cardRun(snapshot: Snapshot, decision: EvolverDecision) {
    const { id, revision, action, conversationId } = decision;
    const topicId = hasAccess(snapshot, conversationId), run = getRun(snapshot.doc, id);
    if (run.revision !== revision || (run.conversationId !== conversationId && !(action === "rollback" && topicId === "root")) ||
      !makeEvolverCard(run).actions.includes(action)) throw stale();
    if (action !== "rollback" && !enabled(snapshot.state)) throw disabled();
    return run;
  }

  async decide(decision: EvolverDecision) {
    if (this.#runtime.closed) throw stale();
    const shown = this.#cardRun(await this.#runtime.read(), decision);
    const needsEvidence = decision.action === "authorize" || decision.action === "adopt";
    const proof: Evidence = needsEvidence ? await this.#runtime.evidence(shown) : { rows: [] };
    const result = await this.#runtime.commit(snapshot => {
      const r = this.#cardRun(snapshot, decision), { doc } = snapshot, now = this.#now();
      if (needsEvidence) {
        try { verifyRun(r, snapshot, proof, now); }
        catch (cause) {
          if (!(cause instanceof Error && "code" in cause && cause.code === "evolver_conflict")) throw cause;
          transition(r, "stale", now, cause.message);
          return plainJson(r);
        }
      }
      switch (decision.action) {
        case "authorize":
          if (r.kind === "feedback") {
            doc.labels[labelKey(r.samples[0]!.digestId)] = r.id;
            transition(r, "recorded", now, "已记录纠正。不会自动发起试验。");
          } else if (r.kind === "schedule") {
            transition(r, "registering", now);
          } else {
            assertFreshValidation(r, doc);
            transition(r, "running", now, "已开始隔离回放。");
          }
          break;
        case "adopt":
          if (!verifiedCandidate(r)) throw stale();
          transition(r, "adopted", now, "已采纳。");
          doc.active[sourceKey(r.scope.appId)] = r.id;
          retirePending(doc, r.scope.appId, now);
          break;
        case "reject":
          transition(r, "rejected", now, "已拒绝，保留当前策略。");
          break;
        case "defer":
          transition(r, "deferred", now, "已暂缓。可在有效期内重新核对后决定。");
          break;
        case "rollback":
          rollback(doc, r, now);
          break;
      }
      return plainJson(r);
    });
    if (result.phase === "registering") {
      const ready = await this.#register(result);
      await this.#publish(ready);
      return status(ready);
    }
    if (result.phase === "running") {
      const job = this.#runtime.execute(result).then(completed => this.#publish(completed)).catch(() => {
        // Policy state is already durable. A failed card delivery can be
        // reissued with review and must never repeat inference or adoption.
        console.warn("[Evolver] Failed to persist or deliver experiment result");
      });
      void this.#track(job);
    } else {
      await this.#publish(result, decision.conversationId);
      if (result.phase === "stale") throw stale();
    }
    return status(result);
  }

  async #register(r: EvolverRun) {
    try {
      if (!r.schedule || !this.host.schedule || !this.host.pauseSchedule) throw stale();
      await this.host.schedule({
        id: r.id, version: r.revision, sourceEntryId: r.sourceEntryId, conversationId: r.conversationId,
        topicId: r.topicId, schedule: r.schedule,
      });
      const proof = await this.#runtime.evidence(r);
      return await this.#runtime.commit(snapshot => {
        const current = getRun(snapshot.doc, r.id);
        if (current.phase !== "registering" || r.revision !== current.revision) throw stale();
        verifyRun(current, snapshot, proof, this.#now());
        transition(current, "scheduled", this.#now(), "周期复盘已启用。只有值得处理的变化会通知。");
        return plainJson(current);
      });
    } catch (cause) {
      await this.#runtime.commit(({ doc }) => {
        const current = getRun(doc, r.id);
        if (current.phase === "registering") transition(current, "failed", this.#now(), "未能启用周期复盘，请重新安排。");
      });
      await this.host.pauseSchedule?.(r.id);
      throw cause;
    }
  }

  async periodic(id: string, occurrenceId: string, signal?: AbortSignal): Promise<{ summary: string; cost?: number }> {
    if (this.#runtime.closed || !occurrenceId || occurrenceId.length > 256) throw stale();
    signal?.throwIfAborted();
    const initial = await this.#runtime.read();
    if (!enabled(initial.state)) throw disabled();
    const plan = getRun(initial.doc, id);
    if (plan.phase !== "scheduled" || plan.kind !== "schedule") throw stale();
    const proof = await this.#runtime.evidence(plan);
    verifyRun(plan, initial, proof, this.#now());
    const { scope } = plan;
    const rows = await this.host.ledger.sorterHistory({
      sinceMs: this.#now() - scope.days * DAY, appIds: [scope.appId], limit: 200,
    });
    const { created, run } = await this.#runtime.commit(snapshot => {
      signal?.throwIfAborted();
      const now = this.#now(), { doc, assistant } = snapshot;
      const current = getRun(doc, id);
      if (current.phase !== "scheduled" || current.revision !== plan.revision) throw stale();
      verifyRun(current, snapshot, proof, now);
      const previous = Object.values(doc.runs).find(r => r.scheduleId === id && r.occurrenceId === occurrenceId);
      if (previous) return { created: false, run: plainJson(previous) };
      const samples = selectCases(rows, doc, assistant, scope, now, current.models!.orchestrator);
      const active = activeRun(doc, scope.appId);
      const child: EvolverRun = {
        ...plainJson(current), id: `evo-${randomUUID()}`, revision: 0, createdAt: now, expiresAt: now + DAY,
        kind: "experiment", scheduleId: id, occurrenceId, samples, attempts: [], transitions: [],
      };
      child.baseline = plainJson(active?.candidate ?? SORTER_BASELINE);
      if (active) child.previousId = active.id;
      else delete child.previousId;
      delete child.schedule;
      assertFreshValidation(child, doc);
      if (!samples.some(s => s.split === "validation")) transition(child, "unchanged", now, "没有新的独立对照或已确认误判。");
      else transition(child, "running", now, "周期复盘中。");
      doc.runs[child.id] = child;
      return { created: true, run: plainJson(child) };
    });
    const result = created && run.phase === "running" ? await this.#track(this.#runtime.execute(run, signal)) : run;
    if (created && result.phase === "proposed") await this.#publish(result);
    const summary = result.transitions.at(-1)?.reason ?? "本轮已处理。";
    if (["failed", "interrupted", "stale"].includes(result.phase)) throw error(summary);
    const cost = result.attempts.every(a => a.costUSD !== undefined) ?
      result.attempts.reduce((sum, a) => sum + a.costUSD!, 0) : undefined;
    return { summary, cost };
  }
}
