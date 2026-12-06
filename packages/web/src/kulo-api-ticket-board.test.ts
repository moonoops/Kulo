import { isValidElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ClientToHubMessage as C2H, TicketCardView as Card } from "@kulo/protocol";
import { renderWithHooks as renderH, resetReactHarness as resetH } from "../test/helpers/react-harness";
import { makeTicket, makeTopic, mockFetchRoutes } from "../test/helpers/fixtures";
import { PUSH_CONFIG_UPDATED_EVENT } from "./features/settings/apns-api";
import { useKuloHubConnection } from "./kulo-api";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});
vi.mock("./features/chat/reliable-outbox-storage", async (orig) => {
  const s = await orig<typeof import("./features/chat/reliable-outbox-storage")>();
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
  constructor(public url: string) { WS.list.push(this); }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  rx(...fs: unknown[]) { fs.forEach((f) => this.onmessage?.({ data: JSON.stringify(f) })); }
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() {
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
  live: live(), deliveryIdentity: { hubId: "t", principalId: "l" }, ...x,
});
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
  ws.rx(dlt(11, [b]), dlt(13, [b]), dlt(14, [a]));
  const syncs = ofT(ws, SS);
  eq([before, ren().tickets === before, syncs.length], [[ed], true, 1]);
  ws.rx(snap([b], 15), ak(SS, syncs[0]!.requestId), dlt(15, [ed]));
  eq(ren().tickets, [ed, b]);
  const w2 = await reconn(ws, 1, true, () => expect(ren().ticketsLoaded).toBe(false));
  w2.rx(snap([a], 1), dlt(1, [b], ["A"]));
  eq([ren().tickets, ren().ticketsLoaded, w2.sent], [[b], true, []]);
  const leg = await reconn(w2, 2);
  leg.rx(snap([a]), F("tickets", { tickets: [ed, b], slots: { ...slots, used: 2 } }));
  eq([ren().tickets, ren().slots, leg.sent], [[ed, b], { ...slots, used: 2 }, []]);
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
