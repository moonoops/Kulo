import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { CompactionEntry, MemoryStorage, type JsonObject } from "@earendil-works/pi-durable";
import { attachmentMessagePart } from "@kulo/protocol";
import { expect, it } from "vitest";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { replyImages } from "../packages/hub/src/reply-images.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "../packages/hub/src/ui-cards.js";
import { createHubFixture, sendAndWait } from "./helpers/hub-harness.js";
import { TINY_PNG } from "./helpers/temp-env.js";

it("resolves a published assistant image only for the original audience and project", async () => {
  const { hub } = await createHubFixture({ hubInit: { storage: new MemoryStorage() } });
  const cv = hub.rootConversation, memory = hub.memoryRuntime.builtinMemory;
  const access = { active: memory.isEffectiveActive, shared: memory.isSharedEffectiveActive, redact: (s: string) => s };
  const pic = hub.uploads.saveUpload({ name: "second.png", mimeType: "image/png", bytes: TINY_PNG, ownerId: "local" });
  const show = async (fields: JsonObject = {}, privateHealth = false) => cv.commit(async tx => {
    const ask = { kuloContentVersion: 1 as const, text: "给我看图片", attachments: [], projectScope: null };
    await tx.appendEntry(KuloUserEntry, cv.id, { data: { ...ask, privateHealth } });
    const published = await tx.appendEntry(ContentPublicationEntry, cv.id, {
      data: { parts: [attachmentMessagePart(pic, 1)], fallbackText: pic.name, ...fields } as ContentPublicationData & JsonObject,
    });
    const replyTo = { role: "assistant" as const, messageId: +published.id, text: pic.name };
    return tx.appendEntry(KuloUserEntry, cv.id, { data: { ...ask, text: "第二张", replyTo } });
  }, ctx).then(follow => cv.commit(tx => replyImages(tx, +cv.id, follow, access, hub.uploads), ctx));
  expect(await show()).toEqual([]);
  hub.uploads.bindAttachments([pic], "conversation:" + cv.id, "local");
  expect(await show()).toEqual([pic.id]);
  expect(await show({ privateContext: true })).toEqual([]);
  expect(await show({}, true)).toEqual([]);
  expect(await show({ projectScope: "stale-project" })).toEqual([]);
});

it("recovers a quoted image only for this request after compaction and checks its original grant", async () => {
  let seen: readonly Message[] = [];
  const { hub } = await createHubFixture({
    hubInit: { storage: new MemoryStorage() },
    scripted: { models: [{ id: "vision", input: ["text", "image"] }] },
    respond(req, call) {
      if (JSON.stringify(req.messages[0]).includes("You are a context summarization assistant.")) return "保留两个方案。";
      if (call.role === "orchestrator") seen = req.messages;
      return "收到";
    },
  });
  const cv = hub.rootConversation;
  const images = (list: readonly Message[]) => list.flatMap(m =>
    m.role === "user" && Array.isArray(m.content) ? m.content.filter(i => i.type === "image").map(i => i.data) : []);
  const pic = hub.uploads.saveUpload({ name: "idea.png", mimeType: "image/png", bytes: TINY_PNG, ownerId: "local" });
  const image = TINY_PNG.toString("base64");
  await sendAndWait(hub, "这个有两种颜色", { attachments: [pic] });
  await cv.waitForIdle(ctx);
  const prior = (await hub.getTopicView("root", ctx)).messages.find(m => m.role === "user")!;
  const replyTo = { messageId: prior.id, text: prior.text, role: "user" as const };
  await sendAndWait(hub, "只讨论", { replyTo });
  expect(images(seen)).toEqual([image]);
  await sendAndWait(hub, "保留当前要求。".repeat(500));
  await cv.waitForIdle(ctx);
  const model = (await cv.agent(ctx)).model!;
  await cv.configure({ compaction: { modelOverrides: { [model.provider + "/" + model.modelId]: { keepRecentTokens: 128 } } } }, ctx);
  const done = await hub.harness.waitForTask(await cv.compact(undefined, ctx), ctx);
  if (done.state.outcome.status === "completed" && done.state.outcome.result.submissionId) {
    await (await hub.harness.submission(done.state.outcome.result.submissionId, ctx))!.wait(ctx);
  }
  await cv.waitForIdle(ctx);
  const compacted = await cv.context(ctx);
  expect(compacted.head && CompactionEntry.is(compacted.head)).toBe(true);
  expect(images(compacted.messages)).toEqual([]);
  const ask = async (text: string, messageId = prior.id) => {
    expect((await sendAndWait(hub, text, { replyTo: { ...replyTo, messageId } })).status).toBe("done");
    await cv.waitForIdle(ctx);
    return images(seen);
  };
  expect(await ask("刚才说错了，只看第二个，先别改")).toEqual([image]);
  expect(JSON.stringify(seen)).toContain("刚才说错了，只看第二个，先别改");
  expect(images((await cv.context(ctx)).messages)).toEqual([]);
  expect(await ask("这个呢", -1)).toEqual([]);
  await cv.commit(async tx => {
    const doc = await tx.doc(BuiltinMemoryDoc);
    doc.historyConsent!.grants[+cv.id] = { through: prior.id, floor: prior.id, revision: 1 };
    doc.historyConsent!.revision++;
  }, ctx);
  expect(await ask("这个还能看到吗")).toEqual([]);
});
