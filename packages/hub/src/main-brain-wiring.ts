import { runMainBrainBatch } from "./batch-read.js";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { EntryId, Harness } from "@earendil-works/pi-durable";
import type { EnvManager, MainBrainToolHandler } from "@kulo/env";
import {
  mcpReceipt, mcpTextBudget, MCP_TEXT_MAX_BYTES, AGENT_TASK_KINDS, memberChatActionAllowed, isKuloMcpMultimodalResult, MAIN_BRAIN_MCP_TOOL_NAMES, redactSensitiveText, androidMcpCallId, androidMcpRequestDigest,
  type AgentTaskKind, type DispatchTargetScope,
  type ExternalAgentKind, type ExternalWorkspaceMode, type MainBrainMcpToolName,
  type TicketCardView,
} from "@kulo/protocol";
import { McpOutputTurn } from "./external-agent-tools.js";
import { privateMetadata, type ArchiveRuntime } from "./orchestrator-tool-overflow.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { privateConnectionChat } from "./connection-access.js";
import { visibleAssistantTickets } from "./assistant-ticket-access.js";
import { resolveScheduleCallerFromState, type WorkAuthorityGrant, type WorkTransferMode } from "./schedule-authority.js";
import {
  assertTicketOperationInTx, assertTicketStopAuthorityInTx,
  captureTicketControlSnapshotInTx, type TicketControlCasSnapshot,
} from "./ticket-review.js";
import { resolveGoalInContinuityDoc, WorkContinuityDoc } from "./work-continuity-doc.js";
import { transferWorkAuthorityInTx } from "./work-handoff.js";
import { BACKGROUND_TASK_HINT, enrichInspectResult, sumTicket } from "./ticket-inspection.js";
import { memberWorkStatus } from "./workspace-work-status.js";
import {
  canKuloSuperviseGroupTicketInTx, groupTaskStatus, includeGroupTasks, isDisallowedAutoCrossConvInput, type GroupTaskStatus,
} from "./workspace-task-status.js";
import { workspaceWatchInTx } from "./workspace-watch.js";
import type { LivingSummaryTurnInput } from "./living-summary.js";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import type { KuloConversationHistory } from "./conversation-history.js";
import { compact, isRecord } from "./core/validation.js";
import {
  getIdentityTemplate, SOUL_FILE, isUneditedIdentityPlaceholder,
  PROACTIVE_PREFERENCES_FILE, readIdentityContext,
} from "./identity-files.js";
import { MainBrainAcpRunner, type MainBrainAuthorizedTurn, type MainBrainSettingsSlice, type MainBrainToolScope } from "./main-brain-acp-runner.js";
import { createMainBrainAutoRecall } from "./main-brain-auto-recall.js";
import { voiceFactContext } from "./voice-facts.js";
import { materializeImages, type MainBrainUploadReader } from "./main-brain-attachments.js";
import { createMainBrainMemoryBridge, dispatchMainBrainMemory, type MainBrainMemoryDeps } from "./main-brain-memory-bridge.js";
import { mainBrainTopic, resolveMainBrainScope } from "./main-brain-scope.js";
import { buildMainBrainEnvironmentView } from "./prompts/main-brain-acp.js";
import { inspectRuntime } from "./runtime-inspection.js";
import { modelLabel } from "./runtime-observation.js";
import {
  createGuardedMainBrainScheduleDeps, dispatchMainBrainCapability, dispatchMainBrainMessages, dispatchMainBrainSchedule,
  type MainBrainCapabilitiesDeps, type MainBrainCapabilityHandler, type MainBrainCapabilitySource,
  type MainBrainCapabilityToolName, type MainBrainMessagesDeps, type MainBrainScheduleDeps, type MainBrainScheduleTurn, type MainBrainToolArgHelpers,
} from "./main-brain-tools.js";
import { filterForgottenMarkdown, findMatchingForgottenTerm, type ForgottenTermEntry } from "./personality.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import type { KuloProjects } from "./projects.js";
import { isAutomaticSystemInputEntry, isLegacyAutonomousUserEntry, KuloStateDoc, WorkerRecoveryEntry } from "./state.js";
import { accessTopic, type EvolverInput } from "./evolver-state.js";
import { isRealUserEntry } from "./builtin-memory-entries.js";
import { parseEvolverToolInput } from "./tools-evolver.js";
import { runCustomizationRequest, type CustomizationToolsHost } from "./customization-request.js";
import type { StopTicketOrigin, TicketControlService } from "./ticket-control-service.js";
import type { DispatchTicketInput, ModelOriginTurn, TicketDispatchService } from "./ticket-dispatch-service.js";
import { workspaceDispatchOptions, type DispatchTicketModelOutcome, type SteerTicketParams } from "./tools-router.js";
import { settleConversationTicketDeliveries } from "./workspace-workflow.js";

export { sumTicket as sumMainBrainTicketForTest };
export type {
  MainBrainAuthorizedTurn, MainBrainCapabilitiesDeps, MainBrainCapabilityHandler,
  MainBrainCapabilitySource, MainBrainMessagesDeps, MainBrainScheduleDeps, MainBrainScheduleTurn,
};
export const MAIN_BRAIN_MCP_RESULT_MAX_BYTES = MCP_TEXT_MAX_BYTES;
const ALLOWED_TOOLS = new Set<string>(MAIN_BRAIN_MCP_TOOL_NAMES);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface MainBrainMcpDispatchDeps {
  conversationHistory?: Pick<BuiltinMemoryService["history"], "conversationFacts" | "validateReferences" | "assertObservation">;
  watch?(turn: MainBrainAuthorizedTurn, args: unknown): Promise<unknown>;
  evolve?: (cid: number, sourceEntryId: number, input: EvolverInput, signal?: AbortSignal) => Promise<unknown>;
  webDraft?: (cid: number, sourceEntryId: number, callId: string, args: Record<string, unknown>) => Promise<unknown>;
  service?: (cid: number, sourceEntryId: number, raw: unknown) => Promise<unknown>;
  privateConnectionChat?(cid: number): Promise<boolean>;
  authorizeToolCall(scope: MainBrainToolScope): MainBrainAuthorizedTurn | undefined | Promise<MainBrainAuthorizedTurn | undefined>;
  dispatchTicketForModel(params: DispatchTicketInput, ctx?: Context, fitsInline?: (result: DispatchTicketModelOutcome) => boolean): Promise<DispatchTicketModelOutcome>;
  stopTicket(id: string, reason: string | undefined, ctx?: Context, origin?: StopTicketOrigin): Promise<TicketCardView>;
  listTickets(convId: number, taskId?: string, assistant?: MainBrainAuthorizedTurn["assistant"]): Promise<unknown>;
  groupTasks?(turn: MainBrainAuthorizedTurn, taskId?: string): Promise<GroupTaskStatus[] | undefined>;
  inspectGroupTask?(turn: MainBrainAuthorizedTurn, taskId: string): Promise<unknown | undefined>;
  assertTaskAccess?(turn: MainBrainAuthorizedTurn, taskId: string, action?: string): Promise<void>;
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
  steerTicket?(params: SteerTicketParams & { originTurn?: ModelOriginTurn; assistant?: MainBrainAuthorizedTurn["assistant"]; expectedControl?: TicketControlCasSnapshot }, ctx?: Context): Promise<TicketCardView>;
  handleExternalAgentPermission?(
    input: { ticketId: string; permissionId: string; choiceId?: string; runEpoch: number; mode: "decide" | "ask_user"; reason?: string },
    source: { conversationId: number; callId: string }, ctx?: Context,
  ): Promise<unknown>;
  decideHostAction?(
    input: { requestId: string; decision: "approve" | "deny" | "ask_user"; reason?: string },
    source: { conversationId: number; callId: string }, ctx?: Context,
  ): Promise<unknown>;
  getEnvironment?(convId: number, topicId: string, ctx?: Context, turn?: MainBrainAuthorizedTurn): Promise<unknown>;
  getMembers?(convId: number, ctx?: Context): Promise<unknown>;
  getMemberWork?(turn: MainBrainAuthorizedTurn, taskId?: string): Promise<unknown[] | undefined>;
  messages?: MainBrainMessagesDeps;
  schedule?: MainBrainScheduleDeps;
  capabilities?: MainBrainCapabilitiesDeps;
  memoryRecall: MainBrainMemoryDeps["memoryRecall"];
  memoryRetain: MainBrainMemoryDeps["memoryRetain"];
  historySearch: MainBrainMemoryDeps["historySearch"];
  historyRecent?: MainBrainMemoryDeps["historyRecent"];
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
  const cleanJson = (val: unknown): unknown => {
    const raw = JSON.stringify(val);
    if (raw === undefined) fail("main_brain_result_invalid", "结果无效。");
    let safe = Buffer.byteLength(raw) <= MAIN_BRAIN_MCP_RESULT_MAX_BYTES ? redact(raw) : undefined;
    if (safe === undefined || Buffer.byteLength(safe) > MAIN_BRAIN_MCP_RESULT_MAX_BYTES) {
      const receipt = mcpReceipt(val);
      if (!receipt) fail("main_brain_result_too_large", "结果过大，请先核对原状态，勿重复操作。");
      safe = redact(JSON.stringify(receipt));
    }
    return JSON.parse(safe);
  };
  const clean = (val: unknown): unknown => {
    if (isKuloMcpMultimodalResult(val)) {
      return { __kuloMcpContent: "multimodal-v1" as const, data: cleanJson(val.data), images: val.images };
    }
    return cleanJson(val);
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
    // A client's static MCP schema is broader than any individual turn.
    if (turn.enabledTools && !turn.enabledTools.includes(inv.name)) {
      fail("workspace_scope_denied", "本轮未授权该工具。");
    }
    if (turn.kuloWebFetchOnly && inv.name === "kulo_web" && (!isRecord(inv.args) || inv.args.action !== "fetch")) {
      fail("workspace_scope_denied", "本轮的 kulo_web 只允许 fetch。");
    }
    if ((inv.name === "kulo_messages" || inv.name === "kulo_life" || inv.name === "kulo_schedule") &&
      deps.privateConnectionChat && !await deps.privateConnectionChat(turn.conversationId)) {
      fail("workspace_scope_denied", "当前会话未授权该工具。");
    }
    if (turn.scopedTools && (!turn.scopedTools.includes(inv.name) || !isRecord(inv.args) ||
        !memberChatActionAllowed(inv.name, inv.args.action))) {
      fail("workspace_scope_denied", "当前会话未授权该工具。");
    }
    if (!ALLOWED_TOOLS.has(inv.name)) fail("main_brain_tool_unknown", "不支持此工具。");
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
    if (inv.name === "kulo_connections" || inv.name === "kulo_messages" || inv.name === "kulo_life") turn.markPrivateHealth();
    const inlineTextBytes = mcpTextBudget(inv.inlineTextBytes);
    if (inv.name === "kulo_batch_read") return clean(await runMainBrainBatch(inv.args, turn, async () => deps.authorizeToolCall(inv), redact, inlineTextBytes));
    if (inv.name === "kulo_tool_output_read") return turn.output?.read(inv.args, inlineTextBytes) ?? { status: "unavailable" };
    const { output, ...authorized } = turn;
    const progress = inv.name === "kulo_present" && isRecord(inv.args) && inv.args.action === "report_progress";
    const evidence = progress && !turn.relayRequestId && !turn.scopedTools ? await output?.progressEvidence() : undefined;
    const run = async () => {
      const result = await dispatch(inv, authorized, review, evidence);
      if (inv.name === "kulo_present" && inv.args.action === "publish_asset" && isRecord(result) && result.status === "published") {
        turn.markAssetPublished?.();
      }
      // Confirmation belongs to the original card. A small channel needs
      // the pending revision, not two partial copies of its action body.
      if (isRecord(result) && result.proposed === true && isRecord(result.card) &&
          isRecord(result.card.pendingAction) && Buffer.byteLength(JSON.stringify(result)) > inlineTextBytes) {
        const { id, revision, pendingAction } = result.card;
        const { actionId, actionRevision, kind, executionState } = pendingAction;
        return { proposed: true, cardId: id, truncated: true, card: { id, revision,
          pendingAction: { actionId, actionRevision, kind, executionState } },
          note: "Review the full action on the original confirmation card. Proposal does not confirm execution." };
      }
      return result;
    };
    return clean(await (output ? output.invoke(inv, run) : run()));
  };

  async function dispatch(inv: Parameters<MainBrainToolHandler>[0], turn: MainBrainAuthorizedTurn, review: RegExpExecArray | null, progressEvidence?: MainBrainCapabilitySource["progressEvidence"]) {
    const originTurn = { conversationId: turn.conversationId, inputEntryIds: [...turn.inputEntryIds] };
    const callId = () => canonicalFingerprint([originTurn, inv.name, inv.callId ?? inv.args]);
    switch (inv.name as MainBrainMcpToolName) {
      case "kulo_memory": {
        const result = await dispatchMainBrainMemory(deps, inv.args, turn, ARG_HELPERS,
          () => fail("main_brain_memory_secret", "禁止写入凭据明文。"), mcpTextBudget(inv.inlineTextBytes));
        if (inv.args.action !== "retain") await turn.assertScope?.();
        return result;
      }
      case "kulo_dispatch": {
        if (review || /^kulo:(?:external-permission|host-action-request|connection-request|wait-user|task-manual|watchdog):/.test(turn.relayRequestId ?? "")) {
          fail("rework_same_ticket", "验收或回调回合禁止模型自行新建派单；请用 steer 在原任务内返工一次，预授权后续阶段由 Hub 自动推进。");
        }
        const a = argsObj(inv.args, [
          "goal", "target_device", "target_scope", "project_id", "context_entry_ids", "task_kind", "read_only",
          "workspace_mode", "inline_wait_ms", "notice",
          "scope", "context_summary", "acceptance", "attachments", "execute_at", "repeat_every_seconds", "preference_ids",
        ]);
        const contextEntryIds = a.context_entry_ids;
        if (contextEntryIds !== undefined && (!Array.isArray(contextEntryIds) || contextEntryIds.length > 16
          || !contextEntryIds.every(v => Number.isSafeInteger(v) && v >= 1))) badArg("context_entry_ids 只填本会话可见的用户前文数字编号。勿猜测或填历史 ref，不确定时省略。");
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
        const inlineWaitMs = optInt(a.inline_wait_ms, "inline_wait_ms", 0, 24_000);
        const atts = optStrArr(a.attachments, "附件", 16, 200);
        const targetScopeRaw = optText(a.target_scope, "target_scope", 32);
        if (targetScopeRaw !== undefined && targetScopeRaw !== "hub_local" && targetScopeRaw !== "sender_device") {
          badArg("target_scope 仅支持 hub_local 或 sender_device。");
        }
        const executeAt = optText(a.execute_at, "execute_at", 64);
        const repeatEverySeconds = optInt(a.repeat_every_seconds, "repeat_every_seconds", 1, 31_536_000);
        if (repeatEverySeconds !== undefined && !executeAt) badArg("repeat_every_seconds 须配合 execute_at 使用。");
        const goal = redact(optText(a.goal, "目标", 16_000) ?? "");
        const scope = optText(a.scope, "范围", 4000), acc = optText(a.acceptance, "验收", 4000);
        const context = optText(a.context_summary, "补充背景", 16_000);
        const taskKind = taskKindRaw && taskKindRaw !== "general" ? taskKindRaw as AgentTaskKind : undefined;
        const envelope = (out: DispatchTicketModelOutcome) => compact({
          task_id: out.ticket.id, ticket: out.ticket, inline_delivery: out.inlineDelivery, notice: out.notice,
          blocked_by_pending_merge: out.blockedByPendingMerge,
        });
        const fitsInline = (out: DispatchTicketModelOutcome) => {
          const safe = cleanJson(envelope(out));
          return isRecord(safe) && !!safe.inline_delivery &&
            Buffer.byteLength(JSON.stringify(safe)) <= mcpTextBudget(inv.inlineTextBytes);
        };
        const out = await deps.dispatchTicketForModel(compact({
          commandId: `main-brain:${turn.conversationId}:${callId()}`, implicitCommand: true,
          checkpointParentRequestId: inv.runId, notice: optText(a.notice, "接手说明", 160),
          title: goal.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim().slice(0, 60) || "后台任务",
          goal, scope: scope ? redact(scope) : "", contextSummary: context ? redact(context) : undefined,
          acceptance: acc ? redact(acc) : undefined, // Prior Env versions can replay a previously admitted command.
          envId: optText(a.target_device, "设备", 120),
          targetScope: targetScopeRaw as DispatchTargetScope | undefined,
          projectId: optText(a.project_id, "目录编号", 120),
          contextEntryIds, taskKind, workspaceMode, inlineWaitMs,
          attachmentIds: atts?.length ? atts : undefined, executeAt, repeatEverySeconds,
          preferenceIds: optStrArr(a.preference_ids, "preference_ids", 16, 128),
          originConversationId: turn.conversationId, originTurn, ownerAssistant: turn.assistant, freshOwnerSession: turn.freshOwnerSession,
        }), BACKGROUND_CONTEXT, fitsInline);
        const backgroundRunning = !out.inlineDelivery && !out.blockedByPendingMerge
          && (out.ticket.status === "running" || out.ticket.status === "queued" || Boolean(out.ticket.schedule));
        if (backgroundRunning && !out.ticket.schedule) turn.markBackgroundDispatch?.(out.ticket.id, out.notice === "published" || out.notice === "duplicate");
        return compact({
          ...envelope(out),
          ...(backgroundRunning ? {
            background_running: true,
            next_action: out.ticket.quietWarning ? "请向用户说明 quietWarning 中的时段冲突，不能保证响铃。可调整提醒或免打扰时段。" : out.notice === "published" || out.notice === "duplicate" ? "The notice was delivered. End this turn without repeating it." : BACKGROUND_TASK_HINT,
          } : {}),
        });
      }
      case "kulo_tasks": {
        if (isRecord(inv.args) && inv.args.action === "conversation") {
          const args = argsObj(inv.args, ["action", "limit"]);
          const limit = optInt(args.limit, "limit", 1, 20);
          const history = deps.conversationHistory;
          if (turn.relayRequestId || !history) fail("workspace_scope_denied", "本轮无法核对会话记录。");
          const { result, grant } = await history.conversationFacts(turn.conversationId, Math.min(...turn.inputEntryIds), limit);
          await turn.assertScope?.();
          if (grant) await history.validateReferences(turn.conversationId, new Set(), BACKGROUND_CONTEXT, new Set([grant]));
          return result;
        }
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
          return { grant: await deps.transferTaskAuthority(turn, { taskId, targetAgentId, mode: modeRaw }) };
        }
        if (a.action === "members") {
          if (!deps.getMembers) fail("main_brain_tool_unavailable", "本次无法查询候选成员。");
          return await deps.getMembers(turn.conversationId, BACKGROUND_CONTEXT);
        }
        if (a.action === "status") {
          const id = optText(a.task_id, "任务", 120);
          const list = await (turn.assistant ? deps.listTickets(turn.conversationId, id, turn.assistant) : deps.listTickets(turn.conversationId, id));
          if (turn.topicId !== "root" && isRecord(list) && Array.isArray(list.tickets)) {
            const rows = await deps.groupTasks?.(turn, id);
            if (!rows?.length) return list;
            await turn.assertScope?.();
            return compact({ ...list, message: undefined, tickets: includeGroupTasks(list.tickets, rows) });
          }
          const work = turn.topicId === "root" && !turn.detached && !turn.relayRequestId ? await deps.getMemberWork?.(turn, id) : undefined;
          if (!work || !isRecord(list)) return list;
          if (work.some(row => isRecord(row) && row.review)) turn.markPrivateHealth();
          await turn.assertScope?.();
          return compact({ ...list, message: work.length ? undefined : list.message, member_work: work });
        }
        if (typeof a.action === "string" && ["inspect", "diff", "apply", "steer", "stop", "approve_permission"].includes(a.action)
          && (typeof a.task_id !== "string" || !a.task_id.trim())) {
          badArg("未执行。请传入原回执中的 task_id，缺失时用 kulo_tasks(action='status') 查询，勿重新派单。");
        }
        if (a.action === "inspect" && turn.topicId !== "root") {
          const id = reqText(a.task_id, "任务", 120);
          const group = await deps.inspectGroupTask?.(turn, id) ?? (await deps.groupTasks?.(turn, id))?.[0];
          if (group) { await turn.assertScope?.(); return group; }
        }
        if (a.task_id !== undefined) await deps.assertTaskAccess?.(turn, reqText(a.task_id, "任务", 120), typeof a.action === "string" ? a.action : undefined);
        if (a.action === "environment") {
          if (!deps.getEnvironment) fail("main_brain_tool_unavailable", "实时环境查询暂不可用。");
          if (Object.keys(a).length !== 1) badArg("environment 仅用于当前回合。");
          const environment = await deps.getEnvironment(turn.conversationId, turn.topicId, BACKGROUND_CONTEXT, turn);
          await turn.assertScope?.();
          return environment;
        }
        if (a.action === "inspect") {
          if (!deps.inspectWorker) fail("main_brain_tool_unavailable", "任务详情查询暂不可用。");
          const inspected = await deps.inspectWorker(turn.conversationId, reqText(a.task_id, "任务", 120), BACKGROUND_CONTEXT);
          await deps.assertTaskAccess?.(turn, reqText(a.task_id, "任务", 120));
          return enrichInspectResult(inspected, reqText(a.task_id, "任务", 120));
        }
        if (a.action === "diff") {
          if (!deps.inspectStagedDiff) fail("main_brain_tool_unavailable", "暂存差异查看暂不可用。");
          const id = reqText(a.task_id, "任务", 120);
          const diff = await deps.inspectStagedDiff(turn.conversationId, id, optText(a.file_path, "文件路径", 4096), BACKGROUND_CONTEXT);
          await deps.assertTaskAccess?.(turn, id);
          return diff;
        }
        if (a.action === "apply") {
          if (!deps.applyStagedChanges) fail("main_brain_tool_unavailable", "暂存变更合并暂不可用。");
          const ticketId = reqText(a.task_id, "任务", 120);
          const commandId = optText(a.command_id, "command_id", 200) ?? `main-brain-apply:${turn.conversationId}:${ticketId}:${callId()}`;
          const paths = optStrArr(a.paths, "路径", 256, 4096);
          const allowConflicts = optBool(a.allow_conflicts, "allow_conflicts");
          const askUser = optBool(a.ask_user, "ask_user");
          return await deps.applyStagedChanges(
            compact({ commandId, ticketId, paths: paths?.length ? paths : undefined, allowConflicts, askUser, originConversationId: turn.conversationId, originTurn }),
            { conversationId: turn.conversationId, callId: `mb-apply:${turn.conversationId}:${ticketId}:${commandId}` },
            BACKGROUND_CONTEXT,
          );
        }
        if (a.action === "steer") {
          if (!deps.steerTicket) fail("main_brain_tool_unavailable", "任务推进能力暂不可用。");
          const ticketId = reqText(a.task_id, "任务", 120);
          const prep = await deps.prepareControlledTaskMutation?.(turn, ticketId, "steer");
          await turn.assertScope?.();
          return {
            ticket: await deps.steerTicket(compact({
              commandId: `main-brain-steer:${turn.conversationId}:${callId()}`,
              ticketId,
              text: redact(reqText(a.text, "指令", 8000)),
              interrupt: optBool(a.interrupt, "interrupt"), reviewRequestId: review ? turn.relayRequestId : undefined,
              originConversationId: turn.conversationId,
              originTurn,
              assistant: turn.assistant,
              expectedControl: prep?.expectedControl,
            }), BACKGROUND_CONTEXT),
          };
        }
        if (a.action === "stop") {
          const id = reqText(a.task_id, "任务", 120), reason = optText(a.reason, "原因", 500) ?? "主脑请求停止任务";
          const prep = await deps.prepareControlledTaskMutation?.(turn, id, "stop");
          return {
            ticket: await deps.stopTicket(id, reason, BACKGROUND_CONTEXT, compact({
              conversationId: turn.conversationId, originTurn, assistant: turn.assistant, expectedControl: prep?.expectedControl,
            })),
          };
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
          return await deps.handleExternalAgentPermission(
            compact({ ticketId, permissionId, runEpoch, mode, choiceId, reason }),
            { conversationId: turn.conversationId, callId: `mb-perm:${turn.conversationId}:${ticketId}:${runEpoch}:${permissionId}:${mode}` },
            BACKGROUND_CONTEXT,
          );
        }
        if (a.action === "decide_host_action") {
          if (!deps.decideHostAction) fail("main_brain_tool_unavailable", "本机操作审批能力暂不可用。");
          const requestId = reqText(a.request_id, "request_id", 200);
          const decisionRaw = reqText(a.decision, "decision", 20);
          if (decisionRaw !== "approve" && decisionRaw !== "deny" && decisionRaw !== "ask_user") badArg("decision 仅支持 approve/deny/ask_user。");
          const decision: "approve" | "deny" | "ask_user" = decisionRaw;
          const reason = optText(a.reason, "原因", 500);
          return await deps.decideHostAction(
            compact({ requestId, decision, reason }),
            { conversationId: turn.conversationId, callId: `mb-host:${turn.conversationId}:${requestId}:${decision}` },
            BACKGROUND_CONTEXT,
          );
        }
        fail("main_brain_task_action_denied", "仅支持 status、members、environment、inspect、diff、apply、steer、stop、transfer、approve_permission 与 decide_host_action。");
      }
      case "kulo_watch": {
        if (!turn.scopedTools || turn.topicId === "root" || !deps.watch) fail("workspace_scope_denied", "只能在当前群中关注可见请求。");
        return deps.watch(turn, inv.args);
      }
      case "kulo_messages": {
        if (!deps.messages) fail("main_brain_tool_unavailable", "消息与通知桥接暂不可用。");
        return await dispatchMainBrainMessages(deps.messages, inv.args, turn, ARG_HELPERS);
      }
      case "kulo_service": {
        const source = turn.inputEntryIds.at(-1);
        if (!source || turn.relayRequestId || !turn.scopedTools || turn.topicId === "root" || !deps.service) {
          fail("workspace_scope_denied", "请在当前用户对话中申请服务。");
        }
        return await deps.service(turn.conversationId, source, inv.args);
      }
      case "kulo_customization":
      case "kulo_evolve": {
        const source = turn.inputEntryIds.at(-1);
        if (!source || turn.relayRequestId || !turn.scopedTools || turn.topicId === "root"
            || turn.assistant?.mainBrain?.provider !== "acp:pi") {
          fail("workspace_scope_denied", "请在 Evolver 直聊中发起操作。");
        }
        if (inv.name === "kulo_customization") {
          if (!deps.webDraft) fail("workspace_scope_denied", "当前环境不支持界面定制。");
          const draft = await deps.webDraft(turn.conversationId, source, callId(), argsObj(inv.args, ["action", "request"]));
          await turn.assertScope?.();
          return draft;
        }
        if (!deps.evolve) fail("workspace_scope_denied", "本轮无法复盘。");
        const input = parseEvolverToolInput(inv.args);
        if (input.action === "observe" && !turn.bindObservation) fail("workspace_scope_denied", "本轮无法复盘。");
        const result = await deps.evolve(turn.conversationId, source, input, input.action === "observe" ? turn.observationSignal?.() : undefined);
        await turn.assertScope?.();
        if (input.action === "observe") {
          const history = deps.conversationHistory;
          if (!isRecord(result) || !isRecord(result.result) || !history) fail("workspace_scope_denied", "本轮无法复盘。");
          if (result.result.status === "not_authorized") return result.result;
          const grant = result.grant;
          if (typeof grant !== "string" || !grant.startsWith("observe:")) fail("workspace_scope_denied", "本次复盘授权失效。");
          await turn.bindObservation!(tx => history.assertObservation(tx, turn.conversationId, grant));
          return result.result;
        }
        return result;
      }
      case "kulo_schedule": {
        if (!deps.schedule) fail("main_brain_tool_unavailable", "周期定时与关注规则暂不可用。");
        const scheduleDeps = deps.schedule.service || !deps.service ? deps.schedule : { ...deps.schedule, service: deps.service };
        return await dispatchMainBrainSchedule(scheduleDeps, inv.args, { ...turn, turnToken: inv.turnToken }, ARG_HELPERS);
      }
      case "kulo_life":
      case "kulo_browser":
      case "kulo_desktop":
      case "kulo_android":
      case "kulo_skill":
      case "kulo_connections":
      case "kulo_web":
      case "kulo_present": {
        return await dispatchMainBrainCapability(
          deps.capabilities, inv.name as MainBrainCapabilityToolName, inv.args, { ...turn, inlineTextBytes: mcpTextBudget(inv.inlineTextBytes), progressEvidence }, ARG_HELPERS,
          (name) => fail("main_brain_tool_unavailable", `能力工具 ${name} 暂不可用。`),
          inv.name === "kulo_android" && inv.callId ? androidMcpCallId(
            canonicalFingerprint([inv.runId, inv.runEpoch, inv.callId]), androidMcpRequestDigest(inv.callId) ?? canonicalFingerprint(inv.callId),
          ) : progressEvidence ? callId() : undefined,
        );
      }
    }
  }
}

// --- Hub Wiring ---

export interface MainBrainWiring { runner: MainBrainAcpRunner; close(): Promise<void>; }

export function createMainBrainWiring(d: {
  inspectUpdate?: import("./tools-devices.js").HubDeviceController["inspectUpdate"];
  customization?: import("./config.js").KuloCustomizationConfig;
  customizationTools?: CustomizationToolsHost;
  memberConnectionScope?: () => string;
  archive?: ArchiveRuntime & { redact(text: string): string };
  service?: MainBrainMcpDispatchDeps["service"];
  evolve?: MainBrainMcpDispatchDeps["evolve"];
  uiCards?: import("./ui-cards.js").KuloUiCards;
  harness: Harness; envManager: EnvManager; getSettings: () => MainBrainSettingsSlice; getIdentityDir: () => string;
  ambientModel: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  memory: {
    builtinMemory: Pick<BuiltinMemoryService, "isEffectiveActive" | "recallForTool" | "retainFromTool">
      & Partial<Pick<BuiltinMemoryService, "setExternalBusyCheck" | "history" | "isSharedEffectiveActive">>;
    getForgottenTerms: (projectId?: string, source?: "personal" | "relationship") => Promise<ForgottenTermEntry[]>;
  };
  history: Pick<KuloConversationHistory, "search">; uploads: MainBrainUploadReader; projects: Pick<KuloProjects, "list">;
  tickets: {
    dispatch: Pick<TicketDispatchService, "dispatchTicketForModel">;
    stop: Pick<TicketControlService, "stopTicket">;
    steer?: (params: SteerTicketParams & { originTurn?: ModelOriginTurn; assistant?: MainBrainAuthorizedTurn["assistant"]; expectedControl?: TicketControlCasSnapshot }, ctx?: Context) => Promise<TicketCardView>;
    inspect?: (convId: number, taskId: string, ctx?: Context) => Promise<unknown>;
    inspectGroupTask?: (taskId: string, convId: number, ctx?: Context, assistant?: MainBrainAuthorizedTurn["assistant"]) => Promise<unknown | undefined>;
    inspectStagedDiff?: NonNullable<MainBrainMcpDispatchDeps["inspectStagedDiff"]>;
    applyStagedChanges?: NonNullable<MainBrainMcpDispatchDeps["applyStagedChanges"]>;
    handleExternalPermission?: NonNullable<MainBrainMcpDispatchDeps["handleExternalAgentPermission"]>;
    decideHostAction?: NonNullable<MainBrainMcpDispatchDeps["decideHostAction"]>;
  };
  messages?: MainBrainMessagesDeps;
  schedule?: MainBrainScheduleDeps;
  capabilities?: MainBrainCapabilitiesDeps;
  listComputerSurfaces?: (topicId: string) => import("@kulo/protocol").ComputerSurfaceView[];
  getLivingSummary?: (projectId?: string, query?: string) => Promise<string | undefined>;
  getPreferences?: (projectId?: string, query?: string) => Promise<string | undefined>;
  updateLivingSummary?: (input: LivingSummaryTurnInput) => Promise<void>;
  getSkillBundlePaths?: (kind: ExternalAgentKind) => Promise<string[]>;
  resolveEnabledMcpTools?: MainBrainSettingsSlice["resolveEnabledMcpTools"];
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
    ...d, runtimeArtifact: d.customization?.runtimeArtifact,
    openOutputs(a, clearEpoch, projectId) {
      const archive = d.archive;
      if (!archive || !a.runEpoch || !a.authorityEpoch || !a.inputEntryIds.length) return;
      const grant = archive.mcpAuthority(), cid = a.conversationId;
      const authorityStamp = canonicalFingerprint([a.authorityEpoch, a.runId, grant]);
      const ticketGrants = new Map<string, string>();
      return new McpOutputTurn(archive.stateDir, `brain:${a.runId}`, {
        conversationId: cid, runEpoch: a.runEpoch, projectId, clearEpoch, authorityStamp, nodeId: archive.nodeId,
      }, async tasks => {
        const inputs = [...a.inputEntryIds];
        const eligible = await d.harness.commit(async tx => {
          for (const id of inputs) {
            const entry = await tx.entry(id as EntryId);
            if (!entry || entry.conversationId !== cid || !isRealUserEntry(entry) || privateMetadata(entry.data)) return false;
          }
          for (const id of tasks) {
            const [t] = await visibleAssistantTickets(tx, cid, id, a.assistant);
            if (!t) return false;
            const scope = canonicalFingerprint([t.runEpoch, t.projectId, t.grantRevision, t.delegation?.authorityEpoch]);
            if (ticketGrants.has(id) && ticketGrants.get(id) !== scope) return false;
            ticketGrants.set(id, scope);
          }
          return true;
        }, BACKGROUND_CONTEXT);
        await a.assertScope?.(a.committing);
        return eligible && inputs.length === a.inputEntryIds.length && grant === archive.mcpAuthority() && !a.privateHealth && !a.cancelled;
      }, archive.redact, a.inputEntryIds[0]);
    },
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
      const diskDocs = readIdentityContext(d.getIdentityDir());
      const docs = diskDocs.some(doc => doc.file === SOUL_FILE)
        ? diskDocs
        : [{ file: SOUL_FILE, text: getIdentityTemplate(SOUL_FILE) }, ...diskDocs];
      if (!docs.some(doc => doc.file === PROACTIVE_PREFERENCES_FILE)) return docs;
      const terms = await d.memory.getForgottenTerms(projectId, "personal");
      return docs.flatMap(doc => {
        if (doc.file !== PROACTIVE_PREFERENCES_FILE) return [doc];
        const filtered = filterForgottenMarkdown(doc.text, terms).trim();
        return !filtered || isUneditedIdentityPlaceholder(doc.file, filtered) ? [] : [{ ...doc, text: filtered }];
      });
    },
    getTopicMeta: async (tid, cid) => mainBrainTopic(await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT), tid, cid),
    replyHistory: { active: d.memory.builtinMemory.isEffectiveActive, shared: d.memory.builtinMemory.isSharedEffectiveActive ?? (() => false), redact: d.redact },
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

  async function assertEvolverSource(cid: number, source: number) {
    const authorized = await d.harness.commit(async tx => {
      const state = await tx.doc(KuloStateDoc);
      const topicId = accessTopic(state, cid);
      const entry = await tx.entry(source as EntryId);
      return topicId && topicId !== "root" && state.workspaceAgents?.evolver?.assistant?.mainBrain?.provider === "acp:pi"
        && entry && entry.conversationId === cid && isRealUserEntry(entry)
        && !(isRecord(entry.data) && typeof entry.data.text === "string" && entry.data.text.startsWith('{"type":"kulo.ui.action"'));
    }, BACKGROUND_CONTEXT);
    if (!authorized) fail("workspace_scope_denied", "请在当前用户对话中发起操作。");
  }
  d.envManager.setMainBrainToolHandler(createMainBrainMcpDispatcher({
    authorizeToolCall: (s) => runner.authorizeToolCall(s),
    watch: (turn, raw) => d.harness.commit(tx => workspaceWatchInTx(tx, turn.conversationId, turn, raw, d.redact), BACKGROUND_CONTEXT),
    privateConnectionChat: async cid => privateConnectionChat(await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT), cid),
    dispatchTicketForModel: (p, ctx, fits) => d.tickets.dispatch.dispatchTicketForModel(p, ctx, fits),
    stopTicket: (id, r, ctx, o) => d.tickets.stop.stopTicket(id, r, ctx, o),
    steerTicket: d.tickets.steer,
    inspectWorker: d.tickets.inspect,
    groupTasks: async (turn, id) => {
      if (turn.detached || turn.relayRequestId && !turn.relayRequestId.startsWith("kulo:watchdog:")) return;
      return d.harness.commit(tx => groupTaskStatus(tx, turn.conversationId, id, turn.assistant), BACKGROUND_CONTEXT);
    },
    inspectGroupTask: async (turn, id) => {
      if (!d.tickets.inspectGroupTask || turn.detached || turn.relayRequestId && !turn.relayRequestId.startsWith("kulo:watchdog:")) return;
      const row = (await d.harness.commit(tx => groupTaskStatus(tx, turn.conversationId, id, turn.assistant), BACKGROUND_CONTEXT))?.[0];
      if (!row) return;
      return d.tickets.inspectGroupTask(id, turn.conversationId, BACKGROUND_CONTEXT, turn.assistant);
    },
    inspectStagedDiff: d.tickets.inspectStagedDiff,
    applyStagedChanges: d.tickets.applyStagedChanges,
    handleExternalAgentPermission: d.tickets.handleExternalPermission,
    decideHostAction: d.tickets.decideHostAction,
    messages: d.messages,
    schedule: guardedSchedule,
    service: d.service,
    webDraft: d.customizationTools && (async (conversationId, source, callId, args) => {
      await assertEvolverSource(conversationId, source);
      return runCustomizationRequest(d.customizationTools!, { conversationId, callId }, args, async () => source);
    }),
    evolve: d.evolve && (async (cid, source, input, signal) => {
      await assertEvolverSource(cid, source);
      return d.evolve!(cid, source, input, signal);
    }),
    capabilities: d.capabilities,
    assertTaskAccess: async (turn, id, action) => {
      const canGroupSupervise = (action === "steer" || action === "stop") && !turn.detached
        && (!turn.relayRequestId || turn.relayRequestId.startsWith("kulo:watchdog:"));
      const ok = await d.harness.commit(async tx =>
        (await visibleAssistantTickets(tx, turn.conversationId, id, turn.assistant)).length > 0
        || (canGroupSupervise && Boolean(await canKuloSuperviseGroupTicketInTx(tx, turn.conversationId, id, turn.assistant, { requireControllable: true }))),
      BACKGROUND_CONTEXT);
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
      const allowGroupSuperagent = Boolean(await canKuloSuperviseGroupTicketInTx(tx, turn.conversationId, id, turn.assistant, { requireControllable: true }));
      if (action === "stop") await assertTicketStopAuthorityInTx(tx, id, turn.conversationId, undefined, { allowGroupSuperagent });
      else await assertTicketOperationInTx(tx, id, turn.conversationId, undefined, { allowGroupSuperagent });
      const st = await tx.doc(KuloStateDoc);
      const tk = st.tickets[id]!;
      const crossConversationOwner = tk.originConversationId !== turn.conversationId;
      if (crossConversationOwner) {
        const allowGroupWatchdog = action === "steer" && allowGroupSuperagent;
        for (const eid of turn.inputEntryIds) {
          const e = await tx.entry(eid as EntryId);
          if (isDisallowedAutoCrossConvInput(e, id, allowGroupWatchdog)) {
            if (action === "stop") fail("automatic_stop_denied", "后台巡检和回报不能代替用户停止任务。请纠偏，或让 Worker 汇报实际阻塞与所需权限。");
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
    getEnvironment: async (convId, topicId, ctx = BACKGROUND_CONTEXT, turn) => {
      const settings = d.getSettings();
      const [state, projects] = await Promise.all([
        d.harness.snapshot(KuloStateDoc, ctx),
        d.projects.list(ctx).catch(() => []),
      ]);
      const scope = resolveMainBrainScope(mainBrainTopic(state, topicId, convId), convId, projects);
      const topic = scope.topicMeta;
      const getSummary = d.getLivingSummary ?? settings.getLivingSummary;
      const livingSummary = getSummary ? await getSummary(topic?.projectId ?? undefined).catch(() => undefined) : undefined;
      const sender = turn?.source
        ? { deviceId: turn.source.deviceId, name: turn.source.name, kind: turn.source.kind }
        : turn?.sourceDeviceId
        ? { deviceId: turn.sourceDeviceId }
        : undefined;
      const computerSurfaces = d.listComputerSurfaces?.(topicId);
      const environment = buildMainBrainEnvironmentView({
        language: settings.presentation?.language,
        envs: d.envManager.listEnvs(),
        localEnvId: d.envManager.localEnvId,
        projects: scope.projects,
        topicProjectId: topic?.projectId ?? undefined,
        topicTargetDeviceId: topic?.targetDeviceId,
        sender,
        computerSurfaces,
        livingSummary,
        redact: d.redact,
      });
      if (!turn || turn.relayRequestId || turn.detached || topicId !== "root") return environment;
      const mb = turn.assistant?.mainBrain ?? settings.model.mainBrain;
      const runtime = await inspectRuntime({ harness: d.harness, localEnvId: d.envManager.localEnvId, customization: d.customization,
        inspectUpdate: d.inspectUpdate,
        environments: d.envManager.listEnvs(), defaultExecutionMode: d.envManager.getExecutionTrustMode(),
        memoryActive: d.memory.builtinMemory.isEffectiveActive(),
        background: () => d.ambientModel.status() }, {
        cid: convId, path: "acp", first: Math.min(...turn.inputEntryIds), tools: turn.enabledTools ?? [],
        configured: mb && modelLabel(mb.provider, mb.modelId, mb.thinkingLevel),
      }, ctx);
      return { ...environment, runtime };
    },
    ...memoryBridge,
    conversationHistory: d.memory.builtinMemory.history,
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
