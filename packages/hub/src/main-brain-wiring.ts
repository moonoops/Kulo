import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { EntryId, Harness } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import {
  normalizePiVideoMimeType, PI_NATIVE_MEDIA_MAX_FILE_BYTES, PI_NATIVE_MEDIA_MAX_TOTAL_BYTES,
  type EnvManager, type MainBrainEffectiveCapabilityHints, type MainBrainToolHandler,
} from "@kulo/env";
import {
  AGENT_TASK_KINDS, MAIN_BRAIN_MCP_TOOL_NAMES, normalizeExternalAudioMimeType, redactSensitiveText,
  type AgentCapabilityHints, type AgentTaskKind, type DispatchTargetScope, type ExternalAgentInputAttachment,
  type ExternalAgentKind, type ExternalWorkspaceMode, type MainBrainMcpToolName,
  type MainBrainPosture, type TicketCardView, type TicketRecord,
} from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { visibleAssistantTickets } from "./assistant-ticket-access.js";
import { resolveScheduleCallerFromState, type WorkAuthorityGrant, type WorkTransferMode } from "./schedule-authority.js";
import {
  assertTicketOperationInTx, assertTicketStopAuthorityInTx,
  captureTicketControlSnapshotInTx, type TicketControlCasSnapshot,
} from "./ticket-review.js";
import { resolveGoalInContinuityDoc, WorkContinuityDoc } from "./work-continuity-doc.js";
import { transferWorkAuthorityInTx } from "./work-handoff.js";
import { isStagedDraft } from "./ticket-handoff.js";
import { memberWorkStatus } from "./workspace-work-status.js";
import { inferAgentTaskKind } from "./agent-routing.js";
import type { LivingSummaryTurnInput } from "./living-summary.js";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import type { KuloConversationHistory } from "./conversation-history.js";
import { compact, isRecord } from "./core/validation.js";
import { EXECUTION_FILE_CHUNK_BYTES, writeExecutionFile } from "./execution-files.js";
import { isUneditedIdentityPlaceholder, readIdentityContext } from "./identity-files.js";
import { MainBrainAcpRunner, type MainBrainAuthorizedTurn, type MainBrainSettingsSlice, type MainBrainToolScope } from "./main-brain-acp-runner.js";
import { createMainBrainAutoRecall } from "./main-brain-auto-recall.js";
import { voiceFactContext } from "./voice-facts.js";
import { selectMainBrainInlineAudioIds, selectMainBrainInlineImageIds, type MainBrainUploadReader } from "./main-brain-delta-sync.js";
import { extractVideoAudioTrack, extractVideoFallbackFrames } from "./media-transcode.js";
import { createMainBrainMemoryBridge, dispatchMainBrainMemory, type MainBrainMemoryDeps } from "./main-brain-memory-bridge.js";
import { MainBrainScopeError, resolveMainBrainScope } from "./main-brain-scope.js";
import { buildMainBrainEnvironmentView } from "./prompts/main-brain-acp.js";
import {
  createGuardedMainBrainScheduleDeps, dispatchMainBrainCapability, dispatchMainBrainMessages, dispatchMainBrainSchedule,
  type MainBrainCapabilitiesDeps, type MainBrainCapabilityHandler, type MainBrainCapabilitySource,
  type MainBrainCapabilityToolName, type MainBrainMessagesDeps, type MainBrainScheduleDeps, type MainBrainScheduleTurn, type MainBrainToolArgHelpers,
} from "./main-brain-tools.js";
import { findMatchingForgottenTerm, relationshipForModel, type ForgottenTermEntry } from "./personality.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import type { KuloProjects } from "./projects.js";
import { isAutomaticSystemInputEntry, isLegacyAutonomousUserEntry, KuloStateDoc, WorkerRecoveryEntry } from "./state.js";
import { accessTopic, type EvolverInput } from "./evolver-state.js";
import { isRealUserEntry } from "./builtin-memory-entries.js";
import { parseEvolverToolInput } from "./tools-evolver.js";
import type { StopTicketOrigin, TicketControlService } from "./ticket-control-service.js";
import type { DispatchTicketInput, ModelOriginTurn, TicketDispatchService } from "./ticket-dispatch-service.js";
import { workspaceDispatchOptions, type DispatchTicketModelOutcome, type SteerTicketParams } from "./tools-router.js";
import { sanitizeDiskFilename, type KuloUploadStore } from "./uploads.js";
import { settleConversationTicketDeliveries } from "./workspace-workflow.js";

export type {
  MainBrainAuthorizedTurn, MainBrainCapabilitiesDeps, MainBrainCapabilityHandler,
  MainBrainCapabilitySource, MainBrainMessagesDeps, MainBrainScheduleDeps, MainBrainScheduleTurn,
};
export const MAIN_BRAIN_MCP_RESULT_MAX_BYTES = 128 * 1024;
const ALLOWED_TOOLS = new Set<string>(MAIN_BRAIN_MCP_TOOL_NAMES);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface MainBrainMcpDispatchDeps {
  evolve?: (cid: number, sourceEntryId: number, input: EvolverInput) => Promise<unknown>;
  service?: (cid: number, sourceEntryId: number, raw: unknown) => Promise<unknown>;
  authorizeToolCall(scope: MainBrainToolScope): MainBrainAuthorizedTurn | undefined | Promise<MainBrainAuthorizedTurn | undefined>;
  dispatchTicketForModel(params: DispatchTicketInput, ctx?: Context): Promise<DispatchTicketModelOutcome>;
  stopTicket(id: string, reason: string | undefined, ctx?: Context, origin?: StopTicketOrigin): Promise<TicketCardView>;
  listTickets(convId: number, taskId?: string, assistant?: MainBrainAuthorizedTurn["assistant"]): Promise<unknown>;
  assertTaskAccess?(turn: MainBrainAuthorizedTurn, taskId: string): Promise<void>;
  transferTaskAuthority?(turn: MainBrainAuthorizedTurn, input: { taskId: string; targetAgentId: string; mode: WorkTransferMode }): Promise<WorkAuthorityGrant>;
  prepareControlledTaskMutation?(
    turn: MainBrainAuthorizedTurn, taskId: string, action?: "steer" | "stop",
  ): Promise<{ crossConversationOwner: boolean; expectedControl?: TicketControlCasSnapshot }>;
  inspectWorker?(convId: number, taskId: string, ctx?: Context): Promise<unknown>;
  inspectStagedDiff?(convId: number, taskId: string, filePath?: string, ctx?: Context): Promise<unknown>;
  applyStagedChanges?(
    input: { commandId: string; ticketId: string; paths?: string[]; allowConflicts?: boolean; askUser?: boolean; originConversationId: number; originTurn?: ModelOriginTurn },
    source: { conversationId: number; callId: string }, ctx?: Context,
  ): Promise<unknown>;
  steerTicket?(params: SteerTicketParams & { originTurn?: ModelOriginTurn; expectedControl?: TicketControlCasSnapshot }, ctx?: Context): Promise<TicketCardView>;
  handleExternalAgentPermission?(
    input: { ticketId: string; permissionId: string; choiceId?: string; runEpoch: number; mode: "decide" | "ask_user"; reason?: string },
    source: { conversationId: number; callId: string }, ctx?: Context,
  ): Promise<unknown>;
  decideHostAction?(
    input: { requestId: string; decision: "approve" | "deny" | "ask_user"; reason?: string },
    source: { conversationId: number; callId: string }, ctx?: Context,
  ): Promise<unknown>;
  getEnvironment?(convId: number, topicId: string, ctx?: Context): Promise<unknown>;
  getMembers?(convId: number, ctx?: Context): Promise<unknown>;
  getMemberWork?(turn: MainBrainAuthorizedTurn, taskId?: string): Promise<unknown[] | undefined>;
  messages?: MainBrainMessagesDeps;
  schedule?: MainBrainScheduleDeps;
  capabilities?: MainBrainCapabilitiesDeps;
  memoryRecall: MainBrainMemoryDeps["memoryRecall"];
  memoryRetain: MainBrainMemoryDeps["memoryRetain"];
  historySearch: MainBrainMemoryDeps["historySearch"];
  historyRead?: MainBrainMemoryDeps["historyRead"];
  redact(t: string): string;
}
export class MainBrainMcpDispatchError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "MainBrainMcpDispatchError"; }
}
function fail(code: string, message: string): never { throw new MainBrainMcpDispatchError(code, message); }
function badArg(message: string): never { throw new MainBrainMcpDispatchError("invalid_main_brain_tool_arguments", message); }
function argsObj(v: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(v)) badArg("参数无效。");
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) badArg("参数无效。");
  for (const k of Object.keys(v)) if (FORBIDDEN_KEYS.has(k) || !allowed.includes(k)) badArg(`不支持字段 '${k}'。`);
  return v;
}
function reqText(v: unknown, label: string, max: number): string {
  if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0")) badArg(`${label}无效。`);
  return v.trim();
}
const optText = (v: unknown, label: string, max: number) => (v === undefined ? undefined : reqText(v, label, max));
function optBool(v: unknown, label: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") badArg(`${label} 须为布尔值。`);
  return v;
}
function optInt(v: unknown, label: string, min: number, max: number): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) badArg(`${label} 无效。`);
  return v;
}
function optStrArr(v: unknown, label: string, maxItems: number, maxLen: number): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > maxItems) badArg(`${label} 列表无效。`);
  return v.map((x) => reqText(x, label, maxLen));
}
const ARG_HELPERS: MainBrainToolArgHelpers = { argsObj, reqText, optText, optBool, optInt, optStrArr, badArg };

export function createMainBrainMcpDispatcher(deps: MainBrainMcpDispatchDeps): MainBrainToolHandler {
  const redact = (t: string) => redactSensitiveText(deps.redact(t));
  const clean = (val: unknown): unknown => {
    const raw = JSON.stringify(val);
    if (raw === undefined) fail("main_brain_result_invalid", "结果无效。");
    const safe = redact(raw);
    if (Buffer.byteLength(safe, "utf8") > MAIN_BRAIN_MCP_RESULT_MAX_BYTES) fail("main_brain_result_too_large", "结果过大。");
    return JSON.parse(safe);
  };

  return async (inv) => {
    if (!inv || inv.scopeKind !== "main" || typeof inv.envId !== "string" || !inv.envId.trim() ||
        typeof inv.conversationId !== "number" || !Number.isSafeInteger(inv.conversationId) || inv.conversationId < 1 ||
        typeof inv.turnToken !== "string" || !inv.turnToken.trim()) {
      fail("main_brain_scope_invalid", "上下文无效。");
    }
    const turn = await deps.authorizeToolCall(inv);
    if (!turn || turn.conversationId !== inv.conversationId || turn.envId !== inv.envId || !Array.isArray(turn.inputEntryIds) || !turn.inputEntryIds.length) {
      fail("main_brain_scope_invalid", "授权无效或过期。");
    }
    await turn.assertScope?.();
    if (turn.scopedTools && (!turn.scopedTools.includes(inv.name) ||
      (inv.name === "kulo_tasks" && isRecord(inv.args) && inv.args.action === "environment") ||
      (inv.name === "kulo_memory" && (!isRecord(inv.args) ||
        (inv.args.action !== "history_search" && inv.args.action !== "history_read"))))) {
      fail("workspace_scope_denied", "当前会话未授权该工具。");
    }
    if (!ALLOWED_TOOLS.has(inv.name)) fail("main_brain_tool_unknown", "不支持此工具。");
    const originTurn = { conversationId: turn.conversationId, inputEntryIds: [...turn.inputEntryIds] };

    const callId = () => canonicalFingerprint([originTurn, inv.name, inv.callId ?? inv.args]);
    const review = /^kulo:relay:([^:]+):\d+$/.exec(turn.relayRequestId ?? "");
    if (turn.detached) {
      const args = isRecord(inv.args) ? inv.args : {};
      const permission = /^kulo:external-permission:([^:]+):(\d+):(.+)$/.exec(turn.relayRequestId ?? "");
      const allowed = (review && args.task_id === review[1] && ["status", "inspect", "diff", "steer"].includes(String(args.action)))
        || (permission && args.task_id === permission[1] && args.run_epoch === Number(permission[2])
          && args.permission_id === permission[3] && args.action === "approve_permission")
        || (args.action === "decide_host_action" && typeof args.request_id === "string"
          && turn.relayRequestId === `kulo:host-action-request:${args.request_id}`);
      if (inv.name !== "kulo_tasks" || !allowed) fail("review_scope_denied", "本次验收只能处理原委托。");
    }
    switch (inv.name as MainBrainMcpToolName) {
      case "kulo_memory": {
        return clean(await dispatchMainBrainMemory(deps, inv.args, turn, ARG_HELPERS, () => fail("main_brain_memory_secret", "禁止写入凭据明文。")));
      }
      case "kulo_dispatch": {
        if (review || /^kulo:(?:external-permission|host-action-request|connection-request|wait-user|task-manual|watchdog):/.test(turn.relayRequestId ?? "")) {
          fail("rework_same_ticket", "验收或回调回合禁止模型自行新建派单；请用 steer 在原任务内返工一次，预授权后续阶段由 Hub 自动推进。");
        }
        const a = argsObj(inv.args, [
          "goal", "target_device", "target_scope", "project_id", "member_id", "assignment_versions", "task_kind", "read_only",
          "workspace_mode", "inline_wait_ms",
          "scope", "acceptance", "attachments", "execute_at", "repeat_every_seconds", "preference_ids",
        ]);
        const memberId = optText(a.member_id, "member_id", 200);
        const assignmentVersions = a.assignment_versions;
        if (assignmentVersions !== undefined && (!Array.isArray(assignmentVersions) || assignmentVersions.length > 64
          || !assignmentVersions.every(v => Number.isSafeInteger(v) && v >= 1))) badArg("assignment_versions 须是分工规则的版本号列表。");
        const readOnly = optBool(a.read_only, "read_only");
        const workspaceModeRaw = optText(a.workspace_mode, "workspace_mode", 20);
        if (workspaceModeRaw !== undefined && workspaceModeRaw !== "staged" && workspaceModeRaw !== "direct" && workspaceModeRaw !== "read_only") {
          badArg("workspace_mode 仅支持 staged、direct 或 read_only。");
        }
        if (readOnly === true && workspaceModeRaw !== undefined && workspaceModeRaw !== "read_only") {
          badArg("read_only=true 不能与非只读 workspace_mode 同时使用。");
        }
        const workspaceMode: ExternalWorkspaceMode | undefined =
          readOnly === true ? "read_only" : (workspaceModeRaw as ExternalWorkspaceMode | undefined);
        const taskKindRaw = optText(a.task_kind, "task_kind", 32);
        if (taskKindRaw !== undefined && taskKindRaw !== "general" && !(AGENT_TASK_KINDS as readonly string[]).includes(taskKindRaw)) {
          badArg("task_kind 无效。");
        }
        const rawInlineWaitMs = optInt(a.inline_wait_ms, "inline_wait_ms", 0, 55_000);
        const inlineWaitMs = rawInlineWaitMs !== undefined ? Math.min(rawInlineWaitMs, 24_000) : undefined;
        const atts = optStrArr(a.attachments, "附件", 16, 200);
        const targetScopeRaw = optText(a.target_scope, "target_scope", 32);
        if (targetScopeRaw !== undefined && targetScopeRaw !== "hub_local" && targetScopeRaw !== "sender_device") {
          badArg("target_scope 仅支持 hub_local 或 sender_device。");
        }
        const executeAt = optText(a.execute_at, "execute_at", 64);
        const repeatEverySeconds = optInt(a.repeat_every_seconds, "repeat_every_seconds", 1, 31_536_000);
        if (repeatEverySeconds !== undefined && !executeAt) badArg("repeat_every_seconds 须配合 execute_at 使用。");
        const goal = redact(reqText(a.goal, "目标", 16_000));
        const scope = optText(a.scope, "范围", 4000), acc = optText(a.acceptance, "验收", 4000);
        const taskKind: AgentTaskKind =
          taskKindRaw && taskKindRaw !== "general"
            ? (taskKindRaw as AgentTaskKind)
            : inferAgentTaskKind(`${goal}\n${scope ?? ""}`, workspaceMode === "read_only");
        const out = await deps.dispatchTicketForModel(compact({
          commandId: `main-brain:${turn.conversationId}:${callId()}`,
          title: goal.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim().slice(0, 60) || "后台任务",
          goal, scope: scope ? redact(scope) : goal, acceptance: acc ? redact(acc) : undefined,
          envId: optText(a.target_device, "设备", 120),
          targetScope: targetScopeRaw as DispatchTargetScope | undefined,
          projectId: optText(a.project_id, "项目", 120),
          memberId, assignmentVersions, taskKind, workspaceMode, inlineWaitMs,
          attachmentIds: atts?.length ? atts : undefined, executeAt, repeatEverySeconds,
          preferenceIds: optStrArr(a.preference_ids, "preference_ids", 16, 128),
          originConversationId: turn.conversationId, originTurn, ownerAssistant: turn.assistant,
        }), BACKGROUND_CONTEXT);
        const backgroundRunning = !out.inlineDelivery && !out.blockedByPendingMerge
          && (out.ticket.status === "running" || out.ticket.status === "queued" || Boolean(out.ticket.schedule));
        if (backgroundRunning && !out.ticket.schedule) turn.markBackgroundDispatch?.();
        return clean(compact({
          task_id: out.ticket.id, ticket: out.ticket, inline_delivery: out.inlineDelivery,
          blocked_by_pending_merge: out.blockedByPendingMerge,
          ...(backgroundRunning ? {
            background_running: true,
            next_action: BACKGROUND_TASK_HINT,
          } : {}),
        }));
      }
      case "kulo_tasks": {
        const a = argsObj(inv.args, [
          "action", "task_id", "reason", "text", "interrupt", "file_path", "paths", "allow_conflicts",
          "ask_user", "command_id", "permission_id", "run_epoch", "mode", "choice_id", "request_id", "decision", "member_id",
        ]);
        if (a.action === "transfer") {
          if (turn.detached || turn.relayRequestId) fail("workspace_scope_denied", "仅允许真实前台用户回合发起工作移交。");
          if (!deps.transferTaskAuthority) fail("main_brain_tool_unavailable", "工作权限移交能力暂不可用。");
          const taskId = reqText(a.task_id, "任务", 120);
          const modeRaw = reqText(a.mode, "mode", 20);
          if (modeRaw !== "supervisor" && modeRaw !== "owner") badArg("mode 仅支持 supervisor 或 owner。");
          const targetAgentId = optText(a.member_id, "member_id", 120) ?? (turn.topicId === "root" ? "kulo" : "");
          if (!targetAgentId) badArg("请通过 member_id 指定移交目标成员。");
          return clean({ grant: await deps.transferTaskAuthority(turn, { taskId, targetAgentId, mode: modeRaw }) });
        }
        if (a.action === "members") {
          if (!deps.getMembers) fail("main_brain_tool_unavailable", "本次无法查询候选成员。");
          return clean(await deps.getMembers(turn.conversationId, BACKGROUND_CONTEXT));
        }
        if (a.action === "status") {
          const id = optText(a.task_id, "任务", 120);
          const list = await (turn.assistant ? deps.listTickets(turn.conversationId, id, turn.assistant) : deps.listTickets(turn.conversationId, id));
          const work = turn.topicId === "root" && !turn.detached && !turn.relayRequestId ? await deps.getMemberWork?.(turn, id) : undefined;
          if (!work || !isRecord(list)) return clean(list);
          await turn.assertScope?.();
          return clean(compact({ ...list, message: work.length ? undefined : list.message, member_work: work }));
        }
        if (typeof a.action === "string" && ["inspect", "diff", "apply", "steer", "stop", "approve_permission"].includes(a.action)
          && (typeof a.task_id !== "string" || !a.task_id.trim())) {
          badArg("未执行。请传入原回执中的 task_id，缺失时用 kulo_tasks(action='status') 查询，勿重新派单。");
        }
        if (a.task_id !== undefined) await deps.assertTaskAccess?.(turn, reqText(a.task_id, "任务", 120));
        if (a.action === "environment") {
          if (!deps.getEnvironment) fail("main_brain_tool_unavailable", "实时环境查询暂不可用。");
          return clean(await deps.getEnvironment(turn.conversationId, turn.topicId, BACKGROUND_CONTEXT));
        }
        if (a.action === "inspect") {
          if (!deps.inspectWorker) fail("main_brain_tool_unavailable", "任务详情查询暂不可用。");
          const inspected = await deps.inspectWorker(turn.conversationId, reqText(a.task_id, "任务", 120), BACKGROUND_CONTEXT);
          await deps.assertTaskAccess?.(turn, reqText(a.task_id, "任务", 120));
          return clean(enrichInspectResult(inspected, reqText(a.task_id, "任务", 120)));
        }
        if (a.action === "diff") {
          if (!deps.inspectStagedDiff) fail("main_brain_tool_unavailable", "暂存差异查看暂不可用。");
          const id = reqText(a.task_id, "任务", 120);
          const diff = await deps.inspectStagedDiff(turn.conversationId, id, optText(a.file_path, "文件路径", 4096), BACKGROUND_CONTEXT);
          await deps.assertTaskAccess?.(turn, id);
          return clean(diff);
        }
        if (a.action === "apply") {
          if (!deps.applyStagedChanges) fail("main_brain_tool_unavailable", "暂存变更合并暂不可用。");
          const ticketId = reqText(a.task_id, "任务", 120);
          const commandId = optText(a.command_id, "command_id", 200) ?? `main-brain-apply:${turn.conversationId}:${ticketId}:${callId()}`;
          const paths = optStrArr(a.paths, "路径", 256, 4096);
          const allowConflicts = optBool(a.allow_conflicts, "allow_conflicts");
          const askUser = optBool(a.ask_user, "ask_user");
          return clean(await deps.applyStagedChanges(
            compact({ commandId, ticketId, paths: paths?.length ? paths : undefined, allowConflicts, askUser, originConversationId: turn.conversationId, originTurn }),
            { conversationId: turn.conversationId, callId: `mb-apply:${turn.conversationId}:${ticketId}:${commandId}` },
            BACKGROUND_CONTEXT,
          ));
        }
        if (a.action === "steer") {
          if (!deps.steerTicket) fail("main_brain_tool_unavailable", "任务推进能力暂不可用。");
          const ticketId = reqText(a.task_id, "任务", 120);
          const prep = await deps.prepareControlledTaskMutation?.(turn, ticketId, "steer");
          await turn.assertScope?.();
          return clean({
            ticket: await deps.steerTicket(compact({
              commandId: `main-brain-steer:${turn.conversationId}:${callId()}`,
              ticketId,
              text: redact(reqText(a.text, "指令", 8000)),
              interrupt: optBool(a.interrupt, "interrupt"), reviewRequestId: review ? turn.relayRequestId : undefined,
              originConversationId: turn.conversationId,
              originTurn,
              expectedControl: prep?.expectedControl,
            }), BACKGROUND_CONTEXT),
          });
        }
        if (a.action === "stop") {
          const id = reqText(a.task_id, "任务", 120), reason = optText(a.reason, "原因", 500) ?? "主脑请求停止任务";
          const prep = await deps.prepareControlledTaskMutation?.(turn, id, "stop");
          return clean({
            ticket: await deps.stopTicket(id, reason, BACKGROUND_CONTEXT, compact({
              conversationId: turn.conversationId, originTurn, expectedControl: prep?.expectedControl,
            })),
          });
        }
        if (a.action === "approve_permission") {
          if (!deps.handleExternalAgentPermission) fail("main_brain_tool_unavailable", "外部客户端权限审批能力暂不可用。");
          const ticketId = reqText(a.task_id, "任务", 120);
          const permissionId = reqText(a.permission_id, "权限 ID", 200);
          const runEpoch = optInt(a.run_epoch, "run_epoch", 1, 10_000);
          if (runEpoch === undefined) badArg("run_epoch 无效。");
          const modeRaw = optText(a.mode, "mode", 20) ?? "decide";
          if (modeRaw !== "decide" && modeRaw !== "ask_user") badArg("mode 仅支持 decide 或 ask_user。");
          const mode: "decide" | "ask_user" = modeRaw;
          const choiceId = optText(a.choice_id, "choice_id", 200);
          if (mode === "decide" && !choiceId) badArg("mode='decide' 时必须提供 choice_id。");
          const reason = optText(a.reason, "原因", 500);
          return clean(await deps.handleExternalAgentPermission(
            compact({ ticketId, permissionId, runEpoch, mode, choiceId, reason }),
            { conversationId: turn.conversationId, callId: `mb-perm:${turn.conversationId}:${ticketId}:${runEpoch}:${permissionId}:${mode}` },
            BACKGROUND_CONTEXT,
          ));
        }
        if (a.action === "decide_host_action") {
          if (!deps.decideHostAction) fail("main_brain_tool_unavailable", "本机操作审批能力暂不可用。");
          const requestId = reqText(a.request_id, "request_id", 200);
          const decisionRaw = reqText(a.decision, "decision", 20);
          if (decisionRaw !== "approve" && decisionRaw !== "deny" && decisionRaw !== "ask_user") badArg("decision 仅支持 approve/deny/ask_user。");
          const decision: "approve" | "deny" | "ask_user" = decisionRaw;
          const reason = optText(a.reason, "原因", 500);
          return clean(await deps.decideHostAction(
            compact({ requestId, decision, reason }),
            { conversationId: turn.conversationId, callId: `mb-host:${turn.conversationId}:${requestId}:${decision}` },
            BACKGROUND_CONTEXT,
          ));
        }
        fail("main_brain_task_action_denied", "仅支持 status、members、environment、inspect、diff、apply、steer、stop、transfer、approve_permission 与 decide_host_action。");
      }
      case "kulo_messages": {
        if (!deps.messages) fail("main_brain_tool_unavailable", "消息与通知桥接暂不可用。");
        return clean(await dispatchMainBrainMessages(deps.messages, inv.args, turn, ARG_HELPERS));
      }
      case "kulo_service": {
        const source = turn.inputEntryIds.at(-1);
        if (!source || turn.relayRequestId || !turn.scopedTools || turn.topicId === "root" || !deps.service) {
          fail("workspace_scope_denied", "请在当前用户对话中申请服务。");
        }
        return clean(await deps.service(turn.conversationId, source, inv.args));
      }
      case "kulo_evolve": {
        const source = turn.inputEntryIds.at(-1);
        if (!source || turn.relayRequestId || !turn.scopedTools || turn.topicId === "root"
            || turn.assistant?.mainBrain?.provider !== "acp:pi" || !deps.evolve) {
          fail("workspace_scope_denied", "请在 Evolver 直聊中发起复盘。");
        }
        const result = await deps.evolve(turn.conversationId, source, parseEvolverToolInput(inv.args));
        await turn.assertScope?.();
        return clean(result);
      }
      case "kulo_schedule": {
        if (!deps.schedule) fail("main_brain_tool_unavailable", "周期定时与关注规则暂不可用。");
        const scheduleDeps = deps.schedule.service || !deps.service ? deps.schedule : { ...deps.schedule, service: deps.service };
        return clean(await dispatchMainBrainSchedule(scheduleDeps, inv.args, { ...turn, turnToken: inv.turnToken }, ARG_HELPERS));
      }
      case "kulo_life":
      case "kulo_browser":
      case "kulo_desktop":
      case "kulo_android":
      case "kulo_skill":
      case "kulo_connections":
      case "kulo_web":
      case "kulo_present": {
        return clean(await dispatchMainBrainCapability(
          deps.capabilities, inv.name as MainBrainCapabilityToolName, inv.args, turn, ARG_HELPERS,
          (name) => fail("main_brain_tool_unavailable", `能力工具 ${name} 暂不可用。`),
        ));
      }
    }
  };
}

// --- Hub Wiring & Image Materialization ---

export interface MainBrainWiring { runner: MainBrainAcpRunner; close(): Promise<void>; }

const TERMINAL_TICKET_STATUSES = new Set(["ready", "closed", "failed", "stopped"]);
const BACKGROUND_TASK_HINT = "Task accepted. Do NOT poll kulo_tasks in a loop. Briefly acknowledge it and end your turn. Await [KULO_WORKER_RELAY].";

function buildTicketLifecycleHints(status: string, hasPendingStagedDiff: boolean, id: string): {
  completed?: true; state_label?: string; has_pending_staged_diff?: boolean; next_action: string;
} {
  if (!TERMINAL_TICKET_STATUSES.has(status)) {
    return {
      next_action: status === "waiting" || status === "blocked"
        ? "Explain the blocker and any decision needed. Continue the same task_id only when authorized." : BACKGROUND_TASK_HINT,
    };
  }
  const state_label = status === "ready"
    ? "completed (ready for delivery)"
    : status === "closed" ? "completed (closed)" : status === "failed" ? "failed (terminal)" : "stopped (terminal)";
  const next_action = status === "ready"
    ? (hasPendingStagedDiff
      ? `Changes are staged. Review via kulo_tasks(action='diff', task_id=${JSON.stringify(id)}). Only after authorization use kulo_tasks(action='apply', task_id=${JSON.stringify(id)}). A failed lookup is no reason to repeat a write.`
      : "Execution completed. Check the result against the request. Report supported facts and gaps. Do NOT wait or poll further.")
    : status === "closed"
      ? "Task closed. Report only verified outcomes when asked."
      : "Task ended in a terminal non-success state. Report the error or blocker plainly to the user.";
  return compact({
    completed: true as const,
    state_label,
    ...(status === "ready" ? { has_pending_staged_diff: hasPendingStagedDiff } : {}),
    next_action,
  }) as { completed?: true; state_label?: string; has_pending_staged_diff?: boolean; next_action: string };
}

function hasPendingStagedDiffRecord(t: TicketRecord): boolean {
  if (t.status !== "ready" || isStagedDraft(t)) return false;
  if (t.workspaceStaging?.mode === "staged" && !t.workspaceStaging.appliedAt && !t.workspaceStaging.discardedAt && Boolean(t.workspaceStaging.stagedCwd)) return true;
  return Boolean(t.externalExecution?.workspaceMode === "staged" && !t.externalExecution.stagedAppliedAt && t.externalExecution.stagedCwd);
}

function enrichInspectResult(inspected: unknown, taskId: string): unknown {
  if (!inspected || typeof inspected !== "object" || Array.isArray(inspected)) return inspected;
  const rec = inspected as Record<string, unknown>;
  const status = typeof rec.status === "string" ? rec.status : undefined;
  if (!status) return inspected;
  const ext = rec.external && typeof rec.external === "object" ? rec.external as Record<string, unknown> : undefined;
  const hasPendingStagedDiff = status === "ready" && !rec.stagedDraft && (rec.pendingWorkspaceApply === true
    || (ext?.workspaceMode === "staged" && Boolean(ext?.stagedCwd) && !ext?.stagedAppliedAt));
  const hints = buildTicketLifecycleHints(status, hasPendingStagedDiff, taskId);
  const terminalPhase = TERMINAL_TICKET_STATUSES.has(status)
    ? (status === "ready" || status === "closed" ? "completed" : status)
    : rec.phase;
  return compact({ ...rec, task_id: taskId, phase: terminalPhase, ...hints });
}

const sumTicket = (t: TicketRecord, redact: (s: string) => string) => compact({
  id: t.id, task_id: t.id, title: redact(t.title), status: t.status, executor: t.memberExecution?.name, envId: t.envId, projectId: t.projectId,
  runEpoch: t.runEpoch, waiting: Boolean(t.waiting), updatedAt: t.updatedAt, schedule: t.schedule,
  stagedDraft: isStagedDraft(t) || undefined,
  ...buildTicketLifecycleHints(t.status, hasPendingStagedDiffRecord(t), t.id),
  pendingPermissions: t.status === "running" && t.externalExecution?.pendingPermissions?.length
    ? t.externalExecution.pendingPermissions.map((p) => ({
        id: p.id, title: redact(p.title).slice(0, 200),
        choices: p.choices.map((c) => ({ id: c.id, label: redact(c.label) })),
      }))
    : undefined,
  summary: t.latestReport?.summary ? redact(t.latestReport.summary).slice(0, 2000) : undefined,
});
export { sumTicket as sumMainBrainTicketForTest };

async function* readChunks(h: fs.promises.FileHandle, size: number): AsyncGenerator<Uint8Array> {
  for (let off = 0; off < size; ) {
    const buf = Buffer.alloc(Math.min(EXECUTION_FILE_CHUNK_BYTES, size - off));
    const { bytesRead } = await h.read(buf, 0, buf.length, off);
    if (bytesRead <= 0) break;
    off += bytesRead;
    yield bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
  }
}

async function* singleChunk(buf: Buffer) {
  for (let off = 0; off < buf.byteLength; off += EXECUTION_FILE_CHUNK_BYTES) {
    yield buf.subarray(off, Math.min(buf.byteLength, off + EXECUTION_FILE_CHUNK_BYTES));
  }
}

async function materializeImages(
  envMgr: EnvManager, uploads: Pick<KuloUploadStore, "getUpload">,
  envId: string, convId: number, attIds: readonly string[], epoch: number,
  assertActive: () => Promise<void> = async () => {}, caps?: MainBrainEffectiveCapabilityHints,
): Promise<ExternalAgentInputAttachment[]> {
  const allowImg = caps?.imageInput !== false;
  const allowAud = caps?.audioInput === true;
  const allowVid = caps?.videoInput === true;
  const { eligibleIds: imgIds } = allowImg && attIds.length ? selectMainBrainInlineImageIds(uploads, attIds) : { eligibleIds: [] };
  const { eligibleIds: audIds } = allowAud && attIds.length ? selectMainBrainInlineAudioIds(uploads, attIds) : { eligibleIds: [] };
  const videoIds: string[] = [];
  if ((allowImg || allowAud || allowVid) && attIds.length) {
    const seenV = new Set<string>();
    for (const id of attIds) {
      if (!id || seenV.has(id) || videoIds.length >= 2) continue;
      seenV.add(id);
      const l = uploads.getUpload(id);
      if (l && !l.record.internalOnly && l.record.kind === "video") videoIds.push(id);
    }
  }
  const hasAny = imgIds.length > 0 || audIds.length > 0 || videoIds.length > 0;
  const desc = hasAny ? envMgr.getEnvDescriptor(envId) : undefined;
  if (!hasAny || !desc?.online || !desc.rootDir) return [];
  const pApi = desc.platform === "win32" ? path.win32 : path.posix;
  const scratch = pApi.join(desc.rootDir.replace(/[\\/]+$/, "") || desc.rootDir, "scratch", `main-brain-conv-${convId}`);
  const inputsDir = pApi.join(scratch, "inputs"), env = envMgr.createExecutionEnv(envId, scratch);
  try { getOrThrow(await env.createDir(inputsDir, { recursive: true }, BACKGROUND_CONTEXT)); } catch { return []; }

  const out: ExternalAgentInputAttachment[] = [];
  const writeStreamed = async (id: string, targetName: string, kind: "image" | "audio" | "video", mimeOverride?: string): Promise<number> => {
    await assertActive();
    const loaded = uploads.getUpload(id);
    if (!loaded || loaded.record.kind !== kind || loaded.record.internalOnly) return 0;
    let h: fs.promises.FileHandle | undefined;
    try {
      h = await fs.promises.open(loaded.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const { size } = await h.stat();
      let sha = loaded.record.sha256;
      if (!sha) {
        const hasher = createHash("sha256");
        for await (const c of readChunks(h, size)) hasher.update(c);
        sha = hasher.digest("hex");
      }
      const written = await writeExecutionFile({
        env, root: scratch, target: pApi.join(inputsDir, targetName), size, hash: sha,
        chunks: readChunks(h, size), overwrite: true, assertActive, context: BACKGROUND_CONTEXT,
      });
      out.push({ id: loaded.record.id, name: loaded.record.name, mimeType: mimeOverride ?? loaded.record.mimeType, path: written.path, size, sha256: sha });
      return size;
    } catch (err) { if (err instanceof MainBrainScopeError) throw err; return 0; }
    finally { await h?.close().catch(() => {}); }
  };
  const writeBuf = async (id: string, name: string, targetName: string, mimeType: string, bytes: Buffer) => {
    await assertActive();
    const sha = createHash("sha256").update(bytes).digest("hex");
    try {
      const written = await writeExecutionFile({
        env, root: scratch, target: pApi.join(inputsDir, targetName), size: bytes.byteLength, hash: sha,
        chunks: singleChunk(bytes), overwrite: true, assertActive, context: BACKGROUND_CONTEXT,
      });
      out.push({ id, name, mimeType, path: written.path, size: bytes.byteLength, sha256: sha });
    } catch (err) { if (err instanceof MainBrainScopeError) throw err; }
  };

  const ep = Math.max(1, epoch);
  for (const [idx, id] of imgIds.entries()) {
    const loaded = uploads.getUpload(id);
    if (loaded) await writeStreamed(id, `e${ep}-${String(idx + 1).padStart(2, "0")}-${sanitizeDiskFilename(loaded.record.name)}`, "image");
  }
  let mediaBytesUsed = 0;
  for (const [idx, id] of audIds.entries()) {
    const loaded = uploads.getUpload(id);
    const mime = loaded ? normalizeExternalAudioMimeType(loaded.record.mimeType) : undefined;
    if (loaded && mime && (!caps?.audioMimeTypes || caps.audioMimeTypes.has(mime))) {
      if (allowVid && mediaBytesUsed + loaded.record.size > PI_NATIVE_MEDIA_MAX_TOTAL_BYTES) continue;
      mediaBytesUsed += await writeStreamed(id, `e${ep}-a${String(idx + 1).padStart(2, "0")}-${sanitizeDiskFilename(loaded.record.name)}`, "audio", mime);
    }
  }
  let remImgSlots = Math.max(0, 4 - imgIds.length);
  for (const [vIdx, vid] of videoIds.entries()) {
    await assertActive();
    const loaded = uploads.getUpload(vid);
    if (!loaded || loaded.record.internalOnly || loaded.record.kind !== "video") continue;
    const rawVideoMime = allowVid ? normalizePiVideoMimeType(loaded.record.mimeType) : undefined;
    if (rawVideoMime && (!caps?.videoMimeTypes || caps.videoMimeTypes.has(rawVideoMime))
      && loaded.record.size <= PI_NATIVE_MEDIA_MAX_FILE_BYTES
      && mediaBytesUsed + loaded.record.size <= PI_NATIVE_MEDIA_MAX_TOTAL_BYTES) {
      const writtenSize = await writeStreamed(vid, `e${ep}-v${String(vIdx + 1).padStart(2, "0")}-${sanitizeDiskFilename(loaded.record.name)}`, "video", rawVideoMime);
      if (writtenSize > 0) {
        mediaBytesUsed += writtenSize;
        continue;
      }
    }
    const cacheKey = loaded.record.sha256 || `${loaded.record.id}:${loaded.record.size}`;
    if (allowImg && remImgSlots > 0) {
      const extracted = await extractVideoFallbackFrames(loaded.filePath, {
        cacheKey, durationSec: loaded.record.duration, maxFrames: remImgSlots,
      }).catch(() => undefined);
      for (const [fIdx, frame] of (extracted?.frames ?? []).entries()) {
        await writeBuf(
          `${vid}:frame:${frame.label}`, `${loaded.record.name}#${frame.label}.jpg`,
          `e${ep}-v${vIdx + 1}-f${fIdx + 1}.jpg`, frame.mimeType, frame.bytes,
        );
        remImgSlots--;
      }
    }
    if (allowAud) {
      const track = await extractVideoAudioTrack(loaded.filePath, { cacheKey }).catch(() => undefined);
      if (track && (!caps?.audioMimeTypes || caps.audioMimeTypes.has(track.mimeType))
        && (!allowVid || mediaBytesUsed + track.bytes.byteLength <= PI_NATIVE_MEDIA_MAX_TOTAL_BYTES)) {
        await writeBuf(
          `${vid}:audio`, `${loaded.record.name}.mp3`,
          `e${ep}-v${vIdx + 1}-audio.mp3`, track.mimeType, track.bytes,
        );
        mediaBytesUsed += track.bytes.byteLength;
      }
    }
  }
  return out;
}

export function createMainBrainWiring(d: {
  service?: MainBrainMcpDispatchDeps["service"];
  evolve?: MainBrainMcpDispatchDeps["evolve"];
  uiCards?: import("./ui-cards.js").KuloUiCards;
  harness: Harness; envManager: EnvManager; getSettings: () => MainBrainSettingsSlice; getIdentityDir: () => string;
  ambientModel: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  memory: {
    builtinMemory: Pick<BuiltinMemoryService, "isEffectiveActive" | "recallForTool" | "retainFromTool">
      & Partial<Pick<BuiltinMemoryService, "setExternalBusyCheck" | "history">>;
    getForgottenTerms: (projectId?: string, source?: "relationship") => Promise<ForgottenTermEntry[]>;
  };
  history: Pick<KuloConversationHistory, "search">; uploads: MainBrainUploadReader; projects: Pick<KuloProjects, "list">;
  tickets: {
    dispatch: Pick<TicketDispatchService, "dispatchTicketForModel">;
    stop: Pick<TicketControlService, "stopTicket">;
    steer?: (params: SteerTicketParams & { originTurn?: ModelOriginTurn; expectedControl?: TicketControlCasSnapshot }, ctx?: Context) => Promise<TicketCardView>;
    inspect?: (convId: number, taskId: string, ctx?: Context) => Promise<unknown>;
    inspectStagedDiff?: NonNullable<MainBrainMcpDispatchDeps["inspectStagedDiff"]>;
    applyStagedChanges?: NonNullable<MainBrainMcpDispatchDeps["applyStagedChanges"]>;
    handleExternalPermission?: NonNullable<MainBrainMcpDispatchDeps["handleExternalAgentPermission"]>;
    decideHostAction?: NonNullable<MainBrainMcpDispatchDeps["decideHostAction"]>;
  };
  messages?: MainBrainMessagesDeps;
  schedule?: MainBrainScheduleDeps;
  capabilities?: MainBrainCapabilitiesDeps;
  getLivingSummary?: (projectId?: string, query?: string) => Promise<string | undefined>;
  getPreferences?: (projectId?: string, query?: string) => Promise<string | undefined>;
  updateLivingSummary?: (input: LivingSummaryTurnInput) => Promise<void>;
  getSkillBundlePaths?: (kind: ExternalAgentKind) => Promise<string[]>;
  resolveEnabledMcpTools?: (opts: { kind: ExternalAgentKind; posture: MainBrainPosture; capabilityHints?: AgentCapabilityHints }) => string[];
  onLiveChange: (topicId: string, convId: number) => void; redact: (t: string) => string;
  onConversationIdle?: (topicId: string, convId: number) => void;
}): MainBrainWiring {
  const recall = createMainBrainAutoRecall({
    harness: d.harness, builtinMemory: d.memory.builtinMemory, redact: d.redact,
  });
  const inflightSettlements = new Map<number, Promise<void>>();
  const queuePostTurnSettle = (cid: number) => {
    const p = (inflightSettlements.get(cid) ?? Promise.resolve())
      .then(() => settleConversationTicketDeliveries(d.harness, cid, BACKGROUND_CONTEXT))
      .then(() => {}, () => {})
      .finally(() => {
        if (inflightSettlements.get(cid) === p) inflightSettlements.delete(cid);
      });
    inflightSettlements.set(cid, p);
    return p;
  };
  const runner = new MainBrainAcpRunner({
    ...d,
    onConversationIdle: (tid, cid) => {
      void queuePostTurnSettle(cid).finally(() => d.onConversationIdle?.(tid, cid));
    },
    getLivingSummary: d.getLivingSummary,
    updateLivingSummary: async (inp) => {
      if (inp.conversationId) await queuePostTurnSettle(inp.conversationId);
      await d.updateLivingSummary?.(inp);
    },
    getSkillBundlePaths: d.getSkillBundlePaths,
    resolveEnabledMcpTools: d.resolveEnabledMcpTools,
    listProjects: () => d.projects.list(BACKGROUND_CONTEXT),
    getIdentityDocuments: async projectId => {
      const docs = readIdentityContext(d.getIdentityDir());
      if (!docs.some(doc => doc.file === "relationship.md" || doc.file === "proactive-preferences.md")) return docs;
      const terms = await d.memory.getForgottenTerms(projectId, "relationship");
      return docs.flatMap(doc => {
        if (doc.file !== "relationship.md" && doc.file !== "proactive-preferences.md") return [doc];
        const filtered = relationshipForModel(doc.text, terms).trim();
        return !filtered || isUneditedIdentityPlaceholder(doc.file, filtered) ? [] : [{ ...doc, text: filtered }];
      });
    },
    getTopicMeta: async (tid) => (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.topics?.[tid],
    materializeImageAttachments: (e, c, ids, ep, check, caps) => materializeImages(d.envManager, d.uploads, e, c, ids, ep, check, caps),
    getTurnContext: async input => (await Promise.all([
      recall(input), voiceFactContext({ harness: d.harness, conversationId: input.conversationId, redact: d.redact }),
    ])).filter(Boolean).join("\n\n") || undefined,
  });
  d.memory.builtinMemory.setExternalBusyCheck?.((cid) => runner.isBusy(cid));
  const memoryBridge = createMainBrainMemoryBridge({
    harness: d.harness, builtinMemory: d.memory.builtinMemory,
    history: d.history, authorizedHistory: d.memory.builtinMemory.history,
  });
  const guardedSchedule = createGuardedMainBrainScheduleDeps(d.harness, d.schedule);

  d.envManager.setMainBrainToolHandler(createMainBrainMcpDispatcher({
    authorizeToolCall: (s) => runner.authorizeToolCall(s),
    dispatchTicketForModel: (p, ctx) => d.tickets.dispatch.dispatchTicketForModel(p, ctx),
    stopTicket: (id, r, ctx, o) => d.tickets.stop.stopTicket(id, r, ctx, o),
    steerTicket: d.tickets.steer,
    inspectWorker: d.tickets.inspect,
    inspectStagedDiff: d.tickets.inspectStagedDiff,
    applyStagedChanges: d.tickets.applyStagedChanges,
    handleExternalAgentPermission: d.tickets.handleExternalPermission,
    decideHostAction: d.tickets.decideHostAction,
    messages: d.messages,
    schedule: guardedSchedule,
    service: d.service,
    evolve: d.evolve && (async (cid, source, input) => {
      const authorized = await d.harness.commit(async tx => {
        const state = await tx.doc(KuloStateDoc);
        const topicId = accessTopic(state, cid);
        const entry = await tx.entry(source as EntryId);
        return topicId && topicId !== "root" && state.workspaceAgents?.evolver?.assistant?.mainBrain?.provider === "acp:pi"
          && entry && entry.conversationId === cid && isRealUserEntry(entry)
          && !(isRecord(entry.data) && typeof entry.data.text === "string" && entry.data.text.startsWith('{"type":"kulo.ui.action"'));
      }, BACKGROUND_CONTEXT);
      if (!authorized) fail("workspace_scope_denied", "请在当前用户对话中发起复盘。");
      return d.evolve!(cid, source, input);
    }),
    capabilities: d.capabilities,
    assertTaskAccess: async (turn, id) => {
      const ok = await d.harness.commit(async tx =>
        (await visibleAssistantTickets(tx, turn.conversationId, id, turn.assistant)).length > 0, BACKGROUND_CONTEXT);
      if (!ok) fail("ticket_scope_denied", "这项任务不属于当前负责人，或权限已变化。");
    },
    transferTaskAuthority: async (turn, { taskId, targetAgentId, mode }) => {
      const sourceEntryId = turn.inputEntryIds.at(-1);
      if (!sourceEntryId || turn.relayRequestId || turn.detached) fail("workspace_scope_denied", "仅允许真实前台用户回合发起工作移交。");
      return d.harness.commit(async tx => {
        const [st, cont] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc)]);
        const caller = resolveScheduleCallerFromState(st, { conversationId: turn.conversationId, topicId: turn.topicId, isAutomaticTurn: false });
        const raw = taskId.trim(), stripped = raw.replace(/^(?:ticket|goal|topic):/, "").trim();
        if (!stripped) fail("workspace_scope_denied", "移交目标标识不能为空。");
        let kind: "ticket" | "goal" | "topic";
        if (raw.startsWith("topic:")) kind = "topic";
        else if (raw.startsWith("goal:")) kind = "goal";
        else if (raw.startsWith("ticket:")) kind = "ticket";
        else {
          const hits: Array<"ticket" | "goal" | "topic"> = [];
          if (st.tickets?.[stripped] && st.tickets[stripped]!.status !== "closed") hits.push("ticket");
          const gHit = resolveGoalInContinuityDoc(cont, stripped);
          if (gHit?.status && gHit.status !== "cancelled") hits.push("goal");
          const tp = stripped !== "root" ? st.topics?.[stripped] : undefined;
          if (tp && tp.deletedAt === undefined && !tp.archived && !tp.archivedFromRoot) hits.push("topic");
          if (hits.length !== 1) fail("workspace_scope_denied", "无法唯一确定移交目标类型或目标不存在，请使用明确前缀的目标标识。");
          kind = hits[0]!;
        }
        const tk = kind === "ticket" ? st.tickets?.[stripped] : undefined;
        const goal = kind === "goal" ? resolveGoalInContinuityDoc(cont, raw) : undefined;
        const targetKey = `${kind}:${kind === "goal" && goal ? goal.id : stripped}`;
        const topicId = kind === "topic"
          ? (stripped || turn.topicId)
          : kind === "goal"
            ? (goal?.topicId ?? turn.topicId)
            : (tk?.originTopicId ?? (tk?.originConversationId !== undefined ? st.conversationToTopic?.[String(tk.originConversationId)] : undefined) ?? turn.topicId);
        return transferWorkAuthorityInTx(tx, {
          caller, targetKey, kind, topicId, mode, targetAgentId, grantedByEntryId: sourceEntryId,
        });
      }, BACKGROUND_CONTEXT);
    },
    prepareControlledTaskMutation: async (turn, id, action) => d.harness.commit(async tx => {
      if (action === "stop") await assertTicketStopAuthorityInTx(tx, id, turn.conversationId);
      else await assertTicketOperationInTx(tx, id, turn.conversationId);
      const st = await tx.doc(KuloStateDoc);
      const tk = st.tickets[id]!;
      const crossConversationOwner = tk.originConversationId !== turn.conversationId;
      if (crossConversationOwner) {
        for (const eid of turn.inputEntryIds) {
          const e = await tx.entry(eid as EntryId);
          if (e && (WorkerRecoveryEntry.is(e) || isAutomaticSystemInputEntry(e) || isLegacyAutonomousUserEntry(e))) {
            fail("workspace_scope_denied", "自动后台回合无权跨会话控制移交任务。");
          }
        }
      }
      const expectedControl = await captureTicketControlSnapshotInTx(tx, tk);
      return { crossConversationOwner, expectedControl };
    }, BACKGROUND_CONTEXT),
    listTickets: (cid, id, actor) => d.harness.commit(async tx => {
      const [visible, personal] = await Promise.all([
        visibleAssistantTickets(tx, cid, id, actor),
        tx.doc(PersonalityDoc),
      ]);
      const tickets = visible.flatMap((t) => {
        const forgotten = forgottenForScope(personal, t.projectId ?? t.originProjectId);
        if (!forgotten.length) return [sumTicket(t, d.redact)];
        if (findMatchingForgottenTerm(t.title, forgotten)
            || (t.goal && findMatchingForgottenTerm(t.goal, forgotten))
            || (t.userSummary && findMatchingForgottenTerm(t.userSummary, forgotten))) {
          return [];
        }
        const projected = sumTicket(t, d.redact);
        if (projected.summary && findMatchingForgottenTerm(projected.summary, forgotten)) {
          delete projected.summary;
        }
        if (projected.pendingPermissions?.length) {
          projected.pendingPermissions = projected.pendingPermissions.filter(
            (p) => !findMatchingForgottenTerm(p.title, forgotten)
              && !p.choices.some((c) => findMatchingForgottenTerm(c.label, forgotten)),
          );
          if (!projected.pendingPermissions.length) delete projected.pendingPermissions;
        }
        return [projected];
      });
      return id && !tickets.length ? { tickets, message: "未找到可查看的任务。" } : { tickets };
    }, BACKGROUND_CONTEXT),
    getMemberWork: (turn, id) => d.harness.commit(tx =>
      memberWorkStatus(tx, turn.conversationId, turn.inputEntryIds, d.redact, id, turn.assistant), BACKGROUND_CONTEXT),
    getMembers: async (cid, ctx = BACKGROUND_CONTEXT) => {
      const options = workspaceDispatchOptions(await d.harness.snapshot(KuloStateDoc, ctx), cid, d.getSettings());
      if (!options) fail("workspace_scope_denied", "仅 Kulo 可以查看分工和候选成员。当前成员请自行办理。");
      return options;
    },
    getEnvironment: async (convId, topicId, ctx = BACKGROUND_CONTEXT) => {
      const settings = d.getSettings();
      const [state, projects] = await Promise.all([
        d.harness.snapshot(KuloStateDoc, ctx),
        d.projects.list(ctx).catch(() => []),
      ]);
      const scope = resolveMainBrainScope(state?.topics?.[topicId], convId, projects);
      const topic = scope.topicMeta;
      const getSummary = d.getLivingSummary ?? settings.getLivingSummary;
      const livingSummary = getSummary ? await getSummary(topic?.projectId ?? undefined).catch(() => undefined) : undefined;
      return buildMainBrainEnvironmentView({
        language: settings.presentation?.language,
        envs: d.envManager.listEnvs(),
        localEnvId: d.envManager.localEnvId,
        projects: scope.projects,
        topicProjectId: topic?.projectId ?? undefined,
        topicTargetDeviceId: topic?.targetDeviceId,
        livingSummary,
        redact: d.redact,
      });
    },
    ...memoryBridge,
    redact: d.redact,
  }));

  return {
    runner,
    async close() {
      d.memory.builtinMemory.setExternalBusyCheck?.(undefined);
      d.envManager.setMainBrainToolHandler(undefined);
      await runner.close();
    },
  };
}
