import { COMPUTER_PREVIEW_MAX_DATA, isComputerPreviewUpdate } from "@kulo/protocol";
import type * as P from "@kulo/protocol";

export interface PreviewSocket {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  send(message: string): void;
  close(): void;
}
export type PreviewDisplay = {
  state: P.ComputerPreviewUpdate["state"]; imageUrl?: string; capturedAt?: number;
  deviceWidth?: number; deviceHeight?: number; message?: string; permissionRequired?: P.ComputerPreviewUpdate["permissionRequired"];
};
export type PreviewStopState = { pending: boolean; accepted?: boolean; error?: string };
export interface ComputerPreviewState {
  sessions: P.ComputerPreviewSessionView[]; selectedId?: string; activeTicketId?: string;
  selectedByTicket: Record<string, string>; displays: Record<string, PreviewDisplay>;
  stops: Record<string, PreviewStopState>; collapsed: boolean; expanded: boolean;
  connection: "connecting" | "connected" | "reconnecting"; error?: string;
}

export const EMPTY_PREVIEW_STATE: ComputerPreviewState = {
  sessions: [], selectedByTicket: {}, displays: {}, stops: {}, collapsed: false, expanded: false, connection: "connecting",
};

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,255}$/;
const BANNED = new Set(["__proto__", "constructor", "prototype"]);
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isStr = (v: unknown, max: number, min = 1): v is string => typeof v === "string" && v.length >= min && v.length <= max;
const optStr = (v: unknown, max?: number) => v === undefined || (typeof v === "string" && (max === undefined || v.length <= max));
const isId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v) && !BANNED.has(v);
const validHandoff = (v: unknown) =>
  v === undefined || (isObj(v) && isStr(v.requestId, 200) && isStr(v.reason, 1000) && (v.target === "browser" || v.target === "desktop")
    && typeof v.expiresAt === "number" && Number.isFinite(v.expiresAt) && typeof v.interactive === "boolean" && optStr(v.cardId) && optStr(v.url) && optStr(v.app));
const validSession = (v: unknown): v is P.ComputerPreviewSessionView =>
  isObj(v) && isId(v.id) && isId(v.ticketId) && isStr(v.envId, 2000) && isStr(v.deviceName, 2000) && isStr(v.title, 2000)
  && (v.tool === "browser" || v.tool === "desktop") && optStr(v.app, 256) && validHandoff(v.handoff);

export const previewFrameUrl = (frame: P.ComputerPreviewFrame) =>
  URL.createObjectURL(new Blob([Uint8Array.from(atob(frame.data), (c) => c.charCodeAt(0))], { type: frame.mimeType }));

export class ComputerPreviewClient {
  #state: ComputerPreviewState = EMPTY_PREVIEW_STATE;
  #socket?: PreviewSocket;
  #listeners = new Set<() => void>();
  #timer?: ReturnType<typeof setTimeout>;
  #closed = true;
  #retry = 0;
  #gen = 0;
  #pageVis = true;
  #surfaceVis = true;

  constructor(readonly options: { connect(): PreviewSocket; createImageUrl?: (frame: P.ComputerPreviewFrame) => string; revokeImageUrl?: (url: string) => void }) {}

  getSnapshot = () => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #set(next: ComputerPreviewState) {
    this.#state = next;
    for (const fn of this.#listeners) fn();
  }
  #patch(patch: Partial<ComputerPreviewState>) { this.#set({ ...this.#state, ...patch }); }
  #patchVis(patch: Partial<ComputerPreviewState>) {
    this.#patch(patch);
    this.#sendVis();
  }
  #revoke(url?: string) { if (url) (this.options.revokeImageUrl ?? URL.revokeObjectURL)(url); }
  #releaseFrames(): Record<string, PreviewDisplay> {
    const out: Record<string, PreviewDisplay> = {};
    for (const [id, d] of Object.entries(this.#state.displays)) {
      this.#revoke(d.imageUrl);
      out[id] = { state: "connecting" };
    }
    return out;
  }
  #detach() {
    const ws = this.#socket;
    this.#socket = undefined;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    ws.close();
  }
  #connect() {
    if (this.#closed) return;
    clearTimeout(this.#timer);
    this.#detach();
    const gen = ++this.#gen;
    const active = () => !this.#closed && gen === this.#gen;
    let ws: PreviewSocket;
    try { ws = this.options.connect(); } catch { return this.#drop(gen); }
    this.#socket = ws;
    ws.onopen = () => {
      if (!active()) return;
      this.#retry = 0;
      this.#patchVis({ connection: "connected", error: undefined });
    };
    ws.onmessage = (ev) => {
      if (!active() || typeof ev.data !== "string") return;
      if (ev.data.length > COMPUTER_PREVIEW_MAX_DATA + 65536) return this.#patch({ error: "invalid_preview" });
      try { this.receive(JSON.parse(ev.data)); } catch { this.#patch({ error: "invalid_preview" }); }
    };
    ws.onerror = ws.onclose = () => { if (active()) this.#drop(gen); };
  }
  #drop(gen: number) {
    if (this.#closed || gen !== this.#gen) return;
    ++this.#gen;
    this.#detach();
    this.#patch({ displays: this.#releaseFrames(), connection: "reconnecting" });
    this.#timer = setTimeout(() => this.#connect(), Math.min(1000 * 2 ** this.#retry++, 10_000));
  }
  #visible = (collapsed = this.#state.collapsed, expanded = this.#state.expanded) => this.#pageVis && (expanded || (this.#surfaceVis && !collapsed));
  #sendVis() { if (this.#socket?.readyState === 1) this.#socket.send(JSON.stringify({ type: "preview.visibility", visible: this.#visible() })); }
  #pick(s: P.ComputerPreviewSessionView, patch: Partial<ComputerPreviewState> = {}, syncVis = false) {
    const next = { selectedId: s.id, activeTicketId: s.ticketId, selectedByTicket: { ...this.#state.selectedByTicket, [s.ticketId]: s.id }, ...patch };
    if (syncVis) this.#patchVis(next);
    else this.#patch(next);
  }
  #applySessions(sessions: P.ComputerPreviewSessionView[]) {
    const prev = this.#state;
    const prevById = new Map(prev.sessions.map((s) => [s.id, s]));
    const displays: Record<string, PreviewDisplay> = {};
    const stops: Record<string, PreviewStopState> = {};
    const selectedByTicket: Record<string, string> = {};
    const added = new Map<string, string>();
    for (const s of sessions) {
      const old = prevById.get(s.id);
      const same = old?.ticketId === s.ticketId && old.tool === s.tool && old.envId === s.envId && old.app === s.app;
      if (!same) this.#revoke(prev.displays[s.id]?.imageUrl);
      displays[s.id] = same ? (prev.displays[s.id] ?? { state: "connecting" }) : { state: "connecting" };
      if (prev.stops[s.ticketId]) stops[s.ticketId] = prev.stops[s.ticketId]!;
      if (prevById.size > 0 && !prevById.has(s.id)) added.set(s.ticketId, s.id);
      if (!selectedByTicket[s.ticketId]) {
        const saved = prev.selectedByTicket[s.ticketId];
        selectedByTicket[s.ticketId] = saved && sessions.some((x) => x.ticketId === s.ticketId && x.id === saved) ? saved : s.id;
      }
    }
    for (const [tid, id] of added) if (!(prev.expanded && prev.selectedId && selectedByTicket[tid] === prev.selectedId)) selectedByTicket[tid] = id;
    for (const [id, d] of Object.entries(prev.displays)) if (!displays[id]) this.#revoke(d.imageUrl);
    const empty = sessions.length === 0;
    const selOk = Boolean(prev.selectedId && sessions.some((s) => s.id === prev.selectedId));
    const activeTicketId = empty ? undefined : prev.activeTicketId && sessions.some((s) => s.ticketId === prev.activeTicketId) ? prev.activeTicketId : sessions[0]!.ticketId;
    const selectedId = empty ? undefined : prev.expanded && selOk ? prev.selectedId : (activeTicketId ? selectedByTicket[activeTicketId] : undefined) ?? (selOk ? prev.selectedId : sessions[0]!.id);
    const collapsed = empty ? false : prev.collapsed;
    const expanded = empty ? false : prev.expanded && selOk;
    const visChanged = this.#visible(collapsed, expanded) !== this.#visible();
    this.#patch({ sessions, displays, stops, selectedByTicket, activeTicketId, selectedId, collapsed, expanded, error: undefined });
    if (visChanged) this.#sendVis();
  }
  #applyUpdate(id: string, u: P.ComputerPreviewUpdate) {
    const target = this.#state.sessions.find((s) => s.id === id);
    if (!target) return;
    const prev = this.#state.displays[id];
    let display: PreviewDisplay = { state: u.state, message: u.message, permissionRequired: u.permissionRequired };
    let fresh = false;
    if (u.state === "live" && u.frame) {
      if (prev?.capturedAt && u.frame.capturedAt < prev.capturedAt) return;
      try {
        display = { ...display, imageUrl: (this.options.createImageUrl ?? previewFrameUrl)(u.frame), capturedAt: u.frame.capturedAt, ...(u.frame.deviceWidth !== undefined ? { deviceWidth: u.frame.deviceWidth } : {}), ...(u.frame.deviceHeight !== undefined ? { deviceHeight: u.frame.deviceHeight } : {}) };
        fresh = true;
      } catch {
        display = { state: "unavailable", message: "invalid_frame" };
      }
    } else if (u.state === "live" && prev?.imageUrl) display = { ...prev, state: "live", message: u.message };
    if (display.imageUrl !== prev?.imageUrl) this.#revoke(prev?.imageUrl);
    let { selectedByTicket, selectedId } = this.#state;
    if (fresh) {
      const curId = selectedByTicket[target.ticketId];
      const curAt = curId ? (this.#state.displays[curId]?.capturedAt ?? 0) : 0;
      const locked = this.#state.expanded && this.#state.selectedId === curId;
      if (curId !== target.id && !locked && (display.capturedAt ?? 0) >= curAt) {
        selectedByTicket = { ...selectedByTicket, [target.ticketId]: target.id };
        if (!this.#state.expanded && this.#state.activeTicketId === target.ticketId) selectedId = target.id;
      }
    }
    this.#patch({ displays: { ...this.#state.displays, [id]: display }, selectedByTicket, selectedId });
  }

  start() {
    this.#closed = false;
    this.#connect();
  }
  receive(value: unknown) {
    if (this.#closed || !isObj(value)) return;
    if (value.type === "preview.sessions") {
      const list = value.sessions;
      const ok = Array.isArray(list) && list.length <= 16 && list.every(validSession) && new Set(list.map((s) => s.id)).size === list.length;
      return ok ? this.#applySessions(list) : this.#patch({ error: "invalid_preview" });
    }
    if (value.type === "preview.update") return typeof value.id === "string" && isComputerPreviewUpdate(value.update) ? this.#applyUpdate(value.id, value.update) : this.#patch({ error: "invalid_preview" });
    if (value.type === "preview.error" && isStr(value.message, 2000, 0)) return this.#patch({ error: value.message });
    this.#patch({ error: "invalid_preview" });
  }
  sendInput(id: string, event: P.ComputerPreviewInputEvent): boolean {
    if (this.#closed || this.#socket?.readyState !== 1 || !this.#state.sessions.find((s) => s.id === id)?.handoff?.interactive) return false;
    try {
      this.#socket.send(JSON.stringify({ type: "preview.input", id, event }));
      return true;
    } catch { return false; }
  }
  setPageVisible(visible: boolean) {
    this.#pageVis = visible;
    this.#sendVis();
  }
  setSurfaceVisible(visible: boolean) {
    if (this.#surfaceVis === visible) return;
    this.#surfaceVis = visible;
    this.#sendVis();
  }
  setCollapsed(collapsed: boolean) { this.#patchVis({ collapsed }); }
  setExpanded(expanded: boolean) { this.#patchVis({ expanded, ...(expanded ? { collapsed: false } : {}) }); }
  expandTicket(ticketId: string) {
    const matches = this.#state.sessions.filter((s) => s.ticketId === ticketId);
    if (!matches.length) return;
    this.#pick(matches.find((s) => s.id === this.#state.selectedByTicket[ticketId]) ?? matches[0]!, { collapsed: false }, true);
  }
  collapseTicket(ticketId: string) { if (this.#state.activeTicketId === ticketId && !this.#state.collapsed) this.#patchVis({ collapsed: true }); }
  openModal(id?: string) {
    const target = (id ? this.#state.sessions.find((s) => s.id === id) : undefined) ?? this.#state.sessions.find((s) => s.id === this.#state.selectedId) ?? this.#state.sessions[0];
    if (target) this.#pick(target, { expanded: true }, true);
  }
  closeModal() { if (this.#state.expanded) this.#patchVis({ expanded: false }); }
  select(id: string) {
    const target = this.#state.sessions.find((s) => s.id === id);
    if (target) this.#pick(target);
  }
  frameFailed(id: string, imageUrl: string) {
    if (this.#state.displays[id]?.imageUrl !== imageUrl) return;
    this.#revoke(imageUrl);
    this.#patch({ displays: { ...this.#state.displays, [id]: { state: "unavailable", message: "invalid_frame" } } });
  }
  async stopTask(stop: (ticketId: string) => Promise<unknown>, explicitTicketId?: string) {
    const tid = explicitTicketId ?? this.#state.sessions.find((s) => s.id === this.#state.selectedId)?.ticketId;
    const exists = () => Boolean(tid && this.#state.sessions.some((s) => s.ticketId === tid));
    if (!tid || !exists() || this.#state.stops[tid]?.pending || this.#state.stops[tid]?.accepted) return;
    const pending: PreviewStopState = { pending: true };
    this.#patch({ stops: { ...this.#state.stops, [tid]: pending } });
    const settle = (status: PreviewStopState) => { if (!this.#closed && this.#state.stops[tid] === pending && exists()) this.#patch({ stops: { ...this.#state.stops, [tid]: status } }); };
    try {
      await stop(tid);
      settle({ pending: false, accepted: true });
    } catch (error) {
      settle({ pending: false, error: error instanceof Error ? error.message : "stop_failed" });
    }
  }
  retry() {
    this.#patch({ displays: this.#releaseFrames(), connection: "connecting", error: undefined });
    this.#retry = 0;
    this.#connect();
  }
  close() {
    this.#closed = true;
    ++this.#gen;
    clearTimeout(this.#timer);
    this.#detach();
    this.#releaseFrames();
    this.#set(EMPTY_PREVIEW_STATE);
  }
}
