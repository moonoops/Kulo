import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { OngoingTask, OngoingTaskActionInput, OngoingTaskListResponse, RawConnectorEvent } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantDoc, situationIdFromKey, upsertAssistantCardInDoc } from "../packages/hub/src/assistant-state.js";
import {
  buildAssistantMatterIdentity, canCoordinatorOperateOnItem, doesOutgoingMatchMatter, isCompatibleAssistantAccount,
} from "../packages/hub/src/assistant-matter.js";
import { parseLarkTimestampMs } from "../packages/hub/src/connectors/lark-cli-parsers.js";
import { assertOngoingWakeCurrent, KuloMainCheckinsDoc } from "../packages/hub/src/main-checkin-scheduler.js";
import { revocationReason } from "../packages/hub/src/ongoing-plan.js";
import { KuloStateDoc, releaseProjectWrite, releaseSlot, tryClaimSlot } from "../packages/hub/src/state.js";
import { allToolResults, allToolResultsText, createHubFixture, seedKuloTicket, sendAndWait, textTurn, toolResultText, toolTurn, type ScriptedFn } from "./helpers/hub-harness.js";

const endpoint = "/api/ongoing-tasks";
const at = (day: number, hour = 10, minute = 0) => Date.UTC(2026, 1, day, hour, minute);

async function setup(held?: Promise<void>) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at(2, 8));
  const respond = vi.fn<ScriptedFn>(async (_, call) => {
    if (held) await Promise.race([held, new Promise<void>((r) => {
      if (call.options?.signal?.aborted) r();
      else call.options?.signal?.addEventListener("abort", () => r(), { once: true });
    })]);
    return textTurn("日报内容");
  });
  const f = await createHubFixture({ enableLocalEnv: false, respond });
  const { hub } = f;
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(AssistantDoc);
    doc.lark = { enabled: true, selectedProfiles: ["work"] };
    doc.enabled = true;
  }, BG);
  const topic = await hub.createTopic("交付");
  const daily = (enabled = true) => hub.mainCheckins.create({
    topicId: topic.id, boundConversationId: topic.conversationId, domain: "general", enabled,
    title: "工作日日报", instruction: "整理今天的日报", delivery: "always", sources: ["lark"],
    schedule: { kind: "weekly", daysOfWeek: [1, 2, 3, 4, 5], hour: 9, minute: 0, timezone: "UTC" },
  });
  const list = async () => (await hub.ongoingTasks.list()).tasks;
  const row = async (id: string) => (await list()).find((v) => v.sourceId === id)!;
  const act = async (v: OngoingTask, action: OngoingTaskActionInput["action"], extras: Partial<OngoingTaskActionInput> = {}) =>
    (await hub.ongoingTasks.act({ id: v.id, version: v.version, action, ...extras })).tasks.find((x) => x.id === v.id)!;
  const watch = (condition?: string) => hub.assistantWatchRules.create({
    label: "关注", mode: "continuous", apps: ["lark"], keywords: ["发布"], targetTopicId: topic.id, ...(condition ? { condition } : {}),
  });
  const push = vi.fn();
  hub.subscribe({ onNotification: push });
  const ambient = vi.spyOn(hub.ambientModel, "completeZeroToolJson");
  const wake = vi.spyOn(hub.assistantProactiveWake, "executeWake");
  const inbox = async () => (await hub.harness.snapshot(AssistantDoc, BG))!;
  const notify = async (id: string, version = "1", text = "今天发布", stream = "first") => {
    const ev: RawConnectorEvent = {
      nativeEventId: id, eventVersion: version, title: "项目", body: text, occurredAt: Date.now(), appId: "lark:work", appLabel: "飞书",
      threadHint: "oc_proj", sender: "同事", direction: "incoming", fidelity: "structured", messageMeta: { messageId: id, chatId: "oc_proj", chatType: "p2p" },
    };
    const outcome = await hub._ingestInternalAssistantEvents("lark-cli", [ev], stream);
    await hub.assistantSorter.flushAll();
    await hub.assistantCoordinator.waitIdle();
    return outcome;
  };
  return { ...f, topic, daily, watch, row, list, act, respond, push, ambient, wake, inbox, notify };
}

afterEach(() => vi.useRealTimers());

describe("ongoing tasks", () => {
  it("revokes only watches pinned to the disconnected Lark connection", async () => {
    const { hub, topic, row, watch, daily } = await setup();
    await hub.harness.commit(async tx => { (await tx.doc(AssistantDoc)).lark!.selectedProfiles = ["work", "home"]; }, BG);
    const add = (id: string) => hub.assistantWatchRules.create({
      label: id, mode: "continuous", apps: ["lark:" + id], keywords: ["发布"], targetTopicId: topic.id,
    });
    const work = await add("work"), home = await add("home"), generic = await watch(), report = await daily();
    expect(await hub.ongoingTasks.revoke({ source: "lark", profiles: [] })).toBe(0);
    expect(await hub.ongoingTasks.revoke({ source: "lark", profiles: ["work"] })).toBe(1);
    expect((await row(work.id)).status).toBe("paused");
    for (const item of [home, generic, report]) expect((await row(item.id)).status).toBe("active");
  });

  it("lets Orchestrator create both kinds of reminder in direct chat, then asks the owner before pausing the selected set", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(2, 8));
    const until = at(2, 13);
    const discover = (query: string) => toolTurn("tool_search", { query, limit: 1 }, "find-" + query);
    const replies = [
      discover("kulo_main_checkin"),
      toolTurn("kulo_main_checkin", { action: "create", domain: "general", title: "工作日报", instruction: "整理日报",
        delivery: "always", schedule_kind: "daily", hour: 9, minute: 0, timezone: "UTC" }, "daily"),
      discover("kulo_assistant_watch"),
      toolTurn("kulo_assistant_watch", { action: "create", label: "工作发布", mode: "continuous",
        apps: ["com.example.work"], keywords: ["发布"], bind_current_topic: true }, "watch"),
      textTurn("已登记。"),
      toolTurn("kulo_service", { service: "orchestrator", action: "list" }, "list"),
    ];
    const { hub, scripted } = await createHubFixture({
      enableLocalEnv: false,
      respond: (ctx, call) => {
        if (call.role === "ambient") return "工作提醒";
        if (replies.length) return replies.shift()!;
        const results = allToolResults(ctx, "kulo_service");
        if (results.length !== 1 || results[0]!.isError) return "等待用户确认。";
        const { tasks } = JSON.parse(toolResultText(results[0])) as OngoingTaskListResponse;
        const changes = tasks.filter(t => t.title.startsWith("工作")).map(({ id, version }) => ({ id, version }));
        return toolTurn("kulo_service", {
          service: "orchestrator", action: "pause_until", plan_json: JSON.stringify({ changes, until }),
        }, "pause-until");
      },
    });
    const lark = vi.spyOn(hub.larkConnector, "status").mockResolvedValue({
      enabled: false, cliAvailable: false, selectedProfiles: [], profiles: [],
    });
    await hub.harness.commit(async tx => { (await tx.doc(AssistantDoc)).enabled = true; }, BG);
    const planner = (await hub.collaboration.listAgents()).find(a => a.id === "orchestrator")!;
    const topicId = planner.topicId;
    const conversationId = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![topicId]!.conversationId;
    await hub.mainCheckins.create({
      topicId: "root", boundConversationId: Number(hub.rootConversation.id), domain: "general", enabled: true,
      title: "家庭提醒", instruction: "提醒家务", schedule: { kind: "daily", hour: 20, minute: 0, timezone: "UTC" },
    });
    const rows = async () => (await hub.ongoingTasks.list()).tasks;
    const work = async () => (await rows()).filter(t => t.title.startsWith("工作"));
    const trace = () => scripted!.calls.map(c => allToolResultsText(c.ctx).slice(-600)).join("\n");
    await sendAndWait(hub, "每天九点整理工作日报，再关注工作应用的发布消息，提醒发到这里。", { topicId, requestId: "direct-create" });
    lark.mockRestore();
    expect((await work()).map(t => t.source).sort(), trace()).toEqual(["checkin", "watch"]);
    expect((await work()).every(t => t.topicId === topicId && t.enabled)).toBe(true);
    await sendAndWait(hub, "出差到下午一点，工作提醒都暂停到那时，家庭提醒保留。", { topicId, requestId: "direct-pause" });
    expect((await work()).every(t => t.enabled), trace()).toBe(true);
    const cards = (await hub.uiCards.snapshot(conversationId)).filter(c => c.actions.some(a => a.label === "确认"));
    expect(cards, trace()).toHaveLength(1);
    const card = cards[0]!;
    expect(JSON.stringify(card)).toContain("工作日报");
    expect(JSON.stringify(card)).toContain("工作发布");
    expect(JSON.stringify(card)).not.toContain("家庭提醒");
    const decision = await hub.submitUiAction({ cardId: card.cardId, revision: card.revision, values: {},
      actionId: card.actions.find(a => a.label === "确认")!.id, commandId: "confirm-pause" });
    expect((await work()).every(t => t.pausedUntil === until && !t.enabled), JSON.stringify(decision)).toBe(true);
    expect((await rows()).find(t => t.title === "家庭提醒")?.enabled).toBe(true);
    vi.setSystemTime(until);
    hub.harness.resume();
    await vi.waitFor(async () => expect((await work()).every(t => t.enabled)).toBe(true));
    expect((await work()).find(t => t.source === "checkin")?.nextRunAt).toBe(at(3, 9));
  }, 15_000);

  it("pauses just the selected work items atomically, then restores their normal schedule without backfilling", async () => {
    const { hub, daily, watch, row, respond, topic } = await setup();
    const work = await daily(), feed = await watch();
    const home = await hub.mainCheckins.create({
      topicId: topic.id, boundConversationId: topic.conversationId, domain: "general", enabled: true,
      title: "家中用电", instruction: "查看用量", schedule: { kind: "daily", hour: 21, minute: 0, timezone: "UTC" },
    });
    await seedKuloTicket(hub, "offline", "scheduled", {
      status: "waiting", waiting: { reason: "time", until: at(2), since: Date.now() },
      schedule: { executeAt: at(2), repeatEverySeconds: 86400, nextRunAt: at(2) },
    });
    const until = at(2, 14);
    const changes = (await Promise.all([row(work.id), row(feed.id), row("scheduled")])).map(({ id, version }) => ({ id, version }));
    await expect(hub.ongoingTasks.pauseUntil(changes.concat(changes[0]!), until)).rejects.toThrow();
    await expect(hub.ongoingTasks.pauseUntil(changes, Date.now())).rejects.toThrow();
    await expect(hub.ongoingTasks.pauseUntil([...changes.slice(0, 2), { ...changes[2]!, version: "stale" }], until)).rejects.toThrow();
    expect((await row(work.id)).status).toBe("active");
    expect((await row(feed.id)).status).toBe("active");
    await hub.ongoingTasks.pauseUntil(changes, until);
    for (const id of [work.id, feed.id, "scheduled"]) expect(await row(id)).toMatchObject({ status: "paused", pausedUntil: until });
    expect(await row(home.id)).toMatchObject({ status: "active", nextRunAt: at(2, 21) });
    vi.setSystemTime(at(2, 11));
    hub.harness.resume();
    expect((await row(work.id)).status).toBe("paused");
    vi.setSystemTime(until);
    hub.harness.resume();
    await vi.waitFor(async () => {
      expect(await row(work.id)).toMatchObject({ status: "active", nextRunAt: at(3, 9) });
      expect((await row(feed.id)).status).toBe("active");
      expect(await row("scheduled")).toMatchObject({ status: "active", nextRunAt: at(3) });
    });
    expect((await row(home.id)).nextRunAt).toBe(at(2, 21));
    expect(respond).not.toHaveBeenCalled();
  });

  it("retains single-occurrence changes across a shorter pause, including an early slot missed during the pause", async () => {
    const { hub, daily, row, act } = await setup();
    const d = await daily();
    await seedKuloTicket(hub, "offline", "early", {
      status: "waiting", waiting: { reason: "time", until: at(2), since: Date.now() },
      schedule: { executeAt: at(2), repeatEverySeconds: 86400, nextRunAt: at(2) },
    });
    const moved = await act(await row(d.id), "reschedule", { at: at(2, 13) });
    const early = await act(await row("early"), "reschedule", { at: at(2, 8, 30) });
    const until = at(2, 8, 45);
    await hub.ongoingTasks.pauseUntil([moved, early].map(({ id, version }) => ({ id, version })), until);
    vi.setSystemTime(until);
    hub.harness.resume();
    await vi.waitFor(async () => {
      expect((await row("early")).status).toBe("active");
      expect((await row(d.id)).status).toBe("active");
    });
    expect((await row(d.id)).nextRunAt).toBe(at(2, 13));
    expect((await row("early")).nextRunAt).toBe(at(3));
  });

  it("never re-enables a plan changed, cancelled or revoked during a temporary pause", async () => {
    const { hub, daily, watch, row, act } = await setup();
    const edited = await daily(), cancelled = await daily(), revoked = await watch();
    const until = at(2, 12);
    const changes = (await Promise.all([row(edited.id), row(cancelled.id), row(revoked.id)])).map(({ id, version }) => ({ id, version }));
    await hub.ongoingTasks.pauseUntil(changes, until);
    await hub.mainCheckins.update(edited.id, { title: "已修改" });
    await act(await row(cancelled.id), "cancel");
    await hub.ongoingTasks.revoke({ source: "lark" });
    const valid = await daily();
    const current = await row(valid.id);
    await hub.ongoingTasks.pauseUntil([{ id: current.id, version: current.version }], until);
    vi.setSystemTime(until);
    hub.harness.resume();
    await vi.waitFor(async () => expect((await row(valid.id)).status).toBe("active"));
    expect((await row(edited.id)).status).toBe("paused");
    expect((await row(cancelled.id)).status).toBe("cancelled");
    expect((await row(revoked.id)).status).toBe("paused");
    expect((await row(revoked.id)).pausedUntil).toBeUndefined();
  });

  it("edits the original plan, grants exactly one exception, delivers after archiving without reopening, pauses only the selected plan and then revokes by source", async () => {
    const { hub, topic, daily, watch, row, act, list, respond } = await setup();
    const d = await daily(), w = await watch();
    const original = await row(d.id);
    expect(original).toMatchObject({ enabled: true, independent: true, nextRunAt: at(2, 9), timezone: "UTC", authorization: ["飞书"] });
    const edited = await act(original, "reschedule", { time: "10:00" });
    expect(edited.nextRunAt).toBe(at(2));
    await expect(act(original, "pause")).rejects.toMatchObject({ status: 409 });
    const skipped = await act(edited, "skip");
    expect(skipped.nextRunAt).toBe(at(3));
    const once = await act(skipped, "reschedule", { at: at(3, 11) });
    expect(once.nextRunAt).toBe(at(3, 11));
    await hub.patchTopic(topic.id, { archived: true });
    vi.setSystemTime(at(3, 11));
    hub.harness.resume();
    await vi.waitFor(async () => expect(await row(d.id)).toMatchObject({ lastResult: "日报内容" }));
    expect((await row(d.id)).nextRunAt).toBe(at(4));
    await hub.mainCheckins.reconcile();
    expect(respond).toHaveBeenCalledTimes(1);
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.topics?.[topic.id]?.archived).toBe(true);
    expect((await list()).map((t) => t.sourceId).sort()).toEqual([d.id, w.id].sort());
    const paused = await act(await row(d.id), "pause");
    expect(paused).toMatchObject({ enabled: false, resumeAt: at(4), lastResult: "日报内容" });
    expect((await row(w.id)).enabled).toBe(true);
    expect((await act(paused, "resume")).nextRunAt).toBe(at(4));
    await hub.configureAssistantLark({ enabled: false });
    for (const v of await list()) {
      expect(v.enabled).toBe(false);
      expect(v.actions).not.toContain("resume");
    }
    await hub.harness.commit(async (tx) => { (await tx.doc(AssistantDoc)).lark!.enabled = true; }, BG);
    expect((await list()).every((r) => !r.enabled)).toBe(true);
    expect((await hub.mainCheckins.get(d.id))?.pausedReason).toBe("source_revoked");
    expect((await row(w.id)).actions).toContain("resume");
  });
  it("guards the HTTP surface with origin and version checks, and distinguishes archive, cancel and pause", async () => {
    const { startHttpServer, daily } = await setup();
    const { server, api } = await startHttpServer();
    const headers = { origin: new URL(server.url).origin };
    const d = await daily(false);
    const res = await api.get<OngoingTaskListResponse>(endpoint, { headers });
    expect(res.status).toBe(200);
    const original = res.data.tasks[0]!;
    expect(original).toMatchObject({ sourceId: d.id, enabled: false, status: "paused" });
    const post = (task: OngoingTask, action: string, overrides = {}) => api.post<OngoingTaskListResponse>(endpoint + "/action",
      { action, id: task.id, version: task.version, ...overrides }, { headers });
    expect((await api.post(endpoint + "/action", { action: "resume", id: original.id, version: original.version },
      { headers: { origin: "https://elsewhere.invalid" } })).status).toBe(403);
    expect((await post(original, "resume", { extra: true })).status).toBe(400);
    const results = await Promise.all([post(original, "resume"), post(original, "resume")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const active = results.find((r) => r.status === 200)!.data.tasks[0]!;
    const archived = (await post(active, "archive")).data.tasks[0]!;
    expect(archived).toMatchObject({ archived: true, enabled: true, nextRunAt: at(2, 9) });
    const restored = (await post(archived, "restore")).data.tasks[0]!;
    const cancelled = (await post(restored, "cancel")).data.tasks[0]!;
    expect(cancelled).toMatchObject({ enabled: false, status: "cancelled", archived: false });
    expect((await post(cancelled, "resume")).status).toBe(409);
  });

  it("operates on existing timed tickets without copying or restarting old stopped tickets", async () => {
    const { hub, row, act, list } = await setup();
    const schedule = { executeAt: at(2), repeatEverySeconds: 86400, nextRunAt: at(2) };
    await seedKuloTicket(hub, "offline", "repeat", { status: "waiting", waiting: { reason: "time", until: at(2), since: Date.now() }, schedule });
    await seedKuloTicket(hub, "offline", "legacy", { status: "stopped", schedule: { ...schedule, nextRunAt: null } });
    const current = await row("repeat");
    expect(current.actions).toContain("skip");
    expect((await row("legacy")).actions).not.toContain("resume");
    const next = await act(current, "skip");
    expect(next.nextRunAt).toBe(at(3));
    const later = await act(next, "reschedule", { at: at(3, 11) });
    const paused = await act(later, "pause");
    expect(paused.actions).toContain("resume");
    expect((await act(paused, "resume")).enabled).toBe(true);
    expect((await list()).map((r) => r.id).sort()).toEqual(["ticket:legacy", "ticket:repeat"]);
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets.legacy?.status).toBe("stopped");
  });

  it("pauses a missed write instead of replaying it, leaving the owner a way to schedule it again", async () => {
    const { hub, row, act, respond } = await setup();
    const due = at(2);
    await seedKuloTicket(hub, "offline", "send", {
      status: "waiting", waiting: { reason: "time", until: due, since: Date.now() }, readOnly: false, schedule: { executeAt: due, nextRunAt: due },
    });
    vi.setSystemTime(at(3));
    await hub._rt.ticketReconciler.resumeWaitingTicket("send", BG);
    const paused = await row("send");
    expect(paused).toMatchObject({ status: "paused", enabled: false, pauseReason: expect.stringContaining("错过") });
    expect(paused.actions).not.toContain("resume");
    expect(await act(paused, "reschedule", { at: at(4) })).toMatchObject({ status: "active", nextRunAt: at(4) });
    expect(respond).not.toHaveBeenCalled();
  });

  it("pauses on owner change, denies the previous relay, and binds only explicitly resumed plans to the new revision", async () => {
    const { hub, row, act, daily, watch, topic } = await setup();
    const d = await daily(), w = await watch();
    vi.setSystemTime(at(2, 9));
    hub.harness.resume();
    await vi.waitFor(async () => expect((await row(d.id)).lastResult).toBe("日报内容"));
    const key = (await hub.harness.snapshot(KuloMainCheckinsDoc, BG))!.checkins[d.id]!.lastDeliveredOccurrenceKey!;
    const guard = () => hub.harness.commit((tx) => assertOngoingWakeCurrent(tx, topic.conversationId, "kulo:main-checkin:" + key), BG);
    await guard();
    await hub.patchTopic(topic.id, {
      assistant: topic.assistant!, expectedAssistantRevision: topic.assistantRevision ?? 0, expectedConversationId: topic.conversationId,
    });
    await expect(guard()).rejects.toThrow("授权范围");
    expect((await row(w.id)).status).toBe("paused");
    const paused = await row(d.id);
    expect(paused).toMatchObject({ status: "paused", enabled: false, resumeAt: at(3, 9) });
    expect(await act(paused, "resume")).toMatchObject({ enabled: true, nextRunAt: at(3, 9) });
    expect((await row(w.id)).status).toBe("paused");
  });

  it("separates pause from stopping an in-flight run, preserving the next scheduled occurrence", async () => {
    let release!: () => void;
    const { hub, daily, row, respond, act, push } = await setup(new Promise<void>((r) => { release = r; }));
    try {
      const d = await daily();
      vi.setSystemTime(at(2, 9));
      hub.harness.resume();
      await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
      const live = await row(d.id);
      expect(live).toMatchObject({ enabled: true, status: "running", nextRunAt: at(3, 9) });
      const stopping = act(live, "stop");
      await vi.waitFor(async () => expect((await hub.harness.snapshot(KuloMainCheckinsDoc, BG))!.checkins[d.id]!.plan?.stopRequestedAt).toBeDefined());
      release();
      const stopped = await stopping;
      expect(stopped).toMatchObject({ enabled: true, nextRunAt: at(3, 9) });
      release();
      await vi.waitFor(async () => expect((await row(d.id)).status).toBe("active"));
      expect(push).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it("does not schedule work for unknown preferences, and preserves private or legacy topic bindings", async () => {
    const { hub, topic } = await setup();
    const binding = { topicId: topic.id, boundConversationId: topic.conversationId, domain: "general" as const, enabled: true,
      title: "旧版", instruction: "旧版检查", schedule: { kind: "interval" as const, everySeconds: 1800 } };
    await expect(hub.mainCheckins.create({ ...binding, preferenceIds: ["not-confirmed"] })).rejects.toMatchObject({ status: 409 });
    const old = await hub.mainCheckins.create(binding), health = await hub.mainCheckins.create({ ...binding, domain: "health" });
    await hub.patchTopic(topic.id, { archived: true });
    await hub.mainCheckins.reconcile();
    for (const id of [old.id, health.id]) expect(await hub.mainCheckins.get(id)).toMatchObject({ enabled: false, pausedReason: "topic_archived" });
    expect(Object.keys((await hub.harness.snapshot(KuloMainCheckinsDoc, BG))!.checkins)).toHaveLength(2);
  });

  it("requires explicit resumption of a health check after restoring AI access", async () => {
    const { hub, topic, row } = await setup();
    await hub.appleHealth.updateConfig({ enabled: true, aiAccessEnabled: true });
    const health = await hub.mainCheckins.create({
      topicId: topic.id, boundConversationId: topic.conversationId, domain: "health", title: "private", instruction: "check",
      schedule: { kind: "interval", everySeconds: 3600 }, enabled: true,
    });
    await hub.appleHealth.updateConfig({ aiAccessEnabled: false });
    expect((await row(health.id)).actions).not.toContain("resume");
    await hub.appleHealth.updateConfig({ aiAccessEnabled: true });
    expect(await row(health.id)).toMatchObject({ enabled: false, title: "健康检查", actions: expect.arrayContaining(["resume"]) });
  });
});

describe("background dispatch and commitments", () => {
  it("uses exact rules without models, keeps the same card on edits, deduplicates across streams and recovers a crash before ledger acknowledgement", async () => {
    const { hub, watch, ambient, wake, push, inbox, notify, topic } = await setup();
    const rule = await watch();
    await hub.patchTopic(topic.id, { archived: true });
    vi.spyOn(hub.assistantLedger, "settleDispatch").mockRejectedValueOnce(Error("synthetic interruption"));
    expect((await notify("msg")).inserted).toBe(1);
    const card = (await inbox()).items[0]!;
    expect(card).toMatchObject({ linkedTopicId: topic.id, kind: "alert" });
    expect(await hub.assistantLedger.pendingDispatches()).toHaveLength(1);
    const inspect = () => hub.assistantLedger.larkCursorStore().inspectEvents!(["work"], 0, Date.now());
    expect((await inspect()).pending).toBe(true);
    expect(await hub.assistantLedger.listUndigestedEvents()).toHaveLength(0);
    await hub.assistantSorter.recoverUndigested();
    await hub.assistantCoordinator.waitIdle();
    expect(await hub.assistantLedger.pendingDispatches()).toHaveLength(0);
    expect((await inspect()).pending).toBe(false);
    expect((await notify("msg", "1", "今天发布", "second")).deduplicated).toBe(1);
    expect(push).toHaveBeenCalledTimes(1);
    expect((await notify("msg", "2", "改为明天发布", "second")).inserted).toBe(1);
    const doc = await inbox();
    expect(doc.items).toHaveLength(1);
    expect(doc.items[0]).toMatchObject({ id: card.id, revision: card.revision + 1 });
    expect(doc.items[0]?.summary).toContain("改为明天发布");
    expect(doc.watchRules?.[0]).toMatchObject({ id: rule.id, triggerCount: 2 });
    const latest = doc.items[0]!;
    await hub.assistantCoordinator.dismissItems([{ id: latest.id, expectedRevision: latest.revision, expectedUpdatedAt: latest.updatedAt }]);
    const read = (await inbox()).situations[card.situationId]!;
    expect(read.readAt).toBe(Date.now());
    expect(read.repliedAt).toBeUndefined();
    expect(read.completedAt).toBeUndefined();
    expect(push).toHaveBeenCalledTimes(2);
    expect(ambient).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.topics?.[topic.id]?.archived).toBe(true);
  });

  it("runs a single zero-tool classification, excludes model-selected destinations and rejects stale rules", async () => {
    const { hub, watch, ambient, wake, notify, inbox, row, act, push, topic } = await setup();
    const rule = await watch("需要查证的发布");
    const classified = JSON.stringify({ disposition: "notify_brain", urgency: "high", category: "work",
      title: "发布", digest: "请查证发布日期", situationKey: "chosen-by-model", suggested: "verify", matchedRuleIds: [rule.id] });
    ambient.mockResolvedValue(classified);
    await notify("a");
    expect(ambient).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0]![0].situationKey).toBe("lark:work:oc_proj");
    expect((await inbox()).items[0]?.linkedTopicId).toBe(topic.id);
    expect(await hub.assistantLedger.pendingDispatches()).toHaveLength(0);
    const before = push.mock.calls.length;
    ambient.mockImplementationOnce(async () => {
      await act(await row(rule.id), "pause");
      return classified;
    });
    await notify("b");
    expect(wake).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(before);
    expect((await row(rule.id)).enabled).toBe(false);
  });

  it("keeps an unanalyzed semantic item retryable and marks it as such without falsely reporting success", async () => {
    const { hub, ambient, inbox, watch, notify, wake, push } = await setup();
    await watch("需要核对的信息");
    ambient.mockRejectedValue(new Error("model offline"));
    await notify("unseen");
    expect((await inbox()).items[0]).toMatchObject({ rulesOnly: true, summary: expect.stringContaining("尚未分析") });
    expect(await hub.assistantLedger.listUndigestedEvents()).toHaveLength(1);
    ambient.mockResolvedValue(JSON.stringify({ disposition: "archive", category: "work", urgency: "low",
      title: "发布", digest: "不需要核对", situationKey: "irrelevant" }));
    await hub.assistantSorter.recoverUndigested();
    await hub.assistantSorter.flushAll();
    expect(await hub.assistantLedger.listUndigestedEvents()).toHaveLength(0);
    expect((await inbox()).items).toHaveLength(0);
    expect(wake).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("separates a reply from the remaining commitment and explicit completion, with no automatic todo or send", async () => {
    const { hub, inbox, list, ambient, push } = await setup();
    const key = "lark:work:oc_proj", situationId = situationIdFromKey(key);
    await hub.harness.commit(async (tx) => {
      upsertAssistantCardInDoc(await tx.doc(AssistantDoc), {
        situationId, situationKey: key, sourceApp: "lark:work", sourceLabel: "飞书", title: "项目", kind: "alert",
        summary: "请回复", now: Date.now(),
      });
    }, BG);
    const reply = async (id: string, body: string, appId = "lark:work") => {
      vi.setSystemTime(Date.now() + 1_000);
      const { inserted } = await hub.assistantLedger.ingestBatch("local", { batchId: id, driverId: "lark-cli", streamId: appId, sourceEpoch: "1", cursorAfter: id,
        events: [{ nativeEventId: id, eventVersion: "1", appId, body, title: "项目", fidelity: "structured",
          direction: "outgoing", occurredAt: Date.now(), messageMeta: { chatId: "oc_proj", chatType: "p2p", messageId: id } }] }, (s) => s);
      return hub.assistantCoordinator.resolvePassiveCardsForOutgoingReply(inserted);
    };
    expect(await reply("x", "已核实", "lark:other")).toBe(0);
    expect(await reply("y", "我明早核实")).toBe(1);
    const doc = await inbox();
    expect(doc.items[0]?.summary).toContain("仍需跟进");
    expect(doc.situations[situationId]).toMatchObject({ promisedAt: Date.now(), repliedAt: Date.now(), status: "open" });
    expect(doc.situations[situationId]?.completedAt).toBeUndefined();
    expect(await list()).toEqual([]);
    await reply("z", "收到");
    expect((await inbox()).items).toHaveLength(1);
    await reply("done", "已核实。");
    expect((await inbox()).items).toHaveLength(0);
    expect((await inbox()).situations[situationId]?.completedAt).toBe(Date.now());
    expect(ambient).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("matches Lark profile and app revocations case- and whitespace-insensitively", () => {
    expect(revocationReason({ source: "lark", profiles: ["work"] }, "root", ["lark"], undefined, ["lark:work"])).toBe("source_revoked");
    expect(revocationReason({ source: "lark", profiles: ["work"] }, "root", ["lark"], undefined, ["Lark:Work"])).toBe("source_revoked");
    expect(revocationReason({ source: "lark", profiles: ["work"] }, "root", ["lark"], undefined, [], "Work")).toBe("source_revoked");
    expect(revocationReason({ source: "lark", profiles: [" work "] }, "root", ["lark"], undefined, ["lark:work"])).toBe("source_revoked");
    expect(revocationReason({ source: "lark", profiles: ["personal"] }, "root", ["lark"], undefined, ["Lark:Work"], "Work")).toBeUndefined();
  });

  it("normalizes mixed-case Lark/Home-Assistant app IDs, strict Lark timestamps, and prototype-safe slot claims", () => {
    const mkEv = (appId: string, direction: "incoming" | "outgoing" = "incoming") => ({
      id: "e1", appId, appLabel: appId, driverId: "lark", streamId: "s1", sourceEpoch: "1",
      nativeEventId: "m1", eventVersion: "1", title: "front door", body: "hi", fidelity: "structured" as const,
      direction, occurredAt: 10, receivedAt: 10, messageMeta: { chatId: "c1", threadId: "t1", chatType: "p2p" as const, messageId: "m1" },
    });
    const mLower = buildAssistantMatterIdentity([mkEv("lark:work")]);
    const mUpper = buildAssistantMatterIdentity([mkEv("Lark:work")]);
    expect(mUpper?.accountKey).toBe("lark:work");
    expect(isCompatibleAssistantAccount("lark:work", "Lark:work", mLower, mUpper)).toBe(true);
    expect(doesOutgoingMatchMatter(
      { sourceApp: "Home-Assistant", matter: { chatId: "c1", threadId: "t1" }, title: "front door" },
      mkEv("Home-Assistant", "outgoing"),
    )).toBe(false);
    expect(canCoordinatorOperateOnItem({
      mode: "merge",
      item: { kind: "fyi", sourceApp: "Home-Assistant" },
      incomingApp: "Home-Assistant",
    })).toBe(false);

    expect(parseLarkTimestampMs("2026-02-28T10:00:00Z")).toBe(1772272800000);
    expect(parseLarkTimestampMs("2026-02-28 10:00:00 +0800")).toBe(1772244000000);
    for (const bad of [
      "2026-02-31T10:00:00Z", "2026-02-29 10:00:00 +0800", "2026/02/31 10:00Z",
      "2026/02/29 10:00:00Z", "Feb 31, 2026 10:00:00Z",
    ]) {
      expect(parseLarkTimestampMs(bad)).toBeUndefined();
    }

    for (const protoKey of ["T-missing", "toString", "constructor", "valueOf", "__proto__"]) {
      const st = {
        nextTicketNumber: 1, tickets: {}, commandIndex: {}, conversationToTicket: {}, slots: { holders: [] },
      } as unknown as import("../packages/hub/src/state.js").KuloDurableState;
      expect(tryClaimSlot(st, protoKey, 2)).toBe(true);
      expect(st.slots.holders).toEqual([protoKey]);
      expect(releaseProjectWrite(st, protoKey)).toBe(true);
      expect(releaseSlot(st, protoKey)).toBe(true);
      expect(st.slots.holders).toEqual([]);
    }
  });
});
