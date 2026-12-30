import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { SharedBrowserPool, type EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { KuloStateDoc } from "../state.js";
import { resolveAndroidToolAssets, resolveValidatedAndroidInput } from "../android-delivery.js";
import type { AmbientModelService } from "../ambient-model-service.js";
import { createDiagramPublisher, inspectAssetContent } from "../asset-publication.js";
import { prepareAttachmentPublication } from "../attachment-delivery.js";
import { matchesReportUpload, submittedReportForReview } from "../assistant-ticket-access.js";
import { arbitrateCapabilities } from "../capability-arbitrator.js";
import { computerAccess, type MainBrainToolSelection } from "../execution-capabilities.js";
import {
  CapabilityKernelError, createCapabilityKernel, resolveDesktopSessionId, workerSkillBundles, type CapabilityCallContext, type CapabilityKernel,
} from "../capability-kernel.js";
import type { AppleHealthService } from "../connectors/apple-health-service.js";
import type { AppleHealthQueryAction } from "../connectors/apple-health-store.js";
import { assertExternalAgentScope, type ExternalAgentToolScope } from "../external-agent-tools.js";
import { isSafeMemoryText } from "../memory-helpers.js";
import type { HubComputerController } from "../hub-computer-controller.js";
import type { HubConnectionsBridge } from "../hub-connections-bridge.js";
import type { LiveSettingsStore } from "../hub-kernel-ports.js";
import type { HubMediaDelivery } from "../hub-media-delivery.js";
import type { HubMemoryRuntime } from "../hub-memory-runtime.js";
import { LivingSummaryService, hasAppleHealthPrivateMarkers } from "../living-summary.js";
import { summaryAccess } from "../living-summary-history.js";
import type { MainBrainCapabilitiesDeps, MainBrainCapabilitySource } from "../main-brain-tools.js";
import { MediaJobError, type KuloMediaJobs } from "../media-jobs.js";
import type { KuloPersonality } from "../personality.js";
import { isWorkerRelayCommitted } from "../scheduler-relay.js";
import type { KuloSearch } from "../search.js";
import type { KuloSkills } from "../skills.js";
import type { ExternalCapabilityRuntime } from "../ticket-reconciler.js";
import { computerUseSessionId } from "../tools-computer-use.js";
import { UiCardError, type KuloUiCards } from "../ui-cards.js";
import { UploadError, type KuloUploadStore } from "../uploads.js";
import { ticketReviewScope, type TicketReviewScope } from "../ticket-review.js";
import { androidTargetsOf } from "../ticket-dispatch.js";
import { assertMediaSourcePolicy, canUseUploadSource, snapshotUploadScope } from "../upload-access.js";
import type { KuloVoiceService } from "../voice-service.js";
import { isWorkerProjectGrantCurrent } from "../worker-project-scope.js";
import { progressArguments } from "../work-progress-evidence.js";
import { reportMainProgressInTx } from "../work-progress.js";
import { compact, isRecord } from "./validation.js";

export interface HubCapabilityAssemblyDeps {
  stateDir: string;
  harness: Harness;
  envManager: EnvManager;
  computer: HubComputerController;
  settingsStore: LiveSettingsStore;
  ambientModel: AmbientModelService;
  memoryRuntime: HubMemoryRuntime;
  personality: KuloPersonality;
  skills: KuloSkills;
  proposeSkill?: import("../capability-kernel.js").CapabilityKernelDeps["proposeSkill"];
  search: KuloSearch;
  uploads: KuloUploadStore;
  uiCards: KuloUiCards;
  voice: KuloVoiceService;
  mediaJobs: KuloMediaJobs;
  appleHealth: AppleHealthService;
  connectionsBridge: HubConnectionsBridge;
  mediaDelivery?: Pick<HubMediaDelivery, "mediaSource" | "validateMediaInput" | "stageWorkerArtifact">;
  getAndroidHubId: () => string;
  canNotify?: () => Promise<boolean>;
  prepareDeviceAlert?: import("../device-alert.js").PrepareDeviceAlert;
  customizationEnabled?: boolean;
  permitsAlert?: () => boolean;
  getMainBrainPosture?: () => P.MainBrainPosture | undefined;
  redact: (text: string) => string;
}

export interface HubCapabilityAssembly {
  livingSummary: LivingSummaryService;
  closeBrowserPools(): Promise<void>;
  capabilityKernel: CapabilityKernel;
  mainBrainCapabilities: MainBrainCapabilitiesDeps;
  externalWorkerCapabilities: ExternalCapabilityRuntime;
  resolveMainBrainMcpTools(opts: MainBrainToolSelection): string[];
  resolveExternalWorkerMcpTools(ticket: Readonly<P.TicketRecord>): string[];
  isExternalWorkerToolAllowed(ticket: Readonly<P.TicketRecord>, toolName: P.ExternalAgentMcpToolName): boolean;
  getSkillBundlePathsForAgent(kind: P.ExternalAgentKind, ticket?: Readonly<P.TicketRecord>): Promise<string[]>;
  getCapabilityFlags(ticket?: Readonly<P.TicketRecord>): { browserPoolEnabled: boolean; desktopEnabled: boolean; androidAvailable: boolean };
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
  pi: { httpMcp: true, nativeWebSearch: false, imageInput: true, nativeBrowser: false },
  dsh: { nativeWebSearch: false, imageInput: false, nativeBrowser: false },
};
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const MEDIA_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9!#$%&'*+.^_`|~-]*\/[A-Za-z0-9][A-Za-z0-9!#$%&'*+.^_`|~-]*(?: *; *[A-Za-z0-9!#$%&'*+.^_`|~-]+=(?:[A-Za-z0-9!#$%&'*+.^_`|~:-]+|"[\x20-\x21\x23-\x5b\x5d-\x7e]*"))*$/u;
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

function capCtxFromWorker(
  s: ExternalAgentToolScope,
  t: Readonly<P.TicketRecord> | undefined,
): CapabilityCallContext {
  return compact({
    scope: "worker" as const, conversationId: t?.originConversationId ?? t?.workerConversationId,
    workerConversationId: t?.workerConversationId, topicId: t?.originTopicId, ticketId: s.taskId, taskId: s.taskId,
    runId: s.runId, runEpoch: s.runEpoch, envId: s.envId, projectId: t?.projectId,
    readOnly: t ? P.isEffectiveExternalReadOnly(t) : true, ownerId: `ticket:${s.taskId}`, audience: "worker" as const,
    androidDeviceIds: t ? androidTargetsOf(t) : [], browserSessionId: t?.inheritedBrowserSession?.sessionId,
    callId: s.callId, androidCalls: s.androidCalls,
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
  return badArg(`不支持的连接操作 '${op}'。`);
}

/** Assembles 0.2.0 unified capabilities, Living Summary, SharedBrowserPool, and MCP arbitration. */
export function createHubCapabilityAssembly(d: HubCapabilityAssemblyDeps): HubCapabilityAssembly {
  const livingSummary = new LivingSummaryService({
    stateDir: d.stateDir, redact: d.redact, getForgottenTerms: pid => d.personality.getForgottenTerms(pid),
    access: summaryAccess({ harness: d.harness, memory: d.memoryRuntime.builtinMemory, redact: d.redact }),
    getClearEpoch: (scope) => {
      const memory = d.memoryRuntime.builtinMemory;
      const mode = scope === "main" ? memory.getActiveMemoryMode() : memory.getExternalMemoryMode();
      return mode === "none" || memory.isBlocked ? undefined : memory.getCurrentEpochs().clearTargetEpoch;
    },
    ambientSummarize: async ({ scope, projectId, existing, userText, assistantText }) => {
      if (existing.length <= 1000 && (userText.trim().length + assistantText.trim().length) < 160) return undefined;
      if (await d.ambientModel.willUseCloudModel(false).catch(() => true)) return undefined;
      const res = await d.ambientModel.completeDedicatedBackgroundJson({
        diagnosticPurpose: "living_summary",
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

  // MCP calls can wait behind a local model. Recheck the live grant inside the summary queue.
  const summaryGuard = (ctx: CapabilityCallContext, write: boolean) => {
    if (ctx.scope === "main") return;
    return async () => {
      const { ticketId, runId, runEpoch, envId, projectId } = ctx;
      if (!ticketId || !runId || !runEpoch || !envId || !projectId) return forbid("缺少关联目录或任务信息。");
      await d.harness.commit(async (tx) => {
        const ticket = assertExternalAgentScope({ taskId: ticketId, runId, runEpoch, envId }, (await tx.doc(KuloStateDoc)).tickets);
        if (ticket.projectId !== projectId || (write && P.isEffectiveExternalReadOnly(ticket))
          || !(await isWorkerProjectGrantCurrent(tx, ticket))) return forbid("目录或任务授权已变更。");
      }, BACKGROUND_CONTEXT);
    };
  };

  // Pin each lease to a device even if the default worker changes mid-turn.
  const browserPoolsByEnv = new Map<string, SharedBrowserPool>();
  const closeBrowserPools = async () => {
    await Promise.all([...browserPoolsByEnv.values()].map(pool => pool.closeAll()));
    browserPoolsByEnv.clear();
  };
  const poolForEnv = (envId?: string) => {
    const targetEnvId = envId?.trim() || d.envManager.pickDefaultWorkerEnvId() || d.envManager.localEnvId;
    let pool = browserPoolsByEnv.get(targetEnvId);
    if (!pool) {
      pool = new SharedBrowserPool({
        port: { request: (req: P.ComputerUseRequest, sig?: AbortSignal) => d.envManager.requestComputerUse(targetEnvId, req, sig) },
      });
      browserPoolsByEnv.set(targetEnvId, pool);
    }
    return pool;
  };

  const listOnlineAndroids = (allowPaused = false) => d.envManager.listEnvs()
    .filter((e) => P.hasAndroidNativeCapability(e) && e.online && (allowPaused || (e.android?.enabled !== false && !e.android?.paused)))
    .map((e) => e.id);

  const assertAndroidActive = async (ctx: CapabilityCallContext, deviceId: string, allowPaused = false) => {
    await ctx.assertScope?.();
    if (!listOnlineAndroids(allowPaused).includes(deviceId)) {
      throw new CapabilityKernelError("android_grant_denied", "目标手机已离线、暂停或未启用，请检查手机状态。");
    }
    if (!ctx.ticketId || ctx.runEpoch === undefined) return;
    const t = (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[ctx.ticketId];
    if (!t || t.status !== "running" || t.waiting || t.runEpoch !== ctx.runEpoch || t.externalExecution?.runId !== ctx.runId ||
        t.workerConversationId !== ctx.workerConversationId || !androidTargetsOf(t).includes(deviceId) ||
        (P.isEffectiveExternalReadOnly(t) && !ctx.readOnly)) {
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

  const checkAuthorizedUpload = (ctx: CapabilityCallContext, assetId: string, scope: TicketReviewScope, report?: P.TicketRecord) => {
    const cid = requireMainChat(ctx, "仅主对话可以审阅或发布资产。");
    assertMediaSourcePolicy(scope, ctx);
    const up = d.uploads.getUpload(assetId, (r) => {
      if (canUseUploadSource(scope, r) === false) forbid("无权使用这份附件。");
      if (r.internalOnly && (!report || !matchesReportUpload(report, r)
        || scope.state.conversationToTicket[String(report.workerConversationId)] !== report.id)) {
        forbid("内部受限资产不可通过此接口读取或发布。");
      }
    });
    if (!up) return undefined;
    const st = scope.state;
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
    resolveBrowserPool: (ctx) => poolForEnv(ctx.envId),
    isBrowserEnabled: () => d.computer.settings.browserEnabled,
    onHandoffCard: async ({ ctx, target, profileRef, reason, url, app }) => {
      if (ctx.ticketId && ctx.runEpoch !== undefined) {
        const envId = ctx.envId ?? d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId;
        const sessionId = target === "desktop" ? resolveDesktopSessionId(ctx)
          : ctx.browserSessionId ?? poolForEnv(envId).getLease(profileRef)?.sessionId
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
      execute: async (envId, req, sig, ctx) => {
        const sid = "sessionId" in req && req.sessionId;
        if (ctx?.ticketId && sid) {
          const snap = await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
          const t = snap?.tickets[ctx.ticketId];
          if (!t || t.status !== "running" || t.waiting || t.runEpoch !== ctx.runEpoch || t.envId !== envId) return forbid("电脑任务执行资格已失效。");
          d.computer.ensureTicketSession(t, req.tool, sid, "app" in req ? req.app : undefined);
        }
        const res = await d.envManager.requestComputerUse(envId, req, sig);
        if (ctx?.ticketId && sid && req.action === "close" && res.ok) await d.computer.markTicketSessionClosed(ctx.ticketId, req.tool, sid);
        return res;
      },
      isEnabled: () => d.computer.settings.desktopEnabled,
      defaultEnvId: () => d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId,
    },
    android: {
      hubId: d.getAndroidHubId,
      assertActive: assertAndroidActive,
      canNotify: d.canNotify,
      prepareDeviceAlert: d.prepareDeviceAlert,
      execute: (deviceId, req, sig, permit) =>
        d.envManager.requestAndroid(deviceId, req, sig, permit ? () => permit.isCurrent() : d.permitsAlert),
      listDevices: (ctx) => {
        const allowed = ctx.androidDeviceIds !== undefined ? new Set(ctx.androidDeviceIds) : undefined;
        return d.envManager.listEnvs()
          .filter((e) => P.hasAndroidNativeCapability(e) && (!allowed || allowed.has(e.id)))
          .map((e) => ({ id: e.id, name: e.name, online: e.online, paused: Boolean(e.android?.paused), grants: e.android?.grants ?? [] }));
      },
      grantedDeviceIds: (_ctx, allowPaused) => listOnlineAndroids(allowPaused),
      resolveInput: ({ ctx, deviceId }, action, args) => {
        if (!d.mediaDelivery) throw new Error("音频附件需要当前Hub验证资源归属，不能直接访问文件路径。");
        return resolveValidatedAndroidInput(
          { uploads: d.uploads, mediaSource: (cid) => d.mediaDelivery!.mediaSource(cid), validateMediaInput: (id, src) => d.mediaDelivery!.validateMediaInput(id, src) },
          {
            ticketId: ctx.ticketId, conversationId: ctx.ticketId ? (ctx.workerConversationId ?? ctx.conversationId ?? 0) : (ctx.conversationId ?? 0),
            runEpoch: ctx.runEpoch, deviceId, assertActive: () => assertAndroidActive(ctx, deviceId),
          },
          action, args,
        );
      },
      resolveAssets: async ({ ctx, deviceId, stageForUser, allowPaused }, res) => {
        if (ctx.ticketId && ctx.runEpoch !== undefined && d.mediaDelivery) {
          const resolved = await resolveAndroidToolAssets(
            { uploads: d.uploads, snapshotState: () => d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT), stageWorkerArtifact: (att, src, callId) => d.mediaDelivery!.stageWorkerArtifact(att, src, callId) },
            {
              ticketId: ctx.ticketId, conversationId: ctx.workerConversationId ?? ctx.conversationId ?? 0,
              runEpoch: ctx.runEpoch, deviceIds: ctx.androidDeviceIds ?? [], readOnly: Boolean(ctx.readOnly),
              deviceId, supportsImages: false, stageForUser, assertActive: () => assertAndroidActive(ctx, deviceId, allowPaused),
            },
            res,
          );
          return { stagedAssets: resolved.stagedAssets };
        }
        if (isRecord(res.data)) {
          const assets = [...(res.data.attachment ? [res.data.attachment] : []), ...(Array.isArray(res.data.attachments) ? res.data.attachments : [])];
          if (assets.length > 8) throw new Error("手机返回的资源数量过多。");
          const scope = assets.length ? await snapshotUploadScope(d.harness, BACKGROUND_CONTEXT) : undefined;
          if (scope) assertMediaSourcePolicy(scope, ctx);
          for (const a of assets) {
            if (!isRecord(a) || typeof a.id !== "string") throw new Error("手机资源引用无效。");
            const loaded = d.uploads.getUpload(a.id, (r) => {
              if (!scope || canUseUploadSource(scope, r) === false) forbid("无权使用这份附件。");
            });
            if (!loaded || loaded.record.ownerId !== deviceId) throw new Error("手机资源不属于本次操作的目标设备。");
            if (ctx.conversationId !== undefined) d.uploads.bindAttachments([a.id], `conversation:${ctx.conversationId}`, loaded.record.ownerId);
          }
        }
        return { stagedAssets: [] };
      },
    },
    skills: d.skills, proposeSkill: d.proposeSkill, search: d.search,
    allowPrivateWebFetch: (ctx) => d.settingsStore.getExecutionTrustMode() === "trusted" && ctx.executionMode === "trusted" && ctx.envId === d.envManager.localEnvId,
    readLivingSummary: (inp, ctx) => livingSummary.readForScope(inp, summaryGuard(ctx, false)),
    writeLivingSummary: async (inp, ctx) => {
      if (hasAppleHealthPrivateMarkers(inp.summary) || (inp.section && hasAppleHealthPrivateMarkers(inp.section))) {
        throw new CapabilityKernelError("living_summary_forbidden", "Living Summary 禁止写入个人健康遥测数据。");
      }
      if (d.redact(inp.summary) !== inp.summary || P.redactSensitiveText(inp.summary) !== inp.summary || !isSafeMemoryText(inp.summary)) {
        throw new CapabilityKernelError("living_summary_secret", "Living Summary 禁止写入凭据或密钥。");
      }
      if (inp.scope === "worker_ephemeral") throw new CapabilityKernelError("living_summary_readonly", "临时任务不可修改全局 Living Summary。");
      const summary = await livingSummary.writeForScope(inp, summaryGuard(ctx, true));
      if (!summary) throw new CapabilityKernelError("living_summary_forbidden", "摘要内容无效或当前记忆范围不可用。");
      return compact({ ok: true, action: inp.action, scope: inp.scope, projectId: inp.projectId, summary });
    },
    presentation: {
      reportProgress: async (ctx, raw) => {
        const args = progressArguments(raw);
        if (!args) return badArg("进展需要一条简短的新发现与本轮来源原文。");
        const cid = requireMainChat(ctx, "只有主会话可以汇报进展。");
        const inputId = ctx.inputEntryId, proof = ctx.progressEvidence, callId = ctx.callId;
        if (!inputId || !proof || !callId) return { published: false, reason: "unverified" };
        await ctx.assertScope?.();
        return d.harness.commit(tx => reportMainProgressInTx(tx, {
          conversationId: cid, callId, args, origin: { kind: "external", inputId, proof },
        }), BACKGROUND_CONTEXT);
      },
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
        const found = checkAuthorizedUpload(ctx, assetId, await snapshotUploadScope(d.harness, BACKGROUND_CONTEXT));
        if (!found) return badArg("未找到要发布的资产。");
        const { cid, up } = found, callId = ctx.callId ?? `publish:${randomUUID()}`;
        const published = await d.uiCards.publishAsset(
          compact({ path: `asset:${assetId}`, assetId, name: optCapStr(a.name, "name", 240), mimeType: optCapStr(a.mime_type, "mime_type", 120), caption: optCapStr(a.caption, "caption", 500) }),
          { conversationId: cid, topicId: ctx.topicId ?? "root", callId, toolCallId: callId },
          async () => d.uploads.toChatAttachment(up.record),
          async (tx, asset) => {
            const current = checkAuthorizedUpload(ctx, assetId, await ticketReviewScope(tx));
            if (!current) return forbid("无权使用这份附件。");
            const delivery = await prepareAttachmentPublication(tx, d.uploads, cid, asset, undefined, ctx.inputEntryId);
            if (delivery?.duplicate) return delivery;
            d.uploads.bindAttachments([assetId], `conversation:${cid}`, current.up.record.ownerId);
            return delivery;
          },
        );
        return { ...published, status: "published" };
      },
      inspectAsset: async (ctx, a) => {
        const assetId = reqCapStr(a.asset_id, "asset_id", 200);
        const offset = a.offset === undefined ? undefined : reqCapInt(a.offset, "offset", 0, 10_000_000);
        const limit = a.limit === undefined ? undefined : reqCapInt(a.limit, "limit", 1, 24_000);
        const inspect = (scope: TicketReviewScope, report?: P.TicketRecord) => {
          const found = checkAuthorizedUpload(ctx, assetId, scope, report);
          if (!found) return { ok: false, message: "未找到资产。" };
          if (typeof d.uploads.readUploadBytes !== "function") {
            if (found.up.record.internalOnly) return unavail("报告内容暂不可读取。");
            return { asset: found.up.record };
          }
          try {
            const res = inspectAssetContent({ assetId, offset, limit }, d.uploads);
            if (found.up.record.internalOnly) {
              if (!isRecord(res.details) || res.details.inspection !== "text") return unavail("报告内容暂不可读取。");
              const { asset: _internal, ...page } = res.details;
              return page;
            }
            return isRecord(res.details) ? res.details : { asset: d.uploads.toChatAttachment(found.up.record) };
          } catch (err) {
            if (err instanceof UploadError) {
              if (err.status === 404) return { ok: false, message: err.message };
              return err.status === 403 ? forbid(err.message) : badArg(err.message);
            }
            throw err;
          }
        };
        const { reportReview, topicId } = ctx;
        if (!reportReview || !topicId || ctx.scope !== "main") return inspect(await snapshotUploadScope(d.harness, BACKGROUND_CONTEXT));
        const cid = requireMainChat(ctx, "仅主对话可以审阅资产。");
        return d.harness.commit(async tx => {
          const report = await submittedReportForReview(tx, cid, topicId, reportReview, assetId);
          return inspect(await ticketReviewScope(tx), report);
        }, BACKGROUND_CONTEXT);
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

  const deviceFor = (id: string) => d.envManager.getEnvDescriptor?.(id) ?? d.envManager.listEnvs().find(e => e.id === id);
  const deviceContext = (envId: string, tools?: readonly string[], ticket?: Readonly<P.TicketRecord>, frozen?: P.ExecutionTrustMode) => {
    const device = deviceFor(envId), access = computerAccess(device, d.computer.settings, ticket);
    const available = (name: string) => !tools || tools.includes(name);
    const capabilities = access.capabilities.filter(c =>
      (c !== "agent-browser" || available("kulo_browser")) && (c !== "agent-desktop" || available("kulo_desktop")));
    const executionMode = P.resolveEffectiveExecutionMode({
      hubTrustMode: device?.online ? P.stricterExecutionTrustMode(d.settingsStore.getExecutionTrustMode(), frozen) : "sandboxed",
      descriptor: device, isLocal: envId === d.envManager.localEnvId,
    });
    return { executionMode, skillRuntime: {
      platform: device?.platform, capabilities, executionDomain: ticket?.executionDomain ?? "computer" as const,
      androidAvailable: available("kulo_android") && (ticket ? !!androidTargetsOf(ticket).length : !!listOnlineAndroids().length),
    } };
  };
  const capCtxFromMain = (src: MainBrainCapabilitySource): CapabilityCallContext => compact({
    scope: "main" as const, conversationId: src.conversationId, topicId: src.topicId, inputEntryId: src.inputEntryIds.at(-1),
    envId: src.envId, ownerId: `main:${src.conversationId}`, callId: src.callId, audience: "chat" as const,
    scopedChat: !!src.scopedTools, ...deviceContext(src.envId, src.scopedTools ?? src.enabledTools, undefined, src.scopedTools ? "sandboxed" : undefined),
  });
  const mainBrainCapabilities: MainBrainCapabilitiesDeps = {
    browser: (src, args) => capKernel.browser(capCtxFromMain(src), args),
    desktop: (src, args) => capKernel.desktop(capCtxFromMain(src), args),
    android: (src, args) => capKernel.android({ ...capCtxFromMain(src), androidCalls: src.androidCalls, assertScope: src.assertScope }, args),
    skill: (src, args) => capKernel.skill(capCtxFromMain(src), args),
    web: (src, args) => capKernel.web(capCtxFromMain(src), args),
    present: (src, args) => {
      const ctx = capCtxFromMain(src);
      if (args.action === "report_progress") {
        ctx.progressEvidence = src.progressEvidence;
        ctx.assertScope = src.assertScope;
      }
      if (args.action === "inspect_asset" && src.relayRequestId && src.assistant) {
        ctx.reportReview = { requestId: src.relayRequestId, assistant: src.assistant };
      }
      return capKernel.present(ctx, args);
    },
    connections: async (src, args) => {
      assertSafeJsonTree(args, "connections args");
      const act = args.action === undefined ? "list" : reqCapStr(args.action, "action", 32);
      const caller = connCaller(src);
      if (act === "list") return d.connectionsBridge.list(caller, BACKGROUND_CONTEXT);
      if (act === "describe") {
        const id = reqCapStr(args.connection_id, "connection_id", 256);
        const expectedRevision = reqCapInt(args.expected_revision, "expected_revision", 1, 1_000_000_000);
        const category: P.ConnectionCategory | undefined = args.category === undefined ? undefined
          : (args.category === "credential" ? args.category : badArg("category 无效。"));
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

  const getCapabilityFlags = (ticket?: Readonly<P.TicketRecord>) => {
    const access = ticket ? computerAccess(deviceFor(ticket.envId), d.computer.settings, ticket) : d.computer.settings;
    return { browserPoolEnabled: access.browserEnabled, desktopEnabled: access.desktopEnabled,
      androidAvailable: ticket ? androidTargetsOf(ticket).length > 0 : listOnlineAndroids().length > 0 };
  };

  const workerContext = async (s: ExternalAgentToolScope, tool: "browser" | "desktop" | "skill" | "web") => {
    const st = await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT), t = st?.tickets[s.taskId];
    if (!t || t.status !== "running" || t.waiting || t.envId !== s.envId || t.runEpoch !== s.runEpoch) return forbid("任务执行资格已失效。");
    if (t.externalExecution || t.memberExecution) assertExternalAgentScope(s, st?.tickets);
    const mode = st?.ticketExecutionModes?.[t.id];
    const member = t.memberExecution && t.memberExecution.memberId !== "kulo";
    const frozen = member || mode?.runEpoch !== t.runEpoch ? "sandboxed" : mode.mode;
    const tools = resolveExternalWorkerMcpTools(t);
    if (!tools.includes(`kulo_${tool}`)) return forbid("本次任务无权使用此工具。");
    const ctx = { ...capCtxFromWorker(s, t), ...deviceContext(s.envId, tools, t, frozen) };
    if (tool === "browser") {
      if (t.inheritedBrowserSession && t.inheritedBrowserSession.envId !== s.envId) return forbid("浏览器会话不属于本次执行设备。");
      // Leave a verified manual transfer intact. Otherwise keep the member's
      // session separate from the shared profile and stable across handoffs.
      if (member && !ctx.browserSessionId) ctx.browserSessionId = computerUseSessionId({ ticketId: t.id, conversationId: t.workerConversationId, runEpoch: 1 });
    }
    return ctx;
  };
  const externalWorkerCapabilities: ExternalCapabilityRuntime = {
    browser: async (s, args) => capKernel.browser(await workerContext(s, "browser"), args),
    desktop: async (s, args) => capKernel.desktop(await workerContext(s, "desktop"), args),
    android: async (s, args) => {
      const ticket = assertExternalAgentScope(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets);
      return capKernel.android({ ...capCtxFromWorker(s, ticket), envId: s.envId }, args);
    },
    skill: async (s, args) => capKernel.skill(await workerContext(s, "skill"), args),
    web: async (s, args) => capKernel.web(await workerContext(s, "web"), args),
    livingSummary: async (s, args) => {
      const ticket = assertExternalAgentScope(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets);
      return capKernel.livingSummary({ ...capCtxFromWorker(s, ticket), envId: s.envId }, args);
    },
  };

  const resolveMainBrainMcpTools = (opts: MainBrainToolSelection) => {
    const access = computerAccess(deviceFor(opts.envId), d.computer.settings);
    const hints = opts.capabilityHints ?? DEFAULT_HINTS_BY_KIND[opts.kind];
    return arbitrateCapabilities({
      kind: opts.kind, posture: opts.posture, scope: "main",
      httpMcp: hints?.httpMcp, nativeWebSearch: hints?.nativeWebSearch, nativeBrowser: hints?.nativeBrowser,
      promptCapabilities: hints?.imageInput === false ? { image: false } : { image: true },
      host: {
        browserEnabled: access.browserEnabled, desktopEnabled: access.desktopEnabled, androidOnline: !!listOnlineAndroids().length,
        memoryEnabled: d.memoryRuntime.builtinMemory.isEffectiveActive(), customizationEnabled: d.customizationEnabled,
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
    const flags = getCapabilityFlags(ticket);
    const isAndroidDomain = ticket.executionDomain === "android";
    const enabled = arbitrateCapabilities({
      kind, posture: P.mainBrainPostureForKind(kind),
      scope: ticket.projectId ? "worker_project" : "worker_ephemeral",
      httpMcp: hints?.httpMcp, nativeWebSearch: hints?.nativeWebSearch,
      nativeBrowser: ticket.inheritedBrowserSession ? false : hints?.nativeBrowser,
      promptCapabilities: hints?.imageInput === false ? { image: false } : { image: true },
      host: {
        browserEnabled: !isAndroidDomain && flags.browserPoolEnabled, desktopEnabled: !isAndroidDomain && flags.desktopEnabled,
        androidOnline: flags.androidAvailable,
        memoryEnabled: !ticket.memberExecution && d.memoryRuntime.builtinMemory.isSharedEffectiveActive(),
        hasConnections: !!ticket.connectionIds?.length && d.connectionsBridge.hasTicketConnections(ticket),
        allowCollab: !ticket.memberExecution && !!Object.keys(ticket.externalExecution?.children ?? {}).length, hasSkills: true,
      },
    }).enabledMcpTools;
    if (ticket.memberExecution?.sourceEntryId && !ticket.parentTicketId && !ticket.schedule && hints?.httpMcp !== false) enabled.push("kulo_service");
    return enabled;
  };

  const isExternalWorkerToolAllowed = (ticket: Readonly<P.TicketRecord>, toolName: P.ExternalAgentMcpToolName) =>
    resolveExternalWorkerMcpTools(ticket).includes(toolName);

  const getSkillBundlePathsForAgent = async (kind: P.ExternalAgentKind, ticket?: Readonly<P.TicketRecord>) => {
    const bundles = ticket
      ? await workerSkillBundles(d.skills, deviceContext(ticket.envId, resolveExternalWorkerMcpTools(ticket), ticket).skillRuntime)
      : await d.skills.listProjectableSkillBundles();
    if (bundles.length) void d.skills.recordSyncedAgents(bundles.map((b) => b.id), [kind]).catch(() => {});
    return bundles.map((b) => b.sourceDir);
  };

  const commitProposedFacts = async (
    ticket: Readonly<P.TicketRecord>, facts: NonNullable<P.WorkerReportRecord["proposedFacts"]>, context: Context,
  ) => {
    if (!ticket.projectId || !facts.length) return;
    const relayKey = ticket.finalRelay?.key;
    const bm = d.memoryRuntime.builtinMemory;
    for (const fact of facts) {
      const content = d.redact(P.redactSensitiveText(fact.content)).trim();
      if (!content || !isSafeMemoryText(content)) continue;
      const title = fact.title ? d.redact(P.redactSensitiveText(fact.title)).trim().slice(0, 240) : `${ticket.title} · Fact`;
      if (relayKey !== undefined && !await d.harness.commit((tx) => isWorkerRelayCommitted(tx, ticket.id, relayKey), context)) return;
      if (bm.isSharedEffectiveActive()) {
        await bm.retainExternalMcpMemory({ ticket, runId: ticket.externalExecution?.runId ?? ticket.id, title, content }, context).catch(() => {});
      }
    }
  };

  return {
    livingSummary, closeBrowserPools, capabilityKernel: capKernel, mainBrainCapabilities, externalWorkerCapabilities,
    resolveMainBrainMcpTools, resolveExternalWorkerMcpTools, isExternalWorkerToolAllowed,
    getSkillBundlePathsForAgent, getCapabilityFlags, commitProposedFacts,
  };
}
