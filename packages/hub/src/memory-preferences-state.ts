import type { BuiltinMemoryDocState } from "./summary-source-doc.js";

export interface PreferenceSource {
  cid: number;
  entry: number;
  at: number;
  grant: string | null;
}
export interface PreferenceVersion {
  text: string;
  updatedAt: number;
  sources: PreferenceSource[];
  edited?: boolean;
}
export interface PreferenceRecord extends PreferenceVersion {
  id: string;
  key: string;
  version: number;
  previous: PreferenceVersion[];
}
export interface PreferenceProposal {
  id: string;
  key: string;
  text: string;
  source: PreferenceSource;
  baseVersion: number;
}
export interface PreferenceState {
  revision: number;
  entries: PreferenceRecord[];
  proposals: PreferenceProposal[];
  dismissed: Record<string, boolean>;
  /** Boolean entries predate scoped forgetting and are part of the global history version. */
  revokedSources?: Record<string, boolean | "scoped">;
  revokedSourceTimes?: Record<string, number>;
  /** Legacy strings are global cleanup receipts. Scoped receipts must survive retries and restart. */
  cleanup?: { ids: string[]; terms: Array<string | { term: string; projectId: string | null }> };
}

/** Run inside the same transaction as deletion/move. Losing a current source never revives an older value. */
export function purgePreferences(doc: BuiltinMemoryDocState, conversationIds?: readonly number[]): string[] {
  const state = doc.preferences;
  if (!state) return [];
  if (!conversationIds) {
    const ids = state.entries.map(e => e.id);
    if (state.cleanup) {
      doc.preferences = { revision: state.revision + 1, entries: [], proposals: [], dismissed: {}, cleanup: state.cleanup };
    } else delete doc.preferences;
    return ids;
  }
  const removed: string[] = [], affected = new Set(conversationIds);
  const keep = (s: PreferenceSource) => !affected.has(s.cid);
  let changed = false;
  const prune = (item: PreferenceVersion) => {
    if (item.sources.some(s => !keep(s))) {
      item.sources = item.sources.filter(keep);
      changed = true;
    }
    return !!item.sources.length;
  };
  state.entries = state.entries.filter(item => {
    item.previous = item.previous.filter(prune);
    if (prune(item)) return true;
    removed.push(item.id);
    return false;
  });
  state.proposals = state.proposals.filter(p => {
    if (keep(p.source)) return true;
    changed = true;
    return false;
  });
  if (changed) {
    state.revision++;
    doc.summaryRevision = (doc.summaryRevision ?? 0) + 1;
  }
  return removed;
}
