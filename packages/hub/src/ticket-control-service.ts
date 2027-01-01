import { randomUUID } from "node:crypto";
import { amendExecution, type RetiredAssignment } from "./execution-amendment.js";
import { checkDeclinedDraft } from "./staged-review.js";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import type { KuloActionConfirmations } from "./action-confirmations.js";
import * as AR from "./agent-routing.js";
import { chatWorkForTicket } from "./chat-work.js";
import { chatRoutingData, KuloUserEntry } from "./chat-submissions.js";
import { memberFileBoundary } from "./member-preview.js";
import { workspaceDispatchPolicy } from "./workspace-assignment.js";
import { asRecord } from "./core/validation.js";
import type { ChatVoiceTarget } from "./chat-attachment-deliveries.js";
import type { AcpMainBrainRelayDispatch } from "./chat-control.js";
import type { KuloConnections } from "./connections.js";
import type { HubServices } from "./core/hub-kernel.js";
import { compact } from "./core/validation.js";
import * as DR from "./delivery-receipts.js";
import { executeApprovedHostAction } from "./hub-host-actions.js";
import { replyContext, userDisplayEntry } from "./hub-chat-pipeline.js";
import type { HubDeliveryCoordinator } from "./hub-delivery-coordinator.js";
import type { HubHostActions } from "./hub-host-actions.js";
import type { HubRuntimeGates, LiveSettingsStore, TurnContextReader } from "./hub-kernel-ports.js";
import { projectScopeKey } from "./main-brain-scope.js";
import type { HubWatchdog } from "./restart-gate.js";
import type { KuloMediaJobs } from "./media-jobs.js";
import { assertProjectBinding, KuloProjects, KuloProjectsDoc } from "./projects.js";
import { formatUserTaskInstructionMessage } from "./prompts/events-and-jobs.js";
import { RESTART_GATE_CONTINUE_OPTION_ID, RESTART_GATE_WAIT_TOKEN_PREFIX } from "./restart-gate.js";
import { claimAutomaticRework } from "./scheduler-relay.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import { SettingsAssistantDoc } from "./settings-assistant.js";
import * as S from "./state.js";
import { pruneClosedSubagentsInTx, settlePendingSubagentsInTx } from "./ticket-subagent-compat.js";
import { assertRecoveryGuard, sameRecoveryScope } from "./task-recovery.js";
import { cloneDurable, isTicketClosed, resolveTicketExecMode } from "./ticket-card-view.js";
import { workerFollowUpBlock } from "./ticket-handoff.js";
import { resolveOriginTurnControlInputs, type TicketDispatchService } from "./ticket-dispatch-service.js";
import * as TD from "./ticket-dispatch.js";
import { validPreferenceIds } from "./memory-preferences.js";
import type { TicketStagedApplyService } from "./ticket-quota-pause.js";
import type { TicketReconciler } from "./ticket-reconciler.js";
import {
  assertTicketOperationInTx, assertTicketStopAuthorityInTx, captureTicketControlSnapshotInTx,
  pendingTicketResult, safeTicketCard, ticketResultReview, ticketReviewScope, type TicketControlCasSnapshot,
} from "./ticket-review.js";
import { ticketInputUpload } from "./ticket-upload-access.js";
import { resolveTicketControlConversationInTx } from "./work-handoff-mailbox.js";
import { canKuloSuperviseGroupTicketInTx, isDisallowedAutoCrossConvInput } from "./workspace-task-status.js";
import { checkWorkerModelInTx } from "./worker-model-runtime.js";
import * as TS from "./ticket-stop.js";
import type { CloseTicketParams, SteerTicketParams } from "./tools-router.js";
import type { KuloUiCards } from "./ui-cards.js";
import type { KuloUploadStore } from "./uploads.js";
import { classifyTicketOutcome, recordTicketOutcomeToWorkingMemory } from "./working-memory.js";

const BG = BACKGROUND_CONTEXT;
function fail(status: number, code: string, message: string): never { TD.failProject(status, code, message); }

function assertWorkerFollowUp(t: Readonly<P.TicketRecord>) {
  const block = workerFollowUpBlock(t);
  if (block === "active") {
    fail(409, "worker_session_resume_unsupported", "该客户端无法在执行中接收补充要求，也不支持恢复原会话。补充要求未送达，请在任务结束后核对结果，再决定是否另行派单。");
  }
  if (block === "settled") {
    fail(409, "worker_session_resume_unsupported", "该客户端不支持恢复原会话，任务未重新执行。请先核对已有结果和已执行的操作，再决定是否另行派单。");
  }
}

const isPendingConf = (s: string) => s === "pending" || s === "pending_orchestrator";
const hasLiveChild = (st: Readonly<S.KuloDurableState>, t: Readonly<P.TicketRecord>) =>
  Object.values(st.tickets).some((o) => o.id !== t.id && !isTicketClosed(o) && sameRecoveryScope(t, o) && o.supersedes?.includes(t.id));

type SteerTicketInput = SteerTicketParams & {
  originTurn?: TD.ModelOriginTurn;
  assistant?: P.TopicAssistant;
  expectedControl?: TicketControlCasSnapshot;
  expectedRunEpoch?: number;
  expectedWaitingRequestId?: string;
  expectedWaitingCardId?: string;
  atomicUiCommit?: (tx: Tx) => Promise<{ proceed: boolean }>;
  onWorkspaceResponse?(tx: Tx): Promise<void>;
};
type CloseTicketInput = CloseTicketParams & { originTurn?: TD.ModelOriginTurn };
export type StopTicketOrigin =
  | { conversationId: number; toolTaskId: number; assistant?: P.TopicAssistant; expectedControl?: TicketControlCasSnapshot; expectedWaitingRequestId?: string; expectedWaitingCardId?: string }
  | { conversationId?: number; originTurn: TD.ModelOriginTurn; assistant?: P.TopicAssistant; expectedControl?: TicketControlCasSnapshot; expectedWaitingRequestId?: string; expectedWaitingCardId?: string }
  | { client?: { chatWork?: P.ChatWork }; conversationId?: number; assistant?: P.TopicAssistant; expectedControl?: TicketControlCasSnapshot; expectedWaitingRequestId?: string; expectedWaitingCardId?: string };

export interface TicketControlPorts {
  turnContext: TurnContextReader; reconciler: TicketReconciler; watchdog: Pick<HubWatchdog, "untrack">;
  hostActions: Pick<HubHostActions, "execDeps">;
  stagedApply: Pick<TicketStagedApplyService, "discardTicketStagedWorkspace">;
  remoteAgents?: { isRemoteTicket: (t: Readonly<P.TicketRecord>) => boolean; request: (req: P.ExternalAgentRequest, ctx?: Context) => Promise<P.ExternalAgentResponse> };
  ticketDispatch: Pick<TicketDispatchService, "agentDispatchSource">; mediaJobs: () => KuloMediaJobs;
  workerTicketTask: ReturnType<typeof createWorkerTicketTask>;
  transcribeVoiceAsset: (assetId: string, opts: ChatVoiceTarget, ctx: Context) => Promise<unknown>;
  onWorkspaceTaskEnded?: (topicId: string, cid: number) => void;
  onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, ctx: Context) => Promise<unknown> | void;
}
interface TicketControlServiceDeps {
  harness: Harness; envManager: EnvManager; projects: KuloProjects; uploads: KuloUploadStore;
  connectionManager: KuloConnections; actionConfirmations: KuloActionConfirmations; uiCards: KuloUiCards;
  liveSettings: LiveSettingsStore; delivery: HubDeliveryCoordinator; runtimeGates: HubRuntimeGates; ports: TicketControlPorts;
}

export class TicketControlService {
  readonly #d: TicketControlServiceDeps;

  constructor(
    init: TicketControlServiceDeps | {
      services: Pick<HubServices, "harness" | "envManager" | "projects" | "uploads" | "connectionManager" | "actionConfirmations" | "uiCards" | "settings" | "runtimeGates">;
      delivery: HubDeliveryCoordinator; ports: TicketControlPorts;
    },
  ) {
    this.#d = TD.unpackServices<TicketControlServiceDeps>(init);
  }

  #redact = (v: string) => this.#d.connectionManager.redact(v);
  #card = (t: Readonly<P.TicketRecord>) => t.status === "stopped" ? safeTicketCard(t, { state: "stopped" })
    : S.toTicketCardView(t, this.#d.liveSettings.get().roles);
  #online = (t: Readonly<P.TicketRecord>) => TD.areTicketDevicesOnline(t, (id) => this.#d.envManager.getEnvDescriptor(id));
  #captureEntryControl = (ticketId: string, ctx: Context) =>
    this.#d.harness.commit(async (tx) => {
      const tk = S.ownRecordValue((await tx.doc(S.KuloStateDoc)).tickets, ticketId);
      return tk ? captureTicketControlSnapshotInTx(tx, tk) : undefined;
    }, ctx);
  #snap = (ctx: Context) => this.#d.harness.snapshot(S.KuloStateDoc, ctx);
  #ack = (id: string, intent: DR.DeliveryIntent | undefined, ctx: Context) =>
    this.#d.harness.commit((tx) => DR.writeDeliveryReceipt(tx, intent, { ticketId: id }), ctx);
  #resolveConf = (id: string, status: "approved" | "denied", choice: string, summary: string, ctx: Context, markExecuted = true) =>
    this.#d.actionConfirmations.resolveProgrammatically(id, { status, selectedChoiceId: choice, resultSummary: summary, markExecuted }, ctx);
  #deliver = <T>(
    id: string, intent: DR.DeliveryIntent | undefined, ctx: Context,
    run: (r?: Readonly<DR.DeliveryReceipt>) => Promise<T>, replay: (r: Readonly<DR.DeliveryReceipt>) => Promise<T>,
  ) => this.#d.delivery.withDelivery(intent, ctx, (r) => this.#d.delivery.queueTicket(id, () => run(r)), replay);

  async #resolveOrigin<T extends { originConversationId?: number; originToolTaskId?: number; originTurn?: TD.ModelOriginTurn }>(p: T, ctx: Context) {
    const norm = TD.normalizeModelOriginTurn(p.originTurn, p.originConversationId, p.originToolTaskId);
    const eff = norm && p.originConversationId === undefined ? { ...p, originConversationId: norm.conversationId } : p;
    const recoveryGuard = norm
      ? (() => resolveOriginTurnControlInputs(this.#d.harness, norm, ctx, p.originConversationId).then((a) => (a[0] && S.WorkerRecoveryEntry.is(a[0]) ? a[0].data : undefined)))()
      : this.#d.ports.turnContext.currentRecoveryGuard(p.originConversationId, ctx, p.originToolTaskId);
    return { norm, eff, recoveryGuard: await recoveryGuard };
  }

  async receiptTicket(receipt: Readonly<DR.DeliveryReceipt>, ctx: Context) {
    const id = String(receipt.ack.ticketId);
    return this.#d.harness.commit(async (tx) => {
      const scope = await ticketReviewScope(tx), t = S.ownRecordValue(scope.state.tickets, id);
      if (!t) throw new Error(`Stored delivery refers to a missing ticket '${id}'`);
      const review = ticketResultReview(scope, t);
      return review || pendingTicketResult(t) ? safeTicketCard(t, review) : this.#card(t);
    }, ctx);
  }

  async #replayStop(receipt: Readonly<DR.DeliveryReceipt>, ctx: Context) {
    const id = String(receipt.ack.ticketId);
    const t = S.ownRecordValue((await this.#snap(ctx))?.tickets, id);
    if (!t) throw new Error(`Stored delivery refers to a missing ticket '${id}'`);
    if (t.status === "stopped") {
      await this.#d.actionConfirmations.settlePendingForTicket(id, "任务已停止", undefined, ctx);
      if (typeof receipt.continuation.priorWaitingCardId === "string") {
        await this.#d.uiCards.settle(receipt.continuation.priorWaitingCardId, { status: "cancelled", resultSummary: "任务已停止" });
      }
      await this.#d.runtimeGates.broadcastTickets(ctx);
    }
    return this.receiptTicket(receipt, ctx);
  }

  async retryTicket(ticketId: string, ctx: Context = BG, commandId?: string, supplied?: DR.DeliveryIntent) {
    const intent = supplied ?? DR.clientDeliveryIntent({ type: "ticket.retry", ticketId, commandId });
    return this.#deliver(ticketId, intent, ctx, () => this.#steerTicket({
      commandId: commandId?.trim() || `retry-${ticketId}-${Date.now()}`, ticketId, resetRecovery: true, internalResume: true,
      text: "The user requested a retry of this ticket. Diagnose the prior failure or blocker, continue execution within scope, and report verified results.",
    }, ctx, intent), (r) => this.receiptTicket(r, ctx));
  }

  async steerTicket(p: SteerTicketInput, ctx: Context = BG, supplied?: DR.DeliveryIntent) {
    DR.assertValidReplyReference(p.replyTo);
    const frozenControl = p.expectedControl ?? await this.#captureEntryControl(p.ticketId, ctx);
    const effInput = frozenControl && !p.expectedControl ? { ...p, expectedControl: frozenControl } : p;
    const intent = supplied ?? DR.clientDeliveryIntent(compact({
      type: "ticket.steer" as const, ticketId: p.ticketId, commandId: p.commandId, text: p.text,
      attachments: p.attachments, replyTo: p.replyTo, decisionOptionId: p.decisionOptionId || undefined,
      resetRecovery: p.resetRecovery ? true : undefined, interrupt: p.interrupt ? true : undefined,
    }), p.principalId);
    return this.#deliver(p.ticketId, intent, ctx, (r) => this.#steerTicket(effInput, ctx, intent, r), (r) => this.receiptTicket(r, ctx));
  }

  async #steerTicket(p: SteerTicketInput, ctx: Context, intent?: DR.DeliveryIntent, prior?: Readonly<DR.DeliveryReceipt>): Promise<P.TicketCardView> {
    const d = this.#d;
    const { norm, eff, recoveryGuard } = await this.#resolveOrigin(p, ctx);
    const originConvId = eff.originConversationId;
    const cleanCmdId = p.commandId?.trim();
    const snap = await this.#snap(ctx);
    const t = S.ownRecordValue(snap?.tickets, p.ticketId);
    if (!t) throw new Error(`Ticket '${p.ticketId}' not found`);
    if (originConvId !== undefined && originConvId !== t.originConversationId) {
      const turnInputs = norm
        ? await resolveOriginTurnControlInputs(d.harness, norm, ctx, originConvId)
        : [await d.ports.turnContext.currentControlInput(originConvId, ctx, p.originToolTaskId)];
      const allowWatchdog = Boolean(await d.harness.commit(tx => canKuloSuperviseGroupTicketInTx(tx, originConvId, t.id, p.assistant, { requireControllable: true }), ctx));
      if (turnInputs.some((e) => isDisallowedAutoCrossConvInput(e, t.id, allowWatchdog))) fail(403, "ticket_scope_denied", "自动后台回合无权跨会话控制移交任务。");
    }
    if (p.onWorkspaceResponse && (t.status !== "waiting" || t.waiting?.requestId || t.waiting?.cardId || t.waiting?.waitToken)) {
      fail(409, "workspace_question_expired", "问题已过期，或需要单独确认。");
    }
    if (prior?.phase === "admitted" && (prior.continuation.mode === "stop" || t.status === "stopped")) {
      const reason = typeof prior.continuation.reason === "string" && prior.continuation.reason.trim() ? prior.continuation.reason : p.text;
      const stopOrigin: StopTicketOrigin | undefined = norm
        ? compact({ conversationId: originConvId, originTurn: norm, expectedControl: p.expectedControl })
        : originConvId !== undefined && p.originToolTaskId !== undefined
          ? compact({ conversationId: originConvId, toolTaskId: p.originToolTaskId, expectedControl: p.expectedControl })
          : p.expectedControl ? { expectedControl: p.expectedControl } : undefined;
      return this.#stopTicket(p.ticketId, reason, ctx, cleanCmdId, stopOrigin, intent, prior);
    }
    const memberSource = t.memberExecution && originConvId !== undefined
      ? await d.ports.ticketDispatch.agentDispatchSource(originConvId, p.originToolTaskId, ctx, undefined, norm)
      : undefined;
    const authorize = async (tx: Tx) => {
      const state = await tx.doc(S.KuloStateDoc);
      const live = S.ownRecordValue(state.tickets, t.id) ?? t;
      const isDedupRestartContinue = p.decisionOptionId === RESTART_GATE_CONTINUE_OPTION_ID
        && (!live.waiting?.waitToken?.startsWith(RESTART_GATE_WAIT_TOKEN_PREFIX) || live.wakePending === true);
      const isSuperagent = originConvId !== undefined && Boolean(await canKuloSuperviseGroupTicketInTx(tx, originConvId, live.id, p.assistant, { requireControllable: true }));
      if (!isTicketClosed(live)) await assertTicketOperationInTx(tx, live, originConvId, p.expectedControl, compact({ ignoreRunEpoch: isDedupRestartContinue || undefined, allowGroupSuperagent: isSuperagent || undefined }));
      if (p.expectedRunEpoch !== undefined && live.runEpoch !== p.expectedRunEpoch) {
        fail(409, "ticket_authority_changed", "任务运行代次已变更，旧确认卡片已失效。");
      }
      if (p.expectedWaitingRequestId !== undefined && (live.status !== "waiting" || !live.waiting?.requestId || live.waiting.requestId !== p.expectedWaitingRequestId)) {
        fail(409, "ticket_authority_changed", "任务等待确认请求已变更，旧确认卡片已失效。");
      }
      if (p.expectedWaitingCardId !== undefined && live.waiting?.cardId !== p.expectedWaitingCardId) {
        fail(409, "ticket_authority_changed", "任务等待确认卡片已更换，旧确认卡片已失效。");
      }
      if (originConvId !== undefined) await checkDeclinedDraft(tx, live.id, memberSource?.input?.id);
      // A terminal ticket cannot be reassigned. Its original private chat may now be a historical item.
      const member = isTicketClosed(live) ? undefined : live.memberExecution;
      if (live.executionRoute?.kind === "assignment" && !p.internalResume && !p.onWorkspaceResponse &&
          !(live.status === "waiting" && (live.waiting?.cardId || live.waiting?.requestId || live.waiting?.waitToken))) {
        fail(409, "assignment_managed", "请向原执行会话补充要求，由它协调成员修改。");
      }
      if (member && !member.previewOnly && !p.internalResume && !p.decisionOptionId) {
        const limit = originConvId === undefined ? memberFileBoundary(p.text) : memberSource?.fileBoundary;
        if (limit === "preview" || (limit === "read_only" && !(live.executionRoute?.kind === "own" ? live.executionRoute.assignmentScope?.readOnly ?? live.readOnly : live.readOnly))) {
          fail(409, "member_preview_required", "原任务的写入权限超出本次限制。补充未转达，此操作不会停止原任务。请先核对已有改动和执行状态，安全停止旧工作后再按新范围安排。");
        }
      }
      if (member && !p.internalResume && !p.onWorkspaceResponse && !p.decisionOptionId &&
          (memberSource?.input || originConvId === undefined && member.scope === "private")) {
        const ctrl = originConvId !== undefined ? await resolveTicketControlConversationInTx(tx, state, live) : undefined;
        const isCrossOwner = Boolean(originConvId !== undefined && ctrl?.transferredOwner && ctrl.effectiveConversationId === originConvId);
        const groupSuperagent = !isCrossOwner && isSuperagent;
        const policy = workspaceDispatchPolicy(state, isCrossOwner || groupSuperagent ? originConvId! : live.originConversationId!, {
          entryId: memberSource?.entryId, intent: memberSource?.intent, data: asRecord(memberSource?.input?.data),
          text: memberSource?.input ? chatRoutingData(memberSource.input).text : p.text,
          guidingActiveMember: groupSuperagent || (originConvId === undefined && !live.externalExecution && live.status === "running"),
        });
        if (!isCrossOwner && !groupSuperagent && (policy.blocked || (policy.selfOnly && member.mode !== "self") || policy.excludedMemberIds.includes(member.memberId) ||
            (policy.requiredMemberIds.length && !policy.requiredMemberIds.includes(member.memberId)))) {
          fail(409, "agent_binding_conflict", policy.blocked || "本次指定的成员与原任务不同，请另外安排，原任务未更换执行者。");
        }
        if ((isCrossOwner || groupSuperagent) && (policy.excludedMemberIds.includes(member.memberId)
            || (policy.requiredMemberIds.length > 0 && !policy.requiredMemberIds.includes(member.memberId)
              && !(groupSuperagent && policy.requiredMemberIds.includes("kulo"))
              && (!ctrl?.grant?.ownerId || !policy.requiredMemberIds.includes(ctrl.grant.ownerId))))) {
          fail(409, "agent_binding_conflict", "本次指定的成员与原任务不同，请另外安排，原任务未更换执行者。");
        }
      }
      if (p.reviewRequestId && (live.waiting?.reason === "user" || live.waiting?.requestId || live.waiting?.cardId || live.waiting?.waitToken)) {
        fail(409, "review_expired", "任务正在等待用户决定，不能通过自动返工代答。");
      }
      if (p.attachments?.length) {
        if (live.externalExecution && (!live.scratchDir || p.attachments.some((a) => typeof a?.id !== "string"))) {
          fail(400, "external_agent_attachments_unsupported", "外部智能体附件需要有效受管上传及任务草稿箱支持。");
        }
        const scope = await ticketReviewScope(tx);
        for (const a of p.attachments) {
          if (ticketInputUpload(scope, d.uploads, a.id, p.principalId).record.internalOnly) fail(403, "attachment_forbidden", "内部资源不可作为普通附件发送。");
        }
      }
    };
    await d.harness.commit(authorize, ctx);

    let text = p.text;
    const cfg = d.liveSettings.get();
    const conf = d.actionConfirmations;
    let deferredConfResolution: {
      id: string; status: "approved" | "denied"; choiceId: string; summary: string;
    } | undefined;
    let deferredStandaloneCardSettle: { cardId: string; summary: string } | undefined;
    if (originConvId === undefined && p.decisionOptionId) {
      const linked = t.waiting?.requestId ? await conf.getById(t.waiting.requestId, ctx) : undefined;
      const stopReason = TS.resolveSteerDirectStopReason(t, linked, p.decisionOptionId, p.text);
      if (stopReason) {
        if (TS.canDirectStopTicket(t)) {
          const expWaitId = p.expectedWaitingRequestId ?? t.waiting?.requestId;
          if (!expWaitId) fail(409, "ticket_authority_changed", "任务缺少有效等待确认请求标识，旧停止指令已失效。");
          const expCardId = p.expectedWaitingCardId ?? t.waiting?.cardId;
          const directOrigin: StopTicketOrigin = compact({ client: {},
            expectedControl: p.expectedControl, expectedWaitingRequestId: expWaitId, expectedWaitingCardId: expCardId,
          });
          return this.#stopTicket(p.ticketId, stopReason, ctx, cleanCmdId, directOrigin, intent, prior);
        }
        if (linked && isPendingConf(linked.status)) {
          await this.#resolveConf(linked.id, "denied", p.decisionOptionId, t.status === "closed" ? "任务已关闭" : "任务已完成", ctx);
        }
        await this.#ack(p.ticketId, intent, ctx);
        return this.#card(t);
      }
    }
    if (t.externalExecution?.modelRequirement) await d.harness.commit((tx) => checkWorkerModelInTx(tx, d.envManager, t), ctx);
    if (originConvId === undefined && t.waiting?.requestId) {
      const pend = await conf.getById(t.waiting.requestId, ctx);
      if (pend?.payload.kind === "host_action" && isPendingConf(pend.status)) {
        const pay = pend.payload;
        if (p.decisionOptionId === "confirm") {
          const resolved = await this.#resolveConf(pend.id, "approved", "confirm", "已在任务详情允许", ctx, false);
          if (resolved) {
            const exec = await executeApprovedHostAction(d.ports.hostActions.execDeps(), resolved, { actorLabel: "用户", context: ctx });
            text = exec.status === "executed"
              ? `${exec.summaryText}\n请基于实际执行结果继续验证并完成当前任务。`
              : exec.status === "failed"
                ? `${exec.summaryText}\n请基于实际执行结果继续处理或向主智能体汇报。`
                : `本机操作「${pay.summary}」已发出或已处理完成（未重复执行）。请先通过只读方式核验当前状态再继续。`;
          }
        } else if (p.decisionOptionId === "cancel") {
          deferredConfResolution = { id: pend.id, status: "denied", choiceId: "cancel", summary: "已在任务详情拒绝" };
          text = `用户拒绝了在 ${pay.envName} (${pay.envId}) 上执行的本机操作「${pay.summary}」。请勿再次尝试同一操作，改用其他方案或直接向主智能体汇报。`;
        } else {
          const manualText = this.#redact((await d.connectionManager.processText(
            p.text.trim(), { requestId: cleanCmdId ? `task-manual:${pend.id}:${cleanCmdId}` : undefined },
          )).text.trim());
          const originConv = await d.harness.conversation(TD.originConvIdOf(t), ctx);
          let acpRelay: AcpMainBrainRelayDispatch | undefined;
          let settledManualCard: P.UiCardSnapshot | undefined;
          const card = await d.harness.commit(async (tx) => {
            const st = await tx.doc(S.KuloStateDoc);
            const live = S.ownRecordValue(st.tickets, p.ticketId);
            if (!live) throw new Error(`Ticket '${p.ticketId}' not found`);
            await authorize(tx);
            if (live.status !== "waiting" || live.waiting?.requestId !== pend.id) {
              fail(409, "ticket_authority_changed", "任务等待状态或关联确认请求已变更，手动说明已失效。");
            }
            if (pay.runEpoch !== undefined && live.runEpoch !== pay.runEpoch && live.runEpoch !== pay.runEpoch + 1) {
              fail(409, "ticket_authority_changed", "任务运行代次已变更，手动说明已失效。");
            }
            if (S.ownRecordValue(st.processedCommands, cleanCmdId)) DR.legacyDeliveryConflict();
            const resolvedManual = await conf.resolveManualByIdInTx(tx, pend.id, manualText);
            if (!resolvedManual) fail(409, "ticket_authority_changed", "该确认请求已被其他操作处理。");
            if (pend.cardId) {
              settledManualCard = await d.uiCards.settleInTx(tx, pend.cardId, { status: "submitted", resultSummary: "已在任务详情补充说明" });
            }
            S.recordProcessedCommand(st, cleanCmdId, live.id, "steer");
            await DR.writeDeliveryReceipt(tx, intent, { ticketId: live.id });
            const now = Date.now();
            live.waiting = { reason: "coordinator", since: now, detail: manualText || live.waiting?.detail, waitToken: `host-action-req:${pend.id}`, requestId: pend.id };
            live.updatedAt = now;
            if (originConv) {
              const submitted = await TD.submitOriginEventInTx(tx, originConv, {
                content: ({ isAcp }) => this.#redact(formatUserTaskInstructionMessage({ title: live.title, ticketId: live.id, requestId: pend.id, manualText, acpMainBrain: isAcp })),
                requestId: `kulo:task-manual:${pend.id}:${cleanCmdId ?? randomUUID()}`, entryKind: S.CoordinatorEventEntry.kind,
                entryData: { eventKind: "user_task_instruction", requestId: pend.id, ticketId: live.id, manualText, createdAt: now },
                eventTools: ["kulo_host_action_decide"],
              });
              acpRelay = submitted.acpRelay;
            }
            return this.#card(live);
          }, ctx);
          if (settledManualCard) await d.uiCards.notifyCardChanged(settledManualCard);
          if (acpRelay && d.ports.onAcpMainBrainRelay) {
            await Promise.resolve(d.ports.onAcpMainBrainRelay(acpRelay, ctx)).catch(() => {});
          }
          d.runtimeGates.resumeIfNotRecovering();
          await Promise.resolve(d.runtimeGates.broadcastTickets(ctx)).catch(() => {});
          return card;
        }
      }
    }
    if (!p.atomicUiCommit && (t.waiting?.requestId || t.waiting?.cardId)) {
      const pend = await conf.getById(t.waiting.requestId ?? t.waiting.cardId!, ctx);
      const summary = originConvId !== undefined ? "已通过对话处理" : "已在任务详情确认";
      if (pend?.payload.kind === "ticket_decision" && isPendingConf(pend.status)) {
        deferredConfResolution = { id: pend.id, status: "approved", choiceId: p.decisionOptionId ?? "chat", summary };
      } else if (!pend && t.waiting.cardId) {
        deferredStandaloneCardSettle = { cardId: t.waiting.cardId, summary };
      }
    }

    const freeText = originConvId === undefined && !p.systemFollowUp && !p.internalResume && !p.decisionOptionId && text === p.text;
    const src: TD.DispatchSourceContext = memberSource ?? (originConvId !== undefined
      ? await d.ports.ticketDispatch.agentDispatchSource(originConvId, p.originToolTaskId, ctx, undefined, norm)
      : freeText && !t.memberExecution ? { intent: AR.extractAgentDispatchIntent(text, cfg.roles, d.envManager.listEnvs(), cfg.externalClients) } : {});
    const reviewing = src.relaySettledReady && !src.input;
    const reviewRequestId = p.reviewRequestId ?? (reviewing ? src.relayRequestId : undefined);
    if (reviewing && !reviewRequestId) fail(409, "review_expired", "无法核对原任务验收请求，请用户确认。");
    if (reviewRequestId && (eff.attachments?.length || eff.resetRecovery || eff.interrupt || eff.internalResume)) {
      fail(409, "rework_scope_denied", "验收中的返工不能添加附件、重置恢复状态或中断其他执行。");
    }
    if (src.intent && !t.memberExecution) {
      const onlineEnvIds = new Set(d.envManager.listEnvs().filter((e) => e.online).map((e) => e.id));
      const choice = AR.resolveAgentDispatch({
        roles: cfg.roles, externalClients: cfg.externalClients, language: cfg.presentation.language,
        intent: src.intent, requestedRole: t.role, taskKind: t.agentAssignment?.taskKind, projectId: t.projectId, envId: t.envId, trustedManual: true,
        mainBrain: (t.relayAssistant ?? cfg.model).mainBrain, onlineEnvIds,
      });
      const boundRole = AR.resolveRoleOrDirectClient(t.role, cfg.roles, cfg.externalClients, cfg.presentation.language)
        ?? P.resolveRolePresetFromPool(cfg.roles, t.role).preset;
      if (choice.role !== t.role) {
        fail(409, "agent_binding_conflict", `该任务固定由「${boundRole?.label ?? t.role}」执行。本次点名了其他 Agent，请创建对应的新任务，不能通过继续操作更换执行者。`);
      }
      AR.assertAgentDispatchAvailable(boundRole, { envs: d.envManager.listEnvs(), envId: t.envId });
    }
    if (S.ownRecordValue(snap?.processedCommands, cleanCmdId)) DR.legacyDeliveryConflict();
    if (snap) assertRecoveryGuard(snap, recoveryGuard);
    if (recoveryGuard && recoveryGuard.ticketId !== p.ticketId) throw new Error("自动恢复只能推进当前失败任务。");
    if (isTicketClosed(t)) fail(409, "ticket_stopped", `Ticket '${p.ticketId}' was explicitly stopped or closed and cannot auto-resume.`);
    const project = await TD.assertTicketProjectAuthorized(d.projects, d.envManager, t, ctx);

    const workerConv = await d.harness.conversation(t.workerConversationId as ConversationId, ctx);
    if (!workerConv) throw new Error(`Worker conversation for '${p.ticketId}' not found`);
    if (cleanCmdId && (await d.harness.commit((tx) => tx.submissionByRequest(workerConv.id, `kulo:steer:${cleanCmdId}`), ctx))) {
      DR.legacyDeliveryConflict();
    }

    const resolvedAtts = d.uploads.resolveAttachments(p.attachments);
    const prompt = (await d.connectionManager.processText(
      text, { requestId: cleanCmdId ? `steer:${t.id}:${cleanCmdId}` : undefined, replyText: p.replyTo?.text },
    )).text.trim() || "请查看补充附件并继续原任务。";
    const replyTo = p.replyTo
      ? { messageId: p.replyTo.messageId, role: p.replyTo.role, text: this.#redact(p.replyTo.text), ...(p.replyTo.excerpt ? { excerpt: true } : {}) }
      : undefined;
    const modelPrompt = replyContext(prompt, replyTo);
    for (const { record } of resolvedAtts) {
      if (record.kind === "audio") {
        await d.ports.transcribeVoiceAsset(record.id, {
          topicId: t.originTopicId ?? "root", projectId: t.projectId, expectedConversationId: originConvId ?? t.originConversationId,
          expectedProjectScope: project ? projectScopeKey(project) : undefined, principalId: p.principalId || d.envManager.localEnvId,
        }, ctx);
      }
    }
    const prepared = d.uploads.buildMultimodalContent(`【主控补充引导】\n${modelPrompt}`, p.attachments);
    const attIds = resolvedAtts.map((i) => i.record.id);
    type SteerOut = { card: P.TicketCardView; created: boolean; injected: boolean; interruptTarget?: { envId: string; runId: string }; remoteSteerRunId?: string; settledUiCard?: P.UiCardSnapshot };
    let retiring: RetiredAssignment[] = [];
    const res = await d.harness.commit<SteerOut>(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const live = S.ownRecordValue(st.tickets, eff.ticketId);
      if (!live || isTicketClosed(live)) fail(409, "ticket_stopped", "任务已停止，不能恢复。");
      const plan = live.schedule?.plan;
      if (plan?.cancelledAt || plan?.pauseReason && live.waiting?.reason === "time" ||
        plan?.preferenceIds?.length && !await validPreferenceIds(tx, plan.preferenceIds, live.originProjectId ?? undefined)) {
        fail(409, "schedule_paused", "持续任务已暂停，请先核实授权。");
      }
      if (live.schedule && !TD.isTicketOriginTopicAlive(st, await tx.doc(SettingsAssistantDoc), live.originTopicId)) {
        fail(404, "topic_deleted", "定时任务所属会话已删除。");
      }
      await authorize(tx);
      await checkWorkerModelInTx(tx, d.envManager, live);
      const parking = d.ports.reconciler.isParking(live.id);
      const alreadyActive = eff.internalResume === true && (live.status === "queued" || live.wakePending === true ||
        (live.status === "running" && !live.waiting && !parking));
      if (!alreadyActive) assertWorkerFollowUp(live);
      if (reviewRequestId) await claimAutomaticRework(tx, live, reviewRequestId, originConvId);
      if (S.ownRecordValue(st.processedCommands, cleanCmdId)) DR.legacyDeliveryConflict();
      assertRecoveryGuard(st, recoveryGuard);
      if (eff.resetRecovery) {
        const pr = live.recovery;
        if (pr) {
          for (const rel of Object.values(st.tickets)) {
            if (rel.recovery?.startedAt === pr.startedAt && rel.recovery.rootTicketId === pr.rootTicketId) rel.recovery = undefined;
          }
        }
        live.recovery = live.autoRecoverySuppressed = undefined;
      }
      if (live.projectId && !TD.matchesTicketProjectBinding(assertProjectBinding(await tx.doc(KuloProjectsDoc), live.projectId), live, false)) {
        fail(409, "project_binding_changed", "工作目录已改变，请创建新任务。");
      }
      await p.onWorkspaceResponse?.(tx);
      let settledUiCard: P.UiCardSnapshot | undefined;
      if (p.atomicUiCommit) {
        const uiStep = await p.atomicUiCommit(tx);
        if (!uiStep.proceed) return { card: this.#card(live), created: false, injected: false };
      } else if (deferredConfResolution) {
        if (!live.waiting?.requestId || live.waiting.requestId !== deferredConfResolution.id) {
          fail(409, "ticket_authority_changed", "任务等待确认请求已变更。");
        }
        const resolvedInTx = await conf.resolveProgrammaticallyInTx(tx, deferredConfResolution.id, {
          status: deferredConfResolution.status, selectedChoiceId: deferredConfResolution.choiceId, markExecuted: true,
        });
        if (resolvedInTx?.openCardId) {
          settledUiCard = await d.uiCards.settleInTx(tx, resolvedInTx.openCardId, {
            status: deferredConfResolution.status === "approved" ? "submitted" : "cancelled",
            resultSummary: deferredConfResolution.summary,
          });
        }
      } else if (deferredStandaloneCardSettle && live.waiting?.cardId === deferredStandaloneCardSettle.cardId) {
        settledUiCard = await d.uiCards.settleInTx(tx, deferredStandaloneCardSettle.cardId, {
          status: "submitted", resultSummary: deferredStandaloneCardSettle.summary,
        });
      }
      S.recordProcessedCommand(st, cleanCmdId, live.id, "steer");
      await DR.writeDeliveryReceipt(tx, intent, { ticketId: live.id });
      const noop = (interruptTarget?: { envId: string; runId: string }, remoteSteerRunId?: string) =>
        compact({ card: this.#card(live), created: false, injected: false, interruptTarget, remoteSteerRunId, settledUiCard });
      if (eff.decisionOptionId === RESTART_GATE_CONTINUE_OPTION_ID && (!live.waiting?.waitToken?.startsWith(RESTART_GATE_WAIT_TOKEN_PREFIX) || live.wakePending === true)) {
        return noop();
      }
      if (alreadyActive) return noop();
      if ((freeText || memberSource?.input) && !p.systemFollowUp && !reviewRequestId && !p.internalResume && !p.decisionOptionId &&
          !p.onWorkspaceResponse && !live.waiting?.requestId && !live.waiting?.cardId && !live.waiting?.waitToken) {
        // Only retain a correction attributable to this chat. A model's
        // steer text or a different supervisor's private turn is not a quote.
        const entry = memberSource?.input;
        const correction = freeText && live.memberExecution?.scope === "private" ? prompt :
          entry && KuloUserEntry.is(entry) && !entry.data.workspaceAnswer && originConvId === live.originConversationId &&
          entry.conversationId === originConvId && !chatRoutingData(entry).requestId?.startsWith("kulo:")
            ? chatRoutingData(entry).text : undefined;
        const source = entry && KuloUserEntry.is(entry) && live.memberExecution?.scope !== "private"
          ? entry.data.workspaceSourceEntryId ?? entry.data.workspaceReceivedId ?? +entry.id : undefined;
        retiring = await amendExecution(tx, st, live, correction && this.#redact(correction), typeof source === "number" ? source : undefined);
      }
      if (freeText && !reviewRequestId && live.status === "ready") live.requestedReplyEpoch = live.runEpoch + 1;
      if (replyTo) await tx.appendEntry(workerConv.id, userDisplayEntry(`【主控补充引导】\n${prompt}`, prepared.attachments, { createdAt: Date.now() }, replyTo));
      live.resumePrompt = [live.resumePrompt, `[Follow-Up / Resume Instructions]\n${modelPrompt}`].filter(Boolean).join("\n\n");
      live.resumeAttachmentIds = [...new Set([...(live.resumeAttachmentIds ?? []), ...attIds])];
      live.updatedAt = Date.now();
      if ((live.externalExecution || live.memberExecution) && live.status === "running") {
        live.wakePending = true;
        const interruptTarget = eff.interrupt && live.externalExecution?.runId
          ? (live.externalExecution.interruptPending = true, { envId: live.envId, runId: live.externalExecution.runId })
          : undefined;
        const remoteSteerRunId = !eff.interrupt && live.externalExecution?.runId && d.ports.remoteAgents?.isRemoteTicket(live)
          ? live.externalExecution.runId : undefined;
        return noop(interruptTarget, remoteSteerRunId);
      }
      if ((live.schedule?.nextRunAt != null && live.schedule.nextRunAt > Date.now()) || live.status === "queued") return noop();
      live.wakePending = true;
      if (live.status === "pausing" || (live.status === "running" && parking)) return noop();
      const { created } = await TD.requeueTicketRunInTx(tx, st, live, {
        workerTask: d.ports.workerTicketTask, prompt: live.resumePrompt, attachmentIds: live.resumeAttachmentIds,
        devicesOnline: this.#online(live), cleanupPending: Boolean(live.cleanupPending),
        summary: "已收到补充要求，等待执行。", now: Date.now(), execMode: resolveTicketExecMode(d.envManager, live),
      });
      return compact({ card: this.#card(live), created, injected: false, settledUiCard });
    }, ctx);

    for (const {ticket, ...stop} of retiring) {
      await TS.finalizeTicketStop(this.finalizeTicketStopDeps(), {
        ...stop, ticket, ticketId: ticket.id, reason: stop.stoppedReason, snapshot: snap,
      }, ctx);
    }
    if (res.settledUiCard) await d.uiCards.notifyCardChanged(res.settledUiCard);

    d.uploads.bindAttachments(p.attachments, `conversation:${Number(workerConv.id)}`, p.principalId);
    if (res.remoteSteerRunId && d.ports.remoteAgents) {
      await d.ports.remoteAgents.request({ operation: "steer", runId: res.remoteSteerRunId, prompt: modelPrompt }, ctx).catch(() => {});
    }
    if (res.interruptTarget) {
      if (res.interruptTarget.envId === P.HUB_REMOTE_ENV_ID && d.ports.remoteAgents) {
        await d.ports.remoteAgents.request({ operation: "cancel", runId: res.interruptTarget.runId }, ctx).catch(() => {});
      } else if (d.envManager.getEnvDescriptor(res.interruptTarget.envId)?.online) {
        await d.envManager.requestExternalAgent(res.interruptTarget.envId, { operation: "cancel", runId: res.interruptTarget.runId }).catch(() => {});
      }
    }
    if (res.created || res.injected) d.runtimeGates.resumeIfNotRecovering();
    if (!res.created && !res.injected && res.card.status === "waiting" && (res.card.envId === P.HUB_REMOTE_ENV_ID || d.envManager.getEnvDescriptor(res.card.envId)?.online)) {
      void d.ports.reconciler.queueEnvReconcile();
    }
    await Promise.resolve(d.runtimeGates.broadcastTickets(ctx)).catch(() => {});
    return res.card;
  }

  async stopTicket(ticketId: string, reason: string | undefined, ctx: Context = BG, cmdOrOrigin?: string | StopTicketOrigin, originArg?: StopTicketOrigin, supplied?: DR.DeliveryIntent) {
    const commandId = typeof cmdOrOrigin === "string" ? cmdOrOrigin : undefined;
    const origin = cmdOrOrigin && typeof cmdOrOrigin === "object" ? cmdOrOrigin : originArg;
    const frozenControl = origin?.expectedControl ?? await this.#captureEntryControl(ticketId, ctx);
    const effOrigin: StopTicketOrigin | undefined = frozenControl
      ? (origin ? { ...origin, expectedControl: frozenControl } : { expectedControl: frozenControl })
      : origin;
    const intent = supplied ?? DR.clientDeliveryIntent({ type: "ticket.stop", ticketId, commandId, reason });
    return this.#deliver(ticketId, intent, ctx, (r) => this.#stopTicket(ticketId, reason, ctx, commandId, effOrigin, intent, r), (r) => this.#replayStop(r, ctx));
  }

  stopTicketDirect(ticketId: string, reason: string | undefined, ctx: Context) {
    return this.#stopTicket(ticketId, reason, ctx, undefined, undefined);
  }

  async settleStaleTicketConfirmations(ticketId: string) {
    if (this.#d.runtimeGates.isClosed()) return;
    const t = S.ownRecordValue((await this.#snap(BG))?.tickets, ticketId);
    if (!t || S.isTicketUnfinished(t)) return;
    const summary = t.status === "stopped" ? "任务已停止" : t.status === "closed" ? "任务已关闭" : "任务已结束";
    await this.#d.actionConfirmations.settlePendingForTicket(ticketId, summary, t.status === "ready" ? { excludeKinds: ["staged_apply"] } : undefined, BG);
  }

  finalizeTicketStopDeps(): TS.FinalizeTicketStopDeps {
    const d = this.#d;
    return {
      memberWake: {workerTask: d.ports.workerTicketTask, online: t => this.#online(t)},
      harness: d.harness, actionConfirmations: d.actionConfirmations, uiCards: d.uiCards, getRoles: () => d.liveSettings.get().roles,
      cancelConnectionRequests: (id) => { d.connectionManager.cancelRequests(id); },
      stopChildTicket: (cid, r, c) => d.delivery.queueTicket(cid, () => this.#stopTicket(cid, r, c, undefined, undefined)),
      stopMediaJobs: async (id) => {
        for (const j of await d.ports.mediaJobs().list({ ticketId: id })) {
          if (!["completed", "failed", "stopped"].includes(j.status)) await d.ports.mediaJobs().stop(j.id);
        }
      },
      releaseTicketExecution: (t) => d.ports.reconciler.releaseTicketExecution(t),
      untrackWorker: (id, prev) => { d.ports.watchdog.untrack(id, prev); },
      resumeIfReady: (pending, ticket) => {
        if (!pending) d.runtimeGates.resumeIfNotRecovering();
        this.#resumeWorkspace(ticket);
      },
      reconcileStoppedOwner: id => {
        void d.projects.reconcileCancellations(BG, id).catch(e => console.error(`[KuloOwnerCleanup:${id}]`, e));
      },
      broadcastTickets: (c) => d.runtimeGates.broadcastTickets(c),
    };
  }

  async #stopTicket(
    ticketId: string, reason: string | undefined, ctx: Context, commandId: string | undefined,
    origin: StopTicketOrigin | undefined, intent?: DR.DeliveryIntent, prior?: Readonly<DR.DeliveryReceipt>, deleteSchedule = false,
  ): Promise<P.TicketCardView> {
    const d = this.#d;
    const normTurn = origin && "originTurn" in origin
      ? TD.normalizeModelOriginTurn(origin.originTurn, origin.conversationId, "toolTaskId" in origin ? (origin as { toolTaskId?: number }).toolTaskId : undefined)
      : undefined;
    const callerConvId = origin?.conversationId ?? normTurn?.conversationId;
    const ctrlInputs = normTurn
      ? await resolveOriginTurnControlInputs(d.harness, normTurn, ctx, callerConvId)
      : [await d.ports.turnContext.currentControlInput(callerConvId, ctx, origin && "toolTaskId" in origin ? origin.toolTaskId : undefined)];
    if (ctrlInputs.some((c) => c && S.WorkerRecoveryEntry.is(c))) {
      fail(409, "recovery_stop_denied", "自动恢复回合不能自行停止任务，请保留现有执行或请求用户决定。");
    }
    if (ctrlInputs.some((c) => c && (S.isAutomaticSystemInputEntry(c) || S.isLegacyAutonomousUserEntry(c)))) {
      fail(409, "automatic_stop_denied", "后台巡检和回报不能代替用户停止任务。请纠偏，或让 Worker 汇报实际阻塞与所需权限。");
    }
    const expectedControl = origin?.expectedControl;
    const client = origin && "client" in origin ? origin.client : undefined;
    const expectedWaitingReqId = origin?.expectedWaitingRequestId;
    const expectedWaitingCardId = origin?.expectedWaitingCardId;
    const authorizeStopInTx = async (tx: Tx, live: Readonly<P.TicketRecord>, ignoreRunEpoch = false) => {
      const allowGroupSuperagent = callerConvId !== undefined && Boolean(await canKuloSuperviseGroupTicketInTx(tx, callerConvId, live.id, origin?.assistant, { requireControllable: true }));
      await assertTicketStopAuthorityInTx(tx, live, callerConvId, expectedControl, compact({ ignoreRunEpoch: ignoreRunEpoch || undefined, allowGroupSuperagent: allowGroupSuperagent || undefined }));
      if (client?.chatWork && prior?.phase !== "admitted") {
        await assertTicketOperationInTx(tx, live, undefined, expectedControl);
        const work = chatWorkForTicket(await tx.doc(S.KuloStateDoc), live);
        if (!work || work.stopBlocked || live.memberExecution?.scope === "private" || !DR.sameDeliveryValue(work, client.chatWork)) {
          fail(409, "ticket_authority_changed", "本次工作已结束或发生变化，请查看最新状态。");
        }
      }
      if (!ignoreRunEpoch && expectedWaitingReqId !== undefined && (live.status !== "waiting" || !live.waiting?.requestId || live.waiting.requestId !== expectedWaitingReqId)) {
        fail(409, "ticket_authority_changed", "任务等待确认请求已变更，旧停止指令已失效。");
      }
      if (!ignoreRunEpoch && expectedWaitingCardId !== undefined && live.waiting?.cardId !== expectedWaitingCardId) {
        fail(409, "ticket_authority_changed", "任务等待确认卡片已更换，旧停止指令已失效。");
      }
    };
    const snap = await this.#snap(ctx);
    const t = S.ownRecordValue(snap?.tickets, ticketId);
    if (!t) throw new Error(`Ticket '${ticketId}' not found`);
    const isModelOrigin = Boolean(
      callerConvId !== undefined || normTurn !== undefined || (origin && "toolTaskId" in origin && origin.toolTaskId !== undefined),
    );
    if (isModelOrigin && S.hasPendingWorkspaceApply(t)) fail(409, "staged_confirmation_required", "请先由用户确认应用或放弃暂存变更。");
    const removeSched = (cur: P.TicketRecord) => {
      if (!deleteSchedule) return;
      if (!cur.schedule) fail(404, "schedule_not_found", "定时任务不存在。");
      cur.schedule.deletedAt ??= Date.now();
      cur.schedule.nextRunAt = null;
      cur.updatedAt = Date.now();
    };
    if (deleteSchedule && (t.status === "closed" || (t.status === "ready" && t.schedule?.repeatEverySeconds === undefined))) {
      return d.harness.commit(async (tx) => {
        const cur = S.ownRecordValue((await tx.doc(S.KuloStateDoc)).tickets, ticketId)!;
        await authorizeStopInTx(tx, cur);
        removeSched(cur);
        await DR.writeDeliveryReceipt(tx, intent, { ticketId });
        return this.#card(cur);
      }, ctx);
    }
    if (prior?.phase === "admitted" && t.runEpoch !== Number(prior.continuation.epoch)) {
      await d.harness.commit(async (tx) => {
        const cur = S.ownRecordValue((await tx.doc(S.KuloStateDoc)).tickets, ticketId);
        if (cur) await authorizeStopInTx(tx, cur, true);
        await DR.writeDeliveryReceipt(tx, intent, { ticketId });
      }, ctx);
      return this.#card(t);
    }
    if (prior?.phase !== "admitted" && S.ownRecordValue(snap?.processedCommands, commandId)) DR.legacyDeliveryConflict();
    if (t.status === "stopped" && !t.cleanupPending) {
      await d.harness.commit(async (tx) => {
        const cur = S.ownRecordValue((await tx.doc(S.KuloStateDoc)).tickets, ticketId)!;
        await authorizeStopInTx(tx, cur, prior?.phase === "admitted");
        if (deleteSchedule) removeSched(cur);
        await DR.writeDeliveryReceipt(tx, intent, { ticketId });
      }, ctx);
      await d.actionConfirmations.settlePendingForTicket(ticketId, "任务已停止", undefined, ctx);
      return this.#card(t);
    }
    let stoppedOwnerId: string | undefined, epoch: number, previousEpoch: number, activeTaskId: number | undefined, priorWaitingCardId = t.waiting?.cardId;
    if (prior?.phase === "admitted") {
      if (callerConvId !== undefined || expectedControl) {
        await d.harness.commit(async (tx) => {
          const cur = S.ownRecordValue((await tx.doc(S.KuloStateDoc)).tickets, ticketId);
          if (cur) await authorizeStopInTx(tx, cur, true);
        }, ctx);
      }
      if (typeof prior.continuation.stoppedOwnerId === "string") stoppedOwnerId = prior.continuation.stoppedOwnerId;
      if (typeof prior.continuation.priorWaitingCardId === "string") priorWaitingCardId = prior.continuation.priorWaitingCardId;
      epoch = Number(prior.continuation.epoch);
      previousEpoch = Number(prior.continuation.previousEpoch ?? t.runEpoch);
      activeTaskId = typeof prior.continuation.taskId === "number" ? prior.continuation.taskId : undefined;
    } else if (t.status === "stopped") {
      previousEpoch = t.runEpoch - 1;
      activeTaskId = t.activeTaskId;
      epoch = await d.harness.commit(async (tx) => {
        const cur = S.ownRecordValue((await tx.doc(S.KuloStateDoc)).tickets, ticketId)!;
        await authorizeStopInTx(tx, cur, true);
        if (deleteSchedule) removeSched(cur);
        await DR.writeDeliveryReceipt(tx, intent, { ticketId }, "admitted", {
          mode: "stop", reason: t.stoppedReason ?? (reason?.trim() || "Stopped by user"), epoch: t.runEpoch, previousEpoch: t.runEpoch - 1,
        });
        return t.runEpoch;
      }, ctx);
    } else {
      const admitted = await d.harness.commit(
        (tx) => TS.admitTicketStopInTx(tx, { ticketId, reason, commandId, intent, deleteSchedule,
          userStopWake: client ? this.finalizeTicketStopDeps().memberWake : undefined, authorizeInTx: authorizeStopInTx }),
        ctx,
      );
      ({ epoch, previousEpoch, activeTaskId, stoppedOwnerId } = admitted);
      priorWaitingCardId = admitted.priorWaitingCardId ?? priorWaitingCardId;
    }
    const card = await TS.finalizeTicketStop(
      this.finalizeTicketStopDeps(),
      { ...compact({ ticketId, epoch, previousEpoch, ticket: t, activeTaskId, priorWaitingCardId, intent, stoppedOwnerId }), snapshot: snap, reason },
      ctx,
    );
    const stopped = S.ownRecordValue((await this.#snap(ctx))?.tickets, ticketId);
    if (stopped && stopped.executionRoute?.kind !== "assignment") {
      void recordTicketOutcomeToWorkingMemory(d.harness, this.#redact, stopped, "ticket_stopped", { detail: reason?.trim() || stopped.stoppedReason }, ctx).catch(() => {});
      if (stopped.status === "stopped") return { ...this.#card(stopped), stoppedReason: reason?.trim() };
    }
    return card;
  }

  #resumeWorkspace(t: Readonly<P.TicketRecord>) {
    if (t.executionRoute?.kind !== "assignment" && t.memberExecution && t.memberExecution.scope !== "private" && t.originTopicId && t.originConversationId) {
      this.#d.ports.onWorkspaceTaskEnded?.(t.originTopicId, t.originConversationId);
    }
  }

  closeTicket(p: CloseTicketInput, ctx: Context = BG, supplied?: DR.DeliveryIntent) {
    const intent = supplied ?? DR.clientDeliveryIntent({
      type: "ticket.close", ticketId: p.ticketId, commandId: p.commandId,
      kind: p.kind, reason: p.reason, replacementTicketId: p.replacementTicketId,
    });
    return this.#deliver(p.ticketId, intent, ctx, () => this.#closeTicket(p, ctx, intent), (r) => this.receiptTicket(r, ctx));
  }

  async #closeTicket(p: CloseTicketInput, ctx: Context, intent?: DR.DeliveryIntent): Promise<P.TicketCardView> {
    const d = this.#d;
    const { eff, recoveryGuard } = await this.#resolveOrigin(p, ctx);
    const cleanCmdId = eff.commandId?.trim();
    type CloseOut = { card: P.TicketCardView; changed: boolean; stagedToDiscard?: P.TicketRecord };
    const { card, changed, stagedToDiscard } = await d.harness.commit<CloseOut>(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const t = S.ownRecordValue(st.tickets, eff.ticketId);
      if (!t) throw new Error(`Ticket '${eff.ticketId}' not found`);
      if (eff.originConversationId !== undefined) {
        const ctrl = await resolveTicketControlConversationInTx(tx, st, t);
        if (ctrl.transferredOwner && ctrl.effectiveConversationId !== eff.originConversationId) {
          fail(403, "ticket_scope_denied", "任务控制权已变更或失效，当前会话无权关闭该任务。");
        }
        const topic = S.ownRecordValue(st.topics, S.ownRecordValue(st.conversationToTopic, String(eff.originConversationId)));
        const isGlobal = S.isActiveRootConversation(eff.originConversationId, st) || Boolean(topic?.master && topic.deletedAt === undefined);
        if (!isGlobal && TD.originConvIdOf(t) !== eff.originConversationId && !(topic?.projectId && t.projectId === topic.projectId)) {
          fail(403, "ticket_scope_denied", "不能跨会话关闭其他对话的任务。");
        }
      }
      if (S.ownRecordValue(st.processedCommands, cleanCmdId)) DR.legacyDeliveryConflict();
      assertRecoveryGuard(st, recoveryGuard);
      if (recoveryGuard && eff.kind !== "superseded") throw new Error("未解决的失败不能在自动恢复中忽略。");
      const viewCard = async () => {
        const scope = await ticketReviewScope(tx), review = ticketResultReview(scope, t);
        return review || pendingTicketResult(t) ? safeTicketCard(t, review) : this.#card(t);
      };
      if (t.status === "closed" && eff.originConversationId === undefined) {
        await DR.writeDeliveryReceipt(tx, intent, { ticketId: eff.ticketId });
        return { card: await viewCard(), changed: false };
      }
      if (S.isTicketUnfinished(t)) throw new Error(`Ticket '${eff.ticketId}' is still ${t.status}; stop it or wait until settled before closing.`);
      if (t.status === "stopped" && eff.originConversationId !== undefined) throw new Error(`Ticket '${eff.ticketId}' is human-stopped; cannot overwrite as closed.`);
      if (eff.originConversationId !== undefined && t.status !== "stopped") await assertTicketOperationInTx(tx, t);
      if (eff.kind === "superseded") {
        if (!eff.replacementTicketId) throw new Error("replacementTicketId is required when kind='superseded'");
        const rep = S.ownRecordValue(st.tickets, eff.replacementTicketId);
        if (!rep || rep.status !== "ready" || !sameRecoveryScope(t, rep) || !rep.supersedes?.includes(t.id)) {
          throw new Error("替代任务尚未成功完成。");
        }
      }
      S.recordProcessedCommand(st, cleanCmdId, eff.ticketId, "close");
      await DR.writeDeliveryReceipt(tx, intent, { ticketId: eff.ticketId });
      const now = Date.now();
      const retireOne = (target: P.TicketRecord, closure: NonNullable<P.TicketRecord["closure"]>, capture: boolean) => {
        let staged: P.TicketRecord | undefined;
        if (eff.originConversationId !== undefined && S.hasPendingWorkspaceApply(target)) {
          fail(409, "staged_confirmation_required", "请先由用户确认应用或放弃原任务的暂存变更。");
        }
        if (!target.cleanupPending && (S.getActiveStagedCwd(target) || S.hasPendingWorkspaceApply(target))) {
          if (capture) staged = cloneDurable(target);
          TD.discardStagedMetadataInTx(target, now);
        }
        S.transitionTicketStatus(target, "closed", now);
        delete target.quotaPause;
        delete target.runHealthStuck;
        delete target.modelEscalation;
        settlePendingSubagentsInTx(st, target.id, now);
        if (target.schedule) target.schedule.nextRunAt = null;
        S.releaseProjectWrite(st, target.id, { force: !target.cleanupPending });
        const pr = target.recovery;
        target.recovery = undefined;
        if (pr || !capture) target.autoRecoverySuppressed = true;
        if (pr) TD.suppressTicketRecoveryLineage(st, target, pr, now);
        target.closure = closure;
        target.updatedAt = now;
        return staged;
      };
      const staged = retireOne(
        t, compact({ kind: eff.kind, reason: eff.reason.trim(), replacementTicketId: eff.replacementTicketId || undefined, at: now }), true,
      );
      if (eff.kind !== "superseded" && t.supersedes?.length && !hasLiveChild(st, t)) {
        const ancestors = TD.collectSupersededAncestors(st, t);
        for (let retired = true; retired;) {
          retired = false;
          for (const anc of ancestors) {
            if (anc.status !== "failed" || hasLiveChild(st, anc)) continue;
            retireOne(anc, { kind: "obsolete", reason: eff.reason.trim() || "替代任务已关闭", at: now }, false);
            retired = true;
          }
        }
      }
      pruneClosedSubagentsInTx(st);
      return { card: await viewCard(), changed: true, stagedToDiscard: staged };
    }, ctx);
    if (stagedToDiscard) {
      await d.ports.stagedApply.discardTicketStagedWorkspace(stagedToDiscard);
      d.runtimeGates.resumeIfNotRecovering();
    }
    if (changed) {
      await d.actionConfirmations.settlePendingForTicket(p.ticketId, "任务已关闭", undefined, ctx);
      await d.runtimeGates.broadcastTickets(ctx);
      const closed = S.ownRecordValue((await this.#snap(ctx))?.tickets, p.ticketId);
      if (closed) this.#resumeWorkspace(closed);
      const outcome = closed ? classifyTicketOutcome(closed, { closureKind: p.kind }) : undefined;
      if (closed && outcome) {
        void recordTicketOutcomeToWorkingMemory(d.harness, this.#redact, closed, outcome, { detail: p.reason }, ctx).catch(() => {});
      }
    }
    return card;
  }

  async stopScheduledTask(ticketId: string, ctx: Context = BG, intent?: DR.DeliveryIntent) {
    const frozenControl = await this.#captureEntryControl(ticketId, ctx);
    const stopOrigin = frozenControl ? { expectedControl: frozenControl } : undefined;
    return this.#deliver(ticketId, intent, ctx, async (r) => {
      const t = S.ownRecordValue((await this.#snap(ctx))?.tickets, ticketId);
      if (!t?.schedule || (t.schedule.deletedAt !== undefined && r?.phase !== "admitted")) fail(404, "schedule_not_found", "定时任务不存在。");
      if (t.status === "closed" || (t.status === "stopped" && !t.cleanupPending)) {
        await this.#ack(ticketId, intent, ctx);
        return this.#card(t);
      }
      return this.#stopTicket(ticketId, "用户停止定时任务", ctx, undefined, stopOrigin, intent, r);
    }, (r) => this.#replayStop(r, ctx));
  }

  async deleteScheduledTask(ticketId: string, ctx: Context = BG, intent?: DR.DeliveryIntent) {
    const frozenControl = await this.#captureEntryControl(ticketId, ctx);
    const stopOrigin = frozenControl ? { expectedControl: frozenControl } : undefined;
    return this.#deliver(ticketId, intent, ctx, async (r) => {
      const t = S.ownRecordValue((await this.#snap(ctx))?.tickets, ticketId);
      if (!t?.schedule) fail(404, "schedule_not_found", "定时任务不存在。");
      if (t.schedule.deletedAt !== undefined && r?.phase !== "admitted") {
        await this.#ack(ticketId, intent, ctx);
        return;
      }
      await this.#stopTicket(ticketId, "用户停止定时任务", ctx, undefined, stopOrigin, intent, r, true);
      await this.#d.runtimeGates.broadcastTickets(ctx);
    }, async (r) => { await this.#replayStop(r, ctx); });
  }
}
