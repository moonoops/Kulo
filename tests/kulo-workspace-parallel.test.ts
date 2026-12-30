import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createHubFixture, respond, transportFixture } from "./helpers/hub-harness.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

async function group(respond: NonNullable<Parameters<typeof createHubFixture>[0]>["respond"]) {
  const fixture = await createHubFixture({ respond });
  const { hub } = fixture;
  const a = await hub.collaboration.saveAgent({ name: "Amia", instructions: "alpha-speaker", memory: "alpha-secret" });
  const b = await hub.collaboration.saveAgent({ name: "Neon", instructions: "beta-speaker", memory: "beta-secret" });
  const topic = await hub.collaboration.saveTopic({ title: "报名", members: [a.id, b.id] });
  const send = (content: string, members: (typeof a)[], requestId = randomUUID(), whenBusy: "steer" | "followUp" = "steer") =>
    hub.deliverClientMessage({ type: "chat.send", content, requestId, topicId: topic.id, whenBusy, ...picked(content, ...members) });
  return { ...fixture, a, b, topic, send, view: () => hub.getTopicView(topic.id, BG) };
}

describe("independent group conversations", () => {
  it("keeps A's signed tool history intact when B publishes between calls, then shows B's answer on A's next turn", async () => {
    const gate = createGate(), held = createGate();
    let pending = 0;
    const { hub, captures } = await transportFixture(i => {
      const thought = { type: "reasoning", id: "rs_" + i, summary: [], encrypted_content: "Thought-" + i };
      return i !== 3 && i < 8 ? respond(i, "kulo_status", thought, { action: "members" }) : respond(i, undefined, thought);
    }, async () => {
      if (++pending === 3) { held.resolve(); await gate.promise; }
    });
    const neon = await hub.collaboration.saveAgent({ name: "Neon", instructions: "", memory: "PrivateNote-765" });
    const topic = await hub.collaboration.saveTopic({ title: "展览", members: ["kulo", neon.id] });
    const view = () => hub.getTopicView(topic.id, BG);
    const send = (content: string, target: typeof mainMember) =>
      hub.deliverClientMessage({ type: "chat.send", content, requestId: randomUUID(), topicId: topic.id, ...picked(content, target) });
    const input = (call: number) => JSON.parse(captures[call - 1]!.requestJson!).input;
    try {
      await send("@Kulo 核对展览名单", mainMember);
      await held.promise;
      await send("@Neon 准备入场提示", neon);
      await waitFor(async () => (await view()).messages.some(m => m.author?.id === neon.id && m.text === "Done 3"));
      expect(JSON.stringify(input(3))).toContain("核对展览名单");
      expect(JSON.stringify(input(3))).not.toMatch(/Thought-[12]|call_[12]/);
    } finally { gate.resolve(); }
    await waitFor(async () => (await view()).messages.some(m => m.author?.id === "kulo" && m.text === "Done 8"));
    expect((await view()).live.runFailure).toBeUndefined();
    for (const i of [2, 4, 5, 6, 7, 8]) {
      const prev = i === 4 ? 2 : i - 1;
      expect(input(i).slice(0, input(prev).length)).toEqual(input(prev));
      expect(JSON.stringify(input(i))).not.toMatch(/Done 3|入场提示|Thought-3|PrivateNote-765/);
    }
    await send("@Kulo 你看到 Neon 的答复了吗", mainMember);
    await waitFor(() => captures.length === 9);
    expect(JSON.stringify(input(9))).toContain("Done 3");
  });

  it("lets B see A's running request and finish while A has not produced a token", async () => {
    const first = createGate(), release = createGate();
    const calls: string[] = [];
    const { a, b, send, view } = await group(async transcript => {
      calls.push(JSON.stringify(transcript));
      if (calls.length === 1) { first.resolve(); await release.promise; return "去重后共36人"; }
      return "请出示报名码";
    });
    const id = randomUUID();
    try {
      await send("@Amia 核实到场人数", [a]);
      await first.promise;
      await send("@Neon 写签到提示", [b], id);
      await send("@Neon 写签到提示", [b], id);
      await waitFor(async () => (await view()).messages.some(m => m.text === "请出示报名码"));
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain("核实到场人数");
      expect(calls[1]).toContain("running");
      expect(calls[1]).toContain("beta-speaker");
      expect(calls[1]).not.toMatch(/alpha-speaker|alpha-secret|beta-secret/);
      expect((await view()).live.author?.id).toBe(a.id);
    } finally { release.resolve(); }
    await waitFor(async () => (await view()).messages.length === 4);
    const rows = (await view()).messages;
    expect(rows.map(m => m.text)).toEqual(["@Amia 核实到场人数", "@Neon 写签到提示", "请出示报名码", "去重后共36人"]);
    expect(rows.map(m => m.author?.id)).toEqual([undefined, undefined, b.id, a.id]);
  });
  it("keeps two explicit jobs in one message independent and displays the source once", async () => {
    const gate = createGate();
    const { send, view, a, b } = await group(async ctx => {
      if (JSON.stringify(ctx.messages).includes("alpha-speaker")) { await gate.promise; return "36人"; }
      return "签到处在一楼";
    });
    try {
      await send("@Amia 核实人数，@Neon 写一句签到提示", [a, b]);
      await waitFor(async () => (await view()).messages.some(m => m.author?.id === b.id));
      expect((await view()).live.author?.id).toBe(a.id);
    } finally { gate.resolve(); }
    const rows = await waitFor(async () => { const m = (await view()).messages; return m.length === 3 && m; });
    expect(rows.map(m => m.text)).toEqual(["@Amia 核实人数，@Neon 写一句签到提示", "签到处在一楼", "36人"]);
    expect(rows.slice(1).map(m => m.workspaceSourceMessageId)).toEqual([rows[0]!.id, rows[0]!.id]);
  });

  it("keeps a referenced agent as context without reassigning their ongoing work", async () => {
    const gate = createGate(), calls: string[] = [];
    const { send, view, a, b } = await group(async ctx => {
      calls.push(JSON.stringify(ctx.messages));
      if (calls.length === 1) { await gate.promise; return "36人"; }
      return "我核算费用";
    });
    try {
      await send("@Amia 核实人数", [a]);
      await waitFor(() => calls.length);
      const text = "@Neon 等 @Amia 那份人数出来算午餐费";
      await send(text, [b]);
      await waitFor(async () => (await view()).messages.some(m => m.author?.id === b.id));
      expect((await view()).messages.find(m => m.text === text)?.workspaceMentions).toEqual(picked(text, b).workspaceMentions);
    } finally { gate.resolve(); }
    await waitFor(async () => !(await view()).live.busy);
    expect(calls).toHaveLength(2);
  });

  it("targets a simultaneous stream, rejecting late stops and preserving the other author", async () => {
    const gate = createGate();
    const { hub, topic, send, view, a, b } = await group(async (_, call) => {
      if (call.index === 0) { await gate.promise; return "36人"; }
      const signal = call.options?.signal;
      if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return fauxAssistantMessage("", { stopReason: "aborted" });
    });
    try {
      await send("@Amia 核实人数", [a]);
      await send("@Neon 审阅报名表", [b], randomUUID(), "followUp");
      const turns = await waitFor(async () => {
        const active = (await view()).live.workspaceTurns;
        return active?.length === 2 && active;
      });
      const expectedWorkspaceTurnId = turns.find(t => t.author.id === b.id)?.workspaceTurnId;
      const stop = () => hub.deliverClientMessage({ type: "chat.abort", requestId: randomUUID(), topicId: topic.id, expectedWorkspaceTurnId });
      await stop();
      await expect(stop()).rejects.toMatchObject({ code: "workspace_turn_changed" });
      expect((await view()).live.author?.id).toBe(a.id);
    } finally { gate.resolve(); }
    await waitFor(async () => (await view()).messages.some(m => m.text === "36人"));
    expect((await view()).messages.filter(m => m.role === "assistant").map(m => m.author?.id)).toEqual([a.id]);
  });

  it("restores the original request when the first member retries while the second is still running", async () => {
    const gate = createGate(), fail = createGate(), started = createGate();
    const { hub, topic, send, view, a, b } = await group(async (_, call) => {
      if (call.index === 0) {
        await fail.promise;
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "403: temporarily disabled" });
      }
      if (call.index === 1) { started.resolve(); await gate.promise; return "签到处在一楼"; }
      return "36人";
    });
    const state = async () => (await hub.harness.snapshot(KuloStateDoc, BG))?.workspaceRuns?.[topic.conversationId];
    try {
      await send("@Amia 核实人数", [a]);
      await send("@Neon 写签到提示", [b]);
      await started.promise;
      fail.resolve();
      const failed = await waitFor(async () => (await view()).live.workspaceTurns?.find(t => t.author.id === a.id && t.runFailure));
      await waitFor(async () => (await state())?.failed);
      await hub.deliverClientMessage({ type: "chat.retry", requestId: randomUUID(), topicId: topic.id,
        expectedConversationId: topic.conversationId, expectedWorkspaceTurnId: failed.workspaceTurnId });
      await waitFor(async () => (await view()).messages.some(m => m.author?.id === a.id && m.text === "36人"));
      await waitFor(async () => !(await state()));
    } finally { fail.resolve(); gate.resolve(); }
    await waitFor(async () => (await view()).messages.some(m => m.text === "签到处在一楼"));
  });

  it("retries a failed member without restarting the other member or replaying the input", async () => {
    const gate = createGate();
    const { hub, topic, send, view, a, b } = await group(async (_, call) => {
      if (call.index === 0) { await gate.promise; return "36人"; }
      if (call.index === 1) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "403: temporarily disabled" });
      return "恢复后交付";
    });
    try {
      await send("@Amia 核实人数", [a]);
      await send("@Neon 检查报名表", [b]);
      const failed = await waitFor(async () => (await view()).live.workspaceTurns?.find(t => t.author.id === b.id && t.runFailure), 5000);
      const retry = () => hub.deliverClientMessage({ type: "chat.retry", requestId: randomUUID(), topicId: topic.id,
        expectedConversationId: topic.conversationId, expectedWorkspaceTurnId: failed.workspaceTurnId });
      await retry();
      await waitFor(async () => (await view()).messages.some(m => m.author?.id === b.id && m.text === "恢复后交付"));
      await expect(retry()).rejects.toMatchObject({ code: "workspace_turn_changed" });
      expect((await view()).live.author?.id).toBe(a.id);
    } finally { gate.resolve(); }
    await waitFor(async () => (await view()).messages.some(m => m.text === "36人"));
    expect((await view()).messages.filter(m => m.role === "user")).toHaveLength(2);
  });
});
