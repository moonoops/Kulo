import type { ConversationId } from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { GROUP_CONTEXT_PREFIX, stripGroupContext } from "../packages/hub/src/builtin-memory-entries.js";
import { WorkspaceReceived } from "../packages/hub/src/chat-submissions.js";
import { groupLink } from "../packages/hub/src/conversation-links.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { configureFauxBackground, createHubFixture, lastUserText } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";
import { picked, mainMember } from "./selected-mentions.js";

async function group() {
  const { hub, scripted } = await createHubFixture({ fallback: "ok" });
  const agent = await hub.collaboration.saveAgent({
    name: "Neon", avatar: "game", instructions: "private-instructions", memory: "private-memory",
  });
  const topic = await hub.collaboration.saveTopic({
    title: "讨论", note: "private-topic-note", members: ["kulo", agent.id],
  });
  const send = (content: string, member?: typeof mainMember, requestId = randomUUID()) =>
    hub.deliverClientMessage({ type: "chat.send", topicId: topic.id, content, requestId, ...(member && picked(content, member)) });
  const rows = (count: number) => waitFor(async () => {
    const v = await hub.getTopicView(topic.id, BG);
    return !v.live.busy && v.messages.length >= count && v.messages;
  });
  const router = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson");
  return { hub, topic, agent, scripted: scripted!, router, send, rows };
}

describe("public context at group admission", () => {
  it("keeps the question at the end of a long reply and links the next real turn to the right author", async () => {
    const { scripted, send, router, rows } = await group();
    const tail = "你觉得是价格异常，还是使用时感觉变笨了？";
    scripted.setHandlers({ orchestrator: ["分析完毕。" + "长表数据".repeat(1200) + tail, "接着验证。"] });
    await send("@Kulo 上一批测试怎么样", mainMember);
    const [ask, reply] = await rows(2);
    expect(router).not.toHaveBeenCalled();
    router.mockImplementation(async ({ userContent }) => userContent.includes(tail) ? '{"ids":["kulo"]}' : '{"ids":null}');
    const follow = "我感觉变笨了。你试试看？？", requestId = randomUUID();
    const ack = await send(follow, undefined, requestId);
    const messages = await rows(4);
    expect(await send(follow, undefined, requestId)).toMatchObject({ ...ack, deduplicated: true });
    expect(router).toHaveBeenCalledOnce();
    const { userContent } = router.mock.calls[0]![0];
    expect(userContent).not.toContain("private-");
    expect(JSON.parse(userContent)).toMatchObject({
      context: { recent: [
        { id: ask!.id, text: ask!.text },
        { id: reply!.id, authorId: "kulo", in_reply_to: ask!.id, text: expect.stringContaining(tail), truncated: true },
      ] }, message: follow.normalize("NFKC"),
    });
    expect(messages[3]).toMatchObject({ role: "assistant", author: { id: "kulo" },
      workspaceSourceMessageId: messages[2]!.id, text: "接着验证。" });
  });

  it("lets the model choose search, read and status before deciding, without dispatching intermediate results", async () => {
    const { agent, scripted, send, router, rows } = await group();
    scripted.setHandlers({ orchestrator: ["蓝莓归档由我接手。", "收到，继续。"] });
    await send("@Neon 请说明分工", agent);
    const [, answer] = await rows(2);
    const ref = "msg:" + answer!.id;
    router.mockResolvedValueOnce(JSON.stringify({ outcome: "needs_evidence", requests: [{ op: "search", query: "蓝莓归档" }] }))
      .mockResolvedValueOnce(JSON.stringify({ outcome: "needs_evidence", requests: [{ op: "read", ref }, { op: "status" }] }))
      .mockResolvedValueOnce(JSON.stringify({ ids: [agent.id] }));
    await send("请之前接手的人继续。");
    const messages = await rows(4);
    expect(router).toHaveBeenCalledTimes(3);
    const calls = router.mock.calls.map(([input]) => JSON.parse(input.userContent));
    expect(calls[0].evidence).toBeUndefined();
    expect(calls[1].evidence[0].result.matches).toContainEqual(expect.objectContaining({ ref }));
    expect(calls[2].evidence).toHaveLength(3);
    expect(calls[2].evidence[1].result.message).toMatchObject({ ref, authorId: agent.id, text: answer!.text });
    expect(calls[2].evidence[2].result).toHaveProperty("work");
    expect(JSON.stringify(calls)).not.toContain("private-");
    expect(messages[3]).toMatchObject({ author: { id: agent.id }, workspaceSourceMessageId: messages[2]!.id });
    expect(scripted.calls.filter(c => c.role === "orchestrator")).toHaveLength(2);
  });

  it("hands older public sources to each selected author, without the search instructions or raw query", async () => {
    const { hub, topic, send, router, rows, scripted } = await group();
    const marker = "蓝莓箱由我看管";
    scripted.setHandlers({ orchestrator: [marker, "我收到了", "我也收到了"] });
    await send("@Kulo 谁负责", mainMember);
    await rows(2);
    await hub.harness.commit(async tx => {
      for (let i = 0; i < 14; ++i) await tx.appendEntry(WorkspaceReceived, topic.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "其他消息" + i, attachments: [], projectScope: null, createdAt: Date.now() },
      });
    }, BG);
    router.mockResolvedValueOnce('{"outcome":"needs_evidence","requests":[{"op":"search","query":"蓝莓箱"},{"op":"search","query":"private-query"}]}')
      .mockResolvedValueOnce('{"all":true}');
    await send("请大家各自确认此前分工");
    const messages = await rows(19);
    expect(messages.slice(-2).map(m => m.author?.name)).toEqual(["Kulo", "Neon"]);
    expect(router.mock.calls[0]![0].userContent).not.toContain(marker);
    const turns = scripted.calls.filter(c => c.role === "orchestrator").slice(1);
    expect(turns).toHaveLength(2);
    for (const turn of turns) {
      const text = lastUserText(turn.ctx);
      expect(text).toContain(GROUP_CONTEXT_PREFIX);
      expect(text).toContain(marker);
      expect(text).not.toMatch(/needs_evidence|private-query/);
      expect(stripGroupContext(text)).not.toContain(marker);
    }
  });

  it.each([false, true])("fences a revoked public reply during selection (requesting more data: %s)", async more => {
    const { hub, topic, send, router, rows } = await group();
    await send("@Kulo 说明一下", mainMember);
    const [, prior] = await rows(2);
    router.mockImplementationOnce(async () => {
      await hub.harness.commit(async tx => {
        const doc = await tx.doc(BuiltinMemoryDoc);
        doc.preferences = { entries: [], proposals: [], revision: 1, dismissed: {},
          revokedSources: { [topic.conversationId + ":" + prior!.id]: true } };
      }, BG);
      return more ? '{"outcome":"needs_evidence","requests":[{"op":"status"}]}' : '{"ids":["kulo"]}';
    });
    await send("那请继续");
    const messages = await rows(4);
    expect(router).toHaveBeenCalledOnce();
    expect(messages[3]).toMatchObject({ role: "system_note", text: expect.stringContaining("授权已变更") });
  });

  it("blocks a second inference against a newly configured destination", async () => {
    const { hub, send, router, rows } = await group();
    await send("@Kulo 请说明轮值", mainMember);
    await rows(2);
    router.mockResolvedValueOnce('{"outcome":"needs_evidence","requests":[{"op":"status"}]}')
      .mockImplementationOnce(async ({ beforeSend }) => {
        await hub.harness.commit(async tx => { (await tx.doc(AssistantDoc)).backgroundModel.revision++; }, BG);
        await beforeSend!();
        return '{"id":"kulo"}';
      });
    await send("接下来轮到谁了");
    expect((await rows(4))[3]).toMatchObject({ role: "system_note", text: expect.stringContaining("授权已变更") });
    expect(router).toHaveBeenCalledTimes(2);
  });

  it("does not offer searches when the authorized group has no previous public records", async () => {
    const { send, rows, router } = await group();
    router.mockResolvedValue('{"ids":null}');
    await send("这次还是那个人来答");
    expect((await rows(2))[1]).toMatchObject({ role: "system_note", text: expect.stringContaining("无法判断") });
    expect(router).toHaveBeenCalledOnce();
    expect(router.mock.calls[0]![0].systemPrompt).not.toContain("needs_evidence");
  });

  it("logs only correlated outcomes for reads, with one final receipt on the public message", async () => {
    let rounds = 0;
    const { hub, stateDir } = await createHubFixture({ fallback: "reply", ambient: async () => ++rounds === 1
      ? '{"outcome":"needs_evidence","requests":[{"op":"search","query":"private-term"}]}' : '{"ids":["kulo"]}' });
    await configureFauxBackground(hub);
    const a = await hub.collaboration.saveAgent({ name: "Lin", instructions: "", memory: "" });
    const t = await hub.collaboration.saveTopic({ title: "讨论", members: ["kulo", a.id] });
    await hub.harness.commit(tx => tx.appendEntry(WorkspaceReceived, t.conversationId as ConversationId, {
      data: { kuloContentVersion: 1, text: "先前公开问题", attachments: [], projectScope: null, createdAt: Date.now() },
    }), BG);
    const requestId = randomUUID();
    await hub.deliverClientMessage({ type: "chat.send", topicId: t.id, requestId, content: "private-message" });
    const messages = await waitFor(async () => {
      const v = await hub.getTopicView(t.id, BG);
      return v.messages[2] && v.messages;
    });
    expect(messages[2]?.author?.id).toBe("kulo");
    const log = readFileSync(join(stateDir, "background-inference.jsonl"), "utf8");
    const events = log.trim().split("\n").map(s => JSON.parse(s)).filter(r => r.purpose === "group_routing");
    expect(events.map(e => e.result)).toEqual(["started", "needs_evidence", "started", "ok"]);
    expect(new Set(events.map(e => e.requestFingerprint)).size).toBe(1);
    const link = await hub.harness.commit(async tx => ({ ...(await groupLink(tx, t.conversationId, messages[1]!.id)).routing }), BG);
    expect(link).toMatchObject({ result: "ok", dispatched: true });
    expect(log + JSON.stringify(link)).not.toMatch(/private-term|private-message/);
    expect(log).not.toContain(requestId);
  });
});
