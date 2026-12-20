import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { OngoingTask, OngoingTaskActionInput, OngoingTaskListResponse, RawConnectorEvent } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantDoc, situationIdFromKey, upsertAssistantCardInDoc } from "../packages/hub/src/assistant-state.js";
import { assertOngoingWakeCurrent, KuloMainCheckinsDoc } from "../packages/hub/src/main-checkin-scheduler.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture, seedKuloTicket, textTurn, type ScriptedFn } from "./helpers/hub-harness.js";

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
});
