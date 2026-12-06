import {
  isComputerPreviewInputEvent, isComputerPreviewUpdate,
  type ComputerPreviewInputEvent, type ComputerPreviewServerMessage,
  type ComputerPreviewSessionView, type ComputerPreviewUpdate,
} from "@kulo/protocol";
import type { RawData, WebSocket } from "ws";
import { asRecord } from "./core/validation.js";

export interface ComputerPreviewSource {
  listComputerPreviews(topicId: string): Promise<ComputerPreviewSessionView[]>;
  subscribeComputerPreview(id: string, topicId: string, onUpdate: (update: ComputerPreviewUpdate) => void): Promise<() => void>;
  sendComputerPreviewInput?(id: string, topicId: string, event: ComputerPreviewInputEvent): Promise<boolean>;
}

const hasOnlyKeys = (obj: Record<string, unknown>, allowed: readonly string[]) => Object.keys(obj).every((k) => allowed.includes(k));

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

  const stopFrames = () => {
    if (frameTimer) clearInterval(frameTimer);
    frameTimer = undefined;
  };
  const syncFrames = () => {
    if (!closed && visible && sessions.size && frames.size) {
      if (!frameTimer) (frameTimer = setInterval(flushFrames, 100)).unref();
    } else stopFrames();
  };
  const dropSub = (id: string) => {
    const sub = subs.get(id);
    subs.delete(id);
    frames.delete(id);
    sub?.dispose?.();
    syncFrames();
  };
  const clearSubs = () => { for (const id of subs.keys()) dropSub(id); };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(pollTimer);
    stopFrames();
    clearSubs();
    frames.clear();
    retryAfter.clear();
    ws.off("message", onMessage).off("close", cleanup).off("error", cleanup);
  };
  const close = (code: number, reason: string) => {
    cleanup();
    if (ws.readyState === ws.OPEN) ws.close(code, reason);
  };
  const checkAuth = () => !options.isPrincipalActive || options.isPrincipalActive() || (close(4001, "Preview authorization revoked"), false);
  const send = (message: ComputerPreviewServerMessage): boolean => {
    if (closed || ws.readyState !== ws.OPEN || !checkAuth()) return false;
    if (ws.bufferedAmount > 8 * 1024 * 1024) return (close(1013, "Preview consumer too slow"), false);
    try { ws.send(JSON.stringify(message)); return true; }
    catch { return (close(1011, "Preview transport failed"), false); }
  };
  const sendUpdate = (id: string, update: ComputerPreviewUpdate) => send({ type: "preview.update", id, update });

  const flushFrames = () => {
    if (closed || !visible || ws.readyState !== ws.OPEN) return stopFrames();
    for (const [id, update] of frames) {
      if (ws.bufferedAmount > 512 * 1024) break;
      frames.delete(id);
      if (sessions.has(id) && subs.has(id)) sendUpdate(id, update);
    }
    syncFrames();
  };

  const subscribe = (id: string) => {
    const sub: { dispose?: () => void } = {};
    subs.set(id, sub);
    void source.subscribeComputerPreview(id, topicId, (update) => {
      if (closed || !visible || subs.get(id) !== sub || !sessions.has(id)) return;
      if (!isComputerPreviewUpdate(update)) {
        frames.delete(id);
        syncFrames();
        sendUpdate(id, { state: "unavailable", message: "画面格式无效。" });
        return;
      }
      if (update.state === "closed") {
        dropSub(id);
        retryAfter.set(id, Date.now() + 500);
        sendUpdate(id, update);
        return;
      }
      if (update.frame) {
        frames.set(id, update);
        flushFrames();
      } else {
        frames.delete(id);
        syncFrames();
        sendUpdate(id, update);
      }
    }).then(
      (dispose) => (closed || !visible || subs.get(id) !== sub || !sessions.has(id) ? dispose() : (sub.dispose = dispose)),
      () => {
        if (closed || subs.get(id) !== sub) return;
        dropSub(id);
        retryAfter.set(id, Date.now() + 2000);
        sendUpdate(id, { state: "unavailable", message: "暂时无法连接操作画面。" });
      },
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
      const nextSig = JSON.stringify(available);
      if (signature !== nextSig) {
        signature = nextSig;
        send({ type: "preview.sessions", sessions: available });
      }
      lastError = undefined;
      if (visible) {
        for (const id of sessions.keys()) if (!subs.has(id) && (retryAfter.get(id) ?? 0) <= Date.now()) subscribe(id);
      }
    } catch {
      if (!closed) {
        clearSubs();
        sessions.clear();
        stopFrames();
        signature = undefined;
        const message = "暂时无法获取操作画面。";
        if (lastError !== message) send({ type: "preview.error", message });
        lastError = message;
      }
    } finally { polling = false; }
  };

  const invalid = () => close(1008, "Invalid preview command");
  const onMessage = (raw: RawData, binary: boolean) => {
    if (closed) return;
    const bytes = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
    if (binary || bytes.byteLength > 2048) return invalid();
    let msg: Record<string, unknown> | undefined;
    try { msg = asRecord(JSON.parse(bytes.toString("utf8"))); } catch { return invalid(); }
    if (!msg) return invalid();
    if (msg.type === "preview.visibility") {
      if (!hasOnlyKeys(msg, ["type", "visible"]) || typeof msg.visible !== "boolean") return invalid();
      visible = msg.visible;
      if (!visible) { clearSubs(); stopFrames(); } else void poll();
      return;
    }
    if (msg.type === "preview.input") {
      if (!hasOnlyKeys(msg, ["type", "id", "event"]) || typeof msg.id !== "string" || !sessions.has(msg.id) || !isComputerPreviewInputEvent(msg.event)) return;
      if (checkAuth()) void source.sendComputerPreviewInput?.(msg.id, topicId, msg.event).catch(() => {});
      return;
    }
    invalid();
  };

  const pollTimer = setInterval(() => void poll(), options.pollMs ?? 500);
  pollTimer.unref();
  ws.on("message", onMessage).once("close", cleanup).once("error", cleanup);
  void poll();
  return cleanup;
}
