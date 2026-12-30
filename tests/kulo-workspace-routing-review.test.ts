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

describe("independent review at group selection", () => {
  it("reviews the same public question and lookup results once, without disclosing query text or publishing a review", async () => {
    const { hub, topic, neon, send, rows, router, review, scripted } = await setup();
    router.mockResolvedValueOnce(lookup).mockResolvedValueOnce(ask);
    scripted.setHandlers({ respond: ctx => JSON.stringify(ctx).includes(question)
      ? JSON.stringify({ ids: [neon.id] }) : "我还在交接。" });
    const content = "这样最初接这个安排的人能再解释一下吗", requestId = randomUUID();
    const ack = await send(content, requestId);
    const messages = await rows(4);
    expect(await send(content, requestId)).toMatchObject({ ...ack, deduplicated: true });
    expect(router).toHaveBeenCalledTimes(2);
    expect(router.mock.calls[1]![0].systemPrompt).toContain("needs_review");
    expect(router.mock.calls[1]![0].diagnosticResult?.(ask)).toBe("needs_review");
    expect(review).toHaveBeenCalledOnce();
    const [, , { systemPrompt, userContent }] = review.mock.calls[0]!;
    expect(systemPrompt).not.toMatch(/needs_review|needs_evidence/);
    const payload = JSON.parse(userContent);
    expect(payload).toMatchObject({ question, message: content });
    expect(JSON.stringify(payload.evidence)).toContain(marker);
    expect(userContent).not.toMatch(/hidden-|probe-phrase|needs_evidence/);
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

  it("cancels before transmission if the independent review grant changed during selection", async () => {
    const { hub, send, rows, router, scripted } = await setup();
    const providerCalls = scripted.calls.length;
    router.mockImplementationOnce(async () => {
      await hub.harness.commit(tx => grantBackstageDirectApiInTx(tx, { consent: "declined" }), BG);
      return ask;
    });
    await send("负责交接的说说。");
    expect((await rows(4))[3]).toMatchObject({ role: "system_note", text: expect.stringContaining("授权已变更") });
    expect(scripted.calls).toHaveLength(providerCalls);
  });

  it.each([ask, lookup, '{"ids":["not-in-group"]}'])("cannot recursively review, read more or select an outsider (%#)", async raw => {
    const { send, rows, router, review } = await setup();
    router.mockResolvedValue(ask);
    review.mockImplementation(async (_provider, _model, input) => {
      await input.beforeSend!();
      await input.onWireSend!();
      return raw;
    });
    await send("谁来说明交接细节？");
    expect((await rows(4))[3]).toMatchObject({ role: "system_note", text: expect.stringContaining("复核") });
    expect(router).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledOnce();
  });

  it.each([false, true])("revalidates public sources when revoked during provider handoff (after send: %s)", async sent => {
    const { send, rows, router, review, revoke, neon } = await setup();
    router.mockResolvedValueOnce(ask);
    review.mockImplementationOnce(async (_provider, _model, input) => {
      if (sent) await input.onWireSend!();
      await revoke();
      if (!sent) await input.beforeSend!();
      return JSON.stringify({ ids: [neon.id] });
    });
    await send("负责交接的说说。");
    expect((await rows(4))[3]).toMatchObject({ role: "system_note", text: expect.stringContaining("授权已变更") });
    expect(review).toHaveBeenCalledOnce();
  });
});
