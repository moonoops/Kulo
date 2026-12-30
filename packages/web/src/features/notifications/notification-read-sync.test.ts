import { isValidElement } from "react";
import type { MainSessionNotificationEvent, TopicSummary } from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { mockFetchRoutes } from "../../../test/helpers/fixtures";
import { QUIET_HOURS_CHANGED } from "../../kulo-api-rest";
import type { HubConnection } from "../shell/use-workbench-state";
import { useKuloNotifications } from "./use-kulo-notifications";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

afterEach(() => {
  resetReactHarness();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Routes = ReturnType<HubConnection["readChatRoutes"]>;
const topic = (lastAssistantMessageAt = 0, patch: Partial<TopicSummary> = {}) => ({
  id: "A", title: "A", conversationId: 3, createdAt: 1, updatedAt: 1, lastAssistantMessageAt, ...patch,
});
const activity = (lastAssistantMessageAt: number, busy = false) =>
  ({ busy, queuedCount: 0, lastAssistantMessageId: 1, lastAssistantMessageAt });
const reply = (messageAt: number, kind: MainSessionNotificationEvent["kind"] = "reply_completed") =>
  ({ topicId: "A", kind, messageAt, createdAt: 90, id: kind + "-" + messageAt });
const tick = () => vi.advanceTimersByTimeAsync(0);

async function mount(desktop: boolean, patch: Partial<Routes> = {}) {
  vi.useFakeTimers();
  let focused = false, dock = 0;
  const setBadge = vi.fn(async (n: number) => { dock = n; });
  const notify = vi.fn(async () => {});
  const invalidate = vi.fn(async (change: number | string | null) => { if (typeof change !== "string") dock = 0; });
  const preferences = { get: async () => ({ backgroundRunning: true }) };
  const bridge = { preferences, notify, setBadge, invalidateNotifications: invalidate };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("http://localhost"), kuloDesktop: desktop ? bridge : undefined }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { title: "Kulo", hidden: false, hasFocus: () => focused, querySelector: () => null }));
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("BroadcastChannel", undefined);
  const shown: { close: ReturnType<typeof vi.fn>; tag?: string }[] = [];
  vi.stubGlobal("Notification", class {
    static permission = "granted";
    close = vi.fn();
    constructor(_title: string, opts: NotificationOptions) { shown.push({ close: this.close, tag: opts.tag }); }
  });
  mockFetchRoutes({ "/api/quiet-hours": { enabled: false, timezone: "UTC", revision: 0, start: "23:00", end: "08:00", mode: "smart" } });
  const routes: Routes = {
    topics: [topic()], projects: [], tickets: [], ticketsLoaded: true, connected: true, subscriptionsReady: true,
    deliveryScope: "test", topicReadAt: {}, topicActivities: {}, ...patch,
  };
  let emit!: (event: MainSessionNotificationEvent) => void;
  const readChatRoutes = () => routes;
  const subscribeNotification: HubConnection["subscribeNotification"] = fn => { emit = fn; return () => {}; };
  const draw = (patch: Partial<Routes> = {}, localReadAt?: Record<string, number>, deferredTopicId?: string) => renderWithHooks(() => {
    Object.assign(routes, patch);
    const hub = { ...routes, readChatRoutes, subscribeNotification } as HubConnection;
    useKuloNotifications(hub, { agentName: "Kulo", onOpenTopic: vi.fn(), localReadAt, deferredTopicId });
  });
  draw(); await tick(); draw();
  return { emit, invalidate, draw, shown, setBadge, notify, badge: () => dock,
    focus() { focused = true; window.dispatchEvent(new Event("focus")); } };
}

it("does not flash a Dock badge for a displayed group reply before the shared acknowledgement", async () => {
  const { emit, draw, focus, setBadge, badge } = await mount(true);
  focus();
  emit(reply(10));
  draw({ topicActivities: { A: activity(10, true) } }, { A: 10 });
  await tick();
  expect(setBadge).not.toHaveBeenCalledWith(1);
  emit(reply(20));
  await tick();
  expect(badge()).toBe(1);
  draw({}, { A: 20 });
  expect(badge()).toBe(0);
  draw({ topicReadAt: { A: 20 } });
  await tick();
  expect(badge()).toBe(0);
});

it("reapplies the same native count on reconnect and retracts the delivered event on a remote read", async () => {
  const { emit, draw, invalidate, badge, focus } = await mount(true);
  emit(reply(10));
  await tick();
  expect(badge()).toBe(1);
  draw({ connected: false, subscriptionsReady: false });
  focus();
  expect(badge()).toBe(0);
  draw({ connected: true, subscriptionsReady: true });
  await tick();
  expect(badge()).toBe(1);
  draw({ topicReadAt: { A: 10 } });
  expect(invalidate).toHaveBeenCalledWith("reply_completed-10");
  expect(badge()).toBe(0);
});

it("restores a first reply missed offline and follows live activity without replaying notifications", async () => {
  const { draw, notify, badge } = await mount(true, { topics: [topic(10)] });
  expect(badge()).toBe(1);
  draw({ topicReadAt: { A: 10 } });
  expect(badge()).toBe(0);
  draw({ topicActivities: { A: activity(30) } });
  await tick();
  expect(badge()).toBe(1);
  draw({ topics: [topic(0, { conversationId: 5 })], topicActivities: {} });
  await tick();
  expect(badge()).toBe(0);
  expect(notify).not.toHaveBeenCalled();
});

it("closes only covered browser replies, preserving newer replies, confirmations and failures", async () => {
  const { emit, draw, shown } = await mount(false);
  emit(reply(10)); emit(reply(20)); emit(reply(10, "attention_required")); emit(reply(10, "run_failed"));
  await tick();
  expect(shown).toHaveLength(4);
  draw({ topicReadAt: { A: 10 } });
  await tick();
  expect(shown.map(n => n.close.mock.calls.length)).toEqual([1, 0, 0, 0]);
  expect(new Set(shown.map(n => n.tag)).size).toBe(3);
  expect(document.title).toBe("(3) Kulo");
  draw({ topicReadAt: { A: 20 } });
  await tick();
  expect(shown.map(n => n.close.mock.calls.length)).toEqual([1, 1, 0, 0]);
  expect(document.title).toBe("(2) Kulo");
});

it("rejects invalid reply positions and draft targets before publication", async () => {
  const { emit, draw, notify, setBadge } = await mount(true);
  emit(reply(-1)); emit(reply(2.3)); emit(reply(Number.NaN));
  await tick();
  draw({ topics: [topic(0, { draft: true })] });
  emit(reply(60));
  await tick();
  expect(notify).not.toHaveBeenCalled();
  expect(setBadge.mock.calls.every(([n]) => n === 0)).toBe(true);
});

it("keeps the newest notification when a delayed older reply arrives in the same coalescing window", async () => {
  const { emit, draw, notify, invalidate, badge } = await mount(true);
  emit(reply(30)); emit(reply(10)); emit(reply(20, "attention_required"));
  await tick();
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ eventId: "reply_completed-30" }));
  expect(badge()).toBe(3);
  draw({ topicReadAt: { A: 10 } });
  await tick();
  expect(badge()).toBe(2);
  expect(invalidate).not.toHaveBeenCalledWith("reply_completed-30");
  expect(invalidate).not.toHaveBeenCalledWith("attention_required-20");
});

it("counts only new legacy activity when a previous read cursor is unavailable", async () => {
  const old = { id: "A", title: "A", conversationId: 3, createdAt: 1, updatedAt: 1 };
  const { draw, notify, badge } = await mount(true, { topics: [old], topicActivities: { A: activity(10) } });
  expect(badge()).toBe(0);
  draw({ topicActivities: { A: activity(20) } });
  await tick();
  expect(badge()).toBe(1);
  expect(notify).not.toHaveBeenCalled();
});

it("does not infer a reply from an outgoing message timestamp on a legacy Hub", async () => {
  const old = { id: "A", title: "A", conversationId: 3, createdAt: 1, updatedAt: 2, lastMessageAt: 20 };
  const { draw, badge } = await mount(true, { topics: [old], topicReadAt: { A: 10 } });
  draw({ topics: [{ ...old, lastMessageAt: 30 }] });
  await tick();
  expect(badge()).toBe(0);
});

it("defers only replies while waiting for their frame and restores them on departure without a read", async () => {
  const { emit, draw, invalidate, badge } = await mount(true);
  emit(reply(10, "attention_required")); emit(reply(20, "run_failed"));
  await tick();
  expect(badge()).toBe(2);
  emit(reply(30));
  draw({ topicActivities: { A: activity(30, true) } }, undefined, "A");
  await tick();
  expect(badge()).toBe(2);
  expect(invalidate).not.toHaveBeenCalledWith("reply_completed-30");
  draw();
  await tick();
  expect(badge()).toBe(3);
  draw({}, { A: 30 });
  await tick();
  expect(badge()).toBe(2);
  expect(invalidate).toHaveBeenCalledWith("reply_completed-30");
});

it("removes stale pending and displayed events on archive or conversation replacement", async () => {
  const { emit, draw, invalidate, badge } = await mount(true);
  emit(reply(10));
  await tick();
  draw({ topics: [topic(0, { conversationId: 4 })] });
  expect(invalidate).toHaveBeenCalledWith("reply_completed-10");
  expect(badge()).toBe(0);
  emit(reply(20));
  await tick();
  draw({ topics: [topic(20, { conversationId: 4, archived: true })] });
  expect(invalidate).toHaveBeenCalledWith("reply_completed-20");
  expect(badge()).toBe(0);
});

it("uses the known assistant position instead of the delivery time when an event omits messageAt", async () => {
  const { emit, draw, badge, notify } = await mount(true, { topics: [topic(20)] });
  emit({ ...reply(20), messageAt: undefined });
  await tick();
  expect(badge()).toBe(1);
  draw({ topicReadAt: { A: 20 } });
  await tick();
  expect(badge()).toBe(0);
  emit({ ...reply(20), id: "delayed", messageAt: undefined });
  await tick();
  expect(notify).toHaveBeenCalledOnce();
});

it("delivers a legacy background toast without inventing a read position before the reply arrives", async () => {
  const { emit, draw, badge, notify, invalidate } = await mount(true);
  emit({ ...reply(30), messageAt: undefined });
  await tick();
  expect(notify).toHaveBeenCalledOnce();
  expect(badge()).toBe(0);
  draw({ topicActivities: { A: activity(30) } });
  await tick();
  expect(badge()).toBe(1);
  draw({ topicReadAt: { A: 30 } });
  expect(badge()).toBe(0);
  expect(invalidate).toHaveBeenCalledWith("reply_completed-30");
});

it("rechecks an updated notification policy without losing unrelated active alerts or replaying toasts", async () => {
  const { emit, draw, badge, notify, invalidate } = await mount(true);
  emit(reply(10)); emit(reply(20, "run_failed"));
  await tick();
  expect(badge()).toBe(2);
  const policy = { enabled: false, timezone: "UTC", revision: 1, start: "22:00", end: "08:00", mode: "smart" };
  mockFetchRoutes({ "/api/quiet-hours": policy });
  window.dispatchEvent(new CustomEvent(QUIET_HOURS_CHANGED, { detail: policy }));
  await tick();
  expect(badge()).toBe(2);
  draw({ topicReadAt: { A: 10 } });
  await tick();
  expect(badge()).toBe(1);
  expect(invalidate).toHaveBeenCalledWith("reply_completed-10");
  expect(invalidate).not.toHaveBeenCalledWith("run_failed-20");
  expect(notify).toHaveBeenCalledTimes(2);
});
