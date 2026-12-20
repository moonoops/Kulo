import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import type { ConnectionDescribeRequest, ConnectionUseOperation, TicketRecord } from "@kulo/protocol";
import type { KuloConnections } from "./connections.js";
import { KuloHttpError } from "./core/errors.js";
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
async function attachTicketConns(tx: Pick<Tx, "doc">, t: TicketRecord, ids: string[], revs: Record<string, number>) {
  // Only an explicit grant can amend the snapshot, and only if the previous
  // scope still matches. Never re-sign a revoked grant or a different worker.
  if (t.delegation) check(await isWorkerRelayOriginCurrent(tx, t), "任务或负责人授权已改变。");
  t.connectionIds = [...new Set([...(t.connectionIds ?? []), ...ids])];
  t.connectionRevisions = { ...(t.connectionRevisions ?? {}), ...revs };
  if (t.delegation) t.delegation.executor.bindingKey = executorGrantKey(t);
}

export class HubConnectionsBridge {
  readonly #deps: HubConnectionsBridgeDeps;
  constructor(deps: HubConnectionsBridgeDeps) { this.#deps = deps; }

  async assertCaller(caller: ConnectionCaller, context: Context) {
    check(!this.#deps.runtimeGates.isClosed(), "Kulo 正在关闭，连接授权已停止。");
    const state = await this.#deps.harness.snapshot(KuloStateDoc, context);
    if (caller.kind === "orchestrator") {
      if (isOrchestratorConversation(caller.conversationId as ConversationId, state)) {
        const topicId = state?.conversationToTopic?.[String(caller.conversationId)];
        check(!(topicId && state?.topics?.[topicId]?.deletedAt), "会话已删除。");
        return { state, scope: undefined, isSettings: false };
      }
      if (isActiveSettingsConversation(caller.conversationId, await this.#deps.harness.snapshot(SettingsAssistantDoc, context))) {
        return { state, scope: undefined, isSettings: true };
      }
      bad("只有主模型可以管理连接权限。");
    }
    const scope = resolveTicketExecutionScope(state, caller.conversationId as ConversationId);
    check(
      scope && scope.ticket.id === caller.ticketId && scope.ticket.runEpoch === caller.runEpoch
      && scope.ticket.status === "running" && (!scope.subagent || scope.subagent.state === "running"),
      "任务的连接使用资格已失效。",
    );
    check(this.#deps.envManager.getEnvDescriptor(scope.ticket.envId)?.online, "任务执行设备已离线。");
    if (scope.ticket.projectId) {
      check((await this.#deps.projects.get(scope.ticket.projectId, context)).grantRevision === scope.ticket.grantRevision, "项目授权已变化。");
    }
    return { state, scope, isSettings: false };
  }

  #assertMain(caller: ConnectionCaller, context: Context, msg: string) {
    check(caller.kind === "orchestrator", msg);
    return this.assertCaller(caller, context);
  }

  async list(caller: ConnectionCaller, context: Context) {
    const { state, scope } = await this.assertCaller(caller, context);
    const snap = await this.#deps.connectionManager.snapshot();
    const connections = snap.connections.map((e) => {
      if (e.kind !== "mcp") return e;
      const { mcpTools = [], ...rest } = e;
      return { ...rest, toolCount: mcpTools.length, sampleTools: mcpTools.slice(0, 12).map((t) => ({ name: t.name, readOnly: t.readOnly })) };
    });
    return {
      connections, applications: snap.applications, grantedConnectionIds: scope?.ticket.connectionIds ?? [], vault: snap.vault,
      requests: snap.requests.filter((r) => caller.kind === "worker" ? r.ticketId === caller.ticketId : ticketOrigin(state?.tickets[r.ticketId]) === caller.conversationId),
    };
  }

  async describe(caller: ConnectionCaller, input: ConnectionDescribeRequest, context: Context) {
    const verified = await this.#assertMain(caller, context, "只有主模型可以整理连接卡片。");
    context.abortSignal?.throwIfAborted();
    return verified.isSettings ? this.#deps.settingsAssistant.describeConnection(input) : this.#deps.connectionManager.describe(input);
  }

  async removeConnection(id: string): Promise<void> {
    this.#deps.mcpApps?.invalidateConnection(id);
    const pending = (await this.#deps.connectionManager.snapshot()).requests.filter((r) => r.connectionId === id && r.status === "pending");
    await this.#deps.connectionManager.remove(id);
    await this.#deps.harness.commit(async (tx) => {
      for (const t of Object.values((await tx.doc(KuloStateDoc)).tickets)) {
        if (!t.connectionIds?.includes(id)) continue;
        t.connectionIds = t.connectionIds.filter((v) => v !== id);
        delete t.connectionRevisions?.[id];
      }
    }, BACKGROUND_CONTEXT);
    for (const r of pending) await this.resumeConnectionDecision(r.id, false, BACKGROUND_CONTEXT);
  }

  #finalizeUse(raw: McpExecuteResult) {
    const { mcpAppCapture, ...clean } = raw;
    return mcpAppCapture && this.#deps.mcpApps ? { ...clean, mcpApp: this.#deps.mcpApps.recordToolResult(mcpAppCapture) } : clean;
  }

  async use(caller: ConnectionCaller, input: { connectionId: string; operation: ConnectionUseOperation }, context: Context) {
    const { scope } = await this.assertCaller(caller, context), mgr = this.#deps.connectionManager;
    context.abortSignal?.throwIfAborted();
    if (caller.kind === "orchestrator") {
      const id = `conversation:${caller.conversationId}`;
      mgr.grant(id, 0, [input.connectionId]);
      return this.#finalizeUse(await mgr.use(id, 0, input.connectionId, input.operation, { signal: context.abortSignal }) as McpExecuteResult);
    }
    check(scope!.ticket.connectionIds?.includes(input.connectionId), "尚未获得这个连接的使用权限，请向主模型申请。");
    const conn = mgr.getConnectionRecord(input.connectionId);
    if (!conn) throw Object.assign(new KuloHttpError(404, "connection_not_found", "此连接已取消或不存在。"), { connectionId: input.connectionId });
    check(scope!.ticket.connectionRevisions?.[input.connectionId] === conn.revision, "连接已修改，请重新向主模型申请授权。");
    await this.assertCaller(caller, context);
    if (!mgr.hasGrant(caller.ticketId, caller.runEpoch, input.connectionId)) {
      mgr.grant(caller.ticketId, caller.runEpoch, [input.connectionId], scope!.ticket.connectionRevisions);
    }
    const result = await mgr.use(caller.ticketId, caller.runEpoch, input.connectionId, input.operation, {
      readOnly: scope!.readOnly, signal: context.abortSignal,
      assertActive: async () => { await this.assertCaller(caller, context); },
      onOutwardAction: (label) => this.#deps.runtimeGates.recordTicketOutwardAction(caller.ticketId, caller.runEpoch, "connection", label),
    });
    await this.assertCaller(caller, context);
    return this.#finalizeUse(result as McpExecuteResult);
  }

  async request(caller: ConnectionCaller, input: { connectionId: string; reason: string; requestId: string }, context: Context) {
    check(caller.kind === "worker" && !caller.isSubagent, "连接权限申请只能由顶层 Worker 发起。");
    const { scope } = await this.assertCaller(caller, context), mgr = this.#deps.connectionManager;
    const conn = mgr.getConnectionRecord(input.connectionId);
    if (conn && scope!.ticket.connectionIds?.includes(input.connectionId) && scope!.ticket.connectionRevisions?.[input.connectionId] === conn.revision) {
      return { status: "approved", connectionId: input.connectionId };
    }
    const req = mgr.requestAccess({
      ticketId: caller.ticketId, conversationId: caller.conversationId, runEpoch: caller.runEpoch,
      connectionId: input.connectionId, reason: mgr.redact(input.reason), requestId: `${caller.ticketId}:${caller.runEpoch}:${input.requestId}`,
    });
    if (req.status !== "pending") return req;
    await this.#deps.harness.commit(async (tx) => {
      const ticket = (await tx.doc(KuloStateDoc)).tickets[caller.ticketId];
      check(ticket && ticket.runEpoch === caller.runEpoch && ticket.status === "running", "任务已停止。");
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
    await this.#deps.harness.commit(async (tx) => {
      const cur = (await tx.doc(KuloStateDoc)).tickets[req.ticketId];
      if (!cur || !isTicketUnfinished(cur) || cur.waiting?.waitToken !== req.id) return;
      if (approved) {
        const conn = mgr.getConnectionRecord(req.connectionId);
        check(conn, "连接已取消。");
        await attachTicketConns(tx, cur, [req.connectionId], { [req.connectionId]: conn.revision });
      }
      if (cur.workerConversationId) await injectEventToolsInTx(tx, cur.workerConversationId, ["kulo_connections", "kulo_connection_use"]);
    }, context);
    return this.#deps.steerTicket({
      ticketId: ticket.id, commandId: `connection-decision:${req.id}:${approved ? "approved" : "rejected"}`,
      text: approved
        ? `Connection access approved for ${req.connectionId}. Continue via kulo_connection_use; credentials remain handled by the execution layer.`
        : `Connection access denied for ${req.connectionId}. Continue within existing permissions or report what cannot be completed.`,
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
    const result = mgr.decide(req.id, input.decision === "approve");
    await this.resumeConnectionDecision(req.id, result.status === "approved", context);
    return result;
  }

  async grant(caller: ConnectionCaller, input: { ticketId: string; connectionIds: string[] }, context: Context) {
    const { state } = await this.#assertMain(caller, context, "只有主模型可以分配权限。"), mgr = this.#deps.connectionManager;
    const ticket = state?.tickets[input.ticketId];
    check(ticket && isTicketUnfinished(ticket) && ticketOrigin(ticket) === caller.conversationId, "任务不属于当前会话或已经结束。");
    const revisions = Object.fromEntries(input.connectionIds.flatMap((id) => { const r = mgr.getConnectionRecord(id); return r ? [[id, r.revision]] : []; }));
    await this.#deps.harness.commit(async (tx) => {
      const cur = (await tx.doc(KuloStateDoc)).tickets[ticket.id];
      check(cur && cur.runEpoch === ticket.runEpoch && isTicketUnfinished(cur), "任务已结束。");
      await attachTicketConns(tx, cur, input.connectionIds, revisions);
      mgr.grant(ticket.id, ticket.runEpoch, input.connectionIds, revisions);
    }, context);
    const req = ticket.waiting?.reason === "connection" && ticket.waiting.waitToken ? mgr.getRequest(ticket.waiting.waitToken) : undefined;
    if (req?.status === "pending" && input.connectionIds.includes(req.connectionId)) return this.decide(caller, { requestId: req.id, decision: "approve" }, context);
    return { ticketId: ticket.id, connectionIds: [...new Set([...(ticket.connectionIds ?? []), ...input.connectionIds])] };
  }
}
