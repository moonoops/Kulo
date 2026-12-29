import type { AssistantWatchRule } from "@kulo/protocol";
import type { StoredAssistantEvent } from "./assistant-ledger.js";
import { prepareSorter } from "./assistant-sorter-input.js";

export type SorterPolicy = { version: string; instructions: string };
export type ReplayInput = {
  events: readonly StoredAssistantEvent[];
  rules: readonly AssistantWatchRule[];
  now: number;
  policy: SorterPolicy;
};
export type ReplayAnswer = {
  policyVersion: string;
  matchedRuleIds: string[];
  deterministicRuleIds: string[];
  notify: boolean;
};

// The same input and strict parser are used in production. This boundary has
// no ledger writer, dispatcher, memory, tools, transcript or reference answer.
export async function replayEvolverCase(
  input: ReplayInput, complete: (systemPrompt: string, userContent: string) => Promise<string>,
): Promise<ReplayAnswer> {
  const prepared = prepareSorter(input.events, input.rules, input.now, input.policy.instructions);
  const answer = prepared.parse(await complete(prepared.systemPrompt, prepared.userContent));
  return {
    policyVersion: input.policy.version,
    matchedRuleIds: [...new Set(answer.matchedRuleIds ?? [])],
    deterministicRuleIds: prepared.deterministicMatches.map(r => r.id),
    notify: answer.disposition === "notify_brain",
  };
}

const diff = (a: readonly string[], b: readonly string[]) => [...new Set(a)].filter(id => !b.includes(id));

export function scoreEvolverCase(
  expected: readonly string[], actual: readonly string[], required: readonly string[], allowed: readonly string[],
) {
  const missedRequired = diff(required, actual), forbidden = diff(actual, allowed);
  const extra = diff(actual, expected), missing = diff(expected, actual);
  const correct = !missedRequired.length && !forbidden.length && !extra.length && !missing.length;
  return { missedRequired, forbidden, extra, missing, correct };
}

export type ExpectedResult = { ruleIds: string[]; notify: boolean };
export type CaseObservation = {
  digestId: string;
  at: number;
  split: "development" | "validation" | "audit";
  expected?: ExpectedResult;
  rulesOnly: ReplayAnswer;
  baseline: ReplayAnswer;
  candidate: ReplayAnswer;
  rules: readonly AssistantWatchRule[];
};
export type Score = {
  total: number; correct: number; missed: number; falseAlerts: number;
  wrongRecipients: number; invalid: number;
};
export type Comparison = {
  rulesOnly: Score; baseline: Score; candidate: Score;
  validation: number; validationBaseline: number; validationCandidate: number;
  improved: string[]; regressed: string[]; unlabelledChanges: string[];
  eligible: boolean; reason: string;
};
/** Only aggregate counts may leave the evaluator for model discussion. */
export function comparisonSummary({ improved, regressed, unlabelledChanges, ...summary }: Comparison) {
  return { ...summary, improved: improved.length, regressed: regressed.length, unlabelledChanges: unlabelledChanges.length };
}

const score = (): Score => ({ total: 0, correct: 0, missed: 0, falseAlerts: 0, wrongRecipients: 0, invalid: 0 });

function measure(total: Score, row: CaseObservation, answer: ReplayAnswer) {
  const result = row.expected!;
  const gate = scoreEvolverCase(result.ruleIds, answer.matchedRuleIds, row.rulesOnly.deterministicRuleIds, row.rules.map(r => r.id));
  const recipients = (ids: string[]) => ids.map(id => row.rules.find(r => r.id === id)?.targetTopicId ?? "root");
  const missed = (result.notify && !answer.notify) || gate.missing.length > 0;
  const expectedTargets = result.ruleIds.length ? recipients(result.ruleIds) : ["root"];
  const wrong = diff(recipients(answer.matchedRuleIds), expectedTargets).length > 0;
  const invalid = gate.forbidden.length > 0 || gate.missedRequired.length > 0 || (answer.matchedRuleIds.length > 0 && !answer.notify);
  const correct = gate.correct && result.notify === answer.notify && !invalid;
  total.total++;
  if (correct) total.correct++;
  if (missed) total.missed++;
  if (wrong) total.wrongRecipients++;
  if (invalid) total.invalid++;
  if (answer.notify && !result.notify) total.falseAlerts++;
  return { correct, missed, wrong, invalid };
}

/** Only explicitly confirmed labels count. Silence and lack of complaints
 * carry no positive score. Independent groups must improve on their own. */
export function compareEvolverCases(rows: readonly CaseObservation[]): Comparison {
  const result: Comparison = {
    rulesOnly: score(), baseline: score(), candidate: score(), validation: 0, validationBaseline: 0,
    validationCandidate: 0, improved: [], regressed: [], unlabelledChanges: [], eligible: false, reason: "",
  };
  let positive = false, negative = false, newMiss = false, unsafe = false;
  for (const row of rows) {
    const a = row.baseline, b = row.candidate;
    if (!row.expected) {
      if (a.notify !== b.notify || diff(a.matchedRuleIds, b.matchedRuleIds).length || diff(b.matchedRuleIds, a.matchedRuleIds).length) {
        result.unlabelledChanges.push(row.digestId);
      }
      continue;
    }
    measure(result.rulesOnly, row, row.rulesOnly);
    const before = measure(result.baseline, row, a), after = measure(result.candidate, row, b);
    if (before.correct && !after.correct) result.regressed.push(row.digestId);
    if (!before.correct && after.correct) result.improved.push(row.digestId);
    newMiss ||= after.missed && !before.missed;
    unsafe ||= after.invalid || after.wrong;
    if (row.split === "validation") {
      result.validation++;
      result.validationBaseline += Number(before.correct);
      result.validationCandidate += Number(after.correct);
      const required = row.rulesOnly.deterministicRuleIds;
      positive ||= row.expected.notify && (!required.length || diff(row.expected.ruleIds, required).length > 0);
      negative ||= !row.expected.notify;
    }
  }
  if (unsafe || newMiss) result.reason = "候选漏掉应提醒的事件、违反强制规则或选错了收件人。";
  else if (!positive || !negative || result.validation < 2) result.reason = "缺少独立确认的语义必达和应静默对照，本次仅作试验。";
  else if (result.candidate.missed) result.reason = "仍有应提醒的案例被漏掉。";
  else if (result.validationCandidate <= result.validationBaseline || result.candidate.correct <= result.baseline.correct) {
    result.reason = "独立对照或总体正确数没有提高，保留当前策略。";
  } else {
    result.reason = "独立对照和总体正确数均提高，未发现关键漏报或错误收件人。";
    result.eligible = true;
  }
  return result;
}
