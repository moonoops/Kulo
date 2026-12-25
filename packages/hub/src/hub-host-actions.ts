import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type ConversationHandle, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import { validateHostMaintenanceCommands, type EnvManager } from "@kulo/env";
import {
  classifyShellSafetyFloor, isMainBrainProviderId, isWatchOsPlatform,
  mobileDeviceLabel, resolveEffectiveExecutionMode, type TicketRecord,
} from "@kulo/protocol";
import {
  ActionConfirmationsDoc, buildHostActionConfirmCard, effectiveConfirmationEffect, hostActionFingerprint,
  type KuloActionConfirmations, type PendingActionConfirmation,
} from "./action-confirmations.js";
import {
  isAcpMainBrainConversationInTx, submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch, type AcpMainBrainRelayTurnHandle, type AutomaticChatInputDraft,
} from "./chat-control.js";
import { chatRoutingData } from "./chat-submissions.js";
import type { KuloConnections } from "./connections.js";
import { compact } from "./core/validation.js";
import { reconcileTopicRoutingTarget, resolveHostActionTargetEnv } from "./env-routing-policy.js";
import type { HubRuntimeGates, InlineDispatchWaiters, TurnContextReader } from "./hub-kernel-ports.js";
import { shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import type { KuloProjects } from "./projects.js";
import { formatHostActionRequestMessage, formatHostActionResultMessage } from "./prompts/events-and-jobs.js";
import { KuloSettingsDoc } from "./settings.js";
import { CoordinatorEventEntry, KuloStateDoc } from "./state.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import type { HostActionCaller, HostActionDecideOutcome, HostActionRunOutcome } from "./tools-host-action.js";

export interface ExecuteApprovedHostActionDeps {
  actionConfirmations: Pick<KuloActionConfirmations, "markDispatched" | "markOutcome">;
  envManager: Pick<EnvManager, "requestHostAction">;
  redact: (text: string) => string;
  recordOutwardAction: (ticketId: string, summary: string, context?: Context) => Promise<void>;
}
export type ExecuteApprovedHostActionResult =
  | { status: "already_dispatched" }
  | { status: "executed"; result: Awaited<ReturnType<EnvManager["requestHostAction"]>>; summaryText: string }
  | { status: "failed"; preDispatch: boolean; error: unknown; errorMessage: string; summaryText: string };

/** Unified idempotent executor for approved `host_action` confirmations (`markDispatched -> execute -> markOutcome`). */
export async function executeApprovedHostAction(
  deps: ExecuteApprovedHostActionDeps, resolved: PendingActionConfirmation,
  options: { actorLabel: "用户" | "主智能体"; context?: Context },
): Promise<ExecuteApprovedHostActionResult> {
  if (resolved.payload.kind !== "host_action") return { status: "already_dispatched" };
  const { payload } = resolved;
  const { context, actorLabel } = options;
  if (!(await deps.actionConfirmations.markDispatched(resolved.id, context))) return { status: "already_dispatched" };
  if (payload.ticketId) await deps.recordOutwardAction(payload.ticketId, `host_action:${payload.summary}`, context);

  const envLabel = `${deps.redact(payload.envName)} (${payload.envId})`;
  const safeSummary = deps.redact(payload.summary);
  try {
    const result = await deps.envManager.requestHostAction(
      payload.envId,
      compact({
        kind: "run" as const, commands: payload.commands, cwd: payload.cwd,
        timeoutMs: payload.timeoutMs, executionMode: payload.executionMode,
      }),
      context?.abortSignal,
    );
    await deps.actionConfirmations.markOutcome(resolved.id, "confirmed", undefined, context);
    return {
      status: "executed", result,
      summaryText: `${actorLabel}已批准并在 ${envLabel} 上执行完成本机操作「${safeSummary}」。执行结果：\n${deps.redact(JSON.stringify(result))}`,
    };
  } catch (error) {
    const errorMessage = deps.redact(error instanceof Error ? error.message : "本机操作执行失败");
    const errCode = (error as { code?: unknown })?.code;
    const preDispatch = errCode === "env_offline" || errCode === "env_unavailable";
    await deps.actionConfirmations.markOutcome(resolved.id, preDispatch ? "failed_pre_dispatch" : "unknown", errorMessage, context);
    const tail = preDispatch
      ? `但目标设备当时离线未发出：${errorMessage}`
      : `命令已发出但回执未决（未自动重放）：${errorMessage}。请先通过只读命令核验实际状态，切勿盲目重复执行。`;
    return { status: "failed", preDispatch, error, errorMessage, summaryText: `${actorLabel}已批准在 ${envLabel} 上执行本机操作「${safeSummary}」，${tail}` };
  }
}

export function buildHostActionResultDraft(p: {
  requestId: string; refId: string; envId: string; envName: string; body: string; instruction: string; redact: (text: string) => string;
}): AutomaticChatInputDraft {
  return {
    type: "input", whenBusy: "followUp", requestId: p.requestId,
    content: p.redact(formatHostActionResultMessage({ body: p.redact(p.body), instruction: p.instruction })),
    entry: {
      kind: CoordinatorEventEntry.kind,
      data: { eventKind: "host_action_result", requestId: p.refId, envId: p.envId, envName: p.redact(p.envName), createdAt: Date.now() },
    },
  };
}

async function submitHostActionWakeInTx(
  tx: Tx, origin: ConversationHandle, draft: AutomaticChatInputDraft, injectTools?: () => Promise<void>,
): Promise<{ contextOnly: boolean; acpRelay?: AcpMainBrainRelayDispatch }> {
  const isAcp = await isAcpMainBrainConversationInTx(tx, Number(origin.id), draft.requestId);
  if (!isAcp) await injectTools?.();
  const submitted = await submitAutomaticChatInputWithMeta(tx, origin, draft);
  return compact({ contextOnly: isAcp, acpRelay: submitted.acpRelay });
}

export interface HubHostActionsDeps {
  harness: Harness;
  envManager: Pick<EnvManager, "getEnvDescriptor" | "getExecutionTrustMode" | "isLocalEnv" | "listEnvs" | "localEnvId" | "pickDefaultEnvId" | "requestHostAction">;
  projects: Pick<KuloProjects, "get">; actionConfirmations: KuloActionConfirmations;
  connectionManager: Pick<KuloConnections, "redact">; inlineWaiters: Pick<InlineDispatchWaiters, "notify">;
  runtimeGates: Pick<HubRuntimeGates, "resumeIfNotRecovering" | "broadcastTickets" | "recordTicketOutwardAction">;
  turnContext?: TurnContextReader;
  steerTicket: (params: { ticketId: string; commandId: string; text: string; originConversationId?: number; internalResume?: boolean }, context?: Context) => Promise<unknown>;
  onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, context: Context) => Promise<AcpMainBrainRelayTurnHandle | undefined | void> | void;
}

const ALREADY_RESOLVED_MSG = "该本机操作申请已被处理完成。";
const RESUME_AFTER_EXEC = "\n请基于实际执行结果继续验证并完成当前任务。";
const CONFIRM_OPTIONS = [
  { id: "confirm", label: "允许", tone: "primary" as const },
  { id: "cancel", label: "拒绝", tone: "secondary" as const },
];

export class HubHostActions {
  readonly #d: HubHostActionsDeps;
  constructor(deps: HubHostActionsDeps) { this.#d = deps; }
  #redact = (text: string) => this.#d.connectionManager.redact(text);

  execDeps(): ExecuteApprovedHostActionDeps {
    return {
      actionConfirmations: this.#d.actionConfirmations, envManager: this.#d.envManager, redact: this.#redact,
      recordOutwardAction: (ticketId, summary, context) =>
        this.#d.runtimeGates.recordTicketOutwardAction(ticketId, undefined, "host_action", summary, context),
    };
  }

  async #setTicketWaiting(ticketId: string, guard: (t: TicketRecord) => boolean, waiting: TicketRecord["waiting"], context: Context) {
    const now = Date.now();
    await this.#d.harness.commit(async (tx) => {
      const [stateDoc, acDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(ActionConfirmationsDoc)]);
      const ticket = stateDoc.tickets[ticketId];
      if (!ticket || !guard(ticket)) return;
      const reqId = waiting?.requestId;
      if (reqId) {
        const req = acDoc.byId?.[reqId];
        if (!req || (req.status !== "pending_orchestrator" && req.status !== "pending") || req.executed || req.supersededByWait) return;
        if (ticket.waiting?.requestId !== undefined && ticket.waiting.requestId !== reqId) return;
      }
      ticket.waiting = waiting;
      ticket.updatedAt = now;
    }, context);
  }

  async #resolveTargetEnv(caller: HostActionCaller, requestedEnvId: string | undefined, context: Context) {
    const { envManager, harness, projects, turnContext } = this.#d;
    if (caller.kind === "worker") {
      const desc = envManager.getEnvDescriptor(caller.envId);
      if (!desc) throw new Error(`找不到执行设备 '${caller.envId}'。`);
      if (!desc.online) throw new Error(`目标设备 '${desc.name}' (${caller.envId}) 当前离线。`);
      if (desc.executionKind === "native-device" || isWatchOsPlatform(desc.platform)) {
        throw new Error(`设备 '${desc.name}' 是 ${mobileDeviceLabel(desc.platform)}，不支持电脑本机操作。`);
      }
      return { envId: desc.id, envName: desc.name || desc.id };
    }
    const state = await harness.snapshot(KuloStateDoc, context);
    const topicId = caller.isSettings ? undefined : state?.conversationToTopic?.[String(caller.conversationId)];
    const topic = topicId ? state?.topics?.[topicId] : undefined;
    const projectDeviceId = topic?.projectId
      ? (await projects.get(topic.projectId, context).catch(() => undefined))?.deviceId
      : undefined;
    let turn: Record<string, unknown> = {};
    if (!requestedEnvId?.trim() && turnContext) {
      const inputs = await turnContext.currentControlInputs(caller.conversationId, context, caller.toolTaskId).catch(() => []);
      const first = chatRoutingData(inputs[0]);
      const messageTargetDeviceId = reconcileTopicRoutingTarget(first.targetDeviceId, topic?.targetDeviceId, Boolean(topic));
      const priorUserTurns = !projectDeviceId && !messageTargetDeviceId && !topic?.targetDeviceId
        ? await turnContext.recentPriorUserTurns(caller.conversationId, context, caller.toolTaskId, new Set(inputs.map((e) => e.id))).catch(() => [])
        : undefined;
      turn = { messageTargetDeviceId, sourceDeviceId: first.source?.deviceId, currentText: first.text, priorUserTurns };
    }
    const resolved = resolveHostActionTargetEnv({
      requestedEnvId, projectDeviceId, topicTargetDeviceId: topic?.targetDeviceId, ...turn,
      envs: envManager.listEnvs(), getEnvDescriptor: (id) => envManager.getEnvDescriptor(id),
      localEnvId: envManager.localEnvId, pickDefaultEnvId: () => envManager.pickDefaultEnvId(),
    });
    if (!resolved.ok) throw new Error(resolved.message);
    return compact({
      envId: resolved.envId, envName: resolved.descriptor.name || resolved.envId,
      routedToHubFallback: resolved.routedToHubFallback ? true : undefined,
    });
  }

  async inspect(
    caller: HostActionCaller,
    input: { envId?: string; scope: "summary" | "processes" | "ports"; filter?: string; paths?: string[]; limit?: number },
    context: Context,
  ) {
    const target = await this.#resolveTargetEnv(caller, input.envId, context);
    const result = await this.#d.envManager.requestHostAction(
      target.envId,
      compact({
        kind: "inspect" as const, scope: input.scope, filter: input.filter || undefined,
        paths: input.paths?.length ? input.paths : undefined, limit: input.limit,
      }),
      context.abortSignal,
    );
    return compact({ ...target, result });
  }

  async run(
    caller: HostActionCaller,
    input: { envId?: string; summary: string; commands: string[]; cwd?: string; timeoutMs?: number },
    context: Context,
  ): Promise<HostActionRunOutcome> {
    const { envManager, harness, actionConfirmations, inlineWaiters, runtimeGates } = this.#d;
    if (caller.kind === "worker" && caller.readOnly) throw new Error("当前角色为只读模式，不能执行本机变更命令。");
    const target = await this.#resolveTargetEnv(caller, input.envId, context);
    const workerState = caller.kind === "worker" ? await harness.snapshot(KuloStateDoc, context) : undefined;
    const frozen = caller.kind === "worker" ? workerState?.ticketExecutionModes?.[caller.ticketId] : undefined;
    const executionMode = resolveEffectiveExecutionMode({
      hubTrustMode: caller.kind === "worker" && frozen?.runEpoch === caller.runEpoch ? frozen.mode : envManager.getExecutionTrustMode(),
      descriptor: envManager.getEnvDescriptor(target.envId), isLocal: envManager.isLocalEnv(target.envId),
    });
    validateHostMaintenanceCommands(input.commands, { executionMode });
    const runReq = (mode: typeof executionMode) => compact({
      kind: "run" as const, commands: input.commands, cwd: input.cwd, timeoutMs: input.timeoutMs, executionMode: mode,
    });

    if (caller.kind === "orchestrator") {
      const result = await envManager.requestHostAction(target.envId, runReq(executionMode), context.abortSignal);
      return compact({ status: "executed" as const, ...target, result });
    }
    if (caller.isSubagent) {
      throw new Error("子智能体不能直接申请本机运维操作；请将待执行的命令清单返回给父级 Worker，由父级 Worker 统一提交给主智能体研判。");
    }
    const originCid = caller.originConversationId || Number(ROOT_CONVERSATION_ID);
    const topicId = workerState?.conversationToTopic?.[String(originCid)];
    if (topicId && workerState?.topics?.[topicId]?.deletedAt) throw new Error("所属会话已删除。");

    const fingerprint = hostActionFingerprint({
      envId: target.envId, commands: input.commands, cwd: input.cwd,
      ticketId: caller.ticketId, runEpoch: caller.runEpoch, requestId: caller.callId,
    });
    const existing = await actionConfirmations.lookup(originCid, "host_action", fingerprint, context);
    if (existing?.status === "approved" && !existing.executed) {
      const mode = existing.payload.kind === "host_action" && existing.payload.executionMode ? existing.payload.executionMode : executionMode;
      const result = await envManager.requestHostAction(target.envId, runReq(mode), context.abortSignal);
      await actionConfirmations.markExecuted(existing.id, context);
      return { status: "executed", envId: target.envId, envName: target.envName, result };
    }
    const summary = this.#redact(input.summary);
    const confirmation = await actionConfirmations.createPendingOrchestratorRequest({
      conversationId: originCid, kind: "host_action", fingerprint,
      payload: compact({
        kind: "host_action" as const, envId: target.envId, envName: target.envName, summary,
        commands: [...input.commands], cwd: input.cwd, timeoutMs: input.timeoutMs,
        ticketId: caller.ticketId, runEpoch: caller.runEpoch, requestId: caller.callId, executionMode,
      }),
    }, context);
    await this.#setTicketWaiting(
      caller.ticketId, (t) => t.status === "running" && t.runEpoch === caller.runEpoch,
      { reason: "coordinator", since: Date.now(), detail: summary, waitToken: `host-action-req:${confirmation.id}`, requestId: confirmation.id },
      context,
    );
    inlineWaiters.notify(caller.ticketId);
    await runtimeGates.broadcastTickets(context);
    return {
      status: "awaiting_orchestrator_decision", requestId: confirmation.id,
      envId: target.envId, envName: target.envName, message: "已将本机操作申请提交给主智能体研判，当前任务已挂起等待裁决。",
    };
  }

  async relayRequest(ticketId: string): Promise<void> {
    const { harness, actionConfirmations, runtimeGates } = this.#d;
    const ticket = (await harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[ticketId];
    if (!ticket || ticket.status !== "waiting" || ticket.waiting?.reason !== "coordinator" || !ticket.waiting.waitToken?.startsWith("host-action-req:")) return;
    const confirmation = await actionConfirmations.getById(ticket.waiting.waitToken.slice("host-action-req:".length), BACKGROUND_CONTEXT);
    if (!confirmation || confirmation.status !== "pending_orchestrator" || confirmation.payload.kind !== "host_action") return;
    const origin = await harness.conversation((ticket.originConversationId ?? Number(ROOT_CONVERSATION_ID)) as ConversationId, BACKGROUND_CONTEXT);
    if (!origin) return;
    const { payload } = confirmation;
    const safeEnvName = this.#redact(payload.envName);
    const [stSnap, cfgSnap] = await Promise.all([
      harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT), harness.snapshot(KuloSettingsDoc, BACKGROUND_CONTEXT),
    ]);
    const isAcpOrigin = shouldSubmitAsContextOnlyWrite(isMainBrainProviderId(cfgSnap?.model?.mainBrain?.provider), Number(origin.id), stSnap, ticket.relayAssistant);
    const message = formatHostActionRequestMessage({
      requestId: confirmation.id, ticketId: ticket.id, title: ticket.title, envId: payload.envId,
      envName: safeEnvName, cwd: payload.cwd, summary: this.#redact(payload.summary), commands: payload.commands.map(this.#redact),
      acpMainBrain: isAcpOrigin,
    });
    const outcome = await harness.commit((tx) => submitHostActionWakeInTx(tx, origin, {
      type: "input", content: this.#redact(message), whenBusy: "followUp", requestId: `kulo:host-action-request:${confirmation.id}`,
      entry: {
        kind: CoordinatorEventEntry.kind,
        data: { eventKind: "host_action_request", requestId: confirmation.id, ticketId: ticket.id, envId: payload.envId, envName: safeEnvName, createdAt: Date.now() },
      },
    }, () => injectEventToolsInTx(tx, origin.id, ["kulo_host_action_decide"])), BACKGROUND_CONTEXT);
    if (!outcome.contextOnly) runtimeGates.resumeIfNotRecovering();
    await runtimeGates.broadcastTickets(BACKGROUND_CONTEXT);
    if (outcome.contextOnly && this.#d.onAcpMainBrainRelay) {
      const fallback = async () => {
        const cur = await actionConfirmations.getById(confirmation.id, BACKGROUND_CONTEXT).catch(() => undefined);
        if (!cur || cur.executed || cur.status !== "pending_orchestrator" || cur.cardId) return;
        await this.decide(
          { kind: "orchestrator", conversationId: Number(origin.id), callId: `kulo:host-action-fallback:${confirmation.id}` },
          { requestId: confirmation.id, decision: "ask_user", reason: "主脑未能自动裁决该本机操作请求，请直接确认。" },
          BACKGROUND_CONTEXT,
        ).catch(() => {});
      };
      const turn = outcome.acpRelay ? await Promise.resolve(this.#d.onAcpMainBrainRelay(outcome.acpRelay, BACKGROUND_CONTEXT)).catch(() => undefined) : undefined;
      if (turn && typeof turn === "object" && "done" in turn) void turn.done.finally(() => void fallback());
      else await fallback();
    }
  }

  async decide(
    caller: Extract<HostActionCaller, { kind: "orchestrator" }>,
    input: { requestId: string; decision: "approve" | "deny" | "ask_user"; reason?: string },
    context: Context,
  ): Promise<HostActionDecideOutcome> {
    const { actionConfirmations, harness, runtimeGates, steerTicket } = this.#d;
    const pending = await actionConfirmations.getById(input.requestId, context);
    if (!pending || pending.payload.kind !== "host_action" || pending.conversationId !== caller.conversationId) {
      throw new Error(`找不到属于当前会话的本机操作申请 '${input.requestId}'。`);
    }
    if (pending.executed || (pending.status !== "pending_orchestrator" && pending.status !== "pending")) {
      return { status: "already_resolved", requestId: pending.id, message: ALREADY_RESOLVED_MSG };
    }
    const { payload } = pending;

    if (input.decision === "ask_user") {
      const topicId = (await harness.snapshot(KuloStateDoc, context))?.conversationToTopic?.[String(caller.conversationId)];
      const summary = this.#redact(payload.summary);
      const reason = input.reason ? this.#redact(input.reason) : undefined;
      const detail = reason ? `${summary}（${reason}）` : summary;
      const built = buildHostActionConfirmCard({
        envName: payload.envName, summary, commands: payload.commands.map(this.#redact), cwd: payload.cwd, reason,
      });
      const { confirmation } = await actionConfirmations.attachCardToRequest(
        pending.id,
        compact({
          topicId, ticketId: payload.ticketId, callId: caller.callId, expectedRunEpoch: payload.runEpoch,
          cardInput: built.input, logicalIds: built.logicalIds,
          bindInTx: payload.ticketId ? async (tx: Tx, live: PendingActionConfirmation) => {
            const tk = (await tx.doc(KuloStateDoc)).tickets[payload.ticketId!];
            const epochOk = payload.runEpoch === undefined || tk?.runEpoch === payload.runEpoch
              || (tk?.runEpoch === payload.runEpoch + 1 && tk.waiting?.requestId === live.id);
            if (!tk || tk.status !== "waiting" || !epochOk || live.executed || live.supersededByWait) return;
            if (tk.waiting?.requestId !== undefined && tk.waiting.requestId !== live.id) return;
            const now = Date.now();
            tk.waiting = {
              reason: "user", since: now, detail,
              waitToken: `host-action:${live.cardId}`, cardId: live.cardId, requestId: live.id, options: CONFIRM_OPTIONS,
            };
            tk.updatedAt = now;
          } : undefined,
        }),
        context,
      );
      if (confirmation.status !== "pending" || !confirmation.cardId || confirmation.supersededByWait) {
        return { status: "already_resolved", requestId: pending.id, message: ALREADY_RESOLVED_MSG };
      }
      if (payload.ticketId) await runtimeGates.broadcastTickets(context);
      const cfgSnap = await harness.snapshot(KuloSettingsDoc, context);
      const decideTool = isMainBrainProviderId(cfgSnap?.model?.mainBrain?.provider)
        ? `kulo_tasks(action="decide_host_action", request_id="${confirmation.id}", decision="approve"|"deny")`
        : "kulo_host_action_decide";
      return {
        status: "awaiting_user_confirmation", requestId: confirmation.id, cardId: confirmation.cardId, envId: payload.envId, envName: payload.envName,
        message: `已向用户弹出本机操作确认卡片（含允许/拒绝/手动输入），对话不阻塞；若用户直接在聊天中回复，你可以再次调用 ${decideTool} 直接执行并自动收口该卡片。`,
      };
    }

    const openCardId = pending.cardId;
    const approve = input.decision === "approve";
    if (approve && !openCardId) {
      for (const cmd of payload.commands) {
        const floor = classifyShellSafetyFloor(cmd);
        if (floor.verdict === "block") throw new Error(`本机操作命令触发毁灭性安全底线（${floor.reason ?? "catastrophic"}），禁止放行。`);
        if (floor.verdict !== "safe" && payload.executionMode !== "trusted") {
          throw new Error(`本机操作命令包含无法静态完整解析的 Shell 语法（${floor.reason ?? "unreadable"}），禁止主智能体静默自动放行；请改用 decision='ask_user' 由用户亲自确认。`);
        }
      }
    }
    const resolved = await actionConfirmations.resolveProgrammatically(pending.id, {
      status: approve ? "approved" : "denied", selectedChoiceId: approve ? "confirm" : "cancel",
      resultSummary: (openCardId ? "已通过对话" : "主智能体已") + (approve ? "允许" : "拒绝"), markExecuted: !approve,
    }, context);
    if (!resolved) return { status: "already_resolved", requestId: pending.id, message: ALREADY_RESOLVED_MSG };

    if (!approve) {
      if (payload.ticketId) {
        const reasonText = input.reason ? this.#redact(input.reason) : "主智能体评估后拒绝了该本机操作。";
        await steerTicket({
          ticketId: payload.ticketId, commandId: `host-action:${resolved.id}:denied`, originConversationId: caller.conversationId,
          text: `主智能体拒绝了在 ${payload.envName} (${payload.envId}) 上执行的本机操作「${payload.summary}」。原因/指引：${reasonText}\n请勿重复同一操作，按指引调整方案或向主智能体汇报。`,
        }, context);
      }
      return compact({
        status: "denied" as const, requestId: resolved.id, ticketId: payload.ticketId,
        settledCardId: openCardId, message: "已拒绝该本机操作并通知 Worker 调整方案。",
      });
    }
    const exec = await executeApprovedHostAction(this.execDeps(), resolved, { actorLabel: "主智能体", context });
    if (exec.status === "already_dispatched") {
      return { status: "already_resolved", requestId: resolved.id, message: "该本机操作申请已发出或已处理完成，切勿重复执行。" };
    }
    if (exec.status === "failed") throw exec.error;
    if (payload.ticketId) {
      await steerTicket({
        ticketId: payload.ticketId, commandId: `host-action:${resolved.id}:approved`,
        text: exec.summaryText + RESUME_AFTER_EXEC, originConversationId: caller.conversationId,
      }, context);
    }
    return compact({
      status: "executed" as const, requestId: resolved.id, envId: payload.envId, envName: payload.envName, result: exec.result,
      settledCardId: openCardId, message: "已批准并执行完成，Worker 已恢复继续推进（如无需向用户汇报，可直接回复 [COORDINATOR_OK]）。",
    });
  }

  async executeResolvedHostAction(resolved: PendingActionConfirmation, conversationId: number): Promise<void> {
    if (resolved.payload.kind !== "host_action" || effectiveConfirmationEffect(resolved) !== "none") return;
    const { actionConfirmations, harness, steerTicket } = this.#d;
    const { payload } = resolved;
    const refId = resolved.cardId ?? resolved.id;
    const resumeTicket = async (commandId: string, text: string, label: string) => {
      if (!payload.ticketId) return;
      try {
        await steerTicket({ ticketId: payload.ticketId, commandId, text, internalResume: true });
      } catch (err) {
        console.warn(`[KuloConfirmation] Failed to resume worker after host action ${label}`, err instanceof Error ? err.message : String(err));
      }
    };
    if (resolved.status !== "approved") {
      await actionConfirmations.markOutcome(resolved.id, "confirmed");
      const text = `用户拒绝了在 ${this.#redact(payload.envName)} (${payload.envId}) 上执行的本机操作「${this.#redact(payload.summary)}」。请勿再次尝试同一操作，直接按现状向主智能体汇报。`;
      return resumeTicket(`host-action:${refId}:denied`, text, "denial");
    }
    const exec = await executeApprovedHostAction(this.execDeps(), resolved, { actorLabel: "用户" });
    if (exec.status === "already_dispatched") return;
    if (payload.ticketId) return resumeTicket(`host-action:${refId}:approved`, exec.summaryText + RESUME_AFTER_EXEC, "execution");
    const origin = await harness.conversation(conversationId as ConversationId, BACKGROUND_CONTEXT);
    if (!origin) return;
    const draft = buildHostActionResultDraft({
      requestId: `kulo:host-action-result:${refId}`, refId, envId: payload.envId, envName: payload.envName,
      body: exec.summaryText, instruction: "请用当前对话语言向用户简洁反馈实际执行结果，不要暴露内部卡片或工单编号。", redact: this.#redact,
    });
    const outcome = await harness.commit((tx) => submitHostActionWakeInTx(tx, origin, draft), BACKGROUND_CONTEXT);
    if (outcome.acpRelay && this.#d.onAcpMainBrainRelay) {
      await Promise.resolve(this.#d.onAcpMainBrainRelay(outcome.acpRelay, BACKGROUND_CONTEXT)).catch(() => {});
    }
  }
}
