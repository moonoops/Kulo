import * as P from "@kulo/protocol";
import { KuloHttpError } from "../../core/errors.js";
import { compact } from "../../core/validation.js";
import {
  DEFAULT_REMOTE_CAPABILITIES,
  DEFAULT_REMOTE_POLL_MS,
  remoteJsonFetch,
  resolveDriverApiKey,
  resolveRemoteEndpointUrl,
  type RemoteAgentArtifactInput,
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

const DEFAULT_BASE_URL = "https://api.manus.ai";

interface ManusAttachmentOutput {
  name?: string;
  file_name?: string;
  mime_type?: string;
  url?: string;
}

interface ManusTaskResponse {
  task_id?: string;
  id?: string;
  status?: string;
  task_url?: string;
  output?: string;
  result?: string;
  summary?: string;
  question?: string;
  error?: string;
  messages?: Array<{ role?: string; content?: string; text?: string }>;
  attachments?: ManusAttachmentOutput[];
  files?: ManusAttachmentOutput[];
}

function manusBase(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext): URL {
  return resolveRemoteEndpointUrl(ctx.binding.endpointUrl, DEFAULT_BASE_URL, ctx.allowPrivateNetwork);
}

async function requireManusKey(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext, base: URL): Promise<string> {
  const key = await resolveDriverApiKey(ctx, {
    defaultVaultRef: "remote-agent:manus",
    expectedOrigin: base.origin,
  });
  if (!key) {
    throw new KuloHttpError(401, "remote_agent_unauthenticated", "未找到 Manus API Key，请先配置 remote-agent:manus 凭据。");
  }
  return key;
}

function manusHeaders(key: string): Record<string, string> {
  return { API_KEY: key, authorization: `Bearer ${key}` };
}

function mapManusState(status?: string): P.ExternalAgentRun["state"] {
  const norm = (status ?? "").trim().toLowerCase();
  if (norm === "completed" || norm === "finished" || norm === "done" || norm === "succeeded") return "completed";
  if (norm === "failed" || norm === "error") return "failed";
  if (norm === "cancelled" || norm === "canceled" || norm === "stopped") return "cancelled";
  if (norm === "waiting_for_user" || norm === "needs_input" || norm === "waiting" || norm === "paused") return "waiting";
  return "running";
}

function extractManusPayload(data: ManusTaskResponse): { text?: string; artifacts?: RemoteAgentArtifactInput[] } {
  const assistantMsg = [...(data.messages ?? [])].reverse().find((m) => m.role === "assistant");
  const text = (data.output || data.result || data.summary || assistantMsg?.content || assistantMsg?.text || "").trim() || undefined;
  const rawFiles = [...(data.attachments ?? []), ...(data.files ?? [])];
  const artifacts: RemoteAgentArtifactInput[] = [];
  for (const [idx, item] of rawFiles.entries()) {
    if (!item.url) continue;
    artifacts.push(compact({
      name: item.name || item.file_name || `manus-deliverable-${idx + 1}`,
      mimeType: item.mime_type,
      url: item.url,
    }));
  }
  return compact({ text, artifacts: artifacts.length ? artifacts : undefined });
}

export const manusDriver: RemoteAgentDriver = {
  kind: "manus",
  plane: "hub",

  async probe(ctx: RemoteAgentProbeContext): Promise<RemoteAgentProbeResult> {
    const base = manusBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:manus",
      expectedOrigin: base.origin,
    });
    if (!key) {
      return {
        ok: false,
        authenticated: false,
        models: [],
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
        error: "尚未配置 Manus API Key。",
      };
    }
    try {
      await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v2/task.list?limit=1`, ctx, {
        method: "GET",
        headers: manusHeaders(key),
        timeoutMs: 10_000,
      });
      return {
        ok: true,
        version: "manus-v2",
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
    const base = manusBase(ctx);
    const key = await requireManusKey(ctx, base);
    const webhookUrl = ctx.publicWebhookBaseUrl
      ? `${ctx.publicWebhookBaseUrl.replace(/\/+$/, "")}/manus`
      : undefined;
    const payload = compact({
      prompt: ctx.prompt,
      agentProfile: ctx.modelId?.trim() || ctx.binding.agentRef?.trim() || undefined,
      webhook_url: webhookUrl,
      metadata: { kuloTaskId: ctx.taskId, kuloRunId: ctx.runId },
    });
    const { data } = await remoteJsonFetch<ManusTaskResponse>(`${base.href.replace(/\/+$/, "")}/v2/task.create`, ctx, {
      method: "POST",
      headers: manusHeaders(key),
      json: payload,
      timeoutMs: 30_000,
    });
    const externalTaskId = (data.task_id || data.id || "").trim();
    if (!externalTaskId) {
      throw new KuloHttpError(502, "remote_agent_invalid_response", "Manus API 未返回有效的 task_id。");
    }
    const state = mapManusState(data.status);
    const extracted = extractManusPayload(data);
    return compact({
      externalTaskId,
      sessionId: externalTaskId,
      state,
      text: extracted.text,
      artifacts: extracted.artifacts,
      progressSummary: webhookUrl ? "Manus 已接单（已自动启用 Webhook 回调 + 轮询兜底）…" : "Manus 已接单，正在云端执行…",
      pollAfterMs: webhookUrl ? 10_000 : DEFAULT_REMOTE_POLL_MS,
      metadata: compact({ taskUrl: data.task_url, webhookActive: Boolean(webhookUrl) }),
    });
  },

  async poll(ctx: RemoteAgentPollContext): Promise<RemoteAgentPollResult> {
    const base = manusBase(ctx);
    const key = await requireManusKey(ctx, base);
    const url = `${base.href.replace(/\/+$/, "")}/v2/task.get?task_id=${encodeURIComponent(ctx.externalTaskId)}`;
    const { data } = await remoteJsonFetch<ManusTaskResponse>(url, ctx, {
      method: "GET",
      headers: manusHeaders(key),
      timeoutMs: 20_000,
    });
    const state = mapManusState(data.status);
    const extracted = extractManusPayload(data);
    const attention = state === "waiting"
      ? compact({
          reason: "needs_input" as const,
          detail: data.question?.trim() || extracted.text || "Manus 需要你的补充确认后才能继续。",
          actionUrl: data.task_url,
        })
      : undefined;
    return compact({
      state,
      text: extracted.text,
      artifacts: extracted.artifacts,
      error: state === "failed" ? ctx.secrets.redact(data.error || "Manus 任务执行失败。") : undefined,
      attention,
      progressSummary: state === "completed" ? "Manus 已完成任务交付。" : `Manus 状态：${data.status ?? state}`,
      pollAfterMs: state === "running" ? 4_000 : undefined,
      metadata: compact({ taskUrl: data.task_url }),
    });
  },

  async reply(ctx: RemoteAgentReplyContext): Promise<RemoteAgentPollResult | void> {
    const base = manusBase(ctx);
    const key = await requireManusKey(ctx, base);
    await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v2/task.message`, ctx, {
      method: "POST",
      headers: manusHeaders(key),
      json: { task_id: ctx.externalTaskId, message: ctx.message },
      timeoutMs: 20_000,
    });
    return { state: "running", progressSummary: "已向 Manus 发送补充说明…", pollAfterMs: DEFAULT_REMOTE_POLL_MS };
  },

  async cancel(ctx: RemoteAgentCancelContext): Promise<void> {
    const base = manusBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:manus",
      expectedOrigin: base.origin,
    });
    if (!key) return;
    await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/v2/task.cancel`, ctx, {
      method: "POST",
      headers: manusHeaders(key),
      json: { task_id: ctx.externalTaskId },
      timeoutMs: 10_000,
    }).catch(() => undefined);
  },
};
