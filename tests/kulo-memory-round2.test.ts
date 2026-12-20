import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  AssistantEntry, ROOT_CONVERSATION_ID, defineEntry, type ConversationId, type JsonObject,
} from "@earendil-works/pi-durable";
import { validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { AuthorizedHistoryIndex } from "../packages/hub/src/authorized-history-index.js";
import type { HistorySourceAccess } from "../packages/hub/src/authorized-history-access.js";
import { BuiltinMemoryStore, rankAndFoldAuthorizedCandidates } from "../packages/hub/src/builtin-memory-store.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { asksAboutHistory, naturalHistorySearch } from "../packages/hub/src/history-relevance.js";
import {
  MAIN_BRAIN_HISTORY_LIMITS, dispatchMainBrainMemory, type MainBrainMemoryDeps,
} from "../packages/hub/src/main-brain-memory-bridge.js";
import type { MainBrainToolArgHelpers } from "../packages/hub/src/main-brain-tools.js";
import { FLUSH_SYSTEM_PROMPT, parseFlushExtraction } from "../packages/hub/src/memory-flush.js";
import {
  buildSafeFtsMatchQuery, englishWordForms,
} from "../packages/hub/src/memory-text-tokens.js";
import { buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import {
  diversifyByGroup, fuseRerankAndRrf, rankMemoryRerankHits,
} from "../packages/hub/src/rawrag-ranking.js";
import {
  WORKING_MEMORY_SUMMARY_MAX_CHARS, normalizeMemorySummary,
} from "../packages/hub/src/working-memory.js";
import { createHubFixture, contentText, sendAndWait, textTurn } from "./helpers/hub-harness.js";
import { useTempDir } from "./helpers/temp-env.js";

const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("Round 2 (R2.1) Shared stemming/token leaf & BuiltinMemoryStore inflectional recall", () => {
  it("expands regular inflections and common irregular verbs/nouns without dropping primary tokens", () => {
    expect(englishWordForms("replace")).toEqual(expect.arrayContaining(["replace", "replaced", "replacing", "replaces"]));
    expect(englishWordForms("replaced")).toEqual(expect.arrayContaining(["replaced", "replace", "replacing"]));
    expect(englishWordForms("wedding")).toEqual(expect.arrayContaining(["wedding", "weddings"]));
    expect(englishWordForms("weddings")).toEqual(expect.arrayContaining(["weddings", "wedding"]));
    expect(englishWordForms("wear")).toEqual(expect.arrayContaining(["wear", "wore", "worn", "wearing"]));
    expect(englishWordForms("wore")).toEqual(expect.arrayContaining(["wore", "wear", "worn", "wearing"]));
    expect(englishWordForms("bought")).toEqual(expect.arrayContaining(["bought", "buy", "buying"]));
    expect(englishWordForms("go")).toEqual(expect.arrayContaining(["go", "went", "gone", "going"]));
    expect(englishWordForms("children")).toEqual(expect.arrayContaining(["children", "child"]));
    expect(englishWordForms("people")).toEqual(expect.arrayContaining(["people", "person"]));

    // Long query with 16 distinct content words must keep EVERY primary word inside the 48-term cap
    const longQ = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa";
    const fts = buildSafeFtsMatchQuery(longQ, { expandEnglish: true })!;
    const terms = fts.split(" OR ");
    expect(terms.length).toBeLessThanOrEqual(48);
    expect(terms.length).toBeGreaterThan(16);
    for (const w of longQ.split(" ")) {
      expect(fts).toContain(`"${w}"`);
    }
    // Expanded query includes irregular & inflectional variants while default preserves exact raw tokens
    const wearExpanded = buildSafeFtsMatchQuery("What did I wear to the wedding?", { expandEnglish: true })!;
    expect(wearExpanded).toContain('"wore"');
    expect(wearExpanded).toContain('"worn"');
    expect(wearExpanded).toContain('"weddings"');
    expect(buildSafeFtsMatchQuery("What did I wear to the wedding?")).toBe('"wear" OR "wedding"');
  });

  it("matches irregular verbs and plural/tense variants in BuiltinMemoryStore with zero re-indexing", async () => {
    const dir = useTempDir("kulo-r2-stem-");
    const store = new BuiltinMemoryStore({ stateDir: dir });
    cleanups.push(() => store.close());
    const now = Date.UTC(2026, 5, 1);

    await store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "flush",
      sourceId: "s1", evidenceLevel: "user_decision", category: "fact", durability: "permanent",
      content: "User wore vintage white canvas sneakers to the gallery opening", now,
    });
    await store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "flush",
      sourceId: "s2", evidenceLevel: "user_decision", category: "fact", durability: "permanent",
      content: "User attended three summer weddings in Colorado", now,
    });
    await store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "flush",
      sourceId: "s3", evidenceLevel: "user_decision", category: "fact", durability: "permanent",
      content: "Replaced the kitchen espresso water filter last Tuesday", now,
    });
    await store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "flush",
      sourceId: "s4", evidenceLevel: "user_decision", category: "fact", durability: "permanent",
      content: "User drove a rented hatchback along the coast", now,
    });

    const r1 = await store.recall("What did I wear to the gallery?", { callerRole: "router", bank: "private", now });
    expect(r1.some((h) => h.content.includes("wore vintage white canvas sneakers"))).toBe(true);

    const r2 = await store.recall("Tell me about the Colorado wedding", { callerRole: "router", bank: "private", now });
    expect(r2.some((h) => h.content.includes("three summer weddings"))).toBe(true);

    const r3 = await store.recall("Did I replace the espresso water filter?", { callerRole: "router", bank: "private", now });
    expect(r3.some((h) => h.content.includes("Replaced the kitchen espresso water filter"))).toBe(true);

    const r4 = await store.recall("What car did I drive along the coast?", { callerRole: "router", bank: "private", now });
    expect(r4.some((h) => h.content.includes("drove a rented hatchback"))).toBe(true);
  });
});

describe("Round 2 (R2.2) 2-Stage Per-Session Diversity, Bag-of-Keywords Search & 1024c Non-Phrase Limit", () => {
  it("diversifyByGroup balances multi-group results and losslessly backfills single-group overflow", () => {
    const multi = [
      { id: "a1", cid: 1 }, { id: "a2", cid: 1 }, { id: "a3", cid: 1 }, { id: "a4", cid: 1 },
      { id: "b1", cid: 2 }, { id: "b2", cid: 2 }, { id: "c1", cid: 3 }, { id: "c2", cid: 3 },
    ];
    expect(diversifyByGroup(multi, (x) => x.cid, { maxPerGroup: 2, limit: 6 }).map((x) => x.id))
      .toEqual(["a1", "a2", "b1", "b2", "c1", "c2"]);

    // Single group -> 100% lossless overflow backfill in exact ranked order
    const single = [{ id: "a1", cid: 1 }, { id: "a2", cid: 1 }, { id: "a3", cid: 1 }, { id: "a4", cid: 1 }, { id: "a5", cid: 1 }];
    expect(diversifyByGroup(single, (x) => x.cid, { maxPerGroup: 2, limit: 5 }).map((x) => x.id))
      .toEqual(["a1", "a2", "a3", "a4", "a5"]);

    // Mixed partial overflow: promotes rare group before filling remaining slots from dominant group
    const skewed = [
      { id: "a1", cid: 1 }, { id: "a2", cid: 1 }, { id: "a3", cid: 1 }, { id: "a4", cid: 1 }, { id: "b1", cid: 2 },
    ];
    expect(diversifyByGroup(skewed, (x) => x.cid, { maxPerGroup: 2, limit: 5 }).map((x) => x.id))
      .toEqual(["a1", "a2", "b1", "a3", "a4"]);

    expect(diversifyByGroup(multi, (x) => x.cid, { maxPerGroup: 2, limit: 0 })).toEqual([]);
  });

  it("fuseRerankAndRrf applies per-group cap in search mode without dropping single-session hits", () => {
    const merged = [
      { item: { id: "s1-1", cid: 1 }, rrf: 0.02, hasFts: true, role: "user" as const },
      { item: { id: "s1-2", cid: 1 }, rrf: 0.019, hasFts: true, role: "user" as const },
      { item: { id: "s1-3", cid: 1 }, rrf: 0.018, hasFts: true, role: "user" as const },
      { item: { id: "s1-4", cid: 1 }, rrf: 0.017, hasFts: true, role: "user" as const },
      { item: { id: "s2-1", cid: 2 }, rrf: 0.015, hasFts: false, role: "user" as const },
      { item: { id: "s3-1", cid: 3 }, rrf: 0.014, hasFts: false, role: "user" as const },
    ];
    const reranked = [
      { index: 0, score: 0.95 }, { index: 1, score: 0.92 }, { index: 2, score: 0.90 },
      { index: 3, score: 0.88 }, { index: 4, score: 0.72 }, { index: 5, score: 0.70 },
    ];
    const out = fuseRerankAndRrf(merged, reranked, {
      mode: "search", limit: 4, getGroupKey: (x) => x.cid, maxPerGroup: 2,
    });
    expect(out.map((x) => x.id)).toEqual(["s1-1", "s1-2", "s2-1", "s3-1"]);
  });

  it("applies Stage 1 vectorSearch pre-rerank per-session diversity in AuthorizedHistoryIndex", () => {
    const dir = useTempDir("kulo-r2-vec-div-");
    const index = new AuthorizedHistoryIndex(dir);
    cleanups.push(() => index.close());

    const mkSource = (cid: number): HistorySourceAccess => ({ cid, version: `v${cid}`, topic: {} } as HistorySourceAccess);
    const sources = [1, 2, 3, 4, 5, 6].map(mkSource);
    const now = Date.UTC(2026, 4, 1);

    // Session 1 has 8 dense turns with very high cosine; sessions 2..6 have 1 turn each slightly lower
    const s1Items = Array.from({ length: 8 }, (_, i) => ({
      id: 100 + i, start: 100 + i, end: 100 + i, createdAt: now + i * 1000,
      text: `Road trip stop detail number ${i}`, role: "user" as const,
    }));
    index.write(sources[0]!, 108, s1Items);
    for (let s = 2; s <= 6; s++) {
      index.write(sources[s - 1]!, s * 100 + 1, [{
        id: s * 100 + 1, start: s * 100 + 1, end: s * 100 + 1, createdAt: now + s * 10_000,
        text: `Another trip note from session ${s}`, role: "user" as const,
      }]);
    }

    const pending = index.pendingChunks("m1", 50);
    // Query vector is [1, 0]. Session 1 chunks get ~0.99..0.95; Sessions 2..6 get ~0.90
    const vectors = pending.map((ch, idx) => {
      const cos = ch.cid === 1 ? 0.99 - (idx % 8) * 0.004 : 0.90;
      const sin = Math.sqrt(Math.max(0, 1 - cos * cos));
      return { id: ch.id, cid: ch.cid, version: ch.version, vector: new Float32Array([cos, sin]) };
    });
    index.putChunkVectors("m1", vectors);

    const hits = index.vectorSearch(sources, new Float32Array([1, 0]), "m1", {
      limit: 8, minCosine: 0.68, relativeDrop: 0.18,
    });
    expect(hits).toHaveLength(8);
    const cids = hits.map((h) => h.cid);
    // Stage 1 caps dense session 1 to 4 out of 8 slots so sessions 2..6 are NOT crowded out!
    expect(cids.filter((c) => c === 1).length).toBeLessThanOrEqual(4);
    expect(new Set(cids).size).toBeGreaterThanOrEqual(5);
  });

  it("caps single-topic dominance in ungrouped personal BuiltinMemoryStore recall while staying lossless on one topic", () => {
    const now = Date.UTC(2026, 5, 1);
    const mkRow = (id: string, topicId: string, content: string) => ({
      id, bank: "private" as const, scope_kind: "topic" as const, project_id: null, topic_id: topicId,
      category: "fact" as const, durability: "permanent" as const, evidence_level: "user_decision" as const,
      importance: 0.7, content, content_hash: `h-${id}`, embedding: null, created_at: now, updated_at: now,
    });
    const rows = [
      mkRow("t1-1", "t1", "Topic 1 fact A"),
      mkRow("t1-2", "t1", "Topic 1 fact B"),
      mkRow("t1-3", "t1", "Topic 1 fact C"),
      mkRow("t1-4", "t1", "Topic 1 fact D"),
      mkRow("t2-1", "t2", "Topic 2 fact A"),
      mkRow("t3-1", "t3", "Topic 3 fact A"),
    ];
    const ftsRankMap = new Map(rows.map((r, i) => [r.id, i + 1]));
    const ranked = rankAndFoldAuthorizedCandidates({
      rows, ftsRankMap, vecRankMap: new Map(), exactHitIds: new Set(),
      effectiveProjectById: new Map(), callerRole: "router", bank: "private", limit: 4, now,
    });
    expect(ranked.map((h) => h.id)).toEqual(["t1-1", "t1-2", "t2-1", "t3-1"]);

    // Single topic only -> lossless backfill fills all 4 slots
    const singleRows = rows.slice(0, 4);
    const singleRanked = rankAndFoldAuthorizedCandidates({
      rows: singleRows, ftsRankMap, vecRankMap: new Map(), exactHitIds: new Set(),
      effectiveProjectById: new Map(), callerRole: "router", bank: "private", limit: 4, now,
    });
    expect(singleRanked.map((h) => h.id)).toEqual(["t1-1", "t1-2", "t1-3", "t1-4"]);
  });

  it("treats 3+ word bag-of-keywords queries as naturalHistorySearch while preserving 1-2 word and explicit modes", async () => {
    expect(naturalHistorySearch("three road trip destinations driving hours")).toBe(true);
    expect(naturalHistorySearch("Caroline girlfriend partner dating single")).toBe(true);
    expect(naturalHistorySearch("募捐 晚会")).toBe(false);
    expect(naturalHistorySearch("telescope attic")).toBe(false);
    expect(naturalHistorySearch("a b")).toBe(false);

    const { hub } = await createHubFixture();
    const history = hub.memoryRuntime.builtinMemory.history;
    const src = await hub.createTopic("Trips");
    const caller = await hub.createTopic("Lookup");
    const ts = Date.UTC(2026, 2, 10);
    await hub.harness.commit(async (tx) => {
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "My road trip destination was Moab and it took six hours.", attachments: [], createdAt: ts, projectScope: null },
        model: [{ role: "user", content: "My road trip destination was Moab and it took six hours.", timestamp: ts }],
      });
      await tx.appendEntry(assistant, src.conversationId as ConversationId, { data: {}, model: [textTurn("Nice trip!")] });
    }, BG);
    await history.drain();

    // Omitted mode with 3+ word bag-of-keywords matches via ranked OR-concept `related()` (user turn ranked first)
    const ranked = await history.search(caller.conversationId, {
      query: "three road trip destinations driving hours",
      scope: "personal",
    });
    expect(ranked.matches.length).toBeGreaterThanOrEqual(1);
    expect(ranked.matches[0]!.role).toBe("user");
    expect(ranked.matches[0]!.excerpt).toContain("Moab");

    // Explicit mode="keywords" still strictly requires ALL words
    const strict = await history.search(caller.conversationId, {
      query: "three road trip destinations driving hours",
      scope: "personal",
      mode: "keywords",
    });
    expect(strict.matches).toEqual([]);
  });

  it("allows up to 1024-char natural history_search queries while keeping mode='phrase' capped at 256 chars", async () => {
    const { hub } = await createHubFixture();
    const history = hub.memoryRuntime.builtinMemory.history;
    const src = await hub.createTopic("LongQuery");
    const caller = await hub.createTopic("Caller");
    const ts = Date.UTC(2026, 2, 15);
    await hub.harness.commit(async (tx) => {
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "The observatory telescope is calibrated for Jupiter.", attachments: [], createdAt: ts, projectScope: null },
        model: [{ role: "user", content: "The observatory telescope is calibrated for Jupiter.", timestamp: ts }],
      });
      await tx.appendEntry(assistant, src.conversationId as ConversationId, { data: {}, model: [textTurn("Noted.")] });
    }, BG);
    await history.drain();

    const longNatural = `${"context ".repeat(38)}Which planet is the observatory telescope calibrated for?`;
    expect(longNatural.length).toBeGreaterThan(256);
    expect(longNatural.length).toBeLessThanOrEqual(1024);

    // AuthorizedHistory.search: accepts 350c natural, rejects 1025c, rejects 257c phrase, accepts 256c phrase
    const okRes = await history.search(caller.conversationId, { query: longNatural, scope: "personal" });
    expect(okRes.matches.some((m) => m.excerpt.includes("Jupiter"))).toBe(true);
    await expect(history.search(caller.conversationId, { query: "a ".repeat(513), scope: "personal" }))
      .rejects.toMatchObject({ status: 400 });
    await expect(history.search(caller.conversationId, { query: "a".repeat(257), mode: "phrase", scope: "personal" }))
      .rejects.toMatchObject({ status: 400 });
    const okPhrase = await history.search(caller.conversationId, { query: "a".repeat(256), mode: "phrase", scope: "personal" });
    expect(okPhrase.matches).toEqual([]);

    // Loopback MCP validator + MainBrainMemoryBridge parity
    expect(MAIN_BRAIN_HISTORY_LIMITS.maxNaturalQueryChars).toBe(1024);
    expect(MAIN_BRAIN_HISTORY_LIMITS.maxQueryChars).toBe(256);
    expect(validateMainBrainToolArguments("kulo_memory", { action: "history_search", query: longNatural })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_memory", { action: "history_search", query: "x".repeat(1025) })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_memory", { action: "history_search", mode: "phrase", query: "x".repeat(257) })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_memory", { action: "history_search", mode: "phrase", query: "x".repeat(256) })).toBe(true);

    const seenQueries: string[] = [];
    const deps: MainBrainMemoryDeps = {
      memoryRecall: async () => ({}),
      memoryRetain: async () => ({}),
      historySearch: async (_cid, q) => { seenQueries.push(q); return { matches: [] }; },
      redact: (t) => t,
    };
    const h: MainBrainToolArgHelpers = {
      badArg: (msg) => { throw new Error(msg); },
      argsObj: (v) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {}),
      reqText: (v, _label, max) => {
        if (typeof v !== "string" || !v.trim() || v.length > max) throw new Error(`bad text (max ${max})`);
        return v.trim();
      },
      optText: (v, _label, max) => {
        if (v === undefined) return undefined;
        if (typeof v !== "string" || v.length > max) throw new Error(`bad opt text (max ${max})`);
        return v.trim() || undefined;
      },
      optBool: (v) => (typeof v === "boolean" ? v : undefined),
      optInt: (v) => (typeof v === "number" ? v : undefined),
      optStrArr: () => undefined,
    };
    await dispatchMainBrainMemory(deps, { action: "history_search", query: longNatural }, { conversationId: 1, topicId: "t" }, h, () => { throw new Error("secret"); });
    expect(seenQueries).toEqual([longNatural]);
    await expect(dispatchMainBrainMemory(
      deps, { action: "history_search", mode: "phrase", query: "x".repeat(257) }, { conversationId: 1, topicId: "t" }, h, () => { throw new Error("secret"); },
    )).rejects.toThrow();
  });
});

describe("Round 2 (R2.3) Implicit Preference Auto-Recall & L2 Rerank Precision Gating", () => {
  it("matches implicit personalized advice prompts without triggering on coding, chitchat, or remember commands", () => {
    expect(asksAboutHistory("Can you suggest accessories for my photography setup?")).toBe(true);
    expect(asksAboutHistory("I am planning another theme park weekend; any suggestions?")).toBe(true);
    expect(asksAboutHistory("I want ways to stay connected with my remote colleagues.\nAny suggestions?")).toBe(true);
    expect(asksAboutHistory("Can you recommend podcasts to complement my daily commute?")).toBe(true);
    expect(asksAboutHistory("能给我推荐一些适合我平时通勤听的播客吗？")).toBe(true);
    expect(asksAboutHistory("我最近想再买个镜头，有什么建议")).toBe(true);

    // Non-history coding/math/chitchat/remember commands must stay false
    expect(asksAboutHistory("Refactor this TypeScript helper function.")).toBe(false);
    expect(asksAboutHistory("Good morning!")).toBe(false);
    expect(asksAboutHistory("Thanks for your help!")).toBe(false);
    expect(asksAboutHistory("Remember that I prefer tea over coffee.")).toBe(false);
    expect(asksAboutHistory("记住我以后推荐咖啡不要加糖")).toBe(false);
  });

  it("rankMemoryRerankHits enforces minScore precision floor while always preserving exactHit items", () => {
    const pool = [
      { id: "noise1", exactHit: false, updatedAt: 100 },
      { id: "noise2", exactHit: false, updatedAt: 200 },
      { id: "exact1", exactHit: true, updatedAt: 50 },
    ];
    // All low scores -> non-exact filtered out, exactHit still preserved
    const onlyExact = rankMemoryRerankHits(
      pool,
      [{ index: 0, score: 0.04 }, { index: 1, score: 0.08 }, { index: 2, score: 0.02 }],
      3,
      { minScore: 0.15 },
    );
    expect(onlyExact.map((h) => h.id)).toEqual(["exact1"]);

    // No exact hits and all below minScore -> cleanly returns [] instead of falling back to pool
    const allFiltered = rankMemoryRerankHits(
      pool.slice(0, 2),
      [{ index: 0, score: 0.05 }, { index: 1, score: 0.09 }],
      2,
      { minScore: 0.15 },
    );
    expect(allFiltered).toEqual([]);

    // Mixed relevant & irrelevant -> keeps only >= 0.15
    const mixed = rankMemoryRerankHits(
      pool.slice(0, 2),
      [{ index: 0, score: 0.05 }, { index: 1, score: 0.72 }],
      2,
      { minScore: 0.15 },
    );
    expect(mixed.map((h) => h.id)).toEqual(["noise2"]);
  });

  it("precision-gates L2 auto-recall via rerankHits on non-history prompts while surfacing preferences on advice prompts", async () => {
    const reqs: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const fx = await createHubFixture({
      orchestrator: (ctx) => {
        reqs.push({ messages: ctx.messages as Array<{ role: string; content: unknown }> });
        return "Done.";
      },
    });
    const bm = fx.hub.memoryRuntime.builtinMemory;
    const now = Date.UTC(2026, 5, 1);

    await bm.store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "flush",
      sourceId: "pref:photo:1", evidenceLevel: "user_decision", category: "fact", durability: "permanent",
      content: "User shoots street photography with a Fujifilm X100VI camera and prefers lightweight straps", now,
    });
    await bm.store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "flush",
      sourceId: "pref:code:1", evidenceLevel: "user_decision", category: "fact", durability: "permanent",
      content: "User wrote a weekend helper script in Python for sorting recipes", now,
    });

    // Stub RawRAG active with controlled rerank scores
    const rerankCalls: Array<{ query: string; minScore?: number }> = [];
    bm.rawRag.isEnabled = () => true;
    bm.rawRag.hasRerank = () => true;
    bm.rawRag.embedQueryForRecall = async () => undefined;
    bm.rawRag.rerankMemoryHits = async (query, hits, limit, opts) => {
      rerankCalls.push({ query, minScore: opts?.minScore });
      const scores = hits.map((h, index) => ({
        index,
        score: query.includes("photography") && h.content.includes("Fujifilm") ? 0.91 : 0.02,
      }));
      return rankMemoryRerankHits(hits, scores, limit, opts?.minScore !== undefined ? { minScore: opts.minScore } : undefined);
    };

    // 1. Unrelated coding prompt (`!asksAboutHistory`) -> receives minScore=0.15 and injects ZERO spurious L2 memories!
    const tCode = await fx.hub.createTopic("Coding");
    await sendAndWait(fx.hub, "Refactor this Python helper script for better typing.", { topicId: tCode.id });
    const codeReq = reqs.at(-1)!;
    const codeUserMsgs = codeReq.messages.filter((m) => m.role === "user").map((m) => contentText(m.content));
    expect(codeUserMsgs.some((t) => t.includes("[KULO_MEMORY_CONTEXT builtin-router:"))).toBe(false);
    expect(rerankCalls.at(-1)?.minScore).toBe(0.15);

    // 2. Implicit personalized advice prompt (`asksAboutHistory === true`) -> minScore is undefined and surfaces Fujifilm preference!
    const tPref = await fx.hub.createTopic("PhotoAdvice");
    await sendAndWait(fx.hub, "Can you suggest accessories for my photography setup?", { topicId: tPref.id });
    const prefReq = reqs.at(-1)!;
    const prefUserMsgs = prefReq.messages.filter((m) => m.role === "user").map((m) => contentText(m.content));
    expect(prefUserMsgs.some((t) => t.includes("[KULO_MEMORY_CONTEXT builtin-router:") && t.includes("Fujifilm X100VI"))).toBe(true);
    expect(rerankCalls.find((c) => c.query.includes("photography"))?.minScore).toBeUndefined();
  });
});

describe("Round 2 (R2.4) Cross-Session Semantic Superseding & Gentler Freshness Decay", () => {
  it("validates supersedesId against validSupersedesIds and raises per-batch extraction cap to 32", () => {
    const batch = [{ entryId: 5, role: "user" as const, text: "Updated camera trips to 5.", timestamp: 1_700_000_000_000, charOffset: 0, isPartial: false }];
    const allowed = new Set(["mem-real-123"]);
    const parsed = parseFlushExtraction({
      rawJson: JSON.stringify({
        items: [
          { category: "fact", summary: "User has taken Canon camera on 5 trips", anchorEntryId: 5, scope: "global", supersedesId: "mem-real-123" },
          { category: "fact", summary: "Hallucinated target should be stripped", anchorEntryId: 5, scope: "local", supersedesId: "mem-hallucinated-999" },
        ],
      }),
      batch, conversationId: 1, topicId: "t1", redact: (t) => t, validSupersedesIds: allowed,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.records[0]!.supersedesId).toBe("mem-real-123");
      expect(parsed.records[1]!.supersedesId).toBeUndefined();
    }

    // 32 items accepted (was 24)
    const many = Array.from({ length: 35 }, (_, i) => ({
      category: "fact", summary: `Distinct durable personal fact number ${i + 1}`, anchorEntryId: 5, scope: "local",
    }));
    const parsedMany = parseFlushExtraction({
      rawJson: JSON.stringify({ items: many }),
      batch, conversationId: 1, topicId: "t1", redact: (t) => t,
    });
    expect(parsedMany.ok && parsedMany.records.length).toBe(32);
  });

  it("queries cross-session memory.sqlite records during flush and supersedes outdated running totals end-to-end", async () => {
    const flushPrompts: string[] = [];
    let seededMemoryId = "";
    const fx = await createHubFixture({
      ambient: (ctx) => {
        const userContent = ctx.messages.filter((m) => m.role === "user").map((m) => contentText(m.content)).join("\n");
        flushPrompts.push(userContent);
        const idMatch = userContent.match(/- id=([^\s]+) \[[^\]]*\] User has taken Canon EOS 80D camera on 3 trips/);
        const targetId = idMatch?.[1] ?? "nonexistent-id";
        return JSON.stringify({
          items: [
            {
              category: "fact",
              summary: "User has taken Canon EOS 80D camera on 5 trips in total",
              anchorEntryId: Number(userContent.match(/\[entry#(\d+)/)?.[1] ?? 1),
              scope: "global",
              status: "active",
              supersedesId: targetId,
            },
          ],
        });
      },
    });
    const bm = fx.hub.memoryRuntime.builtinMemory;

    // Seed Session 1 record directly in memory.sqlite (NOT present in Session 2's working memory bucket!)
    const retained = await bm.store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "flush",
      sourceId: "flush:session1:camera:v1", evidenceLevel: "user_decision", category: "fact", durability: "permanent",
      content: "User has taken Canon EOS 80D camera on 3 trips",
      now: Date.UTC(2026, 1, 10, 12, 0, 0),
    });
    seededMemoryId = retained.id;

    // Session 2 updates the running total and runs flush
    const s2 = await fx.hub.createTopic("Camera Update");
    const ts2 = Date.UTC(2026, 3, 20, 15, 0, 0);
    const entryId = await fx.hub.harness.commit(async (tx) => {
      const e = await tx.appendEntry(KuloUserEntry, s2.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "I just got back from two more vacations with my Canon EOS 80D camera, bringing it to 5 trips total.", attachments: [], createdAt: ts2, projectScope: null },
        model: [{ role: "user", content: "I just got back from two more vacations with my Canon EOS 80D camera, bringing it to 5 trips total.", timestamp: ts2 }],
      });
      await tx.appendEntry(assistant, s2.conversationId as ConversationId, { data: {}, model: [textTurn("Five trips is awesome!")] });
      return Number(e.id);
    }, BG);

    const status = await fx.hub.memoryRuntime.scheduleForArchive(s2.conversationId, entryId + 1, BG);
    expect(["scheduled", "merged_pending"]).toContain(status);

    // Wait for background flush task + outbox drain to finish
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const hits = await bm.store.recall("Canon EOS 80D camera trips", { callerRole: "router", bank: "private" });
      if (hits.some((h) => h.content.includes("5 trips"))) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Flush prompt MUST have surfaced the cross-session memory.sqlite record with its real ID & date
    expect(flushPrompts.some((p) => p.includes(`id=${seededMemoryId}`) && p.includes("2026-02-10") && p.includes("3 trips"))).toBe(true);

    // Old "3 trips" record MUST now be marked superseded, leaving ONLY the updated "5 trips" active!
    const finalHits = await bm.store.recall("Canon EOS 80D camera trips", { callerRole: "router", bank: "private" });
    expect(finalHits.map((h) => h.content)).toEqual(["User has taken Canon EOS 80D camera on 5 trips in total"]);
  });

  it("relaxes temporary durability decay to 180d (floor 0.82) and disables age decay when date bounds are set", () => {
    const DAY = 86_400_000;
    const now = Date.UTC(2026, 6, 1);
    const makeRow = (id: string, durability: "permanent" | "temporary", updatedAt: number) => ({
      id, bank: "private" as const, scope_kind: "global" as const, project_id: null, topic_id: null,
      category: "fact" as const, durability, evidence_level: "user_decision" as const,
      importance: 0.7, content: `Fact ${id}`, content_hash: `hash-${id}`, embedding: null,
      created_at: updatedAt, updated_at: updatedAt,
    });
    const perm = makeRow("perm", "permanent", now);
    const oldTemp = makeRow("temp-old", "temporary", now - 365 * DAY);
    const ftsRankMap = new Map([["perm", 1], ["temp-old", 1]]);

    // Without date bounds: 365-day old temporary row hits the gentle 0.82 floor (ratio === 0.82)
    const noBounds = rankAndFoldAuthorizedCandidates({
      rows: [perm, oldTemp], ftsRankMap, vecRankMap: new Map(), exactHitIds: new Set(),
      effectiveProjectById: new Map(), callerRole: "router", bank: "private", limit: 2, now,
    });
    const permScore = noBounds.find((h) => h.id === "perm")!.score;
    const tempScore = noBounds.find((h) => h.id === "temp-old")!.score;
    expect(tempScore / permScore).toBeCloseTo(0.82, 4);

    // With date bounds: temporary row has full 1.0 freshness weight (ratio === 1.0)
    const withBounds = rankAndFoldAuthorizedCandidates({
      rows: [perm, oldTemp], ftsRankMap, vecRankMap: new Map(), exactHitIds: new Set(),
      effectiveProjectById: new Map(), callerRole: "router", bank: "private", limit: 2, now, hasDateBounds: true,
    });
    expect(withBounds.find((h) => h.id === "temp-old")!.score).toBeCloseTo(withBounds.find((h) => h.id === "perm")!.score, 6);
  });
});

describe("Round 2 (R2.5) Upgraded Flush Prompt, Working Memory 280c Cap & Bounded Multi-Hop Guidance", () => {
  it("raises WORKING_MEMORY_SUMMARY_MAX_CHARS to 280 safely without splitting UTF-16 surrogate pairs", () => {
    expect(WORKING_MEMORY_SUMMARY_MAX_CHARS).toBe(280);
    const exact260 = "a".repeat(260);
    expect(normalizeMemorySummary(exact260)).toBe(exact260);
    const withEmojiAtBoundary = `${"x".repeat(279)}🚀tail`;
    const clipped = normalizeMemorySummary(withEmojiAtBoundary);
    expect(clipped.length).toBe(279);
    expect((clipped as string & { isWellFormed(): boolean }).isWellFormed()).toBe(true);
  });

  it("upgrades FLUSH_SYSTEM_PROMPT, orchestrator memory section, and ACP static prompt while honoring all guardrails", async () => {
    expect(FLUSH_SYSTEM_PROMPT).toContain("NEVER extract personal health metrics");
    expect(FLUSH_SYSTEM_PROMPT).toContain("date=YYYY-MM-DD");
    expect(FLUSH_SYSTEM_PROMPT).toContain("supersedesId");
    expect(FLUSH_SYSTEM_PROMPT).toContain("<= 260 chars");
    expect(FLUSH_SYSTEM_PROMPT).not.toMatch(/locomo|longmemeval|benchmark/i);

    const tmpId = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-r2-orch-"));
    cleanups.push(() => fs.rmSync(tmpId, { recursive: true, force: true }));
    const sections = createOrchestratorSections({
      getIdentityDir: () => tmpId,
      getLanguage: () => "en",
      getRoles: () => ({}),
      getEnvs: () => [],
      getBuiltinMemoryState: () => ({ active: true, sharedActive: true }),
    });
    const memSec = sections.find((s) => s.key === "kulo_memory")!;
    const rendered = await memSec.render(
      { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as never,
      BG,
    );
    expect(rendered).toContain("after`/`before` `YYYY-MM-DD` and date-only scans");
    expect(rendered).toContain("up to 3 targeted lookups");
    expect(rendered).toContain("never sum old and updated totals");
    expect(rendered).toContain("personalized suggestions");

    const acpEn = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "en", kind: "hermes", posture: "isolated_brain" });
    const acpZh = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "zh", kind: "hermes", posture: "isolated_brain" });
    expect(acpEn).toContain("up to 3 targeted calls");
    expect(acpEn).toContain("personalized advice");
    expect(acpZh).toContain("最多查 3 次");
    expect(acpZh).toContain("个性化建议");
  });
});
