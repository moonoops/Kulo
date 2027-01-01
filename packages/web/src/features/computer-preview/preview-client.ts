import { COMPUTER_PREVIEW_MAX_DATA, isComputerPreviewPayloadWithinLimit, isComputerPreviewUpdate } from "@kulo/protocol";
import type * as P from "@kulo/protocol";

type Fn = (() => void) | null;
type U = P.ComputerPreviewUpdate;
type Sess = P.ComputerPreviewSessionView;
type Qual = P.ComputerPreviewQuality;
type Rec<T> = Record<string, T>;
export interface PreviewSocket {
  readyState: number; onopen: Fn; onmessage: ((e: { data: unknown }) => void) | null; onerror: Fn; onclose: Fn; send(message: string): void; close(): void;
}
export type PreviewDisplay = {
  state: U["state"]; imageUrl?: string; capturedAt?: number; deviceWidth?: number; deviceHeight?: number; message?: string; permissionRequired?: U["permissionRequired"];
};
export type PreviewStopState = { pending: boolean; accepted?: boolean; error?: string };
type D = PreviewDisplay;
type Stop = PreviewStopState;
export interface ComputerPreviewState {
  sessions: Sess[]; selectedId?: string; activeTicketId?: string; selectedByTicket: Rec<string>; displays: Rec<D>; stops: Rec<Stop>;
  collapsed: boolean; expanded: boolean; connection: "connecting" | "connected" | "reconnecting"; error?: string;
}
type St = ComputerPreviewState;
export const EMPTY_PREVIEW_STATE: St = {
  sessions: [], selectedId: undefined, activeTicketId: undefined, selectedByTicket: {}, displays: {}, stops: {}, collapsed: false, expanded: false, connection: "connecting",
};
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,255}$/;
const INPUT_REJECT_RE = /(?:read[-_\s]?only|只读|not[-_\s]?interactive|不可交互|禁止输入|input.*(?:reject|denied|forbidden|disabled|blocked|not\s+allowed)|(?:reject|denied|forbidden).*input)/i;
const INV = "invalid_preview";
const CONN: D = { state: "connecting" };
const BAD: D = { state: "unavailable", message: "invalid_frame" };
const S = JSON.stringify;
const utf8 = new TextEncoder();
const isObj = (v: unknown): v is Rec<unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown, max: number, min = 1): v is string => typeof v === "string" && v.length >= min && v.length <= max;
const optStr = (v: unknown, max = 1e9) => v === undefined || isStr(v, max, 0);
const own = <T>(r: Rec<T>, k: string | undefined): T | undefined => (k !== undefined && Object.hasOwn(r, k) ? r[k] : undefined);
const isId = (v: unknown): v is string =>
  typeof v === "string" && ID_RE.test(v) && v !== "__proto__" && v !== "prototype" && !(v in Object.prototype);
const isTool = (v: unknown) => v === "browser" || v === "desktop";
const isState = (v: unknown) => v === "opening" || v === "ready" || v === "closed" || v === "error";
const isMode = (v: unknown) => v === undefined || v === "managed" || v === "live";
const isProfile = (v: unknown) => v === undefined || v === "persistent" || v === "ephemeral" || v === "user";
const isPerm = (v: unknown) => v === undefined || v === "accessibility" || v === "screen";
const validActor = (v: unknown) => v === undefined || (
  isObj(v) && (v.kind === "agent" || v.kind === "user") && isStr(v.id, 256) && Number.isFinite(v.at)
);
const validUserRequest = (v: unknown) => v === undefined || (
  isObj(v) && isStr(v.reason, 2000) && Number.isFinite(v.at) && isObj(v.requestedBy)
  && (v.requestedBy.scope === "main" || v.requestedBy.scope === "worker")
  && (v.requestedBy.ticketId === undefined || isId(v.requestedBy.ticketId))
);
const validSession = (v: unknown): v is Sess => (
  isObj(v) && isId(v.id) && isStr(v.topicId, 256) && isTool(v.tool) && isStr(v.name, 256)
  && isStr(v.envId, 2000) && isStr(v.deviceName, 2000) && isState(v.state) && typeof v.interactive === "boolean"
  && isMode(v.mode) && isProfile(v.profile) && optStr(v.url, 4096) && optStr(v.title, 2000) && optStr(v.app, 256)
  && isPerm(v.permissionRequired) && (v.ownerTicketId === undefined || isId(v.ownerTicketId))
  && (v.ticketId === undefined || isId(v.ticketId)) && validUserRequest(v.userRequest) && validActor(v.lastActor)
);
export const previewTicketId = (s: Sess): string | undefined => {
  const tid = s.ownerTicketId ?? s.ticketId;
  return tid && !tid.startsWith("chat:") ? tid : undefined;
};
const groupKey = (s: Sess): string => s.ownerTicketId ?? s.ticketId ?? `topic:${s.topicId}`;
const reqKey = (s: Sess) => (s.userRequest ? `${s.id}:${s.userRequest.at}` : undefined);

export const previewFrameUrl = (f: P.ComputerPreviewFrame) =>
  URL.createObjectURL(new Blob([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], { type: f.mimeType }));

export class ComputerPreviewClient {
  #s: St = EMPTY_PREVIEW_STATE;
  #ws?: PreviewSocket;
  #ls = new Set<() => void>();
  #tm?: ReturnType<typeof setTimeout>;
  #f = { off: true, n: 0, g: 0, pg: true, sf: true };
  #interactiveId?: string;
  #subscribedId?: string;
  #degradedReadOnly = new Set<string>();
  #seenRequests = new Set<string>();
  #lastInput?: { id: string; at: number };
  constructor(readonly options: { connect(): PreviewSocket; createImageUrl?: (f: P.ComputerPreviewFrame) => string; revokeImageUrl?: (u: string) => void }) {}
  getSnapshot = () => this.#s;
  subscribe = (fn: () => void) => {
    this.#ls.add(fn);
    return () => this.#ls.delete(fn);
  };
  #e(next: St, sync = false) {
    const prevVis = this.#vis();
    this.#s = next;
    for (const fn of this.#ls) fn();
    if (sync) this.#syncWire(prevVis);
  }
  #p(p: Partial<St>, sync = false) { this.#e({ ...this.#s, ...p }, sync); }
  #byId(id?: string) { return id ? this.#s.sessions.find((s) => s.id === id) : undefined; }
  #rv(u?: string) { if (u) (this.options.revokeImageUrl ?? URL.revokeObjectURL)(u); }
  #rel(): Rec<D> {
    for (const d of Object.values(this.#s.displays)) this.#rv(d.imageUrl);
    return Object.fromEntries(Object.keys(this.#s.displays).map((id) => [id, CONN]));
  }
  #det() {
    clearTimeout(this.#tm);
    const ws = this.#ws;
    this.#ws = undefined;
    this.#interactiveId = undefined;
    this.#subscribedId = undefined;
    if (ws) ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    ws?.close();
  }
  #con() {
    if (this.#f.off) return;
    this.#det();
    this.#degradedReadOnly.clear();
    this.#lastInput = undefined;
    const g = ++this.#f.g;
    const live = () => !this.#f.off && g === this.#f.g;
    let ws: PreviewSocket;
    try { ws = this.options.connect(); } catch { return this.#drop(g); }
    this.#ws = ws;
    ws.onopen = () => {
      if (!live()) return;
      this.#f.n = 0;
      this.#s = { ...this.#s, connection: "connected", error: undefined };
      for (const fn of this.#ls) fn();
      this.#syncWire(!this.#vis(), true);
    };
    ws.onmessage = ({ data }) => {
      if (!live() || typeof data !== "string") return;
      if (data.length > COMPUTER_PREVIEW_MAX_DATA + 65536) return this.#p({ error: INV });
      try { this.receive(JSON.parse(data)); } catch { this.#p({ error: INV }); }
    };
    ws.onerror = ws.onclose = () => { if (live()) this.#drop(g); };
  }
  #drop(g: number) {
    if (this.#f.off || g !== this.#f.g) return;
    ++this.#f.g;
    this.#det();
    this.#p({ displays: this.#rel(), connection: "reconnecting" });
    this.#tm = setTimeout(() => this.#con(), Math.min(1000 * 2 ** this.#f.n++, 10_000));
  }
  #vis = (c = this.#s.collapsed, e = this.#s.expanded) => this.#f.pg && (e || (this.#f.sf && !c));
  #send(msg: P.ComputerPreviewClientMessage): boolean {
    if (this.#ws?.readyState !== 1) return false;
    try {
      this.#ws.send(S(msg));
      return true;
    } catch { return false; }
  }
  #syncWire(prevVis: boolean, forceVis = false) {
    if (this.#ws?.readyState !== 1) return;
    const nextVis = this.#vis();
    const targetId = this.#s.selectedId;
    const wantInteractiveId = nextVis && this.#s.expanded && targetId ? targetId : undefined;
    if (forceVis || nextVis !== prevVis) {
      if (!nextVis && this.#interactiveId) {
        const oldId = this.#interactiveId;
        this.#interactiveId = undefined;
        this.#subscribedId = undefined;
        if (this.#byId(oldId)) this.#send({ type: "preview.quality", id: oldId, quality: "mini" });
      }
      this.#send({ type: "preview.visibility", visible: nextVis });
      if (nextVis && targetId) {
        const quality: Qual = wantInteractiveId === targetId ? "interactive" : "mini";
        this.#subscribedId = targetId;
        this.#interactiveId = quality === "interactive" ? targetId : undefined;
        this.#send({ type: "preview.subscribe", id: targetId, quality });
      } else if (!nextVis) {
        this.#subscribedId = undefined;
      }
      return;
    }
    if (!nextVis) return;
    if (this.#interactiveId && this.#interactiveId !== wantInteractiveId) {
      const oldId = this.#interactiveId;
      this.#interactiveId = undefined;
      if (this.#byId(oldId)) this.#send({ type: "preview.quality", id: oldId, quality: "mini" });
    }
    if (wantInteractiveId && wantInteractiveId !== this.#interactiveId) {
      this.#interactiveId = wantInteractiveId;
      this.#subscribedId = wantInteractiveId;
      this.#send({ type: "preview.quality", id: wantInteractiveId, quality: "interactive" });
    } else if (targetId && targetId !== this.#subscribedId) {
      this.#subscribedId = targetId;
      this.#send({ type: "preview.subscribe", id: targetId, quality: "mini" });
    }
  }
  #setVis(k: "pg" | "sf", v: boolean) {
    if (k === "sf" && this.#f.sf === v) return;
    const prevVis = this.#vis();
    this.#f[k] = v;
    this.#syncWire(prevVis);
  }
  #pick(s: Sess | undefined, p: Partial<St> = {}, sync = false) {
    if (!s) return;
    const key = groupKey(s);
    this.#p({ selectedId: s.id, activeTicketId: key, selectedByTicket: { ...this.#s.selectedByTicket, [key]: s.id }, ...p }, sync);
  }
  #degradeReadOnly(id?: string) {
    const ids = id && this.#byId(id) ? [id] : this.#s.sessions.filter((s) => s.interactive).map((s) => s.id);
    if (!ids.length) return;
    for (const item of ids) this.#degradedReadOnly.add(item);
    this.#lastInput = undefined;
    const sessions = this.#s.sessions.map((s) => (this.#degradedReadOnly.has(s.id) && s.interactive ? { ...s, interactive: false } : s));
    this.#p({ sessions });
  }
  #sessions(rawSessions: Sess[]) {
    const p = this.#s;
    if (!rawSessions.length) {
      this.#degradedReadOnly.clear();
      this.#seenRequests.clear();
      this.#lastInput = undefined;
      this.#interactiveId = undefined;
      this.#subscribedId = undefined;
      this.#rel();
      return this.#e({ ...EMPTY_PREVIEW_STATE, connection: p.connection }, this.#vis(false, false) !== this.#vis());
    }
    const idSet = new Set(rawSessions.map((s) => s.id));
    for (const id of this.#degradedReadOnly) if (!idSet.has(id)) this.#degradedReadOnly.delete(id);
    const sessions = this.#degradedReadOnly.size
      ? rawSessions.map((s) => (this.#degradedReadOnly.has(s.id) && s.interactive ? { ...s, interactive: false } : s))
      : rawSessions;

    const oldM = new Map(p.sessions.map((s) => [s.id, s]));
    const disp: Rec<D> = {};
    const stp: Rec<Stop> = {};
    const by: Rec<string> = {};
    const lock = p.expanded ? p.selectedId : undefined;
    const has = (fn: (s: Sess) => boolean) => sessions.some(fn);

    let freshReq: Sess | undefined;
    const nextSeen = new Set<string>();
    for (const s of sessions) {
      const { id, tool, envId, app, mode, ownerTicketId, ticketId } = s;
      const gk = groupKey(s);
      const o = oldM.get(id);
      const same = o && o.tool === tool && o.envId === envId && o.app === app && o.mode === mode
        && o.ownerTicketId === ownerTicketId && o.ticketId === ticketId;
      disp[id] = same ? (own(p.displays, id) ?? CONN) : CONN;
      const prevSurfaceStop = own(p.stops, id);
      if (prevSurfaceStop) stp[id] = prevSurfaceStop;
      const wTid = previewTicketId(s);
      const prevTicketStop = wTid ? own(p.stops, wTid) : undefined;
      if (wTid && prevTicketStop) stp[wTid] = prevTicketStop;
      const sv = own(p.selectedByTicket, gk);
      if (!Object.hasOwn(by, gk)) by[gk] = sv && has((x) => groupKey(x) === gk && x.id === sv) ? sv : id;
      if (oldM.size && !o && !(lock && own(by, gk) === lock)) by[gk] = id;
      const rk = reqKey(s);
      if (rk) {
        nextSeen.add(rk);
        if (!this.#seenRequests.has(rk) && !freshReq) freshReq = s;
      }
    }
    this.#seenRequests = nextSeen;
    for (const [id, d] of Object.entries(p.displays)) if (own(disp, id) !== d) this.#rv(d.imageUrl);
    if (this.#interactiveId && !idSet.has(this.#interactiveId)) this.#interactiveId = undefined;
    if (this.#subscribedId && !idSet.has(this.#subscribedId)) this.#subscribedId = undefined;

    const selOk = has((s) => s.id === p.selectedId);
    const expanded = p.expanded && selOk;
    let collapsed = p.collapsed;
    let activeTicketId = has((s) => groupKey(s) === p.activeTicketId) ? p.activeTicketId : groupKey(sessions[0]!);
    if (freshReq) {
      collapsed = false;
      if (!expanded) {
        activeTicketId = groupKey(freshReq);
        by[activeTicketId] = freshReq.id;
      }
    }
    const selectedId = expanded ? p.selectedId : own(by, activeTicketId)!;
    this.#p(
      { sessions, displays: disp, stops: stp, selectedByTicket: by, activeTicketId, selectedId, collapsed, expanded, error: undefined },
      true,
    );
  }
  #update(id: string, u: U) {
    const st = this.#s;
    const t = this.#byId(id);
    if (!t) return;
    const pv = own(st.displays, id);
    let d: D = { state: u.state, message: u.message, permissionRequired: u.permissionRequired };
    let fresh = false;
    if (u.state === "live" && u.frame) {
      const { capturedAt, deviceWidth, deviceHeight } = u.frame;
      if (pv?.capturedAt && capturedAt < pv.capturedAt) return;
      try {
        d = { ...d, imageUrl: (this.options.createImageUrl ?? previewFrameUrl)(u.frame), capturedAt, deviceWidth, deviceHeight };
        fresh = true;
      } catch { d = BAD; }
    } else if (u.state === "live" && pv?.imageUrl) d = { ...pv, state: "live", message: u.message };
    if (d.imageUrl !== pv?.imageUrl) this.#rv(pv?.imageUrl);
    let { selectedByTicket: by, selectedId, sessions } = st;
    if ((u.url !== undefined && u.url !== t.url) || (u.title !== undefined && u.title !== t.title)) {
      sessions = st.sessions.map((s) => (s.id === id ? {
        ...s,
        ...(u.url !== undefined ? { url: u.url } : {}),
        ...(u.title !== undefined ? { title: u.title } : {}),
      } : s));
    }
    const gk = groupKey(t);
    const cur = own(by, gk);
    if (fresh && cur !== t.id && !(st.expanded && cur !== undefined && st.selectedId === cur) && (d.capturedAt ?? 0) >= (own(st.displays, cur)?.capturedAt ?? 0)) {
      by = { ...by, [gk]: t.id };
      if (!st.expanded && st.activeTicketId === gk) selectedId = t.id;
    }
    this.#p({ displays: { ...st.displays, [id]: d }, selectedByTicket: by, selectedId, ...(sessions !== st.sessions ? { sessions } : {}) });
  }
  start() {
    this.#f.off = false;
    this.#con();
  }
  receive(v: unknown) {
    if (this.#f.off || !isObj(v)) return;
    const { type, sessions, id, update, message } = v;
    if (type === "preview.sessions" && Array.isArray(sessions) && sessions.length <= 16 && sessions.every(validSession) && new Set(sessions.map((s) => s.id)).size === sessions.length) return this.#sessions(sessions);
    if (type === "preview.update" && typeof id === "string" && isComputerPreviewUpdate(update)) return this.#update(id, update);
    if (type === "preview.error" && isStr(message, 2000, 0)) {
      if (INPUT_REJECT_RE.test(message)) {
        const recent = this.#lastInput && Date.now() - this.#lastInput.at <= 5000 ? this.#lastInput.id : undefined;
        return this.#degradeReadOnly(recent ?? this.#s.selectedId);
      }
      return this.#p({ error: message });
    }
    this.#p({ error: INV });
  }
  sendInput(id: string, event: P.ComputerPreviewInputEvent) {
    if (this.#f.off || this.#ws?.readyState !== 1) return false;
    const session = this.#byId(id);
    if (!session?.interactive || this.#degradedReadOnly.has(id)) return false;
    const payload = S({ type: "preview.input", id, event });
    if (!isComputerPreviewPayloadWithinLimit(utf8.encode(payload).byteLength)) return false;
    try {
      this.#ws.send(payload);
      this.#lastInput = { id, at: Date.now() };
      return true;
    } catch {
      this.#degradeReadOnly(id);
      return false;
    }
  }
  setQuality(id: string, quality: Qual) {
    if (this.#f.off || !isId(id)) return false;
    if (quality === "interactive") this.#interactiveId = id;
    else if (this.#interactiveId === id) this.#interactiveId = undefined;
    return this.#send({ type: "preview.quality", id, quality });
  }
  setPageVisible(v: boolean) { this.#setVis("pg", v); }
  setSurfaceVisible(v: boolean) { this.#setVis("sf", v); }
  setCollapsed(collapsed: boolean) { this.#p({ collapsed }, true); }
  setExpanded(expanded: boolean) { this.#p(expanded ? { expanded, collapsed: false } : { expanded }, true); }
  expandTicket(tid: string) {
    const ms = this.#s.sessions.filter((s) => groupKey(s) === tid || previewTicketId(s) === tid);
    const sel = own(this.#s.selectedByTicket, tid);
    this.#pick(ms.find((s) => s.id === sel) ?? ms[0], { collapsed: false }, true);
  }
  collapseTicket(tid: string) { if (this.#s.activeTicketId === tid && !this.#s.collapsed) this.#p({ collapsed: true }, true); }
  openModal(id?: string) { this.#pick(this.#byId(id) ?? this.#byId(this.#s.selectedId) ?? this.#s.sessions[0], { expanded: true }, true); }
  closeModal() { if (this.#s.expanded) this.#p({ expanded: false }, true); }
  select(id: string) { this.#pick(this.#byId(id), {}, true); }
  frameFailed(id: string, imageUrl: string) {
    if (own(this.#s.displays, id)?.imageUrl !== imageUrl) return;
    this.#rv(imageUrl);
    this.#p({ displays: { ...this.#s.displays, [id]: BAD } });
  }
  async stopTask(stop: (ticketId: string) => Promise<unknown>, explicitTid?: string) {
    const { stops, selectedId } = this.#s;
    const selected = this.#byId(selectedId);
    const tid = explicitTid ?? (selected ? previewTicketId(selected) : undefined);
    const has = () => !!(tid && isId(tid) && this.#s.sessions.some((s) => previewTicketId(s) === tid));
    const cur = own(stops, tid);
    if (!tid || !has() || cur?.pending || cur?.accepted) return;
    const pend: Stop = { pending: true };
    this.#p({ stops: { ...stops, [tid]: pend } });
    const next = await stop(tid).then((): Stop => ({ pending: false, accepted: true }), (e): Stop => ({ pending: false, error: e instanceof Error ? e.message : "stop_failed" }));
    if (!this.#f.off && own(this.#s.stops, tid) === pend && has()) this.#p({ stops: { ...this.#s.stops, [tid]: next } });
  }
  async closeSurface(closeFn: (surfaceId: string, topicId: string) => Promise<unknown>, explicitId?: string) {
    const id = explicitId ?? this.#s.selectedId;
    const session = id && isId(id) ? this.#byId(id) : undefined;
    const cur = own(this.#s.stops, id);
    if (!id || !session || cur?.pending || cur?.accepted) return;
    const pend: Stop = { pending: true };
    this.#p({ stops: { ...this.#s.stops, [id]: pend } });
    const next = await closeFn(session.id, session.topicId).then(
      (): Stop => ({ pending: false, accepted: true }),
      (e): Stop => ({ pending: false, error: e instanceof Error ? e.message : "close_failed" }),
    );
    if (!this.#f.off && own(this.#s.stops, id) === pend && this.#byId(id)) this.#p({ stops: { ...this.#s.stops, [id]: next } });
  }
  retry() {
    this.#p({ displays: this.#rel(), connection: "connecting", error: undefined });
    this.#f.n = 0;
    this.#con();
  }
  close() {
    this.#f.off = true;
    ++this.#f.g;
    this.#degradedReadOnly.clear();
    this.#seenRequests.clear();
    this.#lastInput = undefined;
    this.#det();
    this.#rel();
    this.#e(EMPTY_PREVIEW_STATE);
  }
}
