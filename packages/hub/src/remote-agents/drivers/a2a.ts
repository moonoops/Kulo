import { randomUUID } from "node:crypto";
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

interface A2aAgentCard {
  name?: string;
  version?: string;
  url?: string;
  description?: string;
  capabilities?: { streaming?: boolean; pushNotifications?: boolean };
  skills?: Array<{ id?: string; name?: string; description?: string }>;
}

interface A2aPart {
  type?: string;
  kind?: string;
  text?: string;
  file?: { name?: string; mimeType?: string; bytes?: string; uri?: string };
  data?: unknown;
}

interface A2aTask {
  id?: string;
  contextId?: string;
  status?: {
    state?: string;
    message?: { role?: string; parts?: A2aPart[] };
  };
  artifacts?: Array<{ name?: string; parts?: A2aPart[] }>;
}

interface A2aRpcResponse {
  jsonrpc?: string;
  id?: string | number;
  result?: A2aTask;
  error?: { code?: number; message?: string };
}

function requireA2aEndpoint(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext): URL {
  if (!ctx.binding.endpointUrl?.trim()) {
    throw new KuloHttpError(400, "remote_agent_missing_endpoint", "A2A Agent 需要配置有效的 endpointUrl（AgentCard 或 JSON-RPC 根地址）。");
  }
  return resolveRemoteEndpointUrl(ctx.binding.endpointUrl, "", ctx.allowPrivateNetwork);
}

function agentCardUrl(endpoint: URL): string {
  if (endpoint.pathname.endsWith("/agent-card.json") || endpoint.pathname.endsWith("/agent.json")) {
    return endpoint.href;
  }
  return `${endpoint.origin}/.well-known/agent-card.json`;
}

function rpcUrlOf(endpoint: URL, cardUrl?: string, allowPrivate?: boolean): URL {
  if (cardUrl?.trim()) {
    return resolveRemoteEndpointUrl(cardUrl, endpoint.href, allowPrivate);
  }
  if (endpoint.pathname.endsWith("/agent-card.json") || endpoint.pathname.endsWith("/agent.json")) {
    return new URL("/", endpoint.origin);
  }
  return endpoint;
}

async function optionalA2aHeaders(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext, target: URL): Promise<Record<string, string>> {
  const defaultRef = ctx.binding.agentRef?.trim()
    ? `remote-agent:a2a:${ctx.binding.agentRef.trim()}`
    : "remote-agent:a2a";
  const key = await resolveDriverApiKey(ctx, {
    defaultVaultRef: defaultRef,
    expectedOrigin: target.origin,
  });
  return key ? { authorization: `Bearer ${key}` } : {};
}

function mapA2aState(raw?: string): P.ExternalAgentRun["state"] {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "completed") return "completed";
  if (norm === "failed" || norm === "rejected") return "failed";
  if (norm === "canceled" || norm === "cancelled") return "cancelled";
  if (norm === "input-required" || norm === "auth-required") return "waiting";
  return "running";
}

function extractParts(parts: readonly A2aPart[] | undefined, texts: string[], artifacts: RemoteAgentArtifactInput[], fallbackPrefix: string): void {
  for (const [idx, part] of (parts ?? []).entries()) {
    const kind = part.kind ?? part.type;
    if ((kind === "text" || (!kind && typeof part.text === "string")) && typeof part.text === "string" && part.text.trim()) {
      texts.push(part.text.trim());
    } else if (kind === "file" && part.file) {
      artifacts.push(compact({
        name: part.file.name || `${fallbackPrefix}-${idx + 1}`,
        mimeType: part.file.mimeType,
        contentBase64: part.file.bytes,
        url: part.file.uri,
      }));
    } else if (kind === "data" && part.data !== undefined) {
      texts.push(JSON.stringify(part.data, null, 2));
    }
  }
}

function parseA2aTask(task: A2aTask): { text?: string; artifacts?: RemoteAgentArtifactInput[]; statusText?: string } {
  const statusTexts: string[] = [];
  const artifactTexts: string[] = [];
  const artifacts: RemoteAgentArtifactInput[] = [];
  extractParts(task.status?.message?.parts, statusTexts, artifacts, "a2a-status");
  for (const [i, art] of (task.artifacts ?? []).entries()) {
    extractParts(art.parts, artifactTexts, artifacts, art.name || `a2a-artifact-${i + 1}`);
  }
  const combined = [...artifactTexts, ...statusTexts].filter(Boolean).join("\n\n").trim();
  return compact({
    text: combined || undefined,
    statusText: statusTexts.join("\n").trim() || undefined,
    artifacts: artifacts.length ? artifacts : undefined,
  });
}

async function callA2aRpc(
  ctx: RemoteAgentStartContext | RemoteAgentPollContext,
  rpcUrl: URL,
  method: string,
  params: Record<string, unknown>,
): Promise<A2aTask> {
  const headers = await optionalA2aHeaders(ctx, rpcUrl);
  const { data } = await remoteJsonFetch<A2aRpcResponse>(rpcUrl, ctx, {
    method: "POST",
    headers,
    json: { jsonrpc: "2.0", id: randomUUID(), method, params },
    timeoutMs: 30_000,
  });
  if (data.error) {
    throw new KuloHttpError(502, "remote_agent_rpc_error", ctx.secrets.redact(data.error.message || `A2A RPC error ${data.error.code ?? ""}`));
  }
  return data.result ?? {};
}

export const a2aDriver: RemoteAgentDriver = {
  kind: "a2a",
  plane: "hub",

  async probe(ctx: RemoteAgentProbeContext): Promise<RemoteAgentProbeResult> {
    const endpoint = requireA2aEndpoint(ctx);
    const cardTarget = agentCardUrl(endpoint);
    try {
      const headers = await optionalA2aHeaders(ctx, endpoint);
      const { data: card } = await remoteJsonFetch<A2aAgentCard>(cardTarget, ctx, {
        method: "GET",
        headers,
        timeoutMs: 10_000,
      });
      return {
        ok: true,
        version: card.version || "a2a-v1",
        authenticated: true,
        models: (card.skills ?? [])
          .filter((s): s is { id: string; name?: string } => Boolean(s.id))
          .map((s) => ({ id: s.id, name: s.name || s.id, effortCapability: "unsupported" as const })),
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
      };
    } catch (err) {
      return {
        ok: false,
        authenticated: null,
        models: [],
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES },
        error: ctx.secrets.redact(err instanceof Error ? err.message : String(err)),
      };
    }
  },

  async start(ctx: RemoteAgentStartContext): Promise<RemoteAgentStartResult> {
    const endpoint = requireA2aEndpoint(ctx);
    let rpcTarget = rpcUrlOf(endpoint, undefined, ctx.allowPrivateNetwork);
    try {
      const headers = await optionalA2aHeaders(ctx, endpoint);
      const { data: card } = await remoteJsonFetch<A2aAgentCard>(agentCardUrl(endpoint), ctx, {
        method: "GET",
        headers,
        timeoutMs: 8_000,
      });
      if (card.url) rpcTarget = rpcUrlOf(endpoint, card.url, ctx.allowPrivateNetwork);
    } catch {
      // Fall back to direct endpointUrl if agent card discovery is unavailable.
    }
    const taskId = ctx.sessionId?.trim() || `kulo-${ctx.taskId}-${ctx.runEpoch}`;
    const task = await callA2aRpc(ctx, rpcTarget, "tasks/send", {
      id: taskId,
      message: {
        role: "user",
        parts: [{ kind: "text", type: "text", text: ctx.prompt }],
      },
    });
    const externalTaskId = (task.id || taskId).trim();
    const state = mapA2aState(task.status?.state);
    const parsed = parseA2aTask(task);
    const attention = state === "waiting"
      ? compact({
          reason: task.status?.state === "auth-required" ? "needs_login" as const : "needs_input" as const,
          detail: parsed.statusText || "远端 A2A Agent 需要补充输入或授权。",
        })
      : undefined;
    return compact({
      externalTaskId,
      sessionId: task.contextId || externalTaskId,
      state,
      text: parsed.text,
      artifacts: parsed.artifacts,
      attention,
      progressSummary: state === "completed" ? "A2A Agent 已完成任务。" : "A2A Agent 正在远端执行…",
      pollAfterMs: state === "running" ? DEFAULT_REMOTE_POLL_MS : undefined,
      metadata: { rpcUrl: rpcTarget.href },
    });
  },

  async poll(ctx: RemoteAgentPollContext): Promise<RemoteAgentPollResult> {
    const endpoint = requireA2aEndpoint(ctx);
    const rpcTarget = rpcUrlOf(endpoint, typeof ctx.metadata?.rpcUrl === "string" ? ctx.metadata.rpcUrl : undefined, ctx.allowPrivateNetwork);
    const task = await callA2aRpc(ctx, rpcTarget, "tasks/get", { id: ctx.externalTaskId });
    const state = mapA2aState(task.status?.state);
    const parsed = parseA2aTask(task);
    const attention = state === "waiting"
      ? compact({
          reason: task.status?.state === "auth-required" ? "needs_login" as const : "needs_input" as const,
          detail: parsed.statusText || "远端 A2A Agent 需要补充输入。",
        })
      : undefined;
    return compact({
      state,
      text: parsed.text,
      artifacts: parsed.artifacts,
      error: state === "failed" ? ctx.secrets.redact(parsed.statusText || "A2A Agent 任务失败。") : undefined,
      attention,
      progressSummary: state === "completed" ? "A2A Agent 已完成任务。" : `A2A 状态：${task.status?.state ?? state}`,
      pollAfterMs: state === "running" ? DEFAULT_REMOTE_POLL_MS : undefined,
    });
  },

  async reply(ctx: RemoteAgentReplyContext): Promise<RemoteAgentPollResult | void> {
    const endpoint = requireA2aEndpoint(ctx);
    const rpcTarget = rpcUrlOf(endpoint, typeof ctx.metadata?.rpcUrl === "string" ? ctx.metadata.rpcUrl : undefined, ctx.allowPrivateNetwork);
    const task = await callA2aRpc(ctx, rpcTarget, "tasks/send", {
      id: ctx.externalTaskId,
      message: {
        role: "user",
        parts: [{ kind: "text", type: "text", text: ctx.message }],
      },
    });
    const state = mapA2aState(task.status?.state);
    const parsed = parseA2aTask(task);
    return compact({
      state,
      text: parsed.text,
      artifacts: parsed.artifacts,
      progressSummary: state === "completed" ? "A2A Agent 已完成任务。" : "已向 A2A Agent 发送补充输入…",
      pollAfterMs: state === "running" ? DEFAULT_REMOTE_POLL_MS : undefined,
    });
  },

  async cancel(ctx: RemoteAgentCancelContext): Promise<void> {
    const endpoint = requireA2aEndpoint(ctx);
    const rpcTarget = rpcUrlOf(endpoint, typeof ctx.metadata?.rpcUrl === "string" ? ctx.metadata.rpcUrl : undefined, ctx.allowPrivateNetwork);
    await callA2aRpc(ctx, rpcTarget, "tasks/cancel", { id: ctx.externalTaskId }).catch(() => undefined);
  },
};
