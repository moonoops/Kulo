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

const DEFAULT_BASE_URL = "https://jules.googleapis.com";

interface JulesPullRequestOutput {
  url?: string;
  title?: string;
  description?: string;
}

interface JulesSession {
  id?: string;
  name?: string;
  state?: string;
  title?: string;
  url?: string;
  outputs?: Array<{ pullRequest?: JulesPullRequestOutput }>;
  error?: { message?: string };
}

interface JulesActivitiesResponse {
  activities?: Array<{
    id?: string;
    description?: string;
    planGenerated?: { plan?: { steps?: Array<{ title?: string }> } };
    agentMessaged?: { agentMessage?: string };
    sessionCompleted?: Record<string, unknown>;
    sessionFailed?: { reason?: string };
  }>;
}

function julesBase(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext): URL {
  return resolveRemoteEndpointUrl(ctx.binding.endpointUrl, DEFAULT_BASE_URL, ctx.allowPrivateNetwork);
}

async function requireJulesKey(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext, base: URL): Promise<string> {
  const key = await resolveDriverApiKey(ctx, {
    defaultVaultRef: "remote-agent:google-jules",
    expectedOrigin: base.origin,
  });
  if (!key) {
    throw new KuloHttpError(401, "remote_agent_unauthenticated", "未找到 Google Jules API Key，请先在凭据库中配置 remote-agent:google-jules。");
  }
  return key;
}

function sessionPath(id: string): string {
  return id.startsWith("sessions/") ? `/v1alpha/${id}` : `/v1alpha/sessions/${encodeURIComponent(id)}`;
}

function mapJulesState(state?: string): P.ExternalAgentRun["state"] {
  const norm = (state ?? "").trim().toUpperCase();
  if (norm === "COMPLETED") return "completed";
  if (norm === "FAILED") return "failed";
  if (norm === "CANCELLED" || norm === "CANCELED") return "cancelled";
  if (norm === "AWAITING_PLAN_APPROVAL" || norm === "AWAITING_USER_FEEDBACK") return "waiting";
  return "running";
}

function formatJulesSummary(session: JulesSession, activities?: JulesActivitiesResponse): string {
  const lines: string[] = [];
  const lastMsg = [...(activities?.activities ?? [])].reverse().find((a) => a.agentMessaged?.agentMessage)?.agentMessaged?.agentMessage;
  if (lastMsg) lines.push(lastMsg.trim());
  for (const out of session.outputs ?? []) {
    if (out.pullRequest?.url) {
      lines.push(`Pull Request: ${out.pullRequest.title ? `${out.pullRequest.title} — ` : ""}${out.pullRequest.url}`);
      if (out.pullRequest.description) lines.push(out.pullRequest.description.trim());
    }
  }
  if (!lines.length && session.url) lines.push(`Jules Session: ${session.url}`);
  return lines.join("\n\n");
}

export const googleJulesDriver: RemoteAgentDriver = {
  kind: "google-jules",
  plane: "hub",

  async probe(ctx: RemoteAgentProbeContext): Promise<RemoteAgentProbeResult> {
    const base = julesBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:google-jules",
      expectedOrigin: base.origin,
    });
    if (!key) {
      return {
        ok: false,
        authenticated: false,
        models: [],
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
        error: "尚未配置 Google Jules API Key。",
      };
    }
    try {
      await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v1alpha/sources`, ctx, {
        method: "GET",
        headers: { "x-goog-api-key": key },
        timeoutMs: 10_000,
      });
      return {
        ok: true,
        version: "jules-v1alpha",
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
    const base = julesBase(ctx);
    const key = await requireJulesKey(ctx, base);
    const source = ctx.binding.agentRef?.trim();
    const payload: Record<string, unknown> = {
      prompt: ctx.prompt,
      title: ctx.title,
      ...(source ? { sourceContext: { source } } : {}),
      automationMode: "AUTO_CREATE_PR",
    };
    const { data } = await remoteJsonFetch<JulesSession>(`${base.href.replace(/\/+$/, "")}/v1alpha/sessions`, ctx, {
      method: "POST",
      headers: { "x-goog-api-key": key },
      json: payload,
      timeoutMs: 30_000,
    });
    const externalTaskId = (data.id || data.name || "").trim();
    if (!externalTaskId) {
      throw new KuloHttpError(502, "remote_agent_invalid_response", "Google Jules API 未返回有效的 session id。");
    }
    const state = mapJulesState(data.state);
    return compact({
      externalTaskId,
      sessionId: externalTaskId,
      state,
      text: formatJulesSummary(data) || undefined,
      progressSummary: "Google Jules 已在云端 VM 创建异步工程会话…",
      pollAfterMs: DEFAULT_REMOTE_POLL_MS,
      metadata: compact({ sessionUrl: data.url, rawState: data.state }),
    });
  },

  async poll(ctx: RemoteAgentPollContext): Promise<RemoteAgentPollResult> {
    const base = julesBase(ctx);
    const key = await requireJulesKey(ctx, base);
    const root = base.href.replace(/\/+$/, "");
    const { data: session } = await remoteJsonFetch<JulesSession>(`${root}${sessionPath(ctx.externalTaskId)}`, ctx, {
      method: "GET",
      headers: { "x-goog-api-key": key },
      timeoutMs: 20_000,
    });
    const activities = await remoteJsonFetch<JulesActivitiesResponse>(`${root}${sessionPath(ctx.externalTaskId)}/activities`, ctx, {
      method: "GET",
      headers: { "x-goog-api-key": key },
      timeoutMs: 15_000,
    }).then((r) => r.data).catch(() => undefined);

    const state = mapJulesState(session.state);
    const text = formatJulesSummary(session, activities);
    const failedReason = [...(activities?.activities ?? [])].reverse().find((a) => a.sessionFailed?.reason)?.sessionFailed?.reason;
    const rawState = (session.state ?? "").toUpperCase();
    const attention = state === "waiting"
      ? compact({
          reason: rawState === "AWAITING_PLAN_APPROVAL" ? "waiting_approval" as const : "needs_input" as const,
          detail: rawState === "AWAITING_PLAN_APPROVAL" ? "Google Jules 已生成执行计划，等待批准继续。" : "Google Jules 正在等待你的补充反馈。",
          actionUrl: session.url,
          options: rawState === "AWAITING_PLAN_APPROVAL" ? ["approve", "cancel"] : undefined,
        })
      : undefined;

    return compact({
      state,
      text: text || undefined,
      error: state === "failed" ? ctx.secrets.redact(failedReason || session.error?.message || "Google Jules 任务执行失败。") : undefined,
      attention,
      progressSummary: state === "completed" ? "Google Jules 已完成任务。" : `Google Jules 状态：${session.state ?? state}`,
      pollAfterMs: state === "running" ? 5_000 : undefined,
      metadata: compact({ sessionUrl: session.url, rawState: session.state }),
    });
  },

  async reply(ctx: RemoteAgentReplyContext): Promise<RemoteAgentPollResult | void> {
    const base = julesBase(ctx);
    const key = await requireJulesKey(ctx, base);
    const root = base.href.replace(/\/+$/, "");
    const awaitingPlan = ctx.metadata?.rawState === "AWAITING_PLAN_APPROVAL";
    const wantsApprove = /^(?:approve|approved|yes|ok|批准|同意|通过)$/i.test(ctx.message.trim());
    if (awaitingPlan && wantsApprove) {
      await remoteJsonFetch(`${root}${sessionPath(ctx.externalTaskId)}:approvePlan`, ctx, {
        method: "POST",
        headers: { "x-goog-api-key": key },
        json: {},
        timeoutMs: 20_000,
      });
    } else {
      await remoteJsonFetch(`${root}${sessionPath(ctx.externalTaskId)}:sendMessage`, ctx, {
        method: "POST",
        headers: { "x-goog-api-key": key },
        json: { prompt: ctx.message },
        timeoutMs: 20_000,
      });
    }
    return { state: "running", progressSummary: "已向 Google Jules 发送回复，正在继续执行…", pollAfterMs: DEFAULT_REMOTE_POLL_MS };
  },

  async cancel(ctx: RemoteAgentCancelContext): Promise<void> {
    const base = julesBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:google-jules",
      expectedOrigin: base.origin,
    });
    if (!key) return;
    await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}${sessionPath(ctx.externalTaskId)}`, ctx, {
      method: "DELETE",
      headers: { "x-goog-api-key": key },
      timeoutMs: 10_000,
    }).catch(() => undefined);
  },
};
