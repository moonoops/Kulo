import { useEffect, useRef, useState, type ComponentPropsWithoutRef, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { Alert, Button, Input, Modal, Spinner, TextField } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { ModalFooterComposer, getFrozenTargetUnavailableReason, type ModalFooterComposerTarget } from "../chat/modal-footer-composer";
import { FEEDBACK_CLS, PreviewPermissionButton, PreviewStopFeedback, PreviewViewport, previewErrorText, type PreviewHostProps } from "./computer-preview-card";
import type { PreviewDisplay } from "./preview-client";

export {
  OrphanComputerPreviewCard, TaskCardComputerPreview, TaskCardPreviewControls,
  isTicketPreviewExpanded, resolveCardPreviewSession, type ComputerPreviewActions, type ComputerPreviewBinding,
} from "./computer-preview-card";

type MouseButton = "left" | "middle" | "right";
type Point = { x: number; y: number };
const TOUCH_EV = { down: "touchStart", up: "touchEnd", move: "touchMove" } as const;
const MOUSE_EV = { down: "mousePressed", up: "mouseReleased", move: "mouseMoved" } as const;

export function mapImagePointerToDeviceCoords(img: HTMLImageElement, clientX: number, clientY: number, deviceWidth?: number, deviceHeight?: number): Point | null {
  const rect = img.getBoundingClientRect();
  const targetW = deviceWidth && deviceWidth > 0 ? deviceWidth : img.naturalWidth;
  const targetH = deviceHeight && deviceHeight > 0 ? deviceHeight : img.naturalHeight;
  if (rect.width <= 0 || rect.height <= 0 || targetW <= 0 || targetH <= 0) return null;
  const aspect = targetW / targetH;
  const wide = aspect > rect.width / rect.height;
  const renderW = wide ? rect.width : rect.height * aspect;
  const renderH = wide ? rect.width / aspect : rect.height;
  const relX = (clientX - rect.left - (rect.width - renderW) / 2) / renderW;
  const relY = (clientY - rect.top - (rect.height - renderH) / 2) / renderH;
  return relX < 0 || relX > 1 || relY < 0 || relY > 1 ? null : { x: Math.round(relX * targetW), y: Math.round(relY * targetH) };
}

export const keyEventModifiers = (e: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }) =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
export const mouseButtonName = (button: number): MouseButton => (button === 1 ? "middle" : button === 2 ? "right" : "left");

export function buildComputerPreviewTarget(
  selected: P.ComputerPreviewSessionView,
  { topics, tickets, fallbackTopicId = "root", fallbackConversationId }: {
    topics?: readonly P.TopicSummary[]; tickets?: readonly P.TicketCardView[]; fallbackTopicId?: string; fallbackConversationId?: number;
  } = {},
): ModalFooterComposerTarget {
  const isChat = selected.ticketId.startsWith("chat:");
  const convOf = (id: string) => topics?.find((x) => x.id === id)?.conversationId ?? (id === fallbackTopicId ? fallbackConversationId : undefined);
  let topicId = fallbackTopicId;
  let conversationId: number | undefined;
  if (isChat) {
    const seg = selected.ticketId.slice(5).split(":")[0]?.trim();
    const byId = seg ? topics?.find((x) => x.id === seg) : undefined;
    if (byId) {
      topicId = byId.id;
      conversationId = byId.conversationId;
    } else if (seg && /^\d+$/.test(seg)) {
      conversationId = Number(seg);
      topicId = topics?.find((x) => x.conversationId === conversationId)?.id ?? fallbackTopicId;
    } else {
      topicId = seg || fallbackTopicId;
      conversationId = convOf(topicId);
    }
  } else {
    topicId = tickets?.find((x) => x.id === selected.ticketId)?.originTopicId ?? fallbackTopicId;
    conversationId = convOf(topicId);
  }
  return { targetKind: isChat ? "chat_preview" : "ticket_preview", topicId, ...(conversationId !== undefined ? { conversationId } : {}), ticketId: selected.ticketId, previewSessionId: selected.id };
}

export class RemoteInputTracker {
  #keys = new Map<string, { key: string; code: string; windowsVirtualKeyCode: number }>();
  #mouse = new Map<MouseButton, Point>();
  #touches = new Map<number, Point>();
  recordKeyDown(key: string, code: string, windowsVirtualKeyCode: number) { if (code || key) this.#keys.set(code || key, { key, code, windowsVirtualKeyCode }); }
  recordKeyUp(key: string, code: string) { if (code || key) this.#keys.delete(code || key); }
  recordMouseDown(button: MouseButton, x: number, y: number) { this.#mouse.set(button, { x, y }); }
  recordMouseMove(x: number, y: number) { for (const b of this.#mouse.keys()) this.#mouse.set(b, { x, y }); }
  recordMouseUp(button: MouseButton) { this.#mouse.delete(button); }
  recordTouchStart(id: number, x: number, y: number) { this.#touches.set(id, { x, y }); }
  recordTouchMove(id: number, x: number, y: number) { if (this.#touches.has(id)) this.#touches.set(id, { x, y }); }
  recordTouchEnd(id: number) { this.#touches.delete(id); }
  hasHeldInputs() { return this.#keys.size > 0 || this.#mouse.size > 0 || this.#touches.size > 0; }
  flush(send: (event: P.ComputerPreviewInputEvent) => boolean): number {
    let n = 0;
    for (const [id, p] of this.#touches) {
      send({ type: "input_touch", eventType: "touchEnd", touchPoints: [{ ...p, id }] });
      n++;
    }
    for (const [button, p] of this.#mouse) {
      send({ type: "input_mouse", eventType: "mouseReleased", ...p, button, clickCount: 1, modifiers: 0 });
      n++;
    }
    for (const k of this.#keys.values()) {
      send({ type: "input_keyboard", eventType: "keyUp", ...k, modifiers: 0 });
      n++;
    }
    this.clear();
    return n;
  }
  clear() {
    this.#keys.clear();
    this.#mouse.clear();
    this.#touches.clear();
  }
}

export function ComputerHandoffBar({ handoff, deviceName, onSendInput }: { handoff: P.ComputerPreviewHandoffView; deviceName: string; onSendInput?: (e: P.ComputerPreviewInputEvent) => boolean }) {
  const { t } = useI18n();
  const [secretText, setSecretText] = useState("");
  const sendMasked = () => {
    if (!secretText || !onSendInput) return;
    onSendInput({ type: "input_text", text: secretText });
    setSecretText("");
  };
  return (
    <div className="flex flex-col gap-2">
      <Alert status="warning" className="rounded-xl p-3">
        <Alert.Indicator />
        <Alert.Content className="text-sm">{handoff.interactive ? handoff.reason : t(`请在「${deviceName}」桌面完成：${handoff.reason}`, `Complete on ${deviceName}: ${handoff.reason}`)}</Alert.Content>
      </Alert>
      {handoff.interactive && onSendInput && (
        <div className="flex items-center gap-2">
          <TextField variant="secondary" className="kulo-context-field flex-1 min-w-0" aria-label={t("发送验证码或密码到页面当前输入框", "Send verification code or password to focused field")} value={secretText} onChange={setSecretText}>
            <Input
              type="password" autoComplete="off" placeholder={t("粘贴验证码或密码并发送至页面聚焦输入框…", "Paste code or password to send to focused field…")}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  sendMasked();
                }
              }}
            />
          </TextField>
          <Button type="button" size="sm" variant="secondary" isDisabled={!secretText} onPress={sendMasked}>{t("发送输入", "Send input")}</Button>
        </div>
      )}
    </div>
  );
}

export function formatModalSessionLabels(sessions: readonly P.ComputerPreviewSessionView[], t: (zh: string, en: string) => string): Map<string, string> {
  const baseOf = (s: P.ComputerPreviewSessionView) => s.app ?? (s.tool === "browser" ? t("浏览器", "Browser") : s.title);
  const counts = new Map<string, number>();
  for (const s of sessions) counts.set(baseOf(s), (counts.get(baseOf(s)) ?? 0) + 1);
  return new Map(sessions.map((s) => [s.id, (counts.get(baseOf(s)) ?? 0) > 1 ? `${baseOf(s)} · ${s.deviceName}` : baseOf(s)]));
}

const previewStatusLabel = (t: (zh: string, en: string) => string, s: P.ComputerPreviewSessionView, d: PreviewDisplay | undefined, reconnecting: boolean) =>
  reconnecting ? t("重连中", "Reconnecting") : d?.state === "closed" ? t("操作已结束", "Operation ended") : d?.state === "unavailable" ? t("预览不可用", "Preview unavailable") : s.tool === "browser" ? t("实时画面", "Live view") : t("操作截图", "Action snapshot");

function useInteractiveStageProps(opts: {
  sessionId: string; display?: PreviewDisplay; interactive: boolean; keyboardSuspended: boolean;
  onSendInput?: (e: P.ComputerPreviewInputEvent) => boolean;
  stageRef: RefObject<HTMLDivElement | null>; imgRef: RefObject<HTMLImageElement | null>; flushRef: MutableRefObject<(() => void) | null>;
}): ComponentPropsWithoutRef<"div"> {
  const { t } = useI18n();
  const { sessionId, display, interactive, keyboardSuspended, onSendInput, stageRef, imgRef, flushRef } = opts;
  const lastMoveRef = useRef(0);
  const trackerRef = useRef<RemoteInputTracker | null>(null);
  if (!trackerRef.current) trackerRef.current = new RemoteInputTracker();
  const suspendedRef = useRef(keyboardSuspended);
  suspendedRef.current = keyboardSuspended;
  const sendRef = useRef(onSendInput);
  sendRef.current = onSendInput;

  const flush = () => {
    if (sendRef.current) trackerRef.current?.flush(sendRef.current);
    else trackerRef.current?.clear();
  };
  flushRef.current = flush;
  useEffect(() => {
    flushRef.current = flush;
    return () => {
      if (flushRef.current === flush) flushRef.current = null;
      flush();
    };
  }, [sessionId, interactive]);

  const mapCoords = (x: number, y: number) => (imgRef.current ? mapImagePointerToDeviceCoords(imgRef.current, x, y, display?.deviceWidth, display?.deviceHeight) : null);

  const forwardPointer = (kind: "down" | "up" | "move", e: ReactPointerEvent<HTMLDivElement>) => {
    if (kind === "move") {
      const now = performance.now();
      if (now - lastMoveRef.current < 32) return;
      lastMoveRef.current = now;
    }
    const coords = mapCoords(e.clientX, e.clientY);
    if (!coords) return;
    if (kind === "down") stageRef.current?.focus({ preventScroll: true });
    const tr = trackerRef.current!;
    if (e.pointerType === "touch") {
      if (kind === "down") tr.recordTouchStart(e.pointerId, coords.x, coords.y);
      else if (kind === "up") tr.recordTouchEnd(e.pointerId);
      else tr.recordTouchMove(e.pointerId, coords.x, coords.y);
      onSendInput!({ type: "input_touch", eventType: TOUCH_EV[kind], touchPoints: [{ ...coords, id: e.pointerId }] });
      return;
    }
    const button = kind === "move" ? "none" : mouseButtonName(e.button);
    if (kind === "down") tr.recordMouseDown(button as MouseButton, coords.x, coords.y);
    else if (kind === "up") tr.recordMouseUp(button as MouseButton);
    else tr.recordMouseMove(coords.x, coords.y);
    const clicks = kind === "down" ? { clickCount: Math.max(1, Math.min(3, e.detail || 1)) } : kind === "up" ? { clickCount: 1 } : {};
    onSendInput!({ type: "input_mouse", eventType: MOUSE_EV[kind], ...coords, button, ...clicks, modifiers: keyEventModifiers(e) });
  };

  const forwardKey = (eventType: "keyDown" | "keyUp", e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (suspendedRef.current || e.key === "Escape" || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (eventType === "keyDown") trackerRef.current?.recordKeyDown(e.key, e.code, e.keyCode);
    else trackerRef.current?.recordKeyUp(e.key, e.code);
    const text = eventType === "keyDown" && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : undefined;
    onSendInput!({ type: "input_keyboard", eventType, key: e.key, code: e.code, ...(text ? { text } : {}), windowsVirtualKeyCode: e.keyCode, modifiers: keyEventModifiers(e) });
  };

  const canKey = interactive && !keyboardSuspended;
  return {
    tabIndex: interactive ? 0 : undefined, role: interactive ? "application" : undefined,
    "aria-label": interactive ? t("可交互浏览器画面，点击后可直接输入", "Interactive browser viewport") : undefined,
    "data-interactive": interactive || undefined, "data-keyboard-suspended": keyboardSuspended || undefined,
    onBlur: interactive ? flush : undefined, onContextMenu: interactive ? (e) => e.preventDefault() : undefined,
    onPointerDown: interactive ? (e) => forwardPointer("down", e) : undefined,
    onPointerUp: interactive ? (e) => forwardPointer("up", e) : undefined,
    onPointerMove: interactive ? (e) => forwardPointer("move", e) : undefined,
    onWheel: interactive ? (e) => {
      const coords = mapCoords(e.clientX, e.clientY);
      if (coords) onSendInput!({ type: "input_mouse", eventType: "mouseWheel", ...coords, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY), modifiers: keyEventModifiers(e) });
    } : undefined,
    onKeyDown: canKey ? (e) => forwardKey("keyDown", e) : undefined,
    onKeyUp: canKey ? (e) => forwardKey("keyUp", e) : undefined,
  } as ComponentPropsWithoutRef<"div">;
}

export function ComputerPreviewModal(p: PreviewHostProps & {
  activeTopicId?: string; activeConversationId?: number; topics?: readonly P.TopicSummary[]; tickets?: readonly P.TicketCardView[];
  onSendToTopic?: (target: ModalFooterComposerTarget, text: string) => Promise<void> | void;
  onSteerTicket?: (target: ModalFooterComposerTarget, text: string) => Promise<void> | void;
  onResolveHandoff?: (ticketId: string, action: "done" | "cancel", note?: string) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffError, setHandoffError] = useState<string>();
  const [composerExpanded, setComposerExpanded] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const flushRef = useRef<(() => void) | null>(null);
  const frozenRef = useRef<{ sessionId: string; target: ModalFooterComposerTarget } | null>(null);
  const selected = p.state.sessions.find((s) => s.id === p.state.selectedId) ?? p.state.sessions[0];
  const open = Boolean(p.state.expanded && selected);

  if (!open || !selected) frozenRef.current = null;
  else if (frozenRef.current?.sessionId !== selected.id) {
    frozenRef.current = { sessionId: selected.id, target: buildComputerPreviewTarget(selected, { topics: p.topics, tickets: p.tickets, fallbackTopicId: p.activeTopicId, fallbackConversationId: p.activeConversationId }) };
  }
  const frozenTarget = frozenRef.current?.target ?? null;
  useEffect(() => { if (!open) setComposerExpanded(false); }, [open]);

  const display = selected ? p.state.displays[selected.id] : undefined;
  const stop = selected ? p.state.stops[selected.ticketId] : undefined;
  const reconnecting = p.state.connection !== "connected";
  const stopped = Boolean(stop?.pending || stop?.accepted);
  const previewErr = previewErrorText(t, p.state.error);
  const handoff = selected?.handoff;
  const sendInput = selected && handoff?.interactive && p.client.sendInput ? (e: P.ComputerPreviewInputEvent) => p.client.sendInput!(selected.id, e) : undefined;
  const stageProps = useInteractiveStageProps({ sessionId: selected?.id ?? "", display, interactive: Boolean(sendInput && display?.imageUrl && !reconnecting), keyboardSuspended: composerExpanded, onSendInput: sendInput, stageRef, imgRef, flushRef });

  const closePreview = () => {
    setComposerExpanded(false);
    p.client.closeModal();
  };
  const selectSession = (id: string) => {
    flushRef.current?.();
    setComposerExpanded(false);
    p.client.select(id);
  };
  const settleHandoff = async (action: "done" | "cancel", opts: { note?: string; ticketId?: string; rethrow?: boolean } = {}) => {
    const tid = opts.ticketId ?? frozenTarget?.ticketId ?? selected?.ticketId;
    if (!tid || handoffBusy) return;
    setHandoffBusy(true);
    setHandoffError(undefined);
    try {
      await (p.onResolveHandoff ?? ((id, act, txt) => kuloRest.resolveComputerHandoff(id, act, txt)))(tid, action, opts.note?.trim() || undefined);
      if (action === "cancel") closePreview();
    } catch (err) {
      setHandoffError(err instanceof Error ? err.message : t("操作失败，请重试", "Action failed, try again"));
      if (opts.rethrow) throw err;
    } finally {
      setHandoffBusy(false);
    }
  };

  const status = selected ? (handoff ? t("等待接管", "Awaiting handoff") : previewStatusLabel(t, selected, display, reconnecting)) : "";
  const subtitle = selected ? [selected.deviceName, selected.app, status].filter(Boolean).join(" · ") : "";
  const showReconnect = Boolean(selected && (previewErr || reconnecting || display?.state === "unavailable"));
  const showPermission = Boolean(selected?.tool === "desktop" && display?.state !== "closed" && (display?.state === "unavailable" || !display?.imageUrl));
  const unavailableReason = frozenTarget ? getFrozenTargetUnavailableReason(frozenTarget, { connected: p.connected, topics: p.topics, tickets: p.tickets, previewClosed: display?.state === "closed" }) : undefined;
  const sessionLabels = p.state.sessions.length > 1 ? formatModalSessionLabels(p.state.sessions, t) : null;
  const isChat = Boolean(selected?.ticketId.startsWith("chat:"));

  return (
    <Modal.Backdrop isOpen={open} isKeyboardDismissDisabled={composerExpanded} onOpenChange={(next) => { if (!next) closePreview(); }}>
      <Modal.Container size="cover" placement="center" className="min-w-0 w-full">
        <Modal.Dialog className="kulo-computer-preview-modal-dialog min-w-0 w-full h-full overflow-hidden" aria-label={selected ? t(`设备操作预览：${selected.title}`, `Device operation preview: ${selected.title}`) : t("设备操作预览", "Device operation preview")}>
          <Modal.CloseTrigger aria-label={t("关闭放大预览", "Close enlarged preview")} />
          {selected && (
            <>
              <Modal.Header className="flex min-w-0 flex-col gap-1 pe-12">
                <Modal.Heading className="truncate">{selected.title}</Modal.Heading>
                <span className="text-xs text-muted">{subtitle}</span>
              </Modal.Header>
              <Modal.Body className="m-0 flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-0">
                {sessionLabels && (
                  <div className="kulo-computer-preview-sessions scrollbar flex gap-2 overflow-x-auto pb-1" aria-label={t("操作会话", "Operation sessions")}>
                    {p.state.sessions.map((item) => (
                      <Button key={item.id} type="button" size="sm" variant={item.id === selected.id ? "secondary" : "ghost"} className="shrink-0" aria-pressed={item.id === selected.id} aria-label={t(`查看操作：${item.app ?? item.title} · ${item.deviceName}`, `View operation: ${item.app ?? item.title} · ${item.deviceName}`)} onPress={() => selectSession(item.id)}>
                        {sessionLabels.get(item.id)}
                      </Button>
                    ))}
                  </div>
                )}
                {handoff && <ComputerHandoffBar handoff={handoff} deviceName={selected.deviceName} onSendInput={sendInput} />}
                <PreviewViewport selected={selected} display={display} reconnecting={reconnecting} client={p.client} className="kulo-computer-preview-modal-stage flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden rounded-2xl border border-border bg-background" stageRef={stageRef} imgRef={imgRef} stageProps={stageProps} />
                {[handoffError, previewErr].filter(Boolean).map((msg, i) => <div key={i} className={FEEDBACK_CLS} role="alert"><span className="text-xs text-danger">{msg}</span></div>)}
                <PreviewStopFeedback error={stop?.error} connected={p.connected} onRetry={() => void p.client.stopTask(p.onStop, selected.ticketId)} />
              </Modal.Body>
              <Modal.Footer className="m-0 flex flex-wrap items-end justify-between gap-2">
                {frozenTarget && (p.onSendToTopic || p.onSteerTicket || handoff || p.onResolveHandoff) && (
                  <ModalFooterComposer
                    key={frozenTarget.previewSessionId ?? frozenTarget.ticketId ?? frozenTarget.topicId}
                    target={frozenTarget} interactiveHandoff={Boolean(handoff?.interactive)} connected={p.connected}
                    unavailableReason={unavailableReason} onBeforeExpand={() => flushRef.current?.()} onExpandChange={setComposerExpanded}
                    onCollapseFocusReturn={sendInput ? () => stageRef.current?.focus({ preventScroll: true }) : undefined}
                    onSendToTopic={p.onSendToTopic} onSteerTicket={p.onSteerTicket}
                    onResolveHandoff={async (target, text) => { await settleHandoff("done", { note: text, ticketId: target.ticketId, rethrow: true }); }}
                  />
                )}
                <div className="kulo-computer-preview-modal-actions ms-auto flex flex-wrap items-center justify-end gap-2">
                  {handoff && (
                    <>
                      <Button type="button" size="sm" variant="primary" isDisabled={!p.connected || handoffBusy || stopped} isPending={handoffBusy} onPress={() => void settleHandoff("done")}>{t("已完成，请继续", "Done, continue")}</Button>
                      <Button type="button" size="sm" variant="secondary" isDisabled={!p.connected || handoffBusy || stopped} onPress={() => void settleHandoff("cancel")}>{t("跳过并停止", "Skip & stop")}</Button>
                    </>
                  )}
                  {showPermission && <PreviewPermissionButton session={selected} display={display} />}
                  {showReconnect && <Button type="button" size="sm" variant="ghost" onPress={() => p.client.retry()}>{t("重新连接", "Reconnect")}</Button>}
                  {(!isChat || !handoff) && (
                    <Button type="button" size="sm" variant="danger-soft" isDisabled={!p.connected || handoffBusy || (!isChat && stopped)} isPending={isChat ? handoffBusy : Boolean(stop?.pending)} aria-label={isChat ? t(`结束会话：${selected.title}`, `End session: ${selected.title}`) : t(`停止任务：${selected.title}`, `Stop task: ${selected.title}`)} onPress={() => void (isChat ? settleHandoff("cancel") : p.client.stopTask(p.onStop, selected.ticketId))}>
                      {(isChat ? handoffBusy : stop?.pending) ? <Spinner size="sm" color="current" /> : <KuloIcon name="stop" size={14} />}
                      {isChat ? t("结束会话", "End session") : stopped ? t("停止中", "Stopping") : t("停止任务", "Stop task")}
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="secondary" onPress={closePreview}>{t("关闭", "Close")}</Button>
                </div>
              </Modal.Footer>
            </>
          )}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
