import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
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
      expect(pending.consecutiveFlushFailures ?? 0).toBe(send.mock.calls.length);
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

it.each(["assistant_model_request_failed", "assistant_model_output_length"])(
  "bounds %s for a pending archive across timers and resumes at the same cursor after a configuration change", async code => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { hub } = await createHubFixture({ enableLocalEnv: false });
      await configureFauxBackground(hub);
      const { rootConversation, harness, memoryRuntime } = hub;
      const cid = rootConversation.id;
      const target = await rootConversation.commit(async tx => {
        (await tx.doc(BuiltinMemoryDoc)).enabled = true;
        return +(await tx.appendEntry(UserEntry, cid, {
          model: [{ role: "user", content: "I prefer a concise answer every Friday.", timestamp: Date.now() }],
        })).id;
      }, bg);
      const send = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockRejectedValue(Object.assign(Error("private"), { code }));
      const schedule = () => memoryRuntime.scheduleForArchive(+cid, target, bg);
      const cursor = async () => (await harness.snapshot(KuloWorkingMemoryDoc, bg))!.cursors[String(cid)]!;
      const settle = () => waitFor(async () => {
        const rows = await harness.commit(tx => tx.scanTasks({ conversationId: cid, kind: MEMORY_FLUSH_TASK_NAME, order: "descending" }, 1), bg);
        const s = rows.items[0]?.state;
        return s?.status === "terminal" || s?.status === "sleeping" && s.until > Date.now() ? s : undefined;
      }, 4_000);
      await Promise.all([schedule(), schedule()]);
      const cap = code === "assistant_model_output_length" ? 1 : 6;
      for (let i = 0; i < cap; ++i) {
        const state = await settle();
        expect((await cursor()).consecutiveFlushFailures).toBe(i + 1);
        if (i === cap - 1) {
          expect(state).toMatchObject({ status: "terminal", outcome: { status: "failed", error: { message: expect.stringContaining("记忆整理已暂停") } } });
          break;
        }
        if (state.status !== "sleeping") throw Error("expected backoff");
        vi.setSystemTime(state.until + 1);
        harness.resume();
      }
      expect(await cursor()).toMatchObject({ lastFlushedEntryId: 0, pendingTargetMaxEntryId: target });
      vi.setSystemTime(Date.now() + 3_600_000);
      await memoryRuntime.memoryFlushExt.recoverPendingArchiveFlushes(bg);
      harness.resume();
      await settle();
      expect(send).toHaveBeenCalledTimes(cap);
      send.mockResolvedValue('{"items":[]}');
      await harness.commit(async tx => { (await tx.doc(AssistantDoc)).backgroundModel.revision++; }, bg);
      await schedule();
      harness.resume();
      await waitFor(async () => (await cursor()).lastFlushedEntryId === target || undefined);
      expect(send).toHaveBeenCalledTimes(cap + 1);
      expect((await cursor()).consecutiveFlushFailures).toBe(0);
    } finally { vi.useRealTimers(); }
  },
);

it("keeps the exhausted budget across a Hub restart, idle wake and newer archive tail", async () => {
  const first = await createHubFixture({ enableLocalEnv: false });
  await configureFauxBackground(first.hub);
  const { stateDir, identityDir, localEnvRoot } = first, cid = first.hub.rootConversation.id;
  const append = (hub: typeof first.hub) => hub.rootConversation.commit(async tx => {
    (await tx.doc(BuiltinMemoryDoc)).enabled = true;
    return +(await tx.appendEntry(UserEntry, cid, {
      model: [{ role: "user", content: "Please remember my Friday workshop preference.", timestamp: Date.now() }],
    })).id;
  }, bg);
  const head = await append(first.hub);
  const mock = vi.spyOn(first.hub.ambientModel, "completeZeroToolJson").mockRejectedValue(
    Object.assign(new Error("bad input"), { code: "assistant_model_input_length" }));
  await first.hub.memoryRuntime.scheduleForArchive(+cid, head, bg);
  await waitFor(async () => (await first.hub.harness.snapshot(KuloWorkingMemoryDoc, bg))?.cursors[cid]?.flushPaused);
  expect(mock).toHaveBeenCalledOnce();
  await first.close();
  const { hub } = await createHubFixture({ enableLocalEnv: false, config: { stateDir, identityDir, localEnvRoot } });
  const send = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockResolvedValue('{"items":[]}');
  const tail = await append(hub), ext = hub.memoryRuntime.memoryFlushExt;
  const epochs = hub.memoryRuntime.builtinMemory.getCurrentEpochs();
  expect(await ext.scheduleForArchive(+cid, tail, bg)).toBe("skipped");
  expect(await ext.scheduleForIdle({ conversationId: +cid, headEntryId: tail, clearEpoch: epochs.clearTargetEpoch, engineEpoch: epochs.engineEpoch }, bg)).toBe(false);
  expect(await ext.recoverPendingArchiveFlushes(bg)).toBe(0);
  expect((await hub.harness.snapshot(KuloWorkingMemoryDoc, bg))?.cursors[cid]).toMatchObject({
    flushPaused: "input_length", lastFlushedEntryId: 0, pendingTargetMaxEntryId: tail,
  });
  expect(send).not.toHaveBeenCalled();
});
