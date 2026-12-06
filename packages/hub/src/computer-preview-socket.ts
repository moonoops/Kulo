import {
  isComputerPreviewInputEvent, isComputerPreviewUpdate,
  type ComputerPreviewInputEvent, type ComputerPreviewServerMessage,
  type ComputerPreviewSessionView, type ComputerPreviewUpdate,
} from "@kulo/protocol";
import type { RawData, WebSocket } from "ws";
import { asRecord } from "./core/validation.js";

export interface ComputerPreviewSource {
  listComputerPreviews(topicId: string): Promise<ComputerPreviewSessionView[]>;
  subscribeComputerPreview(id: string, topicId: string, onUpdate: (u: ComputerPreviewUpdate) => void): Promise<() => void>;
  sendComputerPreviewInput?(id: string, topicId: string, event: ComputerPreviewInputEvent): Promise<boolean>;
}

const hasKeys = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).every((k) => keys.includes(k));

/** A separate transport keeps image backpressure out of the conversation socket. */
export function attachComputerPreviewSocket(
  ws: WebSocket, source: ComputerPreviewSource, topicId: string,
  options: { pollMs?: number; isPrincipalActive?: () => boolean } = {},
): () => void {
  const subs = new Map<string, { dispose?: () => void }>();
  const frames = new Map<string, ComputerPreviewUpdate>();
  const retryAfter = new Map<string, number>();
  let sessions = new Map<string, ComputerPreviewSessionView>();
  let frameTimer: ReturnType<typeof setInterval> | undefined;
  let signature: string | undefined;
  let lastError: string | undefined;
  let visible = true;
  let closed = false;
  let polling = false;

  const syncFrames = () => {
    const need = !closed && visible && sessions.size > 0 && frames.size > 0;
    if (need && !frameTimer) (frameTimer = setInterval(flushFrames, 100)).unref();
    else if (!need && frameTimer) frameTimer = (clearInterval(frameTimer), undefined);
  };
  const dropSub = (id: string) => {
    const sub = subs.get(id);
    subs.delete(id);
    frames.delete(id);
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
    retryAfter.clear();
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
    for (const [id, update] of frames) {
      if (ws.bufferedAmount > 512 * 1024) break;
      frames.delete(id);
      if (sessions.has(id) && subs.has(id)) emit(id, update);
    }
    syncFrames();
  };
  const subscribe = (id: string) => {
    const sub: { dispose?: () => void } = {};
    subs.set(id, sub);
    const live = () => !closed && visible && subs.get(id) === sub && sessions.has(id);
    const retry = (ms: number, update: ComputerPreviewUpdate) => {
      dropSub(id);
      retryAfter.set(id, Date.now() + ms);
      emit(id, update);
    };
    void source.subscribeComputerPreview(id, topicId, (u) => {
      if (!live()) return;
      if (!isComputerPreviewUpdate(u)) return emit(id, { state: "unavailable", message: "画面格式无效。" }, true);
      if (u.state === "closed") return retry(500, u);
      if (!u.frame) return emit(id, u, true);
      frames.set(id, u);
      flushFrames();
    }).then(
      (dispose) => (live() ? (sub.dispose = dispose) : dispose()),
      () => (!closed && subs.get(id) === sub ? retry(2000, { state: "unavailable", message: "暂时无法连接操作画面。" }) : undefined),
    );
  };
  const poll = async () => {
    if (closed || polling || !checkAuth()) return;
    polling = true;
    try {
      const available = (await source.listComputerPreviews(topicId)).slice(0, 16);
      if (closed) return;
      const next = new Map(available.map((s) => [s.id, s]));
      for (const id of subs.keys()) if (!next.has(id)) dropSub(id);
      for (const id of retryAfter.keys()) if (!next.has(id)) retryAfter.delete(id);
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
    if (binary || bytes.byteLength > 2048) return close(1008, "Invalid preview command");
    let msg: Record<string, unknown> | undefined;
    try {
      msg = asRecord(JSON.parse(bytes.toString("utf8")));
    } catch { return close(1008, "Invalid preview command"); }
    if (msg?.type === "preview.visibility" && hasKeys(msg, ["type", "visible"]) && typeof msg.visible === "boolean") {
      visible = msg.visible;
      if (visible) return void poll();
      dropAll();
      return syncFrames();
    }
    if (msg?.type === "preview.input") {
      if (hasKeys(msg, ["type", "id", "event"]) && typeof msg.id === "string" && sessions.has(msg.id) && isComputerPreviewInputEvent(msg.event) && checkAuth()) {
        void source.sendComputerPreviewInput?.(msg.id, topicId, msg.event).catch(() => {});
      }
      return;
    }
    close(1008, "Invalid preview command");
  };
  const pollTimer = setInterval(() => void poll(), options.pollMs ?? 500);
  pollTimer.unref();
  ws.on("message", onMessage).once("close", cleanup).once("error", cleanup);
  void poll();
  return cleanup;
}
