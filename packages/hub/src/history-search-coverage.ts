// State is advisory. A caller must assemble authorized candidates afresh on
// every page, including when replaying an earlier ordering.
type Hit = { eid: number };
type Search = { topics: readonly string[]; complete: Set<number>; order: readonly number[] };

export class HistorySearchCoverage {
  // Keys are digests of the trusted input entries, scope and access versions.
  // No user text or references are retained here.
  readonly #turns = new Map<string, Map<string, Search>>();

  clear() { this.#turns.clear(); }

  begin(scope: string, query: string, topics: readonly string[], continuation = false) {
    const turn = this.#turns.get(scope);
    const order = turn?.get(query)?.order;
    // A page may add to a known query in this turn. Resuming a cursor
    // from another turn must never seed a new ranking or coverage entry.
    if (continuation && !order) return;
    const covered = new Set<number>();
    // One request can contain unrelated questions. Only a shared concept
    // makes the previously displayed quotes eligible for deferral.
    if (turn && !order) for (const previous of turn.values()) {
      if (!previous.topics.some(t => topics.includes(t))) continue;
      for (const eid of previous.complete) covered.add(eid);
    }
    return {
      order, covered: covered.size ? covered : undefined,
      commit: (complete: number[], prefix?: readonly number[]) => {
        const state = this.#turns.get(scope) ?? new Map<string, Search>();
        // An empty order pins the unmodified ranking for identical retries.
        const entry = state.get(query) ?? { topics, complete: new Set<number>(), order: prefix ?? [] };
        for (const eid of complete) entry.complete.add(eid);
        state.set(query, entry);
        if (state.size > 32) state.delete(state.keys().next().value!);
        this.#turns.set(scope, state);
        if (this.#turns.size > 32) this.#turns.delete(this.#turns.keys().next().value!);
      },
    };
  }
}

// Preserve the strongest result for verification. Only move a hit when its
// full text was already presented and an unseen candidate is available.
export function promoteUnseen<T extends Hit>(hits: T[], at: number, covered: ReadonlySet<number>) {
  if (!at || !covered.has(hits[at]!.eid)) return false;
  const next = hits.findIndex((h, i) => i > at && !covered.has(h.eid));
  if (next < 0) return false;
  hits.splice(at, 0, hits.splice(next, 1)[0]!);
  return true;
}

export function restoreSearchOrder<T extends Hit>(hits: T[], prefix: readonly number[]) {
  const byId = new Map(hits.slice(0, prefix.length).map(h => [h.eid, h]));
  if (!prefix.every(id => byId.has(id))) return false;
  hits.splice(0, prefix.length, ...prefix.map(id => byId.get(id)!));
  return true;
}
