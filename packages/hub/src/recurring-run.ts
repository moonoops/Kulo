import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, JsonObject, RunningTask, TaskRuntime, Tx } from "@earendil-works/pi-durable";
import { MODEL_TIMEOUTS, type MainCheckinPausedReason, type OngoingTaskActionInput } from "@kulo/protocol";
import { chatProjectScope } from "./chat-project-scope.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import type { SchedulerHost } from "./main-checkin-scheduler.js";
import { publicationMemoryScopeInTx } from "./native-memory-scope.js";
import { planError, planVersion, reasonText, revisePlan } from "./ongoing-plan.js";
import {
  approvedResumeAt, computeNextMainCheckinRunAt, followingOccurrence, KuloMainCheckinsDoc,
  type StoredCheckin, type TaskCp, type TaskInput,
} from "./recurring-calendar.js";
import { appendXml, documentProof } from "./recurring-lark.js";
import {
  checkApprovedOrigin, KuloRecurringRunsDoc, requireApproval, selectedSteps,
  type ApprovedWork, type RecurringHost, type RecurringRun,
} from "./recurring-plan.js";
import { applyTopicPreview, summarizeTopicPreview } from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "./ui-cards.js";
import { recurringInput } from "./workspace-workflow.js";

type Checkin = StoredCheckin & { work: ApprovedWork };
const unknownWrite = "写入结果尚未核实，已暂停计划。请先查看目标文档，避免重复追加。";
const finished = () => ({ status: "terminal", outcome: { status: "completed", result: null } } as const);
const late = () => planError("已错过本轮执行时间，未继续操作。");
const message = (err: unknown, fallback: string) => err instanceof KuloHttpError ? err.message : fallback;

function pause(r: StoredCheckin, reason: MainCheckinPausedReason, detail: string) {
  r.enabled = false;
  r.pausedReason = reason;
  revisePlan(r).pauseReason = detail;
  delete r.activeTaskId;
  delete r.nextRunAt;
}

export async function controlApproved(tx: Tx, host: RecurringHost | undefined, r: StoredCheckin,
    input: Pick<OngoingTaskActionInput, "action" | "time" | "at">, now: number, reason: MainCheckinPausedReason) {
  const w = r.work!, { action } = input, p = revisePlan(r);
  if (action === "archive" || action === "restore") {
    p.archived = action === "archive";
    return false;
  }
  const originalAt = r.onceFor ?? r.nextRunAt ?? computeNextMainCheckinRunAt(r.schedule, now);
  const wasRunning = !!w.running;
  if (w.running) {
    if (!["pause", "stop", "cancel"].includes(action)) throw planError("本轮已经开始，请先停止本次执行。");
    const run = (await tx.doc(KuloRecurringRunsDoc)).runs[w.running];
    if (run?.status === "running") {
      run.status = "stopped";
      run.endedAt = now;
      if (run.source) {
        delete run.source.material;
        if (run.write?.verifiedAt) w.through = run.source.until;
      }
      if (run.write && !run.write.verifiedAt) {
        run.status = "uncertain";
        w.uncertain = run.id;
        run.error = unknownWrite;
      }
      r.lastRunAt = now;
      r.lastOutcome = "skipped_paused";
      w.latest = run.id;
    }
    delete w.running;
  }
  r.version++;
  r.updatedAt = now;
  delete r.activeTaskId;
  if (action === "pause" || action === "cancel" || action === "stop" && w.uncertain) {
    if (wasRunning) {
      const next = followingOccurrence(r.schedule, originalAt, now);
      if (next) w.resumeAt = next;
      delete r.onceFor;
    } else if (r.nextRunAt) {
      w.resumeAt = r.nextRunAt;
    }
    if (action === "cancel") p.cancelledAt = now;
    pause(r, reason, w.uncertain ? unknownWrite : reasonText[reason]);
    return true;
  }
  if (w.uncertain || w.revoked || w.completed || p.cancelledAt) throw planError(w.uncertain ? unknownWrite : "本计划已结束。");
  let at: number | undefined;
  if (action === "skip" || action === "stop") {
    at = followingOccurrence(r.schedule, originalAt, now);
    delete r.onceFor;
    if (!at || w.request.expiresAt !== undefined && at >= w.request.expiresAt) {
      w.completed = true;
      r.enabled = false;
      delete r.nextRunAt;
      return true;
    }
  } else if (action === "reschedule") {
    if (input.at === undefined || input.time) throw planError("请选择本次执行的具体时间。");
    const next = followingOccurrence(r.schedule, originalAt, originalAt);
    if (next && input.at >= next) throw planError("请将本次执行安排在下一周期前。");
    at = input.at;
    r.onceFor = originalAt;
    if (r.schedule.kind === "once") r.schedule.at = at;
  } else if (action === "resume") {
    at = approvedResumeAt(r, now);
    if (!at || at !== w.resumeAt) delete r.onceFor;
  } else {
    throw planError("当前计划不能执行此操作。");
  }
  if (!at || at <= now || w.request.expiresAt !== undefined && at >= w.request.expiresAt) throw planError("请选择授权期内的未来时间。");
  if (action === "resume" || action === "reschedule") {
    await requireApproval(tx, host, w.request, now, { work: w, originalAt: r.onceFor ?? at });
  }
  delete w.resumeAt;
  delete p.pauseReason;
  delete r.pausedReason;
  r.enabled = true;
  r.nextRunAt = at;
  return true;
}

async function publish(tx: Tx, r: Checkin, run: RecurringRun, text: string, at: number) {
  const topic = await checkApprovedOrigin(tx, r.work.request);
  if (!topic || !text.trim() || run.notificationEntryId) return false;
  let projectScope: string | null = null;
  if (topic.projectId != null) {
    try {
      projectScope = await chatProjectScope(tx, topic);
    } catch {
      const src = await tx.entry(r.work.request.sourceEntryId as EntryId);
      const saved = src && KuloUserEntry.is(src) && typeof src.data.projectScope === "string" ? src.data.projectScope : null;
      if (!saved) return false;
      projectScope = saved;
    }
  }
  const memoryScope = await publicationMemoryScopeInTx(tx);
  const entry = await tx.appendEntry(ContentPublicationEntry, r.boundConversationId as ConversationId, {
    data: compact({
      parts: [{ type: "markdown", partId: "scheduled-" + run.id, text }],
      fallbackText: text, createdAt: at, projectScope, memoryScope,
    }) as unknown as ContentPublicationData & JsonObject,
  });
  applyTopicPreview(topic, summarizeTopicPreview([{ role: "assistant", text, createdAt: at }]), at);
  run.notificationEntryId = Number(entry.id);
  return true;
}

async function bounded<T>(signal: AbortSignal, work: () => Promise<T>) {
  signal.throwIfAborted();
  let rejectOperation!: (err: unknown) => void;
  const stopped = new Promise<never>((_, reject) => { rejectOperation = reject; });
  const abort = () => rejectOperation(late());
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work(), stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function executeApproved(
  task: RunningTask<TaskInput, TaskCp, null>, rt: TaskRuntime<TaskInput, TaskCp, null, object>,
  ctx: Context, host: SchedulerHost, canRun: () => boolean,
) {
  const cp = task.state.checkpoint, { checkinId, planVersion: version, scheduledAtMs: due } = cp;
  const recurring = host.recurring;
  const current = async (tx: Tx) => {
    const r = (await tx.doc(KuloMainCheckinsDoc)).checkins[checkinId];
    if (r?.work && r.enabled && !r.plan?.cancelledAt && r.version === version && r.activeTaskId === Number(task.id) &&
        r.boundConversationId === Number(task.conversationId) && r.nextRunAt === due) return r as Checkin;
  };

  let work!: ApprovedWork, run!: RecurringRun, since = 0;
  await rt.commit(async tx => {
    const r = await current(tx);
    if (!r) return finished();
    const w = r.work, originalAt = r.onceFor ?? due;
    const id = planVersion([r.id, w.request.version, originalAt]);
    const { runs } = await tx.doc(KuloRecurringRunsDoc);
    const prior = runs[id];
    if (prior && (prior.status !== "running" || prior.version !== version || prior.scheduledAt !== due) ||
        w.running && (w.running !== id || !prior)) {
      pause(r, "owner_paused", "本轮已有执行记录，请先核对交付情况。");
      return finished();
    }
    runs[id] ??= {
      id, checkinId, version, requestVersion: w.request.version, scheduledAt: due, originalAt,
      startedAt: rt.now(), status: "running", steps: [],
    };
    w.running = id;
    work = cloneDurable(w);
    run = cloneDurable(runs[id]);
    since = w.through ?? r.createdAt;
    return undefined;
  }, ctx);
  if (!run) return;
  const p = work.request, access = work.account && recurring?.lark?.recurringAccess(work.account);
  // Reading back an already admitted append after a restart is safe even
  // when the ordinary execution window has elapsed. It grants no new write.
  const verifying = Boolean(run.write);
  const deadline = Math.min(p.expiresAt ?? Infinity, (verifying ? rt.now() : run.startedAt) + MODEL_TIMEOUTS.totalMs);
  const timeout = AbortSignal.timeout(Math.max(0, deadline - rt.now()));
  const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, timeout]) : timeout;
  const guard = async (tx: Tx, r: Checkin) => {
    if (!canRun() || rt.now() >= deadline || signal.aborted) throw late();
    const grants = await requireApproval(tx, recurring, p, rt.now(), { work: r.work, originalAt: run.originalAt });
    if (!canRun() || rt.now() >= deadline || signal.aborted) throw late();
    if (run.steps.some(s => s.status === "ready" && s.grant !== grants[s.index])) throw planError("前序成果的授权已改变。");
    return grants;
  };

  // Persist each admission before invoking the member/connector. A resumed
  // task may consume an existing result or verify a write, never append twice.
  const commit = async (update?: (active: RecurringRun, grants: string[]) => void) => {
    signal.throwIfAborted();
    let valid = false;
    await rt.commit(async tx => {
      const r = await current(tx);
      const active = (await tx.doc(KuloRecurringRunsDoc)).runs[run.id];
      if (!r || r.work.running !== run.id || active?.status !== "running") return undefined;
      const grants = await guard(tx, r);
      update?.(active, grants);
      run = cloneDurable(active);
      valid = true;
      return undefined;
    }, ctx);
    if (!valid) throw planError("本轮已停止或计划版本已改变。");
  };
  const authorize = () => commit();
  let failure: string | undefined, block = false;
  let fallback = "无法核对本轮授权。";
  let output = "";
  try {
    if (!run.write && run.startedAt - due >= (p.target ? 60_000 : 2 * 3_600_000)) throw late();
    await authorize();
    if (p.source && !run.source && !verifying) {
      fallback = "群消息未完整同步，未提交日报。";
      if (!access) throw planError("未找到授权的飞书连接。");
      const until = Math.floor(run.startedAt / 1000) * 1000;
      const source = await bounded(signal, () => access.read(p.source!.chatId, since, until, authorize));
      await commit(active => { active.source = source; });
    }

    for (const step of selectedSteps(work, run.originalAt)) {
      const { index, memberId, instruction, optional } = step;
      const prior = run.steps.find(s => s.index === index);
      if (verifying && !prior) throw planError(unknownWrite);
      if (prior) {
        if (prior.status === "started") throw planError("上次执行中断，无法核对成员的交付状态，未重复调用。");
        continue;
      }
      const grant = work.grants[index]!;
      if (work.account) {
        const account = await bounded(signal, () => recurring!.lark!.recurringAccount(work.account!.profile));
        if (account.fingerprint !== work.account.fingerprint) throw planError("飞书账号或权限已改变，请重新确认。");
      }
      fallback = "未能取得本轮成员交付的稿件。";
      const material = recurringInput(work, run, index);
      await commit((active, grants) => {
        const startedAt = rt.now();
        const authorized = grant === grants[index];
        if (!authorized && !optional) throw planError("本次成员授权已失效。");
        active.steps.push({ runId: active.id, index, memberId, grant, startedAt, ...(authorized
          ? { status: "started" as const } : { status: "skipped" as const, endedAt: startedAt, error: "可选成员授权已改变" }) });
      });
      if (run.steps.at(-1)?.status === "skipped") continue;
      let deliverable: string | undefined, cost: number | undefined, error: string | undefined, conflict = false;
      let restricted = false;
      try {
        const input = { requestId: p.requestId, version: p.version, evolverId: p.evolverId, runId: run.id, stepIndex: index,
          memberId, grant, instruction, material, signal };
        // Never place an unreviewed source or earlier draft in an ordinary
        // member's request, including when a resumed plan skips a step.
        const handoff = p.source && memberId !== "kulo" ? await bounded(signal, async () => {
          if (!recurring?.handoff) throw planError("Kulo 无法安全交接这次的材料。");
          return recurring.handoff(input);
        }) : undefined;
        if (handoff) {
          if (!handoff.material.trim()) throw planError("Kulo 无法安全交接这次的材料。");
          restricted = handoff.restricted;
          await handoff.assertCurrent();
        }
        const result = await bounded(signal, () => recurring!.execute(handoff ?
          { ...input, material: handoff.material, assertSource: handoff.assertCurrent } : input));
        await handoff?.assertCurrent();
        if (!result?.deliverable?.trim() || result.deliverable.length > 16_000 ||
            result.cost !== undefined && (!Number.isFinite(result.cost) || result.cost < 0)) throw Error("Invalid member result");
        deliverable = host.redact(result.deliverable).trim();
        if (!deliverable) throw Error("Empty member result");
        cost = handoff?.cost === undefined ? result.cost : (result.cost ?? 0) + handoff.cost;
      } catch (err) {
        ctx.abortSignal?.throwIfAborted();
        conflict = err instanceof KuloHttpError;
        error = host.redact(message(err, fallback));
      }
      await commit((active, grants) => {
        if (grants[index] !== grant) throw planError("成员授权已变更，迟到结果未使用。");
        const receipt = active.steps.at(-1);
        if (!receipt || receipt.index !== index || receipt.status !== "started") throw planError("成员执行记录已改变。");
        Object.assign(receipt, compact({
          status: error ? optional ? "skipped" : "failed" : "ready", endedAt: rt.now(), error, deliverable, cost, restricted: restricted || undefined,
        }));
        if (active.source) delete active.source.material;
      });
      if (error && !optional) {
        // Preserve an authorization failure through settlement so the plan is
        // suspended and the owner can see which approval must be renewed.
        if (conflict) throw planError(error);
        throw Error("Missing required step");
      }
    }
    output = recurringInput(work, run, p.steps.length) ?? "";
    if (!output) throw planError("本轮没有可核验的交付物。");
    if (run.steps.some(s => s.status === "skipped")) output += "\n\n本次未完成可选步骤，已保留前一步的稿件。";

    if (p.target) {
      fallback = "未能核对目标文档，未提交日报。";
      if (!access) throw planError("未找到授权的飞书连接。");
      const { documentId } = p.target;
      if (!run.write) {
        const before = await bounded(signal, () => access.inspect(documentId, authorize));
        const expected = documentProof(before.xml.trim() + appendXml(output));
        try {
          await bounded(signal, () => access.append(documentId, before.revision, output, () => commit(active => {
            if (active.write) throw planError(unknownWrite);
            active.write = { documentId, baseRevision: before.revision, expected, startedAt: rt.now() };
          })));
        } catch (err) {
          ctx.abortSignal?.throwIfAborted();
          if (!run.write) throw err;
          // The server may have committed the append before the disconnect.
          // Fall through to read-back with the persistently recorded proof.
        }
      }
      const after = await bounded(signal, () => access.inspect(documentId, authorize));
      if (!run.write || run.write.documentId !== documentId || after.revision <= run.write.baseRevision ||
          documentProof(after.xml) !== run.write.expected) throw planError(unknownWrite);
      await commit(active => {
        active.write!.verifiedRevision = after.revision;
        active.write!.verifiedAt = rt.now();
      });
    }
  } catch (err) {
    ctx.abortSignal?.throwIfAborted();
    failure = signal.aborted ? late().message : host.redact(message(err, fallback));
    block = signal.aborted || err instanceof KuloHttpError;
  }

  let published = false;
  await rt.commit(async tx => {
    const r = await current(tx);
    const active = (await tx.doc(KuloRecurringRunsDoc)).runs[run.id];
    if (!r || r.work.running !== run.id || active?.status !== "running") return finished();
    const w = r.work, now = rt.now();
    if (!failure) {
      try { await guard(tx, r); }
      catch (err) { failure = host.redact(message(err, "本次授权已变更。")); block = true; }
    }
    if (active.write && !active.write.verifiedAt) {
      w.uncertain = active.id;
      failure = unknownWrite;
      block = true;
    }
    active.status = w.uncertain ? "uncertain" : failure ? "failed" : "completed";
    active.endedAt = now;
    if (failure) active.error = failure;
    if (active.source) {
      delete active.source.material;
      if (!failure) w.through = active.source.until;
    }
    w.latest = active.id;
    delete w.running;
    delete r.onceFor;
    r.updatedAt = r.lastRunAt = now;
    r.lastOutcome = failure ? "failed" : "completed";
    r.lastOccurrenceAt = due;
    (await tx.doc(KuloMainCheckinsDoc)).revision++;
    if (failure || p.notify === "always") {
      const text = failure ? r.title + "未完成。" + failure : output;
      published = await publish(tx, r, active, host.redact(text), now);
    }
    const next = followingOccurrence(r.schedule, active.originalAt, now);
    if (block) {
      if (next) w.resumeAt = next;
      pause(r, "owner_paused", failure!);
      return finished();
    }
    if (!next || p.expiresAt !== undefined && next >= p.expiresAt) {
      w.completed = true;
      r.enabled = false;
      delete r.activeTaskId;
      delete r.nextRunAt;
      return finished();
    }
    r.nextRunAt = next;
    return { status: "sleeping", until: next, checkpoint: { ...cp, scheduledAtMs: next } };
  }, ctx);
  if (published) recurring?.onPublished?.(p.topicId);
  host.onCheckinsChanged?.();
}
