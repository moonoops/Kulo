import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { MemoryPreferencesView } from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { preferenceInstruction, preferenceMarkdown, readPreferences } from "../packages/hub/src/memory-preferences.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { createHubFixture, sendAndWait, toolResults, toolTurn } from "./helpers/hub-harness.js";

async function setup(suggestion?: string) {
  let prompt = "";
  const f = await createHubFixture({ http: true, orchestrator: ctx => {
    prompt = getCurrentSystemPrompt(ctx.messages);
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
  const accept = async (view: MemoryPreferencesView) => {
    const r = await f.api!.post<MemoryPreferencesView>("/api/builtin-memory/preferences", {
      action: "accept", id: view.proposals[0]!.id, expectedRevision: view.revision,
    }, { headers: { Origin: f.server!.url } });
    expect(r.status).toBe(200);
    return r.data;
  };
  return { hub, say, get: () => readPreferences(d), md: (q: string) => preferenceMarkdown(d, {}, q), accept };
}

describe("built-in preference capture from chat", () => {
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
    expect((await hub.connectionManager.snapshot()).connections.filter(c => c.category === "information")).toEqual([]);
    const view = await get();
    expect(view.entries).toMatchObject([{ text: expect.stringContaining("燕麦拿铁，不加糖"), sources: [{ quote: text }] }]);
    expect(await say("按我的口味会点什么？")).toContain("燕麦拿铁，不加糖");
  });

  it("keeps labeled cards, personal data and protected texts on their original paths", async () => {
    const { say, get, hub } = await setup();
    await say("请记住我的饮食偏好：不吃芹菜");
    await say("请记住我的办公室地址是合成路一号");
    const cards = (await hub.connectionManager.snapshot()).connections.filter(c => c.category === "information");
    expect(cards.map(c => c.name).sort()).toEqual(["办公室地址", "饮食偏好"]);
    await say("记住我有食物过敏");
    const marker = randomUUID();
    hub.connectionManager.rememberSecrets([marker]);
    await say("记住我的口味偏好是" + marker);
    expect(await get()).toMatchObject({ entries: [], proposals: [] });
    expect(await say("我的口味偏好是什么？")).not.toContain(marker);
  });

  it("requires confirmation before changing a default without conflating other attributes", async () => {
    const { say, get, accept, md } = await setup();
    await say("记住我喝咖啡不加糖");
    const previous = (await get()).entries[0]!;
    await say("记住我喝咖啡要加冰");
    await say("记住我喝奶茶要加糖");
    await say("以后我喝咖啡要加糖");
    const view = await get();
    expect(view.entries).toHaveLength(3);
    expect(view.proposals).toMatchObject([{ current: "我喝咖啡不加糖", text: "我喝咖啡要加糖" }]);
    const prompt = await say("帮我选杯咖啡");
    expect(prompt).toContain("我喝咖啡不加糖");
    expect(prompt).not.toContain("我喝咖啡要加糖");
    const changed = await accept(view);
    expect(changed.entries.find(e => e.id === previous.id)).toMatchObject({
      text: "我喝咖啡要加糖", version: 2, previous: [{ text: "我喝咖啡不加糖" }],
    });
    const text = await md("我喝咖啡不加糖吗？");
    expect(text).toContain("我喝咖啡要加糖");
    expect(text).not.toContain("我喝咖啡不加糖");
    expect(text).toContain("我喝咖啡要加冰");
    expect(text).toContain("我喝奶茶要加糖");
    await say("以后喝奶茶要三分糖");
    expect((await get()).proposals).toMatchObject([{ current: "我喝奶茶要加糖", text: "喝奶茶要三分糖" }]);
  });

  it("binds a conflicting instruction to a previously stored preference without changing the id", async () => {
    const { say, get, hub, accept } = await setup();
    await say("记住我喝红茶不要放糖");
    const before = (await get()).entries[0]!;
    await hub.harness.commit(async tx => {
      const entry = (await tx.doc(BuiltinMemoryDoc)).preferences!.entries[0]!;
      entry.key = createHash("sha256").update(JSON.stringify([null, "喝红茶不要放糖"])).digest("hex");
    }, BG);
    await say("以后我喝红茶要加糖");
    const review = await get();
    expect(review.proposals).toMatchObject([{ current: before.text, text: "我喝红茶要加糖" }]);
    expect((await accept(review)).entries).toMatchObject([{ id: before.id, text: "我喝红茶要加糖" }]);
  });

  it("holds a reversed communication instruction for confirmation", async () => {
    const { say, get } = await setup();
    await say("往后别给我发语音");
    await say("以后给我发语音");
    expect(await get()).toMatchObject({
      entries: [{ text: "别给我发语音" }], proposals: [{ current: "别给我发语音", text: "给我发语音" }],
    });
  });

  it("does not let a more literal question reinstate a superseded legacy value", async () => {
    const { say, hub, md, get } = await setup();
    await say("记住我喝咖啡不加糖");
    await say("以后我喝咖啡要加糖");
    // Recreate a pre-upgrade database with both sources marked as confirmed.
    await hub.harness.commit(async tx => {
      const p = (await tx.doc(BuiltinMemoryDoc)).preferences!;
      const old = p.entries[0]!, next = p.proposals[0]!;
      const key = (value: string) => createHash("sha256").update(JSON.stringify([null, value])).digest("hex");
      old.key = key("喝咖啡不加糖");
      p.entries.push({
        id: randomUUID(), key: key("喝咖啡要加糖"), text: next.text, sources: [{ ...next.source }],
        version: 1, previous: [], updatedAt: old.updatedAt + 1,
      });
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
