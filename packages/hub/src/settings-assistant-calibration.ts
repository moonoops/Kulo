import * as P from "@kulo/protocol";
import { asRecord, compact } from "./core/validation.js";
import { validateConfigurationModel } from "./model-configuration.js";
import { supportsNativeWebSearch } from "./model-native-tools.js";
import * as PC from "./provider-connections.js";
import { sanitizeCustomModelList } from "./settings.js";

export const BLOCK_MODULE: Record<P.SettingsBlockName, P.SettingsAssistantModule> = {
  model: "models", executor: "workers", roles: "workers", presentation: "identity", memory: "identity", identity: "identity",
};
export const SECTION_BLOCKS: Partial<Record<string, readonly P.SettingsBlockName[]>> = {
  current: ["model", "executor", "roles", "memory", "identity", "presentation"],
  models: ["model"], workers: ["executor", "roles"], identity: ["memory", "identity", "presentation"],
};
const BLOCK_FIELDS: Partial<Record<P.SettingsBlockName, readonly string[]>> = {
  model: ["defaultProvider", "defaultModel", "thinkingLevel"],
  executor: ["maxConcurrentWorkers", "maxSubagentsPerTicket", "watchdogMinutes", "paused", "completedTaskDisplayHours", "autoArchiveEnabled", "autoArchiveDays"],
  presentation: ["agentName"],
};
const FIELD_LABELS: Record<string, string> = {
  defaultProvider: "默认供应商", defaultModel: "默认模型", thinkingLevel: "思考强度",
  maxConcurrentWorkers: "并发上限", maxSubagentsPerTicket: "子智能体上限", watchdogMinutes: "巡检超时", paused: "暂停新任务",
  completedTaskDisplayHours: "已完成任务显示时长", autoArchiveEnabled: "自动归档", autoArchiveDays: "未活动天数",
  agentName: "智能体名称", enabled: "启用", label: "名称", whenToUse: "适用任务", prompt: "角色指令",
  readOnly: "只读", allowSubagents: "允许子智能体", provider: "供应商", modelId: "模型",
};
const BOOL_FIELDS = new Set(["enabled", "readOnly", "allowSubagents", "paused", "autoArchiveEnabled"]);
const NUM_FIELDS = new Set(["maxConcurrentWorkers", "maxSubagentsPerTicket", "watchdogMinutes", "completedTaskDisplayHours", "autoArchiveDays"]);

const displayVal = (v: unknown, name?: string) =>
  name === "completedTaskDisplayHours" ? (v === null ? "一直显示" : `${v === undefined ? 3 : v} 小时`)
  : name === "autoArchiveDays" ? `${v === undefined ? 7 : v} 天`
  : v == null || v === "" ? "未设置" : typeof v === "boolean" ? (v ? "开启" : "关闭") : String(v);

export const formatSettingsChangeLine = (block: P.SettingsBlockName, roles: Record<string, P.RolePreset>, key: string, before: unknown, after: unknown) => {
  const leaf = key.split(".").at(-1)!;
  const prefix = block === "roles" ? `${roles[key.split(".")[0]!]?.label ?? "角色"} · ` : "";
  return `${prefix}${FIELD_LABELS[leaf] ?? key}：${displayVal(before, leaf)} → ${displayVal(after, leaf)}`;
};

export function parseSettingsUpdateChanges(block: P.SettingsBlockName, rawChanges: string, roles: Record<string, P.RolePreset>) {
  if (rawChanges.length > 8000) throw new Error("设置变更过长。");
  const changes = asRecord(JSON.parse(rawChanges));
  if (!changes || !Object.keys(changes).length) throw new Error("无效的设置变更。");
  for (const [key, value] of Object.entries(changes)) {
    const ok = block === "roles"
      ? /^[a-zA-Z0-9_-]+\.(?:label|whenToUse|prompt|enabled|readOnly|allowSubagents|provider|modelId|thinkingLevel)$/.test(key)
      : BLOCK_FIELDS[block]?.includes(key);
    if (!ok || key.split(".").some((p) => p === "__proto__" || p === "constructor" || p === "prototype")) {
      throw new Error("该设置请通过页面中的专用操作修改。");
    }
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) {
      throw new Error("设置值必须为文本、数字或开关。");
    }
    const name = key.split(".").at(-1)!;
    if (value === null) {
      if (block === "executor" && name === "completedTaskDisplayHours") continue;
      throw new Error("设置值不能为空。");
    }
    const expected = BOOL_FIELDS.has(name) ? "boolean" : NUM_FIELDS.has(name) ? "number" : "string";
    if (typeof value !== expected || (typeof value === "number" && !Number.isFinite(value))) {
      throw new Error(`设置字段 ${FIELD_LABELS[name] ?? name} 的类型无效。`);
    }
  }
  if (block === "roles" && Object.keys(changes).some((k) => roles[k.split(".")[0]!]?.external)) {
    throw new Error("外部智能体请使用当前智能体页面的专用接入工具修改。");
  }
  return changes;
}

export function validateSettingsModelChange(
  block: "model" | "roles", changes: Record<string, unknown>, defaults: P.ModelGatewayConfig,
  roles: Record<string, P.RolePreset>, providers: readonly P.ProviderCatalogItem[],
) {
  const check = (pid: string | undefined, mid: string, thinking?: string) => {
    if (!mid) {
      if (thinking && thinking !== "auto") throw new Error("请先选择模型再调整思考强度。");
      if (pid && !providers.some((e) => e.id === pid)) throw new Error("供应商不存在。");
      return;
    }
    const effId = pid || (!defaults.gatewayDisabled ? "kulo-gateway" : "");
    const p = effId ? providers.find((e) => e.id === effId) : undefined;
    const m = p?.models.find((e) => e.id === mid);
    if (!p || !m) throw new Error("请选择已有连接中的有效模型；新模型请先通过模型配置卡片添加并保存。");
    if (!p.authenticated) throw new Error("请先在模型连接中完成认证。");
    if (thinking && thinking !== "auto" && !m.supportedThinkingLevels.includes(thinking)) throw new Error("所选模型不支持这个思考强度。");
  };
  if (block === "model") {
    return check(
      (changes.defaultProvider ?? defaults.defaultProvider) as string | undefined,
      (changes.defaultModel ?? defaults.defaultModel) as string,
      changes.thinkingLevel as string | undefined,
    );
  }
  const roleIds = new Set(
    Object.keys(changes).filter((k) => /\.(?:provider|modelId|thinkingLevel)$/.test(k)).map((k) => k.split(".")[0]!),
  );
  for (const rid of roleIds) {
    const role = roles[rid];
    if (!role) throw new Error("角色不存在。");
    check(
      ((changes[`${rid}.provider`] ?? role.provider) as string | undefined) || defaults.defaultProvider,
      ((changes[`${rid}.modelId`] ?? role.modelId) as string | undefined) || defaults.defaultModel,
      changes[`${rid}.thinkingLevel`] as string | undefined,
    );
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
  const batch = (ids: readonly string[], opts: { api: P.CustomProviderApi; providerId?: string; preset?: string; baseUrl?: string; byId?: Map<string, P.CustomModelConfig> }) =>
    Promise.all(ids.slice(0, 64).map(async (modelId) => {
      const res = await deps.resolve(compact({ modelId, api: opts.api, providerId: opts.providerId, preset: opts.preset, baseUrl: opts.baseUrl || undefined }));
      return compact({ id: modelId, current: opts.byId?.get(modelId), recommended: res.model, allowedThinkingWireValues: res.allowedThinkingWireValues, nativeSearchAllowed: res.nativeSearchAllowed });
    }));
  const resolveConn = async (p: { providerId: string; name: string; api: P.CustomProviderApi; preset?: string; baseUrl?: string; models: P.CustomModelConfig[]; requestedIds?: string[] }) =>
    compact({
      providerId: p.providerId, name: deps.redact(p.name), api: p.api, preset: p.preset,
      models: await batch(p.requestedIds?.length ? p.requestedIds : p.models.map((i) => i.id), { api: p.api, providerId: p.providerId, preset: p.preset, baseUrl: p.baseUrl, byId: new Map(p.models.map((i) => [i.id, i])) }),
    });
  if (input.providerId) {
    const pid = input.providerId.trim();
    const conn = PC.findProviderConnection(modelConfig, pid, catalog, { allowDisabledGateway: true, allowEmptySubscription: true });
    if (!conn) throw new Error(`未找到模型连接「${pid}」。`);
    const api = conn.kind === "subscription" && input.api ? (catalog.find((i) => i.id === pid)?.models[0]?.api as P.CustomProviderApi | undefined) ?? input.api : conn.api;
    return compact({ registry, connections: [await resolveConn({ ...conn, api, requestedIds: input.modelIds })] });
  }
  if (input.modelIds?.length) {
    const api = input.api ?? "openai-responses";
    return compact({ registry, api, preset: input.preset, models: await batch(input.modelIds, { api, preset: input.preset }) });
  }
  return compact({ registry, connections: await Promise.all(PC.listConfiguredProviderConnections(modelConfig, catalog).map(resolveConn)) });
}

export function parseModelCalibrationUpdates(raw: string, redact: (text: string) => string): P.ModelCalibrationProviderUpdate[] {
  if (typeof raw !== "string" || raw.length > 64_000) throw new Error("模型校准参数无效或过长。");
  if (redact(raw) !== raw) throw new Error("模型校准参数包含受保护内容，已拒绝写入；密钥请通过专用保密输入提供。");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("模型校准参数必须为有效的 JSON 数组。"); }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > 32) throw new Error("请提供至少 1 个（最多 32 个）需要校准的连接。");
  const seenP = new Set<string>();
  return parsed.map((entry) => {
    const r = asRecord(entry);
    if (!r) throw new Error("每个连接的校准项必须为对象。");
    const pid = typeof r.providerId === "string" ? r.providerId.trim() : "";
    if (!pid || seenP.has(pid)) throw new Error("连接标识无效或存在重复连接。");
    seenP.add(pid);
    if (!Array.isArray(r.models) || !r.models.length || r.models.length > 128) throw new Error(`连接「${pid}」缺少有效的模型更新列表。`);
    const seenM = new Set<string>();
    const models = r.models.map((m) => {
      const mr = asRecord(m);
      if (!mr) throw new Error("每个模型的校准项必须为对象。");
      const id = typeof mr.id === "string" ? mr.id.trim() : "";
      if (!id || seenM.has(id)) throw new Error(`连接「${pid}」中存在无效或重复的模型 ID。`);
      seenM.add(id);
      const patch = asRecord(mr.patch);
      if (!patch || !Object.keys(patch).length) throw new Error(`模型「${id}」缺少有效的参数修改项。`);
      const bad = Object.keys(patch).filter((k) => !PC.MODEL_PATCH_FIELDS.has(k));
      if (bad.length) {
        throw new Error(`模型校准仅允许修改已有模型的公开参数，不允许修改字段：${bad.join("、")}。连接地址、协议与密钥请使用模型配置卡片。`);
      }
      return { id, patch: PC.clonePlain(patch as P.ModelCalibrationProviderUpdate["models"][number]["patch"]) };
    });
    return { providerId: pid, models };
  });
}

const fmtTok = (n?: number) => (n === undefined ? "默认" : n >= 1000 ? `${Math.round(n / 1000).toLocaleString("en-US")}K` : String(n));
const descThink = (m: P.CustomModelConfig) =>
  m.reasoning === false || m.thinkingEnabled === false ? "关闭"
  : m.thinkingLevels?.length ? m.thinkingLevels.map((l) => l.value).join("/")
  : m.thinkingLevelMap ? Object.entries(m.thinkingLevelMap).filter(([, v]) => typeof v === "string").map(([k]) => k).join("/") || (m.reasoning ? "开启" : "默认")
  : m.reasoning ? "开启" : "默认";

function describeDiff(pName: string, a: P.CustomModelConfig, b: P.CustomModelConfig): string | null {
  const mods = (m: P.CustomModelConfig) => (m.modalities ?? (m.vision ? ["text", "image"] : ["text"])).join("/");
  const rows: [boolean, string][] = [
    [a.contextWindow !== b.contextWindow, `上下文 ${fmtTok(a.contextWindow)} → ${fmtTok(b.contextWindow)}`],
    [a.maxTokens !== b.maxTokens, `最大输出 ${fmtTok(a.maxTokens)} → ${fmtTok(b.maxTokens)}`],
    [mods(a) !== mods(b), `模态 ${mods(a)} → ${mods(b)}`],
    [descThink(a) !== descThink(b), `思考档位 ${descThink(a)} → ${descThink(b)}`],
    [(a.nativeTools?.webSearch === true) !== (b.nativeTools?.webSearch === true), `原生搜索 ${a.nativeTools?.webSearch ? "开启" : "关闭"} → ${b.nativeTools?.webSearch ? "开启" : "关闭"}`],
    [a.purpose !== b.purpose, `类型 ${a.purpose ?? "chat"} → ${b.purpose ?? "chat"}`],
    [Boolean(b.name && a.name !== b.name), `名称 ${a.name ?? a.id} → ${b.name}`],
  ];
  const parts = rows.filter(([diff]) => diff).map(([, text]) => text);
  if (!parts.length) { if (JSON.stringify(a) === JSON.stringify(b)) return null; parts.push("已更新模型参数"); }
  return `${pName} · ${b.id}：${parts.join("；")}`;
}

export function applyCalibrationUpdatesToModelConfig(
  next: P.ModelGatewayConfig, updates: readonly P.ModelCalibrationProviderUpdate[],
  catalog: readonly P.ProviderCatalogItem[], isOfficialNativeSearchAllowed?: (providerId: string) => boolean,
) {
  const touchedKeys = new Set<string>();
  const changes: string[] = [];
  const changedProviders = new Set<string>();
  let changedModels = 0;
  for (const { providerId, models } of updates) {
    const conn = PC.findProviderConnection(next, providerId, catalog, { allowDisabledGateway: true });
    if (!conn) throw new Error(`未找到可校准的连接「${providerId}」；新增连接请使用模型配置卡片。`);
    const searchOk = conn.kind !== "gateway" && Boolean(isOfficialNativeSearchAllowed?.(providerId)) && supportsNativeWebSearch(conn.api, { baseUrl: conn.baseUrl, provider: providerId });
    for (const { id: mid, patch } of models) {
      const idx = conn.models.findIndex((i) => i.id === mid);
      if (idx < 0) throw new Error(`连接「${conn.name}」中不存在已添加的模型「${mid}」；添加新模型请使用模型配置卡片。`);
      const before = PC.clonePlain(conn.models[idx]!);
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
      const isDefault = (next.defaultProvider === providerId || (!next.defaultProvider && providerId === "kulo-gateway"))
        && next.defaultModel === mid;
      if (isDefault && P.isConversationModel(sanitized)) {
        const allowed = sanitized.reasoning === false || sanitized.thinkingEnabled === false
          ? ["off"]
          : sanitized.thinkingLevels?.map((l) => l.id);
        if (allowed?.length && !allowed.includes(next.thinkingLevel)) {
          next.thinkingLevel = allowed.includes("medium") ? "medium" : allowed[0]!;
          touchedKeys.add("thinkingLevel");
        }
      }
    }
  }
  return { touchedKeys, changes, changedProviders, changedModels };
}
