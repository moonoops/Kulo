import { isValidElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ClientToHubMessage as C2H, TicketCardView as Card } from "@kulo/protocol";
import { renderWithHooks as renderH, resetReactHarness as resetH } from "../test/helpers/react-harness";
import { makeSettings, makeTicket, makeTopic, mockFetchRoutes } from "../test/helpers/fixtures";
import { PUSH_CONFIG_UPDATED_EVENT } from "./features/settings/apns-api";
import { useTicketReview } from "./features/tasks/use-ticket-review";
import { useTopicActivity } from "./features/topics/use-topic-activity";
import { useKuloNotifications } from "./features/notifications/use-kulo-notifications";
import { kuloRest, useKuloHubConnection } from "./kulo-api";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
vi.mock("./features/chat/reliable-outbox", async (orig) => {
  const s = await orig<typeof import("./features/chat/reliable-outbox")>();
  return { ...s, createIndexedDbOutboxStorage: s.createMemoryOutboxStorage };
});
class WS {
  static OPEN = 1;
  static list: WS[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (e: { data: string }) => void;
  sent: C2H[] = [];
  constructor(public url: string) { WS.list.push(this); } open() {
    this.readyState = 1;
    this.onopen?.();
  }
  rx(...fs: unknown[]) { fs.forEach((f) => this.onmessage?.({ data: JSON.stringify(f) })); }
  send(d: string) { this.sent.push(JSON.parse(d)); } close() {
    this.readyState = 3;
    this.onclose?.();
  }
}
const [TS, SS] = ["topic.select", "state.sync"] as const;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const adv = (n: number) => vi.advanceTimersByTimeAsync(n);
const ren = () => renderH(() => useKuloHubConnection());
const has = (o: Record<string, unknown>) => expect(ren()).toMatchObject(o);
const at = (activeTopicId: string, x = {}) => has({ activeTopicId, ...x });
const sel = (...ids: string[]) => ids.forEach((id) => ren().selectTopic(id));
const qp = (w: WS, k: string) => new URL(w.url).searchParams.get(k);
const card = (id: string, updatedAt: number) => makeTicket({ id, updatedAt, title: `r${updatedAt}` });
const slots = { max: 3, used: 1, queuedCount: 0 };
const live = (busy = false, queuedCount = 0) => ({ busy, activeTools: [], queuedCount });
const topics = ["root", "A", "B"].map((id, conversationId) => makeTopic({ id, conversationId, title: id }));
const msg = (id: number) => ({ id, text: `m${id}`, role: "user" as const });
const F = (t: string, x: Record<string, unknown>) => ({ type: `hub.${t}`, ...x });
const snap = (tickets: Card[], ticketRevision?: number, x = {}) => F("snapshot", {
  tickets, ticketRevision, slots, activeTopicId: "root", messages: [], topics: [], envs: [],
  live: live(), deliveryIdentity: { hubId: "t", principalId: "l" }, ...x, });
const vs = (selectionVersion: number, activeTopicId = "root", x = {}) => snap([], undefined, { topics, supportsPing: true, selectionVersion, activeTopicId, ...x });
const dlt = (p: number, upsert: Card[], removed: string[] = []) => F("ticket_delta", { previousRevision: p, ticketRevision: p + 1, upsert, removed, slots });
const ms = (topicId: string, id: number, v?: number) => F("messages", { topicId, messages: [msg(id)], ...(v !== undefined ? { selectionVersion: v } : {}) });
const ak = (action: string, requestId?: string, topicId?: string) => F("ack", { action, requestId, ...(topicId ? { topicId } : {}) });
const ofT = <K extends C2H["type"]>(w: WS, t: K) => w.sent.filter((f): f is Extract<C2H, { type: K }> => f.type === t);
const reconn = async (ws: WS, idx: number, open = true, before?: () => void) => {
  ws.close();
  before?.();
  await adv(1500);
  const next = WS.list[idx]!;
  if (open) next.open();
  return next;
};
const tickHb = async (ws: WS, kind: "client.ping" | "state.sync") => {
  await adv(20_000);
  const hb = ws.sent.at(-1);
  expect(hb?.type).toBe(kind);
  if (hb?.type === kind) ws.rx(ak(hb.type, hb.requestId));
};
afterEach(() => {
  resetH();
  WS.list.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function mount() {
  vi.useFakeTimers();
  for (const [k, v] of Object.entries({
    WebSocket: WS, window: Object.assign(new EventTarget(), { location: new URL("http://localhost") }),
    document: new EventTarget(), navigator: { onLine: true }, localStorage: { getItem: () => null, setItem() {} },
  })) vi.stubGlobal(k, v);
  mockFetchRoutes({ "/api/quiet-hours": { enabled: false, timezone: "UTC", revision: 0, start: "23:00", end: "08:00", mode: "smart" }, "/api/providers": { providers: [] }, "/api/media/session": { expiresAt: Date.now() + 3e5 } });
  ren();
  await adv(0);
  WS.list[0]!.open();
  return WS.list[0]!;
}

const reply = (id: number, createdAt = id * 10) => ({ ...msg(id), role: "assistant", createdAt });
const activity = (id: number, busy = false) => ({ busy, queuedCount: 0, lastAssistantMessageId: id, lastAssistantMessageAt: id * 10 });
const drawTopics = (viewing = true, selected?: string) => renderH(() => {
  const hub = useKuloHubConnection();
  return useTopicActivity(hub, hub.topics, selected ?? hub.activeTopicId, viewing).states;
});

const notice = (topicId: string, messageAt: number, kind = "reply_completed") => F("notification", {
  event: { id: `${kind}-${topicId}-${messageAt}`, topicId, kind, messageAt, createdAt: messageAt + 100 },
});

async function mountNotifications(snapshot = vs(0, "root", { topicReadAt: {} })) {
  const ws = await mount();
  let focused = false;
  const setBadge = vi.fn(async (_n: number) => {});
  const notify = vi.fn(async () => {});
  const invalidateNotifications = vi.fn(async (_change: string | number | null) => {});
  const onOpenTopic = vi.fn();
  let open!: (target: { topicId: string; eventId: string }) => void;
  Object.assign(document, { visibilityState: "visible", hasFocus: () => focused });
  Object.assign(window, { kuloDesktop: {
    preferences: { get: async () => ({ backgroundRunning: true }) }, notify, setBadge, invalidateNotifications,
    onNotificationOpen: (fn: typeof open) => { open = fn; },
  } });
  const draw = () => renderH(() => {
    const hub = useKuloHubConnection();
    useKuloNotifications(hub, { agentName: "Kulo", onOpenTopic });
  });
  ws.rx(snapshot);
  draw();
  await adv(0);
  draw();
  return { ws, draw, notify, invalidateNotifications, open, onOpenTopic, badge: () => setBadge.mock.calls.at(-1)?.[0] ?? 0,
    focus() { focused = true; window.dispatchEvent(new Event("focus")); draw(); } };
}

const urgentId = (n: number) => "quiet-urgent:" + n.toString(16).padStart(64, "0");
const urgent = (n: number, extra = {}) => F("notification", { event: {
  id: urgentId(n), topicId: "A", kind: "assistant_alert", privateContext: true, urgency: "critical", createdAt: 100,
  summary: "private details", breakthroughForeground: true, soundOverride: true, ...extra,
} });

it("forwards a smart alert to the desktop without consuming a claim or incrementing a badge", async () => {
  const { ws, draw, notify, focus, badge, invalidateNotifications } = await mountNotifications();
  vi.setSystemTime(new Date("2026-08-01T23:30:00Z"));
  const policy = { enabled: true, timezone: "UTC", revision: 2, start: "23:00", end: "08:00", mode: "smart" };
  const calls = mockFetchRoutes({ "/api/quiet-hours": policy });
  ws.rx(urgent(1), urgent(1), urgent(2, { privateContext: false }), urgent(3, { id: "quiet-urgent:fake" }));
  draw(); await adv(0);
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith({ eventId: urgentId(1), topicId: "A", title: "Kulo", body: "有一件需要尽快处理的事。" });
  expect(badge()).toBe(0);
  ws.rx(F("read_cursors", { topicReadAt: { A: 100 } }), urgent(4));
  draw(); await adv(0);
  expect(invalidateNotifications).toHaveBeenCalledWith(urgentId(1));
  focus();
  ws.rx(urgent(5, { createdAt: 200 }));
  draw(); await adv(0);
  expect(notify).toHaveBeenCalledOnce();
  expect(calls.every(c => c.method === "GET")).toBe(true);
});

it("claims a smart browser alert exactly once and never falls back on a failed grant or strict rule", async () => {
  const ws = await mount();
  vi.setSystemTime(new Date("2026-08-01T23:30:00Z"));
  Object.assign(document, { title: "Kulo", hidden: true, hasFocus: () => false, querySelector: () => null });
  const shown = vi.fn();
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("Notification", class {
    static permission = "granted";
    constructor(_title: string, details: unknown) { shown(details); }
  });
  const policy = { enabled: true, timezone: "UTC", revision: 2, start: "23:00", end: "08:00", mode: "smart" };
  const grant = { allowed: true, revision: 2, expiresAt: Date.now() + 3000 };
  const post = vi.fn().mockReturnValueOnce(grant).mockReturnValueOnce({ ...grant, allowed: false })
    .mockReturnValueOnce({ ...grant, expiresAt: Date.now() }).mockReturnValueOnce({ ...grant, revision: 1 })
    .mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce({ allowed: true });
  const calls = mockFetchRoutes({ "/api/quiet-hours": policy, "POST /api/quiet-hours/claim": post });
  ws.rx(vs(0, "root", { topicReadAt: {} }));
  renderH(() => useKuloNotifications(useKuloHubConnection(), { agentName: "Kulo", onOpenTopic: vi.fn() }));
  await adv(0);
  for (let i = 10; i < 16; i++) {
    ws.rx(urgent(i), urgent(i));
    await adv(0);
  }
  policy.mode = "strict";
  policy.revision++;
  ws.rx(urgent(16));
  await adv(0);
  policy.enabled = false;
  policy.revision++;
  ws.rx(urgent(17));
  await adv(0);
  expect(calls.filter(c => c.method === "POST").map(c => c.body)).toEqual(
    Array.from({ length: 6 }, (_, i) => ({ eventId: urgentId(i + 10), topicId: "A" })));
  expect(shown).toHaveBeenCalledOnce();
  expect(shown).toHaveBeenCalledWith({ body: "有一件需要尽快处理的事。", silent: true });
  expect(document.title).toBe("Kulo");
});

it("abandons a granted browser alert when a read, stricter policy, or disconnect arrives during the claim", async () => {
  const ws = await mount();
  vi.setSystemTime(new Date("2026-08-01T23:30:00Z"));
  Object.assign(document, { title: "Kulo", hidden: true, hasFocus: () => false, querySelector: () => null });
  const shown = vi.fn();
  vi.stubGlobal("Notification", class { static permission = "granted"; constructor() { shown(); } });
  const policy = { enabled: true, timezone: "UTC", revision: 2, start: "23:00", end: "08:00", mode: "smart" };
  let finish!: (value: unknown) => void;
  const post = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  mockFetchRoutes({ "/api/quiet-hours": () => policy, "POST /api/quiet-hours/claim": post });
  ws.rx(vs(0, "root", { topicReadAt: {} }));
  renderH(() => useKuloNotifications(useKuloHubConnection(), { agentName: "Kulo", onOpenTopic: vi.fn() }));
  await adv(0);
  for (let i = 0; i < 3; i++) {
    ws.rx(urgent(30 + i, { createdAt: 100 + i }));
    await adv(0);
    expect(post).toHaveBeenCalledTimes(i + 1);
    const grant = { allowed: true, revision: policy.revision, expiresAt: Date.now() + 3000 };
    if (!i) ws.rx(F("read_cursors", { topicReadAt: { A: 100 } }));
    else if (i === 1) {
      ws.rx({ type: "quiet_hours_changed", quietHours: { ...policy, mode: "strict", revision: 3 } });
      policy.revision = 4;
    } else ws.close();
    finish(grant);
    await adv(0);
    expect(shown).not.toHaveBeenCalled();
  }
});

it("revokes in-flight policy checks and cannot force through strict or smart quiet hours", async () => {
  const { ws, draw, badge, notify, invalidateNotifications } = await mountNotifications();
  vi.setSystemTime(new Date("2026-08-01T23:30:00Z"));
  const policy = { enabled: true, timezone: "UTC", revision: 2, start: "23:00", end: "08:00", mode: "strict" };
  const alert = (id: string) => F("notification", { event: {
    id, topicId: "A", kind: "assistant_alert", createdAt: 40, urgency: "critical", breakthroughForeground: true, soundOverride: true,
  } });
  ws.rx(alert("before-change"), { type: "quiet_hours_changed", quietHours: policy });
  draw(); await adv(0);
  expect(invalidateNotifications).toHaveBeenCalledWith(2);
  mockFetchRoutes({ "/api/quiet-hours": policy });
  ws.rx(alert("strict"), notice("A", 40));
  draw(); await adv(0);
  policy.mode = "smart";
  policy.revision++;
  ws.rx(alert("smart"), notice("B", 60));
  draw(); await adv(0);
  expect(notify).not.toHaveBeenCalled();
  expect(badge()).toBe(0);
  vi.setSystemTime(new Date("2026-08-02T08:00:00Z"));
  ws.rx(notice("A", 50));
  draw(); await adv(0);
  expect(notify).toHaveBeenCalledOnce();
  expect(badge()).toBe(1);
  ws.rx(F("read_cursors", { topicReadAt: { A: 50 } }));
  draw();
  expect(invalidateNotifications).toHaveBeenCalledWith("reply_completed-A-50");
});

it("recalculates actual unread badges at 08:00 without replaying the previous night's notifications", async () => {
  const { ws, draw, badge, notify } = await mountNotifications();
  vi.setSystemTime(new Date("2026-08-02T07:59:59Z"));
  const policy = { enabled: true, timezone: "UTC", revision: 3, start: "23:00", end: "08:00", mode: "strict" };
  mockFetchRoutes({ "/api/quiet-hours": policy });
  ws.rx({ type: "quiet_hours_changed", quietHours: policy }, vs(0, "root", {
    topicReadAt: { root: 10, A: 10 }, topicActivities: { root: activity(2), A: activity(2) },
  }));
  draw(); await adv(100);
  expect(badge()).toBe(0);
  ws.rx(F("read_cursors", { topicReadAt: { A: 20 } }));
  draw(); await adv(899);
  expect(badge()).toBe(0);
  await adv(1);
  expect(badge()).toBe(1);
  expect(notify).not.toHaveBeenCalled();
});

it("does not publish outdated, offline, unauthorized or malformed approvals", async () => {
  const { ws, draw, badge, notify } = await mountNotifications();
  ws.rx(notice("A", 30), F("read_cursors", { topicReadAt: { A: 30 } }));
  draw(); await adv(0);
  for (const [id, value] of [new Response(null, { status: 403 }), { enabled: false }, () => { throw new Error("offline"); }].entries()) {
    mockFetchRoutes({ "/api/quiet-hours": value });
    ws.rx(notice("A", 40 + id));
    draw(); await adv(0);
  }
  expect(notify).not.toHaveBeenCalled();
  expect(badge()).toBe(0);
});

it("checks the browser banner, sound and title badge even for foreground breakthrough events", async () => {
  const ws = await mount();
  vi.setSystemTime(new Date("2026-08-01T23:30:00Z"));
  const policy = { enabled: true, timezone: "UTC", revision: 2, start: "23:00", end: "08:00", mode: "strict" };
  mockFetchRoutes({ "/api/quiet-hours": policy });
  Object.assign(document, { title: "Kulo", hidden: true, hasFocus: () => false, querySelector: () => null });
  Object.assign(localStorage, { getItem: () => JSON.stringify({ enabled: true, sound: true, badge: true }) });
  const played = vi.fn(), shown = vi.fn();
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("Notification", class { static permission = "granted"; constructor() { shown(); } });
  vi.stubGlobal("AudioContext", class { constructor() { played(); } });
  ws.rx(vs(0, "root", { topicReadAt: {} }));
  renderH(() => useKuloNotifications(useKuloHubConnection(), { agentName: "Kulo", onOpenTopic: vi.fn() }));
  const alert = (id: string) => F("notification", { event: {
    id, topicId: "A", kind: "run_failed", createdAt: 40, breakthroughForeground: true, soundOverride: true,
  } });
  ws.rx(alert("browser-strict"));
  await adv(0);
  expect(document.title).toBe("Kulo");
  expect(shown).not.toHaveBeenCalled();
  expect(played).not.toHaveBeenCalled();
  policy.enabled = false;
  policy.revision++;
  ws.rx(alert("browser-clear"));
  await adv(0);
  expect(document.title).toBe("(1) Kulo");
  expect(shown).toHaveBeenCalledOnce();
  expect(played).toHaveBeenCalledOnce();
});

it("removes only acknowledged replies from the background tray, including a read before a delayed notification", async () => {
  const { ws, draw, badge, notify } = await mountNotifications();
  ws.rx(notice("A", 10), notice("A", 10), notice("A", 20), notice("B", 10));
  draw(); await adv(0);
  expect(badge()).toBe(3);
  ws.rx(F("read_cursors", { topicReadAt: { A: 10 } }));
  draw(); await adv(0);
  expect(badge()).toBe(2);
  ws.rx(F("read_cursors", { topicReadAt: { A: 5, B: 30 } }), notice("B", 25));
  draw(); await adv(0);
  expect(badge()).toBe(1);
  expect(notify).toHaveBeenCalledTimes(3);
  ws.rx(F("read_cursors", { topicReadAt: { A: 20 } }));
  draw(); await adv(0);
  expect(badge()).toBe(0);
});

it("does not mark chats read on window focus or notification click and keeps alerts separate", async () => {
  const { ws, draw, badge, focus, open, onOpenTopic } = await mountNotifications();
  ws.rx(notice("A", 20), notice("B", 30), notice("A", 10, "run_failed"), notice("A", 10, "attention_required"));
  draw(); await adv(0);
  expect(badge()).toBe(4);
  ws.rx(F("read_cursors", { topicReadAt: { A: 20 } }));
  draw(); await adv(0);
  expect(badge()).toBe(3);
  focus(); await adv(0);
  expect(badge()).toBe(1);
  open({ topicId: "B", eventId: "reply_completed-B-30" });
  expect(onOpenTopic).toHaveBeenCalledOnce();
  expect(badge()).toBe(1);
  ws.rx(F("read_cursors", { topicReadAt: { B: 30 } }));
  draw(); await adv(0);
  expect(badge()).toBe(0);
});

it("reconciles badges from reconnect snapshots and discards notifications from a previous Hub", async () => {
  const { ws, draw, badge } = await mountNotifications();
  ws.rx(notice("A", 10), notice("B", 20));
  draw(); await adv(0);
  const next = await reconn(ws, 1, true, draw);
  expect(badge()).toBe(2);
  next.rx(vs(0, "root", { topicReadAt: { A: 10 } }));
  draw(); await adv(0);
  expect(badge()).toBe(1);
  next.rx(vs(0, "root", { topicReadAt: {}, deliveryIdentity: { hubId: "other", principalId: "l" } }));
  draw(); await adv(0);
  expect(badge()).toBe(0);
});

it("restores a known unread reply without a toast, ignores history without cursors and forgets archived or rotated topics", async () => {
  const { ws, draw, badge, notify } = await mountNotifications(vs(0, "root", {
    topicReadAt: { root: 10, A: 20 }, topicActivities: { root: activity(2), A: activity(2), B: activity(3) },
  }));
  expect(badge()).toBe(1);
  expect(notify).not.toHaveBeenCalled();
  ws.rx(notice("root", 20), notice("A", 30));
  draw(); await adv(0);
  expect(badge()).toBe(2);
  const rotated = topics.map(t => t.id === "root" ? { ...t, conversationId: 42 } : t);
  ws.rx(F("topics", { topics: rotated }));
  draw(); await adv(0);
  expect(badge()).toBe(1);
  ws.rx(F("topics", { topics: rotated.map(t => ({ ...t, archived: t.id === "A" })) }));
  draw(); await adv(0);
  expect(badge()).toBe(0);
});

it("uses the Hub reply time for older notification payloads and keeps non-sharing sessions local", async () => {
  const { ws, draw, badge, focus } = await mountNotifications();
  const old = F("notification", { event: { topicId: "A", id: "old", kind: "reply_completed", createdAt: 105 } });
  ws.rx(F("topic_activity", { topicId: "A", activity: activity(2) }), old);
  draw(); await adv(0);
  expect(badge()).toBe(1);
  ws.rx(F("read_cursors", { topicReadAt: { A: 20 } }));
  draw(); await adv(0);
  expect(badge()).toBe(0);
  ws.rx(vs(0), notice("A", 40));
  draw(); await adv(0);
  expect(badge()).toBe(1);
  focus(); await adv(0);
  expect(badge()).toBe(0);
});

it("merges read acknowledgements monotonically, scopes them to the Hub and leaves legacy Hubs local", async () => {
  const ws = await mount();
  Object.assign(document, { visibilityState: "visible", hasFocus: () => true });
  ws.rx(vs(0, "root", { topicReadAt: { A: 10 } }), F("read_cursors", { topicReadAt: { A: 8, B: 20, bad: -1 } }));
  ws.rx(vs(0, "root", { topicReadAt: { B: 14 } }));
  eq(ren().topicReadAt, { A: 10, B: 20 });
  ws.rx(vs(0, "root", { deliveryIdentity: { hubId: "other", principalId: "l" }, topicReadAt: { A: 1 } }));
  eq(ren().topicReadAt, { A: 1 });
  ws.rx(vs(0, "root", { messages: [reply(1)] }), F("read_cursors", { topicReadAt: { A: 25 } }));
  drawTopics();
  eq(ren().topicReadAt, undefined);
  eq(ofT(ws, "topic.read"), []);
});

it("uses the newest summary per topic for navigation and activity on both snapshot paths", async () => {
  const ws = await mount();
  const latest = makeTopic({ id: "A", origin: "proactive", proactiveSeq: 3, title: "Latest", updatedAt: 30 });
  const stale = makeTopic({ id: "A", title: "Older", updatedAt: 10 });
  const second = makeTopic({ id: "B", updatedAt: 15 });
  const deleted = { ...second, updatedAt: 20, deletedAt: 31 };
  ws.rx(vs(0, "root", { topics: [topics[0], latest, stale, second, deleted] }));
  eq(ren().topics, [topics[0], latest, deleted]);
  const states = drawTopics(false);
  expect(states.A?.unread).toBe(true);
  expect(states.B).toBeUndefined();
  ws.rx(F("topics", { topics: [topics[0], stale, latest, deleted, second] }));
  eq(ren().topics, [topics[0], latest, deleted]);
  expect(drawTopics(false).A?.unread).toBe(true);
});

it("refreshes topic task status on ticket deltas without rewriting seen activity for unrelated changes", async () => {
  const ws = await mount();
  const write = vi.spyOn(localStorage, "setItem");
  const tk = makeTicket({ originTopicId: "A", status: "queued" });
  ws.rx(snap([tk], 1, { topics, selectionVersion: 0 }));
  const first = drawTopics(false);
  expect(first.A).toEqual({ running: false, queued: true, unread: false, unreadCount: 0 });
  expect(write.mock.calls.some(([key]) => key.startsWith("kulo:topics:seen-activity"))).toBe(true);
  write.mockClear();
  ws.rx(F("topic_activity", { topicId: "B", activity: activity(0, true) }));
  const busy = drawTopics(false);
  expect(busy.A).toBe(first.A);
  expect(busy.B?.running).toBe(true);
  drawTopics(false);
  write.mockClear();
  ws.rx(F("topic_activity", { topicId: "B", activity: activity(0, false) }));
  expect(drawTopics(false).B?.running).toBe(false);
  expect(write.mock.calls.some(([key]) => key.startsWith("kulo:topics:seen-activity"))).toBe(false);
  ws.rx(dlt(1, [{ ...tk, status: "running" }]));
  expect(drawTopics(false).A).toEqual({ running: true, queued: false, unread: true, unreadCount: 1 });
  ws.rx(dlt(2, [{ ...tk, status: "running", originTopicId: "B" }]));
  const moved = drawTopics(false);
  expect(moved.A?.running).toBe(false);
  expect(moved.B?.running).toBe(true);
  ws.rx(dlt(3, [], [tk.id]));
  expect(drawTopics(false).B?.running).toBe(false);
});

it("ignores thinking and tool records when a snapshot lacks topic activity", async () => {
  const ws = await mount();
  const steps = [
    { ...reply(2), text: "", thinking: "thinking" },
    { ...reply(3), text: "", toolCalls: [{ id: "t", name: "read", argsSummary: "" }] },
  ];
  ws.rx(vs(0, "root", { messages: [reply(1), reply(0), ...steps], live: live(true) }));
  expect(ren().topicActivities.root).toEqual({ ...activity(1, true), assistantMessageAts: [10] });
  ws.rx(vs(0, "root", { messages: steps }));
  expect(ren().topicActivities.root?.lastAssistantMessageId).toBeUndefined();
});

it("keeps the focused conversation quiet if a previous Hub reports a tool step as the latest reply", async () => {
  const ws = await mount();
  Object.assign(document, { visibilityState: "visible", hasFocus: () => true });
  ws.rx(vs(0, "root", { topicReadAt: { root: 10 }, messages: [reply(1)], topicActivities: { root: activity(1) } }));
  drawTopics();
  ws.rx(F("topic_activity", { topicId: "root", activity: activity(2, true) }));
  expect(drawTopics().root).toMatchObject({ unread: false, running: true });
  ws.rx(F("messages", { topicId: "root", selectionVersion: 0, messages: [reply(1), { ...reply(2), text: "", thinking: "working" }] }));
  expect(drawTopics().root?.unread).toBe(false);
  eq(ofT(ws, "topic.read"), []);
});

it("clears the list and Dock together for a visible reply while busy, retries a failed read and keeps the next reply", async () => {
  const ws = await mount();
  Object.assign(document, { visibilityState: "visible", hasFocus: () => true });
  const setBadge = vi.fn(async (_count: number) => {});
  Object.assign(window, { kuloDesktop: { preferences: { get: async () => ({ backgroundRunning: true }) }, setBadge } });
  const draw = (viewing = true) => renderH(() => {
    const hub = useKuloHubConnection();
    const { states, localReadAt, deferredTopicId } = useTopicActivity(hub, hub.topics, hub.activeTopicId, viewing);
    useKuloNotifications(hub, { agentName: "Kulo", onOpenTopic: vi.fn(), localReadAt, deferredTopicId });
    return states.root;
  });
  const badge = () => setBadge.mock.calls.at(-1)?.[0] ?? 0;
  ws.rx(vs(0, "root", { topicReadAt: {}, messages: [msg(1)], topicActivities: { root: activity(0, true) } }));
  draw(); await adv(0); draw();
  eq(ofT(ws, "topic.read"), []);
  ws.rx(F("topic_activity", { topicId: "root", activity: activity(2, true) }));
  expect(draw()?.unread).toBe(false);
  await adv(0);
  expect(badge()).toBe(0);
  eq(ofT(ws, "topic.read"), []);
  ws.rx(F("messages", { topicId: "root", selectionVersion: 0, messages: [msg(1), reply(2)] }));
  expect(draw()).toMatchObject({ running: true, unread: false });
  ws.rx(notice("root", 20));
  await adv(0); draw();
  expect(badge()).toBe(0);
  const first = ofT(ws, "topic.read")[0]!;
  expect(first).toMatchObject({ readAt: 20, requestId: expect.any(String) });
  ws.rx(F("error", { action: first.type, requestId: first.requestId, retryable: true, message: "write failed" }));
  draw(false); await adv(2500);
  eq(ofT(ws, "topic.read").map(m => m.readAt), [20, 20]);
  ws.rx(F("topic_activity", { topicId: "root", activity: activity(3) }), F("read_cursors", { topicReadAt: { root: 20 } }));
  expect(draw(false)?.unread).toBe(true);
  await adv(0);
  expect(badge()).toBe(1);
  ws.rx(F("read_cursors", { topicReadAt: { root: 30 } }));
  expect(draw(false)?.unread).toBe(false);
  await adv(16000);
  expect(badge()).toBe(0);
  expect(ofT(ws, "topic.read")).toHaveLength(2);
});

it("does not replay a read or a late activity into a replaced conversation or restored database", async () => {
  const ws = await mount();
  Object.assign(document, { visibilityState: "visible", hasFocus: () => true });
  ws.rx(vs(0, "root", { topicReadAt: { A: 100 }, messages: [reply(1)], topicActivities: { root: activity(1) } }));
  drawTopics();
  const request = ofT(ws, "topic.read")[0]!;
  ws.rx(F("error", { action: "topic.read", requestId: request.requestId, retryable: true, message: "write failed" }));
  ws.rx(F("topics", { topics: topics.map(t => t.id === "root" ? { ...t, conversationId: 42 } : t) }),
    F("topic_activity", { topicId: "root", conversationId: 0, activity: activity(1) }));
  drawTopics(false);
  expect(ren().topicActivities.root).toBeUndefined();
  await adv(3000);
  expect(ofT(ws, "topic.read")).toHaveLength(1);
  const next = await reconn(ws, 1);
  next.rx(vs(0, "root", { deliveryIdentity: { hubId: "t", principalId: "l", generation: "restored" }, topicReadAt: { A: 3 } }));
  drawTopics(false);
  expect(ren().topicReadAt?.A).toBe(3);
  expect(ofT(next, "topic.read")).toEqual([]);
});

it("publishes only rendered, focused, selected replies and consumes remote reads without hiding the next one", async () => {
  const ws = await mount();
  let focused = false;
  Object.assign(document, { visibilityState: "visible", hasFocus: () => focused });
  ws.rx(vs(0, "root", { topicReadAt: { root: 10 }, messages: [reply(2)], topicActivities: { root: activity(2) } }));
  expect(drawTopics().root?.unread).toBe(true);
  focused = true;
  window.dispatchEvent(new Event("focus"));
  expect(drawTopics(false).root?.unread).toBe(true);
  drawTopics(true, "A");
  eq(ofT(ws, "topic.read"), []);
  expect(drawTopics().root?.unread).toBe(false);
  ws.rx(F("read_cursors", { topicReadAt: { root: 20 } }), F("topic_activity", { topicId: "root", activity: activity(3) }));
  // The activity frame precedes the message. Keep the unread state if the reader leaves mid-delivery.
  expect(drawTopics().root?.unread).toBe(false);
  expect(drawTopics(false).root?.unread).toBe(true);
  expect(drawTopics().root?.unread).toBe(false);
  eq(ofT(ws, "topic.read").map(m => m.readAt), [20]);
  ws.rx(F("messages", { topicId: "root", selectionVersion: 0, messages: [reply(3)] }));
  expect(drawTopics().root?.unread).toBe(false);
  drawTopics();
  expect(ofT(ws, "topic.read")).toMatchObject([20, 30].map((readAt) => ({ type: "topic.read", topicId: "root", readAt })));
  sel("B");
  ws.rx(F("topic_activity", { topicId: "root", activity: activity(4) }));
  expect(drawTopics().root?.unread).toBe(true);
  ws.rx(F("read_cursors", { topicReadAt: { root: 30 } }));
  expect(drawTopics().root?.unread).toBe(true);
  ws.rx(F("read_cursors", { topicReadAt: { root: 40 } }));
  expect(drawTopics().root?.unread).toBe(false);
  eq(ofT(ws, "topic.read").length, 2);
});

it("advances the speech cursor only through displayed rows while work continues", async () => {
  const ws = await mount();
  Object.assign(document, { visibilityState: "visible", hasFocus: () => true });
  const messages = [2, 3].map((id, index) => ({ ...reply(id), speech: { groupId: "g", index, kind: "reply" } }));
  ws.rx(vs(0, "root", { topicReadAt: { root: 10 }, messages, topicActivities: { root: activity(3, true) } }));
  let height = 50;
  const box = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 50, width: 50, height: bottom - top });
  const el = Object.assign(new EventTarget(), {
    ownerDocument: document, getBoundingClientRect: () => box(0, height),
    querySelector: (selector: string) => ({ getBoundingClientRect: () => selector.includes('"2"') ? box(0, 50) : box(50, 100) }),
  });
  const scroller = { current: el as unknown as HTMLElement };
  const draw = () => renderH(() => {
    const hub = useKuloHubConnection();
    return useTopicActivity(hub, hub.topics, hub.activeTopicId, true, scroller).states;
  });
  draw();
  expect(draw().root?.unread).toBe(true);
  eq(ofT(ws, "topic.read").map(m => m.readAt), [20]);
  height = 100;
  el.dispatchEvent(new Event("scroll"));
  expect(draw().root?.unread).toBe(false);
  eq(ofT(ws, "topic.read").map(m => m.readAt), [20, 30]);
});

it("waits for an ordinary reply to enter the viewport even when a tool or user row follows it", async () => {
  const ws = await mount();
  Object.assign(document, { visibilityState: "visible", hasFocus: () => true });
  const messages = [reply(2), { ...reply(3), text: "", thinking: "working" }, { ...msg(4), createdAt: 40 }];
  ws.rx(vs(0, "root", { topicReadAt: { root: 10 }, messages, topicActivities: { root: activity(2, true) } }));
  let top = 70;
  const box = (y: number) => ({ top: y, bottom: y + 50, left: 0, right: 50, width: 50, height: 50 });
  const el = Object.assign(new EventTarget(), {
    ownerDocument: document, getBoundingClientRect: () => box(0),
    querySelector: (selector: string) => selector.includes('"2"') ? { getBoundingClientRect: () => box(top) } : null,
  });
  const scroll = { current: el as unknown as HTMLElement };
  const draw = () => renderH(() => {
    const hub = useKuloHubConnection();
    return useTopicActivity(hub, hub.topics, hub.activeTopicId, true, scroll);
  });
  draw();
  expect(draw().states.root?.unread).toBe(true);
  expect(ofT(ws, "topic.read")).toHaveLength(0);
  top = 0;
  el.dispatchEvent(new Event("scroll"));
  expect(draw().states.root?.unread).toBe(false);
  expect(ofT(ws, "topic.read").map(m => m.readAt)).toEqual([20]);
});

it("waits for a modal covering the active conversation to close before reporting its reply as read", async () => {
  const ws = await mount();
  const root = { inert: false, getAttribute: () => null };
  let changed = () => {};
  vi.stubGlobal("MutationObserver", class {
    constructor(cb: () => void) { changed = cb; }
    observe() {}
    disconnect() {}
  });
  Object.assign(document, { visibilityState: "visible", hasFocus: () => true, getElementById: () => root });
  ws.rx(vs(0, "root", { topicReadAt: { root: 10 }, messages: [reply(1)], topicActivities: { root: activity(1) } }));
  drawTopics();
  root.inert = true;
  changed();
  ws.rx(F("topic_activity", { topicId: "root", activity: activity(2) }),
    F("messages", { topicId: "root", selectionVersion: 0, messages: [reply(2)] }));
  expect(drawTopics().root?.unread).toBe(true);
  eq(ofT(ws, "topic.read"), []);
  root.inert = false;
  changed();
  expect(drawTopics().root?.unread).toBe(false);
  expect(ofT(ws, "topic.read")).toMatchObject([{ type: "topic.read", topicId: "root", readAt: 20 }]);
});

it("retries unacknowledged reads after reconnect, including after switching topics", async () => {
  const ws = await mount();
  Object.assign(document, { visibilityState: "visible", hasFocus: () => true });
  ws.rx(vs(0, "root", { topicReadAt: {}, messages: [reply(1)] }));
  drawTopics();
  sel("A");
  drawTopics();
  const next = await reconn(ws, 1, true, () => drawTopics());
  drawTopics();
  eq(ofT(next, "topic.read"), []);
  next.rx(vs(1, "A", { topicReadAt: {}, messages: [] }));
  drawTopics();
  expect(ofT(next, "topic.read")).toMatchObject([{ type: "topic.read", topicId: "root", readAt: 10 }]);
  next.rx(F("read_cursors", { topicReadAt: { root: 10 } }));
  drawTopics();
  const again = await reconn(next, 2, true, () => drawTopics());
  again.rx(vs(1, "A", { topicReadAt: { root: 10 } }));
  drawTopics();
  eq(ofT(again, "topic.read"), []);
});

it("exposes a failed cold-start settings load until the Hub supplies a configured snapshot", async () => {
  const ws = await mount();
  const fallback = vi.spyOn(kuloRest, "getSettings").mockRejectedValue(new Error("offline"));
  try {
    ws.rx(snap([]));
    expect(ren().settingsLoadFailed).toBe(false);
    await adv(1500);
    expect(ren().settingsLoadFailed).toBe(true);
    ws.rx(F("settings", { settings: makeSettings() }));
    expect(ren().settingsLoadFailed).toBe(false);
    expect(ren().settings?.blocks.model.value.defaultModel).toBe("gpt-4.1");
  } finally { fallback.mockRestore(); }
});

it("push updates, delta gaps, reconnects, legacy boards", async () => {
  const ws = await mount();
  const up = vi.fn();
  window.addEventListener(PUSH_CONFIG_UPDATED_EVENT, up);
  for (const updatedAt of [1234, undefined]) ws.rx(F("push_config_updated", { updatedAt }));
  eq([qp(ws, "ticketDeltas"), up.mock.calls.map(([e]) => e.detail)], ["1", [{ updatedAt: 1234 }, { updatedAt: undefined }]]);
  const [a, b, ed] = [card("A", 1), card("B", 2), card("A", 3)];
  ws.rx(snap([a], 10), dlt(10, [b]));
  eq(ren().tickets, [b, a]);
  ws.rx(dlt(11, [ed], ["B"]));
  const before = ren().tickets;
  // The missing frame can arrive after the gap was discovered. Do not merge
  // it into the visible board while the authoritative sync is outstanding.
  ws.rx(dlt(11, [b]), dlt(13, [b]), dlt(14, [a]), dlt(12, [b]));
  const syncs = ofT(ws, SS);
  expect(ren().ticketsLoaded).toBe(false);
  eq([before, ren().tickets === before, syncs.length], [[ed], true, 1]);
  ws.rx(snap([b], 15), ak(SS, syncs[0]!.requestId), dlt(15, [ed]));
  expect(ren().ticketsLoaded).toBe(true);
  eq(ren().tickets, [ed, b]);
  const w2 = await reconn(ws, 1, true, () => expect(ren().ticketsLoaded).toBe(false));
  w2.rx(snap([a], 1), dlt(1, [b], ["A"]));
  eq([ren().tickets, ren().ticketsLoaded, w2.sent], [[b], true, []]);
  const leg = await reconn(w2, 2);
  leg.rx(snap([a]), F("tickets", { tickets: [ed, b], slots: { ...slots, used: 2 } }));
  eq([ren().tickets, ren().ticketsLoaded, ren().slots, leg.sent], [[ed, b], true, { ...slots, used: 2 }, []]);
});

it("waits for a complete board before opening a result, including after a sync acknowledgement", async () => {
  const ws = await mount();
  const tk = makeTicket({ status: "ready", resultReview: { state: "unread", key: "current" } });
  const review = (id?: string) => renderH(() => {
    const hub = useKuloHubConnection();
    return useTicketReview(hub, id, hub.tickets[0]);
  });
  ws.rx(snap([tk], 4));
  const click = review().open;
  ws.rx(dlt(5, [tk]));
  const sync = ofT(ws, SS)[0]!;
  ws.rx(ak(SS, sync.requestId));
  click(tk.id);
  eq(review(tk.id).view, { state: "offline" });
  expect(ofT(ws, "ticket.inspect")).toHaveLength(0);
  ws.rx(snap([tk], 6));
  eq(review(tk.id).view, { state: "changed" });
  expect(ofT(ws, "ticket.inspect")).toHaveLength(0);
  review(tk.id).open(tk.id);
  eq(ofT(ws, "ticket.inspect"), [expect.objectContaining({ ticketId: tk.id, reviewKey: "current" })]);
});

it("requires an explicit result key and matching read status, then drops stale details on revocation", async () => {
  const ws = await mount();
  const tk = makeTicket({ status: "ready", resultReview: { state: "unread", key: "k1" } });
  const reviewed = { ...tk, resultReview: { state: "read" as const, key: "k1" } };
  const response = F("ticket_detail", { ticket: { ...tk, latestReport: { summary: "private" } }, resultReview: reviewed.resultReview, live: live(), transcript: [] });
  const review = (id?: string) => renderH(() => {
    const hub = useKuloHubConnection();
    return useTicketReview(hub, id, hub.tickets.find((i) => i.id === id));
  });
  ws.rx(snap([tk], 1));
  expect(review().view).toBeUndefined();
  eq(ofT(ws, "ticket.inspect"), []);
  review().open(tk.id);
  eq(ofT(ws, "ticket.inspect"), [expect.objectContaining({ ticketId: tk.id, reviewKey: "k1" })]);
  ws.rx(response);
  eq(review(tk.id).view, { state: "loading" });
  ws.rx(dlt(1, [reviewed]));
  expect(review(tk.id).view).toMatchObject({ state: "read", ticket: { latestReport: { summary: "private" } } });
  ws.rx(dlt(2, [{ ...tk, resultReview: { state: "unavailable" } }]), response);
  eq(review(tk.id).view, { state: "unavailable" });
  expect(ren().inspectedTicket).toBeNull();
  ws.rx(dlt(3, [{ ...tk, resultReview: { state: "unread", key: "k2" } }]));
  eq(review(tk.id).view, { state: "changed" });
  expect(ofT(ws, "ticket.inspect")).toHaveLength(1);
  review(tk.id).open(tk.id);
  expect(ofT(ws, "ticket.inspect").at(-1)?.reviewKey).toBe("k2");
  ws.rx(response);
  eq(review(tk.id).view, { state: "unavailable" });
  eq(review(tk.id).view, { state: "unavailable" });
});

it("prevents old or disconnected inspection attempts from claiming a replacement result", async () => {
  const ws = await mount();
  const tk = makeTicket({ status: "ready", resultReview: { state: "unread", key: "old" } });
  const review = (id?: string) => renderH(() => {
    const hub = useKuloHubConnection();
    return useTicketReview(hub, id, hub.tickets[0]);
  });
  ws.rx(snap([tk], 1));
  const stale = review();
  ws.rx(dlt(1, [{ ...tk, resultReview: { state: "unread", key: "new" } }]));
  stale.open(tk.id);
  eq(review(tk.id).view, { state: "changed" });
  expect(ofT(ws, "ticket.inspect")).toHaveLength(0);
  review(tk.id).open(tk.id);
  eq(review(tk.id).view, { state: "loading" });
  await adv(15_001);
  eq(review(tk.id).view, { state: "error" });
  review(tk.id).open(tk.id);
  ws.rx(F("error", { action: "ticket.inspect", ticketId: tk.id, message: "unsafe details" }));
  eq(review(tk.id).view, { state: "error" });
  ws.close();
  eq(review(tk.id).view, { state: "offline" });
  review(tk.id).open(tk.id);
  expect(ofT(ws, "ticket.inspect")).toHaveLength(2);
});

it("versioned topic selection, ping, and reconnect", async () => {
  const ws = await mount();
  has({ connected: true, subscriptionsReady: false });
  sel("A", "B");
  eq(ws.sent, []);
  ws.rx(vs(0, "root", { messages: [msg(1)] }));
  at("B", { subscriptionsReady: true, messages: [] });
  eq(ws.sent, [{ type: TS, topicId: "B", selectionVersion: 2, requestId: "select:2" }]);
  ws.rx(ms("B", 2, 2));
  eq(ren().messages, [msg(2)]);
  sel("A", "B");
  ws.rx(ms("B", 3), F("live", { topicId: "B", live: live(true, 1) }), vs(3, "A", { messages: [msg(4)] }), ms("B", 5, 2));
  at("B", { messages: [], live: { busy: false } });
  ws.rx(ms("B", 6, 4));
  eq(ren().messages, [msg(6)]);
  await tickHb(ws, "client.ping");
  expect(ofT(ws, SS)).toHaveLength(0);
  const next = await reconn(ws, 1, false, () => {
    sel("A");
    expect(ren().subscriptionsReady).toBe(false);
  });
  eq([qp(next, "topic"), qp(next, "selectionVersion")], ["A", "5"]);
  next.open();
  next.rx(vs(5, "A", { messages: [msg(7)] }));
  ws.rx(vs(4, "B"));
  at("A", { subscriptionsReady: true, messages: [msg(7)] });
});

it("legacy topic reassert, state.sync heartbeat, fallback", async () => {
  const leg = await mount();
  leg.rx(snap([], undefined, { topics }));
  sel("A", "B");
  leg.rx(ms("B", 1), ms("A", 2), ak(TS, "select:1", "A"));
  eq(ofT(leg, TS).map((f) => f.topicId), ["A", "B", "B"]);
  at("B", { messages: [msg(1)] });
  await tickHb(leg, SS);
  sel("removed");
  leg.rx(F("error", { action: TS, topicId: "removed", requestId: "select:3", code: "topic_not_found", message: "missing" }));
  eq([ren().activeTopicId, leg.sent.at(-1)], ["root", expect.objectContaining({ type: TS, topicId: "root" })]);
});

const project = { id: "project", deviceId: "mac", directoryId: "d", grantRevision: 1, availability: "ready" };
const projectTopic = makeTopic({ id: "p", projectId: project.id, conversationId: 9 });
const projectSnapshot = (override = {}) => vs(0, "p", { topics: [...topics, projectTopic], projects: [project], ...override });

it("keeps a restricted project's body local on reconnect and manual retry", async () => {
  const ws = await mount();
  ws.rx(projectSnapshot());
  await adv(0);
  const next = await reconn(ws, 1, false);
  const record = await ren().enqueueWs({ type: "chat.send", topicId: "p", content: "private", requestId: "blocked" });
  next.open();
  next.rx(projectSnapshot({ projects: [{ ...project, dataPolicy: "device_only" }] }));
  await adv(0);
  expect(ofT(next, "chat.send")).toHaveLength(0);
  expect(ren().outboxRecords.find((x) => x.id === record.id)).toMatchObject({
    state: "failed", errorCode: "project_data_policy_unsupported", envelope: { content: "private" },
  });
  await ren().retryQueuedWs(record.id);
  await adv(0);
  expect(ofT(next, "chat.send")).toHaveLength(0);
});

it("never queues a targeted reply or replays it to a legacy Hub after losing its receipt", async () => {
  const ws = await mount();
  const retry = { type: "chat.retry" as const, topicId: "root", expectedConversationId: 1, requestId: "earlier",
    retryOf: { sourceMessageId: 12, failureTaskId: 7 } };
  ws.rx(vs(0, "root", { capabilities: ["targeted-retry-v1"], activeConversationId: 1 }));
  await adv(0);
  expect(ren().targetedRetry).toBe(true);
  await expect(ren().enqueueWs(retry)).rejects.toThrow();
  const pending = expect(ren().sendWsWithAck(retry)).rejects.toThrow();
  expect(ofT(ws, "chat.retry")).toEqual([retry]);
  const next = await reconn(ws, 1);
  await pending;
  expect(ren().targetedRetry).toBe(false);
  expect(ren().outboxRecords).toEqual([]);
  await expect(ren().sendWsWithAck(retry)).rejects.toThrow();
  next.rx(vs(0, "root", { activeConversationId: 1 }));
  await adv(0);
  expect(ren().targetedRetry).toBe(false);
  await expect(ren().sendWsWithAck(retry)).rejects.toThrow();
  expect(ofT(next, "chat.retry")).toEqual([]);
});

it("checks project grants against the reconnect snapshot before sending the queue, without holding up unrelated messages", async () => {
  const ws = await mount();
  ws.rx(projectSnapshot());
  await adv(0);
  const next = await reconn(ws, 1, false);
  const record = await ren().enqueueWs({ type: "chat.send", topicId: "p", content: "private", requestId: "one" });
  await ren().enqueueWs({ type: "chat.send", topicId: "root", content: "ordinary", requestId: "two" });
  next.open();
  next.rx(projectSnapshot({ projects: [{ ...project, grantRevision: 2 }] }));
  await adv(0);
  expect(ofT(next, "chat.send")).toEqual([{ type: "chat.send", topicId: "root", content: "ordinary", requestId: "two" }]);
  expect(ren().outboxRecords.find((x) => x.id === record.id)).toMatchObject({
    state: "failed", errorCode: "project_binding_changed", envelope: { content: "private" },
  });
  next.rx(ak("chat.send", "two"));
  await ren().retryQueuedWs(record.id);
  await adv(0);
  expect(ofT(next, "chat.send")).toHaveLength(1);
  await ren().enqueueWs({ type: "chat.send", topicId: "p", content: "edited", requestId: "three" },
    { replacesFailed: { scope: record.scope, sequence: record.sequence, id: record.id } });
  await adv(0);
  expect(ofT(next, "chat.send").at(-1)).toEqual({ type: "chat.send", topicId: "p", content: "edited", requestId: "three" });
  next.rx(ak("chat.send", "three"));
  await adv(0);
});

it("blocks changed topic locations and stale ticket steering while allowing stops and valid offline sends", async () => {
  const ws = await mount();
  const ticket = makeTicket({ id: "ticket", projectId: project.id, originTopicId: "p", envId: project.deviceId });
  ws.rx(projectSnapshot({ tickets: [ticket] }));
  await adv(0);
  const next = await reconn(ws, 1, false);
  await ren().enqueueWs({ type: "chat.send", topicId: "p", content: "valid", requestId: "send" });
  await ren().enqueueWs({ type: "chat.send", topicId: "A", content: "moved", requestId: "moved" });
  await ren().enqueueWs({ type: "ticket.steer", ticketId: ticket.id, text: "private", commandId: "steer" });
  await ren().enqueueWs({ type: "ticket.stop", ticketId: ticket.id, commandId: "stop" });
  next.open();
  next.rx(projectSnapshot({ tickets: [ticket], topics: [projectTopic, ...topics.map((x) => x.id === "A" ? { ...x, projectId: project.id } : x)] }));
  await adv(0);
  expect(ofT(next, "chat.send")).toEqual([{ type: "chat.send", topicId: "p", content: "valid", requestId: "send" }]);
  next.rx(F("projects", { projects: [{ ...project, availability: "unavailable" }] }), ak("chat.send", "send"));
  await adv(0);
  expect(ofT(next, "ticket.steer")).toHaveLength(0);
  expect(ofT(next, "chat.send")).toHaveLength(1);
  expect(ofT(next, "ticket.stop")).toHaveLength(1);
  expect(ren().outboxRecords.filter((x) => x.state === "failed").map((x) => x.id)).toEqual(["moved", "steer"]);
  next.rx(ak("ticket.stop", "stop"));
  await adv(0);
});

const clock = (messagesRevision: number, liveRevision: number, streamEpoch = "alpha", privacyRevision = 0) =>
  ({ messagesRevision, liveRevision, streamEpoch, privacyRevision, maxCommittedEntryId: messagesRevision });
const runCursor = (runSeq: number, phase = "running") => ({ runId: "run", runSeq, phase });

it("keeps complete member snapshots, ignores individual regressions and forgets revoked or finished replies", async () => {
  const ws = await mount();
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  const turn = (id: string, seq: number, sourceMessageId: number) => ({ ...live(true), author: { id, name: id },
    workspaceTurnId: id, sourceMessageId, runSeq: seq, streamingText: id + seq });
  const a = (n: number) => turn("a", n, 1), b = (n: number) => turn("b", n, 2);
  const frame = (i: number, ...workspaceTurns: ReturnType<typeof turn>[]) =>
    F("live", { ...clock(2, i), runCursor: runCursor(i), live: { ...workspaceTurns[0], workspaceTurns } });
  ws.rx(vs(0, "root", { ...clock(2, 1), messages: [msg(1), msg(2)], live: { ...a(1), workspaceTurns: [a(1), b(1)] } }),
    frame(2, a(2), b(1)), frame(3, a(1), b(2)));
  await adv(17);
  expect(ren().live.workspaceTurns).toEqual([a(2), b(2)]);
  ws.rx(frame(4, a(3), b(3)), F("messages", { ...clock(3, 4, "alpha", 1), messages: [msg(2)],
    tombstones: [{ entryId: 1, revision: 1, reason: "revoked" }] }));
  await adv(17);
  expect(ren().live.workspaceTurns).toEqual([b(3)]);
  expect(ren().live.streamingText).toEqual("b3");
  ws.rx(vs(0, "root", { ...clock(4, 5, "alpha", 1), messages: [msg(2), reply(3)], live: { ...live(), workspaceTurns: [] } }),
    frame(3, a(1), b(1)));
  expect(ren().live.workspaceTurns).toEqual([]);
  eq(ren().messages, [msg(2), reply(3)]);
});

it("keeps queued animation frames across stale selections and independently stale snapshot lanes", async () => {
  const ws = await mount();
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  ws.rx(vs(0, "root", { ...clock(2, 1), messages: [msg(2)] }),
    F("messages", { ...clock(3, 5), messages: [msg(3)] }),
    F("live", { ...clock(3, 5), runCursor: runCursor(4), live: live(true, 4) }),
    vs(2, "A", { ...clock(100, 100) }),
    vs(0, "root", { ...clock(4, 2), messages: [msg(4)], runCursor: runCursor(1), live: live(true, 1) }));
  await adv(17);
  at("root", { messages: [msg(4)], live: live(true, 4) });
  ws.rx(vs(0, "root", { ...clock(1, 6), messages: [msg(1)], runCursor: runCursor(5, "completed") }),
    F("live", { ...clock(4, 7), runCursor: runCursor(6), live: live(true) }));
  await adv(17);
  has({ messages: [msg(4)], live: live() });
});

it("rejects retired epochs and scopes pages to the requested range and privacy generation", async () => {
  const ws = await mount();
  const snapAt = (n: number, epoch: string) => vs(0, "root", { ...clock(n, n, epoch), messages: [msg(8)], historyBefore: 8 });
  ws.rx(snapAt(20, "old"), snapAt(1, "new"), snapAt(31, "old"),
    F("messages", { ...clock(30, 30, "old"), messages: [msg(30)] }));
  const get = vi.spyOn(kuloRest, "getTopicHistory").mockResolvedValue({
    ...clock(1, 1, "new"), messages: [msg(2), msg(8), msg(9)], hasMore: true, beforeEntryId: 2,
  });
  try {
    await ren().loadEarlierMessages();
    eq(ren().messages, [msg(2), msg(8)]);
    get.mockResolvedValue({ ...clock(1, 1, "new"), messages: [msg(1)], hasMore: false });
    const inflight = ren().loadEarlierMessages();
    ws.rx(F("messages", { ...clock(2, 2, "new", 1), messages: [msg(10)] }));
    await inflight;
    eq(ren().messages, [msg(10)]);
    ws.rx(F("messages", { ...clock(1, 1, "new", 2), messages: [msg(9)], tombstones: [{ entryId: 10, revision: 2, reason: "revoked" }] }));
    eq(ren().messages, []);
  } finally { get.mockRestore(); }
});

it("binds an ACK arriving after a failure and a submission-only echo without consuming the wrong conversation", async () => {
  const ws = await mount();
  ws.rx(vs(0, "root", { ...clock(1, 1), activeConversationId: 9 }));
  await adv(0);
  await ren().enqueueWs({ type: "chat.send", requestId: "late", topicId: "root", expectedConversationId: 9, content: "hello" });
  await adv(0);
  ws.rx(F("error", { action: "chat.send", requestId: "late", message: "failed" }));
  await adv(0);
  expect(ren().outboxRecords[0]?.state).toBe("failed");
  const ack = (conversationId: number) => F("ack", { action: "chat.send", requestId: "late", topicId: "root", conversationId, submissionId: 12 });
  ws.rx(ack(8), F("messages", { ...clock(2, 1), conversationId: 9, messages: [{ ...msg(12), submissionId: 12 }] }));
  await adv(0);
  expect(ren().outboxRecords[0]?.state).toBe("failed");
  expect(ren().messages[0]?.requestId).toBeUndefined();
  ws.rx(ack(9));
  await adv(0);
  expect(ren().outboxRecords[0]?.state).toBe("accepted");
  expect(ren().messages[0]?.requestId).toBe("late");
});

it("fences incomplete privacy updates and accepts only an authoritative restart", async () => {
  const ws = await mount();
  const tombstones = [{ entryId: 1, revision: 1, reason: "deleted" }];
  ws.rx(vs(0, "root", { ...clock(5, 1, "one", 1), messages: [msg(2)], tombstones }),
    F("messages", { ...clock(4, 1, "one", 2), messages: [msg(2)], tombstones }));
  eq(ren().messages, []);
  expect(ofT(ws, SS)).toHaveLength(1);
  ws.rx(vs(0, "root", { ...clock(6, 2, "one", 2), messages: [msg(3)] }),
    F("live", { ...clock(7, 7, "two"), live: live(true), conversationId: 200 }));
  has({ messages: [msg(3)], live: live() });
  ws.rx(vs(0, "root", { ...clock(1, 1, "two"), messages: [msg(4)] }));
  eq(ren().messages, [msg(4)]);
});

it("discards cached bodies immediately if a REST page discovers bulk redaction first", async () => {
  const ws = await mount();
  ws.rx(vs(0, "root", { ...clock(1, 1), messages: [msg(3)], historyBefore: 3 }));
  const get = vi.spyOn(kuloRest, "getTopicHistory").mockResolvedValue({
    ...clock(2, 2, "alpha", 1), messages: [msg(1)], hasMore: false,
  });
  try {
    await ren().loadEarlierMessages();
    eq(ren().messages, []);
    expect(ofT(ws, SS)).toHaveLength(1);
    ws.rx(vs(0, "root", { ...clock(2, 2, "alpha", 1), messages: [msg(4)] }));
    eq(ren().messages, [msg(4)]);
  } finally { get.mockRestore(); }
});

it("advances historyCursor across chained loadEarlierMessages calls and invokes beforeCommit", async () => {
  const ws = await mount();
  ws.rx(vs(0, "root", { ...clock(1, 1), messages: [msg(10)], historyBefore: 10 }));
  expect(ren().historyCursor).toBe(10);
  expect(ren().canLoadHistory).toBe(true);
  const events: string[] = [];
  const get = vi.spyOn(kuloRest, "getTopicHistory")
    .mockResolvedValueOnce({ ...clock(1, 1), messages: [], hasMore: true, beforeEntryId: 5 })
    .mockResolvedValueOnce({ ...clock(1, 1), messages: [msg(2)], hasMore: false });
  try {
    const staleLoad = ren().loadEarlierMessages;
    await staleLoad({ beforeCommit: () => events.push("commit-1") });
    expect(ren().historyCursor).toBe(5);
    expect(ren().canLoadHistory).toBe(true);
    // Calling the previously captured closure must still read the latest cursor (5), not stale 10.
    await staleLoad({ beforeCommit: () => events.push("commit-2") });
    expect(get.mock.calls).toEqual([["root", 10], ["root", 5]]);
    expect(events).toEqual(["commit-1", "commit-2"]);
    expect(ren().historyCursor).toBeUndefined();
    expect(ren().canLoadHistory).toBe(false);
    eq(ren().messages, [msg(2), msg(10)]);
  } finally { get.mockRestore(); }
});
