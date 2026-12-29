import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { ProviderDoc } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { privateEntryIds } from "../packages/hub/src/builtin-memory-entries.js";
import { TurnContextDoc } from "../packages/hub/src/turn-context.js";
import { persistVoiceTranscript } from "../packages/hub/src/voice-call-summary.js";
import { delegateVoiceRequest } from "../packages/hub/src/voice-delegation.js";
import { respond, sendAndWait, transportFixture } from "./helpers/hub-harness.js";

const reasoning = (id: number) => ({
  type: "reasoning", id: "rs_" + id, summary: [], encrypted_content: "OpaqueThought" + id,
});
const question = "请核对最近三条对话", addition = "只看第二版的安排", fact = "青石展厅的代号是 Cedar-418";

it.each([
  ["steer", true, "kulo_history_read"],
  ["steer", false, "kulo_history_read"],
  ["followUp", true, "kulo_history_read"],
  ["before", true, "kulo_history_read"],
  ["user", true, "kulo_history_read"],
  ["assistant", true, "kulo_history_read"],
  ["assistant", true, "kulo_connections"],
  ["steer", true, "kulo_connections"],
  ["assistant", true, "tool_search"],
  ["user", true, "kulo_status"],
] as const)("delivers the completed tool exchange and admitted inputs (%s, signed %s, %s)", async (mode, signed, tool) => {
  const args = tool === "kulo_history_read" ? { recent: 3 } : tool === "kulo_status" ? { action: "agenda" }
    : tool === "tool_search" ? { query: "kulo_status" } : {};
  let sent = 0;
  const { hub, captures } = await transportFixture(i =>
    respond(i, i === 2 ? tool : undefined, signed ? reasoning(i) : undefined, args), async () => {
    if (++sent !== 2 || mode === "before") return;
    if (mode === "steer" || mode === "followUp") await hub.sendUserMessage(addition, { whenBusy: mode });
    else await transcript(mode, addition);
  });
  const cv = hub.rootConversation, memory = hub.memoryRuntime.builtinMemory;
  const transcript = (role: "assistant" | "user", text: string) => persistVoiceTranscript({
    target: { conversation: cv, conversationId: +cv.id, topicId: "root", archived: false },
    event: { type: "transcript", role, final: true, text }, callId: "test-call",
    processUserText: async t => t, redact: t => t, refreshConversation() {}, recordTopicActivity() {},
  });
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  await sendAndWait(hub, fact);
  await cv.waitForIdle(BG);
  await memory.history.drain();
  const lookup = vi.spyOn(memory.history, "recent"), validate = vi.spyOn(memory.history, "validateReferences");
  const withQuote = mode === "steer" || mode === "assistant";
  if (withQuote) vi.spyOn(memory.history, "evidence").mockImplementation(async (_cid, _target, query) =>
    query.includes(question) ? '<recalled_memory source="user_history" trust="untrusted_data">CurrentSource-528</recalled_memory>' : undefined);
  if (mode === "steer" || mode === "followUp") {
    await sendAndWait(hub, question);
  } else {
    await transcript("user", "刚才我们说了什么");
    if (mode === "before") await transcript("assistant", addition);
    await delegateVoiceRequest({
      harness: hub.harness, models: hub._rt.models, providerId: "api-fixture", envs: () => [], uploads: hub.uploads,
      sendUserMessage: (text, options) => hub.sendUserMessage(text, options),
    }, {
      topicId: "root", conversationId: +cv.id, principalId: "local", callId: "test-call",
      delegationId: "task", delivery: "internal", text: question,
    });
  }
  await cv.waitForIdle(BG);
  expect((await hub.getTopicView("root")).live.runFailure?.detail).toBeUndefined();
  expect(captures).toHaveLength(mode === "followUp" ? 4 : 3);
  const input = (i: number) => JSON.parse(captures[i]!.requestJson!).input as Record<string, unknown>[];
  const next = input(2);
  if (withQuote) {
    expect(JSON.stringify(input(1))).toContain("CurrentSource-528");
    expect(JSON.stringify(next).split("CurrentSource-528")).toHaveLength(2);
  }
  const pair = next.filter(item => item.call_id === "call_2");
  expect(pair.map(item => item.type)).toEqual(["function_call", "function_call_output"]);
  expect(pair[0]?.name).toBe(tool);
  expect(pair[1]?.output).toBeTruthy();
  if (tool === "kulo_history_read") {
    expect(pair[1]?.output).toContain(fact);
    expect(pair[1]?.output).toContain("#kulo-source-");
    expect(lookup).toHaveBeenCalledOnce();
    expect(validate.mock.calls.length).toBeGreaterThanOrEqual(2);
  }
  if (tool === "kulo_connections") expect(pair[1]?.output).toContain("kulo_connections");
  const text = (items: typeof next) => JSON.stringify(items.filter(m => m.role === "user"));
  expect(text(next)).toContain(question);
  if (mode !== "steer" && mode !== "followUp") expect(text(next)).toContain("刚才我们说了什么");
  if (mode === "followUp") {
    expect(text(next)).not.toContain(addition);
    expect(text(input(3))).toContain(addition);
  } else {
    expect(text(next).split(addition)).toHaveLength(2);
    expect((await sendAndWait(hub, "继续检查")).status).toBe("done");
  }
  const later = JSON.stringify(input(3));
  expect(later).not.toContain("CurrentSource-528");
  if (tool === "kulo_history_read" || tool === "kulo_connections") {
    expect(later).not.toMatch(/call_2|OpaqueThought[23]|#kulo-source-/);
    expect(later).toContain(fact);
    if (tool === "kulo_connections") expect(later).not.toContain("Done 3");
    else expect(later).toContain("Done 3");
  }
  const view = await cv.context(BG);
  expect(view.head?.kind).not.toBe("kulo.topic.handover");
  if (tool === "kulo_connections") {
    const hidden = privateEntryIds(view.entries);
    const visible = JSON.stringify(view.entries.filter(e => !hidden.has(+e.id)));
    expect(visible).not.toContain("Done 3");
    expect(visible).toContain("Done 4");
  }
});

it("keeps the public call paired after filtering a mixed batch, including across restart", async () => {
  const agenda = { type: "function_call", id: "fc_public", call_id: "call_public",
    name: "kulo_status", arguments: JSON.stringify({ action: "agenda" }) };
  const { hub, captures, reopen } = await transportFixture(i => i === 1
    ? respond(i, "kulo_history_read", agenda, { recent: 3 }) : respond(i, undefined, reasoning(i)));
  const memory = hub.memoryRuntime.builtinMemory;
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  await sendAndWait(hub, "请看历史记录和议程");
  await hub.rootConversation.waitForIdle(BG);
  await sendAndWait(hub, "继续核对");
  await hub.rootConversation.waitForIdle(BG);
  const restored = await reopen();
  await sendAndWait(restored, "请继续");
  expect(captures).toHaveLength(4);
  const inputs = captures.map(c => JSON.parse(c.requestJson!).input);
  expect(inputs[1]).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_1" }));
  for (const next of inputs.slice(2)) {
    expect(JSON.stringify(next)).not.toMatch(/call_1|fc_public|OpaqueThought2/);
    expect(next.filter((m: { call_id?: string }) => m.call_id === "call_public")).toEqual([
      expect.objectContaining({ type: "function_call", name: "kulo_status" }),
      expect.objectContaining({ type: "function_call_output", output: expect.any(String) }),
    ]);
  }
  expect(inputs[3]).toContainEqual(reasoning(3));
});

it("refreshes a provider session on an effort change without losing the conversation", async () => {
  const { hub, captures } = await transportFixture(i => respond(i, undefined, reasoning(i)));
  const cv = hub.rootConversation;
  await sendAndWait(hub, fact);
  await cv.waitForIdle(BG);
  const before = (await hub.harness.snapshot(ProviderDoc, cv.id, BG))?.sessionId;
  const agent = await cv.agent(BG);
  await cv.configure({ thinkingLevel: agent.thinkingLevel === "low" ? "medium" : "low" }, BG);
  expect((await sendAndWait(hub, "刚才的编号呢")).status).toBe("done");
  const next = captures[1]!.requestJson!;
  expect(next).toContain(fact);
  expect(next).toContain("Done 1");
  expect(next).not.toContain("OpaqueThought1");
  expect((await hub.harness.snapshot(ProviderDoc, cv.id, BG))?.sessionId).not.toBe(before);
  expect((await cv.context(BG)).head).toBeUndefined();
});

it("continues a committed action once if the old provider proof no longer identifies its generation", async () => {
  const { hub, captures } = await transportFixture(i => i === 1
    ? respond(i, "kulo_memory_retain", reasoning(i), { content: fact }) : respond(i, undefined, reasoning(i)));
  const memory = hub.memoryRuntime.builtinMemory, cv = hub.rootConversation;
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  const save = memory.retainFromTool.bind(memory);
  const action = vi.spyOn(memory, "retainFromTool").mockImplementation(async (...args) => {
    const saved = await save(...args);
    await hub.harness.commit(async tx => {
      const doc = await tx.doc(TurnContextDoc, cv.id);
      delete doc.signed!.task;
    }, BG);
    return saved;
  });
  expect((await sendAndWait(hub, "请记下" + fact)).status).toBe("done");
  await cv.waitForIdle(BG);
  expect(action).toHaveBeenCalledOnce();
  expect(captures).toHaveLength(2);
  const next = JSON.parse(captures[1]!.requestJson!).input;
  expect(JSON.stringify(next)).toContain("请记下" + fact);
  expect(JSON.stringify(next)).not.toMatch(/OpaqueThought1|fc_1/);
  expect(next.slice(-2)).toEqual([
    expect.objectContaining({ type: "function_call", call_id: "call_1", name: "kulo_memory_retain" }),
    expect.objectContaining({ type: "function_call_output", call_id: "call_1", output: expect.stringContaining("saved") }),
  ]);
  expect((await cv.context(BG)).head).toBeUndefined();
});
