import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import type { ProposalReceipt, ProposalPreview } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { groupContext } from "../packages/hub/src/workspace-publication.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const owner = "owner";
const excerpt = "先核对本轮的收件与交付记录。";
const hidden = "PRIVATE-ONLY-1732";
const opinion = "需要补测模型切换后的表现。";
const pair = ["kulo", "evolver"];

async function setup() {
  let calls = 0;
  const model = vi.fn((_ctx: TranscriptContext) => textTurn(++calls === 1 ? `${hidden}\n${excerpt}\n私聊备注` : opinion));
  const { hub, startHttpServer } = await createHubFixture({ respond: model });
  const rawEvolver = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
  const evolver = await hub.collaboration.saveAgent({ ...rawEvolver, enabled: true });
  const group = await hub.collaboration.saveTopic({ title: "讨论", members: pair });
  const send = (topicId: string, content: string, target?: typeof mainMember) => hub.deliverClientMessage({
    type: "chat.send", topicId, content, requestId: randomUUID(), whenBusy: "followUp",
    ...(target && picked(content, target)),
  });
  const view = (topicId: string) => hub.getTopicView(topicId, BG);
  const answer = (topicId: string, expected: string) => waitFor(async () =>
    (await view(topicId)).messages.find(m => m.role === "assistant" && m.text.includes(expected)));
  await send(evolver.topicId, "请提出优化建议");
  const source = await answer(evolver.topicId, excerpt);
  const svc = hub.collaboration.discussions;
  const input = { topicId: evolver.topicId, messageId: source.id, excerpt, targetTopicId: group.id };
  return { hub, svc, group, input, view, model, send, answer, source, evolver, startHttpServer };
}

describe("P4 / user-selected discussion excerpts", () => {
  it("shares only the approved excerpt with both members without starting a turn or handing out private links", async () => {
    const { hub, svc, group, input, view, model } = await setup();
    const preview = await svc.preview(owner, input);
    expect(preview.text).toContain(excerpt);
    expect(JSON.stringify(preview)).not.toContain(hidden);
    expect((await view(group.id)).messages).toHaveLength(0);
    await expect(svc.publish("other", preview.id)).rejects.toThrow();
    const receipt = await svc.publish(owner, preview.id);
    expect(await svc.publish(owner, preview.id)).toEqual(receipt);
    const rows = await waitFor(async () => {
      const m = (await view(group.id)).messages;
      return m.length ? m : undefined;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: "user", text: preview.text, id: receipt.messageId });
    expect(JSON.stringify(rows)).not.toMatch(/PRIVATE-ONLY-1732|私聊备注|replyTo|shareId|sourceTopicId/);
    expect(model).toHaveBeenCalledTimes(1);
    for (const id of pair) {
      const context = await hub.harness.commit(async tx =>
        groupContext(tx, await tx.doc(KuloStateDoc), group.conversationId, id, null, s => s), BG);
      expect(context).toContain(excerpt);
      expect(context).not.toContain(hidden);
    }
    expect(await svc.list("other", group.id)).toEqual([]);
    const [link] = await svc.list(owner, group.id);
    expect(link).toMatchObject({ status: "active", sourceTopicId: input.topicId, sourceMessageId: input.messageId });
    await expect(svc.withdraw("other", link!.id)).rejects.toThrow();
    await svc.withdraw(owner, link!.id);
    expect(await svc.list(owner, group.id)).toMatchObject([{ status: "withdrawn" }]);
    expect((await view(group.id)).messages[0]?.text).toBe(preview.text);
  });

  it("brings back only selected, published public objections to the owner’s original proposal", async () => {
    const { svc, group, input, view, send, answer, model } = await setup();
    const share = await svc.publish(owner, (await svc.preview(owner, input)).id);
    await send(group.id, "@Kulo 说说看", mainMember);
    const reply = await answer(group.id, opinion);
    const pick = { topicId: group.id, messageId: reply.id, excerpt: opinion, shareId: share.id };
    await expect(svc.preview("other", pick)).rejects.toThrow();
    const before = model.mock.calls.length;
    const review = await svc.preview(owner, pick);
    const receipt = await svc.publish(owner, review.id);
    expect(receipt.topicId).toBe(input.topicId);
    const note = await waitFor(async () => (await view(input.topicId)).messages.find(m => m.id === receipt.messageId));
    expect(note.text).toContain(opinion);
    expect(note.replyTo?.messageId).toBe(input.messageId);
    expect(note.replyTo?.text).toBe(excerpt);
    expect(model.mock.calls).toHaveLength(before);
    await send(input.topicId, "一起看看这条意见。");
    await answer(input.topicId, opinion);
    expect(JSON.stringify(model.mock.calls.at(-1)![0].messages)).toContain(review.text.split("\n")[0]!);
    const stale = await svc.preview(owner, pick);
    await svc.withdraw(owner, share.id);
    await expect(svc.publish(owner, stale.id)).rejects.toThrow();
  });

  it("rejects forged selections, revoked sources and stale recipients", async () => {
    const { hub, svc, group, input, view, evolver } = await setup();
    await expect(svc.preview(owner, { ...input, excerpt: "新要求" })).rejects.toThrow();
    await expect(svc.preview(owner, { ...input, targetTopicId: "root" })).rejects.toThrow();
    const first = await svc.preview(owner, input);
    await hub.collaboration.saveTopic({ id: group.id, revision: group.collaboration!.revision, members: ["kulo"] });
    await expect(svc.publish(owner, first.id)).rejects.toThrow();
    expect((await view(group.id)).messages).toHaveLength(0);
    const next = await hub.collaboration.saveTopic({ title: "新的", members: pair });
    await svc.publish(owner, (await svc.preview(owner, { ...input, targetTopicId: next.id })).id);
    const second = await svc.preview(owner, { ...input, targetTopicId: next.id });
    await hub.harness.commit(async tx => {
      const cid = (await tx.doc(KuloStateDoc)).topics![evolver.topicId]!.conversationId;
      const mem = await tx.doc(BuiltinMemoryDoc);
      mem.historyFloors ??= {};
      mem.historyFloors[String(cid)] = input.messageId;
    }, BG);
    await expect(svc.publish(owner, second.id)).rejects.toThrow();
    const links = await svc.list(owner, next.id);
    expect(links).toMatchObject([{ status: "unavailable" }]);
    expect(links[0]).not.toHaveProperty("sourceTopicId");
    expect((await view(next.id)).messages).toHaveLength(1);
  });

  it("creates and publishes once through the desktop owner route, keeping previous versions unchanged", async () => {
    const { startHttpServer, input, view, model } = await setup();
    const { api } = await startHttpServer();
    const base = "/api/collaboration/discussions";
    const payload = { ...input, targetTopicId: undefined, newTitle: "提案讨论" };
    expect((await api.post(base + "/preview", payload, { token: null })).status).toBe(401);
    expect((await api.post(base + "/preview", payload, { headers: { "x-forwarded-for": "127.0.0.1" } })).status).toBe(403);
    expect((await api.post(base + "/preview", { ...payload, owner: "other" })).status).toBe(400);
    const review = await api.post<ProposalPreview>(base + "/preview", payload);
    expect(review.data).toMatchObject({ destination: "提案讨论", version: 1, members: ["Kulo", "Evolver"] });
    const accept = () => api.post<ProposalReceipt>(base + "/publish", { id: review.data.id });
    const sent = await accept();
    expect(sent.data).toMatchObject({ version: 1, created: true });
    expect((await accept()).data).toEqual(sent.data);
    const topicId = sent.data.topicId;
    const second = await api.post<ProposalPreview>(base + "/preview", { ...input, targetTopicId: topicId, excerpt: "收件与交付" });
    expect(second.data.version).toBe(2);
    expect((await api.post(base + "/publish", { id: second.data.id })).status).toBe(200);
    const links = await api.get(base + "?topicId=" + topicId);
    expect(links.headers.get("cache-control")).toContain("no-store");
    expect(links.data).toMatchObject([{ status: "active", version: 2 }, { status: "superseded", version: 1 }]);
    expect((await view(topicId)).messages.map(m => m.text)).toEqual([review.data.text, second.data.text]);
    expect(model).toHaveBeenCalledTimes(1);
  });

  it("keeps prior versions immutable after concurrent previews, membership changes and same-name substitution", async () => {
    const { hub, svc, input, group, view, evolver } = await setup();
    const candidateA = await svc.preview(owner, input);
    const candidateB = await svc.preview(owner, { ...input, excerpt: "收件与交付" });
    await svc.publish(owner, candidateB.id);
    await expect(svc.publish(owner, candidateA.id)).rejects.toMatchObject({ status: 409 });
    const original = (await view(group.id)).messages[0]!;
    expect(original.text).toBe(candidateB.text);
    await hub.collaboration.saveAgent({ id: evolver.id, name: "研究员", revision: evolver.revision });
    const extra = await hub.collaboration.saveAgent({ name: evolver.name, instructions: "", memory: "" });
    const widened = await hub.collaboration.saveTopic({ id: group.id, revision: group.collaboration!.revision, members: [...pair, extra.id] });
    expect(await svc.list(owner, group.id)).toMatchObject([{ status: "unavailable" }]);
    await expect(svc.preview(owner, input)).rejects.toThrow();
    await hub.collaboration.saveTopic({ id: group.id, revision: widened.collaboration!.revision, members: ["kulo", extra.id] });
    await expect(svc.preview(owner, input)).rejects.toThrow();
  });

  it("does not create an empty topic on a stale new-topic preview or silently widen its audience", async () => {
    const { hub, svc, input, evolver } = await setup();
    const topics = async () => Object.keys((await hub.harness.snapshot(KuloStateDoc, BG))!.topics!);
    const before = await topics();
    const expired = await svc.preview(owner, { ...input, targetTopicId: undefined, newTitle: "过期草稿" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(expired.expiresAt + 1);
    try {
      await expect(svc.publish(owner, expired.id)).rejects.toMatchObject({ status: 409 });
    } finally {
      clock.mockRestore();
    }
    const review = await svc.preview(owner, { ...input, targetTopicId: undefined, newTitle: "提案讨论" });
    expect(await topics()).toEqual(before);
    await hub.collaboration.saveAgent({ id: evolver.id, name: evolver.name, revision: evolver.revision, enabled: false });
    await expect(svc.publish(owner, review.id)).rejects.toThrow();
    expect(await topics()).toEqual(before);
  });
});
