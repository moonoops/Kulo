import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, createRegistry, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { LarkConnectorService, type LarkExecRunner } from "../packages/hub/src/connectors/lark-connector.js";
import { pauseRestoredAutomation, restorationScope } from "../packages/hub/src/data-restore-policy.js";
import { KuloMainCheckinsDoc, MainCheckinScheduler } from "../packages/hub/src/main-checkin-scheduler.js";
import { OngoingTasks } from "../packages/hub/src/ongoing-tasks.js";
import type { ApprovedRecurringPlan, RecurringHost } from "../packages/hub/src/recurring-plan.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { computeNextRepeatRunAt } from "../packages/hub/src/ticket-dispatch.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { recurringInput } from "../packages/hub/src/workspace-workflow.js";
import { allToolResults, allToolResultsText, allUserText, createHubFixture, extractSystemText, sendAndWait, toolTurn } from "./helpers/hub-harness.js";
import { createGate } from "./helpers/temp-env.js";

const day = (n: number, hour = 15) => Date.UTC(2026, 11, n, hour);
const clocks = { now: day(21, 10) };
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fakeLark() {
  const doc = { xml: "<title>测试日报</title>", revision: 1, auth: "test", messages: [] as unknown[],
    altered: false, partial: false, disconnected: false, unreadable: false, writes: [] as string[], hold: undefined as Promise<void> | undefined };
  const ok = (data: unknown) => ({ ok: true, stdout: JSON.stringify({ ok: true, data, identity: "user" }), stderr: "" });
  const runner: LarkExecRunner = vi.fn(async (_, args) => {
    if (args.includes("auth")) return ok({ appId: "app", identities: { user: { available: true, openId: doc.auth } } });
    if (args.includes("+chat-messages-list")) return ok({ messages: doc.messages, partial: doc.partial, has_more: false });
    if (args.includes("+fetch")) {
      if (doc.unreadable && doc.writes.length) throw Error("offline");
      return ok({ document: { document_id: "DocxA", revision_id: doc.revision, content: doc.xml } });
    }
    if (args.includes("+update")) {
      const value = (key: string) => args[args.indexOf("--" + key) + 1];
      if (value("command") !== "append" || value("doc") !== "DocxA" || Number(value("revision-id")) !== doc.revision) throw Error("wrong target");
      doc.xml += doc.altered ? "<p>其他内容</p>" : value("content");
      doc.revision++;
      doc.writes.push(value("content")!);
      if (doc.hold) await doc.hold;
      if (doc.disconnected) throw Error("connection lost after writing");
      return ok({ document: { revision_id: doc.revision }, result: "success", warnings: [] });
    }
    throw Error("unexpected command " + args[0]);
  });
  const lark = new LarkConnectorService({
    runner, persistedConfig: async () => ({ enabled: true, selectedProfiles: ["test"] }),
    saveConfig: async () => {}, onEvents: async () => {}, redact: s => s,
  });
  return { lark, doc, runner };
}

async function fixture(disk = false) {
  vi.useFakeTimers({ toFake: ["Date"] });
  clocks.now = day(21, 10);
  vi.setSystemTime(clocks.now);
  const { lark, doc, runner } = fakeLark();
  let harness!: Harness;
  const grants = new Map([["coder", "c"], ["designer", "d"]]);
  const execute = vi.fn<RecurringHost["execute"]>(async input => ({
    deliverable: input.memberId === "coder" ? "稿件 " + input.runId : "排版 " + input.material, cost: 0.2,
  }));
  const scheduler = new MainCheckinScheduler({
    get harness() { return harness; }, isClosed: () => false, isRecovering: () => false, canMutateState: () => true,
    now: () => clocks.now, redact: t => t, recurring: { grant: async (_tx, _plan, id) => grants.get(id), execute, lark,
      // The scheduler-only fixture models an explicitly shared account.
      handoff: async ({ material }) => ({ material: material!, restricted: false, assertCurrent: async () => {} }),
    },
  });
  const registry = createRegistry();
  registry.install(scheduler.extension);
  const dir = disk ? await mkdtemp(join(tmpdir(), "kulo-schedule-")) : "";
  const open = async () => Harness.open(await openNodeSqliteStorage(dir ? join(dir, "test.sqlite") : ":memory:"), { models: createModels(), registry,
    now: () => clocks.now, onWake: () => {} }, BG);
  harness = await open();
  closers.push(async () => { scheduler.close(); await harness.close(BG); await lark.close(); if (dir) await rm(dir, { recursive: true }); });
  let conversation = await harness.root(BG, { agent: { model: { provider: "openai", modelId: "fake" } } });
  const restart = async (mode?: "backup" | "restore") => {
    const latest = mode === "restore" && await harness.commit(restorationScope, BG);
    await harness.close(BG);
    if (mode === "backup") await copyFile(join(dir, "test.sqlite"), join(dir, "backup.sqlite"));
    if (mode === "restore") await copyFile(join(dir, "backup.sqlite"), join(dir, "test.sqlite"));
    harness = await open();
    conversation = await harness.root(BG);
    if (mode === "backup") return;
    if (mode === "restore") await harness.commit(async tx => {
      await pauseRestoredAutomation(tx, latest !== await restorationScope(tx));
    }, BG);
    await scheduler.reconcile();
    harness.resume();
  };
  const boundConversationId = Number(conversation.id);
  const sourceEntryId = await harness.commit(async tx => {
    const st = await tx.doc(KuloStateDoc);
    st.topics = { root: { id: "root", conversationId: boundConversationId, title: "测试", createdAt: clocks.now, updatedAt: clocks.now } };
    st.conversationToTopic = { [String(boundConversationId)]: "root" };
    (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["test"] };
    const entry = await tx.appendEntry(KuloUserEntry, conversation.id, {
      data: { kuloContentVersion: 1, text: "工作日三点更新日报，Designer 只参与今天。", attachments: [] },
    });
    return Number(entry.id);
  }, BG);
  const mutations = { enabled: true };
  const ongoing = new OngoingTasks({
    get harness() { return harness; }, scheduler, canMutate: () => mutations.enabled, changed: async () => {}, redact: t => t, isRelayPending: () => false,
    workerTask: undefined as never, stopDeps: () => { throw Error("unexpected ticket mutation"); },
    suppressWake: () => {}, abortRelay: async () => false,
  });
  const plan: ApprovedRecurringPlan = {
    requestId: "reqA", version: 1, topicId: "root", boundConversationId, sourceEntryId, title: "日报",
    schedule: { kind: "weekly", daysOfWeek: [1, 2, 3, 4, 5], hour: 15, minute: 0, timezone: "UTC" },
    steps: [{ memberId: "coder", instruction: "写日报" }, { memberId: "designer", instruction: "排版", once: true }],
    profile: "test", source: { kind: "lark", chatId: "oc_proj" }, target: { kind: "lark", documentId: "DocxA" }, notify: "failure",
  };
  const tick = (now: number) => { clocks.now = now; vi.setSystemTime(now); harness.resume(); };
  const row = async () => (await ongoing.list()).tasks[0]!;
  const saved = async () => Object.values((await harness.snapshot(KuloMainCheckinsDoc, BG))!.checkins)[0]!;
  const notes = async () => (await conversation.entries({}, 100, undefined, BG)).items.filter(ContentPublicationEntry.is);
  const history = async () => ongoing.approvedHistory((await row()).id, plan.topicId);
  const action = async (action: "resume" | "pause" | "reschedule" | "stop", at?: number) => {
    const { id, version } = await row();
    return ongoing.act({ id, version, action, ...(at ? { at } : {}) });
  };
  return { ongoing, scheduler, get harness() { return harness; }, plan, tick, doc, runner, execute, grants, row, saved, notes, history, restart, mutations, action };
}

describe("approved scheduled member work", () => {
  it("keeps the bound recurring plan live when only a different Lark connection is removed", async () => {
    const f = await fixture();
    await f.ongoing.createApproved(f.plan);
    expect(await f.ongoing.revoke({ source: "lark", profiles: ["other"] })).toBe(0);
    expect((await f.row()).status).toBe("active");
    expect(await f.ongoing.revoke({ source: "lark", profiles: ["test"] })).toBe(1);
    expect((await f.row()).status).toBe("paused");
    expect(f.doc.writes).toEqual([]);
  });

  it("runs a confirmed plan from Coder's chat on the bound models and publishes only failures to that chat", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(day(21, 10));
    const models = [{ id: "test-model" }, { id: "coder-api" }, { id: "designer-api" }];
    let coderId = "", designerId = "", n = 0;
    const fx = await createHubFixture({
      config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } },
      scripted: { models }, enableLocalEnv: false,
      respond: (ctx, call) => {
        if (extractSystemText(ctx).includes("私有连接材料交接")) return JSON.stringify({ material: "需求标记 XQ73，增加离线检索。" });
        if (extractSystemText(ctx).includes("已批准的计划里执行一个独立步骤")) {
          return call.model.id === "designer-api" ? "排版稿" : "初稿 " + (++n);
        }
        if (allToolResults(ctx, "kulo_service").length) return "等待确认。";
        return toolTurn("kulo_service", {
          service: "orchestrator", action: "create", plan_json: JSON.stringify({
            title: "产品日报", notify: "failure", profile: "test",
            schedule: { kind: "weekly", daysOfWeek: [1, 2, 3, 4, 5], hour: 15, minute: 0, timezone: "UTC" },
            steps: [{ memberId: coderId, instruction: "整理群增量，空结果照常交稿" }, { memberId: designerId, instruction: "排版", once: true }],
            source: { kind: "lark", chatId: "oc_proj" }, target: { kind: "lark", documentId: "DocxA" },
          }),
        }, "request-daily");
      },
    });
    const { hub } = fx;
    const { lark, doc } = fakeLark();
    closers.push(() => lark.close());
    vi.spyOn(hub._rt.models, "checkAuth").mockImplementation(async () => ({ type: "oauth" as const }));
    vi.spyOn(hub.larkConnector, "recurringAccount").mockImplementation(lark.recurringAccount.bind(lark));
    vi.spyOn(hub.larkConnector, "recurringAccess").mockImplementation(lark.recurringAccess.bind(lark));
    await hub.harness.commit(async tx => {
      (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["test"] };
    }, BG);
    doc.disconnected = true;
    doc.messages = [{ chat_id: "oc_proj", message_id: "m", create_time: day(21, 14), sender_name: "无关人名 RL27",
      content: "原文标记 RAW82，需求标记 XQ73，增加离线检索。\n附件：保密简历 ATTACH93" }];
    const save = (name: string) => hub.collaboration.saveAgent({
      name, memory: "private-note-" + name, instructions: "duty-" + name,
      assistant: { defaultProvider: "openai", defaultModel: name.toLowerCase() + "-api", thinkingLevel: "off" },
    });
    const coder = await save("Coder"), designer = await save("Designer");
    coderId = coder.id;
    designerId = designer.id;
    const topicId = coder.topicId;
    await sendAndWait(hub, "工作日 UTC 三点整理产品群，没消息也交稿，今天请 Designer 排版。写入日报，仅失败提醒。", {
      topicId, requestId: "daily-review",
    });
    const conversationId = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![topicId]!.conversationId;
    const card = (await hub.uiCards.snapshot(conversationId)).find(c => c.actions.some(a => a.label === "确认"));
    expect(card, fx.scripted!.calls.map(c => allToolResultsText(c.ctx)).join("\n")).toBeDefined();
    expect(JSON.stringify(card)).toContain("仅首轮");
    expect(JSON.stringify(card)).toContain("DocxA");
    expect((await hub.ongoingTasks.list()).tasks).toHaveLength(0);
    expect(doc.writes).toHaveLength(0);
    const confirm = { cardId: card!.cardId, revision: card!.revision, actionId: card!.actions.find(a => a.label === "确认")!.id,
      values: {}, commandId: "daily-approve" };
    const decision = await hub.submitUiAction(confirm);
    const plans = async () => (await hub.ongoingTasks.list()).tasks;
    expect(await plans(), JSON.stringify(decision)).toHaveLength(1);
    await hub.submitUiAction(confirm);
    expect(await plans()).toHaveLength(1);
    const row = (await plans())[0]!;
    expect(row).toMatchObject({ title: "产品日报", topicId, nextRunAt: day(21) });
    const messages = async (id: string) => (await hub.getTopicView(id, BG)).messages.map(m => m.text);
    const before = await messages(topicId);
    const tick = async (date: number) => {
      vi.setSystemTime(day(date));
      hub.harness.resume();
      await vi.waitFor(async () => expect((await plans())[0]?.nextRunAt).toBe(day(date + 1)), { timeout: 5000 });
    };
    await tick(21);
    const calls = () => fx.scripted!.calls.filter(c => extractSystemText(c.ctx).includes("已批准的计划里执行一个独立步骤"));
    expect(calls().map(c => c.modelId)).toEqual(["coder-api", "designer-api"]);
    const review = fx.scripted!.calls.filter(c => extractSystemText(c.ctx).includes("私有连接材料交接"));
    expect(review.map(c => c.modelId)).toEqual(["test-model"]);
    expect(allUserText(review[0]!.ctx)).toContain("RAW82");
    expect(allUserText(review[0]!.ctx)).not.toMatch(/RL27|ATTACH93|private-note|duty-Coder/);
    expect(allUserText(calls()[0]!.ctx)).toContain("XQ73");
    expect(JSON.stringify(calls())).not.toMatch(/RL27|RAW82|ATTACH93/);
    expect(JSON.parse(allUserText(calls()[1]!.ctx))).toEqual({ instruction: "排版", material: "初稿 1" });
    expect(JSON.stringify(calls())).not.toContain("private-note-");
    expect(JSON.stringify(calls()[1])).not.toContain("XQ73");
    expect(doc.writes).toEqual(["<p>排版稿</p>"]);
    await tick(22);
    expect(calls().map(c => c.modelId)).toEqual(["coder-api", "designer-api", "coder-api"]);
    expect(doc.writes).toEqual(["<p>排版稿</p>", "<p>初稿 2</p>"]);
    expect(await messages(topicId)).toEqual(before);
    const history = await hub.ongoingTasks.approvedHistory(row.id, topicId);
    expect(history).toMatchObject([
      { status: "completed", source: { count: 0 }, write: { verifiedRevision: 3 } },
      { status: "completed", source: { count: 1 }, write: { verifiedRevision: 2 } },
    ]);
    doc.partial = true;
    await tick(23);
    expect(calls()).toHaveLength(3);
    expect(doc.writes).toHaveLength(2);
    expect((await messages(topicId)).at(-1)).toContain("未完整同步");
    expect((await messages("root")).join("")).not.toContain("未完整同步");
    expect((await messages(designer.topicId)).join("")).not.toContain("未完整同步");
  }, 20_000);

  it("executes on an empty authorized window, passes only this draft to a once-only reviewer and verifies delivery after a disconnect", async () => {
    const f = await fixture();
    f.doc.disconnected = true;
    const created = await f.ongoing.createApproved(f.plan);
    expect(created.nextRunAt).toBe(day(21));
    expect((await f.ongoing.createApproved(f.plan)).id).toBe(created.id);
    expect((await f.ongoing.list()).tasks).toHaveLength(1);
    await expect(f.ongoing.createApproved({ ...f.plan, title: "被替换的申请" })).rejects.toThrow();
    f.tick(day(21));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(22)));
    expect(f.execute.mock.calls.map(([v]) => v.memberId)).toEqual(["coder", "designer"]);
    const [first, second] = f.execute.mock.calls.map(([v]) => v);
    expect(JSON.parse(first!.material!).messages).toEqual([]);
    expect(second!.material).toBe("稿件 " + first!.runId);
    expect(f.doc.writes).toEqual([expect.stringContaining("排版 稿件 " + first!.runId)]);
    expect(await f.notes()).toHaveLength(0);
    f.grants.delete("designer");
    f.tick(day(22));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(23)));
    expect(f.execute.mock.calls.map(([v]) => v.memberId)).toEqual(["coder", "designer", "coder"]);
    const third = f.execute.mock.calls[2]![0];
    expect(third.runId).not.toBe(first!.runId);
    expect(f.doc.writes[1]).toContain("稿件 " + third.runId);
    expect(third.material).not.toContain(first!.runId);
    expect(await f.notes()).toHaveLength(0);
    await f.scheduler.reconcile();
    expect(f.doc.writes).toHaveLength(2);
  });

  it("moves a single slot forward without also firing the old timer, and rejects stale versions and cross-period moves", async () => {
    const f = await fixture();
    const { id, version } = await f.ongoing.createApproved(f.plan);
    const move = (v: string, at: number) => f.ongoing.act({ id, version: v, action: "reschedule", at });
    await expect(move(version, day(22))).rejects.toThrow();
    await move(version, day(21, 11));
    await expect(move(version, day(21, 12))).rejects.toThrow();
    const changed = await f.row();
    expect(changed.nextRunAt).toBe(day(21, 11));
    f.tick(day(21, 11));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(22)));
    f.tick(day(21));
    await f.scheduler.reconcile();
    expect(f.doc.writes).toHaveLength(1);
    expect(await f.history()).toMatchObject([{ scheduledAt: day(21, 11), originalAt: day(21), status: "completed" }]);
    expect(computeNextRepeatRunAt({
      executeAt: day(21), nextRunAt: null, repeatEverySeconds: 86400, onceFor: day(21),
    }, day(21, 11))).toBe(day(22));
  });

  it("skips the first occurrence and never loans its review grant to another week", async () => {
    const f = await fixture();
    const { id, version } = await f.ongoing.createApproved(f.plan);
    await f.ongoing.act({ id, version, action: "skip" });
    expect((await f.row()).nextRunAt).toBe(day(22));
    f.grants.delete("designer");
    f.tick(day(22));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(23)));
    expect(f.execute.mock.calls.map(([s]) => s.memberId)).toEqual(["coder"]);
    expect(f.doc.writes).toHaveLength(1);
  });

  it("does not treat missing coverage as no messages, and preserves the unread window through recovery", async () => {
    const f = await fixture();
    await f.ongoing.createApproved(f.plan);
    f.doc.partial = true;
    f.tick(day(21));
    await vi.waitFor(async () => expect((await f.row()).lastOutcome).toBe("未完成"));
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.doc.writes).toHaveLength(0);
    expect(await f.notes()).toMatchObject([{ data: { fallbackText: expect.stringContaining("未完整同步") } }]);
    f.doc.partial = false;
    f.doc.messages = [{ chat_id: "oc_proj", message_id: "m", create_time: day(21, 14), content: "仅 Coder 可见的群原文" }];
    f.tick(day(22));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(23)));
    expect(f.execute.mock.calls[0]![0].material).toContain("仅 Coder 可见的群原文");
    expect(await f.notes()).toHaveLength(1);
    expect((await f.history())[0]).toMatchObject({
      source: { since: day(21, 10), until: day(22), count: 1 }, write: { baseRevision: 1, verifiedRevision: 2 },
    });
    expect(JSON.stringify(await f.history())).not.toContain("仅 Coder 可见的群原文");
  });

  it("requires all mandatory drafts and never reuses a report from a previous occurrence", async () => {
    const f = await fixture();
    f.plan.steps[1]!.once = false;
    f.doc.messages = [{ chat_id: "oc_proj", message_id: "m", create_time: day(21, 12), content: "不许传给 Designer 的原件" }];
    await f.ongoing.createApproved(f.plan);
    f.tick(day(21));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(22)));
    expect(f.execute.mock.calls[1]![0].material).not.toContain("不许传给");
    f.execute.mockRejectedValueOnce(Error("unavailable"));
    f.tick(day(22));
    await vi.waitFor(async () => expect((await f.row()).lastOutcome).toBe("未完成"));
    expect(f.doc.writes).toHaveLength(1);
    expect(f.execute.mock.calls.map(([s]) => s.memberId)).toEqual(["coder", "designer", "coder"]);
    expect(await f.notes()).toHaveLength(1);
    const w = (await f.saved()).work!;
    const run = { id: "this", startedAt: day(22), originalAt: day(22), steps: [
      { index: 0, runId: "last", memberId: "coder", status: "ready", grant: "c", endedAt: day(22), deliverable: "旧成果" },
    ] };
    expect(() => recurringInput(w, run as never, 1)).toThrow("前序成果");
  });

  it("labels an optional review failure and treats the draft as text, never as CLI resource markup", async () => {
    const f = await fixture();
    f.plan.steps[1]!.optional = true;
    f.execute.mockResolvedValueOnce({ deliverable: '<img path="@./input"/>' }).mockRejectedValueOnce(Error("offline"));
    await f.ongoing.createApproved(f.plan);
    f.tick(day(21));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(22)));
    expect(f.doc.writes[0]).toContain("&lt;img");
    expect(f.doc.writes[0]).not.toContain("<img");
    expect(f.doc.writes[0]).toContain("可选步骤");
    expect((await f.history())[0]?.steps[1]?.status).toBe("skipped");
  });

  it.each(["member", "source", "expiry", "account"] as const)("rejects a late draft after a %s change", async reason => {
    const f = await fixture(), gate = createGate();
    if (reason === "expiry") f.plan.expiresAt = day(21) + 2_000;
    const { id } = await f.ongoing.createApproved(f.plan);
    f.execute.mockImplementationOnce(async () => { await gate.promise; return { deliverable: "迟到稿件" }; });
    f.tick(day(21));
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledTimes(1));
    if (reason === "member") f.grants.set("coder", "replacement-connection");
    if (reason === "source") await f.harness.commit(async tx => { (await tx.doc(AssistantDoc)).lark!.enabled = false; }, BG);
    if (reason === "expiry") f.tick(day(21) + 2_100);
    if (reason === "account") f.doc.auth = "another-account";
    gate.resolve();
    await vi.waitFor(async () => expect((await f.history())[0]?.status).toBe("failed"));
    expect(f.doc.writes).toHaveLength(0);
    expect(f.execute).toHaveBeenCalledTimes(1);
    await expect(f.ongoing.approvedHistory(id, "someone-else")).rejects.toThrow();
    expect(JSON.stringify(await f.notes())).not.toContain("迟到稿件");
  });

  it("checks the approved account and member bindings again after the user sees the request", async () => {
    const f = await fixture();
    await expect(f.ongoing.createApproved(f.plan, { grants: ["old", "d"] })).rejects.toThrow("批准的成员");
    await expect(f.ongoing.createApproved(f.plan, { grants: ["c", "d"], account: "old" })).rejects.toThrow("批准的飞书账号");
    expect((await f.ongoing.list()).tasks).toHaveLength(0);
  });

  it("never treats a successful CLI exit and a new revision as proof of the intended append", async () => {
    const f = await fixture();
    f.doc.altered = true;
    await f.ongoing.createApproved(f.plan);
    f.tick(day(21));
    await vi.waitFor(async () => expect((await f.row()).status).toBe("paused"));
    expect((await f.history())[0]?.status).toBe("uncertain");
    expect(f.doc.writes).toHaveLength(1);
  });

  it("pauses on an unverified append and never retries it across a SQLite reopen", async () => {
    const f = await fixture(true);
    f.doc.disconnected = f.doc.unreadable = true;
    await f.ongoing.createApproved(f.plan);
    f.tick(day(21));
    await vi.waitFor(async () => expect((await f.row()).status).toBe("paused"));
    expect((await f.row()).actions).not.toContain("resume");
    expect((await f.history())[0]).toMatchObject({ status: "uncertain" });
    expect(await f.notes()).toHaveLength(1);
    await f.restart();
    f.tick(day(22));
    expect((await f.row()).status).toBe("paused");
    expect(f.doc.writes).toHaveLength(1);
    expect(await f.notes()).toHaveLength(1);
  });

  it("rejoins a recorded append after an interrupted task and verifies without another member call or write", async () => {
    const f = await fixture(true), gate = createGate();
    f.doc.hold = gate.promise;
    await f.ongoing.createApproved(f.plan);
    const id = (await f.saved()).activeTaskId! as TaskId;
    f.tick(day(21));
    await vi.waitFor(() => expect(f.doc.writes).toHaveLength(1));
    await f.harness.abortTask(id, BG);
    gate.resolve();
    await f.harness.waitForTask(id, BG);
    expect((await f.history())[0]?.status).toBe("running");
    clocks.now = day(21, 16);
    vi.setSystemTime(clocks.now);
    await f.restart();
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(22)));
    expect(await f.history()).toMatchObject([{ status: "completed", write: { verifiedRevision: 2 } }]);
    expect(f.doc.writes).toHaveLength(1);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(await f.notes()).toHaveLength(0);
  });

  it.each(["member", "account"])("persists a temporary exception across a restart but never rebinds a changed %s on automatic resume", async change => {
    const f = await fixture(true);
    const { id, version } = await f.ongoing.createApproved(f.plan);
    await f.ongoing.pauseUntil([{ id, version }], day(21, 17));
    await f.restart();
    f.tick(day(21, 17));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(22)));
    expect(f.execute).not.toHaveBeenCalled();
    await f.ongoing.pauseUntil([{ id, version: (await f.row()).version }], day(22, 10));
    if (change === "member") f.grants.set("coder", "another");
    else f.doc.auth = "another";
    f.tick(day(22, 10));
    await vi.waitFor(async () => expect((await f.row()).pausedUntil).toBeUndefined());
    expect((await f.row()).status).toBe("paused");
    expect((await f.saved()).enabled).toBe(false);
    f.tick(day(22));
    await f.scheduler.reconcile();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("does not forget a moved slot on pause, restore or after it was already delivered early", async () => {
    const f = await fixture(true);
    await f.ongoing.createApproved(f.plan);
    await f.action("reschedule", day(21, 11));
    await f.restart("backup");
    await f.restart("restore");
    expect(await f.row()).toMatchObject({ status: "paused", resumeAt: day(21, 11) });
    expect(f.execute).not.toHaveBeenCalled();
    await f.action("resume");
    f.tick(day(21, 11));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(22)));
    expect(f.execute.mock.calls.map(([v]) => v.memberId)).toEqual(["coder", "designer"]);
    await f.action("pause");
    await f.action("resume");
    expect((await f.row()).nextRunAt).toBe(day(22));
    f.tick(day(21));
    await f.scheduler.reconcile();
    expect(f.doc.writes).toHaveLength(1);
  });

  it("does not reactivate an obsolete grant when restoring an earlier SQLite backup", async () => {
    const f = await fixture(true);
    await f.ongoing.createApproved(f.plan);
    await f.restart("backup");
    await f.ongoing.pauseApproved(f.plan.requestId);
    await f.restart("restore");
    expect((await f.row()).status).toBe("paused");
    expect((await f.row()).actions).not.toContain("resume");
    await expect(f.action("resume")).rejects.toThrow();
    f.tick(day(22));
    await f.scheduler.reconcile();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("can revoke an already paused Evolver schedule during startup while all user mutations are locked", async () => {
    const f = await fixture();
    f.grants.set("evolver", "original");
    await f.ongoing.createApproved({
      ...f.plan, evolverId: f.plan.requestId, source: undefined, target: undefined,
      steps: [{ memberId: "evolver", instruction: "本周误报" }],
    });
    await f.action("pause");
    expect((await f.row()).actions).toContain("resume");
    f.mutations.enabled = false;
    await expect(f.action("resume")).rejects.toThrow("恢复运行");
    await f.ongoing.pauseApproved(f.plan.requestId);
    await f.ongoing.pauseApproved(f.plan.requestId);
    f.mutations.enabled = true;
    expect((await f.row()).actions).not.toContain("resume");
    await expect(f.action("resume")).rejects.toThrow();
    f.tick(day(21));
    await f.scheduler.reconcile();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("restores a backup interrupted during an unverified write without replaying the operation", async () => {
    const f = await fixture(true), gate = createGate();
    f.doc.hold = gate.promise;
    await f.ongoing.createApproved(f.plan);
    const task = (await f.saved()).activeTaskId! as TaskId;
    f.tick(day(21));
    await vi.waitFor(() => expect(f.doc.writes).toHaveLength(1));
    await f.harness.abortTask(task, BG);
    gate.resolve();
    await f.harness.waitForTask(task, BG);
    await f.restart("backup");
    await f.restart("restore");
    expect((await f.history())[0]?.status).toBe("uncertain");
    expect((await f.row()).actions).not.toContain("resume");
    expect((await f.saved()).work?.running).toBeUndefined();
    f.tick(day(22));
    await f.scheduler.reconcile();
    expect(f.doc.writes).toHaveLength(1);
  });

  it("never falls back to raw group material when an optional intermediate review was skipped", async () => {
    const f = await fixture();
    f.plan.steps[1]!.optional = true;
    f.plan.steps.push({ memberId: "coder", instruction: "定稿" });
    f.doc.messages = [{ chat_id: "oc_proj", message_id: "m", create_time: day(21, 14), content: "原始群材料" }];
    f.execute.mockResolvedValueOnce({ deliverable: "本轮初稿" }).mockRejectedValueOnce(Error("offline"));
    await f.ongoing.createApproved(f.plan);
    const w = (await f.saved()).work!;
    expect(() => recurringInput(w, { startedAt: day(21) } as never, 0)).toThrow("覆盖范围");
    f.tick(day(21));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(22)));
    expect(f.execute.mock.calls[0]![0].material).toContain("原始群材料");
    expect(f.execute.mock.calls[1]![0].material).toBe("本轮初稿");
    expect(f.execute.mock.calls[2]![0].material).toBe("本轮初稿");
    f.tick(day(22));
    await vi.waitFor(async () => expect((await f.row()).nextRunAt).toBe(day(23)));
    const next = f.execute.mock.calls[3]![0];
    expect(f.execute.mock.calls[4]![0].material).toBe("稿件 " + next.runId);
    expect(f.execute).toHaveBeenCalledTimes(5);
  });

  it("executes one-off plans once and blocks legacy edits, malformed identities and concurrent duplicate admission", async () => {
    const f = await fixture();
    const once = { ...f.plan, schedule: { kind: "once" as const, at: day(21) }, source: undefined, target: undefined, notify: "always" as const };
    await expect(f.ongoing.createApproved({ ...once, boundConversationId: 456 })).rejects.toThrow();
    await expect(f.ongoing.createApproved({ ...once, sourceEntryId: 123 })).rejects.toThrow();
    await expect(f.ongoing.createApproved({ ...once, steps: [] })).rejects.toThrow();
    const [a, b] = await Promise.all([f.ongoing.createApproved(once), f.ongoing.createApproved(once)]);
    expect(a.id).toBe(b.id);
    expect(await f.scheduler.update(a.sourceId, { instruction: "替换目标" })).toBeNull();
    expect(await f.scheduler.delete(a.sourceId)).toBe(false);
    f.tick(day(21));
    await vi.waitFor(async () => expect((await f.row()).status).toBe("completed"));
    f.tick(day(22));
    await f.scheduler.reconcile();
    expect(await f.notes()).toHaveLength(1);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.runner).not.toHaveBeenCalled();
    expect((await f.row()).actions).toEqual(["archive"]);
  });

  it("stops an in-flight step and suppresses results even when its model ignores cancellation", async () => {
    const f = await fixture(), gate = createGate();
    f.execute.mockImplementationOnce(async () => { await gate.promise; return { deliverable: "迟到" }; });
    await f.ongoing.createApproved(f.plan);
    f.tick(day(21));
    await vi.waitFor(async () => expect((await f.row()).status).toBe("running"));
    const { id, version } = await f.row();
    await f.ongoing.act({ id, version, action: "stop" });
    gate.resolve();
    expect(await f.history()).toMatchObject([{ status: "stopped" }]);
    expect((await f.row()).nextRunAt).toBe(day(22));
    await f.ongoing.pauseApproved(f.plan.requestId);
    f.tick(day(22));
    await f.scheduler.reconcile();
    expect((await f.row()).status).toBe("paused");
    expect(f.doc.writes).toHaveLength(0);
    expect(await f.notes()).toHaveLength(0);
  });

  it("does not make up a late external write after the machine was asleep", async () => {
    const f = await fixture();
    await f.ongoing.createApproved(f.plan);
    f.tick(day(21, 16));
    await vi.waitFor(async () => expect((await f.row()).status).toBe("paused"));
    expect((await f.row()).pauseReason).toContain("错过");
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.doc.writes).toHaveLength(0);
  });
});
