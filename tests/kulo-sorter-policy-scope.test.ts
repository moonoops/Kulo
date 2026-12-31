import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { expect, it, vi } from "vitest";
import { AssistantDoc, SORTER_BASELINE } from "../packages/hub/src/assistant-state.js";
import { canonicalFingerprint } from "../packages/hub/src/capability-helpers.js";
import { EvolverDoc } from "../packages/hub/src/evolver.js";
import { makeEvolverCard, sourceKey } from "../packages/hub/src/evolver-state.js";
import { SpecialistModels } from "../packages/hub/src/specialist-models.js";
import { applyExternalClientUpdate, KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { mockChatClient } from "./helpers/mock-external-worker.js";
import { configureFauxBackground, createHubFixture, extractSystemText, lastUserText, sendAndWait } from "./helpers/hub-harness.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";

const source = "sample.calendar";
const guidance = "日程有改期时提醒。";
const broader = guidance + "时间提前也提醒。";
async function adopted(pi = false) {
  let next = guidance;
  const answer = (system: string, user: string) => {
    const notify = (system.includes(guidance) && user.includes("changed")) || (system.includes(broader) && user.includes("early"));
    return JSON.stringify({ title: "日程", digest: "会议时间", category: "schedule", situationKey: "calendar",
      urgency: "normal", disposition: notify ? "notify_brain" : "archive", matchedRuleIds: [] });
  };
  const models = [{ id: "test-model" }, { id: "sorter", reasoning: true }, { id: "alternate" }];
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv: pi,
    config: { model: { subscriptionModels: { openai: models } } },
    scripted: { models, respond: q => {
      const system = extractSystemText(q);
      if (system.includes("Kulo event sorter")) return answer(system, lastUserText(q));
      if (system.includes("Improve only the short semantic guidance")) return JSON.stringify({ instructions: next });
      return JSON.stringify({ advice: "建议继续核对。" });
    } },
  });
  await configureFauxBackground(hub, "openai", "sorter");
  const rawEvolver = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
  await hub.collaboration.saveAgent({ ...rawEvolver, enabled: true });
  let piCalls = 0;
  const pinPi = async (verifiedAt: number) => {
    const c = mockChatClient("pi");
    c.verifiedAt = verifiedAt;
    c.models[0]!.id = "catalog/model";
    await hub.harness.commit(async tx => {
      const cfg = await tx.doc(KuloSettingsDoc);
      applyExternalClientUpdate(cfg, cfg.revisions.roles, c.id, c, "test");
    }, ctx);
    await hub.refreshLiveSettings();
    const { model, roles } = hub.getSettingsView().blocks;
    const a = (await hub.collaboration.listAgents()).find(a => a.id === "orchestrator")!;
    await hub.collaboration.saveAgent({ ...a, assistant: { defaultModel: "", thinkingLevel: "high",
      mainBrain: { provider: "acp:pi", modelId: "catalog/model", clientId: c.id, thinkingLevel: "high" } },
      allowBackgroundInference: true, expectedModelRevision: model.revision, expectedRolesRevision: roles.revision });
  };
  if (pi) {
    vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req) => {
      if (req.operation !== "model_complete") throw new Error("Unexpected operation");
      piCalls++;
      return { type: "model_completion", modelId: req.modelId, text: answer(req.systemPrompt, req.userContent) };
    });
    await pinPi(10);
  }
  await hub.configureAssistantNotifications({ enabled: true });
  const service = hub._rt.specialists.evolver;
  const cid = +hub.rootConversation.id;
  const record = async (body: string) => {
    const { inserted } = await hub.assistantLedger.ingestBatch("local", makeConnectorBatch({
      events: [makeConnectorEvent({ appId: source, appLabel: "日程", threadHint: body, body })],
    }), s => s);
    hub.assistantSorter.enqueue(inserted);
    await hub.assistantSorter.flushAll();
    return (await hub.assistantLedger.sorterHistory({ eventIds: [inserted[0]!.id] }))[0]!;
  };
  const doc = async () => (await hub.harness.snapshot(EvolverDoc, ctx))!;
  const previous = async (id: string) => (await doc()).runs[id]!;
  let cursor = 10;
  const feedback = async (body: string, expectedNotify: boolean) => {
    const row = await record(body);
    const plan = await service.propose(cid, cursor++, { action: "feedback", digestIds: [row.digest.id], expectedRuleIds: [], expectedNotify });
    if (!plan || typeof plan !== "object" || !("id" in plan) || typeof plan.id !== "string") throw new Error("Missing feedback");
    await service.decide({ ...makeEvolverCard(await previous(plan.id)), action: "authorize" });
  };
  const experiment = async (adopt = true) => {
    const proposal = await service.propose(cid, cursor++, { action: "experiment", appIds: [source], maxCalls: 8 });
    if (!proposal || typeof proposal !== "object" || !("id" in proposal) || typeof proposal.id !== "string") throw new Error("Missing trial");
    const id = proposal.id;
    const decide = async (action: "authorize" | "adopt" | "rollback") =>
      service.decide({ ...makeEvolverCard(await previous(id)), action });
    await decide("authorize");
    await service.drain();
    if (adopt) await decide("adopt");
    return { id, decide };
  };
  await feedback("control", false);
  await feedback("validation changed", true);
  await feedback("training changed", true);
  const { id, decide } = await experiment();
  const second = async (improve = true) => {
    await feedback("control two", false);
    await feedback("early", true);
    if (improve) next = broader;
    return experiment(improve);
  };
  const policy = () => service.getSorterPolicy(source);
  expect((await policy()).instructions).toBe(guidance);
  return { hub, service, id, cid, doc, record, policy, decide, calls: scripted!.calls, previous, second, pinPi, piCalls: () => piCalls };
}

it.each([false, true])("suppresses a result that reaches the card transaction after disabling Evolver (reopened=%s)", async reopened => {
  const { hub, policy, calls, second, previous, cid, id, decide } = await adopted();
  const ui = hub.uiCards, show = ui.show.bind(ui);
  let delayed: string | undefined;
  const change = async (enabled: boolean) => {
    const e = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    await hub.collaboration.saveAgent({ ...e, enabled });
  };
  const spy = vi.spyOn(ui, "show").mockImplementation(async (input, src, ...rest) => {
    if (input.title === "分拣复盘" && !delayed && JSON.stringify(input).includes("保留当前策略")) {
      delayed = src.callId;
      await change(false);
      if (reopened) await change(true);
    }
    return show(input, src, ...rest);
  });
  const late = await second(false);
  spy.mockRestore();
  expect(delayed).toBeTruthy();
  const count = calls.length;
  expect((await previous(late.id)).phase).toBe("unchanged");
  expect((await previous(id)).phase).toBe("adopted");
  expect((await policy()).instructions).toBe(guidance);
  expect(JSON.stringify(await ui.snapshot(cid))).not.toContain("未提出更合适的分拣说明");
  await decide("rollback");
  expect(await policy()).toEqual(SORTER_BASELINE);
  expect(calls).toHaveLength(count);
});

it("preserves owner notes and shared history through presentation changes, withdrawal from Kulo and reopening", async () => {
  const { hub, policy, calls, previous, cid, id, service } = await adopted();
  const store = hub.memoryRuntime.builtinMemory.store;
  const note = () => hub.identityFiles.read("proactive-preferences.md");
  await hub.identityFiles.saveProactivePreferences({ expected: (await note()).version,
    content: "- 日程改期时先和我确认。", summary: "手写偏好" });
  const written = await note();
  const saved = await store.retain({ callerRole: "router", bank: "private", scopeKind: "global", source: "tool",
    sourceId: "owner-note", evidenceLevel: "user_decision", category: "decision", content: "CalendarPalette orange" });
  const known = () => store.recall("CalendarPalette", { callerRole: "router", bank: "private" });
  const count = calls.length, before = await previous(id);
  const appearance = hub.getSettingsView().blocks.presentation;
  await hub.updateSettingsBlock("presentation", appearance.revision, { ...appearance.value, agentName: "日历搭档" });
  expect((await policy()).instructions).toBe(guidance);
  const reviewer = async () => (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
  await hub.collaboration.saveAgent({ ...await reviewer(), enabled: false });
  expect(await service.propose(cid, 130, { action: "status", id })).toMatchObject({
    enabled: false, runs: [{ id, current: true }],
  });
  await service.propose(cid, 131, { action: "rollback", id });
  const card = (await hub.uiCards.snapshot(cid)).find(c => c.status === "ready" && c.actions.some(a => a.label === "回退"))!;
  await hub.submitUiAction({ cardId: card.cardId, actionId: card.actions.find(a => a.label === "回退")!.id,
    commandId: "withdraw-from-kulo", revision: card.revision, values: {} });
  await hub.collaboration.saveAgent({ ...await reviewer(), enabled: true });
  expect(await policy()).toEqual(SORTER_BASELINE);
  expect(await previous(id)).toMatchObject({ phase: "rolled-back", attempts: before.attempts, observations: before.observations });
  expect(await note()).toMatchObject({ version: written.version, content: written.content });
  expect((await known()).map(r => r.id)).toEqual([saved.id]);
  expect(calls).toHaveLength(count);
});

it.each(["account", "endpoint", "effort", "model", "source"])("never carries an adopted instruction to another %s", async change => {
  const { hub, policy, calls, previous, id } = await adopted();
  const paid = calls.length;
  if (change === "account") await hub.harness.commit(async tx => {
    const d = await tx.doc(AssistantDoc);
    d.providerEpochs = { [canonicalFingerprint("openai")]: 42 };
  }, ctx);
  if (change === "endpoint") {
    const direct = hub.ambientModel.requireDirect.bind(hub.ambientModel);
    vi.spyOn(hub.ambientModel, "requireDirect").mockImplementation(async (provider, model) =>
      ({ ...await direct(provider, model), baseUrl: "https://alternate.invalid/model" }));
  }
  if (change === "effort") {
    const agent = (await hub.collaboration.listAgents()).find(a => a.id === "orchestrator")!;
    await hub.collaboration.saveAgent({ ...agent, assistant: { ...agent.assistant!, thinkingLevel: "high" } });
  }
  if (change === "model") await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "alternate" });
  if (change === "source") await hub.harness.commit(async tx => {
    (await tx.doc(AssistantDoc)).mutedApps.push(source);
  }, ctx);
  expect(await policy()).toEqual(SORTER_BASELINE);
  expect((await previous(id)).candidate?.instructions).toBe(guidance);
  expect(calls).toHaveLength(paid);
});

it.each(["before preparation", "after preparation"])("blocks a revoked policy %s and never counts a denied call as a result", async when => {
  const { hub, record, decide, calls } = await adopted();
  const paid = calls.length;
  const complete = hub.ambientModel.completeZeroToolJson.bind(hub.ambientModel);
  vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementationOnce(async input => {
    if (when === "after preparation") return complete({ ...input, beforeSend: async () => {
      await input.beforeSend?.();
      await decide("rollback");
    } });
    await decide("rollback");
    return complete(input);
  });
  const result = await record("later changed");
  expect(calls).toHaveLength(paid);
  expect(result.outcome).toBe("unresolved");
  expect(result.decision.rulesOnly).toBe(true);
  expect(result.decision.modelVersion).toBeUndefined();
});

it("keeps an approved decision offline or during a rename, and retires it on a Pi client verification change", async () => {
  const { hub, policy, previous, id, calls, piCalls, pinPi } = await adopted(true);
  const count = calls.length, started = piCalls();
  expect(started).toBe(9);
  const status = vi.spyOn(hub.ambientModel, "status");
  const original = await hub.ambientModel.status();
  status.mockResolvedValueOnce({ ...original, running: false });
  expect(await policy()).toEqual(SORTER_BASELINE);
  expect((await previous(id)).phase).toBe("adopted");
  const reviewer = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
  await hub.collaboration.saveAgent({ ...reviewer, name: "Review" });
  expect((await policy()).instructions).toBe(guidance);
  await pinPi(20);
  expect(await policy()).toEqual(SORTER_BASELINE);
  expect(calls).toHaveLength(count);
  expect(piCalls()).toBe(started);
});

it("migrates an exact legacy three-role proof, retains the existing rollback and leaves history intact", async () => {
  const { hub, policy, calls, id, previous, doc, service, cid } = await adopted();
  const count = calls.length;
  const before = await previous(id);
  const target = await new SpecialistModels(hub.harness, hub.ambientModel).getOrchestratorVersion(true);
  expect(target?.legacy?.bindingKey).toBeTruthy();
  await hub.harness.commit(async tx => { (await tx.doc(EvolverDoc)).runs[id]!.models = target!.legacy!; }, ctx);
  const legacy = await previous(id), originalCard = makeEvolverCard(legacy);
  expect(await service.propose(cid, 110, { action: "status", id })).toMatchObject({ runs: [{ id, current: true }] });
  expect((await doc()).verifiedSorters).toBeUndefined();
  expect((await policy()).instructions).toBe(guidance);
  const after = await previous(id);
  expect((await doc()).verifiedSorters?.[id]).toEqual({ key: target!.sorterBindingKey, proof: originalCard.proof });
  expect(after).toEqual(legacy);
  expect(after.revision).toBe(before.revision);
  expect(after.transitions).toEqual(before.transitions);
  const a = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
  await hub.collaboration.saveAgent({ ...a, enabled: false });
  expect((await policy()).instructions).toBe(guidance);
  await service.decide({ ...originalCard, action: "rollback" });
  expect((await doc()).verifiedSorters?.[id]).toBeUndefined();
  expect(await policy()).toEqual(SORTER_BASELINE);
  expect(calls).toHaveLength(count);
});

it("checks an older direct receipt against the separate thinking-level binding before migrating it", async () => {
  const { hub, policy, calls, id, previous, decide } = await adopted();
  const count = calls.length;
  const resolver = new SpecialistModels(hub.harness, hub.ambientModel);
  const old = await resolver.getOrchestratorVersion(true);
  await hub.harness.commit(async tx => { (await tx.doc(EvolverDoc)).runs[id]!.models = old!.legacy!; }, ctx);
  const agent = (await hub.collaboration.listAgents()).find(a => a.id === "orchestrator")!;
  await hub.collaboration.saveAgent({ ...agent, assistant: { ...agent.assistant!, thinkingLevel: "high" } });
  const now = await resolver.getOrchestratorVersion(true);
  expect(now?.legacy?.bindingKey).toBe(old?.legacy?.bindingKey);
  expect(now?.legacyBinding).not.toBe(old?.legacyBinding);
  expect(await policy()).toEqual(SORTER_BASELINE);
  expect((await previous(id)).models?.sorterBindingKey).toBeUndefined();
  await decide("rollback");
  expect(calls).toHaveLength(count);
});

it("keeps an unverified historical adoption available for rollback, but out of sorting and both trial entrances", async () => {
  const { hub, service, id, cid, policy, calls, previous, decide } = await adopted();
  const request = await sendAndWait(hub, "我想每天复盘日程分拣。", { requestId: "schedule" });
  const count = calls.length;
  const schedule = await service.propose(cid, +request.entry!, { action: "schedule", appIds: [source], maxCalls: 8,
    schedule: { kind: "daily", hour: 15, minute: 0, timezone: "Asia/Shanghai" } });
  if (!schedule || typeof schedule !== "object" || !("id" in schedule) || typeof schedule.id !== "string") throw new Error("Missing schedule");
  const planId = schedule.id;
  await service.decide({ ...makeEvolverCard(await previous(planId)), action: "authorize" });
  await hub.harness.commit(async tx => {
    const model = (await tx.doc(EvolverDoc)).runs[id]!.models!;
    delete model.sorterBindingKey;
    delete model.bindingKey;
  }, ctx);
  expect(await policy()).toEqual(SORTER_BASELINE);
  expect((await previous(id)).phase).toBe("adopted");
  expect(await service.propose(cid, 120, { action: "status", id })).toMatchObject({
    runs: [{ id, phase: "adopted", current: false }],
  });
  await expect(service.propose(cid, 121, { action: "experiment", appIds: [source] })).rejects.toMatchObject({ code: "evolver_conflict" });
  await expect(service.periodic(planId, "scheduled")).rejects.toMatchObject({ code: "evolver_conflict" });
  await decide("rollback");
  expect((await previous(id)).phase).toBe("rolled-back");
  expect(calls).toHaveLength(count);
});

it.each(["account", "rollback"])("rechecks the selected baseline in the proposal transaction after a concurrent %s change", async change => {
  const { hub, service, cid, calls, decide, doc } = await adopted();
  const count = calls.length, read = service.getSorterPolicy, originalRuns = Object.keys((await doc()).runs);
  vi.spyOn(service, "getSorterPolicy").mockImplementationOnce(async app => {
    const selected = await read(app);
    if (change === "rollback") await decide("rollback");
    else await hub.harness.commit(async tx => {
      (await tx.doc(AssistantDoc)).providerEpochs = { [canonicalFingerprint("openai")]: 5 };
    }, ctx);
    return selected;
  });
  await expect(service.propose(cid, 123, { action: "experiment", appIds: [source] })).rejects.toMatchObject({ code: "evolver_conflict" });
  expect(Object.keys((await doc()).runs)).toEqual(originalRuns);
  expect(calls).toHaveLength(count);
});

it.each([false, true])("rechecks the live destination instead of trusting an older version during rollback (changed=%s)", async changed => {
  const { hub, second, id, doc, policy, calls } = await adopted();
  const current = await second();
  expect((await policy()).instructions).toBe(broader);
  const count = calls.length;
  if (changed) await hub.harness.commit(async tx => {
    (await tx.doc(AssistantDoc)).providerEpochs = { [canonicalFingerprint("openai")]: 1 };
  }, ctx);
  await current.decide("rollback");
  expect((await doc()).active[sourceKey(source)]).toBe(changed ? undefined : id);
  expect((await policy()).instructions).toBe(changed ? SORTER_BASELINE.instructions : guidance);
  expect(calls).toHaveLength(count);
});

it("discards a late classification after explicit rollback without making a second inference", async () => {
  const { hub, record, decide, calls } = await adopted();
  const count = calls.length;
  const complete = hub.ambientModel.completeZeroToolJson.bind(hub.ambientModel);
  vi.spyOn(hub.ambientModel, "completeZeroToolJson").mockImplementationOnce(async input => {
    const answer = await complete(input);
    await decide("rollback");
    return answer;
  });
  const result = await record("late changed");
  expect(calls).toHaveLength(count + 1);
  expect(result.outcome).toBe("unresolved");
  expect(result.decision.rulesOnly).toBe(true);
  expect(result.decision.modelVersion).toBe("openai/sorter");
});
