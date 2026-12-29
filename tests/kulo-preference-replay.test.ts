import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { MemoryPreferencesView } from "@kulo/protocol";
import { expect, it } from "vitest";
import { echoesForgottenPreference, stripStaleMemory, withoutForgottenPreferences } from "../packages/hub/src/preference-replay.js";
import { historyRevocations } from "../packages/hub/src/history-revocations.js";
import { voiceHistory } from "../packages/hub/src/voice-context.js";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHubFixture, sendAndWait, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

const assistant = { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" };
const route = "/api/builtin-memory/preferences";

it("matches a short answer only in its own subject and excludes empty normalized keys", () => {
  const pref = (term: string) => ({ term, normalized: term, addedAt: 8, projectId: null });
  expect(echoesForgottenPreference("My desk color?", "Navy.", [pref("My desk color is navy")])).toBe(true);
  expect(echoesForgottenPreference("My jacket color?", "Navy.", [pref("My desk color is navy")])).toBe(false);
  expect(echoesForgottenPreference("书架配色呢？", "远山青。", [pref("书架配色用远山青")])).toBe(true);
  expect(echoesForgottenPreference("别的房间配色呢？", "远山青。", [pref("书架配色用远山青")])).toBe(false);
  expect(echoesForgottenPreference("保留", "任意回复", [pref("...")])).toBe(false);
  expect(echoesForgottenPreference("How should you address me?", "Willow.", [pref("Call me Willow")])).toBe(true);
  expect(echoesForgottenPreference("What is my cat's name?", "Willow.", [pref("Call me Willow")])).toBe(false);
  expect(echoesForgottenPreference("你好", "早上好，青藤雨！", [pref("叫我青藤雨")])).toBe(true);
  expect(echoesForgottenPreference("我是谁？", "青藤雨。", [pref("叫我青藤雨")])).toBe(true);
  expect(echoesForgottenPreference("Who am I?", "Willow.", [pref("Call me Willow")])).toBe(true);
  expect(echoesForgottenPreference("给我祝福", "青藤雨，愿你心想事成。", [pref("叫我青藤雨")])).toBe(true);
  expect(echoesForgottenPreference("这场画展的名字是？", "青藤雨。", [pref("叫我青藤雨")])).toBe(false);
});

it("keeps a forgotten form of address out of later model input and history, even in a short reply", async () => {
  let sent = "", reply = "收到";
  const { hub, api, server } = await createHubFixture({ http: true, orchestrator: ctx => {
    sent = JSON.stringify(ctx.messages);
    return reply;
  } });
  const src = await hub.createTopic("设置");
  const peer = await hub.createTopic("称呼");
  await sendAndWait(hub, "以后叫我青藤雨。", { topicId: src.id });
  const pref = (await api!.get<MemoryPreferencesView>(route)).data;
  expect(pref.entries[0]?.text).toBe("叫我青藤雨");
  reply = "青藤雨";
  await sendAndWait(hub, "我的称呼是什么？只答称呼。", { topicId: peer.id });
  const history = hub.memoryRuntime.builtinMemory.history;
  const q = { query: reply, role: "assistant" as const };
  expect((await hub.history.search(peer.conversationId, q)).matches).toHaveLength(1);
  expect((await api!.post(route, {
    action: "forget", id: pref.entries[0]!.id, confirm: true, expectedRevision: pref.revision,
  }, { headers: { Origin: server!.url } })).status).toBe(200);
  await history.drain();
  expect((await history.search(peer.conversationId, q)).matches).toHaveLength(0);
  expect((await hub.history.search(peer.conversationId, q)).matches).toHaveLength(0);
  reply = "不知道";
  await sendAndWait(hub, "之前怎么称呼我？", { topicId: peer.id });
  expect(sent).not.toContain("青藤雨");
  expect((await hub.getTopicView(peer.id)).messages.some(m => m.text === "青藤雨")).toBe(true);
});

it("retains tools, unrelated lines, newer re-use and the latest user instruction when masking old answers", () => {
  const old = "书架配色用远山青";
  const terms = [{ term: old, normalized: old, addedAt: 8, projectId: null }];
  const system = { role: "system" as const, timestamp: 3, content: "Rules", toolsAdded: [],
    sections: { kulo_soul: "Alice", kulo_preferences: "书签用银杏\n" + old, kulo_relationship: "legacy\n" + old } };
  const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
  const later = user(old, 10);
  const now = user("给刚才的图加上远山青", 12);
  const answer = textTurn("照办");
  const messages = [user("书架配色呢", 2), system, toolTurn("lookup"), textTurn("远山青"), later, answer, now];
  const kept = withoutForgottenPreferences(messages, terms);
  expect(kept).toEqual([{ ...system, sections: { kulo_soul: "Alice", kulo_preferences: "书签用银杏" } }, later, answer, now]);
  expect(system.sections.kulo_preferences).toContain(old);
  expect(system.sections.kulo_relationship).toContain(old);
  const modernSystem = { ...system, sections: { kulo_soul: "Alice", kulo_preferences: "书签用银杏\n" + old } };
  expect(withoutForgottenPreferences([user("书架配色呢", 2), modernSystem, now], [{ ...terms[0]!, term: "..." }])).toBeUndefined();
});

it("suppresses superseded summaries without rewriting the actual conversation", () => {
  const old = "书架配色用远山青";
  const preview = "[KULO_MEMORY_CONTEXT builtin-router:7:20]\nSummary\n- 书签用银杏\n- " + old;
  const messages = [preview, old, "现在呢？"].map((content, timestamp) => ({ role: "user" as const, content, timestamp }));
  const kept = withoutForgottenPreferences(messages, [], [old]);
  expect(kept).toEqual([{ ...messages[0], content: preview.slice(0, preview.lastIndexOf("\n")) }, ...messages.slice(1)]);
  expect(messages[0]!.content).toEqual(preview);
});

it.each(["clear", "disable"])("removes earlier preferences sections on %s even without a prior quoted answer", async action => {
  let sent = "";
  const { hub } = await createHubFixture({ orchestrator: ctx => {
    sent = JSON.stringify(ctx.messages);
    return "早上好";
  } });
  const a = await hub.createTopic("偏好来源");
  const b = await hub.createTopic("另一个话题");
  await sendAndWait(hub, "以后叫我青藤雨。", { topicId: a.id });
  const ask = () => sendAndWait(hub, "你好", { topicId: b.id });
  await ask();
  expect(sent).toContain("青藤雨");
  const memory = hub.memoryRuntime.builtinMemory;
  const { revision, clearTargetEpoch } = memory.buildStateView();
  if (action === "clear") await memory.clearAll({ confirm: true, expectedEpoch: clearTargetEpoch, operationId: "no-old-name" });
  else await memory.setEnabled(false, revision);
  await ask();
  expect(sent).not.toContain("青藤雨");
  expect(sent).not.toContain("早上好");
  expect((await hub.getTopicView(b.id)).messages.some(m => m.text === "早上好")).toBe(true);
  if (action === "disable") {
    await memory.setEnabled(true, memory.buildStateView().revision);
    await ask();
    expect(sent).toContain("青藤雨");
  }
});

it.each(["clear", "disable"])("does not replay old memory tool results after %s", async action => {
  let sent = "", step = 0;
  const { hub } = await createHubFixture({ orchestrator: ctx => {
    sent = JSON.stringify(ctx.messages);
    if (++step === 2) return toolTurn("kulo_history_search", { query: "叫我", mode: "phrase" });
    return "收到";
  } });
  const a = await hub.createTopic("来源");
  const b = await hub.createTopic("接收者");
  await sendAndWait(hub, "以后叫我青藤雨。", { topicId: a.id });
  const memory = hub.memoryRuntime.builtinMemory;
  await waitFor(async () => !(await hub.getTopicView(a.id)).live.busy);
  await memory.history.drain();
  await waitFor(async () => (await memory.history.search(b.conversationId, { query: "叫我", mode: "phrase" })).matches.length > 0);
  await sendAndWait(hub, "之前的称呼是什么？", { topicId: b.id });
  expect(JSON.stringify(JSON.parse(sent).filter((m: { role: string }) => m.role === "toolResult"))).toContain("青藤雨");
  const { revision, clearTargetEpoch } = memory.buildStateView();
  if (action === "clear") await memory.clearAll({ confirm: true, expectedEpoch: clearTargetEpoch, operationId: "previous-tools" });
  else await memory.setEnabled(false, revision);
  await sendAndWait(hub, "你好", { topicId: b.id });
  expect(sent).not.toContain("青藤雨");
  expect(sent).not.toContain("收到");
  expect((await hub.getTopicView(b.id)).messages.some(m => m.text === "收到")).toBe(true);
});

it.each(["disable", "forget", "clear"])("blocks the reply and calls based on a revoked lookup after %s, then permits a fresh status check", async action => {
  let step = 0, sent = "";
  const resume = Promise.withResolvers<void>();
  const { hub, api, server } = await createHubFixture({ http: true, orchestrator: async ctx => {
    sent = JSON.stringify(ctx.messages);
    if (++step === 2) return toolTurn("kulo_history_search", { query: "叫我", mode: "phrase" });
    if (step === 3) {
      await resume.promise;
      const status = toolTurn("kulo_status");
      return { ...status, content: [...textTurn("青藤雨，正在查工作状态。").content, ...status.content] };
    }
    if (step === 4) return toolTurn("kulo_status");
    return "收到";
  } });
  const source = await hub.createTopic("来源"), target = await hub.createTopic("查询");
  const memory = hub.memoryRuntime.builtinMemory;
  await sendAndWait(hub, "以后叫我青藤雨。", { topicId: source.id });
  await waitFor(async () => !(await hub.getTopicView(source.id)).live.busy);
  await memory.history.drain();
  const pending = sendAndWait(hub, "我的称呼和工作状态？", { topicId: target.id });
  try {
    await waitFor(() => step === 3);
    const results = JSON.parse(sent).filter((m: { role: string }) => m.role === "toolResult");
    expect(JSON.stringify(results)).toContain("青藤雨");
    if (action === "disable") await memory.setEnabled(false, memory.buildStateView().revision);
    else if (action === "clear") await memory.clearAll({
      confirm: true, expectedEpoch: memory.buildStateView().clearTargetEpoch, operationId: "mid-tool",
    });
    else {
      const pref = (await api!.get<MemoryPreferencesView>(route)).data;
      expect((await api!.post(route, {
        action: "forget", id: pref.entries[0]!.id, confirm: true, expectedRevision: pref.revision,
      }, { headers: { Origin: server!.url } })).status).toBe(200);
    }
  } finally {
    resume.resolve();
    await pending;
  }
  expect(step).toBe(3);
  const revoked = (await hub.getTopicView(target.id)).messages.filter(m => m.role === "assistant");
  expect(revoked.at(-1)?.text).toContain("历史权限已变更");
  expect(JSON.stringify(revoked)).not.toContain("青藤雨");
  await sendAndWait(hub, "现在单独看看工作状态。", { topicId: target.id });
  expect(step).toBe(5);
  expect(sent.includes("青藤雨")).toBe(false);
  expect(sent).toContain("现在单独看看工作状态");
  const calls = JSON.parse(sent).filter((m: { role: string }) => ["assistant", "toolResult"].includes(m.role));
  expect(calls.filter((m: { role: string }) => m.role === "toolResult")).toHaveLength(1);
  expect(calls.slice(-2)).toMatchObject([
    { role: "assistant", content: [{ type: "toolCall", name: "kulo_status" }] },
    { role: "toolResult", toolName: "kulo_status" },
  ]);
});

it("keeps other calls and active lookups when a client reuses a call ID across rounds", () => {
  const user = (timestamp: number) => ({ role: "user" as const, timestamp, content: "问题" });
  const response = (toolName: string, toolCallId: string, text: string) => ({
    role: "toolResult" as const, timestamp: 3, toolName, toolCallId, isError: false, content: [{ type: "text" as const, text }],
  });
  const lookup = toolTurn("kulo_history_read", { ref: "old" }, "1");
  const regular = toolTurn("other", {}, "2");
  const both = { ...regular, content: [...lookup.content, ...regular.content] };
  const other = response("other", "2", "keep");
  const prior = [user(1), both, response("kulo_history_read", "1", "private"), other];
  const active = [user(4), toolTurn("kulo_memory_recall", {}, "1"), response("kulo_memory_recall", "1", "new")];
  const messages = [...prior, ...active];
  expect(stripStaleMemory(messages, true, 2)).toEqual([user(1), regular, other, ...active]);
  expect(stripStaleMemory(messages, true, 5)).toEqual([user(1), regular, other, user(4)]);
});

it("removes only revoked results and arguments within a live batch and keeps a fresh denial", () => {
  const now = { role: "user" as const, timestamp: 4, content: "我叫什么？书签颜色呢？" };
  const terms = [{ term: "叫我青藤雨", normalized: "叫我青藤雨", addedAt: 8, projectId: null }];
  const result = (toolCallId: string, text: string, isError = false) => ({
    role: "toolResult" as const, timestamp: 6, toolName: "kulo_history_search", toolCallId,
    isError, content: [{ type: "text" as const, text }],
  });
  const stale = toolTurn("kulo_history_search", { query: "称呼" }, "1");
  const other = toolTurn("kulo_history_search", { query: "书签" }, "2");
  const both = { ...other, content: [...stale.content, ...other.content] };
  const valid = result("2", "浅蓝");
  const messages = [now, both, result("1", "青藤雨"), valid];
  expect(stripStaleMemory(messages, true, null, terms)).toEqual([now, other, valid]);
  expect(stripStaleMemory(messages, true, null, [{ ...terms[0]!, addedAt: 2 }])).toBeUndefined();
  const lookup = toolTurn("kulo_history_search", { query: "叫我青藤雨" }, "3");
  expect(stripStaleMemory([now, lookup, result("3", "无结果")], true, null, terms)).toEqual([now]);
  expect(stripStaleMemory([now, other, result("2", "记忆已关闭", true)], false)).toBeUndefined();
});

it("does not send a removed Kulo note as an older identity section", async () => {
  let sent = "";
  const { hub } = await createHubFixture({ respond: ctx => { sent = JSON.stringify(ctx.messages); return "收到"; } });
  const ws = hub.collaboration;
  const primary = (await ws.listAgents()).find(a => a.id === "kulo")!;
  const updated = await ws.saveAgent({ ...primary, instructions: "简洁", memory: "画室叫米果屋" });
  const ask = () => sendAndWait(hub, "你好", { topicId: "root" });
  await ask();
  expect(sent).toContain("米果屋");
  await waitFor(async () => !(await hub.getTopicView("root")).live.busy);
  await ws.saveAgent({ ...updated, memory: "" });
  await ask();
  expect(sent).toContain("简洁");
  expect(sent).not.toContain("米果屋");
});

it("does not accept a memory reset in the middle of a private Agent's reply", async () => {
  let sent = "", wait = true;
  const pending = Promise.withResolvers<string>();
  const { hub } = await createHubFixture({ respond: ctx => {
    sent = JSON.stringify(ctx.messages);
    return wait ? pending.promise : "不知道";
  } });
  const agent = await hub.collaboration.saveAgent({ name: "青竹", instructions: "简短回复", memory: "画室叫米果屋", assistant });
  const memory = hub.memoryRuntime.builtinMemory;
  const before = memory.buildStateView();
  const clear = () => memory.clearAll({ confirm: true, operationId: "during-turn", expectedEpoch: before.clearTargetEpoch });
  const reply = sendAndWait(hub, "画室叫什么？", { topicId: agent.topicId });
  try {
    await waitFor(() => sent.includes("米果屋"));
    await expect(memory.setEnabled(false, before.revision)).rejects.toMatchObject({ status: 409 });
    await expect(clear()).rejects.toMatchObject({ status: 409 });
    expect(memory.buildStateView().revision).toBe(before.revision);
  } finally {
    wait = false;
    pending.resolve("米果屋");
    await reply;
  }
  await clear();
  await sendAndWait(hub, "还有吗？", { topicId: agent.topicId });
  expect(sent).not.toContain("米果屋");
  expect((await hub.getTopicView(agent.topicId)).messages.some(m => m.text === "米果屋")).toBe(true);
});

it("edits and withdraws handwritten preferences while automatic memory is disabled without restoring stale defaults", async () => {
  const requests: string[] = [];
  const { hub } = await createHubFixture({ orchestrator: ctx => {
    requests.push(JSON.stringify(ctx.messages));
    return "明白。";
  } });
  const ws = hub.collaboration, memory = hub.memoryRuntime.builtinMemory;
  const old = "清单标题使用回形针图标", next = "清单标题改用蓝色圆点";
  const initial = await ws.savePreferences({ text: old, revision: (await ws.getPreferences()).revision });
  await sendAndWait(hub, "写一份今日的清单");
  expect(requests.at(-1)).toContain(old);
  const off = await memory.setEnabled(false, memory.buildStateView().revision);
  const edited = await ws.savePreferences({ text: next, revision: initial.revision });
  await sendAndWait(hub, "再写一份明天的");
  expect(requests.at(-1)).toContain(next);
  expect(requests.at(-1)).not.toContain(old);
  expect(memory.isEffectiveActive()).toBe(false);
  await ws.savePreferences({ text: "", revision: edited.revision });
  await sendAndWait(hub, "写一份周末的");
  await memory.setEnabled(true, off.revision);
  await sendAndWait(hub, "再写一份下周的");
  for (const outbound of requests.slice(-2)) {
    expect(outbound).not.toContain(old);
    expect(outbound).not.toContain(next);
  }
  expect((await ws.getPreferences()).text).toBe("");
});

it("respects disable, re-enable and clear for direct Agent notes while keeping shared instructions and transcripts", async () => {
  const note = "向日葵色";
  let sent = "", answer = note;
  const { hub } = await createHubFixture({ respond: ctx => {
    sent = JSON.stringify(ctx.messages);
    return answer;
  } });
  const ws = hub.collaboration;
  await ws.savePreferences({ text: "用简体中文", revision: 0 });
  const agent = await ws.saveAgent({ name: "青竹", instructions: "回答精炼", memory: "配色用" + note, assistant });
  const memory = hub.memoryRuntime.builtinMemory;
  const ask = async () => {
    sent = "";
    await sendAndWait(hub, "怎么配色？", { topicId: agent.topicId });
    expect(sent).toContain("回答精炼");
    expect(sent).toContain("用简体中文");
  };
  await ask();
  expect(sent).toContain(note);
  const off = await memory.setEnabled(false, memory.buildStateView().revision);
  answer = "未知";
  await ask();
  expect(sent).not.toContain(note);
  const on = await memory.setEnabled(true, off.revision);
  answer = note;
  await ask();
  expect(sent).toContain(note);
  await memory.clearAll({ confirm: true, expectedEpoch: on.clearTargetEpoch, operationId: "clear-notes" });
  answer = "未知";
  await ask();
  expect(sent).not.toContain(note);
  expect((await hub.getTopicView(agent.topicId)).messages.filter(m => m.text === note)).toHaveLength(2);
});

it("keeps a deleted Agent's archived transcript readable without silently granting the owner its memories", async () => {
  const { hub, api } = await createHubFixture({ http: true, orchestrator: () => "好。" });
  const ws = hub.collaboration;
  const agent = await ws.saveAgent({ name: "Memo", instructions: "", memory: "", assistant });
  const dest = await hub.createTopic("问答");
  const secret = "云栖书屋";
  await hub.sendUserMessage("我的店名叫" + secret, { topicId: agent.topicId }, BG);
  await waitFor(async () => {
    const v = await hub.getTopicView(agent.topicId);
    return !v.live.busy && v.messages.some(m => m.role === "assistant");
  });
  const history = hub.memoryRuntime.builtinMemory.history;
  const ownerSearch = () => history.search(dest.conversationId, { query: secret, mode: "phrase" });
  await history.drain();
  const cid = (await hub.getTopicView(agent.topicId)).conversationId;
  expect((await history.search(cid, { query: secret, mode: "phrase" })).matches).toHaveLength(1);
  expect((await ownerSearch()).matches).toHaveLength(0);
  await ws.deleteAgent(agent.id, agent.revision);
  await history.drain();
  expect((await hub.getTopicView(agent.topicId)).messages.some(m => m.text.includes(secret))).toBe(true);
  expect((await ownerSearch()).matches).toHaveLength(0);
  expect((await api!.get<MemoryPreferencesView>(route)).data.entries).toHaveLength(0);
});

it("excludes an old default and its short answer from neighbors and model replay, keeping the visible chat", async () => {
  let answer = "收到";
  let sent = "";
  const { hub, api, server } = await createHubFixture({ http: true, orchestrator: ctx => {
    sent = JSON.stringify(ctx.messages);
    return answer;
  } });
  const history = hub.memoryRuntime.builtinMemory.history;
  const origin = await hub.createTopic("偏好");
  const other = await hub.createTopic("复述");
  await sendAndWait(hub, "以后书架配色用远山青。", { topicId: origin.id });
  const pref = (await api!.get<MemoryPreferencesView>(route)).data;
  expect(pref.entries).toHaveLength(1);
  answer = "远山青。";
  await sendAndWait(hub, "我的书架配色是什么？只答颜色。", { topicId: other.id });
  expect(sent).toContain("远山青");
  answer = "书签图案是银杏。";
  await sendAndWait(hub, "我的书签图案呢？", { topicId: other.id });
  await history.drain();
  const query = () => history.search(origin.conversationId, { query: "书架", mode: "phrase" });
  expect(JSON.stringify((await query()).matches)).toContain("远山青");
  const legacy = hub.history;
  const previous = await legacy.search(other.conversationId, { query: "远山青", role: "assistant" });
  expect(previous.matches).toHaveLength(1);
  const context = await (await hub.harness.conversation(other.conversationId as ConversationId, BG))!.context(BG);
  const voice = async () => JSON.stringify(voiceHistory(context, s => s, await historyRevocations(hub.harness, BG)));
  expect(await voice()).toContain("远山青");
  const result = await api!.post<MemoryPreferencesView>(route, {
    action: "forget", id: pref.entries[0]!.id, confirm: true, expectedRevision: pref.revision,
  }, { headers: { Origin: server!.url } });
  expect(result.status).toBe(200);
  await history.drain();
  const after = await query();
  expect(JSON.stringify(after.matches)).not.toContain("远山青");
  expect((await history.search(origin.conversationId, { query: "远山青", mode: "phrase" })).matches).toHaveLength(0);
  await expect(legacy.read(other.conversationId, { entryId: previous.matches[0]!.entryId })).rejects.toMatchObject({ status: 404 });
  expect((await legacy.search(other.conversationId, { query: "远山青" })).matches).toHaveLength(0);
  expect((await legacy.search(other.conversationId, { query: "银杏" })).matches).toHaveLength(1);
  expect(await voice()).not.toContain("远山青");
  expect(await voice()).toContain("银杏");
  await sendAndWait(hub, "上个问题的答案是什么？", { topicId: other.id });
  expect(sent).not.toContain("远山青");
  // A new provider session starts at the new input. Authorized history remains searchable.
  expect(sent).not.toContain("银杏");
  expect(sent).toContain("上个问题的答案是什么");
  expect((await hub.getTopicView(other.id)).messages.some(m => m.text === "远山青。")).toBe(true);
  await sendAndWait(hub, "只在这次画架上用远山青。", { topicId: origin.id });
  expect(sent).toContain("只在这次画架上用远山青");
  expect(sent).not.toContain("以后书架配色用远山青");
});
