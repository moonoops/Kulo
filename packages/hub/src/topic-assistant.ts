import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { MainBrainStateDoc } from "./main-brain-state.js";
import { KuloSettingsDoc, type KuloDurableSettings } from "./settings.js";
import { configuredModel, isValidThinkingSelection, parseMainBrainConfig, validateMainBrainConfig } from "./settings-roles.js";
import { cloneDurable } from "./ticket-card-view.js";
import { KuloStateDoc } from "./state.js";

type Settings = Pick<KuloDurableSettings, "model" | "externalClients">;
type Env = Pick<P.EnvNodeDescriptor, "id" | "online" | "capabilities">;
export const assistantConflict = () => new KuloHttpError(409, "topic_assistant_changed", "本话题使用的 AI 已变更。请确认当前选择后再试。");

export function assistantFromModel(model: P.TopicAssistant, clients?: Settings["externalClients"]): P.TopicAssistant {
  const mb = model.mainBrain;
  if (!mb) return compact({ defaultModel: model.defaultModel, defaultProvider: model.defaultProvider, thinkingLevel: model.thinkingLevel });
  const matches = !mb.clientId && clients ? Object.values(clients).filter(c => P.verifiedChatModel(c, { ...mb, clientId: c.id })) : [];
  return { defaultModel: "", thinkingLevel: mb.thinkingLevel, mainBrain: matches.length === 1 ? { ...mb, clientId: matches[0]!.id } : { ...mb } };
}

export function legacyAssistant(binding: P.MainBrainSessionBinding | undefined, cfg: Settings): P.TopicAssistant | undefined {
  if (!binding) return;
  if (binding.assistant?.mainBrain) return binding.assistant;
  const c = cfg.externalClients?.[binding.clientId];
  if (!c || c.envId !== binding.envId || !P.canUseExternalChat(c)) return;
  const mb = cfg.model.mainBrain;
  const provider = P.mainBrainProviderId(c.kind);
  const matched = mb?.provider === provider && (!mb.clientId || mb.clientId === c.id) ? mb : undefined;
  const modelId = matched?.modelId ?? (c.models?.length === 1 ? c.models[0]?.id : undefined);
  if (!modelId || !P.verifiedChatModel(c, { clientId: c.id, provider, modelId })) return;
  const thinkingLevel = matched?.thinkingLevel ?? "medium";
  return { defaultModel: "", thinkingLevel, mainBrain: compact({ ...matched, modelId, provider, clientId: c.id, thinkingLevel, posture: binding.posture ?? matched?.posture }) };
}

export async function resolveConversationAssistant(tx: Pick<Tx, "doc">, conversationId: number): Promise<P.TopicAssistant> {
  const state = await tx.doc(KuloStateDoc);
  const id = state.conversationToTopic?.[String(conversationId)];
  const topic = id ? state.topics?.[id] : undefined;
  if (topic?.assistant) return cloneDurable(topic.assistant);
  const cfg = await tx.doc(KuloSettingsDoc);
  const legacy = topic && legacyAssistant((await tx.doc(MainBrainStateDoc)).sessions?.[String(conversationId)], cfg);
  return legacy ? cloneDurable(legacy) : assistantFromModel(cfg.model, cfg.externalClients);
}

export function isAssistantAvailable(assistant: P.TopicAssistant, cfg: Settings, envs: readonly Env[]): boolean {
  const mb = assistant.mainBrain;
  if (!mb) {
    const model = configuredModel(cfg.model, assistant.defaultProvider, assistant.defaultModel);
    return Boolean(assistant.defaultModel && P.isConversationModel(model ?? { id: assistant.defaultModel }) && (model ||
      (assistant.defaultModel === cfg.model.defaultModel && assistant.defaultProvider === cfg.model.defaultProvider)));
  }
  return Object.values(cfg.externalClients ?? {}).some(c => {
    const env = envs.find(e => c.envId === e.id && e.online);
    return env && P.verifiedChatModel(c, { ...mb, clientId: mb.clientId ?? c.id })
      && (c.kind !== "codex" || Boolean(mb.clientId && P.isExternalAccountRef(c.accountRef) && env.capabilities?.includes(P.EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY)));
  });
}

export function validateTopicAssistant(raw: P.TopicAssistant, cfg: Settings): P.TopicAssistant {
  if (raw?.mainBrain) {
    const mb = parseMainBrainConfig(raw.mainBrain, { preserveStoredPosture: true });
    if (!mb?.clientId) throw new KuloHttpError(400, "invalid_topic_assistant", "请选择要使用的 AI 和设备。");
    validateMainBrainConfig(mb, cfg.externalClients);
    const global = cfg.model.mainBrain;
    const defaultPosture = P.mainBrainPostureForKind(P.parseMainBrainProviderId(mb.provider)!);
    const configured = global?.provider === mb.provider && (!global.clientId || global.clientId === mb.clientId) ? global : undefined;
    if ((mb.postureExplicit || mb.posture !== defaultPosture) && !(configured?.postureExplicit && configured.posture === mb.posture)) {
      throw new KuloHttpError(400, "invalid_topic_assistant", "请通过设置调整 AI 权限。");
    }
    if (configured?.postureExplicit) {
      mb.posture = configured.posture ?? defaultPosture;
      mb.postureExplicit = true;
    }
    return assistantFromModel({ mainBrain: mb, defaultModel: "", thinkingLevel: mb.thinkingLevel });
  }
  if (typeof raw?.defaultModel !== "string" || !raw.defaultModel.trim() || typeof raw.thinkingLevel !== "string"
    || (raw.defaultProvider != null && typeof raw.defaultProvider !== "string")
    || !isAssistantAvailable(raw, cfg, [])
    || !isValidThinkingSelection(configuredModel(cfg.model, raw.defaultProvider, raw.defaultModel), raw.thinkingLevel)) {
    throw new KuloHttpError(400, "invalid_topic_assistant", "请在已连接的 AI 中选择可对话的型号。");
  }
  return assistantFromModel(raw);
}

export function assistantFingerprint(c: P.ExternalClientConnection, mb: P.MainBrainConfig, tools?: readonly string[], skills?: readonly string[], trust?: string) {
  return createHash("sha256").update(JSON.stringify([c.id, c.kind, c.envId, c.agentRef, c.executable, c.acpArgs, c.accountRef ?? c.verifiedAt, c.version, mb.modelId,
    tools && [...tools].sort(), skills && [...skills].sort(), trust])).digest("hex");
}
