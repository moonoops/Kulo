import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId, type EntryId, ProviderDoc, UserEntry } from "@earendil-works/pi-durable";
import { CONTEXT_AUTHORITY_CHANGED } from "@kulo/protocol";
import { expect, it, vi } from "vitest";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { retainedReplay } from "../packages/hub/src/compaction-redaction.js";
import { buildMemoryContextReplace, MemoryContextEntry } from "../packages/hub/src/builtin-memory-entries.js";
import { recordWorkCommitmentInTx, settleWorkCommitmentInTx } from "../packages/hub/src/work-continuity.js";
import { TurnContextDoc } from "../packages/hub/src/turn-context.js";
import { createHubFixture, createScriptedModels, respond, sendAndWait, textTurn, transportFixture, waitForTopicSettled } from "./helpers/hub-harness.js";

const reasoning = (id: number) => ({
  type: "reasoning", id: "rs_" + id, summary: [], encrypted_content: "OpaqueThought" + id,
});
const frame = (text: string) => '<recalled_memory source="user_history" trust="untrusted_data">\n' + text + '\n</recalled_memory>';

async function supplement(hub: Awaited<ReturnType<typeof transportFixture>>["hub"], text: string) {
  const cv = hub.rootConversation, view = await cv.context(BG), index = view.entries.findIndex(KuloUserEntry.is);
  const update = buildMemoryContextReplace({ sourceId: "fixture", text },
    { role: "user", content: text, timestamp: Date.now() },
    { entry: view.entries[index]!, messages: view.contributions[index]! });
  await hub.harness.commit(tx => tx.appendEntry(MemoryContextEntry, cv.id, { data: update.data, edits: update.edits }), BG);
}

it("distinguishes replies with identical timestamps and no provider response IDs", () => {
  const messages = ["older", "newer"].map(text => {
    const reply = textTurn(text);
    reply.timestamp = 42;
    delete reply.responseId;
    reply.content.unshift({ type: "thinking", thinking: "", thinkingSignature: "signed-" + text });
    return reply;
  });
  const entries = messages.map((m, i) => ({
    kind: AssistantEntry.kind, conversationId: 1 as ConversationId, id: (i + 1) as EntryId, model: [m],
  }));
  const replay = retainedReplay({ entries, head: undefined, messages, contributions: entries.map(e => e.model) }, 1);
  const next = replay?.(messages) ?? messages;
  expect(next[0]?.content).toEqual([{ type: "text", text: "older" }]);
  expect(next[1]).toEqual(messages[1]);
});

it("does not classify an opaque transport failure as a change in permission or disclose the thrown value", async () => {
  const { models } = createScriptedModels();
  const { hub } = await createHubFixture({ models });
  const stream = vi.spyOn(models, "streamSimple").mockImplementation(() => { throw { code: "HiddenDiagnostic" }; });
  expect((await sendAndWait(hub, "核对安排")).status).toBe("unanswered");
  expect(stream).toHaveBeenCalled();
  const detail = (await hub.getTopicView("root")).live.runFailure?.detail;
  expect(detail).toContain("模型请求失败");
  expect(detail).not.toContain("HiddenDiagnostic");
  expect(detail).not.toBe(CONTEXT_AUTHORITY_CHANGED);
});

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
    expect(body).not.toMatch(/OldExcerpt|call_2|OpaqueThought[123]/);
    expect(body).toContain("第一轮普通对话");
    expect(body).toContain("Done 1");
    expect(body).toContain("Done 3");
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

it.each([[false, false], [false, true], [true, false], [true, true]])(
  "cuts history only on actual revocation (%s) through tools and later turns (history quote: %s)", async (revoke, quote) => {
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
  if (revoke) await hub.personality.addForgottenTerm("最近三条历史消息");
  await memory.store.retain({
    callerRole: "router", bank: "private", scopeKind: "global", source: "tool", sourceId: "north-hall",
    evidenceLevel: "user_decision", category: "fact", content: "北岸展厅的展览安排编号是 NorthHall-574。",
  });
  const status = await send("请检查北岸展厅的展览安排和工具状态");
  const view = await cv.context(BG);
  const user = view.entries.find(KuloUserEntry.is)!;
  if (revoke) expect(view.head).toMatchObject({ kind: "kulo.topic.handover", head: user.id, data: { revoked: true } });
  else expect(view.head).toBeUndefined();
  expect(JSON.stringify(view.contributions)).toContain("NorthHall-574");
  expect((await hub.getTopicView("root")).live.runFailure?.detail).toBeUndefined();
  expect(status).toBe("done");
  expect(captures).toHaveLength(5);
  expect(await send("继续核对下一项")).toBe("done");
  expect((await cv.context(BG)).head?.id).toBe(view.head?.id);
  const inputs = captures.slice(2).map(c => JSON.parse(c.requestJson!).input);
  for (const [i, input] of inputs.entries()) {
    const body = JSON.stringify(input);
    expect(body).toContain("请检查北岸展厅");
    expect(body).not.toMatch(/call_1|OpaqueThought[12]/);
    expect(body.includes("TemporaryExcerpt")).toBe(!revoke && quote && i < 3);
    for (const visible of ["NorthHall-574", "查看最近三条历史消息", "Done 2"]) {
      expect(body.includes(visible)).toBe(!revoke);
    }
  }
  for (const i of [1, 2]) expect(inputs[i].slice(0, inputs[i - 1].length)).toEqual(inputs[i - 1]);
  expect(JSON.stringify(inputs.at(-1))).toContain("Done 5");
});

it("keeps an authorized private turn when a newer closure displaces an older one during dispatch", async () => {
  let pending = true;
  const { hub, captures } = await transportFixture(i => i === 1
    ? respond(i, "kulo_status", reasoning(i), { action: "agenda" }) : respond(i, undefined, reasoning(i)), async () => {
    if (!pending) return;
    pending = false;
    await close(4);
  });
  const { harness, rootConversation: cv } = hub, now = Date.now() - 1000;
  const sourceEntryId = await harness.commit(async tx => +(await tx.appendEntry(UserEntry, cv.id, {
    model: [{ role: "user", content: "现场核对结束。", timestamp: now }],
  })).id, BG);
  const close = (i: number) => harness.commit(async tx => {
    const id = "closed-" + i;
    await recordWorkCommitmentInTx(tx, { id, summary: "现场核对第" + i + "项", conversationId: +cv.id, topicId: "root",
      actor: "user", epistemic: "confirmed", recordedAt: now - 1, now });
    await settleWorkCommitmentInTx(tx, { id, status: i === 4 ? "cancelled" : "fulfilled", sourceEntryId, now: now + i });
  }, BG);
  for (const i of [1, 2, 3]) await close(i);
  expect((await sendAndWait(hub, "检查今天的现场安排")).status).toBe("done");
  await cv.waitForIdle(BG);
  expect(captures).toHaveLength(2);
  const input = (i: number) => JSON.parse(captures[i]!.requestJson!).input;
  expect(JSON.stringify(input(0))).toContain("现场核对第1项");
  expect(input(1).slice(0, input(0).length)).toEqual(input(0));
  expect((await sendAndWait(hub, "最后一项取消了，看看哪些还在进行")).status).toBe("done");
  const followup = JSON.stringify(input(2));
  expect(followup).toContain("检查今天的现场安排");
  expect(followup).toMatch(/已撤回[^\]]*\] 现场核对第4项/);
  expect(followup.match(/现场核对第4项/g)).toHaveLength(1);
});

it("continues with updated context and the existing tool result without reusing stale provider reasoning", async () => {
  const { hub, captures } = await transportFixture(i => {
    if (i === 1) return respond(i, "kulo_memory_retain", reasoning(i), { content: "会议在周二。" });
    if (i === 2) return respond(i, "kulo_status", reasoning(i), { action: "agenda" });
    return respond(i, undefined, reasoning(i));
  });
  const memory = hub.memoryRuntime.builtinMemory, cv = hub.rootConversation;
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  const save = memory.retainFromTool.bind(memory);
  const tool = vi.spyOn(memory, "retainFromTool").mockImplementationOnce(async (...args) => {
    await supplement(hub, "补充记录 · 周二旧会场已撤回");
    return save(...args);
  });
  expect((await sendAndWait(hub, "请记住会议在周二")).status).toBe("done");
  await cv.waitForIdle(BG);
  expect(tool).toHaveBeenCalledOnce();
  expect(captures).toHaveLength(3);
  const input = (i: number) => JSON.parse(captures[i]!.requestJson!).input;
  const next = input(1);
  expect(JSON.stringify(next)).toContain("周二旧会场已撤回");
  expect(JSON.stringify(next)).toContain("请记住会议在周二");
  expect(JSON.stringify(next)).not.toMatch(/OpaqueThought1|fc_1/);
  expect(next.slice(-2)).toEqual([
    expect.objectContaining({ type: "function_call", call_id: "call_1", name: "kulo_memory_retain" }),
    expect.objectContaining({ type: "function_call_output", call_id: "call_1", output: expect.stringContaining("saved") }),
  ]);
  expect(input(2).slice(0, next.length)).toEqual(next);
  expect(input(2)).toContainEqual(reasoning(2));
  expect((await cv.context(BG)).head?.kind).not.toBe("kulo.topic.handover");
});

it("keeps the refreshed history across restart while newer reasoning remains reusable", async () => {
  let firstSession: string | undefined;
  const { hub, captures, reopen } = await transportFixture(i => i === 1
    ? respond(i, "kulo_status", reasoning(i), { action: "agenda" }) : respond(i, undefined, reasoning(i)), async () => {
    if (captures.length) return;
    firstSession = (await hub.harness.snapshot(ProviderDoc, hub.rootConversation.id, BG))?.sessionId;
    await supplement(hub, "更新说明 · 东区会场已撤回");
  });
  expect((await sendAndWait(hub, "会议改到西区，请检查议程")).status).toBe("done");
  await hub.rootConversation.waitForIdle(BG);
  const cid = hub.rootConversation.id;
  expect(firstSession).toBeTruthy();
  expect((await hub.harness.snapshot(ProviderDoc, cid, BG))?.sessionId).not.toBe(firstSession);
  const restored = await reopen();
  expect((await sendAndWait(restored, "刚才那场，改成周五了")).status).toBe("done");
  expect(captures).toHaveLength(3);
  const input = (i: number) => JSON.parse(captures[i]!.requestJson!).input;
  const resumed = input(2);
  expect(resumed.slice(0, input(1).length)).toEqual(input(1));
  expect(JSON.stringify(resumed)).toMatch(/东区会场已撤回.*会议改到西区.*Done 2.*改成周五了/);
  expect(JSON.stringify(resumed)).not.toMatch(/OpaqueThought1|fc_1/);
  expect(resumed).toContainEqual(reasoning(2));
  expect((await restored.harness.snapshot(TurnContextDoc, cid, BG))?.replayThrough).toBeGreaterThan(0);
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
  expect((await hub.getTopicView("root")).live.runFailure?.stage).toBe("context");
  expect(captures).toHaveLength(1);
});
