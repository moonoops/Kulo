import fs from "node:fs";
import type { LoopbackMcpServer } from "./loopback-mcp-server.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isWithinCanonicalDir as within } from "./platform-fs.js";
import {
  acpFileText, asObj, asStr, cleanupPipe, errCode, ExternalAgentRpc, resolveCancelOutcome,
  sha256, waitUntil, type ExternalAgentPipe, type ExternalAgentPipeFactory, type RpcValue,
} from "./external-agent-rpc.js";
import {
  isSupportedExternalAgentKind, KULO_VERSION,
  mainBrainPostureForKind, normalizeExternalContextUsage, resolveExternalModelEffortPolicy, validateCustomAcpArgs,
  type AgentCapabilityHints, type ExecutionTrustMode, type ExternalAgentBinding, type ExternalAgentCapabilities,
  type ExternalAgentContextUsage, type ExternalAgentInputAttachment, type ExternalAgentKind, type ExternalAgentModelInfo,
  type ExternalAgentQuotaProbeResult, type ExternalModelRequirement, type ExternalWorkspaceMode, type MainBrainPosture,
  type ExternalAgentAnswer, type ExternalAgentClarification, type ExternalAgentRequest, type ExternalAgentTokenUsage,
} from "@kulo/protocol";
import {
  ACP_ACTIVITY_KINDS, acpClientCapabilities, extractModelsFromAcpInitialize, getAcpFlavor,
  flattenOpts, isThoughtCfg, modeFromCfg, modeFromSession, modelsFromConfig,
} from "./external-agent-acp.js";
import { acpTokenUsage, ExternalRunawayObserver } from "./external-agent-usage.js";
import {
  externalRuntimePaths, isProtectedAcpPath, managedNativeProcess, nativeAgentEnvironment, resolveAcpPath,
} from "./external-agent-env.js";
import { buildAcpCapabilityHints, type DriverEvidence } from "./external-agent-evidence.js";
import { buildAcpPromptBlocks, prependKuloInstructions } from "./external-agent-validation.js";
import { buildThreePlaneTurnPrompt, isAcpCompactionNotification, type InstructionDeltaTracker, type ThreePlaneTurnPromptOptions } from "./main-brain-turn-context.js";
import {
  formatAcpTransportError, resolveWarmAcpArgs, type WarmPoolKey, type WarmSessionPool, type WarmTurnLease,
} from "./warm-session-pool.js";

export { buildAcpCapabilityHints, modelsFromConfig };
export {
  approvedAgentEnv, createExternalPipeFactory, externalRuntimePaths, isProtectedAcpPath, kindBinary,
  managedNativeProcess, nativeAgentEnvironment, resolveAcpPath, resolveExternalExecutable,
} from "./external-agent-env.js";
export { augmentedNativePath, parseLoginShellPathOutput, primeLoginShellPath, resolveLoginShellPath } from "./trusted-execution.js";
export { connectCodex, probeCodexQuota } from "./external-agent-codex.js";
export { connectPi, detectPiAuthenticated, PI_CAPABILITY_HINTS } from "./external-agent-pi.js";

type Kind = ExternalAgentKind;
type Model = ExternalAgentModelInfo;
export interface ExternalDriverContext {
  binding: ExternalAgentBinding; executable: string; cwd: string;
  workspaceMode?: ExternalWorkspaceMode; scratchNotesDir?: string; inputsDir?: string;
  overlapsProtected?: (p: string) => boolean; readOnly: boolean; prompt: string;
  developerInstructions?: string; attachments?: ExternalAgentInputAttachment[];
  modelId?: string; thinkingLevel?: string; serviceTier?: string; sessionId?: string;
  modelRequirement?: ExternalModelRequirement; accountRefDir?: string;
  connectionCheck?: boolean;
  runEpoch?: number; timeoutMs: number;
  managedMcp?: LoopbackMcpServer;
  servers: Array<{ name: string; url: string; headers?: Array<{ name: string; value: string }> }>;
  pipe: ExternalAgentPipeFactory;
  event(type: "message" | "thought" | "tool" | "permission" | "state" | "error", text: string): void;
  activity?(label?: string, source?: "runaway_guard"): void; quota?(snapshot: ExternalAgentQuotaProbeResult): void;
  contextUsage?(u: ExternalAgentContextUsage, s: { envId: string; sessionId: string; runEpoch: number }): void;
  tokenUsage?(u: ExternalAgentTokenUsage, sessionId: string): void;
  sessionMode?(mode: string, s: { envId: string; sessionId: string; runEpoch: number }): void;
  observe?(evidence: DriverEvidence): void;
  session(id: string): void; submitted(confirmedModelId?: string): void;
  /** Drivers with separate prompt write and acknowledgement steps. */
  sendingPrompt?(): void;
  clarification?(request: ExternalAgentClarification): Promise<ExternalAgentAnswer[] | undefined>;
  complete(state: "completed" | "failed" | "cancelled" | "uncertain", error?: string): void;
  permission(id: string, title: string, choices: Array<{ id: string; label: string; kind?: string }>, toolName?: string, detail?: AcpPermissionDetail): Promise<string>;
  controlRoot?: string; projectId?: string; coreProtectedPaths?: readonly string[]; trustMode?: ExecutionTrustMode; blockedEnvNames?: Iterable<string>;
  assertWorkspace?: (target?: string) => void;
  registerCleanup?: (cleanup: () => Promise<boolean>) => void;
  noLocalClient?: boolean; requireHttpMcp?: boolean; extraArgs?: string[]; systemPromptMetaAppend?: string;
  onAvailableCommands?: (names: string[]) => void; waitForAvailableCommandsMs?: number;
  onAcpSelection?: (sessionOrUpdate: RpcValue) => void;
  warmPool?: WarmSessionPool; prewarmOnly?: boolean; warmPosture?: MainBrainPosture;
  warmIsolationKey?: string; warmEnv?: Record<string, string>; warmPipeFactory?: ExternalAgentPipeFactory;
  /** Re-deliver changed instruction sections on resumed turns when the agent ignores `systemPrompt`. */
  instructionTracker?: InstructionDeltaTracker;
  threePlaneTurn?: ThreePlaneTurnPromptOptions;
  compacted?: () => void;
}
/** Structured ACP `toolCall` fields forwarded with a permission request (all optional, untrusted). */
export interface AcpPermissionDetail { toolKind?: string; locations?: string[]; rawInput?: unknown; requestHash?: string; verifiedReadPath?: string }
export interface ExternalDriver {
  cancel(): Promise<void>; steer?(p: string, a?: ExternalAgentInputAttachment[]): Promise<boolean>;
  close(): void; cleanup?(): Promise<boolean>;
}

export const headersMap = (s: { headers?: Array<{ name: string; value: string }> }): Record<string, string> =>
  Object.fromEntries((s.headers ?? []).map((h) => [h.name, h.value]));
export const externalCapabilities = (kind: Kind): ExternalAgentCapabilities => {
  const s = isSupportedExternalAgentKind(kind);
  return { resume: s, cancel: s, models: s, permissions: s, collaboration: s, terminalEvidence: kind === "grok-bot" ? "observed" : s ? "native" : "none" };
};

export function buildProbeRequest(
  binding: ExternalAgentBinding, cwd: string, modelId: string | undefined, taskId: string, requestId: string,
): Extract<ExternalAgentRequest, { operation: "run" }> {
  return {
    operation: "run", binding, taskId, runEpoch: 0, requestId,
    prompt: "", cwd, readOnly: true, allowSubagents: false, timeoutMs: 30_000, modelId,
  };
}

export function buildAcpPrewarmContext(
  req: Extract<ExternalAgentRequest, { operation: "prewarm" }>,
  runtime: Pick<ExternalDriverContext, "executable" | "cwd" | "warmPool" | "warmPipeFactory" | "pipe">,
  prep?: Pick<ExternalDriverContext, "readOnly" | "noLocalClient" | "extraArgs" | "warmEnv" | "warmIsolationKey"> & { posture: MainBrainPosture },
): ExternalDriverContext {
  return {
    binding: req.binding, ...runtime,
    readOnly: prep ? prep.readOnly : true,
    noLocalClient: prep ? prep.noLocalClient : false,
    extraArgs: prep?.extraArgs,
    warmEnv: prep?.warmEnv,
    warmPosture: prep?.posture,
    warmIsolationKey: prep?.warmIsolationKey,
    prewarmOnly: true,
    prompt: "", modelId: req.modelId, thinkingLevel: req.thinkingLevel, timeoutMs: 30_000, servers: [],
    event: () => {}, session: () => {}, submitted: () => {}, complete: () => {},
    permission: async () => "",
  };
}

function extractAcpPermissionDetail(call: RpcValue): AcpPermissionDetail | undefined {
  const toolKind = asStr(call.kind).trim().slice(0, 64) || undefined;
  const rawLocs: string[] = [];
  for (const loc of Array.isArray(call.locations) ? call.locations : []) {
    const p = typeof loc === "string" ? loc : asStr(asObj(loc).path);
    if (p.trim()) rawLocs.push(p.trim().slice(0, 4096));
  }
  for (const item of Array.isArray(call.content) ? call.content : []) {
    const o = asObj(item);
    if (asStr(o.type) === "diff" && asStr(o.path).trim()) rawLocs.push(asStr(o.path).trim().slice(0, 4096));
  }
  const locations = [...new Set(rawLocs)].slice(0, 16);
  const rawInput = call.rawInput !== undefined ? call.rawInput : call.raw_input;
  return toolKind || locations.length || rawInput !== undefined
    ? { ...(toolKind ? { toolKind } : {}), ...(locations.length ? { locations } : {}), ...(rawInput !== undefined ? { rawInput } : {}) }
    : undefined;
}

// Only explicit, single-file reads with a completely understood argument shape qualify.
function verifiedReadPath(call: RpcValue) {
  if (call.kind !== "read" || !["Read", "read_file", "read_text_file"].includes(asStr(call.name))
    || Object.keys(call).some(k => !["name", "kind", "title", "toolCallId", "status", "locations", "rawInput"].includes(k))) return;
  const input = asObj(call.rawInput), keys = Object.keys(input);
  if (keys.length !== 1 || !["path", "file_path"].includes(keys[0]!)) return;
  const path = asStr(input[keys[0]!]);
  if (!path || path.length > 4096 || path.trim() !== path) return;
  if (call.locations !== undefined && (!Array.isArray(call.locations)
    || call.locations.some(l => (typeof l === "string" ? l : asObj(l).path) !== path))) return;
  return path;
}

export async function attachDriverPipe(
  ctx: ExternalDriverContext, args: string[], readOnly: boolean, rpc: ExternalAgentRpc,
  onStderrText?: (text: string) => void,
): Promise<ExternalAgentPipe> {
  ctx.assertWorkspace?.();
  const pipe = await ctx.pipe({
    executable: ctx.executable, args, cwd: ctx.cwd, env: ctx.warmEnv ?? {}, isolated: false, readOnly,
    runtimePaths: externalRuntimePaths(ctx.executable),
    onStdout: (d) => rpc.accept(d),
    onStderr: (d) => {
      const txt = Buffer.from(d).toString("utf8");
      if (onStderrText) onStderrText(txt);
      else ctx.event("error", txt);
    },
  });
  rpc.attach(pipe);
  return pipe;
}

function createAcpLocalClient(ctx: ExternalDriverContext) {
  type Status = { exitCode: number | null; signal: string | null };
  type Term = { child: ChildProcessWithoutNullStreams; output: Buffer; limit: number; truncated: boolean; status?: Status; exited: Promise<Status>; cleanup: () => Promise<boolean> };
  const terms = new Map<string, Term>();
  const chk = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };
  const getTerm = (p: RpcValue) => { const t = terms.get(asStr(p.terminalId)); chk(t, "Unknown ACP terminal"); return t!; };
  const inDir = (t: string, r: string) => within(t, resolveAcpPath(r));
  const checkedPath = (raw: unknown, write: boolean): string => {
    chk(typeof raw === "string" && path.isAbsolute(raw), "ACP file path must be absolute");
    const t = resolveAcpPath(raw as string);
    ctx.assertWorkspace?.(t);
    chk(!(isProtectedAcpPath(t, write, ctx.binding.kind, ctx.trustMode) || ctx.overlapsProtected?.(t)), "ACP file access denied for protected path");
    return t;
  };
  return {
    async request(method: string, p: RpcValue): Promise<unknown> {
      if (method === "fs/read_text_file") {
        const content = acpFileText(await fs.promises.readFile(checkedPath(p.path, false)));
        if (p.line === undefined && p.limit === undefined) return { content };
        chk(p.line === undefined || (Number.isSafeInteger(p.line) && Number(p.line) >= 1), "Invalid ACP line");
        chk(p.limit === undefined || (Number.isSafeInteger(p.limit) && Number(p.limit) >= 0), "Invalid ACP limit");
        const start = Number(p.line ?? 1) - 1;
        return { content: content.split("\n").slice(start, p.limit === undefined ? undefined : start + Number(p.limit)).join("\n") };
      }
      if (method === "fs/write_text_file") {
        chk(typeof p.content === "string", "Invalid ACP file write");
        const target = checkedPath(p.path, true), inNotes = Boolean(ctx.scratchNotesDir && inDir(target, ctx.scratchNotesDir));
        if (ctx.inputsDir) chk(!inDir(target, ctx.inputsDir), "Task inputs are read-only");
        if (ctx.readOnly || ctx.workspaceMode === "read_only") chk(inNotes, "Read-only task cannot write outside scratch notes");
        else if (ctx.workspaceMode === "staged") chk(inDir(target, ctx.cwd) || inNotes, "Staged task cannot write outside staged workspace");
        const content = acpFileText(p.content as string);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        ctx.assertWorkspace?.(target);
        await fs.promises.writeFile(target, content, "utf8");
        return {};
      }
      if (method === "terminal/create") {
        chk(!(ctx.readOnly || ctx.workspaceMode === "read_only"), "Read-only task cannot spawn terminals");
        chk(typeof p.command === "string" && p.command && (p.args === undefined || (Array.isArray(p.args) && p.args.every((v) => typeof v === "string"))), "Invalid ACP terminal command");
        chk(ctx.controlRoot, "ACP terminal supervision unavailable");
        const env: NodeJS.ProcessEnv = { ...nativeAgentEnvironment(ctx.binding.kind, { terminal: true, trustMode: ctx.trustMode, blockedEnvNames: ctx.blockedEnvNames }) };
        for (const item of Array.isArray(p.env) ? p.env : []) {
          const v = asObj(item); chk(typeof v.name === "string" && typeof v.value === "string", "Invalid ACP terminal env");
          env[v.name as string] = v.value as string;
        }
        const limit = p.outputByteLimit === undefined ? 1024 * 1024 : Number(p.outputByteLimit);
        chk(Number.isSafeInteger(limit) && limit >= 0, "Invalid ACP output byte limit");
        const cwd = typeof p.cwd === "string" ? (ctx.assertWorkspace ? resolveAcpPath(p.cwd) : p.cwd) : ctx.cwd;
        ctx.assertWorkspace?.(cwd);
        const managed = managedNativeProcess({
          executable: p.command as string, args: (p.args ?? []) as string[],
          cwd, env, controlRoot: ctx.controlRoot!, projectId: ctx.projectId, coreProtectedPaths: ctx.coreProtectedPaths,
        });
        const term: Term = { ...managed, output: Buffer.alloc(0), limit, truncated: false, exited: Promise.resolve({ exitCode: null, signal: null }) };
        const append = (d: Buffer) => {
          const out = Buffer.concat([term.output, d]);
          term.truncated ||= out.length > limit;
          term.output = out.subarray(Math.max(0, out.length - limit));
        };
        term.child.stdout.on("data", append);
        term.child.stderr.on("data", append);
        term.exited = new Promise((ok, rej) => {
          term.child.once("close", (exitCode, signal) => { term.status = { exitCode, signal }; ok(term.status); });
          term.child.once("error", rej);
        });
        void term.exited.catch(() => {});
        const terminalId = randomUUID();
        terms.set(terminalId, term);
        ctx.registerCleanup?.(managed.cleanup);
        return { terminalId };
      }
      if (method === "terminal/output") {
        ctx.assertWorkspace?.();
        const t = getTerm(p);
        return { output: t.output.toString("utf8"), truncated: t.truncated, ...(t.status ? { exitStatus: t.status } : {}) };
      }
      if (method === "terminal/wait_for_exit") return getTerm(p).exited;
      if (method === "terminal/kill") { getTerm(p).child.kill(); return {}; }
      if (method === "terminal/release") {
        const t = getTerm(p);
        chk(await t.cleanup(), "ACP terminal cleanup is pending");
        terms.delete(asStr(p.terminalId));
        return {};
      }
      throw new Error(`Unsupported ACP method: ${method}`);
    },
    async close() { await Promise.all([...terms].map(async ([id, t]) => { if (await t.cleanup()) terms.delete(id); })); return terms.size === 0; },
  };
}

const firstNum = (...vals: unknown[]) => vals.find((v): v is number => typeof v === "number" && Number.isFinite(v));

function extractXaiComplete(method: string, params: RpcValue) {
  let src: RpcValue | undefined, sid = asStr(params.sessionId) || undefined;
  if (method === "x.ai/session/prompt_complete" || method === "_x.ai/session/prompt_complete") src = params;
  else if (method === "x.ai/session/update" || method === "_x.ai/session/update") {
    const u = asObj(params.update), k = asStr(u.sessionUpdate) || asStr(u.type);
    if (k === "prompt_complete" || k === "turn_complete") { src = u; sid ||= asStr(u.sessionId) || undefined; }
  }
  if (!src) return undefined;
  return {
    sessionId: sid, promptId: asStr(src.promptId) || asStr(src.requestId) || undefined,
    stopReason: asStr(src.stopReason) || "end_turn", error: asStr(asObj(src.error).message) || (typeof src.error === "string" ? src.error : undefined),
  };
}

export async function connectAcp(
  ctx: ExternalDriverContext, probe = false,
): Promise<{ driver: ExternalDriver; models: Model[]; capabilityHints?: AgentCapabilityHints }> {
  const flavor = getAcpFlavor(ctx.binding.kind), readOnly = Boolean(ctx.readOnly || ctx.workspaceMode === "read_only");
  let launchArgs: string[];
  if (ctx.binding.kind === "acp") {
    const v = ctx.binding.acpArgs !== undefined ? validateCustomAcpArgs(ctx.binding.acpArgs) : { ok: true as const, value: [] };
    if (!v.ok) throw new Error(v.error);
    launchArgs = v.value;
  } else {
    const baseArgs = flavor
      ? [...(probe ? (flavor.probeArgs ?? flavor.acpArgs) : readOnly ? (flavor.readOnlyArgs ?? flavor.acpArgs) : flavor.acpArgs)]
      : ["acp", "--process-per-session"];
    launchArgs = ctx.warmPool ? resolveWarmAcpArgs(ctx.binding.kind, baseArgs, true) : baseArgs;
  }
  if (ctx.extraArgs?.length) launchArgs.push(...ctx.extraArgs);
  const posture = ctx.warmPosture ?? mainBrainPostureForKind(ctx.binding.kind);
  const warmKey: WarmPoolKey | undefined = ctx.warmPool ? {
    kind: ctx.binding.kind,
    posture,
    executable: ctx.executable,
    isolationKey: ctx.warmIsolationKey ?? `${ctx.cwd}\0${readOnly ? "ro" : "rw"}\0${ctx.noLocalClient ? "nolocal" : "local"}\0${launchArgs.join("\0")}`,
  } : undefined;

  if (ctx.prewarmOnly && ctx.warmPool && warmKey) {
    const pre = await ctx.warmPool.prewarm({
      key: warmKey, args: launchArgs, cwd: ctx.cwd, env: ctx.warmEnv ?? {}, readOnly,
      noLocalClient: Boolean(ctx.noLocalClient), runtimePaths: externalRuntimePaths(ctx.executable),
      pipeFactory: ctx.warmPipeFactory ?? ctx.pipe,
      initializeMeta: flavor?.initializeMeta,
      cancelMeta: flavor?.cancelMeta,
    });
    return {
      driver: { cancel: async () => {}, close: () => {}, cleanup: async () => true },
      models: pre.initModels.models,
      capabilityHints: buildAcpCapabilityHints(ctx.binding.kind, pre.agentCapabilities, posture),
    };
  }

  const isResuming = Boolean(ctx.sessionId), runEpoch = ctx.runEpoch ?? 0;
  let sessionId = ctx.sessionId, activeGen = 0, activePromptId: string | undefined, lastMode: string | undefined;
  let submitted = false, closed = false, cancelReq = false, permCancel = false, sawOut = false, settled = false, supportsImage = false, supportsAudio = false, sawCmds = false, setupSucceeded = false;
  let settleFn: ((reason: string, err?: string) => void) | undefined, replayKick: (() => void) | undefined;
  let stderrTail = "";
  const tools = new Map<string, string>(), bufCfg = new Map<string, unknown[]>();
  const guard = new ExternalRunawayObserver(message => ctx.activity?.(message, "runaway_guard"));
  const bufUsage = new Map<string, ExternalAgentContextUsage>(), bufMode = new Map<string, string>();
  const waiters = new Set<() => void>(), wakeAll = () => { for (const w of [...waiters]) w(); };

  const emitUsage = (u: ExternalAgentContextUsage, sid: string) => {
    if (!closed && sid) ctx.contextUsage?.(u, { envId: ctx.binding.envId, sessionId: sid, runEpoch });
  };
  const emitMode = (raw: string, sid: string) => {
    if (closed || !sid) return;
    const clean = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 128);
    if (!clean || clean === lastMode) return;
    lastMode = clean; ctx.sessionMode?.(clean, { envId: ctx.binding.envId, sessionId: sid, runEpoch });
    if (!probe && /^(?:auto|bypass|bypass[_-]?permissions|yolo|full[_-]?auto|dangerously)/i.test(clean)) ctx.event("state", `Session mode: ${clean}`);
  };
  const route = <T>(val: T | undefined, nSid: string, buf: Map<string, T>, emit: (v: T, sid: string) => void) => {
    if (!val) return;
    if (sessionId) { if (nSid === sessionId) emit(val, sessionId); } else if (nSid) buf.set(nSid, val);
  };

  const local = ctx.noLocalClient ? undefined : createAcpLocalClient(ctx);
  const handleRequest = async (method: string, params: RpcValue, id: string | number): Promise<unknown> => {
    if (params.sessionId !== sessionId) throw new Error("Stale ACP session");
    if (method !== "session/request_permission") {
      if (ctx.noLocalClient || !local) throw Object.assign(new Error(`Local ACP method disabled: ${method}`), { code: -32601 });
      return local.request(method, params);
    }
    if (!submitted || closed || cancelReq) return { outcome: { outcome: "cancelled" } };
    const call = asObj(params.toolCall), callName = asStr(call.name).trim() || undefined;
    const callId = asStr(call.toolCallId);
    const opts = (Array.isArray(params.options) ? params.options : []).map(asObj).filter((v) => typeof v.optionId === "string");
    if (guard.acpBlocked(call, tools.get(callId))) {
      guard.dismiss(callId);
      const reject = opts.find(o => o.kind === "reject_once");
      return {
        outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" },
        _meta: { source: "runaway_guard", code: "runaway_action_blocked", message: "该动作反复失败。请改换方案、请求协助或报告失败。" },
      };
    }
    const choices = opts.map((v) => ({ id: asStr(v.optionId), label: asStr(v.name) || asStr(v.kind), ...(asStr(v.kind) ? { kind: asStr(v.kind).slice(0, 64) } : {}) }));
    if (!choices.length) { guard.dismiss(callId); return { outcome: { outcome: "cancelled" } }; }
    const choice = await ctx.permission(`acp:${sha256(String(id))}`, asStr(call.title) || callName || tools.get(callId) || "Permission", choices, callName, {
      ...extractAcpPermissionDetail(call), requestHash: sha256(JSON.stringify(params)), verifiedReadPath: verifiedReadPath(call),
    });
    const opt = opts.find((v) => v.optionId === choice);
    if (!opt || /reject|deny|cancel/i.test(asStr(opt.kind) || choice)) {
      guard.dismiss(callId);
      if (!closed && !cancelReq) permCancel = true;
      if (!opt) return { outcome: { outcome: "cancelled" } };
    }
    if (opt.kind === "allow_once" && callName === "call_mcp_tool" && !closed && !cancelReq) {
      ctx.managedMcp?.delivery?.agyHook?.authorize(callId, call.rawInput);
    }
    return { outcome: { outcome: "selected", optionId: choice } };
  };
  const handleNotification = (method: string, params: RpcValue) => {
    if (closed) return;
    if (flavor?.xaiPromptCompletionFallback && submitted && !settled) {
      const done = extractXaiComplete(method, params);
      if (done && (!done.sessionId || done.sessionId === sessionId) && (!done.promptId || !activePromptId || done.promptId === activePromptId)) {
        settleFn?.(done.stopReason ?? "end_turn", done.error); return;
      }
    }
    if (method !== "session/update") return;
    const u = asObj(params.update), kind = asStr(u.sessionUpdate), nSid = asStr(params.sessionId);
    if (isAcpCompactionNotification(kind, u, submitted) && (!sessionId || nSid === sessionId)) ctx.compacted?.();
    if (kind === "usage_update") {
      const used = firstNum(u.used, u.usedTokens, u.contextTokens, u.tokens);
      if (used !== undefined) {
        const usage = normalizeExternalContextUsage({
          usedTokens: used, contextWindow: firstNum(u.size, u.contextWindow, u.window, u.limit, u.maxTokens), updatedAt: Date.now(),
        });
        route(usage, nSid, bufUsage, emitUsage);
      }
    } else if (kind === "current_mode_update") {
      route(asStr(u.currentModeId).trim() || asStr(u.modeId).trim() || asStr(u.mode).trim() || undefined, nSid, bufMode, emitMode);
    } else if (kind === "config_option_update" && Array.isArray(u.configOptions)) {
      if (submitted && nSid === sessionId) ctx.onAcpSelection?.(u);
      route(modeFromCfg(u.configOptions), nSid, bufMode, emitMode);
    } else if (kind === "available_commands_update" && Array.isArray(u.availableCommands) && (!sessionId || nSid === sessionId)) {
      sawCmds = true;
      ctx.onAvailableCommands?.(u.availableCommands.map((c) => asStr(asObj(c).name)).filter(Boolean));
      wakeAll();
    }
    if (!submitted) {
      if (replayKick && (!sessionId || nSid === sessionId)) replayKick();
      if (kind === "config_option_update" && Array.isArray(u.configOptions)) {
        bufCfg.set(nSid || "__pending__", u.configOptions);
        if (!sessionId || nSid === sessionId) wakeAll();
      }
      return;
    }
    if (nSid !== sessionId) return;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const isMsg = kind === "agent_message_chunk";
      if (!isMsg) ctx.activity?.("Thinking...");
      for (const b of Array.isArray(u.content) ? u.content : [u.content]) {
        const i = asObj(b), c = i.type === "text" ? asStr(i.text) : "";
        if (isMsg && i.type === "text") { if (c) sawOut = true; ctx.event("message", c); }
        else if (!isMsg && c) ctx.event("thought", c);
      }
    } else if (kind === "token_usage") {
      if (u.model != null) ctx.onAcpSelection?.(u);
      const reported = acpTokenUsage(u, ctx.modelId);
      if (reported && !settled) ctx.tokenUsage?.(reported, nSid);
    } else if (ACP_ACTIVITY_KINDS.has(kind)) ctx.activity?.("Working...");
    else if (kind === "tool_call" || kind === "tool_call_update") {
      sawOut = true;
      const id = asStr(u.toolCallId);
      if (u.title) tools.set(id, asStr(u.title));
      if (u.status === "completed" || u.status === "failed") ctx.managedMcp?.delivery?.agyHook?.settle(id);
      guard.acpUpdate(u, tools.get(id));
      ctx.event("tool", asStr(u.title) || tools.get(id) || "Tool update");
    }
  };

  let lease: WarmTurnLease | undefined;
  let warmClosePromise: Promise<void> | undefined;
  let pipe: ExternalAgentPipe | undefined;
  let rpc: ExternalAgentRpc;
  const handleFailed = (err: Error) => {
    if (!closed && submitted && !settled) {
      settled = true;
      ctx.complete("uncertain", formatAcpTransportError(ctx.binding.kind, err, lease?.stderrTail() ?? stderrTail).message);
      driver.close();
    }
  };

  if (ctx.warmPool && warmKey) {
    lease = await ctx.warmPool.acquireTurn({
      key: warmKey, args: launchArgs, cwd: ctx.cwd, env: ctx.warmEnv ?? {}, readOnly,
      noLocalClient: Boolean(ctx.noLocalClient), runtimePaths: externalRuntimePaths(ctx.executable),
      pipeFactory: ctx.warmPipeFactory ?? ctx.pipe,
      initializeMeta: flavor?.initializeMeta,
      sessionId, cancelMeta: flavor?.cancelMeta,
    }, {
      onRequest: handleRequest, onNotification: handleNotification,
      onStderr: (txt) => ctx.event("error", txt), onFailed: handleFailed,
    });
    rpc = lease.rpc;
  } else {
    rpc = new ExternalAgentRpc({ request: handleRequest, notification: handleNotification, failed: handleFailed });
    pipe = await attachDriverPipe(ctx, launchArgs, readOnly, rpc, (txt) => {
      stderrTail = (stderrTail + txt).slice(-4096);
      ctx.event("error", txt);
    });
  }

  const sendPrompt = (promptText: string, attachments?: readonly ExternalAgentInputAttachment[]): boolean => {
    if (closed || settled || cancelReq || !submitted || !sessionId) return false;
    ctx.assertWorkspace?.();
    const gen = ++activeGen;
    const prompt = buildAcpPromptBlocks({
      promptText, supportsImage, supportsAudio, attachments, expectedInputsDir: ctx.inputsDir,
      overlapsProtected: ctx.overlapsProtected, onSkip: (r) => ctx.event("state", r),
    });
    if (prompt.some((p) => p.type === "image")) ctx.observe?.({ sentImages: true });
    const params: RpcValue = { sessionId, prompt };
    if (flavor?.xaiPromptCompletionFallback) {
      activePromptId = `kulo-xai-prompt-${randomUUID()}`;
      params._meta = { promptId: activePromptId, requestId: activePromptId };
    }
    void rpc.call("session/prompt", params, ctx.timeoutMs).then(
      (res) => { if (gen === activeGen) settleFn?.(asStr(res.stopReason)); },
      (err) => {
        if (gen === activeGen && !settled) {
          settled = true;
          ctx.complete("uncertain", formatAcpTransportError(ctx.binding.kind, err, lease?.stderrTail() ?? stderrTail).message);
          driver.close();
        }
      },
    );
    return true;
  };
  const driver: ExternalDriver = {
    cancel: async () => {
      cancelReq = true;
      if (lease) { await lease.cancel(sessionId); return; }
      if (sessionId) rpc.notify("session/cancel", { sessionId, ...(flavor?.cancelMeta ? { _meta: flavor.cancelMeta } : {}) });
    },
    steer: async (p, a) => sendPrompt(p, a),
    close: () => {
      if (closed) return;
      closed = true;
      if (lease) {
        if (settled || (probe && setupSucceeded)) {
          if (flavor?.closeSessionOnWarmRelease && sessionId) {
            const activeLease = lease;
            warmClosePromise = rpc.call("session/close", { sessionId }, 2_000).then(
              () => { activeLease.release(); },
              () => { activeLease.abortAndEvict(); },
            );
          } else {
            lease.release();
          }
        } else {
          lease.abortAndEvict();
        }
        return;
      }
      try { if (sessionId) rpc.notify("session/close", { sessionId }); } catch { /* ignore */ } finally { rpc.close(); }
    },
    cleanup: async () => {
      await warmClosePromise?.catch(() => {});
      const p = local ? await local.close() : true;
      if (lease) return p;
      return (pipe ? await cleanupPipe(pipe) : true) && p;
    },
  };
  const resolveThinking = (models: Model[], cur?: string) => {
    const req = ctx.thinkingLevel?.trim();
    if (!req || req === "auto") return undefined;
    const tid = ctx.modelId || cur || models.find((m) => m.isDefault)?.id;
    const pol = resolveExternalModelEffortPolicy(tid ? models.find((m) => m.id === tid) : undefined, ctx.binding.kind, models);
    return pol.capability === "unsupported" || (pol.capability === "supported" && !pol.efforts.includes(req)) ? undefined : req;
  };

  try {
    const init = lease
      ? lease.initResult
      : await rpc.call("initialize", {
        protocolVersion: 1, clientInfo: { name: "kulo", version: KULO_VERSION },
        clientCapabilities: acpClientCapabilities(ctx.noLocalClient),
        ...(flavor?.initializeMeta ? { _meta: flavor.initializeMeta } : {}),
      });
    const initModels = lease ? lease.initModels : extractModelsFromAcpInitialize(init);
    const caps = lease ? lease.agentCapabilities : asObj(init.agentCapabilities), sessCaps = asObj(caps.sessionCapabilities);
    const promptCaps = asObj(caps.promptCapabilities);
    supportsImage = Boolean(promptCaps.image); supportsAudio = Boolean(promptCaps.audio);
    const capabilityHints = buildAcpCapabilityHints(ctx.binding.kind, caps, posture);
    if (ctx.prewarmOnly) {
      setupSucceeded = true;
      return { driver, models: initModels.models, capabilityHints };
    }
    if (probe && flavor?.probeInitializeOnly && initModels.models.length) {
      if (ctx.modelId && !initModels.models.some((m) => m.id === ctx.modelId)) throw new Error("Selected model is not advertised");
      setupSucceeded = true;
      return { driver, models: initModels.models, capabilityHints };
    }
    const canHttpMcp = Boolean(asObj(caps.mcpCapabilities).http || flavor?.supportsHttpMcpWithoutCap);
    const mcpServers = canHttpMcp ? ctx.servers.map((s) => ({ type: "http", name: s.name, url: s.url, headers: s.headers ?? [] })) : [];
    const noHttpMcp = ctx.servers.length > 0 && !mcpServers.length;
    if (!probe && ctx.requireHttpMcp && noHttpMcp) {
      throw new Error(`${ctx.binding.kind} ACP client does not advertise HTTP MCP support; cannot mount Kulo main-brain tools`);
    }
    if (noHttpMcp) ctx.event("state", "Client does not advertise HTTP MCP; continuing with native tools");
    const append = noHttpMcp && ctx.servers.some(s => s.name === "kulo-task") ? undefined : ctx.systemPromptMetaAppend?.trim();
    const baseParams: RpcValue = {
      cwd: ctx.cwd, mcpServers,
      ...(sessCaps.systemPrompt && ctx.developerInstructions?.trim() ? { systemPrompt: { mode: "append", text: ctx.developerInstructions.trim() } } : {}),
      ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}),
    };

    let session: RpcValue;
    if (lease) await lease.beginHandshake(sessionId);
    try {
      ctx.assertWorkspace?.();
      if (sessionId) {
        const canResume = Boolean(sessCaps.resume);
        if (!caps.loadSession && !canResume) throw new Error("Agent does not support native session resume");
        if (!canResume && flavor?.sessionLoadReplayIdleReadiness) {
          let idle: NodeJS.Timeout | undefined;
          const p = rpc.call("session/load", { sessionId, ...baseParams });
          session = await new Promise<RpcValue>((ok, rej) => {
            let done = false;
            const fin = (v: RpcValue | Error) => { if (done) return; done = true; replayKick = undefined; if (idle) clearTimeout(idle); if (v instanceof Error) rej(v); else ok(v); };
            replayKick = () => { if (idle) clearTimeout(idle); idle = setTimeout(() => fin({ sessionId }), 1_200); idle.unref(); };
            void p.then(fin, (e: unknown) => fin(e instanceof Error ? e : new Error("ACP session/load failed")));
          });
        } else session = await rpc.call(canResume ? "session/resume" : "session/load", { sessionId, ...baseParams });
        // A resume/load reply may omit its ID. Never bind a different one to the
        // warm lease, send it the prompt, or close either session on mismatch.
        if (Object.hasOwn(session, "sessionId") && session.sessionId !== sessionId) {
          sessionId = undefined;
          throw new Error("Native session ID changed during ACP resume");
        }
      } else {
        session = await rpc.call("session/new", baseParams);
        sessionId = asStr(session.sessionId);
      }
      if (!sessionId) throw new Error("Agent returned no native session ID");
      if (lease) lease.bindSession(sessionId);
    } finally {
      lease?.endHandshake();
    }
    ctx.managedMcp?.delivery?.agyHook?.bindSession(sessionId);
    ctx.session(sessionId);
    const mergeCfg = () => { const b = bufCfg.get(sessionId!) ?? bufCfg.get("__pending__"); if (b && (!Array.isArray(session.configOptions) || !session.configOptions.length)) session = { ...session, configOptions: b }; };
    mergeCfg();
    const initMode = bufMode.get(sessionId) ?? modeFromSession(session); bufMode.clear();
    if (!lastMode && initMode) emitMode(initMode, sessionId);
    const preUsage = bufUsage.get(sessionId); bufUsage.clear();
    if (preUsage) emitUsage(preUsage, sessionId);
    let parsed = modelsFromConfig(session);
    if ((probe || Boolean(ctx.modelId || ctx.thinkingLevel)) && !parsed.models.length && !initModels.models.length && (flavor?.modelAdvertisementGraceMs ?? 0) > 0) {
      await waitUntil(waiters, flavor!.modelAdvertisementGraceMs!, () => { mergeCfg(); parsed = modelsFromConfig(session); return parsed.models.length > 0; });
    }
    let models = parsed.models.length ? parsed.models : initModels.models, curModel = parsed.currentModelId ?? initModels.currentModelId;
    let effortModelIds = parsed.effortModelIds, observed = parsed.currentModelId;
    const { configId, thoughtConfigId } = parsed;
    const useSetModel = flavor?.preferSetSessionModel || (!configId && (ctx.modelId || (ctx.thinkingLevel && !thoughtConfigId)));
    if (ctx.modelId && ((useSetModel ? models.length > 0 : true) && (!models.some((m) => m.id === ctx.modelId) || (!useSetModel && !configId)))) {
      throw new Error("Selected model is not advertised");
    }
    if (useSetModel) {
      const effModel = ctx.modelId || curModel || models.find((m) => m.isDefault)?.id;
      const effThink = flavor?.ignoresSetModelReasoningEffort ? undefined : resolveThinking(models, curModel);
      const variantId = effModel && effThink ? effortModelIds?.[effModel]?.[effThink.toLowerCase()] : undefined;
      const needsModelSwitch = Boolean(ctx.modelId && (!curModel || ctx.modelId !== curModel));
      if ((needsModelSwitch || Boolean(effThink)) && effModel) {
        observed = undefined;
        await rpc.call("session/set_model", {
          sessionId, modelId: variantId ?? effModel,
          ...(effThink && !variantId ? { _meta: { reasoningEffort: effThink } } : {}),
        });
      } else if (ctx.modelId && !effModel) {
        throw new Error("Selected model is not advertised");
      }
    } else {
      if (ctx.modelId && configId) {
        observed = undefined;
        const upd = await rpc.call("session/set_config_option", { sessionId, configId, value: ctx.modelId });
        if (Array.isArray(upd.configOptions)) {
          session = { ...session, configOptions: upd.configOptions };
          const ref = modelsFromConfig(session, { hadThoughtConfig: Boolean(thoughtConfigId) });
          observed = modelsFromConfig({ configOptions: upd.configOptions }).currentModelId;
          if (ref.models.length) models = ref.models; if (ref.currentModelId) curModel = ref.currentModelId;
          if (ref.currentModeId) emitMode(ref.currentModeId, sessionId);
          if (ref.effortModelIds) effortModelIds = ref.effortModelIds;
        }
      }
      const effThink = resolveThinking(models, curModel);
      if (effThink) {
        const opt = (Array.isArray(session.configOptions) ? session.configOptions : []).map(asObj).find(isThoughtCfg);
        if (opt && flattenOpts(opt.options).some((v) => v.value === effThink)) {
          const updated = await rpc.call("session/set_config_option", { sessionId, configId: opt.id, value: effThink });
          if (ctx.onAcpSelection) session = updated;
        } else {
          const baseModel = ctx.modelId || curModel || models.find((m) => m.isDefault)?.id;
          const variantId = baseModel ? effortModelIds?.[baseModel]?.[effThink.toLowerCase()] : undefined;
          if (variantId) {
            observed = undefined;
            await rpc.call("session/set_model", { sessionId, modelId: variantId });
          } else if (baseModel && !thoughtConfigId && !opt && !flavor?.ignoresSetModelReasoningEffort) {
            try {
              await rpc.call("session/set_model", { sessionId, modelId: baseModel, _meta: { reasoningEffort: effThink } });
            } catch (err) {
              if (errCode(err) !== -32601) throw err;
            }
          }
        }
      }
    }
    if (!probe && !isResuming && (ctx.waitForAvailableCommandsMs ?? 0) > 0 && !sawCmds) {
      await waitUntil(waiters, ctx.waitForAvailableCommandsMs!, () => sawCmds || closed);
      if (!sawCmds) throw new Error("main_brain_isolation_failed: missing available_commands_update");
    }
    if (!probe) {
      submitted = true;
      ctx.onAcpSelection?.(session);
      ctx.observe?.({ modelId: observed, version: asObj(init.agentInfo).version,
        imageInput: typeof promptCaps.image === "boolean" ? promptCaps.image : undefined });
      ctx.submitted();
      settleFn = (reason: string, err?: string) => {
        if (settled) return;
        settled = true;
        if (reason === "cancelled") {
          ctx.complete(...resolveCancelOutcome(
            cancelReq, permCancel, sawOut, cancelReq || permCancel ? undefined : err,
            "External agent spontaneously cancelled mid-turn without an explicit cancel request",
            "External agent cancelled without an explicit cancel request",
          ));
        } else if (reason === "end_turn") ctx.complete("completed");
        else if (["max_tokens", "max_turn_requests", "refusal"].includes(reason)) {
          ctx.event("state", `Stopped early: ${reason}`);
          ctx.complete("completed", err || `Stopped early (${reason})`);
        } else ctx.complete(cancelReq ? "uncertain" : "failed", err || `Unexpected stop reason: ${reason || "missing"}`);
        driver.close();
      };
      let promptText = ctx.prompt;
      let instrPlan: { commit(): void } | undefined;
      if (ctx.threePlaneTurn) {
        promptText = buildThreePlaneTurnPrompt({ ...ctx.threePlaneTurn, reanchor: ctx.threePlaneTurn.reanchor || !isResuming, nativeSystemDelivered: ctx.threePlaneTurn.nativeSystemDelivered || Boolean(sessCaps.systemPrompt), prompt: ctx.prompt });
      } else if (!sessCaps.systemPrompt) {
        if (ctx.instructionTracker && sessionId) {
          const plan = ctx.instructionTracker.plan({
            sessionId, resuming: isResuming, instructions: ctx.developerInstructions, prompt: ctx.prompt,
          });
          promptText = plan.text;
          instrPlan = plan;
        } else if (!isResuming) {
          promptText = prependKuloInstructions(ctx.developerInstructions, ctx.prompt);
        }
      }
      if (noHttpMcp) promptText += "\n\nNote: kulo-task HTTP MCP tools are unavailable; deliver findings directly in your final response.";
      if (sendPrompt(promptText, ctx.attachments)) instrPlan?.commit();
    }
    setupSucceeded = true;
    return { driver, models, capabilityHints };
  } catch (err) {
    driver.close();
    throw formatAcpTransportError(ctx.binding.kind, err, lease?.stderrTail() ?? stderrTail);
  }
}
