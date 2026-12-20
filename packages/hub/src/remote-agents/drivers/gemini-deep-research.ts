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
  type RemoteAgentStartContext,
  type RemoteAgentStartResult,
} from "../types.js";

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";
const DEFAULT_AGENT = "deep-research-pro-preview-12-2025";
const SUPPORTED_MODELS: P.ExternalAgentModelInfo[] = [
  { id: "deep-research-pro-preview-12-2025", name: "Gemini Deep Research Pro", isDefault: true, effortCapability: "unsupported" },
  { id: "deep-research-preview", name: "Gemini Deep Research Preview", effortCapability: "unsupported" },
  { id: "deep-research-max", name: "Gemini Deep Research Max", effortCapability: "unsupported" },
];

interface InteractionOutput {
  type?: string;
  text?: string;
  mime_type?: string;
  data?: string;
  uri?: string;
  title?: string;
}

interface GeminiInteractionResponse {
  id?: string;
  name?: string;
  status?: string;
  outputs?: InteractionOutput[];
  result?: { text?: string };
  error?: { message?: string; code?: number | string };
}

function interactionBase(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext): URL {
  return resolveRemoteEndpointUrl(ctx.binding.endpointUrl, DEFAULT_BASE_URL, ctx.allowPrivateNetwork);
}

async function requireGoogleKey(ctx: RemoteAgentProbeContext | RemoteAgentStartContext | RemoteAgentPollContext, base: URL): Promise<string> {
  const key = await resolveDriverApiKey(ctx, {
    defaultVaultRef: "remote-agent:gemini-deep-research",
    providerIds: ["google", "api-google", "gemini"],
    expectedOrigin: base.origin,
  });
  if (!key) {
    throw new KuloHttpError(401, "remote_agent_unauthenticated", "未找到 Gemini API Key，请先配置 Google 模型凭据或 Deep Research 专用凭据。");
  }
  return key;
}

function extractInteractionOutputs(res: GeminiInteractionResponse): { text: string; artifacts: RemoteAgentArtifactInput[] } {
  const texts: string[] = [];
  const artifacts: RemoteAgentArtifactInput[] = [];
  for (const [idx, out] of (res.outputs ?? []).entries()) {
    if (typeof out.text === "string" && out.text.trim()) {
      texts.push(out.text.trim());
    } else if (typeof out.data === "string" && out.mime_type) {
      const ext = out.mime_type.includes("png") ? "png" : out.mime_type.includes("svg") ? "svg" : "bin";
      artifacts.push(compact({
        name: out.title || `deep-research-output-${idx + 1}.${ext}`,
        mimeType: out.mime_type,
        contentBase64: out.data,
      }));
    } else if (typeof out.uri === "string" && out.uri.trim()) {
      artifacts.push(compact({
        name: out.title || `deep-research-artifact-${idx + 1}`,
        mimeType: out.mime_type,
        url: out.uri.trim(),
      }));
    }
  }
  if (!texts.length && typeof res.result?.text === "string" && res.result.text.trim()) {
    texts.push(res.result.text.trim());
  }
  return { text: texts.join("\n\n"), artifacts };
}

function mapInteractionState(raw?: string): P.ExternalAgentRun["state"] {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "completed" || norm === "succeeded" || norm === "done") return "completed";
  if (norm === "failed" || norm === "error") return "failed";
  if (norm === "cancelled" || norm === "canceled") return "cancelled";
  if (norm === "requires_action" || norm === "waiting_for_input") return "waiting";
  return "running";
}

function buildUrl(base: URL, suffix: string): string {
  const root = base.href.replace(/\/+$/, "");
  return `${root}${suffix}`;
}

export const geminiDeepResearchDriver: RemoteAgentDriver = {
  kind: "gemini-deep-research",
  plane: "hub",

  async probe(ctx: RemoteAgentProbeContext): Promise<RemoteAgentProbeResult> {
    const base = interactionBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:gemini-deep-research",
      providerIds: ["google", "api-google", "gemini"],
      expectedOrigin: base.origin,
    });
    if (!key) {
      return {
        ok: false,
        authenticated: false,
        models: SUPPORTED_MODELS,
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES, models: true },
        error: "尚未配置 Google Gemini API Key。",
      };
    }
    try {
      await remoteJsonFetch(buildUrl(base, "/v1beta/models?pageSize=1"), ctx, {
        method: "GET",
        headers: { "x-goog-api-key": key },
        timeoutMs: 10_000,
      });
      return {
        ok: true,
        version: "interactions-v1beta",
        authenticated: true,
        models: SUPPORTED_MODELS,
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES, models: true },
      };
    } catch (err) {
      return {
        ok: false,
        authenticated: false,
        models: SUPPORTED_MODELS,
        capabilities: { ...DEFAULT_REMOTE_CAPABILITIES, models: true },
        error: ctx.secrets.redact(err instanceof Error ? err.message : String(err)),
      };
    }
  },

  async start(ctx: RemoteAgentStartContext): Promise<RemoteAgentStartResult> {
    const base = interactionBase(ctx);
    const key = await requireGoogleKey(ctx, base);
    const agent = ctx.modelId?.trim() || ctx.binding.agentRef?.trim() || DEFAULT_AGENT;
    const input = [ctx.developerInstructions, ctx.prompt].filter(Boolean).join("\n\n");
    const { data } = await remoteJsonFetch<GeminiInteractionResponse>(buildUrl(base, "/v1beta/interactions"), ctx, {
      method: "POST",
      headers: { "x-goog-api-key": key },
      json: {
        agent,
        input,
        background: true,
      },
      timeoutMs: 30_000,
    });
    const externalTaskId = (data.id || data.name || "").trim();
    if (!externalTaskId) {
      throw new KuloHttpError(502, "remote_agent_invalid_response", "Gemini Interactions API 未返回有效的 interaction id。");
    }
    const state = mapInteractionState(data.status);
    const { text, artifacts } = extractInteractionOutputs(data);
    return compact({
      externalTaskId,
      sessionId: externalTaskId,
      state,
      text: text || undefined,
      artifacts: artifacts.length ? artifacts : undefined,
      progressSummary: state === "completed" ? "Gemini Deep Research 已完成调研报告。" : "Gemini Deep Research 正在后台检索与综合分析…",
      pollAfterMs: DEFAULT_REMOTE_POLL_MS,
      metadata: { agent },
    });
  },

  async poll(ctx: RemoteAgentPollContext): Promise<RemoteAgentPollResult> {
    const base = interactionBase(ctx);
    const key = await requireGoogleKey(ctx, base);
    const idPath = ctx.externalTaskId.startsWith("interactions/") ? ctx.externalTaskId : `interactions/${encodeURIComponent(ctx.externalTaskId)}`;
    const { data } = await remoteJsonFetch<GeminiInteractionResponse>(buildUrl(base, `/v1beta/${idPath}`), ctx, {
      method: "GET",
      headers: { "x-goog-api-key": key },
      timeoutMs: 20_000,
    });
    const state = mapInteractionState(data.status);
    const { text, artifacts } = extractInteractionOutputs(data);
    return compact({
      state,
      text: text || undefined,
      artifacts: artifacts.length ? artifacts : undefined,
      error: data.error?.message ? ctx.secrets.redact(data.error.message) : undefined,
      progressSummary: state === "completed" ? "Gemini Deep Research 已完成调研报告。" : `Gemini Deep Research 状态：${data.status ?? state}`,
      pollAfterMs: state === "running" ? 5_000 : undefined,
    });
  },

  async cancel(ctx: RemoteAgentCancelContext): Promise<void> {
    const base = interactionBase(ctx);
    const key = await resolveDriverApiKey(ctx, {
      defaultVaultRef: "remote-agent:gemini-deep-research",
      providerIds: ["google", "api-google", "gemini"],
      expectedOrigin: base.origin,
    });
    if (!key) return;
    const idPath = ctx.externalTaskId.startsWith("interactions/") ? ctx.externalTaskId : `interactions/${encodeURIComponent(ctx.externalTaskId)}`;
    await remoteJsonFetch(buildUrl(base, `/v1beta/${idPath}`), ctx, {
      method: "DELETE",
      headers: { "x-goog-api-key": key },
      timeoutMs: 10_000,
    }).catch(() => undefined);
  },
};
