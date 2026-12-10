import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { SharedBrowserPool, type EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { KuloStateDoc } from "../state.js";
import { resolveAndroidToolAssets, resolveValidatedAndroidInput } from "../android-delivery.js";
import type { AmbientModelService } from "../ambient-model-service.js";
import { createDiagramPublisher, inspectAssetContent } from "../asset-publication.js";
import { arbitrateCapabilities } from "../capability-arbitrator.js";
import {
  CapabilityKernelError, createCapabilityKernel, type CapabilityCallContext, type CapabilityKernel,
} from "../capability-kernel.js";
import type { AppleHealthService } from "../connectors/apple-health-service.js";
import type { AppleHealthQueryAction } from "../connectors/apple-health-store.js";
import { SerialQueue } from "../core/json-store.js";
import { executeHindsightTool, isSafeMemoryText } from "../hindsight.js";
import type { HubComputerController } from "../hub-computer-controller.js";
import type { HubConnectionsBridge } from "../hub-connections-bridge.js";
import type { LiveSettingsStore } from "../hub-kernel-ports.js";
import type { HubMediaDelivery } from "../hub-media-delivery.js";
import type { HubMemoryRuntime } from "../hub-memory-runtime.js";
import {
  LivingSummaryService, MAX_LIVING_SUMMARY_BYTES, hasAppleHealthPrivateMarkers, truncateUtf8Markdown,
} from "../living-summary.js";
import type { MainBrainCapabilitiesDeps, MainBrainCapabilitySource } from "../main-brain-tools.js";
import { MediaJobError, type KuloMediaJobs } from "../media-jobs.js";
import { stripAllForgottenTermsFromMarkdown, type KuloPersonality } from "../personality.js";
import type { KuloSearch } from "../search.js";
import type { KuloSkills } from "../skills.js";
import type { ExternalCapabilityRuntime } from "../ticket-reconciler.js";
import { computerUseSessionId } from "../tools-computer-use.js";
import { UiCardError, type KuloUiCards } from "../ui-cards.js";
import { UploadError, type KuloUploadStore } from "../uploads.js";
import type { KuloVoiceService } from "../voice-service.js";
import { compact, isRecord } from "./validation.js";

export interface HubCapabilityAssemblyDeps {
  stateDir: string;
  harness: Harness;
  envManager: EnvManager;
  computer: HubComputerController;
  settingsStore: LiveSettingsStore;
  ambientModel: AmbientModelService;
  memoryRuntime: HubMemoryRuntime;
  getEffectiveMemoryConfig: () => P.HindsightMemoryConfig;
  personality: KuloPersonality;
  skills: KuloSkills;
  search: KuloSearch;
  uploads: KuloUploadStore;
  uiCards: KuloUiCards;
  voice: KuloVoiceService;
  mediaJobs: KuloMediaJobs;
  appleHealth: AppleHealthService;
  connectionsBridge: HubConnectionsBridge;
  mediaDelivery?: Pick<HubMediaDelivery, "mediaSource" | "validateMediaInput" | "stageWorkerArtifact">;
  getAndroidHubId: () => string;
  getMainBrainPosture?: () => P.MainBrainPosture | undefined;
  redact: (text: string) => string;
}

export interface HubCapabilityAssembly {
  livingSummary: LivingSummaryService;
  sharedBrowserPool: SharedBrowserPool;
  capabilityKernel: CapabilityKernel;
  mainBrainCapabilities: MainBrainCapabilitiesDeps;
  externalWorkerCapabilities: ExternalCapabilityRuntime;
  resolveMainBrainMcpTools(opts: {
    kind: P.ExternalAgentKind; posture: P.MainBrainPosture; capabilityHints?: P.AgentCapabilityHints;
  }): string[];
  resolveExternalWorkerMcpTools(ticket: Readonly<P.TicketRecord>): string[];
  isExternalWorkerToolAllowed(ticket: Readonly<P.TicketRecord>, toolName: P.ExternalAgentMcpToolName): boolean;
  getSkillBundlePathsForAgent(kind: P.ExternalAgentKind): Promise<string[]>;
  getCapabilityFlags(): { browserPoolEnabled: boolean; desktopEnabled: boolean; androidAvailable: boolean };
  commitProposedFacts(
    ticket: Readonly<P.TicketRecord>, facts: NonNullable<P.WorkerReportRecord["proposedFacts"]>, context: Context,
  ): Promise<void>;
}

const DEFAULT_HINTS_BY_KIND: Partial<Record<P.ExternalAgentKind, P.AgentCapabilityHints>> = {
  "claude-code": { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  codex: { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  antigravity: { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  opencode: { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  grok: { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  "gemini-cli": { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  cursor: { nativeWebSearch: false, imageInput: true, nativeBrowser: false },
  kiro: { nativeWebSearch: false, imageInput: true, nativeBrowser: false },
  copilot: { nativeWebSearch: false, imageInput: true, nativeBrowser: false },
  hermes: { nativeWebSearch: true, imageInput: true, nativeBrowser: true, posture: "federated_os" },
  openclaw: { nativeWebSearch: true, imageInput: true, nativeBrowser: true, posture: "federated_os" },
  dsh: { nativeWebSearch: false, imageInput: false, nativeBrowser: false },
};
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const MEDIA_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9!#$%&'*+.^_`|~-]*\/[A-Za-z0-9][A-Za-z0-9!#$%&'*+.^_`|~-]*(?: *; *[A-Za-z0-9!#$%&'*+.^_`|~-]+=(?:[A-Za-z0-9!#$%&'*+.^_`|~:-]+|"[\x20-\x21\x23-\x5b\x5d-\x7e]*"))*$/u;
const SAFE_PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const LIFE_READ_QUERIES = new Set(["summary", "trends", "sleep", "sleep_stages", "workouts", "workout_detail", "timeseries"]);
const LIFE_HEALTH_WRITES = new Set(["profile_update", "log_training", "update_training", "fuse_workout", "sync_training"]);
const LIFE_HA_ACTIONS = new Set([
  "ha_status", "ha_entities", "ha_call_service", "ha_propose_action", "ha_list_automations", "ha_get_automation",
  "ha_get_traces", "ha_get_history", "ha_propose_automation", "ha_propose_delete_automation", "ha_restore_automation", "ha_announce",
]);
const EXPRESSIONS = new Set(["idle", "thinking", "working", "happy", "waiting", "error", "auto"]);

function badArg(msg: string): never { throw new CapabilityKernelError("invalid_arguments", msg); }
function forbid(msg: string): never { throw new CapabilityKernelError("capability_forbidden", msg); }
function unavail(msg: string): never { throw new CapabilityKernelError("capability_unavailable", msg); }

function reqCapStr(v: unknown, label: string, max = 4000): string {
  if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0")) return badArg(`缺少或无效的参数 '${label}'。`);
  return v.trim();
}
function optCapStr(v: unknown, label: string, max = 4000): string | undefined {
  return v === undefined ? undefined : reqCapStr(v, label, max);
}
function reqCapInt(v: unknown, label: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) return badArg(`参数 '${label}' 无效。`);
  return v;
}
function assertSafeJsonTree(root: unknown, label: string): unknown {
  const seen = new Set<object>();
  for (const stack: unknown[] = [root]; stack.length;) {
    const cur = stack.pop();
    if (typeof cur === "string") { if (cur.includes("\0")) badArg(`${label}包含非法空字符。`); continue; }
    if (!cur || typeof cur !== "object") continue;
    if (seen.has(cur)) badArg(`${label}包含循环引用。`);
    seen.add(cur);
    if (Array.isArray(cur)) { for (const x of cur) stack.push(x); continue; }
    const proto = Object.getPrototypeOf(cur);
    if (proto !== Object.prototype && proto !== null) badArg(`${label}必须是普通 JSON 对象。`);
    for (const [k, val] of Object.entries(cur)) {
      if (FORBIDDEN_KEYS.has(k)) badArg(`${label}包含禁止字段 '${k}'。`);
      stack.push(val);
    }
  }
  return root;
}
function parseSafeJsonValue<T extends "object" | "array">(
  raw: unknown, label: string, kind: T, maxBytes = 65_536,
): T extends "array" ? unknown[] : Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim() || Buffer.byteLength(raw, "utf8") > maxBytes) {
    return badArg(`${label}必须是有效的 JSON 字符串。`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return badArg(`${label}不是有效的 JSON。`); }
  if (kind === "array" ? !Array.isArray(parsed) : !isRecord(parsed)) {
    return badArg(`${label}必须是 JSON ${kind === "array" ? "数组" : "对象"}。`);
  }
  assertSafeJsonTree(parsed, label);
  return parsed as never;
}
function parseCardActions(raw: unknown): P.UiActionDefinition[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 12) return badArg("actions 必须是最多 12 项的数组。");
  return raw.map((item) => {
    if (!isRecord(item)) return badArg("actions 元素必须是对象。");
    assertSafeJsonTree(item, "actions");
    const id = reqCapStr(item.id, "actions.id", 64), label = reqCapStr(item.label, "actions.label", 240);
    const kind = item.kind === "submit" || item.kind === "cancel" ? item.kind : badArg("actions.kind 仅支持 submit 或 cancel。");
    let fields: P.UiFieldDefinition[] | undefined;
    if (item.fields_json !== undefined) fields = parseSafeJsonValue(item.fields_json, "fields_json", "array", 16_384) as P.UiFieldDefinition[];
    else if (item.fields !== undefined) {
      if (!Array.isArray(item.fields)) return badArg("actions.fields 必须是数组。");
      fields = assertSafeJsonTree(item.fields, "actions.fields") as P.UiFieldDefinition[];
    }
    return compact({ id, label, kind, fields }) as P.UiActionDefinition;
  });
}
function safeProjectSlug(projectId: string): string {
  const trimmed = projectId.trim();
  if (!trimmed) return badArg("projectId 无效。");
  if (SAFE_PROJECT_RE.test(trimmed)) return trimmed;
  const base = trimmed.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "project";
  return `${base}-${createHash("sha256").update(trimmed).digest("hex").slice(0, 12)}`;
}
function readLivingFileSafe(filePath: string): string {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return "";
  if (st.isSymbolicLink() || !st.isFile()) return forbid("不安全的 Living Summary 文件路径。");
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) return forbid("不安全的 Living Summary 文件。");
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}
function writeLivingFileAtomic(filePath: string, rootDir: string, content: string): void {
  const ensureDir = (dir: string) => {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (st) { if (st.isSymbolicLink() || !st.isDirectory()) forbid("不安全的 Living Summary 目录。"); return; }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const created = fs.lstatSync(dir);
    if (created.isSymbolicLink() || !created.isDirectory()) forbid("不安全的 Living Summary 目录。");
  };
  ensureDir(rootDir);
  ensureDir(path.dirname(filePath));
  const curSt = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (curSt && (curSt.isSymbolicLink() || !curSt.isFile())) forbid("不安全的 Living Summary 文件。");
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    try { fs.writeFileSync(fd, content, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const again = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (again && (again.isSymbolicLink() || !again.isFile())) forbid("不安全的 Living Summary 文件。");
    fs.renameSync(tmp, filePath);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function capCtxFromMain(src: MainBrainCapabilitySource): CapabilityCallContext {
  return compact({
    scope: "main" as const, conversationId: src.conversationId, topicId: src.topicId,
    envId: src.envId, ownerId: `main:${src.conversationId}`, callId: src.callId, audience: "chat" as const,
  });
}

function capCtxFromWorker(
  s: { envId: string; runId: string; taskId: string; runEpoch: number },
  t: Readonly<P.TicketRecord> | undefined,
): CapabilityCallContext {
  return compact({
    scope: "worker" as const, conversationId: t?.originConversationId ?? t?.workerConversationId,
    workerConversationId: t?.workerConversationId, topicId: t?.originTopicId, ticketId: s.taskId, taskId: s.taskId,
    runId: s.runId, runEpoch: s.runEpoch, envId: t?.inheritedBrowserSession?.envId ?? s.envId, projectId: t?.projectId,
    readOnly: t ? P.isEffectiveExternalReadOnly(t) : true, ownerId: `ticket:${s.taskId}`, audience: "worker" as const,
    androidDeviceIds: t?.androidDeviceIds, browserSessionId: t?.inheritedBrowserSession?.sessionId,
  });
}

function buildConnectionUseOp(args: Record<string, unknown>): P.ConnectionUseOperation {
  const op = reqCapStr(args.operation, "operation", 32);
  if (op === "ssh") {
    return compact({
      kind: "ssh" as const, command: reqCapStr(args.command, "command", 32_000),
      timeoutMs: args.timeout_ms === undefined ? undefined : reqCapInt(args.timeout_ms, "timeout_ms", 1000, 600_000),
    });
  }
  if (op === "http") {
    const p = reqCapStr(args.path, "path", 4096);
    if (!p.startsWith("/") || p.startsWith("//") || /[\x00-\x20\x7f\\]/.test(p)) return badArg("HTTP path 必须是站内相对路径。");
    const method = (args.method === undefined ? "GET" : reqCapStr(args.method, "method", 16)) as "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
    if (!HTTP_METHODS.has(method)) return badArg("HTTP method 无效。");
    if ((method === "GET" || method === "HEAD") && args.body !== undefined) return badArg("GET/HEAD 请求不能携带 body。");
    const body = args.body === undefined ? undefined : (typeof args.body === "string" && args.body.length <= 64_000 && !args.body.includes("\0") ? args.body : badArg("body 无效。"));
    const ct = optCapStr(args.content_type, "content_type", 256);
    if (ct && (/[\x00-\x1f\x7f]/.test(ct) || !MEDIA_TYPE_RE.test(ct))) return badArg("content_type 无效。");
    return compact({ kind: "http" as const, path: p, method, body, headers: ct ? { "Content-Type": ct } : undefined });
  }
  if (op === "app") {
    const subAction = reqCapStr(args.sub_action ?? args.subAction, "sub_action", 64);
    if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(subAction)) return badArg("应用 sub_action 无效。");
    const params = args.params_json !== undefined ? parseSafeJsonValue(args.params_json, "params_json", "object", 65_536) : undefined;
    return compact({ kind: "app" as const, action: subAction, params });
  }
  if (op === "mcp") {
    const subAction = reqCapStr(args.sub_action ?? args.subAction, "sub_action", 32);
    if (subAction !== "list_tools" && subAction !== "call_tool") return badArg("MCP sub_action 仅支持 list_tools 或 call_tool。");
    const p = args.params_json !== undefined ? parseSafeJsonValue(args.params_json, "params_json", "object", 65_536) : {};
    if (subAction === "list_tools") {
      for (const k of Object.keys(p)) if (k !== "query" && k !== "refresh" && k !== "limit") return badArg(`list_tools 不支持参数 '${k}'。`);
      const query = p.query === undefined ? undefined : (typeof p.query === "string" && p.query.length <= 256 ? p.query : badArg("query 无效。"));
      if (p.refresh !== undefined && typeof p.refresh !== "boolean") return badArg("refresh 须为布尔值。");
      const limit = p.limit === undefined ? undefined : reqCapInt(p.limit, "limit", 1, 30);
      return compact({ kind: "mcp" as const, action: "list_tools" as const, query, refresh: p.refresh as boolean | undefined, limit });
    }
    for (const k of Object.keys(p)) if (k !== "tool" && k !== "arguments") return badArg(`call_tool 不支持参数 '${k}'。`);
    const tool = typeof p.tool === "string" && /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/.test(p.tool) ? p.tool : badArg("MCP tool 名称无效。");
    if (p.arguments !== undefined && !isRecord(p.arguments)) return badArg("MCP arguments 必须是对象。");
    return compact({ kind: "mcp" as const, action: "call_tool" as const, tool, arguments: p.arguments as Record<string, unknown> | undefined });
  }
  if (op === "information") {
    const sub = args.sub_action ?? args.subAction;
    if (sub !== undefined && sub !== "read") return badArg("information 仅支持 sub_action='read'。");
    return { kind: "information", action: "read" };
  }
  return badArg(`不支持的连接操作 '${op}'。`);
}

/** Assembles 0.2.0 unified capabilities, Living Summary, SharedBrowserPool, and MCP arbitration. */
export function createHubCapabilityAssembly(d: HubCapabilityAssemblyDeps): HubCapabilityAssembly {
  const livingWriteQueue = new SerialQueue();
  const livingSummary = new LivingSummaryService({
    stateDir: d.stateDir, redact: d.redact, getForgottenTerms: () => d.personality.getForgottenTerms(),
    ambientSummarize: async ({ scope, projectId, existing, userText, assistantText }) => {
      if (existing.length <= 1000 && (userText.trim().length + assistantText.trim().length) < 160) return undefined;
      if (await d.ambientModel.willUseCloudModel(false).catch(() => true)) return undefined;
      const res = await d.ambientModel.completeDedicatedBackgroundJson({
        systemPrompt: "Summarize non-private durable user preferences and project milestones in concise Markdown (<=1600 bytes). Omit credentials and private health telemetry.",
        userContent: JSON.stringify({ scope, projectId, existing, userText, assistantText }),
        maxTokens: 500, localOnly: true,
      }).catch(() => undefined);
      const txt = typeof res === "string" ? res.trim() : "";
      if (!txt) return undefined;
      try {
        const parsed = JSON.parse(txt) as { summary?: string };
        return typeof parsed.summary === "string" ? parsed.summary : txt;
      } catch { return txt; }
    },
  });

  const sharedBrowserPool = new SharedBrowserPool({
    port: {
      request: (req: P.ComputerUseRequest, sig?: AbortSignal) =>
        d.envManager.requestComputerUse(d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId, req, sig),
    },
  });
  const browserPoolsByEnv = new Map<string, SharedBrowserPool>();
  const poolForEnv = (envId?: string): SharedBrowserPool => {
    const defaultEnvId = d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId;
    const targetEnvId = envId?.trim() || defaultEnvId;
    if (targetEnvId === defaultEnvId) return sharedBrowserPool;
    let pool = browserPoolsByEnv.get(targetEnvId);
    if (!pool) {
      pool = new SharedBrowserPool({
        port: { request: (req: P.ComputerUseRequest, sig?: AbortSignal) => d.envManager.requestComputerUse(targetEnvId, req, sig) },
      });
      browserPoolsByEnv.set(targetEnvId, pool);
    }
    return pool;
  };

  const listOnlineAndroids = () => d.envManager.listEnvs()
    .filter((e) => P.hasAndroidNativeCapability(e) && e.online && e.android?.enabled !== false && !e.android?.paused)
    .map((e) => e.id);

  const assertAndroidActive = async (ctx: CapabilityCallContext) => {
    if (!ctx.ticketId || ctx.runEpoch === undefined) return;
    const t = (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[ctx.ticketId];
    if (!t || t.status !== "running" || t.runEpoch !== ctx.runEpoch) {
      throw new Error("Android 操作对应的任务执行资格已失效。");
    }
  };

  const requireMainChat = (ctx: CapabilityCallContext, msg: string): number => {
    if (ctx.scope === "worker" || ctx.ticketId) return forbid(msg);
    if (ctx.conversationId === undefined || !Number.isSafeInteger(ctx.conversationId) || ctx.conversationId < 1) {
      return unavail("缺少会话上下文。");
    }
    return ctx.conversationId;
  };

  const checkAuthorizedUpload = async (ctx: CapabilityCallContext, assetId: string) => {
    const cid = requireMainChat(ctx, "仅主对话可以审阅或发布资产。");
    const up = d.uploads.getUpload(assetId);
    if (!up) return undefined;
    if (up.record.internalOnly) return forbid("内部受限资产不可通过此接口读取或发布。");
    const st = await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT).catch(() => undefined);
    const scopes = new Set([`conversation:${cid}`]);
    const tids = new Set<string>();
    for (const t of Object.values(st?.tickets ?? {})) {
      if ((t.originConversationId ?? 1) !== cid) continue;
      tids.add(t.id);
      scopes.add(`ticket:${t.id}`);
      scopes.add(`conversation:${t.workerConversationId}`);
    }
    for (const sub of Object.values(st?.subagents ?? {})) if (tids.has(sub.ticketId)) scopes.add(`conversation:${sub.conversationId}`);
    const ownerAllowed = up.record.ownerId !== undefined && (up.record.ownerId === `main:${cid}` || up.record.ownerId === `agent:${cid}`);
    const scopeAllowed = Boolean(up.record.referenceScopes?.some((s) => scopes.has(s)));
    if (!ownerAllowed && !scopeAllowed) return forbid("无权访问其他会话或未授权的资产。");
    return { cid, up };
  };

  const parseCardInput = (a: Record<string, unknown>) => {
    const title = reqCapStr(a.title, "title", 240);
    const spec = a.spec_json !== undefined
      ? parseSafeJsonValue(a.spec_json, "spec_json", "object", 65_536)
      : a.spec !== undefined
        ? (isRecord(a.spec) ? (assertSafeJsonTree(a.spec, "spec") as Record<string, unknown>) : badArg("spec 必须是对象。"))
        : badArg("缺少 spec_json 参数。");
    const actions = parseCardActions(a.actions);
    const fallbackText = typeof a.fallback_text === "string" && a.fallback_text.trim() ? a.fallback_text : title;
    return { title, spec: spec as P.UiSpec, actions, fallbackText };
  };

  const submitMediaJob = async (kind: "image" | "video", ctx: CapabilityCallContext, a: Record<string, unknown>) => {
    const cid = requireMainChat(ctx, "仅主对话可以提交媒体生成任务。");
    if (typeof d.mediaJobs?.create !== "function") return unavail("媒体生成服务未启用。");
    const operationId = reqCapStr(a.operation_id, "operation_id", 128), prompt = reqCapStr(a.prompt, "prompt", 16_000);
    let source: P.MediaJobSource;
    if (d.mediaDelivery?.mediaSource) source = await d.mediaDelivery.mediaSource(cid);
    else {
      const st = await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      const topicId = st?.conversationToTopic?.[String(cid)] ?? "root", topic = st?.topics?.[topicId];
      if (topic?.deletedAt) return forbid("当前对话已删除。");
      source = compact({ conversationId: cid, topicId, projectId: topic?.projectId ?? undefined });
    }
    try {
      return await d.mediaJobs.create(compact({
        operationId, kind, prompt, source,
        capabilityId: optCapStr(a.capability_id, "capability_id", 128),
        format: optCapStr(a.format, "format", 16) as P.MediaOutputFormat | undefined,
        ...(kind === "image" ? {
          aspectRatio: optCapStr(a.aspect_ratio, "aspect_ratio", 32),
          count: a.count === undefined ? undefined : reqCapInt(a.count, "count", 1, 10),
        } : {
          durationSeconds: a.duration_seconds === undefined ? undefined : reqCapInt(a.duration_seconds, "duration_seconds", 1, 60),
        }),
      }));
    } catch (err) {
      if (err instanceof MediaJobError) {
        if (err.status === 403) return forbid(err.message);
        if (err.status === 400 || err.status === 409) return badArg(err.message);
      }
      throw err;
    }
  };

  const capKernel = createCapabilityKernel({
    browserPool: sharedBrowserPool,
    resolveBrowserPool: (ctx) => poolForEnv(ctx.envId),
    browserSessionExecute: async (envId, req, ctx) => {
      if (ctx.ticketId && ctx.browserSessionId && ctx.runEpoch !== undefined) {
        const snap = await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT).catch(() => undefined);
        const ticket = snap?.tickets[ctx.ticketId];
        if (ticket) d.computer.ensureTicketBrowserSession(ticket, ctx.runEpoch, ctx.browserSessionId, envId);
      }
      const res = await d.envManager.requestComputerUse(envId, req, ctx.signal);
      if (req.action === "close" && res.ok && ctx.ticketId && ctx.browserSessionId) {
        await d.computer.markTicketBrowserClosed(ctx.ticketId, ctx.browserSessionId);
      }
      return res;
    },
    isBrowserEnabled: () => d.computer.settings.browserEnabled,
    onHandoffCard: async ({ ctx, target, profileRef, reason, url, app }) => {
      if (ctx.ticketId && ctx.runEpoch !== undefined) {
        const envId = ctx.envId ?? d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId;
        const sessionId = ctx.browserSessionId
          ?? (target === "browser" ? poolForEnv(envId).getLease(profileRef)?.sessionId : ctx.desktopSessionId)
          ?? computerUseSessionId({ ticketId: ctx.ticketId, conversationId: ctx.conversationId ?? 0, runEpoch: ctx.runEpoch });
        return d.computer.requestExternalTicketHandoff(
          { ticketId: ctx.ticketId, runEpoch: ctx.runEpoch, envId }, { target, sessionId, reason, url, app },
          ctx.callId ?? "handoff", BACKGROUND_CONTEXT,
        );
      }
      if (!ctx.conversationId) return undefined;
      const card = await d.uiCards.show({
        title: target === "browser" ? "需要人工完成浏览器操作" : "需要人工完成桌面操作",
        spec: {
          root: "handoff",
          elements: {
            handoff: { type: "Card", props: { title: "需要人工接管", description: reason }, children: ["meta"] },
            meta: { type: "Text", props: { text: [url, app].filter(Boolean).join(" · ") || "完成后点击继续。" } },
          },
        },
        actions: [{ id: "resumed", label: "我已完成，继续", kind: "submit" }, { id: "cancel", label: "取消", kind: "cancel" }],
        fallbackText: reason,
      }, { conversationId: ctx.conversationId, topicId: ctx.topicId ?? "root", callId: ctx.callId ?? "handoff", toolCallId: ctx.callId ?? "handoff" }).catch(() => undefined);
      return card ? { cardId: card.cardId } : undefined;
    },
    computerUse: {
      execute: (envId, req, sig) => d.envManager.requestComputerUse(envId, req, sig),
      isEnabled: () => d.computer.settings.desktopEnabled,
      defaultEnvId: () => d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId,
    },
    android: {
      hubId: d.getAndroidHubId,
      execute: (deviceId, req, sig) => d.envManager.requestAndroid(deviceId, req, sig),
      listDevices: (ctx) => {
        const allowed = ctx.androidDeviceIds !== undefined ? new Set(ctx.androidDeviceIds) : undefined;
        return d.envManager.listEnvs()
          .filter((e) => P.hasAndroidNativeCapability(e) && (!allowed || allowed.has(e.id)))
          .map((e) => ({ id: e.id, name: e.name, online: e.online, paused: Boolean(e.android?.paused), grants: e.android?.grants ?? [] }));
      },
      grantedDeviceIds: (ctx) => ctx.androidDeviceIds ?? listOnlineAndroids(),
      resolveInput: ({ ctx, deviceId }, action, args) => {
        if (!d.mediaDelivery) throw new Error("音频附件需要当前Hub验证资源归属，不能直接访问文件路径。");
        return resolveValidatedAndroidInput(
          { uploads: d.uploads, mediaSource: (cid) => d.mediaDelivery!.mediaSource(cid), validateMediaInput: (id, src) => d.mediaDelivery!.validateMediaInput(id, src) },
          {
            ticketId: ctx.ticketId, conversationId: ctx.ticketId ? (ctx.workerConversationId ?? ctx.conversationId ?? 0) : (ctx.conversationId ?? 0),
            runEpoch: ctx.runEpoch, deviceId, assertActive: () => assertAndroidActive(ctx),
          },
          action, args,
        );
      },
      resolveAssets: async ({ ctx, deviceId, stageForUser }, res) => {
        if (ctx.ticketId && ctx.runEpoch !== undefined && d.mediaDelivery) {
          const resolved = await resolveAndroidToolAssets(
            { uploads: d.uploads, snapshotState: () => d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT), stageWorkerArtifact: (att, src, callId) => d.mediaDelivery!.stageWorkerArtifact(att, src, callId) },
            {
              ticketId: ctx.ticketId, conversationId: ctx.workerConversationId ?? ctx.conversationId ?? 0,
              runEpoch: ctx.runEpoch, deviceIds: ctx.androidDeviceIds ?? [], readOnly: Boolean(ctx.readOnly),
              deviceId, supportsImages: false, stageForUser, assertActive: () => assertAndroidActive(ctx),
            },
            res,
          );
          return { stagedAssets: resolved.stagedAssets };
        }
        if (isRecord(res.data)) {
          const assets = [...(res.data.attachment ? [res.data.attachment] : []), ...(Array.isArray(res.data.attachments) ? res.data.attachments : [])];
          if (assets.length > 8) throw new Error("手机返回的资源数量过多。");
          for (const a of assets) {
            if (!isRecord(a) || typeof a.id !== "string") throw new Error("手机资源引用无效。");
            const loaded = d.uploads.getUpload(a.id);
            if (!loaded || loaded.record.ownerId !== deviceId) throw new Error("手机资源不属于本次操作的目标设备。");
            if (ctx.conversationId !== undefined) d.uploads.bindAttachments([a.id], `conversation:${ctx.conversationId}`, loaded.record.ownerId);
          }
        }
        return { stagedAssets: [] };
      },
    },
    skills: d.skills, search: d.search,
    allowPrivateWebFetch: (ctx) => d.settingsStore.getExecutionTrustMode() === "trusted" && ctx.executionMode !== "sandboxed",
    readLivingSummary: (inp) => livingSummary.readForScope(inp),
    writeLivingSummary: (inp) => livingWriteQueue.run(async () => {
      if (hasAppleHealthPrivateMarkers(inp.summary) || (inp.section && hasAppleHealthPrivateMarkers(inp.section))) {
        throw new CapabilityKernelError("living_summary_forbidden", "Living Summary 禁止写入个人健康遥测数据。");
      }
      if (d.redact(inp.summary) !== inp.summary || P.redactSensitiveText(inp.summary) !== inp.summary || !isSafeMemoryText(inp.summary)) {
        throw new CapabilityKernelError("living_summary_secret", "Living Summary 禁止写入凭据或密钥。");
      }
      if (inp.scope === "worker_ephemeral") throw new CapabilityKernelError("living_summary_readonly", "临时任务不可修改全局 Living Summary。");
      const rootDir = path.join(path.resolve(d.stateDir), "living-summary");
      const isProj = Boolean(inp.projectId?.trim());
      if (inp.scope === "worker_project" && !isProj) return badArg("worker_project 缺少 projectId。");
      const slug = isProj ? safeProjectSlug(inp.projectId!) : undefined;
      const targetPath = slug ? path.join(rootDir, "projects", `${slug}.md`) : path.join(rootDir, "global.md");
      const header = slug ? `# Living Summary (${slug})` : "# Living Summary (Global)";
      const forgotten = await d.personality.getForgottenTerms().catch(() => []);
      let entryText = d.redact(P.redactSensitiveText(inp.summary));
      if (forgotten.length) entryText = stripAllForgottenTermsFromMarkdown(entryText, forgotten).content;
      entryText = entryText.trim();
      if (!entryText || hasAppleHealthPrivateMarkers(entryText)) {
        throw new CapabilityKernelError("living_summary_forbidden", "Living Summary 内容无效或包含受限健康标记。");
      }
      const existing = truncateUtf8Markdown(readLivingFileSafe(targetPath), MAX_LIVING_SUMMARY_BYTES);
      const secTag = inp.section ? `[${inp.section}] ` : "";
      let next: string;
      if (inp.action === "append") {
        const bullets = existing.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
          .map((l) => (l.startsWith("- ") ? l : `- ${l}`));
        const line = `- [${new Date().toISOString().slice(0, 10)}] ${secTag}${entryText}`;
        const hBytes = Buffer.byteLength(`${header}\n`, "utf8");
        const kept: string[] = [];
        for (let i = bullets.length - 1, used = hBytes + Buffer.byteLength(line, "utf8") + (bullets.length ? 1 : 0); i >= 0; i--) {
          const b = bullets[i]!, need = Buffer.byteLength(b, "utf8") + (kept.length ? 1 : 0);
          if (used + need > MAX_LIVING_SUMMARY_BYTES) break;
          kept.push(b); used += need;
        }
        next = truncateUtf8Markdown(`${header}\n${[...kept.reverse(), line].join("\n")}`, MAX_LIVING_SUMMARY_BYTES);
      } else {
        const body = inp.section ? `## ${inp.section}\n${entryText}` : entryText;
        next = truncateUtf8Markdown(body.startsWith("#") ? body : `${header}\n${body}`, MAX_LIVING_SUMMARY_BYTES);
      }
      if (!next || hasAppleHealthPrivateMarkers(next)) throw new CapabilityKernelError("living_summary_forbidden", "Living Summary 内容包含受限健康标记。");
      writeLivingFileAtomic(targetPath, rootDir, `${next}\n`);
      return { ok: true, action: inp.action, scope: inp.scope, ...(slug ? { projectId: inp.projectId } : {}), summary: next };
    }),
    presentation: {
      uiShow: async (ctx, a) => {
        const input = parseCardInput(a), cid = requireMainChat(ctx, "仅主对话可以展示交互卡片。");
        const callId = ctx.callId ?? `ui_show:${randomUUID()}`;
        return d.uiCards.show(input, { conversationId: cid, topicId: ctx.topicId ?? "root", callId, toolCallId: callId });
      },
      uiUpdate: async (ctx, a) => {
        const cardId = reqCapStr(a.card_id, "card_id", 128), revision = reqCapInt(a.revision, "revision", 1, 1_000_000_000);
        const input = parseCardInput(a), cid = requireMainChat(ctx, "仅主对话可以更新交互卡片。");
        const callId = ctx.callId ?? `ui_update:${randomUUID()}`;
        return d.uiCards.update({ cardId, revision, ...input }, { conversationId: cid, topicId: ctx.topicId ?? "root", callId, toolCallId: callId });
      },
      diagram: async (ctx, a) => {
        const cid = requireMainChat(ctx, "仅主对话可以发布内联图示。");
        if (typeof d.uiCards?.publishDiagram !== "function" || typeof d.uploads?.saveUploadStream !== "function") return unavail("图示发布服务未启用。");
        const title = reqCapStr(a.title, "title", 120), svg = reqCapStr(a.svg, "svg", 120_000), fallbackText = reqCapStr(a.fallback_text, "fallback_text", 4000);
        const caption = optCapStr(a.caption, "caption", 200), motion = optCapStr(a.motion, "motion", 16) as P.DiagramMotionMode | undefined;
        if (motion !== undefined && !["none", "reveal", "step"].includes(motion)) return badArg("motion 仅支持 none/reveal/step。");
        if (a.allow_geometry_warnings !== undefined && typeof a.allow_geometry_warnings !== "boolean") return badArg("allow_geometry_warnings 必须是布尔值。");
        const publishDiagram = createDiagramPublisher({ cards: () => d.uiCards, uploads: d.uploads, redact: d.redact });
        try {
          return await publishDiagram(
            compact({ title, svg, fallbackText, caption, motion, allowGeometryWarnings: a.allow_geometry_warnings as boolean | undefined }),
            { conversationId: cid as never, callId: ctx.callId ?? `diagram:${randomUUID()}`, snapshot: d.harness.snapshot.bind(d.harness) } as never,
            BACKGROUND_CONTEXT,
          );
        } catch (err) {
          if (err instanceof UiCardError) return err.code === "content_scope_denied" ? forbid(err.message) : badArg(err.message);
          throw err;
        }
      },
      publishAsset: async (ctx, a) => {
        requireMainChat(ctx, "仅主对话可以发布资产。");
        if (a.asset_id !== undefined && a.path !== undefined) return badArg("path 和 asset_id 只能选择一个。");
        if (a.path !== undefined) return unavail("按路径发布工作区文件需要受保护的沙箱发布通道，请提供已托管的 asset_id。");
        const assetId = reqCapStr(a.asset_id, "asset_id", 200);
        if (typeof d.uiCards?.publishAsset !== "function") return unavail("资产发布服务未启用。");
        const found = await checkAuthorizedUpload(ctx, assetId);
        if (!found) return badArg("未找到要发布的资产。");
        const { cid, up } = found, callId = ctx.callId ?? `publish:${randomUUID()}`;
        d.uploads.bindAttachments([assetId], `conversation:${cid}`, up.record.ownerId);
        const published = await d.uiCards.publishAsset(
          compact({ path: `asset:${assetId}`, assetId, name: optCapStr(a.name, "name", 240), mimeType: optCapStr(a.mime_type, "mime_type", 120), caption: optCapStr(a.caption, "caption", 500) }),
          { conversationId: cid, topicId: ctx.topicId ?? "root", callId, toolCallId: callId },
          async () => d.uploads.toChatAttachment(up.record),
        );
        return { ...published, status: "published" };
      },
      inspectAsset: async (ctx, a) => {
        const assetId = reqCapStr(a.asset_id, "asset_id", 200);
        const offset = a.offset === undefined ? undefined : reqCapInt(a.offset, "offset", 0, 10_000_000);
        const limit = a.limit === undefined ? undefined : reqCapInt(a.limit, "limit", 1, 24_000);
        const found = await checkAuthorizedUpload(ctx, assetId);
        if (!found) return { ok: false, message: "未找到资产。" };
        if (typeof d.uploads.readUploadBytes !== "function") return { asset: found.up.record };
        try {
          const res = inspectAssetContent({ assetId, offset, limit }, d.uploads);
          return isRecord(res.details) ? res.details : { asset: d.uploads.toChatAttachment(found.up.record) };
        } catch (err) {
          if (err instanceof UploadError) {
            if (err.status === 404) return { ok: false, message: err.message };
            return err.status === 403 ? forbid(err.message) : badArg(err.message);
          }
          throw err;
        }
      },
      synthesizeSpeech: async (ctx, a) => {
        const cid = requireMainChat(ctx, "仅主对话可以合成语音。");
        const text = reqCapStr(a.text, "text", 16_000);
        if (typeof d.voice?.snapshot === "function" && !(await d.voice.snapshot()).tts.enabled) {
          throw new CapabilityKernelError("capability_disabled", "语音合成已关闭。");
        }
        const out = await d.voice.synthesize(text, ctx.signal) as unknown;
        if (isRecord(out) && (Buffer.isBuffer(out.bytes) || out.bytes instanceof Uint8Array) && typeof out.mimeType === "string"
          && typeof d.uploads?.saveUpload === "function" && typeof d.uiCards?.publishAsset === "function") {
          const saved = d.uploads.saveUpload({
            bytes: Buffer.from(out.bytes), mimeType: out.mimeType,
            name: out.mimeType === "audio/wav" ? "语音.wav" : "语音.mp3", ownerId: `agent:${cid}`, presentation: "voice",
          });
          d.uploads.bindAttachments([saved], `conversation:${cid}`, `agent:${cid}`);
          const callId = ctx.callId ?? `speech:${randomUUID()}`;
          await d.uiCards.publishAsset(
            { path: `speech:${saved.id}`, assetId: saved.id, name: saved.name },
            { conversationId: cid, topicId: ctx.topicId ?? "root", callId, toolCallId: callId },
            async () => saved,
          );
          return { status: "published", assetId: saved.id, mimeType: out.mimeType };
        }
        return out;
      },
      generateImage: (ctx, a) => submitMediaJob("image", ctx, a),
      generateVideo: (ctx, a) => submitMediaJob("video", ctx, a),
      mediaStatus: async (ctx, a) => {
        const cid = ctx.conversationId;
        if (cid === undefined || !Number.isSafeInteger(cid) || cid < 1) return unavail("缺少会话上下文。");
        if (typeof d.mediaJobs?.get !== "function") return unavail("媒体作业服务未启用。");
        if (a.job_id !== undefined) {
          const job = await d.mediaJobs.get(reqCapStr(a.job_id, "job_id", 128));
          if (job.source.conversationId !== cid || (ctx.ticketId && job.source.ticketId !== ctx.ticketId)) {
            return forbid("无权查看其他会话的媒体作业。");
          }
          return job;
        }
        if (typeof d.mediaJobs.list === "function") {
          return { jobs: await d.mediaJobs.list({ conversationId: cid, ...(ctx.ticketId ? { ticketId: ctx.ticketId } : {}) }) };
        }
        return { ok: true };
      },
    },
  });

  const connCaller = (src: MainBrainCapabilitySource) => ({
    kind: "orchestrator" as const, conversationId: src.conversationId, isSettings: false,
  });

  const mainBrainCapabilities: MainBrainCapabilitiesDeps = {
    browser: (src, args) => capKernel.browser(capCtxFromMain(src), args),
    desktop: (src, args) => capKernel.desktop(capCtxFromMain(src), args),
    android: (src, args) => capKernel.android(capCtxFromMain(src), args),
    skill: (src, args) => capKernel.skill(capCtxFromMain(src), args),
    web: (src, args) => capKernel.web(capCtxFromMain(src), args),
    present: (src, args) => capKernel.present(capCtxFromMain(src), args),
    connections: async (src, args) => {
      assertSafeJsonTree(args, "connections args");
      const act = args.action === undefined ? "list" : reqCapStr(args.action, "action", 32);
      const caller = connCaller(src);
      if (act === "list") return d.connectionsBridge.list(caller, BACKGROUND_CONTEXT);
      if (act === "describe") {
        const id = reqCapStr(args.connection_id, "connection_id", 256);
        const expectedRevision = reqCapInt(args.expected_revision, "expected_revision", 1, 1_000_000_000);
        const category: P.ConnectionCategory | undefined = args.category === undefined ? undefined
          : (args.category === "credential" || args.category === "information" ? args.category : badArg("category 无效。"));
        return d.connectionsBridge.describe(caller, compact({
          id, expectedRevision, category, name: optCapStr(args.name, "name", 120),
          typeLabel: optCapStr(args.type_label, "type_label", 120), instructions: optCapStr(args.instructions, "instructions", 8000),
        }), BACKGROUND_CONTEXT);
      }
      if (act === "decide") {
        const requestId = reqCapStr(args.request_id, "request_id", 120);
        const decision = args.decision === "approve" || args.decision === "reject" ? args.decision : badArg("decision 仅支持 approve 或 reject。");
        return d.connectionsBridge.decide(caller, { requestId, decision }, BACKGROUND_CONTEXT);
      }
      if (act === "grant") {
        const ticketId = reqCapStr(args.ticket_id, "ticket_id", 120);
        if (!Array.isArray(args.connection_ids) || args.connection_ids.length === 0 || args.connection_ids.length > 32) {
          return badArg("connection_ids 须包含 1 到 32 个连接标识。");
        }
        const connectionIds: string[] = [...new Set((args.connection_ids as unknown[]).map((id) => reqCapStr(id, "connection_ids", 256)))];
        return d.connectionsBridge.grant(caller, { ticketId, connectionIds }, BACKGROUND_CONTEXT);
      }
      if (act === "use") {
        const connectionId = reqCapStr(args.connection_id, "connection_id", 256);
        return d.connectionsBridge.use(caller, { connectionId, operation: buildConnectionUseOp(args) }, BACKGROUND_CONTEXT);
      }
      return badArg(`Unsupported connections action: ${act}`);
    },
    life: async (src, args) => {
      assertSafeJsonTree(args, "life args");
      const act = args.action === undefined ? "health_status" : reqCapStr(args.action, "action", 64);
      if (args.params_json !== undefined) parseSafeJsonValue(args.params_json, "params_json", "object", 65_536);
      if (act.startsWith("health_")) {
        const q = act.slice(7);
        const validRead = q === "status" || q === "profile_get" || q === "digest" || q === "baselines" || q === "training_logs" || LIFE_READ_QUERIES.has(q);
        if (!validRead && !LIFE_HEALTH_WRITES.has(q)) return badArg(`不支持的健康操作 '${act}'。`);
        src.markPrivateHealth();
        if (d.appleHealth.isDegraded() || !d.appleHealth.getConfig().enabled || !d.appleHealth.getConfig().aiAccessEnabled) {
          return { enabled: false, reason: "apple_health_unavailable" };
        }
        if (LIFE_HEALTH_WRITES.has(q)) return unavail(`健康写入操作 '${act}' 尚未通过 kulo_life 开放。`);
        if (q === "status") return d.appleHealth.getStatus();
        if (q === "profile_get") return d.appleHealth.getProfile({ includeRevisions: true, includeRevisionSnapshots: false });
        if (q === "digest") return d.appleHealth.getDigest(optCapStr(args.date, "date", 16));
        if (q === "baselines") return d.appleHealth.getBaselines({ asOfDate: optCapStr(args.date, "date", 16) });
        if (q === "training_logs") return d.appleHealth.queryTrainingLogs({ days: args.days === undefined ? undefined : reqCapInt(args.days, "days", 1, 365) });
        return d.appleHealth.query(q as AppleHealthQueryAction, compact({
          date: optCapStr(args.date, "date", 16), fromDate: optCapStr(args.from_date, "from_date", 16),
          toDate: optCapStr(args.to_date, "to_date", 16), days: args.days === undefined ? undefined : reqCapInt(args.days, "days", 1, 365),
          metric: optCapStr(args.metric, "metric", 64), activityType: optCapStr(args.activity_type, "activity_type", 128),
          workoutId: optCapStr(args.workout_id, "workout_id", 128), limit: args.limit === undefined ? undefined : reqCapInt(args.limit, "limit", 1, 50),
        }));
      }
      if (act === "expression_set") {
        const face = reqCapStr(args.face, "face", 32);
        if (!EXPRESSIONS.has(face)) return badArg(`不支持的表情 '${face}'。`);
        return { ok: true, action: act, face };
      }
      if (LIFE_HA_ACTIONS.has(act)) return { ok: true, action: act };
      return badArg(`不支持的 kulo_life 操作 '${act}'。`);
    },
  };

  const getCapabilityFlags = () => ({
    browserPoolEnabled: d.computer.settings.browserEnabled,
    desktopEnabled: d.computer.settings.desktopEnabled,
    androidAvailable: listOnlineAndroids().length > 0,
  });

  const externalWorkerCapabilities: ExternalCapabilityRuntime = {
    browser: async (s, args) => capKernel.browser(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    desktop: async (s, args) => capKernel.desktop(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    android: async (s, args) => capKernel.android(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    skill: async (s, args) => capKernel.skill(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    web: async (s, args) => capKernel.web(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    livingSummary: async (s, args) => capKernel.livingSummary(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
  };

  const resolveMainBrainMcpTools = (opts: {
    kind: P.ExternalAgentKind; posture: P.MainBrainPosture; capabilityHints?: P.AgentCapabilityHints;
  }) => {
    const flags = getCapabilityFlags(), mem = d.getEffectiveMemoryConfig();
    const hints = opts.capabilityHints ?? DEFAULT_HINTS_BY_KIND[opts.kind];
    return arbitrateCapabilities({
      kind: opts.kind, posture: opts.posture, scope: "main",
      nativeWebSearch: hints?.nativeWebSearch, nativeBrowser: hints?.nativeBrowser,
      promptCapabilities: hints?.imageInput === false ? { image: false } : { image: true },
      host: {
        browserEnabled: flags.browserPoolEnabled, desktopEnabled: flags.desktopEnabled, androidOnline: flags.androidAvailable,
        memoryEnabled: Boolean(mem.enabled || d.memoryRuntime.builtinMemory.isEffectiveActive()),
        hasConnections: true, allowCollab: false, hasSkills: true,
      },
    }).enabledMcpTools;
  };

  const resolveExternalWorkerMcpTools = (ticket: Readonly<P.TicketRecord>) => {
    const binding = ticket.externalExecution?.binding;
    const kind = binding?.kind ?? "acp";
    const clients = d.settingsStore.getExternalClients?.() ?? {};
    const matchedClient = binding
      ? clients[P.externalClientConnectionId(binding)]
        ?? Object.values(clients).find((c) => c.kind === binding.kind && c.envId === binding.envId)
      : undefined;
    const hints = matchedClient?.capabilityHints ?? DEFAULT_HINTS_BY_KIND[kind];
    const flags = getCapabilityFlags(), mem = d.getEffectiveMemoryConfig();
    const role = d.settingsStore.getRoles()[ticket.role];
    const isAndroidDomain = ticket.executionDomain === "android";
    return arbitrateCapabilities({
      kind, posture: P.mainBrainPostureForKind(kind),
      scope: ticket.projectId ? "worker_project" : "worker_ephemeral",
      nativeWebSearch: hints?.nativeWebSearch,
      nativeBrowser: ticket.inheritedBrowserSession ? false : hints?.nativeBrowser,
      promptCapabilities: hints?.imageInput === false ? { image: false } : { image: true },
      host: {
        browserEnabled: !isAndroidDomain && flags.browserPoolEnabled, desktopEnabled: !isAndroidDomain && flags.desktopEnabled,
        androidOnline: Boolean(ticket.androidDeviceIds?.length || flags.androidAvailable),
        memoryEnabled: Boolean(mem.enabled || d.memoryRuntime.builtinMemory.isSharedEffectiveActive()),
        hasConnections: Boolean(ticket.connectionIds?.length),
        allowCollab: Boolean(ticket.externalExecution?.allowSubagents && role?.allowSubagents), hasSkills: true,
      },
    }).enabledMcpTools;
  };

  const isExternalWorkerToolAllowed = (ticket: Readonly<P.TicketRecord>, toolName: P.ExternalAgentMcpToolName) =>
    resolveExternalWorkerMcpTools(ticket).includes(toolName);

  const getSkillBundlePathsForAgent = async (kind: P.ExternalAgentKind) => {
    const bundles = await d.skills.listProjectableSkillBundles();
    if (bundles.length) void d.skills.recordSyncedAgents(bundles.map((b) => b.id), [kind]).catch(() => {});
    return bundles.map((b) => b.sourceDir);
  };

  const commitProposedFacts = async (
    ticket: Readonly<P.TicketRecord>, facts: NonNullable<P.WorkerReportRecord["proposedFacts"]>, context: Context,
  ) => {
    if (!ticket.projectId || !facts.length) return;
    const mem = d.getEffectiveMemoryConfig(), bm = d.memoryRuntime.builtinMemory;
    for (const fact of facts) {
      const content = d.redact(P.redactSensitiveText(fact.content)).trim();
      if (!content || !isSafeMemoryText(content)) continue;
      const title = fact.title ? d.redact(P.redactSensitiveText(fact.title)).trim().slice(0, 240) : `${ticket.title} · Fact`;
      if (mem.enabled && mem.accessMode !== "private-only") {
        await executeHindsightTool({
          config: mem, bank: "shared", toolName: "hindsight_retain",
          args: { title, content, ...(fact.category ? { category: fact.category } : {}) },
          caller: { role: "worker", conversationId: String(ticket.workerConversationId), ticketId: ticket.id, runEpoch: ticket.runEpoch, projectId: ticket.projectId, workerRole: ticket.role, sourceId: `proposed-fact:${ticket.id}:${ticket.runEpoch}` },
        }).catch(() => {});
      } else if (bm.isSharedEffectiveActive()) {
        await bm.retainExternalMcpMemory({ ticket, runId: ticket.externalExecution?.runId ?? ticket.id, title, content }, context).catch(() => {});
      }
    }
  };

  return {
    livingSummary, sharedBrowserPool, capabilityKernel: capKernel, mainBrainCapabilities, externalWorkerCapabilities,
    resolveMainBrainMcpTools, resolveExternalWorkerMcpTools, isExternalWorkerToolAllowed,
    getSkillBundlePathsForAgent, getCapabilityFlags, commitProposedFacts,
  };
}
