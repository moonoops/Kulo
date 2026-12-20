import { BACKGROUND_CONTEXT as bg } from "@earendil-works/chord/context";
import { UserEntry } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import { MEMORY_FLUSH_TASK_NAME } from "../packages/hub/src/memory-flush.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

it.each([true, false])("bounds pending archive recovery with built-in memory enabled=%s", async (enabled) => {
  const { hub } = await createHubFixture({ enableLocalEnv: false });
  const { harness, memoryRuntime, rootConversation } = hub;
  const cid = rootConversation.id, key = String(cid);
  const model = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockResolvedValue('{"items":[]}');
  const target = await rootConversation.commit(async (tx) => {
    const entry = await tx.appendEntry(UserEntry, cid, {
      model: [{ role: "user", content: "Already archived.", timestamp: Date.now() }],
    });
    const tail = Number(entry.id);
    const builtin = await tx.doc(BuiltinMemoryDoc);
    builtin.enabled = enabled;
    builtin.floorCursors[key] = { cutoffEntryId: tail };
    (await tx.doc(KuloWorkingMemoryDoc)).cursors[key] = {
      lastFlushedEntryId: 0, pendingTargetMaxEntryId: tail, pendingTrigger: "archive",
    };
    return tail;
  }, bg);
  await memoryRuntime.builtinMemory.getStateView(bg);

  const recover = () => memoryRuntime.memoryFlushExt.recoverPendingArchiveFlushes(bg);
  expect(await recover()).toBe(1);
  const tasks = await waitFor(async () => {
    const page = await harness.commit((tx) => tx.scanTasks({ conversationId: cid, kind: MEMORY_FLUSH_TASK_NAME }, 2), bg);
    // A successor is inserted in the same transaction that completes its predecessor.
    return page.items.some((t) => t.state.status === "terminal") ? page.items : undefined;
  }, 5_000);
  expect(tasks).toHaveLength(1);
  expect(model).not.toHaveBeenCalled();
  const cursor = (await harness.snapshot(KuloWorkingMemoryDoc, bg))!.cursors[key]!;
  if (enabled) {
    expect(cursor.lastFlushedEntryId).toBe(target);
    expect(cursor.pendingTargetMaxEntryId).toBeUndefined();
    expect(cursor.pendingTrigger).toBeUndefined();
    expect(await recover()).toBe(0);
  } else {
    expect(cursor).toMatchObject({ lastFlushedEntryId: 0, pendingTargetMaxEntryId: target, pendingTrigger: "archive" });
  }
});
