import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { resolveEffectiveMainBrainPosture } from "./main-brain-posture.js";
import { MainBrainStateDoc } from "./main-brain-state.js";
import { applySettingsBlockUpdate, KuloSettingsDoc, type KuloDurableSettings } from "./settings.js";
import { findConfiguredModel, KULO_GATEWAY_PROVIDER_ID } from "./provider-connections.js";
import { configuredModel, isValidThinkingSelection, parseMainBrainConfig, RESELECT_KULO_MODEL, validateMainBrainConfig, VALID_THINKING_KEYS } from "./settings-roles.js";
import { cloneDurable } from "./ticket-card-view.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { isSystemSpecialist } from "./workspace-system-agents.js";

type Settings = Pick<KuloDurableSettings, "model" | "externalClients">;
type Env = Pick<P.EnvNodeDescriptor, "id" | "online" | "capabilities">;
export const assistantConflict = () => new KuloHttpError(409, "topic_assistant_changed", "本话题使用的 AI 已变更。请确认当前选择后再试。");

export function assistantFromModel(model: P.TopicAssistant, clients?: Settings["externalClients"]): P.TopicAssistant {
  const mb = model.mainBrain;
  if (!mb) return compact({ defaultModel: model.defaultModel, defaultProvider: model.defaultProvider, thinkingLevel: model.thinkingLevel });
  const matches = !mb.clientId && clients ? Object.values(clients).filter(c => P.verifiedChatModel(c, { ...mb, clientId: c.id })) : [];
  return { defaultModel: "", thinkingLevel: mb.thinkingLevel, mainBrain: matches.length === 1 ? { ...mb, clientId: matches[0]!.id } : { ...mb } };
}

type AssistantConfig = { model: P.TopicAssistant; externalClients?: Settings["externalClients"] };
export type CheckAssistantModel = (providerId: string, modelId: string) => Promise<boolean | undefined>;

export function checkAssistantModel(assistant: P.TopicAssistant | undefined, check?: CheckAssistantModel) {
  if (!check || assistant?.mainBrain || typeof assistant?.defaultModel !== "string" || typeof assistant.defaultProvider !== "string"
      || !assistant.defaultModel || !assistant.defaultProvider) return;
  return check(assistant.defaultProvider, assistant.defaultModel);
}

/** Only the primary Agent can use the old settings as its initial selection. */
export function primaryAssistant(st: Readonly<KuloDurableState>, cfg: AssistantConfig): P.TopicAssistant | undefined {
  const saved = st.workspaceAgents?.kulo?.assistant ?? st.topics?.root?.assistant;
  const choice = saved ?? cfg.model;
  return choice.mainBrain || choice.defaultModel.trim() ? assistantFromModel(choice, saved ? undefined : cfg.externalClients) : undefined;
}

export function initialAgentAssistant(assistant: P.TopicAssistant | undefined, cfg: Settings, available?: boolean) {
  if (!assistant) return;
  const mb = assistant.mainBrain;
  if (mb) {
    const client = mb.clientId && cfg.externalClients?.[mb.clientId];
    if (!client || !P.verifiedChatModel(client, mb)) return;
  } else if (!isAssistantAvailable(assistant, cfg, [], available)) return;
  return cloneDurable(assistant);
}

// Save the first connection in the same transaction, including when a user
// disconnects it before the first message. Never assign it to other Agents.
export async function applySettingsWithPrimary(
  tx: Pick<Tx, "doc">, doc: KuloDurableSettings, block: P.SettingsBlockName, revision: number, raw: unknown,
) {
  if (block !== "model") return applySettingsBlockUpdate(doc, block, revision, raw);
  const previous = assistantFromModel(doc.model, doc.externalClients);
  const summary = applySettingsBlockUpdate(doc, block, revision, raw);
  const before = Boolean(previous.mainBrain || previous.defaultModel.trim());
  const after = Boolean(doc.model.mainBrain || doc.model.defaultModel.trim());
  if (before === after) return summary;
  const state = await tx.doc(KuloStateDoc);
  const root = state.topics?.root;
  if (root && !root.assistant) root.assistant = assistantFromModel(before ? previous : doc.model, doc.externalClients);
  return summary;
}

function supportsEffort(cfg: AssistantConfig, choice: P.TopicAssistant, effort: P.ThinkingEffort) {
  const model = findConfiguredModel(cfg.model, choice.defaultProvider, choice.defaultModel);
  return supportsConfiguredEffort(model, effort);
}

function supportsConfiguredEffort(model: P.CustomModelConfig | undefined, effort: P.ThinkingEffort) {
  if (model?.reasoning === false || model?.thinkingEnabled === false) return effort === "off";
  return isValidThinkingSelection(model, effort)
    && (!!model?.thinkingLevels?.length || model?.thinkingLevelMap?.[effort as P.BuiltinThinkingEffort] !== null);
}

export function followedAssistant(st: Readonly<KuloDurableState>, cfg: AssistantConfig) {
  const choice = primaryAssistant(st, cfg);
  if (!choice?.mainBrain) return choice;
  // Following a direct model never grants a new external client access to specialist data.
  const { defaultModel, defaultProvider, thinkingLevel } = cfg.model;
  return defaultModel.trim() ? compact({ defaultModel, defaultProvider, thinkingLevel }) : undefined;
}

export function retainedAssistant(scope: P.TopicCollaboration | undefined, id: string) {
  if (id === "kulo" && scope?.kind !== "direct" && scope?.members.length === 1 && scope.members[0] === id) return scope.legacyAssistant;
}

export function defaultMemberAssistant(
  st: Readonly<KuloDurableState>, id: string, cfg: AssistantConfig, scope?: P.TopicCollaboration,
): P.TopicAssistant {
  const retained = retainedAssistant(scope, id);
  if (retained) return assistantFromModel(retained);
  let choice = id === "kulo" ? primaryAssistant(st, cfg) : st.workspaceAgents?.[id]?.assistant;
  if (isSystemSpecialist(id)) {
    if (!choice) {
      choice = followedAssistant(st, cfg);
      const effort = st.workspaceAgents?.[id]?.thinkingLevelOverride;
      if (choice && effort && supportsEffort(cfg, choice, effort)) choice = { ...choice, thinkingLevel: effort };
    }
    if (choice?.mainBrain && choice.mainBrain.provider !== "acp:pi") choice = undefined;
  }
  return choice ? assistantFromModel(choice) : { defaultModel: "", thinkingLevel: "off" };
}

export function withEffort(choice: P.TopicAssistant, thinkingLevel: P.ThinkingEffort): P.TopicAssistant {
  const mb = choice.mainBrain;
  return mb ? { ...choice, thinkingLevel, mainBrain: { ...mb, thinkingLevel } } : { ...choice, thinkingLevel };
}

/** Only send public option IDs and labels to the composer. A provider's wire values stay on the Hub. */
export function assistantEfforts(cfg: AssistantConfig, choice: P.TopicAssistant): P.WorkspaceEffortMember["options"] {
  const mb = choice.mainBrain;
  if (mb) {
    const client = mb.clientId && cfg.externalClients?.[mb.clientId];
    if (!client || !P.verifiedChatModel(client, mb)) return [];
    const model = client.models?.find(m => m.id === mb.modelId);
    const policy = P.resolveExternalModelEffortPolicy(model, client.kind, client.models);
    if (!policy.showSelector) return [{ id: "off" }];
    return policy.efforts.filter(id => client.kind !== "pi" || P.FALLBACK_EXTERNAL_EFFORTS.pi!.includes(id)).map(id => ({ id }));
  }
  if (!choice.defaultModel) return [];
  const model = findConfiguredModel(cfg.model, choice.defaultProvider, choice.defaultModel);
  if (!P.isConversationModel(model ?? { id: choice.defaultModel })) return [];
  if (model?.reasoning === false || model?.thinkingEnabled === false) return [{ id: "off" }];
  if (model?.thinkingLevels?.length) return model.thinkingLevels.map(({ id, label }) => label !== id ? { id, label } : { id });
  return VALID_THINKING_KEYS.filter(id => supportsConfiguredEffort(model, id)).map(id => ({ id }));
}

export function customEffortLabel(cfg: AssistantConfig, choice?: P.TopicAssistant, level?: P.ThinkingEffort) {
  if (!level || !choice?.defaultModel || choice.mainBrain) return;
  const model = findConfiguredModel(cfg.model, choice.defaultProvider, choice.defaultModel);
  const option = model?.thinkingLevels?.find(o => o.id === level);
  return option && option.label !== level ? option.label : undefined;
}

export function groupEffort(
  st: Readonly<KuloDurableState>, scope: P.TopicCollaboration, id: string, cfg: AssistantConfig,
  choice?: P.TopicAssistant,
): P.ThinkingEffort | undefined {
  const group = scope.kind === "item" && scope.parentId ? st.topics?.[scope.parentId]?.collaboration : scope;
  if (group?.kind !== "topic" || !group.thinkingLevels || !Object.hasOwn(group.thinkingLevels, id)
    || !scope.members.includes(id) || !group.members.includes(id)) return;
  const level = group.thinkingLevels[id];
  if (!level) return;
  const selected = choice ?? defaultMemberAssistant(st, id, cfg, scope);
  if (selected.mainBrain) return assistantEfforts(cfg, selected).some(o => o.id === level) ? level : undefined;
  if (!selected.defaultModel) return;
  const model = findConfiguredModel(cfg.model, selected.defaultProvider, selected.defaultModel);
  return P.isConversationModel(model ?? { id: selected.defaultModel }) && supportsConfiguredEffort(model, level) ? level : undefined;
}

export function memberSelection(
  st: Readonly<KuloDurableState>, scope: P.TopicCollaboration, id: string, cfg: AssistantConfig,
) {
  const choice = defaultMemberAssistant(st, id, cfg, scope);
  const level = groupEffort(st, scope, id, cfg, choice);
  return { assistant: level ? withEffort(choice, level) : choice, level };
}

export function memberAssistant(
  st: Readonly<KuloDurableState>, scope: P.TopicCollaboration, id: string, cfg: AssistantConfig,
): P.TopicAssistant {
  return memberSelection(st, scope, id, cfg).assistant;
}

// Before independent selections, a member without an override used the old
// global choice, even if Kulo itself used another model. Snapshot it once.
export function migrateWorkspaceModels(st: KuloDurableState, cfg: Settings, existing: boolean) {
  if (st.workspaceModelsMigrated) return;
  st.workspaceModelsMigrated = true;
  if (!existing) return;
  const fallback = cfg.model.mainBrain || cfg.model.defaultModel.trim() ? assistantFromModel(cfg.model, cfg.externalClients) : undefined;
  for (const agent of Object.values(st.workspaceAgents ?? {})) {
    if (isSystemSpecialist(agent.id)) continue;
    const direct = st.topics?.[agent.topicId];
    const choice = agent.assistant ?? direct?.assistant ?? fallback;
    if (!choice) continue;
    agent.assistant = assistantFromModel(choice, cfg.externalClients);
    const mb = agent.assistant.mainBrain, known = direct?.assistant?.mainBrain;
    if (mb && !choice.mainBrain?.clientId && known?.clientId && known.provider === mb.provider && known.modelId === mb.modelId) {
      mb.clientId = known.clientId;
    }
    if (direct && !direct.assistant) direct.assistant = cloneDurable(agent.assistant);
  }
  for (const topic of Object.values(st.topics ?? {})) {
    if (topic.collaboration?.kind === "direct" && isSystemSpecialist(topic.collaboration.members[0])) continue;
    if (topic.deletedAt || (topic.collaboration && topic.collaboration.kind !== "direct")) continue;
    const choice = topic.assistant ?? fallback;
    if (choice) topic.assistant = assistantFromModel(choice, cfg.externalClients);
  }
}

export function legacyAssistant(binding: P.MainBrainSessionBinding | undefined, cfg: Settings): P.TopicAssistant | undefined {
  if (!binding) return;
  if (binding.assistant?.mainBrain) {
    const mb = binding.assistant.mainBrain;
    return mb.clientId ? binding.assistant : { ...binding.assistant, mainBrain: { ...mb, clientId: binding.clientId } };
  }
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
  const cfg = await tx.doc(KuloSettingsDoc);
  const scope = topic?.collaboration;
  if (scope) {
    const member = topic.id === "root" ? "kulo" : scope.kind === "direct" ? scope.members[0]
      : state.workspaceReplies?.[String(conversationId)]?.author.id ?? scope.adminId ?? (scope.members.length === 1 ? scope.members[0] : undefined);
    if (member && scope.members.includes(member)) return memberAssistant(state, scope, member, cfg);
    return { defaultModel: "", thinkingLevel: "off" };
  }
  if (topic?.assistant) return cloneDurable(topic.assistant);
  const binding = topic && (await tx.doc(MainBrainStateDoc)).sessions?.[String(conversationId)];
  if (binding) return cloneDurable(legacyAssistant(binding, cfg) ?? { defaultModel: "", thinkingLevel: "off" });
  return assistantFromModel(cfg.model, cfg.externalClients);
}

export function isAssistantAvailable(assistant: P.TopicAssistant, cfg: Settings, envs: readonly Env[], available?: boolean): boolean {
  const mb = assistant.mainBrain;
  if (!mb) {
    if (available === false) return false;
    const provider = assistant.defaultProvider || KULO_GATEWAY_PROVIDER_ID;
    const model = configuredModel(cfg.model, provider, assistant.defaultModel);
    return Boolean(assistant.defaultModel && P.isConversationModel(model ?? { id: assistant.defaultModel }) && (model || available ||
      (assistant.defaultModel === cfg.model.defaultModel && provider === (cfg.model.defaultProvider || KULO_GATEWAY_PROVIDER_ID))));
  }
  const bound = mb.clientId ? mb : assistantFromModel(assistant, cfg.externalClients).mainBrain;
  const client = bound?.clientId && cfg.externalClients?.[bound.clientId];
  if (!client || !P.verifiedChatModel(client, bound)) return false;
  const env = envs.find(e => client.envId === e.id && e.online);
  return Boolean(env && (client.kind !== "codex" || (mb.clientId && P.isExternalAccountRef(client.accountRef)
    && env.capabilities?.includes(P.EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY))));
}

export function assertAssistantAllowed(assistant: P.TopicAssistant, agentId = "kulo") {
  if (agentId === "kulo" && assistant.mainBrain && !P.isKuloMainBrainProvider(assistant.mainBrain.provider)) {
    throw new KuloHttpError(409, "topic_assistant_unavailable", RESELECT_KULO_MODEL);
  }
}

export function validateTopicAssistant(raw: P.TopicAssistant, cfg: Settings, available?: boolean, agentId = "kulo"): P.TopicAssistant {
  if (raw?.mainBrain) {
    const mb = parseMainBrainConfig(raw.mainBrain, { preserveStoredPosture: true });
    if (!mb?.clientId) throw new KuloHttpError(400, "invalid_topic_assistant", "请选择要使用的 AI 和设备。");
    validateMainBrainConfig(mb, cfg.externalClients, agentId);
    const global = cfg.model.mainBrain;
    const defaultPosture = resolveEffectiveMainBrainPosture(P.parseMainBrainProviderId(mb.provider)!);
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
    || (raw.defaultProvider != null && typeof raw.defaultProvider !== "string") || P.isMainBrainProviderId(raw.defaultProvider)
    || !isAssistantAvailable(raw, cfg, [], available)
    || !supportsEffort(cfg, raw, raw.thinkingLevel)) {
    throw new KuloHttpError(400, "invalid_topic_assistant", "请在已连接的 AI 中选择可对话的型号。");
  }
  return assistantFromModel(raw);
}

export function assistantFingerprint(c: P.ExternalClientConnection, mb: P.MainBrainConfig, tools?: readonly string[], skills?: readonly string[], trust?: string) {
  return createHash("sha256").update(JSON.stringify([c.id, c.kind, c.envId, c.agentRef, c.executable, c.acpArgs, c.accountRef ?? c.verifiedAt, c.version, mb.modelId,
    tools && [...tools].sort(), skills && [...skills].sort(), trust])).digest("hex");
}
