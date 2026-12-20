import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import type { IdentityProposal, IdentityVersion, PersonalitySettings, RelationshipUpdateStatus } from "@kulo/protocol";

export interface ForgottenTermEntry { term: string; normalized: string; reason?: string; addedAt: number }
export interface PendingRelationshipUpdate {
  id: string; expected: IdentityVersion; content: string; summary: string;
  cursor: number; checkedAt: number; settingsRevision: number;
}
export interface PersonalityState {
  revision: number; settings: PersonalitySettings; relationshipStatus: RelationshipUpdateStatus;
  sourceCursor: number; identityProposal: IdentityProposal | null;
  pendingUpdate: PendingRelationshipUpdate | null; forgottenTerms?: ForgottenTermEntry[];
}

export const defaultPersonalitySettings = (): PersonalitySettings => ({
  relationshipUpdate: { enabled: false, intervalDays: 1 }, recentWorkEnabled: true,
});

export const PersonalityDoc = defineDoc<PersonalityState & JsonObject>({
  kind: "kulo.personality", version: 1, scope: "session", checkpointWhen: (_v, _o, i) => i.deltasSinceBase >= 16,
  initial: () => ({
    revision: 1, settings: defaultPersonalitySettings(),
    relationshipStatus: { lastCheckedAt: null, lastUpdatedAt: null, nextRunAt: null, lastResult: "never" as const },
    sourceCursor: 0, identityProposal: null, pendingUpdate: null, forgottenTerms: [],
  }) as unknown as PersonalityState & JsonObject,
});
