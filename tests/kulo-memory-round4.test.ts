import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  AssistantEntry, ROOT_CONVERSATION_ID, defineEntry, type ConversationId, type JsonObject,
} from "@earendil-works/pi-durable";
import { validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import type { HistorySourceAccess } from "../packages/hub/src/authorized-history-access.js";
import { AuthorizedHistoryIndex } from "../packages/hub/src/authorized-history-index.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { PersonalityDoc } from "../packages/hub/src/personality.js";
import { formatRecalledMemoryBlock } from "../packages/hub/src/main-brain-auto-recall.js";
import {
  MAIN_BRAIN_HISTORY_LIMITS, dispatchMainBrainMemory, type MainBrainMemoryDeps,
} from "../packages/hub/src/main-brain-memory-bridge.js";
import { buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import {
  RAWRAG_WINDOW_MAX_CHARS, RAWRAG_WINDOW_MAX_GAP_MS, chunkDialogueTurnsForRawRag,
} from "../packages/hub/src/rawrag-chunker.js";
import {
  formatProviderRerankInputs, rerankWithProvider, type ResolvedRawRagProviderModel,
} from "../packages/hub/src/rawrag-client.js";
import { createHubFixture, contentText, sendAndWait, textTurn } from "./helpers/hub-harness.js";
import { useTempDir } from "./helpers/temp-env.js";

const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const argHelpers = {
  badArg: (msg: string): never => { throw new Error(msg); },
  argsObj: (raw: unknown, allowed: readonly string[]) => {
    const obj = (raw ?? {}) as Record<string, unknown>;
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw new Error(`bad field ${k}`);
    return obj;
  },
  reqText: (v: unknown, label: string, max: number) => {
    if (typeof v !== "string" || !v.trim() || v.length > max) throw new Error(`bad ${label}`);
    return v.trim();
  },
  optText: (v: unknown, label: string, max: number) => {
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !v.trim() || v.length > max) throw new Error(`bad ${label}`);
    return v.trim();
  },
  optInt: (v: unknown, label: string, min: number, max: number) => {
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw new Error(`bad ${label}`);
    return v;
  },
};

describe("Round 4 (R4.1) Multi-Turn Sliding-Window Chunking, v5 Migration & Privacy-Safe Live Verification", () => {
  it("packs 2-4 consecutive turns <=750c within 30m with 1-turn overlap, splits across >30m gaps, and falls back for >750c turns", () => {
    const t0 = Date.UTC(2025, 6, 10, 9, 0, 0);
    const turns = [
      { eid: 1, role: "user" as const, createdAt: t0, text: "We are booking flights to Lisbon in October." },
      { eid: 2, role: "assistant" as const, createdAt: t0 + 60_000, text: "Great choice! Which dates are you considering?" },
      { eid: 3, role: "user" as const, createdAt: t0 + 120_000, text: "October 12 to October 19 with a day trip to Sintra." },
      { eid: 4, role: "assistant" as const, createdAt: t0 + 180_000, text: "Noted—Pena Palace tickets sell out early in October." },
      { eid: 5, role: "user" as const, createdAt: t0 + 240_000, text: "Good tip, I will reserve Pena Palace for October 15." },
      // > 30 min gap starts a brand-new run
      { eid: 6, role: "user" as const, createdAt: t0 + RAWRAG_WINDOW_MAX_GAP_MS + 600_000, text: "Separately, my sister Clara started learning cello." },
      { eid: 7, role: "assistant" as const, createdAt: t0 + RAWRAG_WINDOW_MAX_GAP_MS + 660_000, text: "That sounds wonderful—how often does she practice?" },
    ];

    const windows = chunkDialogueTurnsForRawRag(turns);
    expect(windows).toHaveLength(3);
    // Window 1: 3 turns [1,2,3], anchored on first user turn (1)
    expect(windows[0]!.anchorEid).toBe(1);
    expect(windows[0]!.windowEids).toEqual([1, 2, 3]);
    expect(windows[0]!.text.length).toBeLessThanOrEqual(RAWRAG_WINDOW_MAX_CHARS);
    expect(windows[0]!.text).toContain("[2025-07-10 | user] We are booking flights to Lisbon");
    expect(windows[0]!.text).toContain("[2025-07-10 | user] October 12 to October 19");

    // Window 2: 1-turn overlap [3, 4, 5], anchored on unused user turn (3)
    expect(windows[1]!.anchorEid).toBe(3);
    expect(windows[1]!.windowEids).toEqual([3, 4, 5]);
    expect(windows[1]!.text).toContain("Pena Palace tickets sell out early");
    expect(windows[1]!.text).toContain("reserve Pena Palace for October 15");

    // Window 3: after > 30m gap -> completely separate run [6, 7]
    expect(windows[2]!.anchorEid).toBe(6);
    expect(windows[2]!.windowEids).toEqual([6, 7]);
    expect(windows[2]!.text).not.toContain("Lisbon");
    expect(windows[2]!.text).toContain("Clara started learning cello");

    // Oversized single turn (>750c with emojis) falls back to UTF-16-safe single-turn overlapping chunks
    const huge = `Detailed travel notes: ${"Trail waypoint review and packing checklist. ".repeat(20)}🚀🎉🔥 End.`;
    expect(huge.length).toBeGreaterThan(RAWRAG_WINDOW_MAX_CHARS);
    const hugeChunks = chunkDialogueTurnsForRawRag([{ eid: 9, role: "user", createdAt: t0, text: huge }]);
    expect(hugeChunks.length).toBeGreaterThanOrEqual(2);
    for (const ch of hugeChunks) {
      expect(ch.anchorEid).toBe(9);
      expect(ch.windowEids).toEqual([9]);
      expect((ch.text as string & { isWellFormed(): boolean }).isWellFormed()).toBe(true);
    }

    // Incremental write overlap respects usedAnchorEids & emitOnlyEids without duplicating prior anchors
    const inc = chunkDialogueTurnsForRawRag(
      [turns[0]!, turns[1]!],
      { usedAnchorEids: new Set([1]), emitOnlyEids: new Set([2]) },
    );
    expect(inc).toHaveLength(1);
    expect(inc[0]!.anchorEid).toBe(2);
    expect(inc[0]!.windowEids).toEqual([1, 2]);

    // UTC calendar-day split: even 10m apart across midnight MUST split into separate windows
    const dayBoundary = chunkDialogueTurnsForRawRag([
      { eid: 20, role: "user", createdAt: Date.UTC(2025, 4, 1, 23, 55, 0), text: "Late night note on May 1." },
      { eid: 21, role: "user", createdAt: Date.UTC(2025, 4, 2, 0, 5, 0), text: "Early morning note on May 2." },
    ]);
    expect(dayBoundary).toHaveLength(2);
    expect(dayBoundary[0]!.windowEids).toEqual([20]);
    expect(dayBoundary[1]!.windowEids).toEqual([21]);
  });

  it("migrates a legacy v4 DB (without window_eids column) to v5 preserving links and remains idempotent", () => {
    const dir = useTempDir("kulo-r4-v4-to-v5-");
    const file = path.join(dir, "authorized-history.sqlite");
    const src = { cid: 1, version: "v1", topic: {} } as HistorySourceAccess;
    const t0 = Date.UTC(2025, 7, 1, 14, 0, 0);

    let index = new AuthorizedHistoryIndex(dir);
    index.write(src, 3, [
      { id: 1, start: 1, end: 1, createdAt: t0, role: "user", text: "Marco adopted a rescued greyhound named Pip." },
      { id: 2, start: 2, end: 2, createdAt: t0 + 30_000, role: "assistant", text: "How old is Pip?" },
      { id: 3, start: 3, end: 3, createdAt: t0 + 60_000, role: "user", text: "She is four years old and loves morning sprints." },
    ]);
    const cand = index.find([src], ["greyhound"], { query: "greyhound" }, 0, 5)[0]!;
    const ref = index.link(cand, 1, "personal", "pol", 0);
    index.close();

    // Simulate a pre-v5 DB without the window_eids column and with user_version=4
    const raw = new DatabaseSync(file);
    raw.exec(`
      DROP TABLE chunk_vectors;
      DROP TABLE semantic_chunks;
      CREATE TABLE semantic_chunks(
        id INTEGER PRIMARY KEY, cid INTEGER NOT NULL REFERENCES positions(cid) ON DELETE CASCADE,
        eid INTEGER NOT NULL, project TEXT, role TEXT NOT NULL, created INTEGER NOT NULL,
        first_id INTEGER NOT NULL, last_id INTEGER NOT NULL, digest TEXT NOT NULL,
        offset INTEGER NOT NULL, text TEXT NOT NULL, UNIQUE(cid,eid,offset)
      );
      CREATE TABLE chunk_vectors(
        chunk_id INTEGER PRIMARY KEY REFERENCES semantic_chunks(id) ON DELETE CASCADE,
        model_key TEXT NOT NULL, dim INTEGER NOT NULL, vector BLOB NOT NULL
      );
      PRAGMA user_version = 4;
    `);
    raw.close();

    index = new AuthorizedHistoryIndex(dir);
    expect(index.backfill()).toBe(false);
    expect(index.resolve(ref)).toMatchObject({ cid: 1, eid: 1 });
    const after = new DatabaseSync(file);
    expect(Number(after.prepare("PRAGMA user_version").get()?.user_version)).toBe(5);
    const rows = after.prepare("SELECT eid, text, window_eids FROM semantic_chunks ORDER BY eid ASC").all() as Array<{
      eid: number; text: string; window_eids: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.eid).toBe(1);
    expect(rows[0]!.window_eids).toBe("[1,2,3]");
    expect(rows[0]!.text).toContain("marco adopted a rescued greyhound");
    expect(rows[0]!.text).toContain("four years old and loves morning sprints");
    after.close();
    index.close();

    // Second open + backfill on v5 must be a no-op
    const reopened = new AuthorizedHistoryIndex(dir);
    expect(reopened.backfill()).toBe(false);
    reopened.close();
  });

  it("live-verifies every turn in a matched multi-turn window so revoked/private turns NEVER leak in search() or evidence()", async () => {
    const { hub } = await createHubFixture();
    const history = hub.memoryRuntime.builtinMemory.history;
    const src = await hub.createTopic("WindowPrivacy");
    const caller = await hub.createTopic("Caller");
    const t0 = Date.UTC(2025, 8, 5, 11, 0, 0);

    const eids = await hub.harness.commit(async (tx) => {
      const e1 = await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "SECRET_ANCHOR_TURN_ALPHA I booked the Kyoto ryokan.", attachments: [], createdAt: t0, projectScope: null },
        model: [{ role: "user", content: "SECRET_ANCHOR_TURN_ALPHA I booked the Kyoto ryokan.", timestamp: t0 }],
      });
      const e2 = await tx.appendEntry(assistant, src.conversationId as ConversationId, {
        data: {}, model: [{ ...textTurn("Great! Which neighborhood is the ryokan in?"), timestamp: t0 + 10_000 }],
      });
      const e3 = await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "It is in Higashiyama near Kiyomizu-dera for three nights.", attachments: [], createdAt: t0 + 20_000, projectScope: null },
        model: [{ role: "user", content: "It is in Higashiyama near Kiyomizu-dera for three nights.", timestamp: t0 + 20_000 }],
      });
      return [Number(e1.id), Number(e2.id), Number(e3.id)] as const;
    }, BG);
    await history.drain();

    // Confirm all 3 turns were packed into one multi-turn window anchored at eids[0]
    const candMap = history.index.candidatesByEids(src.conversationId, [...eids]);
    const anchorCand = candMap.get(eids[0])!;
    expect(anchorCand).toBeTruthy();

    // Inject a deterministic RawRAG hook that returns the multi-turn window hit [e1, e2, e3]
    let hookWindowEids: number[] = [...eids];
    history.setRawRag({
      isEnabled: () => true,
      scheduleIndexing: () => {},
      enhanceHistoryHits: async () => [{
        ...anchorCand,
        position: 0,
        semantic: true,
        windowEids: hookWindowEids,
      }],
    });

    // 1. All 3 turns authorized -> query matching anchor e1 returns e1 + nextContext e2/e3
    const fullSearch = await history.search(caller.conversationId, { query: "Kyoto ryokan", scope: "personal" });
    expect(fullSearch.matches).toHaveLength(1);
    expect(fullSearch.matches[0]!.excerpt).toContain("SECRET_ANCHOR_TURN_ALPHA");
    expect(fullSearch.matches[0]!.nextContext?.text).toContain("Higashiyama");

    // 1b. Query matching non-anchor turn e3 selects e3 directly as excerpt + ref (NOT anchor e1!) in BOTH search() & evidence()
    const nonAnchorSearch = await history.search(caller.conversationId, { query: "Higashiyama Kiyomizu-dera", scope: "personal" });
    expect(nonAnchorSearch.matches).toHaveLength(1);
    expect(nonAnchorSearch.matches[0]!.excerpt).toContain("Higashiyama near Kiyomizu-dera");
    const nonAnchorPage = await history.read(caller.conversationId, { ref: nonAnchorSearch.matches[0]!.ref });
    expect(nonAnchorPage.text).toContain("Higashiyama near Kiyomizu-dera");
    expect(nonAnchorSearch.matches[0]!.prevContext?.role).toBe("assistant");
    expect(nonAnchorSearch.matches[0]!.prevContext?.text).toContain("[user]");

    const qNonAnchorText = "How many nights did I say we booked near Kiyomizu-dera in Higashiyama?";
    const qNonAnchorEid = await hub.harness.commit(async (tx) => {
      const e = await tx.appendEntry(KuloUserEntry, caller.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: qNonAnchorText, attachments: [], createdAt: t0 + 82_000, projectScope: null },
        model: [{ role: "user", content: qNonAnchorText, timestamp: t0 + 82_000 }],
      });
      return Number(e.id);
    }, BG);
    const evNonAnchor = await history.evidence(caller.conversationId, qNonAnchorEid, qNonAnchorText, () => false, BG);
    expect(evNonAnchor).toBeTruthy();
    expect(evNonAnchor!.length).toBeLessThanOrEqual(800);
    expect(evNonAnchor).toContain("Higashiyama near Kiyomizu-dera");

    // 1c. Reply query targeting middle assistant turn e2 selects assistant turn e2 in evidence()
    const qAsstText = "What did you say about which neighborhood the ryokan is in?";
    const qAsstEid = await hub.harness.commit(async (tx) => {
      const e = await tx.appendEntry(KuloUserEntry, caller.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: qAsstText, attachments: [], createdAt: t0 + 85_000, projectScope: null },
        model: [{ role: "user", content: qAsstText, timestamp: t0 + 85_000 }],
      });
      return Number(e.id);
    }, BG);
    const evAsst = await history.evidence(caller.conversationId, qAsstEid, qAsstText, () => false, BG);
    expect(evAsst).toBeTruthy();
    expect(evAsst).toContain("assistant sent");
    expect(evAsst).toContain("Which neighborhood is the ryokan in?");

    // 1d. Date bounds (before) strictly exclude non-anchor turns outside [after, before) even when promoted from window
    const boundedSearch = await history.search(caller.conversationId, {
      query: "Higashiyama Kiyomizu-dera",
      scope: "personal",
      before: t0 + 15_000, // includes e1 (t0) and e2 (t0+10s), EXCLUDES e3 (t0+20s)!
    });
    expect(boundedSearch.matches.every((m) => m.createdAt < t0 + 15_000)).toBe(true);
    expect(boundedSearch.matches.some((m) => m.excerpt.includes("Higashiyama"))).toBe(false);
    expect(boundedSearch.matches).toHaveLength(1);
    expect(JSON.stringify(boundedSearch.matches)).not.toContain("Higashiyama");
    const boundedRead = await history.read(caller.conversationId, { ref: boundedSearch.matches[0]!.ref });
    expect(JSON.stringify(boundedRead)).not.toContain("Higashiyama");

    // 2. Now simulate anchor turn e1 failing live verification (digest tampered / stale after revocation or privacy edit)
    // while e2 & e3 remain valid in the durable transcript!
    const tamperedAnchor = { ...anchorCand, digest: "revoked-or-edited-digest" };
    history.setRawRag({
      isEnabled: () => true,
      scheduleIndexing: () => {},
      enhanceHistoryHits: async () => [{
        ...tamperedAnchor,
        position: 0,
        semantic: true,
        windowEids: hookWindowEids,
      }],
    });

    const partialSearch = await history.search(caller.conversationId, { query: "Kyoto ryokan Higashiyama", scope: "personal" });
    expect(partialSearch.matches).toHaveLength(1);
    // Anchor e1 MUST NOT leak anywhere in search result!
    expect(JSON.stringify(partialSearch)).not.toContain("SECRET_ANCHOR_TURN_ALPHA");
    // Still-authorized user turn e3 is cleanly promoted as the matched turn, and ref resolves to e3!
    expect(partialSearch.matches[0]!.excerpt).toContain("Higashiyama near Kiyomizu-dera");
    const resolvedPage = await history.read(caller.conversationId, { ref: partialSearch.matches[0]!.ref });
    expect(resolvedPage.text).toContain("Higashiyama near Kiyomizu-dera");
    expect(resolvedPage.text).not.toContain("SECRET_ANCHOR_TURN_ALPHA");

    // Same live check in evidence(): e1 fails currentText, so e3 is served cleanly with zero e1 leakage & <= 800c!
    const qText = "Where did I say the Kyoto ryokan is located?";
    const qEid = await hub.harness.commit(async (tx) => {
      const e = await tx.appendEntry(KuloUserEntry, caller.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: qText, attachments: [], createdAt: t0 + 90_000, projectScope: null },
        model: [{ role: "user", content: qText, timestamp: t0 + 90_000 }],
      });
      return Number(e.id);
    }, BG);
    const ev = await history.evidence(caller.conversationId, qEid, qText, () => false, BG);
    expect(ev).toBeTruthy();
    expect(ev!.length).toBeLessThanOrEqual(800);
    expect(ev).toContain("Higashiyama");
    expect(ev).not.toContain("SECRET_ANCHOR_TURN_ALPHA");

    // 3. When ALL turns in window are revoked/tampered, search() returns 0 matches and evidence() returns undefined!
    hookWindowEids = [eids[0]];
    const emptySearch = await history.search(caller.conversationId, { query: "Kyoto ryokan Higashiyama", scope: "personal" });
    expect(emptySearch.matches).toHaveLength(0);
    expect(JSON.stringify(emptySearch)).not.toContain("SECRET_ANCHOR_TURN_ALPHA");

    const emptyEv = await history.evidence(caller.conversationId, qEid, qText, () => false, BG);
    expect(emptyEv).toBeUndefined();

    // 4. Real durable privacy mask (PersonalityDoc.forgottenTerms) on e1's secret term:
    // re-index under new version & verify e1 is purged while e3 stays authorized and zero e1 leaks!
    history.setRawRag(undefined);
    await hub.harness.commit(async (tx) => {
      const p = await tx.doc(PersonalityDoc);
      p.forgottenTerms = [{ term: "SECRET_ANCHOR_TURN_ALPHA", normalized: "secret_anchor_turn_alpha", addedAt: Date.now() }];
    }, BG);
    await history.drain();
    const afterForget = await history.search(caller.conversationId, { query: "Higashiyama near Kiyomizu-dera", scope: "personal", mode: "phrase" });
    expect(afterForget.matches).toHaveLength(1);
    expect(afterForget.matches[0]!.excerpt).toContain("Higashiyama near Kiyomizu-dera");
    expect(JSON.stringify(afterForget)).not.toContain("SECRET_ANCHOR_TURN_ALPHA");
    const forgetAnchorSearch = await history.search(caller.conversationId, { query: "SECRET_ANCHOR_TURN_ALPHA", scope: "personal" });
    expect(forgetAnchorSearch.matches).toHaveLength(0);

    // 5. Strict speaker-role attribution + proximity-safe packing in prevContext when prevTurns = [long assistant, short user]
    const attrTopic = await hub.createTopic("RoleAttribution");
    const attrT0 = Date.UTC(2025, 8, 12, 10, 0, 0);
    const longAssistant = `Detailed flight itinerary breakdown: ${"Connection gate notes and terminal transfer instructions. ".repeat(6)}End of assistant itinerary.`;
    const attrEids = await hub.harness.commit(async (tx) => {
      const a0 = await tx.appendEntry(KuloUserEntry, attrTopic.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "Check my flight transfer details.", attachments: [], createdAt: attrT0, projectScope: null },
        model: [{ role: "user", content: "Check my flight transfer details.", timestamp: attrT0 }],
      });
      const a1 = await tx.appendEntry(assistant, attrTopic.conversationId as ConversationId, {
        data: {}, model: [{ ...textTurn(longAssistant), timestamp: attrT0 + 5_000 }],
      });
      const a2 = await tx.appendEntry(KuloUserEntry, attrTopic.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "Got it, Gate B14 is closest to lounge.", attachments: [], createdAt: attrT0 + 10_000, projectScope: null },
        model: [{ role: "user", content: "Got it, Gate B14 is closest to lounge.", timestamp: attrT0 + 10_000 }],
      });
      const a3 = await tx.appendEntry(KuloUserEntry, attrTopic.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "TARGET_BOARDING_PASS_Z9 boarding group 2 at 08:40.", attachments: [], createdAt: attrT0 + 15_000, projectScope: null },
        model: [{ role: "user", content: "TARGET_BOARDING_PASS_Z9 boarding group 2 at 08:40.", timestamp: attrT0 + 15_000 }],
      });
      return [Number(a0.id), Number(a1.id), Number(a2.id), Number(a3.id)] as const;
    }, BG);
    await history.drain();
    const attrMap = history.index.candidatesByEids(attrTopic.conversationId, [attrEids[1], attrEids[2], attrEids[3]]);
    history.setRawRag({
      isEnabled: () => true,
      scheduleIndexing: () => {},
      enhanceHistoryHits: async () => [{
        ...attrMap.get(attrEids[3])!,
        position: 0,
        semantic: true,
        windowEids: [attrEids[1], attrEids[2], attrEids[3]],
      }],
    });
    const attrSearch = await history.search(caller.conversationId, { query: "TARGET_BOARDING_PASS_Z9", scope: "personal" });
    expect(attrSearch.matches).toHaveLength(1);
    const prevCtx = attrSearch.matches[0]!.prevContext!;
    expect(prevCtx.role).toBe("user");
    expect(prevCtx.text.length).toBeLessThanOrEqual(360);
    // Earlier assistant turn MUST carry explicit [assistant] tag (never misattributed as user!)
    expect(prevCtx.text.startsWith("[assistant] ")).toBe(true);
    // Closer primary user turn MUST remain intact despite long earlier assistant turn!
    expect(prevCtx.text).toContain("Gate B14 is closest to lounge.");
  });

  it("widens search() excerpt window to 1200c with sentence snapping and raises default search limit to 12", async () => {
    const { hub } = await createHubFixture();
    const history = hub.memoryRuntime.builtinMemory.history;
    const src = await hub.createTopic("WideSearch");
    const caller = await hub.createTopic("WideCaller");
    const t0 = Date.UTC(2025, 9, 1, 9, 0, 0);

    // 1. A ~950c turn is returned verbatim in full (previously truncated at 720c)
    const mediumTurn = `Summary of our autumn ceramics workshop schedule. ${"Studio firing takes 18 hours in the gas kiln. ".repeat(19)}Final glaze pickup is Friday at 4pm.`;
    expect(mediumTurn.length).toBeGreaterThan(850);
    expect(mediumTurn.length).toBeLessThan(1150);

    // 2. A ~1450c turn snaps cleanly to a sentence boundary (". ") rather than mid-word
    const longTurn = `Ceramics inventory ledger ALPHA_SNAP. ${"We cataloged stoneware bowls and porcelain vases carefully. ".repeat(24)}Final crate ships Monday.`;
    expect(longTurn.length).toBeGreaterThan(1350);

    await hub.harness.commit(async (tx) => {
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: mediumTurn, attachments: [], createdAt: t0, projectScope: null },
        model: [{ role: "user", content: mediumTurn, timestamp: t0 }],
      });
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: longTurn, attachments: [], createdAt: t0 + 10_000, projectScope: null },
        model: [{ role: "user", content: longTurn, timestamp: t0 + 10_000 }],
      });
      // Seed 14 distinct matching turns to verify default limit=12 (was 8)
      for (let i = 1; i <= 14; i++) {
        const text = `ORCHARD_HARVEST_LOG batch #${i} picked golden apples on day ${i}.`;
        await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
          data: { kuloContentVersion: 1, text, attachments: [], createdAt: t0 + (i + 1) * 60_000, projectScope: null },
          model: [{ role: "user", content: text, timestamp: t0 + (i + 1) * 60_000 }],
        });
      }
    }, BG);
    await history.drain();

    const medRes = await history.search(caller.conversationId, { query: "glaze pickup", scope: "personal" });
    expect(medRes.matches).toHaveLength(1);
    expect(medRes.matches[0]!.excerpt).toBe(mediumTurn);

    const longRes = await history.search(caller.conversationId, { query: "ALPHA_SNAP", scope: "personal" });
    expect(longRes.matches).toHaveLength(1);
    expect(longRes.matches[0]!.excerpt.length).toBeLessThanOrEqual(1200);
    expect(longRes.matches[0]!.excerpt.trimEnd().endsWith(".")).toBe(true);

    // Default limit=12 returns 12 matches + nextCursor for the remaining 2
    expect(MAIN_BRAIN_HISTORY_LIMITS.default).toBe(12);
    const defaultLimitRes = await history.search(caller.conversationId, { query: "ORCHARD_HARVEST_LOG", scope: "personal" });
    expect(defaultLimitRes.matches).toHaveLength(12);
    expect(defaultLimitRes.nextCursor).toBeTruthy();
  });
});

describe("Round 4 (R4.2) Raw-Over-Summary Hierarchy ('Memory Tax' Defense)", () => {
  it("frames L2 memory previews as secondary pointers subordinate to verbatim history across recall & prompts", async () => {
    // 1. Router builtin-memory-recall header
    const reqs: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const fx = await createHubFixture({
      orchestrator: (ctx) => {
        reqs.push({ messages: ctx.messages as Array<{ role: string; content: unknown }> });
        return "Done.";
      },
    });
    const bm = fx.hub.memoryRuntime.builtinMemory;
    await bm.store.retain({
      callerRole: "router", bank: "private", scopeKind: "global", source: "flush",
      sourceId: "r4-note", evidenceLevel: "user_decision", category: "fact", durability: "permanent",
      content: "User prefers dark roast Ethiopian pour-over coffee in the morning",
      now: Date.UTC(2025, 10, 1),
    });
    const topic = await fx.hub.createTopic("Coffee");
    await sendAndWait(fx.hub, "What kind of morning coffee do I prefer?", { topicId: topic.id });
    const memMsg = reqs.at(-1)!.messages
      .filter((m) => m.role === "user")
      .map((m) => contentText(m.content))
      .find((t) => t.includes("[KULO_MEMORY_CONTEXT builtin-router:"));
    expect(memMsg).toContain("Secondary personal memory summaries");
    expect(memMsg).toContain("never authoritative over verbatim history");
    expect(memMsg).toContain("prefer verbatim quotes on conflict");
    expect(memMsg).toContain("kulo_memory_recall(limit=15)");

    // 2. ACP formatRecalledMemoryBlock (<= 800c, preserves no-legacy-phrase contract)
    const framed = formatRecalledMemoryBlock([{
      id: "m1", mergedIds: ["m1"], sourceCount: 1, bank: "private", scopeKind: "global",
      category: "fact", durability: "permanent", evidenceLevel: "user_decision",
      content: "User prefers dark roast Ethiopian pour-over coffee", score: 0.9, exactHit: false,
      createdAt: Date.UTC(2025, 10, 1), updatedAt: Date.UTC(2025, 10, 1),
    }]);
    expect(framed.length).toBeLessThanOrEqual(800);
    expect(framed).toContain("Partial preview of L2 summaries");
    expect(framed).toContain("prefer verbatim history on conflict");
    expect(framed).not.toContain("Relevant prior facts retrieved automatically");

    // 3. Orchestrator sections (EN & ZH)
    const tmpId = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-r4-orch-"));
    cleanups.push(() => fs.rmSync(tmpId, { recursive: true, force: true }));
    for (const [lang, expected] of [
      ["en", ["secondary pointers, never authoritative over verbatim history", "prefer verbatim user quotes", 'sort="chronological"']],
      ["zh", ["辅助线索而非原话替代", "摘要与原话冲突时", 'sort="chronological"']],
    ] as const) {
      const sections = createOrchestratorSections({
        getIdentityDir: () => tmpId, getLanguage: () => lang, getRoles: () => ({}), getEnvs: () => [],
        getBuiltinMemoryState: () => ({ active: true, sharedActive: true }),
      });
      const rendered = await sections.find((s) => s.key === "kulo_memory")!.render(
        { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as never,
        BG,
      );
      for (const s of expected) expect(rendered).toContain(s);
    }

    // 4. Main Brain ACP static prompts (EN <= 3500, ZH <= 1950)
    const acpEn = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "en", kind: "hermes", posture: "federated_os" });
    const acpZh = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "zh", kind: "hermes", posture: "federated_os" });
    expect(acpEn.length).toBeLessThanOrEqual(3_500);
    expect(acpZh.length).toBeLessThanOrEqual(1_950);
    expect(acpEn).toContain("prefer raw history over L2 summaries on conflict");
    expect(acpEn).toContain("sort=chronological");
    expect(acpZh).toContain("摘要与原话冲突时以原话为准");
    expect(acpZh).toContain("sort=chronological");
  });
});

describe("Round 4 (R4.3) Chronological Sort, Deeper Recall & Qwen3-Reranker Template", () => {
  it("narrows evidence before paging by speaker and rechecks scope when opening a citation", async () => {
    const { hub } = await createHubFixture();
    const history = hub.memoryRuntime.builtinMemory.history;
    const src = await hub.createTopic("Bicycle");
    const caller = await hub.createTopic("Check");
    const id = src.conversationId as ConversationId;
    await hub.harness.commit(async tx => {
      for (let i = 0; i < 2; i++) {
        const text = "Bike note " + i;
        const timestamp = Date.now() - 6000 + i * 2000;
        await tx.appendEntry(KuloUserEntry, id, {
          data: { kuloContentVersion: 1, text, attachments: [], createdAt: timestamp, projectScope: null },
          model: [{ role: "user", content: text, timestamp }],
        });
        await tx.appendEntry(assistant, id, {
          data: {}, model: [{ ...textTurn("Bike response " + i), timestamp: timestamp + 1000 }],
        });
      }
    }, BG);
    await history.drain();
    const query = { query: "Bike", scope: "personal", mode: "phrase", role: "assistant", limit: 1 } as const;
    const first = await history.search(caller.conversationId, query);
    expect(first.matches).toMatchObject([{ role: "assistant", excerpt: "Bike response 1" }]);
    expect(first.matches[0]?.prevContext).toBeUndefined();
    expect(first.nextCursor).toBeTruthy();
    const next = { ...query, cursor: first.nextCursor };
    await expect(history.search(caller.conversationId, { ...next, role: "user" })).rejects.toThrow();
    expect((await history.search(caller.conversationId, next)).matches).toMatchObject([{ role: "assistant", excerpt: "Bike response 0" }]);
    const deps: MainBrainMemoryDeps = {
      memoryRecall: async () => ({}), memoryRetain: async () => ({}), redact: t => t,
      historySearch: (cid, q, opts) => history.search(cid, { query: q, ...opts }),
      historyRead: (cid, args) => history.read(cid, args),
    };
    const invoke = (args: unknown, conversationId = caller.conversationId) =>
      dispatchMainBrainMemory(deps, args, { conversationId }, argHelpers, () => { throw new Error("secret"); });
    const filter = { action: "history_search", query: "Bike", role: "user", sort: "chronological" };
    expect(validateMainBrainToolArguments("kulo_memory", filter)).toBe(true);
    await expect(invoke(filter)).resolves.toMatchObject({ matches: [
      { role: "user", excerpt: "Bike note 0" }, { role: "user", excerpt: "Bike note 1" },
    ] });
    const { ref, citation } = first.matches[0]!;
    for (const value of [ref, "kulo-source-" + ref, "#kulo-source-" + ref, citation]) {
      const args = { action: "history_read", ref: value };
      expect(validateMainBrainToolArguments("kulo_memory", args)).toBe(true);
      await expect(invoke(args)).resolves.toMatchObject({ text: "Bike response 1", ref });
      await expect(invoke(args, src.conversationId)).rejects.toThrow();
    }
    for (const args of [
      { ...filter, role: "system" }, { ...filter, action: "recall" },
      ...[ref.slice(1), ref + "0", "https://example.org/#kulo-source-" + ref, citation + "suffix", "#"+ref]
        .map(value => ({ action: "history_read", ref: value })),
    ]) {
      expect(validateMainBrainToolArguments("kulo_memory", args)).toBe(false);
      await expect(invoke(args)).rejects.toThrow();
    }
  });

  it("supports sort='chronological' end-to-end across AuthorizedHistory, MainBrain bridge & MCP schema validation", async () => {
    const { hub } = await createHubFixture();
    const history = hub.memoryRuntime.builtinMemory.history;
    const src = await hub.createTopic("Timeline");
    const caller = await hub.createTopic("TimelineCaller");
    const d1 = Date.UTC(2025, 1, 10, 9, 0, 0);
    const d2 = Date.UTC(2025, 3, 15, 9, 0, 0);
    const d3 = Date.UTC(2025, 5, 20, 9, 0, 0);

    await hub.harness.commit(async (tx) => {
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "STUDIO_RENT_TIMELINE first studio rent was 1200 dollars.", attachments: [], createdAt: d1, projectScope: null },
        model: [{ role: "user", content: "STUDIO_RENT_TIMELINE first studio rent was 1200 dollars.", timestamp: d1 }],
      });
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "STUDIO_RENT_TIMELINE moved to a bigger loft at 1500 dollars.", attachments: [], createdAt: d2, projectScope: null },
        model: [{ role: "user", content: "STUDIO_RENT_TIMELINE moved to a bigger loft at 1500 dollars.", timestamp: d2 }],
      });
      await tx.appendEntry(KuloUserEntry, src.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "STUDIO_RENT_TIMELINE negotiated renewal down to 1400 dollars.", attachments: [], createdAt: d3, projectScope: null },
        model: [{ role: "user", content: "STUDIO_RENT_TIMELINE negotiated renewal down to 1400 dollars.", timestamp: d3 }],
      });
    }, BG);
    await history.drain();

    // Default (relevance/newest-first) vs chronological (oldest-first)
    const rel = await history.search(caller.conversationId, { query: "STUDIO_RENT_TIMELINE", scope: "personal" });
    expect(rel.matches.map((m) => m.createdAt)).toEqual([d3, d2, d1]);

    const chrono = await history.search(caller.conversationId, { query: "STUDIO_RENT_TIMELINE", scope: "personal", sort: "chronological" });
    expect(chrono.matches.map((m) => m.createdAt)).toEqual([d1, d2, d3]);
    expect(chrono.hint).toContain('sort="chronological"');

    // Invalid sort is rejected
    await expect(history.search(caller.conversationId, { query: "STUDIO_RENT_TIMELINE", sort: "oldest" as never }))
      .rejects.toThrow();

    // MCP schema validation accepts sort on history_search and rejects on other actions
    expect(validateMainBrainToolArguments("kulo_memory", { action: "history_search", query: "rent", sort: "chronological" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_memory", { action: "history_search", query: "rent", sort: "relevance" })).toBe(true);
    expect(validateMainBrainToolArguments("kulo_memory", { action: "history_search", query: "rent", sort: "invalid" })).toBe(false);
    expect(validateMainBrainToolArguments("kulo_memory", { action: "recall", query: "rent", sort: "chronological" })).toBe(false);

    // dispatchMainBrainMemory forwards sort cleanly and rejects on recall
    const seenOpts: Array<unknown> = [];
    const deps: MainBrainMemoryDeps = {
      memoryRecall: async () => ({}),
      memoryRetain: async () => ({}),
      historySearch: async (_cid, _q, opts) => { seenOpts.push(opts); return { matches: [] }; },
      redact: (t) => t,
    };
    await dispatchMainBrainMemory(
      deps,
      { action: "history_search", query: "rent", sort: "chronological", limit: 12 },
      { conversationId: 1, topicId: "t1" },
      argHelpers,
      () => { throw new Error("secret"); },
    );
    expect(seenOpts[0]).toMatchObject({ sort: "chronological", limit: 12 });
    await expect(dispatchMainBrainMemory(
      deps,
      { action: "recall", query: "rent", sort: "chronological" },
      { conversationId: 1, topicId: "t1" },
      argHelpers,
      () => { throw new Error("secret"); },
    )).rejects.toThrow();
  });

  it("wraps Qwen3-Reranker queries and documents with <Instruct>/<Query>/<Document> while passing non-Qwen3 models unchanged", async () => {
    const qwenFormatted = formatProviderRerankInputs(
      "Qwen/Qwen3-Reranker-8B",
      "Where did Alice go hiking?",
      ["[2025-05-01 | user] Alice went hiking near Banff."],
    );
    expect(qwenFormatted.query).toContain("<Instruct>: Given a query about past conversations, retrieve relevant passages that answer the query\n<Query>: Where did Alice go hiking?");
    expect(qwenFormatted.documents).toEqual(["<Document>: [2025-05-01 | user] Alice went hiking near Banff."]);

    // Idempotent if already wrapped
    const qwenAgain = formatProviderRerankInputs("qwen3_reranker_4b", qwenFormatted.query, qwenFormatted.documents);
    expect(qwenAgain).toEqual(qwenFormatted);

    // Non-Qwen3 models pass through untouched
    const bge = formatProviderRerankInputs("BAAI/bge-reranker-v2-m3", "Where did Alice go?", ["Doc 1"]);
    expect(bge).toEqual({ query: "Where did Alice go?", documents: ["Doc 1"] });

    // End-to-end HTTP body check for both standard-rerank and dashscope-rerank
    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof globalThis.fetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.91 }] }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    };

    const qwenStd: ResolvedRawRagProviderModel = {
      providerId: "p1", modelId: "qwen3-reranker-8b", baseUrl: "https://api.example.com/v1",
      api: "openai-completions", apiKey: "test-key", protocolAdapter: "standard-rerank",
    };
    const hits1 = await rerankWithProvider(qwenStd, "hiking trip", ["Banff trail"], { fetch: mockFetch });
    expect(hits1[0]).toEqual({ index: 0, score: 0.91 });
    expect(String(capturedBodies[0]!.query)).toContain("<Instruct>:");
    expect(String(capturedBodies[0]!.query)).toContain("<Query>: hiking trip");
    expect(capturedBodies[0]!.documents).toEqual(["<Document>: Banff trail"]);

    const qwenDash: ResolvedRawRagProviderModel = {
      providerId: "p2", modelId: "qwen3-reranker", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      api: "openai-completions", apiKey: "test-key", protocolAdapter: "dashscope-rerank",
    };
    await rerankWithProvider(qwenDash, "hiking trip", ["Banff trail"], { fetch: mockFetch });
    const dashInput = capturedBodies[1]!.input as { query: string; documents: string[] };
    const dashParams = capturedBodies[1]!.parameters as { instruct?: string; top_n: number; return_documents: boolean };
    // Native DashScope receives raw query/documents + parameters.instruct (no server-side double-wrapping!)
    expect(dashInput.query).toBe("hiking trip");
    expect(dashInput.documents).toEqual(["Banff trail"]);
    expect(dashParams.instruct).toContain("Given a query about past conversations");

    const nonQwen: ResolvedRawRagProviderModel = {
      providerId: "p3", modelId: "bge-reranker-v2-m3", baseUrl: "https://api.example.com/v1",
      api: "openai-completions", apiKey: "test-key", protocolAdapter: "standard-rerank",
    };
    await rerankWithProvider(nonQwen, "hiking trip", ["Banff trail"], { fetch: mockFetch });
    expect(capturedBodies[2]!.query).toBe("hiking trip");
    expect(capturedBodies[2]!.documents).toEqual(["Banff trail"]);
  });

  it("propagates windowEids, unifies FTS+Vector RRF across windowEids, and uses wider 36/128 search candidate pools", async () => {
    const { hub } = await createHubFixture();
    const bm = hub.memoryRuntime.builtinMemory;
    const rawRag = bm.rawRag;

    const observedLimits: number[] = [];
    const origVectorSearch = bm.history.index.vectorSearch.bind(bm.history.index);
    bm.history.index.vectorSearch = ((_sources, _qv, _mk, opts) => {
      observedLimits.push(opts.limit);
      return [{
        cid: 1, eid: 10, first_id: 10, last_id: 10, digest: "d10", version: "v1",
        position: 0, text: "[2025-05-01 | user] Turn 10\n[2025-05-01 | assistant] Turn 11\n[2025-05-01 | user] Turn 12",
        score: 0.92, role: "user", created: Date.UTC(2025, 4, 1), windowEids: [10, 11, 12],
      }];
    }) as typeof bm.history.index.vectorSearch;
    cleanups.push(() => { bm.history.index.vectorSearch = origVectorSearch; });

    const state1 = await rawRag.getStateView(BG);
    const fakeVec = new Float32Array([1, 0, 0, 0]);
    const origEmbed = rawRag.embedQueryForRecall.bind(rawRag);
    rawRag.embedQueryForRecall = async () => ({ queryVector: fakeVec, embeddingModel: "rr:test" });
    cleanups.push(() => { rawRag.embedQueryForRecall = origEmbed; });

    // Local preset config -> candLimit = 36 in deep search mode for 0.6B reranker
    await rawRag.updateConfig({
      expectedRevision: state1.config.revision,
      enabled: true,
      embedding: { source: "local", presetId: "local-qwen3-embedding-4b" },
      rerank: { source: "local", presetId: "local-qwen3-reranker-0.6b" },
    }, BG);
    const localRes = await rawRag.enhanceHistoryHits({
      sources: [{ cid: 1, version: "v1", topic: {} } as HistorySourceAccess],
      query: "Turn 10",
      ftsHits: [],
      mode: "search",
      limit: 12,
      role: "all",
    });
    expect(observedLimits[0]).toBe(36);
    expect(localRes).toHaveLength(1);
    expect(localRes![0]!.windowEids).toEqual([10, 11, 12]);

    // When FTS hits non-anchor Turn 12 and Vector hits window [10,11,12] anchored at 10,
    // RRF merges them into ONE unified hit at eid=12 with semantic=true & full windowEids!
    const unifiedRes = await rawRag.enhanceHistoryHits({
      sources: [{ cid: 1, version: "v1", topic: {} } as HistorySourceAccess],
      query: "Turn 12",
      ftsHits: [{
        cid: 1, eid: 12, first_id: 12, last_id: 12, digest: "d12", version: "v1",
        position: 0, role: "user", created: Date.UTC(2025, 4, 1, 0, 2),
      }],
      mode: "search",
      limit: 12,
      role: "all",
    });
    expect(unifiedRes).toHaveLength(1);
    expect(unifiedRes![0]!.eid).toBe(12);
    expect(unifiedRes![0]!.semantic).toBe(true);
    expect(unifiedRes![0]!.windowEids).toEqual([10, 11, 12]);

    // Check evidence mode stays compact (10)
    await rawRag.enhanceHistoryHits({
      sources: [{ cid: 1, version: "v1", topic: {} } as HistorySourceAccess],
      query: "Turn 10",
      ftsHits: [],
      mode: "evidence",
      limit: 8,
      role: "user",
    });
    expect(observedLimits[2]).toBe(10);
  });
});
