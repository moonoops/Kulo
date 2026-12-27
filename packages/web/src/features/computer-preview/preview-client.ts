import { COMPUTER_PREVIEW_MAX_DATA, isComputerPreviewUpdate } from "@kulo/protocol";
import type * as P from "@kulo/protocol";

type Fn = (() => void) | null;
type U = P.ComputerPreviewUpdate;
type Sess = P.ComputerPreviewSessionView;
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
const INV = "invalid_preview";
const CONN: D = { state: "connecting" };
const BAD: D = { state: "unavailable", message: "invalid_frame" };
const S = JSON.stringify;
const isObj = (v: unknown): v is Rec<unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown, max: number, min = 1): v is string => typeof v === "string" && v.length >= min && v.length <= max;
const optStr = (v: unknown, max = 1e9) => v === undefined || isStr(v, max, 0);
const own = <T>(r: Rec<T>, k: string | undefined): T | undefined => (k !== undefined && Object.hasOwn(r, k) ? r[k] : undefined);
const isId = (v: unknown): v is string =>
  typeof v === "string" && ID_RE.test(v) && v !== "__proto__" && v !== "prototype" && !(v in Object.prototype);
const isTool = (v: unknown) => v === "browser" || v === "desktop";
const validHandoff = (v: unknown) => v === undefined || (
  isObj(v) && isStr(v.requestId, 200) && isStr(v.reason, 1000) && isTool(v.target)
  && Number.isFinite(v.expiresAt) && typeof v.interactive === "boolean" && [v.cardId, v.url, v.app].every((x) => optStr(x))
);
const validSession = (v: unknown): v is Sess => (
  isObj(v) && isId(v.id) && isId(v.ticketId) && [v.envId, v.deviceName, v.title].every((x) => isStr(x, 2000))
  && isTool(v.tool) && optStr(v.app, 256) && validHandoff(v.handoff)
);
export const previewFrameUrl = (f: P.ComputerPreviewFrame) =>
  URL.createObjectURL(new Blob([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], { type: f.mimeType }));
export class ComputerPreviewClient {
  #s: St = EMPTY_PREVIEW_STATE;
  #ws?: PreviewSocket;
  #ls = new Set<() => void>();
  #tm?: ReturnType<typeof setTimeout>;
  #f = { off: true, n: 0, g: 0, pg: true, sf: true };
  constructor(readonly options: { connect(): PreviewSocket; createImageUrl?: (f: P.ComputerPreviewFrame) => string; revokeImageUrl?: (u: string) => void }) {}
  getSnapshot = () => this.#s;
  subscribe = (fn: () => void) => {
    this.#ls.add(fn);
    return () => this.#ls.delete(fn);
  };
  #e(next: St, sync = false) {
    this.#s = next;
    for (const fn of this.#ls) fn();
    if (sync) this.#sv();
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
    if (ws) ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    ws?.close();
  }
  #con() {
    if (this.#f.off) return;
    this.#det();
    const g = ++this.#f.g;
    const live = () => !this.#f.off && g === this.#f.g;
    let ws: PreviewSocket;
    try { ws = this.options.connect(); } catch { return this.#drop(g); }
    this.#ws = ws;
    ws.onopen = () => {
      if (!live()) return;
      this.#f.n = 0;
      this.#p({ connection: "connected", error: undefined }, true);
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
  #sv() { if (this.#ws?.readyState === 1) this.#ws.send(S({ type: "preview.visibility", visible: this.#vis() })); }
  #setVis(k: "pg" | "sf", v: boolean) {
    if (k === "sf" && this.#f.sf === v) return;
    this.#f[k] = v;
    this.#sv();
  }
  #pick(s: Sess | undefined, p: Partial<St> = {}, sync = false) {
    if (s) this.#p({ selectedId: s.id, activeTicketId: s.ticketId, selectedByTicket: { ...this.#s.selectedByTicket, [s.ticketId]: s.id }, ...p }, sync);
  }
  #sessions(sessions: Sess[]) {
    const p = this.#s;
    if (!sessions.length) {
      this.#rel();
      return this.#e({ ...EMPTY_PREVIEW_STATE, connection: p.connection }, this.#vis(false, false) !== this.#vis());
    }
    const oldM = new Map(p.sessions.map((s) => [s.id, s]));
    const disp: Rec<D> = {};
    const stp: Rec<Stop> = {};
    const by: Rec<string> = {};
    const lock = p.expanded ? p.selectedId : undefined;
    const has = (fn: (s: Sess) => boolean) => sessions.some(fn);
    for (const { id, ticketId: tid, tool, envId, app } of sessions) {
      const o = oldM.get(id);
      disp[id] = o?.ticketId === tid && o.tool === tool && o.envId === envId && o.app === app ? (own(p.displays, id) ?? CONN) : CONN;
      const prevStop = own(p.stops, tid);
      if (prevStop) stp[tid] = prevStop;
      const sv = own(p.selectedByTicket, tid);
      if (!Object.hasOwn(by, tid)) by[tid] = sv && has((x) => x.ticketId === tid && x.id === sv) ? sv : id;
      if (oldM.size && !o && !(lock && own(by, tid) === lock)) by[tid] = id;
    }
    for (const [id, d] of Object.entries(p.displays)) if (own(disp, id) !== d) this.#rv(d.imageUrl);
    const selOk = has((s) => s.id === p.selectedId);
    const activeTicketId = has((s) => s.ticketId === p.activeTicketId) ? p.activeTicketId : sessions[0]!.ticketId;
    const expanded = p.expanded && selOk;
    this.#p({ sessions, displays: disp, stops: stp, selectedByTicket: by, activeTicketId, selectedId: expanded ? p.selectedId : own(by, activeTicketId)!, expanded, error: undefined }, this.#vis(p.collapsed, expanded) !== this.#vis());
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
    let { selectedByTicket: by, selectedId } = st;
    const tid = t.ticketId;
    const cur = own(by, tid);
    if (fresh && cur !== t.id && !(st.expanded && cur !== undefined && st.selectedId === cur) && (d.capturedAt ?? 0) >= (own(st.displays, cur)?.capturedAt ?? 0)) {
      by = { ...by, [tid]: t.id };
      if (!st.expanded && st.activeTicketId === tid) selectedId = t.id;
    }
    this.#p({ displays: { ...st.displays, [id]: d }, selectedByTicket: by, selectedId });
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
    this.#p({ error: type === "preview.error" && isStr(message, 2000, 0) ? message : INV });
  }
  sendInput(id: string, event: P.ComputerPreviewInputEvent) {
    if (this.#f.off || this.#ws?.readyState !== 1 || !this.#byId(id)?.handoff?.interactive) return false;
    try {
      this.#ws.send(S({ type: "preview.input", id, event }));
      return true;
    } catch { return false; }
  }
  setPageVisible(v: boolean) { this.#setVis("pg", v); }
  setSurfaceVisible(v: boolean) { this.#setVis("sf", v); }
  setCollapsed(collapsed: boolean) { this.#p({ collapsed }, true); }
  setExpanded(expanded: boolean) { this.#p(expanded ? { expanded, collapsed: false } : { expanded }, true); }
  expandTicket(tid: string) {
    const ms = this.#s.sessions.filter((s) => s.ticketId === tid);
    const sel = own(this.#s.selectedByTicket, tid);
    this.#pick(ms.find((s) => s.id === sel) ?? ms[0], { collapsed: false }, true);
  }
  collapseTicket(tid: string) { if (this.#s.activeTicketId === tid && !this.#s.collapsed) this.#p({ collapsed: true }, true); }
  openModal(id?: string) { this.#pick(this.#byId(id) ?? this.#byId(this.#s.selectedId) ?? this.#s.sessions[0], { expanded: true }, true); }
  closeModal() { if (this.#s.expanded) this.#p({ expanded: false }, true); }
  select(id: string) { this.#pick(this.#byId(id)); }
  frameFailed(id: string, imageUrl: string) {
    if (own(this.#s.displays, id)?.imageUrl !== imageUrl) return;
    this.#rv(imageUrl);
    this.#p({ displays: { ...this.#s.displays, [id]: BAD } });
  }
  async stopTask(stop: (ticketId: string) => Promise<unknown>, explicitTid?: string) {
    const { stops, selectedId } = this.#s;
    const tid = explicitTid ?? this.#byId(selectedId)?.ticketId;
    const has = () => !!(tid && this.#s.sessions.some((s) => s.ticketId === tid));
    const cur = own(stops, tid);
    if (!tid || !has() || cur?.pending || cur?.accepted) return;
    const pend: Stop = { pending: true };
    this.#p({ stops: { ...stops, [tid]: pend } });
    const next = await stop(tid).then((): Stop => ({ pending: false, accepted: true }), (e): Stop => ({ pending: false, error: e instanceof Error ? e.message : "stop_failed" }));
    if (!this.#f.off && own(this.#s.stops, tid) === pend && has()) this.#p({ stops: { ...this.#s.stops, [tid]: next } });
  }
  retry() {
    this.#p({ displays: this.#rel(), connection: "connecting", error: undefined });
    this.#f.n = 0;
    this.#con();
  }
  close() {
    this.#f.off = true;
    ++this.#f.g;
    this.#det();
    this.#rel();
    this.#e(EMPTY_PREVIEW_STATE);
  }
}
