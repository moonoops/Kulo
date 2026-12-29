import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as bg } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { UserEntry, type ConversationId } from "@earendil-works/pi-durable";
import { MODEL_TIMEOUTS, defaultQuietHours } from "@kulo/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import { memoryCheckpoint } from "../packages/hub/src/background-observation.js";
import { MEMORY_FLUSH_TASK_NAME } from "../packages/hub/src/memory-flush.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { configureFauxBackground, createHubFixture, type HubFixture } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";

function session({ hub }: HubFixture) {
  const { rootConversation, harness, memoryRuntime } = hub;
  const cid = rootConversation.id, ext = memoryRuntime.memoryFlushExt;
  const append = (text: string) => rootConversation.commit(async tx => {
    (await tx.doc(BuiltinMemoryDoc)).enabled = true;
    return +(await tx.appendEntry(UserEntry, cid, {
      model: [{ role: "user", content: text, timestamp: Date.now() }],
    })).id;
  }, bg);
  const memory = () => harness.snapshot(KuloWorkingMemoryDoc, bg);
  const cursor = async () => (await memory())?.cursors[cid];
  const checkpoint = async () => memoryCheckpoint(await cursor(), { memory: (await harness.snapshot(BuiltinMemoryDoc, bg))!, cid: +cid });
  const archive = (id: number) => ext.scheduleForArchive(+cid, id, bg);
  const compact = (id: number) => ext.scheduleForCompaction(cid, id + 1, id + 2, bg);
  const idle = (id: number) => {
    const { clearTargetEpoch: clearEpoch, engineEpoch } = memoryRuntime.builtinMemory.getCurrentEpochs();
    return ext.scheduleForIdle({ conversationId: +cid, headEntryId: id, clearEpoch, engineEpoch }, bg);
  };
  const recover = () => ext.recoverPendingArchiveFlushes(bg);
  const tasks = () => harness.commit(async tx => (await tx.scanTasks({
    conversationId: cid, kind: MEMORY_FLUSH_TASK_NAME, order: "descending",
  }, 100)).items, bg);
  return { append, cursor, checkpoint, memory, archive, compact, idle, recover, tasks };
}

const notes = async (hub: HubFixture["hub"], topicId = "root") =>
  (await hub.getTopicView(topicId, bg)).messages.filter(m => m.role === "system_note");

it.each(["ok", "output_length", "input_length", "invalid_effort", "attempt_limit", "missing_key"] as const)(
  "reopens only legacy output pauses and preserves the partial-entry checkpoint (%s)", async result => {
    const fx = await createHubFixture({ enableLocalEnv: false });
    const { hub } = fx;
    try {
      await configureFauxBackground(hub);
      const s = session(fx), cid = hub.rootConversation.id;
      const prefix = "Already processed. ", suffix = "Unprocessed continuation.", summary = "The pottery tools are on shelf twelve.";
      const id = await s.append(prefix + suffix), tail = await s.append(summary);
      const legacyPause = result === "ok" ? "output_length" : result === "missing_key" ? "attempt_limit" : result;
      await hub.harness.commit(async tx => {
        const config = (await tx.doc(AssistantDoc)).backgroundModel, mem = await tx.doc(BuiltinMemoryDoc);
        const agents = (await tx.doc(KuloStateDoc)).workspaceAgents, member = agents?.orchestrator;
        const effort = member?.assistant?.thinkingLevel ?? member?.thinkingLevelOverride ?? agents?.kulo?.assistant?.thinkingLevel;
        // Persist the exact pre-upgrade key, independently of the current scheduler.
        const key = [id, prefix.length, config.revision, config.selectionStamp ?? effort, mem.clearTargetEpoch, mem.engineEpoch, 24_000].join(":");
        (await tx.doc(KuloWorkingMemoryDoc)).cursors[cid] = {
          lastFlushedEntryId: id, lastFlushedCharOffset: prefix.length, pendingTargetMaxEntryId: tail, pendingTrigger: "archive",
          flushPaused: legacyPause, ...(result === "missing_key" ? {} : { flushAttemptKey: key }),
          consecutiveFlushFailures: result === "ok" ? 6 : 2,
        };
      }, bg);
      const outbox = vi.spyOn(hub.memoryRuntime.builtinMemory, "enqueueFlushDeliveriesInTx");
      const infer = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
        await q.onWireSend?.();
        if (result !== "ok") throw Object.assign(Error("truncated"), { code: "assistant_model_output_length" });
        return JSON.stringify({ items: [{ anchorEntryId: tail, summary }] });
      });
      const scheduled = await Promise.all([s.recover(), s.recover()]);
      if (legacyPause !== "output_length") {
        expect(scheduled).toEqual([0, 0]);
        expect(await s.cursor()).toMatchObject({ flushPaused: legacyPause, consecutiveFlushFailures: 2 });
        expect(infer).not.toHaveBeenCalled();
        return;
      }
      expect(scheduled.sort()).toEqual([0, 1]);
      await waitFor(async () => (await s.tasks())[0]?.state.status === "terminal");
      expect(await s.recover()).toBe(0);
      expect(infer).toHaveBeenCalledOnce();
      expect(infer.mock.calls[0]![0]).toMatchObject({ maxTokens: 2048, userContent: expect.stringContaining(summary) });
      expect(infer.mock.calls[0]![0].userContent).toContain(suffix);
      expect(infer.mock.calls[0]![0].userContent).not.toContain(prefix);
      const cursor = await s.cursor();
      if (result === "ok") {
        expect(cursor).toMatchObject({ lastFlushedEntryId: tail, consecutiveFlushFailures: 0 });
        expect(cursor?.lastFlushedCharOffset).toBeUndefined();
        expect(cursor?.pendingTargetMaxEntryId).toBeUndefined();
        expect(outbox).toHaveBeenCalledOnce();
        expect(Object.values((await s.memory())!.buckets).flat()).toMatchObject([{ summary, provenance: { entryId: tail } }]);
      } else {
        expect(cursor).toMatchObject({ lastFlushedEntryId: id, lastFlushedCharOffset: prefix.length, pendingTargetMaxEntryId: tail,
          flushPaused: "output_length", consecutiveFlushFailures: 3 });
        expect(outbox).not.toHaveBeenCalled();
        const { stateDir, identityDir, localEnvRoot } = fx;
        await fx.close();
        const restarted = await createHubFixture({ enableLocalEnv: false, config: { stateDir, identityDir, localEnvRoot } });
        try {
          const resumed = session(restarted);
          expect(await Promise.all([resumed.recover(), resumed.idle(tail), resumed.archive(tail)])).toEqual([0, false, "skipped"]);
          expect(await resumed.tasks()).toHaveLength(1);
          expect(await resumed.cursor()).toMatchObject({ flushPaused: "output_length", consecutiveFlushFailures: 3 });
        } finally { await restarted.close(); }
      }
    } finally { await fx.close(); }
  },
);

it.each(["input_length", "output_length", "too_many_items"] as const)(
  "splits a failed segment at a balanced entry boundary and commits each half once (%s)", async reason => {
    const fx = await createHubFixture({ enableLocalEnv: false });
    const { hub } = fx;
    try {
      await configureFauxBackground(hub);
      const s = session(fx), ids: number[] = [];
      for (const name of ["Studio", "Workshop", "Gallery", "Kitchen"]) {
        ids.push(await s.append(name + " cabinet has a brass handle." + (ids.length ? "" : " Large drawer.".repeat(32))));
      }
      const batches: number[][] = [];
      const outbox = vi.spyOn(hub.memoryRuntime.builtinMemory, "enqueueFlushDeliveriesInTx");
      vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
        await q.onWireSend?.();
        const segment = Array.from(q.userContent.matchAll(/\[entry#(\d+) /g), m => +m[1]!);
        batches.push(segment);
        if (batches.length === 1) {
          if (reason === "too_many_items") return JSON.stringify({ items: Array(257).fill({ anchorEntryId: ids[0], summary: "One cabinet." }) });
          throw Object.assign(Error("limit"), { code: "assistant_model_" + reason });
        }
        return JSON.stringify({ items: segment.map(anchorEntryId => ({ anchorEntryId, summary: "Cabinet number " + anchorEntryId })) });
      });
      await s.compact(ids.at(-1)!);
      await waitFor(async () => (await s.tasks())[0]?.state.status === "terminal");
      expect(batches).toEqual([ids, ids.slice(0, 1), ids.slice(1)]);
      expect(outbox.mock.calls.flatMap(([, p]) => p.records.map(r => r.provenance.entryId))).toEqual(ids);
      expect(await s.cursor()).toMatchObject({ lastFlushedEntryId: ids.at(-1), consecutiveFlushFailures: 0 });
      expect(await notes(hub)).toHaveLength(0);
    } finally { await fx.close(); }
  },
);

it("keeps both split boundaries through a restart, then drains an extended archive once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const first = await createHubFixture({ enableLocalEnv: false });
  const { stateDir, localEnvRoot, identityDir } = first;
  const ids: number[] = [];
  try {
    await configureFauxBackground(first.hub);
    const s = session(first);
    for (const n of [1, 2, 3, 4]) ids.push(await s.append("The cabinet has shelf number " + n + "."));
    const infer = vi.spyOn(first.hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
      await q.onWireSend?.();
      throw Object.assign(Error("limit"), { code: "assistant_model_output_length" });
    });
    await s.archive(ids[3]!);
    await waitFor(async () => (await s.tasks())[0]?.state.status === "sleeping");
    expect(await s.cursor()).toMatchObject({ lastFlushedEntryId: 0, consecutiveFlushFailures: 1 });
    ids.push(await s.append("A fifth shelf is in the kitchen."));
    expect(await s.archive(ids[4]!)).toBe("merged_pending");
    expect(infer).toHaveBeenCalledOnce();
  } finally { await first.close(); }

  const second = await createHubFixture({ enableLocalEnv: false, config: { stateDir, localEnvRoot, identityDir } });
  try {
    const s = session(second), batches: number[][] = [];
    vi.spyOn(second.hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
      await q.onWireSend?.();
      batches.push(Array.from(q.userContent.matchAll(/\[entry#(\d+) /g), m => +m[1]!));
      return '{"items":[]}';
    });
    for (const end of [ids[1], ids[3], ids[4]]) {
      const state = await waitFor(async () => {
        const current = (await s.tasks())[0]?.state;
        return current?.status === "sleeping" && current.until > Date.now() ? current : undefined;
      });
      vi.setSystemTime(state.until + 1);
      second.hub.harness.resume();
      await waitFor(async () => (await s.cursor())?.lastFlushedEntryId === end);
    }
    await waitFor(async () => (await s.tasks())[0]?.state.status === "terminal");
    expect(batches).toEqual([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4)]);
    expect((await s.cursor())?.pendingTargetMaxEntryId).toBeUndefined();
    expect(await s.recover()).toBe(0);
  } finally { await second.close(); }
});

it("bounds splitting and distinguishes a complete, oversized item array from truncated generation", async () => {
  const fx = await createHubFixture({ enableLocalEnv: false });
  const { hub } = fx;
  try {
    await configureFauxBackground(hub);
    const s = session(fx);
    const id = await s.append("I moved my green studio cabinet to the kitchen.");
    await s.append("The blue cabinet belongs in the workshop.");
    const tail = await s.append("I keep tools in the top drawer.");
    const infer = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
      await q.onWireSend?.();
      return JSON.stringify({ items: Array(257).fill({ anchorEntryId: id, summary: "One cabinet." }) });
    });
    await s.archive(tail);
    await waitFor(async () => (await s.tasks())[0]?.state.status === "terminal");
    expect(await s.cursor()).toMatchObject({ lastFlushedEntryId: 0, pendingTargetMaxEntryId: tail,
      consecutiveFlushFailures: 2, flushPaused: "too_many_items" });
    expect(await s.checkpoint()).toMatchObject({ paused: "too_many_items", failures: 2 });
    expect(await s.recover()).toBe(0);
    expect(await s.idle(tail)).toBe(false);
    expect(infer).toHaveBeenCalledTimes(2);
    expect(await notes(hub)).toMatchObject([{ text: expect.stringContaining("条目") }]);
  } finally { await fx.close(); }
});

it.each(["archive", "idle", "compact"] as const)(
  "preserves the newest archive target when a simultaneous %s wake owns the first task", async trigger => {
    const fx = await createHubFixture({ enableLocalEnv: false });
    const gate = createGate();
    try {
      await configureFauxBackground(fx.hub);
      const s = session(fx);
      const head = await s.append("I keep pottery tools in the studio.");
      const tail = await s.append("The new studio is next to the library.");
      const infer = vi.spyOn(fx.hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
        await q.onWireSend?.();
        await gate.promise;
        return '{"items":[]}';
      });
      const [, second] = await Promise.all([s[trigger](head), s.archive(tail)]);
      expect(second).toBe("merged_pending");
      expect(await s.cursor()).toMatchObject({ pendingTargetMaxEntryId: tail, pendingTrigger: "archive" });
      await waitFor(() => infer.mock.calls.length === 1);
      gate.resolve();
      await waitFor(async () => (await s.cursor())?.lastFlushedEntryId === tail);
      expect((await s.cursor())?.pendingTargetMaxEntryId).toBeUndefined();
      expect(infer.mock.calls.filter(([q]) => q.userContent.includes("next to the library"))).toHaveLength(1);
    } finally { gate.resolve(); await fx.close(); }
  },
);

it("keeps an extended compaction target while a deterministic failure is paused", async () => {
  const fx = await createHubFixture({ enableLocalEnv: false });
  try {
    await configureFauxBackground(fx.hub);
    const s = session(fx);
    const head = await s.append("I keep the tools in the blue storage room.");
    const fail = vi.spyOn(fx.hub.ambientModel, "completeZeroToolJson").mockRejectedValue(
      Object.assign(Error("length"), { code: "assistant_model_output_length" }));
    expect(await s.compact(head)).toBe(true);
    await waitFor(async () => (await s.tasks())[0]?.state.status === "terminal");
    expect(await s.cursor()).toMatchObject({ flushPaused: "output_length", consecutiveFlushFailures: 1 });
    const tail = await s.append("I moved all the tools to the green storage room.");
    expect(await s.compact(tail)).toBe(false);
    expect(await s.cursor()).toMatchObject({
      lastFlushedEntryId: 0, pendingTrigger: "compaction", pendingTargetMaxEntryId: tail,
      pendingObservedCompactionHeadId: tail + 2, consecutiveFlushFailures: 1,
    });
    expect(fail).toHaveBeenCalledOnce();
  } finally { await fx.close(); }
});

it("reserves the first idle attempt durably before the provider can respond", async () => {
  const fx = await createHubFixture({ enableLocalEnv: false });
  const gate = createGate(), sent = createGate();
  try {
    await configureFauxBackground(fx.hub);
    const s = session(fx);
    const head = await s.append("I use the green drawer for the tile cutter.");
    vi.spyOn(fx.hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
      await q.onWireSend?.();
      sent.resolve();
      await gate.promise;
      throw Object.assign(Error("length"), { code: "assistant_model_output_length" });
    });
    expect(await s.idle(head)).toBe(true);
    await sent.promise;
    expect(await s.cursor()).toMatchObject({ consecutiveFlushFailures: 1, flushAttemptKey: expect.any(String) });
    expect(await s.checkpoint()).toEqual({ scope: "latest_checkpoint", reservedAttempts: 1 });
    gate.resolve();
    await waitFor(async () => (await s.tasks())[0]?.state.status === "terminal");
    expect(await s.cursor()).toMatchObject({ consecutiveFlushFailures: 1, flushPaused: "output_length" });
  } finally { gate.resolve(); await fx.close(); }
});

it("replays 46 minute wakes across a restart without buying another attempt, then commits the corrected archive once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const first = await createHubFixture({ enableLocalEnv: false });
  const { stateDir, localEnvRoot, identityDir } = first;
  const summary = "I keep my lavender garden tools in the studio cabinet.";
  const cycle = async (s: ReturnType<typeof session>, end: number, ticks: number) => {
    for (let i = 0; i < ticks; i++) {
      vi.setSystemTime(Date.now() + 60_000);
      expect(await Promise.all([s.idle(end), s.compact(end), s.archive(end), s.recover()]))
        .toEqual([false, false, "skipped", 0]);
    }
  };
  let id: number, noticeId: number;
  try {
    await configureFauxBackground(first.hub);
    const s = session(first);
    id = await s.append(summary);
    const fail = vi.spyOn(first.hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
      await q.onWireSend?.();
      q.onDiagnostic?.({ result: "output_length", budgetTokens: 4096, effort: "xhigh" });
      throw Object.assign(Error("truncated"), { code: "assistant_model_output_length" });
    });
    await s.compact(id);
    await waitFor(async () => (await s.cursor())?.flushPaused === "output_length");
    await cycle(s, id, 23);
    expect(fail).toHaveBeenCalledOnce();
    const initial = await notes(first.hub);
    expect(initial).toMatchObject([{ text: expect.stringContaining("潜意识模型") }]);
    expect(initial[0]!.text).toContain("输出");
    noticeId = initial[0]!.id;
  } finally { await first.close(); }

  const second = await createHubFixture({ enableLocalEnv: false, config: { stateDir, localEnvRoot, identityDir } });
  try {
    const { hub } = second;
    const s = session(second), tail = await s.append("The cabinet is beside my new clay table.");
    const outbox = vi.spyOn(hub.memoryRuntime.builtinMemory, "enqueueFlushDeliveriesInTx");
    const infer = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
      await q.onWireSend?.();
      q.onDiagnostic?.({ result: "ok", effort: "minimal" });
      return JSON.stringify({ items: [{ category: "fact", scope: "global", anchorEntryId: id, summary }] });
    });
    await cycle(s, tail, 23);
    expect(await s.cursor()).toMatchObject({ lastFlushedEntryId: 0, pendingTargetMaxEntryId: tail,
      flushPaused: "output_length", consecutiveFlushFailures: 1 });
    expect(await s.checkpoint()).toMatchObject({ failures: 1, paused: "output_length",
      recent: [{ outcome: "not_committed", inference: { result: "output_length", budgetTokens: 4096 } }] });
    expect(await s.tasks()).toMatchObject([{ state: { status: "terminal", outcome: { status: "failed" } } }]);
    expect(infer).not.toHaveBeenCalled();
    expect(outbox).not.toHaveBeenCalled();
    await hub.ambientModel.configure({ mode: "off" });
    expect(await s.recover()).toBe(0);
    expect(infer).not.toHaveBeenCalled();
    await configureFauxBackground(hub);
    await Promise.all([s.recover(), s.recover(), s.archive(tail)]);
    hub.harness.resume();
    await waitFor(async () => (await s.cursor())?.lastFlushedEntryId === tail);
    expect(await s.recover()).toBe(0);
    expect(infer).toHaveBeenCalledOnce();
    expect(infer.mock.calls[0]![0].userContent).toContain(summary);
    expect(infer.mock.calls[0]![0].userContent).toContain("new clay table");
    expect(infer.mock.calls[0]![0].userContent).not.toContain("记忆整理已暂停");
    expect(await notes(hub)).toMatchObject([{ id: noticeId }]);
    expect(outbox).toHaveBeenCalledOnce();
    expect((await s.memory())?.buckets.global).toMatchObject([{ summary }]);
    expect(await s.cursor()).toMatchObject({ consecutiveFlushFailures: 0 });
    expect((await s.cursor())?.flushPaused).toBeUndefined();
    expect((await s.cursor())?.pendingTargetMaxEntryId).toBeUndefined();
    expect((await s.checkpoint())?.recent).toEqual([
      { outcome: "not_committed", inference: { result: "output_length", budgetTokens: 4096, effort: "xhigh" } },
      { outcome: "committed", inserted: 1, inference: { result: "ok", effort: "minimal" } },
    ]);
  } finally { await second.close(); }
});

it("projects a single silent notice after archiving, without disclosing or changing the old conversation", async () => {
  const fx = await createHubFixture({ enableLocalEnv: false });
  const { hub } = fx;
  const gate = createGate();
  try {
    await configureFauxBackground(hub);
    const s = session(fx);
    const secret = "My gallery catalogue is filed at the workshop.";
    await s.append(secret);
    const previous = +hub.rootConversation.id;
    const alerts = vi.fn();
    const delivery = vi.spyOn(hub._rt.quietDelivery, "session");
    const changed = vi.fn();
    hub.subscribe({ onNotification: alerts, onUrgentPush: alerts, onRootView: changed });
    const d = new Date(), minute = d.getUTCHours() * 60 + d.getUTCMinutes();
    const clock = (m: number) => new Date((m + 1440) % 1440 * 60_000).toISOString().slice(11, 16);
    await hub.assistantWatchRules.setQuietHours({
      ...defaultQuietHours("UTC"), mode: "strict", start: clock(minute - 30), end: clock(minute + 30),
    });
    expect(await hub._rt.quietDelivery.canAlert()).toBe(false);
    vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
      await q.onWireSend?.();
      await gate.promise;
      throw Object.assign(Error("Private provider details"), { code: "assistant_model_input_length" });
    });
    const archived = await hub.archiveMainConversation({ expectedConversationId: previous }, bg);
    if (!archived.archived) throw Error("Expected the old root to be archived");
    const before = await hub.getTopicView(archived.archivedTopic.id, bg);
    expect(await notes(hub)).toHaveLength(0);
    changed.mockClear();
    gate.resolve();
    await waitFor(async () => (await s.tasks())[0]?.state.status === "terminal");
    const current = await hub.getTopicView("root", bg);
    expect(current.messages).toMatchObject([{ role: "system_note", text: expect.stringContaining("潜意识模型") }]);
    const display = current.messages[0]!;
    expect(display.text).toContain("输入");
    expect(display.text).toContain("归档");
    expect(display.meta).toBeUndefined();
    expect(JSON.stringify(current.messages)).not.toContain(secret);
    expect(JSON.stringify(current.messages)).not.toContain("Private provider details");
    expect(current.live.runFailure).toBeUndefined();
    await waitFor(() => changed.mock.calls.some(([items]) => items.some((m: { id: number }) => m.id === display.id)));
    expect((await hub.getTopicView(archived.archivedTopic.id, bg)).messages).toEqual(before.messages);
    expect(JSON.stringify((await hub.rootConversation.context(bg)).messages)).not.toContain("记忆整理已暂停");
    await hub._rt.quietDelivery.flush();
    expect(alerts).not.toHaveBeenCalled();
    expect(delivery).not.toHaveBeenCalled();
    expect((await hub.archiveMainConversation({ expectedConversationId: +hub.rootConversation.id })).archived).toBe(false);
  } finally { gate.resolve(); await fx.close(); }
});

it("keeps a model configuration notice inside the original topic, in the selected language", async () => {
  const fx = await createHubFixture({ enableLocalEnv: false });
  const { hub } = fx;
  try {
    await configureFauxBackground(hub);
    const topic = await hub.createTopic("Workshop inventory");
    const cid = topic.conversationId as ConversationId;
    const id = await hub.harness.commit(async tx => {
      (await tx.doc(KuloSettingsDoc)).presentation.language = "en";
      (await tx.doc(BuiltinMemoryDoc)).enabled = true;
      return +(await tx.appendEntry(UserEntry, cid, {
        model: [{ role: "user", content: "The catalogue is on the top shelf.", timestamp: Date.now() }],
      })).id;
    }, bg);
    vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockRejectedValue(
      Object.assign(Error("Provider diagnostics"), { code: "assistant_model_thinking_configuration" }));
    await hub.memoryRuntime.memoryFlushExt.scheduleForCompaction(cid, id + 1, id + 2, bg);
    await waitFor(async () => (await notes(hub, topic.id)).length > 0);
    expect(await notes(hub, topic.id)).toMatchObject([{ text: expect.stringContaining("thinking effort") }]);
    expect(await notes(hub)).toHaveLength(0);
  } finally { await fx.close(); }
});

it.each(["background", "memory"] as const)(
  "does not turn a late length failure into a pause notice after disabling %s", async target => {
    const fx = await createHubFixture({ enableLocalEnv: false });
    const { hub } = fx;
    const gate = createGate(), sent = createGate();
    try {
      await configureFauxBackground(hub);
      const s = session(fx), id = await s.append("My pottery class starts next Friday.");
      vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
        await q.onWireSend?.();
        sent.resolve();
        await gate.promise;
        throw Object.assign(Error("Too late"), { code: "assistant_model_output_length" });
      });
      await s.archive(id);
      await sent.promise;
      const memory = hub.memoryRuntime.builtinMemory;
      if (target === "background") await hub.ambientModel.configure({ mode: "off" });
      else await memory.setEnabled(false, (await memory.getStateView()).revision);
      gate.resolve();
      await waitFor(async () => (await s.tasks())[0]?.state.status === (target === "background" ? "sleeping" : "terminal"));
      expect((await s.cursor())?.flushPaused).toBeUndefined();
      expect(await notes(hub)).toHaveLength(0);
    } finally { gate.resolve(); await fx.close(); }
  },
);

it("shows nothing during transient backoff and one recovery hint only when the retry budget runs out", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const fx = await createHubFixture({ enableLocalEnv: false });
  const { hub } = fx;
  try {
    await configureFauxBackground(hub);
    const s = session(fx), id = await s.append("I put a new shelf in my studio.");
    const fail = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
      await q.onWireSend?.();
      throw Object.assign(Error("Temporary connection failure"), { code: "assistant_model_request_failed" });
    });
    await s.archive(id);
    for (let count = 1; count < 6; ++count) {
      await vi.waitFor(async () => expect((await s.tasks())[0]?.state.status).toBe("sleeping"));
      expect(fail).toHaveBeenCalledTimes(count);
      expect(await notes(hub)).toHaveLength(0);
      const deadline = (await s.cursor())!.nextFlushEligibleAt!;
      await vi.advanceTimersByTimeAsync(deadline - Date.now() + 1);
      hub.harness.resume();
    }
    await vi.waitFor(async () => expect((await s.tasks())[0]?.state.status).toBe("terminal"));
    expect(await s.cursor()).toMatchObject({ consecutiveFlushFailures: 6, flushPaused: "attempt_limit" });
    await Promise.all([s.recover(), s.archive(id), s.idle(id)]);
    expect(fail).toHaveBeenCalledTimes(6);
    expect(await notes(hub)).toMatchObject([{ text: expect.stringContaining("重新启用") }]);
  } finally {
    vi.useRealTimers();
    await fx.close();
  }
}, 10_000);

it("rejects empty and partially invalid batches atomically, then persists all 35 corrected records", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const fx = await createHubFixture({ enableLocalEnv: false });
  const { hub } = fx;
  try {
    await configureFauxBackground(hub);
    const s = session(fx);
    const summaries = Array.from({ length: 35 }, (_, i) =>
      `Workshop shelf ${i + 1} holds ceramic tile sample number ${i + 301}.`);
    const id = await s.append(summaries.join("\n"));
    const items = summaries.map(summary => ({ category: "fact", scope: "local", anchorEntryId: id, summary }));
    const rows = async () => Object.values((await s.memory())?.buckets ?? {}).flat();
    const answers = [" ", JSON.stringify({ items: [...items.slice(0, -1), { summary: "Missing anchor" }] }),
      JSON.stringify({ items })];
    const outbox = vi.spyOn(hub.memoryRuntime.builtinMemory, "enqueueFlushDeliveriesInTx");
    const infer = vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementation(async q => {
      await q.onWireSend?.();
      return answers.shift()!;
    });
    await s.archive(id);
    for (const attempt of [1, 2]) {
      await vi.waitFor(async () => expect((await s.tasks())[0]?.state.status).toBe("sleeping"));
      const cur = await s.cursor();
      expect(cur).toMatchObject({ lastFlushedEntryId: 0, pendingTargetMaxEntryId: id, consecutiveFlushFailures: attempt });
      expect(await rows()).toHaveLength(0);
      expect(outbox).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(cur!.nextFlushEligibleAt! - Date.now() + 1);
      hub.harness.resume();
    }
    await vi.waitFor(async () => expect((await s.tasks())[0]?.state.status).toBe("terminal"));
    expect(infer).toHaveBeenCalledTimes(3);
    expect(outbox).toHaveBeenCalledOnce();
    expect(await s.cursor()).toMatchObject({ lastFlushedEntryId: id, consecutiveFlushFailures: 0 });
    expect((await rows()).map(r => r.summary).sort()).toEqual([...summaries].sort());
    const db = new DatabaseSync(hub.memoryRuntime.builtinMemory.store.dbPath, { readOnly: true });
    try {
      const saved = db.prepare("SELECT content FROM memories WHERE source = 'flush' AND status = 'active'").all();
      expect(saved.map(row => row.content).sort()).toEqual([...summaries].sort());
    } finally { db.close(); }
  } finally {
    vi.useRealTimers();
    await fx.close();
  }
}, 10_000);

it.each(["timeout", "pause"] as const)(
  "a late response after %s cannot write an archive, and its replacement commits once", async action => {
    let id = 0;
    const next = "The final inventory belongs in the orange folder.";
    const result = (summary: string) => JSON.stringify({ items: [{ category: "fact", scope: "global", anchorEntryId: id, summary }] });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const fx = await createHubFixture({ enableLocalEnv: false, respond: () => result(next) });
    const { hub } = fx;
    const stream = new AssistantMessageEventStream();
    try {
      await configureFauxBackground(hub);
      const s = session(fx);
      id = await s.append(next);
      const sent = createGate();
      const outbox = vi.spyOn(hub.memoryRuntime.builtinMemory, "enqueueFlushDeliveriesInTx");
      const request = vi.spyOn(hub._rt.models, "streamSimple").mockImplementationOnce((model, _, options) => {
        void Promise.resolve(options?.onPayload?.({}, model)).then(() => sent.resolve(), error => sent.reject(error));
        return stream;
      });
      await s.archive(id);
      await sent.promise;
      expect(await s.cursor()).toMatchObject({ consecutiveFlushFailures: 1, lastFlushedEntryId: 0 });
      if (action === "timeout") await vi.advanceTimersByTimeAsync(MODEL_TIMEOUTS.firstResponseMs + 1);
      else await hub.ambientModel.configure({ mode: "off" });
      expect(request.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
      stream.end(fauxAssistantMessage(result("This response arrived after cancellation.")));
      await vi.waitFor(async () => expect((await s.tasks())[0]?.state.status).toBe("sleeping"));
      expect(outbox).not.toHaveBeenCalled();
      expect((await s.memory())?.buckets.global ?? []).toHaveLength(0);
      expect(await s.cursor()).toMatchObject({ lastFlushedEntryId: 0, pendingTargetMaxEntryId: id });
      expect(await notes(hub)).toHaveLength(0);
      expect(await s.recover()).toBe(0);
      if (action === "pause") {
        await vi.advanceTimersByTimeAsync(61_000);
        expect(request).toHaveBeenCalledOnce();
        await configureFauxBackground(hub);
      }
      await vi.advanceTimersByTimeAsync(61_000);
      hub.harness.resume();
      await vi.waitFor(async () => expect((await s.cursor())?.lastFlushedEntryId).toBe(id));
      expect(request).toHaveBeenCalledTimes(2);
      expect((await s.memory())?.buckets.global).toMatchObject([{ summary: next }]);
      expect(outbox).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await fx.close();
    }
  }, 10_000,
);
