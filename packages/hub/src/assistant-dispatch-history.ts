import type { SQLInputValue } from "node:sqlite";
import type { SqliteDb } from "./core/sqlite-db.js";
import type { SorterHistoryQuery, SorterOutcome } from "./assistant-ledger.js";

export function sorterRows(db: SqliteDb, opts: SorterHistoryQuery) {
  const filters = ["p.recognized_at >= ?"], params: SQLInputValue[] = [opts.sinceMs ?? 0];
  if (opts.appIds) { filters.push("d.app_id IN (SELECT value FROM json_each(?))"); params.push(JSON.stringify(opts.appIds)); }
  if (opts.digestIds) { filters.push("d.id IN (SELECT value FROM json_each(?))"); params.push(JSON.stringify(opts.digestIds)); }
  if (opts.eventIds) {
    filters.push("EXISTS (SELECT 1 FROM json_each(d.event_ids_json) WHERE value IN (SELECT value FROM json_each(?)))");
    params.push(JSON.stringify(opts.eventIds));
  }
  return db.prepare(`SELECT d.*,p.* FROM assistant_dispatch p JOIN digests d ON d.id=p.digest_id
    WHERE ${filters.join(" AND ")} ORDER BY p.recognized_at DESC,p.rowid DESC LIMIT ?`).all(...params, Math.max(1, Math.min(opts.limit ?? 60, 200)));
}

export type PolicyLookup = { appId: string; activation: string; version: string; model: string; since: number };

// The status tool needs a receipt, not the notifications, rules or recipients.
// Join against live digests so removing the source also removes its evidence.
export function lastPolicyDispatch(db: SqliteDb, lookup: PolicyLookup) {
  const row = db.prepare(`SELECT p.recognized_at, p.outcome,
      json_extract(p.decision_json,'$.rulesOnly') AS rules_only,
      json_extract(p.decision_json,'$.modelVersion') = ? AS model_matches
    FROM assistant_dispatch p JOIN digests d ON d.id=p.digest_id
    WHERE p.recognized_at >= ? AND d.app_id = ?
      AND json_extract(p.decision_json,'$.policyActivation') = ?
      AND json_extract(p.decision_json,'$.policyVersion') = ?
    ORDER BY p.recognized_at DESC, p.rowid DESC LIMIT 1`).get(
      lookup.model, lookup.since, lookup.appId, lookup.activation, lookup.version,
    );
  if (!row) return null;
  return {
    at: Number(row.recognized_at), policyUsed: !row.rules_only,
    modelMatches: row.model_matches === null ? null : row.model_matches === 1,
    outcome: (row.outcome ?? "pending") as SorterOutcome,
  };
}
