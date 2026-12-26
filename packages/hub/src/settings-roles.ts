import { resolveEffectiveMainBrainPosture } from "./main-brain-posture.js";
import { isDeepStrictEqual } from "node:util";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { oauthAccountBase } from "./subscription-accounts.js";
import * as P from "@kulo/protocol";
import { AgentRoutingError, assertAgentDefaultScopes, normalizeAgentDispatchPolicy } from "./agent-routing.js";
import { DEFAULT_COMPACTION_CONFIG, parseThinking } from "./config.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import { invalidateClientVerification, sameClientBinding } from "./external-client-evidence.js";
import * as PC from "./provider-connections.js";

export const VALID_THINKING_KEYS = PC.THINKING_MAP_KEYS;
function err(message: string, status: 400 | 403 | 409 = 400): never { PC.settingsErr(message, status); }

export interface RoleSettingsTarget {
  roles: Record<string, P.RolePreset>; externalClients?: Record<string, P.ExternalClientConnection>; model: P.ModelGatewayConfig;
  rolesMigratedV2?: boolean; rolesMigratedV3?: boolean; rolesMigratedV4?: boolean; rolesMigratedV5?: boolean;
  googleXhighMigratedV1?: boolean; snapshots?: Array<{ previousState?: { roles?: Record<string, P.RolePreset> } }>;
}
export interface RolesBlockUpdateOptions {
  externalAgents?: boolean; clientModels?: Record<string, P.ExternalAgentModelInfo[]>;
  clientPatches?: Record<string, Partial<P.ExternalClientConnection>>; upsertClients?: Record<string, P.ExternalClientConnection>;
  removeClientIds?: readonly string[]; summaryOverride?: string; hasModel?: (provider: string, modelId: string) => boolean;
}

const BUILTINS = new Map(builtinProviders().map((p) => [p.id, p]));
const EXT_BINDING_KEYS = new Set([
  "kind", "envId", "executable", "acpArgs", "agentRef", "cdpUrl", "experimental", "version", "verifiedAt", "capabilities",
  "executionPlane", "bridgeTransport", "endpointUrl", "webhookRef", "credentialRef", "bridgeAccountId", "privacyTier",
]);
const SAFE_VAULT_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,199}$/;
const SAFE_BRIDGE_ACCOUNT_RE = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/;
const CAP_BOOL_KEYS = ["resume", "cancel", "models", "permissions", "collaboration"] as const;
const CAP_ALL_KEYS = new Set<string>([...CAP_BOOL_KEYS, "terminalEvidence", "mainBrain"]);
const LEGACY_IDS = new Set(["architect", "engineer", "writer", "scout", "coder", "checker", "designer", "reviewer", "explorer"]);
const LEGACY_MAP: Readonly<Record<string, string>> = { coder: "engineer", checker: "reviewer", scout: "explorer" };
const GOOGLE_XHIGH_RE = /^gemini-4-(?:neon|hydrogen)(?:$|[-@])/i;
const BASE_EFFORTS = new Set(["off", "minimal", "low", "medium", "high"]);

const stripBundledClaude = <T extends { kind: string; executable?: string }>(t: T): T => {
  if (t.kind === "claude-code" && P.isBundledClaudeSdkExecutable(t.executable)) delete t.executable;
  return t;
};

function parseRoleThinking(raw: unknown, fallback: P.RoleThinkingEffort = "auto"): P.RoleThinkingEffort {
  if (raw === "auto") return "auto";
  const t = typeof raw === "string" ? raw.trim() : "";
  return t ? parseThinking(t, fallback === "auto" ? "medium" : fallback) : fallback;
}

function parseExternalEffortToken(raw: unknown, msg: string, allowDefault = false): string | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== "string") err(msg);
  const c = raw.trim();
  if (!c || c === "auto" || (allowDefault && c === "__client_default__")) return undefined;
  if (!PC.EFFORT_TOKEN_RE.test(c)) err(msg);
  return c;
}

export const configuredModel = (cfg: P.ModelGatewayConfig, provider: string | undefined, modelId: string) =>
  PC.findConfiguredModel(cfg, provider, modelId);

export const isValidThinkingSelection = (m: P.CustomModelConfig | undefined, sel: string): boolean =>
  m?.thinkingLevels?.length ? m.thinkingLevels.some((o) => o.id === sel) : VALID_THINKING_KEYS.includes(sel as P.BuiltinThinkingEffort);

export function normalizeCompactionConfig(raw: unknown, fb = DEFAULT_COMPACTION_CONFIG): P.CompactionConfig {
  const o = asRecord(raw);
  if (!o) return { ...fb };
  return {
    enabled: o.enabled !== undefined ? Boolean(o.enabled) : fb.enabled,
    reserveTokens: PC.clampInt(o.reserveTokens, fb.reserveTokens, 1024, 256_000),
    keepRecentTokens: PC.clampInt(o.keepRecentTokens, fb.keepRecentTokens, 2048, 512_000),
    backgroundTokens: o.backgroundTokens === 0 ? 0 : PC.clampInt(o.backgroundTokens, fb.backgroundTokens, 4096, 1_000_000),
  };
}

// Keep all member and legacy selections readable when hydrating stored settings.
const CHAT_KINDS: ReadonlySet<P.ExternalAgentKind> = new Set(P.EXTERNAL_CHAT_KINDS);
const MAIN_BRAIN_POSTURES = new Set<P.MainBrainPosture>(["isolated_brain", "federated_os"]);

function resolveMainBrainKind(rawProvider: unknown): P.ExternalAgentKind | undefined {
  if (typeof rawProvider !== "string") return undefined;
  const trimmed = rawProvider.trim();
  const parsed = P.parseMainBrainProviderId(trimmed);
  if (parsed && CHAT_KINDS.has(parsed)) return parsed;
  return CHAT_KINDS.has(trimmed as P.ExternalAgentKind) ? (trimmed as P.ExternalAgentKind) : undefined;
}

export function parseMainBrainConfig(
  raw: unknown,
  opts?: { preserveStoredPosture?: boolean },
): P.MainBrainConfig | undefined {
  if (raw == null) return undefined;
  const r = asRecord(raw);
  if (!r) err("主对话模型配置无效。");
  if (Object.keys(r).some((k) => k !== "provider" && k !== "clientId" && k !== "modelId" && k !== "thinkingLevel" && k !== "posture" && k !== "postureExplicit")) {
    err("主对话模型配置包含无效字段。");
  }
  const kind = resolveMainBrainKind(r.provider);
  if (!kind) err("不支持的主对话模型供应商。");
  const clientId = r.clientId;
  if (kind === "codex" && !clientId) err("请选择已验证可对话的 Codex 设备。");
  if (clientId !== undefined && (typeof clientId !== "string" || !/^[A-Za-z0-9._:-]{1,180}$/.test(clientId))) {
    err("所选 AI 连接无效，请重新选择。");
  }
  const modelId = PC.checkPublicText(r.modelId, 200);
  if (!modelId) err("请填写有效的主对话模型 ID。");
  let thinkingLevel: P.ThinkingEffort = "medium";
  if (r.thinkingLevel !== undefined) {
    const t = typeof r.thinkingLevel === "string" ? r.thinkingLevel.trim() : "";
    if (!t || t === "auto" || !PC.EFFORT_TOKEN_RE.test(t)) err("主对话模型的思考强度无效。");
    thinkingLevel = t as P.ThinkingEffort;
  }
  let posture: P.MainBrainPosture | undefined;
  let postureExplicit = false;
  if (r.postureExplicit !== undefined && typeof r.postureExplicit !== "boolean") {
    err("主对话模型的运行姿态无效。");
  }
  if (r.posture !== undefined) {
    if (typeof r.posture !== "string" || !MAIN_BRAIN_POSTURES.has(r.posture as P.MainBrainPosture)) {
      err("主对话模型的运行姿态无效。");
    }
    posture = r.posture as P.MainBrainPosture;
    postureExplicit = opts?.preserveStoredPosture ? r.postureExplicit === true : r.postureExplicit !== false;
  } else if (r.postureExplicit === true) {
    err("主对话模型的运行姿态无效。");
  }
  return compact({
    provider: P.mainBrainProviderId(kind), modelId, thinkingLevel, posture: resolveEffectiveMainBrainPosture(kind, posture, postureExplicit),
    clientId, postureExplicit: postureExplicit ? true as const : undefined,
  });
}

export const RESELECT_KULO_MODEL = "请为 Kulo 重新选择直连模型、Pi 或 Antigravity。";

export function validateMainBrainConfig(mainBrain: P.MainBrainConfig | undefined, clientsMap?: Readonly<Record<string, P.ExternalClientConnection>>, agentId = "kulo") {
  if (!mainBrain) return;
  const parsed = parseMainBrainConfig(mainBrain)!;
  const kind = P.parseMainBrainProviderId(parsed.provider)!;
  if (agentId === "kulo" && !P.isKuloMainBrainKind(kind)) err(RESELECT_KULO_MODEL);
  const label = P.EXTERNAL_CLIENT_KIND_LABELS[kind] ?? kind;
  if (kind === "pi" && !P.isPiModelId(parsed.modelId)) err("请重新选择 Pi 目录中的供应商和型号。");
  if (kind === "pi" && !P.FALLBACK_EXTERNAL_EFFORTS.pi!.includes(parsed.thinkingLevel)) err("请选择 Pi 支持的思考强度。");
  const clients = Object.values(clientsMap ?? {}).filter((c) => c.kind === kind && (!parsed.clientId || parsed.clientId === c.id));
  if (parsed.clientId) {
    const selected = clients[0];
    if (clients.length !== 1 || !selected || clientsMap?.[parsed.clientId] !== selected || !P.verifiedChatModel(selected, parsed)) {
      err("所选设备上的 AI 或型号尚未验证，请重新连接。");
    }
  }
  if (!clients.length) err(`请先在「模型 & 订阅 → 第三方 Agent 客户端」连接 ${label}。`);
  if (!clients.some((c) => (c.models?.length ?? 0) > 0)) err("所选设备上的 AI 或型号尚未验证，请重新连接。");
  const matched = clients.flatMap((c) => { const m = (c.models ?? []).find((i) => i.id === parsed.modelId); return m ? [{ c, m }] : []; });
  if (!matched.length) err(`${label} 客户端中不存在模型「${parsed.modelId}」。`);
  if (!matched.some(({ c }) => P.verifiedChatModel(c, { ...parsed, clientId: c.id }))) err("所选设备上的 AI 或型号尚未验证，请重新连接。");
  let hasUnknown = false; let hasSupported = false;
  const supported = new Set<string>();
  for (const { c, m } of matched) {
    const policy = P.resolveExternalModelEffortPolicy(m, kind, c.models);
    if (policy.capability === "supported") { hasSupported = true; policy.efforts.forEach((e) => supported.add(e)); }
    else if (policy.capability === "unknown") hasUnknown = true;
  }
  if (!hasUnknown && ((hasSupported && !supported.has(parsed.thinkingLevel)) || (!hasSupported && parsed.thinkingLevel !== "off"))) {
    err(`模型「${parsed.modelId}」不支持思考强度「${parsed.thinkingLevel}」。`);
  }
}

export function resolveMainBrainBlockUpdate(
  val: Record<string, unknown>, prev: P.MainBrainConfig | undefined, clients?: Readonly<Record<string, P.ExternalClientConnection>>,
): P.MainBrainConfig | undefined {
  const hasExplicit = Object.hasOwn(val, "mainBrain");
  let next = hasExplicit
    ? parseMainBrainConfig(val.mainBrain)
    : (prev && (!P.isKuloMainBrainProvider(prev.provider) || (val.defaultProvider === undefined && val.defaultModel === undefined))
      ? parseMainBrainConfig(prev, { preserveStoredPosture: true }) : undefined);
  const prevNorm = prev ? (() => { try { return parseMainBrainConfig(prev, { preserveStoredPosture: true }); } catch { return prev; } })() : undefined;
  const pubShape = (m: P.MainBrainConfig | undefined) => (m ? (({ postureExplicit: _pe, ...rest }) => rest)(m) : undefined);
  const unchanged = Boolean(next && prevNorm && isDeepStrictEqual(pubShape(next), pubShape(prevNorm)));
  if (unchanged && next && prevNorm && !prevNorm.postureExplicit && (asRecord(val.mainBrain)?.postureExplicit !== true)) {
    next = pubShape(next);
  }
  if (next && hasExplicit && (!unchanged || !P.isKuloMainBrainProvider(next.provider))) validateMainBrainConfig(next, clients);
  return next;
}

export function assertConversationModelSelection(cfg: P.ModelGatewayConfig, provider: string | undefined, modelId: string) {
  if (P.isMainBrainProviderId(provider)) err("主对话引擎不能直接设为默认 API 供应商，请使用 mainBrain 配置。");
  if (!modelId) return;
  const purpose = P.inferModelPurpose(configuredModel(cfg, provider, modelId) ?? { id: modelId });
  if (purpose === "image") err(`模型「${modelId}」用于图像生成，请在工具技能的图像能力中配置。`);
  if (purpose === "embedding" || purpose === "rerank") err(`模型「${modelId}」是向量或重排模型，请在记忆设置中配置，不能设为默认对话或智能体模型。`);
  if (purpose !== "chat") err(`模型「${modelId}」是语音或实时通话模型，不能设为默认对话或智能体模型。`);
}

function parseRoleEscalationModel(raw: unknown, roleId: string): P.RoleEscalationModel | undefined {
  if (raw == null) return undefined;
  const r = asRecord(raw);
  if (!r) err(`角色 "${roleId}" 的遇卡升级模型配置无效。`);
  if (Object.keys(r).some((k) => k !== "provider" && k !== "modelId" && k !== "thinkingLevel")) err(`角色 "${roleId}" 的遇卡升级模型包含无效字段。`);
  const provider = typeof r.provider === "string" ? r.provider.trim() : "";
  const modelId = typeof r.modelId === "string" ? r.modelId.trim() : "";
  if (!provider && !modelId) return undefined;
  if (!provider || !modelId) err(`角色 "${roleId}" 的遇卡升级模型必须同时指定服务商和模型 ID。`);
  if (provider.length > 120 || /[\x00-\x1f]/.test(provider) || modelId.length > 200 || /[\x00-\x1f]/.test(modelId)) {
    err(`角色 "${roleId}" 的遇卡升级模型标识格式无效。`);
  }
  const thinkingLevel = r.thinkingLevel != null && String(r.thinkingLevel).trim() !== "" ? parseRoleThinking(r.thinkingLevel, "auto") : undefined;
  return compact({ provider, modelId, thinkingLevel });
}

function assertValidEscalationModel(
  cfg: P.ModelGatewayConfig, esc: P.RoleEscalationModel, roleId: string, hasModel?: (p: string, m: string) => boolean,
) {
  const provider = esc.provider.trim();
  const modelId = esc.modelId.trim();
  assertConversationModelSelection(cfg, provider, modelId);
  if (hasModel?.(provider, modelId)) return;
  if (provider === PC.KULO_GATEWAY_PROVIDER_ID && cfg.gatewayDisabled) {
    err(`默认网关已停用，角色 "${roleId}" 不能使用「${provider}/${modelId}」作为遇卡升级模型。`);
  }
  const conn = PC.findProviderConnection(cfg, provider);
  const builtin = BUILTINS.get(oauthAccountBase(provider) ?? provider);
  if (!conn && !builtin) err(`角色 "${roleId}" 的遇卡升级模型指向了不存在的服务商「${provider}」。`);
  const inConn = Boolean(conn?.models.some((m) => m.id === modelId));
  const inBuiltin = Boolean(builtin?.getModels().some((m) => m.id === modelId));
  const matchesDef = PC.effectiveDefaultProvider(cfg) === provider && cfg.defaultModel.trim() === modelId;
  if (inConn || inBuiltin || ((conn?.kind === "gateway" || (!conn && builtin)) && matchesDef)) return;
  if (conn?.kind === "gateway") err(`角色 "${roleId}" 的遇卡升级模型「${provider}/${modelId}」不存在。`);
  err(`${conn?.kind === "subscription" ? "订阅" : ""}服务商「${provider}」中不存在遇卡升级模型「${modelId}」。`);
}

export function cleanupRemovedRoleModels(roles: Record<string, P.RolePreset>, prev: P.ModelGatewayConfig, next: P.ModelGatewayConfig): boolean {
  let changed = false;
  const isRemoved = (provider?: string, modelId?: string): boolean => {
    if (!provider && !modelId) return false;
    if (!provider) return PC.effectiveDefaultProvider(prev) === PC.KULO_GATEWAY_PROVIDER_ID && Boolean(next.gatewayDisabled);
    if (provider === PC.KULO_GATEWAY_PROVIDER_ID && next.gatewayDisabled) return true;
    const pc = PC.findProviderConnection(prev, provider);
    if (!pc) return false;
    const nc = PC.findProviderConnection(next, provider);
    if (!nc) return pc.kind !== "subscription";
    return Boolean(modelId && pc.models.some((m) => m.id === modelId) && !nc.models.some((m) => m.id === modelId && P.isConversationModel(m)));
  };
  for (const r of Object.values(roles)) {
    if (r.external) continue;
    if (isRemoved(r.provider?.trim(), r.modelId?.trim())) { delete r.provider; delete r.modelId; r.thinkingLevel = "auto"; changed = true; }
    if (r.escalationModel && isRemoved(r.escalationModel.provider?.trim(), r.escalationModel.modelId?.trim())) { delete r.escalationModel; changed = true; }
  }
  return changed;
}

export function normalizeRoleThinkingSelections(roles: Record<string, P.RolePreset>, cfg: P.ModelGatewayConfig): boolean {
  let changed = false;
  const norm = (provider: string | undefined, modelId: string, level: P.RoleThinkingEffort): P.RoleThinkingEffort => {
    const m = configuredModel(cfg, provider, modelId);
    return m?.reasoning === false || m?.thinkingEnabled === false ? "off" : isValidThinkingSelection(m, level) ? level : "auto";
  };
  for (const r of Object.values(roles)) {
    if (r.external) continue;
    if (r.thinkingLevel && r.thinkingLevel !== "auto") {
      const next = norm(r.provider, r.modelId || cfg.defaultModel, r.thinkingLevel);
      if (r.thinkingLevel !== next) { r.thinkingLevel = next; changed = true; }
    }
    if (r.escalationModel?.thinkingLevel && r.escalationModel.thinkingLevel !== "auto") {
      const next = norm(r.escalationModel.provider, r.escalationModel.modelId, r.escalationModel.thinkingLevel);
      if (r.escalationModel.thinkingLevel !== next) { r.escalationModel.thinkingLevel = next; changed = true; }
    }
  }
  return changed;
}

function normalizeExternalRoleThinkingSelections(roles: Record<string, P.RolePreset>, clients?: Record<string, P.ExternalClientConnection>): boolean {
  let changed = false;
  for (const r of Object.values(roles)) {
    if (!r.external || !r.thinkingLevel || r.thinkingLevel === "auto") continue;
    const cid = r.externalClientId?.trim() || P.externalClientConnectionId(r.external);
    const models = clients?.[cid]?.models ?? [];
    const mid = r.modelId?.trim() || "";
    const matched = mid ? models.find((m) => m.id === mid) : models.find((m) => m.isDefault);
    const policy = P.resolveExternalModelEffortPolicy(matched, r.external.kind, models);
    if (policy.capability === "unsupported" || (policy.capability === "supported" && !policy.efforts.includes(r.thinkingLevel))) {
      r.thinkingLevel = "auto"; changed = true;
    }
  }
  return changed;
}

const bindingFields = (s: P.ExternalAgentBinding) => compact({
  executable: s.executable && !(s.kind === "claude-code" && P.isBundledClaudeSdkExecutable(s.executable)) ? s.executable : undefined,
  acpArgs: s.kind === "acp" && s.acpArgs?.length ? [...s.acpArgs] : undefined,
  agentRef: s.agentRef || undefined, cdpUrl: s.cdpUrl || undefined, experimental: s.experimental,
  version: s.version || undefined, verifiedAt: s.verifiedAt, capabilities: s.capabilities ? PC.clonePlain(s.capabilities) : undefined,
  executionPlane: s.executionPlane, bridgeTransport: s.bridgeTransport,
  endpointUrl: s.endpointUrl || undefined, webhookRef: s.webhookRef || undefined,
  credentialRef: s.credentialRef || undefined, bridgeAccountId: s.bridgeAccountId || undefined,
  privacyTier: s.privacyTier,
});

export const bindingFromExternalClient = (c: P.ExternalClientConnection): P.ExternalAgentBinding =>
  ({ kind: c.kind, envId: c.envId, ...bindingFields(c) });

export function syncExternalClientsInSettings(
  doc: Pick<RoleSettingsTarget, "roles" | "externalClients">,
  clientModels?: Record<string, P.ExternalAgentModelInfo[]>, removeClientIds?: readonly string[],
  clientPatches?: Record<string, Partial<P.ExternalClientConnection>>, upsertClients?: Record<string, P.ExternalClientConnection>,
) {
  const ex = doc.externalClients ? PC.clonePlain(doc.externalClients) : {};
  for (const id of removeClientIds ?? []) delete ex[id];
  for (const [id, c] of Object.entries(upsertClients ?? {})) ex[id] = { ...stripBundledClaude(PC.clonePlain(c)), id };
  for (const c of Object.values(ex)) stripBundledClaude(c);
  for (const [id, patch] of Object.entries(clientPatches ?? {})) {
    if (ex[id]) ex[id] = stripBundledClaude({ ...ex[id]!, ...PC.clonePlain(patch), id: ex[id]!.id, kind: ex[id]!.kind, envId: ex[id]!.envId });
  }
  for (const c of Object.values(ex)) {
    if (c.kind !== "codex") delete c.accountRef;
    else if (c.accountRef !== undefined && (!P.isExternalAccountRef(c.accountRef) || !c.version?.trim())) {
      invalidateClientVerification(c, doc.roles);
    }
  }
  for (const r of Object.values(doc.roles)) {
    if (!r.external) continue;
    stripBundledClaude(r.external);
    const cid = r.externalClientId?.trim() || P.externalClientConnectionId(r.external);
    const prior = ex[cid];
    const supplied = clientModels?.[cid];
    // A role only carries the launch binding. It cannot supply or transfer account evidence.
    if (prior?.accountRef && (!sameClientBinding(prior, r.external)
      || prior.version !== r.external.version || prior.verifiedAt !== r.external.verifiedAt)) {
      invalidateClientVerification(prior, doc.roles);
    }
    ex[cid] = compact({
      id: cid, kind: r.external.kind, envId: r.external.envId,
      accountRef: prior?.accountRef,
      capabilityHints: prior && sameClientBinding(prior, r.external) && prior.version === r.external.version ? prior.capabilityHints : undefined,
      label: prior?.label ?? (r.external.kind === "acp" ? r.label : undefined),
      ...bindingFields(r.external), models: supplied ? PC.clonePlain(supplied) : (prior?.models ?? []),
      updatedAt: clientPatches?.[cid]?.updatedAt ?? (supplied ? Date.now() : prior?.updatedAt ?? Date.now()),
    });
  }
  if (Object.keys(ex).length) doc.externalClients = ex; else delete doc.externalClients;
}

function validateExternalBinding(raw: P.ExternalAgentBinding): P.ExternalAgentBinding {
  if (!isRecord(raw) || !(P.EXTERNAL_AGENT_KINDS as readonly unknown[]).includes(raw.kind)
    || !PC.checkPublicText(raw.envId, 200) || Object.keys(raw).some((k) => !EXT_BINDING_KEYS.has(k))) err("外部智能体连接配置无效。");
  const ext = stripBundledClaude({ ...raw });
  if (ext.executable !== undefined && (typeof ext.executable !== "string" || !ext.executable || !/^(?:\/|[A-Za-z]:[\\/])/.test(ext.executable) || /[\x00-\x1f]/.test(ext.executable))) {
    err("客户端路径必须是绝对路径。");
  }
  if (ext.acpArgs !== undefined) {
    const args = PC.checkAcpArgs(ext.acpArgs, ext.kind, (_c, m) => err(m));
    if (args) ext.acpArgs = args; else delete ext.acpArgs;
  }
  if (ext.kind === "acp") {
    if (!ext.executable) err("自定义 ACP 客户端必须指定绝对可执行文件路径。");
    if (P.isBlockedCustomAcpExecutableName(ext.executable)) err("自定义 ACP 客户端路径不能是通用 Shell、脚本解释器或包拉取执行器。");
    if (!P.isValidCustomAcpAgentRef(ext.agentRef)) err("自定义 ACP 客户端标识格式无效。");
  }
  if ((ext.experimental !== undefined && typeof ext.experimental !== "boolean")
    || (ext.agentRef !== undefined && PC.checkPublicText(ext.agentRef, 200) === null)
    || (ext.version !== undefined && PC.checkPublicText(ext.version, 200, false, true) === null)
    || (ext.verifiedAt !== undefined && (typeof ext.verifiedAt !== "number" || !Number.isFinite(ext.verifiedAt) || ext.verifiedAt <= 0))) {
    err("外部智能体连接信息无效。");
  }
  if (ext.cdpUrl !== undefined) {
    if (typeof ext.cdpUrl !== "string") err("实验调试地址无效。");
    PC.checkGrokCdpUrl(ext.cdpUrl, ext.kind, (_c, m) => err(m));
  }
  if (ext.executionPlane !== undefined && ext.executionPlane !== "env" && ext.executionPlane !== "hub") {
    err("外部智能体执行平面无效。");
  }
  if (ext.bridgeTransport !== undefined && ext.bridgeTransport !== "remote_bridge" && ext.bridgeTransport !== "local_cdp") {
    err("Personal Bridge 传输方式无效。");
  }
  if (ext.privacyTier !== undefined && ext.privacyTier !== "public_safe" && ext.privacyTier !== "enterprise_safe") {
    err("云端智能体隐私级别无效。");
  }
  if (ext.endpointUrl !== undefined) {
    const rawUrl = PC.checkPublicText(ext.endpointUrl, 2048);
    const parsed = rawUrl ? URL.parse(rawUrl) : null;
    if (!parsed || parsed.username || parsed.password || parsed.hash || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
      err("云端智能体接口地址无效。");
    }
    ext.endpointUrl = parsed.href;
  }
  for (const refKey of ["webhookRef", "credentialRef"] as const) {
    const val = ext[refKey];
    if (val !== undefined) {
      if (typeof val !== "string" || !SAFE_VAULT_REF_RE.test(val) || /^https?:/i.test(val)) {
        err("凭据或 Webhook 引用格式无效（禁止写入明文地址或密钥）。");
      }
    }
  }
  if (ext.bridgeAccountId !== undefined && (typeof ext.bridgeAccountId !== "string" || !SAFE_BRIDGE_ACCOUNT_RE.test(ext.bridgeAccountId))) {
    err("Personal Bridge 账号标识无效。");
  }
  if (P.isCloudExternalAgentKind(ext.kind)) {
    if (ext.envId !== P.HUB_REMOTE_ENV_ID) err("云端外部智能体必须绑定到 hub 控制面。");
    ext.executionPlane ??= "hub";
  }
  if (ext.executionPlane === "hub" && ext.envId !== P.HUB_REMOTE_ENV_ID) {
    err("Hub Remote Plane 绑定必须将 envId 固定为 hub。");
  }
  if (ext.capabilities !== undefined) {
    const c = ext.capabilities;
    if (!isRecord(c) || Object.keys(c).some((k) => !CAP_ALL_KEYS.has(k))
      || (c.mainBrain !== undefined && typeof c.mainBrain !== "boolean")
      || CAP_BOOL_KEYS.some((k) => typeof c[k] !== "boolean") || !["native", "observed", "none"].includes(c.terminalEvidence)) {
      err("外部智能体能力声明无效。");
    }
  }
  return ext;
}

export function applyRolesBlockUpdate(doc: RoleSettingsTarget, val: Record<string, unknown>, opts: RolesBlockUpdateOptions = {}): string {
  if (!opts.externalAgents) {
    for (const [id, cur] of Object.entries(doc.roles)) {
      if (!cur.external) continue;
      const cid = cur.externalClientId?.trim() || P.externalClientConnectionId(cur.external);
      const next = asRecord(val[id]);
      if (!doc.externalClients?.[cid] ? !isDeepStrictEqual(cur, next) : Boolean(next && (next.external || next.externalClientId) && !isDeepStrictEqual(cur.dispatchPolicy, next.dispatchPolicy))) {
        err("外部智能体请通过智能体页面右侧对话修改。");
      }
    }
  }
  const nextRoles: Record<string, P.RolePreset> = {};
  const updatedBindings = new Map<string, P.ExternalAgentBinding>();
  for (const [roleId, entry] of Object.entries(val)) {
    const r = asRecord(entry);
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(roleId) || !r) err(`角色 ID "${roleId}" 格式非法（需小写字母开头，40 字符内）。`);
    if ("accountRef" in r || (isRecord(r.external) && "accountRef" in r.external)) err("外部客户端账号只能由设备验证。");
    const existing = doc.roles[roleId];
    const explicitCid = typeof r.externalClientId === "string" && r.externalClientId.trim()
      ? r.externalClientId.trim() : r.external ? existing?.externalClientId?.trim() : undefined;
    let external = r.external as P.RolePreset["external"];
    if (!opts.externalAgents && explicitCid) {
      const connected = doc.externalClients?.[explicitCid];
      if (!connected) err("请通过右侧对话连接外部智能体。");
      external = bindingFromExternalClient(connected);
    }
    if (external) {
      external = validateExternalBinding(external);
      const cid = explicitCid || P.externalClientConnectionId(external);
      const connected = doc.externalClients?.[cid];
      if (!opts.externalAgents && !existing?.external && !connected) err("请通过右侧对话连接外部智能体。");
      if (!opts.externalAgents && connected) external = bindingFromExternalClient(connected);
      if (r.enabled !== false && (!Number.isFinite(external.verifiedAt) || !P.isStableExternalAgentBinding(external))) {
        err("此连接尚未完成稳定任务通信验证，不能启用自动派发。");
      }
      if (opts.externalAgents && (!existing?.external || !isDeepStrictEqual(existing.external, external))) updatedBindings.set(cid, PC.clonePlain(external));
    }
    let dispatchPolicy: P.RolePreset["dispatchPolicy"];
    if (r.dispatchPolicy !== undefined) {
      if (!external) err("默认承接设置仅适用于外部智能体。");
      try { dispatchPolicy = normalizeAgentDispatchPolicy(r.dispatchPolicy); }
      catch (e) { if (e instanceof AgentRoutingError) throw new PC.SettingsUpdateError(e.status, e.message); throw e; }
    }
    const label = String(r.label ?? "").trim();
    const whenToUse = String(r.whenToUse ?? "").trim();
    const prompt = String(r.prompt ?? "").trim();
    if (!label || !whenToUse || !prompt) err(`角色 "${roleId}" 缺少名称、适用场景或系统提示词。`);
    const provider = typeof r.provider === "string" && r.provider.trim() ? r.provider.trim() : undefined;
    nextRoles[roleId] = compact({
      id: roleId, label, whenToUse, prompt, enabled: r.enabled !== false,
      readOnly: Boolean(r.readOnly), allowSubagents: Boolean(r.allowSubagents),
      provider: provider && !external ? provider : undefined,
      externalClientId: explicitCid || undefined, external: external ? PC.clonePlain(external) : undefined, dispatchPolicy,
      modelId: typeof r.modelId === "string" && r.modelId.trim() ? r.modelId.trim() : undefined,
      escalationModel: external ? undefined : parseRoleEscalationModel(r.escalationModel, roleId),
      serviceTier: external ? parseExternalEffortToken(r.serviceTier, "外部智能体服务档位无效。", true) : undefined,
      thinkingLevel: external
        ? ((parseExternalEffortToken(r.thinkingLevel, "外部智能体的思考深度标识无效。") ?? "auto") as P.RoleThinkingEffort)
        : parseRoleThinking(r.thinkingLevel, "auto"),
    });
  }
  if (opts.externalAgents && updatedBindings.size) {
    for (const r of Object.values(nextRoles)) {
      if (!r.external) continue;
      const u = updatedBindings.get(r.externalClientId ?? P.externalClientConnectionId(r.external));
      if (u) { r.external = PC.clonePlain(u); if (!Number.isFinite(u.verifiedAt) || !P.isStableExternalAgentBinding(u)) r.enabled = false; }
    }
  }
  try { assertAgentDefaultScopes(nextRoles); }
  catch (e) { if (e instanceof AgentRoutingError) throw new PC.SettingsUpdateError(e.status, e.message); throw e; }
  const roleValues = Object.values(nextRoles);
  if (!roleValues.length) err("至少需要保留一个 Worker 角色预设。");
  // The sole active worker may have just signed out. Never block revocation
  // even though ordinary role edits must retain one enabled preset.
  const revoked = opts.externalAgents && Object.values(opts.upsertClients ?? {}).some((c) =>
    c.kind === "codex" && !c.verifiedAt && doc.externalClients?.[c.id]?.accountRef);
  if (!revoked && !roleValues.some((r) => r.enabled !== false)) err("至少需要保留一个启用状态的 Worker 角色。");
  for (const r of roleValues) {
    if (r.external) continue;
    assertConversationModelSelection(doc.model, r.provider, r.modelId || doc.model.defaultModel);
    if (r.escalationModel) assertValidEscalationModel(doc.model, r.escalationModel, r.id, opts.hasModel);
  }
  doc.roles = nextRoles;
  if (opts.externalAgents || doc.externalClients || opts.removeClientIds?.length || opts.clientPatches || opts.upsertClients) {
    syncExternalClientsInSettings(doc, opts.clientModels, opts.removeClientIds, opts.clientPatches, opts.upsertClients);
  }
  normalizeRoleThinkingSelections(doc.roles, doc.model);
  normalizeExternalRoleThinkingSelections(doc.roles, doc.externalClients);
  doc.rolesMigratedV2 = doc.rolesMigratedV3 = doc.rolesMigratedV4 = doc.rolesMigratedV5 = true;
  return opts.summaryOverride ?? `更新 Worker 角色与模型预设（共 ${roleValues.length} 个角色）`;
}

function upgradeRoleTexts(id: string, target: P.RolePreset, ex: P.RolePreset): P.RolePreset {
  const h = P.HISTORICAL_DEFAULT_ROLE_TEXTS[id];
  return {
    ...ex, id,
    label: h?.labels.includes(ex.label) || !ex.label?.trim() ? target.label : ex.label,
    whenToUse: h?.whenToUse.includes(ex.whenToUse) || !ex.whenToUse?.trim() ? target.whenToUse : ex.whenToUse,
    prompt: h?.prompts.includes(ex.prompt) || !ex.prompt?.trim() ? target.prompt : ex.prompt,
  };
}

export function migrateSettingsRolesOnHydrate(doc: Partial<RoleSettingsTarget>): void {
  const fresh = !doc.rolesMigratedV3 || !doc.rolesMigratedV4 || !doc.rolesMigratedV5 ? P.defaultRolePresets() : null;
  if (fresh && !doc.rolesMigratedV3) {
    const prev = doc.roles ?? {};
    const out: Record<string, P.RolePreset> = {};
    // Preserve existing user external clients and role settings without force-seeding deleted built-in presets.
    for (const [id, c] of Object.entries(prev)) {
      if (!c) continue;
      if (c.external || c.externalClientId) {
        out[id] = PC.clonePlain(c);
        continue;
      }
      const targetId = LEGACY_MAP[id] ?? id;
      const preset = fresh[targetId];
      if (preset) {
        if (!out[targetId]) {
          out[targetId] = upgradeRoleTexts(targetId, preset, {
            ...preset,
            ...compact({
              provider: c.provider || undefined, modelId: c.modelId || undefined, enabled: c.enabled,
              readOnly: c.readOnly, allowSubagents: c.allowSubagents, thinkingLevel: c.thinkingLevel,
              dispatchPolicy: c.dispatchPolicy ? PC.clonePlain(c.dispatchPolicy) : undefined,
            }),
            label: c.label, whenToUse: c.whenToUse, prompt: c.prompt,
          });
        }
      } else if (!LEGACY_IDS.has(id)) {
        out[id] = PC.clonePlain(c);
      }
    }
    doc.roles = out;
    doc.rolesMigratedV2 = doc.rolesMigratedV3 = doc.rolesMigratedV4 = doc.rolesMigratedV5 = true;
  } else if (fresh) {
    const upgrade = (pool?: Record<string, P.RolePreset>) => {
      if (pool) for (const [id, preset] of Object.entries(fresh)) if (pool[id] && !pool[id]!.external) pool[id] = upgradeRoleTexts(id, preset, pool[id]!);
    };
    upgrade(doc.roles);
    for (const snap of doc.snapshots ?? []) upgrade(snap.previousState?.roles);
    doc.rolesMigratedV4 = doc.rolesMigratedV5 = true;
  }
  migrateGoogleXhighOnHydrate(doc);
}

const isGoogleXhigh = (id: string) => GOOGLE_XHIGH_RE.test(id.trim().replace(/^(?:publishers\/[^/]+\/)?models\//i, ""));

export function migrateGoogleXhighOnHydrate(doc: Partial<RoleSettingsTarget>): void {
  if (doc.googleXhighMigratedV1) return;
  const upgrade = (m: P.CustomModelConfig) => {
    if (!isGoogleXhigh(m.id)) return;
    if (m.thinkingLevelMap?.xhigh === null) m.thinkingLevelMap.xhigh = "xhigh";
    if (Array.isArray(m.thinkingLevels) && m.thinkingLevels.length > 0 && !m.thinkingLevels.some((l) => l.id === "xhigh" || l.value === "xhigh")
      && m.thinkingLevels.some((l) => l.id === "high") && m.thinkingLevels.every((l) => l.id === l.label && l.id === l.value && BASE_EFFORTS.has(l.id))) {
      m.thinkingLevels.push({ id: "xhigh", label: "xhigh", value: "xhigh" });
    }
  };
  if (doc.model) {
    if (PC.GOOGLE_APIS.has(doc.model.apiMode)) doc.model.gatewayModels?.forEach(upgrade);
    for (const p of doc.model.customProviders ?? []) if (PC.GOOGLE_APIS.has(p.api)) p.models.forEach(upgrade);
  }
  for (const c of Object.values(doc.externalClients ?? {})) {
    if (c.kind !== "antigravity") continue;
    for (const m of c.models ?? []) {
      if (isGoogleXhigh(m.id) && m.effortCapability === "supported" && Array.isArray(m.efforts) && m.efforts.includes("high") && !m.efforts.includes("xhigh")) {
        m.efforts.push("xhigh");
      }
    }
  }
  doc.googleXhighMigratedV1 = true;
}
