import * as P from "@kulo/protocol";
import { KuloHttpError } from "../../core/errors.js";
import { compact } from "../../core/validation.js";
import {
  DEFAULT_REMOTE_CAPABILITIES,
  DEFAULT_REMOTE_POLL_MS,
  remoteJsonFetch,
  resolveDriverApiKey,
  resolveRemoteEndpointUrl,
  type RemoteAgentDriver,
  type RemoteAgentPollContext,
  type RemoteAgentPollResult,
  type RemoteAgentProbeContext,
  type RemoteAgentProbeResult,
  type RemoteAgentStartContext,
  type RemoteAgentStartResult,
} from "../types.js";

const DEFAULT_BASE_URL = "https://api.perplexity.ai";
const DEFAULT_MODEL = "sonar-deep-research";
const SUPPORTED_MODELS: P.ExternalAgentModelInfo[] = [
  { id: "sonar-deep-research", name: "Perplexity Sonar Deep Research", isDefault: true, effortCapability: "unsupported" },
  { id: "sonar-reasoning-pro", name: "Perplexity Sonar Reasoning Pro", effortCapability: "unsupported" },
  { id: "sonar-pro", name: "Perplexity Sonar Pro", effortCapability: "unsupported" },
];

interface PerplexityAsyncResponse {
  id?: string;
  status?: string;
  error_message?: string;
  response?: {
    choices?: Array<{ message?: { content?: string } }>;
    citations?: string[];
  };
}

function pplxBase(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext): URL {
  return resolveRemoteEndpointUrl(ctx.binding.endpointUrl, DEFAULT_BASE_URL, ctx.allowPrivateNetwork);
}

async function requirePplxKey(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext, base: URL): Promise<string> {
  const key = await resolveDriverApiKey(ctx, {
    defaultVaultRef: "remote-agent:perplexity",
    providerIds: ["perplexity", "api-perplexity"],
    expectedOrigin: base.origin,
  });
  if (!key) {
    throw new KuloHttpError(401, "remote_agent_unauthenticated", "未找到 Perplexity API Key，请先配置 remote-agent:perplexity 凭据。");
  }
  return key;
}

function mapPplxState(status?: string): P.ExternalAgentRun["state"] {
  const norm = (status ?? "").trim().toUpperCase();
  if (norm === "COMPLETED") return "completed";
  if (norm === "FAILED") return "failed";
  return "running";
}

function formatPplxContent(data: PerplexityAsyncResponse): string | undefined {
  const content = data.response?.choices?.[0]?.message?.content?.trim();
  if (!content) return undefined;
  const citations = (data.response?.citations ?? []).filter((c) => typeof c === "string" && c.trim());
  if (!citations.length) return content;
  return `${content}\n\nSources:\n${citations.map((url, idx) => `${idx + 1}. ${url}`).join("\n")}`;
}

export const perplexityDriver: RemoteAgentDriver = {
  kind: "perplexity",
  plane: "hub",

  async probe(ctx: RemoteAgentProbeContext): Promise<RemoteAgentProbeResult> {
    const base = pplxBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:perplexity",
      providerIds: ["perplexity", "api-perplexity"],
      expectedOrigin: base.origin,
    });
    if (!key) {
      return {
        ok: false,
        authenticated: false,
        models: SUPPORTED_MODELS,
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES, models: true, cancel: false, resume: false },
        error: "尚未配置 Perplexity API Key。",
      };
    }
    try {
      await remoteJsonFetch(`${base.href.replace(/\/+$/, "")}/async/chat/completions?limit=1`, ctx, {
        method: "GET",
        headers: { authorization: `Bearer ${key}` },
        timeoutMs: 10_000,
      });
      return {
        ok: true,
        version: "perplexity-async-v1",
        authenticated: true,
        models: SUPPORTED_MODELS,
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES, models: true, cancel: false, resume: false },
      };
    } catch (err) {
      return {
        ok: false,
        authenticated: false,
        models: SUPPORTED_MODELS,
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES, models: true, cancel: false, resume: false },
        error: ctx.secrets.redact(err instanceof Error ? err.message : String(err)),
      };
    }
  },

  async start(ctx: RemoteAgentStartContext): Promise<RemoteAgentStartResult> {
    const base = pplxBase(ctx);
    const key = await requirePplxKey(ctx, base);
    const model = ctx.modelId?.trim() || ctx.binding.agentRef?.trim() || DEFAULT_MODEL;
    const messages = [
      ...(ctx.developerInstructions ? [{ role: "system", content: ctx.developerInstructions }] : []),
      { role: "user", content: ctx.prompt },
    ];
    const { data } = await remoteJsonFetch<PerplexityAsyncResponse>(`${base.href.replace(/\/+$/, "")}/async/chat/completions`, ctx, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      json: { request: { model, messages } },
      timeoutMs: 30_000,
    });
    const externalTaskId = (data.id || "").trim();
    if (!externalTaskId) {
      throw new KuloHttpError(502, "remote_agent_invalid_response", "Perplexity Async API 未返回有效的任务 id。");
    }
    const state = mapPplxState(data.status);
    return compact({
      externalTaskId,
      sessionId: externalTaskId,
      state,
      text: formatPplxContent(data),
      progressSummary: state === "completed" ? "Perplexity 已完成联网调研。" : "Perplexity 正在执行 Wide Research 联网核查…",
      pollAfterMs: state === "running" ? DEFAULT_REMOTE_POLL_MS : undefined,
    });
  },

  async poll(ctx: RemoteAgentPollContext): Promise<RemoteAgentPollResult> {
    const base = pplxBase(ctx);
    const key = await requirePplxKey(ctx, base);
    const { data } = await remoteJsonFetch<PerplexityAsyncResponse>(
      `${base.href.replace(/\/+$/, "")}/async/chat/completions/${encodeURIComponent(ctx.externalTaskId)}`,
      ctx,
      { method: "GET", headers: { authorization: `Bearer ${key}` }, timeoutMs: 20_000 },
    );
    const state = mapPplxState(data.status);
    return compact({
      state,
      text: formatPplxContent(data),
      error: state === "failed" ? ctx.secrets.redact(data.error_message || "Perplexity 调研任务失败。") : undefined,
      progressSummary: state === "completed" ? "Perplexity 已完成联网调研。" : `Perplexity 状态：${data.status ?? state}`,
      pollAfterMs: state === "running" ? 4_000 : undefined,
    });
  },
};
