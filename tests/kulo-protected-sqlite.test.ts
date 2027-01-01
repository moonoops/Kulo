import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import { openDurableStorage } from "../packages/hub/src/core/durable-sqlite.js";
import {
  backupDatabase, openDatabase, registerDataKey, verifyDatabase,
} from "../packages/hub/src/core/protected-sqlite.js";
import { SqliteDb } from "../packages/hub/src/core/sqlite-db.js";
import { prepareStateStorage } from "../packages/hub/src/state-storage.js";
import { KULO_STATE_VERSION } from "../packages/hub/src/state.js";
import { AppleHealthStore } from "../packages/hub/src/connectors/apple-health-store.js";
import { AppleHealthImportManager, visitHealthImportRows } from "../packages/hub/src/connectors/apple-health-import.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { BuiltinMemoryStore } from "../packages/hub/src/builtin-memory-store.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const secret = "synthetic-private-data-TEST";
const archive = "backups/kulo-before-state-v4.sqlite";
function fixture() {
  const dir = useTempDir("kulo-protected-db-");
  const key = randomBytes(32);
  const release = registerDataKey(dir, key);
  registerCleanup(release);
  return { dir, key, release, file: (name: string) => path.join(dir, name) };
}
function opaque(file: string) {
  const data = fs.readFileSync(file);
  expect(data.includes(secret)).toBe(false);
  expect(data.subarray(0, 16).equals(Buffer.from("SQLite format 3\0"))).toBe(false);
}

describe("Hub encrypted SQLite storage", () => {
  it("checks a newer document committed only to the legacy WAL without checkpointing it", async () => {
    const { dir, file } = fixture();
    const main = file("kulo.sqlite");
    const child = spawnSync(process.execPath, ["-e", `
      const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
      db.exec("CREATE TABLE documents (id INTEGER, kind TEXT); CREATE TABLE document_revisions (document_id INTEGER, version INTEGER);" +
        "INSERT INTO documents VALUES(1, 'kulo.state'); PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      db.prepare("INSERT INTO document_revisions VALUES(1, ?)").run(Number(process.argv[2]));
      process.exit(0);
    `, main, String(KULO_STATE_VERSION + 1)]);
    expect(child.status).toBe(0);
    const original = fs.readFileSync(main), log = fs.readFileSync(main + "-wal");
    expect(log.length).toBeGreaterThan(32);
    await expect(prepareStateStorage(dir)).rejects.toThrow("newer version");
    expect(fs.readFileSync(main).equals(original)).toBe(true);
    expect(fs.readFileSync(main + "-wal").equals(log)).toBe(true);
    expect(fs.existsSync(file("state-version.json"))).toBe(false);
  });

  it.each(["legacy", "protected"])("checks a newer %s document before migrating any database, even with an old marker", async kind => {
    const { dir, file } = fixture();
    const main = file("kulo.sqlite"), memory = file("memory.sqlite"), marker = file("state-version.json");
    const db = kind === "legacy" ? new DatabaseSync(main) : openDatabase(main);
    try {
      db.exec("CREATE TABLE documents (id INTEGER, kind TEXT); CREATE TABLE document_revisions (document_id INTEGER, version INTEGER);" +
        "INSERT INTO documents VALUES(1, 'kulo.state');");
      db.prepare("INSERT INTO document_revisions VALUES(1, ?)").run(KULO_STATE_VERSION + 1);
    } finally { db.close(); }
    const notes = new DatabaseSync(memory);
    try { notes.exec("CREATE TABLE notes (id INTEGER)"); } finally { notes.close(); }
    fs.writeFileSync(marker, JSON.stringify({ version: KULO_STATE_VERSION, preparedAt: 1 }));
    const snapshot = () => [main, memory, marker].map(name => fs.readFileSync(name));
    const before = snapshot();
    await expect(prepareStateStorage(dir)).rejects.toThrow("newer version");
    expect(snapshot().every((buf, i) => buf.equals(before[i]!))).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(["kulo.sqlite", "memory.sqlite", "state-version.json"]);
  });

  it("encrypts committed WAL frames, preserves transactions, snapshots a live reader and rejects a different key", async () => {
    const { file, key, dir, release } = fixture();
    const src = file("kulo.sqlite");
    const db = new SqliteDb({ filePath: src });
    registerCleanup(() => db.close());
    db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, body TEXT); PRAGMA wal_autocheckpoint=0;");
    db.prepare("INSERT INTO t VALUES(?,?)").run(5, secret);
    expect(() => db.transaction((db) => { db.exec("DELETE FROM t"); throw new Error("undo"); })).toThrow("undo");
    expect(db.db.isTransaction).toBe(false);
    const count = db.prepare("SELECT count(*) AS n FROM t");
    count.setReadBigInts(true);
    expect(count.get()?.n).toBe(1n);
    opaque(src);
    opaque(src + "-wal");
    const dest = file("snapshot.sqlite");
    await backupDatabase(src, dest);
    db.exec("DELETE FROM t");
    opaque(dest);
    expect(() => verifyDatabase(dest, randomBytes(32))).toThrow();
    verifyDatabase(dest, key);
    const reader = openDatabase(dest, { readOnly: true });
    try {
      expect(reader.prepare("SELECT * FROM t").all()).toEqual([{ id: 5, body: secret }]);
      expect(() => reader.exec("DELETE FROM t")).toThrow();
    } finally { reader.close(); }
    await expect(backupDatabase(src, dest)).rejects.toThrow(/empty destination/);
    const raw = fs.readFileSync(dest);
    raw[raw.length - 1] = raw.at(-1)! ^ 1;
    fs.writeFileSync(dest, raw);
    expect(() => verifyDatabase(dest, key)).toThrow();
    db.close();
    release();
    await prepareStateStorage(dir, { preflight: true });
    const wrongDriver = openDatabase(src, { readOnly: true });
    try { expect(() => wrongDriver.prepare("SELECT * FROM t").all()).toThrow(); }
    finally { wrongDriver.close(); }
  });

  it("migrates legacy WAL, FTS, indexes and prior migration backups, including crash recovery", async () => {
    const { dir, file, key } = fixture();
    const src = file("kulo.sqlite");
    const child = spawnSync(process.execPath, ["-e", `
      const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=7;" +
        "CREATE VIRTUAL TABLE docs USING fts5(body, tokenize='trigram');");
      db.prepare("INSERT INTO docs(body) VALUES(?)").run(process.argv[2]);
      process.exit(0);
    `, src, secret]);
    expect(child.status).toBe(0);
    expect(fs.statSync(src + "-wal").size).toBeGreaterThan(0);
    const others = ["memory.sqlite", "assistant.sqlite", "health.sqlite", "authorized-history.sqlite", "conversation-history.sqlite",
      "backups/kulo-before-state-v2.sqlite", "backups/kulo-before-state-v3.sqlite"];
    fs.mkdirSync(file("backups"));
    for (const name of others) {
      const db = new DatabaseSync(file(name));
      db.exec("CREATE TABLE t(body TEXT)");
      db.prepare("INSERT INTO t VALUES(?)").run(secret);
      db.close();
    }
    await prepareStateStorage(dir);
    for (const name of [archive, "kulo.sqlite", ...others]) {
      opaque(file(name));
      verifyDatabase(file(name), key);
    }
    expect(fs.existsSync(src + "-wal")).toBe(false);
    const first = fs.readFileSync(file(archive));
    await prepareStateStorage(dir);
    expect(first.equals(fs.readFileSync(file(archive)))).toBe(true);
    const db = openDatabase(src, { readOnly: true });
    try {
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(7);
      expect(db.prepare("SELECT * FROM docs WHERE docs MATCH 'synthetic'").get()?.body).toBe(secret);
    } finally { db.close(); }
  });

  it("leaves the original readable if replacement fails; never follows a sidecar symlink", async () => {
    const { dir, file, key } = fixture();
    const src = file("kulo.sqlite");
    const plain = new DatabaseSync(src);
    plain.exec("CREATE TABLE t(body TEXT)");
    plain.prepare("INSERT INTO t VALUES(?)").run(secret);
    plain.close();
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("no space"); });
    try { await expect(prepareStateStorage(dir)).rejects.toThrow("no space"); }
    finally { rename.mockRestore(); }
    expect(fs.readdirSync(dir)).toEqual(["kulo.sqlite"]);
    const check = new DatabaseSync(src, { readOnly: true });
    try { expect(check.prepare("SELECT body FROM t").get()?.body).toBe(secret); }
    finally { check.close(); }
    if (process.platform !== "win32") {
      fs.symlinkSync(src, src + "-wal");
      await expect(prepareStateStorage(dir)).rejects.toThrow(/Unsafe/);
      fs.unlinkSync(src + "-wal");
    }
    await prepareStateStorage(dir);
    verifyDatabase(src, key);
  });

  it("opens Chord, Health, assistant and memory stores on the registered key and can reopen them", async () => {
    const { dir, file, key } = fixture();
    await prepareStateStorage(dir);
    const src = file("kulo.sqlite");
    for (let i = 0; i < 2; i++) {
      const storage = await openDurableStorage(src);
      try { await storage.mintId(); } finally { await storage.close(BACKGROUND_CONTEXT); }
    }
    const health = new AppleHealthStore(dir);
    const ledger = new AssistantLedger({ stateDir: dir });
    const memory = new BuiltinMemoryStore({ stateDir: dir });
    try {
      await health.clearAll(0);
      await memory.clearAll(1);
      await ledger.recordDigest({
        createdAt: Date.now(), appId: "example", appLabel: "App", category: "work",
        disposition: "archive", urgency: "normal", digest: secret, eventIds: ["1"], situationKey: "test",
      }, (s) => s);
    } finally { await Promise.all([health.close(), memory.close(), ledger.close()]); }
    for (const name of ["kulo.sqlite", "memory.sqlite", "assistant.sqlite", "health.sqlite"]) {
      opaque(file(name));
      verifyDatabase(file(name), key);
    }
    const reopened = new AppleHealthStore(dir);
    try { expect(reopened.getClusterMeta()?.clearTargetEpoch).toBe(1); } finally { await reopened.close(); }
  });

  it("keeps a Health import on an isolated encrypted staging key across worker boundaries", async () => {
    const { dir, key } = fixture();
    let total = 0, stage = "";
    const manager = new AppleHealthImportManager({
      stateDir: dir, getClearState: () => ({ clearEpoch: 0, clearedAt: 0 }),
      async publish(file) {
        stage = file;
        opaque(file);
        expect(() => verifyDatabase(file, key)).toThrow();
        await visitHealthImportRows(file, (item) => {
          if (item.domain === "daily") total += item.row.sum ?? 0;
        });
        return { importedDays: 1, importedSleepNights: 0, importedWorkouts: 0 };
      },
    });
    registerCleanup(() => manager.close());
    const rows = Array.from({ length: 550 }, (_, i) => {
      const date = "2026-11-25 " + new Date(i * 60000).toISOString().slice(11, 19) + " +0000";
      return `<Record type="HKQuantityTypeIdentifierStepCount" unit="count" value="1" sourceName="iPhone" startDate="${date}" endDate="${date}"/>`;
    });
    const job = await manager.upload(Readable.from([Buffer.from(`<HealthData>${rows.join("")}</HealthData>`)]), "export.xml");
    await vi.waitFor(() => expect(manager.get(job.jobId)?.status).toMatch(/succeeded|failed/), { timeout: 5000 });
    expect(manager.get(job.jobId)).toMatchObject({ status: "succeeded" });
    expect(total).toBe(550);
    expect(fs.existsSync(stage)).toBe(false);
  });
});
