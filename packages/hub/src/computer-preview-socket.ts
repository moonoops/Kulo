import {
  isComputerPreviewClientMessage, isComputerPreviewPayloadWithinLimit, isComputerPreviewUpdate,
  type ComputerPreviewInputEvent, type ComputerPreviewQuality, type ComputerPreviewServerMessage,
  type ComputerPreviewSessionView, type ComputerPreviewUpdate,
} from "@kulo/protocol";
import type { RawData, WebSocket } from "ws";

export interface ComputerPreviewSource {
  listComputerPreviews(topicId: string, opts?: { isMobile?: boolean }): Promise<ComputerPreviewSessionView[]>;
  subscribeComputerPreview(
    id: string,
    topicId: string,
    onUpdate: (u: ComputerPreviewUpdate) => void,
    opts?: { quality?: ComputerPreviewQuality; isMobile?: boolean },
  ): Promise<() => void>;
  setComputerPreviewQuality?(id: string, topicId: string, quality: ComputerPreviewQuality): boolean | void;
  sendComputerPreviewInput?(
    id: string,
    topicId: string,
    event: ComputerPreviewInputEvent,
    opts?: { isMobile?: boolean; principalId?: string },
  ): Promise<boolean>;
}

export interface AttachComputerPreviewSocketOptions {
  pollMs?: number;
  isPrincipalActive?: () => boolean;
  /** Server-enforced input permission (false for mobile/watch principals — I3). */
  canSendInput?: boolean;
  isMobile?: boolean;
  principalId?: string;
}

const INTERACTIVE_FRAME_INTERVAL_MS = 66;
const MINI_FRAME_INTERVAL_MS = 200;

/** A separate transport keeps image backpressure out of the conversation socket. */
export function attachComputerPreviewSocket(
  ws: WebSocket,
  source: ComputerPreviewSource,
  topicId: string,
  options: AttachComputerPreviewSocketOptions = {},
): () => void {
  const isMobile = Boolean(options.isMobile ?? (options.canSendInput === false));
  const canSendInput = options.canSendInput !== false && !isMobile;
  const subs = new Map<string, { dispose?: () => void; quality: ComputerPreviewQuality }>();
  const requestedQuality = new Map<string, ComputerPreviewQuality>();
  const frames = new Map<string, ComputerPreviewUpdate>();
  const lastFrameSentAt = new Map<string, number>();
  const retryAfter = new Map<string, number>();
  let sessions = new Map<string, ComputerPreviewSessionView>();
  let frameTimer: ReturnType<typeof setInterval> | undefined;
  let frameIntervalMs = MINI_FRAME_INTERVAL_MS;
  let defaultQuality: ComputerPreviewQuality = "mini";
  let signature: string | undefined;
  let lastError: string | undefined;
  let visible = true;
  let closed = false;
  let polling = false;

  const targetIntervalMs = () => {
    for (const sub of subs.values()) {
      if (sub.quality === "interactive") return INTERACTIVE_FRAME_INTERVAL_MS;
    }
    return MINI_FRAME_INTERVAL_MS;
  };
  const syncFrames = () => {
    const need = !closed && visible && sessions.size > 0 && frames.size > 0;
    const desired = targetIntervalMs();
    if (need && (!frameTimer || frameIntervalMs !== desired)) {
      if (frameTimer) clearInterval(frameTimer);
      frameIntervalMs = desired;
      (frameTimer = setInterval(flushFrames, frameIntervalMs)).unref();
    } else if (!need && frameTimer) {
      clearInterval(frameTimer);
      frameTimer = undefined;
    }
  };
  const dropSub = (id: string) => {
    const sub = subs.get(id);
    subs.delete(id);
    frames.delete(id);
    lastFrameSentAt.delete(id);
    sub?.dispose?.();
    syncFrames();
  };
  const dropAll = () => [...subs.keys()].forEach(dropSub);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(pollTimer);
    dropAll();
    frames.clear();
    lastFrameSentAt.clear();
    retryAfter.clear();
    requestedQuality.clear();
    syncFrames();
    ws.off("message", onMessage).off("close", cleanup).off("error", cleanup);
  };
  const close = (code: number, reason: string) => {
    cleanup();
    if (ws.readyState === ws.OPEN) ws.close(code, reason);
  };
  const checkAuth = () =>
    !options.isPrincipalActive || options.isPrincipalActive() || (close(4001, "Preview authorization revoked"), false);
  const send = (msg: ComputerPreviewServerMessage): boolean => {
    if (closed || ws.readyState !== ws.OPEN || !checkAuth()) return false;
    if (ws.bufferedAmount > 8 * 1024 * 1024) return (close(1013, "Preview consumer too slow"), false);
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch { return (close(1011, "Preview transport failed"), false); }
  };
  const emit = (id: string, update: ComputerPreviewUpdate, dropFrame = false) => {
    if (dropFrame && frames.delete(id)) syncFrames();
    send({ type: "preview.update", id, update });
  };
  const flushFrames = () => {
    if (closed || !visible || ws.readyState !== ws.OPEN) return syncFrames();
    const now = Date.now();
    for (const [id, update] of frames) {
      if (ws.bufferedAmount > 512 * 1024) break;
      frames.delete(id);
      if (sessions.has(id) && subs.has(id)) {
        lastFrameSentAt.set(id, now);
        emit(id, update);
      }
    }
    syncFrames();
  };
  const applyQuality = (id: string, quality: ComputerPreviewQuality) => {
    const eff: ComputerPreviewQuality = isMobile ? "mini" : quality;
    requestedQuality.set(id, eff);
    const sub = subs.get(id);
    if (sub && sub.quality !== eff) {
      sub.quality = eff;
      source.setComputerPreviewQuality?.(id, topicId, eff);
      syncFrames();
    }
  };
  const subscribe = (id: string) => {
    const quality: ComputerPreviewQuality = isMobile ? "mini" : (requestedQuality.get(id) ?? defaultQuality);
    const sub: { dispose?: () => void; quality: ComputerPreviewQuality } = { quality };
    subs.set(id, sub);
    const live = () => !closed && visible && subs.get(id) === sub && sessions.has(id);
    const retry = (ms: number, update: ComputerPreviewUpdate) => {
      dropSub(id);
      retryAfter.set(id, Date.now() + ms);
      emit(id, update);
    };
    void source.subscribeComputerPreview(
      id,
      topicId,
      (u) => {
        if (!live()) return;
        if (!isComputerPreviewUpdate(u)) return emit(id, { state: "unavailable", message: "画面格式无效。" }, true);
        if (u.state === "closed") return retry(500, u);
        if (!u.frame) return emit(id, u, true);
        const now = Date.now();
        const interval = sub.quality === "interactive" ? INTERACTIVE_FRAME_INTERVAL_MS : MINI_FRAME_INTERVAL_MS;
        if (now - (lastFrameSentAt.get(id) ?? 0) >= interval && ws.bufferedAmount <= 512 * 1024) {
          frames.delete(id);
          lastFrameSentAt.set(id, now);
          emit(id, u);
        } else {
          frames.set(id, u);
          syncFrames();
        }
      },
      { quality, isMobile },
    ).then(
      (dispose) => (live() ? (sub.dispose = dispose) : dispose()),
      () => (!closed && subs.get(id) === sub ? retry(2000, { state: "unavailable", message: "暂时无法连接操作画面。" }) : undefined),
    );
    syncFrames();
  };
  const poll = async () => {
    if (closed || polling || !checkAuth()) return;
    polling = true;
    try {
      const available = (await source.listComputerPreviews(topicId, { isMobile })).slice(0, 16);
      if (closed) return;
      const next = new Map(available.map((s) => [s.id, s]));
      for (const id of subs.keys()) if (!next.has(id)) dropSub(id);
      for (const id of retryAfter.keys()) if (!next.has(id)) retryAfter.delete(id);
      for (const id of requestedQuality.keys()) if (!next.has(id)) requestedQuality.delete(id);
      sessions = next;
      syncFrames();
      const sig = JSON.stringify(available);
      if (signature !== sig) send({ type: "preview.sessions", sessions: available });
      signature = sig;
      lastError = undefined;
      const now = Date.now();
      if (visible) for (const id of sessions.keys()) if (!subs.has(id) && (retryAfter.get(id) ?? 0) <= now) subscribe(id);
    } catch {
      if (closed) return;
      dropAll();
      sessions.clear();
      syncFrames();
      signature = undefined;
      const message = "暂时无法获取操作画面。";
      if (lastError !== message) send({ type: "preview.error", message });
      lastError = message;
    } finally { polling = false; }
  };
  const onMessage = (raw: RawData, binary: boolean) => {
    if (closed) return;
    const bytes = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
    if (binary || !isComputerPreviewPayloadWithinLimit(bytes.byteLength)) {
      return close(1008, "Invalid preview command");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch { return close(1008, "Invalid preview command"); }
    if (!isComputerPreviewClientMessage(parsed)) return close(1008, "Invalid preview command");
    if (parsed.type === "preview.visibility") {
      visible = parsed.visible;
      if (parsed.quality) {
        defaultQuality = isMobile ? "mini" : parsed.quality;
        for (const id of subs.keys()) applyQuality(id, defaultQuality);
      }
      if (visible) return void poll();
      dropAll();
      return syncFrames();
    }
    if (parsed.type === "preview.subscribe") {
      const q = parsed.quality ?? defaultQuality;
      if (parsed.id) {
        applyQuality(parsed.id, q);
        if (visible && sessions.has(parsed.id) && !subs.has(parsed.id)) subscribe(parsed.id);
      } else {
        defaultQuality = isMobile ? "mini" : q;
        for (const id of sessions.keys()) {
          applyQuality(id, defaultQuality);
          if (visible && !subs.has(id)) subscribe(id);
        }
      }
      return;
    }
    if (parsed.type === "preview.quality") {
      if (parsed.id) applyQuality(parsed.id, parsed.quality);
      else {
        defaultQuality = isMobile ? "mini" : parsed.quality;
        for (const id of subs.keys()) applyQuality(id, defaultQuality);
      }
      return;
    }
    if (parsed.type === "preview.input") {
      if (!canSendInput) {
        send({ type: "preview.error", message: "当前设备仅支持只读预览。" });
        return;
      }
      const sess = sessions.get(parsed.id);
      if (sess?.interactive && checkAuth()) {
        void source.sendComputerPreviewInput?.(parsed.id, topicId, parsed.event, {
          isMobile,
          principalId: options.principalId,
        }).catch(() => {});
      }
      return;
    }
  };
  const pollTimer = setInterval(() => void poll(), options.pollMs ?? 500);
  pollTimer.unref();
  ws.on("message", onMessage).once("close", cleanup).once("error", cleanup);
  void poll();
  return cleanup;
}
