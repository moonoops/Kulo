import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { TopicSummary, WorkspaceAgent } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createMainBrainMemoryBridge } from "../packages/hub/src/main-brain-memory-bridge.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { allToolResultsText, createHubFixture, sendAndWait, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { picked } from "./selected-mentions.js";

async function setup() {
  const { hub } = await createHubFixture();
  const memory = hub.memoryRuntime.builtinMemory, history = memory.history, collab = hub.collaboration;
  const coder = await collab.saveAgent({ name: "Coder", instructions: "", memory: "" }), designer = await collab.saveAgent({ name: "Designer", instructions: "", memory: "" });
  const group = await collab.saveTopic({ title: "出行", members: [coder.id, "kulo"] });
  const restricted = await collab.saveTopic({ title: "车票", parentId: group.id, members: [coder.id] });
  const topics = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics!;
  const direct = topics[coder.topicId]!.conversationId, other = topics[designer.topicId]!.conversationId;
  const root = Number(hub.rootConversation.id);
  let createdAt = Date.UTC(2026, 11, 19);
  const append = (cid: number, text: string) => hub.harness.commit(async tx => {
    createdAt += 3600000;
    const e = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
      data: { kuloContentVersion: 1, text, attachments: [], createdAt, projectScope: null },
      model: [{ role: "user", content: text, timestamp: createdAt }],
    });
    return Number(e.id);
  }, BG);
  const turn = (topic: TopicSummary, agent: Pick<WorkspaceAgent, "id" | "name">) => hub.harness.commit(async tx => {
    const state = await tx.doc(KuloStateDoc);
    state.workspaceReplies ??= {};
    state.workspaceReplies[String(topic.conversationId)] = {
      author: { id: agent.id, name: agent.name }, remaining: [], sourceSubmissionId: 1,
      revision: state.topics![topic.id]!.assistantRevision ?? 0, cursor: 0,
    };
  }, BG);
  await append(root, "旅途标记 主会话");
  await append(direct, "旅途标记 研发私聊");
  await append(other, "旅途标记 设计私聊");
  await append(group.conversationId, "旅途标记 共同讨论");
  await append(group.conversationId, "旅途标记 早期决定");
  await append(restricted.conversationId, "旅途标记 限定事项");
  await history.drain();
  const input = { query: "旅途标记", mode: "phrase" as const };
  const list = async (cid: number) => (await history.search(cid, input)).matches.map(m => m.excerpt.slice(5)).sort();
  return { hub, history, memory, root, coder, designer, group, restricted, direct, other, append, turn, input, list };
}

describe("Workspace verbatim history", () => {
  it("recaps only the current chat before this request, binding each quote to its reader", async () => {
    const f = await setup(), cid = f.group.conversationId;
    await f.turn(f.group, f.coder);
    await f.append(cid, "第三次讨论");
    const request = await f.append(cid, "我们最近说了什么？");
    await f.append(cid, "本轮之后的消息");
    await f.history.drain();
    const enhanceHistoryHits = vi.fn(async () => []);
    f.history.setRawRag({ isEnabled: () => true, scheduleIndexing: () => {}, enhanceHistoryHits });
    const page = await f.history.recent(cid, request, 2);
    expect(page.coverage).toMatchObject({ scope: "conversation", eligible: 1, indexed: 1, pending: false });
    expect(page.matches.map(m => m.excerpt)).toEqual(["旅途标记 早期决定", "第三次讨论"]);
    expect(enhanceHistoryHits).not.toHaveBeenCalled();
    expect(page.matches.every(m => m.citation.includes(m.ref) && m.role === "user" && m.source?.title === f.group.title)).toBe(true);
    const ref = page.matches.at(-1)!.ref;
    const original = await f.history.read(cid, { ref });
    expect(original.text).toBe("第三次讨论");
    expect(original.nextContext).toBeUndefined();
    await expect(f.history.read(f.direct, { ref })).rejects.toMatchObject({ status: 403 });
    await f.turn(f.group, { id: "kulo", name: "Kulo" });
    await expect(f.history.read(cid, { ref })).rejects.toMatchObject({ status: 403 });
    await f.turn(f.restricted, f.designer);
    await expect(f.history.recent(f.restricted.conversationId, request)).rejects.toMatchObject({ status: 403 });
  });

  it.each(["before request", "during answer"])("drops quotations revoked %s in a live tool round", async when => {
    let round = 0, prompt = "", revoke: () => Promise<void>;
    const { hub } = await createHubFixture({ respond: async ctx => {
      if (++round === 1) return toolTurn("kulo_history_search", { query: "内部代号", mode: "phrase" });
      prompt = JSON.stringify(ctx.messages);
      if (when === "during answer") await revoke();
      return "内部代号是青岚";
    } });
    const member = await hub.collaboration.saveAgent({ name: "Coder", instructions: "", memory: "" });
    const cid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![member.topicId]!.conversationId;
    const history = hub.memoryRuntime.builtinMemory.history;
    await hub.harness.commit(async tx => {
      const text = "内部代号是青岚", createdAt = Date.now();
      await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
        data: { kuloContentVersion: 1, text, attachments: [], createdAt, projectScope: null },
        model: [{ role: "user", content: text, timestamp: createdAt }],
      });
    }, BG);
    await history.drain();
    revoke = async () => { await history.setEnabled(false, (await history.options()).revision); };
    if (when === "before request") {
      const search = history.search.bind(history);
      vi.spyOn(history, "search").mockImplementationOnce(async (...args) => {
        const res = await search(...args);
        await revoke();
        return res;
      });
    }
    await sendAndWait(hub, "还记得内部代号吗？");
    const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "assistant"));
    expect(round).toBe(when === "before request" ? 1 : 2);
    expect(prompt.includes("青岚")).toBe(when === "during answer");
    expect(view.messages.filter(m => m.role === "assistant").at(-1)?.text).toContain("历史权限已变更");
  });
  it("does a single authorized lookup for a specific request to verify earlier quotes and never for casual or negated requests", async () => {
    const f = await setup();
    const question = "我和 Coder 之前在私聊讨论过旅途标记。请找一下当时的原话。";
    const lookups: number[][] = [];
    f.history.setRawRag({
      isEnabled: () => true, scheduleIndexing: () => {},
      enhanceHistoryHits: async input => {
        lookups.push(input.sources.map(s => s.cid));
        return input.ftsHits.map(c => ({ ...c, semantic: false, position: c.position ?? 0 }));
      },
    });
    const ask = async (text: string) => f.history.evidence(f.root, await f.append(f.root, text), text, () => false);
    const result = await ask(question);
    expect(lookups).toHaveLength(1);
    expect(lookups[0]).toContain(f.direct);
    expect(lookups[0]).not.toContain(f.other);
    expect(result).toContain("研发私聊");
    expect(result).toContain("Coder");
    expect(result).toContain("#kulo-source-");
    expect(result).not.toContain("设计私聊");
    expect(await ask("请核对当时天文台观测彗星的两处依据。")).toContain("未找到能核实");
    lookups.length = 0;
    for (const text of ["早", "找一下当时的原话。", "不要查旅途标记的原话。", "Coder 的事情做到哪了？"]) await ask(text);
    const fake = await f.append(f.root, "早");
    await f.history.evidence(f.root, fake, question, () => false);
    expect(lookups.flat()).not.toContain(f.direct);
  });
  it("keeps both signed group answers tied to the one authorized user request", async () => {
    let n = 0;
    const { hub } = await createHubFixture({ respond: () => "联合评审意见 " + ++n });
    const { collaboration: c } = hub;
    const a = await c.saveAgent({ name: "Coder", instructions: "", memory: "" });
    const b = await c.saveAgent({ name: "Designer", instructions: "", memory: "" });
    const group = await c.saveTopic({ title: "评审", members: [a.id, b.id] });
    const text = "@Coder @Designer 各自给出意见";
    await sendAndWait(hub, text, { topicId: group.id, ...picked(text, a, b) });
    await waitForTopicSettled(hub, group.id, view => view.messages.filter(m => m.role === "assistant").length === 2);
    const history = hub.memoryRuntime.builtinMemory.history;
    await history.drain();
    const answer = await history.search(Number(hub.rootConversation.id), { query: "联合评审意见", mode: "phrase" });
    expect(answer.matches.map(m => m.source?.author).sort()).toEqual(["Coder", "Designer"]);
    for (const match of answer.matches) {
      const page = await history.read(Number(hub.rootConversation.id), { ref: match.ref });
      expect(page.source).toEqual(match.source);
      expect(page.text).toBe(match.excerpt);
    }
  });

  it("rejects queued index batches, late reranking and out-of-scope memory writes after access changes", async () => {
    const f = await setup();
    const rag = f.memory.rawRag;
    const batch = f.history.index.pendingChunks("synthetic");
    await f.history.authorizeIndex(batch);
    const bridge = createMainBrainMemoryBridge({ harness: f.hub.harness, builtinMemory: f.memory, history: f.hub.history, authorizedHistory: f.history });
    const other = { conversationId: f.other, topicId: f.designer.topicId };
    await expect(bridge.memoryRetain({ ...other, content: "写入全局" })).rejects.toMatchObject({ status: 403 });
    await expect(bridge.memoryRecall({ ...other, query: "跨成员读取" })).rejects.toMatchObject({ status: 403 });
    await rag.updateConfig({ enabled: true, expectedRevision: (await rag.getStateView()).config.revision });
    const before = await f.history.options();
    vi.spyOn(rag.local, "getStatus").mockResolvedValue({ state: "ready" });
    const rank = vi.spyOn(rag.local, "rerank").mockResolvedValue([]);
    vi.spyOn(rag.local, "embed").mockImplementation(async (_preset, texts, kind) => {
      if (kind === "query") await f.history.setEnabled(false, before.revision);
      return texts.map(() => new Float32Array([1, 0]));
    });
    await expect(f.history.search(f.root, { query: "旅途标记" })).rejects.toMatchObject({ status: 403 });
    expect(rank).not.toHaveBeenCalled();
    await expect(f.history.authorizeIndex(batch)).rejects.toMatchObject({ status: 403 });
    vi.restoreAllMocks();
  });
  it("allows on-demand cross-member lookup only from Kulo's root and only within the reader's grants", async () => {
    const f = await setup();
    expect(await f.list(f.root)).toEqual(["主会话", "研发私聊", "设计私聊", "共同讨论", "早期决定", "限定事项"].sort());
    expect(await f.list(f.direct)).toEqual(["研发私聊", "共同讨论", "早期决定", "限定事项"].sort());
    expect(await f.list(f.other)).toEqual(["设计私聊"]);
    const active = await f.history.search(f.root, { ...f.input, scope: "conversation" });
    expect(active.matches.map(m => m.excerpt)).toEqual(["旅途标记 主会话"]);
    const result = await f.history.search(f.root, { query: "研发私聊" });
    expect(result.matches[0]?.source).toMatchObject({ kind: "direct", title: "Coder" });
    const ref = result.matches[0]!.ref;
    expect((await f.history.read(f.root, { ref })).source).toEqual(result.matches[0]!.source);
    await expect(f.history.read(f.other, { ref })).rejects.toMatchObject({ status: 403 });
    const target = await f.append(f.root, "之前关于旅途标记我们怎么说的？");
    const preview = await f.history.evidence(f.root, target, "之前关于旅途标记我们怎么说的？", () => false);
    expect(preview ?? "").not.toMatch(/研发私聊|设计私聊|限定事项|共同讨论/);
  });

  it("binds group references, cursors and late semantic answers to the active member, including Kulo", async () => {
    const f = await setup(), cid = f.group.conversationId;
    const input = { ...f.input, limit: 1, scope: "conversation" as const };
    await f.turn(f.group, f.coder);
    const first = await f.history.search(cid, input);
    expect(first.nextCursor).toBeTruthy();
    const ref = first.matches[0]!.ref;
    await f.turn(f.group, { id: "kulo", name: "Kulo" });
    await expect(f.history.read(cid, { ref })).rejects.toMatchObject({ status: 403 });
    await expect(f.history.search(cid, { ...input, cursor: first.nextCursor })).rejects.toMatchObject({ status: 409 });
    expect(await f.list(cid)).toEqual(["共同讨论", "早期决定"].sort());
    await f.turn(f.restricted, f.coder);
    expect(await f.list(f.restricted.conversationId)).toEqual(["限定事项"]);
    await f.turn(f.restricted, f.designer);
    await expect(f.list(f.restricted.conversationId)).rejects.toMatchObject({ status: 403 });
    f.history.setRawRag({
      isEnabled: () => true, scheduleIndexing: () => {},
      enhanceHistoryHits: async () => { await f.turn(f.group, f.coder); return undefined; },
    });
    await expect(f.history.search(cid, { query: "旅途标记" })).rejects.toMatchObject({ status: 403 });
  });

  it("permits newly invited readers to get older public quotes, expiring old links on removal and rejoin", async () => {
    const f = await setup();
    const update = (revision: number, join: boolean) => f.hub.collaboration.saveTopic({
      id: f.group.id, revision, members: [f.coder.id, "kulo", ...(join ? [f.designer.id] : [])],
    });
    const joined = await update(f.group.collaboration!.revision, true);
    expect(await f.list(f.other)).toEqual(["设计私聊", "早期决定", "共同讨论"].sort());
    const { matches } = await f.history.search(f.other, { query: "早期决定" });
    const ref = matches[0]!.ref;
    const removed = await update(joined.collaboration!.revision, false);
    await expect(f.history.read(f.other, { ref })).rejects.toMatchObject({ status: 403 });
    await update(removed.collaboration!.revision, true);
    await expect(f.history.read(f.other, { ref })).rejects.toMatchObject({ status: 403 });
    const current = await f.history.search(f.other, { query: "早期决定" });
    expect(current.matches[0]!.ref).not.toBe(ref);
  });

  it("uses the same authorized semantic path for explicit conversation searches in the built-in and ACP tools", async () => {
    let phase = 0, body = "";
    const query = "长途公务为何偏好铁路？";
    const { hub } = await createHubFixture({ respond: ctx => {
      if (++phase === 2) return toolTurn("kulo_history_search", { query, scope: "conversation" });
      body = allToolResultsText(ctx);
      return "收到";
    } });
    const coder = await hub.collaboration.saveAgent({ name: "Coder", instructions: "", memory: "" });
    const mem = hub.memoryRuntime.builtinMemory, history = mem.history;
    await sendAndWait(hub, "坐飞机容易头晕，以后出差尽量选高铁", { topicId: coder.topicId });
    await waitForTopicSettled(hub, coder.topicId);
    await history.drain();
    const cid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![coder.topicId]!.conversationId;
    expect((await history.search(cid, { query: "头晕", mode: "phrase" })).matches.length).toBe(1);
    const calls: number[][] = [];
    history.setRawRag({
      isEnabled: () => true, scheduleIndexing: () => {},
      enhanceHistoryHits: async input => {
        calls.push(input.sources.map(s => s.cid));
        return history.index.find(input.sources, ["头晕"], { query }, 0, 2).map(c => ({ ...c, semantic: true, position: 0 }));
      },
    });
    await sendAndWait(hub, query, { topicId: coder.topicId });
    await waitForTopicSettled(hub, coder.topicId, v => v.messages.filter(m => m.role === "assistant").length >= 2);
    expect(body).toContain("坐飞机容易头晕");
    expect(body).toContain("citation");
    const bridge = createMainBrainMemoryBridge({ harness: hub.harness, builtinMemory: mem, history: hub.history, authorizedHistory: history });
    const hits = await bridge.historySearch(cid, query, { scope: "conversation" });
    expect(JSON.stringify(hits)).toContain("坐飞机容易头晕");
    const exact = await bridge.historySearch(cid, query, { scope: "conversation", mode: "phrase" });
    expect(JSON.stringify(exact)).not.toContain("坐飞机容易头晕");
    expect(calls).toEqual([[cid], [cid]]);
    const fallback = vi.spyOn(hub.history, "search");
    await history.setEnabled(false, (await history.options()).revision);
    await expect(bridge.historySearch(cid, query, { scope: "conversation" })).rejects.toMatchObject({ status: 403 });
    expect(fallback).not.toHaveBeenCalled();
  });
});
