import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  AssistantEntry, ROOT_CONVERSATION_ID, defineEntry, type ConversationId, type JsonObject,
} from "@earendil-works/pi-durable";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import {
  FLUSH_SYSTEM_PROMPT, formatUtcDate, formatUtcDateWithWeekday, parseFlushExtraction,
} from "../packages/hub/src/memory-flush.js";
import { buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import { diversifyByGroup, fuseRerankAndRrf } from "../packages/hub/src/rawrag-ranking.js";
import { configureFauxBackground, createHubFixture, contentText, sendAndWait, textTurn } from "./helpers/hub-harness.js";

const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("Round 3 (R3.1) UTC Date + Weekday Flush Consistency & Anchored Relative-Window Rule", () => {
  it("formats UTC dates and weekdays identically regardless of host timezone offset", () => {
    // Late evening UTC (crosses midnight to next day in UTC+8!) must remain on exact UTC calendar day
    const thuEveningUtc = Date.UTC(2023, 6, 6, 20, 18, 0); // Thu 2023-07-06 20:18 UTC
    expect(formatUtcDate(thuEveningUtc)).toBe("2023-07-06");
    expect(formatUtcDateWithWeekday(thuEveningUtc)).toBe("2023-07-06 (Thu)");

    const satEveningUtc = Date.UTC(2023, 6, 22, 18, 21, 0); // Sat 2023-07-22 18:21 UTC
    expect(formatUtcDate(satEveningUtc)).toBe("2023-07-22");
    expect(formatUtcDateWithWeekday(satEveningUtc)).toBe("2023-07-22 (Sat)");

    // Early morning UTC (crosses midnight to prior day in UTC-5!) must remain on exact UTC calendar day
    const monEarlyUtc = Date.UTC(2024, 0, 1, 0, 15, 0); // Mon 2024-01-01 00:15 UTC
    expect(formatUtcDate(monEarlyUtc)).toBe("2024-01-01");
    expect(formatUtcDateWithWeekday(monEarlyUtc)).toBe("2024-01-01 (Mon)");

    // Invalid / non-positive timestamps return empty string
    expect(formatUtcDate(0)).toBe("");
    expect(formatUtcDateWithWeekday(NaN)).toBe("");
  });

  it("propagates exact UTC date into parsed flush records and feeds date=YYYY-MM-DD (Day) into live flush segments", async () => {
    const lateUtc = Date.UTC(2023, 6, 6, 20, 18, 0); // 2023-07-06 (Thu) UTC, 2023-07-07 in UTC+8!
    const parsed = parseFlushExtraction({
      rawJson: JSON.stringify({
        items: [{ category: "fact", summary: "Visited the botanical garden on 2023-07-05", anchorEntryId: 9, scope: "global" }],
      }),
      batch: [{ entryId: 9, role: "user", text: "Yesterday I visited the botanical garden.", timestamp: lateUtc, charOffset: 0, isPartial: false }],
      conversationId: 1, topicId: "t1", redact: (t) => t,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.records[0]!.date).toBe("2023-07-06");
      expect(parsed.records[0]!.createdAt).toBe(lateUtc);
    }

    const flushPrompts: string[] = [];
    const fx = await createHubFixture({
      ambient: (ctx) => {
        const userContent = ctx.messages.filter((m) => m.role === "user").map((m) => contentText(m.content)).join("\n");
        flushPrompts.push(userContent);
        const aid = Number(userContent.match(/\[entry#(\d+)/)?.[1] ?? 1);
        return JSON.stringify({
          items: [{ category: "fact", summary: "Visited the botanical garden on 2023-07-05", anchorEntryId: aid, scope: "global" }],
        });
      },
    });
    await configureFauxBackground(fx.hub);
    const topic = await fx.hub.createTopic("Garden");
    const entryId = await fx.hub.harness.commit(async (tx) => {
      const e = await tx.appendEntry(KuloUserEntry, topic.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "Yesterday I visited the botanical garden.", attachments: [], createdAt: lateUtc, projectScope: null },
        model: [{ role: "user", content: "Yesterday I visited the botanical garden.", timestamp: lateUtc }],
      });
      await tx.appendEntry(assistant, topic.conversationId as ConversationId, { data: {}, model: [textTurn("Sounds relaxing!")] });
      return Number(e.id);
    }, BG);

    await fx.hub.memoryRuntime.scheduleForArchive(topic.conversationId, entryId + 1, BG);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !flushPrompts.length) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(flushPrompts.some((p) => p.includes("date=2023-07-06 (Thu)"))).toBe(true);
    expect(flushPrompts.some((p) => p.includes("date=2023-07-07"))).toBe(false);
  });

  it("keeps required FLUSH_SYSTEM_PROMPT anchors and specifies anchored relative-window temporal rules", () => {
    expect(FLUSH_SYSTEM_PROMPT).toContain("working-memory ledger entries");
    expect(FLUSH_SYSTEM_PROMPT).toContain("NEVER extract personal health metrics");
    expect(FLUSH_SYSTEM_PROMPT).toContain("date=YYYY-MM-DD (Day)");
    expect(FLUSH_SYSTEM_PROMPT).toContain("preserve the anchor date explicitly");
    expect(FLUSH_SYSTEM_PROMPT).toContain("the week before YYYY-MM-DD");
    expect(FLUSH_SYSTEM_PROMPT).not.toMatch(/locomo|longmemeval|benchmark/i);
  });
});

describe("Round 3 (R3.2) Score-Gated Per-Session Diversity", () => {
  it("diversifyByGroup allows 3rd high-score dominant hit while capping 4th hit and lower-score groups at 2", () => {
    const items = [
      { id: "s1-1", cid: 1, score: 0.94 },
      { id: "s1-2", cid: 1, score: 0.90 },
      { id: "s1-3", cid: 1, score: 0.84 },
      { id: "s1-4", cid: 1, score: 0.81 },
      { id: "s2-1", cid: 2, score: 0.42 },
      { id: "s2-2", cid: 2, score: 0.39 },
      { id: "s2-3", cid: 2, score: 0.35 },
      { id: "s3-1", cid: 3, score: 0.30 },
    ];
    const out = diversifyByGroup(items, (x) => x.cid, {
      maxPerGroup: 2,
      maxHighPerGroup: 3,
      isHighScore: (x) => x.score >= 0.79,
      limit: 6,
    });
    // s1 gets 3 high-score hits (s1-4 capped), s2 capped at 2 (s2-3 capped), s3-1 enters slot 6!
    expect(out.map((x) => x.id)).toEqual(["s1-1", "s1-2", "s1-3", "s2-1", "s2-2", "s3-1"]);
  });

  it("fuseRerankAndRrf enables score-gated 3rd hit only when high-confidence & close to top-1, staying prefix-consistent across pagination", () => {
    const merged = [
      { item: { id: "s1-1", cid: 1 }, rrf: 0.020, hasFts: true, role: "user" as const },
      { item: { id: "s1-2", cid: 1 }, rrf: 0.019, hasFts: true, role: "user" as const },
      { item: { id: "s1-3", cid: 1 }, rrf: 0.018, hasFts: true, role: "user" as const },
      { item: { id: "s1-4", cid: 1 }, rrf: 0.017, hasFts: true, role: "user" as const },
      { item: { id: "s2-1", cid: 2 }, rrf: 0.016, hasFts: false, role: "user" as const },
      { item: { id: "s2-2", cid: 2 }, rrf: 0.015, hasFts: false, role: "user" as const },
      { item: { id: "s2-3", cid: 2 }, rrf: 0.014, hasFts: false, role: "user" as const },
      { item: { id: "s3-1", cid: 3 }, rrf: 0.013, hasFts: false, role: "user" as const },
    ];

    // 1. High-confidence 3rd hit in s1 (0.84 >= 0.50 and within 0.15 of 0.95) passes bypass; s1-4 & s2-3 capped!
    const highReranked = [
      { index: 0, score: 0.95 }, { index: 1, score: 0.90 }, { index: 2, score: 0.84 }, { index: 3, score: 0.81 },
      { index: 4, score: 0.44 }, { index: 5, score: 0.40 }, { index: 6, score: 0.36 }, { index: 7, score: 0.32 },
    ];
    const page1 = fuseRerankAndRrf(merged, highReranked, {
      mode: "search", limit: 6, getGroupKey: (x) => x.cid, maxPerGroup: 2, maxHighPerGroup: 3,
    });
    expect(page1.map((x) => x.id)).toEqual(["s1-1", "s1-2", "s1-3", "s2-1", "s2-2", "s3-1"]);

    // Prefix consistency across cursor pagination (limit 8 starts with exact same 6 items as limit 6!)
    const pageFull = fuseRerankAndRrf(merged, highReranked, {
      mode: "search", limit: 8, getGroupKey: (x) => x.cid, maxPerGroup: 2, maxHighPerGroup: 3,
    });
    expect(pageFull.slice(0, 6).map((x) => x.id)).toEqual(page1.map((x) => x.id));
    expect(pageFull.slice(6).map((x) => x.id)).toEqual(["s1-4", "s2-3"]);

    // 2. Low-scoring 3rd hit in s1 (0.45 < 0.50 & > 0.15 drop below 0.92) stays capped at 2 so s2 & s3 win!
    const dropReranked = [
      { index: 0, score: 0.92 }, { index: 1, score: 0.86 }, { index: 2, score: 0.45 }, { index: 3, score: 0.40 },
      { index: 4, score: 0.44 }, { index: 5, score: 0.42 }, { index: 6, score: 0.38 }, { index: 7, score: 0.35 },
    ];
    const dropOut = fuseRerankAndRrf(merged, dropReranked, {
      mode: "search", limit: 5, getGroupKey: (x) => x.cid, maxPerGroup: 2, maxHighPerGroup: 3,
    });
    expect(dropOut.map((x) => x.id)).toEqual(["s1-1", "s1-2", "s2-1", "s2-2", "s3-1"]);
  });
});

describe("Round 3 (R3.3) Broad-Query Auto-Recall Headroom & Anti-Loop Mismatch Stopping", () => {
  it("injects up to 8 concise memories in router auto-recall while staying strictly within the 1200-char block cap", async () => {
    const reqs: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const fx = await createHubFixture({
      orchestrator: (ctx) => {
        reqs.push({ messages: ctx.messages as Array<{ role: string; content: unknown }> });
        return "Noted.";
      },
    });
    const bm = fx.hub.memoryRuntime.builtinMemory;
    const now = Date.UTC(2026, 5, 1);

    for (let i = 1; i <= 9; i++) {
      await bm.store.retain({
        callerRole: "router", bank: "private", scopeKind: "global", source: "flush",
        sourceId: `hobby:${i}`, evidenceLevel: "user_decision", category: "fact", durability: "permanent",
        content: `Hobby item ${i}: enjoys outdoor weekend activity number ${i}`,
        now: now + i * 1000,
      });
    }

    const topic = await fx.hub.createTopic("Hobbies");
    await sendAndWait(fx.hub, "What outdoor weekend hobby activities do I enjoy?", { topicId: topic.id });
    const req = reqs.at(-1)!;
    const memMsg = req.messages
      .filter((m) => m.role === "user")
      .map((m) => contentText(m.content))
      .find((t) => t.includes("[KULO_MEMORY_CONTEXT builtin-router:"));
    expect(memMsg).toBeTruthy();
    const bulletLines = memMsg!.split("\n").filter((l) => l.startsWith("- "));
    expect(bulletLines.length).toBe(8);
    expect(bulletLines.join("\n").length).toBeLessThanOrEqual(1_200);
    expect(memMsg).toContain("kulo_memory_recall(limit=15)");
  });

  it("includes anti-loop entity/scope mismatch stopping and broad-query recall guidance in prompts and search hints", async () => {
    const tmpId = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-r3-orch-"));
    cleanups.push(() => fs.rmSync(tmpId, { recursive: true, force: true }));

    for (const [lang, expected] of [
      ["en", ["after`/`before` `YYYY-MM-DD` and date-only scans", "stop searching immediately", "limit=15"]],
      ["zh", ["after`/`before` `YYYY-MM-DD` and date-only scans", "立即停止搜索", "limit=15"]],
    ] as const) {
      const sections = createOrchestratorSections({
        getIdentityDir: () => tmpId,
        getLanguage: () => lang,
        getRoles: () => ({}),
        getEnvs: () => [],
        getBuiltinMemoryState: () => ({ active: true, sharedActive: true }),
      });
      const rendered = await sections.find((s) => s.key === "kulo_memory")!.render(
        { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as never,
        BG,
      );
      for (const snippet of expected) expect(rendered).toContain(snippet);
    }

    const acpEn = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "en", kind: "hermes", posture: "federated_os" });
    const acpZh = buildMainBrainStaticPrompt({ agentName: "Kulo", language: "zh", kind: "hermes", posture: "federated_os" });
    expect(acpEn).toContain("stop & abstain on mismatch");
    expect(acpEn).toContain("limit=15");
    expect(acpZh).toContain("立即停查");
    expect(acpZh).toContain("limit=15");

    const { hub } = await createHubFixture();
    const history = hub.memoryRuntime.builtinMemory.history;
    const caller = await hub.createTopic("HintCheck");
    const res = await history.search(caller.conversationId, { query: "nonexistent topic check", scope: "personal" });
    expect(res.hint).toContain("立即停止搜索");
    expect(res.matches).toEqual([]);
    expect(res.hint).toContain("未命中");
    expect(res.hint).toContain("未知");
    expect(res.hint).not.toContain("history_read");
  });
});
