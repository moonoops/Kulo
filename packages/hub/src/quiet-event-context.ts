import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { signature } from "./authorized-history-access.js";
import { BackstageBudgetDoc } from "./backstage-review.js";
import { isUneditedIdentityPlaceholder, PROACTIVE_PREFERENCES_FILE, readIdentityContext, SOUL_FILE } from "./identity-files.js";
import { evaluateProactivePreferencesText } from "./identity-proactive-prefs.js";
import { filterForgottenMarkdown, findMatchingForgottenTerm } from "./personality.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { KULO_DEFAULT_SOUL_MD } from "./prompts/identity-templates.js";
import { effectiveQuietHours } from "./quiet-policy.js";
import type { QuietUrgencyInput } from "./quiet-urgency-review.js";
import { computeQuietHoursEndAfter } from "./quiet-window.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloStateDoc } from "./state.js";
import { SubconsciousTendingDoc } from "./subconscious-tending.js";
import { TopicReadsDoc } from "./topic-reads.js";
import { resolveProactivePreferencesTextInTx } from "./work-handoff.js";

type Host = {
  harness: Harness; ledger: { dbPath: string }; getIdentityDir?(): string;
  hubId?(): string; now?(): number; redact(s: string): string;
};

export type QuietEvent = {
  rule: P.EffectiveQuietHours; now: number; key: string; version: number | string;
  source: string; target?: string; recipientId?: string; topicId: string; expiresAt?: number;
  readThrough?: number; facts: string[];
  /** Source-specific authority, re-read on every boundary including final consumption. */
  current(tx: Tx, now: number): Promise<string | undefined>;
};

const clean = (host: Host, text: string) => P.redactSecrets(P.redactSensitiveText(host.redact(text))).trim();

/** Snapshot only the permitted owner context. The model decides whether waiting is reasonable.
 * Revisions and the full source identity stay at the Hub and are never sent to the model. */
export async function prepareQuietEvent(host: Host, event: QuietEvent): Promise<QuietUrgencyInput | undefined> {
  const { rule, now, topicId } = event;
  if (rule.mode !== "smart" || !P.isEffectiveQuietHours(rule) || !P.isQuietAt(rule, now)) return;
  const quietEndsAt = computeQuietHoursEndAfter(rule, now);
  if (!quietEndsAt) return;
  const deadlineAt = Math.min(event.expiresAt ?? quietEndsAt, quietEndsAt);
  if (deadlineAt <= now) return;
  const hubId = host.hubId?.();
  const facts = event.facts.map(s => clean(host, s).slice(0, 512)).filter(Boolean);
  if (!facts.length) return;
  const inspect = async (tx: Tx, at: number) => {
    if (hubId !== host.hubId?.() || at >= deadlineAt) return;
    const doc = await tx.doc(AssistantDoc);
    const live = effectiveQuietHours(doc.quietHours);
    if (live.mode !== "smart" || !P.isQuietAt(live, at) || live.revision !== rule.revision ||
        live.timezone !== rule.timezone || live.start !== rule.start || live.end !== rule.end) return;
    const topic = (await tx.doc(KuloStateDoc)).topics?.[topicId];
    if (!topic || topic.archived || topic.deletedAt != null || topic.draft) return;
    if (event.readThrough) {
      const reads = await tx.doc(TopicReadsDoc);
      if (hubId && reads.hubId === hubId && (reads.topicReadAt[topicId] ?? 0) >= event.readThrough) return;
    }
    const [personality, settings, budget, tending] = await Promise.all([
      tx.doc(PersonalityDoc), tx.doc(KuloSettingsDoc), tx.doc(BackstageBudgetDoc), tx.doc(SubconsciousTendingDoc),
    ]);
    const bg = doc.backgroundModel;
    if (tending.mode !== "active" || bg.mode === "off" || bg.mode === "auto" || bg.consent === "declined") return;
    const source = await event.current(tx, at);
    if (!source) return;
    const terms = forgottenForScope(personality, topic.projectId);
    if (facts.some(f => findMatchingForgottenTerm(f, terms))) return;
    const identity = host.getIdentityDir ? readIdentityContext(host.getIdentityDir()) : [];
    const explicitText = identity.find(i => i.file === PROACTIVE_PREFERENCES_FILE)?.text;
    const prefs = await resolveProactivePreferencesTextInTx(tx, { ledgerDbPath: host.ledger.dbPath,
      explicitText: explicitText && !isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, explicitText) ? explicitText : undefined,
      projectId: topic.projectId ?? null });
    if (!evaluateProactivePreferencesText(prefs.text, {
      track: "unrequested", topicId, topicTitle: topic.title, sourceApp: event.source,
      title: "", summary: facts.join("\n"), nowMs: at, timezone: rule.timezone,
    }).allowed) return;
    const privateRoot = topicId === "root" && !topic.projectId && !topic.collaboration?.members.some(id => id !== "kulo");
    const md = privateRoot ? identity.find(i => i.file === SOUL_FILE)?.text ?? KULO_DEFAULT_SOUL_MD : "";
    const soul = clean(host, filterForgottenMarkdown(md, terms)).slice(0, 4000) || undefined;
    const preferences = clean(host, prefs.text).slice(-4000) || undefined;
    return { soul, preferences, stamp: signature([hubId, source, bg, settings.model, budget.localOnly, budget.directApiGrant,
      budget.subscriptionGrant, topic.conversationId, topic.assistantRevision, topic.projectId, topic.collaboration, prefs, md, terms]) };
  };
  const snapshot = await host.harness.commit(tx => inspect(tx, now), BG);
  if (!snapshot) return;
  return {
    rule, eventId: "quiet-urgent:" + signature([event.key, event.version]), eventVersion: event.version,
    recipientId: event.recipientId ?? "owner", target: event.target ?? "owner-device", source: event.source,
    deadlineAt, quietEndsAt, soul: snapshot.soul, preferences: snapshot.preferences,
    evidence: facts.map(text => ({ kind: "fact", text })),
    isCurrent: async tx => (await inspect(tx, host.now?.() ?? Date.now()))?.stamp === snapshot.stamp,
  };
}
