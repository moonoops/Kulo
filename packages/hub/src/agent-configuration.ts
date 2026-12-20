import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { assertAgentDefaultScopes, normalizeAgentDispatchPolicy } from "./agent-routing.js";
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
  fingerprint: string; clientId: string; expectedRevision: number; client: P.ExternalClientConnection;
}
export interface AgentConfigurationSaveResult { agentId: string; enabled: boolean; settings: P.KuloSettingsView; }
export interface AgentConfigurationRemovalCommit {
  fingerprint: string; clientId: string; agentId: string; expectedRevision: number;
}
type ReceiptResult =
  | AgentConfigurationSaveResult | P.ExternalAgentQuickConnectResult
  | { agentId: string; removed: true; settings: P.KuloSettingsView } | P.AgentConfigurationDraft;

interface ConfigState {
  drafts: Record<string, P.AgentConfigurationDraft>;
  commits: Record<string, AgentConfigurationCommit>;
  clientCommits?: Record<string, AgentConfigurationClientCommit>;
  removals: Record<string, AgentConfigurationRemovalCommit>;
  receipts: Record<string, { fingerprint: string; state: "pending" | "complete" | "uncertain"; result?: ReceiptResult }>;
}

export const AgentConfigurationDoc = defineDoc<ConfigState & JsonObject>({
  kind: "kulo.agent-configuration", version: 1, scope: "session",
  initial: () => ({ drafts: {}, commits: {}, clientCommits: {}, removals: {}, receipts: {} }) as ConfigState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

export class AgentConfigurationError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "AgentConfigurationError"; }
}

type OpMeta<C> = { expectedRevision: number; commandId: string; operationKey: string; fingerprint: string; commit: C };
export interface AgentConfigurationOptions {
  harness: Harness; settings: () => P.KuloSettingsView; envs: () => P.EnvNodeDescriptor[];
  connectedAccount?: (clientId: string) => string | undefined;
  projects?: () => Promise<NonNullable<P.AgentConfigurationWorkspace["projects"]>>;
  request: (envId: string, request: P.ExternalAgentRequest) => Promise<P.ExternalAgentResponse>;
  saveRole: (input: OpMeta<AgentConfigurationCommit> & { role: P.RolePreset; models?: P.ExternalAgentModelInfo[] }) => Promise<P.KuloSettingsView>;
  saveClient?: (input: OpMeta<AgentConfigurationClientCommit> & { client: P.ExternalClientConnection }) => Promise<P.KuloSettingsView>;
  removeRole?: (input: OpMeta<AgentConfigurationRemovalCommit> & { agentId: string }) => Promise<P.KuloSettingsView>;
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

const RESERVED_ROLES = new Set(["coder", "checker", "scout", "writer", "architect", "designer", ...Object.keys(P.LEGACY_ROLE_ALIASES)]);
const SHARED_KEYS = [
  "label", "whenToUse", "prompt", "modelId", "thinkingLevel", "allowSubagents",
  "kind", "envId", "executable", "acpArgs", "agentRef", "cdpUrl", "experimental", "dispatchPolicy",
  "executionPlane", "bridgeTransport", "endpointUrl", "webhookRef", "credentialRef", "bridgeAccountId", "privacyTier",
] as const;
const QUICK_CONNECT_KEYS = new Set<string>(["clientId", "commandId", "runTest", "createInstance", ...SHARED_KEYS]);
const PATCH_KEYS = new Set<string>(["readOnly", ...SHARED_KEYS]);
const TEXT_LIMITS = [["label", 120, false], ["whenToUse", 2000, true], ["prompt", 16_000, true], ["modelId", 512, false]] as const;
const MSG_DEV = "请选择已连接的电脑执行设备。";
const MSG_CONFLICT = "智能体草稿已更新，请读取最新草稿后继续。";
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
function assertRevision(draft: P.AgentConfigurationDraft | undefined, expected: number): asserts draft is P.AgentConfigurationDraft {
  if (!Number.isSafeInteger(expected) || expected < 1) fail(400, "invalid_agent_configuration_revision", "智能体草稿版本无效。");
  if (!draft || draft.revision !== expected) fail(409, "agent_configuration_conflict", MSG_CONFLICT);
}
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

function parseBindingPatch(src: Record<string, unknown>, k: P.ExternalAgentKind) {
  const out: {
    label?: string; whenToUse?: string; prompt?: string; modelId?: string; thinkingLevel?: string;
    executable?: string; agentRef?: string; acpArgs?: string[]; cdpUrl?: string;
    experimental?: boolean; allowSubagents?: boolean; readOnly?: boolean;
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
  for (const [f, msg] of [["experimental", "实验接入选择无效。"], ["allowSubagents", "智能体开关无效。"], ["readOnly", "智能体开关无效。"]] as const) {
    if (src[f] !== undefined) { if (typeof src[f] !== "boolean") fail(400, "invalid_agent_configuration", msg); out[f] = src[f]; }
  }
  if (src.dispatchPolicy !== undefined && !isRecord(src.dispatchPolicy)) fail(400, "invalid_agent_dispatch_policy", "默认承接设置无效。");
  return out;
}

function suggestRoleId(k: P.ExternalAgentKind, envId: string, existing: Readonly<Record<string, P.RolePreset>>, agentRef?: string): string {
  const seed = k === "cursor" ? "cursor-agent" : k === "acp" && agentRef?.trim() ? agentRef.trim() : k;
  const base = seed.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "") || "agent";
  const ok = (c: string) => /^[a-z][a-z0-9_-]{0,39}$/.test(c) && !RESERVED_ROLES.has(c) && !Object.hasOwn(existing, c);
  if (ok(base)) return base;
  const slug = envId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 16);
  if (slug) { const c = `${base.slice(0, Math.max(1, 39 - slug.length))}-${slug}`; if (ok(c)) return c; }
  for (let i = 2; i < 1000; i++) {
    const s = `-${i}`;
    const c = `${base.slice(0, Math.max(1, 40 - s.length))}${s}`;
    if (ok(c)) return c;
  }
  return `external-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export class KuloAgentConfiguration {
  readonly #o: AgentConfigurationOptions;
  readonly #q = new SerialQueue();
  constructor(options: AgentConfigurationOptions) { this.#o = options; }

  async #guard(cid: string, g?: Guard) { await this.#o.assertContext?.(cid); await g?.(); }
  #state() { return this.#o.harness.snapshot(AgentConfigurationDoc, BACKGROUND_CONTEXT); }
  #commitDoc<T>(fn: (doc: ConfigState) => T | Promise<T>) {
    return this.#o.harness.commit(async (tx) => fn(await tx.doc(AgentConfigurationDoc)), BACKGROUND_CONTEXT);
  }
  async #draft(cid: string) { return (await this.#state())?.drafts[cid]; }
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

  async #recheckAccount(draft: P.AgentConfigurationDraft, g?: Guard) {
    const prior = draft.detection;
    if (!prior?.accountRef) return prior;
    const current = await this.#probeDevice(draft.binding.envId, compact({
      operation: "probe" as const, binding: cp(draft.binding), modelId: draft.modelId,
    }), draft.binding.kind, draft.clientId, g);
    if (probeAccount(current) !== prior.accountRef || current.version !== prior.version || current.executable !== prior.executable) {
      fail(409, "agent_account_changed", "客户端账号或版本已变更，请重新检测并验证。");
    }
    return current;
  }

  async #store(draft: P.AgentConfigurationDraft, g?: Guard) {
    this.#public(draft);
    await this.#guard(draft.clientId, g);
    await this.#commitDoc((s) => {
      if (Object.keys(s.drafts).length >= 128 && !s.drafts[draft.clientId]) fail(409, "agent_configuration_limit", "智能体配置草稿数量已达上限。");
      const prev = s.drafts[draft.clientId];
      if (prev ? prev.id !== draft.id || prev.revision !== draft.revision - 1 : draft.revision !== 1) fail(409, "agent_configuration_conflict", MSG_CONFLICT);
      s.drafts[draft.clientId] = cp(draft);
    });
    await this.#o.onChanged?.();
    return publicDraft(draft);
  }

  async #validateDispatchPolicy(draft: P.AgentConfigurationDraft, g?: Guard) {
    const policy = normalizeAgentDispatchPolicy(draft.dispatchPolicy);
    if (policy?.projectIds?.length) {
      const projects = (await this.#o.projects?.()) ?? [];
      await this.#guard(draft.clientId, g);
      for (const id of policy.projectIds) {
        const p = projects.find((i) => i.id === id);
        if (!p) fail(400, "agent_default_project_not_found", "默认承接的项目不存在，请从当前项目列表重新选择。");
        if (p.envId !== draft.binding.envId) fail(400, "agent_default_project_device_mismatch", "默认承接的项目必须位于智能体绑定的设备上。");
      }
    }
    const id = draft.agentId ?? draft.id;
    const cand: P.RolePreset = compact({ id, label: draft.label, whenToUse: draft.whenToUse, prompt: draft.prompt, external: draft.binding, dispatchPolicy: policy });
    assertAgentDefaultScopes({ ...this.#o.settings().blocks.roles.value, [id]: cand });
    return policy;
  }

  async #remember(key: string, fingerprint: string, state: "pending" | "complete" | "uncertain", result?: ReceiptResult) {
    await this.#commitDoc((doc) => {
      doc.receipts[key] = compact({ fingerprint, state, result: result ? cp(result) : undefined });
      while (Object.keys(doc.receipts).length > 512) {
        const oldest = Object.keys(doc.receipts).find((e) => doc.receipts[e]?.state === "complete");
        if (!oldest) break;
        delete doc.receipts[oldest];
      }
      if (state === "complete") { delete doc.commits[key]; if (doc.removals) delete doc.removals[key]; }
    });
  }

  async #runIdempotent<T extends ReceiptResult>(
    prefix: string, cid: string, cmdId: string, input: unknown, g: Guard | undefined,
    work: (ctx: { key: string; fp: string; state: Readonly<ConfigState> | undefined }) => Promise<{ result: T; onComplete?: () => Promise<void> }>,
  ): Promise<T> {
    return this.#q.run(async () => {
      await this.#guard(cid, g);
      const key = `${prefix}:${PC.sha256Json([cid, cmdId])}`;
      const fp = PC.sha256Json(input);
      const state = await this.#state();
      const prev = state?.receipts[key];
      if (prev && prev.fingerprint !== fp) fail(409, "agent_configuration_command_conflict", MSG_CMD_CONFLICT);
      if (prev && prev.state !== "complete") fail(409, "agent_test_unconfirmed", "上次测试的接收状态待确认，请检查原会话；不会自动重发测试。");
      if (prev?.result) {
        const saved = prev.result;
        if ("enabled" in saved && saved.enabled && saved.settings.blocks.roles.revision !== this.#o.settings().blocks.roles.revision) {
          fail(409, "agent_settings_changed", "原连接验证记录已过期，请读取最新配置。");
        }
        return cp(saved) as T;
      }
      const { result, onComplete } = await work({ key, fp, state });
      this.#public(result);
      await this.#remember(key, fp, "complete", result);
      await onComplete?.();
      await this.#o.onChanged?.();
      return cp(result);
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
    const draft = await this.#draft(clientId);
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
    const conn = new Map(P.deriveConnectedExternalClients(sv.blocks.roles.value, sv.externalClients).map(c => [c.id, c]));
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
    input: P.ExternalAgentQuickConnectRequest & { clientId: string }, guard?: Guard, opts?: { allowCustomAcpCommand?: boolean },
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
    const f = parseBindingPatch(input, ck);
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
    return this.#runIdempotent<P.ExternalAgentQuickConnectResult>("quickConnect", clientId, commandId, input, guard, async ({ key, fp, state }) => {
      const committed = state?.clientCommits?.[key];
      if (committed && committed.fingerprint !== fp) fail(409, "agent_configuration_command_conflict", "此操作标识已用于另一份客户端连接配置。");
      const device = this.#device(envId);
      const item = catalogOf(ck);
      let commit: AgentConfigurationClientCommit;
      let verificationLevel: "protocol" | "roundtrip";
      if (committed) {
        if (committed.client.accountRef && committed.expectedRevision + 1 !== this.#o.settings().blocks.roles.revision) {
          fail(409, "agent_settings_changed", "原连接验证记录已过期，请读取最新配置。");
        }
        commit = committed;
        verificationLevel = commit.client.verifiedAt ? "roundtrip" : "protocol";
      } else {
        const curSettings = this.#o.settings();
        const expectedRevision = curSettings.blocks.roles.revision;
        let resolvedAgentRef = f.agentRef || undefined;
        let autoSuffix: number | undefined;
        if (input.createInstance === true && !resolvedAgentRef) {
          const existingIds = new Set(
            P.deriveConnectedExternalClients(curSettings.blocks.roles.value, curSettings.externalClients).map((c) => c.id),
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
        verificationLevel = "protocol";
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
          verificationLevel = "roundtrip";
        }
        if (verificationLevel !== "roundtrip" || !isStable) delete binding.verifiedAt;
        const client: P.ExternalClientConnection = {
          id: P.externalClientConnectionId(binding), ...cp(binding),
          ...(d.accountRef && binding.version === d.version ? { accountRef: d.accountRef } : {}),
          ...(explicitClientLabel ? { label: explicitClientLabel } : {}),
          ...(binding.version === d.version && detectedToolHints(d) ? { capabilityHints: detectedToolHints(d) } : {}),
          models: cp(d.models ?? []), updatedAt: Date.now(),
        };
        commit = { fingerprint: fp, clientId, expectedRevision, client };
      }
      await this.#guard(clientId, guard);
      if (!this.#o.saveClient) fail(500, "agent_client_save_unavailable", "当前运行时不支持单独保存外部客户端连接。");
      const settings = await this.#o.saveClient({ client: cp(commit.client), expectedRevision: commit.expectedRevision, commandId, operationKey: key, fingerprint: fp, commit });
      return {
        result: compact({
          clientId: commit.client.id, kind: ck, envId, label: P.externalClientDisplayName(commit.client),
          enabled: Boolean(commit.client.verifiedAt && P.isStableExternalAgentBinding(commit.client)),
          verificationLevel, version: commit.client.version || undefined, modelsCount: commit.client.models.length, settings,
        }),
      };
    });
  }

  async prepare(
    input: { clientId: string; kind: P.ExternalAgentKind; envId: string; agentId?: string; commandId?: string },
    guard?: Guard, opts?: { allowCustomAcpCommand?: boolean },
  ) {
    const clientId = identifier(input.clientId);
    const ck = parseKind(input.kind);
    const envId = identifier(input.envId);
    if (input.commandId) identifier(input.commandId);
    if (ck === "acp" && !input.agentId && opts?.allowCustomAcpCommand !== true) fail(403, "custom_acp_ui_only", "自定义 ACP 客户端只能在设置界面直接配置，不支持通过对话工具新建。");
    return this.#q.run(async () => {
      await this.#guard(clientId, guard);
      const cur = await this.#draft(clientId);
      if (cur) {
        if (cur.binding.kind === ck && cur.binding.envId === envId && cur.agentId === input.agentId) return publicDraft(cur);
        fail(409, "agent_draft_exists", "已有智能体草稿，请继续、修改或取消当前草稿。");
      }
      const roles = this.#o.settings().blocks.roles;
      const ex = input.agentId ? roles.value[identifier(input.agentId)] : undefined;
      if (input.agentId && !ex?.external) fail(400, "external_agent_not_found", "请选择已配置的外部智能体。");
      if (ck === "acp" && ex?.external && ex.external.kind !== "acp" && opts?.allowCustomAcpCommand !== true) {
        fail(403, "custom_acp_ui_only", "自定义 ACP 客户端只能在设置界面直接配置，不支持通过对话工具切换类型。");
      }
      if (envId !== P.HUB_REMOTE_ENV_ID && !this.#computerEnvs().some((e) => e.id === envId)) fail(400, "agent_device_not_found", MSG_DEV);
      const item = catalogOf(ck);
      const lang = this.#o.settings().blocks?.presentation?.value?.language;
      const binding: P.ExternalAgentBinding = ex?.external
        ? { ...cp(ex.external), kind: ck, envId }
        : compact({
            kind: ck, envId,
            executionPlane: P.isCloudExternalAgentKind(ck) || envId === P.HUB_REMOTE_ENV_ID ? "hub" as const : undefined,
            bridgeTransport: P.isPersonalExternalAgentKind(ck) && envId === P.HUB_REMOTE_ENV_ID ? "remote_bridge" as const : undefined,
          });
      const keepV = Boolean(ex?.external?.verifiedAt && P.isStableExternalAgentBinding(binding) && ex.external.kind === ck && ex.external.envId === envId);
      if (!keepV) delete binding.verifiedAt;
      return this.#store(compact({
        id: `agent-draft-${randomUUID()}`, revision: 1, clientId, settingsRevision: roles.revision, agentId: ex?.id, binding,
        label: ex?.label ?? item.label, whenToUse: ex?.whenToUse ?? defaultExternalAgentWhenToUse(ck, lang),
        prompt: ex?.prompt ?? defaultExternalAgentRolePrompt(lang), modelId: ex?.modelId || undefined,
        thinkingLevel: ex?.thinkingLevel === undefined ? undefined : nativeThinkingLevel(ex.thinkingLevel),
        dispatchPolicy: ex?.dispatchPolicy ? cp(ex.dispatchPolicy) : undefined,
        readOnly: ex?.readOnly ?? false, allowSubagents: ex?.allowSubagents ?? false,
        verification: keepV ? { at: ex!.external!.verifiedAt!, level: "roundtrip" as const, version: ex!.external!.version } : undefined,
        updatedAt: Date.now(),
      }), guard);
    });
  }

  async updateDraft(
    input: { clientId: string; expectedRevision: number; patch: AgentConfigurationPatch },
    guard?: Guard, opts?: { allowCustomAcpCommand?: boolean },
  ) {
    const clientId = identifier(input.clientId);
    if (!isRecord(input.patch)) fail(400, "invalid_agent_configuration", "智能体草稿变更无效。");
    if (Object.keys(input.patch).some((k) => !PATCH_KEYS.has(k))) fail(400, "invalid_agent_configuration_field", MSG_NO_SECRET_FIELD);
    this.#public(input.patch);
    return this.#q.run(async () => {
      await this.#guard(clientId, guard);
      const cur = await this.#draft(clientId);
      assertRevision(cur, input.expectedRevision);
      const draft = cp(cur);
      const patch = input.patch;
      if (opts?.allowCustomAcpCommand !== true) {
        if (patch.kind === "acp" || patch.acpArgs !== undefined) fail(403, "custom_acp_ui_only", "自定义 ACP 客户端启动命令只能在设置界面直接配置。");
        if (cur.binding.kind === "acp" && (patch.executable !== undefined || patch.agentRef !== undefined || patch.kind !== undefined)) {
          fail(403, "custom_acp_ui_only", "自定义 ACP 客户端的启动路径与标识只能在设置界面修改。");
        }
      }
      if (patch.kind !== undefined) draft.binding.kind = parseKind(patch.kind);
      if (patch.envId !== undefined) {
        draft.binding.envId = identifier(patch.envId);
        if (draft.binding.envId !== P.HUB_REMOTE_ENV_ID && !this.#computerEnvs().some((e) => e.id === draft.binding.envId)) {
          fail(400, "agent_device_not_found", MSG_DEV);
        }
      }
      const f = parseBindingPatch(patch as Record<string, unknown>, draft.binding.kind);
      for (const k of ["label", "whenToUse", "prompt", "modelId"] as const) {
        if (f[k] !== undefined) draft[k] = f[k]!;
      }
      if (draft.modelId === "") delete draft.modelId;
      if (patch.thinkingLevel !== undefined) {
        if (f.thinkingLevel) draft.thinkingLevel = f.thinkingLevel;
        else delete draft.thinkingLevel;
      }
      for (const k of ["readOnly", "allowSubagents"] as const) {
        if (f[k] !== undefined) draft[k] = f[k]!;
      }
      if (patch.agentRef !== undefined && draft.binding.kind === "acp" && f.agentRef && !P.isValidCustomAcpAgentRef(f.agentRef)) {
        fail(400, "invalid_agent_configuration", "自定义 ACP 客户端标识格式无效。");
      }
      for (const k of ["executable", "agentRef", "acpArgs", "cdpUrl", "executionPlane", "bridgeTransport", "endpointUrl", "webhookRef", "credentialRef", "bridgeAccountId", "privacyTier"] as const) {
        if (patch[k] !== undefined) {
          if (f[k]) (draft.binding as unknown as Record<string, unknown>)[k] = f[k];
          else delete draft.binding[k];
        }
      }
      if (draft.binding.kind !== "acp") delete draft.binding.acpArgs;
      if (f.experimental !== undefined) draft.binding.experimental = f.experimental;
      if (patch.dispatchPolicy !== undefined) draft.dispatchPolicy = { defaultFor: [], ...draft.dispatchPolicy, ...patch.dispatchPolicy };
      const policy = await this.#validateDispatchPolicy(draft, guard);
      if (policy) draft.dispatchPolicy = policy; else delete draft.dispatchPolicy;
      if (JSON.stringify(cur.binding) !== JSON.stringify(draft.binding) || cur.modelId !== draft.modelId || cur.thinkingLevel !== draft.thinkingLevel) {
        delete draft.detection; delete draft.verification; delete draft.binding.verifiedAt;
        delete draft.binding.capabilities; delete draft.binding.version;
      }
      draft.revision += 1;
      draft.updatedAt = Date.now();
      return this.#store(draft, guard);
    });
  }

  async #inspect(cid: string, expectedRev: number, op: "detect" | "probe", g?: Guard) {
    identifier(cid);
    return this.#q.run(async () => {
      await this.#guard(cid, g);
      const cur = await this.#draft(cid);
      assertRevision(cur, expectedRev);
      assertAvailable(cur.binding.kind, cur.binding);
      this.#device(cur.binding.envId);
      const req: P.ExternalAgentRequest = op === "detect"
        ? { operation: op, kind: cur.binding.kind, executable: cur.binding.executable }
        : { operation: op, binding: cp(cur.binding), modelId: cur.modelId };
      const d = await this.#probeDevice(cur.binding.envId, req, cur.binding.kind, cid, g);
      const draft: P.AgentConfigurationDraft = {
        ...cur, detection: d,
        binding: { ...cur.binding, ...(d.version ? { version: d.version } : {}), capabilities: d.capabilities },
        revision: cur.revision + 1, updatedAt: Date.now(),
      };
      const priorAccount = cur.detection ? probeAccount(cur.detection) : this.#o.connectedAccount?.(P.externalClientConnectionId(cur.binding));
      const retain = cur.verification?.level === "roundtrip" && d.installed && !d.error && d.authenticated !== false
        && (cur.binding.kind !== "codex" || priorAccount === probeAccount(d))
        && d.version === cur.verification.version && (!cur.binding.executable || d.executable === cur.binding.executable);
      if (!retain) {
        delete draft.verification;
        delete draft.binding.verifiedAt;
        if (op === "probe" && d.installed && !d.error && d.authenticated !== false) {
          draft.verification = { at: Date.now(), level: "protocol", version: d.version };
        }
      }
      return this.#store(draft, g);
    });
  }
  detect(cid: string, rev: number, g?: Guard) { return this.#inspect(cid, rev, "detect", g); }
  probe(cid: string, rev: number, g?: Guard) { return this.#inspect(cid, rev, "probe", g); }

  async authenticate(cid: string, g?: Guard) {
    identifier(cid);
    await this.#guard(cid, g);
    const draft = await this.#draft(cid);
    if (!draft) fail(404, "agent_draft_not_found", "请先准备智能体配置草稿。");
    return {
      status: "native-handoff", kind: draft.binding.kind, envId: draft.binding.envId,
      instructions: await this.readGuide(draft.binding.kind),
      note: "按客户端指南在所选设备完成认证后重新检查；此操作没有修改认证状态。",
    };
  }

  async verify(input: { clientId: string; expectedRevision: number; commandId: string; runTest: true }, guard?: Guard) {
    const cid = identifier(input.clientId);
    identifier(input.commandId);
    if (input.runTest !== true) fail(400, "agent_test_consent_required", "真实收发测试需要用户明确同意；只检查协议请使用 probe。");
    return this.#runIdempotent<P.AgentConfigurationDraft>("verify", cid, input.commandId, input, guard, async ({ key, fp }) => {
      const cur = await this.#draft(cid);
      assertRevision(cur, input.expectedRevision);
      assertAvailable(cur.binding.kind, cur.binding);
      this.#device(cur.binding.envId);
      if (cur.binding.kind === "grok-bot" && !P.isStableExternalAgentBinding(cur.binding)) fail(409, "agent_roundtrip_unsupported", MSG_GROK_NO_RT);
      if (!cur.detection?.installed || !cur.verification) fail(409, "agent_protocol_not_verified", "请先检测客户端并检查协议连接。");
      await this.#recheckAccount(cur, guard);
      const ev = await this.#runRoundtrip(key, fp, cur, `KULO_AGENT_VERIFY_${PC.sha256Json([cur.id, cur.revision, input.commandId]).slice(0, 24)}`, cid, guard);
      return {
        result: await this.#store({
          ...cur, binding: { ...cur.binding, verifiedAt: Date.now() },
          verification: compact({ at: Date.now(), level: "roundtrip" as const, version: ev.version ?? cur.detection.version, sessionId: ev.sessionId }),
          revision: cur.revision + 1, updatedAt: Date.now(),
        }, guard),
      };
    });
  }

  async save(input: { clientId: string; expectedRevision: number; commandId: string }, guard?: Guard): Promise<AgentConfigurationSaveResult> {
    const cid = identifier(input.clientId);
    identifier(input.commandId);
    return this.#runIdempotent<AgentConfigurationSaveResult>("save", cid, input.commandId, input, guard, async ({ key, fp, state }) => {
      const committed = state?.commits[key];
      if (committed && committed.fingerprint !== fp) fail(409, "agent_configuration_command_conflict", "此操作标识已用于另一份智能体配置。");
      const cur = state?.drafts[cid];
      let policy = cur?.dispatchPolicy;
      const thinkingLevel = cur?.thinkingLevel === undefined ? undefined : nativeThinkingLevel(cur.thinkingLevel);
      if (!committed) {
        assertRevision(cur, input.expectedRevision);
        assertAvailable(cur.binding.kind, cur.binding);
        if (!cur.label || !cur.whenToUse || !cur.prompt) {
          fail(400, "agent_configuration_incomplete", "请补充智能体名称、适用任务和执行提示词。");
        }
        if (!cur.detection?.installed || !cur.verification || cur.detection.error) {
          fail(409, "agent_connection_not_verified", "请先完成客户端检测和协议检查，再保存连接。");
        }
        if (this.#o.settings().blocks.roles.revision !== cur.settingsRevision) {
          fail(409, "agent_settings_changed", "智能体设置已被其他操作修改，请重新读取后配置。");
        }
        policy = await this.#validateDispatchPolicy(cur, guard);
      }
      const role: P.RolePreset = committed?.role ?? compact({
        id: cur!.agentId ?? suggestRoleId(cur!.binding.kind, cur!.binding.envId, this.#o.settings().blocks.roles.value, cur!.binding.agentRef),
        label: cur!.label, whenToUse: cur!.whenToUse, prompt: cur!.prompt, readOnly: cur!.readOnly, allowSubagents: cur!.allowSubagents,
        modelId: cur!.modelId || undefined, thinkingLevel, dispatchPolicy: policy ? cp(policy) : undefined,
        enabled: cur!.verification?.level === "roundtrip" && P.isStableExternalAgentBinding(cur!.binding),
        externalClientId: P.externalClientConnectionId(cur!.binding), external: cp(cur!.binding),
      });
      if (!role.enabled && role.external) delete role.external.verifiedAt;
      const detection = committed ? undefined : await this.#recheckAccount(cur!, guard);
      const models = committed?.models ?? detection?.models;
      const commit: AgentConfigurationCommit = committed ?? compact({
        fingerprint: fp, clientId: cid, draftId: cur!.id, draftRevision: cur!.revision, expectedRevision: cur!.settingsRevision,
        role: cp(role), models: models ? cp(models) : undefined, accountRef: probeAccount(detection),
      });
      await this.#guard(cid, guard);
      const settings = await this.#o.saveRole(compact({
        role, models: commit.models ? cp(commit.models) : undefined,
        expectedRevision: commit.expectedRevision, commandId: input.commandId, operationKey: key, fingerprint: fp, commit,
      }));
      return {
        result: { agentId: role.id, enabled: role.enabled !== false, settings },
        onComplete: () => this.#commitDoc((doc) => {
          if (doc.drafts[cid]?.id === commit.draftId && doc.drafts[cid]?.revision === commit.draftRevision) delete doc.drafts[cid];
        }),
      };
    });
  }

  async remove(input: { clientId: string; agentId: string; expectedRevision: number; commandId: string }, guard?: Guard) {
    const cid = identifier(input.clientId);
    const agentId = identifier(input.agentId);
    identifier(input.commandId);
    return this.#runIdempotent<{ agentId: string; removed: true; settings: P.KuloSettingsView }>("remove", cid, input.commandId, input, guard, async ({ key, fp, state }) => {
      const committed = state?.removals?.[key];
      if (committed && committed.fingerprint !== fp) fail(409, "agent_configuration_command_conflict", "此操作标识已用于另一项智能体变更。");
      const roles = this.#o.settings().blocks.roles;
      if (!committed && roles.revision !== input.expectedRevision) fail(409, "agent_settings_changed", "智能体设置已更新，请读取最新配置。");
      if (!committed && !roles.value[agentId]?.external) fail(404, "external_agent_not_found", "外部智能体不存在。");
      if (!this.#o.removeRole) fail(409, "agent_remove_unavailable", "当前无法移除此连接。");
      const commit: AgentConfigurationRemovalCommit = committed ?? { fingerprint: fp, clientId: cid, agentId, expectedRevision: input.expectedRevision };
      const settings = await this.#o.removeRole({ agentId, expectedRevision: commit.expectedRevision, commandId: input.commandId, operationKey: key, fingerprint: fp, commit });
      return { result: { agentId, removed: true as const, settings } };
    });
  }

  async discard(cid: string, rev: number, g?: Guard) {
    identifier(cid);
    await this.#q.run(async () => {
      await this.#guard(cid, g);
      assertRevision(await this.#draft(cid), rev);
      await this.#commitDoc((doc) => { delete doc.drafts[cid]; });
      await this.#o.onChanged?.();
    });
  }

  async readGuide(ck?: P.ExternalAgentKind): Promise<string> {
    if (ck !== undefined) parseKind(ck);
    const adj = fileURLToPath(new URL("./skills/agent-configuration/", import.meta.url));
    const dir = existsSync(adj) ? adj : fileURLToPath(new URL("../skills/agent-configuration/", import.meta.url));
    return fs.readFile(path.join(dir, ck ? catalogOf(ck).guide : "SKILL.md"), "utf8");
  }
}
