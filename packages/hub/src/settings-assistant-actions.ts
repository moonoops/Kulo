import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { PreparedDeviceRoleChange } from "@kulo/env";
import * as P from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import { isNonPublicUrl } from "./net-policy.js";
import { clonePlain as cp } from "./provider-connections.js";
import { assignNestedField, readNestedField, saveSettingsConversation, type SettingsAssistantHost } from "./settings-client-context.js";
import {
  parseSettingsTopicConversationId, SettingsAssistantDoc, type DeviceAssistantOperation,
  type SettingsAssistantState, type StoredSettingsAction as StoredAction,
  type WorkspaceOperation, type WorkspaceUndoOperation, type WorkspaceUndoSupport,
} from "./settings-doc.js";
import { applySettingsBlockUpdate, KuloSettingsDoc, type KuloDurableSettings } from "./settings.js";
import { KuloStateDoc } from "./state.js";
import type { HubDeviceController } from "./tools-devices.js";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const OTHER_BROWSER = "此操作属于另一台浏览器。";

export interface SettingsActionCtrl {
  host: SettingsAssistantHost; emit: () => Promise<void>; isClosed: () => boolean;
  mutateAction: (id: string, fn: (item: StoredAction) => void) => Promise<void>;
  hasClient: (cid: string) => boolean; hasUnsavedChanges: (cid: string) => boolean;
  assertWritable: (block: P.SettingsBlockName, cid?: string) => void;
}

function resetState(s: SettingsAssistantState, nextId: number | null) {
  s.conversationId = nextId;
  s.actions = [];
  s.turnContext = null;
  s.observedRevisions = {};
  delete s.observedWorkspace;
}

export function parseSettingsTopicIdStrict(value: unknown, nullable = true): number | null {
  if (value === null && nullable) return null;
  const id = typeof value === "string" ? parseSettingsTopicConversationId(value) : null;
  if (id === null) throw new Error("无效的设置对话标识。");
  return id;
}

export function assertExpectedSettingsTopic(state: Readonly<SettingsAssistantState> | undefined, expected: string | null) {
  parseSettingsTopicIdStrict(expected);
  const current = state?.conversationId == null ? null : `settings-${state.conversationId}`;
  if (current !== expected) throw new Error("设置对话已更新，请重试当前操作。");
}

function leaveActive(s: SettingsAssistantState) {
  if (s.conversationId === null) return;
  const stored = s.conversations![String(s.conversationId)]!;
  for (const a of s.actions) {
    if (a.view.kind !== "settings" && a.view.status === "pending") {
      a.view.status = "failed"; a.view.canUndo = false; a.view.error = "已切换设置对话，请重新发起操作。";
    }
  }
  s.conversations![String(s.conversationId)] = saveSettingsConversation(s, stored.view);
}

export function buildRemoveConnectionAction(doc: KuloDurableSettings, providerId: string, commandId: string): StoredAction {
  const p = doc.model.customProviders?.find((e) => e.id === providerId);
  if (!p) throw new Error("只能移除已添加的自定义连接；订阅与凭证请在原设置页管理。");
  const clearingDef = doc.model.defaultProvider === providerId;
  const before: Record<string, unknown> = { customProviders: cp(doc.model.customProviders), ...(clearingDef ? { defaultProvider: doc.model.defaultProvider, defaultModel: doc.model.defaultModel } : {}) };
  const after: Record<string, unknown> = { customProviders: doc.model.customProviders!.filter((e) => e.id !== providerId), ...(clearingDef ? { defaultProvider: "", defaultModel: "" } : {}) };
  return {
    view: {
      id: commandId, kind: "settings", title: `移除 ${p.name}`, status: "pending", requiresConfirmation: true, canUndo: false,
      changes: [`移除连接 ${p.name} 及其保存的认证`, ...(clearingDef ? ["同时清除默认模型选择"] : [])],
    },
    block: "model", before, after, revision: doc.revisions.model, removedProviderId: providerId,
  };
}

export function assertNavigateIntentMatches(module: P.SettingsAssistantAction["module"], intent: P.SettingsAssistantAction["intent"]) {
  if (!intent) return;
  const exp = intent === "add-connection" || intent === "add-ssh-credential" ? "connections"
    : intent === "add-api" || intent === "add-oauth" ? "models"
    : intent === "add-device" || intent === "join-device" ? "machines" : "identity";
  if (module !== exp) throw new Error("该操作与目标设置页不匹配。");
}

export function buildClientActionView(
  kind: "appearance" | "navigate", values: Pick<P.SettingsAssistantAction, "appearance" | "module" | "intent">,
  commandId: string, clientId: string, fromMainChat: boolean, previousAppearance: P.SettingsAssistantAction["appearance"],
): P.SettingsAssistantAction {
  const appLabel = values.appearance === "dark" ? "深色" : values.appearance === "light" ? "浅色" : "跟随系统";
  return compact({
    id: commandId, kind, title: kind === "appearance" ? `切换为${appLabel}` : "打开设置",
    changes: [], status: "pending" as const, requiresConfirmation: false, canUndo: false, clientId,
    fromMainChat: fromMainChat && kind === "navigate" ? true : undefined,
    appearance: kind === "appearance" ? values.appearance : undefined,
    previousAppearance: kind === "appearance" ? previousAppearance : undefined,
    module: kind === "navigate" ? values.module : undefined,
    intent: kind === "navigate" ? values.intent : undefined,
  });
}

export async function readSettingsSection(
  selected: string, host: SettingsAssistantHost,
  ctx: { fromMainChat: boolean; clientId?: string; appearanceTarget: () => Promise<P.SettingsAssistantContext | undefined>; requireCapability: () => Promise<unknown> },
) {
  const s = host.settings();
  const machines = () => { const c = host.deviceController?.(); return c ? { ...c.view(ctx.clientId), machines: host.envs() } : { machines: host.envs() }; };
  switch (selected) {
    case "current":
      return {
        models: { settings: s.blocks.model, providers: await host.providers() },
        workers: { executor: s.blocks.executor, roles: s.blocks.roles },
        identity: { presentation: s.blocks.presentation, memory: s.blocks.memory, identity: s.blocks.identity },
        machines: machines(),
      };
    case "models": return { settings: s.blocks.model, providers: await host.providers() };
    case "workers": return { executor: s.blocks.executor, roles: s.blocks.roles };
    case "identity":
      return {
        presentation: s.blocks.presentation, memory: s.blocks.memory, identity: s.blocks.identity,
        note: "身份文件修改必须在身份编辑器确认；本机 Hindsight 的状态查看、部署、模型配置、卸载，以及带健康检查的长期记忆启用/停用开关均可通过 kulo_memory_service_read 与 kulo_memory_service_prepare 直接办理（外部 Hindsight 连接地址与密钥录入仍通过设置页保密表单完成）。",
      };
    case "machines": return machines();
    case "permissions":
      return {
        note: "OS permissions are checked and granted via the left-hand System Permissions controls (microphone applies to the current client; accessibility/screen recording apply to the selected execution device). Never infer granted permissions from device connectivity; OS prompts must be confirmed directly by the user, and the Settings assistant cannot request or confirm them on the user's behalf.",
      };
    case "appearance": {
      const t = await ctx.appearanceTarget();
      return { appearance: t?.appearance ?? "system", customization: t?.appearanceCustomization ?? null, defaults: P.DEFAULT_APPEARANCE_CUSTOMIZATION };
    }
    case "capabilities": return host.workspaceRead?.(ctx.clientId ?? "main-chat") ?? { unavailable: true };
    case "extensions": if (!ctx.fromMainChat) await ctx.requireCapability(); return host.extensionsRead?.(ctx.clientId) ?? { unavailable: true };
    case "connections": return host.connections?.snapshot(ctx.clientId) ?? { unavailable: true };
    case "schedules":
      return host.scheduledTasks
        ? { tasks: await host.scheduledTasks(), note: "Scheduled tasks are created from main chat conversations and can be inspected, stopped, or removed on the Scheduled Tasks page." }
        : { unavailable: true };
    case "archives": {
      const topics = (await host.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.topics ?? {};
      return { conversations: Object.values(topics).filter((t) => t.archived && !t.deletedAt && !t.master && t.id !== "root") };
    }
    default: throw new Error("未知的设置页面。");
  }
}

export function applySessionTransition(
  s: SettingsAssistantState, kind: "new" | "select" | "delete", id: number, sel: string, exp: string | null, reqId?: string,
): number | undefined {
  let titleConvId: number | undefined;
  if (kind === "new") {
    leaveActive(s);
    s.archivedConversationIds = [...new Set([...s.archivedConversationIds, ...(s.conversationId === null ? [] : [s.conversationId])])];
    resetState(s, id);
    s.conversations ??= {};
    const now = Date.now();
    s.conversations[String(id)] = saveSettingsConversation(s, { topicId: sel, title: "", createdAt: now, updatedAt: now });
  } else if (kind === "select") {
    if (s.conversationId !== id) {
      leaveActive(s);
      const saved = cp(s.conversations![String(id)]!);
      s.archivedConversationIds = [...new Set([...s.archivedConversationIds, ...(s.conversationId === null ? [] : [s.conversationId])])].filter((c) => c !== id);
      s.conversationId = id; s.actions = saved.actions; s.turnContext = saved.turnContext; s.observedRevisions = saved.observedRevisions;
      if (saved.observedWorkspace) s.observedWorkspace = saved.observedWorkspace; else delete s.observedWorkspace;
    }
  } else {
    s.deletedConversationIds = [...new Set([...(s.deletedConversationIds ?? []), id])];
    delete s.conversations![String(id)];
    s.archivedConversationIds = s.archivedConversationIds.filter((c) => c !== id);
    const title = s.titleJobs?.[String(id)];
    if (title) { title.status = "cancelled"; titleConvId = title.conversationId; }
    if (s.conversationId === id) resetState(s, null);
  }
  if (reqId) s.sessionCommands = [...(s.sessionCommands ?? []), { requestId: reqId, kind, expectedTopicId: exp, topicId: sel }].slice(-256);
  return titleConvId;
}

const CONN_MAP: readonly [string, string][] = [
  ["kind", "kind"], ["category", "category"], ["app_id", "appId"], ["mcp_preset_id", "mcpPresetId"],
  ["mcp_auth_mode", "mcpAuthMode"], ["connection_id", "connectionId"], ["name", "name"], ["host", "host"],
  ["port", "port"], ["username", "username"], ["url", "url"], ["auth_type", "authType"],
  ["header_name", "headerName"], ["type_label", "typeLabel"], ["instructions", "instructions"], ["credential_fields", "credentialFields"],
];
const CONN_KEYS = new Set(CONN_MAP.map(([k]) => k));
export function mapConnectionPrepareArgs(a: Record<string, unknown>): Omit<P.ConnectionPrepareRequest, "clientId"> {
  if (Object.keys(a).some((k) => !CONN_KEYS.has(k))) throw new Error("连接工具不接收凭据明文或未定义字段。");
  return Object.fromEntries(CONN_MAP.map(([src, dst]) => [dst, a[src]])) as Omit<P.ConnectionPrepareRequest, "clientId">;
}

export function resolveDeviceActionView({ view, deviceOperation }: StoredAction, ctrl?: HubDeviceController): P.SettingsAssistantAction {
  if (view.status !== "submitted" || deviceOperation?.kind !== "device-join") return view;
  const s = ctrl?.roleStatus?.(view.id);
  if (s?.status === "ready") return { ...view, status: "applied" };
  if (s?.status === "failed" || (!s && ctrl?.canResumeJoin?.(view.id, deviceOperation.hubUrl))) {
    return { ...view, status: "pending", error: s?.error ?? "接入已中断，可重新确认后继续。" };
  }
  return view;
}

export function assertSafeMcpPrepare(
  input: Omit<P.ConnectionPrepareRequest, "clientId">,
  ex?: { kind?: string; mcpPresetId?: string; mcpTransport?: string; url?: string },
) {
  if (input.kind !== "mcp" && !input.mcpPresetId && ex?.kind !== "mcp") return;
  if (input.mcpPresetId === "composio" || ex?.mcpPresetId === "composio") {
    throw new Error("Composio 连接请通过左侧「添加应用 → Composio」或该行的「编辑 / 管理应用」配置。");
  }
  if (input.mcpTransport === "stdio" || input.mcpCommand !== undefined || input.mcpArgs !== undefined || input.mcpCwd !== undefined || ex?.mcpTransport === "stdio") {
    throw new Error("Stdio MCP 命令必须在左侧「添加应用 → 自定义 MCP」表单中手动填写，不支持由助手自动预填。");
  }
  const url = input.url ?? ex?.url;
  if (url && (!url.startsWith("https://") || isNonPublicUrl(url))) {
    throw new Error("助手只能预填公开的 HTTPS MCP 地址，环回或内网地址请在左侧「添加应用 → 自定义 MCP」表单中手动配置。");
  }
}

export async function runImmediateDeviceChange(
  cmdId: string, turn: P.SettingsAssistantContext, ctrl: HubDeviceController,
  run: (c: HubDeviceController, cid: string) => Promise<{ title: string; changes: string[]; result: unknown; pendingOperation?: { description?: string; operation: DeviceAssistantOperation } }>,
  ac: SettingsActionCtrl,
): Promise<{ action: P.SettingsAssistantAction; result?: unknown }> {
  const prior = (await ac.host.harness.snapshot(SettingsAssistantDoc, BACKGROUND_CONTEXT))?.actions.find((i) => i.view.id === cmdId);
  if (prior) return compact({ action: cp(prior.view), result: cp(prior.workspaceResult) });
  const out = await run(ctrl, turn.clientId);
  const p = out.pendingOperation;
  const committed = await ac.host.harness.commit(async (tx) => {
    const s = await tx.doc(SettingsAssistantDoc);
    const ex = s.actions.find((i) => i.view.id === cmdId);
    if (ex) return compact({ action: cp(ex.view), result: cp(ex.workspaceResult) });
    const action: P.SettingsAssistantAction = compact({
      id: cmdId, kind: "settings" as const, title: out.title.slice(0, 100), description: p?.description?.slice(0, 300),
      changes: out.changes.map((e) => e.slice(0, 300)), status: (p ? "pending" : "applied") as "pending" | "applied",
      requiresConfirmation: Boolean(p), canUndo: false, clientId: turn.clientId,
    });
    s.actions.push(compact({ view: action, workspaceResult: cp(out.result), deviceOperation: p ? cp(p.operation) : undefined }));
    return compact({ action: cp(action), result: cp(out.result) });
  }, BACKGROUND_CONTEXT);
  await ac.emit();
  return committed;
}

export async function runWorkspaceAction(
  cmdId: string, title: string, changes: string[], run: () => Promise<unknown>,
  op: WorkspaceOperation | undefined, undo: WorkspaceUndoSupport | undefined,
  ctx: P.SettingsAssistantContext, ac: SettingsActionCtrl,
): Promise<{ action: P.SettingsAssistantAction; result?: unknown }> {
  const prior = (await ac.host.harness.snapshot(SettingsAssistantDoc, BACKGROUND_CONTEXT))?.actions.find((i) => i.view.id === cmdId);
  if (prior && prior.view.clientId !== ctx.clientId) throw new Error(OTHER_BROWSER);
  if (prior && !prior.workspaceRunPending) return compact({ action: cp(prior.view), result: cp(prior.workspaceResult) });
  let action: P.SettingsAssistantAction = prior ? cp(prior.view) : {
    id: cmdId, kind: "settings", title: title.slice(0, 100), changes: changes.map((v) => v.slice(0, 300)),
    status: "pending", requiresConfirmation: Boolean(op), canUndo: false, clientId: ctx.clientId,
  };
  const undoBefore = prior?.workspaceUndoBefore ?? undo?.before;
  if (!prior) {
    await ac.host.harness.commit(async (tx) => {
      const s = await tx.doc(SettingsAssistantDoc);
      const ex = s.actions.find((i) => i.view.id === cmdId);
      if (ex && ex.view.clientId !== ctx.clientId) throw new Error(OTHER_BROWSER);
      if (!ex) {
        s.actions.push(compact({
          view: action,
          workspaceOperation: op ? cp(op) : undefined,
          workspaceRunPending: op ? undefined : true,
          workspaceUndoBefore: undoBefore ? cp(undoBefore) : undefined,
        }));
      }
    }, BACKGROUND_CONTEXT);
    await ac.emit();
  }
  if (op) return { action };
  let value: unknown; let inverse: WorkspaceUndoOperation | undefined;
  try {
    value = await run();
    inverse = undo && undoBefore ? await undo.complete(cp(undoBefore), value) : undefined;
    if (inverse) inverse.commandId = `undo:${cmdId}`;
  } catch (err) {
    await ac.mutateAction(cmdId, (i) => {
      if (i.workspaceRunPending) { i.view.status = "failed"; i.view.canUndo = false; i.view.error = "操作未完成，可重试原请求。"; }
    });
    throw err;
  }
  action = { ...action, status: "applied", canUndo: Boolean(inverse) };
  delete action.error;
  const committed = await ac.host.harness.commit(async (tx) => {
    const s = await tx.doc(SettingsAssistantDoc);
    const ex = s.actions.find((i) => i.view.id === cmdId);
    if (ex && ex.view.clientId !== ctx.clientId) throw new Error(OTHER_BROWSER);
    if (ex && !ex.workspaceRunPending) return compact({ action: cp(ex.view), result: cp(ex.workspaceResult) });
    const item: StoredAction = compact({
      view: action,
      workspaceResult: cp(value),
      workspaceRunPending: false,
      workspaceUndoOperation: inverse ? cp(inverse) : undefined,
      workspaceUndoBefore: undoBefore ? cp(undoBefore) : undefined,
    });
    if (ex) Object.assign(ex, item); else s.actions.push(item);
    return compact({ action: cp(action), result: cp(value) });
  }, BACKGROUND_CONTEXT);
  await ac.emit();
  return committed;
}

async function decideDeviceAction(
  actionId: string, decision: P.SettingsAssistantDecision, clientId: string, ws: StoredAction, ac: SettingsActionCtrl,
) {
  const { host } = ac;
  if (ws.view.clientId && ws.view.clientId !== clientId) throw new Error(OTHER_BROWSER);
  if (resolveDeviceActionView(ws, host.deviceController?.()).status !== "pending") return;
  if (decision === "reject") return ac.mutateAction(actionId, (f) => { f.view.status = "rejected"; });
  if (decision !== "confirm") return;
  if (ac.hasUnsavedChanges(clientId)) throw new Error("当前页面有尚未保存的修改，请先保存或放弃修改。");
  const op = ws.deviceOperation!;
  let result: unknown; let change: PreparedDeviceRoleChange | undefined;
  if (op.kind === "device-leave") result = { targetRole: "hub" };
  else {
    const ctrl = host.deviceController?.();
    if (!ctrl) throw new Error("当前环境不支持设备互联管理。");
    if (op.kind === "device-disable") result = await ctrl.setEnabled(false, true, clientId);
    else if (op.kind === "device-remove") { await ctrl.removeDevice(op.deviceId, true); result = { removed: op.deviceId }; }
    else if (op.kind === "device-ssh-add") {
      if (!op.connectionId) throw new Error("旧版 SSH 接入确认已失效，请先在「授权凭据」验证 SSH 凭据后重新发起。");
      result = await ctrl.addSsh(compact({ connectionId: op.connectionId, name: op.name, rootDir: op.rootDir }));
    } else if (op.kind === "device-join") {
      if (!ctrl.canSwitchRole() || !ctrl.view(clientId).canSwitchRole || !ctrl.joinPeer || !host.joinStaging) {
        throw new Error("当前运行模式不支持直接切换接入其他主机。");
      }
      const force = op.force === true || ctrl.roleStatus?.(actionId)?.code === "local_tasks_running";
      try {
        if (ws.view.status === "submitted") change = await ctrl.resumeJoin?.(actionId, op.hubUrl, force);
        if (!change) { const { ref: _r, expiresAt: _e, ...inv } = host.joinStaging.resolve(op.joinRef); change = await ctrl.joinPeer(inv, force, actionId); }
      } catch (err) {
        if (isRecord(err) && err.code === "local_tasks_running") {
          await ac.mutateAction(actionId, (f) => {
            if (f.deviceOperation?.kind === "device-join") {
              f.deviceOperation.force = true;
              f.view.description = "本机当前有未结束的任务。继续接入将停止这些任务并保留本地历史。";
            }
          });
        }
        throw err;
      }
      result = change.receipt;
    }
  }
  try {
    await host.harness.commit(async (tx) => {
      const f = (await tx.doc(SettingsAssistantDoc)).actions.find((i) => i.view.id === actionId);
      if (!f) return;
      f.view.status = op.kind === "device-join" || op.kind === "device-leave" ? "submitted" : "applied";
      delete f.view.error;
      if (result !== undefined) f.workspaceResult = cp(result);
    }, BACKGROUND_CONTEXT);
  } catch (err) { change?.cancel(); throw err; }
  try { await ac.emit(); } finally {
    if (change && op.kind === "device-join") {
      const prepared = change;
      setImmediate(() => void prepared.start().then(async () => {
        if (prepared.receipt.status === "ready") host.joinStaging?.consume(op.joinRef);
        if (!ac.isClosed()) await ac.emit();
      }).catch(() => { if (!ac.isClosed()) console.error("设备切换回执未能同步至设置对话。"); }));
    }
  }
}

export async function executeSettingsDecision(
  actionId: string, decision: P.SettingsAssistantDecision, clientId: string,
  error: string | undefined, ws: StoredAction | undefined, ac: SettingsActionCtrl,
) {
  const { host } = ac;
  if (ws?.view.historical) throw new Error("历史回执仅供查看，请重新发起设置操作。");
  if (ws?.deviceOperation) return decideDeviceAction(actionId, decision, clientId, ws, ac);
  if (ws?.workspaceUndoOperation || ws?.workspaceOperation) {
    if (ws.view.clientId !== clientId || !ac.hasClient(clientId)) throw new Error(OTHER_BROWSER);
    if (ws.workspaceUndoOperation) {
      if (decision !== "undo" || ws.view.status !== "applied" || !ws.view.canUndo) return;
      if (!host.applyWorkspaceOperation) throw new Error("能力管理不可用。");
      await host.applyWorkspaceOperation(ws.workspaceUndoOperation);
      return ac.mutateAction(actionId, (i) => { if (i.view.status === "applied") { i.view.status = "undone"; i.view.canUndo = false; } });
    }
    if (ws.view.status !== "pending") return;
    if (decision === "reject") return ac.mutateAction(actionId, (f) => { if (f.view.status === "pending") f.view.status = "rejected"; });
    if (decision === "confirm") {
      if (!host.applyWorkspaceOperation) throw new Error("能力管理不可用。");
      const res = await host.applyWorkspaceOperation(ws.workspaceOperation!);
      return ac.mutateAction(actionId, (f) => { f.view.status = "applied"; f.workspaceResult = cp(res); });
    }
    return;
  }
  let applied: KuloDurableSettings | undefined;
  let cleanupPid: string | undefined;
  await host.harness.commit(async (tx) => {
    const state = await tx.doc(SettingsAssistantDoc);
    const action = state.actions.find((i) => i.view.id === actionId);
    if (!action) throw new Error("操作不存在。");
    const view = action.view;
    if (view.kind !== "settings" && view.clientId && view.clientId !== clientId) throw new Error(OTHER_BROWSER);
    if (decision === "confirm" && action.cleanupPending && action.removedProviderId) { cleanupPid = action.removedProviderId; return; }
    if (decision === "reject" && action.cleanupPending) throw new Error("连接已移除，请重试确认以完成认证清理。");
    if (view.kind !== "settings") {
      if (view.kind === "appearance-customization" && !ac.hasClient(clientId)) throw new Error("原窗口尚未连接，请重新加载后继续。");
      const isApp = view.kind === "appearance" || view.kind === "appearance-customization";
      if (decision === "reject" && view.status === "pending") view.status = "rejected";
      else if (decision === "undo" && isApp && view.status === "applied" && view.canUndo) { view.status = "undone"; view.canUndo = false; }
      else if (view.status === "pending" && (decision === "client-applied" || decision === "client-failed")) {
        if (view.fromMainChat && view.kind === "navigate") { state.actions = state.actions.filter((i) => i.view.id !== actionId); return; }
        if (decision === "client-applied") { view.status = "applied"; view.canUndo = isApp; }
        else { view.status = "failed"; view.error = error?.slice(0, 300) || "操作未完成"; }
      }
      return;
    }
    if (decision === "reject" && view.status === "pending") { view.status = "rejected"; return; }
    const undo = decision === "undo" && view.status === "applied" && view.canUndo;
    const confirm = decision === "confirm" && view.status === "pending" && view.requiresConfirmation;
    if (!undo && !confirm) return;
    ac.assertWritable(action.block!, clientId);
    const doc = await tx.doc(KuloSettingsDoc);
    const block = action.block!;
    if (confirm && doc.revisions[block] !== action.revision) throw new Error("设置已发生变化，请重新发起操作。");
    const expected = undo ? action.after! : action.before!;
    const changes = undo ? action.before! : action.after!;
    for (const [k, v] of Object.entries(expected)) if (!same(readNestedField(doc[block], k) ?? null, v)) throw new Error("相关设置已被修改，无法覆盖；请重新发起操作。");
    const next = cp(doc[block]) as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(changes)) assignNestedField(next, k, v === null ? undefined : v);
    applySettingsBlockUpdate(doc, block, doc.revisions[block], next);
    view.status = undo ? "undone" : "applied";
    view.canUndo = !undo && !action.removedProviderId;
    if (action.removedProviderId && !undo) { action.cleanupPending = true; cleanupPid = action.removedProviderId; }
    applied = cp(doc) as KuloDurableSettings;
  }, BACKGROUND_CONTEXT);
  if (applied) await host.applied(applied);
  if (cleanupPid) {
    try {
      await host.removeProviderAuth(cleanupPid);
      await ac.mutateAction(actionId, (a) => { a.cleanupPending = false; a.view.status = "applied"; delete a.view.error; });
      return;
    } catch (cause) {
      await ac.mutateAction(actionId, (a) => { a.view.status = "pending"; a.view.error = "连接已移除，认证清理失败。请重试确认。"; });
      throw new Error("连接已移除，认证清理失败。请重试确认。", { cause });
    }
  }
  await ac.emit();
}
