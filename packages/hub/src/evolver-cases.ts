import { isSensitiveNotificationPayload, MODEL_TIMEOUTS, type AssistantWatchRule } from "@kulo/protocol";
import { ruleVersion } from "./assistant-delivery.js";
import type { SorterHistoryEntry } from "./assistant-ledger.js";
import { matchesWatchRuleApp } from "./assistant-proactive.js";
import { prepareSorter } from "./assistant-sorter-input.js";
import { isAssistantAppActive, isHealthAppId, listEffectiveWatchRules, type AssistantDurableState } from "./assistant-state.js";
import type { ExpectedResult } from "./evolver-scoring.js";
import {
  error, labelKey, unavailable, stale, type EvolverInput, type EvolverRun, type EvolverScope, type EvolverState, type Sample,
} from "./evolver-state.js";
import { planVersion } from "./ongoing-plan.js";

export type Case = { ref: Sample; row: SorterHistoryEntry; expected?: ExpectedResult };
export const DAY = 86_400_000;
export const MAX_CASES = 16;

// Exclude sources governed by additional health/camera permissions. A
// notification grant does not authorize the release of these inputs.
export function allowedApp(doc: Readonly<AssistantDurableState>, appId: string) {
  return isAssistantAppActive(doc, appId) && appId !== "home-assistant" && !isHealthAppId(appId);
}
export function preferenceVersion(doc: Readonly<AssistantDurableState>, appId: string, now: number) {
  if (!allowedApp(doc, appId)) throw unavailable();
  const rules = listEffectiveWatchRules(doc.watchRules, now)
    .filter(rule => !rule.apps?.length || rule.apps.some(app => matchesWatchRuleApp(app, appId)))
    .map(rule => [ruleVersion(rule), rule.status, rule.plan?.pauseReason, rule.plan?.preferenceIds]);
  return planVersion([appId, doc.quietHours, rules,
    doc.backgroundModel.mode, doc.backgroundModel.revision]);
}

export function intIn(value: number | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw error(`请输入 ${min} 到 ${max} 的整数。`, 400);
  return value;
}
export function ids(values: string[] | undefined, limit: number) {
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || values.length > limit || values.some(id => typeof id !== "string" || !id.trim() ||
      id.length > 255 || /[\x00-\x1f\x7f]/u.test(id))) throw error("来源或记录编号不正确。", 400);
  return [...new Set(values)];
}
export function scopeFor(input: EvolverInput, appId: string): EvolverScope {
  if (input.maxCostUSD !== undefined) throw error("当前连接无法保证金额封顶。未启动实验，请保留原预算要求。");
  const total = input.maxTotalCalls === undefined ? undefined : intIn(input.maxTotalCalls, 0, 4, Number.MAX_SAFE_INTEGER);
  const perRound = intIn(input.maxCalls, 14, 4, 2 * MAX_CASES + 2);
  return {
    appId, days: intIn(input.days, 30, 1, 3650),
    maxCalls: Math.min(perRound, total ?? perRound),
    ...(total !== undefined && input.action === "schedule" ? { maxTotalCalls: total } : {}),
    timeoutSeconds: intIn(input.timeoutSeconds, MODEL_TIMEOUTS.totalMs / 1_000, 5, 600),
  };
}
export function rulesFor(row: SorterHistoryEntry): AssistantWatchRule[] {
  return row.decision.candidateRules ?? [];
}

function diagnostic(row: SorterHistoryEntry, doc: Readonly<AssistantDurableState>, now: number) {
  const d = row.decision, source = row.digest.appId;
  const eligible = new Map(listEffectiveWatchRules(doc.watchRules, now)
    .filter(r => r.status === "active" && !r.plan?.pauseReason).map(r => [r.id, ruleVersion(r)]));
  const valid = rulesFor(row).every(rule => eligible.get(rule.id) === ruleVersion(rule) &&
    (!d.ruleVersions?.[rule.id] || d.ruleVersions[rule.id] === ruleVersion(rule)));
  const intact = allowedApp(doc, source) && !!row.events.length && row.events.length === row.digest.eventIds.length &&
    row.events.every(e => e.appId === source && row.digest.eventIds.includes(e.id) && e.bodyPrunedAt == null && !e.messageMeta?.deleted &&
      !e.messageMeta?.backfill && !isSensitiveNotificationPayload(e));
  if (!intact || row.outcome === "invalid") return "unavailable";
  if (row.outcome === "failed" || row.recipients.some(r => r.outcome === "failed")) return "delivery-failed";
  if (row.outcome === "pending" || row.outcome === "unresolved") return "unresolved";
  if (d.rulesOnly || !d.modelVersion || !d.policyVersion || !d.candidateRules) return "no-semantic-decision";
  if (!valid) return "subscription-changed";
  if (row.digest.disposition === "notify_brain" && row.outcome === "suppressed") return "delivery-suppressed";
  return "semantic";
}

export function diagnose(rows: readonly SorterHistoryEntry[], assistant: Readonly<AssistantDurableState>, now: number) {
  const allowed = rows.filter(row => allowedApp(assistant, row.digest.appId));
  const silent = (row: SorterHistoryEntry) => row.digest.disposition === "archive" || row.digest.disposition === "noise";
  // Ensure at least some quiet rows are represented even after a burst of deliveries.
  const chosen = [...new Set([...allowed.slice(0, 24), ...allowed.filter(silent).slice(0, 6)])];
  return chosen.map(row => {
    const d = row.decision, stage = diagnostic(row, assistant, now);
    const info = { digestId: row.digest.id, appId: row.digest.appId, at: row.digest.createdAt, stage };
    if (stage === "unavailable") return info;
    return {
      ...info, silent: silent(row), disposition: row.digest.disposition, outcome: row.outcome, received: row.events.length,
      modelVersion: d.modelVersion, policyVersion: d.policyVersion, reason: d.reason,
      rules: rulesFor(row).map(rule => ({ id: rule.id, version: ruleVersion(rule),
        currentVersion: assistant.watchRules?.filter(r => r.id === rule.id).map(ruleVersion)[0] })),
      matchedRuleIds: d.matchedRuleIds ?? [], deterministicRuleIds: d.deterministicRuleIds ?? [],
      recipients: row.recipients.map(r => ({ topicId: r.topicId, ruleIds: r.ruleIds, outcome: r.outcome })),
    };
  });
}

export function reference(row: SorterHistoryEntry, doc: EvolverState): Sample {
  const event = row.events[0]!, digestId = row.digest.id;
  // Exclude the whole source thread from independent scoring if any of it
  // was used for development. Do not use a model-assigned situation label.
  const group = planVersion([event.appId, event.messageMeta?.chatId || event.threadHint || event.sender || event.nativeEventId,
    event.messageMeta?.threadId]);
  const fingerprint = planVersion([row.digest, row.events, row.decision, row.outcome, row.recipients]);
  const labelId = doc.labels[labelKey(digestId)];
  return {
    digestId, eventIds: row.digest.eventIds, at: row.digest.createdAt,
    group, fingerprint, split: "audit", ...(labelId ? { labelId } : {}),
  };
}

export function feedbackFor(row: SorterHistoryEntry, input: EvolverInput): ExpectedResult {
  const ruleIds = ids(input.expectedRuleIds, 128);
  if (!ruleIds) throw error("请指出应命中的订阅编号，应静默时提交空列表。", 400);
  const prepared = prepareSorter(row.events, rulesFor(row), row.decision.startedAt);
  const allowed = [...prepared.deterministicMatches, ...prepared.semanticCandidates].map(r => r.id);
  if (ruleIds.some(id => !allowed.includes(id)) || prepared.deterministicMatches.some(rule => !ruleIds.includes(rule.id)) ||
      (ruleIds.length && input.expectedNotify === false)) {
    throw error("订阅范围或强制提醒与纠正不符，请检查当时的分拣记录。");
  }
  return { ruleIds, notify: input.expectedNotify ?? ruleIds.length > 0 };
}

export function asCase(
  row: SorterHistoryEntry, doc: EvolverState, assistant: Readonly<AssistantDurableState>, now: number, model?: string,
): Case | undefined {
  if (diagnostic(row, assistant, now) !== "semantic" || (model && row.decision.modelVersion !== model)) return;
  // Preserve exactly the original batch order, including same-time messages.
  const byId = new Map(row.events.map(e => [e.id, e]));
  if (byId.size !== row.events.length || row.digest.eventIds.some(id => !byId.has(id))) return;
  row = { ...row, events: row.digest.eventIds.map(id => byId.get(id)!) };
  const ref = reference(row, doc);
  const label = ref.labelId ? doc.runs[ref.labelId] : undefined;
  const expected = label?.phase === "recorded" && label.samples[0]?.fingerprint === ref.fingerprint ? label.feedback : undefined;
  return { ref, row, expected };
}

export function verifySamples(
  run: EvolverRun, rows: readonly SorterHistoryEntry[], doc: EvolverState, assistant: Readonly<AssistantDurableState>, now: number,
) {
  return run.samples.map(ref => {
    const row = rows.find(r => r.digest.id === ref.digestId);
    const entry = row && asCase(row, doc, assistant, now, run.models?.orchestrator);
    if (!entry || entry.row.digest.appId !== run.scope.appId || entry.ref.fingerprint !== ref.fingerprint ||
      ref.labelId !== entry.ref.labelId || (ref.split !== "audit" && !entry.expected)) throw stale();
    return { ...entry, ref };
  });
}
const incorrect = ({ row, expected }: Case) => {
  const hits = row.decision.matchedRuleIds ?? [];
  return expected && (
    expected.notify !== (row.digest.disposition === "notify_brain") ||
    hits.length !== expected.ruleIds.length || hits.some(id => !expected.ruleIds.includes(id))
  );
};
export function selectCases(
  rows: readonly SorterHistoryEntry[], doc: EvolverState, assistant: Readonly<AssistantDurableState>,
  scope: EvolverScope, now: number, model: string, pinnedTrial = false,
) {
  const eligible = rows.flatMap(row => {
    if (row.digest.appId !== scope.appId || row.digest.createdAt < now - DAY * scope.days || row.digest.createdAt > now ||
      row.events.some(event => event.occurredAt < now - DAY * scope.days || event.occurredAt > now + 60_000)) return [];
    const item = asCase(row, doc, assistant, now, model);
    return item ? [item] : [];
  });
  const seen = new Set(Object.values(doc.runs).flatMap(run =>
    run.kind === "experiment" && run.attempts.length ? run.samples.map(s => s.group) : []));
  const labelled = eligible.filter(c => c.expected);
  const first = labelled.find(c => incorrect(c) && seen.has(c.ref.group)) ?? labelled.find(incorrect);
  if (!first) return [];
  const selected: Sample[] = [];
  const maxCases = Math.min(MAX_CASES, Math.floor((scope.maxCalls - (pinnedTrial ? 1 : 2)) / 2));
  const take = (item: Case | undefined, split: Sample["split"]) => {
    if (!item || selected.length >= maxCases || selected.some(other => other.digestId === item.ref.digestId)) return;
    selected.push({ ...item.ref, split });
  };
  take(first, "development");
  const fresh = labelled.filter(c => c.ref.group !== first.ref.group && !seen.has(c.ref.group));
  const positive = (c: Case) => c.expected?.notify && (!c.row.decision.deterministicRuleIds?.length ||
    c.expected.ruleIds.some(id => !c.row.decision.deterministicRuleIds?.includes(id)));
  const p = fresh.find(c => positive(c) && incorrect(c)) ?? fresh.find(positive);
  take(p, "validation");
  take(fresh.find(c => c.ref.group !== p?.ref.group && !c.expected?.notify), "validation");
  take(eligible.find(c => !c.expected && c.row.digest.disposition !== "notify_brain"), "audit");
  for (const item of fresh) {
    if (!selected.some(s => s.group === item.ref.group)) take(item, "validation");
  }
  for (const item of labelled) {
    if (!selected.some(s => s.group === item.ref.group && s.split === "validation")) take(item, "development");
  }
  return selected;
}
