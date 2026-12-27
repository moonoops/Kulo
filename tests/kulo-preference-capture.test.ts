import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { preferenceInstruction, preferenceMarkdown, readPreferences, validPreferenceIds } from "../packages/hub/src/memory-preferences.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { waitFor } from "./helpers/temp-env.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { createHubFixture, sendAndWait, toolResults, toolTurn } from "./helpers/hub-harness.js";

async function setup(suggestion?: string) {
  let prompt = "";
  const f = await createHubFixture({ http: true, orchestrator: ctx => {
    expect(getCurrentSystemPrompt(ctx.messages)).not.toContain("<kulo_preferences>");
    prompt = ctx.messages.flatMap(m => m.role === "user" && typeof m.content === "string"
      && m.content.includes("<kulo_preferences>") ? [m.content] : []).join("\n");
    if (suggestion && !toolResults(ctx).length) return toolTurn("kulo_memory_retain", { content: suggestion, scope: "global" });
    return "收到";
  } });
  const { hub } = f;
  const d = { harness: hub.harness, memory: hub.memoryRuntime.builtinMemory, redact: (s: string) => s };
  const say = async (text: string) => {
    const topic = await hub.createTopic("日常");
    await sendAndWait(hub, text, { topicId: topic.id });
    await d.memory.history.drain();
    return prompt;
  };
  return { hub, say, get: () => readPreferences(d), md: (q: string) => preferenceMarkdown(d, {}, q) };
}

describe("built-in preference capture from chat", () => {
  it("keeps native direct messages out of owner preferences even after a completed turn", async () => {
    const { hub, say, get } = await setup();
    const peer = await hub.collaboration.saveAgent({
      name: "Memo", instructions: "", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
    });
    await hub.sendUserMessage("请记住，我布置画室时偏好春分糖罐主题。", { topicId: peer.topicId }, BG);
    await waitFor(async () => {
      const v = await hub.getTopicView(peer.topicId, BG);
      return !v.live.busy && v.messages.some(m => m.role === "assistant");
    }, 6500);
    expect(await get()).toMatchObject({ entries: [], proposals: [] });
    expect(await say("我布置画室时偏好什么主题？")).not.toContain("春分糖罐");
  });

  it("ignores old scoped sources before ranking, validating plans or injecting preferences", async () => {
    const { hub, say, get, md } = await setup();
    const peer = await hub.collaboration.saveAgent({ name: "Memo", instructions: "", memory: "", assistant: null });
    const group = await hub.collaboration.saveTopic({ title: "周末", members: ["kulo", peer.id], adminId: "kulo" });
    const item = await hub.collaboration.saveTopic({ title: "餐饮", parentId: group.id });
    await say("记住我喝咖啡不加糖");
    const cid = (await hub.getTopicView(peer.topicId, BG)).conversationId;
    const legacy = randomUUID();
    await hub.harness.commit(async tx => {
      const text = "我喝咖啡要加糖";
      const at = Date.now();
      const entry = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
        data: { kuloContentVersion: 1, text: "记住" + text, attachments: [], createdAt: at, projectScope: null },
        model: [{ role: "user", content: "记住" + text, timestamp: at }],
      });
      const p = (await tx.doc(BuiltinMemoryDoc)).preferences!;
      const source = { cid: Number(cid), entry: Number(entry.id), at, grant: null };
      p.entries.push({ id: legacy, key: "legacy", text, sources: [source], version: 1, previous: [], updatedAt: at + 1000 });
      p.proposals.push({ id: "hidden", key: "legacy", text: "我喝奶茶加糖", source, baseVersion: 0 });
    }, BG);
    const view = await get();
    expect(view.entries.map(e => e.text)).toEqual(["我喝咖啡不加糖"]);
    expect(view.proposals).toEqual([]);
    expect(await md("咖啡")).toContain("不加糖");
    expect(await md("咖啡")).not.toContain("要加糖");
    expect(await hub.harness.commit(tx => validPreferenceIds(tx, [legacy]), BG)).toBe(false);
    const d = { harness: hub.harness, memory: hub.memoryRuntime.builtinMemory, redact: (s: string) => s };
    for (const conversationId of [cid, group.conversationId, item.conversationId]) {
      expect(await preferenceMarkdown(d, { conversationId: Number(conversationId) }, "咖啡")).toBeUndefined();
    }
    const dest = await hub.createTopic("补给");
    const caller = { role: "router" as const, conversationId: String(dest.conversationId) };
    expect(await d.memory.recallForTool({ caller, bank: "private", query: "咖啡", includeDefaults: true }))
      .toMatchObject([{ content: "我喝咖啡不加糖" }]);
  });

  it("surfaces a confirmed general default for a paraphrased question without the temporary exception", async () => {
    const { say, md, hub } = await setup();
    await say("记住我平时订票要靠窗，这次坐过道");
    await say("记住我喜欢燕麦拿铁，不加糖");
    const prompt = await md("我平常选火车票，座位是怎么选的？");
    expect(prompt).toContain("我平时订票要靠窗");
    expect(prompt).not.toContain("这次坐过道");
    expect(await md("天气如何？")).toBe(prompt);
    const t = await hub.createTopic("出行");
    const memory = hub.memoryRuntime.builtinMemory;
    const caller = { role: "router" as const, conversationId: String(t.conversationId) };
    const input = { caller, bank: "private" as const, includeDefaults: true, query: "火车票 座位 选座 偏好" };
    expect(await memory.recallForTool(input)).toMatchObject([{ content: "我平时订票要靠窗", scopeKind: "global" }]);
    expect(await memory.recallForTool({ ...input, query: "天气" })).toEqual([]);
    expect(await memory.recallForTool({ ...input, afterMs: 1 })).toEqual([]);
    expect(await memory.recallForTool({ ...input, scope: "topic" })).toEqual([]);
    expect(await memory.recallForTool({ ...input, includeDefaults: false })).toEqual([]);
    expect(await memory.recallForTool({ ...input, caller: { ...caller, projectId: "changed" } })).toEqual([]);
    await hub.deleteTopic(t.id);
    expect(await memory.recallForTool(input)).toEqual([]);
  });

  it.each([
    "记住我的咖啡偏好是燕麦拿铁，不加糖。",
    "记住我喜欢燕麦拿铁，不加糖。",
    "请帮我记住我的咖啡口味为燕麦拿铁，不加糖。",
  ])("routes a conversational default into a new topic: %s", async text => {
    const { say, get, hub } = await setup();
    await say(text);
    expect((await hub.connectionManager.snapshot()).connections).toEqual([]);
    const view = await get();
    expect(view.entries).toMatchObject([{ text: expect.stringContaining("燕麦拿铁，不加糖"), sources: [{ quote: text }] }]);
    expect(await say("按我的口味会点什么？")).toContain("燕麦拿铁，不加糖");
  });

  it("does not create reference cards while keeping personal data and protected texts out of preferences", async () => {
    const { say, get, hub } = await setup();
    await say("请记住我的饮食偏好：不吃芹菜");
    await say("请记住我的办公室地址是合成路一号");
    expect((await hub.connectionManager.snapshot()).connections).toEqual([]);
    expect((await get()).entries).toMatchObject([{ text: expect.stringContaining("不吃芹菜") }]);
    await say("记住我有食物过敏");
    const marker = randomUUID();
    hub.connectionManager.rememberSecrets([marker]);
    await say("记住我的口味偏好是" + marker);
    expect((await get()).entries.some(e => e.text.includes("办公室地址") || e.text.includes("食物过敏") || e.text.includes(marker))).toBe(false);
    expect(await say("我的口味偏好是什么？")).not.toContain(marker);
  });

  it("supersedes an explicit default in place without conflating other attributes or queueing proposals", async () => {
    const { say, get, md } = await setup();
    await say("记住我喝咖啡不加糖");
    const previous = (await get()).entries[0]!;
    await say("记住我喝咖啡要加冰");
    await say("记住我喝奶茶要加糖");
    await say("以后我喝咖啡要加糖");
    const view = await get();
    expect(view.entries).toHaveLength(3);
    expect(view.proposals).toEqual([]);
    expect(view.entries.find(e => e.id === previous.id)).toMatchObject({
      text: "我喝咖啡要加糖", version: 2, previous: [{ text: "我喝咖啡不加糖" }],
    });
    const prompt = await say("帮我选杯咖啡");
    expect(prompt).toContain("我喝咖啡要加糖");
    expect(prompt).not.toContain("我喝咖啡不加糖");
    const text = await md("我喝咖啡不加糖吗？");
    expect(text).toContain("我喝咖啡要加糖");
    expect(text).not.toContain("我喝咖啡不加糖");
    expect(text).toContain("我喝咖啡要加冰");
    expect(text).toContain("我喝奶茶要加糖");
    await say("以后喝奶茶要三分糖");
    expect((await get()).entries.map(e => e.text)).toContain("喝奶茶要三分糖");
    expect((await get()).proposals).toEqual([]);
  });

  it("binds an updated instruction to a previously stored preference without changing the id", async () => {
    const { say, get, hub } = await setup();
    await say("记住我喝红茶不要放糖");
    const before = (await get()).entries[0]!;
    await hub.harness.commit(async tx => {
      const entry = (await tx.doc(BuiltinMemoryDoc)).preferences!.entries[0]!;
      entry.key = createHash("sha256").update(JSON.stringify([null, "喝红茶不要放糖"])).digest("hex");
    }, BG);
    await say("以后我喝红茶要加糖");
    const updated = await get();
    expect(updated.proposals).toEqual([]);
    expect(updated.entries).toMatchObject([{ id: before.id, text: "我喝红茶要加糖", version: 2 }]);
  });

  it("replaces a reversed communication instruction directly in chat", async () => {
    const { say, get } = await setup();
    await say("往后别给我发语音");
    await say("以后给我发语音");
    expect(await get()).toMatchObject({
      entries: [{ text: "给我发语音", version: 2, previous: [{ text: "别给我发语音" }] }], proposals: [],
    });
  });

  it("does not let a more literal question reinstate a superseded legacy value", async () => {
    const { say, hub, md, get } = await setup();
    await say("记住我喝咖啡不加糖");
    await say("以后我喝咖啡要加糖");
    // Recreate a pre-upgrade database with both sources stored as separate entries.
    await hub.harness.commit(async tx => {
      const p = (await tx.doc(BuiltinMemoryDoc)).preferences!;
      const latest = p.entries[0]!, older = latest.previous[0]!;
      const key = (value: string) => createHash("sha256").update(JSON.stringify([null, value])).digest("hex");
      p.entries = [
        { id: randomUUID(), key: key("喝咖啡不加糖"), text: older.text, sources: older.sources, version: 1, previous: [], updatedAt: latest.updatedAt - 1 },
        { id: latest.id, key: key("喝咖啡要加糖"), text: latest.text, sources: latest.sources, version: 1, previous: [], updatedAt: latest.updatedAt },
      ];
      p.proposals = [];
    }, BG);
    const text = await md("我喝咖啡不加糖吗？");
    expect(text).toContain("我喝咖啡要加糖");
    expect(text).not.toContain("我喝咖啡不加糖");
    expect((await get()).entries).toHaveLength(2);
  });

  it("does not promote dated tasks, even when the model tries to retain them", async () => {
    const { say, get } = await setup("出门经常带伞");
    for (const s of ["记得周五帮我带雨伞", "今后工作日九点开晨会", "记住下周三要交材料", "记住明天提醒我带伞"]) await say(s);
    expect(await get()).toMatchObject({ entries: [], proposals: [] });
    expect(await say("我日常出行有什么习惯？")).not.toContain("周五帮我带雨伞");
  });

  it("separates standing instructions from one-time requests", () => {
    expect(preferenceInstruction("请记住我的座位偏好是靠窗，不过这次选过道")).toBe("我的座位偏好是靠窗");
    expect(preferenceInstruction("以后出差优先动车，今天帮我买机票")).toBe("出差优先动车");
    expect(preferenceInstruction("往后别给我发语音")).toBe("别给我发语音");
    for (const s of ["记得帮我买票", "记得周日领快递", "记得周六穿外套", "记住后天去取书", "以后每周一发送日报", "记住这次订机票",
      "Remember to call the office on Friday", "你记得我的座位偏好吗？", "你记得我的座位偏好吗", "你记得我喜欢吃什么"]) {
      expect(preferenceInstruction(s), s).toBeUndefined();
    }
  });
});
