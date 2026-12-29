import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import path from "node:path";
import type { AssistantWatchRule } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { AssistantSorter } from "../packages/hub/src/assistant-engine.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { AssistantDoc, SORTER_BASELINE } from "../packages/hub/src/assistant-state.js";
import { scoreEvolverCase } from "../packages/hub/src/evolver-scoring.js";
import { makeEvolverCard, verifiedCandidate } from "../packages/hub/src/evolver-state.js";
import {
  EvolverDoc, EvolverService, type EvolverAction, type EvolverCard, type EvolverCompletionRequest, type EvolverDeps,
} from "../packages/hub/src/evolver.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { parseEvolverToolInput } from "../packages/hub/src/tools-evolver.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";
import { createDeferred, registerCleanup, useTempDir } from "./helpers/temp-env.js";

const appId = "test.app", appIds = [appId];
const rule: AssistantWatchRule = { id: "watch1", label: "改期", mode: "continuous", condition: "项目时间变更",
  apps: appIds, status: "active", createdAt: 1, updatedAt: 1, targetTopicId: "root" };
const candidateText = "会议调期应通知；无实质变化的日常对话归档。";
const json = (hit: boolean) => JSON.stringify({
  title: "日程", digest: "测试", category: "work", situationKey: "test", urgency: "normal",
  disposition: hit ? "notify_brain" : "archive", matchedRuleIds: hit ? [rule.id] : [],
});
const answer = (system: string, content: string) => json(system.includes(candidateText) && content.includes("reschedule"));
const same = (s: string) => s;
const models = { evolver: "direct/proposer", orchestrator: "direct/small", kulo: "direct/main", bindingKey: "binding-v1" };

async function fixture(onDisk = false, watch = rule) {
  const db = path.join(useTempDir("kulo-evolver-hub"), "hub.sqlite");
  const open = async () => Harness.open(onDisk ? await openNodeSqliteStorage(db) : new MemoryStorage(),
    { models: createModels(), registry: createRegistry() }, BG);
  let h = await open();
  const ledger = new AssistantLedger({ stateDir: useTempDir("kulo-evolver") });
  registerCleanup(() => h.close(BG));
  registerCleanup(() => ledger.close());
  await h.commit(async tx => {
    const state = await tx.doc(KuloStateDoc), assistant = await tx.doc(AssistantDoc);
    const actor = { instructions: "", memory: "", revision: 1, bindingRevision: 1 };
    Object.assign(state, {
      workspaceAgents: {
        evolver: { ...actor, id: "evolver", name: "复盘", topicId: "special", enabled: true },
        orchestrator: { ...actor, id: "orchestrator", name: "后台", topicId: "other" },
      },
      conversationToTopic: { "1": "root", "2": "special", "3": "group" },
      topics: {
        root: { id: "root", conversationId: 1, master: true },
        special: { id: "special", conversationId: 2, collaboration: { kind: "direct", members: ["evolver"] } },
        group: { id: "group", conversationId: 3, collaboration: { kind: "topic", members: ["evolver"] } },
      },
    });
    Object.assign(assistant, { enabled: true, watchRules: [watch], backgroundModel: { mode: "kulo-provider", revision: 1 } });
  }, BG);
  const cards: EvolverCard[] = [], calls: EvolverCompletionRequest[] = [], retired: string[] = [];
  const activated: string[] = [], paused: string[] = [], responses: string[] = [];
  let delayed = 0;
  const deps: EvolverDeps = {
    getHarness: () => h, ledger, resolveModels: async () => ({ ...models }),
    getOrchestratorVersion: async () => models.orchestrator, redact: same,
    now: () => Date.now() + delayed, publish: async card => { cards.push(card); },
    pauseSchedule: async id => { paused.push(id); }, schedule: async input => { activated.push(input.id); },
    removeCards: async runIds => { retired.push(...runIds); },
    complete: async q => {
      calls.push(q);
      const text = q.role === "evolver" ? JSON.stringify({ instructions: candidateText }) :
        q.role === "kulo" ? JSON.stringify({ advice: "样本有限，可小范围使用。" }) : answer(q.systemPrompt, q.userContent);
      return { model: q.model, text, tokens: 25, costUSD: 0.02 };
    },
  };
  let service = new EvolverService(deps);
  await service.start();
  ledger.setOnEventsDeleted(service.eventsDeleted);
  const dispatch = vi.fn();
  const sorter = new AssistantSorter({
    ledger, redact: same, coalesceWindowMs: 0, getWatchConfig: async () => ({ rules: [watch] }),
    getSorterPolicy: source => service.getSorterPolicy(source),
    ambientModel: { completeZeroToolJson: async (q: any) => {
      q.onModelResolved?.(models.orchestrator);
      await q.onWireSend?.();
      responses.push(q.systemPrompt);
      return answer(q.systemPrompt, q.userContent);
    } } as never, onNotifyBrain: dispatch,
  });
  registerCleanup(async () => { await sorter.close(); await service.stop(); });
  const record = async (body: string, group = body, source = appId) => {
    const { inserted } = await ledger.ingestBatch("local", makeConnectorBatch({
      events: [makeConnectorEvent({ appId: source, appLabel: "团队", body, threadHint: group })],
    }), same);
    sorter.enqueue(inserted);
    await sorter.flushAll();
    const [row] = await ledger.sorterHistory({ eventIds: [inserted[0]!.id] });
    return row!;
  };
  const last = () => cards.at(-1)!;
  const decide = (action: EvolverAction, card = last()) => service.decide({ ...card, action });
  const label = async (id: string, notify: boolean) => {
    await service.propose(2, 12, { action: "feedback", digestIds: [id], expectedRuleIds: notify ? [rule.id] : [] });
    await decide("authorize");
  };
  const seed = async (shared = false) => {
    const quiet = await record("unlabelled quiet");
    const control = await record("ordinary control", shared ? "same" : undefined);
    const valid = await record("validation reschedule", shared ? "same" : undefined);
    const dev = await record("training reschedule", shared ? "same" : undefined);
    for (const row of [dev, valid, control]) await label(row.digest.id, row !== control);
    return { quiet, control, valid, dev };
  };
  const experiment = async (maxCalls = 10, sourceEntryId = 90) => {
    await service.propose(2, sourceEntryId, { action: "experiment", appIds, maxCalls });
    const auth = last();
    await decide("authorize", auth);
    await service.drain();
    return auth;
  };
  const toggle = async (value: boolean) => {
    await h.commit(async tx => {
      const a = (await tx.doc(KuloStateDoc)).workspaceAgents!.evolver!;
      a.enabled = value;
      a.bindingRevision!++;
    }, BG);
    await service.changed();
  };
  const restart = async () => {
    await service.stop();
    if (onDisk) { await h.close(BG); h = await open(); }
    service = new EvolverService(deps);
    ledger.setOnEventsDeleted(service.eventsDeleted);
    await service.start();
  };
  const doc = async () => (await h.snapshot(EvolverDoc, BG))!;
  const run = async (id = last().id) => (await doc()).runs[id]!;
  return { get h() { return h; }, deps, ledger, cards, calls, retired, activated, paused, responses, dispatch, last, record, decide, label, seed,
    experiment, toggle, restart, doc, run, get service() { return service; }, advance: (ms: number) => { delayed += ms; } };
}

describe("fixed candidate text trials", () => {
  it("maps candidate_instructions only for experiment tool input", () => {
    expect(parseEvolverToolInput({ action: "experiment", app_id: appId, candidate_instructions: candidateText }))
      .toMatchObject({ action: "experiment", appIds, candidateInstructions: candidateText });
    for (const action of ["schedule", "status", "feedback"] as const) {
      expect(() => parseEvolverToolInput({ action, candidate_instructions: candidateText })).toThrow();
    }
  });

  it("runs a fixed candidate trial without proposer, verifies trace, and adopts/rolls back", async () => {
    const f = await fixture(true);
    await f.seed();
    await f.service.propose(2, 90, { action: "experiment", appIds, maxCalls: 9, candidateInstructions: candidateText });
    const card = f.last();
    expect(card.actions).toContain("authorize");
    expect(card.summary).toContain(candidateText);
    await f.decide("authorize", card);
    await f.service.drain();
    const run = await f.run(card.id);
    expect(run.phase).toBe("proposed");
    expect(run.pinnedInstructions).toBe(candidateText);
    expect(run.candidate!.instructions).toBe(candidateText);
    expect(run).toMatchObject({ comparison: { baseline: { correct: 1, total: 3 }, candidate: { correct: 3, total: 3 } }, advice: "样本有限，可小范围使用。" });
    expect(run.samples).toHaveLength(4);
    expect(f.calls.map(q => q.role)).toEqual([...Array(8).fill("orchestrator"), "kulo"]);
    expect(f.calls.every(q => q.model === models[q.role] && q.bindingKey === models.bindingKey)).toBe(true);
    expect(f.calls.slice(0, 8).map(q => (q.systemPrompt.includes(candidateText) ? "B" : "A"))).toEqual(["A", "B", "B", "A", "A", "B", "B", "A"]);
    expect(new Set([0, 2, 4, 6].map(i => f.calls[i]!.userContent)).size).toBe(4);
    for (let i = 0; i < 8; i += 2) {
      expect(f.calls[i]!.userContent).toBe(f.calls[i + 1]!.userContent);
      expect(f.calls[i]!.userContent).not.toMatch(/"expected"/);
    }
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(verifiedCandidate(run)).toBe(true);
    expect(verifiedCandidate({ ...run, pinnedInstructions: "仅通知重要日程变更。" })).toBe(false);
    expect(verifiedCandidate({ ...run, attempts: run.attempts.slice(1) })).toBe(false);
    expect(verifiedCandidate({ ...run, pinnedInstructions: undefined })).toBe(false);
    expect(f.last().actions).toEqual(["adopt", "reject", "defer"]);
    await f.decide("adopt");
    await f.restart();
    expect((await f.service.getSorterPolicy(appId)).instructions).toBe(candidateText);
    await f.decide("rollback");
    expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
    expect(f.calls).toHaveLength(9);
  });

  it("rejects unsafe candidateInstructions without creating cards", async () => {
    const f = await fixture();
    await f.seed();
    const before = f.cards.length;
    const unsafe: [string, string][] = [
      ["empty", ""], ["control", "会议调期\n\u0007应通知。"], ["outer spaces", ` ${candidateText} `],
      ["URL", "会议调期应通知，见 https://example.com/rules"], ["long", candidateText.repeat(500)], ["unchanged", SORTER_BASELINE.instructions],
    ];
    for (const [i, [label, bad]] of unsafe.entries()) {
      await expect(f.service.propose(2, 90 + i, {
        action: "experiment", appIds, maxCalls: 9, candidateInstructions: bad,
      }), label).rejects.toThrow();
      expect(f.cards, label).toHaveLength(before);
    }
    expect(f.calls).toHaveLength(0);
  });
});

describe("owner stopping running trials", () => {
  it.each([1, 2])("keeps the same owner card valid during request %i and discards late answers", async count => {
    const f = await fixture();
    await f.seed();
    const gates = [1, 2].map(() => ({ entered: createDeferred<void>(), release: createDeferred<void>() }));
    const complete = f.deps.complete;
    f.deps.complete = async q => {
      const gate = gates[f.calls.length];
      const result = await complete(q);
      if (gate) { gate.entered.resolve(); await gate.release.promise; }
      return result;
    };
    await f.service.propose(2, 90, { action: "experiment", appIds, maxCalls: 10 });
    const auth = f.last();
    await f.decide("authorize", auth);
    try {
      await Promise.race([gates[0]!.entered.promise, f.service.drain()]);
      expect(f.calls).toHaveLength(1);
      const before = f.cards.length;
      await f.service.propose(2, 122, { action: "status", id: auth.id });
      expect(f.cards).toHaveLength(before);
      await f.service.propose(2, 123, { action: "review", id: auth.id });
      const card = f.last();
      expect(card).toMatchObject({ id: auth.id, conversationId: 2, actions: ["stop"] });
      await expect(f.decide("stop", { ...card, conversationId: 3 })).rejects.toThrow();
      await expect(f.decide("stop", { ...card, proof: "bad" })).rejects.toThrow();
      expect((await f.run(auth.id)).phase).toBe("running");
      if (count === 2) {
        gates[0]!.release.resolve();
        await Promise.race([gates[1]!.entered.promise, f.service.drain()]);
      }
      expect(f.calls).toHaveLength(count);
      await f.decide("stop", card);
      expect(f.calls.at(-1)!.signal.aborted).toBe(true);
      await expect(f.decide("stop", card)).rejects.toThrow();
      await expect(f.service.propose(2, 90, { action: "experiment", appIds, maxCalls: 10 }))
        .rejects.toThrow("不重复申请");
    } finally { for (const gate of gates) gate.release.resolve(); }
    await f.service.drain();
    const stopped = await f.run(auth.id);
    expect(stopped).toMatchObject({ phase: "interrupted", stoppedByOwner: true });
    expect(stopped.attempts).toHaveLength(count);
    expect(stopped.attempts.at(-1)?.completedAt).toBeUndefined();
    expect(stopped.observations).toBeUndefined();
    expect(f.calls).toHaveLength(count);
    expect(f.last().actions).toEqual(["stop"]);
    expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
  });
});

describe("Evolver personal sorter review", () => {
  it("reads pre-alternation receipts in their original order without retrying, re-labelling or adopting", async () => {
    const f = await fixture();
    await f.seed();
    const card = await f.experiment();
    const current = await f.run(card.id);
    expect(current.replayOrder).toBe("alternating-v1");
    expect(verifiedCandidate(current)).toBe(true);
    const old = structuredClone(current);
    delete old.replayOrder;
    expect(verifiedCandidate(old)).toBe(false);
    for (let i = 1; i < old.samples.length; i += 2) {
      const n = i * 2 + 1;
      [old.attempts[n], old.attempts[n + 1]] = [old.attempts[n + 1]!, old.attempts[n]!];
    }
    expect(verifiedCandidate(old)).toBe(true);
    expect(verifiedCandidate({ ...old, replayOrder: "alternating-v1" })).toBe(false);
    expect(verifiedCandidate({ ...old, attempts: old.attempts.slice(1) })).toBe(false);
    expect(verifiedCandidate({ ...old, scope: { ...old.scope, maxCalls: old.attempts.length - 1 } })).toBe(false);
    expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
    expect(f.calls).toHaveLength(10);
  });

  it("pauses a sorter schedule on background shutdown while Evolver remains enabled, including after restart", async () => {
    const f = await fixture(true);
    await f.seed();
    await f.service.propose(2, 100, { action: "schedule", appIds, days: 7, maxCalls: 10,
      schedule: { kind: "weekly", daysOfWeek: [5], hour: 15, minute: 0, timezone: "Asia/Shanghai" } });
    const schedule = f.last();
    await f.decide("authorize");
    await f.service.propose(2, 101, { action: "experiment", appIds, maxCalls: 10 });
    const pending = f.last();
    await f.h.commit(async tx => { (await tx.doc(AssistantDoc)).backgroundModel = { mode: "off", revision: 2 }; }, BG);
    await f.service.changed();
    expect((await f.h.snapshot(KuloStateDoc, BG))!.workspaceAgents!.evolver!.enabled).toBe(true);
    expect(f.paused).toEqual([schedule.id]);
    expect((await f.run(schedule.id)).transitions.at(-1)).toMatchObject({ phase: "paused", reason: expect.stringContaining("重新确认") });
    expect((await f.run(pending.id)).phase).toBe("stale");
    await f.restart();
    await f.h.commit(async tx => { (await tx.doc(AssistantDoc)).backgroundModel = { mode: "kulo-provider", revision: 3 }; }, BG);
    await f.service.changed();
    await expect(f.service.periodic(schedule.id, "after-restart")).rejects.toThrow();
    await expect(f.decide("authorize", pending)).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  });

  it.each(["budget", "advice", "instructions"] as const)("binds the actual %s to the owner decision, including same-revision changes", async change => {
    const f = await fixture();
    await f.seed();
    if (change === "advice") await f.experiment();
    else await f.service.propose(2, 90, { action: "experiment", appIds, maxCalls: 10,
      ...(change === "instructions" && { candidateInstructions: "请额外留意日程时间变动。" }) });
    const card = f.last(), count = f.calls.length;
    await f.h.commit(async tx => {
      const run = (await tx.doc(EvolverDoc)).runs[card.id]!;
      if (change === "budget") run.scope.maxCalls += 2;
      else if (change === "instructions") run.pinnedInstructions = "请额外留意日程地点变动。";
      else run.advice = "与用户看到的结论不一样";
    }, BG);
    await expect(f.decide(change === "advice" ? "adopt" : "authorize", card)).rejects.toThrow();
    await f.service.drain();
    expect(f.calls).toHaveLength(count);
    expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
  });

  it("uses real sorter history, separate clean prompts, strict user approvals, scoped activation and rollback while off", async () => {
    const f = await fixture(true);
    const { dev } = await f.seed();
    expect(f.calls).toHaveLength(0);
    expect(f.activated).toHaveLength(0);
    const summary = await f.service.propose(2, 35, { action: "diagnose", appIds });
    expect(summary).toMatchObject({ history: expect.arrayContaining([
      expect.objectContaining({ digestId: dev.digest.id, silent: true, stage: "semantic" }),
    ]) });
    expect(JSON.stringify(summary)).not.toContain("reschedule");
    const auth = await f.experiment();
    expect(auth.summary).toContain("direct/small");
    expect(auth.summary).toContain("10 次");
    const proposal = f.last();
    expect(proposal.actions, JSON.stringify(await f.run(auth.id))).toEqual(["adopt", "reject", "defer"]);
    expect(f.calls.map(q => q.role)).toEqual(["evolver", ...Array(8).fill("orchestrator"), "kulo"]);
    expect(f.calls.every(q => q.model === models[q.role] && q.bindingKey === models.bindingKey)).toBe(true);
    expect(f.calls[0]!.userContent).toContain("training reschedule");
    expect(f.calls[0]!.userContent).not.toMatch(/validation|control|unlabelled/);
    expect(f.calls.at(-1)!.userContent).not.toMatch(/reschedule|watch1|dig-/);
    for (let i = 1; i < 9; i += 2) {
      expect(f.calls[i]!.userContent).toBe(f.calls[i + 1]!.userContent);
      expect(f.calls[i]!.userContent).not.toMatch(/"expected"/);
      const candidateFirst = (i - 1) % 4 === 2;
      expect(f.calls[i + Number(!candidateFirst)]!.systemPrompt).toContain(candidateText);
      expect(f.calls[i + Number(candidateFirst)]!.systemPrompt).not.toContain(candidateText);
    }
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(await f.ledger.sorterHistory()).toHaveLength(4);
    expect(await f.run()).toMatchObject({
      comparison: { validation: 2, baseline: { correct: 1, total: 3 }, candidate: { correct: 3, total: 3 } },
      advice: "样本有限，可小范围使用。",
    });
    expect(proposal.summary).toContain("$0.2000");
    expect(JSON.stringify(await f.doc())).not.toContain("training reschedule");
    expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
    await expect(f.decide("authorize", auth)).rejects.toThrow();
    await expect(f.decide("adopt", { ...proposal, conversationId: 1 })).rejects.toThrow();
    await f.decide("defer", proposal);
    await expect(f.decide("adopt", proposal)).rejects.toThrow();
    await f.service.propose(2, 92, { action: "review", id: auth.id });
    const decisions = await Promise.allSettled([f.decide("adopt"), f.decide("adopt")]);
    expect(decisions.filter(x => x.status === "fulfilled")).toHaveLength(1);
    const active = await f.service.getSorterPolicy(appId);
    expect(active.instructions).toEqual(candidateText);
    expect(await f.service.getSorterPolicy("different")).toEqual(SORTER_BASELINE);
    const after = await f.record("reschedule after approval");
    expect(after.decision.policyVersion).toBe(active.version);
    expect(after.decision.matchedRuleIds).toEqual(["watch1"]);
    expect(f.responses.at(-1)).toContain(candidateText);
    expect(f.dispatch).toHaveBeenCalledOnce();
    await f.toggle(false);
    await f.restart();
    expect(await f.service.getSorterPolicy(appId)).toEqual(active);
    const check = () => f.service.propose(1, 97, { action: "status", id: auth.id });
    const readback = await check();
    expect(readback).toMatchObject({ runs: [{ lastDispatch: {
      at: after.recognizedAt, policyUsed: true, modelMatches: true, outcome: "pending",
    } }] });
    expect(JSON.stringify(readback)).not.toMatch(/"comparison"|"armUsage"|reschedule after approval/);
    await f.ledger.settleDispatch([after.digest.id], "failed");
    expect(await check()).toMatchObject({ runs: [{ lastDispatch: { policyUsed: true, outcome: "failed" } }] });
    await f.ledger.deleteEvents(after.digest.eventIds);
    expect(await check()).toMatchObject({ runs: [{ current: true, lastDispatch: null }] });
    await expect(f.service.propose(2, 98, { action: "diagnose" })).rejects.toThrow(/关闭/);
    await f.service.propose(1, 99, { action: "rollback", id: auth.id });
    await f.decide("rollback");
    expect(f.calls).toHaveLength(10);
    expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
    expect((await f.record("reschedule after rollback")).decision.policyVersion).toBe(SORTER_BASELINE.version);
  });
});

describe("Evolver authorization, failure and lifecycle gates", () => {
  it("does not treat lack of complaints as approval and never dispatches without an explicit allow", async () => {
    const f = await fixture();
    const row = await f.record("no label");
    const result = await f.service.propose(1, 9, { action: "experiment", appIds });
    expect(result).toMatchObject({ phase: "unchanged", calls: 0 });
    await expect(f.service.propose(3, 9, { action: "diagnose" })).rejects.toThrow(/直聊/);
    await expect(f.service.propose(3, 9, { action: "feedback", digestIds: [row.digest.id], expectedRuleIds: [] }))
      .rejects.toThrow(/直聊/);
    expect(f.cards).toHaveLength(0);
    await expect(f.service.propose(1, 9, { action: "authorize" as never })).rejects.toThrow(/确认卡/);
    await expect(f.service.propose(2, 9, { action: "feedback", digestIds: [row.digest.id], expectedRuleIds: ["other"] }))
      .rejects.toThrow(/强制提醒/);
    await f.service.propose(2, 9, { action: "feedback", digestIds: [row.digest.id], expectedRuleIds: [] });
    const card = f.last();
    await f.decide("reject");
    await expect(f.decide("authorize", card)).rejects.toThrow();
    expect(Object.keys((await f.doc()).labels)).toHaveLength(0);
    await expect(f.service.propose(1, 11, { action: "experiment", appIds, maxCalls: -1 })).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  });

  it("cannot authorize a duplicate from the same turn after the owner rejects the offer", async () => {
    const f = await fixture();
    await f.seed();
    const propose = () => f.service.propose(2, 90, { action: "experiment", appIds, maxCalls: 10 });
    await propose();
    const first = f.last();
    await propose();
    const second = f.last();
    expect(second).toEqual(first);
    // Older stores can already have two separately signed cards for this offer.
    const legacy = await f.h.commit(async tx => {
      const { runs } = await tx.doc(EvolverDoc);
      const copy = { ...runs[first.id]!, id: "evo-prior-copy" };
      runs[copy.id] = copy;
      return makeEvolverCard(copy);
    }, BG);
    await f.service.propose(2, 90, { action: "experiment", appIds, maxCalls: 8 });
    const different = f.last();
    await f.decide("reject", first);
    await expect(f.decide("authorize", second)).rejects.toThrow();
    await expect(f.decide("authorize", legacy)).rejects.toThrow();
    expect((await f.run(different.id)).phase).toBe("authorization");
    await f.service.drain();
    expect(f.calls).toHaveLength(0);
    await expect(propose()).rejects.toThrow("不重复申请");
    await f.service.propose(2, 91, { action: "experiment", appIds, maxCalls: 10 });
    expect(f.last().id).not.toBe(first.id);
  });

  it("retains rejection, rejects model-only self approval and forbids recycling a validation group", async () => {
    const f = await fixture();
    await f.seed();
    await f.experiment();
    const candidate = f.last();
    await f.decide("reject");
    await expect(f.decide("adopt", candidate)).rejects.toThrow();
    expect((await f.run(candidate.id)).phase).toBe("rejected");
    await expect(f.experiment()).rejects.toThrow("不重复申请");
    expect(f.calls).toHaveLength(10);
    await f.experiment(10, 91);
    expect((await f.run()).phase).toBe("unchanged");
    expect((await f.run()).comparison?.validation).toBe(0);
    expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
    expect(scoreEvolverCase(["one", "critical"], ["someone", "one"], ["critical"], ["one", "critical"]))
      .toEqual({ missedRequired: ["critical"], forbidden: ["someone"], extra: ["someone"], missing: ["critical"], correct: false });
  });

  it("caps costs, excludes related samples and gates an all-silent strategy", async () => {
    const f = await fixture();
    await f.seed(true);
    await f.experiment(4);
    expect(f.calls).toHaveLength(4);
    expect(await f.run()).toMatchObject({ phase: "unchanged", comparison: { validation: 0 } });
    const other = await fixture();
    await other.seed();
    const complete = other.deps.complete;
    other.deps.complete = async q => q.role === "orchestrator" ? { text: json(false), model: q.model } : complete(q);
    await other.experiment();
    expect(await other.run()).toMatchObject({ phase: "unchanged", comparison: { eligible: false, candidate: { missed: 2 } } });
    expect(other.last().actions).toEqual([]);
  });

  it("does not optimize operational failures, deleted references or out-of-scope data", async () => {
    const f = await fixture();
    const row = await f.record("failed send");
    await f.ledger.recordDigest({
      ...row.digest, disposition: "notify_brain", digest: "failed delivery",
    }, same, row.decision).then(d => f.ledger.settleDispatch([d.id], "failed", [
      { outcome: "failed", ruleIds: [rule.id], topicId: "root" },
    ]));
    const [failed] = await f.ledger.sorterHistory();
    expect(await f.service.propose(2, 45, { action: "diagnose", digestIds: [failed!.digest.id] }))
      .toMatchObject({ history: [{ stage: "delivery-failed" }] });
    await expect(f.label(failed!.digest.id, true)).rejects.toThrow();
    await f.service.propose(2, 46, { action: "feedback", digestIds: [row.digest.id], expectedRuleIds: [rule.id] });
    await f.ledger.deleteEvents(row.digest.eventIds);
    expect((await f.run()).phase).toBe("stale");
    await expect(f.decide("authorize")).rejects.toThrow();
    await expect(f.service.propose(2, 51, { action: "experiment", appIds: ["apple-health"] })).rejects.toThrow(/权限/);
    expect(f.calls).toHaveLength(0);
  });

  it.each(["account", "subscription", "label", "revoked", "expired"] as const)(
    "invalidates a proposal before adoption when %s changes", async change => {
      const f = await fixture();
      const { dev } = await f.seed();
      await f.experiment();
      const candidate = f.last();
      if (change === "account") f.deps.resolveModels = async () => ({ ...models, bindingKey: "different" });
      if (change === "subscription") await f.h.commit(async tx => {
        (await tx.doc(AssistantDoc)).watchRules![0]!.condition = "只提醒正式通知";
      }, BG);
      if (change === "label") await f.label(dev.digest.id, false);
      if (change === "revoked") await f.h.commit(async tx => { (await tx.doc(AssistantDoc)).enabled = false; }, BG);
      if (change === "expired") f.advance(86_400_001);
      const attempt = f.decide("adopt", candidate);
      if (change === "account") {
        await expect(attempt).rejects.toThrow(/模型或连接配置与原申请不一致/);
        const readback = await f.service.propose(2, 55, { action: "status", id: candidate.id });
        expect(readback).toMatchObject({ runs: [{ phase: "stale", summary: expect.stringContaining("模型或连接配置与原申请不一致") }] });
        expect(JSON.stringify(readback)).not.toContain("different");
      } else await expect(attempt).rejects.toThrow();
      expect((await f.run(candidate.id)).phase).toBe("stale");
      expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
    },
  );

  it("skips bad candidates, wrong models and disallowed recipients without trusting model-written verdicts", async () => {
    for (const mode of ["self-approval", "wrong model", "recipient"]) {
      const f = await fixture();
      await f.seed();
      const complete = f.deps.complete;
      f.deps.complete = async q => {
        const result = await complete(q);
        if (mode === "self-approval") result.text = JSON.stringify({ instructions: candidateText, adopt: true });
        if (mode === "wrong model") result.model = "other/model";
        if (mode === "recipient" && q.role === "orchestrator") result.text = json(true).replace("watch1", "unauthorized");
        return result;
      };
      await f.experiment();
      expect((await f.run()).phase).toBe("failed");
      expect(f.calls.length).toBeLessThanOrEqual(2);
      expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
    }
  });

  it("shares a single inference slot between approved trials and resumes a queued source", async () => {
    const second = "test.other";
    const f = await fixture(false, { ...rule, apps: [appId, second] });
    await f.seed();
    for (const body of ["control", "training reschedule", "validation reschedule"]) {
      const row = await f.record("other " + body, "other " + body, second);
      await f.label(row.digest.id, body !== "control");
    }
    const first = createDeferred<void>(), release = createDeferred<void>(), complete = f.deps.complete;
    let entered = 0;
    f.deps.complete = async q => {
      if (++entered === 1) { first.resolve(); await release.promise; }
      return complete(q);
    };
    try {
      await f.service.propose(2, 90, { action: "experiment", appIds });
      await f.decide("authorize");
      await Promise.race([first.promise, f.service.drain()]);
      await f.service.propose(2, 91, { action: "experiment", appIds: [second] });
      const next = f.last();
      await f.decide("authorize");
      await vi.waitFor(async () => expect(await f.service.propose(2, 92, { action: "status", id: next.id }))
        .toMatchObject({ runs: [{ waitingFor: "other_trial" }] }));
      expect(entered).toBe(1);
      expect((await f.run(next.id)).attempts).toHaveLength(0);
    } finally { release.resolve(); }
    await f.service.drain();
    expect(f.calls.filter(q => q.role === "evolver")).toHaveLength(2);
  });

  it("yields between calls and stops without billing a waiting replay when disabled", async () => {
    const f = await fixture();
    await f.seed();
    const waiting = createDeferred<void>();
    f.deps.isForegroundBusy = () => {
      if (!f.calls.length) return false;
      waiting.resolve();
      return true;
    };
    await f.service.propose(2, 5, { action: "experiment", appIds });
    const auth = f.last();
    await f.decide("authorize");
    await Promise.race([waiting.promise, f.service.drain()]);
    const live = await f.service.propose(2, 90, { action: "status", id: auth.id });
    expect(live).toMatchObject({ runs: [{ waitingFor: "foreground", summary: expect.stringContaining("前台") }] });
    await f.toggle(false);
    await f.service.drain();
    const run = await f.run(auth.id);
    expect(run.phase).toBe("interrupted");
    expect(f.calls.map(c => c.role)).toEqual(["evolver"]);
    expect(run.attempts).toHaveLength(1);
    expect(run.observations).toBeUndefined();
  });

  it("rechecks the approved destination after waiting without consuming the first call", async () => {
    const f = await fixture();
    await f.seed();
    let busy = true;
    const waiting = createDeferred<void>();
    f.deps.isForegroundBusy = () => { waiting.resolve(); return busy; };
    await f.service.propose(2, 6, { action: "experiment", appIds });
    const auth = f.last();
    await f.decide("authorize");
    await Promise.race([waiting.promise, f.service.drain()]);
    f.deps.resolveModels = async () => ({ ...models, bindingKey: "changed-while-waiting" });
    busy = false;
    await f.service.drain();
    expect(f.calls).toHaveLength(0);
    expect((await f.run(auth.id)).attempts).toHaveLength(0);
    expect((await f.run(auth.id)).phase).toBe("failed");
  });

  it("rechecks a late foreground interruption during provider setup before transmitting data", async () => {
    const f = await fixture();
    await f.seed();
    let busy = false;
    const waiting = createDeferred<void>(), transmit = f.deps.complete;
    f.deps.isForegroundBusy = () => {
      if (busy) waiting.resolve();
      return busy;
    };
    f.deps.complete = async request => {
      busy = true;
      await request.beforeSend?.();
      return transmit(request);
    };
    await f.service.propose(2, 7, { action: "experiment", appIds });
    const auth = f.last();
    await f.decide("authorize");
    await Promise.race([waiting.promise, f.service.drain()]);
    f.deps.resolveModels = async () => ({ ...models, bindingKey: "different-recipient" });
    busy = false;
    await f.service.drain();
    expect(f.calls).toHaveLength(0);
    const current = await f.run(auth.id);
    expect(current.phase).toBe("failed");
    // Preserve the reservation across failures, without inventing a receipt.
    expect(current.attempts).toHaveLength(1);
    expect(current.attempts[0]?.completedAt).toBeUndefined();
  });

  it("counts foreground wait time against the agreed trial duration", async () => {
    const f = await fixture();
    await f.seed();
    f.deps.isForegroundBusy = () => true;
    await f.service.propose(2, 8, { action: "experiment", appIds, timeoutSeconds: 5 });
    const auth = f.last();
    await f.decide("authorize");
    await f.service.drain();
    const current = await f.run(auth.id);
    expect(current.phase).toBe("interrupted");
    expect(current.transitions.at(-1)?.reason).toContain("时限");
    const after = await f.service.propose(2, 90, { action: "status", id: auth.id });
    expect(after).toMatchObject({ runs: [{ summary: expect.stringContaining("时限") }] });
    expect(JSON.stringify(after)).not.toContain("waitingFor");
    expect(current.attempts).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
  });

  it("aborts in-flight generation on disable even when the model never honors AbortSignal", async () => {
    const f = await fixture();
    await f.seed();
    await f.service.propose(2, 5, { action: "experiment", appIds });
    const pending = f.last();
    const delayed = createDeferred<{ text: string; model: string }>();
    const started = createDeferred<AbortSignal>();
    f.deps.complete = async q => { f.calls.push(q); started.resolve(q.signal); return delayed.promise; };
    await f.decide("authorize");
    const signal = await started.promise;
    const before = f.cards.length;
    await f.toggle(false);
    await f.service.drain();
    expect(signal.aborted).toBe(true);
    expect((await f.run(pending.id)).phase).toBe("interrupted");
    delayed.resolve({ text: JSON.stringify({ instructions: candidateText }), model: models.evolver });
    await f.restart();
    await expect(f.service.propose(1, 13, { action: "experiment", appIds })).rejects.toThrow(/关闭/);
    await f.toggle(true);
    await expect(f.decide("authorize", pending)).rejects.toThrow();
    expect(f.cards).toHaveLength(before);
    expect(f.calls).toHaveLength(1);
  });

  it("recovers an interrupted run without reissuing charged requests and invalidates an old card on toggle", async () => {
    const f = await fixture(true);
    await f.seed();
    await f.service.propose(2, 42, { action: "experiment", appIds });
    const card = f.last();
    await f.h.commit(async tx => {
      const run = (await tx.doc(EvolverDoc)).runs[card.id]!;
      run.phase = "running";
      run.attempts.push({ role: "evolver", model: models.evolver, at: Date.now() });
    }, BG);
    await f.restart();
    expect((await f.run(card.id)).phase).toBe("interrupted");
    expect(f.calls).toHaveLength(0);
    await f.service.propose(2, 43, { action: "experiment", appIds });
    const old = f.last();
    await f.toggle(false);
    await f.toggle(true);
    await expect(f.decide("authorize", old)).rejects.toThrow();
    expect((await f.run(old.id)).phase).toBe("stale");
  });

  it("checks a cumulative schedule allowance before new calls, including after restart and missing usage", async () => {
    const f = await fixture(true);
    await f.seed();
    const parsed = parseEvolverToolInput({ action: "schedule", app_id: appId, max_calls: 10, max_total_calls: 11,
      schedule_kind: "daily", hour: 15, minute: 0, timezone: "Asia/Shanghai" });
    await f.service.propose(2, 100, parsed);
    const card = f.last();
    expect(card.summary).toContain("累计最多 11 次");
    await f.decide("authorize");
    const before = f.deps.complete;
    f.deps.complete = async request => ({ ...await before(request), costUSD: undefined, tokens: undefined });
    expect((await f.service.periodic(card.id, "day-1")).cost).toBeUndefined();
    expect(f.calls).toHaveLength(10);
    await f.restart();
    for (const [body, notify] of [["more reschedule", true], ["more controls", false]] as const) {
      await f.label((await f.record(body)).digest.id, notify);
    }
    expect((await f.service.periodic(card.id, "day-2")).summary).toContain("累计");
    expect(f.calls).toHaveLength(10);
    expect(f.last().summary).not.toContain("$0.0000");
  });

  it("cannot turn a hard monetary limit into an unbounded model request", async () => {
    const f = await fixture();
    await f.seed();
    await expect(f.service.propose(2, 100, { action: "experiment", appIds, maxCostUSD: 1 })).rejects.toThrow("金额");
    expect(f.calls).toHaveLength(0);
    expect(f.last().actions).not.toContain("authorize");
  });

  it("registers no periodic activity until approved and runs a stable occurrence only once", async () => {
    const f = await fixture();
    await f.seed();
    await f.service.propose(2, 100, { action: "schedule", appIds, days: 7, maxCalls: 10,
      schedule: { kind: "weekly", daysOfWeek: [5], hour: 15, minute: 0, timezone: "Asia/Shanghai" } });
    const card = f.last();
    expect(f.activated).toEqual([]);
    await expect(f.service.periodic(card.id, "missing-grant")).rejects.toThrow();
    await f.decide("authorize");
    expect(f.activated).toEqual([card.id]);
    expect(f.calls).toHaveLength(0);
    expect((await f.service.periodic(card.id, "week-1")).cost).toBeCloseTo(0.2);
    expect(f.last().actions).toContain("adopt");
    const adoption = f.last();
    await f.restart();
    await f.service.periodic(card.id, "week-1");
    expect(f.calls).toHaveLength(10);
    expect((await f.service.periodic(card.id, "no-new-validation")).cost).toBe(0);
    expect(f.calls).toHaveLength(10);
    await f.toggle(false);
    expect(f.paused).toEqual([card.id]);
    await f.restart();
    await f.toggle(true);
    await expect(f.service.periodic(card.id, "week-2")).rejects.toThrow();
    await expect(f.decide("adopt", adoption)).rejects.toThrow();
    expect(f.calls).toHaveLength(10);
  });

  it("separates queued events from silent ones and retires grants after a temporary source revocation", async () => {
    const f = await fixture();
    const event = makeConnectorEvent({ appId, appLabel: "团队", body: "pending review" });
    await f.ledger.ingestBatch("local", makeConnectorBatch({ events: [event] }), same);
    const result = await f.service.propose(2, 5, { action: "diagnose", appIds });
    expect(result).toMatchObject({ awaiting: [{ appId }], history: [] });
    expect(JSON.stringify(result)).not.toContain(event.body);
    const row = await f.record("ordinary");
    await f.service.propose(2, 6, { action: "feedback", digestIds: [row.digest.id], expectedRuleIds: [] });
    const card = f.last();
    for (const enabled of [false, true]) {
      await f.h.commit(async tx => { (await tx.doc(AssistantDoc)).enabled = enabled; }, BG);
      await f.service.changed();
    }
    expect((await f.run(card.id)).phase).toBe("stale");
    await expect(f.decide("authorize", card)).rejects.toThrow();
  });

  it("preserves an adopted policy but never revives earlier grants after restore", async () => {
    const f = await fixture(true);
    await f.seed();
    await f.experiment();
    await f.decide("adopt");
    const policy = await f.service.getSorterPolicy(appId);
    await f.service.propose(2, 100, { action: "schedule", appIds, days: 7, maxCalls: 10,
      schedule: { kind: "daily", hour: 15, minute: 0, timezone: "Asia/Shanghai" } });
    const plan = f.last();
    await f.decide("authorize");
    await f.service.propose(2, 101, { action: "experiment", appIds });
    const card = f.last();
    expect(card.actions).toContain("authorize");
    await f.service.invalidateGrants();
    await f.restart();
    expect(await f.service.getSorterPolicy(appId)).toEqual(policy);
    expect(f.paused).toEqual([plan.id]);
    await expect(f.service.periodic(plan.id, "next")).rejects.toThrow();
    await expect(f.decide("authorize", card)).rejects.toThrow();
    expect(f.calls).toHaveLength(10);
  });

  it("does not revive an older experiment card after switching policies and rolling back", async () => {
    const f = await fixture();
    await f.seed();
    await f.service.propose(2, 76, { action: "experiment", appIds });
    const old = f.last();
    await f.experiment();
    await f.decide("adopt");
    await f.decide("rollback");
    expect((await f.run(old.id)).phase).toBe("stale");
    await expect(f.decide("authorize", old)).rejects.toThrow();
    expect(f.calls).toHaveLength(10);
  });

  it.each(["old baseline", "missing model receipt"])("preserves a policy offline, falls back on %s", async fault => {
    const f = await fixture(true);
    await f.seed();
    const { id } = await f.experiment();
    await f.decide("adopt");
    f.deps.getOrchestratorVersion = async () => undefined;
    await f.restart();
    expect((await f.run(id)).phase).toBe("adopted");
    f.deps.getOrchestratorVersion = async () => models.orchestrator;
    expect((await f.service.getSorterPolicy(appId)).instructions).toBe(candidateText);
    await f.h.commit(async tx => {
      const run = (await tx.doc(EvolverDoc)).runs[id]!;
      if (fault === "old baseline") run.vendor.version = "old-incompatible";
      else delete run.attempts[1]!.actualModel;
    }, BG);
    await f.restart();
    expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
    expect(await f.run(id)).toMatchObject({ phase: "stale", candidate: { instructions: candidateText } });
    expect(f.last().summary).toMatch(/内置策略/);
  });

  it("erases derived experiments, labels and card content when the underlying event is deleted", async () => {
    const f = await fixture();
    const { dev } = await f.seed();
    const { id } = await f.experiment();
    await f.decide("adopt");
    await f.ledger.deleteEvents(dev.digest.eventIds);
    expect(await f.service.getSorterPolicy(appId)).toEqual(SORTER_BASELINE);
    const doc = await f.doc();
    expect(JSON.stringify(doc)).not.toContain(dev.digest.id);
    expect(JSON.stringify(doc)).not.toContain(candidateText);
    expect(f.retired).toContain(id);
    expect(f.retired).toHaveLength(2);
  });
});
