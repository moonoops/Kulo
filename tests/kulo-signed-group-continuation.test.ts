import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { respond, sendAndWait, transportFixture, waitForTopicSettled } from "./helpers/hub-harness.js";
import { mainMember, picked } from "./selected-mentions.js";

it.each([5, 6])("keeps authorized group history across %i signed tool calls and hands off exactly once", async count => {
  // Five tool pairs take the new speaker to twelve internal messages, six go beyond it.
  const kuloReply = 3 + count, neonReply = kuloReply + 1;
  const { hub, captures } = await transportFixture(i => {
    const reasoning = { type: "reasoning", id: "rs_" + i, summary: [], encrypted_content: "OpaqueThought" + i };
    if (i === 4 || i === 6) return respond(i, "kulo_history_read", reasoning, { recent: i === 4 ? 8 : 2 });
    if (i >= 3 && i < kuloReply) return respond(i, "kulo_status", reasoning, { action: i === 3 ? "members" : "agenda" });
    return respond(i, undefined, reasoning);
  });
  const memory = hub.memoryRuntime.builtinMemory;
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  const recent = vi.spyOn(memory.history, "recent");
  const neon = await hub.collaboration.saveAgent({ name: "Neon", instructions: "", memory: "PrivateNote-538" });
  const group = await hub.collaboration.saveTopic({ title: "展馆讨论", members: ["kulo", neon.id] });
  const conversation = await hub.harness.conversation(group.conversationId as ConversationId, BG);
  const send = async (text: string, ...members: (typeof mainMember)[]) => {
    const run = await sendAndWait(hub, text, { topicId: group.id, ...picked(text, ...members) });
    await conversation!.waitForIdle(BG);
    return run;
  };
  await send("@Kulo 展馆代号是 Indigo-731", mainMember);
  await send("@Neon 撤回之前的代号，改为 Amber-672", neon);
  await memory.history.drain();
  await send("@Kulo @Neon 请各自讨论一下展馆安排", mainMember, neon);
  const view = await waitForTopicSettled(hub, group.id, v =>
    !!v.live.runFailure || v.messages.some(m => m.text === "Done " + neonReply));
  expect(view.live.runFailure).toBeUndefined();
  expect(view.messages.filter(m => m.role === "assistant" && m.text).map(m => [m.author?.id, m.text]))
    .toEqual([["kulo", "Done 1"], [neon.id, "Done 2"], ["kulo", "Done " + kuloReply], [neon.id, "Done " + neonReply]]);
  expect(view.messages.some(m => m.text.includes("尚未回复"))).toBe(false);
  expect(recent).toHaveBeenCalledTimes(2);
  expect(captures).toHaveLength(neonReply);
  const input = (i: number) => JSON.parse(captures[i - 1]!.requestJson!).input;
  const handover = JSON.stringify(input(3));
  expect(handover).toMatch(/\[用户\] \[\d{4}-\d{2}-\d{2} \d{2}:\d{2} .*?Indigo-731.*?撤回之前的代号，改为 Amber-672/);
  for (let i = 4; i <= kuloReply; i++) {
    const previous = input(i - 1), next = input(i);
    expect(next.slice(0, previous.length)).toEqual(previous);
    expect(next.slice(previous.length)).toEqual([
      expect.objectContaining({ encrypted_content: "OpaqueThought" + (i - 1) }),
      expect.objectContaining({ type: "function_call", call_id: "call_" + (i - 1) }),
      expect.objectContaining({ type: "function_call_output", call_id: "call_" + (i - 1) }),
    ]);
  }
  expect((await send("@Neon 请继续说说上一条意见", neon)).status).toBe("done");
  expect(captures).toHaveLength(neonReply + 1);
  expect(JSON.stringify(input(neonReply + 1))).toContain("Done " + neonReply);
  expect(JSON.stringify(captures)).not.toContain("PrivateNote-538");
});
