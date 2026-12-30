import path from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { AssistantSorter } from "../packages/hub/src/assistant-engine.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const plain = (s: string) => s;
const day = 86_400_000;
const event = (id: string) => makeConnectorEvent({
  appId: "lark:office", appLabel: "飞书", nativeEventId: id, body: "产品发布时间改到三点", threadHint: "oc_project",
  sender: "运营", title: "产品", messageMeta: { chatId: "oc_project" }, direction: "incoming",
});
const choice = (ids: string[] = []) => JSON.stringify({
  disposition: ids.length ? "notify_brain" : "archive", urgency: "normal", category: "work",
  title: "发布", digest: "产品发布时间改到三点", suggested: "remind", matchedRuleIds: ids,
});
const openLedger = (stateDir: string, fileName?: string) => {
  const ledger = new AssistantLedger({ stateDir, fileName });
  registerCleanup(() => ledger.close());
  return ledger;
};

async function setup() {
  const { hub, startHttpServer } = await createHubFixture({ quietHours: false, enableLocalEnv: false });
  await hub.harness.commit(async (tx) => {
    (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["office"] };
  }, BG);
  const topic = (await hub.createTopic("发布")).id, other = (await hub.createTopic("运营")).id;
  const watch = (targetTopicId: string, condition?: string) => hub.assistantWatchRules.create({
    targetTopicId, mode: "continuous", apps: ["lark"], label: condition || "发布", keywords: ["发布"], ...(condition ? { condition } : {}),
  });
  const run = async (id: string) => {
    await hub._ingestInternalAssistantEvents("lark-cli", [event(id)]);
    await hub.assistantSorter.flushAll();
    await hub.assistantCoordinator.waitIdle();
  };
  const inbox = async () => (await hub.harness.snapshot(AssistantDoc, BG))!;
  const classify = vi.spyOn(hub.ambientModel, "completeZeroToolJson");
  const notify = vi.fn();
  hub.subscribe({ onNotification: notify });
  return { hub, topic, other, watch, run, inbox, classify, notify, startHttpServer };
}

describe("event decision history", () => {
  it("keeps raw text and settled decisions independently of expiring items across 14, 30 and 90 days and restoration", async () => {
    const dir = useTempDir("kulo-sorter-history-"), ledger = openLedger(dir);
    const now = Date.now(), { inserted } = await ledger.ingestBatch("local", makeConnectorBatch({
      batchId: "source-batch", driverId: "lark-cli", events: [event("n")],
    }), plain, now);
    const sorter = new AssistantSorter({
      ledger, redact: plain, onNotifyBrain: vi.fn(), getSorterPolicy: async () => ({ version: "adopted-v2", instructions: "只看项目改期" }),
      ambientModel: { completeZeroToolJson: async (input: { onModelResolved?(name: string): void; systemPrompt: string }) => {
        expect(input.systemPrompt).toContain("只看项目改期");
        input.onModelResolved?.("local/model-v2");
        return choice();
      } } as never,
    });
    sorter.enqueue(inserted);
    await sorter.flushAll();
    await sorter.close();
    for (const days of [15, 31, 91]) expect(await ledger.pruneExpiredBodies(now + days * day)).toBe(0);
    expect(await ledger.backupTo(path.join(dir, "snapshot.sqlite"))).toBe(true);
    await ledger.close();
    for (const file of ["assistant.sqlite", "snapshot.sqlite"]) {
      const copy = openLedger(dir, file);
      expect(await copy.sorterHistory({ eventIds: [inserted[0]!.id] })).toMatchObject([{
        outcome: "suppressed", decision: { policyVersion: "adopted-v2", modelVersion: "local/model-v2" },
        digest: { disposition: "archive" }, events: [{ body: event("n").body, batchId: "source-batch", eventVersion: "v1" }],
      }]);
      expect(await copy.pendingDispatches()).toHaveLength(0);
    }
  });

  it("evaluates semantic rules alongside mandatory ones, merges by destination and keeps all matched rules", async () => {
    const { hub, topic, other, watch, run, inbox, classify, notify } = await setup();
    const exact = await watch(topic), same = await watch(topic, "时间调整"), different = await watch(other, "产品改期");
    classify.mockResolvedValue(JSON.stringify({
      ...JSON.parse(choice([same.id, different.id])), ruleEvidence: { [same.id]: "时间改到三点", [different.id]: "发布改期" },
    }));
    await run("mixed");
    expect(classify).toHaveBeenCalledTimes(1);
    expect((await inbox()).items.map((i) => i.linkedTopicId).sort()).toEqual([topic, other].sort());
    expect((await inbox()).watchRules?.map((r) => r.triggerCount)).toEqual([1, 1, 1]);
    expect(notify).toHaveBeenCalledTimes(2);
    const [entry] = await hub.assistantLedger.sorterHistory();
    expect(entry).toMatchObject({ outcome: "delivered", decision: {
      deterministicRuleIds: [exact.id], matchedRuleIds: expect.arrayContaining([exact.id, same.id, different.id]),
      ruleEvidence: { [exact.id]: "应用、关键词符合订阅条件", [same.id]: "时间改到三点", [different.id]: "发布改期" },
    } });
    expect(entry!.recipients).toEqual(expect.arrayContaining([
      expect.objectContaining({ topicId: topic, outcome: "delivered", ruleIds: expect.arrayContaining([exact.id, same.id]) }),
      expect.objectContaining({ topicId: other, outcome: "delivered", ruleIds: [different.id] }),
    ]));
  });

  it("recovers a failed semantic decision without delivering twice to an already notified target", async () => {
    const { hub, topic, other, watch, run, inbox, classify, notify } = await setup();
    await watch(topic);
    const same = await watch(topic, "项目改期"), different = await watch(other, "产品改期");
    classify.mockRejectedValueOnce(new Error("unavailable"));
    await run("unavailable");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await hub.assistantLedger.listUndigestedEvents()).toHaveLength(1);
    expect((await inbox()).items.some((i) => i.summary.includes("尚未分析"))).toBe(true);
    classify.mockResolvedValue(choice([same.id, different.id]));
    await hub.assistantSorter.recoverUndigested();
    await hub.assistantSorter.flushAll();
    await hub.assistantCoordinator.waitIdle();
    expect(notify).toHaveBeenCalledTimes(2);
    expect((await inbox()).items.map((i) => i.linkedTopicId).sort()).toEqual([topic, other].sort());
    expect((await inbox()).watchRules?.map((r) => r.triggerCount)).toEqual([1, 1, 1]);
    expect(await hub.assistantLedger.listUndigestedEvents()).toHaveLength(0);
    expect((await hub.assistantLedger.sorterHistory()).map((h) => h.outcome)).toEqual(["delivered", "unresolved"]);
  });

  it("recovers one failed recipient while keeping the first receipt and failure evidence", async () => {
    const { hub, topic, other, watch, run, inbox, classify, notify } = await setup();
    await watch(topic);
    const semantic = await watch(other, "改期提醒");
    await hub.harness.commit(async (tx) => {
      const state = await tx.doc(KuloStateDoc);
      state.pausedChats ??= {};
      state.pausedChats[String(state.topics![other]!.conversationId)] = { pausedAt: Date.now(), pendingInputs: [] };
    }, BG);
    classify.mockResolvedValue(JSON.stringify({ ...JSON.parse(choice([semantic.id])), suggested: "verify" }));
    const wake = vi.spyOn(hub.assistantProactiveWake, "executeWake").mockRejectedValueOnce(new Error("target_offline"));
    await run("one-offline");
    expect(await hub.assistantLedger.pendingDispatches()).toHaveLength(1);
    expect((await inbox()).items.map((i) => i.linkedTopicId)).toEqual([topic]);
    expect(notify).toHaveBeenCalledTimes(1);
    await hub.assistantSorter.recoverUndigested();
    await hub.assistantCoordinator.waitIdle();
    expect((await inbox()).items.map((i) => i.linkedTopicId).sort()).toEqual([topic, other].sort());
    expect((await inbox()).watchRules?.map((r) => r.triggerCount)).toEqual([1, 1]);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(await hub.assistantLedger.pendingDispatches()).toHaveLength(0);
    expect(await hub.assistantLedger.sorterHistory()).toMatchObject([{
      outcome: "delivered", attempts: [
        { outcome: "failed", recipients: [{ topicId: topic, outcome: "delivered" }, { topicId: other, outcome: "failed" }] },
        { outcome: "delivered", recipients: [{ topicId: topic, outcome: "deduplicated" }, { topicId: other, outcome: "delivered" }] },
      ],
    }]);
  });

  it("keeps an independent watch on its archived topic and never substitutes the root if deleted", async () => {
    const { hub, other, watch, run, inbox, classify, notify } = await setup();
    const rule = await watch(other, "改期提醒");
    classify.mockImplementationOnce(async () => {
      await hub.patchTopic(other, { archived: true });
      return choice([rule.id]);
    });
    await run("archived");
    expect((await inbox()).items.map((i) => i.linkedTopicId)).toEqual([other]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.topics?.[other]?.archived).toBe(true);
    classify.mockImplementationOnce(async () => {
      await hub.deleteTopic(other);
      return choice([rule.id]);
    });
    await run("deleted");
    expect(notify).toHaveBeenCalledTimes(1);
    expect((await hub.assistantLedger.sorterHistory())[0]).toMatchObject({
      outcome: "invalid", recipients: [{ topicId: other, outcome: "invalid" }],
    });
  });

  it("requires confirmed owner deletion and removes the linked reminder, history and index", async () => {
    const { hub, topic, watch, run, inbox, startHttpServer } = await setup();
    await watch(topic);
    await run("delete-owner");
    const [entry] = await hub.assistantLedger.sorterHistory();
    const eventIds = entry!.digest.eventIds;
    const { api } = await startHttpServer();
    const route = "/api/assistant/events/delete";
    const payload = { eventIds, confirmed: true };
    expect((await api.post(route, payload, { headers: { origin: "https://invalid.example" } })).status).toBe(403);
    expect((await api.post(route, { eventIds })).status).toBe(400);
    expect((await api.post(route, { confirmed: true, eventIds: ["*"] })).status).toBe(400);
    expect((await inbox()).items).toHaveLength(1);
    expect(await api.post(route, payload)).toMatchObject({ status: 200, data: { deleted: 1 } });
    expect((await inbox()).items).toEqual([]);
    expect(await hub.assistantLedger.sorterHistory({ eventIds })).toEqual([]);
    expect(await hub.assistantLedger.searchDigests({ query: "发布时间" })).toEqual([]);
    expect(await api.post(route, payload)).toMatchObject({ status: 200, data: { deleted: 0 } });
  });

  it("keeps a pending notice if only the second scoped batch in one chat was classified", async () => {
    const { hub, topic, inbox, classify } = await setup();
    for (const sender of ["运营", "客服"]) {
      await hub.assistantWatchRules.create({
        label: sender, condition: "产品改期", senders: [sender], apps: ["lark"], targetTopicId: topic, mode: "continuous",
      });
    }
    classify.mockRejectedValueOnce(Error("temporary interruption")).mockResolvedValue(choice());
    await hub._ingestInternalAssistantEvents("lark-cli", [event("unread"), { ...event("reviewed"), sender: "客服", title: "运营群" }]);
    await hub.assistantSorter.flushAll();
    expect(classify).toHaveBeenCalledTimes(2);
    expect((await inbox()).items).toMatchObject([{ summary: expect.stringContaining("尚未分析") }]);
    await hub.assistantSorter.recoverUndigested();
    await hub.assistantSorter.flushAll();
    expect((await inbox()).items).toEqual([]);
  });

  it("checks the camera grant again before promoting a historical alert into a chat", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: false });
    await hub.configureAssistantHomeAssistant({ enabled: true });
    const snapshotRef = hub.assistantLedger.stageHaSnapshot(Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1]), "image/jpeg", "camera.disabled");
    await hub._ingestInternalAssistantEvents("home-assistant", [makeConnectorEvent({
      nativeEventId: "ha:doorway:1", appId: "home-assistant", appLabel: "智能家居", title: "门口告警", body: "门口出现异常活动", snapshotRef,
    })]);
    await hub.assistantSorter.flushAll();
    await hub.assistantCoordinator.waitIdle();
    const card = (await hub.getAssistantItemsSnapshot()).items[0]!;
    await expect(hub.assistantCoordinator.performItemAction({
      itemId: card.id, expectedRevision: card.revision, action: "promote_to_topic",
    })).rejects.toMatchObject({ status: 403, code: "assistant_source_revoked" });
    expect(hub.assistantLedger.readHaSnapshot(snapshotRef)).toBeDefined();
  });

  it("rejects invalid model decisions and checks permissions again at each destination", async () => {
    const { hub, topic, other, watch, run, inbox, classify } = await setup();
    const exact = await watch(topic), revoked = await watch(other, "改期提醒");
    classify.mockImplementationOnce(async () => {
      await hub.assistantWatchRules.update(revoked.id, { status: "paused" });
      return choice([revoked.id]);
    });
    await run("revoked");
    expect((await inbox()).items.map((i) => i.linkedTopicId)).toEqual([topic]);
    expect((await inbox()).watchRules?.find((r) => r.id === revoked.id)?.status).toBe("paused");
    await hub.assistantWatchRules.update(exact.id, { status: "paused" });
    await watch(other, "新的改期提醒");
    classify.mockResolvedValueOnce("{}");
    await run("bad");
    expect(await hub.assistantLedger.listUndigestedEvents()).toHaveLength(1);
    expect((await hub.assistantLedger.sorterHistory())[0]?.outcome).toBe("unresolved");
  });
});

describe("sorter boundaries", () => {
  it("rechecks source permission after policy lookup and before sending any content", async () => {
    const ledger = openLedger(useTempDir("kulo-sorter-stale-")), complete = vi.fn(), notify = vi.fn();
    let active = true;
    const sorter = new AssistantSorter({
      ledger, redact: plain, onNotifyBrain: notify, ambientModel: { completeZeroToolJson: complete } as never,
      getWatchConfig: async () => { const enabled = active; return { rules: [], isAppActive: () => enabled }; },
      getSorterPolicy: async () => { active = false; return { version: "v1", instructions: "只看发布" }; },
    });
    const batch = makeConnectorBatch({ driverId: "lark-cli", events: [event("old-policy")] });
    sorter.enqueue((await ledger.ingestBatch("local", batch, plain)).inserted);
    await sorter.flushAll();
    await sorter.close();
    expect(complete).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(await ledger.sorterHistory()).toMatchObject([{ outcome: "invalid", decision: { reason: "revoked" } }]);
  });

  it("keeps intake accounting when a recall and old edit arrive in the same source batch", async () => {
    const ledger = openLedger(useTempDir("kulo-sorter-batch-recall-"));
    const original = event("withdraw"), recall = { ...original, eventVersion: "removed", messageMeta: { deleted: true } };
    const batch = makeConnectorBatch({ driverId: "lark-cli", events: [original, recall, { ...original, eventVersion: "old-edit" }] });
    const { inserted, deduplicatedCount } = await ledger.ingestBatch("local", batch, plain);
    expect(inserted.length + deduplicatedCount).toBe(batch.events.length);
    expect(inserted.every((e) => e.messageMeta?.deleted && !e.body.includes("发布时间"))).toBe(true);
    expect(await ledger.listUndigestedEvents()).toEqual([]);
  });

  it("reclassifies retained events after another message in the same prompt is withdrawn", async () => {
    const ledger = openLedger(useTempDir("kulo-sorter-mixed-recall-"));
    const batch = makeConnectorBatch({ driverId: "lark-cli", events: [event("withdraw"), event("other")] });
    const complete = vi.fn().mockImplementationOnce(async () => {
      await ledger.ingestBatch("local", { ...batch, events: [{ ...event("withdraw"), eventVersion: "withdrawn", messageMeta: { deleted: true } }] }, plain);
      return JSON.stringify({ ...JSON.parse(choice()), digest: "已撤回的原文" });
    }).mockResolvedValue(choice());
    const sorter = new AssistantSorter({ ledger, ambientModel: { completeZeroToolJson: complete } as never, onNotifyBrain: vi.fn(), redact: plain });
    sorter.enqueue((await ledger.ingestBatch("local", batch, plain)).inserted);
    await sorter.flushAll();
    await sorter.close();
    expect(complete).toHaveBeenCalledTimes(2);
    expect(await ledger.sorterHistory()).toMatchObject([{ digest: { digest: "产品发布时间改到三点" }, events: [{ nativeEventId: "other" }] }]);
  });

  it("retries derived erasure after restart even though the source deletion was already committed", async () => {
    const dir = useTempDir("kulo-delete-retry-"), ledger = openLedger(dir);
    const batch = makeConnectorBatch({ driverId: "lark-cli", events: [event("erase")] });
    const id = (await ledger.ingestBatch("local", batch, plain)).inserted[0]!.id;
    ledger.setOnEventsDeleted(vi.fn().mockRejectedValue(new Error("store_unavailable")));
    await expect(ledger.deleteEvents([id])).rejects.toThrow("store_unavailable");
    await ledger.close();
    const copy = openLedger(dir), erased = vi.fn().mockResolvedValue(undefined);
    copy.setOnEventsDeleted(erased);
    const sorter = new AssistantSorter({ ledger: copy, ambientModel: {} as never, onNotifyBrain: vi.fn(), redact: plain });
    await sorter.recoverUndigested();
    await sorter.recoverUndigested();
    await sorter.close();
    expect(erased).toHaveBeenCalledExactlyOnceWith([id]);
    expect(await copy.readEventsByIds([id], plain)).toEqual([]);
  });
  it("keeps failed attempts pending, rechecks the original subscription and does not route old events to new rules", async () => {
    const dir = useTempDir("kulo-sorter-pending-");
    const rule = { id: "old", status: "active" as const, mode: "continuous" as const, label: "发布", condition: "产品改期", createdAt: 1, updatedAt: 1 };
    let active = rule;
    const first = openLedger(dir);
    const complete = vi.fn().mockResolvedValue(JSON.stringify({ ...JSON.parse(choice()), matchedRuleIds: ["invented"] }));
    const notify = vi.fn(), onUnanalyzed = vi.fn().mockResolvedValue(undefined);
    const create = (ledger: AssistantLedger) => new AssistantSorter({
      ledger, redact: plain, onNotifyBrain: notify, onUnanalyzed,
      getWatchConfig: async () => ({ rules: [active] }),
      ambientModel: { completeZeroToolJson: complete } as never,
    });
    const sorter = create(first);
    const { inserted } = await first.ingestBatch("local", makeConnectorBatch({ driverId: "lark-cli", events: [event("bad")] }), plain);
    sorter.enqueue(inserted);
    await sorter.flushAll();
    expect(onUnanalyzed).toHaveBeenCalledOnce();
    expect(await first.sorterHistory()).toMatchObject([{ outcome: "unresolved", decision: { reason: "invalid_decision" } }]);
    expect((await first.larkCursorStore().inspectEvents!(["office"], 0, Date.now())).pending).toBe(true);
    await sorter.close();
    await first.close();
    active = { ...rule, id: "new" };
    const copy = openLedger(dir), next = create(copy);
    expect(await next.recoverUndigested()).toBe(1);
    await next.flushAll();
    await next.close();
    expect(complete).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
    expect((await copy.sorterHistory()).map((r) => r.outcome)).toEqual(["invalid", "unresolved"]);
    expect((await copy.larkCursorStore().inspectEvents!(["office"], 0, Date.now())).pending).toBe(false);
  });

  it("erases derived judgments, full-text entries and pending delivery on recall, and rejects late completions", async () => {
    const ledger = openLedger(useTempDir("kulo-sorter-recall-"));
    const removed = vi.fn().mockResolvedValue(undefined);
    ledger.setOnEventsDeleted(removed);
    const ingest = (id: string, recall = false) => ledger.ingestBatch("local", makeConnectorBatch({
      driverId: "lark-cli", events: [{ ...event(id), ...(recall ? { eventVersion: "deleted", messageMeta: { deleted: true } } : {}) }],
    }), plain);
    const notify = vi.fn();
    const sorter = new AssistantSorter({
      ledger, redact: plain, onNotifyBrain: notify, getWatchConfig: async () => ({ rules: [] }),
      ambientModel: { completeZeroToolJson: vi.fn().mockResolvedValueOnce(JSON.stringify({
        ...JSON.parse(choice()), disposition: "notify_brain", urgency: "high", evidence: "发布时间改到三点",
      })).mockImplementationOnce(async () => { await ingest("late", true); return choice(); }) } as never,
    });
    const { inserted } = await ingest("previous");
    sorter.enqueue(inserted);
    await sorter.flushAll();
    expect(await ledger.pendingDispatches()).toHaveLength(1);
    await ledger.settleDispatch(notify.mock.calls[0]![0].dispatchIds, "delivered");
    expect((await ledger.sorterHistory())[0]).toMatchObject({ decision: { evidence: "发布时间改到三点" } });
    await ingest("previous", true);
    expect(removed).toHaveBeenCalledWith([inserted[0]!.id]);
    expect(await ledger.searchDigests({ query: "发布时间" })).toEqual([]);
    expect(await ledger.sorterHistory()).toMatchObject([{ outcome: "invalid", events: [{ messageMeta: { deleted: true } }] }]);
    expect(JSON.stringify(await ledger.sorterHistory())).not.toContain("发布时间");
    const late = await ingest("late");
    sorter.enqueue(late.inserted);
    await sorter.flushAll();
    await sorter.close();
    expect(await ledger.sorterHistory({ eventIds: late.inserted.map((e) => e.id) })).toEqual([]);
    expect(await ledger.pendingDispatches()).toEqual([]);
    expect(await ledger.listUndigestedEvents()).toEqual([]);
  });

  it("keeps unrelated messages out of scoped subscriptions, enforces the event cap and does not expose one-time codes", async () => {
    const ledger = openLedger(useTempDir("kulo-sorter-scopes-"));
    const complete = vi.fn().mockResolvedValue(choice());
    const sorter = new AssistantSorter({
      ledger, redact: plain, onNotifyBrain: vi.fn(), ambientModel: { completeZeroToolJson: complete } as never,
      getWatchConfig: async () => ({ rules: [
        { id: "other", status: "active", mode: "continuous", label: "其他账户", condition: "发布", apps: ["lark:other"], createdAt: 1, updatedAt: 1 },
        { id: "office", status: "active", mode: "continuous", label: "当前账户", condition: "发布", senders: ["运营"], createdAt: 1, updatedAt: 1 },
      ] }),
    });
    const entries = Array.from({ length: 16 }, (_, i) => ({ ...event(`bulk${i}`), body: `产品发布第${i}条` }));
    entries.splice(1, 0, { ...event("misc"), sender: "其他人", body: "无关消息" });
    entries.push({ ...event("code"), body: "一次性密码示例" });
    const { inserted } = await ledger.ingestBatch("local", makeConnectorBatch({ driverId: "lark-cli", events: entries }), plain);
    sorter.enqueue(inserted);
    await sorter.flushAll();
    await sorter.close();
    const prompts = complete.mock.calls.map(([i]) => i.userContent as string);
    expect(prompts.filter((p) => p.includes("当前账户"))).toHaveLength(2);
    expect(prompts.filter((p) => p.includes("当前账户")).every((p) => !p.includes("无关消息"))).toBe(true);
    expect(prompts.some((p) => p.includes("其他账户") || p.includes("omittedEvents") || p.includes("一次性密码示例"))).toBe(false);
    expect((await ledger.sorterHistory()).flatMap((h) => h.events)).toHaveLength(entries.length);
    expect((await ledger.sorterHistory({ appIds: ["lark:other"] }))).toEqual([]);
  });

  it("makes explicit deletion idempotent and prevents hidden sources from appearing in tool history", async () => {
    const ledger = openLedger(useTempDir("kulo-sorter-delete-"));
    const batch = makeConnectorBatch({ driverId: "lark-cli", events: [event("delete")] });
    const { inserted } = await ledger.ingestBatch("local", batch, plain);
    const eventIds = inserted.map((e) => e.id);
    await ledger.recordDigest({ appId: "lark:office", appLabel: "飞书", category: "message", digest: "产品发布",
      createdAt: Date.now(), eventIds, disposition: "archive", urgency: "low", situationKey: "work" }, plain);
    ledger.setHistoryAccess(async () => () => false);
    expect(await ledger.searchDigests()).toEqual([]);
    expect(await ledger.readEventsByIds(eventIds, plain)).toEqual([]);
    ledger.setHistoryAccess(async () => () => true);
    expect(await ledger.searchDigests({ query: "产品发布" })).toHaveLength(1);
    expect(await ledger.deleteEvents(eventIds)).toBe(1);
    expect(await ledger.deleteEvents(eventIds)).toBe(0);
    expect(await ledger.searchDigests({ query: "产品发布" })).toEqual([]);
    expect(await ledger.readEventsByIds(eventIds, plain)).toEqual([]);
    expect(await ledger.sorterHistory({ eventIds })).toEqual([]);
    expect((await ledger.ingestBatch("local", batch, plain)).deduplicatedCount).toBe(1);
  });
});
