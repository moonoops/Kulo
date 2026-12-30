import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { MemoryHistoryResult, MemoryHistorySearch } from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createMainBrainMemoryBridge } from "../packages/hub/src/main-brain-memory-bridge.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import { createHistoryToolsExtension } from "../packages/hub/src/tools-history.js";
import { contentText, createHubFixture } from "./helpers/hub-harness.js";

const first = "orchard lantern festival", second = "orchard lantern schedule";
const refs = (page: MemoryHistoryResult) => page.matches.map(m => m.ref);
const strings = (page: MemoryHistoryResult) => page.matches.map(m => m.excerpt);

async function fixture(interval = 86_400_000, long = -1) {
  const { hub } = await createHubFixture();
  const memory = hub.memoryRuntime.builtinMemory, history = memory.history;
  const source = await hub.createTopic("Festival notes"), caller = Number(hub.rootConversation.id);
  const content = Array.from({ length: 17 }, (_, index) =>
    `Orchard lantern festival schedule ${index}. ` + (index === long ? "Long text. ".repeat(150) : "Confirmed."));
  const ids = await hub.harness.commit(async tx => {
    const entries: number[] = [];
    for (const [i, text] of content.entries()) {
      const createdAt = Date.UTC(2026, 0, 1) + interval * i;
      const entry = await tx.appendEntry(KuloUserEntry, source.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text, attachments: [], createdAt, projectScope: null },
        model: [{ role: "user", content: text, timestamp: createdAt }],
      });
      entries.push(Number(entry.id));
    }
    return entries;
  }, BG);
  await history.drain();
  const search = (query: string, turn?: number, extra?: Partial<MemoryHistorySearch>, from = caller) =>
    history.search(from, { query, limit: 4, ...extra }, BG, turn ? [turn] : undefined);
  return { hub, source, caller, memory, history, search, content, ids };
}

describe("coverage across related history searches in one main-brain turn", () => {
  it("treats only an empty built-in cursor as the first page and preserves the filters for continuation", async () => {
    const { history, caller, search } = await fixture();
    const ext = createHistoryToolsExtension(() => { throw new Error("unexpected legacy access"); }, () => history);
    const tool = ext.tools!.find(t => t.name === "kulo_history_search")!;
    const filters = { role: "user", limit: 2, after: Date.UTC(2026, 0, 6) } as const;
    const invoke = (cursor: string) => tool.execute({ query: first, ...filters, cursor } as never,
      { conversationId: caller, snapshot: async () => undefined } as never, BG);
    const expected = await search(first, undefined, { ...filters, limit: 4 });
    const page = await invoke("");
    expect(page.isError, JSON.stringify(page.output)).not.toBe(true);
    const result: MemoryHistoryResult = JSON.parse(contentText(page.output));
    expect(refs(result)).toEqual(refs(expected).slice(0, 2));
    expect(result.nextCursor).toBeTruthy();
    const next = await invoke(result.nextCursor!);
    expect(refs(JSON.parse(contentText(next.output)))).toEqual(refs(expected).slice(2));
    for (const cursor of [" ", "stale"]) {
      const rejected = await invoke(cursor);
      expect(rejected.isError).toBe(true);
      expect(contentText(rejected.output)).toContain("history_revision_changed");
    }
  });

  it("remembers complete quotes on later pages without changing page order or leaking coverage across turns", async () => {
    const { search } = await fixture();
    const all = refs(await search(first, undefined, { limit: 20 }));
    const a = await search(first, 901);
    const b = await search(first, 901, { cursor: a.nextCursor });
    expect(refs(b)).toEqual(all.slice(4, 8));
    const later = await search(first, 901, { cursor: b.nextCursor, limit: 2 });
    expect(refs(later)).toEqual(all.slice(8, 10));
    expect(refs(await search(second, 901))).toEqual([all[0], all[10], all[11], all[1]]);
    expect(refs(await search(first, 901, { cursor: a.nextCursor }))).toEqual(refs(b));
    expect(refs(await search(first, 902, { cursor: a.nextCursor }))).toEqual(refs(b));
    expect(refs(await search(first, 902))).toEqual(all.slice(0, 4));
    expect(refs(await search(second, 902))).toEqual([all[0], ...all.slice(4, 7)]);
  });

  it("keeps the strongest quote and preserves a reversible, repeatable ordering across pages", async () => {
    const { search, content } = await fixture();
    const ordinary = await search(second, undefined, { limit: 20 });
    expect(ordinary.matches).toHaveLength(content.length);
    const before = await search(first, 101);
    const after = await search(second, 101);
    expect(refs(before)).toEqual(refs(ordinary).slice(0, 4));
    expect(refs(after)).toEqual([refs(ordinary)[0], ...refs(ordinary).slice(4, 7)]);
    await search("orchard lantern dates", 101);
    expect(refs(await search(second, 101))).toEqual(refs(after));
    expect(refs(await search(second, 101, { sort: "relevance" }))).toEqual(refs(after));
    expect(refs(await search(first, 101))).toEqual(refs(before));
    const all = refs(after);
    let cursor = after.nextCursor;
    for (let i = 0; cursor && i < 10; i++) {
      const page = await search(second, 101, { limit: 3, cursor });
      all.push(...refs(page));
      cursor = page.nextCursor;
    }
    expect(cursor).toBeUndefined();
    expect(all).toHaveLength(content.length);
    expect(new Set(all)).toEqual(new Set(refs(ordinary)));
    expect(refs(await search(second, 102))).toEqual(refs(before));
    expect(refs(await search(second))).toEqual(refs(before));
  });

  it("does not spread coverage across callers, exact modes, filters, or chronological searches", async () => {
    const { search, source } = await fixture();
    const ordinary = await search(second);
    await search(first, 201);
    const unrelated = "confirmed schedule notes";
    expect(refs(await search(unrelated, 201))).toEqual(refs(await search(unrelated)));
    const options: Array<Partial<MemoryHistorySearch>> = [
      { mode: "keywords" }, { mode: "phrase" }, { role: "user" }, { sort: "chronological" },
      { after: Date.UTC(2025, 0, 1) }, { before: Date.UTC(2027, 0, 1) }, { limit: 2 },
    ];
    for (const extra of options) {
      expect(refs(await search(second, 201, extra))).toEqual(refs(await search(second, undefined, extra)));
      await search(first, 202, extra);
    }
    expect(refs(await search(second, 202))).toEqual(refs(ordinary));
    expect(strings(await search(second, 201, {}, source.conversationId))).toEqual(strings(ordinary));
  });

  it("retains truncated turns for verification and only defers complete adjacent quotes", async () => {
    const { search, history, content, caller } = await fixture(1000, 15);
    const original = await search(first, 301);
    const truncated = original.matches[1]!;
    expect(truncated.excerpt.length).toBeLessThan(truncated.totalLength);
    const page = await search(second, 301);
    expect(page.matches[1]?.ref).toBe(truncated.ref);
    expect((await history.read(caller, { ref: truncated.ref, offset: 0, limit: 3000 })).text).toBe(content[15]);
    expect(page.matches.some(m => m.excerpt === content[12])).toBe(true);
    expect(page.matches.some(m => m.excerpt === content[11])).toBe(false);
  });

  it("takes the turn from the authenticated MCP context and rechecks grants for cursor and quote access", async () => {
    const { hub, memory, caller, source, history, ids } = await fixture();
    const bridge = createMainBrainMemoryBridge({ harness: hub.harness, builtinMemory: memory, history: hub.history, authorizedHistory: history });
    const dispatch = createMainBrainMcpDispatcher({
      authorizeToolCall: inv => ({ conversationId: caller, topicId: "root", envId: "local",
        inputEntryIds: [inv.turnToken === "next" ? ids[1]! : ids[0]!], markPrivateHealth: () => {} }),
      dispatchTicketForModel: async () => { throw new Error("unexpected"); },
      stopTicket: async () => { throw new Error("unexpected"); },
      listTickets: async () => ({ tickets: [] }), ...bridge, redact: s => s,
    });
    const call = (query: string, turnToken = "initial", extra = {}) => dispatch({
      scopeKind: "main", name: "kulo_memory", conversationId: caller, turnToken, envId: "local", runId: "run",
      taskId: "chat", cwd: "/tmp", runEpoch: 1, allowSubagents: false, args: { action: "history_search", query, limit: 4, ...extra },
    }) as Promise<MemoryHistoryResult>;
    const a = await call(first);
    const b = await call(second);
    expect(refs(b)[0]).toBe(refs(a)[0]);
    expect(refs(b)[1]).not.toBe(refs(a)[1]);
    await expect(call(first, "initial", { inputEntryIds: [7] })).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    expect(refs(await call(second, "next"))).toEqual(refs(a));
    await hub.deleteTopic(source.id);
    await expect(call(second, "initial", { cursor: b.nextCursor })).rejects.toMatchObject({ status: 409 });
    await expect(history.read(caller, { ref: b.matches[0]!.ref })).rejects.toMatchObject({ status: 403 });
  });
});
