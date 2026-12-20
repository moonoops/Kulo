import path from "node:path";
import type * as P from "@kulo/protocol";
import { SqliteDb } from "./core/sqlite-db.js";
import { denied, signature, type AuthorizedText, type HistorySourceAccess } from "./authorized-history-access.js";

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

/** Disposable FTS cache. Durable permissions and the original messages always win. */
export class AuthorizedHistoryIndex {
  #db: SqliteDb;

  constructor(dir: string) {
    this.#db = new SqliteDb({
      filePath: path.join(dir, "authorized-history.sqlite"), secureDelete: true,
      onOpen: db => db.exec(schema),
    });
  }
  close() { this.#db.close(); }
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
      for (const item of items) {
        const digest = signature(item);
        // Every valid phrase (<=256 code units) fits in at least one window.
        for (let offset = 0; offset < item.text.length; offset += 768) {
          const end = offset + 1024;
          add.run(cid, item.id, source.topic.projectId ?? null, item.role, item.createdAt,
            item.start, item.end, digest, offset, normalizeHistory(item.text.slice(offset, end)));
          if (end >= item.text.length) break;
        }
      }
    });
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
    return this.#db.prepare(`SELECT f.cid,f.eid,f.first_id,f.last_id,f.digest,s.version
      FROM selected s JOIN positions p USING(cid,version) JOIN fragments f ON f.cid=p.cid
      ${trigram ? "JOIN words ON words.rowid=f.id" : ""}
      WHERE ${where.join(" AND ")} GROUP BY f.cid,f.eid
      ORDER BY f.created DESC, f.eid DESC, f.cid DESC LIMIT ? OFFSET ?`).all(...params, count, offset) as HistoryCandidate[];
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
