import type { SettingsAssistantAction } from "@kulo/protocol";
import { LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { canonicalFingerprint } from "./capability-helpers.js";
import { buildConfirmCard, type PendingActionConfirmation } from "./action-confirmations.js";
import { KuloHttpError } from "./core/errors.js";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { settingsFingerprint as fingerprint, type SettingsDecision } from "./settings-owner.js";
import { clonePlain as cp } from "./provider-connections.js";
import {
  assignNestedField, commitSettingsDoc, readNestedField, type SettingsAssistantHost, type SettingsTx,
} from "./settings-client-context.js";
import { SettingsAssistantDoc, type StoredSettingsAction } from "./settings-doc.js";
import { applySkillReview, verifySkillReview } from "./settings-assistant-skills.js";
import { KuloSkillsDoc } from "./skills.js";
import { applySettingsBlockUpdate, KuloSettingsDoc, type KuloDurableSettings } from "./settings.js";
import { isOrchestratorConversation, KuloStateDoc } from "./state.js";
import { isScopedWorkspace, workspaceTopic } from "./workspace-context.js";

export const SETTINGS_APPROVAL_MS = 15 * 60_000;
export const mainSettingsKey = (cid: number, id: string) => JSON.stringify([cid, id]);
// Use the Hub's turn and the validated operation. A new tool call ID or
// reworded title must not turn an existing refusal into a fresh request.
export async function settingsProposalId(tx: SettingsTx, cid: number, callId: string, operation: object) {
  const first = (await tx.doc(LiveDoc, cid as ConversationId)).run?.first;
  if (!first) return callId;
  const state = await tx.doc(SettingsAssistantDoc);
  state.proposalTurns ??= {};
  const turns = state.proposalTurns;
  const key = String(cid);
  if (turns[key]?.first !== first) turns[key] = { first, ids: {} };
  return turns[key]!.ids[canonicalFingerprint(operation)] ??= callId;
}

const expired = () => new Error("设置请求已失效，请在原对话中重新发起。");

export function checkReview(action: StoredSettingsAction, conversationId: number | null, principal?: string) {
  const review = action.review;
  if (!review || review.conversationId !== conversationId || (review.principal && review.principal !== principal)
    || !Number.isSafeInteger(review.expiresAt) || review.expiresAt <= Date.now()) throw expired();
}

export function applyReviewedSettings(doc: KuloDurableSettings, action: StoredSettingsAction, undo: boolean) {
  const block = action.block!;
  if (!undo && doc.revisions[block] !== action.revision) throw new Error("设置已发生变化，请重新发起操作。");
  const [expected, changes] = undo ? [action.after!, action.before!] : [action.before!, action.after!];
  for (const [k, v] of Object.entries(expected)) {
    if (JSON.stringify(readNestedField(doc[block], k) ?? null) !== JSON.stringify(v)) {
      throw new Error("相关设置已被修改，无法覆盖；请重新发起操作。");
    }
  }
  const next = cp(doc[block]) as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(changes)) {
    // null means "always show" for this executor preference, not an absent setting.
    assignNestedField(next, k, v === null && k !== "completedTaskDisplayHours" ? undefined : v);
  }
  applySettingsBlockUpdate(doc, block, doc.revisions[block], next);
}

async function currentMain(tx: SettingsTx, cid: number, action: StoredSettingsAction) {
  const state = await tx.doc(KuloStateDoc);
  if (!isOrchestratorConversation(cid, state) || isScopedWorkspace(state, cid) || workspaceTopic(state, cid)?.deletedAt) throw expired();
  checkReview(action, cid);
  const doc = await tx.doc(KuloSettingsDoc);
  if (action.review?.skill) {
    verifySkillReview(await tx.doc(KuloSkillsDoc), action.review.skill);
    return doc;
  }
  if (!action.block || doc.revisions[action.block] !== action.revision) throw new Error("设置已发生变化，请重新发起操作。");
  return doc;
}

export async function showMainSettingsCard(host: SettingsAssistantHost, proposal: StoredSettingsAction) {
  if (!host.actionConfirmations) throw new Error("当前无法确认设置修改，请直接在设置页检查并保存。");
  const { view, review } = proposal, cid = review!.conversationId;
  const built = buildConfirmCard({
    title: view.title, description: view.description, manual: false,
    fallbackText: view.title,
    body: { changes: { type: "Code", props: { fileName: "本次修改", code: view.changes.join("\n") } } },
    buttons: [
      { id: "confirm", label: "确认修改", kind: "submit", variant: "primary" },
      { id: "cancel", label: "拒绝", kind: "cancel", variant: "secondary" },
    ],
  });
  return host.actionConfirmations.ensurePendingCard({
    conversationId: cid, callId: view.id, kind: "settings_update", fingerprint: fingerprint(proposal),
    cardInput: built.input, logicalIds: built.logicalIds, payload: { kind: "settings_update", proposal },
    bindInTx: async tx => {
      await currentMain(tx, cid, proposal);
      const state = await tx.doc(SettingsAssistantDoc), key = mainSettingsKey(cid, view.id);
      if (state.mainActions?.[key]) throw expired();
      state.mainActions ??= {};
      state.mainActions[key] = cp(view);
    },
  });
}

export async function completeSettingsChange(host: SettingsAssistantHost, request: StoredSettingsAction) {
  const review = request.review!, id = request.view.id;
  const main = request.view.fromMainChat === true;
  const finish = (outcome: Pick<SettingsAssistantAction, "status" | "error">, revision?: number) =>
    commitSettingsDoc(host.harness, s => {
      const view = main ? s.mainActions?.[mainSettingsKey(review.conversationId, id)]
        : s.conversationId === review.conversationId && s.actions.find(i => i.view.id === id)?.view;
      if (!view || view.status !== "submitted") return;
      Object.assign(view, outcome);
      if (revision !== undefined) {
        if (main) {
          const key = String(review.conversationId);
          s.mainObservedRevisions ??= {};
          s.mainObservedRevisions[key] = { ...s.mainObservedRevisions[key], model: revision };
        } else s.observedRevisions.model = revision;
      }
    });
  try {
    if (review.skill) {
      if (!host.skills) throw new Error("当前环境不支持管理 Skill。");
      await applySkillReview(host.harness, host.skills, review.skill);
      return await finish({ status: "applied" });
    }
    if (!host.registerLocalModel || !review.registration) throw new Error("当前环境不支持本地模型直连注册。");
    const result = await host.registerLocalModel(review.registration, undefined, request.revision);
    await finish({ status: "applied" }, result.settingsRevision);
  } catch (error) {
    await finish({ status: "failed", error: review.skill ? "操作未完成，请核对 Skill 版本及权限。" : "注册未完成，请先核对模型连接状态。" });
    throw error;
  }
}

export async function reviewSettingsChange(host: SettingsAssistantHost, action: StoredSettingsAction, cid: number, undo = false) {
  try {
    return await host.owner?.review(action, undo);
  } catch (err) {
    if (err instanceof KuloHttpError && err.code === "settings_owner_unavailable" && !undo) {
      // Retain only the safe failure on the original request. It stays
      // available for dismissal or a fresh click, never for automatic retry.
      await commitSettingsDoc(host.harness, state => {
        const id = action.view.id;
        const record = action.view.fromMainChat ? state.mainActions?.[mainSettingsKey(cid, id)]
          : state.conversationId === cid ? state.actions.find(a => a.view.id === id) : undefined;
        if (record && ("view" in record ? record.view : record).status === "pending") record.reviewError = err.message;
      });
    }
    throw err;
  }
}

// Never wait for the desktop owner inside a database transaction. Repeat
// the version and conversation checks in decideMainSettings on return.
export async function reviewMainSettings(host: SettingsAssistantHost, cid: number, request: PendingActionConfirmation) {
  if (!host.owner) return;
  if (request.payload.kind !== "settings_update" || request.conversationId !== cid || request.status !== "pending") throw expired();
  const { proposal } = request.payload;
  if (request.fingerprint !== fingerprint(proposal)) throw expired();
  await host.harness.commit(async tx => { await currentMain(tx, cid, proposal); }, BG);
  return reviewSettingsChange(host, proposal, cid);
}

// This entry is reached only by a live card submission. The card decision and
// the block update are committed in the same transaction. External I/O waits
// for that commit, with the request already consumed.
export async function decideMainSettings(
  host: SettingsAssistantHost, tx: SettingsTx, cid: number, request: PendingActionConfirmation,
  assertWritable: (block: NonNullable<StoredSettingsAction["block"]>) => void, decision?: SettingsDecision,
) {
  if (request.payload.kind !== "settings_update" || request.conversationId !== cid) throw expired();
  const { proposal } = request.payload, state = await tx.doc(SettingsAssistantDoc);
  const view = state.mainActions?.[mainSettingsKey(cid, proposal.view.id)];
  if (!view || view.status !== "pending" || request.fingerprint !== fingerprint(proposal)) throw expired();
  if (request.status === "denied") {
    view.status = "rejected";
    return;
  }
  if (request.status !== "approved" || request.selectedChoiceId !== "confirm") throw expired();
  if (host.owner && (!decision?.approved || decision.fingerprint !== request.fingerprint)) throw expired();
  const doc = await currentMain(tx, cid, proposal);
  if (proposal.block) assertWritable(proposal.block);
  if (proposal.review?.registration || proposal.review?.skill) {
    view.status = "submitted";
    return () => completeSettingsChange(host, proposal);
  }
  applyReviewedSettings(doc, proposal, false);
  view.status = "applied";
  state.mainObservedRevisions ??= {};
  state.mainObservedRevisions[String(cid)] = { ...state.mainObservedRevisions[String(cid)], [proposal.block!]: doc.revisions[proposal.block!] };
  const applied = cp(doc);
  return () => host.applied(applied);
}
