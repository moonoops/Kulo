import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { grantBackstageDirectApiInTx } from "../packages/hub/src/backstage-review.js";
import { groupLink } from "../packages/hub/src/conversation-links.js";
import { setSubconsciousRuntimeModeInTx } from "../packages/hub/src/subconscious-tending.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { configureFauxBackground, createHubFixture, lastUserText } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

const question = "复核分歧：用户在问最初负责人还是后来交接的人？";
const ask = JSON.stringify({ outcome: "needs_review", question });
const lookup = '{"outcome":"needs_evidence","requests":[{"op":"search","query":"蓝莓箱"},{"op":"search","query":"probe-phrase"}]}';
const marker = "蓝莓箱原来归我，现已交接。";

async function setup({ kulo = true, grant = true } = {}) {
  const { hub, scripted } = await createHubFixture({ fallback: "收到。", quietHours: false });
  await configureFauxBackground(hub);
  await hub.harness.commit(async tx => {
    await setSubconsciousRuntimeModeInTx(tx, "active");
    await grantBackstageDirectApiInTx(tx, { consent: grant ? "granted" : "declined" });
  }, BG);
  const neon = await hub.collaboration.saveAgent({ name: "Neon", instructions: "hidden-instructions", memory: "hidden-memory" });
  const other = kulo ? "kulo" : (await hub.collaboration.saveAgent({ name: "Lin", instructions: "", memory: "" })).id;
  const topic = await hub.collaboration.saveTopic({ title: "讨论", note: "hidden-topic-note", members: [other, neon.id] });
  const send = (content: string, requestId = randomUUID()) =>
    hub.deliverClientMessage({ type: "chat.send", topicId: topic.id, content, requestId });
  const rows = (count: number) => waitFor(async () => {
    const view = await hub.getTopicView(topic.id, BG);
    return !view.live.busy && view.messages.length >= count && view.messages;
  });
  const router = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson");
  const review = vi.spyOn(hub.ambientModel, "completeBoundText");
  const content = "@Neon 说明一下之前分工";
  scripted!.setHandlers({ orchestrator: [marker, "目前我仍负责交接。"] });
  await hub.deliverClientMessage({ type: "chat.send", topicId: topic.id, content, requestId: randomUUID(), ...picked(content, neon) });
  const [, first] = await rows(2);
  expect(router).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
  const revoke = () => hub.harness.commit(async tx => {
    (await tx.doc(BuiltinMemoryDoc)).preferences = { entries: [], proposals: [], revision: 1, dismissed: {},
      revokedSources: { [topic.conversationId + ":" + first!.id]: true } };
  }, BG);
  return { hub, topic, neon, send, rows, router, review, revoke, scripted: scripted! };
}

describe("group selection by the dedicated background model", () => {
  it("can look up public evidence without consulting the main model", async () => {
    const { hub, topic, neon, send, rows, router, review, scripted } = await setup();
    router.mockResolvedValueOnce(lookup).mockImplementationOnce(async input => {
      input.onDiagnostic?.({ result: "ok", dispatched: true });
      return JSON.stringify({ ids: [neon.id] });
    });
    scripted.setHandlers({ respond: () => "我还在交接。" });
    const content = "这样最初接这个安排的人能再解释一下吗", requestId = randomUUID();
    const ack = await send(content, requestId);
    const messages = await rows(4);
    expect(await send(content, requestId)).toMatchObject({ ...ack, deduplicated: true });
    expect(router).toHaveBeenCalledTimes(2);
    expect(review).not.toHaveBeenCalled();
    const { systemPrompt, userContent } = router.mock.calls[1]![0];
    expect(systemPrompt).not.toContain("needs_review");
    const payload = JSON.parse(userContent);
    expect(payload.message).toBe(content);
    expect(JSON.stringify(payload.evidence)).toContain(marker);
    expect(userContent).not.toMatch(/hidden-|needs_evidence/);
    expect(JSON.stringify(scripted.calls.at(-1)!.ctx)).not.toContain("probe-phrase");
    expect(messages).toHaveLength(4);
    expect(messages[3]).toMatchObject({ role: "assistant", author: { id: neon.id }, workspaceSourceMessageId: messages[2]!.id, text: "我还在交接。" });
    expect(lastUserText(scripted.calls.at(-1)!.ctx)).not.toContain(question);
    const receipt = await hub.harness.commit(async tx => ({ ...(await groupLink(tx, topic.conversationId, messages[2]!.id)).routing }), BG);
    expect(receipt).toMatchObject({ result: "ok", dispatched: true });
  });

  it("leaves a simple decision and a request for clarification with the first model", async () => {
    const { send, rows, router, review, neon } = await setup();
    router.mockResolvedValueOnce(JSON.stringify({ ids: [neon.id] })).mockResolvedValueOnce('{"ids":null}');
    await send("那你继续说说");
    expect((await rows(4))[3]?.author?.id).toBe(neon.id);
    await send("另一个人也答一下？");
    expect((await rows(6))[5]).toMatchObject({ role: "system_note", text: expect.stringContaining("无法判断") });
    expect(review).not.toHaveBeenCalled();
  });

  it.each([{ kulo: false }, { grant: false }])("does not offer or execute an ungranted review %j", async opts => {
    const { send, rows, router, review } = await setup(opts);
    router.mockResolvedValueOnce(ask);
    await send("那就请相关人说说。");
    expect((await rows(4))[3]!.role).toBe("system_note");
    expect(router.mock.calls[0]![0].systemPrompt).not.toContain("needs_review");
    expect(review).not.toHaveBeenCalled();
  });

  it.each([ask, '{"ids":["not-in-group"]}'])("fails closed without a fallback even with review authorization (%#)", async raw => {
    const { send, rows, router, review } = await setup();
    router.mockResolvedValueOnce(raw);
    await send("谁来说明交接细节？");
    expect((await rows(4))[3]!.role).toBe("system_note");
    expect(router).toHaveBeenCalledOnce();
    expect(review).not.toHaveBeenCalled();
  });

  it.each([false, true])("revalidates public sources when revoked during provider handoff (after send: %s)", async sent => {
    const { send, rows, router, review, revoke, neon } = await setup();
    router.mockImplementationOnce(async input => {
      if (sent) await input.beforeSend!();
      await revoke();
      if (!sent) await input.beforeSend!();
      return JSON.stringify({ ids: [neon.id] });
    });
    await send("负责交接的说说。");
    expect((await rows(4))[3]).toMatchObject({ role: "system_note", text: expect.stringContaining("授权已变更") });
    expect(review).not.toHaveBeenCalled();
  });
});
