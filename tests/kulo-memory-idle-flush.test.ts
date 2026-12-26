import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, UserEntry, defineEntry, type ConversationId, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import { MEMORY_FLUSH_TASK_NAME, verifyFlushExtraction } from "../packages/hub/src/memory-flush.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { configureFauxBackground, createHubFixture } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

async function expectFlushCompleted(harness: Harness, conversationId: ConversationId) {
  const outcome = await waitFor(() => harness.commit(async tx => {
    const page = await tx.scanTasks({ kind: MEMORY_FLUSH_TASK_NAME, conversationId, order: "descending" }, 1);
    const state = page.items[0]?.state;
    return state?.status === "terminal" ? state.outcome.status : undefined;
  }, BG), 5_000);
  expect(outcome).toBe("completed");
}

it.each([false, true])("persists idle extraction and clears any retry deadline (retry=%s)", async retry => {
  const { hub } = await createHubFixture({ enableLocalEnv: false, orchestrator: () => "ok" });
  await configureFauxBackground(hub);
  const { harness, rootConversation: root } = hub;
  const { builtinMemory: memory, memoryFlushExt } = hub.memoryRuntime;
  const summary = "I keep my ceramic tools in the blue shed.";
  const cid = Number(root.id);
  const head = await root.commit(async tx => {
    if (retry) {
      const wm = await tx.doc(KuloWorkingMemoryDoc);
      wm.cursors[cid] = { lastFlushedEntryId: 0, consecutiveFlushFailures: 1, nextFlushEligibleAt: Date.now() - 1000 };
    }
    const entry = await tx.appendEntry(UserEntry, root.id, { model: [{ role: "user", content: summary, timestamp: Date.now() }] });
    return Number(entry.id);
  }, BG);
  const extract = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockResolvedValue(JSON.stringify({
    items: [{ scope: "global", anchorEntryId: head, category: "fact", summary }],
  }));
  const { clearTargetEpoch, engineEpoch } = memory.getCurrentEpochs();
  const scheduled = await memoryFlushExt.scheduleForIdle({
    conversationId: cid, headEntryId: head, clearEpoch: clearTargetEpoch, engineEpoch,
  }, BG);
  expect(scheduled).toBe(true);
  await expectFlushCompleted(harness, root.id);
  expect(extract).toHaveBeenCalledTimes(1);
  const wm = await harness.snapshot(KuloWorkingMemoryDoc, BG);
  expect(wm?.cursors[cid]).toStrictEqual({ lastFlushedEntryId: 0, consecutiveFlushFailures: 0 });
  expect(wm?.buckets.global).toMatchObject([{ summary }]);
  const doc = await harness.snapshot(BuiltinMemoryDoc, BG);
  expect(doc?.floorCursors[cid]?.cutoffEntryId).toBe(head);
  expect(Object.keys(doc?.pendingDeliveries ?? {})).toEqual([]);
  const hits = await memory.recallForTool({
    caller: { role: "router", conversationId: String(cid) }, bank: "private", query: "ceramic tools",
  }, BG);
  expect(hits).toMatchObject([{ content: summary }]);
});

function extract(text: string, summary: string, category = "decision", partial = false) {
  return verifyFlushExtraction({
    rawJson: JSON.stringify({ items: [{ category, summary, scope: "global", anchorEntryId: 1, supersedesId: "old", status: "resolved" }] }),
    batch: [{ entryId: 1, role: "user", text, timestamp: 1000, charOffset: 0, isPartial: partial }],
    topicId: "root", conversationId: 1, redact: t => t, validSupersedesIds: new Set(["old"]),
  });
}

it.each([
  ["要不要把主脑改成低推理？", "用户决定把主脑改成低推理"],
  ["以后要不要把主脑改成低推理", "用户决定把主脑改成低推理"],
  ["假设我决定把主脑改成低推理", "用户决定把主脑改成低推理"],
  ["我决定把主脑改成低推理吗", "用户决定把主脑改成低推理"],
  ["就用低推理，行不行", "就用低推理，行不行"],
  ["我决定把主脑改成低推理，还在讨论", "用户决定把主脑改成低推理"],
  ["我还没决定要不要调整主脑", "用户已确认主脑改成低推理"],
  ["我决定不把主脑改成低推理", "用户决定把主脑改成低推理"],
  ["我决定把主脑改成高推理", "用户决定把主脑改成低推理"],
  ["I decided to use low reasoning if the trial succeeds", "I decided to use low reasoning if the trial succeeds"],
  ["Should we release on Friday", "Release Fri 18:00"],
  ["Fri 18:00", "Release Fri 18:00"],
])("keeps unconfirmed user inferences local and unable to supersede (%s)", (text, summary) => {
  const records = extract(text, summary);
  expect(records).toMatchObject([{ bucketId: "topic:root", category: "fact", evidenceLevel: "assistant_proposal", status: "active" }]);
  expect(records[0]).not.toHaveProperty("supersedesId");
});

it("requires an explicit, complete source and matching content for decision evidence", () => {
  const text = "我决定把主脑改成低推理。";
  expect(extract(text, "用户决定把主脑改成低推理")).toMatchObject([
    { bucketId: "global", category: "decision", evidenceLevel: "user_decision", status: "resolved", supersedesId: "old" },
  ]);
  expect(extract(text, text, "decision", true)).toMatchObject([{ evidenceLevel: "assistant_proposal" }]);
  expect(extract("I commit to delivering the report on Friday.", "I commit to delivering the report on Friday.", "commitment"))
    .toMatchObject([{ category: "commitment", evidenceLevel: "user_decision" }]);
  expect(extract("我有一台相机。", "我有一台相机。", "fact"))
    .toMatchObject([{ category: "fact", evidenceLevel: "external_reference", provenance: { sourceRole: "user" } }]);
  expect(extract("要不要改成低推理", "用户已改成低推理", "fact"))
    .toMatchObject([{ category: "fact", evidenceLevel: "assistant_proposal", bucketId: "topic:root" }]);
  expect(extract(text, "用户偏好低推理", "fact")).toMatchObject([{ evidenceLevel: "assistant_proposal" }]);
});

it.each(["idle", "archive", "compaction"] as const)("admits the same evidence to Working Memory and the outbox on %s", async trigger => {
  const { hub } = await createHubFixture({ enableLocalEnv: false, orchestrator: () => "ok" });
  await configureFauxBackground(hub);
  const { harness, rootConversation: root } = hub;
  const { builtinMemory: memory, memoryFlushExt } = hub.memoryRuntime;
  const cid = Number(root.id);
  const decision = "我决定把主脑改成高推理。", proposal = "建议使用自动路由";
  const priorText = "我决定保留自动路由";
  const prior = verifyFlushExtraction({
    rawJson: JSON.stringify({ items: [{ category: "decision", summary: priorText, scope: "global", anchorEntryId: 1 }] }),
    batch: [{ entryId: 1, role: "user", text: priorText, timestamp: 1000, charOffset: 0, isPartial: false }],
    topicId: "root", conversationId: cid, redact: t => t,
  })[0]!;
  const items = await root.commit(async tx => {
    (await tx.doc(KuloWorkingMemoryDoc)).buckets.global = [prior];
    const user = async (content: string) => Number((await tx.appendEntry(UserEntry, root.id, {
      model: [{ role: "user", content, timestamp: Date.now() }],
    })).id);
    return [
      { category: "decision", anchorEntryId: await user(decision), summary: decision },
      { category: "decision", anchorEntryId: await user("要不要改为低推理？"), summary: "用户决定使用低推理" },
      { category: "fact", anchorEntryId: await user("假设我有三台笔记本"), summary: "用户有三台笔记本" },
      { category: "fact", anchorEntryId: await user("我有三台电脑"), summary: "我有三台电脑", supersedesId: prior.id, status: "resolved" },
      { category: "decision", anchorEntryId: Number((await tx.appendEntry(defineEntry<JsonObject>(AssistantEntry.kind),
        root.id, { data: {}, model: [fauxAssistantMessage(proposal)] })).id), summary: proposal },
    ].map(item => ({ ...item, scope: "global" }));
  }, BG);
  const head = items.at(-1)!.anchorEntryId;
  vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockResolvedValue(JSON.stringify({ items }));
  const deliveries = vi.spyOn(memory, "enqueueFlushDeliveriesInTx");
  const { clearTargetEpoch, engineEpoch } = memory.getCurrentEpochs();
  if (trigger === "idle") expect(await memoryFlushExt.scheduleForIdle({
    conversationId: cid, headEntryId: head, clearEpoch: clearTargetEpoch, engineEpoch,
  }, BG)).toBe(true);
  else if (trigger === "archive") expect(await memoryFlushExt.scheduleForArchive(cid, head, BG)).toBe("scheduled");
  else expect(await memoryFlushExt.scheduleForCompaction(root.id, head + 1, head + 1, BG)).toBe(true);
  await expectFlushCompleted(harness, root.id);
  expect(deliveries).toHaveBeenCalledTimes(1);
  const wm = await harness.snapshot(KuloWorkingMemoryDoc, BG);
  const accepted = deliveries.mock.calls[0]![1].records;
  expect(accepted.map(r => r.summary)).toEqual(trigger === "idle" ? [decision] : [decision, proposal]);
  expect(Object.values(wm!.buckets).flat().filter(r => r.id !== prior.id).map(r => r.id).sort()).toEqual(accepted.map(r => r.id).sort());
  expect(wm!.buckets.global).toMatchObject([
    { id: prior.id, status: "active" }, { category: "decision", evidenceLevel: "user_decision", summary: decision },
  ]);
});
