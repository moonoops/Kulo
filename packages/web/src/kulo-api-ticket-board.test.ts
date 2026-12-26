import { isValidElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ClientToHubMessage as C2H, TicketCardView as Card } from "@kulo/protocol";
import { renderWithHooks as renderH, resetReactHarness as resetH } from "../test/helpers/react-harness";
import { makeSettings, makeTicket, makeTopic, mockFetchRoutes } from "../test/helpers/fixtures";
import { PUSH_CONFIG_UPDATED_EVENT } from "./features/settings/apns-api";
import { useTicketReview } from "./features/tasks/use-ticket-review";
import { useTopicActivity } from "./features/topics/use-topic-activity";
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
  mockFetchRoutes({ "/api/providers": { providers: [] }, "/api/media/session": { expiresAt: Date.now() + 3e5 } });
  ren();
  await adv(0);
  WS.list[0]!.open();
  return WS.list[0]!;
}

const reply = (id: number, createdAt = id * 10) => ({ ...msg(id), role: "assistant", createdAt });
const activity = (id: number, busy = false) => ({ busy, queuedCount: 0, lastAssistantMessageId: id, lastAssistantMessageAt: id * 10 });
const drawTopics = (viewing = true, selected?: string) => renderH(() => {
  const hub = useKuloHubConnection();
  return useTopicActivity(hub, hub.topics, selected ?? hub.activeTopicId, viewing);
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
  expect(first.A).toEqual({ running: false, queued: true, unread: false });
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
  expect(drawTopics(false).A).toEqual({ running: true, queued: false, unread: true });
  ws.rx(dlt(2, [{ ...tk, status: "running", originTopicId: "B" }]));
  const moved = drawTopics(false);
  expect(moved.A?.running).toBe(false);
  expect(moved.B?.running).toBe(true);
  ws.rx(dlt(3, [], [tk.id]));
  expect(drawTopics(false).B?.running).toBe(false);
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
  expect(drawTopics().root?.unread).toBe(true);
  ws.rx(F("messages", { topicId: "root", selectionVersion: 0, messages: [reply(3)] }));
  expect(drawTopics().root?.unread).toBe(false);
  drawTopics();
  eq(ofT(ws, "topic.read"), [20, 30].map((readAt) => ({ type: "topic.read", topicId: "root", readAt })));
  sel("B");
  ws.rx(F("topic_activity", { topicId: "root", activity: activity(4) }));
  expect(drawTopics().root?.unread).toBe(true);
  ws.rx(F("read_cursors", { topicReadAt: { root: 30 } }));
  expect(drawTopics().root?.unread).toBe(true);
  ws.rx(F("read_cursors", { topicReadAt: { root: 40 } }));
  expect(drawTopics().root?.unread).toBe(false);
  eq(ofT(ws, "topic.read").length, 2);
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
  eq(ofT(next, "topic.read"), [{ type: "topic.read", topicId: "root", readAt: 10 }]);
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
