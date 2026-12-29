import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { PreparedDeviceRoleChange } from "@kulo/env";
import * as P from "@kulo/protocol";
import { privateConnectionChat } from "./connection-access.js";
import { asRecord, compact, isRecord, readNonEmptyString } from "./core/validation.js";
import { validateConfigurationModel } from "./model-configuration.js";
import { supportsNativeWebSearch } from "./model-native-tools.js";
import { isNonPublicUrl } from "./net-policy.js";
import * as PC from "./provider-connections.js";
import {
  commitSettingsDoc, makeSettingsActionView, mutateSettingsAction,
  saveSettingsConversation, snapSettingsDoc, type SettingsAssistantHost,
} from "./settings-client-context.js";
import {
  parseSettingsTopicConversationId, type DeviceAssistantOperation, type SettingsAssistantState,
  type StoredSettingsAction, type WorkspaceOperation, type WorkspaceUndoOperation, type WorkspaceUndoSupport,
} from "./settings-doc.js";
import { KuloSettingsDoc, sanitizeCustomModelList, type KuloDurableSettings } from "./settings.js";
import { applyReviewedSettings, checkReview, completeSettingsChange } from "./settings-assistant-approval.js";
import { KuloStateDoc } from "./state.js";
import type { HubDeviceController } from "./tools-devices.js";

const cp = PC.clonePlain;
export const OTHER_BROWSER = "此操作属于另一台浏览器。";
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const actionResultOf = (a: StoredSettingsAction) => compact({ action: cp(a.view), result: cp(a.workspaceResult) });
const findAct = (s: Readonly<SettingsAssistantState> | undefined, id: string) => s?.actions.find((i) => i.view.id === id);

export const BLOCK_MODULE: Record<P.SettingsBlockName, P.SettingsAssistantModule> = {
  model: "models", executor: "workers", roles: "workers", presentation: "identity", identity: "identity",
};
const SECTION_BLOCKS: Partial<Record<string, readonly P.SettingsBlockName[]>> = {
  current: ["model", "executor", "identity", "presentation"],
  models: ["model"], workers: ["executor"], identity: ["identity", "presentation"],
};
const BLOCK_FIELDS: Partial<Record<P.SettingsBlockName, readonly string[]>> = {
  model: ["defaultProvider", "defaultModel", "thinkingLevel"],
  executor: ["maxConcurrentWorkers", "watchdogMinutes", "paused", "completedTaskDisplayHours", "autoArchiveEnabled", "autoArchiveDays"],
  presentation: ["agentName", "userName"],
};
const FIELD_LABELS: Record<string, string> = {
  defaultProvider: "默认供应商", defaultModel: "默认模型", thinkingLevel: "思考强度",
  maxConcurrentWorkers: "并发上限", maxSubagentsPerTicket: "子智能体上限", watchdogMinutes: "巡检超时", paused: "暂停新任务",
  completedTaskDisplayHours: "已完成任务显示时长", autoArchiveEnabled: "自动归档", autoArchiveDays: "未活动天数",
  agentName: "智能体名称", userName: "用户称呼", enabled: "启用", label: "名称", whenToUse: "适用任务", prompt: "角色指令",
  readOnly: "只读", allowSubagents: "允许子智能体", provider: "供应商", modelId: "模型",
};
const BOOL_FIELDS = new Set(["enabled", "readOnly", "allowSubagents", "paused", "autoArchiveEnabled"]);
const NUM_FIELDS = new Set(["maxConcurrentWorkers", "maxSubagentsPerTicket", "watchdogMinutes", "completedTaskDisplayHours", "autoArchiveDays"]);
const CONN_MAP: ReadonlyArray<readonly [string, string]> = [
  ["kind", "kind"], ["category", "category"], ["app_id", "appId"], ["mcp_preset_id", "mcpPresetId"],
  ["mcp_auth_mode", "mcpAuthMode"], ["connection_id", "connectionId"], ["name", "name"], ["host", "host"],
  ["port", "port"], ["username", "username"], ["url", "url"], ["auth_type", "authType"],
  ["header_name", "headerName"], ["type_label", "typeLabel"], ["instructions", "instructions"], ["credential_fields", "credentialFields"],
];
const CONN_KEYS = new Set(CONN_MAP.map(([k]) => k));
const INTENT_MOD: Record<string, P.SettingsAssistantModule> = {
  "add-connection": "connections", "add-ssh-credential": "connections",
  "add-api": "models", "add-oauth": "models", "add-device": "machines", "join-device": "machines",
};

export function parseTopicIdStrict(value: unknown, nullable = true): number | null {
  if (value === null && nullable) return null;
  const id = typeof value === "string" ? parseSettingsTopicConversationId(value) : null;
  if (id === null) throw new Error("无效的设置对话标识。");
  return id;
}

export function applySessionTransition(
  s: SettingsAssistantState, kind: "new" | "select" | "delete", id: number, sel: string, exp: string | null, reqId?: string,
): number | undefined {
  const reset = (nextId: number | null) => {
    Object.assign(s, { conversationId: nextId, actions: [], turnContext: null, observedRevisions: {} });
    delete s.observedWorkspace;
  };
  const leaveActive = () => {
    if (s.conversationId === null) return;
    for (const a of s.actions) {
      if ((a.review || a.view.kind !== "settings") && a.view.status === "pending") {
        Object.assign(a.view, { status: "failed", canUndo: false, error: "已切换设置对话，请重新发起操作。" });
      }
    }
    const key = String(s.conversationId);
    s.conversations![key] = saveSettingsConversation(s, s.conversations![key]!.view);
  };
  let titleConvId: number | undefined;
  const prev = s.conversationId === null ? [] : [s.conversationId];
  if (kind === "new") {
    leaveActive();
    s.archivedConversationIds = [...new Set([...s.archivedConversationIds, ...prev])];
    reset(id);
    s.conversations ??= {};
    const now = Date.now();
    s.conversations[String(id)] = saveSettingsConversation(s, { topicId: sel, title: "", createdAt: now, updatedAt: now });
  } else if (kind === "select") {
    if (s.conversationId !== id) {
      leaveActive();
      const saved = cp(s.conversations![String(id)]!);
      s.archivedConversationIds = [...new Set([...s.archivedConversationIds, ...prev])].filter((c) => c !== id);
      Object.assign(s, { conversationId: id, actions: saved.actions, turnContext: saved.turnContext, observedRevisions: saved.observedRevisions });
      if (saved.observedWorkspace) s.observedWorkspace = saved.observedWorkspace;
      else delete s.observedWorkspace;
    }
  } else {
    s.deletedConversationIds = [...new Set([...(s.deletedConversationIds ?? []), id])];
    delete s.conversations![String(id)];
    delete s.proposalTurns?.[String(id)];
    s.archivedConversationIds = s.archivedConversationIds.filter((c) => c !== id);
    const title = s.titleJobs?.[String(id)];
    if (title) {
      title.status = "cancelled";
      titleConvId = title.conversationId;
    }
    if (s.conversationId === id) reset(null);
  }
  if (reqId) s.sessionCommands = [...(s.sessionCommands ?? []), { requestId: reqId, kind, expectedTopicId: exp, topicId: sel }].slice(-256);
  return titleConvId;
}

export const assertNavigateIntentMatches = (module: P.SettingsAssistantAction["module"], intent: P.SettingsAssistantAction["intent"]) => {
  if (intent && module !== (INTENT_MOD[intent] ?? "identity")) throw new Error("该操作与目标设置页不匹配。");
};

export function buildClientActionView(
  kind: "appearance" | "navigate", v: Pick<P.SettingsAssistantAction, "appearance" | "module" | "intent">,
  commandId: string, clientId: string, fromMainChat: boolean, previousAppearance: P.SettingsAssistantAction["appearance"],
): P.SettingsAssistantAction {
  const isApp = kind === "appearance";
  const label = v.appearance === "dark" ? "深色" : v.appearance === "light" ? "浅色" : "跟随系统";
  return makeSettingsActionView(commandId, isApp ? `切换为${label}` : "打开设置", [], {
    kind, clientId, fromMainChat: fromMainChat && !isApp ? true : undefined,
    appearance: isApp ? v.appearance : undefined, previousAppearance: isApp ? previousAppearance : undefined,
    module: !isApp ? v.module : undefined, intent: !isApp ? v.intent : undefined,
  });
}

export function mapConnectionPrepareArgs(a: Record<string, unknown>): Omit<P.ConnectionPrepareRequest, "clientId"> {
  if (Object.keys(a).some((k) => !CONN_KEYS.has(k))) throw new Error("连接工具不接收凭据明文或未定义字段。");
  return Object.fromEntries(CONN_MAP.map(([src, dst]) => [dst, a[src]])) as Omit<P.ConnectionPrepareRequest, "clientId">;
}

export function resolveDeviceActionView({ view, deviceOperation }: StoredSettingsAction, ctrl?: HubDeviceController): P.SettingsAssistantAction {
  if (view.status !== "submitted" || deviceOperation?.kind !== "device-join") return view;
  const s = ctrl?.roleStatus?.(view.id);
  if (s?.status === "ready") return { ...view, status: "applied" };
  if (s?.status === "failed" || (!s && ctrl?.canResumeJoin?.(view.id, deviceOperation.hubUrl))) {
    return { ...view, status: "pending", error: s?.error ?? "接入已中断，可重新确认后继续。" };
  }
  return view;
}

export function assertSafeMcpPrepare(
  input: Omit<P.ConnectionPrepareRequest, "clientId">, ex?: { kind?: string; mcpPresetId?: string; mcpTransport?: string; url?: string },
) {
  if (input.kind !== "mcp" && !input.mcpPresetId && ex?.kind !== "mcp") return;
  if (input.mcpPresetId === "composio" || ex?.mcpPresetId === "composio") {
    throw new Error("Composio 连接请通过左侧「添加连接 → Composio」或连接详情中的「编辑配置 / 管理应用」配置。");
  }
  if (input.mcpTransport === "stdio" || input.mcpCommand !== undefined || input.mcpArgs !== undefined
    || input.mcpCwd !== undefined || ex?.mcpTransport === "stdio") {
    throw new Error("Stdio MCP 命令必须在左侧「添加连接 → 自定义 MCP」表单中手动填写，不支持由助手自动预填。");
  }
  const url = input.url ?? ex?.url;
  if (url && (!url.startsWith("https://") || isNonPublicUrl(url))) {
    throw new Error("助手只能预填公开的 HTTPS MCP 地址，环回或内网地址请在左侧「添加连接 → 自定义 MCP」表单中手动配置。");
  }
}

export function buildRemoveConnectionAction(doc: KuloDurableSettings, providerId: string, commandId: string): StoredSettingsAction {
  const p = doc.model.customProviders?.find((e) => e.id === providerId);
  if (!p) throw new Error("只能移除已添加的自定义连接；订阅与凭证请在原设置页管理。");
  const clearDef = doc.model.defaultProvider === providerId;
  return {
    view: makeSettingsActionView(commandId, "移除模型连接", [
      `移除连接 ${providerId} 及其保存的认证`, p.name, ...(clearDef ? ["同时清除默认模型选择"] : []),
    ], { requiresConfirmation: true, description: `当前 Hub · 模型设置 v${doc.revisions.model} · 15 分钟内确认有效` }),
    block: "model", revision: doc.revisions.model, removedProviderId: providerId,
    before: { customProviders: cp(doc.model.customProviders), ...(clearDef ? { defaultProvider: doc.model.defaultProvider, defaultModel: doc.model.defaultModel } : {}) },
    after: { customProviders: doc.model.customProviders!.filter((e) => e.id !== providerId), ...(clearDef ? { defaultProvider: "", defaultModel: "" } : {}) },
  };
}

const displayVal = (v: unknown, name?: string) =>
  name === "completedTaskDisplayHours" ? (v === null ? "一直显示" : `${v === undefined ? 3 : v} 小时`)
    : name === "autoArchiveDays" ? `${v === undefined ? 7 : v} 天`
    : v == null || v === "" ? "未设置" : typeof v === "boolean" ? (v ? "开启" : "关闭") : String(v);

export const formatSettingsChangeLine = (
  block: P.SettingsBlockName, roles: Record<string, P.RolePreset>, key: string, before: unknown, after: unknown,
) => {
  const leaf = key.split(".").at(-1)!;
  return `${block === "roles" ? `${roles[key.split(".")[0]!]?.label ?? "角色"} · ` : ""}${FIELD_LABELS[leaf] ?? key}：${displayVal(before, leaf)} → ${displayVal(after, leaf)}`;
};

const legacyRoleMessage = "旧角色已停用，请在 Agent 设置中选择成员和模型。";

export function parseSettingsUpdateChanges(block: P.SettingsBlockName, rawChanges: string, _roles?: Record<string, P.RolePreset>) {
  if (block === "roles") throw new Error(legacyRoleMessage);
  if (rawChanges.length > 8000) throw new Error("设置变更过长。");
  const changes = asRecord(JSON.parse(rawChanges));
  if (!changes || !Object.keys(changes).length) throw new Error("无效的设置变更。");
  for (const [key, value] of Object.entries(changes)) {
    const ok = BLOCK_FIELDS[block]?.includes(key);
    if (!ok || key.split(".").some((p) => p === "__proto__" || p === "constructor" || p === "prototype")) throw new Error("该设置请通过页面中的专用操作修改。");
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) throw new Error("设置值必须为文本、数字或开关。");
    const name = key.split(".").at(-1)!;
    if (value === null) {
      if ((block === "executor" && name === "completedTaskDisplayHours") || (block === "presentation" && name === "userName")) continue;
      throw new Error("设置值不能为空。");
    }
    const exp = BOOL_FIELDS.has(name) ? "boolean" : NUM_FIELDS.has(name) ? "number" : "string";
    if (typeof value !== exp || (typeof value === "number" && !Number.isFinite(value))) throw new Error(`设置字段 ${FIELD_LABELS[name] ?? name} 的类型无效。`);
  }
  return changes;
}

export function validateSettingsModelChange(
  changes: Record<string, unknown>, defaults: P.ModelGatewayConfig, providers: readonly P.ProviderCatalogItem[],
) {
  const targets: Array<[string | undefined, string, string | undefined]> =
    [[(changes.defaultProvider ?? defaults.defaultProvider) as string | undefined, (changes.defaultModel ?? defaults.defaultModel) as string, changes.thinkingLevel as string | undefined]];
  for (const [pid, mid, thinking] of targets) {
    if (!mid) {
      if (thinking && thinking !== "auto") throw new Error("请先选择模型再调整思考强度。");
      if (pid && !providers.some((e) => e.id === pid)) throw new Error("供应商不存在。");
      continue;
    }
    const effId = pid || (!defaults.gatewayDisabled ? "kulo-gateway" : "");
    const p = effId ? providers.find((e) => e.id === effId) : undefined;
    const m = p?.configuredModels?.find((e) => e.id === mid) ?? p?.models.find((e) => e.id === mid);
    if (!p || !m) throw new Error("请选择已有连接中的有效模型；新模型请先通过模型配置卡片添加并保存。");
    if (!p.authenticated) throw new Error("请先在模型连接中完成认证。");
    if (thinking && thinking !== "auto" && !m.supportedThinkingLevels.includes(thinking)) throw new Error("所选模型不支持这个思考强度。");
  }
}

export async function lookupModelMetadataView(
  input: { providerId?: string; preset?: string; api?: P.CustomProviderApi; modelIds?: string[]; forceRefresh?: boolean },
  modelConfig: P.ModelGatewayConfig, catalog: readonly P.ProviderCatalogItem[],
  deps: {
    resolve: (req: P.ResolveModelMetadataRequest) => Promise<P.ResolveModelMetadataResponse>;
    refresh?: (force?: boolean) => Promise<{ updated: boolean; fromCache: boolean; source: string; fetchedAt?: number; error?: string }>;
    redact: (text: string) => string;
  },
) {
  const registry = await deps.refresh?.(input.forceRefresh === true).catch((e) => ({
    updated: false, fromCache: true, source: "bundled", error: e instanceof Error ? e.message : String(e),
  }));
  const batch = (ids: readonly string[], o: { api: P.CustomProviderApi; providerId?: string; preset?: string; baseUrl?: string; byId?: Map<string, P.CustomModelConfig> }) =>
    Promise.all(ids.slice(0, 64).map(async (modelId) => {
      const r = await deps.resolve(compact({ modelId, api: o.api, providerId: o.providerId, preset: o.preset, baseUrl: o.baseUrl || undefined }));
      return compact({ id: modelId, current: o.byId?.get(modelId), recommended: r.model, allowedThinkingWireValues: r.allowedThinkingWireValues, nativeSearchAllowed: r.nativeSearchAllowed });
    }));
  if (!input.providerId && input.modelIds?.length) {
    const api = input.api ?? "openai-responses";
    return compact({ registry, api, preset: input.preset, models: await batch(input.modelIds, { api, preset: input.preset }) });
  }
  const conns = input.providerId
    ? [(() => {
        const pid = input.providerId.trim();
        const conn = PC.findProviderConnection(modelConfig, pid, catalog, { allowDisabledGateway: true, allowEmptySubscription: true });
        if (!conn) throw new Error(`未找到模型连接「${pid}」。`);
        const api = conn.kind === "subscription" && input.api ? ((catalog.find((i) => i.id === pid)?.models[0]?.api as P.CustomProviderApi | undefined) ?? input.api) : conn.api;
        return { ...conn, api, requestedIds: input.modelIds };
      })()]
    : PC.listConfiguredProviderConnections(modelConfig, catalog).map((c) => ({ ...c, requestedIds: undefined }));
  return compact({
    registry,
    connections: await Promise.all(conns.map(async (p) => compact({
      providerId: p.providerId, name: deps.redact(p.name), api: p.api, preset: p.preset,
      models: await batch(p.requestedIds?.length ? p.requestedIds : p.models.map((i) => i.id), { ...p, byId: new Map(p.models.map((i) => [i.id, i])) }),
    }))),
  });
}

function parseUniqueRecords(raw: unknown, max: number, keyField: string, errs: [string, string, string]) {
  if (!Array.isArray(raw) || !raw.length || raw.length > max) throw new Error(errs[0]);
  const seen = new Set<string>();
  return raw.map((entry) => {
    const rec = asRecord(entry);
    if (!rec) throw new Error(errs[1]);
    const id = readNonEmptyString(rec[keyField]);
    if (!id || seen.has(id)) throw new Error(errs[2]);
    seen.add(id);
    return { id, rec };
  });
}

export function parseModelCalibrationUpdates(raw: string, redact: (text: string) => string): P.ModelCalibrationProviderUpdate[] {
  if (typeof raw !== "string" || raw.length > 64_000) throw new Error("模型校准参数无效或过长。");
  if (redact(raw) !== raw) throw new Error("模型校准参数包含受保护内容，已拒绝写入；密钥请通过专用保密输入提供。");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("模型校准参数必须为有效的 JSON 数组。");
  }
  return parseUniqueRecords(parsed, 32, "providerId", [
    "请提供至少 1 个（最多 32 个）需要校准的连接。", "每个连接的校准项必须为对象。", "连接标识无效或存在重复连接。",
  ]).map(({ id: providerId, rec }) => ({
    providerId,
    models: parseUniqueRecords(rec.models, 128, "id", [
      `连接「${providerId}」缺少有效的模型更新列表。`, "每个模型的校准项必须为对象。", `连接「${providerId}」中存在无效或重复的模型 ID。`,
    ]).map(({ id, rec: mr }) => {
      const patch = asRecord(mr.patch);
      if (!patch || !Object.keys(patch).length) throw new Error(`模型「${id}」缺少有效的参数修改项。`);
      const bad = Object.keys(patch).filter((k) => !PC.MODEL_PATCH_FIELDS.has(k));
      if (bad.length) throw new Error(`模型校准仅允许修改已有模型的公开参数，不允许修改字段：${bad.join("、")}。连接地址、协议与密钥请使用模型配置卡片。`);
      return { id, patch: cp(patch as P.ModelCalibrationProviderUpdate["models"][number]["patch"]) };
    }),
  }));
}

const fmtTok = (n?: number) => (n === undefined ? "默认" : n >= 1000 ? `${Math.round(n / 1000).toLocaleString("en-US")}K` : String(n));
const descThink = (m: P.CustomModelConfig) =>
  m.reasoning === false || m.thinkingEnabled === false ? "关闭"
    : m.thinkingLevels?.length ? m.thinkingLevels.map((l) => l.value).join("/")
    : m.thinkingLevelMap ? Object.entries(m.thinkingLevelMap).filter(([, v]) => typeof v === "string").map(([k]) => k).join("/") || (m.reasoning ? "开启" : "默认")
    : m.reasoning ? "开启" : "默认";

function describeDiff(pName: string, a: P.CustomModelConfig, b: P.CustomModelConfig): string | null {
  const mods = (m: P.CustomModelConfig) => (m.modalities ?? (m.vision ? ["text", "image"] : ["text"])).join("/");
  const boolStr = (v?: boolean) => (v ? "开启" : "关闭");
  const pair = (label: string, va: string, vb: string) => (va !== vb ? [`${label} ${va} → ${vb}`] : []);
  const parts = [
    ...pair("上下文", fmtTok(a.contextWindow), fmtTok(b.contextWindow)),
    ...pair("输入上限", fmtTok(a.maxInputTokens), fmtTok(b.maxInputTokens)),
    ...pair("最大输出", fmtTok(a.maxTokens), fmtTok(b.maxTokens)),
    ...pair("模态", mods(a), mods(b)),
    ...pair("思考档位", descThink(a), descThink(b)),
    ...pair("原生搜索", boolStr(a.nativeTools?.webSearch), boolStr(b.nativeTools?.webSearch)),
    ...pair("类型", a.purpose ?? "chat", b.purpose ?? "chat"),
    ...(b.name && a.name !== b.name ? [`名称 ${a.name ?? a.id} → ${b.name}`] : []),
  ];
  if (!parts.length && same(a, b)) return null;
  return `${pName} · ${b.id}：${parts.length ? parts.join("；") : "已更新模型参数"}`;
}

export function applyCalibrationUpdatesToModelConfig(
  next: P.ModelGatewayConfig, updates: readonly P.ModelCalibrationProviderUpdate[],
  catalog: readonly P.ProviderCatalogItem[], isOfficialNativeSearchAllowed?: (providerId: string) => boolean,
) {
  const [touchedKeys, changes, changedProviders] = [new Set<string>(), [] as string[], new Set<string>()];
  let changedModels = 0;
  for (const { providerId, models } of updates) {
    const conn = PC.findProviderConnection(next, providerId, catalog, { allowDisabledGateway: true });
    if (!conn) throw new Error(`未找到可校准的连接「${providerId}」；新增连接请使用模型配置卡片。`);
    const searchOk = conn.kind !== "gateway" && Boolean(isOfficialNativeSearchAllowed?.(providerId))
      && supportsNativeWebSearch(conn.api, { baseUrl: conn.baseUrl, provider: providerId });
    for (const { id: mid, patch } of models) {
      const idx = conn.models.findIndex((i) => i.id === mid);
      if (idx < 0) throw new Error(`连接「${conn.name}」中不存在已添加的模型「${mid}」；添加新模型请使用模型配置卡片。`);
      const before = cp(conn.models[idx]!);
      const merged: P.CustomModelConfig = { ...before, ...patch, id: before.id };
      if (patch.modalities !== undefined && patch.vision === undefined) merged.vision = patch.modalities.includes("image");
      if (patch.reasoning === false && patch.thinkingEnabled === undefined) {
        merged.thinkingEnabled = false;
        if (patch.thinkingLevels === undefined) delete merged.thinkingLevels;
        if (patch.thinkingLevelMap === undefined) delete merged.thinkingLevelMap;
      }
      if (patch.nativeTools?.webSearch === true && !PC.GOOGLE_APIS.has(conn.api) && !searchOk) {
        throw new Error(`连接「${conn.name}」当前不支持开启「${mid}」的原生联网搜索（仅支持原厂官方接口及 OpenRouter 官方接入）。`);
      }
      validateConfigurationModel(merged, conn.api);
      const [sanitized] = sanitizeCustomModelList([merged], conn.api);
      if (!sanitized) throw new Error(`模型「${mid}」的校准参数无效。`);
      const line = describeDiff(conn.name, before, sanitized);
      if (!line) continue;
      conn.models[idx] = sanitized;
      touchedKeys.add(conn.settingsKey);
      changedProviders.add(providerId);
      changedModels += 1;
      changes.push(line);
      const isDef = (next.defaultProvider === providerId || (!next.defaultProvider && providerId === "kulo-gateway")) && next.defaultModel === mid;
      if (isDef && P.isConversationModel(sanitized)) {
        const allowed = sanitized.reasoning === false || sanitized.thinkingEnabled === false ? ["off"] : sanitized.thinkingLevels?.map((l) => l.id);
        if (allowed?.length && !allowed.includes(next.thinkingLevel)) {
          next.thinkingLevel = allowed.includes("medium") ? "medium" : allowed[0]!;
          touchedKeys.add("thinkingLevel");
        }
      }
    }
  }
  return { touchedKeys, changes, changedProviders, changedModels };
}

export interface ActionRuntime {
  host: SettingsAssistantHost; closed: () => boolean; emit: () => Promise<void>;
  client: (cid: string) => P.SettingsAssistantContext | undefined;
  principal: (cid: string) => string | undefined;
  resolveMainClient: (convId?: number) => Promise<P.SettingsAssistantContext | undefined>;
  capabilityContext: () => Promise<P.SettingsAssistantContext>;
  assertWritable: (block: P.SettingsBlockName, cid: string) => void;
  recordRevs: (s: SettingsAssistantState, fromMain: boolean, convId: number | undefined, entries: Partial<Record<P.SettingsBlockName, number>>) => void;
}

export async function readSettingsSection(
  rt: ActionRuntime, sectionName: string, fromMain: boolean, ctx: P.SettingsAssistantContext | undefined, callerConvId?: number,
) {
  const sel = sectionName === "current" ? (ctx ? ctx.module : "current") : sectionName;
  const blocks = SECTION_BLOCKS[sel] ?? [];
  const s = rt.host.settings();
  if (blocks.length) {
    const revs = Object.fromEntries(blocks.map((b) => [b, s.blocks[b].revision])) as Partial<Record<P.SettingsBlockName, number>>;
    await commitSettingsDoc(rt.host.harness, (state) => rt.recordRevs(state, fromMain, callerConvId, revs));
  }
  const models = async () => ({
    note: "全局默认值与各 Agent 的模型选择分别保存。Kulo 的主模型在它的 Agent 编辑器里选。主对话可用 kulo_status(action='environment') 查当前配置，用 action='conversation' 查具体请求。",
    settings: s.blocks.model, providers: await rt.host.providers(),
  });
  const workers = { executor: s.blocks.executor };
  const identity = { presentation: s.blocks.presentation, identity: s.blocks.identity };
  const machines = () => ({ ...rt.host.deviceController?.()?.view(ctx?.clientId), machines: rt.host.envs() });
  const cid = ctx?.clientId;
  switch (sel) {
    case "current": return { models: await models(), workers, identity, machines: machines() };
    case "models": return models();
    case "workers": return workers;
    case "identity": return { ...identity, note: "身份文件修改必须在身份编辑器确认；内置长期记忆的开关与清空操作可在设置页的长期记忆标签中直接管理。" };
    case "machines": return machines();
    case "permissions": return { note: "OS permissions are checked and granted via the left-hand System Permissions controls (microphone applies to the current client; accessibility/screen recording apply to the selected execution device). Never infer granted permissions from device connectivity; OS prompts must be confirmed directly by the user, and the Settings assistant cannot request or confirm them on the user's behalf." };
    case "appearance": {
      const t = ctx ? (rt.client(ctx.clientId) ?? ctx) : await rt.resolveMainClient(callerConvId);
      return { appearance: t?.appearance ?? "system", customization: t?.appearanceCustomization ?? null, defaults: P.DEFAULT_APPEARANCE_CUSTOMIZATION };
    }
    case "capabilities": return rt.host.workspaceRead?.(cid ?? "main-chat") ?? { unavailable: true };
    case "connections": {
      const manager = rt.host.connections;
      if (!manager) return { unavailable: true };
      if (fromMain) {
        const st = await rt.host.harness.snapshot(KuloStateDoc, BG);
        if (!callerConvId || !privateConnectionChat(st, callerConvId)) return { unavailable: true };
        return manager.snapshot(cid);
      }
      return { connections: [] };
    }
    case "schedules": return rt.host.scheduledTasks ? { tasks: await rt.host.scheduledTasks(), note: "Use Plans to manage schedules, subscriptions and check-ins." } : { unavailable: true };
    case "archives": {
      const topics = (await rt.host.harness.snapshot(KuloStateDoc, BG))?.topics ?? {};
      return { conversations: Object.values(topics).filter((t) => t.archived && !t.deletedAt && !t.master && t.id !== "root") };
    }
    default: throw new Error("未知的设置页面。");
  }
}

export async function runImmediateDeviceChange(
  rt: ActionRuntime, cmdId: string, ctrl: HubDeviceController, cid: string,
  run: (c: HubDeviceController, cid: string) => Promise<{
    title: string; changes: string[]; result: unknown; pendingOperation?: { description?: string; operation: DeviceAssistantOperation };
  }>,
) {
  const h = rt.host.harness;
  const prior = findAct(await snapSettingsDoc(h), cmdId);
  if (prior) return actionResultOf(prior);
  const out = await run(ctrl, cid);
  const p = out.pendingOperation;
  const committed = await commitSettingsDoc(h, (s) => {
    const ex = findAct(s, cmdId);
    if (ex) return actionResultOf(ex);
    const view = makeSettingsActionView(cmdId, out.title, out.changes, {
      description: p?.description, status: p ? "pending" : "applied", requiresConfirmation: Boolean(p), clientId: cid,
    });
    const entry = compact({ view, workspaceResult: cp(out.result), deviceOperation: p ? cp(p.operation) : undefined });
    s.actions.push(entry);
    return actionResultOf(entry);
  });
  await rt.emit();
  return committed;
}

export async function runWorkspaceAction(
  rt: ActionRuntime, cid: string, cmdId: string, title: string, changes: string[],
  run: () => Promise<unknown>, op?: WorkspaceOperation, undo?: WorkspaceUndoSupport,
): Promise<{ action: P.SettingsAssistantAction; result?: unknown }> {
  const h = rt.host.harness;
  const checkOwner = (a?: StoredSettingsAction) => {
    if (a && a.view.clientId !== cid) throw new Error(OTHER_BROWSER);
  };
  const prior = findAct(await snapSettingsDoc(h), cmdId);
  checkOwner(prior);
  if (prior && (!prior.workspaceRunPending || (prior.review && prior.view.status !== "submitted"))) return actionResultOf(prior);
  let action = prior ? cp(prior.view) : makeSettingsActionView(cmdId, title, changes, { requiresConfirmation: Boolean(op), clientId: cid });
  const undoBefore = prior?.workspaceUndoBefore ?? undo?.before;
  if (!prior) {
    await commitSettingsDoc(h, (s) => {
      const ex = findAct(s, cmdId);
      checkOwner(ex);
      if (!ex) s.actions.push(compact({ view: action, workspaceOperation: op ? cp(op) : undefined, workspaceRunPending: op ? undefined : true, workspaceUndoBefore: undoBefore ? cp(undoBefore) : undefined }));
    });
    await rt.emit();
  }
  if (op) return { action };
  let value: unknown;
  let inverse: WorkspaceUndoOperation | undefined;
  try {
    value = await run();
    inverse = undo && undoBefore ? await undo.complete(cp(undoBefore), value) : undefined;
    if (inverse) inverse.commandId = `undo:${cmdId}`;
  } catch (err) {
    await mutateSettingsAction(h, rt.emit, cmdId, i => {
      if (!i.workspaceRunPending) return;
      if (i.review) i.workspaceRunPending = false;
      Object.assign(i.view, { status: "failed", canUndo: false, error: "操作未完成，请核对当前配置后重新发起。" });
    });
    throw err;
  }
  action = { ...action, status: "applied", canUndo: Boolean(inverse) };
  delete action.error;
  const committed = await commitSettingsDoc(h, (s) => {
    const ex = findAct(s, cmdId);
    checkOwner(ex);
    if (ex && !ex.workspaceRunPending) return actionResultOf(ex);
    const item: StoredSettingsAction = compact({ view: action, workspaceResult: cp(value), workspaceRunPending: false, workspaceUndoOperation: inverse ? cp(inverse) : undefined, workspaceUndoBefore: undoBefore ? cp(undoBefore) : undefined });
    return actionResultOf(ex ? Object.assign(ex, item) : (s.actions.push(item), item));
  });
  await rt.emit();
  return committed;
}

async function decideDeviceAction(
  rt: ActionRuntime, actionId: string, decision: P.SettingsAssistantDecision, clientId: string, ws: StoredSettingsAction,
) {
  const h = rt.host.harness;
  if (ws.view.clientId && ws.view.clientId !== clientId) throw new Error(OTHER_BROWSER);
  if (resolveDeviceActionView(ws, rt.host.deviceController?.()).status !== "pending") return;
  if (decision === "reject") return mutateSettingsAction(h, rt.emit, actionId, (f) => void (f.view.status = "rejected"));
  if (decision !== "confirm") return;
  if (rt.client(clientId)?.hasUnsavedChanges) throw new Error("当前页面有尚未保存的修改，请先保存或放弃修改。");
  const op = ws.deviceOperation!;
  let result: unknown;
  let change: PreparedDeviceRoleChange | undefined;
  if (op.kind === "device-leave") result = { targetRole: "hub" };
  else {
    const ctrl = rt.host.deviceController?.();
    if (!ctrl) throw new Error("当前环境不支持设备互联管理。");
    if (op.kind === "device-disable") result = await ctrl.setEnabled(false, true, clientId);
    else if (op.kind === "device-remove") {
      await ctrl.removeDevice(op.deviceId, true);
      result = { removed: op.deviceId };
    } else if (op.kind === "device-ssh-add") {
      if (!op.connectionId) throw new Error("旧版 SSH 接入确认已失效，请先在「连接与凭据」验证 SSH 凭据后重新发起。");
      result = await ctrl.addSsh(compact({ connectionId: op.connectionId, name: op.name, rootDir: op.rootDir }));
    } else if (op.kind === "device-join") {
      if (!ctrl.canSwitchRole() || !ctrl.view(clientId).canSwitchRole || !ctrl.joinPeer || !rt.host.joinStaging) {
        throw new Error("当前运行模式不支持直接切换接入其他主机。");
      }
      const force = op.force === true || ctrl.roleStatus?.(actionId)?.code === "local_tasks_running";
      try {
        if (ws.view.status === "submitted") change = await ctrl.resumeJoin?.(actionId, op.hubUrl, force);
        if (!change) {
          const { ref: _r, expiresAt: _e, ...inv } = rt.host.joinStaging.resolve(op.joinRef);
          change = await ctrl.joinPeer(inv, force, actionId);
        }
      } catch (err) {
        if (isRecord(err) && err.code === "local_tasks_running") {
          await mutateSettingsAction(h, rt.emit, actionId, (f) => {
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
    await commitSettingsDoc(h, (s) => {
      const f = findAct(s, actionId);
      if (!f) return;
      f.view.status = op.kind === "device-join" || op.kind === "device-leave" ? "submitted" : "applied";
      delete f.view.error;
      if (result !== undefined) f.workspaceResult = cp(result);
    });
  } catch (err) {
    change?.cancel();
    throw err;
  }
  try {
    await rt.emit();
  } finally {
    if (change && op.kind === "device-join") {
      const prepared = change;
      setImmediate(() => void prepared.start().then(async () => {
        if (prepared.receipt.status === "ready") rt.host.joinStaging?.consume(op.joinRef);
        if (!rt.closed()) await rt.emit();
      }).catch(() => void (!rt.closed() && console.error("设备切换回执未能同步至设置对话。"))));
    }
  }
}

export async function executeSettingsDecision(
  rt: ActionRuntime, ws: StoredSettingsAction | undefined, actionId: string,
  decision: P.SettingsAssistantDecision, clientId: string, error?: string,
) {
  const h = rt.host.harness;
  if (ws?.view.historical) throw new Error("历史回执仅供查看，请重新发起设置操作。");
  if (ws?.deviceOperation) return decideDeviceAction(rt, actionId, decision, clientId, ws);
  if (ws?.workspaceUndoOperation || ws?.workspaceOperation) {
    if (ws.view.clientId !== clientId || !rt.client(clientId)) throw new Error(OTHER_BROWSER);
    if (ws.review?.principal && ws.review.principal !== rt.principal(clientId)) throw new Error(OTHER_BROWSER);
    const applyWs = (op: WorkspaceOperation | WorkspaceUndoOperation) => {
      if (!rt.host.applyWorkspaceOperation) throw new Error("能力管理不可用。");
      return rt.host.applyWorkspaceOperation(op);
    };
    if (ws.workspaceUndoOperation) {
      if (decision !== "undo" || ws.view.status !== "applied" || !ws.view.canUndo) return;
      await applyWs(ws.workspaceUndoOperation);
      return mutateSettingsAction(h, rt.emit, actionId, (i) => void (i.view.status === "applied" && Object.assign(i.view, { status: "undone", canUndo: false })));
    }
    if (ws.view.status !== "pending") return;
    if (decision === "reject") return mutateSettingsAction(h, rt.emit, actionId, (f) => void (f.view.status === "pending" && (f.view.status = "rejected")));
    if (decision === "confirm") {
      checkReview(ws, (await snapSettingsDoc(h))?.conversationId ?? null, rt.principal(clientId));
      const res = await applyWs(ws.workspaceOperation!);
      return mutateSettingsAction(h, rt.emit, actionId, (f) => Object.assign(f, { workspaceResult: cp(res) }) && void (f.view.status = "applied"));
    }
    return;
  }
  let applied: KuloDurableSettings | undefined;
  let registration: StoredSettingsAction | undefined;
  let cleanupPid: string | undefined;
  await commitSettingsDoc(h, async (state, tx) => {
    const action = findAct(state, actionId);
    if (!action) throw new Error("操作不存在。");
    const view = action.view;
    if (view.clientId && view.clientId !== clientId) throw new Error(OTHER_BROWSER);
    if (action.review?.principal && action.review.principal !== rt.principal(clientId)) throw new Error(OTHER_BROWSER);
    if (decision === "confirm" && action.cleanupPending && action.removedProviderId) return void (cleanupPid = action.removedProviderId);
    if (decision === "reject" && action.cleanupPending) throw new Error("连接已移除，请重试确认以完成认证清理。");
    if (view.kind !== "settings") {
      if (view.kind === "appearance-customization" && !rt.client(clientId)) throw new Error("原窗口尚未连接，请重新加载后继续。");
      const isApp = view.kind === "appearance" || view.kind === "appearance-customization";
      if (decision === "reject" && view.status === "pending") view.status = "rejected";
      else if (decision === "undo" && isApp && view.status === "applied" && view.canUndo) Object.assign(view, { status: "undone", canUndo: false });
      else if (view.status === "pending" && (decision === "client-applied" || decision === "client-failed")) {
        if (view.fromMainChat && view.kind === "navigate") return void (state.actions = state.actions.filter((i) => i.view.id !== actionId));
        Object.assign(view, decision === "client-applied" ? { status: "applied", canUndo: isApp } : { status: "failed", error: error?.slice(0, 300) || "操作未完成" });
      }
      return;
    }
    if (decision === "reject" && view.status === "pending") return void (view.status = "rejected");
    const undo = decision === "undo" && view.status === "applied" && view.canUndo;
    const confirm = decision === "confirm" && view.status === "pending" && view.requiresConfirmation;
    if (!undo && !confirm) return;
    // A card saved by the previous release may still be dismissed or read.
    // Confirmation and undo both write settings, even without a new tool call.
    if (action.block === "roles") throw new Error(legacyRoleMessage);
    if (confirm) checkReview(action, state.conversationId, rt.principal(clientId));
    rt.assertWritable(action.block!, clientId);
    const doc = await tx.doc(KuloSettingsDoc);
    const block = action.block!;
    if (confirm && doc.revisions[block] !== action.revision) throw new Error("设置已发生变化，请重新发起操作。");
    if (action.review?.registration) {
      if (!confirm) throw new Error("请在模型设置中管理连接。");
      view.status = "submitted";
      registration = cp(action);
      return;
    }
    applyReviewedSettings(doc, action, undo);
    state.observedRevisions[block] = doc.revisions[block];
    view.status = undo ? "undone" : "applied";
    view.canUndo = !undo && !action.removedProviderId;
    if (action.removedProviderId && !undo) {
      action.cleanupPending = true;
      cleanupPid = action.removedProviderId;
    }
    applied = cp(doc) as KuloDurableSettings;
  });
  if (applied) await rt.host.applied(applied);
  if (registration) {
    try { await completeSettingsChange(rt.host, registration); }
    finally { await rt.emit(); }
    return;
  }
  if (cleanupPid) {
    try {
      await rt.host.removeProviderAuth(cleanupPid);
      return mutateSettingsAction(h, rt.emit, actionId, (a) => {
        a.cleanupPending = false;
        a.view.status = "applied";
        delete a.view.error;
      });
    } catch (cause) {
      const msg = "连接已移除，认证清理失败。请重试确认。";
      await mutateSettingsAction(h, rt.emit, actionId, (a) => Object.assign(a.view, { status: "pending", error: msg }));
      throw new Error(msg, { cause });
    }
  }
  await rt.emit();
}
