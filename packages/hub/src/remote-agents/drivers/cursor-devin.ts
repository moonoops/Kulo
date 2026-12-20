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

// --- Cursor Cloud Agents API v1 ---

const DEFAULT_CURSOR_BASE = "https://api.cursor.com";

interface CursorAgentResponse {
  id?: string;
  status?: string;
  summary?: string;
  output?: string;
  target?: { prUrl?: string; url?: string; branchName?: string };
  error?: string;
}

function cursorBase(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext): URL {
  return resolveRemoteEndpointUrl(ctx.binding.endpointUrl, DEFAULT_CURSOR_BASE, ctx.allowPrivateNetwork);
}

async function requireCursorKey(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext, base: URL): Promise<string> {
  const key = await resolveDriverApiKey(ctx, {
    defaultVaultRef: "remote-agent:cursor-cloud",
    expectedOrigin: base.origin,
  });
  if (!key) {
    throw new KuloHttpError(401, "remote_agent_unauthenticated", "未找到 Cursor Cloud API Key，请先配置 remote-agent:cursor-cloud 凭据。");
  }
  return key;
}

function mapCursorState(status?: string): P.ExternalAgentRun["state"] {
  const norm = (status ?? "").trim().toUpperCase();
  if (norm === "FINISHED" || norm === "COMPLETED") return "completed";
  if (norm === "ERROR" || norm === "FAILED") return "failed";
  if (norm === "CANCELLED" || norm === "STOPPED") return "cancelled";
  if (norm === "WAITING" || norm === "NEEDS_INPUT") return "waiting";
  return "running";
}

function formatCursorText(data: CursorAgentResponse): string | undefined {
  const parts: string[] = [];
  if (data.summary?.trim()) parts.push(data.summary.trim());
  if (data.output?.trim() && data.output.trim() !== data.summary?.trim()) parts.push(data.output.trim());
  if (data.target?.prUrl) parts.push(`PR: ${data.target.prUrl}`);
  else if (data.target?.url) parts.push(`Agent URL: ${data.target.url}`);
  return parts.length ? parts.join("\n\n") : undefined;
}

export const cursorCloudDriver: RemoteAgentDriver = {
  kind: "cursor-cloud",
  plane: "hub",

  async probe(ctx: RemoteAgentProbeContext): Promise<RemoteAgentProbeResult> {
    const base = cursorBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:cursor-cloud",
      expectedOrigin: base.origin,
    });
    if (!key) {
      return { ok: false, authenticated: false, models: [], capabilities: { ...DEFAULT_REMOTE_CAPABILITIES }, error: "尚未配置 Cursor Cloud API Key。" };
    }
    try {
      await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v1/agents?limit=1`, ctx, {
        method: "GET",
        headers: { authorization: `Bearer ${key}` },
        timeoutMs: 10_000,
      });
      return { ok: true, version: "cursor-cloud-v1", authenticated: true, models: [], capabilities: { ...DEFAULT_REMOTE_CAPABILITIES } };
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
    const base = cursorBase(ctx);
    const key = await requireCursorKey(ctx, base);
    const webhookUrl = ctx.publicWebhookBaseUrl ? `${ctx.publicWebhookBaseUrl.replace(/\/+$/, "")}/cursor-cloud` : undefined;
    const repo = ctx.binding.agentRef?.trim();
    const { data } = await remoteJsonFetch<CursorAgentResponse>(`${base.href.replace(/\/+$/, "")}/v1/agents`, ctx, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      json: compact({
        prompt: { text: ctx.prompt },
        source: repo ? { repository: repo } : undefined,
        model: ctx.modelId?.trim() || undefined,
        webhook: webhookUrl ? { url: webhookUrl } : undefined,
      }),
      timeoutMs: 30_000,
    });
    const externalTaskId = (data.id || "").trim();
    if (!externalTaskId) {
      throw new KuloHttpError(502, "remote_agent_invalid_response", "Cursor Cloud API 未返回有效的 agent id。");
    }
    return compact({
      externalTaskId,
      sessionId: externalTaskId,
      state: mapCursorState(data.status),
      text: formatCursorText(data),
      progressSummary: "Cursor Cloud Agent 已启动云端编码任务…",
      pollAfterMs: webhookUrl ? 10_000 : DEFAULT_REMOTE_POLL_MS,
      metadata: compact({ prUrl: data.target?.prUrl, agentUrl: data.target?.url }),
    });
  },

  async poll(ctx: RemoteAgentPollContext): Promise<RemoteAgentPollResult> {
    const base = cursorBase(ctx);
    const key = await requireCursorKey(ctx, base);
    const { data } = await remoteJsonFetch<CursorAgentResponse>(
      `${base.href.replace(/\/+$/, "")}/v1/agents/${encodeURIComponent(ctx.externalTaskId)}`,
      ctx,
      { method: "GET", headers: { authorization: `Bearer ${key}` }, timeoutMs: 20_000 },
    );
    const state = mapCursorState(data.status);
    return compact({
      state,
      text: formatCursorText(data),
      error: state === "failed" ? ctx.secrets.redact(data.error || "Cursor Cloud Agent 任务失败。") : undefined,
      progressSummary: state === "completed" ? "Cursor Cloud Agent 已完成任务。" : `Cursor Cloud 状态：${data.status ?? state}`,
      pollAfterMs: state === "running" ? 5_000 : undefined,
    });
  },

  async reply(ctx: RemoteAgentReplyContext): Promise<RemoteAgentPollResult | void> {
    const base = cursorBase(ctx);
    const key = await requireCursorKey(ctx, base);
    await remoteJsonFetch(
      `${base.href.replace(/\/+$/, "")}/v1/agents/${encodeURIComponent(ctx.externalTaskId)}/followup`,
      ctx,
      { method: "POST", headers: { authorization: `Bearer ${key}` }, json: { prompt: { text: ctx.message } }, timeoutMs: 20_000 },
    );
    return { state: "running", progressSummary: "已向 Cursor Cloud Agent 发送补充要求…", pollAfterMs: DEFAULT_REMOTE_POLL_MS };
  },

  async cancel(ctx: RemoteAgentCancelContext): Promise<void> {
    const base = cursorBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:cursor-cloud",
      expectedOrigin: base.origin,
    });
    if (!key) return;
    await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v1/agents/${encodeURIComponent(ctx.externalTaskId)}`, ctx, {
      method: "DELETE",
      headers: { authorization: `Bearer ${key}` },
      timeoutMs: 10_000,
    }).catch(() => undefined);
  },
};

// --- Cognition Devin API v3 ---

const DEFAULT_DEVIN_BASE = "https://api.devin.ai";

interface DevinSessionResponse {
  session_id?: string;
  id?: string;
  status?: string;
  status_enum?: string;
  url?: string;
  structured_output?: unknown;
  pull_request?: { url?: string };
  messages?: Array<{ type?: string; message?: string }>;
  error?: string;
}

function devinBase(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext): URL {
  return resolveRemoteEndpointUrl(ctx.binding.endpointUrl, DEFAULT_DEVIN_BASE, ctx.allowPrivateNetwork);
}

async function requireDevinKey(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext, base: URL): Promise<string> {
  const key = await resolveDriverApiKey(ctx, {
    defaultVaultRef: "remote-agent:devin",
    expectedOrigin: base.origin,
  });
  if (!key) {
    throw new KuloHttpError(401, "remote_agent_unauthenticated", "未找到 Devin API Key，请先配置 remote-agent:devin 凭据。");
  }
  return key;
}

function mapDevinState(raw?: string): P.ExternalAgentRun["state"] {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "finished" || norm === "completed") return "completed";
  if (norm === "failed" || norm === "expired" || norm === "error") return "failed";
  if (norm === "terminated" || norm === "cancelled" || norm === "canceled") return "cancelled";
  if (norm === "blocked" || norm === "waiting_for_user") return "waiting";
  return "running";
}

function formatDevinOutput(data: DevinSessionResponse): string | undefined {
  const lines: string[] = [];
  const lastMsg = [...(data.messages ?? [])].reverse().find((m) => m.type === "devin_message" && m.message?.trim())?.message;
  if (lastMsg) lines.push(lastMsg.trim());
  if (data.structured_output !== undefined && data.structured_output !== null) {
    lines.push(typeof data.structured_output === "string" ? data.structured_output : JSON.stringify(data.structured_output, null, 2));
  }
  if (data.pull_request?.url) lines.push(`Pull Request: ${data.pull_request.url}`);
  else if (data.url && !lines.length) lines.push(`Devin Session: ${data.url}`);
  return lines.length ? lines.join("\n\n") : undefined;
}

export const devinDriver: RemoteAgentDriver = {
  kind: "devin",
  plane: "hub",

  async probe(ctx: RemoteAgentProbeContext): Promise<RemoteAgentProbeResult> {
    const base = devinBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:devin",
      expectedOrigin: base.origin,
    });
    if (!key) {
      return { ok: false, authenticated: false, models: [], capabilities: { ...DEFAULT_REMOTE_CAPABILITIES }, error: "尚未配置 Devin API Key。" };
    }
    try {
      await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v3/sessions?limit=1`, ctx, {
        method: "GET",
        headers: { authorization: `Bearer ${key}` },
        timeoutMs: 10_000,
      });
      return { ok: true, version: "devin-v3", authenticated: true, models: [], capabilities: { ...DEFAULT_REMOTE_CAPABILITIES } };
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
    const base = devinBase(ctx);
    const key = await requireDevinKey(ctx, base);
    const playbookId = ctx.binding.agentRef?.trim() || undefined;
    const { data } = await remoteJsonFetch<DevinSessionResponse>(`${base.href.replace(/\/+$/, "")}/v3/sessions`, ctx, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      json: compact({
        prompt: ctx.prompt,
        title: ctx.title,
        playbook_id: playbookId,
      }),
      timeoutMs: 30_000,
    });
    const externalTaskId = (data.session_id || data.id || "").trim();
    if (!externalTaskId) {
      throw new KuloHttpError(502, "remote_agent_invalid_response", "Devin API v3 未返回有效的 session_id。");
    }
    return compact({
      externalTaskId,
      sessionId: externalTaskId,
      state: mapDevinState(data.status_enum || data.status),
      text: formatDevinOutput(data),
      progressSummary: "Devin 已启动后台工程会话…",
      pollAfterMs: DEFAULT_REMOTE_POLL_MS,
      metadata: compact({ sessionUrl: data.url }),
    });
  },

  async poll(ctx: RemoteAgentPollContext): Promise<RemoteAgentPollResult> {
    const base = devinBase(ctx);
    const key = await requireDevinKey(ctx, base);
    const { data } = await remoteJsonFetch<DevinSessionResponse>(
      `${base.href.replace(/\/+$/, "")}/v3/sessions/${encodeURIComponent(ctx.externalTaskId)}`,
      ctx,
      { method: "GET", headers: { authorization: `Bearer ${key}` }, timeoutMs: 20_000 },
    );
    const state = mapDevinState(data.status_enum || data.status);
    const text = formatDevinOutput(data);
    const attention = state === "waiting"
      ? compact({ reason: "blocked" as const, detail: text || "Devin 会话处于阻塞状态，等待你的指示。", actionUrl: data.url })
      : undefined;
    return compact({
      state,
      text,
      attention,
      error: state === "failed" ? ctx.secrets.redact(data.error || "Devin 会话执行失败。") : undefined,
      progressSummary: state === "completed" ? "Devin 已完成任务。" : `Devin 状态：${data.status_enum || data.status || state}`,
      pollAfterMs: state === "running" ? 5_000 : undefined,
    });
  },

  async reply(ctx: RemoteAgentReplyContext): Promise<RemoteAgentPollResult | void> {
    const base = devinBase(ctx);
    const key = await requireDevinKey(ctx, base);
    await remoteJsonFetch(
      `${base.href.replace(/\/+$/, "")}/v3/sessions/${encodeURIComponent(ctx.externalTaskId)}/message`,
      ctx,
      { method: "POST", headers: { authorization: `Bearer ${key}` }, json: { message: ctx.message }, timeoutMs: 20_000 },
    );
    return { state: "running", progressSummary: "已向 Devin 发送补充指令…", pollAfterMs: DEFAULT_REMOTE_POLL_MS };
  },

  async cancel(ctx: RemoteAgentCancelContext): Promise<void> {
    const base = devinBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:devin",
      expectedOrigin: base.origin,
    });
    if (!key) return;
    await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v3/sessions/${encodeURIComponent(ctx.externalTaskId)}`, ctx, {
      method: "DELETE",
      headers: { authorization: `Bearer ${key}` },
      timeoutMs: 10_000,
    }).catch(() => undefined);
  },
};
