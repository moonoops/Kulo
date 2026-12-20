import * as P from "@kulo/protocol";
import { KuloHttpError } from "../../core/errors.js";
import { compact } from "../../core/validation.js";
import {
  DEFAULT_REMOTE_CAPABILITIES,
  DEFAULT_REMOTE_POLL_MS,
  remoteJsonFetch,
  resolveDriverApiKey,
  resolveRemoteEndpointUrl,
  type RemoteAgentCancelContext,
  type RemoteAgentDriver,
  type RemoteAgentPollContext,
  type RemoteAgentPollResult,
  type RemoteAgentProbeContext,
  type RemoteAgentProbeResult,
  type RemoteAgentReplyContext,
  type RemoteAgentStartContext,
  type RemoteAgentStartResult,
} from "../types.js";

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const MANAGED_AGENTS_BETA = "managed-agents-2026-04-01";

interface ManagedSession {
  id?: string;
  status?: string;
  title?: string;
  error?: { message?: string };
}

interface ManagedEvent {
  id?: string;
  type?: string;
  content?: Array<{ type?: string; text?: string }>;
  text?: string;
  message?: string;
}

interface ManagedEventsResponse {
  data?: ManagedEvent[];
}

function anthropicBase(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext): URL {
  return resolveRemoteEndpointUrl(ctx.binding.endpointUrl, DEFAULT_BASE_URL, ctx.allowPrivateNetwork);
}

async function requireAnthropicKey(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext, base: URL): Promise<string> {
  const key = await resolveDriverApiKey(ctx, {
    defaultVaultRef: "remote-agent:claude-managed",
    providerIds: ["anthropic", "api-anthropic"],
    expectedOrigin: base.origin,
  });
  if (!key) {
    throw new KuloHttpError(401, "remote_agent_unauthenticated", "未找到 Anthropic API Key，请先配置 Anthropic 模型凭据或 remote-agent:claude-managed 凭据。");
  }
  return key;
}

function managedHeaders(key: string): Record<string, string> {
  return {
    "x-api-key": key,
    "anthropic-version": ANTHROPIC_VERSION,
    "anthropic-beta": MANAGED_AGENTS_BETA,
  };
}

function mapManagedStatus(status?: string): P.ExternalAgentRun["state"] {
  const norm = (status ?? "").trim().toLowerCase();
  if (norm === "idle" || norm === "completed" || norm === "done") return "completed";
  if (norm === "failed" || norm === "error") return "failed";
  if (norm === "terminated" || norm === "cancelled" || norm === "canceled") return "cancelled";
  if (norm === "waiting_for_input" || norm === "requires_action") return "waiting";
  return "running";
}

function extractEventText(events: readonly ManagedEvent[] | undefined): string | undefined {
  const chunks: string[] = [];
  for (const ev of events ?? []) {
    if (ev.type && !ev.type.includes("agent") && !ev.type.includes("message") && !ev.type.includes("result")) continue;
    if (Array.isArray(ev.content)) {
      for (const block of ev.content) {
        if (typeof block.text === "string" && block.text.trim()) chunks.push(block.text.trim());
      }
    } else if (typeof ev.text === "string" && ev.text.trim()) {
      chunks.push(ev.text.trim());
    } else if (typeof ev.message === "string" && ev.message.trim()) {
      chunks.push(ev.message.trim());
    }
  }
  return chunks.length ? chunks.join("\n\n") : undefined;
}

export const claudeManagedDriver: RemoteAgentDriver = {
  kind: "claude-managed",
  plane: "hub",

  async probe(ctx: RemoteAgentProbeContext): Promise<RemoteAgentProbeResult> {
    const base = anthropicBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:claude-managed",
      providerIds: ["anthropic", "api-anthropic"],
      expectedOrigin: base.origin,
    });
    if (!key) {
      return {
        ok: false,
        authenticated: false,
        models: [],
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
        error: "尚未配置 Anthropic API Key。",
      };
    }
    try {
      await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v1/agents?limit=1`, ctx, {
        method: "GET",
        headers: managedHeaders(key),
        timeoutMs: 10_000,
      });
      return {
        ok: true,
        version: MANAGED_AGENTS_BETA,
        authenticated: true,
        models: [],
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
      };
    } catch (err) {
      return {
        ok: false,
        authenticated: false,
        models: [],
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
        error: ctx.secrets.redact(err instanceof Error ? err.message : String(err)),
      };
    }
  },

  async start(ctx: RemoteAgentStartContext): Promise<RemoteAgentStartResult> {
    const base = anthropicBase(ctx);
    const key = await requireAnthropicKey(ctx, base);
    const root = base.href.replace(/\/+$/, "");
    const headers = managedHeaders(key);
    let sessionId = ctx.sessionId?.trim();
    if (!sessionId) {
      const agentId = ctx.binding.agentRef?.trim() || ctx.modelId?.trim();
      const { data: created } = await remoteJsonFetch<ManagedSession>(`${root}/v1/sessions`, ctx, {
        method: "POST",
        headers,
        json: compact({
          agent: agentId || undefined,
          title: ctx.title,
        }),
        timeoutMs: 30_000,
      });
      sessionId = created.id?.trim();
      if (!sessionId) {
        throw new KuloHttpError(502, "remote_agent_invalid_response", "Claude Managed Agents API 未返回有效的 session id。");
      }
    }
    await remoteJsonFetch(`${root}/v1/sessions/${encodeURIComponent(sessionId)}/events`, ctx, {
      method: "POST",
      headers,
      json: {
        events: [{
          type: "user.message",
          content: [{ type: "text", text: ctx.prompt }],
        }],
      },
      timeoutMs: 30_000,
    });
    return {
      externalTaskId: sessionId,
      sessionId,
      state: "running",
      progressSummary: "Claude Managed Agent 已在云端沙箱启动会话…",
      pollAfterMs: DEFAULT_REMOTE_POLL_MS,
    };
  },

  async poll(ctx: RemoteAgentPollContext): Promise<RemoteAgentPollResult> {
    const base = anthropicBase(ctx);
    const key = await requireAnthropicKey(ctx, base);
    const root = base.href.replace(/\/+$/, "");
    const headers = managedHeaders(key);
    const { data: session } = await remoteJsonFetch<ManagedSession>(`${root}/v1/sessions/${encodeURIComponent(ctx.externalTaskId)}`, ctx, {
      method: "GET",
      headers,
      timeoutMs: 20_000,
    });
    const events = await remoteJsonFetch<ManagedEventsResponse>(`${root}/v1/sessions/${encodeURIComponent(ctx.externalTaskId)}/events`, ctx, {
      method: "GET",
      headers,
      timeoutMs: 20_000,
    }).then((r) => r.data.data).catch(() => undefined);

    const state = mapManagedStatus(session.status);
    const text = extractEventText(events);
    const attention = state === "waiting"
      ? { reason: "needs_input" as const, detail: text || "Claude Managed Agent 需要你的补充确认。" }
      : undefined;
    return compact({
      state,
      text,
      error: state === "failed" ? ctx.secrets.redact(session.error?.message || "Claude Managed Agent 执行失败。") : undefined,
      attention,
      progressSummary: state === "completed" ? "Claude Managed Agent 已完成云端任务。" : `Claude Managed 状态：${session.status ?? state}`,
      pollAfterMs: state === "running" ? 4_000 : undefined,
    });
  },

  async reply(ctx: RemoteAgentReplyContext): Promise<RemoteAgentPollResult | void> {
    const base = anthropicBase(ctx);
    const key = await requireAnthropicKey(ctx, base);
    const root = base.href.replace(/\/+$/, "");
    await remoteJsonFetch(`${root}/v1/sessions/${encodeURIComponent(ctx.externalTaskId)}/events`, ctx, {
      method: "POST",
      headers: managedHeaders(key),
      json: {
        events: [{ type: "user.message", content: [{ type: "text", text: ctx.message }] }],
      },
      timeoutMs: 20_000,
    });
    return { state: "running", progressSummary: "已向 Claude Managed Agent 发送补充指令…", pollAfterMs: DEFAULT_REMOTE_POLL_MS };
  },

  async cancel(ctx: RemoteAgentCancelContext): Promise<void> {
    const base = anthropicBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:claude-managed",
      providerIds: ["anthropic", "api-anthropic"],
      expectedOrigin: base.origin,
    });
    if (!key) return;
    await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v1/sessions/${encodeURIComponent(ctx.externalTaskId)}`, ctx, {
      method: "DELETE",
      headers: managedHeaders(key),
      timeoutMs: 10_000,
    }).catch(() => undefined);
  },
};
