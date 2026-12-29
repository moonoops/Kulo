import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { detectedToolHints, probeAccount } from "./external-client-evidence.js";
import { defaultExternalAgentRolePrompt, defaultExternalAgentWhenToUse } from "./prompts/external-agent.js";
import * as PC from "./provider-connections.js";

const cp = PC.clonePlain;
function publicDraft(draft: P.AgentConfigurationDraft) {
  const result = cp(draft);
  if (result.detection) delete result.detection.accountRef;
  return result;
}

export interface AgentConfigurationCommit {
  fingerprint: string; clientId: string; draftId: string; draftRevision: number;
  expectedRevision: number; role: P.RolePreset; models?: P.ExternalAgentModelInfo[]; accountRef?: string;
}
export interface AgentConfigurationClientCommit {
  fingerprint: string; clientId: string; expectedRevision: number; targetId: string;
}
interface LegacyClientCommit extends Omit<AgentConfigurationClientCommit, "targetId"> {
  client: P.ExternalClientConnection;
}
export interface AgentConfigurationSaveResult { agentId: string; enabled: boolean; settings: P.KuloSettingsView; }
export interface AgentConfigurationRemovalCommit {
  fingerprint: string; clientId: string; agentId: string; expectedRevision: number;
}
type ReceiptResult =
  | AgentConfigurationSaveResult | P.ExternalAgentQuickConnectResult
  | { agentId: string; removed: true; settings: P.KuloSettingsView } | P.AgentConfigurationDraft;

// Keep the v1 document layout so read-only presets, drafts and operation receipts survive upgrades.
interface ConfigState {
  drafts: Record<string, P.AgentConfigurationDraft>;
  commits: Record<string, AgentConfigurationCommit>;
  clientCommits?: Record<string, AgentConfigurationClientCommit | LegacyClientCommit>;
  pendingClient?: { key: string; intent: string };
  removals: Record<string, AgentConfigurationRemovalCommit>;
  receipts: Record<string, { fingerprint: string; state: "pending" | "complete" | "uncertain"; result?: ReceiptResult }>;
}

export const AgentConfigurationDoc = defineDoc<ConfigState & JsonObject>({
  kind: "kulo.agent-configuration", version: 1, scope: "session",
  initial: () => ({ drafts: {}, commits: {}, clientCommits: {}, removals: {}, receipts: {} }) as ConfigState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

// Old client commits contained the complete private connection. Its ID and revision are sufficient
// to look up the current public view. Leave drafts and historical role operations untouched.
export function minimizeClientCommits(doc: ConfigState) {
  for (const [key, row] of Object.entries(doc.clientCommits ?? {})) {
    if (!("client" in row)) continue;
    const { fingerprint, clientId, expectedRevision } = row;
    doc.clientCommits![key] = { fingerprint, clientId, expectedRevision, targetId: row.client.id };
    const receipt = doc.receipts[key];
    if (receipt?.state === "complete" && receipt.fingerprint === fingerprint) delete receipt.result;
  }
}

export class AgentConfigurationError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "AgentConfigurationError"; }
}

type OpMeta<C> = { expectedRevision: number; commandId: string; operationKey: string; fingerprint: string; commit: C };
export interface AgentConfigurationOptions {
  harness: Harness; settings: () => P.KuloSettingsView; envs: () => P.EnvNodeDescriptor[];
  projects?: () => Promise<NonNullable<P.AgentConfigurationWorkspace["projects"]>>;
  syncClientSettings?: () => Promise<void>;
  request: (envId: string, request: P.ExternalAgentRequest) => Promise<P.ExternalAgentResponse>;
  saveClient?: (input: OpMeta<AgentConfigurationClientCommit> & { client: P.ExternalClientConnection; intent: string }) => Promise<P.KuloSettingsView>;
  verifyRoundtrip?: (draft: P.AgentConfigurationDraft, nonce: string, guard?: Guard) => Promise<{ sessionId?: string; version?: string }>;
  assertContext?: (clientId: string) => Promise<unknown>; redact?: (text: string) => string; onChanged?: () => void | Promise<void>;
}

export type AgentConfigurationPatch = Partial<
  Pick<P.AgentConfigurationDraft, "label" | "whenToUse" | "prompt" | "modelId" | "thinkingLevel" | "readOnly" | "allowSubagents">
> & {
  kind?: P.ExternalAgentKind; envId?: string; executable?: string; acpArgs?: string[];
  agentRef?: string; cdpUrl?: string; experimental?: boolean; dispatchPolicy?: Partial<P.AgentDispatchPolicy>;
  executionPlane?: P.ExternalAgentExecutionPlane; bridgeTransport?: P.PersonalBridgeTransport;
  endpointUrl?: string; webhookRef?: string; credentialRef?: string; bridgeAccountId?: string;
  privacyTier?: P.RemoteAgentPrivacyTier;
};
type Guard = () => Promise<unknown>;

const CATALOG_ROWS: ReadonlyArray<readonly [P.ExternalAgentKind, string, P.ExternalAgentCatalogItem["status"], string]> = [
  ["codex", "Codex", "supported", "连接所选设备的 Codex App Server（自动探测 PATH 与 ChatGPT.app 内置 codex-cli）；登录在原客户端完成。"],
  ["claude-code", "Claude Code", "supported", "通过原生 SDK/CLI 会话连接已安装的 Claude Code。"],
  ["antigravity", "Antigravity", "supported", "连接 Antigravity CLI 的 agy acp 标准输入输出服务。"],
  ["grok", "Grok Build", "supported", "连接 Grok Build CLI 的 grok agent stdio 原生 ACP 服务；登录在原客户端执行 grok login 完成。"],
  ["cursor", "Cursor Agent", "supported", "连接 Cursor Agent CLI 的 cursor-agent acp 标准输入输出服务。"],
  ["opencode", "OpenCode", "supported", "连接 OpenCode CLI 的 opencode acp 标准输入输出服务。"],
  ["gemini-cli", "Gemini CLI", "supported", "连接 Gemini CLI 的 gemini --acp 标准输入输出服务。"],
  ["kiro", "Kiro CLI", "supported", "连接 Kiro CLI V3 引擎的 kiro-cli acp --agent-engine=v3 --auth-method=cli 服务。"],
  ["copilot", "GitHub Copilot", "supported", "连接 GitHub Copilot CLI 的 copilot --acp 标准输入输出服务。"],
  ["dsh", "DeepSeek Harness", "supported", "连接 dsh --profile acp；协议初始化不代表模型凭据可用。"],
  ["hermes", "Hermes Agent", "supported", "连接 Hermes Agent 的 ACP 服务，支持作为外部执行智能体或联邦主脑协同。"],
  ["openclaw", "OpenClaw", "supported", "连接 OpenClaw 的 ACP 服务，支持作为外部执行智能体或联邦主脑协同。"],
  ["pi", "Pi", "supported", "通过原生 RPC 模式连接本机已安装的 Pi CLI（@earendil-works/pi-coding-agent），轻量低开销，支持 Google AI Ultra 等多供应商独立额度。"],
  ["acp", "自定义 ACP", "supported", "仅在设置界面手动配置本地已安装的 ACP 兼容可执行文件与参数；不通过对话工具接收任意启动命令。"],
  ["gemini-deep-research", "Gemini Deep Research", "supported", "通过 Hub 云端直连 Gemini Interactions API 发起后台深度研究，复用 Google AI API 凭据，无需公网 IP。"],
  ["google-jules", "Google Jules", "supported", "通过 Hub 云端直连 Google Jules API 发起异步云端编程任务，API Key 仅存于本地 Vault。"],
  ["manus", "Manus", "supported", "通过 Hub 云端直连 Manus Task API（有公网入口时自动升级 Webhook，否则零配置轮询）。"],
  ["claude-managed", "Claude Managed Agents", "supported", "通过 Hub 云端直连 Anthropic Managed Agents Sessions API，复用 Anthropic 凭据或 Vault 引用。"],
  ["perplexity", "Perplexity Async", "supported", "通过 Hub 云端直连 Perplexity Async API 进行带引用的异步深度检索研究。"],
  ["cursor-cloud", "Cursor Cloud Agents", "supported", "通过 Hub 云端直连 Cursor Background / Cloud Agents API 执行异步仓库开发任务。"],
  ["devin", "Devin", "supported", "通过 Hub 云端直连 Cognition Devin Sessions API 执行异步软件工程任务。"],
  ["a2a", "A2A Agent", "supported", "通过标准 Agent2Agent (A2A) 协议直连任意支持 AgentCard 与 JSON-RPC 任务接口的远端智能体。"],
  ["grok-bot", "Grok Bot", "experimental", "支持 Hub Personal Bridge 远端 MCP+Webhook 桥接，以及实验性本地客户端 CDP 桥接。"],
  ["dots", "ChatGPT Dots", "supported", "支持通过 Hub Personal Bridge 远端 StreamableHTTP MCP + OAuth 2.1 双向桥接。"],
  ["muse", "Meta Muse", "supported", "支持通过 Hub Personal Bridge 远端 StreamableHTTP MCP + OAuth 2.1 双向桥接。"],
  ["gemini-agent", "Gemini Agent", "supported", "支持通过 Hub Personal Bridge 远端 StreamableHTTP MCP + OAuth 2.1 接入 Gemini Connected Apps / Gemini Spark。"],
];

export const EXTERNAL_AGENT_CATALOG: readonly P.ExternalAgentCatalogItem[] = CATALOG_ROWS.map(
  ([kind, label, status, instructions]) => ({ kind, label, status, guide: `references/${kind}.md`, instructions }),
);

const QUICK_CONNECT_KEYS = new Set<string>([
  "clientId", "commandId", "runTest", "createInstance",
  "label", "whenToUse", "prompt", "modelId", "thinkingLevel", "allowSubagents",
  "kind", "envId", "executable", "acpArgs", "agentRef", "cdpUrl", "experimental", "dispatchPolicy",
  "executionPlane", "bridgeTransport", "endpointUrl", "webhookRef", "credentialRef", "bridgeAccountId", "privacyTier",
]);
const TEXT_LIMITS = [["label", 120, false], ["whenToUse", 2000, true], ["prompt", 16_000, true], ["modelId", 512, false]] as const;
const MSG_DEV = "请选择已连接的电脑执行设备。";
const MSG_CMD_CONFLICT = "此操作标识已用于另一项智能体配置。";
const MSG_GROK_NO_RT = "Grok Bot 当前仅支持实验性协议检测，尚未提供稳定的真实收发校验，配置保存后保持停用。";
const MSG_NO_SECRET_FIELD = "智能体配置不接收凭据、环境变量或任意启动命令。";

function fail(status: number, code: string, msg: string): never { throw new AgentConfigurationError(status, code, msg); }
const catalogOf = (k: P.ExternalAgentKind) => EXTERNAL_AGENT_CATALOG.find((e) => e.kind === k)!;
function identifier(v: unknown): string {
  if (!PC.isSafeConfigId(v)) fail(400, "invalid_agent_configuration_id", "智能体配置标识无效。");
  return v;
}
function parseKind(v: unknown): P.ExternalAgentKind {
  if (!(P.EXTERNAL_AGENT_KINDS as readonly unknown[]).includes(v)) fail(400, "unknown_external_agent", "请选择接入指南中的客户端类型。");
  return v as P.ExternalAgentKind;
}
function publicText(v: unknown, label: string, limit: number, multi = false): string {
  const s = PC.checkPublicText(v, limit, multi, true);
  if (s === null) fail(400, "invalid_agent_configuration", `${label}无效。`);
  return s;
}
function nativeThinkingLevel(v: unknown): string | undefined {
  const level = publicText(v, "客户端思考深度", 64);
  if (!level || level === "auto") return undefined;
  if (!PC.EFFORT_TOKEN_RE.test(level)) fail(400, "invalid_agent_thinking_level", "请选择客户端支持的公开思考深度标识。");
  return level;
}
function staleConnection(): never { fail(409, "agent_settings_changed", "原连接验证记录已过期，请读取最新配置。"); }
function commandConflict(): never { fail(409, "agent_configuration_command_conflict", MSG_CMD_CONFLICT); }
function unconfirmedTest(): never { fail(409, "agent_test_unconfirmed", "上次测试的接收状态待确认，请检查原会话；不会自动重发测试。"); }
function connectionResult(client: P.ExternalClientConnection, settings: P.KuloSettingsView): P.ExternalAgentQuickConnectResult {
  const enabled = Boolean(client.verifiedAt && P.isStableExternalAgentBinding(client));
  return compact({
    clientId: client.id, kind: client.kind, envId: client.envId, label: P.externalClientDisplayName(client), enabled,
    verificationLevel: enabled ? "roundtrip" as const : "protocol" as const, version: client.version || undefined,
    modelsCount: client.models.length, settings,
  });
}
function retiredPreset(): never { fail(409, "agent_preset_retired", "旧角色预设已停用，请在智能体页面创建成员。"); }
function assertAvailable(
  k: P.ExternalAgentKind,
  opts?: { experimental?: boolean; envId?: string; executionPlane?: P.ExternalAgentExecutionPlane; bridgeTransport?: P.PersonalBridgeTransport },
) {
  if (P.isStableExternalAgentBinding({ kind: k, envId: opts?.envId ?? "", executionPlane: opts?.executionPlane, bridgeTransport: opts?.bridgeTransport })) {
    return;
  }
  const item = catalogOf(k);
  if (item.status === "reserved" || (P.isPersonalExternalAgentKind(k) && k !== "grok-bot") || P.isCloudExternalAgentKind(k)) {
    fail(409, "agent_adapter_reserved", `${item.label} 尚无已验证的本地接入驱动，请先阅读接入指南。`);
  }
  if (item.status === "experimental" && !opts?.experimental) fail(409, "agent_experimental_opt_in", "Grok Bot 使用实验性客户端桥接，请先说明限制并由用户明确选择试用。");
}

function parseQuickConnect(src: Record<string, unknown>, k: P.ExternalAgentKind) {
  const out: {
    label?: string; whenToUse?: string; prompt?: string; modelId?: string; thinkingLevel?: string;
    executable?: string; agentRef?: string; acpArgs?: string[]; cdpUrl?: string;
    experimental?: boolean; allowSubagents?: boolean;
    executionPlane?: P.ExternalAgentExecutionPlane; bridgeTransport?: P.PersonalBridgeTransport;
    endpointUrl?: string; webhookRef?: string; credentialRef?: string; bridgeAccountId?: string;
    privacyTier?: P.RemoteAgentPrivacyTier;
  } = {};
  for (const [f, limit, multi] of TEXT_LIMITS) if (src[f] !== undefined) out[f] = publicText(src[f], f, limit, multi);
  if (src.thinkingLevel !== undefined) out.thinkingLevel = nativeThinkingLevel(src.thinkingLevel);
  if (src.executable !== undefined) {
    const v = publicText(src.executable, "executable", 2048);
    if (v && !path.posix.isAbsolute(v) && !path.win32.isAbsolute(v)) {
      fail(400, "invalid_agent_executable", "客户端路径必须为设备上的绝对路径。");
    }
    if (v && k === "acp" && P.isBlockedCustomAcpExecutableName(v)) {
      fail(400, "invalid_agent_executable", "自定义 ACP 客户端路径不能是通用 Shell、脚本解释器或包拉取执行器。");
    }
    out.executable = v;
  }
  if (src.agentRef !== undefined) out.agentRef = publicText(src.agentRef, "agentRef", 240);
  if (src.acpArgs !== undefined) out.acpArgs = PC.checkAcpArgs(src.acpArgs, k, (c, m) => fail(400, c, m));
  if (src.cdpUrl !== undefined) {
    const v = publicText(src.cdpUrl, "本机调试地址", 2048);
    out.cdpUrl = v ? PC.checkGrokCdpUrl(v, k, (c, m) => fail(400, c, m)) : "";
  }
  if (src.executionPlane !== undefined) {
    if (src.executionPlane !== "env" && src.executionPlane !== "hub") fail(400, "invalid_agent_configuration", "executionPlane 无效。");
    out.executionPlane = src.executionPlane;
  }
  if (src.bridgeTransport !== undefined) {
    if (src.bridgeTransport !== "local_cdp" && src.bridgeTransport !== "remote_bridge") fail(400, "invalid_agent_configuration", "bridgeTransport 无效。");
    out.bridgeTransport = src.bridgeTransport;
  }
  if (src.endpointUrl !== undefined) {
    const v = publicText(src.endpointUrl, "endpointUrl", 2048);
    if (v) {
      let parsed: URL;
      try { parsed = new URL(v); } catch { fail(400, "invalid_agent_configuration", "远端服务地址格式无效。"); }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") fail(400, "invalid_agent_configuration", "远端服务地址仅支持 HTTPS/HTTP。");
      if (parsed.username || parsed.password) fail(400, "agent_configuration_contains_secret", "远端服务地址不得包含明文凭据。");
    }
    out.endpointUrl = v;
  }
  for (const [f, lbl] of [["webhookRef", "webhookRef"], ["credentialRef", "credentialRef"], ["bridgeAccountId", "bridgeAccountId"]] as const) {
    if (src[f] !== undefined) {
      const v = publicText(src[f], lbl, 240);
      if (v && !/^[A-Za-z0-9._:/-]{1,240}$/.test(v)) fail(400, "invalid_agent_configuration", `${lbl} 必须为安全的引用标识。`);
      out[f] = v;
    }
  }
  if (src.privacyTier !== undefined) {
    if (src.privacyTier !== "public_safe" && src.privacyTier !== "enterprise_safe") fail(400, "invalid_agent_configuration", "privacyTier 无效。");
    out.privacyTier = src.privacyTier;
  }
  for (const [f, msg] of [["experimental", "实验接入选择无效。"], ["allowSubagents", "智能体开关无效。"]] as const) {
    if (src[f] !== undefined) { if (typeof src[f] !== "boolean") fail(400, "invalid_agent_configuration", msg); out[f] = src[f]; }
  }
  if (src.dispatchPolicy !== undefined && !isRecord(src.dispatchPolicy)) fail(400, "invalid_agent_dispatch_policy", "默认承接设置无效。");
  return out;
}

export class KuloAgentConfiguration {
  readonly #o: AgentConfigurationOptions;
  readonly #q = new SerialQueue();
  constructor(options: AgentConfigurationOptions) { this.#o = options; }

  async #guard(cid: string, g?: Guard) { await this.#o.assertContext?.(cid); await g?.(); }
  #state() { return this.#o.harness.snapshot(AgentConfigurationDoc, BACKGROUND_CONTEXT); }
  #computerEnvs() { return this.#o.envs().filter((e) => e.executionKind !== "native-device"); }
  #public(v: unknown) {
    if (PC.hasRedactedSecret(v, this.#o.redact)) {
      fail(400, "agent_configuration_contains_secret", "配置包含受保护内容；请在原客户端完成登录，不要在对话中提供秘密。");
    }
  }
  #device(envId: string) {
    if (envId === P.HUB_REMOTE_ENV_ID) return { id: P.HUB_REMOTE_ENV_ID, name: "Hub Cloud", online: true } as P.EnvNodeDescriptor;
    const env = this.#computerEnvs().find((e) => e.id === envId);
    if (!env) fail(400, "agent_device_not_found", MSG_DEV);
    if (!env.online) fail(409, "agent_device_offline", "智能体所在设备离线，请连接后继续。");
    return env;
  }

  async #probeDevice(envId: string, req: P.ExternalAgentRequest, expectedKind: P.ExternalAgentKind, cid: string, g?: Guard) {
    const res = await this.#o.request(envId, req);
    await this.#guard(cid, g);
    if (res.type !== "detection" || res.detection.kind !== expectedKind) fail(502, "agent_probe_invalid", "执行设备返回的客户端检测结果无效。");
    const d = cp(res.detection);
    if (req.operation !== "probe" || !probeAccount(d)) delete d.accountRef;
    this.#public(d);
    return d;
  }

  async #remember(key: string, fingerprint: string, state: "pending" | "complete" | "uncertain", recoveredKey = key) {
    await this.#o.harness.commit(async tx => {
      const doc = await tx.doc(AgentConfigurationDoc);
      if (state === "complete") {
        const proof = doc.clientCommits?.[recoveredKey];
        if (proof) {
          if (doc.pendingClient?.key === recoveredKey) delete doc.pendingClient;
          if (key !== recoveredKey) {
            doc.receipts[recoveredKey] = { fingerprint: proof.fingerprint, state };
            doc.clientCommits![key] = { ...proof, fingerprint };
          }
        }
      }
      doc.receipts[key] = { fingerprint, state };
      while (Object.keys(doc.receipts).length > 512) {
        const oldest = Object.keys(doc.receipts).find((e) => doc.receipts[e]?.state === "complete");
        if (!oldest) break;
        delete doc.receipts[oldest];
      }
    }, BACKGROUND_CONTEXT);
  }

  async #legacyReceipt<T extends ReceiptResult>(
    prefix: "verify" | "save" | "remove", cid: string, cmdId: string, input: unknown, g?: Guard,
  ): Promise<T> {
    return this.#q.run(async () => {
      await this.#guard(cid, g);
      const key = prefix + ":" + PC.sha256Json([cid, cmdId]);
      const fp = PC.sha256Json(input);
      const state = await this.#state();
      const prev = state?.receipts[key];
      const prior = prefix === "save" ? state?.commits?.[key] : prefix === "remove" ? state?.removals?.[key] : undefined;
      if ((prev && prev.fingerprint !== fp) || (prior && (prior.fingerprint !== fp || prior.clientId !== cid))) commandConflict();
      if (prev && prev.state !== "complete") unconfirmedTest();
      if (!prev?.result) retiredPreset();
      const saved = prev.result;
      if ("settings" in saved) await this.#o.syncClientSettings?.();
      await this.#guard(cid, g);
      if ("binding" in saved) return publicDraft(saved) as T;
      const current = this.#o.settings();
      const stale = saved.settings.blocks.roles.revision !== current.blocks.roles.revision;
      if (stale && "enabled" in saved && saved.enabled) staleConnection();
      // Keep the historical outcome without exposing an old connection as current.
      const result = cp(stale ? { ...saved, settings: current } : saved);
      for (const client of Object.values(result.settings.externalClients ?? {})) delete client.accountRef;
      return result as T;
    });
  }

  async #runRoundtrip(key: string, fp: string, draft: P.AgentConfigurationDraft, nonce: string, cid: string, g?: Guard) {
    if (!this.#o.verifyRoundtrip) fail(409, "agent_roundtrip_unavailable", "当前执行设备尚不支持受控收发测试。");
    await this.#remember(key, fp, "pending");
    try {
      const ev = await this.#o.verifyRoundtrip(cp(draft), nonce, g);
      await this.#guard(cid, g);
      return ev;
    } catch (cause) { await this.#remember(key, fp, "uncertain"); throw cause; }
  }

  async workspace(clientId: string, guard?: Guard): Promise<P.AgentConfigurationWorkspace> {
    identifier(clientId);
    await this.#guard(clientId, guard);
    const draft = (await this.#state())?.drafts[clientId];
    const projects = ((await this.#o.projects?.()) ?? []).map(({ id, name, envId }) => ({ id, name, envId }));
    await this.#guard(clientId, guard);
    return cp(compact({
      catalog: [...EXTERNAL_AGENT_CATALOG],
      devices: this.#computerEnvs().map(({ id, name, online }) => ({ id, name, online })),
      projects,
      agents: Object.values(this.#o.settings().blocks.roles.value).filter((r) => r.external)
        .map((r) => compact({ id: r.id, label: r.label, enabled: r.enabled !== false, binding: r.external!, dispatchPolicy: r.dispatchPolicy })),
      draft: draft && publicDraft(draft),
    }));
  }

  async scan(opts: { clientId?: string; envId?: string; kinds?: P.ExternalAgentKind[] } = {}, g?: Guard): Promise<P.ExternalAgentScanResult> {
    const cid = opts.clientId !== undefined ? identifier(opts.clientId) : undefined;
    const envId = opts.envId !== undefined ? identifier(opts.envId) : undefined;
    if (cid) await this.#guard(cid, g); else await g?.();
    const allDevices = this.#computerEnvs();
    if (envId && !allDevices.some((e) => e.id === envId)) fail(400, "agent_device_not_found", MSG_DEV);
    const scoped = envId ? allDevices.filter((e) => e.id === envId) : allDevices;
    const kinds = opts.kinds?.length ? [...new Set(opts.kinds.map(parseKind))] : [...P.AUTO_SCAN_EXTERNAL_AGENT_KINDS];
    const sv = this.#o.settings();
    // Scan finds the standard app. A custom profile on the same machine cannot verify it.
    const conn = new Map(Object.values(sv.externalClients ?? {}).map(c => [c.id, c]));
    const redactMsg = (v: string) => P.redactSensitiveText(this.#o.redact?.(v) ?? v).slice(0, 400);
    const resolved = await Promise.all(scoped.filter((e) => e.online).flatMap((dev, di) => kinds.map(async (ck, ki) => {
      const item = catalogOf(ck);
      const saved = conn.get(P.externalClientConnectionId({ kind: ck, envId: dev.id }));
      const ex = saved?.kind === ck && saved.envId === dev.id && !saved.agentRef ? saved : undefined;
      const base = compact({
        kind: ck, label: item.label, status: item.status, envId: dev.id, envName: dev.name, online: true,
        canChat: ck === "codex" ? dev.capabilities.includes(P.EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY) : undefined,
        alreadyConnected: Boolean(ex), connectedClientId: ex?.id, connectedVerified: ex ? false : undefined,
      });
      let candidate: P.ExternalAgentScanCandidate;
      try {
        const res = await this.#o.request(dev.id, { operation: "detect", kind: ck });
        if (res.type !== "detection" || res.detection.kind !== ck) candidate = { ...base, installed: false, error: "执行设备返回的客户端检测结果无效。" };
        else {
          const d = cp(res.detection);
          this.#public(d);
          candidate = compact({
            ...base,
            connectedVerified: ex ? Boolean(ex.verifiedAt && d.installed && !d.error && d.authenticated !== false
              && ex.version === d.version && (!ex.executable || ex.executable === d.executable)) : undefined,
            installed: Boolean(d.installed), desktopAppInstalled: d.desktopAppInstalled ? true : undefined,
            authenticated: d.authenticated, executable: d.executable || undefined, version: d.version || undefined,
            error: d.error ? redactMsg(d.error) : undefined,
          });
        }
      } catch (cause) { candidate = { ...base, installed: false, error: redactMsg(cause instanceof Error ? cause.message : "检测客户端失败。") }; }
      return { di, ki, candidate };
    })));
    if (cid) await this.#guard(cid, g); else await g?.();
    const rank = (c: P.ExternalAgentScanCandidate) => (c.installed ? (c.alreadyConnected && c.connectedVerified ? 1 : 0) : 2);
    resolved.sort((a, b) => rank(a.candidate) - rank(b.candidate) || a.di - b.di || a.ki - b.ki);
    return cp({
      scannedAt: Date.now(), devices: scoped.map(({ id, name, online }) => ({ id, name, online })),
      candidates: resolved.map((e) => e.candidate),
    });
  }

  async quickConnect(
    input: P.ExternalAgentQuickConnectRequest & { clientId: string }, guard?: Guard, opts?: { allowCustomAcpCommand?: boolean; expectedRevision?: number },
  ): Promise<P.ExternalAgentQuickConnectResult> {
    if (!isRecord(input)) fail(400, "invalid_agent_configuration", "智能体连接参数无效。");
    if (Object.keys(input).some((k) => !QUICK_CONNECT_KEYS.has(k))) fail(400, "invalid_agent_configuration_field", MSG_NO_SECRET_FIELD);
    this.#public(input);
    const clientId = identifier(input.clientId);
    const commandId = identifier(input.commandId);
    const ck = parseKind(input.kind);
    const envId = identifier(input.envId);
    if (input.runTest !== undefined && typeof input.runTest !== "boolean") fail(400, "invalid_agent_configuration", "测试参数无效。");
    if (input.createInstance !== undefined && typeof input.createInstance !== "boolean") fail(400, "invalid_agent_configuration", "多实例参数无效。");
    const f = parseQuickConnect(input, ck);
    const executionPlane = f.executionPlane ?? (P.isCloudExternalAgentKind(ck) || envId === P.HUB_REMOTE_ENV_ID ? "hub" : undefined);
    const bridgeTransport = f.bridgeTransport ?? (P.isPersonalExternalAgentKind(ck) && envId === P.HUB_REMOTE_ENV_ID ? "remote_bridge" : undefined);
    assertAvailable(ck, { experimental: f.experimental, envId, executionPlane, bridgeTransport });
    const isStable = P.isStableExternalAgentBinding({ kind: ck, envId, executionPlane, bridgeTransport });
    if (ck === "grok-bot" && !isStable && input.runTest === true) fail(409, "agent_roundtrip_unsupported", MSG_GROK_NO_RT);
    if (ck === "acp" && opts?.allowCustomAcpCommand !== true) {
      fail(403, "custom_acp_ui_only", "自定义 ACP 客户端只能在设置界面直接配置，不支持通过对话工具传入任意启动命令。");
    }
    if (ck === "acp") {
      if (!f.executable) {
        fail(400, "invalid_agent_executable", "自定义 ACP 客户端必须指定设备上的绝对可执行文件路径。");
      }
      if (!P.isValidCustomAcpAgentRef(f.agentRef ?? "")) {
        fail(400, "invalid_agent_configuration", "自定义 ACP 客户端必须提供有效标识（以字母或数字开头，最多 64 字符）。");
      }
    } else if (f.agentRef && ck !== "grok-bot" && !P.isValidCustomAcpAgentRef(f.agentRef)) {
      fail(400, "invalid_agent_configuration", "客户端实例标识格式无效（以字母或数字开头，仅允许字母、数字及 . _ -，最多 64 字符）。");
    }
    const key = "quickConnect:" + PC.sha256Json([clientId, commandId]);
    const fp = PC.sha256Json(input);
    const intent = PC.sha256Json({ ...input, commandId: undefined });
    return this.#q.run(async () => {
      await this.#guard(clientId, guard);
      const state = await this.#state();
      const prev = state?.receipts[key];
      const ledger = state?.clientCommits;
      const own = ledger?.[key];
      if ((prev && prev.fingerprint !== fp) || (own && (own.clientId !== clientId || own.fingerprint !== fp))) commandConflict();
      if (prev && prev.state !== "complete" && (prev.state !== "pending" || !own)) unconfirmedTest();

      // A successful transaction and the live settings notification can be interrupted independently.
      const liveRevision = this.#o.settings().blocks.roles.revision;
      await this.#o.syncClientSettings?.();
      await this.#guard(clientId, guard);
      const curSettings = this.#o.settings();
      const revision = curSettings.blocks.roles.revision;
      // A UI retry generates a new command ID. Only an unfinished, matching commit may absorb it.
      const pending = state?.pendingClient;
      const row = pending && ledger?.[pending.key];
      const sameIntent = row && pending.intent === intent && row.clientId === clientId && row.expectedRevision + 1 === revision;
      const recoveredKey = !own && !prev && sameIntent ? pending.key : key;
      const proof = ledger?.[recoveredKey];
      if (proof || prev) {
        const saved = prev?.result;
        const legacy = saved && "clientId" in saved && "settings" in saved ? saved : undefined;
        const id = proof ? ("client" in proof ? proof.client.id : proof.targetId) : legacy?.clientId;
        const expected = proof ? proof.expectedRevision + 1 : legacy?.settings.blocks.roles.revision;
        const client = id && curSettings.externalClients?.[id];
        if (revision !== expected || !client || client.id !== id || client.kind !== ck || client.envId !== envId) staleConnection();
        const result = connectionResult(client, curSettings);
        if (prev?.state !== "complete") await this.#remember(key, fp, "complete", recoveredKey);
        return cp(result);
      }
      if (liveRevision !== revision || (opts?.expectedRevision !== undefined && opts.expectedRevision !== revision)) staleConnection();
      const device = this.#device(envId);
      const item = catalogOf(ck);
      const expectedRevision = revision;
      let resolvedAgentRef = f.agentRef || undefined;
      let autoSuffix: number | undefined;
      if (input.createInstance === true && !resolvedAgentRef) {
        const existingIds = new Set(
          Object.keys(curSettings.externalClients ?? {}),
        );
        if (existingIds.has(P.externalClientConnectionId({ kind: ck, envId }))) {
          for (let i = 2; i < 1000; i += 1) {
            const cand = String(i);
            if (!existingIds.has(P.externalClientConnectionId({ kind: ck, envId, agentRef: cand }))) {
              resolvedAgentRef = cand;
              autoSuffix = i;
              break;
            }
          }
          if (!resolvedAgentRef) resolvedAgentRef = randomUUID().replace(/-/g, "").slice(0, 8);
        }
      }
      const binding: P.ExternalAgentBinding = compact({
        kind: ck, envId, executable: f.executable || undefined, acpArgs: f.acpArgs,
        agentRef: resolvedAgentRef, cdpUrl: f.cdpUrl || undefined, experimental: f.experimental,
        executionPlane, bridgeTransport,
        endpointUrl: f.endpointUrl || undefined, webhookRef: f.webhookRef || undefined,
        credentialRef: f.credentialRef || undefined, bridgeAccountId: f.bridgeAccountId || undefined,
        privacyTier: f.privacyTier,
      });
      const d = await this.#probeDevice(envId, compact({ operation: "probe" as const, binding: cp(binding), modelId: f.modelId || undefined }), ck, clientId, guard);
      if (!d.installed) fail(409, "agent_not_installed", d.error || `未在 ${device.name} 上检测到 ${item.label}。`);
      if (d.error) fail(409, "agent_probe_failed", d.error);
      if (d.authenticated === false) fail(409, "agent_not_authenticated", `${item.label} 尚未在 ${device.name} 完成登录，请先在原客户端登录后重试。`);
      if (d.version) binding.version = d.version;
      binding.capabilities = d.capabilities;
      const lang = curSettings.blocks?.presentation?.value?.language;
      const resolvedLabel = f.label?.trim()
        || (autoSuffix ? `${item.label} ${autoSuffix}` : (ck === "acp" || ck === "a2a") && resolvedAgentRef ? resolvedAgentRef : item.label);
      const explicitClientLabel = f.label?.trim()
        || (autoSuffix ? `${item.label} ${autoSuffix}` : (binding.kind === "acp" || binding.kind === "a2a") ? resolvedLabel : undefined);

      if (input.runTest !== false && isStable) {
        const tempDraft: P.AgentConfigurationDraft = compact({
          id: `agent-quick-${commandId}`, revision: 1, clientId, settingsRevision: expectedRevision,
          binding: cp(binding), label: resolvedLabel,
          whenToUse: f.whenToUse || defaultExternalAgentWhenToUse(ck, lang),
          prompt: f.prompt || defaultExternalAgentRolePrompt(lang),
          modelId: f.modelId || undefined, thinkingLevel: f.thinkingLevel, readOnly: false,
          allowSubagents: f.allowSubagents ?? false, detection: d,
          verification: { at: Date.now(), level: "protocol" as const, version: d.version }, updatedAt: Date.now(),
        });
        const ev = await this.#runRoundtrip(key, fp, tempDraft, `KULO_AGENT_VERIFY_${PC.sha256Json(["quick", clientId, ck, envId, commandId]).slice(0, 24)}`, clientId, guard);
        binding.verifiedAt = Date.now();
        if (ev.version) binding.version = ev.version;
      }

      const client: P.ExternalClientConnection = {
        id: P.externalClientConnectionId(binding), ...cp(binding),
        ...(d.accountRef && binding.version === d.version ? { accountRef: d.accountRef } : {}),
        ...(explicitClientLabel ? { label: explicitClientLabel } : {}),
        ...(binding.version === d.version && detectedToolHints(d) ? { capabilityHints: detectedToolHints(d) } : {}),
        models: cp(d.models ?? []), updatedAt: Date.now(),
      };
      await this.#guard(clientId, guard);
      if (!this.#o.saveClient) fail(500, "agent_client_save_unavailable", "当前运行时不支持单独保存外部客户端连接。");
      const commit = { fingerprint: fp, clientId, expectedRevision, targetId: client.id };
      const settings = await this.#o.saveClient({ client, expectedRevision, commandId, operationKey: key, fingerprint: fp, commit, intent });
      const result = connectionResult(client, settings);
      this.#public(result);
      await this.#remember(key, fp, "complete");
      await this.#o.onChanged?.();
      return cp(result);
    });
  }

  // KuloHub exposes this service to in-process callers. Keep legacy calls explicit and read-only.
  async #retired(clientId: string, guard?: Guard): Promise<never> {
    await this.#guard(identifier(clientId), guard);
    retiredPreset();
  }
  async prepare(
    input: { clientId: string; kind: P.ExternalAgentKind; envId: string; agentId?: string; commandId?: string },
    guard?: Guard, _opts?: { allowCustomAcpCommand?: boolean },
  ): Promise<P.AgentConfigurationDraft> { return this.#retired(input?.clientId, guard); }
  async updateDraft(
    input: { clientId: string; expectedRevision: number; patch: AgentConfigurationPatch },
    guard?: Guard, _opts?: { allowCustomAcpCommand?: boolean },
  ): Promise<P.AgentConfigurationDraft> { return this.#retired(input?.clientId, guard); }
  detect(cid: string, _rev: number, g?: Guard): Promise<P.AgentConfigurationDraft> { return this.#retired(cid, g); }
  probe(cid: string, _rev: number, g?: Guard): Promise<P.AgentConfigurationDraft> { return this.#retired(cid, g); }
  authenticate(cid: string, g?: Guard): Promise<{ status: string; kind: P.ExternalAgentKind; envId: string; instructions: string; note: string }> {
    return this.#retired(cid, g);
  }
  discard(cid: string, _rev: number, g?: Guard): Promise<void> { return this.#retired(cid, g); }
  async verify(input: { clientId: string; expectedRevision: number; commandId: string; runTest: true }, guard?: Guard) {
    if (input.runTest !== true) fail(400, "agent_test_consent_required", "真实收发测试需要用户明确同意。");
    return this.#legacyReceipt<P.AgentConfigurationDraft>("verify", identifier(input.clientId), identifier(input.commandId), input, guard);
  }
  async save(input: { clientId: string; expectedRevision: number; commandId: string }, guard?: Guard) {
    return this.#legacyReceipt<AgentConfigurationSaveResult>("save", identifier(input.clientId), identifier(input.commandId), input, guard);
  }
  async remove(input: { clientId: string; agentId: string; expectedRevision: number; commandId: string }, guard?: Guard) {
    identifier(input.agentId);
    return this.#legacyReceipt<{ agentId: string; removed: true; settings: P.KuloSettingsView }>(
      "remove", identifier(input.clientId), identifier(input.commandId), input, guard,
    );
  }

  async readGuide(ck?: P.ExternalAgentKind): Promise<string> {
    if (ck !== undefined) parseKind(ck);
    const adj = fileURLToPath(new URL("./skills/agent-configuration/", import.meta.url));
    const dir = existsSync(adj) ? adj : fileURLToPath(new URL("../skills/agent-configuration/", import.meta.url));
    return fs.readFile(path.join(dir, ck ? catalogOf(ck).guide : "SKILL.md"), "utf8");
  }
}
