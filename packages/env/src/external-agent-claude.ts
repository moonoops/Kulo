import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ExternalAgentModelInfo, ExternalAgentQuotaProbeResult } from "@kulo/protocol";
import { headersMap, managedNativeProcess, nativeAgentEnvironment, type ExternalDriver, type ExternalDriverContext } from "./external-agent-drivers.js";
import { parseClaudeControlUsageResponse, parseClaudeRateLimitEvent, quotaStatus, sanitizeQuotaError } from "./external-agent-quota.js";
import { errMsg, isObj } from "./external-agent-rpc.js";
import { resolveDriverImages, type ResolvedExternalImage } from "./external-agent-validation.js";

const RO_DISALLOWED = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
type ClaudeQueryFn = typeof import("@anthropic-ai/claude-agent-sdk")["query"];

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
  cwd: string; controlRoot?: string; projectId?: string;
  registerCleanup?: (c: () => Promise<boolean>) => void;
  options: Options; buildMessage: () => SDKUserMessage; queryFn?: ClaudeQueryFn;
}) {
  const queryFn = cfg.queryFn ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
  const abortController = new AbortController();
  let release: (go: boolean) => void = () => {};
  let child: ChildProcessWithoutNullStreams | undefined;
  let cleanup: (() => Promise<boolean>) | undefined;
  const gate = new Promise<boolean>((r) => { release = r; });
  async function* prompt(): AsyncGenerator<SDKUserMessage> { if (await gate) yield cfg.buildMessage(); }
  const spawnClaudeCodeProcess: Options["spawnClaudeCodeProcess"] = (spec) => {
    if (!cfg.controlRoot) throw new Error("Claude process supervision unavailable");
    const m = managedNativeProcess({
      executable: spec.command, args: spec.args, cwd: cfg.cwd, env: spec.env, controlRoot: cfg.controlRoot, projectId: cfg.projectId,
    });
    child = m.child; cleanup = m.cleanup;
    const onAbort = () => { child?.kill(); }, detach = () => spec.signal.removeEventListener("abort", onAbort);
    spec.signal.addEventListener("abort", onAbort, { once: true });
    child.once("exit", detach); child.once("error", detach);
    cfg.registerCleanup?.(m.cleanup);
    return child;
  };
  const agent = queryFn({ prompt: prompt(), options: { spawnClaudeCodeProcess, ...cfg.options, abortController } });
  const stop = () => { release(false); abortController.abort(); try { agent.close(); } catch { /* ignore */ } };
  return { agent, release: (go: boolean) => release(go), stop, cleanup: () => cleanup?.() ?? Promise.resolve(false) };
}

export function nativeClaudeOptions(ctx: ExternalDriverContext): Options {
  const readOnly = Boolean(ctx.readOnly || ctx.workspaceMode === "read_only"), append = ctx.developerInstructions?.trim();
  return {
    cwd: ctx.cwd, ...(ctx.modelId ? { model: ctx.modelId } : {}), ...(ctx.sessionId ? { resume: ctx.sessionId } : {}),
    settingSources: ["user", "project", "local"], pathToClaudeCodeExecutable: ctx.executable, includePartialMessages: true,
    env: nativeAgentEnvironment("claude-code", { trustMode: ctx.trustMode, blockedEnvNames: ctx.blockedEnvNames }),
    systemPrompt: { type: "preset", preset: "claude_code", ...(append ? { append, snapshot: true } : {}) },
    ...claudeThinkingOptions(ctx.thinkingLevel), ...claudeServiceTierOptions(ctx.serviceTier),
    ...(readOnly ? { disallowedTools: [...RO_DISALLOWED] } : {}),
    ...(ctx.servers.length ? {
      mcpServers: Object.fromEntries(ctx.servers.map((s) => [s.name, { type: "http" as const, url: s.url, headers: headersMap(s) }])),
    } : {}),
    canUseTool: async (name, input, req) => {
      if (readOnly && (RO_DISALLOWED as readonly string[]).includes(name)) {
        return { behavior: "deny", message: "Write tools disabled in read-only mode" };
      }
      const sug = req.suggestions ?? [];
      const choices = [
        { id: "allow", label: "Allow once" },
        ...(sug.length ? [{ id: "allow-suggested", label: "Allow with suggested permissions" }] : []),
        { id: "deny", label: "Reject" },
      ];
      const choice = await ctx.permission(`claude:${req.toolUseID}`, `${name}: ${JSON.stringify(input)}`, choices);
      return choice === "allow" || choice === "allow-suggested"
        ? { behavior: "allow", updatedInput: input, ...(choice === "allow-suggested" ? { updatedPermissions: sug } : {}) }
        : { behavior: "deny", message: "Tool request declined" };
    },
    stderr: (m) => ctx.event("error", m),
  };
}

export async function connectClaude(
  ctx: ExternalDriverContext, probe = false,
): Promise<{ driver: ExternalDriver; models: ExternalAgentModelInfo[]; authenticated: boolean | null }> {
  const thinking = claudeThinkingOptions(ctx.thinkingLevel);
  claudeServiceTierOptions(ctx.serviceTier);
  let started = false, cancelReq = false, closed = false, images: ResolvedExternalImage[] = [];
  const q = await openClaudeQuery({
    cwd: ctx.cwd, controlRoot: ctx.controlRoot, projectId: ctx.projectId, registerCleanup: ctx.registerCleanup,
    options: nativeClaudeOptions(ctx),
    buildMessage: () => ({
      type: "user", parent_tool_use_id: null, session_id: ctx.sessionId ?? "",
      message: {
        role: "user",
        content: images.length
          ? [{ type: "text", text: ctx.prompt }, ...images.map((i) => ({
            type: "image" as const, source: { type: "base64" as const, media_type: i.mimeType, data: i.base64! },
          }))] : ctx.prompt,
      },
    }),
  });
  const driver: ExternalDriver = {
    cancel: async () => { cancelReq = true; await q.agent.interrupt(); },
    close: () => { if (!closed) { closed = true; q.stop(); } },
    cleanup: () => q.cleanup(),
  };
  try {
    await q.agent.initializationResult();
    const catalog = await q.agent.supportedModels();
    const models: ExternalAgentModelInfo[] = catalog.map((m) => ({
      id: m.value, name: m.displayName,
      efforts: [...new Set([...(m.supportsAdaptiveThinking ? ["adaptive"] : []), ...(m.supportsEffort ? m.supportedEffortLevels ?? [] : []), "none"])],
      ...(m.supportsFastMode ? { serviceTiers: [{ id: "fast", name: "Fast" }] } : {}),
      ...(m.value === "default" ? { isDefault: true } : {}),
    }));
    const sel = catalog.find((m) => m.value === (ctx.modelId ?? "default") || (ctx.modelId !== undefined && m.resolvedModel === ctx.modelId));
    if (ctx.modelId && !sel) throw new Error("Selected model is not advertised by Claude Code");
    if (ctx.thinkingLevel && thinking.effort && (!sel?.supportsEffort || !sel.supportedEffortLevels?.includes(thinking.effort))) {
      throw new Error("Selected thinking level is not supported by Claude Code");
    }
    if (ctx.thinkingLevel === "adaptive" && !sel?.supportsAdaptiveThinking) {
      throw new Error("Adaptive thinking is not supported by Claude Code");
    }
    if (ctx.serviceTier === "fast" && !sel?.supportsFastMode) throw new Error("Fast service tier is not supported by Claude Code");

    if (!probe) {
      images = resolveDriverImages(ctx, Math.floor(3.5 * 1024 * 1024), 10 * 1024 * 1024, true);
      started = true; ctx.submitted(); q.release(true);
      void (async () => {
        let done = false, streamed = false;
        const seenTools = new Set<string>();
        try {
          for await (const msg of q.agent) {
            if ("session_id" in msg && typeof msg.session_id === "string") ctx.session(msg.session_id);
            if (msg.type === "stream_event") {
              const ev = msg.event;
              if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
                if (typeof ev.content_block.id === "string") seenTools.add(ev.content_block.id);
                ctx.event("tool", ev.content_block.name || "tool_use");
              } else if (ev.type === "content_block_delta") {
                if (ev.delta.type === "text_delta") { streamed = true; ctx.event("message", ev.delta.text); }
                else if (ev.delta.type === "thinking_delta" || ev.delta.type === "input_json_delta") ctx.activity?.("Thinking...");
              }
            } else if (msg.type === "tool_progress") ctx.activity?.("Running tool...");
            else if (msg.type === "assistant") {
              for (const b of msg.message.content) {
                if (b.type === "text" && !streamed) ctx.event("message", b.text);
                if (b.type === "tool_use") {
                  const inp = isObj(b.input) ? b.input : undefined;
                  const detail = typeof inp?.file_path === "string" ? inp.file_path
                    : typeof inp?.path === "string" ? inp.path
                      : typeof inp?.command === "string" ? inp.command.slice(0, 160) : "";
                  if (!(typeof b.id === "string" && seenTools.has(b.id)) || detail) {
                    if (typeof b.id === "string") seenTools.add(b.id);
                    ctx.event("tool", detail ? `${b.name} ${detail}` : b.name);
                  }
                }
              }
            } else if (msg.type === "rate_limit_event") { const p = parseClaudeRateLimitEvent(msg.rate_limit_info); if (p) ctx.quota?.(p); }
            else if (msg.type === "result") {
              done = true;
              if (msg.subtype === "success" && !msg.is_error) ctx.complete(cancelReq && msg.stop_reason !== "end_turn" ? "cancelled" : "completed");
              else ctx.complete(cancelReq ? "cancelled" : "failed", "errors" in msg ? msg.errors.join("\n") : "Claude Code error");
              break;
            }
          }
          if (!done && !closed) ctx.complete("uncertain", "Claude ended without terminal result");
        } catch (err) { if (!closed) ctx.complete("uncertain", errMsg(err, "Claude transport failed")); }
        finally { driver.close(); }
      })();
    }
    return { driver, models, authenticated: null };
  } catch (err) {
    if (started) ctx.complete("uncertain", errMsg(err, "Claude init failed"));
    driver.close(); throw err;
  }
}

/** Isolated read-only SDK options strictly for active quota probes (no user MCPs or Hooks). */
export const quotaClaudeOptions = (executable: string, cwd: string, blockedEnvNames?: Iterable<string>): Options => ({
  cwd, settingSources: ["user"], pathToClaudeCodeExecutable: executable,
  env: nativeAgentEnvironment("claude-code", { blockedEnvNames }),
  strictMcpConfig: true, mcpServers: {}, tools: [], settings: { disableAllHooks: true },
  canUseTool: async () => ({ behavior: "deny", message: "Quota probe is read-only" }),
});

export async function probeClaudeQuota(o: {
  executable: string; cwd: string; controlRoot: string; signal?: AbortSignal;
  timeoutMs?: number; redact?: (v: string) => string; queryFn?: ClaudeQueryFn; blockedEnvNames?: Iterable<string>;
}): Promise<ExternalAgentQuotaProbeResult> {
  if (o.signal?.aborted) return quotaStatus("claude-code", "unavailable", "Quota check aborted");
  const q = await openClaudeQuery({
    cwd: o.cwd, controlRoot: o.controlRoot, queryFn: o.queryFn, options: quotaClaudeOptions(o.executable, o.cwd, o.blockedEnvNames),
    buildMessage: () => ({ type: "user", message: { role: "user", content: "" }, parent_tool_use_id: null, session_id: "" }),
  });
  let timedOut = false, timer: NodeJS.Timeout | undefined;
  o.signal?.addEventListener("abort", q.stop, { once: true });
  const deadline = new Promise<never>((_, rej) => {
    timer = setTimeout(() => { timedOut = true; q.stop(); rej(new Error("Claude quota timed out")); }, o.timeoutMs ?? 10_000);
    timer.unref();
  });
  try {
    await Promise.race([q.agent.initializationResult(), deadline]);
    const usageFn = (q.agent as unknown as Record<string, unknown>).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof usageFn !== "function") {
      return quotaStatus("claude-code", "unavailable", "Installed Claude SDK does not expose active usage API");
    }
    const res = await Promise.race([
      (usageFn as (x?: { skipBehaviors?: boolean }) => Promise<unknown>).call(q.agent, { skipBehaviors: true }), deadline,
    ]);
    return parseClaudeControlUsageResponse(res, Date.now());
  } catch (err) {
    const msg = timedOut ? "Claude quota timed out" : errMsg(err, "Claude quota failed");
    return quotaStatus("claude-code", "unavailable", sanitizeQuotaError(msg, o.redact));
  } finally {
    if (timer) clearTimeout(timer);
    o.signal?.removeEventListener("abort", q.stop); q.stop(); await q.cleanup().catch(() => false);
  }
}
