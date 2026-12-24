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
import {
  EvolverDoc, EvolverService, type EvolverAction, type EvolverCard, type EvolverCompletionRequest, type EvolverDeps,
} from "../packages/hub/src/evolver.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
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

async function fixture(onDisk = false) {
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
    Object.assign(assistant, { enabled: true, watchRules: [rule], backgroundModel: { mode: "kulo-provider", revision: 1 } });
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
    ledger, redact: same, coalesceWindowMs: 0, getWatchConfig: async () => ({ rules: [rule] }),
    getSorterPolicy: source => service.getSorterPolicy(source),
    ambientModel: { completeZeroToolJson: async (q: any) => {
      q.onModelResolved?.(models.orchestrator);
      responses.push(q.systemPrompt);
      return answer(q.systemPrompt, q.userContent);
    } } as never, onNotifyBrain: dispatch,
  });
  registerCleanup(async () => { await sorter.close(); await service.stop(); });
  const record = async (body: string, group = body) => {
    const { inserted } = await ledger.ingestBatch("local", makeConnectorBatch({
      events: [makeConnectorEvent({ appId, appLabel: "团队", body, threadHint: group })],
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
  const experiment = async (maxCalls = 10) => {
    await service.propose(2, 90, { action: "experiment", appIds, maxCalls });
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

describe("Evolver personal sorter review", () => {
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
      expect(f.calls[i + 1]!.systemPrompt).toContain(candidateText);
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

  it("retains rejection, rejects model-only self approval and forbids recycling a validation group", async () => {
    const f = await fixture();
    await f.seed();
    await f.experiment();
    const candidate = f.last();
    await f.decide("reject");
    await expect(f.decide("adopt", candidate)).rejects.toThrow();
    expect((await f.run(candidate.id)).phase).toBe("rejected");
    await f.experiment();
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
      await expect(f.decide("adopt", candidate)).rejects.toThrow();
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
