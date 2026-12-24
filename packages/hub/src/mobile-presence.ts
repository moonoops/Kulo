import * as P from "@kulo/protocol";
import { devErr } from "./device-helpers.js";

export const MOBILE_PRESENCE_LEASE_MS = 120_000;
const LEASE = MOBILE_PRESENCE_LEASE_MS;
const FG = "foreground" as const;
const UNREACH = "unreachable" as const;
const DIRECT_MODES: Record<P.ConnectionRoute, P.DeviceConnectionMode> = {
  lan: "direct-lan", tailscale: "direct-lan", public: "direct-public", p2p: "direct-public", relay: "direct-relay",
};
type Route = P.ConnectionRoute;
type LinkState = "nearby" | "detached" | "unreachable";
interface MobileIdentity { platform: P.MobileDevicePlatform; companionDeviceId?: string }
interface ClientState { presence: P.ClientPresenceState; activeAt: number; visibleTopicId?: string; seq?: number; route?: Route }
interface MobileRec {
  conns: Set<ClientState>; lastSeenAt?: number; httpAt?: number; httpPres?: ClientState;
  infRoute?: { route: Route; at: number }; repRoute?: { route: Route; at: number };
  link?: { phoneId: string; state: LinkState; observedAt: number };
  phoneRep?: { phoneId: string; ts: number };
}
export interface MobilePresenceView { online: boolean; foreground: boolean; visibleTopicId?: string; connectionMode?: P.DeviceConnectionMode; lastSeenAt?: number }

const fresh = (at: number | undefined, now: number) => at !== undefined && now < at + LEASE;
const validTopic = (v: unknown): v is string => typeof v === "string" && /^[^\x00-\x20\x7f/\\]+$/u.test(v);
const acceptSeq = (prev: ClientState | undefined, next: ClientState) => next.seq === undefined || prev?.seq === undefined || next.seq > prev.seq;
function badLink(): never { devErr("只能上报本设备及已绑定 Apple Watch 的连接状态。", 403, "mobile_companion_mismatch"); }

function clientState(st: unknown, topic: unknown, seq: unknown, now: number): ClientState {
  if ((st !== FG && st !== "background") || (topic !== undefined && !validTopic(topic)) ||
      (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0))) devErr("Invalid client presence.", 400, "invalid_presence");
  return { presence: st, visibleTopicId: st === FG ? topic : undefined, seq, activeAt: now };
}

export class MobilePresenceRegistry {
  readonly #r = new Map<string, MobileRec>();
  readonly #c = new Map<string, Map<string, number>>();

  constructor(
    private readonly idOf: (id: string) => MobileIdentity | undefined,
    private readonly deviceIds: () => Iterable<string>,
    private readonly now: () => number = () => Date.now(),
    private readonly readScope?: (id: string) => string | undefined,
  ) {}

  #rec(id: string) { let r = this.#r.get(id); if (!r) this.#r.set(id, (r = { conns: new Set() })); return r; }
  #reqId(id: string) { return this.idOf(id) ?? devErr("移动设备配对已失效。", 403, "mobile_pairing_required"); }
  #phoneId(i: MobileIdentity) { const p = i.companionDeviceId; return i.platform === "watchos" && p && this.idOf(p)?.platform === "ios" ? p : undefined; }
  #owner(id: string) { const i = this.idOf(id); return i ? (this.#phoneId(i) ?? id) : undefined; }
  sharesCompanionGroup(a: string, b: string) { const o = this.#owner(a); return a !== b && o !== undefined && o === this.#owner(b); }
  #readOwner(id: string) { return this.readScope ? this.readScope(id) : this.#owner(id); }
  sharesReadScope(a: string, b: string) {
    const owner = this.#readOwner(a);
    return a !== b && owner !== undefined && owner === this.#readOwner(b);
  }
  #watches(phoneId: string) {
    return this.idOf(phoneId)?.platform !== "ios" ? []
      : [...this.deviceIds()].filter((id) => { const i = this.idOf(id); return i?.platform === "watchos" && i.companionDeviceId === phoneId; });
  }

  openConnection(id: string, init: P.ClientPresenceState = "background", topic?: string, route?: Route) {
    this.#reqId(id);
    const now = this.now(), st = clientState(init, validTopic(topic) ? topic : undefined, undefined, now);
    st.route = route;
    const rec = this.#rec(id);
    rec.conns.add(st); rec.lastSeenAt = now;
    return {
      activity: () => { if (rec.conns.has(st)) st.activeAt = rec.lastSeenAt = this.now(); },
      setPresence: (p: unknown, tid?: unknown, seq?: unknown) => {
        const next = clientState(p, tid, seq, this.now());
        if (!rec.conns.has(st) || !acceptSeq(st, next)) return false;
        next.seq ??= st.seq; Object.assign(st, next); rec.lastSeenAt = st.activeAt;
        return true;
      },
      close: () => { rec.conns.delete(st); },
    };
  }

  #touch(r: MobileRec, at: number, route?: Route) { r.httpAt = r.lastSeenAt = at; if (route) r.infRoute = { route, at }; }
  recordActivity(id: string, route?: Route) { if (this.idOf(id)) this.#touch(this.#rec(id), this.now(), route); }

  setPresence(id: string, p: unknown, topic?: unknown, seq?: unknown, route?: Route) {
    this.#reqId(id);
    const at = this.now(), next = clientState(p, topic, seq, at), rec = this.#rec(id);
    this.#touch(rec, at, route);
    const prev = fresh(rec.httpPres?.activeAt, at) ? rec.httpPres : undefined;
    if (!acceptSeq(prev, next)) return false;
    next.seq ??= prev?.seq; rec.httpPres = next;
    return true;
  }

  #observeLink(w: MobileRec, phoneId: string, state: LinkState, at: number, reset = false) {
    const p = w.link;
    if (p?.phoneId === phoneId && (at < p.observedAt || (state === UNREACH && p.state === "detached" && !reset))) return;
    w.link = { phoneId, state, observedAt: at };
    if (state === "nearby") w.lastSeenAt = Math.max(w.lastSeenAt ?? at, at);
  }

  #phoneReport(phoneId: string, l: P.MobileWatchLinkState, now: number, reset: boolean) {
    const ts = l.updatedAt ?? now;
    if (!fresh(ts, now) || ts > now + LEASE) return;
    const w = this.#rec(l.watchDeviceId);
    if (l.updatedAt !== undefined && w.phoneRep?.phoneId === phoneId && ts <= w.phoneRep.ts) return;
    w.phoneRep = { phoneId, ts };
    this.#observeLink(w, phoneId, l.reachable && l.paired !== false && l.appInstalled !== false ? "nearby" : UNREACH, Math.min(ts, now), reset);
  }

  report(id: string, input: unknown, inferredRoute?: Route): P.MobilePresenceResponse & { advancedTopicIds: string[]; readCursorDeviceIds: string[] } {
    const plan = this.prepareReads(id, this.observePresence(id, input, inferredRoute));
    plan.apply();
    return { ok: true, topicReadAt: plan.topicReadAt, advancedTopicIds: plan.advancedTopicIds, readCursorDeviceIds: plan.readCursorDeviceIds };
  }

  observePresence(id: string, input: unknown, inferredRoute?: Route) {
    const ident = this.#reqId(id), parsed = P.MobilePresenceReportSchema.safeParse(input);
    if (!parsed.success) devErr("移动设备在线状态格式无效。", 400, "invalid_presence");
    const r = parsed.data, wl = r.watchLinkState;
    if (wl) { const w = this.idOf(wl.watchDeviceId); if (ident.platform !== "ios" || !w || this.#phoneId(w) !== id) badLink(); }
    if ((r.detachedDirect === true || r.companionLink) && ident.platform !== "watchos") badLink();
    let relinkId: string | undefined;
    if (ident.platform === "ios" && !wl && r.detachedDirect === false) {
      const ws = this.#watches(id);
      if (ws.length > 1) devErr("请选择要更新连接状态的 Apple Watch。", 400, "mobile_companion_ambiguous");
      relinkId = ws[0];
    }
    const now = this.now(), rec = this.#rec(id);
    this.#touch(rec, now, inferredRoute);
    if (r.transportRoute) rec.repRoute = { route: r.transportRoute, at: now };
    if (r.presence) rec.httpPres = clientState(r.presence, r.visibleTopicId ?? undefined, fresh(rec.httpPres?.activeAt, now) ? rec.httpPres?.seq : undefined, now);
    else if (r.visibleTopicId !== undefined && rec.httpPres?.presence === FG) rec.httpPres.visibleTopicId = r.visibleTopicId ?? undefined;
    const phoneId = this.#phoneId(ident);
    if (phoneId) {
      if (r.detachedDirect === true) this.#observeLink(rec, phoneId, "detached", now);
      else if (r.companionLink?.phoneReachable === false) this.#observeLink(rec, phoneId, UNREACH, now, r.detachedDirect === false);
      else if (r.companionLink || r.detachedDirect === false) this.#observeLink(rec, phoneId, "nearby", now);
    }
    if (wl) this.#phoneReport(id, wl, now, r.detachedDirect === false);
    if (relinkId) this.#observeLink(this.#rec(relinkId), id, "nearby", now);
    return r.topicReadAt;
  }

  // Compute the next snapshot without exposing it to sockets or push routing before commit.
  prepareReads(id: string, update: Record<string, number> | undefined) {
    const owner = this.#readOwner(id) ?? devErr("设备没有会话访问权限。", 403, "topic_access_denied");
    const cur = new Map(this.#c.get(owner)), adv: string[] = [], at = this.now();
    for (const [tid, val] of Object.entries(update ?? {})) if (val <= at && val > (cur.get(tid) ?? 0)) { cur.set(tid, val); adv.push(tid); }
    if (cur.size > P.MOBILE_TOPIC_READ_LIMIT) {
      for (const [id] of [...cur].sort(([aId, a], [bId, b]) => b - a || aId.localeCompare(bId)).slice(P.MOBILE_TOPIC_READ_LIMIT)) cur.delete(id);
    }
    const advancedTopicIds = adv.filter((key) => cur.has(key));
    const readCursorDeviceIds = advancedTopicIds.length ? [...this.deviceIds()].filter((p) => this.idOf(p) && this.#readOwner(p) === owner) : [];
    return {
      topicReadAt: Object.fromEntries(cur), advancedTopicIds, readCursorDeviceIds,
      apply: () => { if (advancedTopicIds.length) this.#c.set(owner, cur); },
    };
  }

  readCursors(id: string): Record<string, number> { const o = this.#readOwner(id); return Object.fromEntries(o ? (this.#c.get(o) ?? []) : []); }
  topicReadAt(id: string, topicId: string) { const o = this.#readOwner(id); return o ? this.#c.get(o)?.get(topicId) : undefined; }
  isWatchConfirmedDetached(watchId: string, phoneId: string, now = this.now()) {
    const i = this.idOf(watchId), l = this.#r.get(watchId)?.link;
    return !!i && this.#phoneId(i) === phoneId && l?.phoneId === phoneId && l.state === "detached" && fresh(l.observedAt, now);
  }

  view(id: string, now = this.now()): MobilePresenceView | undefined {
    const i = this.idOf(id), rec = this.#r.get(id);
    if (!i || !rec) return;
    const linked = rec.link?.state === "nearby" && rec.link.phoneId === this.#phoneId(i) && fresh(rec.link.observedAt, now);
    const online = linked || rec.conns.size > 0 || fresh(rec.httpAt, now);
    let fg: ClientState | undefined, inf = fresh(rec.infRoute?.at, now) ? rec.infRoute : undefined;
    for (const s of [rec.httpPres, ...rec.conns]) {
      if (!s) continue;
      if (s.route && (!inf || s.activeAt >= inf.at)) inf = { route: s.route, at: s.activeAt };
      if (s.presence === FG && now - s.activeAt < 15_000 && (!fg || s.activeAt >= fg.activeAt)) fg = s;
    }
    const route = fresh(rec.repRoute?.at, now) ? rec.repRoute?.route : inf?.route;
    return { online, foreground: !!fg, visibleTopicId: fg?.visibleTopicId, connectionMode: linked ? "companion-relay" : online && route ? DIRECT_MODES[route] : undefined, lastSeenAt: rec.lastSeenAt };
  }

  isOnline(id: string) { return this.view(id)?.online === true; }
  isActivelyForeground(id: string, now = this.now()) { return this.view(id, now)?.foreground === true; }
  remove(id: string) {
    this.#r.get(id)?.conns.clear(); this.#r.delete(id); this.#c.delete(id);
    for (const r of this.#r.values()) { if (r.link?.phoneId === id) delete r.link; if (r.phoneRep?.phoneId === id) delete r.phoneRep; }
  }
  reset() { for (const r of this.#r.values()) r.conns.clear(); this.#r.clear(); if (!this.readScope) this.#c.clear(); }
}
