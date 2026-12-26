import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import { isEffectiveExternalReadOnly, type ConnectionAccessUpdate, type ConnectionDescribeRequest, type ConnectionUseOperation, type TicketRecord } from "@kulo/protocol";
import type { KuloConnections } from "./connections.js";
import { getConnectionApplication } from "./connection-applications.js";
import { assignmentConnections, connectionPermitted, connectionSpeaker, currentConnectionRequest, editableInformation, liveTicketConnections, privateConnectionChat, privateConnectionExecutor, requireAllowedConnection } from "./connection-access.js";
import type { getTelegramStatus } from "./push-telegram-status.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import type { McpAppBridgeService } from "./mcp-app-bridge.js";
import type { McpExecuteResult } from "./mcp-connections.js";
import type { KuloProjects } from "./projects.js";
import { SettingsAssistantDoc, isActiveSettingsConversation, type SettingsAssistant } from "./settings-assistant.js";
import { KuloStateDoc, isOrchestratorConversation, isTicketUnfinished, resolveTicketExecutionScope } from "./state.js";
import { isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { executorGrantKey } from "./worker-model.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import type { ConnectionCaller } from "./tools-connections.js";

export interface HubConnectionsBridgeDeps {
  harness: Harness;
  connectionManager: KuloConnections;
  telegramStatus?: (privileged: boolean) => ReturnType<typeof getTelegramStatus>;
  mcpApps?: Pick<McpAppBridgeService, "recordToolResult" | "invalidateConnection">;
  envManager: Pick<EnvManager, "getEnvDescriptor">;
  projects: Pick<KuloProjects, "get">;
  settingsAssistant: Pick<SettingsAssistant, "describeConnection">;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "recordTicketOutwardAction">;
  steerTicket: (params: { ticketId: string; commandId: string; text: string }, context: Context) => Promise<unknown>;
}

function bad(msg: string): never { throw new Error(msg); }
function check(cond: unknown, msg: string): asserts cond { if (!cond) bad(msg); }
const ticketOrigin = (t: { originConversationId?: number } | undefined) => t?.originConversationId ?? Number(ROOT_CONVERSATION_ID);
async function attachTicketConns(tx: Pick<Tx, "doc">, mgr: KuloConnections, t: TicketRecord, ids: string[], revs: Record<string, number>) {
  // Only an explicit grant can amend the snapshot, and only if the previous
  // scope still matches. Never re-sign a revoked grant or a different worker.
  const state = await tx.doc(KuloStateDoc);
  check(t.delegation && await isWorkerRelayOriginCurrent(tx, t), "任务或负责人授权已改变。");
  check(privateConnectionChat(state, ticketOrigin(t)), "来源会话不能分配连接。");
  assignmentConnections(mgr, ids, t.memberExecution, revs);
  t.connectionIds = [...new Set([...(t.connectionIds ?? []), ...ids])];
  t.connectionRevisions = { ...(t.connectionRevisions ?? {}), ...revs };
  if (t.delegation) t.delegation.executor.bindingKey = executorGrantKey(t);
}

export class HubConnectionsBridge {
  readonly #deps: HubConnectionsBridgeDeps;
  constructor(deps: HubConnectionsBridgeDeps) { this.#deps = deps; }

  hasTicketConnections(t: Readonly<TicketRecord>) {
    return liveTicketConnections(this.#deps.connectionManager, t).length > 0;
  }

  async assertCaller(caller: ConnectionCaller, context: Context) {
    check(!this.#deps.runtimeGates.isClosed(), "Kulo 正在关闭，连接授权已停止。");
    const state = await this.#deps.harness.snapshot(KuloStateDoc, context);
    if (caller.kind === "orchestrator") {
      if (isOrchestratorConversation(caller.conversationId as ConversationId, state)) {
        const speaker = connectionSpeaker(state, caller.conversationId);
        check(speaker, "当前发言成员或会话已失效。");
        return { state, speaker, privileged: privateConnectionChat(state, caller.conversationId), scope: undefined, isSettings: false };
      }
      if (isActiveSettingsConversation(caller.conversationId, await this.#deps.harness.snapshot(SettingsAssistantDoc, context))) {
        return { state, speaker: undefined, privileged: false, scope: undefined, isSettings: true };
      }
      bad("只有主模型可以管理连接权限。");
    }
    const scope = resolveTicketExecutionScope(state, caller.conversationId as ConversationId);
    check(
      scope && scope.ticket.id === caller.ticketId && scope.ticket.runEpoch === caller.runEpoch
      && scope.isSubagent === caller.isSubagent && !scope.ticket.memberExecution?.previewOnly
      && scope.ticket.status === "running" && !scope.ticket.waiting && !scope.ticket.cleanupPending
      && (scope.subagent ? scope.subagent.state === "running" : scope.ticket.workerConversationId === caller.conversationId),
      "任务的连接使用资格已失效。",
    );
    check(this.#deps.envManager.getEnvDescriptor(scope.ticket.envId)?.online, "任务执行设备已离线。");
    if (scope.ticket.projectId) {
      check((await this.#deps.projects.get(scope.ticket.projectId, context)).grantRevision === scope.ticket.grantRevision, "目录授权已变化。");
    }
    const t = scope.ticket;
    check(t.delegation && await this.#deps.harness.commit(tx => isWorkerRelayOriginCurrent(tx, t), context), "任务或负责人授权已改变。");
    const privileged = !scope.isSubagent && !t.parentTicketId && privateConnectionExecutor(t.memberExecution) && privateConnectionChat(state, ticketOrigin(t));
    return { state, scope, speaker: t.memberExecution?.memberId, privileged, isSettings: false };
  }

  async #assertMain(caller: ConnectionCaller, context: Context, msg: string, allowSettings = false) {
    check(caller.kind === "orchestrator", msg);
    const result = await this.assertCaller(caller, context);
    check(result.privileged || (allowSettings && result.isSettings), msg);
    return result;
  }

  async list(caller: ConnectionCaller, context: Context) {
    const { state, scope, privileged, isSettings } = await this.assertCaller(caller, context);
    const mgr = this.#deps.connectionManager, ticket = scope?.ticket;
    const visible = mgr.listConnectionRecords().filter(e => (isSettings ? editableInformation(e) : connectionPermitted(e, privileged, !!ticket && !scope?.isSubagent)) &&
      (!ticket || (ticket.connectionIds?.includes(e.id) && ticket.connectionRevisions?.[e.id] === e.revision)));
    const connections = visible.map(({ mcpTools = [], mcpArgs, mcpCwd, error, ...e }) => {
      if (e.kind !== "mcp") return e;
      return { ...e, toolCount: mcpTools.length, sampleTools: mcpTools.slice(0, 12).map(t => ({ name: t.name, readOnly: t.readOnly })) };
    });
    const applications = visible.flatMap(e => e.kind === "app" && e.appId ? [{ ...getConnectionApplication(e.appId),
      status: e.status === "verified" ? "connected" as const : "needs_attention" as const, connectionId: e.id }] : []);
    const requests = !ticket && privileged ? mgr.listConnectionRequests().filter(r => {
      const t = state?.tickets[r.ticketId];
      return t && ticketOrigin(t) === caller.conversationId && currentConnectionRequest(t, r) && isTicketUnfinished(t)
        && r.status === "pending" && visible.some(e => e.id === r.connectionId && connectionPermitted(e, privateConnectionExecutor(t.memberExecution), true));
    }) : [];
    return { connections, applications, requests, grantedConnectionIds: ticket ? visible.map(e => e.id) : [],
      channels: ticket || isSettings ? [] : this.#deps.telegramStatus?.(privileged) ?? [] };
  }

  async describe(caller: ConnectionCaller, input: ConnectionDescribeRequest, context: Context) {
    const verified = await this.#assertMain(caller, context, "只有主模型可以整理连接卡片。", true);
    context.abortSignal?.throwIfAborted();
    if (!verified.isSettings) return this.#deps.connectionManager.describe(input);
    const record = this.#deps.connectionManager.getConnectionRecord(input.id);
    check(editableInformation(record) && (!input.category || input.category === "information"), "设置助手只能整理普通资料。");
    return this.#deps.settingsAssistant.describeConnection(input);
  }

  // The storage layer invalidates grants and pending requests atomically.
  // Release parked runs even when a request raced the edit, without exposing
  // its old connection ID or granting access to a replacement account.
  async #resumeRevoked(id: string) {
    const revoked = this.#deps.connectionManager.listConnectionRequests().filter(r => r.connectionId === id && r.status === "revoked");
    if (!revoked.length) return;
    const state = await this.#deps.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    for (const r of revoked) {
      if (state?.tickets[r.ticketId]?.waiting?.waitToken === r.id) await this.resumeConnectionDecision(r.id, false, BACKGROUND_CONTEXT);
    }
  }

  async updateAccess(id: string, patch: ConnectionAccessUpdate) {
    const result = await this.#deps.connectionManager.updateAccess(id, patch);
    if (result.revision !== patch.expectedRevision) {
      this.#deps.mcpApps?.invalidateConnection(id);
      await this.#resumeRevoked(id);
    }
    return result;
  }

  async removeConnection(id: string, expectedRevision?: number): Promise<void> {
    await this.#deps.connectionManager.remove(id, expectedRevision);
    this.#deps.mcpApps?.invalidateConnection(id);
    // Keep the immutable grant snapshot as evidence of the original scope.
    // The connection no longer resolves, and no new revision is authorized.
    await this.#resumeRevoked(id);
  }

  #finalizeUse(raw: McpExecuteResult) {
    const { mcpAppCapture, ...clean } = raw;
    return mcpAppCapture && this.#deps.mcpApps ? { ...clean, mcpApp: this.#deps.mcpApps.recordToolResult(mcpAppCapture) } : clean;
  }

  async use(caller: ConnectionCaller, input: { connectionId: string; operation: ConnectionUseOperation }, context: Context) {
    const initial = await this.assertCaller(caller, context), mgr = this.#deps.connectionManager;
    const { scope, speaker, privileged, isSettings } = initial;
    check(!isSettings, "设置助手不能读取连接数据。");
    const ticket = scope?.ticket, id = input.connectionId;
    const conn = requireAllowedConnection(mgr, id, privileged, !!ticket && !scope?.isSubagent);
    if (ticket) {
      check(ticket.connectionIds?.includes(id), "尚未获得这个连接的任务授权。");
      check(ticket.connectionRevisions?.[id] === conn.revision, "任务连接授权已变更。");
    }
    const assertActive = async () => {
      const cur = await this.assertCaller(caller, context);
      const live = requireAllowedConnection(mgr, id, cur.privileged, !!cur.scope && !cur.scope.isSubagent);
      check(cur.speaker === speaker && !cur.isSettings && live.revision === conn.revision && (!cur.scope ||
        cur.scope.ticket.connectionIds?.includes(id) && cur.scope.ticket.connectionRevisions?.[id] === conn.revision), "连接授权已失效。");
    };
    context.abortSignal?.throwIfAborted();
    const subject = ticket?.id ?? `conversation:${caller.conversationId}:${speaker}`, epoch = ticket?.runEpoch ?? 0;
    mgr.grant(subject, epoch, [id], { [id]: conn.revision });
    const result = await mgr.use(subject, epoch, id, input.operation, {
      readOnly: !!scope && (scope.readOnly || isEffectiveExternalReadOnly(ticket)), signal: context.abortSignal, assertActive,
      onOutwardAction: ticket ? (label) => this.#deps.runtimeGates.recordTicketOutwardAction(ticket.id, ticket.runEpoch, "connection", label) : undefined,
    });
    await assertActive();
    return this.#finalizeUse(result as McpExecuteResult);
  }

  async request(caller: ConnectionCaller, input: { connectionId: string; reason: string; requestId: string }, context: Context) {
    check(caller.kind === "worker" && !caller.isSubagent, "连接权限申请只能由顶层 Worker 发起。");
    const { scope, state, privileged } = await this.assertCaller(caller, context), mgr = this.#deps.connectionManager;
    check(scope && !scope.isSubagent && privateConnectionChat(state, ticketOrigin(scope.ticket)), "只有主对话可以分配连接。");
    const conn = requireAllowedConnection(mgr, input.connectionId, privileged, true);
    if (conn && scope!.ticket.connectionIds?.includes(input.connectionId) && scope!.ticket.connectionRevisions?.[input.connectionId] === conn.revision) {
      return { status: "approved", connectionId: input.connectionId };
    }
    const req = mgr.requestAccess({
      ticketId: caller.ticketId, conversationId: caller.conversationId, runEpoch: caller.runEpoch,
      connectionId: input.connectionId, reason: mgr.redact(input.reason), requestId: `${caller.ticketId}:${caller.runEpoch}:${input.requestId}`,
    });
    if (req.status !== "pending") return req;
    await this.#deps.harness.commit(async (tx) => {
      const live = await tx.doc(KuloStateDoc), ticket = live.tickets[caller.ticketId];
      check(ticket && ticket.runEpoch === caller.runEpoch && ticket.status === "running" &&
        await isWorkerRelayOriginCurrent(tx, scope.ticket) && privateConnectionChat(live, ticketOrigin(ticket)), "任务已停止。");
      assignmentConnections(mgr, [conn.id], ticket.memberExecution, { [conn.id]: conn.revision });
      check(!ticket.waiting || ticket.waiting.waitToken === req.id, "任务已有待处理事项。");
      const now = Date.now();
      ticket.waiting = { reason: "connection", since: now, detail: "等待主模型分配连接权限", waitToken: req.id };
      ticket.latestReport = { state: "progress", summary: "正在向主模型申请连接权限。", at: now };
      ticket.updatedAt = now;
    }, context);
    return req;
  }

  async resumeConnectionDecision(requestId: string, approved: boolean, context: Context) {
    const mgr = this.#deps.connectionManager, req = mgr.getRequest(requestId);
    check(req, "连接权限申请不存在。");
    const ticket = (await this.#deps.harness.snapshot(KuloStateDoc, context))?.tickets[req.ticketId];
    if (!ticket || !isTicketUnfinished(ticket) || ticket.waiting?.reason !== "connection" || ticket.waiting.waitToken !== req.id) return;
    const decision = await this.#deps.harness.commit(async (tx) => {
      const live = await tx.doc(KuloStateDoc), cur = live.tickets[req.ticketId];
      if (!cur || !isTicketUnfinished(cur) || cur.waiting?.waitToken !== req.id) return;
      const conn = mgr.getConnectionRecord(req.connectionId);
      const ok = approved && mgr.getRequest(req.id)?.status === "approved" && currentConnectionRequest(cur, req) &&
        conn && connectionPermitted(conn, privateConnectionExecutor(cur.memberExecution), true) && privateConnectionChat(live, ticketOrigin(cur));
      if (ok && conn) {
        await attachTicketConns(tx, mgr, cur, [req.connectionId], { [req.connectionId]: conn.revision });
        if (cur.workerConversationId) await injectEventToolsInTx(tx, cur.workerConversationId, ["kulo_connections", "kulo_connection_use"]);
      }
      return !!ok;
    }, context);
    if (decision === undefined) return;
    return this.#deps.steerTicket({
      ticketId: ticket.id, commandId: `connection-decision:${req.id}:${decision ? "approved" : "rejected"}`,
      text: decision
        ? `Connection access approved for ${req.connectionId}. Continue via kulo_connection_use; credentials remain handled by the execution layer.`
        : `Connection access denied. Continue within existing permissions or report what cannot be completed.`,
    }, context);
  }

  async decide(caller: ConnectionCaller, input: { requestId: string; decision: "approve" | "reject" }, context: Context) {
    const { state } = await this.#assertMain(caller, context, "只有主模型可以处理权限申请。"), mgr = this.#deps.connectionManager;
    const req = mgr.getRequest(input.requestId), ticket = req ? state?.tickets[req.ticketId] : undefined;
    check(req && ticket && ticketOrigin(ticket) === caller.conversationId && isTicketUnfinished(ticket), "这个权限申请不属于当前会话或任务已结束。");
    if (ticket.waiting?.waitToken !== req.id || ticket.waiting.reason !== "connection") {
      if (req.status !== "pending") return req;
      bad("权限申请已失效。");
    }
    check(currentConnectionRequest(ticket, req), "权限申请已失效。");
    if (input.decision === "approve") {
      check(ticket.delegation && await this.#deps.harness.commit(tx => isWorkerRelayOriginCurrent(tx, ticket), context), "授权已变更。");
      assignmentConnections(mgr, [req.connectionId], ticket.memberExecution);
    }
    const result = mgr.decide(req.id, input.decision === "approve");
    await this.resumeConnectionDecision(req.id, result.status === "approved", context);
    return result;
  }

  async grant(caller: ConnectionCaller, input: { ticketId: string; connectionIds: string[] }, context: Context) {
    const { state } = await this.#assertMain(caller, context, "只有主模型可以分配权限。"), mgr = this.#deps.connectionManager;
    const ticket = state?.tickets[input.ticketId];
    check(ticket && isTicketUnfinished(ticket) && ticketOrigin(ticket) === caller.conversationId, "任务不属于当前会话或已经结束。");
    const revisions = assignmentConnections(mgr, input.connectionIds, ticket.memberExecution);
    await this.#deps.harness.commit(async (tx) => {
      const cur = (await tx.doc(KuloStateDoc)).tickets[ticket.id];
      check(cur && cur.runEpoch === ticket.runEpoch && isTicketUnfinished(cur), "任务已结束。");
      await attachTicketConns(tx, mgr, cur, input.connectionIds, revisions);
      mgr.grant(ticket.id, ticket.runEpoch, input.connectionIds, revisions);
    }, context);
    const req = ticket.waiting?.reason === "connection" && ticket.waiting.waitToken ? mgr.getRequest(ticket.waiting.waitToken) : undefined;
    if (req?.status === "pending" && input.connectionIds.includes(req.connectionId)) return this.decide(caller, { requestId: req.id, decision: "approve" }, context);
    return { ticketId: ticket.id, connectionIds: [...new Set([...(ticket.connectionIds ?? []), ...input.connectionIds])] };
  }
}
