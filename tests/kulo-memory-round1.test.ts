import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import { AUTO_RECALL_MS, RAW_RAG_AUTO_RECALL_MS, RAW_RAG_EMBED_RECALL_MS } from "../packages/hub/src/auto-recall-budget.js";
import { AuthorizedHistoryIndex } from "../packages/hub/src/authorized-history-index.js";
import type { HistorySourceAccess } from "../packages/hub/src/authorized-history-access.js";
import { BuiltinMemoryStore } from "../packages/hub/src/builtin-memory-store.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { asksAboutHistory, historyQuery, naturalHistorySearch } from "../packages/hub/src/history-relevance.js";
import { hasAppleHealthPrivateMarkers } from "../packages/hub/src/living-summary.js";
import { createMainBrainAutoRecall } from "../packages/hub/src/main-brain-auto-recall.js";
import { createMainBrainMemoryBridge } from "../packages/hub/src/main-brain-memory-bridge.js";
import { stripJsonFence } from "../packages/hub/src/memory-helpers.js";
import { extractEntryTextAndRole, parseFlushExtraction } from "../packages/hub/src/memory-flush.js";
import { projectScopeKey } from "../packages/hub/src/main-brain-scope.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { createCustomModelEntry } from "../packages/hub/src/provider-connections.js";
import { chunkForRawRag, truncateNeighborSnippet } from "../packages/hub/src/rawrag-chunker.js";
import {
  LOCAL_EMBEDDING_PRESETS, LocalRawRagError, LocalRawRagRuntime,
} from "../packages/hub/src/rawrag-local-runtime.js";
import {
  detectEmbeddingProfile, filterAdaptiveVectorHits, formatDocForRerank, fuseRerankAndRrf,
  rankMemoryRerankHits, resolveVectorFloor, resolveVectorRelativeDrop,
} from "../packages/hub/src/rawrag-ranking.js";
import { createHubFixture, contentText, sendAndWait, textTurn } from "./helpers/hub-harness.js";
import { useTempDir } from "./helpers/temp-env.js";

const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function createPreparedPresetStub(stateDir: string, presetId: string): void {
  const preset = LOCAL_EMBEDDING_PRESETS.find((p) => p.id === presetId)!;
  const dir = path.join(stateDir, "cache", "rawrag-models", preset.id);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of preset.files) {
    const fd = fs.openSync(path.join(dir, f.localName), "w");
    fs.ftruncateSync(fd, f.bytes);
    fs.closeSync(fd);
  }
}

describe("Round 1 (R1.1) ONNX worker resilience, priority queue, soft timeout & budgets", () => {
  it("exports preserved AUTO_RECALL_MS=60 alongside RAW_RAG_AUTO_RECALL_MS=1500", () => {
    expect(AUTO_RECALL_MS).toBe(60);
    expect(RAW_RAG_AUTO_RECALL_MS).toBe(1_500);
    expect(RAW_RAG_EMBED_RECALL_MS).toBeGreaterThanOrEqual(300);
  });

  it("prioritizes interactive RPCs over background batches and survives softTimeoutMs without SIGKILL", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-r1-worker-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    createPreparedPresetStub(tmp, "local-e5-small");

    // Mock worker that logs execution order + PID and supports controlled delay via text prefix.
    const orderFile = path.join(tmp, "order.jsonl");
    const mockWorker = path.join(tmp, "mock-worker.mjs");
    fs.writeFileSync(mockWorker, `
import fs from "node:fs";
import readline from "node:readline";
const orderFile = ${JSON.stringify(orderFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on("line", (line) => {
  if (!line.trim()) return;
  chain = chain.then(async () => {
    const req = JSON.parse(line);
    if (req.op === "load") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, dim: 4, pid: process.pid }) + "\\n");
      return;
    }
    if (req.op === "embed") {
      const first = String(req.texts?.[0] ?? "");
      const m = first.match(/^delay:(\\d+):(.*)$/);
      const delayMs = m ? Number(m[1]) : 0;
      const label = m ? m[2] : first;
      fs.appendFileSync(orderFile, JSON.stringify({ pid: process.pid, inputType: req.inputType, label }) + "\\n");
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      const vecs = req.texts.map(() => [0.6, 0.8, 0, 0]);
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, dim: 4, vectors: vecs }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: "unknown" }) + "\\n");
  });
});
`, "utf8");

    const rt = new LocalRawRagRuntime({ stateDir: tmp, workerScript: mockWorker });
    cleanups.push(() => rt.close());

    // 1. Warm load, start a slow background RPC, wait until the worker begins it, then queue bg2 before fg1.
    await rt.embed("local-e5-small", ["warmup"], "query");
    const waitLog = async (substr: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(orderFile) && fs.readFileSync(orderFile, "utf8").includes(substr)) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for ${substr}`);
    };
    const bg1 = rt.embed("local-e5-small", ["delay:250:bg1"], "document");
    await waitLog('"bg1"');
    const bg2 = rt.embed("local-e5-small", ["bg2"], "document");
    await new Promise((r) => setTimeout(r, 25));
    const fg1 = rt.embed("local-e5-small", ["fg1"], "query");
    await Promise.all([bg1, bg2, fg1]);

    const entries = fs.readFileSync(orderFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { pid: number; label: string });
    const labels = entries.map((e) => e.label);
    expect(labels.indexOf("fg1")).toBeLessThan(labels.indexOf("bg2"));

    // 2. Soft timeout rejects with rawrag_caller_budget_exceeded, keeps worker PID alive, and delivers late vectors.
    let lateCaptured: Float32Array[] | undefined;
    await expect(
      rt.embed("local-e5-small", ["delay:140:slow-soft"], "query", {
        softTimeoutMs: 40,
        onLateVectors: (vecs) => { lateCaptured = vecs; },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof LocalRawRagError && err.code === "rawrag_caller_budget_exceeded");

    // Subsequent call after the slow one finishes should run on the SAME worker PID (no SIGKILL).
    const nextVecs = await rt.embed("local-e5-small", ["after-soft"], "query");
    expect(nextVecs).toHaveLength(1);
    expect(lateCaptured).toHaveLength(1);
    const allEntries = fs.readFileSync(orderFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { pid: number; label: string });
    const pids = new Set(allEntries.map((e) => e.pid));
    expect(pids.size).toBe(1);
  });

  it("does not trip RawRagService circuit breaker on soft budget timeout and populates query cache on late completion", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-r1-svc-soft-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const mockWorker = path.join(tmp, "mock-worker.mjs");
    const callLog = path.join(tmp, "calls.jsonl");
    fs.writeFileSync(mockWorker, `
import fs from "node:fs";
import readline from "node:readline";
const callLog = ${JSON.stringify(callLog)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on("line", (line) => {
  if (!line.trim()) return;
  chain = chain.then(async () => {
    const req = JSON.parse(line);
    if (req.op === "load") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, dim: 4 }) + "\\n");
      return;
    }
    if (req.op === "embed") {
      fs.appendFileSync(callLog, JSON.stringify({ texts: req.texts }) + "\\n");
      await new Promise((r) => setTimeout(r, 120));
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, dim: 4, vectors: req.texts.map(() => [0.6, 0.8, 0, 0]) }) + "\\n");
    }
  });
});
`, "utf8");

    const localRuntime = new LocalRawRagRuntime({ stateDir: tmp, workerScript: mockWorker });
    createPreparedPresetStub(tmp, "local-e5-small");
    const fx = await createHubFixture({ prefix: "kulo-r1-svc-" });
    const bm = fx.hub.memoryRuntime.builtinMemory;
    // Wire a RawRagService using the mock local runtime directly on the hub fixture's stores.
    const { RawRagService } = await import("../packages/hub/src/rawrag-service.js");
    const rag = new RawRagService({
      stateDir: tmp,
      getHarness: () => fx.hub.harness,
      store: bm.store,
      historyIndex: bm.history.index,
      redact: (t) => t,
      isMemoryActive: () => true,
      getClearEpoch: () => 0,
      localRuntime,
    });
    cleanups.push(() => rag.close());
    const init = await rag.getStateView();
    await rag.updateConfig({
      expectedRevision: init.config.revision,
      enabled: true,
      embedding: { source: "local", presetId: "local-e5-small" },
      rerank: null,
    });

    // Warm load first, then trigger soft deadline timeout on query embed.
    await rag.embedQueryForRecall("warm query", { timeoutMs: 2_000 });
    const missed = await rag.embedQueryForRecall("late cached query", { timeoutMs: 30, softDeadline: true });
    expect(missed).toBeUndefined();

    // Circuit breaker must stay closed (no degradedReason).
    const stateAfterSoft = await rag.getStateView();
    expect(stateAfterSoft.status.active).toBe(true);
    expect(stateAfterSoft.status.degradedReason).toBeUndefined();

    // Wait for late worker completion -> next call hits query cache without invoking worker again!
    await new Promise((r) => setTimeout(r, 180));
    const beforeCalls = fs.readFileSync(callLog, "utf8").trim().split("\n").length;
    const cached = await rag.embedQueryForRecall("late cached query", { timeoutMs: 5, softDeadline: true });
    const afterCalls = fs.readFileSync(callLog, "utf8").trim().split("\n").length;
    expect(cached?.queryVector).toBeDefined();
    expect(afterCalls).toBe(beforeCalls);
  });

  it("bounds interactive priority starvation, rejects queued embed on worker crash, and falls back to single-thread worker on load failure", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-r1-fair-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    createPreparedPresetStub(tmp, "local-e5-small");

    // 1. Fairness bound: background RPC runs after bounded consecutive interactive streak (not starved).
    const orderFile = path.join(tmp, "fair-order.jsonl");
    const fairWorker = path.join(tmp, "fair-worker.mjs");
    fs.writeFileSync(fairWorker, `
import fs from "node:fs";
import readline from "node:readline";
const orderFile = ${JSON.stringify(orderFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on("line", (line) => {
  if (!line.trim()) return;
  chain = chain.then(async () => {
    const req = JSON.parse(line);
    if (req.op === "load") {
      if (process.env.KULO_RAWRAG_WASM_THREADS !== "1" && !fs.existsSync(${JSON.stringify(path.join(tmp, "loaded-once"))})) {
        fs.writeFileSync(${JSON.stringify(path.join(tmp, "loaded-once"))}, "1");
        process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: "simulated threaded wasm init error" }) + "\\n");
        return;
      }
      fs.appendFileSync(orderFile, JSON.stringify({ op: "load", threads: process.env.KULO_RAWRAG_WASM_THREADS ?? "auto" }) + "\\n");
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, dim: 4 }) + "\\n");
      return;
    }
    if (req.op === "embed") {
      const label = String(req.texts?.[0] ?? "");
      fs.appendFileSync(orderFile, JSON.stringify({ op: "embed", label }) + "\\n");
      if (label === "crash-now") {
        await new Promise((r) => setTimeout(r, 40));
        process.exit(1);
      }
      if (label === "hold") await new Promise((r) => setTimeout(r, 200));
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, dim: 4, vectors: req.texts.map(() => [0.6, 0.8, 0, 0]) }) + "\\n");
    }
  });
});
`, "utf8");

    const rt = new LocalRawRagRuntime({ stateDir: tmp, workerScript: fairWorker });
    cleanups.push(() => rt.close());

    // First load simulates threaded WASM init failure -> runtime respawns fresh worker with KULO_RAWRAG_WASM_THREADS=1!
    await rt.embed("local-e5-small", ["warmup"], "query");
    const waitLog = async (substr: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(orderFile) && fs.readFileSync(orderFile, "utf8").includes(substr)) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for ${substr}`);
    };
    // Hold worker busy, enqueue 8 interactive + 1 background: fairness bound guarantees background runs before fg-7.
    const holdP = rt.embed("local-e5-small", ["hold"], "query");
    await waitLog('"hold"');
    const bgP = rt.embed("local-e5-small", ["bg-fair"], "document");
    const fgPs = Array.from({ length: 8 }, (_, i) => rt.embed("local-e5-small", [`fg-${i}`], "query"));
    await Promise.all([holdP, bgP, ...fgPs]);

    const log = fs.readFileSync(orderFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { op: string; label?: string; threads?: string });
    expect(log.find((e) => e.op === "load")?.threads).toBe("1");
    const embedLabels = log.filter((e) => e.op === "embed").map((e) => e.label);
    expect(embedLabels.indexOf("bg-fair")).toBeLessThan(embedLabels.indexOf("fg-7"));

    // Unexpected worker crash must reject queued non-load RPCs with rawrag_worker_stopped (not dispatch to unloaded slot).
    const crashP = rt.embed("local-e5-small", ["crash-now"], "query");
    await waitLog('"crash-now"');
    const queuedP = rt.embed("local-e5-small", ["queued-after-crash"], "query");
    await expect(crashP).rejects.toMatchObject({ code: "rawrag_worker_stopped" });
    await expect(queuedP).rejects.toMatchObject({ code: "rawrag_worker_stopped" });
  });
});

describe("Round 1 (R1.2) RawRAG cosine calibration, soft rerank fusion, and role-aware FTS", () => {
  it("calibrates e5 vs generic cosine floors and applies relative drop filtering", () => {
    expect(detectEmbeddingProfile({ presetMode: "e5" })).toBe("e5");
    expect(detectEmbeddingProfile({ modelId: "intfloat/multilingual-e5-small" })).toBe("e5");
    expect(detectEmbeddingProfile({ modelId: "BAAI/bge-m3" })).toBe("generic");
    expect(resolveVectorFloor("e5", true)).toBe(0.68);
    expect(resolveVectorFloor("e5", false)).toBe(0.75);
    expect(resolveVectorFloor("generic", true)).toBe(0.28);
    expect(resolveVectorFloor("generic", false)).toBe(0.38);

    const hits = [
      { id: 1, score: 0.90 },
      { id: 2, score: 0.80 },
      { id: 3, score: 0.72 },
    ];
    const kept = filterAdaptiveVectorHits(hits, {
      minCosine: 0.68, topK: 10, relativeDrop: resolveVectorRelativeDrop("e5", false),
    });
    expect(kept.map((h) => h.id)).toEqual([1, 2]);
    // Zero or negative topK must return empty array (never slice from end).
    expect(filterAdaptiveVectorHits(hits, { minCosine: 0.68, topK: 0 })).toEqual([]);
    expect(filterAdaptiveVectorHits(hits, { minCosine: 0.68, topK: -2 })).toEqual([]);
  });

  it("removes the 0.12 guillotine in search mode while keeping light 0.06 floor in evidence mode", () => {
    const merged = [
      { item: "a", rrf: 0.015, hasFts: false, role: "assistant" as const },
      { item: "b", rrf: 0.012, hasFts: false, role: "assistant" as const },
      { item: "c", rrf: 0.010, hasFts: true, role: "user" as const },
    ];
    const reranked = [
      { index: 0, score: 0.08 },
      { index: 1, score: 0.04 },
      { index: 2, score: 0.02 },
    ];
    expect(fuseRerankAndRrf(merged, reranked, { mode: "search", limit: 3 })).toEqual(["a", "b", "c"]);
    // In evidence mode, semantic-only b (0.04 < 0.06) is dropped while a (0.08 >= 0.06) and FTS hit c survive.
    expect(fuseRerankAndRrf(merged, reranked, { mode: "evidence", limit: 3 })).toEqual(["a", "c"]);
  });

  it("prepends [YYYY-MM-DD | role] without double-prefixing and breaks rerank near-ties by recency", () => {
    const ts = Date.UTC(2024, 2, 15);
    const formatted = formatDocForRerank("Caroline painted a sunrise", { createdAt: ts, role: "assistant" });
    expect(formatted).toBe("[2024-03-15 | assistant] Caroline painted a sunrise");
    expect(formatDocForRerank(formatted, { createdAt: ts, role: "assistant" })).toBe(formatted);

    const pool = [
      { id: "old", updatedAt: Date.UTC(2023, 0, 1), exactHit: false },
      { id: "new", updatedAt: Date.UTC(2024, 0, 1), exactHit: false },
      { id: "exact", updatedAt: Date.UTC(2022, 0, 1), exactHit: true },
    ];
    const ranked = rankMemoryRerankHits(pool, [
      { index: 0, score: 0.81 },
      { index: 1, score: 0.79 }, // within 0.04 -> newer wins!
      { index: 2, score: 0.10 },
    ], 2);
    expect(ranked.map((r) => r.id)).toEqual(["new", "exact"]);

    // Permutation invariance on chained near-ties A(0.85,100), B(0.82,200), C(0.79,300) (transitive cluster ordering).
    const items = [
      { id: "A", updatedAt: 100, score: 0.85 },
      { id: "B", updatedAt: 200, score: 0.82 },
      { id: "C", updatedAt: 300, score: 0.79 },
    ];
    const perms = [
      [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
    ];
    for (const p of perms) {
      const permPool = p.map((i) => ({ id: items[i]!.id, updatedAt: items[i]!.updatedAt }));
      const permScores = p.map((i, idx) => ({ index: idx, score: items[i]!.score }));
      expect(rankMemoryRerankHits(permPool, permScores, 3).map((r) => r.id)).toEqual(["B", "A", "C"]);
    }
  });

  it("unlocks assistant turns in FTS related() for 3rd-person queries while gating 1st-person claims", () => {
    const dir = useTempDir("r1-role-fts-");
    const index = new AuthorizedHistoryIndex(dir);
    cleanups.push(() => index.close());
    const src = { cid: 1, version: "v1", topic: {} } as HistorySourceAccess;
    index.write(src, 2, [
      { id: 1, start: 1, end: 2, createdAt: Date.UTC(2024, 4, 1), role: "user", text: "How is Caroline doing?" },
      { id: 2, start: 1, end: 2, createdAt: Date.UTC(2024, 4, 1) + 1000, role: "assistant", text: "Caroline moved to Seattle and opened a pottery studio." },
    ]);

    const qThird = historyQuery("where does caroline live and work?")!;
    expect(qThird.userClaim).toBe(false);
    expect(index.related([src], qThird, 5, new Set()).map((h) => h.eid)).toEqual([2]);

    const qFirst = historyQuery("which pottery studio did i open?")!;
    expect(qFirst.userClaim).toBe(true);
    expect(index.related([src], qFirst, 5, new Set())).toEqual([]);
  });
});

describe("Round 1 (R1.3) Enriched chunks, user_version migration, match-centered previews & adjacent read context", () => {
  it("enriches chunks with date/role and safe tail-anchored reply context while skipping trivial acks", () => {
    const ts = Date.UTC(2024, 6, 12);
    const enriched = chunkForRawRag("Yes, we named him Max!", {
      createdAt: ts, role: "assistant", prevTurnContext: "Did you adopt a golden retriever puppy?",
    });
    expect(enriched).toHaveLength(1);
    expect(enriched[0]!.text).toBe("[2024-07-12 | assistant] Yes, we named him Max! [Replying to: Did you adopt a golden retriever puppy?]");

    const ack = chunkForRawRag("好的，已记下", {
      createdAt: ts, role: "assistant", prevTurnContext: "明天早上去机场坐地铁",
    });
    expect(ack[0]!.text).toBe("[2024-07-12 | assistant] 好的，已记下");

    // UTF-16 surrogate pairs (emojis) must never be split by truncation or multi-chunk slicing.
    const emojiHeavy = "Yes, " + "a".repeat(158) + "🚀🎉🔥" + "b".repeat(400) + "🚀🎉🔥".repeat(80);
    const trunc = truncateNeighborSnippet(emojiHeavy, 160);
    expect(trunc.isWellFormed()).toBe(true);
    const chunks = chunkForRawRag(emojiHeavy, { createdAt: ts, role: "user", prevTurnContext: emojiHeavy });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const ch of chunks) expect(ch.text.isWellFormed()).toBe(true);
  });

  it("migrates legacy user_version to v5 preserving links and centers previewTexts on match position", () => {
    const dir = useTempDir("r1-v3-mig-");
    const file = path.join(dir, "authorized-history.sqlite");
    const src = { cid: 1, version: "v1", topic: {} } as HistorySourceAccess;
    const t0 = Date.UTC(2024, 1, 10, 9, 0, 0);
    const longMsg = "Yes, here is the full plan. " + "Intro paragraph about daily schedule. ".repeat(35)
      + "Secret target: Mount Rainier trailhead opens at 6am. "
      + "Trailing wrap-up remarks. ".repeat(20);
    const targetOffset = longMsg.indexOf("Mount Rainier");

    let index = new AuthorizedHistoryIndex(dir);
    index.write(src, 2, [
      { id: 1, start: 1, end: 1, createdAt: t0, role: "user", text: "What mountain trail did we plan?" },
      { id: 2, start: 2, end: 2, createdAt: t0 + 5_000, role: "assistant", text: longMsg },
    ]);
    const match = index.related([src], historyQuery("mount rainier trailhead?")!, 2, new Set())[0]!;
    const ref = index.link(match, 1, "personal", "pol", 0);

    // Match-centered preview picks the chunk containing Mount Rainier instead of offset 0.
    const previews = index.previewTexts([{ cid: 1, eid: 2, position: targetOffset }]);
    expect(previews.get(2)).toContain("Mount Rainier");
    index.close();

    // Downgrade to v2 with bare chunks and reopen to verify v5 backfill preserves links & enriches chunks.
    const rawDb = new DatabaseSync(file);
    rawDb.exec("UPDATE semantic_chunks SET text='stale bare chunk'; PRAGMA user_version = 2;");
    rawDb.close();

    index = new AuthorizedHistoryIndex(dir);
    expect(index.backfill()).toBe(false);
    expect(index.resolve(ref)).toMatchObject({ cid: 1, eid: 2 });
    const afterDb = new DatabaseSync(file);
    expect(Number(afterDb.prepare("PRAGMA user_version").get()?.user_version)).toBe(5);
    const chunk0 = afterDb.prepare("SELECT text, window_eids FROM semantic_chunks WHERE cid=1 AND eid=2 AND offset=0").get() as { text: string; window_eids: string };
    expect(chunk0.text).toContain("[2024-02-10 | assistant]");
    expect(chunk0.window_eids).toBe("[2]");
    const chunk1 = afterDb.prepare("SELECT text, window_eids FROM semantic_chunks WHERE cid=1 AND eid=1 AND offset=0").get() as { text: string; window_eids: string };
    expect(chunk1.text).toBe("[2024-02-10 | user] what mountain trail did we plan?");
    expect(chunk1.window_eids).toBe("[1]");
    afterDb.close();
    index.close();

    // Calling backfill() first on an already-v5 DB must lazily open and return false without rewriting semantic_chunks.
    const rawCheck = new DatabaseSync(file);
    rawCheck.exec("UPDATE semantic_chunks SET text='marker-v5-preserved' WHERE cid=1 AND eid=2 AND offset=0;");
    rawCheck.close();
    const freshV5 = new AuthorizedHistoryIndex(dir);
    expect(freshV5.backfill()).toBe(false);
    freshV5.close();
    const verifyV5 = new DatabaseSync(file);
    const preserved = verifyV5.prepare("SELECT text FROM semantic_chunks WHERE cid=1 AND eid=2 AND offset=0").get() as { text: string };
    expect(preserved.text).toBe("marker-v5-preserved");
    verifyV5.close();
  });

  it("keeps history.read text verbatim while returning authorized prevContext/nextContext neighbor snippets", async () => {
    const fx = await createHubFixture();
    const { hub } = fx;
    const history = hub.memoryRuntime.builtinMemory.history;
    const src = await hub.createTopic("Trip");
    const caller = await hub.createTopic("Ask");
    const t0 = Date.UTC(2024, 5, 1, 10, 0, 0);
    await hub.harness.commit(async (tx) => {
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "When does the Kyoto train depart?", attachments: [], createdAt: t0, projectScope: null },
        model: [{ role: "user", content: "When does the Kyoto train depart?", timestamp: t0 }],
      });
      await tx.appendEntry(assistant, src.conversationId as ConversationId, {
        data: {}, model: [{ ...textTurn("It leaves at 08:15 from Platform 4."), timestamp: t0 + 1_000 }],
      });
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "Great, I will meet Yuki at the south gate at 07:50.", attachments: [], createdAt: t0 + 2_000, projectScope: null },
        model: [{ role: "user", content: "Great, I will meet Yuki at the south gate at 07:50.", timestamp: t0 + 2_000 }],
      });
    }, BG);
    await history.drain();

    const search = await history.search(caller.conversationId, { query: "Platform 4" });
    expect(search.matches).toHaveLength(1);
    const page = await history.read(caller.conversationId, { ref: search.matches[0]!.ref });
    expect(page.text).toBe("It leaves at 08:15 from Platform 4.");
    expect(page.prevContext?.text).toContain("Kyoto train depart");
    expect(page.nextContext?.text).toContain("meet Yuki at the south gate");
  });
});

describe("Round 1 (R1.4) Cross-topic personal L2 visibility, event timestamps, secret guard & awake fix", () => {
  it("allows ungrouped personal callers to recall ungrouped topic memories while keeping project isolation & scopeFilter strict", async () => {
    const dir = useTempDir("r1-l2-vis-");
    const store = new BuiltinMemoryStore({ stateDir: dir });
    cleanups.push(() => store.close());

    await store.retain({
      callerRole: "router", bank: "private", scopeKind: "topic", topicId: "t-personal-1",
      source: "flush", sourceId: "f:1", evidenceLevel: "user_decision", category: "fact",
      content: "Caroline loves watercolor painting of sunsets", now: Date.UTC(2024, 3, 1),
    });
    await store.retain({
      callerRole: "router", bank: "private", scopeKind: "topic", topicId: "t-proj-a", projectId: "proj-a",
      source: "flush", sourceId: "f:2", evidenceLevel: "user_decision", category: "fact",
      content: "Project Alpha watercolor shader pipeline", now: Date.UTC(2024, 3, 2),
    });

    // Another ungrouped personal topic sees t-personal-1 (NOT proj-a).
    const crossPersonal = await store.recall("watercolor", {
      callerRole: "router", bank: "private", topicId: "t-personal-2",
    });
    expect(crossPersonal.map((h) => h.topicId)).toEqual(["t-personal-1"]);

    // Project caller NEVER sees ungrouped personal topic memory.
    const projCaller = await store.recall("watercolor painting sunsets", {
      callerRole: "router", bank: "private", projectId: "proj-a", topicId: "t-proj-other",
    });
    expect(projCaller.some((h) => h.topicId === "t-personal-1")).toBe(false);

    // Explicit scopeFilter="topic" or "global" remains strictly scoped.
    expect(await store.recall("watercolor", { callerRole: "router", bank: "private", topicId: "t-personal-2", scopeFilter: "topic" })).toEqual([]);
    expect(await store.recall("watercolor", { callerRole: "router", bank: "private", topicId: "t-personal-2", scopeFilter: "global" })).toEqual([]);

    // Deleted or moved-to-project topic is excluded immediately via resolveTopicState.
    expect(await store.recall("watercolor", {
      callerRole: "router", bank: "private", topicId: "t-personal-2",
      resolveTopicState: (tid) => (tid === "t-personal-1" ? { deleted: true } : undefined),
    })).toEqual([]);
    expect(await store.recall("watercolor", {
      callerRole: "router", bank: "private", topicId: "t-personal-2",
      resolveTopicState: (tid) => (tid === "t-personal-1" ? { deleted: false, projectId: "proj-a" } : undefined),
    })).toEqual([]);

    // Unauthorized project-B high cosine (0.99) must NEVER raise relativeDrop floor to suppress authorized project-A (0.78).
    const qVec = Float32Array.from([1, 0, 0, 0]);
    const projBVec = Float32Array.from([0.99, Math.sqrt(1 - 0.99 * 0.99), 0, 0]);
    const projAVec = Float32Array.from([0.78, Math.sqrt(1 - 0.78 * 0.78), 0, 0]);
    await store.retain({
      callerRole: "router", bank: "private", scopeKind: "project", projectId: "proj-b", topicId: "tb-vec",
      source: "tool", sourceId: "vec:pb", evidenceLevel: "user_decision", category: "fact",
      content: "Secret project B vector note", embedding: projBVec, embeddingModel: "rr:test", now: Date.UTC(2024, 4, 1),
    });
    await store.retain({
      callerRole: "router", bank: "private", scopeKind: "project", projectId: "proj-a", topicId: "ta-vec",
      source: "tool", sourceId: "vec:pa", evidenceLevel: "user_decision", category: "fact",
      content: "Authorized project A semantic note", embedding: projAVec, embeddingModel: "rr:test", now: Date.UTC(2024, 4, 1),
    });
    const vecRecall = await store.recall("unrelated lexical wording", {
      callerRole: "router", bank: "private", projectId: "proj-a", topicId: "ta-vec",
      queryVector: qVec, embeddingModel: "rr:test", minCosine: 0.68, relativeDrop: 0.14,
    });
    expect(vecRecall.map((h) => h.content)).toEqual(["Authorized project A semantic note"]);
  });

  it("extracts KuloUserEntry.data.createdAt, propagates anchor event timestamps, and blocks unsafe supersedesId", () => {
    const eventTs = Date.UTC(2023, 4, 8, 15, 30, 0);
    const extracted = extractEntryTextAndRole({
      id: 7 as never,
      conversationId: 1 as never,
      kind: KuloUserEntry.kind,
      data: { kuloContentVersion: 1, text: "I adopted a dog named Max yesterday.", createdAt: eventTs },
      model: [],
    } as never, (t) => t);
    expect(extracted?.timestamp).toBe(eventTs);

    const parsed = parseFlushExtraction({
      rawJson: `<think>extracting...</think>\n\`\`\`json\n{"items":[{"category":"fact","summary":"User adopted a dog named Max","anchorEntryId":7,"scope":"local","supersedesId":"sk-1234567890abcdef12345678"}]}\n\`\`\``,
      batch: [{ entryId: 7, role: "user", text: extracted!.text, timestamp: eventTs, charOffset: 0, isPartial: false }],
      conversationId: 1, topicId: "t1", redact: (t) => t, now: Date.UTC(2026, 0, 1),
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.records).toHaveLength(1);
      expect(parsed.records[0]!.createdAt).toBe(eventTs);
      expect(parsed.records[0]!.updatedAt).toBe(eventTs);
      expect(parsed.records[0]!.date).toBe("2023-05-08");
      expect(parsed.records[0]!.supersedesId).toBeUndefined();
    }
  });

  it("allows ordinary prose containing 'awake' while blocking structured sleep-stage awake markers", () => {
    expect(hasAppleHealthPrivateMarkers("I stayed awake until midnight finishing the book.")).toBe(false);
    expect(hasAppleHealthPrivateMarkers('{"sleep_stage":"awake","duration":120}')).toBe(true);
    expect(hasAppleHealthPrivateMarkers("total awake_sec=420")).toBe(true);
  });
});

describe("Round 1 (R1.5) Complementary auto-recall, asksAboutHistory, scope/mode defaults & Qwen thinking-off", () => {
  it("broadens asksAboutHistory for 3rd-person entity questions without triggering on greetings or commands", () => {
    expect(asksAboutHistory("What fields would Caroline pursue?")).toBe(true);
    expect(asksAboutHistory("Where does Melanie live?")).toBe(true);
    expect(asksAboutHistory("Good morning!")).toBe(false);
    expect(asksAboutHistory("Why?")).toBe(false);
    expect(asksAboutHistory("Fix the bug in auth.ts")).toBe(false);
    expect(asksAboutHistory("Remember that I prefer dark mode")).toBe(false);
    expect(naturalHistorySearch("What fields would Caroline pursue")).toBe(true);
  });

  it("combines history evidence and durable memory in both ACP and built-in auto-recall", async () => {
    const prompts: string[] = [];
    const fx = await createHubFixture({
      orchestrator: (ctx) => {
        prompts.push(ctx.messages.filter((m) => m.role === "user").map((m) => contentText(m.content)).join("\n---\n"));
        return "Got it.";
      },
    });
    const { hub } = fx;
    const bm = hub.memoryRuntime.builtinMemory;
    const src = await hub.createTopic("Past");
    const askTopic = await hub.createTopic("Current");
    await hub.harness.commit(async (tx) => {
      const now = Date.UTC(2024, 2, 10, 12, 0, 0);
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "Caroline signed up for the ceramic pottery workshop.", attachments: [], createdAt: now, projectScope: null },
        model: [{ role: "user", content: "Caroline signed up for the ceramic pottery workshop.", timestamp: now }],
      });
    }, BG);
    await bm.history.drain();
    await bm.store.retain({
      callerRole: "router", bank: "private", scopeKind: "topic", topicId: src.id,
      source: "flush", sourceId: "flush:combo:1", evidenceLevel: "user_decision", category: "fact",
      content: "Caroline prefers evening pottery sessions on Thursdays", now: Date.UTC(2024, 2, 10),
    });

    // Built-in orchestrator auto-recall delivers BOTH evidence and durable memory (non-XOR).
    await sendAndWait(hub, "What pottery workshop did Caroline sign up for?", { topicId: askTopic.id });
    const builtInPrompt = prompts.at(-1)!;
    expect(builtInPrompt).toContain("ceramic pottery workshop");
    expect(builtInPrompt).toContain("evening pottery sessions on Thursdays");

    // External ACP Main Brain auto-recall also delivers BOTH blocks.
    const acpTopic = await hub.createTopic("AcpAsk");
    let acpEntryId = 0;
    await hub.harness.commit(async (tx) => {
      const now = Date.now();
      acpEntryId = Number((await tx.appendEntry(KuloUserEntry, acpTopic.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "What pottery workshop did Caroline sign up for?", attachments: [], createdAt: now, projectScope: null },
        model: [{ role: "user", content: "What pottery workshop did Caroline sign up for?", timestamp: now }],
      })).id);
    }, BG);
    const autoRecall = createMainBrainAutoRecall({ harness: hub.harness, builtinMemory: bm });
    const combined = await autoRecall({ conversationId: acpTopic.conversationId, topicId: acpTopic.id, inputEntryIds: [acpEntryId] });
    expect(combined).toContain("ceramic pottery workshop");
    expect(combined).toContain("evening pottery sessions on Thursdays");
  });

  it("defaults omitted history_search scope to personal/project and runs ranked fallback when mode is omitted without ?", async () => {
    const fx = await createHubFixture();
    const { hub } = fx;
    const bm = hub.memoryRuntime.builtinMemory;
    const proj = {
      id: "proj-r1", name: "Proj R1", deviceId: "local", directoryId: "d-r1", workspaceDir: "/tmp/r1",
      revision: 1, grantRevision: 1, createdAt: 1, updatedAt: 1, notes: "",
    };
    await hub.harness.commit(async (tx) => { (await tx.doc(KuloProjectsDoc)).projects[proj.id] = proj; }, BG);

    const pSrc = await hub.createTopic("PersonalSource");
    const pAsk = await hub.createTopic("PersonalAsk");
    const projSrc = await hub.createTopic("ProjSource", BG, proj.id);
    const projAsk = await hub.createTopic("ProjAsk", BG, proj.id);
    const t0 = Date.UTC(2024, 4, 2);
    await hub.harness.commit(async (tx) => {
      await tx.appendEntry(KuloUserEntry, pSrc.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "Caroline enjoys ceramic pottery classes on weekends.", attachments: [], createdAt: t0, projectScope: null },
        model: [{ role: "user", content: "Caroline enjoys ceramic pottery classes on weekends.", timestamp: t0 }],
      });
      await tx.appendEntry(KuloUserEntry, projSrc.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "Deploy pipeline uses Canary-R1 blue-green rollout.", attachments: [], createdAt: t0, projectScope: projectScopeKey(proj) },
        model: [{ role: "user", content: "Deploy pipeline uses Canary-R1 blue-green rollout.", timestamp: t0 }],
      });
    }, BG);
    await bm.history.drain();

    const bridge = createMainBrainMemoryBridge({
      harness: hub.harness, builtinMemory: bm, history: hub.history, authorizedHistory: bm.history,
    });

    // Omitting scope + omitting ? on bag-of-keywords searches cross-topic personal scope and ranks matches.
    const personalRes = await bridge.historySearch(pAsk.conversationId, "Caroline ceramic sculpture workshop") as {
      matches: Array<{ excerpt: string }>; coverage: { scope: string };
    };
    expect(personalRes.coverage.scope).toBe("personal");
    expect(personalRes.matches[0]?.excerpt).toContain("ceramic pottery");

    // In a project topic, omitting scope defaults to project scope (never personal).
    const projectRes = await bridge.historySearch(projAsk.conversationId, "Canary-R1 rollout") as {
      matches: Array<{ excerpt: string }>; coverage: { scope: string };
    };
    expect(projectRes.coverage.scope).toBe("project");
    expect(projectRes.matches[0]?.excerpt).toContain("Canary-R1");

    // Explicit mode="keywords" still enforces strict ALL-words matching.
    const strictRes = await bm.history.search(pAsk.conversationId, { query: "Caroline ceramic sculpture workshop", mode: "keywords" });
    expect(strictRes.matches).toEqual([]);
  });

  it("strips <think> blocks in stripJsonFence and configures qwen-chat-template only for loopback Qwen3/4 models", () => {
    expect(stripJsonFence("<think>let me reason\nabout json</think>\n```json\n{\"items\":[]}\n```")).toBe('{"items":[]}');
    expect(stripJsonFence("<THINK>hidden</THINK>Here is the result: {\"ok\":true}")).toBe('{"ok":true}');

    const localQwen = createCustomModelEntry("kulo-gateway", "http://127.0.0.1:18742/v1", "openai-completions", { id: "Qwen3.5-35B-A3B-4bit" }, 65536);
    expect((localQwen as { compat?: { thinkingFormat?: string } }).compat?.thinkingFormat).toBe("qwen-chat-template");

    const remoteQwen = createCustomModelEntry("api-qwen", "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions", { id: "qwen3-32b" }, 65536);
    expect((remoteQwen as { compat?: { thinkingFormat?: string } }).compat?.thinkingFormat).toBeUndefined();

    const localOther = createCustomModelEntry("kulo-gateway", "http://127.0.0.1:11434/v1", "openai-completions", { id: "llama3.3:70b" }, 65536);
    expect((localOther as { compat?: { thinkingFormat?: string } }).compat?.thinkingFormat).toBeUndefined();
  });
});
