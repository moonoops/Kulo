import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type { MainCheckinScheduleSpec } from "@kulo/protocol";
import type { AssistantLedger } from "./assistant-ledger.js";
import { SORTER_BASELINE } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import type { Comparison, ExpectedResult, ReplayAnswer, SorterPolicy } from "./evolver-scoring.js";
import { planVersion } from "./ongoing-plan.js";
import { isActiveRootConversation, type KuloDurableState } from "./state.js";

export type EvolverAction = "authorize" | "adopt" | "reject" | "defer" | "rollback" | "stop";
export type EvolverCard = {
  conversationId: number; id: string; revision: number; proof: string; title: string; summary: string; actions: EvolverAction[];
};
export type EvolverDecision = Pick<EvolverCard, "conversationId" | "id" | "revision"> & { action: EvolverAction; proof?: string };
export type EvolverInput = {
  action: "observe" | "diagnose" | "feedback" | "experiment" | "status" | "review" | "rollback" | "schedule";
  appIds?: string[]; digestIds?: string[]; days?: number; includeDeliveryReplies?: boolean; expectedRuleIds?: string[]; expectedNotify?: boolean;
  maxCalls?: number; maxTotalCalls?: number; maxCostUSD?: number; timeoutSeconds?: number; id?: string; schedule?: MainCheckinScheduleSpec;
  candidateInstructions?: string;
};
export type EvolverRole = "evolver" | "orchestrator" | "kulo";
export type EvolverModels = { kulo: string; orchestrator: string; evolver?: string; bindingKey?: string; sorterBindingKey?: string; destinations?: string };
export type SorterVersion = { model: string; sorterBindingKey?: string; legacy?: EvolverModels; legacyBinding?: string };
export type EvolverCompletionRequest = {
  role: EvolverRole; model: string; bindingKey?: string; systemPrompt: string; userContent: string;
  signal: AbortSignal; maxTokens: number;
  pinnedTrial?: boolean;
  beforeSend?(): Promise<void>;
};
export type EvolverCompletion = { text: string; model: string; tokens?: number; costUSD?: number };
export type EvolverSchedule = {
  id: string; version: number; sourceEntryId: number; topicId: string; conversationId: number; schedule: MainCheckinScheduleSpec;
};
export type EvolverDeps = {
  isForegroundBusy?(): boolean;
  observe?(cid: number, first: number, days: number, signal?: AbortSignal, includeDeliveryReplies?: boolean): Promise<{ grant?: string; result: unknown }>;
  getHarness(): Harness;
  ledger: Pick<AssistantLedger, "sorterHistory" | "lastPolicyDispatch"> & Partial<Pick<AssistantLedger, "listUndigestedEvents">>;
  resolveModels(pinnedTrial?: boolean): Promise<EvolverModels>;
  getOrchestratorVersion?(legacy?: boolean): Promise<SorterVersion | string | undefined>;
  complete(request: EvolverCompletionRequest): Promise<EvolverCompletion>;
  publish(card: EvolverCard): Promise<void>;
  reviewFailures?(conversationId: number): Promise<Map<string, { revision: number; error: string }>>;
  removeCards?(ids: readonly string[]): Promise<void>;
  reconcileCards?(): Promise<void>;
  schedule?(input: EvolverSchedule): Promise<void>;
  pauseSchedule?(id: string): Promise<void>;
  redact(text: string): string;
  now?(): number;
};
export type EvolverScope = { appId: string; days: number; maxCalls: number; maxTotalCalls?: number; timeoutSeconds: number };
export type Sample = {
  digestId: string; eventIds: string[]; at: number; group: string; fingerprint: string;
  split: "development" | "validation" | "audit";
  labelId?: string;
};
export type Attempt = {
  role: EvolverRole; model: string; at: number; policyVersion?: string; digestId?: string;
  completedAt?: number; actualModel?: string; tokens?: number; costUSD?: number;
};
export type ReplayRecord = {
  digestId: string; rulesOnly: ReplayAnswer; baseline: ReplayAnswer; candidate: ReplayAnswer;
};
export type EvolverPhase = "authorization" | "running" | "recorded" | "registering" | "scheduled" | "paused" | "proposed"
  | "deferred" | "adopted" | "rolled-back" | "rejected" | "stale" | "interrupted" | "failed" | "unchanged";
export type EvolverRun = {
  id: string; revision: number; phase: EvolverPhase; kind: "feedback" | "experiment" | "schedule";
  conversationId: number; topicId: string; sourceEntryId: number; createdAt: number; expiresAt: number;
  scope: EvolverScope; binding: string; preferenceVersion: string; models?: EvolverModels;
  vendor: SorterPolicy; baseline: SorterPolicy; previousId?: string; candidate?: SorterPolicy;
  samples: Sample[]; feedback?: ExpectedResult; schedule?: MainCheckinScheduleSpec;
  scheduleId?: string; occurrenceId?: string;
  pinnedInstructions?: string; stoppedByOwner?: boolean;
  replayOrder?: "alternating-v1";
  attempts: Attempt[]; observations?: ReplayRecord[]; comparison?: Comparison; advice?: string;
  transitions: { at: number; phase: EvolverPhase; reason?: string }[];
};
export type EvolverState = {
  runs: Record<string, EvolverRun>;
  // One active policy per app on this Hub. No cross-app authorization.
  active: Record<string, string>;
  // A verified upgrade must not mutate the signed run or invalidate its rollback card.
  verifiedSorters?: Record<string, { proof: string; key: string }>;
  labels: Record<string, string>;
};

export const EvolverDoc = defineDoc<EvolverState & JsonObject>({
  kind: "kulo.evolver", version: 1, scope: "session",
  initial: () => ({ runs: {}, active: {}, labels: {} }) as EvolverState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export const error = (message: string, status = 409) => new KuloHttpError(status, "evolver_conflict", message);
export const disabled = () => error("Evolver 已关闭。已采纳的策略仍可通过原卡片或 Kulo 回退。", 403);
export const unavailable = () => error("来源已停用、权限不足或样本不完整，无法回放。", 403);
export const stale = (reason = "这次授权已失效。请重新检查模型、来源、样本和策略版本。") => error(reason);
export const sourceKey = (appId: string) => planVersion(["sorter", appId]);
export const labelKey = (digestId: string) => planVersion(["feedback", digestId]);
export const activeRun = (doc: EvolverState, appId: string) => doc.runs[doc.active[sourceKey(appId)] ?? ""];
export const candidateVersion = (baseline: SorterPolicy, instructions: string) =>
  "personal-" + planVersion([baseline.version, instructions]);
export const samePolicy = (a: SorterPolicy, b: SorterPolicy) =>
  a.version === b.version && a.instructions === b.instructions;
// Validate the saved execution receipts on activation and after an upgrade.
// Rechecking a policy must not dispatch another paid replay.
export function verifiedCandidate(run: EvolverRun) {
  const { models, baseline, candidate, attempts, samples, observations, comparison } = run;
  const pinned = run.pinnedInstructions !== undefined;
  const firstReplay = pinned ? 0 : 1;
  if (pinned && (run.scheduleId || run.schedule || run.replayOrder !== "alternating-v1" ||
    candidate?.instructions !== run.pinnedInstructions || run.pinnedInstructions === baseline.instructions)) return false;
  if (run.kind !== "experiment" || !models || !candidate?.instructions || !run.advice ||
    !samePolicy(run.vendor, SORTER_BASELINE) || candidate.version !== candidateVersion(baseline, candidate.instructions) ||
    !comparison?.eligible || comparison.validation < 2 || comparison.validationCandidate <= comparison.validationBaseline ||
    comparison.candidate.correct <= comparison.baseline.correct || !samples.length || observations?.length !== samples.length ||
    attempts.length !== samples.length * 2 + firstReplay + 1 || attempts.length > run.scope.maxCalls ||
    (!pinned && attempts[0]?.role !== "evolver") || attempts.at(-1)?.role !== "kulo" ||
    attempts.some(a => a.completedAt == null || !a.model || a.model !== models[a.role] || a.actualModel !== a.model)) return false;
  if (run.replayOrder !== undefined && run.replayOrder !== "alternating-v1") return false;
  return samples.every(({ digestId }, i) => {
    const offset = run.replayOrder === "alternating-v1" ? i % 2 : 0;
    const start = firstReplay + i * 2;
    const row = observations[i], a = attempts[start + offset], b = attempts[start + 1 - offset];
    return row?.digestId === digestId && a?.role === "orchestrator" && b?.role === "orchestrator" &&
      a.digestId === digestId && b.digestId === digestId &&
      a.policyVersion === baseline.version && row.baseline.policyVersion === baseline.version &&
      b.policyVersion === candidate.version && row.candidate.policyVersion === candidate.version;
  });
}
export function sorterKey(doc: EvolverState, run: EvolverRun) {
  if (run.models?.sorterBindingKey !== undefined) return run.models.sorterBindingKey;
  const receipt = doc.verifiedSorters?.[run.id];
  if (receipt) return receipt.proof === decisionProof(run) ? receipt.key : "";
}
export function compatible(doc: EvolverState, run: EvolverRun, current: SorterVersion | undefined) {
  const saved = run.models;
  if (!current || !saved?.bindingKey || run.phase !== "adopted" || saved.orchestrator !== current.model) return false;
  const key = sorterKey(doc, run);
  const bound = key !== undefined
    ? !!key && key === current.sorterBindingKey
    : !!current.legacy && sameModels(saved, current.legacy) &&
      (current.legacyBinding === undefined || current.legacyBinding === run.binding);
  return bound && verifiedCandidate(run);
}
export const sameModels = (a: EvolverModels, b: EvolverModels) =>
  a.evolver === b.evolver && a.orchestrator === b.orchestrator && a.kulo === b.kulo &&
  !!a.bindingKey && a.bindingKey === b.bindingKey && a.sorterBindingKey === b.sorterBindingKey && a.destinations === b.destinations;
export const bindingVersion = (state: Readonly<KuloDurableState>) =>
  planVersion(["orchestrator", "evolver"].map(id => {
    const member = state.workspaceAgents?.[id];
    return [id, member?.bindingRevision, member?.assistant, member?.enabled !== false];
  }));
export const enabled = (state: Readonly<KuloDurableState>) =>
  state.workspaceAgents?.evolver?.id === "evolver" && state.workspaceAgents.evolver.enabled !== false;
export function accessTopic(state: Readonly<KuloDurableState>, conversationId: number) {
  const key = String(conversationId), topicId = state.conversationToTopic?.[key];
  const topic = topicId && state.topics?.[topicId];
  if (!topic || topic.deletedAt != null || topic.archived || topic.archivedFromRoot || topic.conversationId !== conversationId ||
    state.conversationToTicket[key] || state.conversationToSubagent?.[key]) return;
  if (isActiveRootConversation(conversationId, state)) return topic.id;
  if (topic.id === state.workspaceAgents?.evolver?.topicId && topic.collaboration?.kind === "direct" &&
    topic.collaboration.members.length === 1 && topic.collaboration.members[0] === "evolver") return topic.id;
}
export function evolverDraftBinding(state: Readonly<KuloDurableState>, cid: number) {
  const topicId = accessTopic(state, cid);
  if (!topicId || topicId === "root" || !enabled(state) || state.topics?.[topicId]?.collaboration?.enabled === false) return;
  return { topicId, binding: `${topicId}:${state.workspaceAgents?.evolver?.bindingRevision ?? 1}` };
}
// Recheck when the card is appended, including reports without buttons.
// Re-enabling the reviewer cannot publish a previous binding's late result.
export function canPublishReview(state: Readonly<KuloDurableState>, run: EvolverRun, cid: number) {
  const topic = accessTopic(state, cid);
  if (!topic) return false;
  const original = cid === run.conversationId && topic === run.topicId;
  if (run.phase === "adopted" || run.phase === "rolled-back") return original || topic === "root";
  return original && enabled(state) && run.binding === bindingVersion(state);
}
export function transition(run: EvolverRun, phase: EvolverPhase, at: number, reason?: string) {
  run.revision++;
  run.phase = phase;
  run.transitions.push({ at, phase, ...(reason ? { reason } : {}) });
}

export function usageText(run: EvolverRun) {
  const calls = run.attempts;
  const tokens = calls.reduce((n, a) => n + (a.tokens ?? 0), 0);
  const cost = calls.reduce((n, a) => n + (a.costUSD ?? 0), 0);
  return [
    `已计入试验额度 ${calls.length}/${run.scope.maxCalls} 次，收到模型回执 ${calls.filter(a => a.completedAt !== undefined).length} 次`,
    !calls.some(a => a.tokens !== undefined) ? "用量未知" :
      calls.some(a => a.tokens === undefined) ? `已知 ${tokens} tokens` : `${tokens} tokens`,
    !calls.length || calls.some(a => a.costUSD === undefined) ? "费用未完整返回" : `$${cost.toFixed(4)}`,
  ].join("，");
}

export function armUsage(run: EvolverRun, policy: SorterPolicy) {
  const trials = run.attempts.filter(a => a.role === "orchestrator" && a.policyVersion === policy.version);
  const tokens = trials.some(a => a.tokens === undefined) ? "用量未知" :
    `${trials.reduce((n, a) => n + a.tokens!, 0)} tokens`;
  const ms = trials.reduce((n, a) => n + Math.max(0, (a.completedAt ?? a.at) - a.at), 0);
  return `${tokens}、${(ms / 1000).toFixed(2)} 秒`;
}

function scheduleText(schedule: MainCheckinScheduleSpec) {
  if (schedule.kind === "interval") return `每 ${schedule.everySeconds / 60} 分钟`;
  if (schedule.kind === "cron") return `${schedule.expr}（${schedule.timezone}）`;
  const days = schedule.kind === "daily" ? "每天" : schedule.daysOfWeek.map(day => "周" + "日一二三四五六"[day]).join("、");
  return `${days} ${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}（${schedule.timezone}）`;
}

function guidanceText(baseline: string, candidate: string) {
  // Quote literal text so line breaks in the guidance cannot impersonate the rest of the decision.
  return [`当前说明 · ${JSON.stringify(baseline)}`, `候选说明 · ${JSON.stringify(candidate)}`];
}

function authorizationText(r: EvolverRun, examples: ReadonlyMap<string, string>) {
  const { appId, days, maxCalls, timeoutSeconds } = r.scope;
  if (r.kind === "feedback") {
    const sample = r.samples[0]!, label = r.feedback!;
    const action = label.notify ? `提醒，匹配 ${label.ruleIds.join("、") || "常规提醒"}` : "静默";
    return `${appId} · ${new Date(sample.at).toLocaleString("zh-CN")} · ${examples.get(sample.digestId) ?? sample.digestId}\n应当${action}。仅保存纠正，回放另行确认。`;
  }
  const models = r.models!;
  const material = r.schedule
    ? `${scheduleText(r.schedule)}复盘最近 ${days} 天，最多 ${Math.floor((maxCalls - 2) / 2)} 组。每轮以当时生效的策略为对照。`
    : `最近 ${days} 天内选定 ${r.samples.length} 组，共 ${r.samples.reduce((n, s) => n + s.eventIds.length, 0)} 条，含 ${r.samples.filter(s => s.split === "audit").length} 组未标注抽查。`;
  return [
    `仅限 ${appId}。${material}`,
    ...(r.replayOrder ? ["每组使用相同输入，交替先测现行和候选分拣说明。核对漏报、误提醒、收件人及强制规则。"] : []),
    ...(r.pinnedInstructions !== undefined ? [
      ...guidanceText(r.baseline.instructions, r.pinnedInstructions),
      `只测试上面这版，不另行生成候选。脱敏事件、订阅和两版说明发给 ${models.orchestrator} 回放，${models.kulo} 只评议统计结果。`,
    ] : [`将脱敏事件与当时的订阅发给 ${models.orchestrator} 回放，开发样本与纠正发给 ${models.evolver} 提案。${models.kulo} 只评议统计结果。`]),
    models.destinations || "以上模型可能由云端服务提供。",
    `每轮最多 ${maxCalls} 次调用、${timeoutSeconds} 秒。` + (r.schedule ? (r.scope.maxTotalCalls == null ?
      "未设累计次数上限。" : `这项计划累计最多 ${r.scope.maxTotalCalls} 次，含失败与未收到回执的请求。`) : "") +
      "可能产生费用，无法保证金额封顶。不会真实投递。采纳另行确认。",
  ].join("\n");
}

// Tool retries in one user turn share a pending decision. Keep the original
// expiry and the actual card proof, including its ID and timestamps.
export function pendingCopies(doc: EvolverState, run: EvolverRun) {
  const key = (r: EvolverRun) => canonicalFingerprint([r.topicId, r.scope, r.binding, r.preferenceVersion,
    r.models, r.vendor, r.baseline, r.previousId, r.samples, r.schedule, r.replayOrder, r.pinnedInstructions]);
  return Object.values(doc.runs).filter(other => other.phase === "authorization" && other.kind === run.kind &&
    other.id !== run.id && other.conversationId === run.conversationId && other.sourceEntryId === run.sourceEntryId &&
    key(other) === key(run));
}

// The trusted host derives this from the same snapshot it displays. Include
// budget, source bindings, replay receipts and advice even if revision is stale.
export const decisionProof = (run: EvolverRun) => run.phase === "running"
  // The only live decision is to stop this run. A new receipt must not disable that button.
  ? canonicalFingerprint(["evolver-stop-v1", { ...run, attempts: [] }])
  : canonicalFingerprint(["evolver-decision-v1", run]);
export function acceptsDecision(run: EvolverRun | undefined, binding: { revision: number; proof?: string }, rollback: boolean) {
  if (!run || run.revision !== binding.revision) return false;
  if (binding.proof === undefined) return rollback && run.phase === "adopted";
  return binding.proof === decisionProof(run);
}
export function makeEvolverCard(r: EvolverRun, examples: ReadonlyMap<string, string> = new Map()): EvolverCard {
  const card: EvolverCard = { conversationId: r.conversationId, id: r.id, revision: r.revision, proof: decisionProof(r), title: "分拣复盘", summary: "", actions: [] };
  if (r.phase === "authorization") {
    card.title = r.kind === "feedback" ? "确认分拣纠正" : r.kind === "schedule" ? "允许周期复盘" : "允许本次隔离回放";
    card.summary = authorizationText(r, examples);
    card.actions = ["authorize", "reject"];
    return card;
  }
  if (r.phase === "running") {
    card.title = "停止本次分拣试验？";
    card.summary = `${r.scope.appId} · 仅停止这一轮，保留当前策略。已发出的请求仍可能计费。` +
      (r.scheduleId ? "周期计划保持不变。" : "");
    card.actions = ["stop"];
    return card;
  }
  if (r.phase === "adopted") {
    card.title = "已采纳分拣策略";
    card.summary = `${r.scope.appId} · ${r.candidate!.version}。可回退至 ${r.baseline.version}，仅影响之后的判断。`;
    card.actions = ["rollback"];
    return card;
  }
  const lines = [r.transitions.at(-1)?.reason ?? ""];
  if (r.phase === "proposed" || r.phase === "unchanged") {
    const c = r.comparison;
    if (c) {
      const show = (ids: string[]) => ids.slice(0, 2).map(id => {
        const row = r.observations?.find(item => item.digestId === id)!;
        const describe = (a: ReplayAnswer) => a.notify ? a.matchedRuleIds.join("、") || "提醒" : "静默";
        return `${examples.get(id) ?? id}（${describe(row.baseline)} → ${describe(row.candidate)}）`;
      }).join("、") || "无";
      lines.push(`${r.scope.appId} · ${r.baseline.version} → ${r.candidate!.version}`,
        `已确认 ${c.candidate.total} 组，正确数为简单规则 ${c.rulesOnly.correct}、现行 ${c.baseline.correct}、候选 ${c.candidate.correct}。独立样本 ${c.validation} 组。`,
        `改善 ${show(c.improved)}。退步 ${show(c.regressed)}。另有 ${c.unlabelledChanges.length} 组未标注变化。`,
        `误提醒 ${c.baseline.falseAlerts} → ${c.candidate.falseAlerts}，漏报 ${c.baseline.missed} → ${c.candidate.missed}。`,
        `回放合计 · 现行 ${armUsage(r, r.baseline)}，候选 ${armUsage(r, r.candidate!)}。`);
      if (r.phase === "proposed") lines.push(...guidanceText(r.baseline.instructions, r.candidate!.instructions));
      if (r.advice) lines.push(`Kulo 意见 · ${r.advice}`);
    }
    if (r.phase === "proposed") {
      card.title = "是否采纳分拣改进";
      card.actions = ["adopt", "reject", "defer"];
    }
  }
  if (r.attempts.length) lines.push(usageText(r));
  card.summary = lines.filter(Boolean).join("\n");
  return card;
}
