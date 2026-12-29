import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { memberGrantKey } from "./workspace-binding.js";

type Clients = Readonly<Record<string, P.ExternalClientConnection>> | undefined;
export type InstalledModelHost = {
  env: Pick<EnvManager, "getEnvDescriptor" | "localEnvId" | "requestExternalAgent">;
  clients: () => Clients;
};
type Completion = Extract<P.ExternalAgentRequest, { operation: "model_complete" }>;
export type InstalledCompletionInput = Pick<Completion, "systemPrompt" | "userContent" | "maxTokens" | "images" | "purpose">;
type Input = InstalledCompletionInput;

const unavailable = () => new KuloHttpError(409, "assistant_model_unavailable", "所选客户端或型号不可用，请检查设备和连接。");

// A consented destination includes the exact installation, verification and provider-qualified model.
// A different reasoning level alone does not authorize a different account.
export function installedGrantKey(clients: Clients, mb: Pick<P.MainBrainConfig, "provider" | "clientId" | "modelId">) {
  if (!mb.clientId || (mb.provider !== "acp:pi" && mb.provider !== "acp:antigravity") ||
    (mb.provider === "acp:pi" && !P.isPiModelId(mb.modelId))) return;
  return memberGrantKey({
    defaultModel: "", thinkingLevel: "off",
    mainBrain: { provider: mb.provider, modelId: mb.modelId, clientId: mb.clientId, thinkingLevel: "off" },
  }, clients);
}

export function resolveInstalled(
  host: InstalledModelHost | undefined,
  mb: P.MainBrainConfig,
  purpose?: P.ExternalModelCompletionPurpose,
) {
  const clients = host?.clients();
  const client = mb.clientId && clients?.[mb.clientId];
  const key = installedGrantKey(clients, mb);
  if (!host || !client || !key || P.isHubRemoteAgentBinding(client)) throw unavailable();
  const { kind, envId, version, executable, verifiedAt } = client;
  const env = host.env.getEnvDescriptor(envId);
  if (!env?.online) throw unavailable();
  if (envId !== host.env.localEnvId && !env.capabilities?.includes(P.EXTERNAL_AGENT_COMPLETION_CAPABILITY)) {
    throw new KuloHttpError(409, "assistant_model_unavailable", "请更新所选设备的 Kulo 后再用于后台推理。");
  }
  if (
    purpose === "backstage_review"
    && envId !== host.env.localEnvId
    && !env.capabilities?.includes(P.BACKSTAGE_REVIEW_COMPLETION_CAPABILITY)
  ) {
    throw new KuloHttpError(
      409,
      "backstage_review_env_unsupported",
      "所选设备的 Kulo Env 版本过旧，不支持隔离幕后短推理（backstage_review），请先更新设备端。",
    );
  }
  const model = client.models.find(m => m.id === mb.modelId);
  const policy = P.resolveExternalModelEffortPolicy(model, kind, client.models);
  if (!(policy.capability === "unsupported" ? mb.thinkingLevel === "off" : policy.efforts.includes(mb.thinkingLevel))) throw unavailable();
  const binding = compact({ kind, envId, version, executable, verifiedAt });
  return { binding, key, destination: P.EXTERNAL_CLIENT_KIND_LABELS[kind] + " · " + (env.name || envId) };
}

/** No conversation, other member's history, MCP tools or Hub credentials enter this request. */
export async function completeInstalledModel(host: InstalledModelHost | undefined, mb: P.MainBrainConfig, expectedKey: string,
  input: Input, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { binding, key } = resolveInstalled(host, mb, input.purpose);
  if (!host || !expectedKey || expectedKey !== key) throw unavailable();
  const local = binding.envId === host.env.localEnvId;
  const capabilities = host.env.getEnvDescriptor(binding.envId)?.capabilities;
  const reportBudget = binding.kind === "pi" && (local || capabilities?.includes(P.PI_COMPLETION_BUDGET_CAPABILITY)) ? true as const : undefined;
  const reportUsage = reportBudget && (local || capabilities?.includes(P.PI_COMPLETION_USAGE_CAPABILITY)) ? true as const : undefined;
  const response = await host.env.requestExternalAgent(binding.envId, compact({
    operation: "model_complete" as const, binding, reportBudget, reportUsage, modelId: mb.modelId, thinkingLevel: mb.thinkingLevel, ...input,
  }), signal);
  signal?.throwIfAborted();
  if (resolveInstalled(host, mb, input.purpose).key !== key) throw unavailable();
  if (response.type !== "model_completion" || response.modelId !== mb.modelId ||
    (!reportUsage && response.completionUsage) || (response.failure ? !reportBudget || response.text !== "" : !response.text?.trim()) ||
    (response.effectiveMaxTokens !== undefined && response.effectiveMaxTokens > input.maxTokens)) {
    throw new KuloHttpError(409, "assistant_model_invalid_response", "客户端未返回所选模型的有效结果。");
  }
  return response;
}
