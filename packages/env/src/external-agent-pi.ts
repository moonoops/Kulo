import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as P from "@kulo/protocol";
import * as R from "./external-agent-rpc.js";
import { ExternalRunawayObserver, piTokenUsage } from "./external-agent-usage.js";
import { externalRuntimePaths, nativeAgentEnvironment, type ExternalDriver, type ExternalDriverContext } from "./external-agent-drivers.js";
import { resolveDriverImages } from "./external-agent-validation.js";
import { buildThreePlaneTurnPrompt } from "./main-brain-turn-context.js";
import {
  detectPiStoredAuth, diagnosePiFailure, isValidPiSessionId, preparePiRunDir,
} from "./pi-isolation.js";
import {
  createPiNativeMediaPatchSession, hasPiNativeRpcMediaSupport,
} from "./pi-native-media-patch.js";
import { preparePiMcpResults } from "./pi-mcp-results.js";

const { arr, asObj, asStr, defined, trim } = R;

const PI_THINKING_RANK = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const PI_THINKING_SET = new Set<string>(PI_THINKING_RANK);
const DIALOG_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);
const ULTRA_PROVIDER_ID = "google-ai-ultra";

export const PI_CAPABILITY_HINTS: P.AgentCapabilityHints = {
  httpMcp: true,
  nativeWebSearch: false,
  imageInput: true,
  nativeBrowser: false,
  posture: "isolated_brain",
};

export interface PiModelRef {
  provider: string;
  modelId: string;
}

export function formatPiModelRef(provider: string, modelId: string): string {
  return `${provider.trim()}/${modelId.trim()}`;
}

export function parsePiModelRef(raw: string | undefined): PiModelRef | undefined {
  const trimmed = raw?.trim() ?? "";
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
  const provider = trimmed.slice(0, slash).trim();
  const modelId = trimmed.slice(slash + 1).trim();
  return provider && modelId ? { provider, modelId } : undefined;
}

export function normalizePiThinkingLevel(raw: string | undefined): string | undefined {
  const level = raw?.trim().toLowerCase();
  if (!level || level === "auto") return undefined;
  if (level === "none" || level === "disabled") return "off";
  if (level === "adaptive") return "medium";
  return PI_THINKING_SET.has(level) ? level : undefined;
}

export function extractPiModelEfforts(
  rawModel: R.RpcValue,
): { efforts?: string[]; effortCapability: P.ExternalAgentEffortCapability } {
  const map = asObj(rawModel.thinkingLevelMap);
  const mapped = PI_THINKING_RANK.filter((level) => {
    const v = map[level];
    return typeof v === "string" && v.trim().length > 0;
  });
  if (mapped.length > 0) {
    return { efforts: [...mapped], effortCapability: "supported" };
  }
  if (rawModel.reasoning === false) {
    return { effortCapability: "unsupported" };
  }
  if (rawModel.reasoning === true) {
    return { efforts: ["off", "minimal", "low", "medium", "high", "xhigh"], effortCapability: "supported" };
  }
  return { effortCapability: "unknown" };
}

function formatPiDisplayName(provider: string, id: string, rawName?: string): string {
  const base = rawName?.trim() || id;
  if (provider === ULTRA_PROVIDER_ID) return `${base} (Google AI Ultra)`;
  return `${base} (${provider})`;
}

export function mapPiAvailableModels(rawModels: unknown, activeModel?: R.RpcValue): P.ExternalAgentModelInfo[] {
  const activeProv = trim(activeModel?.provider);
  const activeId = trim(activeModel?.id);
  const activeRef = activeProv && activeId && activeProv !== "unknown" && activeId !== "unknown"
    ? formatPiModelRef(activeProv, activeId)
    : undefined;

  const seen = new Set<string>();
  const items: Array<{ info: P.ExternalAgentModelInfo; provider: string; rawId: string }> = [];
  for (const raw of arr(rawModels)) {
    const m = asObj(raw);
    const provider = trim(m.provider);
    const id = trim(m.id);
    if (!provider || !id || provider === "unknown" || id === "unknown") continue;
    const ref = formatPiModelRef(provider, id);
    if (seen.has(ref)) continue;
    seen.add(ref);
    const { efforts, effortCapability } = extractPiModelEfforts(m);
    const info: P.ExternalAgentModelInfo = defined({
      id: ref,
      name: formatPiDisplayName(provider, id, trim(m.name)),
      efforts,
      effortCapability,
      isDefault: activeRef ? ref === activeRef : undefined,
    });
    items.push({ info, provider, rawId: id });
  }

  // Place Google AI Ultra models first so subscription-pool models stand out immediately in pickers.
  items.sort((a, b) => {
    const aUltra = a.provider === ULTRA_PROVIDER_ID ? 0 : 1;
    const bUltra = b.provider === ULTRA_PROVIDER_ID ? 0 : 1;
    if (aUltra !== bUltra) return aUltra - bUltra;
    return 0;
  });

  const models = items.map((i) => i.info);
  if (models.length > 0 && !models.some((m) => m.isDefault)) {
    const preferred = models.find((m) => m.id === `${ULTRA_PROVIDER_ID}/gemini-4-neon`)
      ?? models.find((m) => m.id.startsWith(`${ULTRA_PROVIDER_ID}/`))
      ?? models[0]!;
    preferred.isDefault = true;
  }
  return models;
}

export { detectPiStoredAuth as detectPiAuthenticated };

interface PendingRpc {
  command: string;
  resolve: (value: R.RpcValue) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export function buildPiLaunchArgs(opts: {
  probe: boolean;
  noLocalClient: boolean;
  readOnly: boolean;
  mcpServerNames: readonly string[];
  agentDir: string;
  sessionDir: string;
  sessionId?: string;
  systemPromptPath?: string;
  modelRef?: PiModelRef;
  thinkingLevel?: string;
  extraArgs?: readonly string[];
  extraExtensionPaths?: readonly string[];
}): string[] {
  const args: string[] = ["--mode", "rpc", "--offline", "--agent-dir", opts.agentDir];
  if (opts.probe) {
    args.push(
      "--no-session",
      "--no-tools",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
    );
    return args;
  }

  if (opts.noLocalClient) {
    // No built-in fs/shell or discovered extensions. Only builtin:mcp and Kulo's explicit per-run modules.
    args.push(
      "--no-builtin-tools",
      "--no-extensions",
      ...(opts.mcpServerNames.length ? ["-e", "builtin:mcp"] : []),
      ...(opts.extraExtensionPaths ?? []).flatMap((p) => ["-e", p]),
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
    );
    if (opts.systemPromptPath) {
      // Replace Pi's default coding-agent prompt with Kulo's lean Plane-1 static prompt for maximum cache reuse.
      args.push("--system-prompt", opts.systemPromptPath);
    }
  } else {
    // Federated main brain or external coding worker: preserve Pi coding tools (or read-only subset).
    if (opts.readOnly) {
      // Some Pi builds list the MCP server but omit its extension tools when
      // an explicit read-only tool list is used. Scope patterns to our own servers.
      const mcp = opts.mcpServerNames.filter(s => s === "kulo-task" || s === "kulo-brain")
        .map(s => `mcp__${s.replaceAll("-", "_")}__*`);
      args.push("--tools", ["read", "grep", "find", "ls", ...mcp].join(","));
    }
    args.push(
      "--no-extensions",
      ...(opts.mcpServerNames.length ? ["-e", "builtin:mcp"] : []),
      ...(opts.extraExtensionPaths ?? []).flatMap((p) => ["-e", p]),
      "--no-prompt-templates",
      "--no-themes",
    );
    const extraSkillArgs = (opts.extraArgs ?? []).filter(Boolean);
    if (extraSkillArgs.length > 0) {
      args.push("--no-skills", ...extraSkillArgs);
    }
    if (opts.systemPromptPath) {
      args.push("--append-system-prompt", opts.systemPromptPath);
    }
  }

  args.push("--session-dir", opts.sessionDir);
  if (opts.sessionId) {
    args.push("--session", opts.sessionId);
  }
  if (opts.modelRef) {
    args.push("--provider", opts.modelRef.provider, "--model", opts.modelRef.modelId);
  }
  if (opts.thinkingLevel) {
    args.push("--thinking", opts.thinkingLevel);
  }
  return args;
}

function extractAssistantFallbackText(message: R.RpcValue): string {
  const parts: string[] = [];
  for (const item of arr(message.content)) {
    const block = asObj(item);
    if (block.type === "text" && typeof block.text === "string" && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function extractUsageTokens(usage: R.RpcValue): number | undefined {
  const input = typeof usage.input === "number" && Number.isFinite(usage.input) ? usage.input : 0;
  const cacheRead = typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0;
  const cacheWrite = typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : 0;
  const total = input + cacheRead + cacheWrite;
  return total > 0 ? total : undefined;
}

export interface ConnectPiOptions {
  stateDir?: string;
  homeDir?: string;
  sourceAgentDir?: string;
  /** Override or disable (`false`) the best-effort pre-probe `pi update --models` catalog refresh. */
  refreshCatalog?: false | ((sourceAgentDir: string) => Promise<void> | void);
}

/**
 * Best-effort refresh of Pi's remote model catalog cache (`<sourceAgentDir>/models-store.json`)
 * via `pi --agent-dir <dir> update --models` so newly released provider models (e.g. `gemini-helium`
 * on Google AI Ultra) are discovered without upgrading the Pi binary.
 */
export async function refreshPiModelCatalogs(opts: {
  executable: string;
  sourceAgentDir: string;
  trustMode?: P.ExecutionTrustMode;
  blockedEnvNames?: Iterable<string>;
  warmEnv?: Record<string, string>;
  timeoutMs?: number;
}): Promise<boolean> {
  const env: NodeJS.ProcessEnv = {
    ...nativeAgentEnvironment("pi", { trustMode: opts.trustMode, blockedEnvNames: opts.blockedEnvNames }),
    ...(opts.warmEnv ?? {}),
    PI_CODING_AGENT_DIR: opts.sourceAgentDir,
    PI_SKIP_VERSION_CHECK: "1",
  };
  delete env.PI_OFFLINE;
  const res = await R.runBoundedProcess({
    executable: opts.executable,
    args: ["--agent-dir", opts.sourceAgentDir, "update", "--models"],
    env,
    timeoutMs: opts.timeoutMs ?? 8_000,
    maxBytes: 32_000,
    ignoreStderr: true,
  }).catch(() => undefined);
  return Boolean(res && !res.overflow && res.code === 0);
}

export async function connectPi(
  ctx: ExternalDriverContext,
  probe = false,
  opts?: ConnectPiOptions,
): Promise<{
  driver: ExternalDriver;
  models: P.ExternalAgentModelInfo[];
  authenticated: boolean | null;
  capabilityHints: P.AgentCapabilityHints;
}> {
  if (ctx.connectionCheck && ctx.sessionId) {
    throw new Error("连接测试不能续接已有会话。");
  }
  if (ctx.sessionId && !isValidPiSessionId(ctx.sessionId)) {
    throw new Error("Invalid Pi session ID");
  }

  const stateDir = opts?.stateDir ?? ctx.accountRefDir ?? path.join(os.tmpdir(), "kulo-pi-state");
  const mode = probe ? "probe" : (ctx.noLocalClient || ctx.warmPosture !== undefined) ? "main" : "worker";
  const ro = Boolean(ctx.readOnly || ctx.workspaceMode === "read_only");
  const requestedModel = parsePiModelRef(ctx.modelId);
  const requestedThinking = normalizePiThinkingLevel(ctx.thinkingLevel);
  if (mode === "main" && ctx.modelId !== undefined && !P.isPiModelId(ctx.modelId)) {
    throw new Error("请选择 Pi 目录中的有效型号。");
  }
  if (mode === "main" && ctx.thinkingLevel && !requestedThinking && ctx.thinkingLevel !== "auto") {
    throw new Error("请选择 Pi 支持的思考强度。");
  }
  const systemPrompt = !probe ? (ctx.developerInstructions?.trim() || ctx.threePlaneTurn?.staticPrompt?.trim() || undefined) : undefined;

  const runDir = preparePiRunDir({
    stateDir,
    mode,
    servers: probe ? [] : ctx.servers,
    systemPrompt,
    homeDir: opts?.homeDir,
    sourceAgentDir: opts?.sourceAgentDir,
  });

  if (probe && opts?.refreshCatalog !== false) {
    try {
      if (typeof opts?.refreshCatalog === "function") {
        await opts.refreshCatalog(runDir.sourceAgentDir);
      } else {
        const refreshTimeoutMs = Math.min(8_000, Math.max(2_000, Math.floor((ctx.timeoutMs || 15_000) / 3)));
        await refreshPiModelCatalogs({
          executable: ctx.executable,
          sourceAgentDir: runDir.sourceAgentDir,
          trustMode: ctx.trustMode,
          blockedEnvNames: ctx.blockedEnvNames,
          warmEnv: ctx.warmEnv,
          timeoutMs: refreshTimeoutMs,
        });
      }
      runDir.syncModelsStore();
    } catch { /* best-effort catalog refresh; fall back to cached or bundled models */ }
  }

  // Optional isolated patch module for native audio/video on supported Pi models (no-op for other models).
  const mediaPatch = !probe
    ? createPiNativeMediaPatchSession({
        agentDir: runDir.agentDir,
        modelId: ctx.modelId,
        inputsDir: ctx.inputsDir,
        overlapsProtected: ctx.overlapsProtected,
        onSkip: (r) => ctx.event("state", r),
      })
    : undefined;

  const mcpResults = probe ? undefined : preparePiMcpResults(ctx, runDir.agentDir);
  const args = buildPiLaunchArgs({
    probe,
    noLocalClient: Boolean(ctx.noLocalClient),
    readOnly: ro,
    mcpServerNames: ctx.servers.map(s => s.name),
    agentDir: runDir.agentDir,
    sessionDir: runDir.sessionDir,
    sessionId: ctx.sessionId,
    systemPromptPath: runDir.systemPromptPath,
    modelRef: requestedModel,
    thinkingLevel: requestedThinking,
    extraArgs: ctx.extraArgs,
    extraExtensionPaths: [
      ...(mediaPatch ? [mediaPatch.extensionPath] : []),
      ...(mcpResults ? [mcpResults.extensionPath] : []),
    ],
  });

  const pending = new Map<string, PendingRpc>();
  const guard = new ExternalRunawayObserver(message => ctx.activity?.(message, "runaway_guard"));
  let seq = 0;
  const decoder = new StringDecoder("utf8");
  let stdoutBuf = "";
  let stderrTail = "";
  let pipe: R.ExternalAgentPipe | undefined;
  let loadingMcp = Boolean(mcpResults);
  const mcpLoadFailed = () => loadingMcp &&
    stderrTail.includes(`Failed to load extension "${mcpResults?.extensionPath}"`);

  const st = {
    sid: ctx.sessionId,
    promptModel: undefined as PiModelRef | undefined,
    usageIds: new Set<string>(),
    contextWindow: 0,
    closed: false,
    settled: false,
    cancelReq: false,
    sawOut: false,
    sawTextDelta: false,
    lastError: undefined as string | undefined,
    aborted: false,
  };

  const rejectAllPending = (err: Error) => {
    for (const [id, item] of pending) {
      pending.delete(id);
      clearTimeout(item.timer);
      item.reject(err);
    }
  };

  const writeLine = (payload: Record<string, unknown>) => {
    if (!pipe || st.closed) throw new Error("Pi RPC pipe is closed");
    pipe.write(`${JSON.stringify(payload)}\n`);
  };

  const sendCommand = (cmd: Record<string, unknown>, timeoutMs: number = P.MODEL_TIMEOUTS.connectMs, accepted?: () => void): Promise<R.RpcValue> => {
    const id = `kulo-pi-${++seq}`;
    const commandName = asStr(cmd.type) || "unknown";
    return new Promise<R.RpcValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Pi RPC command "${commandName}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      // The prompt acknowledgement and a runaway delta can share one stdout
      // chunk. Mark submission before processing any later frame in that chunk.
      pending.set(id, { command: commandName, reject, timer, resolve: value => {
        try { accepted?.(); resolve(value); }
        catch (error) { reject(error); }
      } });
      try {
        writeLine({ ...cmd, id });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const reportContextUsage = (usedTokens: number | undefined, contextWindow: number | undefined) => {
    if (probe || !st.sid || ctx.runEpoch === undefined || !ctx.contextUsage) return;
    if (usedTokens === undefined || !Number.isFinite(usedTokens) || usedTokens <= 0) return;
    const cw = contextWindow && contextWindow > 0 ? contextWindow : (st.contextWindow > 0 ? st.contextWindow : undefined);
    const normalized = P.normalizeExternalContextUsage({ usedTokens, contextWindow: cw, updatedAt: Date.now() });
    if (normalized) {
      ctx.contextUsage(normalized, { envId: ctx.binding.envId, sessionId: st.sid, runEpoch: ctx.runEpoch });
    }
  };

  const finish = (state: "completed" | "failed" | "cancelled" | "uncertain", error?: string) => {
    if (st.settled) return;
    st.settled = true;
    const diagnosed = error ? (diagnosePiFailure(error, ctx.modelId)?.message ?? error) : undefined;
    ctx.complete(state, diagnosed);
    if (!st.closed) {
      st.closed = true;
      pipe?.close();
    }
  };

  const finalizeSettled = async (evAborted: boolean) => {
    if (st.settled || probe) return;
    st.promptModel = undefined;
    if (!st.closed) {
      try {
        const statsRes = await sendCommand({ type: "get_session_stats" }, 1_500);
        const cu = asObj(asObj(statsRes.data).contextUsage);
        const tokens = typeof cu.tokens === "number" ? cu.tokens : undefined;
        const cw = typeof cu.contextWindow === "number" ? cu.contextWindow : undefined;
        reportContextUsage(tokens, cw);
      } catch { /* best-effort stats */ }
    }
    if (evAborted || st.cancelReq || st.aborted) {
      finish("cancelled");
    } else if (st.lastError) {
      finish("failed", st.lastError);
    } else {
      finish("completed");
    }
  };

  const handleMessage = (msg: R.RpcValue) => {
    const type = asStr(msg.type);
    if (type === "response") {
      const id = asStr(msg.id);
      const item = id ? pending.get(id) : undefined;
      if (!item) return;
      pending.delete(id);
      clearTimeout(item.timer);
      if (msg.success === true) item.resolve(msg);
      else item.reject(new Error(asStr(msg.error) || `Pi RPC "${item.command}" failed`));
      return;
    }

    if (type === "extension_ui_request") {
      const id = asStr(msg.id);
      const method = asStr(msg.method);
      if (id && DIALOG_UI_METHODS.has(method) && !st.closed) {
        R.ignore(() => writeLine({ type: "extension_ui_response", id, cancelled: true }));
      }
      return;
    }

    if (probe || st.settled) return;

    if (type === "message_start") {
      const m = asObj(msg.message);
      if (asStr(m.role) === "assistant") { guard.resetStream(); st.sawTextDelta = false; }
      return;
    }

    if (type === "message_update") {
      const ev = asObj(msg.assistantMessageEvent);
      const evType = asStr(ev.type);
      if (guard.piStream(ev)) {
        // Abort only the active RPC prompt. A submitted native turn may already
        // have performed side effects, even if no text made it back to Env.
        R.ignore(() => writeLine({ type: "abort", id: `kulo-pi-${++seq}` }));
        finish("failed", "runaway_tool_input: Pi 工具参数持续重复，已中止当前请求。请核对执行情况后更换方案。");
        return;
      }
      if (evType === "text_delta") {
        const delta = asStr(ev.delta);
        if (delta) {
          st.sawTextDelta = true;
          st.sawOut = true;
          ctx.event("message", delta);
        }
      } else if (evType === "thinking_delta") {
        const delta = asStr(ev.delta);
        if (delta) {
          st.sawOut = true;
          ctx.event("thought", delta);
        }
      } else if (evType === "toolcall_start") {
        const toolName = trim(ev.toolName);
        ctx.activity?.(toolName ? `Calling ${toolName}...` : "Calling tool...");
      } else if (evType === "error") {
        const errObj = asObj(ev.error);
        st.lastError = trim(errObj.errorMessage) || st.lastError || "Pi model stream error";
      }
      const usage = asObj(msg.usage);
      const used = extractUsageTokens(usage);
      if (used !== undefined) reportContextUsage(used, st.contextWindow);
      return;
    }

    if (type === "tool_execution_start" || type === "tool_execution_end") {
      guard.piExecution(msg);
      if (type === "tool_execution_end") return;
      const toolName = trim(msg.toolName) || "tool";
      st.sawOut = true;
      ctx.event("tool", toolName);
      return;
    }

    if (type === "message_end") {
      const m = asObj(msg.message);
      if (asStr(m.role) !== "assistant") return;
      if (!st.sawTextDelta) {
        const fallback = extractAssistantFallbackText(m);
        if (fallback) {
          st.sawOut = true;
          ctx.event("message", fallback);
        }
      }
      st.sawTextDelta = false;
      const stopReason = asStr(m.stopReason);
      if (stopReason === "error") {
        st.lastError = trim(m.errorMessage) || st.lastError || "Pi model request failed";
      } else if (stopReason === "aborted") {
        st.aborted = true;
      }
      const target = st.promptModel, responseId = asStr(m.responseId);
      if (target && st.sid && (!m.provider || target.provider === m.provider) && (!m.model || target.modelId === m.model)
        && (!responseId || !st.usageIds.has(responseId))) {
        const reported = piTokenUsage(m.usage);
        if (reported) {
          if (responseId) st.usageIds.add(responseId);
          ctx.tokenUsage?.(reported, st.sid);
        }
      }
      const used = extractUsageTokens(asObj(m.usage));
      if (used !== undefined) reportContextUsage(used, st.contextWindow);
      return;
    }

    if (type === "compaction_end") {
      if (msg.aborted !== true && msg.result) {
        ctx.compacted?.();
      }
      return;
    }

    if (type === "auto_retry_start") {
      guard.resetStream();
      ctx.activity?.("Retrying model request...");
      return;
    }

    if (type === "agent_settled") {
      void finalizeSettled(msg.aborted === true);
    }
  };

  const acceptStdout = (chunk: Uint8Array) => {
    stdoutBuf += decoder.write(chunk);
    for (;;) {
      const nl = stdoutBuf.indexOf("\n");
      if (nl < 0) break;
      const rawLine = stdoutBuf.slice(0, nl).replace(/\r$/, "").trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!rawLine) continue;
      const parsed = R.parseJson(rawLine);
      if (parsed !== R.BAD_JSON && R.isObj(parsed)) handleMessage(parsed);
    }
  };

  const driver: ExternalDriver = {
    cancel: async () => {
      st.cancelReq = true;
      if (!st.closed && pipe) {
        await sendCommand({ type: "abort" }, 3_000).catch(() => {});
      }
    },
    steer: async (promptText, attachments) => {
      if (st.closed || st.settled || !pipe) return false;
      const imgs = attachments?.length
        ? resolveDriverImages({ ...ctx, attachments }, 4 * 1024 * 1024, 12 * 1024 * 1024, true)
        : [];
      const images = imgs.filter((i) => i.base64).map((i) => ({ type: "image", data: i.base64!, mimeType: i.mimeType }));
      const patchedMedia = mediaPatch?.registerTurnMedia(promptText, attachments) ?? [];
      if (images.length > 0 || patchedMedia.length > 0) ctx.observe?.({ sentImages: true });
      try {
        await sendCommand({
          type: "steer",
          message: promptText,
          ...(images.length ? { images } : {}),
        }, 10_000);
        return true;
      } catch {
        return false;
      }
    },
    close: () => {
      if (st.closed) return;
      st.closed = true;
      rejectAllPending(new Error("Pi RPC connection closed"));
      pipe?.close();
    },
    cleanup: async () => {
      driver.close();
      const ok = pipe ? await R.cleanupPipe(pipe).catch(() => false) : true;
      runDir.cleanup();
      return ok;
    },
  };

  try {
    ctx.assertWorkspace?.();
    pipe = await ctx.pipe({
      executable: ctx.executable,
      args,
      cwd: ctx.cwd,
      env: {
        ...(ctx.warmEnv ?? {}),
        ...(mediaPatch?.env ?? {}),
        ...mcpResults?.env,
        PI_CODING_AGENT_DIR: runDir.agentDir,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
      },
      isolated: false,
      readOnly: ro,
      runtimePaths: externalRuntimePaths(ctx.executable),
      onStdout: acceptStdout,
      onStderr: (d) => {
        const txt = Buffer.from(d).toString("utf8");
        stderrTail = (stderrTail + txt).slice(-4000);
        // Pi prints an informational warning to stderr when no models are configured yet; avoid spamming probe noise.
        if (!probe && !mcpLoadFailed() && !/^Warning: No models available/i.test(txt.trim())) {
          ctx.event("error", txt);
        }
      },
    });
    ctx.registerCleanup?.(async () => {
      loadingMcp = false;
      if (pipe) await R.cleanupPipe(pipe).catch(() => false);
      runDir.cleanup();
      return true;
    });

    void pipe.exited.then((code) => {
      const tail = stderrTail.trim();
      const exitMsg = tail || `Pi exited with code ${code}`;
      rejectAllPending(new Error(exitMsg));
      if (mcpLoadFailed()) return; // get_state will fail before any prompt was written.
      if (!probe && !st.settled) {
        const diag = diagnosePiFailure(exitMsg, ctx.modelId)?.message ?? exitMsg;
        const [outcome, err] = R.resolveCancelOutcome(
          st.cancelReq || st.aborted,
          false,
          st.sawOut,
          st.lastError || diag,
          "Pi exited mid-turn",
          "Pi exited before completing turn",
        );
        finish(outcome, err);
      }
    }, (err) => {
      const msg = R.errMsg(err, "Pi process error");
      rejectAllPending(new Error(msg));
      if (!probe && !st.settled) finish("failed", msg);
    });

    const getState = async () => asObj((await sendCommand({ type: "get_state" })).data);
    const state = await getState();
    loadingMcp = false;
    mcpResults?.activate();
    if (mediaPatch && hasPiNativeRpcMediaSupport(state)) mediaPatch.disable();
    const activeModel = asObj(state.model);
    if (typeof activeModel.contextWindow === "number" && activeModel.contextWindow > 0) {
      st.contextWindow = activeModel.contextWindow;
    }

    if (probe) {
      const modelsRes = await sendCommand({ type: "get_available_models" });
      const models = mapPiAvailableModels(asObj(modelsRes.data).models, activeModel);
      return {
        driver,
        models,
        authenticated: models.length > 0,
        capabilityHints: PI_CAPABILITY_HINTS,
      };
    }

    const sid = trim(state.sessionId);
    if (sid) {
      st.sid = sid;
      ctx.session(sid);
    }

    // Ensure requested model & thinking level are active (fast-path skipped if CLI flags already matched).
    let confirmedModelId = trim(activeModel.provider) && trim(activeModel.id) && activeModel.provider !== "unknown"
      ? formatPiModelRef(asStr(activeModel.provider), asStr(activeModel.id))
      : undefined;

    const expectedRef = requestedModel && formatPiModelRef(requestedModel.provider, requestedModel.modelId);
    const switchModel = requestedModel && confirmedModelId !== expectedRef;
    if (switchModel) {
      const setRes = await sendCommand({ type: "set_model", provider: requestedModel.provider, modelId: requestedModel.modelId });
      const m = asObj(setRes.data);
      if (typeof m.contextWindow === "number" && m.contextWindow > 0) st.contextWindow = m.contextWindow;
      confirmedModelId = formatPiModelRef(asStr(m.provider) || requestedModel.provider, asStr(m.id) || requestedModel.modelId);
    } else if (!confirmedModelId) {
      throw new Error("auth_required: Pi has no authenticated default model. Run `pi auth login google-ai-ultra` (or `/login` in pi).");
    }

    const switchEffort = requestedThinking && (trim(state.thinkingLevel)?.toLowerCase() !== requestedThinking || (mode === "main" && switchModel));
    if (switchEffort) {
      try {
        await sendCommand({ type: "set_thinking_level", level: requestedThinking });
      } catch (error) {
        if (mode === "main") throw error;
        // Worker effort has always been advisory.
        ctx.event("state", "Pi 未接受任务的思考强度，将沿用当前档位。");
      }
    }
    // A successful setter can still clamp the effort or leave the previous session model active.
    if (mode === "main" && (switchModel || switchEffort)) {
      const current = await getState();
      const model = asObj(current.model);
      confirmedModelId = formatPiModelRef(asStr(model.provider), asStr(model.id));
      if (expectedRef && confirmedModelId !== expectedRef) throw new Error("Pi 未切换到所选型号，消息未发送。");
      if (requestedThinking && trim(current.thinkingLevel)?.toLowerCase() !== requestedThinking) {
        throw new Error("Pi 未切换到所选思考强度，消息未发送。");
      }
    }

    const imgs = ctx.attachments?.length
      ? resolveDriverImages(ctx, 4 * 1024 * 1024, 12 * 1024 * 1024, true)
      : [];
    const images = imgs.filter((i) => i.base64).map((i) => ({ type: "image", data: i.base64!, mimeType: i.mimeType }));
    if (images.length > 0) ctx.observe?.({ sentImages: true });

    const effectivePrompt = ctx.threePlaneTurn
      ? buildThreePlaneTurnPrompt({ ...ctx.threePlaneTurn, nativeSystemDelivered: true })
      : ctx.prompt;

    const patchedMedia = mediaPatch?.registerTurnMedia(effectivePrompt, ctx.attachments) ?? [];
    if (patchedMedia.length > 0) ctx.observe?.({ sentImages: true });

    st.promptModel = !requestedModel || confirmedModelId === ctx.modelId ? parsePiModelRef(confirmedModelId) : undefined;
    ctx.sendingPrompt?.();
    await sendCommand(
      {
        type: "prompt",
        message: effectivePrompt,
        ...(images.length ? { images } : {}),
      },
      P.MODEL_TIMEOUTS.connectMs,
      () => ctx.submitted(confirmedModelId),
    );

    return {
      driver,
      models: [],
      authenticated: true,
      capabilityHints: PI_CAPABILITY_HINTS,
    };
  } catch (err) {
    driver.close();
    const cleaned = pipe && await R.cleanupPipe(pipe).catch(() => false);
    runDir.cleanup();
    // Pi exits on a missing or broken explicit -e module. Only its own
    // startup diagnostic permits a second launch, with the module disabled.
    if (cleaned && mcpResults && mcpLoadFailed() && !st.sawOut && !st.settled && !st.cancelReq && !st.aborted) {
      mcpResults.downgrade();
      return connectPi(ctx, probe, opts);
    }
    const diagnosed = diagnosePiFailure(err, ctx.modelId);
    if (diagnosed) throw diagnosed;
    throw err;
  }
}
