import { defineDoc, type ConversationId, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { purgePreferences, type PreferenceState } from "./memory-preferences-state.js";
import { KuloStateDoc } from "./state.js";
import { revokeWorkspaceSources } from "./workspace-memory-state.js";
import type {
  BuiltinMemoryCategory, BuiltinMemoryDurability, BuiltinMemoryEvidenceLevel,
  BuiltinMemoryScopeKind, BuiltinMemorySource, BuiltinMemoryStatus, MemoryBank, RawRagConfig,
} from "@kulo/protocol";

export interface BuiltinMemoryRetainInput {
  callerRole: "router" | "worker"; bank: MemoryBank; scopeKind: BuiltinMemoryScopeKind;
  projectId?: string; topicId?: string; conversationId?: number; ticketId?: string;
  ownerAgentId?: string; sourceBinding?: string; expiresAt?: number | null;
  source: Exclude<BuiltinMemorySource, "sleep">; sourceId: string; sourceEntryId?: number;
  evidenceLevel: BuiltinMemoryEvidenceLevel; category: BuiltinMemoryCategory;
  status?: BuiltinMemoryStatus; supersedesId?: string; durability?: BuiltinMemoryDurability;
  importance?: number; content: string; embedding?: Float32Array; embeddingModel?: string;
  expectedAppliedClearEpoch?: number; now?: number;
}

export interface BuiltinMemoryFloorCursor { cutoffEntryId: number; cutoffCharOffset?: number }
export type BuiltinMemoryDeliveryItem =
  Omit<BuiltinMemoryRetainInput, "callerRole" | "status" | "embedding" | "embeddingModel" | "expectedAppliedClearEpoch" | "now"> & {
    status?: "active" | "resolved"; clearEpoch: number; engineEpoch: number; createdAt: number; relayKey?: string;
  };
export interface BuiltinMemoryPendingPurge {
  id: string; kind: "topic" | "project"; targetId: string; conversationIds?: number[]; createdAt: number; revokedIds?: string[];
}
export interface HistoryGrant {
  /** Intervals are (from, through]. The upgrade boundary never advances with indexing. */
  floor: number; through: number; revision: number; selected?: boolean;
  scope?: string | null; revokedAt?: number; gaps?: [number, number][];
}
export interface HistoryConsent {
  revision: number; generation?: number; answered?: boolean; disabled?: boolean; cleanup?: boolean;
  grants: Record<string, HistoryGrant>; pausedAt?: Record<string, number>;
}
/** Only immutable entry references are replicated. Resolve text and permissions at read time. */
export interface SummarySource {
  projectId: string | null; projectScope: string | null; clearEpoch: number; entryIds: number[];
}
/** Content and its revocable grant live in the same encrypted document. Pre-migration rows lack text. */
export interface LiveSummarySource {
  conversationId: number | null; projectId: string | null; projectScope: string | null;
  originScope: string | null; fileId: string; updatedAt: number; text?: string;
}
export interface BuiltinMemoryDocState {
  enabled: boolean; userExplicitlyDisabled?: boolean; initializedWatermarks?: boolean;
  revision: number; clearTargetEpoch: number; engineEpoch: number; clearedAt: number | null;
  lastClearOp?: { operationId: string; targetEpoch: number; clearedAt: number };
  floorCursors: Record<string, BuiltinMemoryFloorCursor>;
  /** Consent boundaries are independent of the ordinary idle-flush cursor. */
  historyFloors?: Record<string, number>;
  historyConsent?: HistoryConsent;
  unverifiedReplica?: string;
  pendingRevokeAll?: boolean;
  autoSummaryFloors?: Record<string, number>;
  summarySources?: Record<string, SummarySource>;
  summaryFiles?: Record<string, LiveSummarySource>;
  summaryRevision?: number;
  /** Removals only. Additive summary and preference updates are content, not revocations. */
  sourceRevocationRevision?: number;
  preferences?: PreferenceState;
  rawRag?: RawRagConfig;
  pendingDeliveries: Record<string, BuiltinMemoryDeliveryItem>;
  pendingPurges: BuiltinMemoryPendingPurge[];
}

/** Settings at prompt creation. Each lookup still verifies the live caller and source grants. */
export function historySearchEnabled(memory?: Readonly<BuiltinMemoryDocState>): boolean {
  const consent = memory?.historyConsent;
  return !!memory?.enabled && !memory.unverifiedReplica && !!consent && !consent.disabled && !consent.pausedAt;
}

export const BuiltinMemoryDoc = defineDoc<BuiltinMemoryDocState & JsonObject>({
  kind: "kulo.builtin-memory", version: 2, scope: "session",
  migrate: (value, version) => {
    if (version !== 1) throw new Error(`Unsupported memory state version ${version}`);
    // A legacy revision may include deletion. Preserve its floor once at upgrade.
    const doc = value as BuiltinMemoryDocState & JsonObject;
    return { ...doc, sourceRevocationRevision: doc.summaryRevision ?? 0 } as BuiltinMemoryDocState & JsonObject;
  },
  initial: () => ({
    enabled: true, revision: 1, clearTargetEpoch: 0, engineEpoch: 1, clearedAt: null,
    floorCursors: {}, pendingDeliveries: {}, pendingPurges: [],
  }) as unknown as BuiltinMemoryDocState & JsonObject,
  checkpointWhen: (_v, _ops, i) => i.deltasSinceBase >= 16,
});

/** A removed source may already have been delivered across conversations. */
export function markSourceRevoked(doc: BuiltinMemoryDocState) {
  doc.sourceRevocationRevision = (doc.sourceRevocationRevision ?? 0) + 1;
}

export function invalidateHistoryConsent(doc: BuiltinMemoryDocState, conversationId: number, head: number) {
  const consent = doc.historyConsent;
  if (!consent) return;
  consent.grants[String(conversationId)] = {
    floor: head, through: head, revision: ++consent.revision, revokedAt: Date.now(),
  };
  consent.cleanup = true;
}

/** Commit the tombstone with the topic, before aborts or best-effort cleanup can fail. */
export async function markMemoryDeletion(tx: Tx, purge: BuiltinMemoryPendingPurge) {
  const doc = await tx.doc(BuiltinMemoryDoc);
  doc.pendingPurges ??= [];
  if (doc.pendingPurges.some(p => p.kind === purge.kind && p.targetId === purge.targetId)) return;
  doc.pendingPurges.push(purge);
  const ids = new Set(purge.conversationIds ?? []);
  purgePreferences(doc, [...ids]);
  if (ids.size) revokeWorkspaceSources(await tx.doc(KuloStateDoc), [...ids]);
  for (const id of ids) {
    const head = Number(await tx.latestEntryId(id as ConversationId) ?? 0);
    invalidateHistoryConsent(doc, id, head);
    doc.historyFloors ??= {};
    doc.historyFloors[String(id)] = head;
    doc.floorCursors[String(id)] = { cutoffEntryId: head };
    delete doc.summarySources?.[String(id)];
  }
  for (const [id, f] of Object.entries(doc.summaryFiles ?? {})) {
    if ((f.conversationId != null && ids.has(f.conversationId)) || (purge.kind === "project" && f.projectId === purge.targetId)) delete doc.summaryFiles![id];
  }
  markSourceRevoked(doc);
  doc.summaryRevision = (doc.summaryRevision ?? 0) + 1;
  for (const [key, item] of Object.entries(doc.pendingDeliveries)) {
    if ((purge.kind === "topic" ? item.topicId : item.projectId) === purge.targetId
      || (item.conversationId != null && ids.has(item.conversationId))) delete doc.pendingDeliveries[key];
  }
}

/** Invalidate in the move transaction, even if the process exits before memory cleanup. */
export async function invalidateMovedSummary(tx: Tx, conversationId: number): Promise<void> {
  const doc = await tx.doc(BuiltinMemoryDoc);
  purgePreferences(doc, [conversationId]);
  revokeWorkspaceSources(await tx.doc(KuloStateDoc), [conversationId]);
  const key = String(conversationId);
  const head = Number(await tx.latestEntryId(conversationId as ConversationId) ?? 0);
  invalidateHistoryConsent(doc, conversationId, head);
  doc.historyFloors ??= {};
  doc.historyFloors[key] = Math.max(doc.historyFloors[key] ?? 0, head);
  // Idle extraction must not republish turns from a former scope.
  if ((doc.floorCursors[key]?.cutoffEntryId ?? 0) < head) doc.floorCursors[key] = { cutoffEntryId: head };
  delete doc.summarySources?.[key];
  for (const [id, file] of Object.entries(doc.summaryFiles ?? {})) {
    if (file.conversationId === conversationId) delete doc.summaryFiles![id];
  }
  markSourceRevoked(doc);
  doc.summaryRevision = (doc.summaryRevision ?? 0) + 1;
}
