import { BACKGROUND_CONTEXT as bg } from "@earendil-works/chord/context";
import { UserEntry } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import { MEMORY_FLUSH_TASK_NAME } from "../packages/hub/src/memory-flush.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { configureFauxBackground, createHubFixture } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

it("resumes an archive at the original cursor after background off, lost auth and a timeout", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { hub } = await createHubFixture({ enableLocalEnv: false, respond: () => '{"items":[]}' });
    const { harness, rootConversation, memoryRuntime, _rt: { models } } = hub;
    const cid = rootConversation.id, key = String(cid);
    const send = vi.spyOn(models, "streamSimple");
    const target = await rootConversation.commit(async (tx) => {
      (await tx.doc(BuiltinMemoryDoc)).enabled = true;
      return Number((await tx.appendEntry(UserEntry, cid, {
        model: [{ role: "user", content: "Remember my preference for concise replies.", timestamp: Date.now() }],
      })).id);
    }, bg);
    const waitForTask = async (status: "sleeping" | "terminal") => {
      for (let i = 0; i < 300; ++i) {
        const page = await harness.commit((tx) => tx.scanTasks({ conversationId: cid, kind: MEMORY_FLUSH_TASK_NAME }, 2), bg);
        const state = page.items[0]?.state;
        if (state?.status === status && (state.status !== "sleeping" || state.until > Date.now())) return state;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw Error(`Expected the archive task to be ${status}`);
    };
    const cursor = async () => (await harness.snapshot(KuloWorkingMemoryDoc, bg))!.cursors[key]!;
    const resume = async () => {
      const state = await waitForTask("sleeping");
      const pending = await cursor();
      expect(pending).toMatchObject({ lastFlushedEntryId: 0, pendingTargetMaxEntryId: target, pendingTrigger: "archive" });
      expect(pending.consecutiveFlushFailures).toBeUndefined();
      if (state.status !== "sleeping") throw Error("archive task did not pause");
      vi.setSystemTime(state.until + 1);
      harness.resume();
    };
    expect(await memoryRuntime.scheduleForArchive(Number(cid), target, bg)).toBe("scheduled");
    await waitForTask("sleeping");
    await configureFauxBackground(hub);
    vi.spyOn(models, "checkAuth").mockResolvedValueOnce(undefined);
    await resume();
    await waitForTask("sleeping");
    expect(send).not.toHaveBeenCalled();
    send.mockImplementationOnce(() => { throw new Error("timeout"); });
    await resume();
    await resume();
    await waitForTask("terminal");
    expect(send).toHaveBeenCalledTimes(2);
    expect((await cursor()).lastFlushedEntryId).toBe(target);
    expect((await cursor()).pendingTargetMaxEntryId).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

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
