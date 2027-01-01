import {
  useCallback, useEffect, useRef, useState,
  type ClipboardEvent as CE, type ComponentPropsWithoutRef as CP,
  type CompositionEvent as CompE, type KeyboardEvent as KE, type PointerEvent as PE,
} from "react";
import { Button, Chip, Input, Modal, Popover, TextField, Tooltip } from "@heroui/react";
import { COMPUTER_PREVIEW_MAX_INPUT_TEXT } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAsyncAction } from "../../lib/async-hooks";
import { ModalFooterComposer, getFrozenTargetUnavailableReason, type ModalFooterComposerTarget as Target } from "../chat/modal-footer-composer";
import {
  FbRow, PreviewPermissionButton, PreviewStopFeedback, PreviewViewport, SmBtn, StopGlyph,
  previewErrorText, previewSessionTitle, previewUrlHost, type PreviewHostProps,
} from "./computer-preview-card";
import { previewTicketId } from "./preview-client";

export type { ComputerPreviewActions, ComputerPreviewBinding } from "./computer-preview-card";

type MouseBtn = "left" | "middle" | "right";
type Point = { x: number; y: number };
type InputEv = P.ComputerPreviewInputEvent;
type InputFn = (e: InputEv) => boolean;
type Sess = P.ComputerPreviewSessionView;
type Lookup = { topics?: readonly P.TopicSummary[]; tickets?: readonly P.TicketCardView[] };
type Aux = { tr: RemoteInputTracker; fz?: { id: string; t: Target }; mv: number; comp: boolean; send?: InputFn };
type MsgFn = (t: Target, text: string) => Promise<void> | void;
const TOUCH_EV = { d: "touchStart", u: "touchEnd", m: "touchMove" } as const;
const MOUSE_EV = { d: "mousePressed", u: "mouseReleased", m: "mouseMoved" } as const;
const USER_CONTROL_IDLE_MS = 3500;
const isIme = (e: KE) => e.nativeEvent?.isComposing || e.keyCode === 229 || e.key === "Process";
const isPasteShortcut = (e: KE) => (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "v";

export function sendPreviewTextChunks(send: InputFn, raw: string): boolean {
  const clean = raw.replaceAll("\0", "");
  if (!clean) return false;
  let sentAny = false;
  for (let i = 0; i < clean.length;) {
    let end = Math.min(i + COMPUTER_PREVIEW_MAX_INPUT_TEXT, clean.length);
    if (end < clean.length && clean.charCodeAt(end - 1) >= 0xd800 && clean.charCodeAt(end - 1) <= 0xdbff) end -= 1;
    if (end <= i) end = Math.min(i + 2, clean.length);
    if (!send({ type: "input_text", text: clean.slice(i, end) })) return sentAny;
    sentAny = true;
    i = end;
  }
  return sentAny;
}

export function mapImagePointerToDeviceCoords(img: HTMLImageElement, cx: number, cy: number, dw?: number, dh?: number): Point | null {
  const { left, top, width: rw, height: rh } = img.getBoundingClientRect();
  const [tw, th] = [dw && dw > 0 ? dw : img.naturalWidth, dh && dh > 0 ? dh : img.naturalHeight];
  if (rw <= 0 || rh <= 0 || tw <= 0 || th <= 0) return null;
  const a = tw / th;
  const [w, h] = a > rw / rh ? [rw, rw / a] : [rh * a, rh];
  const [rx, ry] = [(cx - left - (rw - w) / 2) / w, (cy - top - (rh - h) / 2) / h];
  return rx < 0 || rx > 1 || ry < 0 || ry > 1 ? null : { x: Math.round(rx * tw), y: Math.round(ry * th) };
}
export const keyEventModifiers = (e: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }) =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
export const mouseButtonName = (b: number): MouseBtn => (b === 1 ? "middle" : b === 2 ? "right" : "left");

export function buildComputerPreviewTarget(
  s: Sess,
  { topics, tickets, fallbackTopicId: fbT = "root", fallbackConversationId: fbC }: Lookup & { fallbackTopicId?: string; fallbackConversationId?: number } = {},
): Target {
  const rawTid = s.ownerTicketId ?? s.ticketId;
  const workerTid = previewTicketId(s);
  const chat = !workerTid;
  const ft = (fn: (x: P.TopicSummary) => boolean) => topics?.find(fn);
  const seg = rawTid?.startsWith("chat:") ? rawTid.slice(5).split(":")[0]?.trim() : undefined;
  const byTopic = s.topicId ? ft((x) => x.id === s.topicId) : undefined;
  const bySeg = !byTopic && seg ? ft((x) => x.id === seg) : undefined;
  const num = !byTopic && !bySeg && seg && /^\d+$/.test(seg) ? Number(seg) : undefined;
  const found = byTopic?.id ?? bySeg?.id
    ?? (num !== undefined ? ft((x) => x.conversationId === num)?.id : undefined)
    ?? (workerTid ? tickets?.find((x) => x.id === workerTid)?.originTopicId : undefined)
    ?? (s.topicId || seg);
  const topicId = found || fbT;
  const cid = (byTopic ?? bySeg)?.conversationId ?? num ?? ft((x) => x.id === topicId)?.conversationId ?? (topicId === fbT ? fbC : undefined);
  return {
    targetKind: chat ? "chat_preview" : "ticket_preview",
    topicId,
    ...(cid !== undefined && { conversationId: cid }),
    ...(rawTid !== undefined && { ticketId: rawTid }),
    previewSessionId: s.id,
  };
}

export class RemoteInputTracker {
  #k = new Map<string, { key: string; code: string; windowsVirtualKeyCode: number }>();
  #m = new Map<MouseBtn, Point>();
  #t = new Map<number, Point>();
  recordKeyDown(key: string, code: string, vk: number) { if (code || key) this.#k.set(code || key, { key, code, windowsVirtualKeyCode: vk }); }
  recordKeyUp(key: string, code: string) { if (code || key) this.#k.delete(code || key); }
  recordMouseDown(b: MouseBtn, x: number, y: number) { this.#m.set(b, { x, y }); }
  recordMouseMove(x: number, y: number) { for (const b of this.#m.keys()) this.#m.set(b, { x, y }); }
  recordMouseUp(b: MouseBtn) { this.#m.delete(b); }
  recordTouchStart(id: number, x: number, y: number) { this.#t.set(id, { x, y }); }
  recordTouchMove(id: number, x: number, y: number) { if (this.#t.has(id)) this.#t.set(id, { x, y }); }
  recordTouchEnd(id: number) { this.#t.delete(id); }
  hasHeldInputs() { return this.#k.size + this.#m.size + this.#t.size > 0; }
  flush(send: InputFn) {
    const out: InputEv[] = [
      ...[...this.#t].map(([id, p]): InputEv => ({ type: "input_touch", eventType: "touchEnd", touchPoints: [{ ...p, id }] })),
      ...[...this.#m].map(([button, p]): InputEv => ({ type: "input_mouse", eventType: "mouseReleased", ...p, button, clickCount: 1, modifiers: 0 })),
      ...[...this.#k.values()].map((k): InputEv => ({ type: "input_keyboard", eventType: "keyUp", ...k, modifiers: 0 })),
    ];
    out.forEach(send);
    this.clear();
    return out.length;
  }
  clear() { [this.#k, this.#m, this.#t].forEach((m) => m.clear()); }
}

function PreviewSendTextPopover({ active, open, onOpenChange, onSendText }: {
  active: boolean; open: boolean; onOpenChange: (next: boolean) => void; onSendText: (text: string) => boolean;
}) {
  const { t } = useI18n();
  const [val, setVal] = useState("");
  const [masked, setMasked] = useState(false);
  const compRef = useRef(false);
  const submit = () => {
    if (!val || !active) return;
    if (onSendText(val)) {
      setVal("");
      onOpenChange(false);
    }
  };
  const onKey = (e: KE<HTMLInputElement>) => {
    if (e.key !== "Enter" || isIme(e) || compRef.current) return;
    e.preventDefault();
    submit();
  };
  const lbl = t("发送文本", "Send text");
  return (
    <Popover isOpen={open} onOpenChange={(next) => { if (!next) setVal(""); onOpenChange(next); }}>
      <Tooltip delay={350} isDisabled={open}>
        <Button type="button" size="sm" variant="ghost" isIconOnly isDisabled={!active} aria-label={lbl} aria-expanded={open}>
          <KuloIcon name="edit" size={16} />
        </Button>
        <Tooltip.Content placement="top">{lbl}</Tooltip.Content>
      </Tooltip>
      <Popover.Content placement="bottom end" className="w-[320px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">
        <Popover.Dialog className="flex min-w-0 flex-col gap-3 outline-none" aria-label={t("发送文本到当前输入框", "Send text to focused field")}>
          <Popover.Heading className="text-sm font-semibold text-foreground">{lbl}</Popover.Heading>
          <TextField variant="secondary" className="kulo-context-field w-full min-w-0" value={val} onChange={setVal}
            aria-label={t("发送到页面当前输入框的文本", "Text to send to focused field")}>
            <Input
              type={masked ? "password" : "text"} autoComplete="off"
              onCompositionStart={() => void (compRef.current = true)}
              onCompositionEnd={() => void (compRef.current = false)}
              onKeyDown={onKey}
              placeholder={t("输入或粘贴文本、密码…", "Type or paste text or password…")}
            />
          </TextField>
          <div className="flex items-center justify-between gap-2">
            <SmBtn variant="ghost" aria-pressed={masked} onPress={() => setMasked((m) => !m)}>
              <KuloIcon name="lock" size={14} />{masked ? t("显示明文", "Show text") : t("隐藏输入", "Mask input")}
            </SmBtn>
            <SmBtn variant="primary" isDisabled={!val || !active} onPress={submit}>{t("发送", "Send")}</SmBtn>
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

export function formatModalSessionLabels(sessions: readonly Sess[], t: (zh: string, en: string) => string) {
  const base = (s: Sess) => {
    if (s.tool === "desktop") return s.app?.trim() || s.title?.trim() || s.name || t("电脑操作", "Desktop");
    if (s.mode === "live") return t("你的 Chrome", "Your Chrome");
    return s.name && s.name !== "main" ? `${t("浏览器", "Browser")} · ${s.name}` : t("浏览器", "Browser");
  };
  const cnt = new Map<string, number>();
  for (const s of sessions) cnt.set(base(s), (cnt.get(base(s)) ?? 0) + 1);
  return new Map(sessions.map((s) => [s.id, (cnt.get(base(s)) ?? 0) > 1 ? `${base(s)} · ${s.deviceName}` : base(s)]));
}

type ModalProps = PreviewHostProps & Lookup & {
  activeTopicId?: string; activeConversationId?: number;
  onSendToTopic?: MsgFn; onSteerTicket?: MsgFn;
};

export function ComputerPreviewModal(p: ModalProps) {
  const { state, client, connected, onStop, onCompleteUserRequest, onCloseSurface, topics, tickets, onSendToTopic, onSteerTicket } = p;
  const { t } = useI18n();
  const [cOpen, setCOpen] = useState(false);
  const [textOpen, setTextOpen] = useState(false);
  const [controlling, setControlling] = useState(false);
  const sRef = useRef<HTMLDivElement>(null);
  const iRef = useRef<HTMLImageElement>(null);
  const ctrlTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const aux = useRef<Aux>(null!);
  aux.current ??= { tr: new RemoteInputTracker(), mv: 0, comp: false };
  const a = aux.current;

  const sel = state.sessions.find((s) => s.id === state.selectedId) ?? state.sessions[0];
  const open = !!(state.expanded && sel);
  if (!open || !sel) a.fz = undefined;
  else if (a.fz?.id !== sel.id) {
    a.fz = { id: sel.id, t: buildComputerPreviewTarget(sel, { topics, tickets, fallbackTopicId: p.activeTopicId, fallbackConversationId: p.activeConversationId }) };
  }
  const fz = a.fz?.t ?? null;
  const d = sel ? state.displays[sel.id] : undefined;
  const rc = state.connection !== "connected";
  const send = sel && sel.interactive && client.sendInput ? (e: InputEv) => client.sendInput!(sel.id, e) : undefined;
  const active = !!(send && d?.imageUrl && !rc);
  a.send = send;

  const clearControl = useCallback(() => {
    clearTimeout(ctrlTimer.current);
    ctrlTimer.current = undefined;
    setControlling(false);
  }, []);
  const markControl = useCallback(() => {
    setControlling(true);
    clearTimeout(ctrlTimer.current);
    ctrlTimer.current = setTimeout(() => {
      ctrlTimer.current = undefined;
      setControlling(false);
    }, USER_CONTROL_IDLE_MS);
  }, []);

  const flush = () => {
    a.comp = false;
    return a.send ? a.tr.flush(a.send) : a.tr.clear();
  };
  useEffect(() => {
    if (!open) {
      setCOpen(false);
      setTextOpen(false);
      clearControl();
    }
  }, [open, clearControl]);
  useEffect(() => () => {
    flush();
    clearControl();
  }, [sel?.id, active, clearControl]);

  const completeAction = useAsyncAction(
    async (surfaceId: string, topicId: string) => {
      await (onCompleteUserRequest ?? kuloRest.completeComputerUserRequest)(surfaceId, topicId);
      return true;
    },
    { fallbackError: t("操作失败，请重试", "Action failed, try again") },
  );

  if (!open || !sel) return null;
  const { id: sid, topicId, deviceName: dev, app, tool, mode, name, userRequest } = sel;
  const title = previewSessionTitle(sel, t);
  const isLive = tool === "browser" && mode === "live";
  const workerTid = previewTicketId(sel);
  const mod = keyEventModifiers;
  const ds = d?.state;
  const kbSuspended = cOpen || textOpen;
  const focusSt = () => sRef.current?.focus({ preventScroll: true });
  const close = () => {
    setCOpen(false);
    setTextOpen(false);
    clearControl();
    client.closeModal();
  };
  const closeFn = onCloseSurface ?? kuloRest.closeComputerSurface;
  const doCloseOrStop = () => {
    if (workerTid) void client.stopTask(onStop, workerTid);
    else if (client.closeSurface) void client.closeSurface(closeFn, sid);
    else void closeFn(sid, topicId);
  };
  const dispatchInput = (ev: InputEv, trackControl = true) => {
    const ok = send ? send(ev) : false;
    if (ok && trackControl) markControl();
    return ok;
  };
  const sendText = (raw: string) => {
    if (!send) return false;
    const ok = sendPreviewTextChunks(send, raw);
    if (ok) markControl();
    return ok;
  };
  const coords = (e: { clientX: number; clientY: number }) =>
    iRef.current ? mapImagePointerToDeviceCoords(iRef.current, e.clientX, e.clientY, d?.deviceWidth, d?.deviceHeight) : null;
  const ptr = (k: "d" | "u" | "m") => (e: PE<HTMLDivElement>) => {
    if (k === "m") {
      const now = performance.now();
      if (now - a.mv < 32) return;
      a.mv = now;
    }
    const pt = coords(e);
    if (!pt) return;
    if (k === "d") focusSt();
    const { x, y } = pt;
    if (e.pointerType === "touch") {
      const id = e.pointerId;
      k === "u" ? a.tr.recordTouchEnd(id) : k === "d" ? a.tr.recordTouchStart(id, x, y) : a.tr.recordTouchMove(id, x, y);
      return void dispatchInput({ type: "input_touch", eventType: TOUCH_EV[k], touchPoints: [{ x, y, id }] }, k !== "m");
    }
    const button = k === "m" ? "none" : mouseButtonName(e.button);
    k === "u" ? a.tr.recordMouseUp(button as MouseBtn) : k === "d" ? a.tr.recordMouseDown(button as MouseBtn, x, y) : a.tr.recordMouseMove(x, y);
    dispatchInput({
      type: "input_mouse", eventType: MOUSE_EV[k], x, y, button,
      ...(k !== "m" && { clickCount: k === "d" ? Math.max(1, Math.min(3, e.detail || 1)) : 1 }),
      modifiers: mod(e),
    }, k !== "m");
  };
  const key = (down: boolean) => (e: KE<HTMLDivElement>) => {
    if (kbSuspended || e.key === "Escape" || isIme(e) || a.comp || isPasteShortcut(e)) return;
    e.preventDefault();
    down ? a.tr.recordKeyDown(e.key, e.code, e.keyCode) : a.tr.recordKeyUp(e.key, e.code);
    const text = down && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : undefined;
    dispatchInput({
      type: "input_keyboard", eventType: down ? "keyDown" : "keyUp",
      key: e.key, code: e.code, ...(text && { text }), windowsVirtualKeyCode: e.keyCode, modifiers: mod(e),
    }, down);
  };
  const onCompositionStart = () => { a.comp = true; };
  const onCompositionEnd = (e: CompE<HTMLDivElement>) => {
    a.comp = false;
    if (kbSuspended || !e.data) return;
    sendText(e.data);
  };
  const onPaste = (e: CE<HTMLDivElement>) => {
    if (kbSuspended) return;
    const text = e.clipboardData?.getData("text/plain") ?? e.clipboardData?.getData("text") ?? "";
    if (!text) return;
    e.preventDefault();
    sendText(text);
  };
  const stP: CP<"div"> = !active ? {} : ({
    tabIndex: 0, role: "application", "data-interactive": true, "data-keyboard-suspended": kbSuspended || undefined,
    "aria-label": t("可交互浏览器画面，点击后可直接输入", "Interactive browser viewport"),
    onBlur: flush, onContextMenu: (e) => e.preventDefault(), onPointerDown: ptr("d"), onPointerUp: ptr("u"), onPointerMove: ptr("m"),
    onWheel: (e) => {
      const pt = coords(e);
      if (pt) dispatchInput({ type: "input_mouse", eventType: "mouseWheel", ...pt, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY), modifiers: mod(e) });
    },
    ...(kbSuspended ? {} : { onKeyDown: key(true), onKeyUp: key(false), onCompositionStart, onCompositionEnd, onPaste }),
  } as CP<"div">);
  const pick = (id: string) => {
    flush();
    setCOpen(false);
    setTextOpen(false);
    clearControl();
    client.select(id);
  };
  const stopKey = workerTid ?? sid;
  const stop = state.stops[stopKey];
  const stopped = !!(stop?.pending || stop?.accepted);
  const pErr = previewErrorText(t, state.error);
  const status = rc ? t("重连中", "Reconnecting")
    : ds === "closed" ? t("操作已结束", "Operation ended")
    : ds === "unavailable" ? t("预览不可用", "Preview unavailable")
    : tool === "browser" ? (sel.interactive ? t("实时画面", "Live view") : t("只读画面", "View only"))
    : t("操作截图", "Action snapshot");
  const surfaceMeta = tool === "browser" ? (previewUrlHost(sel.url) ?? name) : (app ?? name);
  const metaPrefix = [dev, surfaceMeta].filter(Boolean).join(" · ");
  const labels = state.sessions.length > 1 ? formatModalSessionLabels(state.sessions, t) : null;
  const sPend = !!stop?.pending;
  const endVerb = workerTid ? t("停止任务", "Stop task") : isLive ? t("断开连接", "Disconnect") : t("结束会话", "End session");
  const desc = (x: Sess) => `${previewSessionTitle(x, t)} · ${x.deviceName}`;

  return (
    <Modal.Backdrop isOpen={open} isKeyboardDismissDisabled={kbSuspended} onOpenChange={(v) => { if (!v) close(); }}>
      <Modal.Container size="cover" placement="center" className="min-w-0 w-full">
        <Modal.Dialog className="min-w-0 w-full max-w-[1200px] h-full gap-4 overflow-hidden p-4" aria-label={t(`设备操作预览：${title}`, `Device operation preview: ${title}`)}>
          <Modal.CloseTrigger aria-label={t("关闭放大预览", "Close enlarged preview")} />
          <Modal.Header className="flex min-w-0 flex-col gap-1 pe-12">
            <div className="flex min-w-0 items-center gap-2">
              <Modal.Heading className="min-w-0 flex-1 truncate">{title}</Modal.Heading>
              {isLive && <Chip size="sm" variant="soft" color="accent" className="shrink-0"><Chip.Label>{t("你的 Chrome", "Your Chrome")}</Chip.Label></Chip>}
              {send && (
                <PreviewSendTextPopover
                  active={active} open={textOpen}
                  onOpenChange={(next) => { if (next) flush(); else focusSt(); setTextOpen(next); }}
                  onSendText={sendText}
                />
              )}
            </div>
            <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
              <span className="truncate">{metaPrefix}</span>
              <span aria-hidden="true">·</span>
              {controlling ? (
                <span className="kulo-preview-control-status shrink-0 text-foreground" data-user-controlling="true" role="status">
                  {t("你正在操作", "You're in control")}
                </span>
              ) : (
                <span className="shrink-0">{status}</span>
              )}
            </div>
          </Modal.Header>
          <Modal.Body className="m-0 flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-0">
            {labels && (
              <div className="kulo-computer-preview-sessions scrollbar flex gap-2 overflow-x-auto pb-1" aria-label={t("操作会话", "Operation sessions")}>
                {state.sessions.map((x) => (
                  <SmBtn key={x.id} variant={x.id === sid ? "secondary" : "ghost"} className="shrink-0" aria-pressed={x.id === sid} aria-label={t(`查看操作：${desc(x)}`, `View operation: ${desc(x)}`)} onPress={() => pick(x.id)}>
                    {labels.get(x.id)}
                  </SmBtn>
                ))}
              </div>
            )}
            {userRequest && (
              <StatusAlert
                status="warning"
                action={(
                  <SmBtn variant="primary" isDisabled={!connected || completeAction.busy} isPending={completeAction.busy}
                    onPress={() => void completeAction.run(sid, topicId)}>
                    {t("完成", "Done")}
                  </SmBtn>
                )}
              >{userRequest.reason}</StatusAlert>
            )}
            <PreviewViewport selected={sel} display={d} reconnecting={rc} client={client} stageRef={sRef} imgRef={iRef} stageProps={stP} />
            {[completeAction.error, pErr].filter(Boolean).map((msg, i) => <FbRow key={i} alert danger msg={msg!} />)}
            <PreviewStopFeedback error={stop?.error} connected={connected} onRetry={doCloseOrStop} />
          </Modal.Body>
          <Modal.Footer className="m-0 flex flex-wrap items-end justify-between gap-2">
            {fz && (onSendToTopic || onSteerTicket) && (
              <ModalFooterComposer
                key={fz.previewSessionId ?? fz.ticketId ?? fz.topicId} target={fz} connected={connected}
                unavailableReason={getFrozenTargetUnavailableReason(fz, { connected, topics, tickets, previewClosed: ds === "closed" })}
                onBeforeExpand={flush} onExpandChange={setCOpen} onCollapseFocusReturn={send ? focusSt : undefined}
                onSendToTopic={onSendToTopic} onSteerTicket={onSteerTicket}
              />
            )}
            <div className="kulo-computer-preview-modal-actions ms-auto flex flex-wrap items-center justify-end gap-2">
              {tool === "desktop" && ds !== "closed" && (sel.permissionRequired || d?.permissionRequired || ds === "unavailable" || !d?.imageUrl) && (
                <PreviewPermissionButton session={sel} display={d} />
              )}
              {(pErr || rc || ds === "unavailable") && <SmBtn variant="ghost" onPress={() => client.retry()}>{t("重新连接", "Reconnect")}</SmBtn>}
              <SmBtn variant="danger-soft" isDisabled={!connected || stopped} isPending={sPend} aria-label={t(`${endVerb}：${title}`, `${endVerb}: ${title}`)} onPress={doCloseOrStop}>
                <StopGlyph p={sPend} />{stopped ? t("处理中", "Stopping") : endVerb}
              </SmBtn>
              <SmBtn variant="secondary" onPress={close}>{t("关闭", "Close")}</SmBtn>
            </div>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
