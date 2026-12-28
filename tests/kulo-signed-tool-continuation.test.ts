import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type ConversationId } from "@earendil-works/pi-durable";
import { CONTEXT_AUTHORITY_CHANGED } from "@kulo/protocol";
import { expect, it, vi } from "vitest";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { MemoryContextEntry } from "../packages/hub/src/builtin-memory-entries.js";
import { TurnContextDoc } from "../packages/hub/src/turn-context.js";
import { respond, sendAndWait, transportFixture, waitForTopicSettled } from "./helpers/hub-harness.js";

const reasoning = (id: number) => ({
  type: "reasoning", id: "rs_" + id, summary: [], encrypted_content: "OpaqueThought" + id,
});
const frame = (text: string) => '<recalled_memory source="user_history" trust="untrusted_data">\n' + text + '\n</recalled_memory>';

it("continues signed tool calls on the already filtered transcript after a private memory tool", async () => {
  const { hub, captures } = await transportFixture(i => {
    if (i === 2) return respond(i, "kulo_memory_retain", reasoning(i), { content: "海岛展览的项目代号是 Quartz-574。" });
    if (i === 4) return respond(i, "tool_search", reasoning(i), { query: "kulo_project_history", limit: 3 });
    if (i === 5) return respond(i, "kulo_status", reasoning(i));
    return respond(i, undefined, reasoning(i));
  });
  const memory = hub.memoryRuntime.builtinMemory;
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  vi.spyOn(memory.history, "evidence").mockImplementation(async (_cid, _target, query) =>
    query.includes("海岛") ? frame("OldExcerpt") : query.includes("工具") ? frame("CurrentExcerpt") : undefined);
  const send = async (text: string) => {
    const run = await sendAndWait(hub, text);
    await hub.rootConversation.waitForIdle(BG);
    expect(run.status).toBe("done");
  };
  const input = (i: number) => JSON.parse(captures[i - 1]!.requestJson!).input;
  await send("第一轮普通对话");
  await send("记住海岛展览的项目代号");
  expect(JSON.stringify(input(2))).toContain("OldExcerpt");
  expect(input(3)).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_2", output: expect.stringContaining("saved") }));
  await send("请试一下可用工具，并检查任务状态");
  expect(captures).toHaveLength(6);
  for (const i of [4, 5, 6]) {
    const body = JSON.stringify(input(i));
    expect(body).not.toMatch(/OldExcerpt|call_2|OpaqueThought[23]/);
    expect(body).toContain("Done 3");
    expect(body).toContain("OpaqueThought1");
    expect(body).toContain("CurrentExcerpt");
    if (i !== 4) expect(input(i).slice(0, input(i - 1).length)).toEqual(input(i - 1));
  }
  expect(input(5)).toContainEqual(reasoning(4));
  expect(input(6)).toContainEqual(reasoning(5));
  expect(JSON.stringify(await hub.harness.snapshot(TurnContextDoc, hub.rootConversation.id, BG))).not.toContain("Excerpt");
  await send("再核对下一项");
  expect(JSON.stringify(input(7))).not.toMatch(/Excerpt|OpaqueThought[23456]|call_2/);
  expect(JSON.stringify(input(7))).toContain("Done 6");
});

it.each([false, true])("checks the cited source again in a batched turn (revoked: %s)", async revoke => {
  const { hub, captures } = await transportFixture(i => i === 1
    ? respond(i, "kulo_memory_retain", reasoning(i), { content: "展览安排在周三。" })
    : respond(i, undefined, reasoning(i)));
  const memory = hub.memoryRuntime.builtinMemory;
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  const source = await hub.createTopic("交接");
  const text = "书架最上层的获奖证书放在浅蓝信封。", createdAt = Date.now();
  await hub.harness.commit(async tx => {
    await tx.appendEntry(KuloUserEntry, source.conversationId as ConversationId, {
      data: { kuloContentVersion: 1, text, attachments: [], createdAt, projectScope: null },
      model: [{ role: "user", content: text, timestamp: createdAt }],
    });
  }, BG);
  await memory.history.drain();
  const checks = vi.spyOn(memory.history, "validateReferences");
  const save = memory.retainFromTool.bind(memory);
  const tool = vi.spyOn(memory, "retainFromTool").mockImplementationOnce(async (...args) => {
    if (revoke) await hub.deleteTopic(source.id);
    return save(...args);
  });
  const device = { kind: "computer" as const, deviceId: "local", name: "desktop" };
  const send = (requestId: string, content: string) =>
    hub.deliverClientMessage({ type: "chat.send", requestId, content }, device.deviceId, BG, device);
  await send("first", "记下展览安排在周三。");
  await send("last", "我把获奖证书放在哪儿了？");
  const view = await waitForTopicSettled(hub, "root", v => !!v.live.runFailure || v.messages.some(m => m.role === "assistant" && !!m.text));
  expect(captures[0]?.requestJson).toMatch(/展览安排.*#kulo-source-.*浅蓝信封.*获奖证书放在哪儿/);
  expect(tool).toHaveBeenCalledOnce();
  expect(checks.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(captures).toHaveLength(revoke ? 1 : 2);
  if (revoke) {
    expect(view.messages.at(-1)?.text).toContain("原话已不可用");
  } else {
    expect(view.live.runFailure).toBeUndefined();
    expect(captures[1]!.requestJson).toContain("浅蓝信封");
  }
  await hub.rootConversation.waitForIdle(BG);
  expect(JSON.stringify(await hub.rootConversation.context(BG))).not.toContain("浅蓝信封");
  expect((await sendAndWait(hub, "接下来去看别的展厅")).status).toBe("done");
  expect(captures.at(-1)!.requestJson).not.toMatch(/浅蓝信封|OpaqueThought1/);
});

it.each([false, true])("keeps a reset at the same user message across tools and later turns (history quote: %s)", async quote => {
  const { hub, captures } = await transportFixture(i => {
    if (i === 1) return respond(i, "kulo_history_read", reasoning(i), { recent: 3 });
    if (i === 3) return respond(i, "tool_search", reasoning(i), { query: "kulo_status" });
    // A default status can include private member work that is removed on the next turn.
    // Use the agenda variant to exercise an unchanged signed follow-up as well.
    if (i === 4) return respond(i, "kulo_status", reasoning(i), quote ? {} : { action: "agenda" });
    return respond(i, undefined, reasoning(i));
  });
  const memory = hub.memoryRuntime.builtinMemory;
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  vi.spyOn(memory.history, "evidence").mockImplementation(async (_cid, _target, query) =>
    quote && query.includes("北岸展厅") ? frame("TemporaryExcerpt") : undefined);
  const cv = hub.rootConversation;
  const send = async (text: string) => {
    const result = await sendAndWait(hub, text);
    await cv.waitForIdle(BG);
    return result.status;
  };
  expect(await send("查看最近三条历史消息")).toBe("done");
  expect(captures).toHaveLength(2);
  await memory.store.retain({
    callerRole: "router", bank: "private", scopeKind: "global", source: "tool", sourceId: "north-hall",
    evidenceLevel: "user_decision", category: "fact", content: "北岸展厅的展览安排编号是 NorthHall-574。",
  });
  const status = await send("请检查北岸展厅的展览安排和工具状态");
  const view = await cv.context(BG);
  const user = view.entries.find(KuloUserEntry.is)!;
  expect(view.head).toMatchObject({ kind: "kulo.topic.handover", head: user.id, data: { revoked: true } });
  expect(JSON.stringify(view.contributions)).toContain("NorthHall-574");
  expect(captures[2]!.requestJson).toContain("请检查北岸展厅");
  expect(captures[2]!.requestJson).not.toMatch(/TemporaryExcerpt|NorthHall-574|OpaqueThought[12]/);
  expect((await hub.getTopicView("root")).live.runFailure?.detail).toBeUndefined();
  expect(status).toBe("done");
  expect(captures).toHaveLength(5);
  expect(await send("继续核对下一项")).toBe("done");
  expect((await cv.context(BG)).head?.id).toBe(view.head!.id);
  const inputs = captures.slice(2).map(c => JSON.parse(c.requestJson!).input);
  for (const input of inputs) {
    expect(JSON.stringify(input)).toContain("请检查北岸展厅");
    expect(JSON.stringify(input)).not.toMatch(/TemporaryExcerpt|NorthHall-574|OpaqueThought[12]|查看最近三条/);
  }
  for (const i of [1, 2]) expect(inputs[i].slice(0, inputs[i - 1].length)).toEqual(inputs[i - 1]);
  expect(JSON.stringify(inputs.at(-1))).toContain("Done 5");
});

it("rejects an edit to the projected prefix during a signed tool round even with unchanged permissions", async () => {
  const { hub, captures } = await transportFixture(i => i === 1
    ? respond(i, "kulo_memory_retain", reasoning(i), { content: "会议在周二。" })
    : respond(i));
  const memory = hub.memoryRuntime.builtinMemory;
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  const save = memory.retainFromTool.bind(memory);
  const tool = vi.spyOn(memory, "retainFromTool").mockImplementationOnce(async (...args) => {
    const cv = hub.rootConversation;
    const user = (await cv.context(BG)).entries.find(KuloUserEntry.is)!;
    const changed = { role: "user" as const, content: "ChangedWhileRunning", timestamp: user.model![0]!.timestamp };
    await hub.harness.commit(async tx => {
      await tx.appendEntry(MemoryContextEntry, cv.id, {
        data: { sourceId: "fixture", targetEntryId: user.id, text: changed.content },
        edits: [{ target: user.id, action: "replace", messages: [changed] }],
      });
    }, BG);
    return save(...args);
  });
  expect((await sendAndWait(hub, "请记住会议在周二")).status).toBe("unanswered");
  expect(tool).toHaveBeenCalledOnce();
  expect((await hub.getTopicView("root")).live.runFailure?.detail).toBe(CONTEXT_AUTHORITY_CHANGED);
  expect(captures).toHaveLength(1);
});
