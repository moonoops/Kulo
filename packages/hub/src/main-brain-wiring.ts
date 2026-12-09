import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { EnvManager, MainBrainToolHandler } from "@kulo/env";
import {
  MAIN_BRAIN_MCP_TOOL_NAMES, redactSensitiveText,
  type AgentCapabilityHints, type DispatchTargetScope, type ExternalAgentInputAttachment,
  type ExternalAgentKind, type HindsightMemoryConfig, type MainBrainMcpToolName,
  type MainBrainPosture, type TicketCardView, type TicketRecord,
} from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import type { KuloConversationHistory } from "./conversation-history.js";
import { compact, isRecord } from "./core/validation.js";
import { EXECUTION_FILE_CHUNK_BYTES, writeExecutionFile } from "./execution-files.js";
import { executeHindsightTool, isSafeMemoryText } from "./hindsight.js";
import { readIdentityContext } from "./identity-files.js";
import { MainBrainAcpRunner, type MainBrainAuthorizedTurn, type MainBrainSettingsSlice } from "./main-brain-acp-runner.js";
import { selectMainBrainInlineImageIds, type MainBrainUploadReader } from "./main-brain-delta-sync.js";
import {
  dispatchMainBrainCapability, dispatchMainBrainMessages, dispatchMainBrainSchedule,
  type MainBrainCapabilitiesDeps, type MainBrainCapabilityHandler, type MainBrainCapabilitySource,
  type MainBrainCapabilityToolName, type MainBrainMessagesDeps, type MainBrainScheduleDeps, type MainBrainToolArgHelpers,
} from "./main-brain-tools.js";
import { findMatchingForgottenTerm, type ForgottenTermEntry } from "./personality.js";
import type { KuloProjects } from "./projects.js";
import { KuloStateDoc, isTicketUnfinished } from "./state.js";
import type { StopTicketOrigin, TicketControlService } from "./ticket-control-service.js";
import type { DispatchTicketInput, ModelOriginTurn, TicketDispatchService } from "./ticket-dispatch-service.js";
import type { DispatchTicketModelOutcome, SteerTicketParams } from "./tools-router.js";
import { sanitizeDiskFilename, type KuloUploadStore } from "./uploads.js";

export type {
  MainBrainAuthorizedTurn, MainBrainCapabilitiesDeps, MainBrainCapabilityHandler,
  MainBrainCapabilitySource, MainBrainMessagesDeps, MainBrainScheduleDeps,
};
export const MAIN_BRAIN_MCP_RESULT_MAX_BYTES = 128 * 1024;
const ALLOWED_TOOLS = new Set<string>(MAIN_BRAIN_MCP_TOOL_NAMES);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface MainBrainMcpDispatchDeps {
  authorizeToolCall(scope: { envId: string; conversationId: number; turnToken: string }): MainBrainAuthorizedTurn | undefined;
  dispatchTicketForModel(params: DispatchTicketInput, ctx?: Context): Promise<DispatchTicketModelOutcome>;
  stopTicket(id: string, reason: string | undefined, ctx?: Context, origin?: StopTicketOrigin): Promise<TicketCardView>;
  listTickets(convId: number, taskId?: string): Promise<unknown>;
  inspectWorker?(convId: number, taskId: string, ctx?: Context): Promise<unknown>;
  steerTicket?(params: SteerTicketParams & { originTurn?: ModelOriginTurn }, ctx?: Context): Promise<TicketCardView>;
  handleExternalAgentPermission?(
    input: { ticketId: string; permissionId: string; choiceId?: string; runEpoch: number; mode: "decide" | "ask_user"; reason?: string },
    source: { conversationId: number; callId: string }, ctx?: Context,
  ): Promise<unknown>;
  decideHostAction?(
    input: { requestId: string; decision: "approve" | "deny" | "ask_user"; reason?: string },
    source: { conversationId: number; callId: string }, ctx?: Context,
  ): Promise<unknown>;
  messages?: MainBrainMessagesDeps;
  schedule?: MainBrainScheduleDeps;
  capabilities?: MainBrainCapabilitiesDeps;
  memoryRecall(query: string, budget?: "low" | "mid" | "high"): Promise<unknown>;
  memoryRetain(content: string): Promise<unknown>;
  historySearch(convId: number, query: string): Promise<unknown>;
  redact(t: string): string;
}
export class MainBrainMcpDispatchError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "MainBrainMcpDispatchError"; }
}
function fail(code: string, message: string): never { throw new MainBrainMcpDispatchError(code, message); }
function badArg(message: string): never { throw new MainBrainMcpDispatchError("invalid_main_brain_tool_arguments", message); }
function argsObj(v: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(v)) badArg("参数无效。");
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) badArg("参数无效。");
  for (const k of Object.keys(v)) if (FORBIDDEN_KEYS.has(k) || !allowed.includes(k)) badArg(`不支持字段 '${k}'。`);
  return v;
}
function reqText(v: unknown, label: string, max: number): string {
  if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0")) badArg(`${label}无效。`);
  return v.trim();
}
const optText = (v: unknown, label: string, max: number) => (v === undefined ? undefined : reqText(v, label, max));
function optBool(v: unknown, label: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") badArg(`${label} 须为布尔值。`);
  return v;
}
function optInt(v: unknown, label: string, min: number, max: number): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) badArg(`${label} 无效。`);
  return v;
}
function optStrArr(v: unknown, label: string, maxItems: number, maxLen: number): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > maxItems) badArg(`${label} 列表无效。`);
  return v.map((x) => reqText(x, label, maxLen));
}
const ARG_HELPERS: MainBrainToolArgHelpers = { argsObj, reqText, optText, optBool, optInt, optStrArr, badArg };

export function createMainBrainMcpDispatcher(deps: MainBrainMcpDispatchDeps): MainBrainToolHandler {
  const redact = (t: string) => redactSensitiveText(deps.redact(t));
  const clean = (val: unknown): unknown => {
    const raw = JSON.stringify(val);
    if (raw === undefined) fail("main_brain_result_invalid", "结果无效。");
    const safe = redact(raw);
    if (Buffer.byteLength(safe, "utf8") > MAIN_BRAIN_MCP_RESULT_MAX_BYTES) fail("main_brain_result_too_large", "结果过大。");
    return JSON.parse(safe);
  };

  return async (inv) => {
    if (!inv || inv.scopeKind !== "main" || typeof inv.envId !== "string" || !inv.envId.trim() ||
        typeof inv.conversationId !== "number" || !Number.isSafeInteger(inv.conversationId) || inv.conversationId < 1 ||
        typeof inv.turnToken !== "string" || !inv.turnToken.trim()) {
      fail("main_brain_scope_invalid", "上下文无效。");
    }
    const turn = deps.authorizeToolCall({ envId: inv.envId, conversationId: inv.conversationId, turnToken: inv.turnToken });
    if (!turn || turn.conversationId !== inv.conversationId || turn.envId !== inv.envId || !Array.isArray(turn.inputEntryIds) || !turn.inputEntryIds.length) {
      fail("main_brain_scope_invalid", "授权无效或过期。");
    }
    if (!ALLOWED_TOOLS.has(inv.name)) fail("main_brain_tool_unknown", "不支持此工具。");
    const originTurn = { conversationId: turn.conversationId, inputEntryIds: [...turn.inputEntryIds] };

    switch (inv.name as MainBrainMcpToolName) {
      case "kulo_memory": {
        const a = argsObj(inv.args, ["action", "query", "content", "budget"]);
        if (a.action === "recall") {
          const q = reqText(a.query, "检索词", 3000), b = a.budget === undefined ? undefined : String(a.budget);
          if (b !== undefined && b !== "low" && b !== "mid" && b !== "high") badArg("预算无效。");
          return clean(await deps.memoryRecall(q, b as "low" | "mid" | "high" | undefined));
        }
        if (a.action === "retain") {
          const content = reqText(a.content, "记忆内容", 16_000);
          if (deps.redact(content) !== content || redact(content) !== content || !isSafeMemoryText(content)) {
            fail("main_brain_memory_secret", "禁止写入凭据明文。");
          }
          return clean(await deps.memoryRetain(content));
        }
        if (a.action === "history_search") {
          return clean(await deps.historySearch(turn.conversationId, reqText(a.query, "检索词", 3000)));
        }
        badArg("仅支持 recall/retain/history_search。");
      }
      case "kulo_dispatch": {
        const a = argsObj(inv.args, [
          "goal", "target_device", "target_scope", "project_id", "agent", "read_only",
          "scope", "acceptance", "attachments", "execute_at", "repeat_every_seconds",
        ]);
        const readOnly = optBool(a.read_only, "read_only");
        const atts = optStrArr(a.attachments, "附件", 16, 200);
        const targetScopeRaw = optText(a.target_scope, "target_scope", 32);
        if (targetScopeRaw !== undefined && targetScopeRaw !== "hub_local" && targetScopeRaw !== "sender_device") {
          badArg("target_scope 仅支持 hub_local 或 sender_device。");
        }
        const executeAt = optText(a.execute_at, "execute_at", 64);
        const repeatEverySeconds = optInt(a.repeat_every_seconds, "repeat_every_seconds", 1, 31_536_000);
        if (repeatEverySeconds !== undefined && !executeAt) badArg("repeat_every_seconds 须配合 execute_at 使用。");
        const goal = redact(reqText(a.goal, "目标", 16_000));
        const scope = optText(a.scope, "范围", 4000), acc = optText(a.acceptance, "验收", 4000);
        const out = await deps.dispatchTicketForModel(compact({
          commandId: `main-brain:${turn.conversationId}:${randomUUID()}`,
          title: goal.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim().slice(0, 60) || "后台任务",
          goal, scope: scope ? redact(scope) : goal, acceptance: acc ? redact(acc) : undefined,
          envId: optText(a.target_device, "设备", 120),
          targetScope: targetScopeRaw as DispatchTargetScope | undefined,
          projectId: optText(a.project_id, "项目", 120),
          role: optText(a.agent, "智能体", 120), workspaceMode: readOnly === true ? ("read_only" as const) : undefined,
          attachmentIds: atts?.length ? atts : undefined, executeAt, repeatEverySeconds,
          originConversationId: turn.conversationId, originTurn,
        }), BACKGROUND_CONTEXT);
        return clean(compact({
          ticket: out.ticket, inline_delivery: out.inlineDelivery,
          blocked_by_pending_merge: out.blockedByPendingMerge,
        }));
      }
      case "kulo_tasks": {
        const a = argsObj(inv.args, [
          "action", "task_id", "reason", "text", "interrupt", "permission_id", "run_epoch",
          "mode", "choice_id", "request_id", "decision",
        ]);
        if (a.action === "status") return clean(await deps.listTickets(turn.conversationId, optText(a.task_id, "任务", 120)));
        if (a.action === "inspect") {
          if (!deps.inspectWorker) fail("main_brain_tool_unavailable", "任务详情查询暂不可用。");
          return clean(await deps.inspectWorker(turn.conversationId, reqText(a.task_id, "任务", 120), BACKGROUND_CONTEXT));
        }
        if (a.action === "steer") {
          if (!deps.steerTicket) fail("main_brain_tool_unavailable", "任务推进能力暂不可用。");
          return clean({
            ticket: await deps.steerTicket(compact({
              commandId: `main-brain-steer:${turn.conversationId}:${randomUUID()}`,
              ticketId: reqText(a.task_id, "任务", 120),
              text: redact(reqText(a.text, "指令", 8000)),
              interrupt: optBool(a.interrupt, "interrupt"),
              originConversationId: turn.conversationId, originTurn,
            }), BACKGROUND_CONTEXT),
          });
        }
        if (a.action === "stop") {
          const id = reqText(a.task_id, "任务", 120), reason = optText(a.reason, "原因", 500) ?? "主脑请求停止任务";
          return clean({
            ticket: await deps.stopTicket(id, reason, BACKGROUND_CONTEXT, { conversationId: turn.conversationId, originTurn }),
          });
        }
        if (a.action === "approve_permission") {
          if (!deps.handleExternalAgentPermission) fail("main_brain_tool_unavailable", "外部客户端权限审批能力暂不可用。");
          const ticketId = reqText(a.task_id, "任务", 120);
          const permissionId = reqText(a.permission_id, "权限 ID", 200);
          const runEpoch = optInt(a.run_epoch, "run_epoch", 1, 10_000);
          if (runEpoch === undefined) badArg("run_epoch 无效。");
          const modeRaw = optText(a.mode, "mode", 20) ?? "decide";
          if (modeRaw !== "decide" && modeRaw !== "ask_user") badArg("mode 仅支持 decide 或 ask_user。");
          const mode: "decide" | "ask_user" = modeRaw;
          const choiceId = optText(a.choice_id, "choice_id", 200);
          if (mode === "decide" && !choiceId) badArg("mode='decide' 时必须提供 choice_id。");
          const reason = optText(a.reason, "原因", 500);
          return clean(await deps.handleExternalAgentPermission(
            compact({ ticketId, permissionId, runEpoch, mode, choiceId, reason }),
            { conversationId: turn.conversationId, callId: `mb-perm:${turn.conversationId}:${ticketId}:${runEpoch}:${permissionId}:${mode}` },
            BACKGROUND_CONTEXT,
          ));
        }
        if (a.action === "decide_host_action") {
          if (!deps.decideHostAction) fail("main_brain_tool_unavailable", "本机操作审批能力暂不可用。");
          const requestId = reqText(a.request_id, "request_id", 200);
          const decisionRaw = reqText(a.decision, "decision", 20);
          if (decisionRaw !== "approve" && decisionRaw !== "deny" && decisionRaw !== "ask_user") badArg("decision 仅支持 approve/deny/ask_user。");
          const decision: "approve" | "deny" | "ask_user" = decisionRaw;
          const reason = optText(a.reason, "原因", 500);
          return clean(await deps.decideHostAction(
            compact({ requestId, decision, reason }),
            { conversationId: turn.conversationId, callId: `mb-host:${turn.conversationId}:${requestId}:${decision}` },
            BACKGROUND_CONTEXT,
          ));
        }
        fail("main_brain_task_action_denied", "仅支持 status、inspect、steer、stop、approve_permission 与 decide_host_action。");
      }
      case "kulo_messages": {
        if (!deps.messages) fail("main_brain_tool_unavailable", "消息与通知桥接暂不可用。");
        return clean(await dispatchMainBrainMessages(deps.messages, inv.args, turn, ARG_HELPERS));
      }
      case "kulo_schedule": {
        if (!deps.schedule) fail("main_brain_tool_unavailable", "周期定时与关注规则暂不可用。");
        return clean(await dispatchMainBrainSchedule(deps.schedule, inv.args, turn, ARG_HELPERS));
      }
      case "kulo_life":
      case "kulo_browser":
      case "kulo_desktop":
      case "kulo_android":
      case "kulo_skill":
      case "kulo_connections":
      case "kulo_web":
      case "kulo_present": {
        return clean(await dispatchMainBrainCapability(
          deps.capabilities, inv.name as MainBrainCapabilityToolName, inv.args, turn, ARG_HELPERS,
          (name) => fail("main_brain_tool_unavailable", `能力工具 ${name} 暂不可用。`),
        ));
      }
    }
  };
}

// --- Hub Wiring & Image Materialization ---

export interface MainBrainWiring { runner: MainBrainAcpRunner; close(): Promise<void>; }

const sumTicket = (t: TicketRecord, redact: (s: string) => string) => compact({
  id: t.id, title: redact(t.title), status: t.status, role: t.role, envId: t.envId, projectId: t.projectId,
  runEpoch: t.runEpoch, waiting: Boolean(t.waiting), updatedAt: t.updatedAt, schedule: t.schedule,
  pendingPermissions: t.status === "running" && t.externalExecution?.pendingPermissions?.length
    ? t.externalExecution.pendingPermissions.map((p) => ({
        id: p.id, title: redact(p.title).slice(0, 200),
        choices: p.choices.map((c) => ({ id: c.id, label: redact(c.label) })),
      }))
    : undefined,
  summary: t.latestReport?.summary ? redact(t.latestReport.summary).slice(0, 400) : undefined,
});

async function* readChunks(h: fs.promises.FileHandle, size: number): AsyncGenerator<Uint8Array> {
  for (let off = 0; off < size; ) {
    const buf = Buffer.alloc(Math.min(EXECUTION_FILE_CHUNK_BYTES, size - off));
    const { bytesRead } = await h.read(buf, 0, buf.length, off);
    if (bytesRead <= 0) break;
    off += bytesRead;
    yield bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
  }
}

async function materializeImages(
  envMgr: EnvManager, uploads: Pick<KuloUploadStore, "getUpload">,
  envId: string, convId: number, attIds: readonly string[], epoch: number,
): Promise<ExternalAgentInputAttachment[]> {
  const { eligibleIds } = attIds.length ? selectMainBrainInlineImageIds(uploads, attIds) : { eligibleIds: [] };
  const desc = eligibleIds.length ? envMgr.getEnvDescriptor(envId) : undefined;
  if (!eligibleIds.length || !desc?.online || !desc.rootDir) return [];
  const pApi = desc.platform === "win32" ? path.win32 : path.posix;
  const scratch = pApi.join(desc.rootDir.replace(/[\\/]+$/, "") || desc.rootDir, "scratch", `main-brain-conv-${convId}`);
  const inputsDir = pApi.join(scratch, "inputs"), env = envMgr.createExecutionEnv(envId, scratch);
  try { getOrThrow(await env.createDir(inputsDir, { recursive: true }, BACKGROUND_CONTEXT)); } catch { return []; }

  const out: ExternalAgentInputAttachment[] = [];
  for (const [idx, id] of eligibleIds.entries()) {
    const loaded = uploads.getUpload(id);
    if (!loaded || loaded.record.kind !== "image" || loaded.record.internalOnly) continue;
    const name = `e${Math.max(1, epoch)}-${String(idx + 1).padStart(2, "0")}-${sanitizeDiskFilename(loaded.record.name)}`;
    let h: fs.promises.FileHandle | undefined;
    try {
      h = await fs.promises.open(loaded.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const { size } = await h.stat();
      let sha = loaded.record.sha256;
      if (!sha) {
        const hasher = createHash("sha256");
        for await (const c of readChunks(h, size)) hasher.update(c);
        sha = hasher.digest("hex");
      }
      const written = await writeExecutionFile({
        env, root: scratch, target: pApi.join(inputsDir, name), size, hash: sha,
        chunks: readChunks(h, size), overwrite: true, assertActive: async () => {}, context: BACKGROUND_CONTEXT,
      });
      out.push({ id: loaded.record.id, name: loaded.record.name, mimeType: loaded.record.mimeType, path: written.path, size, sha256: sha });
    } catch { /* non-fatal */ }
    finally { await h?.close().catch(() => {}); }
  }
  return out;
}

export function createMainBrainWiring(d: {
  harness: Harness; envManager: EnvManager; getSettings: () => MainBrainSettingsSlice; getIdentityDir: () => string;
  ambientModel: Pick<AmbientModelService, "status" | "completeDedicatedBackgroundJson">;
  memory: { getEffectiveConfig: () => HindsightMemoryConfig; builtinMemory: Pick<BuiltinMemoryService, "isEffectiveActive" | "recallForTool" | "retainFromTool">; getForgottenTerms: () => Promise<ForgottenTermEntry[]> };
  history: Pick<KuloConversationHistory, "search">; uploads: MainBrainUploadReader; projects: Pick<KuloProjects, "list">;
  tickets: {
    dispatch: Pick<TicketDispatchService, "dispatchTicketForModel">;
    stop: Pick<TicketControlService, "stopTicket">;
    steer?: (params: SteerTicketParams & { originTurn?: ModelOriginTurn }, ctx?: Context) => Promise<TicketCardView>;
    inspect?: (convId: number, taskId: string, ctx?: Context) => Promise<unknown>;
    handleExternalPermission?: NonNullable<MainBrainMcpDispatchDeps["handleExternalAgentPermission"]>;
    decideHostAction?: NonNullable<MainBrainMcpDispatchDeps["decideHostAction"]>;
  };
  messages?: MainBrainMessagesDeps;
  schedule?: MainBrainScheduleDeps;
  capabilities?: MainBrainCapabilitiesDeps;
  getLivingSummary?: (projectId?: string) => Promise<string | undefined>;
  updateLivingSummary?: (input: { projectId?: string; userText: string; assistantText: string; privateHealth?: boolean }) => Promise<void>;
  getSkillBundlePaths?: (kind: ExternalAgentKind) => Promise<string[]>;
  resolveEnabledMcpTools?: (opts: { kind: ExternalAgentKind; posture: MainBrainPosture; capabilityHints?: AgentCapabilityHints }) => string[];
  onLiveChange: (topicId: string, convId: number) => void; redact: (t: string) => string;
}): MainBrainWiring {
  const runner = new MainBrainAcpRunner({
    ...d,
    getLivingSummary: d.getLivingSummary,
    updateLivingSummary: d.updateLivingSummary,
    getSkillBundlePaths: d.getSkillBundlePaths,
    resolveEnabledMcpTools: d.resolveEnabledMcpTools,
    listProjects: () => d.projects.list(BACKGROUND_CONTEXT),
    getIdentityDocuments: () => { try { return readIdentityContext(d.getIdentityDir()); } catch { return []; } },
    getTopicMeta: async (tid) => {
      const t = (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.topics?.[tid];
      return t ? { projectId: t.projectId ?? undefined, targetDeviceId: t.targetDeviceId } : undefined;
    },
    materializeImageAttachments: (e, c, ids, ep) => materializeImages(d.envManager, d.uploads, e, c, ids, ep),
  });

  const caller = { role: "router" as const, conversationId: "main-brain" };
  const mem = d.memory, bm = mem.builtinMemory, memOff = { ok: false, message: "长期记忆服务未启用。" };
  const runHs = async (toolName: "hindsight_recall" | "hindsight_retain", args: Record<string, unknown>, config: HindsightMemoryConfig) => {
    const res = await executeHindsightTool({ toolName, args, bank: "private", config, caller });
    return compact({ engine: "hindsight", text: res.text, isError: res.isError ? true : undefined });
  };

  d.envManager.setMainBrainToolHandler(createMainBrainMcpDispatcher({
    authorizeToolCall: (s) => runner.authorizeToolCall(s),
    dispatchTicketForModel: (p, ctx) => d.tickets.dispatch.dispatchTicketForModel(p, ctx),
    stopTicket: (id, r, ctx, o) => d.tickets.stop.stopTicket(id, r, ctx, o),
    steerTicket: d.tickets.steer,
    inspectWorker: d.tickets.inspect,
    handleExternalAgentPermission: d.tickets.handleExternalPermission,
    decideHostAction: d.tickets.decideHostAction,
    messages: d.messages,
    schedule: d.schedule,
    capabilities: d.capabilities,
    listTickets: async (convId, taskId) => {
      const state = await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
      if (taskId) {
        const found = state?.tickets?.[taskId];
        return found ? { tickets: [sumTicket(found, d.redact)] } : { tickets: [], message: `未找到任务 ${taskId}。` };
      }
      const list = Object.values(state?.tickets ?? {})
        .filter((t) => t.originConversationId === convId || isTicketUnfinished(t))
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 15).map((t) => sumTicket(t, d.redact));
      return { tickets: list };
    },
    memoryRecall: async (query, budget) => {
      const cfg = mem.getEffectiveConfig();
      if (cfg.enabled) return runHs("hindsight_recall", compact({ query, budget }), cfg);
      if (!bm.isEffectiveActive()) return memOff;
      const limit = budget === "high" ? 10 : budget === "low" ? 4 : 6;
      return { engine: "builtin", hits: await bm.recallForTool({ caller, bank: "private", query, limit }, BACKGROUND_CONTEXT) };
    },
    memoryRetain: async (content) => {
      const cfg = mem.getEffectiveConfig();
      if (cfg.enabled) {
        const title = content.split(/\r?\n/, 1)[0]?.trim().slice(0, 80) || "个人记忆";
        const hit = findMatchingForgottenTerm(`${title}\n${content}`, await mem.getForgottenTerms());
        if (hit) return { engine: "hindsight", isError: true, text: `拒绝写入私有记忆：命中已遗忘词条「${hit.term}」。` };
        return runHs("hindsight_retain", { title, content }, cfg);
      }
      if (!bm.isEffectiveActive()) return memOff;
      const res = await bm.retainFromTool({ caller, bank: "private", content, callId: `main-brain-${randomUUID()}` }, BACKGROUND_CONTEXT);
      return { engine: "builtin", ...res };
    },
    historySearch: (convId, query) => d.history.search(convId, { query, scope: "conversation", limit: 8 }, BACKGROUND_CONTEXT),
    redact: d.redact,
  }));

  return { runner, async close() { d.envManager.setMainBrainToolHandler(undefined); await runner.close(); } };
}
