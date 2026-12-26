import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, InboxDoc, LiveDoc, ROOT_CONVERSATION_ID,
  type ConversationId, type JsonObject, type Tx,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import * as AC from "../action-confirmations.js";
import { resolveValidatedAndroidInput } from "../android-delivery.js";
import { LARK_BUNDLES } from "../assistant-state.js";
import type { ChatVoiceTarget } from "../chat-attachment-deliveries.js";
import { assertTicketControlCasInTx, assertTicketOperationInTx, captureTicketControlSnapshotInTx, ticketReviewScope } from "../ticket-review.js";
import { canUseUploadSource } from "../upload-access.js";
import { MAX_INLINE_TEXT_BYTES } from "../uploads.js";
import { chatProjectScope } from "../chat-project-scope.js";
import { submitAutomaticChatInputWithMeta } from "../chat-control.js";
import { isHomeAssistantPreDispatchError, sanitizeServiceData } from "../connectors/home-assistant.js";
import type { CustomizationCaller, KuloCustomizationService } from "../customization.js";
import { buildHostActionResultDraft } from "../hub-host-actions.js";
import { canAnswerWorkerPermission } from "../scheduler-relay.js";
import { submitStagedDecisionInTx } from "../staged-review.js";
import { validateRelationshipReviewDecision } from "../personality.js";
import { KuloProjectsDoc, ProjectError } from "../projects.js";
import { RELATIONSHIP_REVIEW_INSTRUCTIONS } from "../prompts/events-and-jobs.js";
import { buildRecentWorkSnapshot } from "../task-boards.js";
import { RelationshipReviewsDoc } from "../personality.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "../settings-assistant.js";
import { KuloStateDoc, isOrchestratorConversation, isTicketUnfinished } from "../state.js";
import { workerBoardContext, readTaskBoard, searchTaskBoards, writeTaskBoardInTx } from "../task-boards.js";
import { collectReviewPackAssets, writeReviewPackToScratchEnv } from "../ticket-inspection.js";
import { currentReviewSource } from "../ticket-review-source.js";
import { cloneDurable } from "../ticket-card-view.js";
import { evaluateInScopeWorkerPermission } from "../ticket-dispatch.js";
import { admitTicketStopInTx, canDirectStopTicket, finalizeTicketStop, resolveDirectStopCardTarget, type AdmittedTicketStop } from "../ticket-stop.js";
import { injectEventToolsInTx } from "../tool-surface.js";
import {
  computePendingActionPayloadHash, normalizeLarkReplyText, normalizeSparkDraftBodyText, normalizeSparkSingleLine,
} from "../tools-assistant.js";
import type { AndroidToolScope } from "../tools-android.js";
import type { AskUserForTicketParams, BoardToolParams } from "../tools-router.js";
import { submitNativeInput } from "../native-input-cards.js";
import { cardProjectScope, isNativeInputCard, UiCardError, type UiSubmitOutcome } from "../ui-cards.js";
import { KuloHttpError } from "./errors.js";
import { VoiceError } from "../voice-service.js";
import type { HubRuntime } from "./hub-runtime.js";
import { asRecord, compact, readNonEmptyString } from "./validation.js";

const BG = BACKGROUND_CONTEXT;
const MANUAL_TOOLS: Record<string, readonly string[]> = {
  host_action: ["kulo_host_action_decide"], external_permission: ["kulo_external_permission"],
  ticket_decision: ["kulo_ticket_ask_user"], staged_apply: ["kulo_apply_staged_changes"],
  customization_validate: ["kulo_customization"],
};

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const isAcpMainBrain = (rt: HubRuntime) => P.isMainBrainProviderId(rt._rt.settingsStore.get().model?.mainBrain?.provider);
const warnSkip = (label: string, err: unknown) => console.warn(`[KuloConfirmation] ${label}`, err instanceof Error ? err.message : String(err));
const injectTools = (rt: HubRuntime, cid: number, tools: string[]) => rt.harness.commit((tx) => injectEventToolsInTx(tx, cid, tools), BG);

const runHa = async (work: () => Promise<unknown>, fallbackError: string) => {
  try {
    await work();
    return { ok: true };
  } catch (err) {
    return { ok: false, preDispatch: isHomeAssistantPreDispatchError(err), error: err instanceof Error ? err.message : fallbackError };
  }
};

export async function executeAssistantPendingAction(rt: HubRuntime, action: P.AssistantPendingAction) {
  const ap = action.params;
  if (!action.payloadHash || action.payloadHash !== computePendingActionPayloadHash(action)) {
    return { ok: false, preDispatch: true, error: "待确认动作负载校验失败（payloadHash 不匹配），已拒绝执行。" };
  }
  if (!action.binding || (action.binding.driverId && action.binding.driverId !== action.driverId)) {
    return { ok: false, preDispatch: true, error: "待确认动作缺少有效目标绑定（binding），已拒绝执行。" };
  }
  const b = action.binding;
  switch (action.kind) {
    case "spark_create_draft": {
      const targetEnvId = (b.envId ?? action.envId)?.trim();
      if (!targetEnvId || (b.envId && action.envId && b.envId.trim() !== action.envId.trim())) {
        return { ok: false, preDispatch: true, error: "Spark 草稿缺少一致的目标设备绑定，已拒绝执行。" };
      }
      const body = normalizeSparkDraftBodyText(str(ap.body));
      const expectedBody = action.fullBody !== undefined ? normalizeSparkDraftBodyText(action.fullBody) : undefined;
      if (!body || expectedBody === undefined || body !== expectedBody) {
        return { ok: false, preDispatch: true, error: "Spark 草稿正文与确认全文不一致，已拒绝执行。" };
      }
      const replyToThreadId = normalizeSparkSingleLine(ap.replyToThreadId, 200) || undefined;
      const to = normalizeSparkSingleLine(ap.to, 320) || undefined;
      const subject = normalizeSparkSingleLine(ap.subject, 240) || undefined;
      if ((b.threadId || undefined) !== replyToThreadId || (b.recipient || undefined) !== to || (b.subject || undefined) !== subject) {
        return { ok: false, preDispatch: true, error: "Spark 草稿收件人、主题或线索与确认卡绑定不一致，已拒绝执行。" };
      }
      const res = await rt.sparkMail.executeConfirmedDraft(compact({
        replyToThreadId, to, subject, body,
      }), targetEnvId, b);
      return compact({ ok: res.ok, preDispatch: res.preDispatch, error: res.error || undefined });
    }
    case "ha_call_service":
      return runHa(() => rt.homeAssistant.callService(compact({
        domain: str(ap.domain) ?? "", service: str(ap.service) ?? "", entityId: str(ap.entityId),
        serviceData: ap.serviceData !== undefined ? sanitizeServiceData(ap.serviceData) : undefined, triggerSource: "user_confirmed_l2" as const,
      })), "HA 服务调用失败。");
    case "ha_upsert_automation": {
      const configId = str(ap.configId) ?? "", cfg = asRecord(ap.config);
      return !configId || !cfg ? { ok: false, preDispatch: true, error: "自动化参数缺失。" }
        : runHa(() => rt.homeAssistant.upsertAutomation({ configId, config: cfg }), "写入 HA 自动化失败。");
    }
    case "ha_delete_automation": {
      const configId = str(ap.configId) ?? "";
      return !configId ? { ok: false, preDispatch: true, error: "缺少自动化 ID。" }
        : runHa(() => rt.homeAssistant.deleteAutomation(configId), "删除 HA 自动化失败。");
    }
    case "lark_send_reply": {
      const profile = readNonEmptyString(ap.profile) ?? "default";
      const chatId = (str(ap.chatId) ?? "").trim();
      const threadId = readNonEmptyString(ap.threadId);
      const replyToMessageId = readNonEmptyString(ap.replyToMessageId);
      const text = normalizeLarkReplyText(str(ap.text));
      const expectedBody = action.fullBody !== undefined ? normalizeLarkReplyText(action.fullBody) : undefined;
      if (!text || expectedBody === undefined || text !== expectedBody) {
        return { ok: false, preDispatch: true, error: "飞书回复正文与确认全文不一致，已拒绝发送。" };
      }
      if ((b.profile?.trim() || "default") !== profile || b.chatId?.trim() !== chatId
          || (b.threadId?.trim() || undefined) !== threadId || (b.replyToMessageId?.trim() || undefined) !== replyToMessageId) {
        return { ok: false, preDispatch: true, error: "飞书回复目标会话、账号或回复对象与确认绑定不一致，已拒绝发送。" };
      }
      const res = await rt.larkConnector.executeConfirmedReply(compact({
        profile, chatId, text, threadId, replyToMessageId,
        expectedBinding: {
          profile: b.profile ?? profile,
          accountId: b.accountId,
          chatId: b.chatId ?? chatId,
          threadId: b.threadId,
          replyToMessageId: b.replyToMessageId,
          expectedText: text,
        },
      }));
      if (res.ok) {
        rt.assistantEchoSuppressor.recordOutgoing({
          appId: `lark:${profile}`, body: text, selfSenders: rt.larkConnector.getSelfSenderAliases(profile), requireSenderMatch: true,
        });
        LARK_BUNDLES.forEach((appId) => rt.assistantEchoSuppressor.recordOutgoing({ appId, body: text }));
      }
      return res;
    }
    default: return { ok: false, preDispatch: true, error: "不支持的待确认动作。" };
  }
}

async function ensureCard(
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

export async function waitBriefly(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([work, new Promise<void>((res) => {
      timer = setTimeout(res, ms);
      timer.unref?.();
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function confirmCustomizationValidate(
  rt: HubRuntime, sid: string, api: { conversationId: unknown; callId: string },
  caller: CustomizationCaller, service: KuloCustomizationService,
) {
  if (!caller.canModify) return undefined;
  const s = (await service.status(caller)).session;
  if (!s || s.id !== sid || s.status === "pending" || !s.changedFiles?.length) return undefined;
  const cid = Number(api.conversationId), fp = AC.customizationValidateFingerprint(s.id, s.revision, s.changedFiles);
  if ((await rt.actionConfirmations.lookup(cid, "customization_validate", fp))?.status === "approved") return undefined;
  const c = await ensureCard(rt, {
    cid, callId: api.callId, kind: "customization_validate", fp, built: AC.buildCustomizationConfirmCard(s.summary, s.changedFiles),
    payload: { kind: "customization_validate", sessionId: s.id, revision: s.revision, summary: s.summary, changedFiles: [...s.changedFiles] },
  });
  return {
    status: "awaiting_user_confirmation", cardId: c.cardId, sessionId: s.id, revision: s.revision, changedFiles: s.changedFiles,
    message: "界面源码定制需要用户在聊天卡片中点击确认后才会执行构建与下次启动替换。已展示确认卡片，请简短告知用户并结束当前轮次。",
  };
}

export async function handleExternalAgentPermission(
  rt: HubRuntime,
  inp: { ticketId: string; permissionId: string; choiceId?: string; runEpoch: number; mode: "decide" | "ask_user"; reason?: string },
  src: { conversationId: number; callId: string }, ctx: Context = BG,
) {
  const { ticketId, permissionId, choiceId, runEpoch, mode } = inp;
  const st = await rt.harness.snapshot(KuloStateDoc, ctx), tk = st?.tickets[ticketId], exec = tk?.externalExecution;
  if (!tk || !exec?.runId || tk.status !== "running" || tk.waiting || tk.runEpoch !== runEpoch) throw new Error("外部任务的执行资格已改变，请重新查看待授权操作。");
  const pending = exec.pendingPermissions?.find((p) => p.id === permissionId);
  if (!pending?.choices.length) throw new Error("待授权操作或选项已失效，请重新查看。");
  if (tk.originConversationId !== src.conversationId || !await rt.harness.commit((tx) => canAnswerWorkerPermission(tx, tk, permissionId), ctx)) {
    throw new Error("外部任务的执行资格已改变，请重新查看待授权操作。");
  }
  const fp = AC.externalPermissionFingerprint(ticketId, runEpoch, pending, exec.runId);
  const existing = await rt.actionConfirmations.lookup(src.conversationId, "external_permission", fp, ctx);
  if (mode === "decide") {
    const clean = choiceId?.trim();
    if (!clean || !pending.choices.some(c => c.id === clean)) throw new Error("mode='decide' 时必须提供有效的 choice_id。");
    if (!existing && exec.userPromptedPermissions?.includes(permissionId)) throw new Error("待授权操作已变更，请重新核对。");
    if (existing && (existing.executed || (existing.status !== "pending" && existing.status !== "pending_orchestrator")
      || !await rt.actionConfirmations.markDispatched(existing.id, ctx))) return rt.inspectWorker(ticketId, ctx);
    const res = await rt.respondExternalAgentPermission(ticketId, permissionId, clean, runEpoch, ctx, fp).catch(async err => {
      if (existing) await rt.actionConfirmations.markOutcome(existing.id, "unknown");
      throw err;
    });
    if (existing) {
      await rt.actionConfirmations.resolveProgrammatically(existing.id, {
        status: "approved", selectedChoiceId: clean, resultSummary: existing.cardId ? "已通过对话处理" : "主智能体已处理", markExecuted: true,
      }, ctx);
      await rt.actionConfirmations.markOutcome(existing.id, "confirmed");
    }
    return res;
  }
  const redact = (t: string) => rt.connectionManager.redact(t);
  const choices = pending.choices.map((c) => compact({ id: c.id, label: redact(c.label), kind: c.kind })), title = redact(pending.title);
  const c = await ensureCard(rt, {
    cid: src.conversationId, topicId: st?.conversationToTopic?.[String(src.conversationId)], ticketId, callId: src.callId,
    kind: "external_permission", fp, built: AC.buildExternalPermissionCard(title, choices, inp.reason ? redact(inp.reason) : undefined),
    payload: { kind: "external_permission", ticketId, runEpoch, permissionId, title, choices },
  }, ctx);
  await rt.harness.commit(async (tx) => {
    const live = (await tx.doc(KuloStateDoc)).tickets[ticketId];
    if (!live?.externalExecution || live.runEpoch !== runEpoch) return;
    if (!live.externalExecution.pendingPermissions?.some((p) => p.id === permissionId)) return;
    const prev = live.externalExecution.userPromptedPermissions ?? [];
    if (!prev.includes(permissionId)) {
      live.externalExecution.userPromptedPermissions = [...prev, permissionId];
      live.updatedAt = Date.now();
    }
  }, ctx);
  await rt._broadcastTickets(ctx);
  const decideTool = isAcpMainBrain(rt)
    ? `kulo_tasks(action="approve_permission", task_id="${ticketId}", permission_id="${permissionId}", run_epoch=${runEpoch}, mode="decide", choice_id="<cid>")`
    : "kulo_external_permission(mode='decide')";
  return {
    status: "awaiting_user_confirmation", cardId: c.cardId, requestId: c.id, ticketId, runEpoch, permissionId,
    message: `已向用户展示外部智能体权限确认卡片（含选项与手动输入），对话不阻塞；若用户直接在聊天中回复，可再次调用 ${decideTool} 立即生效并自动收口卡片。`,
  };
}

export async function ensureExternalPermissionUserFallback(
  rt: HubRuntime,
  inp: { ticketId: string; permissionId: string; runEpoch: number; conversationId: number; reason?: string },
  ctx: Context = BG,
): Promise<boolean> {
  if (rt._rt.closed) return false;
  const st = await rt.harness.snapshot(KuloStateDoc, ctx), tk = st?.tickets[inp.ticketId], exec = tk?.externalExecution;
  if (!tk || !exec?.runId || tk.status !== "running" || tk.waiting || tk.runEpoch !== inp.runEpoch) return false;
  if (tk.originConversationId !== inp.conversationId || !await rt.harness.commit((tx) => canAnswerWorkerPermission(tx, tk, inp.permissionId), ctx)) return false;
  const pending = exec.pendingPermissions?.find((p) => p.id === inp.permissionId && p.choices.length > 0);
  if (!pending) return false;
  const fp = AC.externalPermissionFingerprint(inp.ticketId, inp.runEpoch, pending, exec.runId);
  const existing = await rt.actionConfirmations.lookup(inp.conversationId, "external_permission", fp, ctx);
  if (existing?.executed || existing?.cardId) return false;
  const autoChoice = evaluateInScopeWorkerPermission(tk, pending);
  if (autoChoice) {
    try {
      await rt.respondExternalAgentPermission(inp.ticketId, inp.permissionId, autoChoice, inp.runEpoch, ctx, fp);
      return true;
    } catch {
      if (!await rt.harness.commit((tx) => canAnswerWorkerPermission(tx, tk, inp.permissionId), ctx)) return false;
    }
  }
  await handleExternalAgentPermission(
    rt,
    { ticketId: inp.ticketId, permissionId: inp.permissionId, runEpoch: inp.runEpoch, mode: "ask_user", reason: inp.reason ?? "主脑未能自动裁决该外部客户端权限申请，请直接确认。" },
    { conversationId: inp.conversationId, callId: `kulo:ext-perm-fallback:${inp.ticketId}:${inp.runEpoch}:${inp.permissionId}` },
    ctx,
  );
  return true;
}

export async function askUserForTicket(
  rt: HubRuntime, params: AskUserForTicketParams, src: { conversationId: number; callId: string }, ctx: Context = BG,
) {
  const st = await rt.harness.snapshot(KuloStateDoc, ctx), tk = st?.tickets[params.ticketId];
  if (!tk || !isTicketUnfinished(tk)) throw new Error(`任务 '${params.ticketId}' 不存在或已结束。`);
  if ((tk.originConversationId ?? Number(ROOT_CONVERSATION_ID)) !== src.conversationId) throw new Error("该任务不属于当前会话。");
  const entryRunEpoch = tk.runEpoch, entryWaitingRequestId = tk.waiting?.requestId;
  const redact = (t: string) => rt.connectionManager.redact(t), question = redact(params.question.trim());
  if (!question) throw new Error("向用户确认时必须提供清晰的问题描述。");
  const options = (params.options ?? []).slice(0, 11).map((o, i) => compact({
    id: o.id.trim() || `opt_${i}`, label: redact(o.label.trim()).slice(0, 120), tone: o.tone,
    value: o.value?.trim() ? redact(o.value.trim()).slice(0, 400) : undefined, action: o.action === "stop" ? ("stop" as const) : undefined,
  })).filter((o) => o.label.length > 0);
  const now = Date.now();
  let cardId: string | undefined, requestId: string;
  if (params.showCard !== false) {
    const fp = AC.ticketDecisionFingerprint({ ticketId: tk.id, runEpoch: entryRunEpoch, question, options });
    const c = await rt.actionConfirmations.ensurePendingCard({
      conversationId: src.conversationId, topicId: st?.conversationToTopic?.[String(src.conversationId)],
      ticketId: tk.id, callId: src.callId, kind: "ticket_decision", fingerprint: fp,
      ...(() => { const b = AC.buildTicketDecisionCard({ title: tk.title, question, options }); return { cardInput: b.input, logicalIds: b.logicalIds }; })(),
      payload: compact({ kind: "ticket_decision" as const, ticketId: tk.id, runEpoch: entryRunEpoch, question, options }),
      supersedeTicketWait: true, expectedRunEpoch: entryRunEpoch, expectedPriorWaitingRequestId: entryWaitingRequestId, hasExpectedPriorWait: true,
      preBindInTx: async (tx, draft) => {
        const live = (await tx.doc(KuloStateDoc)).tickets[tk.id];
        if (!live || live.status !== "waiting" || live.runEpoch !== entryRunEpoch) {
          throw new KuloHttpError(409, "ticket_epoch_changed", "任务运行代次或等待状态已变更，旧等待确认请求已失效。");
        }
        if (draft.payload.kind === "ticket_decision") draft.payload.expectedControl = await captureTicketControlSnapshotInTx(tx, live);
        live.waiting = compact({ reason: "user" as const, since: now, detail: question, options: options.length ? options : undefined, requestId: draft.id });
        live.updatedAt = now;
      },
      bindInTx: async (tx, record) => {
        const live = (await tx.doc(KuloStateDoc)).tickets[tk.id];
        if (!live || live.status !== "waiting" || live.runEpoch !== entryRunEpoch || live.waiting?.requestId !== record.id) return;
        live.waiting = compact({ reason: "user" as const, since: now, detail: question, options: options.length ? options : undefined, cardId: record.cardId, requestId: record.id });
        live.updatedAt = now;
      },
    }, ctx);
    cardId = c.confirmation.cardId;
    requestId = c.confirmation.id;
  } else {
    requestId = `cfm_wait_${AC.hashConfirmationValue([tk.id, entryRunEpoch, src.callId, now, randomUUID()]).slice(0, 24)}`;
    let supersededCards: P.UiCardSnapshot[] = [];
    await rt.harness.commit(async (tx) => {
      const live = (await tx.doc(KuloStateDoc)).tickets[tk.id];
      if (!live || live.status !== "waiting" || live.runEpoch !== entryRunEpoch) {
        throw new KuloHttpError(409, "ticket_epoch_changed", "任务运行代次或等待状态已变更，旧等待确认请求已失效。");
      }
      if ((live.waiting?.requestId ?? undefined) !== entryWaitingRequestId) {
        throw new KuloHttpError(409, "ticket_epoch_changed", "任务已进入新的等待确认请求，旧等待请求已失效。");
      }
      supersededCards = (await rt.actionConfirmations.supersedePendingForTicketInTx(tx, tk.id, "任务已进入新的等待确认请求")).settledCards;
      live.waiting = compact({ reason: "user" as const, since: now, detail: question, options: options.length ? options : undefined, requestId });
      live.updatedAt = now;
    }, ctx);
    for (const sc of supersededCards) await rt.uiCards.notifyCardChanged(sc);
  }
  await rt._broadcastTickets(ctx);
  const acp = isAcpMainBrain(rt);
  const steerName = acp ? `kulo_tasks(action="steer", task_id="${tk.id}", text="...")` : "kulo_steer";
  const stopName = acp ? `kulo_tasks(action="stop", task_id="${tk.id}")` : "kulo_stop";
  return {
    status: "awaiting_user_decision", ticketId: tk.id, ...compact({ cardId, requestId }), question, options,
    message: `已向用户发起任务决策确认（支持按钮选择、手动输入或在聊天中直接回复，对话不阻塞；若用户在聊天中回复继续方案，调用 ${steerName} 即可恢复任务并自动收口卡片；若用户明确取消、暂不授权或要求结束任务，请直接调用 ${stopName}，系统会直接停止任务并自动收口卡片，切勿用 ${steerName} 让 Worker 自行结束）。`,
  };
}

const isPreDispatchTicketRejection = (err: unknown): boolean =>
  (err instanceof ProjectError || err instanceof KuloHttpError)
  && (err.status === 403 || err.status === 404 || err.status === 409)
  && (err as { code?: unknown }).code !== "request_intent_conflict";

export async function submitUiAction(rt: HubRuntime, input: P.UiActionInput): Promise<P.UiActionReceipt> {
  const card = await rt.uiCards.get(input.cardId);
  if (!card) throw new UiCardError("ui_card_not_found", "卡片不存在。", 404);
  if (card.cardId.startsWith("uic_service_")) return rt._rt.specialists.cards.submit(input, card);
  const modelCfg = rt._rt.settingsStore.get().model;
  if (!isNativeInputCard(input.cardId) && !modelCfg.defaultModel.trim() && !P.isMainBrainProviderId(modelCfg.mainBrain?.provider)) throw new UiCardError("model_not_selected", "请先选择供应商和模型。", 400);
  const st = await rt.harness.snapshot(KuloStateDoc, BG), cid = card.originConversationId;
  const request = await rt.actionConfirmations.getByCardId(input.cardId);
  const isTicketWaitReq = Boolean(
    request && "ticketId" in request.payload && request.payload.ticketId && !request.payload.ticketId.startsWith("chat:")
    && (request.kind === "ticket_decision" || request.kind === "computer_handoff" || request.kind === "host_action"),
  );
  const cardCas: AC.ActionConfirmationCardCas | undefined = request ? compact({
    requestId: request.id, cardId: input.cardId, expectedCardRevision: input.revision,
    expectedCardInstanceId: request.cardInstanceId, expectedWaitingRequestId: isTicketWaitReq ? request.id : undefined,
  }) : undefined;
  const rawDirectStop = resolveDirectStopCardTarget(request, input.actionId);
  const directStop = rawDirectStop && !rawDirectStop.ticketId.startsWith("chat:") ? rawDirectStop : undefined;
  if (!isOrchestratorConversation(cid, st)) {
    if (!isActiveSettingsConversation(cid, await rt.harness.snapshot(SettingsAssistantDoc, BG))) {
      throw new UiCardError("content_scope_denied", "请在主对话中提交卡片。", 403);
    }
  } else {
    const topic = st?.topics?.[st.conversationToTopic?.[String(cid)] ?? ""];
    if (topic?.deletedAt) throw new UiCardError("content_scope_denied", "当前对话已删除。", 403);
    if (topic?.projectId && card.status === "ready" && !directStop) {
      await rt.harness.commit((tx) => cardProjectScope(tx, cid, card), BG);
      await rt.projects.ensureAuthorized(topic.projectId, BG);
    }
  }
  if (isNativeInputCard(input.cardId)) return submitNativeInput(rt.uiCards, card, input);
  if (!directStop) {
    const logical = request ? request.actionMap[input.actionId] : undefined;
    if (request && logical === "manual") {
      const p = request.payload, ticketId = "ticketId" in p ? p.ticketId : undefined, tools = MANUAL_TOOLS[p.kind] ?? [];
      const runManual = async () => {
        if ((await rt.uiCards.canSubmitPreflight(input, { conversationId: cid })) !== "ready") {
          return rt.uiCards.submit(input, { conversationId: cid });
        }
        let txCommitted = false;
        let rejectedWhileNotActiveWait = false;
        try {
          const receipt = await rt.uiCards.submit(input, { conversationId: cid }, {
            beforeConversationSubmit: async (tx, ctx) => {
              if (ticketId) {
                const tk = (await tx.doc(KuloStateDoc)).tickets[ticketId];
                if ("runEpoch" in p && typeof p.runEpoch === "number") {
                  const parkedSameWait = (p.kind === "computer_handoff" || p.kind === "host_action")
                    && tk?.status === "waiting" && tk.waiting?.requestId === request.id && tk.runEpoch === p.runEpoch + 1;
                  if (!tk || (tk.runEpoch !== p.runEpoch && !parkedSameWait)) {
                    throw new ProjectError(409, "ticket_authority_changed", "任务运行代次已变更，旧确认卡片已失效。");
                  }
                }
                await assertTicketOperationInTx(tx, ticketId, undefined, p.kind === "ticket_decision" ? p.expectedControl : undefined);
                if ((p.kind === "ticket_decision" || p.kind === "host_action" || p.kind === "computer_handoff")
                    && (tk?.status !== "waiting" || !tk.waiting?.requestId || tk.waiting.requestId !== request.id
                      || request.cardId !== input.cardId || tk.waiting.cardId !== input.cardId)) {
                  rejectedWhileNotActiveWait = tk?.waiting?.requestId !== request.id;
                  throw new ProjectError(409, "ticket_authority_changed", "任务等待确认请求已变更，手动输入已失效。");
                }
              }
              const res = await rt.actionConfirmations.resolveFromUiSubmitInTx(tx, ctx.card.cardId, ctx.action.id, ctx.values);
              if (!res) return;
              if (tools.length) await injectEventToolsInTx(tx, cid, [...tools]);
              const tk = ticketId ? (await tx.doc(KuloStateDoc)).tickets[ticketId] : undefined;
              if (tk?.status === "waiting" && tk.waiting?.reason === "user") {
                const now = Date.now();
                tk.waiting = compact({
                  reason: "coordinator" as const, since: now, detail: res.manualInstruction || tk.waiting.detail,
                  waitToken: p.kind === "host_action" ? `host-action-req:${res.id}` : undefined, requestId: res.id,
                });
                tk.updatedAt = now;
              }
            },
            afterSubmitBeforeAcpTurn: async () => {
              txCommitted = true;
              if (ticketId) await Promise.resolve(rt._broadcastTickets(BG)).catch(() => {});
            },
          });
          txCommitted = true;
          return receipt;
        } catch (e) {
          if (!txCommitted && !(e instanceof UiCardError) && isPreDispatchTicketRejection(e)) {
            const msg = rt.connectionManager.redact(e instanceof Error ? e.message : "任务控制权或代次已变更，确认已失效。");
            await rt.actionConfirmations.markPreDispatchRejected(request.id, msg, BG, cardCas ? { ...cardCas, rejectedWhileNotActiveWait } : undefined);
            warnSkip("Manual confirmation submission rejected", e);
          }
          throw e;
        }
      };
      return ticketId ? rt._rt.delivery.queueTicket(ticketId, runManual) : runManual();
    }
    if (request?.payload.kind === "ticket_decision" && logical) {
      const p = request.payload, chosen = p.options.find((o) => o.id === logical);
      const steerText = chosen?.value ?? chosen?.label ?? logical;
      const steerCmdId = `ticket-decision:${request.cardId ?? request.id}`;
      if ((await rt.uiCards.canSubmitPreflight(input, { conversationId: cid })) !== "ready") {
        const receipt = await rt.uiCards.submit(input, { conversationId: cid });
        const curReq = await rt.actionConfirmations.getById(request.id, BG);
        if (receipt.deduplicated && curReq && !curReq.executed && (curReq.status === "pending" || curReq.status === "approved")) {
          await rt._rt.ticketControl.steerTicket({
            ticketId: p.ticketId, commandId: steerCmdId, text: steerText, decisionOptionId: logical,
            expectedRunEpoch: p.runEpoch, expectedWaitingRequestId: request.id, expectedWaitingCardId: input.cardId,
            ...(p.expectedControl ? { expectedControl: p.expectedControl } : {}),
            atomicUiCommit: async (tx) => {
              await rt.actionConfirmations.resolveProgrammaticallyInTx(tx, request.id, { status: "approved", selectedChoiceId: logical, markExecuted: true });
              return { proceed: true };
            },
          }, BG);
        }
        return receipt;
      }
      let txCommitted = false;
      let uiOutcome: UiSubmitOutcome | undefined;
      try {
        return await rt.uiCards.submit(input, { conversationId: cid }, {
          beforeConversationSubmit: async (tx, ctx) => {
            await rt.actionConfirmations.resolveFromUiSubmitInTx(tx, ctx.card.cardId, ctx.action.id, ctx.values, { markExecuted: true });
          },
          commitRunner: async (uiWork) => {
            await rt._rt.ticketControl.steerTicket({
              ticketId: p.ticketId, commandId: steerCmdId, text: steerText, decisionOptionId: logical,
              expectedRunEpoch: p.runEpoch, expectedWaitingRequestId: request.id, expectedWaitingCardId: input.cardId,
              ...(p.expectedControl ? { expectedControl: p.expectedControl } : {}),
              atomicUiCommit: async (tx) => {
                uiOutcome = await uiWork(tx);
                return { proceed: uiOutcome.ok };
              },
            }, BG);
            txCommitted = true;
            if (!uiOutcome) uiOutcome = await rt.harness.commit(uiWork, BG);
            return uiOutcome;
          },
        });
      } catch (e) {
        if (!txCommitted && !(e instanceof UiCardError) && isPreDispatchTicketRejection(e)) {
          const msg = rt.connectionManager.redact(e instanceof Error ? e.message : "任务控制权或代次已变更，确认已失效。");
          await rt.actionConfirmations.markPreDispatchRejected(request.id, msg, BG, cardCas);
          warnSkip("Ticket decision resume rejected", e);
        }
        throw e;
      }
    }
    let resolvedInTx: AC.PendingActionConfirmation | undefined;
    return rt.uiCards.submit(input, { conversationId: cid }, {
      beforeConversationSubmit: async (tx, ctx) => {
        if (request?.payload.kind === "staged_apply") {
          const stagedOut = await submitStagedDecisionInTx(tx, request, ctx.card.cardId, ctx.action.id);
          if (stagedOut) return stagedOut;
        }
        if (request) {
          resolvedInTx = await rt.actionConfirmations.resolveFromUiSubmitInTx(tx, ctx.card.cardId, ctx.action.id, ctx.values);
          if (resolvedInTx?.payload.kind === "customization_validate" && resolvedInTx.status === "approved") {
            await injectEventToolsInTx(tx, cid, ["kulo_customization"]);
          }
        }
      },
      afterSubmitBeforeAcpTurn: async (receipt) => {
        if (request?.payload.kind === "staged_apply" && receipt.status === "cancelled") {
          if (!receipt.deduplicated) await Promise.resolve(rt._broadcastTickets(BG)).catch(() => {});
          return;
        }
        await applyResolvedConfirmation(rt, receipt, cid, request, resolvedInTx);
      },
    });
  }
  const { ticketId, reason } = directStop;
  return rt._rt.delivery.queueTicket(ticketId, async () => {
    let admitted: AdmittedTicketStop | undefined;
    let txCommitted = false;
    let rejectedWhileNotActiveWait = false;
    if (!(await rt.uiCards.hasCommandReceipt(cid, input.commandId))) {
      const [livePend, liveSt] = await Promise.all([rt.actionConfirmations.getByCardId(input.cardId, BG), rt.harness.snapshot(KuloStateDoc, BG)]);
      const liveTk = liveSt?.tickets?.[ticketId];
      if (livePend?.supersededByWait || (liveTk && canDirectStopTicket(liveTk)
          && (liveTk.status !== "waiting" || !liveTk.waiting?.requestId || liveTk.waiting.requestId !== livePend?.id || liveTk.waiting.cardId !== input.cardId))) {
        if (request && livePend?.status === "pending") {
          const msg = rt.connectionManager.redact("任务等待确认请求已变更，旧确认卡片无法停止当前任务。");
          await rt.actionConfirmations.markPreDispatchRejected(request.id, msg, BG, cardCas ? { ...cardCas, rejectedWhileNotActiveWait: true } : undefined);
        }
        throw new ProjectError(409, "ticket_authority_changed", "任务等待确认请求已变更，旧确认卡片无法停止当前任务。");
      }
    }
    try {
      const receipt = await rt.uiCards.submit(input, { conversationId: cid }, {
        directStop: true,
        beforeConversationSubmit: async (tx, ctx) => {
          const [acDoc, stDoc] = await Promise.all([tx.doc(AC.ActionConfirmationsDoc), tx.doc(KuloStateDoc)]);
          const pend = acDoc.byCardId?.[input.cardId];
          const livePend = pend ? acDoc.byId?.[pend.id] : undefined;
          const casMismatch = !pend || !livePend
            || (request !== undefined && (pend.id !== request.id || livePend.id !== request.id))
            || pend.cardId !== input.cardId || livePend.cardId !== input.cardId || ctx.card.cardId !== input.cardId
            || pend.cardRevision === undefined || pend.cardRevision !== input.revision || livePend.cardRevision !== input.revision
            || pend.cardInstanceId === undefined || livePend.cardInstanceId !== pend.cardInstanceId
            || (request?.cardInstanceId !== undefined && pend.cardInstanceId !== request.cardInstanceId);
          if (casMismatch || pend.status !== "pending" || livePend.status !== "pending" || pend.executed === true || (pend.effect !== undefined && pend.effect !== "none")) {
            throw new ProjectError(409, "ticket_authority_changed", "该确认卡片已结算或已失效。");
          }
          const stopCas: AC.ActionConfirmationCardCas = {
            requestId: pend.id, cardId: input.cardId, expectedCardRevision: input.revision,
            expectedCardInstanceId: pend.cardInstanceId,
          };
          if (pend.payload.kind === "computer_handoff" && Date.now() >= pend.payload.expiresAt) {
            throw new ProjectError(409, "ticket_authority_changed", "人工接管确认卡片已过期。");
          }
          const t = stDoc.tickets[ticketId];
          if (!t) {
            throw new ProjectError(404, "ticket_not_found", "任务不存在。");
          }
          if ("runEpoch" in pend.payload && typeof pend.payload.runEpoch === "number") {
            const parkedSameWait = (pend.payload.kind === "computer_handoff" || pend.payload.kind === "host_action")
              && t.status === "waiting" && t.waiting?.requestId === pend.id && t.runEpoch === pend.payload.runEpoch + 1;
            if (t.runEpoch !== pend.payload.runEpoch && !parkedSameWait) {
              throw new ProjectError(409, "ticket_authority_changed", "任务运行代次已变更，旧确认卡片已失效。");
            }
          }
          if (pend.payload.kind === "ticket_decision" && pend.payload.expectedControl) {
            await assertTicketControlCasInTx(tx, t, pend.payload.expectedControl);
          }
          if (canDirectStopTicket(t)) {
            if (
              t.status !== "waiting"
              || !t.waiting?.requestId
              || t.waiting.requestId !== pend.id
              || pend.cardId !== input.cardId
              || t.waiting.cardId !== input.cardId
            ) {
              rejectedWhileNotActiveWait = t.waiting?.requestId !== pend.id;
              throw new ProjectError(409, "ticket_authority_changed", "任务等待确认请求已变更，旧确认卡片无法停止当前任务。");
            }
            const resolvedDenied = await AC.resolveCardConfirmationDeniedInTx(tx, ctx.card.cardId, ctx.action.id, stopCas);
            if (!resolvedDenied) {
              throw new ProjectError(409, "ticket_authority_changed", "该确认卡片已被其他操作处理。");
            }
            admitted = await admitTicketStopInTx(tx, { ticketId, reason });
            return { resultSummary: "已停止任务", systemEffect: { kind: "ticket_stopped", ticketId, reason: admitted.stoppedReason } as JsonObject };
          }
          const resolvedSettled = await AC.resolveCardConfirmationDeniedInTx(tx, ctx.card.cardId, ctx.action.id, stopCas);
          if (!resolvedSettled) {
            throw new ProjectError(409, "ticket_authority_changed", "该确认卡片已被其他操作处理。");
          }
          const status = t.status;
          const resultSummary = status === "stopped" ? "任务已停止" : status === "closed" ? "任务已关闭" : "任务已完成";
          return { resultSummary, systemEffect: { kind: "ticket_already_settled", ticketId, status } as JsonObject };
        },
        afterSubmitBeforeAcpTurn: async (rcpt) => {
          txCommitted = true;
          if (admitted) {
            const snap = await rt.harness.snapshot(KuloStateDoc, BG), tk = snap?.tickets[ticketId];
            if (tk) {
              await finalizeTicketStop(rt._rt.ticketControl.finalizeTicketStopDeps(), {
                ticketId, reason: admitted.stoppedReason, epoch: admitted.epoch, previousEpoch: admitted.previousEpoch,
                ...compact({ activeTaskId: admitted.activeTaskId, priorWaitingCardId: admitted.priorWaitingCardId }), snapshot: snap, ticket: tk,
              }, BG);
            }
          } else if (rcpt.deduplicated && (await rt.harness.snapshot(KuloProjectsDoc, BG))?.cancellations?.[ticketId]) {
            await rt._rt.ticketControl.stopTicketDirect(ticketId, reason, BG);
          }
        },
      });
      txCommitted = true;
      return receipt;
    } catch (e) {
      if (!txCommitted && request && !(e instanceof UiCardError) && isPreDispatchTicketRejection(e)) {
        const msg = rt.connectionManager.redact(e instanceof Error ? e.message : "任务控制权或等待请求已变更，确认已失效。");
        await rt.actionConfirmations.markPreDispatchRejected(request.id, msg, BG, cardCas ? { ...cardCas, rejectedWhileNotActiveWait } : undefined);
        warnSkip("Direct stop confirmation submission rejected", e);
      }
      throw e;
    }
  });
}

async function runDispatched(
  rt: HubRuntime, id: string, label: string, fallback: string, work: () => Promise<unknown>,
  classify?: (err: unknown) => "failed_pre_dispatch" | "unknown",
) {
  if (!await rt.actionConfirmations.markDispatched(id)) return;
  try {
    await work();
    await rt.actionConfirmations.markOutcome(id, "confirmed");
  } catch (err) {
    const msg = rt.connectionManager.redact(err instanceof Error ? err.message : fallback);
    await rt.actionConfirmations.markOutcome(id, classify ? classify(err) : "unknown", msg);
    console.warn(`[KuloConfirmation] ${label}`, msg);
  }
}

async function applyResolvedConfirmation(
  rt: HubRuntime,
  receipt: P.UiActionReceipt,
  cid: number,
  initialRequest: AC.PendingActionConfirmation | undefined,
  resolvedInTx: AC.PendingActionConfirmation | undefined,
) {
  const res = resolvedInTx ?? (initialRequest ? await rt.actionConfirmations.getById(initialRequest.id, BG) : undefined);
  if (!res) return;
  if (receipt.deduplicated && (res.executed || AC.effectiveConfirmationEffect(res) !== "none")) return;
  const p = res.payload;
  if (p.kind === "computer_handoff") return rt.resolveComputerHandoff(p.ticketId, res.status === "approved" ? "done" : "cancel", res.manualInstruction);
  if (p.kind === "host_action") {
    await waitBriefly(rt._rt.hostActions.executeResolvedHostAction(res, cid).catch((e) => warnSkip("Host action execution failed", e)), 4_000);
    return;
  }
  if (res.status !== "approved") return;
  if (p.kind === "external_permission" && res.selectedChoiceId) {
    await runDispatched(rt, res.id, "External permission execution skipped", "外部权限回应失败",
      () => rt.respondExternalAgentPermission(p.ticketId, p.permissionId, res.selectedChoiceId!, p.runEpoch, BG, res.fingerprint));
  } else if (p.kind === "staged_apply") {
    await runDispatched(rt, res.id, "Staged apply execution skipped", "应用暂存更改失败",
      () => rt.applyStagedChanges({ expectedRunEpoch: p.runEpoch, expectedDigest: p.expectedDigest, commandId: p.commandId, ticketId: p.ticketId, paths: p.paths, allowConflicts: p.allowConflicts, originConversationId: cid }),
      (e) => ((e as { code?: unknown })?.code === "staged_conflict" || (e as { code?: unknown })?.code === "env_offline" ? "failed_pre_dispatch" : "unknown"));
  } else if (p.kind === "customization_validate" && !resolvedInTx) {
    await injectTools(rt, cid, ["kulo_customization"]);
  }
}

export async function reconcileDispatchedConfirmations(rt: HubRuntime, ctx: Context = BG): Promise<void> {
  const redact = (t: string) => rt.connectionManager.redact(t);
  for (const rec of await rt.actionConfirmations.reconcileDispatchedOnStartup(ctx)) {
    const p = rec.payload, cmdId = `action-recovery:${rec.id}:unknown`;
    try {
      if (p.kind === "host_action") {
        const notice = redact(`服务在执行已批准的本机操作「${p.summary}」（设备 ${p.envName} / ${p.envId}）期间发生重启或切换，操作已发出但未收到最终回执（未自动重放）。请先通过只读方式核验实际状态，切勿盲目重复执行具有副作用的命令。`);
        if (p.ticketId) await rt.steerTicket({ ticketId: p.ticketId, commandId: cmdId, text: notice, internalResume: true }, ctx);
        else {
          const origin = await rt.harness.conversation(rec.conversationId as ConversationId, ctx);
          if (origin) {
            const draft = buildHostActionResultDraft({
              requestId: `kulo:${cmdId}`, refId: rec.id, envId: p.envId, envName: p.envName, body: notice,
              instruction: "请用当前对话语言简洁告知用户需要核实，不要暴露内部卡片或工单编号。", redact,
            });
            const submitted = await rt.harness.commit((tx) => submitAutomaticChatInputWithMeta(tx, origin, draft), ctx);
            if (submitted.acpRelay) {
              await rt._rt.topics?.ensureTopicWatchedByConversation(submitted.acpRelay.conversationId, ctx).catch(() => {});
              await rt._rt.mainBrain?.runner.enqueueRelay(submitted.acpRelay, ctx).catch(() => {});
            }
          }
        }
      } else if (p.kind === "staged_apply" || p.kind === "external_permission") {
        await rt.steerTicket({
          ticketId: p.ticketId, commandId: cmdId, internalResume: true,
          text: "服务在应用已批准操作期间发生重启或切换，当前结果未知且未自动重放。请先只读检查工作区或外部任务现状后再决定下一步。",
        }, ctx);
      }
    } catch (e) {
      warnSkip(`Startup unknown ${p.kind} recovery skipped`, e);
    }
  }
}

export async function handleBoardTool(rt: HubRuntime, params: BoardToolParams, src: { conversationId: number }, ctx: Context = BG) {
  const redact = (t: string) => rt.connectionManager.redact(t);
  if (params.action === "search" || params.action === "read") {
    if (params.action === "read" && !params.boardId?.trim()) throw new ProjectError(400, "board_id_required", "读取交接板须提供 board_id。");
    const [st, pr, sa] = await Promise.all([
      rt.harness.snapshot(KuloStateDoc, ctx), rt.harness.snapshot(KuloProjectsDoc, ctx), rt.harness.snapshot(SettingsAssistantDoc, ctx),
    ]);
    if (params.action === "read") return { board: readTaskBoard(st, pr, sa, src.conversationId, params.boardId!, redact) };
    const boards = searchTaskBoards(st, pr, sa, src.conversationId, params.query ?? "", params.includeArchived !== false, redact);
    return { boards, count: boards.length };
  }
  if (!params.commandId?.trim()) throw new ProjectError(400, "invalid_command_id", "写入交接板须提供唯一 command_id。");
  const { action: _a, query: _q, includeArchived: _i, ...rest } = params;
  const out = await rt.harness.commit(async (tx) => writeTaskBoardInTx(
    await tx.doc(KuloStateDoc), await tx.doc(KuloProjectsDoc), await tx.doc(SettingsAssistantDoc),
    compact({ ...rest, commandId: params.commandId!, conversationId: src.conversationId, now: Date.now() }), redact,
  ), ctx);
  return { board: out.board, deduplicated: out.deduplicated };
}

export async function prepareWorkerCollaborationContext(rt: HubRuntime, tk: Readonly<P.TicketRecord>, ctx: Context) {
  if (!tk.boardId && !tk.reviewTicketId) return {};
  const redact = (t: string) => rt.connectionManager.redact(t);
  const boardContext = tk.boardId ? await rt.harness.commit(async tx =>
    workerBoardContext(await tx.doc(KuloStateDoc), await tx.doc(KuloProjectsDoc), tk, redact), ctx) : undefined;
  if (!tk.reviewTicketId) return compact({ boardContext });
  const target = await rt.harness.commit(async (tx) => cloneDurable(await currentReviewSource(tx, tk)), ctx);
  const col = await collectReviewPackAssets({ target, inspectStagedDiff: (tid, fp) => rt.inspectStagedDiff(tid, fp, ctx), redact });
  if (tk.memberExecution?.previewOnly) {
    if (col.assets.reduce((size, a) => size + a.bytes.length, 0) > MAX_INLINE_TEXT_BYTES) {
      throw new ProjectError(409, "preview_review_too_large", "评审材料超过文本预览限制，请缩小评审范围。");
    }
    await rt.harness.commit(async tx => { await currentReviewSource(tx, tk); }, ctx);
    return compact({ boardContext, reviewContext: JSON.stringify({
      ticketId: target.id, snapshot: col.snapshotNote, materials: col.assets.map(a => ({ name: a.name, text: a.bytes.toString("utf8") })),
    }) });
  }
  const pack = await writeReviewPackToScratchEnv({
    reviewTicket: tk, target, assets: col.assets, snapshotNote: col.snapshotNote, envManager: rt.envManager, context: ctx,
    assertActive: () => rt.harness.commit(async (tx) => { await currentReviewSource(tx, tk); }, ctx),
  });
  return compact({ boardContext, reviewContext: pack.promptSection, reviewMaterialized: tk.externalExecution ? pack.materialized : undefined });
}

export async function resolveAndroidInput(rt: HubRuntime, scope: AndroidToolScope & { deviceId: string }, action: P.AndroidAction, args: Record<string, unknown>) {
  return resolveValidatedAndroidInput({ uploads: rt.uploads, mediaSource: (cid) => rt.mediaSource(cid), validateMediaInput: (id, src) => rt._rt.mediaDelivery.validateMediaInput(id, src) }, scope, action, args);
}

export async function canReviewRelationship(rt: HubRuntime): Promise<boolean> {
  if (rt._rt.closed || rt._rt.recovering) return false;
  const [st, sa] = await Promise.all([rt.harness.snapshot(KuloStateDoc, BG), rt.harness.snapshot(SettingsAssistantDoc, BG)]);
  const cids = new Set([
    Number(rt.rootConversation.id),
    ...Object.values(st?.topics ?? {}).filter((t) => !t.deletedAt).map((t) => t.conversationId),
    ...(sa?.conversationId == null ? [] : [sa.conversationId]),
  ]);
  const busy = await Promise.all([...cids].map(async (id) => {
    const [live, inbox] = await Promise.all([rt.harness.snapshot(LiveDoc, id as ConversationId, BG), rt.harness.snapshot(InboxDoc, id as ConversationId, BG)]);
    return Boolean(live?.run || inbox?.items.length || live?.compactions?.some((c) => c.blocking));
  }));
  return !busy.some(Boolean);
}

export async function reviewRelationship(rt: HubRuntime, inp: { current: string; updates: string; signal: AbortSignal }) {
  if (inp.signal.aborted) throw new Error("协作关系更新已取消。");
  if (!await canReviewRelationship(rt)) return { content: null, defer: true };
  if (!rt._rt.settingsStore.getModel().defaultModel.trim()) return { content: null, defer: true };
  const agent = rt._resolveOrchestratorAgent();
  const [st, pr, forgotten] = await Promise.all([
    rt.harness.snapshot(KuloStateDoc, BG), rt.harness.snapshot(KuloProjectsDoc, BG), rt.personality.getForgottenTerms(),
  ]);
  const conv = await rt.harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { ...agent, extensions: [rt._rt.ext.redactionExt], maxTurns: 1, instructions: RELATIONSHIP_REVIEW_INSTRUCTIONS },
  }, BG);
  await rt.harness.commit(async (tx) => {
    const r = await tx.doc(RelationshipReviewsDoc);
    r.conversationIds = [...r.conversationIds, Number(conv.id)].slice(-128);
  }, BG);
  const abort = () => void conv.abort(BG).catch((e) => console.error("[KuloRelationshipAbort]", e));
  inp.signal.addEventListener("abort", abort, { once: true });
  try {
    if (inp.signal.aborted) throw new Error("协作关系更新已取消。");
    const sub = await conv.submit({
      type: "input", whenBusy: "reject",
      content: JSON.stringify({
        current: inp.current, newConversationEvidence: inp.updates,
        currentActivity: { foregroundBusy: false, work: buildRecentWorkSnapshot({ state: st, projects: pr, conversationId: Number(rt.rootConversation.id) }).content },
        ...(forgotten.length ? { forgottenTerms: forgotten.map((i) => i.term) } : {}),
      }),
    }, BG);
    await sub.wait(BG);
    if (inp.signal.aborted) throw new Error("协作关系更新已取消。");
    const entry = (await conv.entries({}, 10, undefined, BG)).items.find((i) => AssistantEntry.is(i));
    const msg = entry && AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
    if (!msg || msg.role !== "assistant") throw new Error("主模型未返回有效的协作关系检查结果。");
    if (msg.stopReason === "error" || msg.stopReason === "aborted" || msg.stopReason === "length") throw new Error("主模型未完整完成协作关系检查。");
    return validateRelationshipReviewDecision(msg.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim(), inp.current, forgotten);
  } finally {
    inp.signal.removeEventListener("abort", abort);
  }
}

export { computeHubUsageStats } from "./hub-usage.js";

export async function transcribeHubVoiceAsset(
  rt: HubRuntime, assetId: string, opts: ChatVoiceTarget, c: Context = BG,
): Promise<P.ChatAttachment> {
  // A new project draft has no conversation yet. It cannot inherit the root chat's media grants.
  const topicId = opts.topicId || (opts.projectId === undefined ? "root" : undefined);
  const readTarget = async (tx: Tx) => {
    const t = topicId ? (await tx.doc(KuloStateDoc)).topics?.[topicId] : undefined;
    if (topicId && (!t || t.deletedAt != null)) throw new VoiceError(404, "voice_topic_not_found", "通话所属会话不存在或已删除。");
    if ((opts.expectedConversationId != null && opts.expectedConversationId !== t?.conversationId)
      || (opts.projectId !== undefined && t?.projectId != null && opts.projectId !== t.projectId)) {
      throw new ProjectError(409, "project_binding_changed", "会话或项目已变更，请确认后重试。");
    }
    const projectId = opts.projectId ?? t?.projectId;
    const scope = await chatProjectScope(tx, { projectId, targetDeviceId: t?.targetDeviceId }, undefined, opts.expectedProjectScope);
    return { scope, cid: t?.conversationId, topicProject: t?.projectId ?? null };
  };
  const dest = await rt.harness.commit(readTarget, c);
  const recheck = () => rt.harness.commit(async (tx) => {
    const cur = await readTarget(tx);
    if (cur.cid !== dest.cid || cur.scope !== dest.scope || cur.topicProject !== dest.topicProject) {
      throw new ProjectError(409, "project_binding_changed", "会话或项目已变更，请确认后重试。");
    }
    const access = await ticketReviewScope(tx);
    const sameTopic = cur.cid !== undefined && (opts.projectId === undefined || opts.projectId === cur.topicProject);
    const loaded = rt.uploads.getUpload(assetId, (r) => {
      const granted = rt.uploads.isUploadOwner(r, opts.principalId) || (sameTopic && r.referenceScopes?.includes(`conversation:${cur.cid}`));
      if (r.internalOnly || !granted || canUseUploadSource(access, r) === false) {
        throw new VoiceError(403, "voice_asset_forbidden", "无权读取这段语音。");
      }
    });
    if (!loaded || loaded.record.kind !== "audio") throw new VoiceError(404, "voice_asset_not_found", "语音资源不存在。");
    return loaded;
  }, c);
  if (topicId) await rt._voiceTopic(topicId, true);
  const loaded = await recheck();
  if (loaded.record.transcript?.text && loaded.record.transcript.status !== "failed") return rt.uploads.toChatAttachment(loaded.record);
  if (!(await rt.voice.snapshot()).asr.enabled) throw new VoiceError(409, "voice_asr_disabled", "请先开启语音转文本。");
  await recheck();
  const existing = rt._rt.voiceTranscriptions.get(assetId);
  if (existing) {
    const result = await existing;
    await recheck();
    return result;
  }
  const job = (async () => {
    c.abortSignal?.throwIfAborted();
    const transcript = await rt.voice.transcribe(loaded.filePath, c.abortSignal);
    await recheck();
    const text = (await rt.connectionManager.processText(transcript)).text;
    await recheck();
    const att = rt.uploads.saveTranscript(assetId, { text, status: "ready" });
    rt._rt.topics.refreshAll();
    return att;
  })();
  rt._rt.voiceTranscriptions.set(assetId, job);
  try {
    return await job;
  } finally {
    rt._rt.voiceTranscriptions.delete(assetId);
  }
}
