import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import type { AssistantWatchRule } from "@kulo/protocol";
import type { StoredAssistantEvent } from "./assistant-ledger.js";
import type { AssistantDurableState } from "./assistant-state.js";
import { DeliveryReceiptDoc } from "./delivery-receipts.js";
import { planProblem, planVersion, reasonText, revisePlan, type PlanAuthority } from "./ongoing-plan.js";
import { KuloStateDoc } from "./state.js";

export const ruleVersion = (r: AssistantWatchRule) =>
  planVersion([r.id, r.label, r.mode, r.apps, r.senders, r.keywords, r.chatIds, r.condition, r.targetTopicId, r.expiresAt, r.plan?.revision]);

export function eventReceiptKeys(events: readonly StoredAssistantEvent[], rules: readonly AssistantWatchRule[]) {
  return [...new Set(events.flatMap((e) => (rules.length ? rules.map((r) => r.id) : [""]).map((id) =>
    createHash("sha256").update(JSON.stringify(["assistant-event", e.driverId, e.appId, e.nativeEventId, e.eventVersion, id])).digest("hex"))))];
}

// Commit alongside the visible card/wake. A crash before the ledger is settled
// can replay classification but cannot publish a second result.
export async function claimEvents(tx: Tx, keys: readonly string[] | undefined, at: number) {
  if (!keys?.length) return true;
  let fresh = false;
  for (const key of keys) {
    const receipt = await tx.doc(DeliveryReceiptDoc, key, { action: "assistant.event", fingerprint: key });
    if (receipt.phase !== "empty") continue;
    receipt.phase = "complete";
    receipt.ack = { deliveredAt: at };
    fresh = true;
  }
  return fresh;
}

export async function admitRules(
  tx: Tx, doc: AssistantDurableState, expected: readonly AssistantWatchRule[], target: string, now: number,
  available?: PlanAuthority, after = false,
) {
  const topic = (await tx.doc(KuloStateDoc)).topics?.[target];
  if (!topic || topic.deletedAt !== undefined || topic.archivedFromRoot) return false;
  for (const rule of expected) {
    const cur = doc.watchRules?.find((r) => r.id === rule.id);
    if (!cur || ruleVersion(cur) !== ruleVersion(rule) || cur.plan?.cancelledAt ||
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
