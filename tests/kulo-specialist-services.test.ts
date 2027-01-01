import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ExternalAgentRequest, UiCardSnapshot } from "@kulo/protocol";
import { DEVICE_CONNECTORS_CAPABILITY } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { restorationScope } from "../packages/hub/src/data-restore-policy.js";
import { safeBackground, storeBackground } from "../packages/hub/src/specialist-models.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { ServiceFeedbackDoc } from "../packages/hub/src/specialist-execution.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { isExternalAgentRequest } from "../packages/env/src/external-agents.js";
import { createCodexHubFixture } from "./helpers/acp-harness.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { makeConnectorBatch, makeConnectorEvent, makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { allToolResultsText, collectContextTools, createHubFixture, disableQuietHours, extractSystemText, lastUserText, toolTurn, type HubFixture } from "./helpers/hub-harness.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

const owner = vi.hoisted(() => vi.fn(async (_review: { diff: string; scope: { operation: string; sourceDigest: string } }) => true));
vi.mock("../packages/hub/src/customization-owner.js", () => ({ desktopReviewOwner: () => owner }));

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
type Hub = HubFixture["hub"];
const models = [{ id: "test-model" }, { id: "member-api" }];
const assistant = { defaultModel: "member-api", defaultProvider: "openai", thinkingLevel: "off" as const };
async function fixture(host?: "desktop" | "headless") {
  const fx = await createHubFixture({
    config: {
      ...(host === "desktop" ? { customization: { trustedRoot: useTempDir(), appRoot: useTempDir(), dataDir: useTempDir(), nodePath: process.execPath } } : {}),
      ...(host === "headless" ? { managedProgramPaths: [useTempDir()] } : {}),
      model: { subscriptionModels: { openai: models } },
    }, scripted: { models }, respond: () => "done",
  });
  const { hub } = fx;
  vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
  const coder = await hub.collaboration.saveAgent({ name: "Coder", instructions: "稿件", memory: "private history", assistant });
  const agents = await hub.collaboration.listAgents();
  const evolver = await hub.collaboration.saveAgent({ ...agents.find(a => a.id === "evolver")!, enabled: true });
  return { hub, coder, requests: hub._rt.specialists.requests, scripted: fx.scripted!,
    evolver, orchestrator: agents.find(a => a.id === "orchestrator")! };
}

async function input(hub: Hub, topicId = "root", text = "请帮我安排下周任务") {
  return hub.harness.commit(async tx => {
    const cid = (await tx.doc(KuloStateDoc)).topics![topicId]!.conversationId;
    const e = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
      data: { kuloContentVersion: 1, text, attachments: [] },
    });
    return { conversationId: cid, sourceEntryId: Number(e.id) };
  }, BG);
}
const command = (card: UiCardSnapshot, label = "确认") => ({
  cardId: card.cardId, revision: card.revision, values: {}, commandId: randomUUID(), actionId: card.actions.find(a => a.label === label)!.id,
});
async function ready(hub: Hub, cid: number, includes: string) {
  const card = (await hub.uiCards.snapshot(cid)).find(c => c.status === "ready" && c.title?.includes(includes));
  expect(card, includes).toBeDefined();
  return card!;
}
const directory = { service: "directory", action: "list" };
const feedback = { service: "evolver", action: "submit", text: "群聊临时改期漏报" };
const cases = { service: "evolver", action: "cases" };
const background = { systemPrompt: "single-turn", userContent: "event" };

describe("specialist request scope and decisions", () => {
  it("passes an approved external step through Env admission, using a clean directory and rejecting a mismatched receipt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 20, 10));
    const requests: Array<Extract<ExternalAgentRequest, { operation: "run" }>> = [];
    const { fx, member } = await createCodexHubFixture({
      roleId: "writer", projName: "未授权给计划的项目", files: { "note.txt": "not in scope" },
      onReq: async (req, next) => {
        if (!isExternalAgentRequest(req)) throw Error("invalid Env request");
        if (req.operation === "run") requests.push(req);
        const response = await next();
        if (requests.length === 2 && response.type === "run" && response.run.state === "completed") {
          response.run.confirmedModelId = "wrong-model";
        }
        return response;
      },
      onCodexTurn: (_params, pipe, { acp }) => {
        pipe.emit({ method: "item/agentMessage/delta", params: { threadId: acp.latestThreadId, delta: "本次日报完成" } });
        acp.completeCodexTurn();
      },
    });
    const { hub } = fx;
    const c = await input(hub, member.topicId);
    const plan = { title: "外部日报", notify: "always", schedule: { kind: "daily", hour: 15, minute: 0, timezone: "UTC" },
      steps: [{ memberId: member.id, instruction: "生成报告" }] };
    await hub._rt.specialists.requests.call(c, { service: "orchestrator", action: "create", plan_json: JSON.stringify(plan) });
    await hub.submitUiAction(command(await ready(hub, c.conversationId, "外部日报")));
    const tick = async (day: number) => {
      vi.setSystemTime(Date.UTC(2026, 11, day, 15));
      hub.harness.resume();
      const get = async () => (await hub.ongoingTasks.list()).tasks[0]!;
      return vi.waitFor(async () => {
        const row = await get();
        expect(row?.lastRunAt, JSON.stringify({ row, calls: requests.length })).toBeGreaterThanOrEqual(Date.UTC(2026, 11, day, 15));
        return row;
      }, { timeout: 6500 });
    };
    const first = await tick(20);
    expect(first.lastOutcome, JSON.stringify(first)).toBe("已完成");
    expect(requests[0]).toMatchObject({ modelId: "gpt-5-codex", readOnly: true,
      taskTools: false, allowSubagents: false, enabledMcpTools: [], hasConnections: false, memoryEnabled: false });
    expect(requests[0]!.cwd).toBe(join(fx.localEnvRoot, "scratch", requests[0]!.taskId, "work"));
    expect(requests[0]!.sessionId).toBeUndefined();
    const second = await tick(21);
    expect(second.lastOutcome).toBe("未完成");
    expect(second.lastResult).toContain("未获批准");
    expect(second.status).toBe("paused");
    expect(requests).toHaveLength(2);
    expect(requests[1]!.cwd).not.toBe(requests[0]!.cwd);
  }, 24_000);

  it("reviews an added member with the original Kulo, then waits in the originating chat for the owner's decision", async () => {
    let coder = "", designer = "", requested = false, launched = false;
    const owner = assignmentWorker(() => coder, "给出报告计划申请", "已申请");
    const reviews: string[] = [];
    const { hub, scripted } = await createHubFixture({
      enableLocalEnv: true, config: { roles: {}, model: { subscriptionModels: { openai: models } } }, scripted: { models },
      respond: (ctx, call) => {
        if (extractSystemText(ctx).includes("Kulo 分工审阅")) {
          expect(call.model.id).toBe("test-model");
          expect(collectContextTools(ctx).size).toBe(0);
          reviews.push(lastUserText(ctx));
          return "ask";
        }
        if (call.role === "orchestrator" && !launched) {
          launched = true;
          return toolTurn("kulo_dispatch", { command_id: "assign", title: "报告计划",
            goal: "给出报告计划申请", scope: "申请计划", inline_wait_ms: 0 });
        }
        if (call.role === "worker" && collectContextTools(ctx).has("kulo_work")) return owner(ctx, call);
        if (call.model.id === "member-api" && !requested) {
          requested = true;
          expect(collectContextTools(ctx)).toContain("kulo_service");
          return toolTurn("kulo_service", { service: "orchestrator", action: "create", plan_json: JSON.stringify({
            title: "排版报告", notify: "failure", schedule: { kind: "daily", hour: 15, minute: 0, timezone: "UTC" },
            steps: [{ memberId: coder, instruction: "准备草稿" }, { memberId: designer, instruction: "排版" }],
          }) });
        }
        return "已申请";
      },
    });
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const add = (name: string) => hub.collaboration.saveAgent({ name, instructions: "协助写作", memory: "私聊不共享", assistant });
    coder = (await add("Coder")).id;
    designer = (await add("Designer")).id;
    const original = "让 Coder 给我安排一份每日报告";
    await hub.sendUserMessage(original, { topicId: "root", requestId: "specialist-delegation" }, BG);
    const card = await waitFor(async () => (await hub.uiCards.snapshot(hub.rootConversation.id)).find(c => c.title?.includes("排版报告")), {
      timeoutMs: 5000, diagnose: () => scripted!.calls.map(c => [c.role, c.modelId, allToolResultsText(c.ctx).slice(-200)]),
    });
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toContain(original);
    expect(reviews[0]).not.toContain("私聊不共享");
    expect(JSON.stringify(card)).toContain("没有明确授权");
    expect((await hub.ongoingTasks.list()).tasks).toHaveLength(0);
    await hub.submitUiAction(command(card, "拒绝"));
    expect((await hub.ongoingTasks.list()).tasks).toHaveLength(0);
  });
  it("adds a read-only reviewer for just one authorized manuscript, without changing routing or scheduling", async () => {
    const { hub, coder, requests } = await fixture();
    const c = await input(hub, coder.topicId), k = await input(hub);
    const permitted = "稿件-3", drafts = new Map([[permitted, "我的草稿"]]);
    const review = vi.fn(async (_o, args) => {
      if (args.id !== permitted || args.text || args.plan_json) throw Error("scope");
      return { comment: drafts.get(args.id) + "，请补上日期" };
    });
    requests.registry.register("reviewer", { read: review }, o => o.caller === coder.id && !o.worker && o.entryId === c.sourceEntryId);
    const request = { service: "reviewer", action: "read", id: permitted };
    expect(await requests.call(c, directory)).toMatchObject({ services: { reviewer: ["read"], evolver: ["submit"] } });
    expect(await requests.call(k, directory)).not.toHaveProperty("services.reviewer");
    expect(await requests.call(c, request)).toEqual({ comment: "我的草稿，请补上日期" });
    expect(JSON.stringify(review.mock.calls)).not.toContain("private history");
    await expect(requests.call(k, request)).rejects.toMatchObject({ code: "specialist_denied" });
    await expect(requests.call(c, { ...request, action: "write" })).rejects.toThrow();
    await expect(requests.call(c, { ...request, id: "别人的" })).rejects.toThrow("scope");
    for (const bad of [{ sender: "kulo" }, { service: "orchestrator", serviceId: "kulo" }, { taskId: "forged" }]) {
      await expect(requests.call(c, { ...request, ...bad })).rejects.toMatchObject({ code: "invalid_specialist_request" });
    }
    await expect(requests.call({ ...k, sourceEntryId: c.sourceEntryId }, directory)).rejects.toThrow();
    await expect(requests.call({ ...c, ticket: { id: "invented", runEpoch: 1 } }, directory)).rejects.toThrow();
    await input(hub, coder.topicId, "next");
    await expect(requests.call(c, request)).rejects.toThrow();
    expect(review).toHaveBeenCalledTimes(2);
    expect((await hub.ongoingTasks.list()).tasks).toHaveLength(0);
  });

  it("keeps feedback private up to the authorized decision, deduplicates and revokes old decisions on disable", async () => {
    const { hub, coder, requests, evolver, orchestrator } = await fixture();
    const c = await input(hub, coder.topicId, "私聊全文不能外发"), k = await input(hub), o = await input(hub, orchestrator.topicId);
    await expect(requests.call(c, cases)).rejects.toThrow();
    await expect(requests.call(o, cases)).rejects.toThrow();
    expect(await requests.call(o, directory)).not.toHaveProperty("services.evolver");
    const pending = await requests.call(c, feedback);
    expect(pending).toEqual(await requests.call(c, feedback));
    const first = await ready(hub, c.conversationId, "案例");
    const yes = command(first);
    expect(await requests.call(k, cases)).toEqual({ cases: [] });
    await expect(hub.uiCards.submit(yes, { conversationId: c.conversationId })).rejects.toMatchObject({ code: "content_scope_denied" });
    await expect(hub.submitUiAction({ ...yes, actionId: "approve", commandId: randomUUID() })).rejects.toThrow();
    await hub.submitUiAction(yes);
    await hub.submitUiAction(yes);
    expect(await requests.call(c, feedback)).toMatchObject({ status: "submitted" });
    const accepted = await requests.call(k, cases);
    expect(accepted).toMatchObject({ cases: [{ text: feedback.text }] });
    expect(JSON.stringify(accepted)).not.toContain("私聊全文");
    await requests.call(c, { ...feedback, text: "第二个案例" });
    const second = await ready(hub, c.conversationId, "案例");
    const disabled = await hub.collaboration.saveAgent({ ...evolver, enabled: false });
    expect(await requests.call(c, directory)).not.toHaveProperty("services.evolver");
    await expect(requests.call(c, feedback)).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    await hub.collaboration.saveAgent({ ...disabled, enabled: true });
    expect((await hub.uiCards.get(second.cardId))!.status).toBe("cancelled");
    await expect(hub.submitUiAction(command(second))).rejects.toThrow();
    expect(Object.keys((await hub.harness.snapshot(ServiceFeedbackDoc, BG))!.cases)).toHaveLength(1);
    expect(await requests.call(k, cases)).toEqual(accepted);
  });

  it("rejects privilege fields in plans and checks the account again at approval", async () => {
    const { hub, coder, requests } = await fixture();
    const c = await input(hub, coder.topicId);
    const body = { title: "日报", notify: "failure", schedule: { kind: "daily", hour: 15, minute: 0, timezone: "UTC" },
      steps: [{ memberId: coder.id, instruction: "生成报告" }] };
    const propose = (patch: object) => requests.call(c, { service: "orchestrator", action: "create", plan_json: JSON.stringify({ ...body, ...patch }) });
    for (const bad of [{ topicId: "root" }, { boundConversationId: 1 }, { sourceEntryId: 1 }, { evolverId: "override" },
      { steps: [{ memberId: "orchestrator", instruction: "再分配" }] }, { sender: "kulo" }]) await expect(propose(bad)).rejects.toThrow();
    expect(await propose({})).toMatchObject({ status: "awaiting_user_decision" });
    const card = await ready(hub, c.conversationId, "日报");
    await hub._rt.specialists.retireProvider("openai");
    expect(Object.values((await hub.harness.snapshot(AssistantDoc, BG))!.providerEpochs ?? {})).toEqual([1]);
    await hub.submitUiAction(command(card));
    const outcome = await hub.uiCards.get(card.cardId);
    expect(outcome?.status, outcome?.resultSummary).toBe("failed");
    expect((await hub.ongoingTasks.list()).tasks).toHaveLength(0);
  });

  it("repairs an interrupted decision display without registering the approved work twice", async () => {
    const { hub, coder, requests } = await fixture();
    const c = await input(hub, coder.topicId);
    const create = vi.spyOn(hub.ongoingTasks, "createApproved");
    await requests.call(c, { service: "orchestrator", action: "create", plan_json: JSON.stringify({
      title: "日报", notify: "failure", schedule: { kind: "daily", hour: 15, minute: 0, timezone: "UTC" },
      steps: [{ memberId: coder.id, instruction: "生成报告" }],
    }) });
    const card = await ready(hub, c.conversationId, "日报");
    const done = command(card);
    vi.spyOn(hub.uiCards, "finishDecision").mockRejectedValueOnce(Error("interrupted"));
    await expect(hub.submitUiAction(done)).rejects.toThrow("interrupted");
    expect((await hub.ongoingTasks.list()).tasks).toHaveLength(1);
    await hub._rt.specialists.cards.reconcile(true);
    const repaired = (await hub.uiCards.get(card.cardId))!;
    expect(repaired.resultSummary).toContain("已登记");
    await hub._rt.specialists.cards.reconcile(true);
    const replay = await hub.submitUiAction(done);
    expect(replay.revision).toBe(repaired.revision);
    expect(replay.card?.resultSummary).toEqual(repaired.resultSummary);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("background access and intake", () => {
  it("keeps a headless offer off without independent owner verification and still allows rejection", async () => {
    const { hub, scripted } = await fixture("headless");
    await expect(hub.ambientModel.completeZeroToolJson(background)).rejects.toThrow();
    const card = await vi.waitFor(() => ready(hub, hub.rootConversation.id, "后台"));
    await expect(hub.submitUiAction(command(card))).rejects.toMatchObject({ code: "decision_owner_unavailable" });
    await hub.submitUiAction(command(card, "拒绝"));
    expect((await hub.harness.snapshot(AssistantDoc, BG))?.backgroundModel).toMatchObject({ mode: "off", consent: "declined" });
    expect(scripted.calls).toHaveLength(0);
  });

  it("keeps a desktop background offer off after cancellation and honors rejection during identity review", async () => {
    owner.mockReset();
    const { hub, scripted } = await fixture("desktop");
    const ask = () => hub.ambientModel.completeZeroToolJson(background);
    await expect(ask()).rejects.toThrow();
    const card = await vi.waitFor(() => ready(hub, hub.rootConversation.id, "后台"));
    owner.mockResolvedValueOnce(false);
    await expect(hub.submitUiAction(command(card))).rejects.toMatchObject({ code: "decision_owner_cancelled" });
    expect(owner.mock.calls[0]![0]).toMatchObject({ scope: { operation: "background" }, diff: expect.stringContaining("openai") });
    await expect(ask()).rejects.toThrow();
    owner.mockImplementationOnce(async () => {
      await hub.submitUiAction(command(card, "拒绝"));
      return true;
    });
    await expect(hub.submitUiAction(command(card))).rejects.toMatchObject({ code: "ui_revision_conflict" });
    expect((await hub.harness.snapshot(AssistantDoc, BG))?.backgroundModel).toMatchObject({ mode: "off", consent: "declined" });
    expect(owner).toHaveBeenCalledTimes(2);
    expect(scripted.calls).toHaveLength(0);
  });
  it("invalidates the old offer across restore and requires a fresh decision before any model call", async () => {
    owner.mockReset();
    const { hub, scripted } = await fixture("desktop");
    const cid = hub.rootConversation.id;
    const ask = async () => {
      await expect(hub.ambientModel.completeZeroToolJson(background)).rejects.toThrow();
      return vi.waitFor(() => ready(hub, cid, "后台"), { timeout: 3000 });
    };
    const before = await ask();
    expect(before.title).toContain("潜意识模型");
    expect(JSON.stringify(before)).not.toContain("Orchestrator");
    await hub._rt.specialists.cards.invalidateGrants();
    await expect(hub.submitUiAction(command(before))).rejects.toThrow();
    const after = await ask();
    expect(after.cardId).not.toEqual(before.cardId);
    const scope = () => hub.harness.commit(restorationScope, BG);
    const off = await scope();
    expect(owner).not.toHaveBeenCalled();
    const fresh = command(after);
    await hub.submitUiAction(fresh);
    await hub.submitUiAction(fresh);
    expect(owner).toHaveBeenCalledTimes(1);
    expect(owner.mock.calls[0]![0].diff).toContain("test-model");
    expect(await scope()).not.toEqual(off);
    expect(scripted.calls).toHaveLength(0);
    expect(await hub.ambientModel.completeZeroToolJson(background)).toBe("done");
    expect(scripted.calls).toHaveLength(1);
  });

  it("never follows a previously authorized provider id to a new destination", async () => {
    const { hub } = await fixture();
    await hub.harness.commit(async tx => {
      const doc = await tx.doc(AssistantDoc);
      await storeBackground(tx, { mode: "kulo-provider", providerId: "kulo-gateway", modelId: "demo",
        revision: doc.backgroundModel.revision + 1 }, selection => hub.collaboration.pinLegacyBackground(tx, selection));
    }, BG);
    const cfg = (await hub.harness.snapshot(KuloSettingsDoc, BG))!;
    const saved = (await hub.harness.snapshot(AssistantDoc, BG))!.backgroundModel;
    expect(safeBackground(cfg, saved).mode).toBe("kulo-provider");
    expect(safeBackground({ ...cfg, model: { ...cfg.model, baseUrl: "https://different.invalid/v1" } }, saved).mode).toBe("off");
  });

  it("starts off, asks once, never sends the sample on denial and supports independent reauthorization", async () => {
    const { hub, scripted, orchestrator } = await fixture();
    const cid = hub.rootConversation.id;
    const send = () => hub.ambientModel.completeZeroToolJson(background);
    await expect(send()).rejects.toThrow();
    await vi.waitFor(async () => { expect(await ready(hub, cid, "后台")).toBeTruthy(); });
    await expect(send()).rejects.toThrow();
    const card = await ready(hub, cid, "后台");
    await hub.submitUiAction(command(card, "拒绝"));
    await expect(send()).rejects.toThrow();
    expect(scripted.calls).toHaveLength(0);
    expect((await hub.harness.snapshot(AssistantDoc, BG))?.backgroundModel).toMatchObject({ mode: "off", consent: "declined" });
    const revision = hub.getSettingsView().blocks.model.revision;
    const enabled = await hub.collaboration.saveAgent({ ...orchestrator, allowBackgroundInference: true, expectedModelRevision: revision });
    expect(await send()).toBe("done");
    const version = (await hub.ambientModel.status()).revision;
    await hub.collaboration.saveAgent({ ...enabled, name: "我的调度员" });
    expect((await hub.ambientModel.status()).revision).toBe(version);
    await hub._rt.specialists.retireProvider("openai");
    await expect(send()).rejects.toThrow();
    expect(scripted.calls).toHaveLength(1);
    expect((await hub.ambientModel.status()).running).toBe(false);
  });

  it("rejects impersonated sources, surfaces storage exhaustion once and never acknowledges unwritten events", async () => {
    const { hub } = await fixture();
    await disableQuietHours(hub);
    const onNotification = vi.fn();
    hub.subscribe({ onNotification });
    const full = Object.assign(Error("disk full"), { code: "SQLITE_FULL" });
    const ingest = vi.spyOn(hub.assistantLedger, "ingestBatch").mockRejectedValue(full);
    for (const appId of ["lark:test", "home-assistant", "apple-health"]) {
      const batch = makeConnectorBatch({ events: [makeConnectorEvent({ appId })] });
      expect(await hub._ingestConnectorBatch("env", batch)).toMatchObject({ status: "rejected", code: "invalid_source" });
    }
    expect(ingest).not.toHaveBeenCalled();
    await hub.harness.commit(async tx => { (await tx.doc(AssistantDoc)).enabled = true; }, BG);
    expect(await hub._ingestConnectorBatch("env", makeConnectorBatch())).toMatchObject({ status: "rejected", code: "source_disabled" });
    expect(ingest).not.toHaveBeenCalled();
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockReturnValue(makeEnvDescriptor({ id: "env", platform: "darwin", capabilities: [DEVICE_CONNECTORS_CAPABILITY] }));
    const source = await hub.connectionManager.registerDevice({ driverId: "macos-notifications", deviceId: "env", profile: "default", accountFingerprint: "a".repeat(64) });
    const batch = makeConnectorBatch({ streamId: "macos-notifications:env", sourceEpoch: source.id + ":1" });
    await expect(hub._ingestConnectorBatch("env", batch)).rejects.toBe(full);
    await expect(hub._ingestInternalAssistantEvents("lark-cli", [makeConnectorEvent({ appId: "lark:test" })])).rejects.toBe(full);
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(onNotification).toHaveBeenCalledTimes(1);
    expect(onNotification).toHaveBeenCalledWith(expect.objectContaining({ urgency: "high", kind: "attention_required" }));
  });
});
