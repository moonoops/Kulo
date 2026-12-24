import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import type { AssistantWatchRule } from "@kulo/protocol";
import type { AssistantDispatch, SorterRecipient, StoredAssistantEvent } from "./assistant-ledger.js";
import { recordWatchRulesTriggeredInDoc, type AssistantDurableState } from "./assistant-state.js";
import { DeliveryReceiptDoc } from "./delivery-receipts.js";
import { planProblem, planVersion, reasonText, revisePlan, type PlanAuthority } from "./ongoing-plan.js";
import { KuloStateDoc } from "./state.js";

const version = (r: AssistantWatchRule, revision?: number) =>
  planVersion([r.id, r.label, r.mode, r.apps, r.senders, r.keywords, r.chatIds, r.condition, r.targetTopicId, r.expiresAt, revision]);
export const ruleVersion = (r: AssistantWatchRule) => version(r, r.plan?.revision ?? 1);
export const sameDispatchRule = (r: AssistantWatchRule, decision?: AssistantDispatch) =>
  decision?.ruleVersions?.[r.id] === (decision?.candidateRules ? ruleVersion(r) : version(r, r.plan?.revision));

export function dispatchRecipients(decision: AssistantDispatch, current: readonly AssistantWatchRule[]): SorterRecipient[] {
  const targets = new Map<string, string[]>();
  // The snapshot is the requested destination. Never substitute a changed target.
  const candidates = decision.candidateRules ?? current;
  for (const id of new Set(decision.matchedRuleIds ?? [])) {
    const topicId = candidates.find((r) => r.id === id)?.targetTopicId ?? "root";
    const group = targets.get(topicId);
    if (group) group.push(id);
    else targets.set(topicId, [id]);
  }
  if (!targets.size) targets.set("root", []);
  return [...targets].map(([topicId, ruleIds]) => ({ topicId, ruleIds, outcome: "suppressed" }));
}

export function eventReceiptKeys(events: readonly StoredAssistantEvent[], topicId: string, legacyRuleIds?: readonly string[]) {
  // v4 interrupted dispatches used a rule key. Keep their identity on recovery.
  const ids = legacyRuleIds ? legacyRuleIds.length ? legacyRuleIds : [""] : [`topic:${topicId}`];
  return [...new Set(events.flatMap((e) => ids.map((id) =>
    createHash("sha256").update(JSON.stringify(["assistant-event", e.driverId, e.appId, e.nativeEventId, e.eventVersion, id])).digest("hex"))))];
}

// Commit alongside the visible card/wake. A crash before the ledger is settled
// can replay classification but cannot publish a second result.
export async function claimEvents(tx: Tx, keys: readonly string[] | undefined, at: number, ruleIds: readonly string[] = []) {
  if (!keys?.length) return true;
  let fresh = false;
  for (const key of keys) {
    const receipt = await tx.doc(DeliveryReceiptDoc, key, { action: "assistant.event", fingerprint: key });
    if (receipt.phase !== "empty") continue;
    receipt.phase = "complete";
    receipt.ack = { deliveredAt: at, ruleIds: [...ruleIds] };
    fresh = true;
  }
  return fresh;
}

// A semantic match recovered later may share a target with a mandatory alert.
// Consume those subscriptions once without re-emitting the alert.
export async function addRecoveredMatches(
  tx: Tx, doc: AssistantDurableState, keys: readonly string[], rules: readonly AssistantWatchRule[], topicId: string,
  situationId: string, now: number, available?: PlanAuthority,
) {
  if (!await admitRules(tx, doc, rules, topicId, now, available)) return;
  const added = new Set<string>();
  for (const key of keys) {
    const receipt = await tx.doc(DeliveryReceiptDoc, key, { action: "assistant.event", fingerprint: key });
    if (receipt.phase !== "complete") continue;
    const seen = new Set(Array.isArray(receipt.ack.ruleIds) ? receipt.ack.ruleIds : []);
    for (const r of rules) if (!seen.has(r.id)) { seen.add(r.id); added.add(r.id); }
    receipt.ack.ruleIds = [...seen];
  }
  if (added.size) recordWatchRulesTriggeredInDoc(doc, [...added], now, situationId);
}

export async function admitRules(
  tx: Tx, doc: AssistantDurableState, expected: readonly AssistantWatchRule[], target: string, now: number,
  available?: PlanAuthority, after = false,
) {
  const topic = (await tx.doc(KuloStateDoc)).topics?.[target];
  if (!topic || topic.deletedAt !== undefined || topic.archivedFromRoot) return false;
  for (const rule of expected) {
    const cur = doc.watchRules?.find((r) => r.id === rule.id);
    if (!cur || (cur.targetTopicId ?? "root") !== target || ruleVersion(cur) !== ruleVersion(rule) || cur.plan?.cancelledAt || cur.plan?.pauseReason ||
      (cur.status !== "active" && !(after && cur.status === "triggered")) ||
      (cur.expiresAt !== undefined && cur.expiresAt <= now)) return false;
    const reason = await planProblem(tx, topic, cur.plan, [], doc, available);
    if (reason) {
      cur.status = "paused";
      revisePlan(cur).pauseReason = reasonText[reason];
      cur.updatedAt = now;
      doc.revision++;
      return false;
    }
  }
  return !topic.assistant || !available || await available(tx, topic);
}
