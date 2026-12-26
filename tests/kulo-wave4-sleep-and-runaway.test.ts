import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, createRegistry, type ConversationId, UserEntry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { BuiltinMemoryStore, type BuiltinMemoryRetainInput, type MemoryRow } from "../packages/hub/src/builtin-memory-store.js";
import { sleepCliques, sleepFactKey, type SleepOptions } from "../packages/hub/src/builtin-memory-sleep.js";
import { BuiltinMemoryService, BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import { MemoryContextEntry } from "../packages/hub/src/builtin-memory-entries.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { registerCleanup, useTempDir, withSqliteDb, waitFor } from "./helpers/temp-env.js";
import { createScriptedModels, textTurn, createHubFixture, sendAndWait, allUserText, toolTurn } from "./helpers/hub-harness.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createMainBrainAutoRecall } from "../packages/hub/src/main-brain-auto-recall.js";
import { rareHistoryTerms } from "../packages/hub/src/history-ranking.js";
import { PersonalityDoc } from "../packages/hub/src/personality-doc.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { authorityEpoch, contextAuthorityStamp } from "../packages/hub/src/native-memory-scope.js";
import { createVoiceContext } from "../packages/hub/src/voice-context.js";
import { recordWorkCommitmentInTx, settleWorkCommitmentInTx, readClosedContextInTx } from "../packages/hub/src/work-continuity.js";
import {
  assertWorkingMemoryVersionInTx, buildWorkingMemorySnapshot, commitWorkingMemory, KuloWorkingMemoryDoc,
  type WorkingMemoryRecord,
} from "../packages/hub/src/working-memory.js";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { obj } from "@earendil-works/pi-schema";
import {
  appendRunawayGuidance, recordBatchSubcallTrajectory, RunawayWindow, RunawayTrajectory,
  SignedRunawayHints, withRunawayGuardModels,
} from "../packages/hub/src/model-runaway.js";
import { createRunHealthController } from "../packages/hub/src/run-health-extension.js";
import { extractEntryTextAndRole } from "../packages/hub/src/memory-flush.js";
import { connectAcp, connectPi, type ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import { startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { callMcpJsonRpc, createFakeAcpPipe } from "./helpers/acp-harness.js";

describe("Wave 4 reversible memory sleep", () => {
  const time = new Date(2026, 11, 26, 4).getTime();
  const calibration = { profile: { provider: "test", modelId: "m", modelRevision: "r", dimensions: 2,
    normalization: "l2" as const, preprocessingVersion: "p" }, modelKey: "profile", threshold: .9 };
  const complete = vi.fn(async () => '{"equivalent":true,"representative":0}');
  const semantic = async () => ({ calibration, complete });
  const options = (opts: Partial<SleepOptions> = {}): SleepOptions => ({
    bank: "private", now: () => time, clearTargetEpoch: 0, idle: () => true,
    authorize: () => true, fence: work => work(), ...opts,
  });
  const fact = (id: string, extra: Partial<BuiltinMemoryRetainInput> = {}): BuiltinMemoryRetainInput => ({
    callerRole: "router", bank: "private", scopeKind: "topic", topicId: "root", conversationId: 1,
    category: "fact", evidenceLevel: "user_decision", source: "flush", sourceId: `flush:${id}:fp`,
    content: "Aurora 使用 Foo", now: time - 100, ...extra,
  });
  const setup = (stateDir = useTempDir()) => {
    const store = new BuiltinMemoryStore({ stateDir });
    registerCleanup(() => store.close());
    const rows = () => withSqliteDb(store.dbPath, db => db.prepare("SELECT * FROM memories ORDER BY seq").all() as unknown as MemoryRow[], true);
    const members = () => withSqliteDb(store.dbPath, db => db.prepare("SELECT * FROM memory_sleep_lineage ORDER BY rowid").all(), true);
    const fts = () => withSqliteDb(store.dbPath, db => db.prepare("SELECT memory_id FROM memories_fts").all().map(r => r.memory_id), true);
    return { store, rows, members, fts };
  };

  it("migrates v1 without losing FTS, CHECKs, epochs, embeddings or previously consumed sequence IDs", async () => {
    const dir = useTempDir(), old = setup(dir).store;
    await old.retain(fact("old", { embedding: Float32Array.of(1, 0), embeddingModel: "test" }));
    await old.close();
    withSqliteDb(old.dbPath, db => {
      const sql = String(db.prepare("SELECT sql FROM sqlite_master WHERE name='memories'").get()!.sql)
        .replace(",'sleep'", "").replace("expires_at INTEGER, owner_agent_id TEXT, source_binding TEXT,", "");
      db.exec(`DROP TABLE memory_sleep_lineage;
        ALTER TABLE memories RENAME TO current_memories;
        ${sql};
        ALTER TABLE current_memories DROP COLUMN expires_at;
        ALTER TABLE current_memories DROP COLUMN owner_agent_id;
        ALTER TABLE current_memories DROP COLUMN source_binding;
        INSERT INTO memories SELECT * FROM current_memories;
        DROP TABLE current_memories;
        CREATE INDEX idx_memories_bank_active ON memories(bank,status,project_id,scope_kind,updated_at DESC);
        UPDATE sqlite_sequence SET seq=342 WHERE name='memories';
        UPDATE meta SET value='1' WHERE key='schema_version';
        UPDATE meta SET value='9' WHERE key='applied_clear_epoch'`);
    });
    const { store, rows } = setup(dir);
    expect((await store.recall("Aurora", { bank: "private", callerRole: "router" }))).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ expires_at: null, embedding_model: "test" });
    expect((await store.retain(fact("new"))).seq).toBe(343);
    expect(await store.getMetaSnapshot()).toMatchObject({ appliedClearEpoch: 9 });
    withSqliteDb(store.dbPath, db => {
      expect(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value).toBe("2");
      expect(() => db.exec("UPDATE memories SET source='unknown'")).toThrow();
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'idx_memories_%'").all()).toHaveLength(3);
    });
    await expect(store.retain(fact("bad", { source: "sleep" as never }))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("isolates every partition and protected class, expires only explicit TTLs, and never nests syntheses", async () => {
    const { store, rows, members, fts } = setup();
    const project = { scopeKind: "project" as const, projectId: "one" };
    const shared = { ...project, bank: "shared" as const, callerRole: "worker" as const };
    const excluded: Partial<BuiltinMemoryRetainInput>[] = [
      { durability: "permanent" }, { category: "decision" }, { category: "commitment" }, { category: "worklog" },
      { content: "私人健康血压" }, { sourceBinding: "goal-convergence" }, { sourceBinding: "confirmed-preference" },
    ];
    for (const [i, item] of excluded.entries()) for (const suffix of ["a", "b"]) {
      await store.retain(fact("protected" + i + suffix, { durability: "temporary", ...item }));
    }
    const different: Partial<BuiltinMemoryRetainInput>[] = [
      { content: "Aurora 使用 foo" }, { topicId: "other" }, { conversationId: 2 }, { ownerAgentId: "other" },
      { sourceBinding: "other" }, { evidenceLevel: "assistant_proposal" }, { evidenceLevel: "external_reference" },
      { source: "tool" }, project, { ...shared, projectId: "two" }, { expiresAt: time }, { ownerAgentId: "blocked" },
    ];
    for (const [i, item] of different.entries()) await store.retain(fact("diff" + i, item));
    const expected = [];
    for (const [i, extra] of [{}, {}, shared, shared].entries()) expected.push((await store.retain(fact(String(i), extra))).id);
    const authorize = (r: MemoryRow) => r.owner_agent_id !== "blocked";
    for (const bank of ["private", "shared"] as const) {
      expect(await store.runSleep(options({ bank, authorize }))).toMatchObject({ completed: true, exact: 1 });
      expect((await store.runSleep(options({ bank, authorize })))?.completed).toBe(false);
    }
    expect(members().map(r => r.member_id)).toEqual(expected);
    expect(rows().filter(r => r.status === "resolved").map(r => r.expires_at)).toEqual([time]);
    expect(fts().sort()).toEqual(rows().filter(r => r.status === "active").map(r => r.id).sort());
    await store.retain(fact("later"));
    await store.runSleep(options({ now: () => time + 86_400_000, authorize }));
    expect(members().map(r => r.member_id)).toEqual(expected);
  });

  it("keeps replays idempotent and unpacks before revisions, resolution or targeting a sleeping flush ID", async () => {
    for (const action of ["edit", "resolve", "replace"]) {
      const { store, rows, members, fts } = setup();
      const original = fact("A", { supersedesId: "old" });
      const a = await store.retain(original), b = await store.retain(fact("B"));
      await store.runSleep(options());
      const m = rows().at(-1)!;
      expect(fts()).toEqual([m.id]);
      expect(rows()[0]?.supersedes_id).toBe("old");
      expect(await store.retain(original)).toMatchObject({ id: a.id, inserted: false });
      // A v1 receipt can be replayed by the v2 producer with newly populated metadata.
      await store.retain({ ...original, ownerAgentId: "router", sourceBinding: "flush:user" });
      expect(rows()[0]?.status).toBe("superseded");
      expect(members()).toHaveLength(2);
      const result = await store.retain(action === "edit" ? { ...original, content: "Aurora 使用 foo" }
        : action === "resolve" ? { ...original, status: "resolved" } : fact("replacement", { supersedesId: "A" }));
      expect(result.removedIds).toContain(m.id);
      expect(members()).toEqual([]);
      expect(rows()[1]).toMatchObject({ id: b.id, status: "active" });
      expect(fts()).toContain(b.id);
      if (action === "edit") expect(rows()[0]).toMatchObject({ content: "Aurora 使用 foo", status: "active" });
      else {
        await store.retain(original);
        expect(rows()[0]?.status).toBe(action === "resolve" ? "resolved" : "superseded");
        expect(fts()).not.toContain(a.id);
      }
    }
  });

  it("uses current time to restore siblings of a delayed outbox revision", async () => {
    const { store, rows, fts } = setup();
    const stamp = Date.now() - 7 * 86_400_000, snapshot = new Date(stamp).setHours(4, 0, 0, 0);
    await store.retain(fact("late", { now: snapshot - 100 }));
    const b = await store.retain(fact("expired", { now: snapshot - 100, expiresAt: snapshot + 500 }));
    await store.runSleep(options({ now: () => snapshot }));
    const res = await store.retain(fact("late", { content: "Aurora 使用 Bar", now: snapshot + 100 }));
    expect(rows()[1]).toMatchObject({ id: b.id, status: "resolved" });
    expect(res.restoredIds).not.toContain(b.id);
    expect(fts()).not.toContain(b.id);
  });

  it("rejects fact conflicts before local review and enforces pairwise similarity, mutual K and a six-row cap", async () => {
    const base = "甲方先使用 Foo 2026-01-01 12kg";
    for (const word of ["甲方", "先", "使用", "Foo", "2026-01-01", "12kg"]) {
      expect(sleepFactKey(base)).not.toEqual(sleepFactKey(base.replace(word, "不" + word)));
    }
    const { store, rows } = setup();
    const texts = ["甲方使用 Foo 2026-01-01 12秒", "乙方使用 Foo 2026-01-01 12秒", "甲方使用 Foo 2026-01-02 12秒",
      "甲方使用 Foo 2026-01-01 13秒", "甲方不使用 Foo 2026-01-01 12秒", "甲方使用 foo 2026-01-01 12秒", "甲方使用 Foo 2026-01-01 12分"];
    for (const content of texts) await store.retain(fact(content, { content, embedding: Float32Array.of(1, 0), embeddingModel: "profile" }));
    complete.mockClear();
    await store.runSleep(options({ semantic }));
    expect(complete).not.toHaveBeenCalled();
    const point = (angle: number) => ({ ...rows()[0]!, embedding: Buffer.from(Float32Array.of(Math.cos(angle), Math.sin(angle)).buffer) });
    const bridge = await sleepCliques([point(0), point(.3), point(.6)], calibration, () => true);
    expect(bridge.map(g => g.length)).toEqual([2]);
    const cluster = await sleepCliques(Array.from({ length: 15 }, () => point(0)), calibration, () => true);
    expect(cluster.map(g => g.length)).toEqual([6, 3]);
  });

  it("rechecks the epoch and member hash without holding the store queue during local synthesis", async () => {
    for (const change of ["clear", "revoke", "edit", "busy"]) {
      const { store, rows, members } = setup();
      const vector = { embedding: Float32Array.of(1, 0), embeddingModel: "profile" };
      await store.retain(fact("A", vector));
      await store.retain(fact("B", { ...vector, content: "Aurora 采用 Foo" }));
      let live = true;
      const race = vi.fn(async (input: Parameters<typeof import("../packages/hub/src/ambient-model-service.js").AmbientModelService.prototype.completeDedicatedBackgroundJson>[0]) => {
        expect(input.localOnly).toBe(true);
        await input.onWireSend?.();
        if (change === "clear") await store.clearAll(1);
        if (change === "edit") await store.retain(fact("A", { content: "Aurora 使用 foo" }));
        live = false;
        return '{"equivalent":true,"representative":0}';
      });
      await store.runSleep(options({ semantic: async () => ({ calibration, complete: race }),
        idle: () => change !== "busy" || live, fence: async work => (change !== "revoke" || live) && work() }));
      expect(race).toHaveBeenCalledOnce();
      expect(members()).toEqual([]);
      expect(rows().some(r => r.source === "sleep")).toBe(false);
    }
  });

  it("revokes the frozen M with B, restores A/C and preserves both business supersession and permanent decisions", async () => {
    let h!: Harness;
    const service = new BuiltinMemoryService({ stateDir: useTempDir(), getHarness: () => h, redact: s => s, now: () => time });
    const extension = service.createRecallExtension(), registry = createRegistry();
    registry.install(extension);
    h = await Harness.open(new MemoryStorage(), {
      models: createScriptedModels({ modelId: "m", respond: () => textTurn("ok") }).models, registry,
    }, BG);
    registerCleanup(async () => { await service.close(); await h.close(BG); });
    const conv = await h.root(BG, { agent: { extensions: [extension], model: { provider: "openai", modelId: "m" } } });
    await h.commit(async tx => ensureDefaultRootTopic(await tx.doc(KuloStateDoc)), BG);
    await service.start();
    const store = service.store, vector = { embedding: Float32Array.of(1, 0), embeddingModel: "profile" };
    const a = await store.retain(fact("A", { ...vector, supersedesId: "prior" }));
    const b = await store.retain(fact("B", { ...vector, content: "Aurora 采用 Foo" }));
    const c = await store.retain(fact("C", { ...vector, content: "Aurora 使用了 Foo" }));
    const keep = await store.retain(fact("keep", { durability: "permanent", category: "decision" }));
    expect((await store.runSleep(options({ semantic })))?.semantic).toBe(1);
    const m = withSqliteDb(store.dbPath, db => String(db.prepare("SELECT id FROM memories WHERE source='sleep'").get()!.id));
    const text = "[KULO_MEMORY_CONTEXT builtin-router:1:2]\n- Aurora 使用 Foo";
    await h.commit(async tx => { await tx.appendEntry(MemoryContextEntry, conv.id, {
      data: { sourceId: "builtin-router:1:2", text, engine: "builtin", clearEpoch: 0, memoryIds: [m] },
      model: [{ role: "user", content: text, timestamp: time }],
    }); }, BG);
    expect(JSON.stringify((await conv.context(BG)).contributions)).toContain("Aurora");
    const result = await service.forgetPrivateTerm("采用");
    expect(result.removedIds).toEqual([b.id, m]);
    expect(result.restoredIds).toEqual([a.id, c.id]);
    expect(JSON.stringify((await conv.context(BG)).contributions)).not.toContain("Aurora");
    withSqliteDb(store.dbPath, db => {
      expect(db.prepare("SELECT id FROM memories WHERE status='active' ORDER BY seq").all().map(r => r.id)).toEqual([a.id, c.id, keep.id]);
      expect(db.prepare("SELECT supersedes_id FROM memories WHERE id=?").get(a.id)?.supersedes_id).toBe("prior");
      expect(db.prepare("SELECT memory_id FROM memories_fts").all()).toHaveLength(3);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    });
  });

  it("runs once after 03:00 even with Ambient off, yields to foreground and skips replica and disabled epochs", async () => {
    let h!: Harness, clock = time - 7_200_000, busy = false;
    const service = new BuiltinMemoryService({
      stateDir: useTempDir(), getHarness: () => h, redact: s => s, now: () => clock, maintenancePaused: () => busy,
    });
    h = await Harness.open(new MemoryStorage(), {
      models: createScriptedModels({ modelId: "m", respond: () => textTurn("ok") }).models, registry: createRegistry(),
    }, BG);
    registerCleanup(async () => { await service.close(); await h.close(BG); });
    await h.root(BG, { agent: { model: { provider: "openai", modelId: "m" } } });
    await h.commit(async tx => ensureDefaultRootTopic(await tx.doc(KuloStateDoc)), BG);
    await service.start();
    const store = service.store;
    const tick = async () => { await service.runIdleMaintenanceTick(); return (await store.getMetaSnapshot()).activePrivate; };
    for (const id of ["A", "B"]) await store.retain(fact(id));
    expect(await tick()).toBe(2);
    busy = true;
    clock = time;
    expect(await tick()).toBe(2);
    busy = false;
    service.setFailoverPaused(true);
    expect(await tick()).toBe(2);
    service.setFailoverPaused(false);
    expect(await tick()).toBe(1);
    expect(service.getClusterMeta().lastAppliedSeq).toBe(3);
    for (const id of ["C", "D"]) await store.retain(fact(id));
    expect(await tick()).toBe(3);
    clock += 86_400_000;
    await h.commit(async tx => { (await tx.doc(BuiltinMemoryDoc)).enabled = false; }, BG);
    expect(await tick()).toBe(3);
    await h.commit(async tx => { (await tx.doc(BuiltinMemoryDoc)).enabled = true; }, BG);
    expect(await tick()).toBe(2);
  });

  it("unpacks on reassignment, archive, purge and clear without dangling rows", async () => {
    for (const action of ["move", "archive", "purge", "clear"]) {
      const { store, members, rows, fts } = setup();
      await store.retain(fact("A"));
      await store.retain(fact("B"));
      await store.runSleep(options());
      if (action === "move") await store.reassignTopicProject("root", "new");
      if (action === "archive") await store.rebindConversationTopic(1, "root", "archived");
      if (action === "purge") await store.purgeScope({ topicId: "root" });
      if (action === "clear") await store.clearAll(42);
      expect(members()).toEqual([]);
      expect(fts()).toHaveLength(action === "move" || action === "archive" ? 2 : 0);
      expect(rows().every(r => r.source !== "sleep" && r.status === "active")).toBe(true);
    }
  });

  it("retains date-filtered hits and rejects code-like paraphrases before review", async () => {
    for (const [a, b] of [["Call uses()", "Call utilizes()"], ["app.uses", "app.utilizes"],
      ["/bin/uses", "/bin/utilizes"], ["method Foo!", "method Foo"]] as const)
      expect(sleepFactKey(a)).not.toBe(sleepFactKey(b));
    const { store } = setup();
    await store.retain(fact("A", { now: time - 86400000 }));
    await store.retain(fact("B"));
    await store.runSleep(options());
    const hits = await store.recall("Aurora", { bank: "private", callerRole: "router", beforeMs: time - 500 });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.updatedAt).toBe(time - 86400000);
  });

  it("revokes expired projections before a later model error and keeps remaining originals searchable", async () => {
    const { store, rows, fts } = setup();
    await store.retain(fact("A", { expiresAt: time + 100 }));
    const b = await store.retain(fact("B"));
    await store.runSleep(options());
    const m = rows().at(-1)!;
    const vector = { embedding: Float32Array.of(1, 0), embeddingModel: "profile" };
    await store.retain(fact("C", vector));
    await store.retain(fact("D", { ...vector, content: "Aurora 采用 Foo" }));
    const revoke = vi.fn(async (_ids: string[]) => {});
    await expect(store.runSleep(options({
      now: () => time + 86_400_000, onExpire: revoke,
      semantic: async () => ({ calibration, complete: async () => { throw new Error("model unavailable"); } }),
    }))).rejects.toThrow("model unavailable");
    expect(revoke).toHaveBeenCalledWith([rows()[0]!.id, m.id]);
    expect(rows()[0]?.status).toBe("resolved");
    expect(fts()).toContain(b.id);
    expect(fts()).not.toContain(m.id);
  });

  it("evicts temporary rows first at 5,000 and retires a synthesis with its entire lineage", async () => {
    for (const evict of [true, false]) {
      const { store, members } = setup();
      const ids = [];
      for (const id of ["A", "B", "C"]) ids.push((await store.retain(fact(id))).id);
      await store.runSleep(options());
      withSqliteDb(store.dbPath, db => db.exec(`WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i<4999)
        INSERT INTO memories(id,bank,scope_kind,source,source_id,evidence_level,category,durability,content,tokens_text,content_hash,created_at,updated_at,last_accessed_at)
        SELECT 'p'||i,'private','global','tool','p'||i,'user_decision','decision','permanent','keep','','h',0,0,0 FROM numbers`));
      if (evict) await store.retain(fact("permanent", { category: "decision", durability: "permanent" }));
      else await store.retain(fact("B", { status: "resolved" }));
      expect((await store.getMetaSnapshot()).activePrivate).toBe(5000);
      expect(members()).toEqual([]);
      withSqliteDb(store.dbPath, db => {
        expect(db.prepare("SELECT COUNT(*) n FROM memories WHERE durability='permanent'").get()?.n).toBe(evict ? 5000 : 4999);
        expect(db.prepare("SELECT COUNT(*) n FROM memories WHERE id IN (?,?,?)").get(...ids)?.n).toBe(evict ? 0 : 2);
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      });
    }
  });

  it("does not synthesize or delete new or old members when a bank already has 10,000 cold originals", async () => {
    const { store } = setup();
    await store.retain(fact("A"));
    await store.retain(fact("B"));
    withSqliteDb(store.dbPath, db => db.exec(`WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i<12000)
      INSERT INTO memories(id,bank,scope_kind,source,source_id,evidence_level,category,status,durability,content,tokens_text,content_hash,created_at,updated_at,last_accessed_at)
      SELECT 'r'||i,'private','global',CASE WHEN i<=10000 THEN 'tool' ELSE 'sleep' END,'r'||i,'user_decision','fact',
        CASE WHEN i<=10000 THEN 'superseded' ELSE 'active' END,'temporary','cold','','h',0,0,0 FROM numbers;
      WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i<10000)
      INSERT INTO memory_sleep_lineage SELECT 'r'||(10001+(i-1)/5),'r'||i,'h','r' FROM numbers`));
    expect(await store.runSleep(options())).toMatchObject({ completed: true, exact: 0 });
    expect((await store.getMetaSnapshot()).activePrivate).toBe(2002);
    expect(withSqliteDb(store.dbPath, db => db.prepare("SELECT count(*) n FROM memory_sleep_lineage").get()?.n)).toBe(10000);
  });
});

it("binds local sleep thresholds to the exact model revision and uses the hard-negative P99.9", async () => {
  const { localEmbeddingProfile, calibrateLocalSleep } = await import("../packages/hub/src/rawrag-local-presets.js");
  const { computeRawRagModelKey } = await import("../packages/hub/src/rawrag-service.js");
  const ids = ["local-qwen3-embedding-4b", "local-qwen3-embedding-0.6b"];
  const [first, second] = ids.map(id => localEmbeddingProfile(id)!);
  expect(first!.modelRevision).not.toEqual(second!.modelRevision);
  expect(new Set(ids.map(presetId => computeRawRagModelKey({ source: "local", presetId }))).size).toBe(2);
  expect(localEmbeddingProfile("unversioned")).toBeUndefined();

  let count = 0;
  const embed = async (texts: string[]) => texts.map(() => {
    const v = new Float32Array(121);
    v[0] = Math.sqrt(0.96);
    v[++count === 2 ? 1 : count] = 0.2; // one outlier at 1.0, all other pairs at 0.96
    return v;
  });
  expect(await calibrateLocalSleep(121, embed, () => true)).toBeCloseTo(0.96, 6);
  expect(await calibrateLocalSleep(121, embed, () => false)).toBeUndefined();
  expect(count).toBe(120);
  expect(await calibrateLocalSleep(2, async texts => texts.map(() => new Float32Array([1, 0])), () => true)).toBeUndefined();
});

import type { ConversationId as HistoryCid } from "@earendil-works/pi-durable";

describe("Wave 4 authorized rare history", () => {
  async function setup() {
    let prompt = "";
    const { hub } = await createHubFixture({ orchestrator: ctx => { prompt = allUserText(ctx); return "收到"; } });
    const builtinMemory = hub.memoryRuntime.builtinMemory, history = builtinMemory.history;
    const source = await hub.createTopic("Notes"), caller = await hub.createTopic("Current");
    const append = (text: string, cid = source.conversationId) => hub.harness.commit(async tx => {
      const createdAt = Date.now();
      return Number((await tx.appendEntry(KuloUserEntry, cid as HistoryCid, {
        data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt },
        model: [{ role: "user", content: text, timestamp: createdAt }],
      })).id);
    }, BG);
    const ask = async (query: string) => {
      await sendAndWait(hub, query, { topicId: caller.id });
      return prompt.match(/<recalled_memory source="user_history"[\s\S]*?<\/recalled_memory>/)?.[0];
    };
    return { hub, history, builtinMemory, caller, append, ask };
  }

  it("counts earlier entries, excludes visible contributions, and supplies a revocable full-text link", async () => {
    const f = await setup();
    const fact = "Azura-813 站台🔵" + "云".repeat(1_600) + "Azura-813 在东门" + "山".repeat(1_800);
    await f.append(fact);
    await f.append("Azura-813 当前可见", f.caller.conversationId);
    await f.history.drain();
    const frame = await f.ask("Azura-813 怎么样？");
    expect(frame).toContain("站台");
    expect(frame).not.toContain("当前可见");
    expect(frame).toContain("kulo_history_read");
    expect(frame).toContain("（原文 " + [...fact].length.toLocaleString("en-US") + " 字）");
    expect(Buffer.byteLength(frame!)).toBeLessThanOrEqual(1_200);
    const ref = frame!.match(/#kulo-source-([a-f0-9]{40})/)![1]!;
    expect((await f.history.read(f.caller.conversationId, { ref, offset: 0, limit: 4_000 })).text).toBe(fact);
    await f.hub.harness.commit(async tx => {
      (await tx.doc(PersonalityDoc)).forgottenTerms = [{ term: "站台", normalized: "站台", addedAt: Date.now() }];
    }, BG);
    await expect(f.history.read(f.caller.conversationId, { ref })).rejects.toMatchObject({ status: 403 });
    expect(await f.ask("分析 Azura-813")).toBeUndefined();
  });

  it("requires two independent rare words in a single entry and skips unknown ACP windows or expired calls", async () => {
    expect(rareHistoryTerms("aeroSystem-7 " + Array.from({ length: 20 }, (_, i) => "word" + i).join(" "))).toHaveLength(12);
    const f = await setup();
    await f.append("vermillion sundial 海边");
    for (let i = 0; i < 4; i++) {
      await f.append("vermillion 单独出现 " + i);
      await f.append("sundial 单独出现 " + i);
    }
    for (let i = 0; i < 3; i++) await f.append("Zebra_42 代号 " + i);
    await f.append("tangerine parallax 组合");
    await f.append("Tango-942 档案");
    for (let i = 0; i < 5; i++) await f.append("parallax 高频 " + i);
    await f.history.drain();
    const query = "Explain Tango-942?";
    const auto = createMainBrainAutoRecall({ harness: f.hub.harness, builtinMemory: f.builtinMemory });
    const cid = f.caller.conversationId, target = await f.append(query, cid);
    const input = { conversationId: cid, topicId: f.caller.id, inputEntryIds: [target] };
    expect(await auto(input)).toBeUndefined();
    expect(await auto({ ...input, visibleEntryIds: new Set([target]) })).toContain("档案");
    expect(await f.history.evidence(cid, target, query, () => true, BG, new Set())).toBeUndefined();
    const frame = await f.ask("Explain vermillion sundial?");
    expect(frame).toContain("海边");
    expect(frame).not.toContain("单独出现");
    expect(await f.ask("Explain Zebra_42?")).toBeUndefined();
    expect(await f.ask("Explain tangerine parallax?")).toBeUndefined();
  });
});

describe("Wave 4 · closed context and optimistic reads", () => {
  it("uses real transitions once, enforces the seven-day boundary and sheds closed notes before active items", async () => {
    const requests: string[] = [];
    const { hub } = await createHubFixture({ enableLocalEnv: false, orchestrator: ctx => { requests.push(allUserText(ctx)); return "ok"; } });
    const { harness, rootConversation: conv } = hub, cid = +conv.id;
    const now = Date.now() - 1_000, week = 7 * 86_400_000, note = "核对打印机墨盒库存";
    const sourceEntryId = await harness.commit(async tx => +(await tx.appendEntry(UserEntry, conv.id, {
      model: [{ role: "user", content: "我确认已核对完。", timestamp: now }],
    })).id, BG);
    await harness.commit(async tx => {
      const base = { conversationId: cid, topicId: "root", actor: "user" as const, epistemic: "confirmed" as const, recordedAt: now - 1, now };
      await recordWorkCommitmentInTx(tx, { ...base, id: "verified", summary: note });
      await recordWorkCommitmentInTx(tx, { ...base, id: "invalid", status: "fulfilled", summary: "只有摘要说已结" });
      await settleWorkCommitmentInTx(tx, { id: "verified", status: "fulfilled", sourceEntryId, now });
      await settleWorkCommitmentInTx(tx, { id: "verified", status: "fulfilled", sourceEntryId, now: now + 500 });
    }, BG);
    const read = (at: number) => harness.commit(tx => readClosedContextInTx(tx, cid, at), BG);
    const closed = await read(now + week - 1);
    expect(closed).toEqual([{ id: "verified", closedAt: now, closeReason: "completed", closeNote: note, sourceEntryId }]);
    expect(await read(now + week)).toEqual([]);
    const state = await harness.snapshot(KuloStateDoc, BG), doc = KuloWorkingMemoryDoc.definition.initial();
    const record: WorkingMemoryRecord = {
      id: "a", bucketId: "topic:root", category: "commitment", evidenceLevel: "user_decision", status: "active",
      date: "2026-01-01", summary: "发送报价单", fingerprint: "a", provenance: { conversationId: cid, topicId: "root" },
      createdAt: now, updatedAt: now,
    };
    doc.buckets["topic:root"] = [record, { ...record, id: "model", status: "resolved", summary: "模型猜测完成" }];
    const opts = { doc, state, conversationId: cid, projects: undefined, settings: undefined, now };
    const active = buildWorkingMemorySnapshot(opts);
    const full = buildWorkingMemorySnapshot({ ...opts, closed });
    expect(full.content).toContain(note);
    expect(full.content).not.toContain("模型猜测完成");
    expect(buildWorkingMemorySnapshot({ ...opts, closed, maxBytes: full.bytes - 1 })).toEqual(active);
    expect(active.content).toContain(record.summary);
    const voice = await createVoiceContext({ conversation: conv, harness, state, agentName: "Kulo", redact: s => s }, BG);
    expect(voice.instructions).toContain(note);
    await sendAndWait(hub, "之前的事情呢？");
    expect(requests.at(-1)).toContain(note);
    await harness.commit(async tx => { (await tx.doc(BuiltinMemoryDoc)).enabled = false; }, BG);
    expect(await read(now)).toEqual([]);
  });

  it("requires a live publication for an answered Kulo commitment and isolates withdrawals from other topics", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: false });
    const { harness, rootConversation: conv } = hub, cid = +conv.id, now = Date.now();
    const other = await hub.createTopic("另一个窗口");
    const base = { conversationId: cid, topicId: "root", actor: "kulo" as const, epistemic: "confirmed" as const, now, recordedAt: now };
    await harness.commit(async tx => {
      await recordWorkCommitmentInTx(tx, { ...base, id: "answer", summary: "回复装箱清单" });
      await recordWorkCommitmentInTx(tx, { ...base, id: "withdraw", summary: "查询物流费用" });
    }, BG);
    const answer = (ref: string) => harness.commit(tx => settleWorkCommitmentInTx(tx, {
      id: "answer", status: "fulfilled", now: now + 2, publicationRef: ref,
    }), BG);
    await expect(answer(`pub:${cid}:999999`)).rejects.toMatchObject({ code: "unverified_commitment_fulfillment" });
    const read = (conversation: number) => harness.commit(tx => readClosedContextInTx(tx, conversation, now + 9), BG);
    expect(await read(cid)).toEqual([]);
    const pub = await harness.commit(tx => tx.appendEntry(ContentPublicationEntry, conv.id, {
      data: { parts: [{ partId: "p", type: "markdown", text: "已装箱。" }], fallbackText: "已装箱。", commitmentId: "answer", createdAt: now + 1 } as never,
    }), BG);
    await answer(`pub:${cid}:${pub.id}`);
    const cancel = await harness.commit(tx => tx.appendEntry(UserEntry, conv.id, {
      model: [{ role: "user", content: "不用再查物流了。", timestamp: now + 3 }],
    }), BG);
    await harness.commit(tx => settleWorkCommitmentInTx(tx, {
      id: "withdraw", status: "cancelled", sourceEntryId: +cancel.id, now: now + 4,
    }), BG);
    expect(await read(cid)).toMatchObject([
      { id: "withdraw", closeReason: "withdrawn", sourceEntryId: +cancel.id },
      { id: "answer", closeReason: "answered", sourceEntryId: +pub.id },
    ]);
    expect(await read(other.conversationId)).toEqual([]);
  });

  it("rechecks the same reader at conflict time and withholds even the revision after revocation", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: false });
    const { harness, rootConversation: conv } = hub, cid = +conv.id;
    const id = "source", summary = "旧记录内容不应进冲突响应";
    const entryId = await harness.commit(async tx => +(await tx.appendEntry(UserEntry, conv.id, {
      model: [{ role: "user", content: summary, timestamp: Date.now() }],
    })).id, BG);
    const expected = { revision: 0, conversationId: cid, topicId: "root", recordId: id, authority: authorityEpoch(await contextAuthorityStamp(harness, BG, cid)) };
    await commitWorkingMemory(harness, s => s, doc => {
      doc.buckets["topic:root"] = [{ id, bucketId: "topic:root", category: "fact", evidenceLevel: "external_reference", status: "active",
        date: "2026-01-01", summary, fingerprint: "x", provenance: { conversationId: cid, topicId: "root", entryId }, createdAt: 1, updatedAt: 2 }];
    }, BG);
    const conflict = () => harness.commit(tx => assertWorkingMemoryVersionInTx(tx, expected), BG);
    await expect(conflict()).rejects.toMatchObject({ status: 409, details: { currentRevision: 1, snapshot: { status: "active", updatedAt: 2 } } });
    await harness.commit(async tx => { (await tx.doc(KuloStateDoc)).topics!.root!.deletedAt = Date.now(); }, BG);
    await expect(conflict()).rejects.toMatchObject({ status: 409, details: undefined });
  });
});

describe("Wave 4 runaway protection", () => {
  it("requires a complete 16 KiB UTF-8 period, handles split code points and final remainders", () => {
    const stream = new RunawayWindow();
    expect(stream.push("a".repeat(16383))).toBe(false);
    expect(stream.push("a")).toBe(true);
    const utf8 = new RunawayWindow();
    for (const part of "📓".repeat(4095).split("")) expect(utf8.push(part)).toBe(false);
    expect(utf8.push("📓")).toBe(true);
    const tail = new RunawayWindow();
    expect(tail.push("!" + ("a".repeat(255) + "z").repeat(64))).toBe(false);
    expect(tail.end()).toBe(true);
    expect(new RunawayWindow().push(("a".repeat(256) + "z").repeat(100))).toBe(false);
    expect(new RunawayWindow().push("a".repeat(16383) + "b")).toBe(false);
  });

  it("isolates attempts and partials, aborts a live request before end and retries at most once", async () => {
    for (const mode of ["recovered", "still-looping", "published", "native"] as const) {
      const root = new AbortController(), signals: AbortSignal[] = [];
      const model = { api: "test", provider: "scripted", id: "test" };
      const wrapped = withRunawayGuardModels({
        streamSimple(_model: unknown, _request: unknown, { signal }: { signal: AbortSignal }) {
          signals.push(signal);
          const stream = new AssistantMessageEventStream();
          const partial = toolTurn("broken", { key: "sensitive" });
          stream.push({ type: "start", partial });
          if (mode === "recovered" && signals.length === 2) {
            stream.push({ type: "done", reason: "stop", message: textTurn("ok") });
            return stream;
          }
          if (mode === "published") {
            partial.content.push({ type: "text", text: "shown" });
            stream.push({ type: "text_delta", delta: "shown", contentIndex: 1, partial });
          }
          signal.addEventListener("abort", () => stream.push({ type: "done", reason: "toolUse", message: partial }));
          for (const contentIndex of [0, 1, 0]) stream.push({
            type: "toolcall_delta", contentIndex, delta: "x".repeat(8192), partial,
          });
          return stream;
        },
      } as never, { nativeToolsEnabled: () => mode === "native" });
      const output = wrapped.streamSimple(model as never, { messages: [] }, { signal: root.signal });
      const events = [];
      for await (const event of output) events.push(event);
      const terminal = events.at(-1)!, result = await output.result();
      expect(root.signal.aborted).toBe(false);
      expect(signals.map(s => s.aborted)).toEqual(mode === "recovered" ? [true, false]
        : mode === "still-looping" ? [true, true] : [true]);
      expect(result).toBe(terminal.type === "done" ? terminal.message : terminal.type === "error" ? terminal.error : null);
      expect(result.stopReason).toBe(mode === "recovered" ? "stop" : "error");
      // A millisecond timestamp can contain 429 without being an HTTP status.
      const payload = JSON.stringify(events, (key, value) => key === "timestamp" && typeof value === "number" ? undefined : value);
      expect(payload).not.toMatch(/sensitive|toolCall|429/);
      if (mode !== "recovered") expect(result.errorMessage).toContain("runaway_tool_input");
    }
  });

  it("does not execute a late toolUse terminal through Durable after the circuit opens", async () => {
    let requests = 0, executions = 0;
    const scripted = createScriptedModels();
    const registry = createRegistry();
    const tools = defineExtension({ name: "late-test", tools: [defineTool({
      name: "write", description: "write", parameters: obj({}),
      execute: async () => { executions++; return { output: [] }; },
    })] });
    registry.install(tools);
    const models = new Proxy(scripted.models, {
      get(target, key) {
        if (key !== "streamSimple") {
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return () => {
          const stream = new AssistantMessageEventStream(), partial = toolTurn("write", {}, "w" + ++requests);
          stream.push({ type: "start", partial });
          stream.push({ type: "toolcall_delta", contentIndex: 0, delta: "a".repeat(16384), partial });
          stream.push({ type: "done", reason: "toolUse", message: partial });
          return stream;
        };
      },
    });
    const harness = await Harness.open(new MemoryStorage(), { registry, models: withRunawayGuardModels(models) }, BG);
    try {
      const conversation = await harness.root(BG, { agent: {
        model: { provider: scripted.providerId, modelId: scripted.modelId }, extensions: [tools], maxTurns: 4,
      } });
      const result = await (await conversation.submit({ type: "input", content: "go" }, BG)).wait(BG);
      expect([result.status, requests, executions]).toEqual(["unanswered", 2, 0]);
      const entries = (await conversation.entries({}, 10, undefined, BG)).items;
      expect(JSON.stringify(entries)).toContain("runaway_tool_input");
      expect(JSON.stringify(entries)).not.toContain("toolCall");
    } finally { await harness.close(BG); }
  });

  it("preserves only a signed request's own hint at its original position", () => {
    const hints = new SignedRunawayHints();
    const sys = { role: "system" as const, content: "system", timestamp: 1 };
    const result = { role: "toolResult" as const, toolCallId: "x", toolName: "read", content: [], isError: true, timestamp: 2 };
    const tagged = appendRunawayGuidance([result], "hint");
    hints.remember("previous", tagged);
    const first = [sys, result, result];
    hints.restore("other", first);
    expect(first).toEqual([sys, result, result]);
    hints.restore("previous", first);
    expect(first).toEqual([sys, ...tagged, result]);
  });

  it("observes all six signals, oversize inputs, interleaving and batched subcalls", () => {
    const run = new RunawayTrajectory();
    const a = { name: "read", args: { a: 1, b: 2 }, result: "timed out", failed: true };
    run.record(a);
    run.record(a);
    expect(run.record({ ...a, args: { b: 2, a: 1 } })).toEqual(expect.arrayContaining([
      "same_error_family", "exact_action_repeat", "exact_result_repeat", "unchanged_progress_repeat",
    ]));
    expect(run.takeReminder()).toContain("KULO_RUNAWAY");
    expect(run.takeReminder()).toBeUndefined();
    const cycle = new RunawayTrajectory();
    const b = { ...a, args: { b: 3 } };
    for (const call of [a, b, a]) cycle.record(call);
    expect(cycle.record(b)).toContain("abab_action_cycle");
    for (let i = 0; i < 10; ++i) cycle.record(a);
    expect(cycle.isBlocked("read", a.args)).toBe(true);
    expect(cycle.isBlocked("read", b.args)).toBe(false);
    const polling = new RunawayTrajectory();
    const poll = { name: "poll", args: { id: 2 }, failed: false, result: { nextOffset: 7 } };
    for (let i = 0; i < 4; ++i) polling.record(poll);
    expect(polling.takeReminder()).toBeUndefined();
    expect(polling.record(poll)).toContain("polling_repeat");
    const batch = new RunawayTrajectory();
    for (let i = 0; i < 3; i++) {
      recordBatchSubcallTrajectory(batch, Array(12).fill(a));
      expect(!!batch.takeReminder()).toBe(i === 2);
      expect(batch.isBlocked("read", a.args)).toBe(false);
    }
    const large = { ...a, args: { data: "略".repeat(6000) } };
    const oversized = new RunawayTrajectory();
    for (let i = 0; i < 20; ++i) {
      const signals = oversized.record({ ...large, args: { ...large.args, i } });
      expect(signals).toEqual(i < 2 ? [] : ["same_error_family"]);
    }
    expect(oversized.takeReminder()).toContain("same_error_family");
    expect(oversized.isBlocked("read", large.args)).toBe(false);
    const stalled = new RunawayTrajectory(), pages = new RunawayTrajectory();
    for (let i = 0; i < 24; ++i) {
      stalled.record({ ...poll, result: { nextCursor: 7, status: "running", timestamp: i } });
      pages.record({ ...a, args: { offset: i % 2 } });
    }
    expect(stalled.takeReminder()).toContain("polling_repeat");
    expect(pages.takeReminder()).toContain("abab_action_cycle");
    expect(pages.isBlocked("read", { offset: 0 })).toBe(true);
    expect(pages.isBlocked("read", { offset: 2 })).toBe(false);
    const compound = new RunawayTrajectory();
    for (let i = 0; i < 3; ++i) compound.record({ ...a, name: "bash", args: { command: "rg a | false" }, result: "[exit=1]" });
    expect(compound.takeReminder()).toContain("exact_action_repeat");
  });

  it("exempts search misses, explicit refusals, progressing reads, changed artifacts and controlled retries", () => {
    const cases = (i: number) => [
      { name: "bash", args: { command: "rg abc" }, result: "[exit=1]" },
      { name: "bash", args: { command: "rg 'alpha|bravo' src" }, result: "[exit=1]" },
      { name: "bash", args: { command: "grep -E 'foo$' input" }, result: "[exit=1]" },
      { name: "bash", args: { command: "/usr/bin/grep foo" }, result: "[exit=1]" },
      { name: "bash", args: { command: "grep abc" }, result: "Command exited with code 1" },
      { name: "send", args: {}, result: { code: "user_denied" } },
      { name: "read", args: { offset: i }, result: "same" },
      { name: "poll", args: {}, result: { nextCursor: String(i) } },
      { name: "compile", args: {}, result: { artifactHash: String(i) } },
      { name: "verify", args: {}, result: "failed", controlledRetry: true },
    ];
    for (const index of cases(0).keys()) {
      const run = new RunawayTrajectory();
      for (let i = 0; i < 15; ++i) {
        const item = cases(i)[index]!;
        expect(run.record({ ...item, failed: true })).toEqual([]);
        expect(run.isBlocked(item.name, item.args)).toBe(false);
        expect(run.takeReminder()).toBeUndefined();
      }
    }
  });

  it("executes 12 failures, blocks only the 13th, keeps other tools and final replies, and stores no reminder", async () => {
    let failures = 0, successes = 0;
    const runHealth = createRunHealthController({ resolveRole: () => "orchestrator" });
    const tools = defineExtension({ name: "test-runaway", tools: ["broken", "ok"].map(name => defineTool({
      name, description: name, parameters: obj({}),
      execute: async () => {
        if (name === "broken") ++failures; else ++successes;
        return { isError: name === "broken", output: [{ type: "text", text: name === "broken" ? "timeout" : "ok" }] };
      },
    })) });
    const registry = createRegistry();
    registry.install(runHealth.extension);
    registry.install(tools);
    const scripted = createScriptedModels({ respond: (_ctx, { index }) => index >= 14
      ? textTurn("final") : toolTurn(index < 13 ? "broken" : "ok", {}, "call-" + index) });
    const harness = await Harness.open(new MemoryStorage(), {
      registry, models: withRunawayGuardModels(scripted.models),
    }, BG);
    try {
      const conversation = await harness.root(BG, { agent: {
        model: { provider: scripted.providerId, modelId: scripted.modelId },
        extensions: [runHealth.extension, tools], maxTurns: 24,
      } });
      const result = await (await conversation.submit({ type: "input", content: "go" }, BG)).wait(BG);
      expect(result.status).toBe("done");
      expect([failures, successes]).toEqual([12, 1]);
      const prompts = scripted.calls.map(c => JSON.stringify(c.ctx.messages));
      expect(prompts.flatMap((p, i) => p.includes("KULO_RUNAWAY") ? [i] : [])).toEqual([3]);
      expect(prompts[13]).toContain("runaway_action_blocked");
      const { items } = await conversation.entries({ order: "ascending" }, 100, undefined, BG);
      expect(JSON.stringify(items)).not.toContain("KULO_RUNAWAY");
      expect(JSON.stringify(items.map(e => extractEntryTextAndRole(e, s => s)))).not.toContain("runaway_action_blocked");
      const model = appendRunawayGuidance([{ role: "user", content: "hello", timestamp: 1 }], "control");
      expect(extractEntryTextAndRole({ kind: "test", model } as never, s => s)?.text).toBe("hello");
    } finally { runHealth.close(); await harness.close(BG); }
  });
});

describe("Wave 4 external runaway guard", () => {
  const context = (kind: "antigravity" | "pi", pipe: ExternalDriverContext["pipe"]) => ({
    binding: { kind, envId: "local" }, executable: process.execPath, cwd: useTempDir(), servers: [],
    readOnly: true, prompt: "task", timeoutMs: 5000, pipe, permission: vi.fn(async () => "yes"),
    event: vi.fn(), activity: vi.fn(), session: vi.fn(), submitted: vi.fn(), complete: vi.fn(),
  } satisfies ExternalDriverContext);

  it("Pi correlates step events and aborts only real periodic deltas without replaying the prompt", async () => {
    let emit!: (frame: object) => void;
    const sent: string[] = [];
    const ctx = context("pi", async spec => {
      const exit = Promise.withResolvers<number>();
      emit = frame => spec.onStdout(Buffer.from(JSON.stringify(frame) + "\n"));
      return {
        exited: exit.promise, close: () => exit.resolve(0),
        write: data => {
          const { type, id } = JSON.parse(data);
          sent.push(type);
          emit({ type: "response", id, success: true, data: { model: { provider: "mock", id: "fixture" } } });
        },
      };
    });
    const { driver } = await connectPi(ctx, false, { stateDir: ctx.cwd, homeDir: ctx.cwd, sourceAgentDir: ctx.cwd + "/source" });
    try {
      for (let i = 1; i <= 3; i++) {
        emit({ type: "tool_execution_start", toolName: "read", args: { path: "file" }, toolCallId: String(i) });
        emit({ type: "tool_execution_end", result: "ENOENT", isError: true, toolCallId: String(i) });
      }
      expect(ctx.activity).toHaveBeenCalledTimes(1);
      const delta = (contentIndex: number) => emit({ type: "message_update", assistantMessageEvent: {
        type: "toolcall_delta", contentIndex, delta: "ab".repeat(4096),
      } });
      delta(0); delta(1);
      emit({ type: "message_start", message: { role: "assistant" } });
      delta(1);
      expect(ctx.complete).not.toHaveBeenCalled();
      delta(1);
      emit({ type: "agent_settled" });
      expect(ctx.complete).toHaveBeenCalledExactlyOnceWith("failed", expect.stringContaining("runaway_tool_input"));
      expect(sent).toEqual(["get_state", "prompt", "abort"]);
    } finally { await driver.cleanup?.(); }
  });

  it("agy deduplicates terminal updates, ignores rawInput as a delta and gates a matching permission only", async () => {
    const pipe = createFakeAcpPipe({ autoFinish: false });
    const ctx = context("antigravity", pipe.pipeFactory);
    const { driver } = await connectAcp(ctx);
    try {
      pipe.emitTool("write", { rawInput: { content: "x".repeat(20000) } });
      const action = { name: "read", rawInput: { path: "missing" } };
      for (let i = 1; i <= 12; i++) {
        pipe.emitTool("read", { ...action, toolCallId: String(i) });
        const end = { sessionUpdate: "tool_call_update", toolCallId: String(i), status: "failed", rawOutput: "ENOENT" };
        pipe.emitUpdate(end); pipe.emitUpdate(end);
        if (i === 2) expect(ctx.activity).not.toHaveBeenCalled();
      }
      expect(ctx.activity).toHaveBeenCalled();
      for (const id of ["blocked", "other"]) pipe.emit({ id, method: "session/request_permission", params: {
        sessionId: pipe.latestSessionId, toolCall: { ...action, toolCallId: id, ...(id === "other" && { rawInput: { path: "other" } }) },
        options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
      } });
      await waitFor(() => pipe.sent.some(m => m.id === "other"));
      expect(pipe.sent.find(m => m.id === "blocked")?.result).toMatchObject({
        outcome: { optionId: "no" }, _meta: { code: "runaway_action_blocked" },
      });
      expect(ctx.permission).toHaveBeenCalledTimes(1);
      expect(pipe.seenPrompts).toHaveLength(1);
      pipe.emitText("done"); pipe.emitFinish();
      await waitFor(() => ctx.complete.mock.calls.length);
      expect(ctx.complete.mock.calls[0]?.[0]).toBe("completed");
    } finally { driver.close(); }
  });

  it("loopback MCP blocks the 13th failed action before dispatch and keeps other tools available", async () => {
    const handler = vi.fn(async ({ args }) => {
      if (args.action === "members") throw new Error("ENOENT");
      return { ok: true };
    });
    const mcp = await startMainBrainMcp({
      runId: "r1", taskId: "t1", runEpoch: 1, cwd: useTempDir(), conversationId: 1, turnToken: "fixture", handler,
    });
    try {
      const call = async (id: number, action = "members") => {
        const response = await callMcpJsonRpc(mcp.server.url, mcp.server.headers[0]!.value, {
          jsonrpc: "2.0", id, method: "tools/call", params: { name: "kulo_tasks", arguments: { action } },
        });
        return (response.body.result as { content: { text: string }[] }).content.map(x => x.text);
      };
      for (let i = 1; i <= 12; i++) {
        const parts = await call(i);
        expect(parts).toHaveLength(i === 3 ? 2 : 1);
        if (i === 3) expect(JSON.parse(parts[1]!)).toMatchObject({ source: "runaway_guard" });
      }
      expect(JSON.parse((await call(13))[0]!)).toMatchObject({ code: "runaway_action_blocked" });
      expect(handler).toHaveBeenCalledTimes(12);
      expect(JSON.parse((await call(14, "environment"))[0]!)).toEqual({ ok: true });
    } finally { await mcp.close(); }
  });
});

it("a native warning bypasses the 10s heartbeat and reaches one MCP reply without entering the run receipt", async () => {
  const { ExternalAgentService } = await import("../packages/env/src/external-agents.js");
  const { ProjectDirectoryRegistry } = await import("../packages/env/src/project-directories.js");
  const rootDir = useTempDir(), states: string[] = [];
  const requested = Promise.withResolvers<import("./helpers/acp-harness.js").FakeAcpTurnContext>();
  const acp = createFakeAcpPipe({ onTurn: turn => requested.resolve(turn) });
  const service = new ExternalAgentService({
    rootDir, envId: "local", pipeFactory: acp.pipeFactory, mainBrainToolHandler: async () => ({ ok: true }),
    projectRegistry: new ProjectDirectoryRegistry({ deviceId: "local", filePath: rootDir + "/grants.json", scratchRoot: rootDir + "/scratch" }),
    onStreamDelta: d => { if (d.event?.type === "state") states.push(d.event.text); },
  });
  try {
    await service.request({
      operation: "run", taskId: "main-brain-conv-1", requestId: "transient", runEpoch: 1,
      binding: { kind: "antigravity", envId: "local", executable: process.execPath },
      readOnly: true, allowSubagents: false, prompt: "test", timeoutMs: 10000, cwd: "/",
      mainBrain: { mode: "main_brain", conversationId: 1, turnToken: "fixture", agentName: "kulo-main" },
    });
    const turn = await requested.promise;
    turn.emitThought("review");
    for (let i = 1; i <= 3; i++) turn.emitTool("read", {
      toolCallId: String(i), rawInput: { path: "missing" }, status: "failed", rawOutput: "ENOENT",
    });
    expect(states).toContain("Thinking...");
    expect(states.filter(text => text.includes("exact_action_repeat"))).toHaveLength(1);
    for (const id of [1, 2]) {
      const response = await callMcpJsonRpc(turn.mcpUrl!, turn.mcpAuth!, {
        jsonrpc: "2.0", id, method: "tools/call", params: { name: "kulo_tasks", arguments: { action: "members" } },
      });
      expect(JSON.stringify(response.body).includes("runaway_guard")).toBe(id === 1);
    }
    turn.emitText("done"); turn.finish();
    const receipt = await waitFor(async () => {
      const res = await service.request({ operation: "inspect", runId: "transient" });
      return res.type === "run" && res.run.state === "completed" && res.run;
    });
    expect(receipt.text).toBe("done");
    expect(JSON.stringify(receipt)).not.toContain("exact_action_repeat");
    expect(acp.seenPrompts).toHaveLength(1);
  } finally { await service.close(); }
});
