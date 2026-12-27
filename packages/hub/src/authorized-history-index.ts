import path from "node:path";
import type * as P from "@kulo/protocol";
import { SqliteDb } from "./core/sqlite-db.js";
import { denied, signature, type AuthorizedText, type HistorySourceAccess } from "./authorized-history-access.js";
import { blobToFloat32, dotProduct, float32ToBlob, l2Normalize, tokenizeForMemoryFts } from "./memory-text-tokens.js";
import type { HistoryQuery } from "./history-relevance.js";
import { normalizeHistory, rankHistory, type rareHistoryTerms, type HistoryFragment } from "./history-ranking.js";
import {
  RAWRAG_WINDOW_MAX_CHARS, chunkDialogueTurnsForRawRag, withinRawRagWindowGap,
  type RawRagDialogueTurn,
} from "./rawrag-chunker.js";
import { diversifyByGroup, filterAdaptiveVectorHits } from "./rawrag-ranking.js";
export { normalizeHistory };
export { chunkDialogueTurnsForRawRag, chunkForRawRag } from "./rawrag-chunker.js";

const schema = `
CREATE TABLE IF NOT EXISTS positions(
  cid INTEGER PRIMARY KEY, version TEXT NOT NULL, last INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fragments(
  id INTEGER PRIMARY KEY, cid INTEGER NOT NULL REFERENCES positions(cid) ON DELETE CASCADE,
  eid INTEGER NOT NULL, project TEXT, role TEXT NOT NULL, created INTEGER NOT NULL,
  first_id INTEGER NOT NULL, last_id INTEGER NOT NULL, digest TEXT NOT NULL,
  offset INTEGER NOT NULL, normalized TEXT NOT NULL, UNIQUE(cid,eid,offset)
);
CREATE INDEX IF NOT EXISTS idx_recent_messages ON fragments(cid,created DESC,eid DESC) WHERE offset=0;
CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(normalized, content='fragments', content_rowid='id', tokenize='trigram');
INSERT INTO words(words,rank) VALUES('secure-delete',1);
-- Contentless deletes only leave tombstones, even in FTS secure-delete mode.
CREATE VIRTUAL TABLE IF NOT EXISTS lexemes USING fts5(terms,detail=none,tokenize="unicode61 tokenchars '_'");
INSERT INTO lexemes(lexemes,rank) VALUES('secure-delete',1);
CREATE TRIGGER IF NOT EXISTS remove_lexemes AFTER DELETE ON fragments BEGIN
  DELETE FROM lexemes WHERE rowid=old.id;
END;
CREATE TRIGGER IF NOT EXISTS ins AFTER INSERT ON fragments BEGIN
  INSERT INTO words(rowid,normalized) VALUES(new.id,new.normalized);
END;
CREATE TRIGGER IF NOT EXISTS del AFTER DELETE ON fragments BEGIN
  INSERT INTO words(words,rowid,normalized) VALUES('delete',old.id,old.normalized);
END;
CREATE TABLE IF NOT EXISTS links(
  ref TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(20)))), cid INTEGER NOT NULL REFERENCES positions(cid) ON DELETE CASCADE,
  eid INTEGER NOT NULL, caller INTEGER NOT NULL, scope TEXT NOT NULL, policy TEXT NOT NULL, offset INTEGER NOT NULL,
  UNIQUE(cid,eid,caller,scope,policy,offset)
);
CREATE TABLE IF NOT EXISTS semantic_chunks(
  id INTEGER PRIMARY KEY, cid INTEGER NOT NULL REFERENCES positions(cid) ON DELETE CASCADE,
  eid INTEGER NOT NULL, project TEXT, role TEXT NOT NULL, created INTEGER NOT NULL,
  first_id INTEGER NOT NULL, last_id INTEGER NOT NULL, digest TEXT NOT NULL,
  offset INTEGER NOT NULL, text TEXT NOT NULL, window_eids TEXT, UNIQUE(cid,eid,offset)
);
CREATE INDEX IF NOT EXISTS idx_semantic_chunks_scope ON semantic_chunks(cid,role,created);
CREATE TABLE IF NOT EXISTS chunk_vectors(
  chunk_id INTEGER PRIMARY KEY REFERENCES semantic_chunks(id) ON DELETE CASCADE,
  model_key TEXT NOT NULL, dim INTEGER NOT NULL, vector BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunk_vectors_model ON chunk_vectors(model_key,chunk_id);
CREATE TEMP TABLE selected(cid INTEGER PRIMARY KEY, version TEXT NOT NULL);
`;

function parseWindowEids(raw: string | null | undefined, fallbackEid: number): number[] {
  if (!raw) return [fallbackEid];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const ids = parsed.filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0);
      if (ids.length) return ids;
    }
  } catch { /* ignore */ }
  return [fallbackEid];
}

export type HistoryPosition = { cid: number; version: string; last: number };
export type HistoryCandidate = { cid: number; eid: number; first_id: number; last_id: number; digest: string; version: string };
export type PendingHistoryChunk = { id: number; cid: number; version: string; text: string; windowEids: number[] };
export type HistoryLink = HistoryCandidate & { caller: number; scope: P.MemoryHistoryScope; offset: number; policy: string };
// Skip other projects' posting lists early. This hint is never an access grant.
const partition = (project?: string | null) => "scope" + signature(project ?? null).slice(0, 16);
const lexemes = (normalized: string, bucket: string) => bucket + " " + tokenizeForMemoryFts(normalized, 1024).join(" ");

/** Disposable FTS cache. Durable permissions and the original messages always win. */
export class AuthorizedHistoryIndex {
  #db: SqliteDb;
  #backfill = 0;

  constructor(dir: string) {
    this.#db = new SqliteDb({
      filePath: path.join(dir, "authorized-history.sqlite"), secureDelete: true,
      onOpen: db => {
        db.exec(schema);
        const cols = db.prepare("PRAGMA table_info(semantic_chunks)").all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === "window_eids")) {
          db.exec("ALTER TABLE semantic_chunks ADD COLUMN window_eids TEXT");
        }
        const ver = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
        if (ver >= 5) {
          this.#backfill = -1;
        } else {
          const hasFragments = Boolean(db.prepare("SELECT 1 FROM fragments LIMIT 1").get());
          if (!hasFragments) {
            db.exec("PRAGMA user_version = 5");
            this.#backfill = -1;
          } else {
            // Rebuild semantic_chunks with multi-turn sliding-window dialogue chunks while preserving fragments and links.
            db.exec("DELETE FROM semantic_chunks");
            this.#backfill = 0;
          }
        }
      },
    });
  }
  get isOpen() { return this.#db.isOpen; }
  close() { this.#db.close(); }
  /** Upgrade old caches in bounded idle pages, retaining previously issued citations. */
  backfill() {
    this.#db.open();
    if (this.#backfill < 0) return false;
    const rows = this.#db.prepare("SELECT id,cid,eid,project,role,created,first_id,last_id,digest,offset,normalized FROM fragments WHERE id>? ORDER BY id LIMIT 128")
      .all(this.#backfill) as Array<{
        id: number; cid: number; eid: number; project: string | null; role: string; created: number;
        first_id: number; last_id: number; digest: string; offset: number; normalized: string;
      }>;
    this.#db.transaction(db => {
      const add = db.prepare("INSERT OR REPLACE INTO lexemes(rowid,terms) VALUES(?,?)");
      const addChunk = db.prepare(`INSERT OR IGNORE INTO semantic_chunks
        (cid,eid,project,role,created,first_id,last_id,digest,offset,text,window_eids) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
      const allFrags = db.prepare("SELECT offset,normalized FROM fragments WHERE cid=? AND eid=? ORDER BY offset ASC");
      const prevFrag = db.prepare("SELECT eid,role,created,normalized,last_id FROM fragments WHERE cid=? AND eid<? AND offset=0 ORDER BY eid DESC LIMIT 1");
      const existingAnchor = db.prepare("SELECT 1 FROM semantic_chunks WHERE cid=? AND eid=? LIMIT 1");
      const reconstruct = (cid: number, eid: number, fallback: string) => {
        const frags = allFrags.all(cid, eid) as Array<{ offset: number; normalized: string }>;
        let full = "";
        for (const f of frags) {
          if (!full) full = f.normalized;
          else {
            const overlap = Math.max(0, full.length - f.offset);
            full += f.normalized.slice(overlap);
          }
        }
        return full || fallback;
      };
      type TurnMeta = {
        cid: number; eid: number; project: string | null; role: "user" | "assistant"; created: number;
        first_id: number; last_id: number; digest: string; text: string;
      };
      const byCid = new Map<number, TurnMeta[]>();
      for (const row of rows) {
        add.run(row.id, lexemes(row.normalized, partition(row.project)));
        if (row.offset !== 0) continue;
        const role: "user" | "assistant" = row.role === "assistant" ? "assistant" : "user";
        const list = byCid.get(row.cid) ?? [];
        list.push({
          cid: row.cid, eid: row.eid, project: row.project, role, created: row.created,
          first_id: row.first_id, last_id: row.last_id, digest: row.digest,
          text: reconstruct(row.cid, row.eid, row.normalized),
        });
        byCid.set(row.cid, list);
      }
      for (const [cid, list] of byCid) {
        list.sort((a, b) => a.eid - b.eid);
        const byEid = new Map(list.map((t) => [t.eid, t]));
        const turns: RawRagDialogueTurn[] = [];
        const usedAnchors = new Set<number>();
        const emitOnly = new Set(list.map((t) => t.eid));
        const prior = prevFrag.get(cid, list[0]!.eid) as { eid: number; role: string; created: number; normalized: string; last_id: number } | undefined;
        if (prior && prior.last_id + 1 >= list[0]!.first_id && withinRawRagWindowGap(prior.created, list[0]!.created)) {
          const priorText = reconstruct(cid, prior.eid, prior.normalized);
          if (priorText.length <= RAWRAG_WINDOW_MAX_CHARS) {
            turns.push({ eid: prior.eid, role: prior.role === "assistant" ? "assistant" : "user", createdAt: prior.created, text: priorText });
            if (existingAnchor.get(cid, prior.eid)) usedAnchors.add(prior.eid);
          }
        }
        // Older caches have no turn-boundary markers. Do not infer that two
        // fragments were adjacent if an intervening entry could be private.
        for (const [i, t] of list.entries()) turns.push({
          eid: t.eid, role: t.role, createdAt: t.created, text: t.text,
          breakBefore: i > 0 && list[i - 1]!.last_id + 1 < t.first_id,
        });
        for (const ch of chunkDialogueTurnsForRawRag(turns, { usedAnchorEids: usedAnchors, emitOnlyEids: emitOnly })) {
          const meta = byEid.get(ch.anchorEid);
          if (!meta) continue;
          addChunk.run(
            cid, meta.eid, meta.project, meta.role, meta.created, meta.first_id, meta.last_id,
            meta.digest, ch.offset, ch.text, JSON.stringify(ch.windowEids),
          );
        }
      }
      if (rows.length < 128) db.exec("PRAGMA user_version = 5");
    });
    this.#backfill = rows.length < 128 ? -1 : rows.at(-1)!.id;
    return this.#backfill >= 0;
  }
  positions() {
    return new Map((this.#db.prepare("SELECT * FROM positions").all() as HistoryPosition[]).map(p => [p.cid, p]));
  }
  reconcile(sources: readonly HistorySourceAccess[], forceCheckpoint = false) {
    const versions = new Map(sources.map(s => [s.cid, s.version]));
    const stale = [...this.positions().values()].filter(p => versions.get(p.cid) !== p.version);
    if (!stale.length && !forceCheckpoint) return;
    if (stale.length) this.#db.transaction(db => {
      const drop = db.prepare("DELETE FROM positions WHERE cid=?");
      const links = db.prepare("DELETE FROM links WHERE caller=?");
      for (const p of stale) { links.run(p.cid); drop.run(p.cid); }
    });
    // FTS secure-delete purges live terms but unused bytes in an index page
    // can retain a removed term. Repack only on revocation, never on lookup.
    this.#db.exec("VACUUM");
    // Never report completed cleanup while an old WAL still holds removed fragments.
    if (this.#db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) throw new Error("History index busy");
  }
  write(source: HistorySourceAccess, last: number, items: readonly AuthorizedText[], breaks?: ReadonlySet<number>) {
    this.#db.transaction(db => {
      const cid = source.cid;
      db.prepare("DELETE FROM positions WHERE cid=? AND (version<>? OR last>?)").run(cid, source.version, last);
      const previous = items.length ? db.prepare("SELECT last FROM positions WHERE cid=?").get(cid)?.last : undefined;
      db.prepare("INSERT INTO positions VALUES(?,?,?) ON CONFLICT(cid) DO UPDATE SET last=excluded.last")
        .run(cid, source.version, last);
      const add = db.prepare(`INSERT OR IGNORE INTO fragments
        (cid,eid,project,role,created,first_id,last_id,digest,offset,normalized) VALUES(?,?,?,?,?,?,?,?,?,?)`);
      const addChunk = db.prepare(`INSERT OR IGNORE INTO semantic_chunks
        (cid,eid,project,role,created,first_id,last_id,digest,offset,text,window_eids) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
      const index = db.prepare("INSERT INTO lexemes(rowid,terms) VALUES(?,?)");
      const bucket = partition(source.topic.projectId);
      const itemMeta = new Map<number, { item: AuthorizedText; digest: string }>();
      for (const item of items) {
        const digest = signature(item);
        itemMeta.set(item.id, { item, digest });
        // Every valid phrase (<=256 code units) fits in at least one window.
        for (let offset = 0; offset < item.text.length; offset += 768) {
          const end = offset + 1024;
          const text = normalizeHistory(item.text.slice(offset, end));
          const { changes, lastInsertRowid } = add.run(cid, item.id, source.topic.projectId ?? null, item.role, item.createdAt,
            item.start, item.end, digest, offset, text);
          if (changes) index.run(lastInsertRowid, lexemes(text, bucket));
          if (end >= item.text.length) break;
        }
      }
      if (items.length) {
        const turns: RawRagDialogueTurn[] = [];
        const usedAnchors = new Set<number>();
        const emitOnly = new Set(items.map((i) => i.id));
        // A page containing only withheld turns has advanced the cursor beyond
        // the last visible fragment. Preserve that gap when the next page arrives.
        const prior = previous == null ? undefined : db.prepare("SELECT eid,role,created,normalized FROM fragments WHERE cid=? AND eid<? AND offset=0 AND last_id=? ORDER BY eid DESC LIMIT 1")
          .get(cid, items[0]!.id, previous) as { eid: number; role: string; created: number; normalized: string } | undefined;
        if (prior && withinRawRagWindowGap(prior.created, items[0]!.createdAt)) {
          if (prior.normalized.length <= RAWRAG_WINDOW_MAX_CHARS) {
            turns.push({ eid: prior.eid, role: prior.role === "assistant" ? "assistant" : "user", createdAt: prior.created, text: prior.normalized });
            if (db.prepare("SELECT 1 FROM semantic_chunks WHERE cid=? AND eid=? LIMIT 1").get(cid, prior.eid)) {
              usedAnchors.add(prior.eid);
            }
          }
        }
        for (const item of items) turns.push({
          eid: item.id, role: item.role, createdAt: item.createdAt, text: item.text, breakBefore: breaks?.has(item.id),
        });
        for (const ch of chunkDialogueTurnsForRawRag(turns, { usedAnchorEids: usedAnchors, emitOnlyEids: emitOnly })) {
          const entry = itemMeta.get(ch.anchorEid);
          if (!entry) continue;
          addChunk.run(
            cid, entry.item.id, source.topic.projectId ?? null, entry.item.role, entry.item.createdAt,
            entry.item.start, entry.item.end, entry.digest, ch.offset, ch.text, JSON.stringify(ch.windowEids),
          );
        }
      }
    });
  }
  /** Stop on the sixth distinct earlier entry. Count visible entries for
   * frequency, but never return them. Multiple fragments still count once. */
  rare(sources: readonly HistorySourceAccess[], terms: ReturnType<typeof rareHistoryTerms>, target: number,
    excluded: ReadonlySet<number>, expired: () => boolean) {
    if (!sources.length || !terms.length || this.#backfill >= 0 || expired()) return [];
    this.#select(sources);
    const partitions = new Set(sources.map(s => partition(s.topic.projectId)));
    const bucket = partitions.size === 1 ? [...partitions][0] + " AND " : "";
    const lookup = (fts: "words" | "lexemes") => this.#db.prepare(
      "SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,s.version,f.created,f.offset,f.normalized,f.role " +
      "FROM " + fts + " JOIN fragments f ON f.id=" + fts + ".rowid " +
      "JOIN selected s ON s.cid=f.cid JOIN positions p ON p.cid=s.cid AND p.version=s.version " +
      "WHERE " + fts + " MATCH ? AND f.eid<?");
    const lexical = lookup("lexemes"), literal = lookup("words");
    type Hit = HistoryCandidate & { created: number; position: number; votes: number; strong: boolean };
    const hits = new Map<number, Hit>();
    for (const { text, strong } of terms) {
      if (expired()) return [];
      const han = /\p{Script=Han}/u.test(text);
      const compound = /[.:/\\-]/.test(text) || (han && [...text].length >= 3);
      const expression = (compound ? "" : bucket) + '"' + text.replaceAll('"', '""') + '"';
      const matches = new Map<number, Hit>();
      const rows = (compound ? literal : lexical).iterate(expression, target) as Iterable<HistoryFragment>;
      for (const { normalized, offset, ...row } of rows) {
        if (expired()) return [];
        if (matches.has(row.eid)) continue;
        let at = normalized.indexOf(text);
        while (at >= 0 && !han && (/[a-z0-9_]/.test(normalized.charAt(at - 1))
          || /[a-z0-9_]/.test(normalized.charAt(at + text.length)))) at = normalized.indexOf(text, at + 1);
        if (at < 0) continue;
        matches.set(row.eid, { ...row, position: offset + at, votes: 0, strong: false });
        if (matches.size > 5) break;
      }
      if (matches.size > 5) continue;
      for (const [id, row] of matches) {
        if (excluded.has(id)) continue;
        const hit = hits.get(id) ?? row;
        hit.votes++;
        hit.strong ||= strong && matches.size <= 2;
        hits.set(id, hit);
      }
    }
    return [...hits.values()].filter(h => h.strong || h.votes >= 2)
      .sort((a, b) => b.votes - a.votes || b.created - a.created || b.eid - a.eid).slice(0, 8);
  }
  related(sources: readonly HistorySourceAccess[], query: HistoryQuery, limit: number, excluded: ReadonlySet<number>,
    search?: Pick<P.MemoryHistorySearch, "after" | "before" | "role">) {
    if (!sources.length) return [];
    this.#select(sources);
    // Only score messages from currently visible sources. Do not rank by global
    // FTS statistics, which depend on unrelated projects.
    // Fetch a bounded set per concept, then score each fragment against ALL
    // concepts. An older match may have made the cut only via its rarest term.
    const partitions = new Set(sources.map(s => partition(s.topic.projectId)));
    const bucket = partitions.size === 1 ? [...partitions][0] + " AND " : "";
    const filters = [
      search?.role === "assistant" ? " AND f.role='assistant'"
        : search?.role === "user" || (query.userClaim && !query.reply) ? " AND f.role='user'" : "",
      search?.after != null ? " AND f.created>=?" : "",
      search?.before != null ? " AND f.created<?" : "",
    ].join("");
    const bounds = [search?.after, search?.before].filter((value): value is number => value != null);
    // A unique combination of common words may predate every individual
    // posting-list cutoff. Give their intersection one bounded vote under
    // exactly the same scope, version, omission, role and time constraints.
    const expressions = query.expressions.map(expr => "(" + expr + ")");
    if (expressions.length > 1) expressions.push(expressions.join(" AND "));
    const votes = expressions.map(() => `SELECT id FROM (
      SELECT lexemes.rowid AS id FROM lexemes JOIN fragments f ON f.id=lexemes.rowid
      JOIN selected s ON s.cid=f.cid JOIN positions p ON p.cid=s.cid AND p.version=s.version
      WHERE lexemes MATCH ? AND f.eid NOT IN omitted${filters}
      ORDER BY lexemes.rowid DESC LIMIT 128)`).join(" UNION ");
    const rows = this.#db.prepare(`WITH omitted AS (SELECT value FROM json_each(?)), votes AS (${votes})
      SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,s.version,f.created,f.offset,f.normalized,f.role
      FROM votes o JOIN fragments f ON f.id=o.id JOIN selected s ON s.cid=f.cid`)
      .all(JSON.stringify([...excluded]), ...expressions.flatMap(expr => [bucket + expr, ...bounds])) as HistoryFragment[];
    const candidates = rankHistory(rows, query, limit, !!search, !!search?.role);
    // A short correction often omits the subject entirely. Look only at the
    // immediately following user message of this same topic. The reader must
    // authorize each candidate again, even if it came from this lookup.
    const following = this.#db.prepare(`SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,s.version,f.normalized,f.created,f.role,f.offset
      FROM fragments f JOIN selected s ON s.cid=f.cid JOIN positions p ON p.cid=s.cid AND p.version=s.version
      WHERE f.cid=? AND f.eid>? AND f.offset=0 AND f.role='user' ORDER BY f.eid LIMIT 1`);
    const hits: (HistoryCandidate & { position: number; role: "user" | "assistant"; created: number })[] = [];
    const seen = new Set<number>();
    for (const candidate of candidates) {
      const next = search?.role === "assistant" ? undefined : following.get(candidate.cid, candidate.eid) as HistoryFragment | undefined;
      if (next && !seen.has(next.eid) && !excluded.has(next.eid)
        && next.created >= (search?.after ?? 0) && next.created < (search?.before ?? Infinity)
        && /^(?:(?:更正|不对|后来|最终|最后|还是|现在|临时|时间|地点|已经|又)[，,：: ]*){0,3}(?:改[为到在成用]|换[为到成]|取消了|推迟到|调整为|延期到|instead\b|actually\b)/iu.test(next.normalized)) {
        hits.push({ ...next, position: 0 });
        seen.add(next.eid);
      }
      if (!seen.has(candidate.eid)) hits.push(candidate);
      seen.add(candidate.eid);
    }
    return hits.slice(0, limit);
  }
  #select(sources: readonly HistorySourceAccess[]) {
    this.#db.transaction(db => {
      db.exec("DELETE FROM selected");
      const put = db.prepare("INSERT INTO selected VALUES(?,?)");
      for (const source of sources) put.run(source.cid, source.version);
    });
  }
  find(sources: readonly HistorySourceAccess[], terms: string[], input: P.MemoryHistorySearch, offset: number, count: number, readOnly = false) {
    if (!readOnly) this.#select(sources);
    // Match the most specific term first. Other terms may be in remote
    // fragments of the same message, never in a different reply or topic.
    const [primary, ...rest] = [...terms].sort((a, b) => [...b].length - [...a].length);
    const trigram = [...primary!].length >= 3;
    const where: string[] = [];
    const params: (string | number)[] = [];
    const cte = readOnly ? "WITH selected(cid,version) AS (SELECT value->>0,value->>1 FROM json_each(?)) " : "";
    if (readOnly) params.push(JSON.stringify(sources.map(s => [s.cid, s.version])));
    if (trigram) {
      where.push("words MATCH ?");
      params.push('"' + primary!.replaceAll('"', '""') + '"');
    }
    where.push("instr(f.normalized,?)>0");
    params.push(primary!);
    for (const t of rest) {
      where.push("EXISTS (SELECT 1 FROM fragments r WHERE r.cid=f.cid AND r.eid=f.eid AND instr(r.normalized,?)>0)");
      params.push(t);
    }
    if (input.role !== undefined) { where.push("f.role=?"); params.push(input.role); }
    if (input.after !== undefined) { where.push("f.created>=?"); params.push(input.after); }
    if (input.before !== undefined) { where.push("f.created<?"); params.push(input.before); }
    // Preserve the assistant transcript for "what did you say?" but don't
    // let a newer paraphrase push the user's original off the first page.
    return this.#db.prepare(`${cte}SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,s.version,f.role,f.created
      FROM selected s JOIN positions p USING(cid,version) JOIN fragments f ON f.cid=p.cid
      ${trigram ? "JOIN words ON words.rowid=f.id" : ""}
      WHERE ${where.join(" AND ")} GROUP BY f.cid,f.eid
      ORDER BY (f.role='user') DESC, f.created DESC, f.eid DESC, f.cid DESC LIMIT ? OFFSET ?`).all(...params, count, offset) as Array<HistoryCandidate & { role: "user" | "assistant"; created: number }>;
  }
  /** One fragment per message. Never rank, expand neighbors or cross a conversation boundary. */
  recent(source: HistorySourceAccess, beforeEntryId: number, count: number) {
    const last = this.#db.prepare("SELECT last FROM positions WHERE cid=? AND version=?")
      .get(source.cid, source.version)?.last as number | undefined;
    if (last == null) return { hits: [], last };
    const hits = this.#db.prepare(`SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,p.version
      FROM fragments f JOIN positions p ON p.cid=f.cid
      WHERE f.cid=? AND p.version=? AND f.offset=0 AND f.last_id<?
      ORDER BY f.created DESC,f.eid DESC LIMIT ?`)
      .all(source.cid, source.version, beforeEntryId, count) as HistoryCandidate[];
    return { hits, last };
  }
  link(candidate: HistoryCandidate, caller: number, scope: P.MemoryHistoryScope, policy: string, offset: number) {
    const { cid, eid } = candidate;
    const args = [cid, eid, caller, scope, policy, offset] as const;
    this.#db.prepare("INSERT OR IGNORE INTO links(cid,eid,caller,scope,policy,offset) VALUES(?,?,?,?,?,?)").run(...args);
    return this.#db.prepare("SELECT ref FROM links WHERE cid=? AND eid=? AND caller=? AND scope=? AND policy=? AND offset=?")
      .get(...args)!.ref as string;
  }
  resolve(ref: string) {
    const hit = this.#db.prepare(`SELECT l.*,f.digest,f.first_id,f.last_id,p.version FROM links l
      JOIN positions p USING(cid) JOIN fragments f USING(cid,eid) WHERE ref=? LIMIT 1`).get(ref) as HistoryLink | undefined;
    return hit ?? denied();
  }
  pendingChunks(modelKey: string, limit = 24): PendingHistoryChunk[] {
    const rows = this.#db.prepare(`SELECT sc.id, sc.cid, p.version, sc.text, sc.eid, sc.window_eids
      FROM semantic_chunks sc JOIN positions p ON p.cid=sc.cid
      LEFT JOIN chunk_vectors v ON v.chunk_id=sc.id AND v.model_key=?
      WHERE v.chunk_id IS NULL ORDER BY sc.created DESC, sc.id DESC LIMIT ?`)
      .all(modelKey, limit) as Array<{ id: number; cid: number; version: string; text: string; eid: number; window_eids: string | null }>;
    return rows.map(({ eid, window_eids, ...row }) => ({ ...row, windowEids: parseWindowEids(window_eids, eid) }));
  }
  putChunkVectors(modelKey: string, items: ReadonlyArray<{ id: number; cid: number; version: string; vector: Float32Array }>): number {
    if (!items.length) return 0;
    let written = 0;
    this.#db.transaction(db => {
      const check = db.prepare("SELECT version FROM positions WHERE cid=?");
      const put = db.prepare("INSERT OR REPLACE INTO chunk_vectors(chunk_id,model_key,dim,vector) VALUES(?,?,?,?)");
      for (const item of items) {
        const pos = check.get(item.cid) as { version?: string } | undefined;
        if (pos?.version !== item.version) continue;
        const norm = l2Normalize(item.vector);
        if (!norm) continue;
        put.run(item.id, modelKey, norm.length, float32ToBlob(norm));
        written += 1;
      }
    });
    return written;
  }
  pruneStaleChunkVectors(activeModelKey: string): number {
    return Number(this.#db.prepare("DELETE FROM chunk_vectors WHERE model_key<>?").run(activeModelKey).changes ?? 0);
  }
  vectorStats(modelKey?: string): { totalChunks: number; indexedChunks: number } {
    const totalChunks = Number((this.#db.prepare("SELECT COUNT(*) AS cnt FROM semantic_chunks").get() as { cnt?: number } | undefined)?.cnt ?? 0);
    if (!modelKey) return { totalChunks, indexedChunks: 0 };
    const indexedChunks = Number((this.#db.prepare("SELECT COUNT(*) AS cnt FROM chunk_vectors WHERE model_key=?").get(modelKey) as { cnt?: number } | undefined)?.cnt ?? 0);
    return { totalChunks, indexedChunks };
  }
  neighbors(cid: number, eid: number) {
    const prev = this.#db.prepare(`SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,p.version
      FROM fragments f JOIN positions p ON p.cid=f.cid
      WHERE f.cid=? AND f.eid<? AND f.offset=0 ORDER BY f.eid DESC LIMIT 2`).all(cid, eid) as HistoryCandidate[];
    const next = this.#db.prepare(`SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,p.version
      FROM fragments f JOIN positions p ON p.cid=f.cid
      WHERE f.cid=? AND f.eid>? AND f.offset=0 ORDER BY f.eid ASC LIMIT 2`).all(cid, eid) as HistoryCandidate[];
    return { prev, next };
  }
  candidatesByEids(cid: number, eids: readonly number[]): Map<number, HistoryCandidate> {
    const out = new Map<number, HistoryCandidate>();
    const clean = [...new Set(eids.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!clean.length) return out;
    const rows = this.#db.prepare(`SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,p.version
      FROM fragments f JOIN positions p ON p.cid=f.cid
      WHERE f.cid=? AND f.offset=0 AND f.eid IN (SELECT value FROM json_each(?))`)
      .all(cid, JSON.stringify(clean)) as HistoryCandidate[];
    for (const r of rows) out.set(r.eid, r);
    return out;
  }
  previewTexts(items: ReadonlyArray<{ cid: number; eid: number; position?: number }>, singleTurn = false): Map<number, string> {
    const out = new Map<number, string>();
    if (!items.length) return out;
    const stmtFirst = this.#db.prepare("SELECT text FROM semantic_chunks WHERE cid=? AND eid=? ORDER BY offset ASC LIMIT 1");
    const stmtNear = this.#db.prepare(
      "SELECT text FROM semantic_chunks WHERE cid=? AND eid=? ORDER BY CASE WHEN offset <= ? THEN 0 ELSE 1 END, ABS(offset - ?) ASC LIMIT 1",
    );
    const fbFirst = this.#db.prepare("SELECT normalized FROM fragments WHERE cid=? AND eid=? ORDER BY offset ASC LIMIT 1");
    const fbNear = this.#db.prepare(
      "SELECT normalized FROM fragments WHERE cid=? AND eid=? ORDER BY CASE WHEN offset <= ? THEN 0 ELSE 1 END, ABS(offset - ?) ASC LIMIT 1",
    );
    for (const { cid, eid, position } of items) {
      if (out.has(eid)) continue;
      const pos = typeof position === "number" && Number.isFinite(position) && position > 0 ? Math.trunc(position) : 0;
      if (!singleTurn) {
        const row = (pos > 0 ? stmtNear.get(cid, eid, pos, pos) : stmtFirst.get(cid, eid)) as { text?: string } | undefined;
        if (row?.text) { out.set(eid, row.text); continue; }
      }
      const f = (pos > 0 ? fbNear.get(cid, eid, pos, pos) : fbFirst.get(cid, eid)) as { normalized?: string } | undefined;
      if (f?.normalized) out.set(eid, f.normalized);
    }
    return out;
  }
  vectorSearch(
    sources: readonly HistorySourceAccess[],
    queryVector: Float32Array,
    modelKey: string,
    opts: { limit: number; role?: "user" | "assistant" | "all"; after?: number; before?: number; excluded?: ReadonlySet<number>; minCosine?: number; relativeDrop?: number },
  ): Array<HistoryCandidate & { position: number; text: string; score: number; role: "user" | "assistant"; created: number; windowEids: number[] }> {
    const normQ = l2Normalize(queryVector);
    if (!sources.length || !normQ) return [];
    this.#select(sources);
    const filters = [
      opts.role === "user" ? " AND sc.role='user'" : opts.role === "assistant" ? " AND sc.role='assistant'" : "",
      opts.after != null ? " AND sc.created>=?" : "",
      opts.before != null ? " AND sc.created<?" : "",
    ].join("");
    const bounds = [opts.after, opts.before].filter((v): v is number => v != null);
    const rows = this.#db.prepare(`SELECT sc.cid,sc.eid,sc.first_id,sc.last_id,sc.digest,s.version,sc.offset,sc.text,sc.role,sc.created,sc.window_eids,v.vector
      FROM semantic_chunks sc
      JOIN selected s ON s.cid=sc.cid
      JOIN positions p ON p.cid=s.cid AND p.version=s.version
      JOIN chunk_vectors v ON v.chunk_id=sc.id
      WHERE v.model_key=?${filters}`)
      .all(modelKey, ...bounds) as Array<HistoryCandidate & { offset: number; text: string; role: "user" | "assistant"; created: number; window_eids: string | null; vector: Uint8Array }>;
    const minCos = opts.minCosine ?? 0.35;
    const byEid = new Map<number, HistoryCandidate & { position: number; text: string; score: number; role: "user" | "assistant"; created: number; windowEids: number[] }>();
    for (const r of rows) {
      if (opts.excluded?.has(r.eid)) continue;
      const vec = blobToFloat32(r.vector);
      if (!vec || vec.length !== normQ.length) continue;
      const score = dotProduct(normQ, vec);
      if (score < minCos) continue;
      const prev = byEid.get(r.eid);
      if (!prev || score > prev.score) {
        const all = parseWindowEids(r.window_eids, r.eid);
        // Keep only the SQL-filtered anchor for a bounded request. No adjacent
        // speaker, excluded question or other date can appear in the reranker.
        const bounded = all.length > 1 && (opts.role && opts.role !== "all" || bounds.length || all.some(id => opts.excluded?.has(id)));
        byEid.set(r.eid, {
          cid: r.cid, eid: r.eid, first_id: r.first_id, last_id: r.last_id, digest: r.digest,
          version: r.version, windowEids: bounded ? [r.eid] : all, position: r.offset, text: bounded ? "" : r.text,
          score, role: r.role, created: r.created,
        });
      }
    }
    const sorted = [...byEid.values()].sort((a, b) =>
      (Math.abs(b.score - a.score) > 1e-6 ? b.score - a.score : 0)
      || (opts.role !== "user" ? Number(b.role === "user") - Number(a.role === "user") : 0)
      || b.created - a.created
      || b.eid - a.eid,
    );
    const filtered = filterAdaptiveVectorHits(sorted, {
      minCosine: minCos,
      topK: sources.length >= 2 ? sorted.length : opts.limit,
      relativeDrop: opts.relativeDrop,
    });
    if (sources.length >= 2) {
      const maxPerGroup = sources.length >= 6
        ? Math.max(4, Math.ceil(opts.limit / Math.min(sources.length, 16)))
        : Math.max(3, Math.ceil(opts.limit / 4));
      return diversifyByGroup(filtered, (x) => x.cid, { maxPerGroup, limit: opts.limit });
    }
    return filtered;
  }
}
