import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type * as P from "@kulo/protocol";
import * as AC from "../action-confirmations.js";
import type { CustomizationCaller, KuloCustomizationService } from "../customization.js";
import type { CustomizationToolsHost } from "../customization-request.js";
import { KuloStateDoc } from "../state.js";
import { ChatAttachmentGrantsDoc } from "../chat-attachment-deliveries.js";
import { evolverDraftBinding } from "../evolver-state.js";
import { sha256 } from "../capability-helpers.js";
import { UiCardError } from "../ui-cards.js";
import type { HubRuntime } from "./hub-runtime.js";
import { compact } from "./validation.js";

export async function ensureCard(
  rt: HubRuntime,
  opts: {
    cid: number; callId: string; kind: Parameters<HubRuntime["actionConfirmations"]["ensurePendingCard"]>[0]["kind"];
    fp: string; built: { input: P.UiCardInput; logicalIds: readonly string[] };
    payload: Parameters<HubRuntime["actionConfirmations"]["ensurePendingCard"]>[0]["payload"];
    ticketId?: string; topicId?: string; supersedeTicketWait?: boolean;
    preBindInTx?: Parameters<HubRuntime["actionConfirmations"]["ensurePendingCard"]>[0]["preBindInTx"];
    bindInTx?: Parameters<HubRuntime["actionConfirmations"]["ensurePendingCard"]>[0]["bindInTx"];
  },
  ctx: Context = BG,
) {
  const topicId = opts.topicId ?? (await rt.harness.snapshot(KuloStateDoc, ctx))?.conversationToTopic?.[String(opts.cid)];
  return (await rt.actionConfirmations.ensurePendingCard({
    conversationId: opts.cid,
    ...compact({ topicId, ticketId: opts.ticketId, supersedeTicketWait: opts.supersedeTicketWait, preBindInTx: opts.preBindInTx, bindInTx: opts.bindInTx }),
    callId: opts.callId, kind: opts.kind, fingerprint: opts.fp, cardInput: opts.built.input, logicalIds: opts.built.logicalIds, payload: opts.payload,
  }, ctx)).confirmation;
}

export function customizationToolsHost(runtime: () => HubRuntime): CustomizationToolsHost {
  return {
    service: () => runtime().customizationService(),
    caller: api => runtime()._customizationCaller(api.conversationId),
    sourceTrial: (cid, source, id, cases) => runtime()._rt.specialists.trials.request(cid, source, id, cases),
    sourceCopy: (cid, source, id, action) => runtime()._rt.specialists.trials.sourceCopy(cid, source, id, action),
    trialStatus: (cid, id) => runtime()._rt.specialists.trials.status(cid, id),
    async publishProposal(api, caller, proposal) {
      const rt = runtime(), cid = Number(api.conversationId);
      const st = await rt.harness.snapshot(KuloStateDoc, BG);
      const draft = st && evolverDraftBinding(st, cid);
      if (!draft || draft.binding !== caller.evolverBinding || !caller.canModify)
        throw new UiCardError("customization_forbidden", "请在原 Evolver 私聊里导出方案。", 403);
      const bytes = Buffer.from(JSON.stringify(proposal, null, 2) + "\n");
      const digest = sha256(bytes), name = `kulo-proposal-${digest.slice(0, 12)}.json`;
      const ownerId = `agent:${cid}`, scope = `conversation:${cid}`, callId = `proposal:${api.callId}`;
      const asset = await rt.uiCards.publishAsset(
        { path: `proposal:${digest}`, name },
        { conversationId: cid, topicId: draft.topicId, callId, toolCallId: api.callId },
        async () => rt.uploads.saveUpload({ name, bytes, ownerId, mimeType: "application/json",
          idempotencyKey: `${cid}:${callId}:${digest}` }),
        async (tx, file) => {
          if (evolverDraftBinding(await tx.doc(KuloStateDoc), cid)?.binding !== draft.binding)
            throw new UiCardError("customization_forbidden", "原会话已变化，未交付方案。", 403);
          const grants = await tx.doc(ChatAttachmentGrantsDoc);
          grants.byAsset[file.id] = [scope];
          rt.uploads.bindAttachments([file], scope, ownerId);
        },
      );
      return asset.id;
    },
    confirmReview: (sid, api, caller, service, withdrawalSource) => confirmCustomizationReview(runtime(), sid, api, caller, service, withdrawalSource),
  };
}

async function confirmCustomizationReview(
  rt: HubRuntime, sid: string, api: { conversationId: unknown; callId: string },
  caller: CustomizationCaller, service: KuloCustomizationService, withdrawalSource?: number,
) {
  const cid = Number(api.conversationId);
  const current = await rt._customizationCaller(cid);
  if (!caller.canModify || !current.canModify || caller.id !== current.id || caller.evolverBinding !== current.evolverBinding)
    throw new UiCardError("customization_forbidden", "当前会话无权发起这次界面定制。", 403);
  const s = await service.review(sid, caller, withdrawalSource === undefined ? undefined : "withdraw");
  const fp = AC.customizationValidateFingerprint(s.id, s.revision, s.changedFiles, s.scope, caller.evolverBinding);
  const last = await rt.actionConfirmations.lookup(cid, "customization_validate", fp);
  // Reuse pending cards. Only a new, explicit withdrawal request can reopen a declined
  // undo. Validation still cannot reopen a rejected activation or replay an unknown effect.
  const retry = last?.payload.kind === "customization_validate" && last.payload.sourceEntryId !== undefined &&
    withdrawalSource !== undefined && withdrawalSource > last.payload.sourceEntryId &&
    (last.status === "denied" || AC.effectiveConfirmationEffect(last) === "failed_pre_dispatch");
  const prior = retry ? undefined : last;
  if (prior?.status === "approved" && AC.effectiveConfirmationEffect(prior) !== "confirmed") {
    return { status: AC.effectiveConfirmationEffect(prior), message: prior.lastError ?? "本机操作尚无完成回执，请先核对定制状态。" };
  }
  if (prior && (prior.status !== "pending" || Date.now() - prior.createdAt >= 15 * 60_000))
    return { status: prior.status === "pending" ? "expired" : prior.status, message: "此请求已处理或失效。请核对定制状态，勿重复提交。" };
  const c = await ensureCard(rt, {
    cid, callId: api.callId, kind: "customization_validate", fp, built: AC.buildCustomizationConfirmCard(s.summary, s.changedFiles, s),
    payload: { kind: "customization_validate", sessionId: s.id, revision: s.revision, summary: s.summary,
      ...(withdrawalSource !== undefined && { sourceEntryId: withdrawalSource }), changedFiles: [...s.changedFiles], scope: s.scope },
  });
  return {
    status: "awaiting_user_confirmation", cardId: c.cardId, sessionId: s.id, revision: s.revision, changedFiles: s.changedFiles,
    operation: s.scope.operation, message: s.scope.operation === "withdraw" ? "已展示撤回差异，等待用户在本机确认。"
      : s.scope.operation === "apply" ? "验证已完成，需用户确认具体制品才会安排下次启动生效。"
      : "已展示源码差异。需用户确认才能验证副本，此次确认不包含生效。",
  };
}

export async function checkCustomizationCard(rt: HubRuntime, request: AC.PendingActionConfirmation, cid: number) {
  const p = request.payload, caller = await rt._customizationCaller(cid);
  if (p.kind !== "customization_validate" || request.conversationId !== cid || !p.scope || !caller.canModify
    || Date.now() - request.createdAt >= 15 * 60_000)
    throw new UiCardError("customization_review_expired", "界面定制请求已失效，请重新准备。", 409);
  const service = await rt.customizationService();
  const live = await service.review(p.sessionId, caller, p.scope.operation === "withdraw" ? "withdraw" : undefined);
  if (request.fingerprint !== AC.customizationValidateFingerprint(live.id, live.revision, live.changedFiles, live.scope, caller.evolverBinding))
    throw new UiCardError("customization_review_changed", "候选或基线已变化，请核对新的差异。", 409);
  return { service, caller, scope: live.scope, sessionId: live.id };
}

export async function applyCustomizationCard(rt: HubRuntime, request: AC.PendingActionConfirmation, cid: number, cardId: string) {
  let started = false;
  const approvals = rt.actionConfirmations;
  let context: Awaited<ReturnType<typeof checkCustomizationCard>>;
  try {
    context = await checkCustomizationCard(rt, request, cid);
    const { service, sessionId, caller, scope } = context;
    await service.executeReview(sessionId, caller, scope, async () => {
      const live = await rt._customizationCaller(cid);
      if (!live.canModify || live.id !== caller.id || live.evolverBinding !== caller.evolverBinding ||
          Date.now() - request.createdAt >= 15 * 60_000)
        throw new UiCardError("customization_review_expired", "确认已失效，本次未执行。", 409);
      // The chat click records intent. Only claim execution after local consent.
      if (!await approvals.markDispatched(request.id)) throw new UiCardError("customization_review_expired", "此请求已处理或失效。", 409);
      started = true;
    });
  } catch (error) {
    const detail = rt.connectionManager.redact(error instanceof Error ? error.message : "界面定制未完成。");
    await approvals.markOutcome(request.id, started ? "unknown" : "failed_pre_dispatch", detail);
    await rt.uiCards.finishConfirmation(cardId, started ? "结果待核对。" + detail : detail);
    return;
  }
  const { service, sessionId, caller, scope } = context;
  await approvals.markOutcome(request.id, "confirmed");
  await rt.uiCards.finishConfirmation(cardId, scope.withdrawal
    ? scope.withdrawal.currentId === scope.withdrawal.previousId ? "已撤回，保留当前界面。" : "已安排下次启动切回修改前的界面。"
    : scope.operation === "validate" ? "副本验证通过，尚未安排生效。" : "已安排下次启动生效，当前版本未切换。");
  if (scope.operation === "validate") {
    await confirmCustomizationReview(rt, sessionId, { conversationId: cid, callId: `apply:${request.id}` }, caller, service);
  }
}
