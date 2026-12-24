import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createMainBrainAutoRecall } from "../packages/hub/src/main-brain-auto-recall.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";

const assistant = defineEntry<JsonObject>(AssistantEntry.kind);

async function fixture() {
  const { hub } = await createHubFixture();
  const builtinMemory = hub.memoryRuntime.builtinMemory;
  const history = builtinMemory.history;
  const source = await hub.createTopic("Notes");
  const topic = await hub.createTopic("Follow-up");
  const caller = topic.conversationId;
  const auto = createMainBrainAutoRecall({ harness: hub.harness, builtinMemory });
  const append = (cid: number, text: string, reply?: string, createdAt = Date.now()) =>
    hub.harness.commit(async tx => {
      const entry = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
        data: { kuloContentVersion: 1, text, attachments: [], createdAt, projectScope: null },
        model: [{ role: "user", content: text, timestamp: createdAt }],
      });
      if (reply) await tx.appendEntry(assistant, cid as ConversationId, { data: {}, model: [textTurn(reply)] });
      return Number(entry.id);
    }, BG);
  const note = (text: string, reply = "Okay.", createdAt?: number) =>
    append(source.conversationId, text, reply, createdAt);
  const ask = async (query: string) => auto({
    conversationId: caller, topicId: topic.id, inputEntryIds: [await append(caller, query)],
  });
  const original = async (frame: string | undefined) => {
    const ref = frame?.match(/#kulo-source-([a-f0-9]{40})/)?.[1];
    expect(ref).toBeTruthy();
    return history.original({ ref: ref! }, topic.id);
  };
  return { hub, history, source, caller, note, ask, original };
}

describe("natural-language history across topics", () => {
  it("understands an English follow-up with an implied reference to an earlier event", async () => {
    const f = await fixture();
    const fact = "The rehearsal was in the Juniper Room.";
    await f.note(fact);
    await f.history.drain();
    const frame = await f.ask("Where was the rehearsal again?");
    expect(frame).toEqual(expect.stringContaining("Juniper Room"));
    expect(await f.original(frame)).toMatchObject({ role: "user", text: fact });
  });

  it("keeps a fact when the user also asks a question in the same message", async () => {
    const f = await fixture();
    const fact = "I left my binoculars in the green trunk. Can you help me pack for tomorrow?";
    await f.note(fact);
    await f.history.drain();
    const frame = await f.ask("Where did I leave my binoculars?");
    expect(frame).toEqual(expect.stringContaining("green trunk"));
    expect(await f.original(frame)).toMatchObject({ role: "user", text: fact });
  });

  it("matches a singular English noun in the question to the user's plural wording", async () => {
    const f = await fixture();
    await f.note("My sketchbooks are on the oak shelf.");
    await f.history.drain();
    expect(await f.ask("Where is my sketchbook?")).toEqual(expect.stringContaining("oak shelf"));
  });

  it("quotes a previous assistant recommendation only when asked what the assistant said", async () => {
    const f = await fixture();
    const reply = "I recommended the Willow studio for pottery classes.";
    await f.note("I am looking for a new hobby.", reply);
    await f.history.drain();
    expect(await f.ask("Which pottery studio did I choose?")).toBeUndefined();
    const frame = await f.ask("Which pottery studio did you recommend to me?");
    expect(frame).toEqual(expect.stringContaining("Willow"));
    expect(await f.original(frame)).toMatchObject({ role: "assistant", text: reply });
  });

  it("does not use repeated questions or an uncited answer echo as fresh evidence", async () => {
    const f = await fixture();
    const question = "Where did I leave my umbrella?";
    const fact = "My umbrella is in locker fourteen.";
    await f.note(fact);
    await f.note(question);
    await f.history.drain();
    const frame = await f.ask(question);
    expect(frame).toEqual(expect.stringContaining("locker fourteen"));
    expect(frame).not.toContain(question);
    await f.hub.harness.commit(async tx => {
      await tx.appendEntry(assistant, f.caller as ConversationId, { data: {}, model: [textTurn(fact)] });
    }, BG);
    await f.history.drain();
    await f.hub.deleteTopic(f.source.id);
    await f.history.drain();
    expect(await f.ask(question)).toBeUndefined();
    expect((await f.history.search(f.caller, { query: "locker fourteen", mode: "phrase" })).matches).toEqual([]);
  });

  it("does not attribute an assistant suggestion to someone asking what they told us", async () => {
    const f = await fixture();
    await f.note("我最终选了青松陶艺。", "你大概会喜欢榆树陶艺工作室。");
    await f.note("I want a new hobby.", "Try Willow pottery studio.");
    await f.history.drain();
    const frame = await f.ask("我上次跟你说过的陶艺工作室是哪家？");
    expect(frame).toContain("青松");
    expect(frame).not.toContain("榆树");
    for (const query of ["Can you remind me where the pottery studio is?", "Which pottery studio did I choose in our previous chat?"]) {
      const result = await f.history.search(f.caller, { query });
      expect(result.matches.some(m => m.role === "assistant")).toBe(false);
    }
  });

  it("keeps an unanswered suggestion out of ranked evidence but available to verbatim lookup", async () => {
    const f = await fixture();
    await f.note("I ordered soup.");
    await f.note("Did I order dumplings for dinner?");
    await f.history.drain();
    const ranked = await f.history.search(f.caller, { query: "What did I order for dinner?" });
    expect(ranked.matches.map(m => m.excerpt)).toEqual(["I ordered soup."]);
    const exact = await f.history.search(f.caller, { query: "dumplings", mode: "phrase" });
    expect(exact.matches).toHaveLength(1);
  });

  it("blocks access numbers in either order while retaining separate revocations", async () => {
    const f = await fixture();
    const dummy = "0".repeat(5);
    await f.note(dummy + " 是我家门禁码。");
    await f.note("家里门禁码\n" + dummy);
    await f.note(dummy + " is the door code.");
    await f.note("门禁码已经作废，请到前台登记。");
    await f.history.drain();
    expect((await f.history.search(f.caller, { query: dummy })).matches).toEqual([]);
    const hits = await f.history.search(f.caller, { query: "门禁码" });
    expect(hits.matches.map(m => m.excerpt)).toEqual(["门禁码已经作废，请到前台登记。"]);
  });

  it("uses relevance for a full question but preserves explicit phrase and all-keyword searches", async () => {
    const f = await fixture();
    const fact = "I stored the telescope in the attic.";
    await f.note(fact);
    await f.history.drain();
    const input = { query: "Where did I store my telescope?", scope: "personal" as const };
    const search = (args: typeof input & { mode?: "phrase" | "keywords" }) => f.history.search(f.caller, args);
    expect((await search(input)).matches).toMatchObject([{ role: "user", excerpt: fact }]);
    for (const mode of ["keywords", "phrase"] as const) expect((await search({ ...input, mode })).matches).toEqual([]);
    const pair = { ...input, query: "telescope attic" };
    expect((await search({ ...pair, mode: "keywords" })).matches).toHaveLength(1);
    expect((await search({ ...pair, mode: "phrase" })).matches).toEqual([]);
  });

  it("keeps date bounds across relevance pages and immediately invalidates revoked cursors and citations", async () => {
    const f = await fixture();
    const day = (n: number) => Date.UTC(2026, 2, n);
    for (const n of [1, 2, 3, 4]) await f.note("My violin lesson was in room " + n + ".", "Okay.", day(n));
    await f.history.drain();
    const input = { query: "Where was my violin lesson?", scope: "personal" as const, after: day(2), before: day(4), limit: 1 };
    const first = await f.history.search(f.caller, input);
    expect(first.matches).toHaveLength(1);
    expect(first.nextCursor).toBeTruthy();
    const next = { ...input, cursor: first.nextCursor! };
    const second = await f.history.search(f.caller, next);
    expect(second.matches).toHaveLength(1);
    expect(second.nextCursor).toBeUndefined();
    const hits = [...first.matches, ...second.matches].sort((a, b) => a.createdAt - b.createdAt);
    expect(hits.map(h => [h.createdAt, h.date])).toEqual([[day(2), "2026-03-02"], [day(3), "2026-03-03"]]);
    const ref = first.matches[0]!.ref;
    expect(await f.history.read(f.caller, { ref })).toMatchObject({ text: first.matches[0]!.excerpt });
    await f.hub.deleteTopic(f.source.id);
    await expect(f.history.search(f.caller, next)).rejects.toMatchObject({ status: 409 });
    await expect(f.history.read(f.caller, { ref })).rejects.toMatchObject({ status: 403 });
  });

  it("keeps surrounding quotes inside the requested time range, including second neighbors", async () => {
    const f = await fixture();
    const t = Date.UTC(2026, 1, 3, 10);
    for (const [i, note] of ["Earlier proposal.", "The first draft.", "The meeting is in Cedar.",
      "The final agenda.", "Later correction."].entries()) await f.note(note, "", t + i * 1000);
    await f.history.drain();
    const query = "Cedar";
    const broad = (await f.history.search(f.caller, { query })).matches[0]!;
    expect(broad.prevContext?.text).toContain("Earlier proposal.");
    expect(broad.nextContext?.text).toContain("Later correction.");
    const narrow = (await f.history.search(f.caller, { query, after: t + 1000, before: t + 4000 })).matches[0]!;
    expect(narrow.prevContext?.text).toBe("The first draft.");
    expect(narrow.nextContext?.text).toBe("The final agenda.");
    const only = (await f.history.search(f.caller, { query, after: t + 2000, before: t + 3000 })).matches[0]!;
    expect([only.prevContext, only.nextContext]).toEqual([undefined, undefined]);
    expect(only.ref).not.toBe(broad.ref);
    const read = await f.history.read(f.caller, { ref: only.ref });
    expect([read.text, read.prevContext, read.nextContext]).toEqual(["The meeting is in Cedar.", undefined, undefined]);
    const ordinary = await f.history.read(f.caller, { ref: broad.ref });
    expect(ordinary.nextContext?.text).toContain("Later correction.");
    await f.hub.deleteTopic(f.source.id);
    await expect(f.history.read(f.caller, { ref: only.ref })).rejects.toMatchObject({ status: 403 });
  });

  it("does not reattach the assistant's text on opening a user-only quote", async () => {
    const f = await fixture();
    await f.note("The venue is Maple.", "I think the venue might be Pine.");
    await f.history.drain();
    const { matches: [hit] } = await f.history.search(f.caller, { query: "Maple", role: "user" });
    expect(hit!.nextContext).toBeUndefined();
    const page = await f.history.read(f.caller, { ref: hit!.ref });
    expect(page.text).toBe("The venue is Maple.");
    expect(page.nextContext).toBeUndefined();
  });

  it("leaves casual greetings and thanks free of historical context", async () => {
    const f = await fixture();
    await f.note("My morning routine starts with coffee. Thanks for asking.");
    await f.history.drain();
    expect(await f.ask("Good morning!")).toBeUndefined();
    expect(await f.ask("Thanks for your help!")).toBeUndefined();
  });
});
