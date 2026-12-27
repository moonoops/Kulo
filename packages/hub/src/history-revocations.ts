import type { Context } from "@earendil-works/chord/context";
import type { EntryRecord, Harness } from "@earendil-works/pi-durable";
import { findMatchingForgottenTerm, PersonalityDoc } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { echoesForgottenPreference } from "./preference-replay.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc, historySearchEnabled } from "./summary-source-doc.js";

/** Applies even to the legacy current-chat tools and voice context. The owner may
 * still manually open the original transcript through the separate chat APIs. */
export async function historyRevocations(harness: Pick<Harness, "snapshot">, context: Context) {
  const [memory, personality] = await Promise.all([harness.snapshot(BuiltinMemoryDoc, context), harness.snapshot(PersonalityDoc, context)]);
  const state = personality?.forgottenPreferences?.length ? await harness.snapshot(KuloStateDoc, context) : undefined;
  const consent = memory?.historyConsent;
  const revoked = memory?.preferences?.revokedSources ?? {};
  const termsFor = (e: EntryRecord) => {
    const id = state?.conversationToTopic?.[String(e.conversationId)];
    return forgottenForScope(personality, id ? state?.topics?.[id]?.projectId : null);
  };
  return {
    paused: !!memory?.unverifiedReplica,
    memoryEnabled: memory?.enabled !== false && !memory?.unverifiedReplica,
    historySearchEnabled: historySearchEnabled(memory),
    revision: [memory?.unverifiedReplica, memory?.clearTargetEpoch, memory?.engineEpoch, consent?.revision,
      personality?.forgottenTerms?.map(t => t.addedAt), Object.keys(revoked), personality?.forgottenPreferences?.length],
    echo(e: EntryRecord, answer: string, question?: string) {
      return !!personality?.forgottenPreferences?.length && echoesForgottenPreference(question, answer, termsFor(e));
    },
    blocked(e: EntryRecord, text: string) {
      const id = +e.id, key = String(e.conversationId), grant = consent?.grants[key];
      const terms = termsFor(e);
      return !!(memory?.unverifiedReplica || revoked[key + ":" + id] || findMatchingForgottenTerm(text.replace(/\s+/g, " "), terms)
        || (grant && (id <= grant.floor || (grant.revokedAt && !grant.selected && id <= grant.through) || grant.gaps?.some(([from, through]) => id > from && id <= through))));
    },
  };
}
export type RevocationMask = Awaited<ReturnType<typeof historyRevocations>>;
