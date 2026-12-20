import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { InboxDoc, type ConversationView, type EntryRecord, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { MainCheckin } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { LarkConnectorService, type LarkExecResult } from "../packages/hub/src/connectors/lark-connector.js";
import { KuloMainCheckinsDoc } from "../packages/hub/src/main-checkin-scheduler.js";
import { CoordinatorEventEntry } from "../packages/hub/src/state.js";
import { extractDisplayMessages, extractLiveState } from "../packages/hub/src/hub-display-projection.js";
import { createMainCheckinTool } from "../packages/hub/src/tools-assistant.js";
import { createHubFixture, sendAndWait, textTurn } from "./helpers/hub-harness.js";
import { registerCleanup } from "./helpers/temp-env.js";

const ok = (data: unknown): LarkExecResult => ({ ok: true, stdout: JSON.stringify({ ok: true, data }), stderr: "" });
const profile = "work";
const auth = () => ok({
  appId: "app", identities: { user: { openId: "self", available: true, scope: "search:message", tokenStatus: "valid" } },
});
const empty = () => ok({ messages: [], has_more: false });
const failed = () => ({ ok: false, stdout: "", stderr: "timeout" });
const schedule = { kind: "interval", everySeconds: 1800 } as const;
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 2));

async function fixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  const respond = vi.fn(() => textTurn("checked"));
  const { hub } = await createHubFixture({ respond, enableLocalEnv: false });
  const config = { enabled: true, selectedProfiles: [profile] };
  await hub.harness.commit(async (tx) => { (await tx.doc(AssistantDoc)).lark = config; }, BG);
  const calendar = vi.fn(() => ok({ events: [] })), messages = vi.fn(empty);
  const onEvents = vi.fn((name, events) => hub._ingestInternalAssistantEvents("lark-cli", events, `lark:${name}`));
  const lark = new LarkConnectorService({
    persistedConfig: async () => config, saveConfig: vi.fn(), cursorStore: hub.assistantLedger.larkCursorStore(),
    redact: (s) => s, onEvents,
    runner: async (_exe, args) => {
      if (args.includes("auth")) return auth();
      if (args.includes("+agenda")) return calendar();
      if (args.includes("+chat-list")) return ok({ chats: [], has_more: false });
      if (args.includes("+messages-search")) return messages();
      if (args.includes("+messages-mget")) return empty();
      throw Error("unexpected synthetic CLI command");
    },
  });
  registerCleanup(() => lark.close());
  vi.spyOn(hub.larkConnector, "inspectCheckin").mockImplementation((since, until) => lark.inspectCheckin(since, until));
  const push = vi.fn();
  hub.subscribe({ onNotification: push });
  const ambient = vi.spyOn(hub.ambientModel, "completeZeroToolJson");
  const wake = vi.spyOn(hub.assistantProactiveWake, "executeWake");
  const tool = createMainCheckinTool(() => hub.mainCheckins);
  const api = { conversationId: hub.rootConversation.id, snapshot: hub.harness.snapshot.bind(hub.harness) } as unknown as ToolExecutionApi;
  const create = async (delivery?: MainCheckin["delivery"]) => {
    const res = await tool.execute({
      action: "create", domain: "general", title: "Check", instruction: "Check for Lark changes", enabled: true,
      schedule_kind: schedule.kind, every_seconds: schedule.everySeconds, ...(delivery ? { delivery } : {}),
    }, api, BG);
    expect(res.isError).toBeFalsy();
    const result = res.output?.[0];
    if (result?.type !== "text") throw Error("the schedule tool did not return a check-in");
    const { checkin } = JSON.parse(result.text) as { checkin: MainCheckin };
    expect(checkin).toMatchObject({ domain: "general", enabled: true });
    expect(checkin.delivery).toBe(delivery);
    return checkin;
  };
  const tick = async (id: string) => {
    const at = (await hub.mainCheckins.get(id))!.nextRunAt!;
    vi.setSystemTime(at);
    hub.harness.resume();
    for (let i = 0; i < 500; i++) {
      const plan = await hub.mainCheckins.get(id);
      if (plan?.lastRunAt === at) {
        if (plan.lastOutcome !== "completed") return plan;
        const { live } = await hub.getTopicView();
        if (!live.busy && !live.queuedCount) return plan;
      }
      await pause();
    }
    throw Error("the scheduled check did not complete");
  };
  const entries = async () => (await hub.rootConversation.entries({}, 100, undefined, BG)).items;
  return { hub, lark, calendar, messages, onEvents, respond, ambient, wake, push, create, tick, entries, tool, api };
}

afterEach(() => vi.useRealTimers());

describe("change-only Lark check-ins", () => {
  it("changes only the listed occurrence through the built-in tool and rejects stale or wrong-topic references", async () => {
    const { hub, create, tool, api, tick } = await fixture();
    const original = await create("always");
    const cmd = { action: "skip", checkin_id: original.id, plan_version: original.version, expected_at: original.nextRunAt! } as const;
    await expect(hub.mainCheckins.adjustNext(original.id, {
      conversationId: Number(api.conversationId) + 1, nextRunAt: cmd.expected_at, version: cmd.plan_version,
    })).rejects.toMatchObject({ status: 409 });
    expect((await tool.execute(cmd, api, BG)).isError).toBeFalsy();
    expect((await tool.execute(cmd, api, BG)).isError).toBe(true);
    const after = (await hub.mainCheckins.get(original.id))!;
    expect(after.nextRunAt).toBe(cmd.expected_at + 1800000);
    const next = after.nextRunAt! + 600000;
    expect((await tool.execute({ ...cmd, action: "move", plan_version: after.version, expected_at: after.nextRunAt, next_at: next }, api, BG)).isError).toBeFalsy();
    expect(await tick(original.id)).toMatchObject({ id: original.id, lastRunAt: next, nextRunAt: cmd.expected_at + 3600000 });
  });
  it("runs 100 scheduled checks from the real check-in tool without model work, wakes, messages, unread or pushes", async () => {
    const { hub, create, tick, entries, calendar, messages, onEvents, respond, ambient, wake, push } = await fixture();
    const plan = await create("lark_changes");
    const before = await entries(), topics = await hub.listTopics(), view = await hub.getTopicView();
    for (let i = 0; i < 100; i++) expect((await tick(plan.id)).lastOutcome).toBe("silent_ok");
    await hub.assistantSorter.flushAll();
    expect(calendar).toHaveBeenCalledTimes(100);
    expect(messages).toHaveBeenCalledTimes(100);
    for (const spy of [onEvents, ambient, wake, respond, push]) expect(spy).not.toHaveBeenCalled();
    expect(await entries()).toEqual(before);
    expect((await hub.getTopicView()).messages).toEqual(view.messages);
    expect(await hub.listTopics()).toEqual(topics);
    expect((await hub.harness.snapshot(InboxDoc, hub.rootConversation.id, BG))?.items ?? []).toEqual([]);
    const rec = (await hub.harness.snapshot(KuloMainCheckinsDoc, BG))!.checkins[plan.id]!;
    expect(rec.lastDeliveredOccurrenceKey).toBeUndefined();
    expect(rec.lastLarkCheck?.through).toBe(rec.lastRunAt);
    expect(await hub.mainCheckins.get(plan.id)).not.toHaveProperty("lastLarkCheck");
    await sendAndWait(hub, "Any updates?");
    expect((await hub.getTopicView()).messages.at(-1)?.text).toBe("checked");
  }, 30_000);

  it.each(["always", undefined] as const)("keeps existing plans and promised reports (%s) on the delivery path", async (delivery) => {
    const { hub, create, tick, entries, messages } = await fixture();
    const plan = await create(delivery);
    expect((await tick(plan.id)).lastOutcome).toBe("completed");
    expect(messages).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect((await entries()).filter(CoordinatorEventEntry.is)).toHaveLength(1));
    if (delivery) {
      expect(JSON.stringify((await entries()).find(CoordinatorEventEntry.is)?.model)).not.toContain("[COORDINATOR_OK]");
    }
    await hub.mainCheckins.pause(plan.id);
  });

  it("requires complete coverage and recovers a missed window before resuming silence", async () => {
    const { hub, create, tick, entries, messages } = await fixture();
    const { id } = await create("lark_changes");
    expect((await tick(id)).lastOutcome).toBe("silent_ok");
    messages.mockReturnValueOnce(failed());
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await hub.harness.snapshot(KuloMainCheckinsDoc, BG))!.checkins[id]!.lastLarkCheck).toBeUndefined();
    await vi.waitFor(async () => expect((await entries()).filter(CoordinatorEventEntry.is)).toHaveLength(1));
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await tick(id)).lastOutcome).toBe("silent_ok");
  });

  it("notices edits ingested by other polls, pending messages and watch items, without reclassifying duplicates", async () => {
    const { hub, lark, create, tick, messages, ambient } = await fixture();
    const { id } = await create("lark_changes");
    expect((await tick(id)).lastOutcome).toBe("silent_ok");
    const message = { message_id: "om_first", chat_id: "oc_work", chat_name: "Work", create_time: Date.now(),
      sender: { id: "ou_other" }, msg_type: "text", content: "A" };
    const poll = async (content: string) => {
      messages.mockReturnValue(ok({ messages: [{ ...message, content }] }));
      expect((await lark.syncNow()).ingestedCount).toBe(1);
      await hub.assistantSorter.flushAll();
    };
    ambient.mockResolvedValue(JSON.stringify({ disposition: "archive", digest: "classified" }));
    await poll("A");
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await tick(id)).lastOutcome).toBe("silent_ok");
    await poll("edited");
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await tick(id)).lastOutcome).toBe("silent_ok");
    expect(ambient).toHaveBeenCalledTimes(2);
    await hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).items.push({
        id: "needs-review", revision: 1, situationId: "s", kind: "decision", title: "Pending", summary: "Confirm",
        sourceApp: "lark:work", sourceLabel: "Lark", createdAt: Date.now(), updatedAt: Date.now(),
      });
    }, BG);
    expect((await tick(id)).lastOutcome).toBe("completed");
    await hub.harness.commit(async (tx) => { (await tx.doc(AssistantDoc)).items = []; }, BG);
    ambient.mockRejectedValue(new Error("no local model"));
    await poll("unclassified");
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await tick(id)).lastOutcome).toBe("completed");
  });

  it("does not swallow a calendar event becoming due even if its version stays the same", async () => {
    const { hub, create, tick, calendar, ambient } = await fixture();
    const { id } = await create("lark_changes");
    ambient.mockResolvedValue(JSON.stringify({ disposition: "archive", digest: "classified" }));
    const start = Date.now() + 90 * 60_000;
    calendar.mockReturnValue(ok({ events: [{ event_id: "appt", summary: "Review", start_time: start }] }));
    expect((await tick(id)).lastOutcome).toBe("completed");
    await hub.assistantSorter.flushAll();
    expect((await tick(id)).lastOutcome).toBe("silent_ok");
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await tick(id)).lastOutcome).toBe("silent_ok");
    expect(ambient).toHaveBeenCalledTimes(1);
  });

  it("keeps the last verified position when ingestion or a requested message backfill is incomplete", async () => {
    const { hub, create, tick, messages, onEvents } = await fixture();
    const { id } = await create("lark_changes");
    expect((await tick(id)).lastOutcome).toBe("silent_ok");
    const current = () => hub.assistantLedger.getLarkSyncCursor("app:self", "im");
    const watermark = (await current())!.completedUntilMs;
    onEvents.mockResolvedValueOnce({ inserted: 0, deduplicated: 0 });
    messages.mockReturnValueOnce(ok({ messages: [{ message_id: "om_gap", chat_id: "oc_work", chat_name: "Work",
      create_time: Date.now(), sender: { id: "ou_other" }, msg_type: "text", content: "A" }] }));
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await current())!.completedUntilMs).toBe(watermark);
    messages.mockReturnValueOnce(ok({ messages: [], message_ids: ["om_gap"] }));
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await current())!.completedUntilMs).toBe(watermark);
    expect((await current())!.pendingWindow).toBeDefined();
  });

  it("does not accept a partial or malformed page, or a source revoked during verification", async () => {
    const { hub, lark, create, tick, messages, calendar } = await fixture();
    const { id } = await create("lark_changes");
    expect((await tick(id)).lastOutcome).toBe("silent_ok");
    const current = () => hub.assistantLedger.getLarkSyncCursor("app:self", "im");
    const watermark = (await current())!.completedUntilMs;
    messages.mockReturnValueOnce(ok({ messages: [], has_more: true }));
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await current())!.completedUntilMs).toBe(watermark);
    messages.mockReturnValueOnce(ok({ invalid: "response" }));
    expect((await tick(id)).lastOutcome).toBe("completed");
    expect((await current())!.pendingWindow).toBeDefined();
    calendar.mockReturnValueOnce(ok({ events: [], has_more: true }));
    expect((await tick(id)).lastOutcome).toBe("completed");
    vi.mocked(hub.larkConnector.inspectCheckin).mockImplementationOnce(async (since, until) => {
      const observation = await lark.inspectCheckin(since, until);
      await hub.harness.commit(async (tx) => { (await tx.doc(AssistantDoc)).lark!.enabled = false; }, BG);
      return observation;
    });
    expect((await tick(id)).lastOutcome).toBe("skipped_paused");
  });

  it("preserves user quotations and literal replies, including live text, while hiding only internal acknowledgements", async () => {
    const { hub, respond } = await fixture();
    const marker = "[COORDINATOR_OK]";
    respond.mockReturnValue(textTurn(marker));
    await sendAndWait(hub, marker);
    expect((await hub.getTopicView()).messages.map((m) => m.text)).toEqual([marker, marker]);
    const manual = { kind: "kulo.user", id: 1, data: { text: marker, kuloContentVersion: 1, attachments: [] } } as unknown as EntryRecord;
    const internal = { kind: CoordinatorEventEntry.kind, id: 2, data: { eventKind: "main_scheduled_checkin" } } as unknown as EntryRecord;
    const reply = { kind: "pi.assistant", id: 3, model: [textTurn(marker)] } as unknown as EntryRecord;
    const live = (entry: EntryRecord) => extractLiveState({
      entries: [entry], docs: { "pi.live": { run: {}, generation: { message: { content: [{ type: "text", text: marker }] } } } },
    } as unknown as ConversationView).streamingText;
    expect(live(manual)).toBe(marker);
    expect(live(internal)).toBeUndefined();
    expect(extractDisplayMessages([internal, reply])).toEqual([]);
    expect(extractDisplayMessages([internal, manual, reply]).map((m) => m.text)).toEqual([marker, marker]);
  });
});
