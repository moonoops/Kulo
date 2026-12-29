import type { Tx } from "@earendil-works/pi-durable";
import type { SettingsAssistantAction } from "@kulo/protocol";
import { ActionConfirmationsDoc, effectiveConfirmationEffect } from "./action-confirmations.js";
import { SettingsAssistantDoc } from "./settings-doc.js";
import { settleUiCardInTx } from "./ui-cards.js";

// A backup can predate a rejection, cancellation or completed write. Keep
// receipts readable, but expire the old decision in the same startup commit
// as the authority change, before a client can redeliver an offline command.
export async function invalidatePriorApprovals(tx: Tx, reason: "restore" | "failover") {
  const cause = reason === "restore" ? "数据已恢复" : "主机已切换";
  const expired = cause + "，原确认已失效。请核对后重新发起。";
  const uncertain = cause + "，先前操作的结果尚未核实。请先检查实际状态。";
  const settings = await tx.doc(SettingsAssistantDoc);
  function retire(view: SettingsAssistantAction) {
    if (view.status === "pending" || view.status === "submitted") {
      view.error = view.status === "submitted" ? uncertain : expired;
      view.status = "failed";
    }
    view.historical = true;
    view.canUndo = false;
    view.requiresConfirmation = false;
  }
  for (const { view } of settings.actions) retire(view);
  for (const prior of Object.values(settings.conversations ?? {})) {
    for (const { view } of prior.actions) retire(view);
  }
  for (const action of Object.values(settings.mainActions ?? {})) retire(action);

  const doc = await tx.doc(ActionConfirmationsDoc);
  const cards = new Map<string, string>(), now = Date.now();
  // Historical revisions can have only the card index. The two indexes
  // contain independent durable records and both are used at submission.
  for (const index of [doc.byId, doc.byCardId]) {
    for (const record of Object.values(index ?? {})) {
      const pending = record.status === "pending" || record.status === "pending_orchestrator";
      const effect = effectiveConfirmationEffect(record);
      if (record.executed || effect === "confirmed" || effect === "failed_pre_dispatch" || record.status === "denied") continue;
      const unknown = !pending || effect !== "none" || record.dispatchedAt !== undefined;
      if (pending) record.status = "denied";
      record.effect = unknown ? "unknown" : "failed_pre_dispatch";
      // Match the action ledger's terminal flag. An unknown outcome is
      // closed to replay, while the effect remains explicitly unconfirmed.
      record.executed = unknown;
      record.resolvedAt ??= now;
      record.lastError = unknown ? uncertain : expired;
      if (record.cardId) cards.set(record.cardId, record.lastError);
    }
  }
  for (const [id, resultSummary] of cards) await settleUiCardInTx(tx, id, { status: "cancelled", resultSummary });
}
