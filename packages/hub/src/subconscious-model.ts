import type { Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { AssistantDoc, ensureAssistantState, type AssistantBackgroundModelPersisted as Config } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { installedGrantKey } from "./installed-model.js";
import { KULO_GATEWAY_PROVIDER_ID } from "./provider-connections.js";
import type { KuloDurableSettings } from "./settings.js";
import type { KuloDurableState } from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { memberAssistant, primaryAssistant } from "./topic-assistant.js";
import { memberGrantKey } from "./workspace-binding.js";
import { checkRevision, invalid } from "./workspace-rules.js";
import { specialistConversation } from "./workspace-system-agents.js";

type State = Readonly<KuloDurableState>;
type Settings = Pick<KuloDurableSettings, "model" | "externalClients">;
export const changed = () => new KuloHttpError(409, "specialist_binding_changed", "模型、账号或授权已变化，请核对后重新确认。");

export function backgroundKey(settings: Settings, providerId?: string, modelId?: string, clientId?: string) {
  if (!providerId || !modelId) return;
  if (providerId === "acp:pi") return installedGrantKey(settings.externalClients, { provider: providerId, modelId, clientId });
  if (clientId || providerId.startsWith("acp:")) return;
  return memberGrantKey({ defaultProvider: providerId, defaultModel: modelId, thinkingLevel: "off" },
    settings.externalClients, settings.model);
}

export function pinDestination(settings: Settings, next: Config): Config {
  const bindingKey = next.mode === "kulo-provider" ? backgroundKey(settings, next.providerId, next.modelId, next.clientId) : undefined;
  if (next.mode === "kulo-provider" && !bindingKey) throw changed();
  return compact({ ...next, bindingKey, consent: next.mode === "off" ? "declined" as const : "granted" as const });
}

export function safeBackground(settings: Settings, persisted?: Config): Config {
  const c = persisted ?? { mode: "off" as const, revision: 1 };
  const key = c.followBindingKey ?? c.bindingKey;
  if (c.followBindingKey !== undefined && (c.bindingKey !== undefined || !c.selectionStamp || !c.editorBound ||
      c.mode !== "kulo-provider" || c.providerId !== "acp:pi")) return { mode: "off", revision: c.revision };
  if (c.mode === "kulo-provider" && (!key || c.consent !== "granted" ||
    key !== backgroundKey(settings, c.providerId, c.modelId, c.clientId))) {
    return { mode: "off", revision: c.revision };
  }
  if (c.followBindingKey) return compact({ ...c, bindingKey: key, followBindingKey: undefined });
  return c;
}

/** The private service conversation still uses memberAssistant. It never follows a Pi implicitly. */
export function subconsciousChoice(st: State, cfg: Settings, selection = st.workspaceAgents?.orchestrator) {
  if (!selection || selection.id !== "orchestrator" || !specialistConversation(st, "orchestrator")) return;
  const a = P.resolveSubconsciousModel(primaryAssistant(st, cfg), selection);
  if (a && !a.mainBrain) a.defaultProvider ||= KULO_GATEWAY_PROVIDER_ID;
  return a;
}

function destination(a?: P.TopicAssistant) {
  const mb = a?.mainBrain;
  return compact({ providerId: mb?.provider ?? a?.defaultProvider, modelId: mb?.modelId ?? a?.defaultModel, clientId: mb?.clientId });
}

function matches(a: P.TopicAssistant | undefined, c: Config) {
  const target = destination(a);
  return !!a && c.providerId === target.providerId && c.modelId === target.modelId && c.clientId === target.clientId;
}

// One non-secret comparison value detects changes from other editors (including the composer).
// Never use this as a grant. Consent is always checked against the live verified destination.
function selectionStamp(st: State, settings: Settings) {
  const agent = st.workspaceAgents?.orchestrator;
  const a = subconsciousChoice(st, settings);
  return canonicalFingerprint([!!agent?.assistant, destination(a), a?.thinkingLevel, agent?.thinkingLevelOverride]);
}

export function authorizedBackground(st: State, settings: Settings, c?: Config): Config {
  const safe = safeBackground(settings, c);
  if (!specialistConversation(st, "orchestrator")) return { mode: "off", revision: safe.revision };
  if (safe.mode === "kulo-provider" && ((c?.followBindingKey && st.workspaceAgents?.orchestrator?.assistant) ||
    !matches(subconsciousChoice(st, settings), safe) ||
    (safe.selectionStamp && safe.selectionStamp !== selectionStamp(st, settings)))) {
    return { mode: "off", revision: safe.revision };
  }
  return safe;
}

export function modelView(st: State, cfg: KuloDurableSettings, c: Config, primaryRevision: number): P.SubconsciousModelView {
  const member = st.workspaceAgents?.orchestrator;
  if (!member) throw changed();
  const managed = !!c.engine || c.mode === "local-managed";
  const live = authorizedBackground(st, cfg, c);
  const consent: P.SubconsciousModelView["consent"] = live.mode !== c.mode ? "stale"
    : c.mode === "local-managed" || c.mode === "kulo-provider" ? "granted"
    : c.consent === "declined" ? "declined" : "pending";
  return clone(compact({ memberRevision: member.revision, primaryRevision, backgroundRevision: c.revision,
    rolesRevision: cfg.revisions.roles, modelRevision: cfg.revisions.model, managed, consent,
    assistant: member.assistant ?? null, thinkingLevelOverride: member.thinkingLevelOverride }));
}

export function displaySelection(st: State, cfg: Settings, c: Config, status: P.AssistantBackgroundModelStatus) {
  if (c.revision !== status.revision) return { ...status, legacyEditable: false };
  if (c.engine || c.mode === "local-managed") return { ...status, selection: "managed" as const, legacyEditable: true };
  const a = subconsciousChoice(st, cfg), fixed = !!st.workspaceAgents?.orchestrator?.assistant;
  const { providerId, modelId } = destination(a);
  return compact({ ...status, selection: fixed ? "fixed" as const : "follow" as const,
    selectedProviderId: providerId, selectedModelId: modelId, thinkingLevel: a?.thinkingLevel,
    legacyEditable: fixed && !!a && !a.mainBrain && !a.defaultProvider?.startsWith("acp:") });
}

function strict(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some(k => !keys.includes(k))) invalid("潜意识模型的设置格式无效。");
}

export function parseSubconsciousInput(raw: unknown, st: State, cfg: KuloDurableSettings, c: Config) {
  const member = st.workspaceAgents?.orchestrator;
  if (!member || !specialistConversation(st, "orchestrator")) throw changed();
  strict(raw, ["assistant", "thinkingLevelOverride", "consent", "memberRevision", "backgroundRevision", "modelRevision", "rolesRevision"]);
  checkRevision(raw.memberRevision, member.revision);
  checkRevision(raw.backgroundRevision, c.revision);
  checkRevision(raw.modelRevision, cfg.revisions.model);
  checkRevision(raw.rolesRevision, cfg.revisions.roles);
  const { assistant, consent, thinkingLevelOverride: level } = raw;
  if (consent !== undefined && consent !== "grant") invalid();
  if (level != null && (typeof level !== "string" || !level.trim() || level.length > 128 || assistant !== null)) invalid();
  if (assistant !== null) {
    strict(assistant, ["defaultModel", "defaultProvider", "mainBrain", "thinkingLevel"]);
    if (typeof assistant.thinkingLevel !== "string" || typeof assistant.defaultModel !== "string"
        || (assistant.defaultProvider !== undefined && typeof assistant.defaultProvider !== "string")) invalid();
    const mb = assistant.mainBrain;
    if (mb !== undefined) {
      strict(mb, ["clientId", "provider", "modelId", "thinkingLevel", "posture", "postureExplicit"]);
      if (mb.provider !== "acp:pi" || !mb.clientId || mb.thinkingLevel !== assistant.thinkingLevel ||
          assistant.defaultModel || assistant.defaultProvider) invalid("请为潜意识模型选择已验证的 Pi 或直连模型。");
    } else if (!assistant.defaultProvider || assistant.defaultProvider.startsWith("acp:") || !assistant.defaultModel) invalid();
  }
  // Check the original binding before either edit can make a stale grant look valid again.
  if (!consent && authorizedBackground(st, cfg, c).mode !== "kulo-provider") throw changed();
  return raw as unknown as P.SubconsciousModelInput;
}

/** Never infer an additional grant from a restore or from an old display label.
 * A legacy follower of an external primary could actually be using a separate, approved API.
 * Only freeze it when its original effective choice AND its installed grant agree. */
export async function initializeSelection(tx: Tx, st: KuloDurableState, cfg: Settings) {
  const member = st.workspaceAgents?.orchestrator;
  const doc = await tx.doc(AssistantDoc);
  ensureAssistantState(doc);
  const c = doc.backgroundModel;
  if (!member || !specialistConversation(st, "orchestrator")) {
    if (c.mode !== "off") {
      doc.backgroundModel = { mode: "off", revision: c.revision + 1, editorBound: true };
      doc.revision++;
    }
    return;
  }
  if (c.selectionStamp) return;
  if (c.mode === "kulo-provider") {
    const scope = st.topics?.[member.topicId]?.collaboration;
    const prior = scope && memberAssistant(st, scope, member.id, cfg);
    const verified = safeBackground(cfg, c).mode === "kulo-provider";
    if (verified && !member.assistant && prior && matches(prior, c) && !matches(subconsciousChoice(st, cfg), c)) {
      member.assistant = clone(prior);
      delete member.thinkingLevelOverride;
      member.revision++;
    }
    if (!verified || !matches(subconsciousChoice(st, cfg), c)) {
      doc.backgroundModel = { mode: "off", revision: c.revision + 1 };
      doc.revision++;
    }
  }
  doc.backgroundModel.selectionStamp = selectionStamp(st, cfg);
}

/** Commit after the final two selections are in the transaction. Losing a destination
 * suspends consent, including Pi -> agy -> Pi. An effort-only edit keeps the grant. */
export async function reconcileSelection(tx: Tx, st: State, cfg: Settings, input?: P.SubconsciousModelInput, modeChanged = false) {
  const doc = await tx.doc(AssistantDoc);
  const c = doc.backgroundModel;
  if (!input && (c.engine || c.mode === "local-managed")) return;
  const stamp = selectionStamp(st, cfg);
  const a = subconsciousChoice(st, cfg);
  const approved = c.mode === "kulo-provider" && matches(a, c) && safeBackground(cfg, c).mode === "kulo-provider";
  const grant = input?.consent === "grant";
  if (input && (!a || (!grant && !approved))) throw changed();
  if (!grant && stamp === c.selectionStamp && (c.mode !== "kulo-provider" || approved)) return;
  // A new sampling effort invalidates experiments and failed-work budgets, but
  // does not change the approved recipient or cancel an already dispatched call.
  if (approved && !grant) {
    if (input) c.editorBound = true;
    // A legacy editor has only the background revision. It must be able to
    // distinguish a new direct pin even if it selects the same destination.
    if (modeChanged) c.revision++;
    stampSelection(st, cfg, c);
    doc.revision++;
    return modeChanged ? "binding" : "selection";
  }
  const revision = c.revision + 1;
  if (grant) {
    doc.backgroundModel = pinDestination(cfg, { mode: "kulo-provider", ...destination(a), selectionStamp: stamp, revision });
  } else {
    doc.backgroundModel = compact({ mode: "off" as const, selectionStamp: stamp, revision,
      consent: c.consent === "declined" ? "declined" as const : undefined });
  }
  if (input || c.editorBound) doc.backgroundModel.editorBound = true;
  stampSelection(st, cfg, doc.backgroundModel);
  doc.revision++;
  return "binding";
}

export function stampSelection(st: State, cfg: Settings, c: Config) {
  c.selectionStamp = selectionStamp(st, cfg);
  // A downgraded Hub must not mistake a Pi follower for a fixed grant.
  // Its reader only understands bindingKey and cannot infer Pi grants.
  if (c.mode === "kulo-provider" && c.providerId === "acp:pi" && c.editorBound) {
    if (!st.workspaceAgents?.orchestrator?.assistant && c.bindingKey) {
      c.followBindingKey = c.bindingKey;
      delete c.bindingKey;
    } else if (st.workspaceAgents?.orchestrator?.assistant && c.followBindingKey) {
      c.bindingKey = c.followBindingKey;
      delete c.followBindingKey;
    }
  }
  return c;
}
