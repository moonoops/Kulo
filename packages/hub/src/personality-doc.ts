import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import type { SoulProposal, PersonalitySettings } from "@kulo/protocol";

export interface ForgottenTermEntry { term: string; normalized: string; reason?: string; addedAt: number }
export interface PersonalityState {
  revision: number; settings: PersonalitySettings;
  soulProposal: SoulProposal | null;
  forgottenTerms?: ForgottenTermEntry[];
  /** Unlike explicit global forget requests, deleting a preference only revokes its own scope. */
  forgottenPreferences?: Array<ForgottenTermEntry & { projectId: string | null }>;
}

export function forgottenForScope(state: Readonly<PersonalityState> | undefined, projectId?: string | null, source?: "personal" | "relationship"): ForgottenTermEntry[] {
  const global = state?.forgottenTerms ?? [];
  if (!state?.forgottenPreferences?.length) return global;
  // All projects read the same personal preference docs. A project-owned
  // preference, history excerpt or summary still has its own independent grant.
  return global.concat(state.forgottenPreferences.filter(t =>
    t.projectId === (projectId ?? null) || ((source === "personal" || source === "relationship") && t.projectId === null)));
}

export const defaultPersonalitySettings = (): PersonalitySettings => ({
  recentWorkEnabled: true,
});

export const PersonalityDoc = defineDoc<PersonalityState & JsonObject>({
  kind: "kulo.personality", version: 1, scope: "session", checkpointWhen: (_v, _o, i) => i.deltasSinceBase >= 16,
  initial: () => ({
    revision: 1, settings: defaultPersonalitySettings(),
    soulProposal: null, forgottenTerms: [],
  }) as unknown as PersonalityState & JsonObject,
});
