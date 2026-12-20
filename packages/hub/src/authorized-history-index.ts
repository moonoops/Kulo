import path from "node:path";
import type * as P from "@kulo/protocol";
import { SqliteDb } from "./core/sqlite-db.js";
import { denied, signature, type AuthorizedText, type HistorySourceAccess } from "./authorized-history-access.js";
import { tokenizeForMemoryFts } from "./builtin-memory-store.js";
import type { HistoryQuery } from "./history-relevance.js";
import { rankHistory, type HistoryFragment } from "./history-ranking.js";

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
CREATE TEMP TABLE selected(cid INTEGER PRIMARY KEY, version TEXT NOT NULL);
`;

export type HistoryPosition = { cid: number; version: string; last: number };
export type HistoryCandidate = {
  cid: number; eid: number; first_id: number; last_id: number; digest: string; version: string;
};
export type HistoryLink = HistoryCandidate & { caller: number; scope: P.MemoryHistoryScope; offset: number; policy: string };
export const normalizeHistory = (t: string) => t.normalize("NFKC").toLowerCase();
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
        if (db.prepare("PRAGMA user_version").get()?.user_version === 1) this.#backfill = -1;
      },
    });
  }
  close() { this.#db.close(); }
  /** Upgrade old caches in bounded idle pages, retaining previously issued citations. */
  backfill() {
    if (this.#backfill < 0) return false;
    const rows = this.#db.prepare("SELECT id,project,normalized FROM fragments WHERE id>? ORDER BY id LIMIT 128")
      .all(this.#backfill) as { id: number; project: string | null; normalized: string }[];
    this.#db.transaction(db => {
      const add = db.prepare("INSERT OR REPLACE INTO lexemes(rowid,terms) VALUES(?,?)");
      for (const row of rows) add.run(row.id, lexemes(row.normalized, partition(row.project)));
      if (rows.length < 128) db.exec("PRAGMA user_version = 1");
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
  write(source: HistorySourceAccess, last: number, items: readonly AuthorizedText[]) {
    this.#db.transaction(db => {
      const cid = source.cid;
      db.prepare("DELETE FROM positions WHERE cid=? AND (version<>? OR last>?)").run(cid, source.version, last);
      db.prepare("INSERT INTO positions VALUES(?,?,?) ON CONFLICT(cid) DO UPDATE SET last=excluded.last")
        .run(cid, source.version, last);
      const add = db.prepare(`INSERT OR IGNORE INTO fragments
        (cid,eid,project,role,created,first_id,last_id,digest,offset,normalized) VALUES(?,?,?,?,?,?,?,?,?,?)`);
      const index = db.prepare("INSERT INTO lexemes(rowid,terms) VALUES(?,?)");
      const bucket = partition(source.topic.projectId);
      for (const item of items) {
        const digest = signature(item);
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
    });
  }
  related(sources: readonly HistorySourceAccess[], query: HistoryQuery, limit: number, excluded: ReadonlySet<number>,
    search?: Pick<P.MemoryHistorySearch, "after" | "before">) {
    if (!sources.length) return [];
    this.#select(sources);
    // Only score messages from currently visible sources. Do not rank by global
    // FTS statistics, which depend on unrelated projects.
    // Fetch a bounded set per concept, then score each fragment against ALL
    // concepts. An older match may have made the cut only via its rarest term.
    const bucket = partition(sources[0]!.topic.projectId);
    const filters = [
      query.reply ? "" : " AND f.role='user'",
      search?.after != null ? " AND f.created>=?" : "",
      search?.before != null ? " AND f.created<?" : "",
    ].join("");
    const bounds = [search?.after, search?.before].filter((value): value is number => value != null);
    const votes = query.expressions.map(() => `SELECT id FROM (
      SELECT lexemes.rowid AS id FROM lexemes JOIN fragments f ON f.id=lexemes.rowid
      JOIN selected s ON s.cid=f.cid JOIN positions p ON p.cid=s.cid AND p.version=s.version
      WHERE lexemes MATCH ? AND f.eid NOT IN omitted${filters}
      ORDER BY lexemes.rowid DESC LIMIT 128)`).join(" UNION ");
    const rows = this.#db.prepare(`WITH omitted AS (SELECT value FROM json_each(?)), votes AS (${votes})
      SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,s.version,f.created,f.offset,f.normalized,f.role
      FROM votes o JOIN fragments f ON f.id=o.id JOIN selected s ON s.cid=f.cid`)
      .all(JSON.stringify([...excluded]), ...query.expressions.flatMap(expr => [bucket + " AND (" + expr + ")", ...bounds])) as HistoryFragment[];
    const candidates = rankHistory(rows, query, limit, !!search);
    // A short correction often omits the subject entirely. Look only at the
    // immediately following user message of this same topic. The reader must
    // authorize each candidate again, even if it came from this lookup.
    const following = this.#db.prepare(`SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,s.version,f.normalized,f.created,f.role,f.offset
      FROM fragments f JOIN selected s ON s.cid=f.cid JOIN positions p ON p.cid=s.cid AND p.version=s.version
      WHERE f.cid=? AND f.eid>? AND f.offset=0 AND f.role='user' ORDER BY f.eid LIMIT 1`);
    const hits: (HistoryCandidate & { position: number })[] = [];
    const seen = new Set<number>();
    for (const candidate of candidates) {
      const next = following.get(candidate.cid, candidate.eid) as HistoryFragment | undefined;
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
  find(sources: readonly HistorySourceAccess[], terms: string[], input: P.MemoryHistorySearch, offset: number, count: number) {
    this.#select(sources);
    // Match the most specific term first. Other terms may be in remote
    // fragments of the same message, never in a different reply or topic.
    const [primary, ...rest] = [...terms].sort((a, b) => [...b].length - [...a].length);
    const trigram = [...primary!].length >= 3;
    const where: string[] = [];
    const params: (string | number)[] = [];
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
    if (input.after !== undefined) { where.push("f.created>=?"); params.push(input.after); }
    if (input.before !== undefined) { where.push("f.created<?"); params.push(input.before); }
    // Preserve the assistant transcript for "what did you say?" but don't
    // let a newer paraphrase push the user's original off the first page.
    return this.#db.prepare(`SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,s.version
      FROM selected s JOIN positions p USING(cid,version) JOIN fragments f ON f.cid=p.cid
      ${trigram ? "JOIN words ON words.rowid=f.id" : ""}
      WHERE ${where.join(" AND ")} GROUP BY f.cid,f.eid
      ORDER BY (f.role='user') DESC, f.created DESC, f.eid DESC, f.cid DESC LIMIT ? OFFSET ?`).all(...params, count, offset) as HistoryCandidate[];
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
}
