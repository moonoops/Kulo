import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, UserEntry, type Harness, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, compile, int, num, obj, opt, str, type Properties, type StaticObject } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import * as H from "./core/tool-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import type { SuperagentToolInput } from "./core/hub-superagent-wiring.js";
import { compact } from "./core/validation.js";
import { BACKUP_RESTORE_PAUSE_REASON, GoalConvergenceDoc } from "./goal-convergence.js";
import { hasExplicitProactivePreferenceIntent, PROACTIVE_PREFERENCES_FILE, type KuloIdentityFiles } from "./identity-files.js";
import type { MemoryCallerContext } from "./memory-helpers.js";
import { relationshipForModel, type ForgottenTermEntry, type MemoryForgetOutcome } from "./personality.js";
import {
  KULO_DISPATCH_DESCRIPTION, KULO_DISPATCH_EXECUTE_AT_DESCRIPTION, KULO_DISPATCH_GOAL_DESCRIPTION,
  KULO_DISPATCH_REPEAT_EVERY_DESCRIPTION, KULO_STOP_DESCRIPTION,
} from "./prompts/tool-descriptions.js";
import { detectAutomaticTurnFromDescendingEntries, extractUserEntryPlainText, isAutomaticScheduleTurnEntry } from "./schedule-authority.js";
import type { KuloSearch } from "./search.js";
import { isMainOrchestratorApi } from "./settings-doc.js";
import { isActiveRootConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import { parseStrictIsoScheduleMs } from "./ticket-dispatch.js";
import { KuloUserEntry } from "./ui-cards.js";
import {
  controlAuthorizedCheckBack, createAuthorizedGoal, mutateProactivePreferencesWithRevision,
  queryAuthorizedAgenda, scheduleAuthorizedCheckBack, WorkContinuityDoc,
} from "./work-continuity.js";
import { workspaceAssignmentRules } from "./workspace-assignment.js";
import { workspaceActor, workspaceCandidates } from "./workspace-executor.js";
import { resolveDeferredAddTools } from "./tool-surface.js";
import { createConnectionTools, type ConnectionToolController } from "./tools-connections.js";
import { createHostActionDecideTool, createHostActionTool, type HostActionController } from "./tools-host-action.js";
import { createMemoryForgetTool } from "./tools-memory.js";
import { createWebSearchTool } from "./search.js";
import { createWebFetchTool, type WebFetchToolOptions } from "./web-fetch-tool.js";

const BOARD_KINDS = ["verified", "decision", "constraint", "handoff", "correction"] as const;

export const parseDueTimestamp = (rawIso: string | undefined, rawMs: number | undefined, rawDelaySec: number | undefined, nowMs: number): number | undefined => {
  if (typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0) return Math.round(rawMs);
  if (typeof rawDelaySec === "number" && Number.isFinite(rawDelaySec) && rawDelaySec > 0) return Math.round(nowMs + rawDelaySec * 1_000);
  const trimmed = rawIso?.trim();
  if (!trimmed) return undefined;
  const asNum = Number(trimmed);
  return Number.isFinite(asNum) && asNum > 1_000_000_000_000 ? Math.round(asNum) : parseStrictIsoScheduleMs(trimmed);
};

export type MemberSettings = Parameters<typeof workspaceCandidates>[2];

// A candidate list is only for the Kulo turn that can make the decision. Leave
// instructions, private notes and account bindings out of the tool response.
export function workspaceDispatchOptions(st: Readonly<KuloDurableState> | undefined, cid: number, settings: MemberSettings) {
  if (!st || workspaceActor(st, cid) !== "kulo") return;
  return { members: workspaceCandidates(st, cid, settings), rules: workspaceAssignmentRules(st, cid) };
}

export interface DispatchTicketParams {
  commandId: string; title: string; userSummary?: string; goal: string; scope: string;
  acceptance?: string; assignment?: string; contextSummary?: string; attachmentIds?: string[];
  memberId?: string; assignmentVersions?: number[];
  workspaceMode?: P.ExternalWorkspaceMode; role?: string; modelId?: string; providerOverride?: string; modelOverride?: string;
  taskKind?: P.AgentTaskKind; thinkingLevel?: P.ThinkingEffort; envId?: string; targetScope?: P.DispatchTargetScope;
  executionDomain?: "computer" | "android"; androidDeviceIds?: string[]; workspaceDir?: string; projectId?: string;
  connectionIds?: string[]; supersedes?: Array<{ ticketId: string; reason: string }>;
  originConversationId?: number; originToolTaskId?: number; sourceRequestId?: string; parentTicketId?: string;
  parentExternalRequest?: { runId: string; runEpoch: number; requestId: string; fingerprint: string };
  executeAt?: string; repeatEverySeconds?: number; inlineWaitMs?: number; preferenceIds?: string[];
  boardId?: string; boardTitle?: string; reviewTicketId?: string; inheritBrowserSession?: boolean;
}
export interface BoardToolParams {
  action: "search" | "read" | "write"; query?: string; includeArchived?: boolean; boardId?: string;
  commandId?: string; boardTitle?: string; goal?: string; ticketId?: string;
  kind?: (typeof BOARD_KINDS)[number]; note?: string; supersedesSeq?: number; status?: "active" | "archived";
}
export interface DispatchTicketModelOutcome {
  ticket: P.TicketCardView;
  inlineDelivery?: {
    state: P.WorkerReportState; summary: string; deliverable?: string | null;
    sources?: P.WebSource[]; stagedDiff?: P.StagedWorkspaceDiffSummary;
    stagedAssets?: Array<{ id: string; name: string; mimeType: string }>;
  };
  blockedByPendingMerge?: { ticketId: string; title: string };
  browserSessionInherited?: boolean; browserSessionInheritReason?: string;
}
export interface SteerTicketParams {
  reviewRequestId?: string;
  commandId: string; ticketId: string; text: string; replyTo?: P.ChatReplyReference; attachments?: P.ChatAttachment[];
  decisionOptionId?: string; principalId?: string; originConversationId?: number; originToolTaskId?: number;
  resetRecovery?: boolean; interrupt?: boolean; internalResume?: boolean;
}
export interface ApplyStagedChangesParams {
  expectedRunEpoch?: number; expectedDigest?: string;
  originTurn?: { conversationId: number; inputEntryIds: readonly number[] }; originToolTaskId?: number;
  commandId: string; ticketId: string; paths?: string[]; allowConflicts?: boolean; askUser?: boolean; originConversationId?: number;
}
export interface AskUserForTicketParams {
  ticketId: string; question: string; options?: P.TicketWaitOption[]; showCard?: boolean; requestId?: string;
}
export interface CloseTicketParams {
  commandId: string; ticketId: string; kind: P.TicketClosureKind; reason: string;
  replacementTicketId?: string; originConversationId?: number; originToolTaskId?: number;
}

type ToolSource = { conversationId: number; callId: string };
export interface OrchestratorController {
  getMemberSettings?(): MemberSettings;
  getMemberWork?(cid: number, taskId: number, context: Context): Promise<unknown[] | undefined>;
  connections?: ConnectionToolController; hostActions?: HostActionController;
  webFetchContext?: Omit<WebFetchToolOptions, "getSearch">;
  showDeviceInvitation?(conversationId: number, callId: string): Promise<void>;
  dispatchTicket(params: DispatchTicketParams, context: Context): Promise<P.TicketCardView>;
  dispatchTicketForModel?(params: DispatchTicketParams, context: Context): Promise<DispatchTicketModelOutcome>;
  steerTicket(params: SteerTicketParams, context: Context): Promise<P.TicketCardView>;
  stopTicket(
    ticketId: string, reason: string | undefined, context: Context, commandId?: string,
    origin?: { conversationId: number; toolTaskId: number },
  ): Promise<P.TicketCardView>;
  closeTicket(params: CloseTicketParams, context: Context): Promise<P.TicketCardView>;
  inspectWorker(ticketId: string, context: Context, originConversationId?: number): Promise<P.WorkerInspectResult>;
  respondExternalAgentPermission?(
    ticketId: string, permissionId: string, choiceId: string, runEpoch: number, context: Context,
  ): Promise<P.WorkerInspectResult>;
  handleExternalAgentPermission?(
    input: { ticketId: string; permissionId: string; choiceId?: string; runEpoch: number; mode: "decide" | "ask_user"; reason?: string },
    source: ToolSource, context: Context,
  ): Promise<P.WorkerInspectResult | Record<string, unknown>>;
  askUserForTicket?(params: AskUserForTicketParams, source: ToolSource, context: Context): Promise<Record<string, unknown>>;
  inspectStagedDiff?(ticketId: string, filePath: string | undefined, context: Context): Promise<P.StagedWorkspaceDiffDetail>;
  applyStagedChanges?(params: ApplyStagedChangesParams, context: Context): Promise<P.StagedWorkspaceApplyResult>;
  applyStagedChangesFromTool?(
    params: ApplyStagedChangesParams, source: ToolSource, context: Context,
  ): Promise<P.StagedWorkspaceApplyResult | Record<string, unknown>>;
  getBoardSnapshot(context: Context, originConversationId?: number): Promise<{ tickets: P.TicketCardView[]; slots: P.SlotSummary; envs: P.EnvNodeDescriptor[] }>;
  readIdentityFiles(file?: P.IdentityFile): Promise<P.IdentityList | P.IdentityRead>;
  proposeIdentity(content: string, summary: string): Promise<P.IdentityProposal>;
  readonly harness?: Harness;
  readonly identityFiles?: KuloIdentityFiles;
  onCheckBackScheduleChanged?(context: Context): Promise<void>;
  writeProactivePreferences?(
    req: {
      action?: "write" | "rollback"; expected: P.IdentityVersion; expectedPreferencesRevision?: number;
      content?: string; backupId?: string; summary: string; commandId?: string; conversationId?: number; userEntryId?: number;
    },
    source: { conversationId: number }, context: Context,
  ): Promise<P.IdentitySaved & { proactivePreferencesRevision: number }>;
  getForgottenTerms?(projectId?: string, source?: "relationship"): Promise<ForgottenTermEntry[]>;
  forgetMemory?(
    term: string, reason: string | undefined, caller: MemoryCallerContext, signal?: AbortSignal,
  ): Promise<MemoryForgetOutcome>;
  setAgentExpression(face: P.AgentFace | "auto", cue: string | undefined, context: Context): Promise<P.AgentExpressionState | null>;
  handleBoardTool?(params: BoardToolParams, source: { conversationId: number }, context: Context): Promise<Record<string, unknown>>;
  handleSuperagentTool?(input: SuperagentToolInput, context: Context): Promise<Record<string, unknown>>;
}

const statusPrio = (t: P.TicketCardView) =>
  t.status === "waiting" || t.status === "blocked" ? 0
    : t.status === "running" || t.status === "pausing" ? 1
      : t.status === "queued" ? 2
        : t.pendingWorkspaceApply ? 3
          : t.status === "failed" || t.status === "stopped" ? 4
            : t.status === "ready" ? 5 : 6;

const clip = (v: string | undefined, max: number) => {
  const c = v?.replace(/\s+/g, " ").trim();
  return !c ? undefined : c.length > max ? `${c.slice(0, max - 1)}…` : c;
};

const compactTicket = (t: P.TicketCardView) => compact({
  id: t.id, title: t.title, status: t.status, executor: t.handoff?.executor, envId: t.envId,
  executionDomain: t.executionDomain, externalAgentKind: t.externalAgentKind, projectId: t.projectId,
  originTopicId: t.originTopicId, boardId: t.boardId, reviewTicketId: t.reviewTicketId,
  pendingWorkspaceApply: t.pendingWorkspaceApply ? true : undefined, stagedDraft: t.stagedDraft || undefined,
  waiting: t.waiting, schedule: t.schedule, stoppedReason: clip(t.stoppedReason, 200),
  recovery: t.recovery, subagentSummary: t.subagentSummary,
  androidDeviceIds: t.androidDeviceIds?.length ? t.androidDeviceIds : undefined, updatedAt: t.updatedAt,
  latestReport: t.latestReport ? compact({
    state: t.latestReport.state, summary: clip(t.latestReport.summary, 200) ?? "",
    question: clip(t.latestReport.question, 200), at: t.latestReport.at,
    hasDeliverable: Boolean(t.latestReport.deliverable?.trim()), overflowAsset: t.latestReport.overflowAsset,
  }) : undefined,
});

const compactEnv = (e: P.EnvNodeDescriptor) => compact({
  id: e.id, name: e.name, online: e.online, platform: e.platform, arch: e.arch,
  executionKind: e.executionKind, capabilities: e.capabilities, rootDir: e.rootDir,
  android: e.android ? { enabled: e.android.enabled, paused: e.android.paused } : undefined,
});

const pretty = (v: unknown, opts?: Parameters<typeof H.textToolResult>[1]) =>
  H.textToolResult(JSON.stringify(v, null, 2), opts);
const cardRes = (card: P.TicketCardView) =>
  H.jsonToolResult({ ticket: card }, { details: { ticket: card } as never });
const originIds = (api: ToolExecutionApi) =>
  ({ originConversationId: Number(api.conversationId), originToolTaskId: Number(api.taskId) });
const srcOf = (api: ToolExecutionApi): ToolSource =>
  ({ conversationId: Number(api.conversationId), callId: api.callId });

export function createOrchestratorToolsExtension(
  ctl: OrchestratorController,
  sections: ReturnType<typeof import("./prompts/orchestrator.js").createOrchestratorSections>,
  getSearch?: () => KuloSearch,
  builtinMemoryTools: readonly ToolRegistration[] = [],
) {
  const { toolObj, reqStr, optStr, optBool, optNum, optStrArr, optEnum, strEnum } = H;
  type TurnPrefsReadLease = { userEntryId: number; directoryRevision: number; sha256: string | null; preferencesRevision: number };
  const singleUseReadPrefsByConv = new Map<number, TurnPrefsReadLease>();
  const recordSingleUseTurnPrefsRead = (cid: number, lease: TurnPrefsReadLease) => {
    singleUseReadPrefsByConv.set(cid, lease);
    if (singleUseReadPrefsByConv.size > 128) singleUseReadPrefsByConv.delete(singleUseReadPrefsByConv.keys().next().value!);
  };
  const resolveLatestTurnUserEntry = async (cid: number, ctx: Context) => {
    if (typeof ctl.harness?.conversation !== "function") return undefined;
    const conv = await ctl.harness.conversation(cid as import("@earendil-works/pi-durable").ConversationId, ctx).catch(() => undefined);
    const page = conv ? await conv.entries({ order: "descending" }, 40, undefined, ctx).catch(() => undefined) : undefined;
    if (!page?.items.length || detectAutomaticTurnFromDescendingEntries(page.items)) return { automatic: true as const };
    const entry = page.items.find((e) => (KuloUserEntry.is(e) || UserEntry.is(e)) && !isAutomaticScheduleTurnEntry(e));
    return entry ? { automatic: false as const, entry } : { automatic: true as const };
  };
  const mainExec = <A>(
    ok: unknown, msg: string,
    fn: (a: A, api: ToolExecutionApi, ctx: Context) => Promise<ReturnType<typeof H.textToolResult>>,
  ) => async (a: A, api: ToolExecutionApi, ctx: Context) =>
    (await isMainOrchestratorApi(api, ctx)).allowed && ok ? fn(a, api, ctx) : H.toolErrorResult(msg);
  const defMain = <Pr extends Properties>(
    name: string, description: string, props: Pr, ok: unknown, msg: string,
    fn: (a: StaticObject<Pr>, api: ToolExecutionApi, ctx: Context) => Promise<ReturnType<typeof H.textToolResult>>,
    replay?: "safe",
  ) => defineTool({
    name, deferred: true, ...(replay ? { replay } : {}), description,
    parameters: toolObj(props), execute: mainExec(ok, msg, fn),
  });

  const deviceInviteTool = defineTool({
    name: "kulo_device_invite", deferred: true, replay: "safe", parameters: toolObj({}),
    description:
      "Show a copy-invitation button when the user explicitly wants another computer running Kulo to join "
      + "this Hub (do not trigger on quoted invite strings inside user questions). Clicking creates the invitation "
      + "for the user to paste into the other Kulo's chat. 关键词：邀请设备 配对码 接入电脑 手机互联",
    execute: async (_a, api, ctx) => {
      const { allowed, isSettings, state } = await isMainOrchestratorApi(api, ctx);
      const topicId = state?.conversationToTopic?.[String(api.conversationId)];
      if (!allowed || isSettings || (topicId && state?.topics?.[topicId]?.deletedAt) || !ctl.showDeviceInvitation) {
        return H.toolErrorResult("请从主会话邀请设备加入。");
      }
      await ctl.showDeviceInvitation(Number(api.conversationId), api.callId);
      return H.jsonToolResult({ status: "shown" });
    },
  });

  const dispatchParameters = toolObj({
    command_id: reqStr("Idempotency key."), title: reqStr("Short title (3-6 words)."),
    user_summary: optStr("One-line summary."), goal: reqStr(KULO_DISPATCH_GOAL_DESCRIPTION),
    scope: reqStr("Allowed files/modules and exclusions."), acceptance: optStr("Verification criteria."),
    assignment: optStr("Extra instructions."), context_summary: optStr("Redacted task context."),
    attachment_ids: opt(arr(str(), { maxItems: 16, description: "Attachment IDs." })),
    workspace_mode: optEnum(["direct", "staged", "read_only"] as const, { description: "'direct', 'staged', or 'read_only'." }),
    target_scope: optEnum(["hub_local", "sender_device"] as const, { description: "'hub_local' or 'sender_device'." }),
    execute_at: optStr(KULO_DISPATCH_EXECUTE_AT_DESCRIPTION),
    repeat_every_seconds: optNum(KULO_DISPATCH_REPEAT_EVERY_DESCRIPTION), preference_ids: optStrArr("Required preference IDs for a scheduled task."),
    member_id: opt(str({ minLength: 1, maxLength: 200, description: "Kulo only. Use exact id from kulo_status(action='members'). Omit for self." })),
    assignment_versions: opt(arr(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), { maxItems: 64, description: "Kulo only. Include applicable rule versions from members." })),
    task_kind: optEnum(P.AGENT_TASK_KINDS, { description: "Task kind." }), env_id: optStr("Target device ID."),
    execution_domain: optEnum(["computer", "android"] as const, { description: "'computer' or 'android'." }),
    source_request_id: optStr("Source requestId."),
    android_device_ids: opt(arr(str(), { maxItems: 8, description: "Android device IDs." })),
    project_id: optStr("Directory grant ID."), connection_ids: optStrArr("Connection IDs."),
    inline_wait_ms: opt(int({ minimum: 0, maximum: 30_000, description: "Inline wait ms (0-30000)." })),
    supersedes: opt(arr(toolObj({ ticket_id: reqStr(), reason: reqStr() }), { description: "Replaced tickets." })),
    board_id: optStr("TaskBoard ID."), board_title: optStr("New TaskBoard title."),
    review_ticket_id: optStr("Ticket ID to review."), inherit_browser_session: optBool("Inherit chat browser session."),
  });
  const validDispatch = compile(dispatchParameters).check;
  const dispatchTool = defineTool({
    name: "kulo_dispatch", description: KULO_DISPATCH_DESCRIPTION, replay: "safe",
    parameters: dispatchParameters,
    execute: async (a, api, ctx) => {
      // Restored direct calls can bypass model-side validation. Do not silently
      // convert obsolete targets and overrides into valid self-execution.
      if (!validDispatch(a)) return H.toolErrorResult("未创建任务。请按当前参数提交，选人用 member_id，指定目录用 project_id，沿用成员自己的模型。");
      if (a.member_id !== undefined && !a.member_id.trim()) return H.toolErrorResult("请选择有效的成员，或省略 member_id 由自己执行。");
      const params: DispatchTicketParams = {
        commandId: a.command_id, title: a.title, userSummary: a.user_summary, goal: a.goal, scope: a.scope,
        acceptance: a.acceptance, assignment: a.assignment, contextSummary: a.context_summary,
        attachmentIds: a.attachment_ids, workspaceMode: a.workspace_mode as P.ExternalWorkspaceMode | undefined,
        executeAt: a.execute_at, repeatEverySeconds: a.repeat_every_seconds, preferenceIds: a.preference_ids,
        memberId: a.member_id, assignmentVersions: a.assignment_versions, taskKind: a.task_kind,
        envId: a.env_id, targetScope: a.target_scope,
        executionDomain: a.execution_domain, androidDeviceIds: a.android_device_ids, projectId: a.project_id,
        connectionIds: a.connection_ids, inlineWaitMs: a.inline_wait_ms,
        supersedes: a.supersedes?.map((s) => ({ ticketId: s.ticket_id, reason: s.reason })), ...originIds(api),
        sourceRequestId: a.source_request_id, boardId: a.board_id?.trim() || undefined,
        boardTitle: a.board_title?.trim() || undefined, reviewTicketId: a.review_ticket_id?.trim() || undefined,
        inheritBrowserSession: a.inherit_browser_session,
      };
      const out = ctl.dispatchTicketForModel
        ? await ctl.dispatchTicketForModel(params, ctx)
        : { ticket: await ctl.dispatchTicket(params, ctx) };
      const details = compact({
        ticket: out.ticket,
        sources: out.inlineDelivery?.sources?.length ? out.inlineDelivery.sources : undefined,
      });
      return H.jsonToolResult(compact({
        ticket_id: out.ticket.id, ticket: out.ticket, inline_delivery: out.inlineDelivery,
        browser_session_inherited: out.browserSessionInherited,
        browser_session_inherit_reason: out.browserSessionInheritReason,
        blocked_by_pending_merge: out.blockedByPendingMerge ? {
          ticket_id: out.blockedByPendingMerge.ticketId, title: out.blockedByPendingMerge.title,
          hint: "An earlier task has unmerged staged changes and holds the write lock on this directory. "
            + "Inspect and apply it via kulo_inspect_staged_diff / kulo_apply_staged_changes, steer it in place, "
            + "or close/discard it via kulo_close before this queued write ticket can run.",
        } : undefined,
      }), { details: details as never });
    },
  });

  const steerTool = defineTool({
    name: "kulo_steer",
    description:
      "Send follow-up guidance or a blocker answer to an existing Ticket (auto-steers if running; "
      + "resumes if blocked/settled and not stopped). Never use to end/cancel a task—call kulo_stop.",
    parameters: toolObj({
      command_id: reqStr("Idempotency key."), ticket_id: reqStr("Ticket ID."),
      text: reqStr("Follow-up direction or blocker answer."),
      interrupt: optBool("Interrupt running external Agent turn."),
    }),
    execute: async (a, api, ctx) => cardRes(await ctl.steerTicket(
      { commandId: a.command_id, ticketId: a.ticket_id, text: a.text, interrupt: a.interrupt, ...originIds(api) }, ctx,
    )),
  });

  const stopTool = defineTool({
    name: "kulo_stop", description: KULO_STOP_DESCRIPTION,
    parameters: toolObj({ ticket_id: reqStr("Ticket ID."), reason: optStr("Short reason.") }),
    execute: async (a, api, ctx) => cardRes(await ctl.stopTicket(
      a.ticket_id, a.reason, ctx, undefined,
      { conversationId: Number(api.conversationId), toolTaskId: Number(api.taskId) },
    )),
  });

  const closeTool = defineTool({
    name: "kulo_close", deferred: true,
    description:
      "Administratively close an obsolete or superseded settled non-running Ticket "
      + "(never close a waiting ticket prematurely while replacement or external dependency is still pending). "
      + "关键词：关闭工单 清理已完成工单 归档废弃任务",
    parameters: toolObj({
      command_id: reqStr(), ticket_id: reqStr(),
      kind: strEnum(["obsolete", "superseded"] as const),
      reason: reqStr(), replacement_ticket_id: optStr(),
    }),
    execute: async (a, api, ctx) => cardRes(await ctl.closeTicket({
      commandId: a.command_id, ...originIds(api), ticketId: a.ticket_id,
      kind: a.kind as P.TicketClosureKind, reason: a.reason, replacementTicketId: a.replacement_ticket_id,
    }, ctx)),
  });

  const statusTool = defineTool({
    name: "kulo_status", replay: "safe",
    description:
      "Inspect current time/timezone, compact table tickets (default top 15 non-closed; "
      + "use kulo_inspect for full details), slots, and execution nodes. Kulo may request action='members' to list eligible members, duties, availability and assignment rules.",
    parameters: toolObj({
      action: optEnum(["status", "members", "agenda"] as const),
      include_closed: optBool("Include closed tickets."),
      limit: optNum("Max tickets (1-50, default 15)."),
    }),
    execute: async (a, api, ctx) => {
      if (a.action === "agenda") {
        if (typeof ctl.harness?.commit !== "function") return H.toolErrorResult("当前工作区未启用连续性日程查询。");
        const agenda = await queryAuthorizedAgenda(ctl.harness, {
          conversationId: Number(api.conversationId), now: api.now(), includeCompleted: a.include_closed === true,
        }, ctx);
        return H.jsonToolResult({ agenda, current_time: new Date(api.now()).toISOString() });
      }
      if (a.action === "members") {
        const { state, allowed, isSettings } = await isMainOrchestratorApi(api, ctx);
        const options = allowed && !isSettings && ctl.getMemberSettings
          ? workspaceDispatchOptions(state, Number(api.conversationId), ctl.getMemberSettings()) : undefined;
        return options ? H.jsonToolResult(options) : H.toolErrorResult("仅 Kulo 可以在对话中查看分工和候选成员。当前成员请自行办理。");
      }
      const board = await ctl.getBoardSnapshot(ctx, Number(api.conversationId));
      const limit = a.limit !== undefined && Number.isFinite(a.limit)
        ? Math.max(1, Math.min(50, Math.trunc(a.limit))) : 15;
      const filtered = a.include_closed === true
        ? board.tickets : board.tickets.filter((t) => t.status !== "closed");
      const ordered = [...filtered].sort((x, y) =>
        statusPrio(x) - statusPrio(y) || y.updatedAt - x.updatedAt || x.id.localeCompare(y.id));
      const selected = ordered.slice(0, limit).map(compactTicket);
      const cid = Number(api.conversationId), taskId = Number(api.taskId);
      const work = Number.isSafeInteger(cid) && cid > 0 && Number.isSafeInteger(taskId) && taskId > 0
        ? await ctl.getMemberWork?.(cid, taskId, ctx) : undefined;
      return H.jsonToolResult({
        ...(work && { member_work: work.slice(0, limit) }),
        tickets: selected, total_tickets: filtered.length, truncated: ordered.length > selected.length,
        slots: board.slots, envs: board.envs.map(compactEnv),
        current_time: new Date(api.now()).toISOString(),
        time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
    },
  });

  const inspectTool = defineTool({
    name: "kulo_inspect", deferred: true, replay: "safe",
    description:
      "Read-only lightweight inspection of a task's live generation stream, active tool calls, "
      + "run failures, and latest 10 transcript entries. Use upon [KULO_WORKER_WATCHDOG] or when asked what "
      + "is running. 关键词：查看工单详情 运行进度 子任务日志 检查工单",
    parameters: toolObj({ ticket_id: reqStr("Ticket ID.") }),
    execute: async (a, api, ctx) => pretty(await ctl.inspectWorker(a.ticket_id, ctx, Number(api.conversationId))),
  });

  const externalPermissionTool = defMain(
    "kulo_external_permission",
    "Handle a local external Agent's native permission request (main Agent only). Evaluate against the "
    + "user's goal: `mode='decide'` (default) with exact `choice_id` approves/rejects directly (prefer "
    + "single-use allow over permanent grants), or `mode='ask_user'` presents an interactive confirmation "
    + "card when risky or needing user choice. 关键词：外部智能体权限审批 授权决定 允许拒绝",
    {
      ticket_id: reqStr(), run_epoch: num(), permission_id: reqStr(),
      mode: optEnum(["decide", "ask_user"] as const),
      choice_id: optStr("Native choice ID for mode='decide'."),
      reason: optStr("Risk summary for mode='ask_user'."),
    },
    ctl.handleExternalAgentPermission || ctl.respondExternalAgentPermission,
    "Only the Kulo Orchestrator may handle native Agent permission decisions.",
    async (a, api, ctx) => {
      const mode = a.mode ?? "decide";
      if (mode === "decide" && !a.choice_id?.trim()) {
        return H.toolErrorResult("mode='decide' 时必须提供有效的 choice_id。");
      }
      return H.jsonToolResult(ctl.handleExternalAgentPermission
        ? await ctl.handleExternalAgentPermission(compact({
          ticketId: a.ticket_id, permissionId: a.permission_id,
          choiceId: a.choice_id?.trim() || undefined, runEpoch: a.run_epoch as number,
          mode, reason: a.reason?.trim() || undefined,
        }), srcOf(api), ctx)
        : await ctl.respondExternalAgentPermission!(
          a.ticket_id, a.permission_id, a.choice_id!.trim(), a.run_epoch as number, ctx,
        ));
    },
  );

  const ticketAskUserTool = defMain(
    "kulo_ticket_ask_user",
    "Escalate a waiting/blocked task to the user ONLY when human judgment or risk consent is needed. "
    + "Provide a concise question in the conversation language (no internal IDs/logs) and clickable options "
    + "(set action='stop' on any option that cancels/declines/ends the ticket); shows an interactive card "
    + "without blocking chat. 关键词：向用户确认 任务决策卡片 升级用户确认",
    {
      ticket_id: reqStr("Ticket ID."), question: reqStr("User-facing question."),
      options: opt(arr(obj({
        id: str({ minLength: 1, maxLength: 64 }), label: str({ minLength: 1, maxLength: 120 }),
        tone: optEnum(["primary", "secondary", "danger"] as const), value: opt(str({ maxLength: 400 })),
        action: optEnum(["reply", "stop"] as const, { description: "'reply' (default) or 'stop'." }),
      }), { maxItems: 11, description: "Quick-action buttons." })),
      show_card: optBool("Show interactive card (default true)."),
    },
    ctl.askUserForTicket, "Only the Kulo Orchestrator may escalate a ticket to the user.",
    async (a, api, ctx) => {
      const waitRequestId = a.show_card === false ? `req-wait-${randomUUID()}` : undefined;
      const out = await ctl.askUserForTicket!(compact({
        ticketId: a.ticket_id, question: a.question,
        options: a.options?.length ? (a.options as P.TicketWaitOption[]) : undefined,
        showCard: a.show_card,
        requestId: waitRequestId,
      }), srcOf(api), ctx);
      if (waitRequestId && typeof ctl.harness?.commit === "function") {
        await ctl.harness.commit(async (tx) => {
          const live = (await tx.doc(KuloStateDoc)).tickets[a.ticket_id];
          if (live?.waiting && !live.waiting.requestId) live.waiting.requestId = waitRequestId;
        }, ctx);
      }
      return H.jsonToolResult(waitRequestId && !("requestId" in out && out.requestId) ? { ...out, requestId: waitRequestId } : out);
    },
  );

  const inspectStagedDiffTool = defMain(
    "kulo_inspect_staged_diff",
    "Inspect the isolated staged workspace diff produced by a task before merging "
    + "back into the original directory. Omit file_path for summary, or specify file_path for full unified diff. "
    + "关键词：查看暂存改动 代码差异 diff 审查补丁",
    { ticket_id: reqStr("Staged Ticket ID."), file_path: optStr("Optional relative file path.") },
    ctl.inspectStagedDiff, "Only the Kulo Orchestrator may inspect staged workspace diffs.",
    async (a, _api, ctx) => pretty(await ctl.inspectStagedDiff!(a.ticket_id, a.file_path, ctx)),
    "safe",
  );

  const applyStagedChangesTool = defMain(
    "kulo_apply_staged_changes",
    "Merge reviewed staged workspace changes back into the authorized working directory "
    + "only after the user confirms the exact reviewed version. Always leave edits staged when requested. "
    + "关键词：合并暂存改动 应用代码补丁 落地工作区修改",
    {
      command_id: reqStr("Idempotency key."), ticket_id: reqStr("Settled Ticket ID."),
      paths: optStrArr("Subset of relative paths."), allow_conflicts: optBool("Override conflicts."),
      ask_user: optBool("Request confirmation card first."),
    },
    ctl.applyStagedChangesFromTool || ctl.applyStagedChanges,
    "Only the Kulo Orchestrator may apply staged workspace changes.",
    async (a, api, ctx) => {
      const input: ApplyStagedChangesParams = {
        commandId: a.command_id, ticketId: a.ticket_id, paths: a.paths,
        allowConflicts: a.allow_conflicts, askUser: a.ask_user,
        ...originIds(api),
      };
      return pretty(ctl.applyStagedChangesFromTool
        ? await ctl.applyStagedChangesFromTool(input, srcOf(api), ctx)
        : await ctl.applyStagedChanges!(input, ctx));
    },
  );

  const identityReadTool = defMain(
    "kulo_identity_read",
    "Read Kulo's Identity Agreement ('identity-agreement.md') or Working Relationship ('relationship.md') "
    + "(Orchestrator only). Identity changes require `kulo_identity_propose`. The user edits collaboration in Settings. "
    + "关键词：读取身份协议 协作关系 身份文档 人设",
    { file: optEnum(P.IDENTITY_FILES, { description: "Document to read, or omit to list." }) },
    true, "Forbidden: identity and relationship files are accessible only to the Kulo Orchestrator.",
    async (a, api, ctx) => {
      const readFloor = () => api.snapshot(WorkContinuityDoc, ctx).then((s) => s?.proactivePreferencesRevision ?? 0).catch(() => 0);
      const [data, state] = await Promise.all([
        a.file === PROACTIVE_PREFERENCES_FILE && ctl.identityFiles
          ? ctl.identityFiles.read(PROACTIVE_PREFERENCES_FILE, { readRevisionFloor: readFloor })
          : ctl.readIdentityFiles(a.file as P.IdentityFile | undefined),
        api.snapshot(KuloStateDoc, ctx),
      ]);
      const cid = Number(api.conversationId), topicId = state?.conversationToTopic?.[String(cid)];
      const projectId = topicId ? state?.topics?.[topicId]?.projectId ?? undefined : undefined;
      const prefsFileMeta = "files" in data
        ? data.files.find((f) => f.file === PROACTIVE_PREFERENCES_FILE)
        : (data.file === PROACTIVE_PREFERENCES_FILE ? data : undefined);
      const prefsRev = prefsFileMeta?.version.preferencesRevision ?? 0;
      const turnInfo = prefsFileMeta ? await resolveLatestTurnUserEntry(cid, ctx) : undefined;
      if (prefsFileMeta && turnInfo && !turnInfo.automatic) {
        recordSingleUseTurnPrefsRead(cid, {
          userEntryId: Number(turnInfo.entry.id),
          directoryRevision: prefsFileMeta.version.directoryRevision,
          sha256: prefsFileMeta.version.sha256,
          preferencesRevision: prefsRev,
        });
      }
      // Backup summaries can contain text since forgotten, even when listing documents.
      const isPersonalDoc = !("files" in data) && (data.file === "relationship.md" || data.file === "proactive-preferences.md");
      const current = "files" in data
        ? {
            ...data,
            files: data.files.map((file) => ({
              ...file, lastBackup: null,
              ...(file.file === PROACTIVE_PREFERENCES_FILE
                ? { version: { ...file.version, preferencesRevision: file.version.preferencesRevision ?? 0 }, proactivePreferencesRevision: file.version.preferencesRevision ?? 0 }
                : {}),
            })),
          }
        : {
            ...data, lastBackup: null,
            ...(data.file === PROACTIVE_PREFERENCES_FILE
              ? { version: { ...data.version, preferencesRevision: prefsRev }, proactivePreferencesRevision: prefsRev }
              : {}),
            content: !isPersonalDoc ? data.content
              : ctl.getForgottenTerms ? relationshipForModel(data.content, await ctl.getForgottenTerms(projectId, "relationship")) : "",
          };
      const addTools = await resolveDeferredAddTools(api, ctx, ["kulo_identity_propose", "kulo_identity_write"]);
      return pretty(current, addTools.length ? { control: { addTools } } : undefined);
    },
    "safe",
  );

  const identityProposalTool = defMain(
    "kulo_identity_propose",
    "Propose a complete revised Identity Agreement as a reviewable diff without overwriting the active file; "
    + "ask the user to review and confirm in Identity & Memory. 关键词：修改身份协议 人设提案 自我介绍 语气性格",
    { content: reqStr(), summary: reqStr() },
    true, "Forbidden: only the Kulo Orchestrator may propose identity changes.",
    async (a) => H.jsonToolResult({ proposal: await ctl.proposeIdentity(a.content, a.summary), requiresUserConfirmation: true }),
  );

  const identityWriteTool = H.defineJsonTool({
    name: "kulo_identity_write", deferred: true,
    description:
      "Update or roll back 'proactive-preferences.md' ONLY during a live root user turn when the user explicitly sets "
      + "or unsubscribes durable proactive reminder preferences (quiet hours, muted topics, morning brief). "
      + "Never call on single-card dismiss or automatic wake/worker turns. 关键词：写入主动提醒偏好 免打扰偏好 退订话题 静默时段",
    parameters: toolObj({
      file: strEnum([PROACTIVE_PREFERENCES_FILE] as const, "Only 'proactive-preferences.md' is writable via this tool."),
      action: optEnum(["write", "rollback"] as const, { description: "'write' (default) or 'rollback'." }),
      content: optStr("Full updated markdown for action='write'."),
      backup_id: optStr("Backup ID for action='rollback'."),
      summary: reqStr("Short change summary (<= 500 chars)."),
      expected_directory_revision: num({ description: "Last read version.directoryRevision." }),
      expected_sha256: reqStr("Last read version.sha256, or 'missing' when file did not exist."),
      expected_preferences_revision: opt(int({ minimum: 0, description: "Monotonic proactivePreferencesRevision from last read." })),
      command_id: optStr("Optional idempotency key."),
    }),
    execute: async (a, api, ctx) => {
      const cid = Number(api.conversationId), cidKey = String(cid);
      const poppedLease = singleUseReadPrefsByConv.get(cid);
      singleUseReadPrefsByConv.delete(cid);
      if (a.file !== PROACTIVE_PREFERENCES_FILE) {
        return H.rawToolResult(H.toolErrorResult("kulo_identity_write 仅允许写入 proactive-preferences.md；身份约定请使用 kulo_identity_propose，协作关系请在设置中编辑。"));
      }
      const main = await isMainOrchestratorApi(api, ctx);
      if (
        !main.allowed || main.isSettings || !isActiveRootConversation(cid, main.state)
        || Boolean(main.state?.conversationToTicket?.[cidKey] || main.state?.conversationToSubagent?.[cidKey])
      ) {
        return H.rawToolResult(H.toolErrorResult("仅允许在 Kulo 主会话的真实用户发言回合更新主动提醒偏好。", { code: "schedule_authority_denied" }));
      }
      const act = a.action ?? "write";
      if (act === "write" && typeof a.content !== "string") return H.rawToolResult(H.toolErrorResult("action='write' 时必须提供 content。"));
      if (act === "rollback" && !a.backup_id?.trim()) return H.rawToolResult(H.toolErrorResult("action='rollback' 时必须提供 backup_id。"));
      const harness = typeof ctl.harness?.conversation === "function" ? ctl.harness : undefined;
      let userEntryId: number | undefined;
      if (harness) {
        const turnInfo = await resolveLatestTurnUserEntry(cid, ctx);
        if (!turnInfo || turnInfo.automatic) {
          return H.rawToolResult(H.toolErrorResult("自动唤醒、卡片动作或后台回执回合严禁写入主动提醒偏好。", { code: "schedule_authority_denied" }));
        }
        if (!hasExplicitProactivePreferenceIntent(extractUserEntryPlainText(turnInfo.entry).trim(), act)) {
          return H.rawToolResult(H.toolErrorResult("当前用户消息未包含明确的主动提醒或静默免打扰偏好设置意图，禁止永久改写偏好。", { code: "schedule_authority_denied" }));
        }
        userEntryId = Number(turnInfo.entry.id);
      }
      const parsedSha = a.expected_sha256 === "missing" || a.expected_sha256 === "null" ? null : a.expected_sha256;
        const expectedDirRev = a.expected_directory_revision as number;
      const matchedLeaseRev = poppedLease && userEntryId !== undefined && poppedLease.userEntryId === userEntryId
        && poppedLease.directoryRevision === expectedDirRev && poppedLease.sha256 === parsedSha
        ? poppedLease.preferencesRevision : undefined;
      const expectedPreferencesRevision = a.expected_preferences_revision ?? matchedLeaseRev;
      const expected: P.IdentityVersion = {
        directoryRevision: expectedDirRev, sha256: parsedSha,
        ...(expectedPreferencesRevision !== undefined ? { preferencesRevision: expectedPreferencesRevision } : {}),
      };
      const req = compact({
        action: act, expected, expectedPreferencesRevision, content: a.content, backupId: a.backup_id?.trim(),
        summary: a.summary, commandId: a.command_id?.trim() || undefined, conversationId: cid, userEntryId,
      });
      if (typeof ctl.writeProactivePreferences === "function") return ctl.writeProactivePreferences(req, { conversationId: cid }, ctx);
      if (!harness || !ctl.identityFiles) return H.rawToolResult(H.toolErrorResult("主动提醒偏好存储未初始化。"));
      return mutateProactivePreferencesWithRevision(harness, ctl.identityFiles, req, ctx);
    },
  });

  const relationshipUpdateTool = defMain(
    "kulo_relationship_update",
    "Legacy action. Cannot write relationship.md. Direct the user to edit and save Collaboration in Settings. "
    + "关键词：更新协作关系 记住偏好 相处习惯 称呼背景",
    {
      content: reqStr(), summary: reqStr(), expected_directory_revision: num(),
      expected_sha256: reqStr("Last read SHA-256, or 'missing'."),
    },
    true, "Forbidden: only the Kulo Orchestrator may access working relationship.",
    async () => H.jsonToolResult({
      saved: false, requiresUserConfirmation: true, message: "协作关系由用户在设置中编辑和保存。本次未写入。",
    }),
  );

  const expressionTool = defMain(
    "kulo_expression",
    "Update Kulo's live LED matrix avatar expression in the sidebar ('idle' | 'thinking' | 'working' | "
    + "'happy' | 'waiting' | 'error' | 'auto') with an optional short mood cue (<= 24 chars). "
    + "关键词：头像表情 猫咪表情 情绪心情 状态提示",
    {
      face: strEnum(["idle", "thinking", "working", "happy", "waiting", "error", "auto"] as const),
      cue: optStr("Short mood cue (<= 24 chars)."),
    },
    true, "Forbidden: Only Kulo Orchestrator may update avatar expression.",
    async (a, _api, ctx) => H.jsonToolResult({
      expression: (await ctl.setAgentExpression(a.face as P.AgentFace | "auto", a.cue, ctx)) ?? { face: "auto" },
    }),
  );

  const boardTool = H.defineJsonTool({
    name: "kulo_task_board", deferred: true,
    description:
      "Search, read, or update coordinator-verified Task Boards ('search' | 'read' | 'write'), or manage authorized "
      + "Work Continuity Goals, one-shot CheckBacks, unified Agenda, backstage review configuration, proactive why traces, Goal convergence waves, "
      + "restored backup goal reconfirmation, and confirmed relationship.md evolution ('agenda' | 'create_goal' | "
      + "'schedule_check_back' | 'control_check_back' | 'configure_backstage' | 'explain_proactive_why' | 'create_wave_plan' | "
      + "'advance_wave_step' | 'reconfirm_restored_goal' | 'reconfirm_restored_wake' | 'cancel_frozen_wake' | 'propose_relationship_evolution' | 'confirm_relationship_evolution'). "
      + "关键词：交接板 协作板 历史任务脉络 长期目标 单次复查 日程总览 幕后审议授权 提醒原因 多波次收敛 备份恢复确认 冻结唤醒清理 协作关系演进 goal check_back agenda wave why relationship backstage",
    parameters: toolObj({
      action: strEnum([
        "search", "read", "write", "agenda", "create_goal", "schedule_check_back", "control_check_back",
        "configure_backstage", "explain_proactive_why", "create_wave_plan", "advance_wave_step",
        "reconfirm_restored_goal", "reconfirm_restored_wake", "cancel_frozen_wake",
        "propose_relationship_evolution", "confirm_relationship_evolution",
      ] as const),
      query: optStr("Search query."), include_archived: optBool("Include archived boards."),
      board_id: optStr("TaskBoard ID."), command_id: optStr("Idempotency key for write."),
      board_title: optStr("Board or check-back title (<= 160 chars)."), goal: optStr("Mission goal / distillation (<= 500 chars)."),
      ticket_id: optStr("Linked Ticket ID."), kind: optEnum(BOARD_KINDS, { description: "Entry kind." }),
      note: optStr("Verified takeaway or monitoring signal (<= 320 chars)."), supersedes_seq: optNum("Superseded entry seq."),
      status: optEnum(["active", "archived"] as const, { description: "Board status." }),
      goal_id: optStr("Goal ID."),
      check_back_id: optStr("CheckBack ID for schedule_check_back or control_check_back."),
      topic_id: optStr("Optional authorized Topic ID."), project_id: optStr("Optional directory grant ID."),
      owner: optStr("Goal owner ID (default current caller)."), supervisors: optStrArr("Supervisor member IDs."),
      user_words: optStr("Original user words."), stop_condition: optStr("Explicit stop condition."),
      delivery_target: optStr("Delivery target (e.g. 'chat')."),
      due_at: optStr("CheckBack due ISO-8601 timestamp or Unix ms."), due_at_ms: optNum("CheckBack due Unix ms."),
      due_in_seconds: optNum("CheckBack relative delay in seconds."),
      check_back_action: optEnum(["pause", "resume", "cancel", "archive", "restore", "reschedule"] as const),
      expected_revision: optNum("Expected CheckBack revision for reschedule/control."),
      expected_generation: optNum("Expected CheckBack generation for reschedule/control."),
      include_completed: optBool("Include completed items in agenda."),
      subconscious_mode: optEnum(["shadow", "active"] as const, { description: "Subconscious runtime mode for configure_backstage." }),
      subscription_consent: optEnum(["granted", "declined"] as const, { description: "Backstage subscription consent for configure_backstage." }),
      backstage_role: optEnum(["kulo", "orchestrator"] as const, { description: "Target role for configure_backstage." }),
      candidate_key: optStr("Proactive why candidateKey."), delivery_key: optStr("Proactive deliveryKey."),
      publication_ref: optStr("Proactive publicationRef."),
      authorized_sources: optStrArr("Authorized sources for create_wave_plan."),
      waves_json: optStr("JSON array of wave definitions for create_wave_plan."),
      wave_id: optStr("Wave ID for advance_wave_step."), step_id: optStr("Step ID for advance_wave_step."),
      fallback_source: optStr("Authorized fallback source for advance_wave_step."),
      external_effect_key: optStr("External effect key for advance_wave_step."),
      expected_effect_kind: optStr("Expected external effect action kind (e.g. 'lark.append')."),
      expected_canonical_target: optStr("Expected external canonical target (e.g. 'lark:doc-1')."),
      expected_operation_digest: optStr("Expected external operation digest."),
      wake_key: optStr("Frozen wake key or targetKey for reconfirm_restored_wake / cancel_frozen_wake."),
      cancel_wake: optBool("Cancel frozen wake when calling reconfirm_restored_goal with wake_key."),
      evidence_ids: optStrArr("Persisted ledger/ticket evidence IDs for Hub verification in advance_wave_step."),
      asset_ids: optStrArr("Managed upload asset IDs for Hub verification in advance_wave_step."),
      facts_json: optStr("JSON array of confirmed facts for propose_relationship_evolution."),
      proposed_content: optStr("Optional full markdown for propose_relationship_evolution."),
      proposal_id: optStr("Proposal ID for confirm_relationship_evolution."),
      expected_payload_hash: optStr("Required expected payloadHash for confirm_relationship_evolution."), proposed_patch_hash: optStr("Alias of expected_payload_hash."),
      confirm_token: optStr("Required one-time confirmToken for confirm_relationship_evolution."),
    }),
    execute: async (a, api, ctx) => {
      const cid = Number(api.conversationId);
      if (
        a.action === "configure_backstage" || a.action === "explain_proactive_why" || a.action === "create_wave_plan"
        || a.action === "advance_wave_step" || a.action === "reconfirm_restored_goal"
        || a.action === "reconfirm_restored_wake" || a.action === "cancel_frozen_wake"
        || a.action === "propose_relationship_evolution" || a.action === "confirm_relationship_evolution"
      ) {
        if (!ctl.handleSuperagentTool) return H.rawToolResult(H.toolErrorResult("Superagent 收敛与溯源服务未初始化。"));
        const effPayloadHash = a.expected_payload_hash?.trim() || a.proposed_patch_hash?.trim();
        if (a.action === "confirm_relationship_evolution" && (!a.proposal_id?.trim() || !a.confirm_token?.trim() || !effPayloadHash)) {
          throw new KuloHttpError(403, "relationship_confirm_credentials_required", "confirm_relationship_evolution 必须提供非空 proposal_id、confirm_token 与 expected_payload_hash。");
        }
        const [turnInfo, stSnap] = await Promise.all([resolveLatestTurnUserEntry(cid, ctx), api.snapshot(KuloStateDoc, ctx)]);
        const callerTopicId = stSnap?.conversationToTopic?.[String(cid)];
        const parseJsonField = <T>(raw: string | undefined, label: string): T | undefined => {
          if (!raw?.trim()) return undefined;
          try { return JSON.parse(raw) as T; } catch { throw new Error(`${label} JSON 格式无效。`); }
        };
        const dueAt = parseDueTimestamp(a.due_at, a.due_at_ms, a.due_in_seconds, api.now());
        return ctl.handleSuperagentTool(compact({
          action: a.action, conversationId: cid, now: api.now(),
          automaticTurn: turnInfo ? turnInfo.automatic : undefined,
          userEntryId: turnInfo && !turnInfo.automatic ? Number(turnInfo.entry.id) : undefined,
          subconsciousMode: a.subconscious_mode, subscriptionConsent: a.subscription_consent, backstageRole: a.backstage_role,
          candidateKey: a.candidate_key?.trim() || undefined, deliveryKey: a.delivery_key?.trim() || undefined,
          publicationRef: a.publication_ref?.trim() || undefined, topicId: a.topic_id?.trim() || callerTopicId,
          projectId: a.project_id === "null" ? null : a.project_id?.trim() || undefined,
          goalId: a.goal_id?.trim() || undefined, ticketId: a.ticket_id?.trim() || undefined,
          wakeKey: a.wake_key?.trim() || undefined, cancel: a.cancel_wake,
          authorizedSources: a.authorized_sources,
          waves: parseJsonField<SuperagentToolInput["waves"]>(a.waves_json, "waves_json"),
          waveId: a.wave_id?.trim() || undefined, stepId: a.step_id?.trim() || undefined,
          fallbackSource: a.fallback_source?.trim() || undefined, externalEffectKey: a.external_effect_key?.trim() || undefined,
          expectedEffectKind: a.expected_effect_kind?.trim() || undefined,
          expectedCanonicalTarget: a.expected_canonical_target?.trim() || undefined,
          expectedOperationDigest: a.expected_operation_digest?.trim() || undefined,
          evidenceIds: a.evidence_ids, assetIds: a.asset_ids,
          resumeCheckBackDueAt: dueAt,
          facts: parseJsonField<SuperagentToolInput["facts"]>(a.facts_json, "facts_json"),
          proposedContent: a.proposed_content, summary: a.note?.trim() || a.goal?.trim() || undefined,
          proposalId: a.proposal_id?.trim() || undefined, expectedPayloadHash: effPayloadHash || undefined,
          confirmToken: a.confirm_token?.trim() || undefined,
        }), ctx);
      }
      if (a.action === "search" || a.action === "read" || a.action === "write") {
        const main = await isMainOrchestratorApi(api, ctx);
        if (!main.allowed || main.isSettings || !ctl.handleBoardTool) {
          return H.rawToolResult(H.toolErrorResult("Only the Kulo main chat Orchestrator may manage Task Boards."));
        }
        return H.rawToolResult(pretty(await ctl.handleBoardTool(compact({
          action: a.action, query: a.query, includeArchived: a.include_archived, boardId: a.board_id,
          commandId: a.command_id, boardTitle: a.board_title, goal: a.goal, ticketId: a.ticket_id,
          kind: a.kind, note: a.note, supersedesSeq: a.supersedes_seq, status: a.status,
        }), { conversationId: cid }, ctx)));
      }
      const harness = typeof ctl.harness?.commit === "function" ? ctl.harness : undefined;
      if (!harness) return H.rawToolResult(H.toolErrorResult("连续性目标与复查存储未启用。"));
      const onScheduleChanged = ctl.onCheckBackScheduleChanged ? (c: Context) => ctl.onCheckBackScheduleChanged!(c) : undefined;
      if (a.action === "agenda") {
        return {
          agenda: await queryAuthorizedAgenda(harness, {
            conversationId: cid, now: api.now(), includeCompleted: a.include_completed === true,
            projectId: a.project_id === "null" ? null : a.project_id?.trim() || undefined,
          }, ctx),
        };
      }
      if (a.action === "create_goal") {
        const distillation = (a.goal ?? a.board_title ?? "").trim();
        if (!distillation || !a.stop_condition?.trim()) {
          return H.rawToolResult(H.toolErrorResult("create_goal 必须提供 goal（目标摘要）与 stop_condition（停止条件）。"));
        }
        return {
          goal: await createAuthorizedGoal(harness, {
            id: a.goal_id?.trim() || undefined, ticketId: a.ticket_id?.trim() || undefined,
            conversationId: cid, topicId: a.topic_id?.trim() || undefined,
            projectId: a.project_id?.trim() || undefined, userWords: a.user_words,
            assistantDistillation: distillation, owner: a.owner?.trim() || undefined, supervisors: a.supervisors,
            stopCondition: a.stop_condition.trim(), deliveryTarget: (a.delivery_target ?? "chat").trim(),
            monitoringSignal: a.note?.trim() || undefined, now: api.now(), onCheckBackScheduleChanged: onScheduleChanged,
          }, ctx),
        };
      }
      const dueAt = parseDueTimestamp(a.due_at, a.due_at_ms, a.due_in_seconds, api.now());
      if (a.action === "schedule_check_back") {
        if (!a.goal_id?.trim() || dueAt === undefined || !a.stop_condition?.trim()) {
          return H.rawToolResult(H.toolErrorResult("schedule_check_back 必须提供 goal_id、有效的 due_at/due_at_ms/due_in_seconds 与 stop_condition。"));
        }
        const [contSnap, convSnap] = await Promise.all([harness.snapshot(WorkContinuityDoc, ctx), harness.snapshot(GoalConvergenceDoc, ctx)]);
        const gid = a.goal_id.trim();
        const targetGoal = contSnap?.goals[gid] as { backupFrozen?: boolean; reconfirmedByEntryId?: number } | undefined;
        const reconfirmed = Boolean(targetGoal?.reconfirmedByEntryId || convSnap?.reconfirmedGoalIds?.[gid] || convSnap?.plans[gid]?.reconfirmedByEntryId);
        if (targetGoal?.backupFrozen || convSnap?.plans[gid]?.backupFrozen || (convSnap?.unverifiedReplica && !reconfirmed)) {
          throw new KuloHttpError(409, "backup_restore_frozen", BACKUP_RESTORE_PAUSE_REASON);
        }
        return {
          checkBack: await scheduleAuthorizedCheckBack(harness, {
            id: a.check_back_id?.trim() || undefined, goalId: a.goal_id.trim(), ticketId: a.ticket_id?.trim() || undefined,
            conversationId: cid, topicId: a.topic_id?.trim() || undefined,
            title: (a.board_title ?? a.goal ?? "定时复查").trim(), dueAt,
            stopCondition: a.stop_condition.trim(), deliveryTarget: (a.delivery_target ?? "chat").trim(),
            now: api.now(), onCheckBackScheduleChanged: onScheduleChanged,
          }, ctx),
        };
      }
      if (!a.check_back_id?.trim() || !a.check_back_action) {
        return H.rawToolResult(H.toolErrorResult("control_check_back 必须提供 check_back_id 与 check_back_action。"));
      }
      if (a.check_back_action === "resume" || a.check_back_action === "reschedule") {
        const [contSnap, convSnap] = await Promise.all([harness.snapshot(WorkContinuityDoc, ctx), harness.snapshot(GoalConvergenceDoc, ctx)]);
        const cbRec = contSnap?.checkBacks[a.check_back_id.trim()] as { goalId?: string; pauseReason?: string; backupFrozen?: boolean } | undefined;
        const gid = cbRec?.goalId ?? "";
        const parentGoal = gid ? (contSnap?.goals[gid] as { backupFrozen?: boolean; reconfirmedByEntryId?: number } | undefined) : undefined;
        const reconfirmed = Boolean(parentGoal?.reconfirmedByEntryId || convSnap?.reconfirmedGoalIds?.[gid] || convSnap?.plans[gid]?.reconfirmedByEntryId);
        if (cbRec?.backupFrozen || cbRec?.pauseReason === BACKUP_RESTORE_PAUSE_REASON || parentGoal?.backupFrozen || convSnap?.plans[gid]?.backupFrozen
            || (convSnap?.unverifiedReplica && !reconfirmed)) {
          throw new KuloHttpError(409, "backup_restore_frozen", BACKUP_RESTORE_PAUSE_REASON);
        }
      }
      return {
        checkBack: await controlAuthorizedCheckBack(harness, {
          conversationId: cid, id: a.check_back_id.trim(), action: a.check_back_action,
          at: dueAt, now: api.now(),
          expectedRevision: a.expected_revision !== undefined ? Math.trunc(a.expected_revision) : undefined,
          expectedGeneration: a.expected_generation !== undefined ? Math.trunc(a.expected_generation) : undefined,
          onCheckBackScheduleChanged: onScheduleChanged,
        }, ctx),
      };
    },
  });

  const memoryForgetTools = ctl.forgetMemory ? [createMemoryForgetTool(ctl.forgetMemory.bind(ctl))] : [];

  return defineExtension({
    name: "kulo-orchestrator", sections,
    tools: [
      ...(ctl.showDeviceInvitation ? [deviceInviteTool] : []),
      dispatchTool, steerTool, stopTool, closeTool,
      ...(ctl.handleBoardTool || Object.prototype.hasOwnProperty.call(ctl, "harness") ? [boardTool] : []),
      statusTool, inspectTool,
      ...(ctl.respondExternalAgentPermission ? [externalPermissionTool] : []),
      ...(ctl.askUserForTicket ? [ticketAskUserTool] : []),
      ...(ctl.inspectStagedDiff ? [inspectStagedDiffTool] : []),
      ...(ctl.applyStagedChanges ? [applyStagedChangesTool] : []),
      identityReadTool, identityProposalTool, identityWriteTool, relationshipUpdateTool, expressionTool,
      createWebFetchTool({ getSearch, ...ctl.webFetchContext }),
      createWebSearchTool(getSearch), ...memoryForgetTools, ...builtinMemoryTools,
      ...(ctl.connections ? createConnectionTools(ctl.connections, "orchestrator") : []),
      ...(ctl.hostActions ? [createHostActionTool(ctl.hostActions, "orchestrator"), createHostActionDecideTool(ctl.hostActions)] : []),
    ],
  });
}
