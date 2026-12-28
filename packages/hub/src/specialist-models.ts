import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import { AssistantDoc, ensureAssistantState, type AssistantBackgroundModelPersisted as Config } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import type { EvolverCompletionRequest, EvolverModels } from "./evolver-state.js";
import { installedGrantKey } from "./installed-model.js";
import { KULO_GATEWAY_PROVIDER_ID } from "./provider-connections.js";
import { KuloSettingsDoc, type KuloDurableSettings } from "./settings.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { memberAssistant } from "./topic-assistant.js";
import { memberGrantKey } from "./workspace-binding.js";
import { assertWorkspaceAgentEnabled, type SystemSpecialist } from "./workspace-system-agents.js";

type Settings = Pick<KuloDurableSettings, "model" | "externalClients">;
type State = Readonly<KuloDurableState>;
const changed = () => new KuloHttpError(409, "specialist_binding_changed", "模型、账号或授权已变化，请核对后重新确认。");
const absent = () => new KuloHttpError(409, "specialist_model_missing", "请在 Agent 设置中选择可用的直连模型或 Pi。Kulo 主脑还可选择 Antigravity。");
const version = (provider: string, model: string) => provider + "/" + model;

export function agentSelection(st: State, settings: Settings, id: string) {
  const agent = st.workspaceAgents?.[id];
  const topic = st.topics?.[id === "kulo" ? "root" : agent?.topicId ?? ""];
  if (!topic || topic.deletedAt || topic.archived || (id !== "kulo" && (!agent || agent.id !== id))) return;
  assertWorkspaceAgentEnabled(st, id);
  const choice = memberAssistant(st, topic.collaboration ?? { kind: "direct", members: [id], revision: 1 }, id, settings);
  if (!choice.mainBrain && !choice.defaultModel?.trim()) return;
  if (!choice.mainBrain) choice.defaultProvider ||= KULO_GATEWAY_PROVIDER_ID;
  return choice;
}

function backgroundKey(settings: Settings, providerId?: string, modelId?: string, clientId?: string) {
  if (!providerId || !modelId) return;
  if (providerId === "acp:pi") return installedGrantKey(settings.externalClients, { provider: providerId, modelId, clientId });
  if (clientId || providerId.startsWith("acp:")) return;
  return memberGrantKey({ defaultProvider: providerId, defaultModel: modelId, thinkingLevel: "off" },
    settings.externalClients, settings.model);
}

export function legacyAssistantForOrchestrator(c?: Config): P.TopicAssistant | undefined {
  if (c?.mode !== "kulo-provider" || !c.providerId || !c.modelId || c.providerId.startsWith("acp:")) return;
  return { defaultProvider: c.providerId, defaultModel: c.modelId, thinkingLevel: "off" };
}

function pinDestination(settings: Settings, next: Config): Config {
  const bindingKey = next.mode === "kulo-provider" ? backgroundKey(settings, next.providerId, next.modelId, next.clientId) : undefined;
  if (next.mode === "kulo-provider" && !bindingKey) throw changed();
  return compact({ ...next, bindingKey,
    consent: next.mode === "off" ? "declined" as const : "granted" as const });
}

export async function migrateBackground(tx: Pick<Tx, "doc">, settings: Settings, unverified: boolean) {
  const doc = await tx.doc(AssistantDoc);
  ensureAssistantState(doc);
  const c = doc.backgroundModel;
  if (unverified && c.mode !== "off") {
    doc.backgroundModel = { mode: "off", revision: c.revision + 1 };
    doc.revision++;
  } else if (c.mode === "kulo-provider" && !c.bindingKey && legacyAssistantForOrchestrator(c)) doc.backgroundModel = pinDestination(settings, c);
  return legacyAssistantForOrchestrator(c);
}

export function safeBackground(settings: Settings, persisted?: Config): Config {
  const c = persisted ?? { mode: "off" as const, revision: 1 };
  if (c.mode === "kulo-provider" && (!c.bindingKey || (c.clientId && c.consent !== "granted") ||
    c.bindingKey !== backgroundKey(settings, c.providerId, c.modelId, c.clientId))) {
    return { mode: "off", revision: c.revision };
  }
  return c;
}

export async function storeBackground(tx: Tx, next: Config) {
  const doc = await tx.doc(AssistantDoc);
  ensureAssistantState(doc);
  if (doc.backgroundModel.revision + 1 !== next.revision) throw changed();
  doc.backgroundModel = pinDestination(await tx.doc(KuloSettingsDoc), next);
  doc.revision++;
}

export async function updateBackground(tx: Tx, id: SystemSpecialist, old: P.WorkspaceAgent, next: P.WorkspaceAgent, allow?: boolean) {
  if (id !== "orchestrator") return;
  const doc = await tx.doc(AssistantDoc);
  ensureAssistantState(doc);
  const prev = doc.backgroundModel;
  if (allow === undefined && (old.bindingRevision === next.bindingRevision ||
    (!next.assistant && (prev.engine || prev.consent === "declined")))) return;
  const settings = await tx.doc(KuloSettingsDoc);
  const choice = agentSelection(await tx.doc(KuloStateDoc), settings, id);
  const mb = choice?.mainBrain;
  if (allow && !choice?.defaultModel && mb?.provider !== "acp:pi") throw absent();
  const revision = prev.revision + 1;
  doc.backgroundModel = allow ? pinDestination(settings, {
    mode: "kulo-provider", providerId: mb?.provider ?? choice!.defaultProvider!, modelId: mb?.modelId ?? choice!.defaultModel,
    clientId: mb?.clientId, revision,
  }) : compact({ mode: "off" as const, revision, consent: allow === false ? "declined" as const : undefined,
    engine: prev.engine, modelId: prev.engine ? prev.modelId : undefined });
  doc.revision++;
}

export function backgroundOffer(st: State, settings: Settings, c: Config) {
  const choice = agentSelection(st, settings, "orchestrator");
  if (!choice?.defaultModel || c.mode !== "off" || c.consent || c.engine) return;
  const provider = choice.defaultProvider!, model = choice.defaultModel;
  const key = backgroundKey(settings, provider, model);
  if (!key) return;
  return { provider, model, key, revision: c.revision };
}

// A provider id can outlive an account. No credential or token hash belongs
// in history. Only the local monotonic generation participates in the grant.
export async function retireAccount(tx: Tx, provider: string) {
  const doc = await tx.doc(AssistantDoc), state = await tx.doc(KuloStateDoc), settings = await tx.doc(KuloSettingsDoc);
  const key = canonicalFingerprint(provider);
  doc.providerEpochs ??= {};
  doc.providerEpochs[key] = (doc.providerEpochs[key] ?? 0) + 1;
  const bound = doc.backgroundModel.providerId === provider;
  const affected = ["kulo", "evolver", "orchestrator"].some(id => state.workspaceAgents?.[id]?.enabled !== false &&
    agentSelection(state, settings, id)?.defaultProvider === provider);
  if (bound || (affected && doc.backgroundModel.mode === "off")) {
    doc.backgroundModel = bound ? { revision: doc.backgroundModel.revision + 1, mode: "off" }
      : { ...doc.backgroundModel, revision: doc.backgroundModel.revision + 1 };
  }
  doc.revision++;
  return { bound, affected: affected || bound };
}

export async function chooseBackground(tx: Tx, offer: NonNullable<ReturnType<typeof backgroundOffer>>, allow: boolean) {
  const st = await tx.doc(KuloStateDoc), settings = await tx.doc(KuloSettingsDoc), doc = await tx.doc(AssistantDoc);
  const current = backgroundOffer(st, settings, safeBackground(settings, doc.backgroundModel));
  const agent = st.workspaceAgents?.orchestrator;
  if (!agent || !current || current.key !== offer.key || current.revision !== offer.revision) throw changed();
  if (allow) await updateBackground(tx, "orchestrator", agent, agent, true);
  else await updateBackground(tx, "orchestrator", agent, agent, false);
}

export class SpecialistModels {
  constructor(private readonly harness: Harness, private readonly ambient: AmbientModelService) {}

  async #bindings() {
    const [state, settings, status, doc] = await Promise.all([this.harness.snapshot(KuloStateDoc, BG),
      this.harness.snapshot(KuloSettingsDoc, BG), this.ambient.status(), this.harness.snapshot(AssistantDoc, BG)]);
    if (!state || !settings) throw absent();
    if (!status.running || !status.modelId) {
      throw new KuloHttpError(409, "orchestrator_inactive", "请先在 Orchestrator 设置中确认后台推理使用的模型。");
    }
    const installed = (mb: P.MainBrainConfig) => {
      const { destination, key } = this.ambient.requireInstalled(mb);
      if (key !== installedGrantKey(settings.externalClients, mb)) throw changed();
      return { provider: mb.provider, id: mb.modelId, key, endpoint: destination };
    };
    const resolve = async (role: "kulo" | "evolver") => {
      const a = agentSelection(state, settings, role);
      const mb = a?.mainBrain;
      if (mb && (mb.provider === "acp:pi" || (role === "kulo" && mb.provider === "acp:antigravity"))) {
        return { brain: mb, thinkingLevel: mb.thinkingLevel,
          target: { ...installed(mb), revision: state.workspaceAgents?.[role]?.bindingRevision } };
      }
      if (!a || a.mainBrain || !a.defaultModel) throw absent();
      const m = await this.ambient.requireDirect(a.defaultProvider!, a.defaultModel);
      return { thinkingLevel: a.thinkingLevel, target: { provider: m.provider, id: m.id, key: memberGrantKey(a, settings.externalClients, settings.model),
        endpoint: m.baseUrl, revision: state.workspaceAgents?.[role]?.bindingRevision,
        epoch: doc?.providerEpochs?.[canonicalFingerprint(m.provider)] ?? 0 } };
    };
    const [primary, reviewer] = await Promise.all([resolve("kulo"), resolve("evolver")]);
    const kulo = primary.target, evolver = reviewer.target;
    const sorter = async () => {
      if (status.providerId === "acp:pi") {
        const mb = agentSelection(state, settings, "orchestrator")?.mainBrain;
        if (!mb || mb.clientId !== status.clientId || mb.modelId !== status.modelId) throw changed();
        return { ...installed(mb), revision: status.revision, thinkingLevel: mb.thinkingLevel };
      }
      const model = status.mode === "local-managed" ? undefined : await this.ambient.requireDirect(status.providerId!, status.modelId!);
      return { provider: model?.provider ?? "local-managed", id: status.modelId!, endpoint: model?.baseUrl ?? "本机", revision: status.revision };
    };
    const orchestrator = await sorter();
    const bindingKey = canonicalFingerprint([kulo, evolver, orchestrator]);
    const destinations = [...new Set([kulo, evolver, orchestrator].map(m => {
      if (m.provider.startsWith("acp:")) return m.endpoint;
      try { return m.provider + " → " + new URL(m.endpoint).origin; } catch { return m.provider; }
    }))].join("，");
    const models: EvolverModels = { kulo: version(kulo.provider, kulo.id), evolver: version(evolver.provider, evolver.id),
      orchestrator: version(orchestrator.provider, orchestrator.id), bindingKey, destinations };
    return { models, kulo: primary, evolver: reviewer };
  }

  resolveModels = async () => (await this.#bindings()).models;
  getOrchestratorVersion = async () => {
    const s = await this.ambient.status();
    return s.running && s.modelId ? version(s.providerId ?? "local-managed", s.modelId) : undefined;
  };

  complete = async (q: EvolverCompletionRequest) => {
    const check = async () => {
      q.signal.throwIfAborted();
      const b = await this.#bindings();
      if (!q.bindingKey || q.bindingKey !== b.models.bindingKey || q.model !== b.models[q.role]) throw changed();
      return b;
    };
    const bindings = await check();
    let tokens: number | undefined, costUSD: number | undefined, model: string | undefined;
    const input = {
      diagnosticPurpose: "evolver", systemPrompt: q.systemPrompt, userContent: q.userContent, signal: q.signal, maxTokens: q.maxTokens,
      beforeSend: async () => { await check(); },
      onModelResolved: (id: string) => { if (id !== q.model) throw changed(); model = id; },
      onUsage: (total?: number, cost?: number) => { tokens = total; costUSD = cost; },
    };
    let text: string;
    if (q.role === "orchestrator") text = await this.ambient.completeZeroToolJson(input);
    else {
      const { target, thinkingLevel, brain } = bindings[q.role];
      text = brain ? await this.ambient.completeInstalled(brain, target.key!, input)
        : await this.ambient.completeBoundText(target.provider, target.id, { ...input, thinkingLevel });
    }
    await check();
    if (!model) throw changed();
    return compact({ model, text, tokens, costUSD });
  };
}
