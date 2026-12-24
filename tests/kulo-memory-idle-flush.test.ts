import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { UserEntry } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import { MEMORY_FLUSH_TASK_NAME } from "../packages/hub/src/memory-flush.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { configureFauxBackground, createHubFixture } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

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
  const outcome = await waitFor(() => harness.commit(async tx => {
    const page = await tx.scanTasks({ kind: MEMORY_FLUSH_TASK_NAME, conversationId: root.id, order: "descending" }, 1);
    const state = page.items[0]?.state;
    return state?.status === "terminal" ? state.outcome.status : undefined;
  }, BG), 5_000);
  expect(outcome).toBe("completed");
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
