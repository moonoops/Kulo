import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import { AssistantDoc, ensureAssistantState, type AssistantBackgroundModelPersisted as Config, type AssistantDurableState } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { bindingVersion, type EvolverCompletionRequest, type EvolverModels, type SorterVersion } from "./evolver-state.js";
import { installedGrantKey } from "./installed-model.js";
import { KULO_GATEWAY_PROVIDER_ID } from "./provider-connections.js";
import { KuloSettingsDoc, type KuloDurableSettings } from "./settings.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { authorizedBackground, backgroundKey, changed, pinDestination, safeBackground, stampSelection, subconsciousChoice } from "./subconscious-model.js";
export { safeBackground } from "./subconscious-model.js";
import { memberAssistant } from "./topic-assistant.js";
import { memberGrantKey } from "./workspace-binding.js";
import { assertWorkspaceAgentEnabled, type SystemSpecialist } from "./workspace-system-agents.js";

type Settings = Pick<KuloDurableSettings, "model" | "externalClients">;
type State = Readonly<KuloDurableState>;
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

export function legacyAssistantForOrchestrator(c?: Config): P.TopicAssistant | undefined {
  if (c?.mode !== "kulo-provider" || !c.providerId || !c.modelId || c.providerId.startsWith("acp:")) return;
  return { defaultProvider: c.providerId, defaultModel: c.modelId, thinkingLevel: "off" };
}

export async function migrateBackground(tx: Pick<Tx, "doc">, settings: Settings, unverified: boolean) {
  const doc = await tx.doc(AssistantDoc);
  ensureAssistantState(doc);
  const c = doc.backgroundModel;
  if (unverified && c.mode !== "off") {
    doc.backgroundModel = compact({ mode: "off" as const, revision: c.revision + 1, editorBound: c.editorBound, selectionStamp: c.selectionStamp });
    doc.revision++;
  }
  return legacyAssistantForOrchestrator(c);
}

export async function storeBackground(tx: Tx, next: Config, pin: (assistant: P.TopicAssistant) => Promise<void>) {
  const doc = await tx.doc(AssistantDoc);
  ensureAssistantState(doc);
  if (doc.backgroundModel.revision + 1 !== next.revision) throw changed();
  const cfg = await tx.doc(KuloSettingsDoc), st = await tx.doc(KuloStateDoc);
  const selected = legacyAssistantForOrchestrator(next);
  if (selected) {
    const current = subconsciousChoice(st, cfg);
    // A provider chosen in the old, independent editor is always a pin.
    if (current && current.defaultProvider === selected.defaultProvider && current.defaultModel === selected.defaultModel) {
      selected.thinkingLevel = current.thinkingLevel;
    }
    await pin(selected);
  }
  const bound = doc.backgroundModel.editorBound;
  doc.backgroundModel = stampSelection(st, cfg, pinDestination(cfg, compact({ ...next, editorBound: bound })));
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
  const state = await tx.doc(KuloStateDoc);
  const choice = subconsciousChoice(state, settings);
  if (allow && !next.assistant && choice?.mainBrain) throw changed();
  const mb = choice?.mainBrain;
  if (allow === undefined && prev.mode === "kulo-provider" && choice && prev.bindingKey &&
    prev.bindingKey === backgroundKey(settings, mb?.provider ?? choice.defaultProvider, mb?.modelId ?? choice.defaultModel, mb?.clientId)) {
    stampSelection(state, settings, prev);
    doc.revision++;
    return;
  }
  if (allow && !choice?.defaultModel && mb?.provider !== "acp:pi") throw absent();
  const revision = prev.revision + 1;
  doc.backgroundModel = allow ? pinDestination(settings, {
    mode: "kulo-provider", providerId: mb?.provider ?? choice!.defaultProvider!, modelId: mb?.modelId ?? choice!.defaultModel,
    clientId: mb?.clientId, revision,
  }) : compact({ mode: "off" as const, revision, consent: allow === false ? "declined" as const : undefined,
    engine: prev.engine, modelId: prev.engine ? prev.modelId : undefined });
  if (prev.editorBound) doc.backgroundModel.editorBound = true;
  stampSelection(state, settings, doc.backgroundModel);
  doc.revision++;
}

export function backgroundOffer(st: State, settings: Settings, c: Config) {
  const choice = subconsciousChoice(st, settings);
  if (!choice?.defaultModel || c.mode !== "off" || c.consent || c.engine) return;
  const provider = choice.defaultProvider!, model = choice.defaultModel;
  const key = backgroundKey(settings, provider, model);
  if (!key) return;
  return { provider, model, key, revision: c.revision };
}

export function matchesBackgroundOffer(current: ReturnType<typeof backgroundOffer>, offer: NonNullable<typeof current>) {
  return current?.revision === offer.revision && current.key === offer.key &&
    current.provider === offer.provider && current.model === offer.model;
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
    (id === "orchestrator" ? subconsciousChoice(state, settings) : agentSelection(state, settings, id))?.defaultProvider === provider);
  if (bound || (affected && doc.backgroundModel.mode === "off")) {
    doc.backgroundModel = bound ? compact({ revision: doc.backgroundModel.revision + 1, mode: "off" as const, editorBound: doc.backgroundModel.editorBound, selectionStamp: doc.backgroundModel.selectionStamp })
      : { ...doc.backgroundModel, revision: doc.backgroundModel.revision + 1 };
  }
  doc.revision++;
  return { bound, affected: affected || bound };
}

export async function chooseBackground(tx: Tx, offer: NonNullable<ReturnType<typeof backgroundOffer>>, allow: boolean) {
  const st = await tx.doc(KuloStateDoc), settings = await tx.doc(KuloSettingsDoc), doc = await tx.doc(AssistantDoc);
  const current = backgroundOffer(st, settings, safeBackground(settings, doc.backgroundModel));
  const agent = st.workspaceAgents?.orchestrator;
  if (!agent || !matchesBackgroundOffer(current, offer)) throw changed();
  if (allow) await updateBackground(tx, "orchestrator", agent, agent, true);
  else await updateBackground(tx, "orchestrator", agent, agent, false);
}

export class SpecialistModels {
  constructor(private readonly harness: Harness, private readonly ambient: AmbientModelService) {}

  async #configuration() {
    const [state, settings, status, doc] = await Promise.all([this.harness.snapshot(KuloStateDoc, BG),
      this.harness.snapshot(KuloSettingsDoc, BG), this.ambient.status(), this.harness.snapshot(AssistantDoc, BG)]);
    if (!state || !settings || !doc) throw absent();
    if (!status.running || !status.modelId) {
      throw new KuloHttpError(409, "orchestrator_inactive", "请先在 Kulo 设置中确认潜意识模型。");
    }
    const live = authorizedBackground(state, settings, doc.backgroundModel);
    if (live.mode !== status.mode || live.revision !== status.revision || live.modelId !== status.modelId ||
      live.providerId !== status.providerId || live.clientId !== status.clientId) throw changed();
    return { state, settings, status, doc };
  }

  #installed(settings: Settings, mb: P.MainBrainConfig) {
    const { destination, key } = this.ambient.requireInstalled(mb);
    if (!key || key !== installedGrantKey(settings.externalClients, mb)) throw changed();
    return { provider: mb.provider, id: mb.modelId, key, endpoint: destination };
  }

  // An approved sorter keeps running independently of the reviewers. Preserve
  // the original three-role shape solely to verify older, complete receipts.
  async #sorter({ state, settings, status, doc }: {
    state: State; settings: Settings; status: P.AssistantBackgroundModelStatus; doc: Readonly<AssistantDurableState>;
  }) {
    if (status.providerId === "acp:pi") {
      const mb = subconsciousChoice(state, settings)?.mainBrain;
      if (!mb || mb.provider !== "acp:pi" || mb.clientId !== status.clientId || mb.modelId !== status.modelId) throw changed();
      const target = { ...this.#installed(settings, mb), revision: status.revision, thinkingLevel: mb.thinkingLevel };
      // The visible device name can change without changing its grant.
      return { target, sorterBindingKey: canonicalFingerprint([target.key, target.revision, target.thinkingLevel]) };
    }
    const model = status.mode === "local-managed" ? undefined : await this.ambient.requireDirect(status.providerId!, status.modelId!);
    const selected = model && subconsciousChoice(state, settings);
    if (model && (selected?.defaultProvider !== model.provider || selected.defaultModel !== model.id ||
      status.providerId !== model.provider || status.modelId !== model.id)) throw changed();
    // Legacy direct receipts carry the thinking level in run.binding, not in
    // this target. New receipts bind it to the sorter itself.
    const target = { provider: model?.provider ?? "local-managed", id: status.modelId!, endpoint: model?.baseUrl ?? "本机",
      revision: status.revision };
    const grant = model && memberGrantKey(selected!, settings.externalClients, settings.model);
    if (model && !grant) throw changed();
    const epoch = model && (doc.providerEpochs?.[canonicalFingerprint(model.provider)] ?? 0);
    return { target, sorterBindingKey: canonicalFingerprint([target, selected?.thinkingLevel, status.engine, grant, epoch, model?.api, model?.reasoning]) };
  }

  async #bindings(pinnedTrial = false) {
    const config = await this.#configuration(), { state, settings, doc } = config;
    const resolve = async (role: "kulo" | "evolver") => {
      const a = agentSelection(state, settings, role);
      const mb = a?.mainBrain;
      if (mb && (mb.provider === "acp:pi" || (role === "kulo" && mb.provider === "acp:antigravity"))) {
        return { brain: mb, thinkingLevel: mb.thinkingLevel,
          target: { ...this.#installed(settings, mb), revision: state.workspaceAgents?.[role]?.bindingRevision } };
      }
      if (!a || a.mainBrain || !a.defaultModel) throw absent();
      const m = await this.ambient.requireDirect(a.defaultProvider!, a.defaultModel);
      return { thinkingLevel: a.thinkingLevel, target: { provider: m.provider, id: m.id, key: memberGrantKey(a, settings.externalClients, settings.model),
        endpoint: m.baseUrl, revision: state.workspaceAgents?.[role]?.bindingRevision,
        epoch: doc?.providerEpochs?.[canonicalFingerprint(m.provider)] ?? 0 } };
    };
    const [primary, reviewer] = await Promise.all([resolve("kulo"), pinnedTrial ? undefined : resolve("evolver")]);
    const kulo = primary.target, evolver = reviewer?.target;
    const { target: orchestrator, sorterBindingKey } = await this.#sorter(config);
    const legacyBindingKey = canonicalFingerprint([kulo, evolver ?? null, orchestrator]);
    const bindingKey = canonicalFingerprint([legacyBindingKey, sorterBindingKey]);
    const destinations = [...new Set([kulo, ...(evolver ? [evolver] : []), orchestrator].map(m => {
      if (m.provider.startsWith("acp:")) return m.endpoint;
      try { return m.provider + " → " + new URL(m.endpoint).origin; } catch { return m.provider; }
    }))].join("，");
    const models: EvolverModels = { kulo: version(kulo.provider, kulo.id), ...(evolver && { evolver: version(evolver.provider, evolver.id) }),
      orchestrator: version(orchestrator.provider, orchestrator.id), bindingKey, sorterBindingKey, destinations };
    return { models, kulo: primary, evolver: reviewer, legacyBindingKey, legacyBinding: bindingVersion(state) };
  }

  resolveModels = async (pinnedTrial = false) => (await this.#bindings(pinnedTrial)).models;
  getOrchestratorVersion = async (legacy = false): Promise<SorterVersion | undefined> => {
    try {
      if (legacy) {
        const { models: { sorterBindingKey, ...models }, legacyBindingKey, legacyBinding } = await this.#bindings();
        return { model: models.orchestrator, sorterBindingKey, legacy: { ...models, bindingKey: legacyBindingKey }, legacyBinding };
      }
      const { target, sorterBindingKey } = await this.#sorter(await this.#configuration());
      return { model: version(target.provider, target.id), sorterBindingKey };
    } catch (cause) {
      if (cause instanceof KuloHttpError && [403, 409].includes(cause.status)) return;
      throw cause;
    }
  };

  complete = async (q: EvolverCompletionRequest) => {
    const check = async () => {
      q.signal.throwIfAborted();
      const b = await this.#bindings(q.pinnedTrial);
      if (!q.bindingKey || q.bindingKey !== b.models.bindingKey || q.model !== b.models[q.role]) throw changed();
      return b;
    };
    const bindings = await check();
    let tokens: number | undefined, costUSD: number | undefined, model: string | undefined;
    const input = {
      diagnosticPurpose: "evolver", systemPrompt: q.systemPrompt, userContent: q.userContent, signal: q.signal, maxTokens: q.maxTokens,
      beforeSend: async () => { await q.beforeSend?.(); await check(); },
      onModelResolved: (id: string) => { if (id !== q.model) throw changed(); model = id; },
      onUsage: (total?: number, cost?: number) => { tokens = total; costUSD = cost; },
    };
    let text: string;
    if (q.role === "orchestrator") text = await this.ambient.completeZeroToolJson(input);
    else {
      const destination = bindings[q.role];
      if (!destination) throw changed();
      const { target, thinkingLevel, brain } = destination;
      text = brain ? await this.ambient.completeInstalled(brain, target.key!, input)
        : await this.ambient.completeBoundText(target.provider, target.id, { ...input, thinkingLevel });
    }
    await check();
    if (!model) throw changed();
    return compact({ model, text, tokens, costUSD });
  };
}
