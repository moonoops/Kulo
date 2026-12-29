import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Options, SdkPluginConfig, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentCapabilityHints, ExternalAgentModelInfo, ExternalAgentQuotaProbeResult } from "@kulo/protocol";
import { headersMap, managedNativeProcess, nativeAgentEnvironment, type ExternalDriver, type ExternalDriverContext } from "./external-agent-drivers.js";
import * as Q from "./external-agent-quota.js";
import * as R from "./external-agent-rpc.js";
import { resolveDriverImages, type ResolvedExternalImage } from "./external-agent-validation.js";

export interface ClaudeAuthStatusProbe { loggedIn: boolean | null; authMethod?: string; apiProvider?: string; }
const RO_DISALLOWED = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const AUTH_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
type ClaudeQueryFn = typeof import("@anthropic-ai/claude-agent-sdk")["query"];

export function hasClaudeExtAuth(): boolean {
  if (AUTH_KEYS.some((k) => Boolean(process.env[k]))) return true;
  return R.tryOr(() => {
    const f = path.join(os.homedir(), ".claude", "settings.json");
    if (!fs.existsSync(f)) return false;
    const raw = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
    return Boolean(R.trim(raw.apiKeyHelper)) || (R.isObj(raw.env) && AUTH_KEYS.some((k) => Boolean((raw.env as Record<string, unknown>)[k])));
  }, false);
}
export async function detectClaudeAuthStatus(exe: string, signal?: AbortSignal, blockedEnvNames?: Iterable<string>): Promise<ClaudeAuthStatusProbe> {
  const res = await R.runBoundedProcess({
    executable: exe, args: ["auth", "status", "--json"],
    env: nativeAgentEnvironment("claude-code", { blockedEnvNames }), timeoutMs: 5_000, maxBytes: 32_000, signal, ignoreStderr: true,
  }).catch(() => undefined);
  const p = res && !res.overflow ? R.parseJson(res.stdout.trim()) : R.BAD_JSON;
  return R.isObj(p) && typeof p.loggedIn === "boolean"
    ? R.defined({ loggedIn: p.loggedIn, authMethod: R.trim(p.authMethod), apiProvider: R.trim(p.apiProvider) }) : { loggedIn: null };
}
export function claudeThinkingOptions(level?: string): Pick<Options, "effort" | "thinking"> {
  if (level === undefined) return {};
  if (level === "none" || level === "disabled") return { thinking: { type: "disabled" } };
  if (level === "adaptive") return { thinking: { type: "adaptive" } };
  if (EFFORTS.has(level)) return { effort: level as Options["effort"] };
  throw new Error("Selected thinking level is not supported by Claude Code");
}
export function claudeServiceTierOptions(tier?: string): Pick<Options, "settings"> {
  if (tier === undefined) return {};
  if (tier === "fast") return { settings: { fastMode: true } };
  if (tier === "default" || tier === "standard") return { settings: { fastMode: false } };
  throw new Error("Selected service tier is not supported by Claude Code");
}

async function openClaudeQuery(cfg: {
  cwd: string; controlRoot?: string; projectId?: string; coreProtectedPaths?: readonly string[]; registerCleanup?: (c: () => Promise<boolean>) => void;
  assertWorkspace?: ExternalDriverContext["assertWorkspace"];
  options: Options; buildMessage: () => SDKUserMessage; queryFn?: ClaudeQueryFn;
}) {
  const queryFn = cfg.queryFn ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
  cfg.assertWorkspace?.();
  const ac = new AbortController();
  const st = { rel: (_go: boolean) => {}, child: undefined as ChildProcessWithoutNullStreams | undefined, cleanup: undefined as (() => Promise<boolean>) | undefined };
  const gate = new Promise<boolean>((r) => { st.rel = r; });
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    if (await gate) {
      cfg.assertWorkspace?.();
      yield cfg.buildMessage();
    }
  }
  const spawnClaudeCodeProcess: Options["spawnClaudeCodeProcess"] = (spec) => {
    if (!cfg.controlRoot) throw new Error("Claude process supervision unavailable");
    cfg.assertWorkspace?.();
    const m = managedNativeProcess({ executable: spec.command, args: spec.args, cwd: cfg.cwd, env: spec.env, controlRoot: cfg.controlRoot, projectId: cfg.projectId, coreProtectedPaths: cfg.coreProtectedPaths });
    st.child = m.child;
    st.cleanup = m.cleanup;
    const onAbort = () => st.child?.kill();
    const detach = () => spec.signal.removeEventListener("abort", onAbort);
    spec.signal.addEventListener("abort", onAbort, { once: true });
    st.child.once("exit", detach);
    st.child.once("error", detach);
    cfg.registerCleanup?.(m.cleanup);
    return st.child;
  };
  const agent = queryFn({ prompt: prompt(), options: { spawnClaudeCodeProcess, ...cfg.options, abortController: ac } });
  const stop = () => {
    st.rel(false);
    ac.abort();
    R.ignore(() => agent.close());
  };
  return { agent, release: (go: boolean) => st.rel(go), stop, cleanup: () => st.cleanup?.() ?? Promise.resolve(false) };
}

const CLAUDE_PLUGIN_PREFIX = "mcp__kulo-brain__";
const isSafeClaudePath = (v: string): boolean => path.isAbsolute(v) && !R.CTRL_RE.test(v);

function parseSafeClaudeExtraArgs(
  rawArgs: readonly string[] | undefined, iso: boolean,
): { extraArgs?: Record<string, string | null>; plugins?: SdkPluginConfig[] } {
  if (!rawArgs?.length) return {};
  const pluginDirs: string[] = [];
  const extra: Record<string, string | null> = {};
  for (let i = 0; i < rawArgs.length; i++) {
    const tok = rawArgs[i] ?? "";
    if (tok === "--plugin-dir" && i + 1 < rawArgs.length) {
      const val = rawArgs[++i]!;
      if (isSafeClaudePath(val) && !pluginDirs.includes(val)) pluginDirs.push(val);
    } else if (tok.startsWith("--plugin-dir=")) {
      const val = tok.slice("--plugin-dir=".length);
      if (isSafeClaudePath(val) && !pluginDirs.includes(val)) pluginDirs.push(val);
    } else if (!iso && tok === "--add-dir" && i + 1 < rawArgs.length) {
      const val = rawArgs[++i]!;
      if (isSafeClaudePath(val)) extra["add-dir"] = val;
    } else if (!iso && tok.startsWith("--add-dir=")) {
      const val = tok.slice("--add-dir=".length);
      if (isSafeClaudePath(val)) extra["add-dir"] = val;
    } else if (tok === "--verbose") {
      extra.verbose = null;
    } else if (!iso && tok === "--debug") {
      extra.debug = null;
    }
  }
  if (pluginDirs.length > 0) extra["plugin-dir"] = pluginDirs[0]!;
  const plugins = pluginDirs.length > 1 ? pluginDirs.slice(1).map((p) => ({ type: "local" as const, path: p })) : undefined;
  return {
    extraArgs: Object.keys(extra).length ? extra : undefined,
    plugins,
  };
}

export function nativeClaudeOptions(ctx: ExternalDriverContext): Options {
  const { cwd, modelId, sessionId, executable, trustMode, blockedEnvNames, thinkingLevel, serviceTier, servers, noLocalClient } = ctx;
  const iso = Boolean(noLocalClient);
  const ro = Boolean(ctx.readOnly || ctx.workspaceMode === "read_only");
  const append = ctx.developerInstructions?.trim();
  const tierOpts = claudeServiceTierOptions(serviceTier);
  const tierSettings = R.isObj(tierOpts.settings) ? tierOpts.settings : undefined;
  const settings = iso ? { ...(tierSettings ?? {}), disableAllHooks: true, autoMemoryEnabled: false } : tierSettings;
  const { extraArgs, plugins } = parseSafeClaudeExtraArgs(ctx.extraArgs, iso);

  const canUseTool: NonNullable<Options["canUseTool"]> = async (name, input, req) => {
    if (iso) {
      return name.startsWith(CLAUDE_PLUGIN_PREFIX)
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "Isolated Main Brain mode only permits mcp__kulo-brain__ tools" };
    }
    if (ro && (RO_DISALLOWED as readonly string[]).includes(name)) return { behavior: "deny", message: "Write tools disabled in read-only mode" };
    const sug = (req.suggestions ?? []).filter((s) => !ro || (s as { type?: unknown }).type !== "setMode");
    const ch = [{ id: "allow", label: "Allow once" }, ...(sug.length ? [{ id: "allow-suggested", label: "Allow with suggested permissions" }] : []), { id: "deny", label: "Reject" }];
    const projectBrain = ctx.projectId && ctx.warmPosture === "federated_os";
    const c = await ctx.permission(`claude:${req.toolUseID}`, `${name}: ${JSON.stringify(input)}`, ch,
      projectBrain ? name : undefined, { ...(projectBrain && { rawInput: input }), requestHash: R.sha256(JSON.stringify([name, input, sug])) });
    return c === "allow" || c === "allow-suggested"
      ? { behavior: "allow", updatedInput: input, ...(c === "allow-suggested" && sug.length ? { updatedPermissions: sug } : {}) }
      : { behavior: "deny", message: "Tool request declined" };
  };
  return R.defined({
    cwd, model: modelId || undefined, resume: sessionId || undefined,
    settingSources: (iso ? [] : ["user", "project", "local"]) as Options["settingSources"],
    pathToClaudeCodeExecutable: executable, includePartialMessages: true,
    env: nativeAgentEnvironment("claude-code", { trustMode, blockedEnvNames }),
    systemPrompt: iso && append ? append
      : { type: "preset" as const, preset: "claude_code" as const, ...(append ? { append, snapshot: true } : {}) },
    ...claudeThinkingOptions(thinkingLevel),
    ...(settings ? { settings } : {}),
    ...(iso ? { tools: [] as string[], strictMcpConfig: true } : {}),
    ...(extraArgs ? { extraArgs } : {}),
    ...(plugins ? { plugins } : {}),
    permissionMode: ro ? ("default" as const) : undefined,
    disallowedTools: ro ? [...RO_DISALLOWED] : undefined,
    mcpServers: servers.length ? Object.fromEntries(servers.map((s) => [s.name, { type: "http" as const, url: s.url, headers: headersMap(s) }])) : undefined,
    canUseTool, stderr: (m: string) => ctx.event("error", m),
  });
}

export async function connectClaude(
  ctx: ExternalDriverContext, probe = false, queryFn?: ClaudeQueryFn,
): Promise<{ driver: ExternalDriver; models: ExternalAgentModelInfo[]; authenticated: boolean | null; capabilityHints: AgentCapabilityHints }> {
  const { modelId, thinkingLevel, serviceTier, event, activity, complete } = ctx;
  const thinking = claudeThinkingOptions(thinkingLevel);
  claudeServiceTierOptions(serviceTier);
  const st = { started: false, cancelReq: false, closed: false, imgs: [] as ResolvedExternalImage[] };
  const q = await openClaudeQuery({
    cwd: ctx.cwd, controlRoot: ctx.controlRoot, projectId: ctx.projectId, coreProtectedPaths: ctx.coreProtectedPaths, registerCleanup: ctx.registerCleanup, assertWorkspace: ctx.assertWorkspace,
    options: nativeClaudeOptions(ctx), queryFn,
    buildMessage: () => ({
      type: "user", parent_tool_use_id: null, session_id: ctx.sessionId ?? "",
      message: {
        role: "user",
        content: st.imgs.length
          ? [{ type: "text", text: ctx.prompt }, ...st.imgs.map((i) => ({ type: "image" as const, source: { type: "base64" as const, media_type: i.mimeType, data: i.base64! } }))]
          : ctx.prompt,
      },
    }),
  });
  const driver: ExternalDriver = {
    cancel: async () => {
      st.cancelReq = true;
      await q.agent.interrupt();
    },
    close: () => {
      if (st.closed) return;
      st.closed = true;
      q.stop();
    },
    cleanup: () => q.cleanup(),
  };
  try {
    let initRes: Awaited<ReturnType<typeof q.agent.initializationResult>>;
    try {
      initRes = await q.agent.initializationResult();
    } catch (err) {
      if (ctx.servers.length > 0 && /--await-initialize|too old to read MCP servers over stdin/i.test(R.errMsg(err, ""))) {
        throw new Error("Claude Code is too old to receive required MCP servers; update Claude Code to 2.1.326 or newer");
      }
      throw err;
    }
    if (ctx.servers.length > 0 && (initRes as { mcp_servers_applied?: unknown })?.mcp_servers_applied === false) {
      throw new Error("Claude Code did not apply required MCP servers; update Claude Code to 2.1.326 or newer");
    }
    const catalog = await q.agent.supportedModels();
    const models: ExternalAgentModelInfo[] = catalog.map((m) => R.defined({
      id: m.value, name: m.displayName,
      efforts: [...new Set([...(m.supportsAdaptiveThinking ? ["adaptive"] : []), ...(m.supportsEffort ? m.supportedEffortLevels ?? [] : []), "none"])],
      serviceTiers: m.supportsFastMode ? [{ id: "fast", name: "Fast" }] : undefined, isDefault: m.value === "default" || undefined,
    }));
    const sel = catalog.find((m) => m.value === (modelId ?? "default") || (modelId !== undefined && m.resolvedModel === modelId));
    if (modelId && !sel) throw new Error("Selected model is not advertised by Claude Code");
    if (thinkingLevel && thinking.effort && (!sel?.supportsEffort || !sel.supportedEffortLevels?.includes(thinking.effort))) throw new Error("Selected thinking level is not supported by Claude Code");
    if (thinkingLevel === "adaptive" && !sel?.supportsAdaptiveThinking) throw new Error("Adaptive thinking is not supported by Claude Code");
    if (serviceTier === "fast" && !sel?.supportsFastMode) throw new Error("Fast service tier is not supported by Claude Code");
    if (!probe) {
      ctx.assertWorkspace?.();
      st.imgs = resolveDriverImages(ctx, Math.floor(3.5 * 1024 * 1024), 10 * 1024 * 1024, true);
      if (st.imgs.length) ctx.observe?.({ sentImages: true });
      st.started = true;
      ctx.submitted();
      q.release(true);
      void (async () => {
        const s = { done: false, streamed: false };
        const seen = new Set<string>();
        try {
          for await (const msg of q.agent) {
            if ("session_id" in msg && typeof msg.session_id === "string") ctx.session(msg.session_id);
            if (msg.type === "system" && msg.subtype === "init") ctx.observe?.({ version: msg.claude_code_version });
            if (msg.type === "assistant") ctx.observe?.({ modelId: msg.message.model });
            if (msg.type === "stream_event") {
              const ev = msg.event;
              if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
                if (typeof ev.content_block.id === "string") seen.add(ev.content_block.id);
                event("tool", ev.content_block.name || "tool_use");
              } else if (ev.type === "content_block_delta") {
                if (ev.delta.type === "text_delta") {
                  s.streamed = true;
                  event("message", ev.delta.text);
                } else if (ev.delta.type === "thinking_delta" || ev.delta.type === "input_json_delta") activity?.("Thinking...");
              }
            } else if (msg.type === "tool_progress") activity?.("Running tool...");
            else if (msg.type === "assistant") {
              for (const b of msg.message.content) {
                if (b.type === "text" && !s.streamed) event("message", b.text);
                if (b.type !== "tool_use") continue;
                const inp = R.isObj(b.input) ? b.input : undefined;
                const det = typeof inp?.file_path === "string" ? inp.file_path : typeof inp?.path === "string" ? inp.path : typeof inp?.command === "string" ? inp.command.slice(0, 160) : "";
                if (!(typeof b.id === "string" && seen.has(b.id)) || det) {
                  if (typeof b.id === "string") seen.add(b.id);
                  event("tool", det ? `${b.name} ${det}` : b.name);
                }
              }
            } else if (msg.type === "rate_limit_event") {
              const p = Q.parseClaudeRateLimitEvent(msg.rate_limit_info);
              if (p) ctx.quota?.(p);
            } else if (msg.type === "result") {
              s.done = true;
              if (msg.subtype === "success" && !msg.is_error) complete(st.cancelReq && msg.stop_reason !== "end_turn" ? "cancelled" : "completed");
              else complete(st.cancelReq ? "cancelled" : "failed", "errors" in msg ? msg.errors.join("\n") : "Claude Code error");
              break;
            }
          }
          if (!s.done && !st.closed) complete("uncertain", "Claude ended without terminal result");
        } catch (err) {
          if (!st.closed) complete("uncertain", R.errMsg(err, "Claude transport failed"));
        } finally {
          driver.close();
        }
      })();
    }
    const capabilityHints: AgentCapabilityHints = {
      nativeWebSearch: true, imageInput: true, nativeBrowser: false,
      posture: ctx.noLocalClient ? "isolated_brain" : "isolated_brain",
    };
    return { driver, models, authenticated: null, capabilityHints };
  } catch (err) {
    if (st.started) complete("uncertain", R.errMsg(err, "Claude init failed"));
    driver.close();
    throw err;
  }
}

/** Isolated read-only SDK options strictly for active quota probes (no user MCPs or Hooks). */
export const quotaClaudeOptions = (executable: string, cwd: string, blockedEnvNames?: Iterable<string>): Options => ({
  cwd, settingSources: ["user"], pathToClaudeCodeExecutable: executable,
  env: nativeAgentEnvironment("claude-code", { blockedEnvNames }),
  permissionMode: "default", strictMcpConfig: true, mcpServers: {}, tools: [], settings: { disableAllHooks: true },
  canUseTool: async () => ({ behavior: "deny", message: "Quota probe is read-only" }),
});

export function probeClaudeQuota(o: {
  executable: string; cwd: string; controlRoot: string; signal?: AbortSignal;
  timeoutMs?: number; redact?: (v: string) => string; queryFn?: ClaudeQueryFn; blockedEnvNames?: Iterable<string>;
}): Promise<ExternalAgentQuotaProbeResult> {
  return Q.runQuotaProbe("claude-code", o.signal, o.redact, "Claude quota failed", async () => {
    const q = await openClaudeQuery({
      cwd: o.cwd, controlRoot: o.controlRoot, queryFn: o.queryFn, options: quotaClaudeOptions(o.executable, o.cwd, o.blockedEnvNames),
      buildMessage: () => ({ type: "user", message: { role: "user", content: "" }, parent_tool_use_id: null, session_id: "" }),
    });
    let timer: NodeJS.Timeout | undefined;
    o.signal?.addEventListener("abort", q.stop, { once: true });
    const deadline = new Promise<never>((_, rej) => {
      timer = setTimeout(() => {
        rej(new Error("Claude quota timed out"));
        q.stop();
      }, o.timeoutMs ?? 10_000).unref();
    });
    try {
      await Promise.race([q.agent.initializationResult(), deadline]);
      const usageFn = (q.agent as unknown as Record<string, unknown>).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof usageFn !== "function") return Q.quotaStatus("claude-code", "unavailable", "Installed Claude SDK does not expose active usage API");
      const res = await Promise.race([(usageFn as (x?: { skipBehaviors?: boolean }) => Promise<unknown>).call(q.agent, { skipBehaviors: true }), deadline]);
      return Q.parseClaudeControlUsageResponse(res, Date.now());
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", q.stop);
      q.stop();
      await q.cleanup().catch(() => false);
    }
  });
}

export async function probeClaudeQuotaWithAuth(o: {
  executable: string; cwd: string; controlRoot: string; signal?: AbortSignal; redact?: (v: string) => string;
  blockedEnvNames?: Iterable<string>; authStatus?: (exe: string, sig?: AbortSignal) => Promise<ClaudeAuthStatusProbe>;
  quotaProbe?: typeof probeClaudeQuota;
}): Promise<ExternalAgentQuotaProbeResult> {
  const auth = await (o.authStatus ?? ((e, s) => detectClaudeAuthStatus(e, s, o.blockedEnvNames)))(o.executable, o.signal);
  if (auth.loggedIn === false) return Q.quotaStatus("claude-code", hasClaudeExtAuth() ? "api_key_billing" : "unauthenticated");
  const isApi = (auth.apiProvider && auth.apiProvider !== "firstParty") || (auth.authMethod && auth.authMethod !== "claude.ai" && auth.authMethod !== "oauth");
  if (auth.loggedIn === true && isApi) return Q.quotaStatus("claude-code", "api_key_billing");
  return (o.quotaProbe ?? probeClaudeQuota)({
    executable: o.executable, cwd: o.cwd, controlRoot: o.controlRoot, signal: o.signal, redact: o.redact, blockedEnvNames: o.blockedEnvNames,
  });
}
