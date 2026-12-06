import { useEffect, useRef, useState, type ComponentPropsWithoutRef as CP, type KeyboardEvent as KE, type PointerEvent as PE } from "react";
import { Input, Modal, TextField } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";
import { ModalFooterComposer, getFrozenTargetUnavailableReason, type ModalFooterComposerTarget as Target } from "../chat/modal-footer-composer";
import { FbRow, PreviewPermissionButton, PreviewStopFeedback, PreviewViewport, SmBtn, StopGlyph, previewErrorText, type PreviewHostProps } from "./computer-preview-card";

export {
  OrphanComputerPreviewCard, TaskCardComputerPreview, TaskCardPreviewControls,
  isTicketPreviewExpanded, resolveCardPreviewSession, type ComputerPreviewActions, type ComputerPreviewBinding,
} from "./computer-preview-card";

type MouseBtn = "left" | "middle" | "right";
type Point = { x: number; y: number };
type InputEv = P.ComputerPreviewInputEvent;
type InputFn = (e: InputEv) => boolean;
type Sess = P.ComputerPreviewSessionView;
type Lookup = { topics?: readonly P.TopicSummary[]; tickets?: readonly P.TicketCardView[] };
type Aux = { tr: RemoteInputTracker; fz?: { id: string; t: Target }; err?: unknown; mv: number; send?: InputFn };
type MsgFn = (t: Target, text: string) => Promise<void> | void;
const TOUCH_EV = { d: "touchStart", u: "touchEnd", m: "touchMove" } as const;
const MOUSE_EV = { d: "mousePressed", u: "mouseReleased", m: "mouseMoved" } as const;
const isIme = (e: KE) => e.nativeEvent.isComposing || e.keyCode === 229;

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
export function buildComputerPreviewTarget(s: Sess, { topics, tickets, fallbackTopicId: fbT = "root", fallbackConversationId: fbC }: Lookup & { fallbackTopicId?: string; fallbackConversationId?: number } = {}): Target {
  const tId = s.ticketId;
  const chat = tId.startsWith("chat:");
  const seg = chat ? tId.slice(5).split(":")[0]?.trim() : undefined;
  const ft = (fn: (x: P.TopicSummary) => boolean) => topics?.find(fn);
  const byId = seg ? ft((x) => x.id === seg) : undefined;
  const num = !byId && seg && /^\d+$/.test(seg) ? Number(seg) : undefined;
  const found = num !== undefined ? ft((x) => x.conversationId === num)?.id : chat ? seg : tickets?.find((x) => x.id === tId)?.originTopicId;
  const topicId = (byId?.id ?? found) || fbT;
  const cid = byId ? byId.conversationId : num ?? ft((x) => x.id === topicId)?.conversationId ?? (topicId === fbT ? fbC : undefined);
  return { targetKind: chat ? "chat_preview" : "ticket_preview", topicId, ...(cid !== undefined && { conversationId: cid }), ticketId: tId, previewSessionId: s.id };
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
export function ComputerHandoffBar({ handoff: h, deviceName: dev, onSendInput: onSend }: { handoff: P.ComputerPreviewHandoffView; deviceName: string; onSendInput?: InputFn }) {
  const { t } = useI18n();
  const [val, setVal] = useState("");
  const send = () => {
    if (!val || !onSend) return;
    onSend({ type: "input_text", text: val });
    setVal("");
  };
  const onKey = (e: KE<HTMLInputElement>) => {
    if (e.key !== "Enter" || isIme(e)) return;
    e.preventDefault();
    send();
  };
  return (
    <div className="flex flex-col gap-2">
      <StatusAlert status="warning" className="rounded-xl p-3">{h.interactive ? h.reason : t(`请在「${dev}」桌面完成：${h.reason}`, `Complete on ${dev}: ${h.reason}`)}</StatusAlert>
      {h.interactive && onSend && (
        <div className="flex items-center gap-2">
          <TextField variant="secondary" className="kulo-context-field flex-1 min-w-0" value={val} onChange={setVal} aria-label={t("发送验证码或密码到页面当前输入框", "Send verification code or password to focused field")}>
            <Input type="password" autoComplete="off" onKeyDown={onKey} placeholder={t("粘贴验证码或密码并发送至页面聚焦输入框…", "Paste code or password to send to focused field…")} />
          </TextField>
          <SmBtn variant="secondary" isDisabled={!val} onPress={send}>{t("发送输入", "Send input")}</SmBtn>
        </div>
      )}
    </div>
  );
}
export function formatModalSessionLabels(sessions: readonly Sess[], t: (zh: string, en: string) => string) {
  const base = (s: Sess) => s.app ?? (s.tool === "browser" ? t("浏览器", "Browser") : s.title);
  const cnt = new Map<string, number>();
  for (const s of sessions) cnt.set(base(s), (cnt.get(base(s)) ?? 0) + 1);
  return new Map(sessions.map((s) => [s.id, (cnt.get(base(s)) ?? 0) > 1 ? `${base(s)} · ${s.deviceName}` : base(s)]));
}
type ModalProps = PreviewHostProps & Lookup & {
  activeTopicId?: string; activeConversationId?: number;
  onSendToTopic?: MsgFn; onSteerTicket?: MsgFn;
  onResolveHandoff?: (tid: string, act: "done" | "cancel", note?: string) => Promise<unknown>;
};
export function ComputerPreviewModal(p: ModalProps) {
  const { state, client, connected, onStop, topics, tickets, onSendToTopic, onSteerTicket, onResolveHandoff } = p;
  const { t } = useI18n();
  const [cOpen, setCOpen] = useState(false);
  const sRef = useRef<HTMLDivElement>(null);
  const iRef = useRef<HTMLImageElement>(null);
  const aux = useRef<Aux>(null!);
  aux.current ??= { tr: new RemoteInputTracker(), mv: 0 };
  const a = aux.current;
  const sel = state.sessions.find((s) => s.id === state.selectedId) ?? state.sessions[0];
  const open = !!(state.expanded && sel);
  if (!open || !sel) a.fz = undefined;
  else if (a.fz?.id !== sel.id) a.fz = { id: sel.id, t: buildComputerPreviewTarget(sel, { topics, tickets, fallbackTopicId: p.activeTopicId, fallbackConversationId: p.activeConversationId }) };
  const fz = a.fz?.t ?? null;
  const d = sel ? state.displays[sel.id] : undefined;
  const rc = state.connection !== "connected";
  const ho = sel?.handoff;
  const send = sel && ho?.interactive && client.sendInput ? (e: InputEv) => client.sendInput!(sel.id, e) : undefined;
  const active = !!(send && d?.imageUrl && !rc);
  a.send = send;
  const flush = () => (a.send ? a.tr.flush(a.send) : a.tr.clear());
  useEffect(() => { if (!open) setCOpen(false); }, [open]);
  useEffect(() => () => void flush(), [sel?.id, active]);
  const fail = t("操作失败，请重试", "Action failed, try again");
  const close = () => {
    setCOpen(false);
    client.closeModal();
  };
  const hAct = useAsyncAction(
    async (act: "done" | "cancel", note?: string, tid: string | undefined = fz?.ticketId ?? sel?.ticketId) => {
      if (!tid) return false;
      await (onResolveHandoff ?? kuloRest.resolveComputerHandoff)(tid, act, note?.trim() || undefined);
      if (act === "cancel") close();
      return true;
    },
    { fallbackError: fail, onError: (_m, e) => { a.err = e; } },
  );
  if (!open || !sel) return null;
  const { id: sid, title, deviceName: dev, app, ticketId: tid, tool } = sel;
  const mod = keyEventModifiers;
  const ds = d?.state;
  const focusSt = () => sRef.current?.focus({ preventScroll: true });
  const doStop = () => void client.stopTask(onStop, tid);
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
      return void send!({ type: "input_touch", eventType: TOUCH_EV[k], touchPoints: [{ x, y, id }] });
    }
    const button = k === "m" ? "none" : mouseButtonName(e.button);
    k === "u" ? a.tr.recordMouseUp(button as MouseBtn) : k === "d" ? a.tr.recordMouseDown(button as MouseBtn, x, y) : a.tr.recordMouseMove(x, y);
    send!({ type: "input_mouse", eventType: MOUSE_EV[k], x, y, button, ...(k !== "m" && { clickCount: k === "d" ? Math.max(1, Math.min(3, e.detail || 1)) : 1 }), modifiers: mod(e) });
  };
  const key = (down: boolean) => (e: KE<HTMLDivElement>) => {
    if (cOpen || e.key === "Escape" || isIme(e)) return;
    e.preventDefault();
    down ? a.tr.recordKeyDown(e.key, e.code, e.keyCode) : a.tr.recordKeyUp(e.key, e.code);
    const text = down && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : undefined;
    send!({ type: "input_keyboard", eventType: down ? "keyDown" : "keyUp", key: e.key, code: e.code, ...(text && { text }), windowsVirtualKeyCode: e.keyCode, modifiers: mod(e) });
  };
  const stP: CP<"div"> = !active ? {} : ({
    tabIndex: 0, role: "application", "data-interactive": true, "data-keyboard-suspended": cOpen || undefined,
    "aria-label": t("可交互浏览器画面，点击后可直接输入", "Interactive browser viewport"),
    onBlur: flush, onContextMenu: (e) => e.preventDefault(), onPointerDown: ptr("d"), onPointerUp: ptr("u"), onPointerMove: ptr("m"),
    onWheel: (e) => {
      const pt = coords(e);
      if (pt) send!({ type: "input_mouse", eventType: "mouseWheel", ...pt, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY), modifiers: mod(e) });
    },
    ...(cOpen ? {} : { onKeyDown: key(true), onKeyUp: key(false) }),
  } as CP<"div">);
  const pick = (id: string) => {
    flush();
    setCOpen(false);
    client.select(id);
  };
  const resNote = async (target: Target, text: string) => {
    a.err = null;
    if ((await hAct.run("done", text, target.ticketId)) === undefined) throw a.err ?? new Error(fail);
  };
  const stop = state.stops[tid];
  const stopped = !!(stop?.pending || stop?.accepted);
  const pErr = previewErrorText(t, state.error);
  const status = ho ? t("等待接管", "Awaiting handoff") : rc ? t("重连中", "Reconnecting")
    : ds === "closed" ? t("操作已结束", "Operation ended") : ds === "unavailable" ? t("预览不可用", "Preview unavailable")
    : tool === "browser" ? t("实时画面", "Live view") : t("操作截图", "Action snapshot");
  const labels = state.sessions.length > 1 ? formatModalSessionLabels(state.sessions, t) : null;
  const chat = tid.startsWith("chat:");
  const busy = hAct.busy;
  const hDis = !connected || busy || stopped;
  const sPend = chat ? busy : !!stop?.pending;
  const [endZh, endEn] = chat ? ["结束会话", "End session"] : ["停止任务", "Stop task"];
  const runH = (act: "done" | "cancel") => () => void hAct.run(act);
  const desc = (x: Sess) => `${x.app ?? x.title} · ${x.deviceName}`;

  return (
    <Modal.Backdrop isOpen={open} isKeyboardDismissDisabled={cOpen} onOpenChange={(v) => { if (!v) close(); }}>
      <Modal.Container size="cover" placement="center" className="min-w-0 w-full">
        <Modal.Dialog className="min-w-0 w-full max-w-[1200px] h-full gap-4 overflow-hidden p-4" aria-label={t(`设备操作预览：${title}`, `Device operation preview: ${title}`)}>
          <Modal.CloseTrigger aria-label={t("关闭放大预览", "Close enlarged preview")} />
          <Modal.Header className="flex min-w-0 flex-col gap-1 pe-12">
            <Modal.Heading className="truncate">{title}</Modal.Heading>
            <span className="text-xs text-muted">{[dev, app, status].filter(Boolean).join(" · ")}</span>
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
            {ho && <ComputerHandoffBar handoff={ho} deviceName={dev} onSendInput={send} />}
            <PreviewViewport selected={sel} display={d} reconnecting={rc} client={client} stageRef={sRef} imgRef={iRef} stageProps={stP} />
            {[hAct.error, pErr].filter(Boolean).map((msg, i) => <FbRow key={i} alert danger msg={msg!} />)}
            <PreviewStopFeedback error={stop?.error} connected={connected} onRetry={doStop} />
          </Modal.Body>
          <Modal.Footer className="m-0 flex flex-wrap items-end justify-between gap-2">
            {fz && (onSendToTopic || onSteerTicket || ho || onResolveHandoff) && (
              <ModalFooterComposer
                key={fz.previewSessionId ?? fz.ticketId ?? fz.topicId} target={fz} interactiveHandoff={!!ho?.interactive} connected={connected}
                unavailableReason={getFrozenTargetUnavailableReason(fz, { connected, topics, tickets, previewClosed: ds === "closed" })}
                onBeforeExpand={flush} onExpandChange={setCOpen} onCollapseFocusReturn={send ? focusSt : undefined}
                onSendToTopic={onSendToTopic} onSteerTicket={onSteerTicket} onResolveHandoff={resNote}
              />
            )}
            <div className="kulo-computer-preview-modal-actions ms-auto flex flex-wrap items-center justify-end gap-2">
              {ho && <SmBtn variant="primary" isDisabled={hDis} isPending={busy} onPress={runH("done")}>{t("已完成，请继续", "Done, continue")}</SmBtn>}
              {ho && <SmBtn variant="secondary" isDisabled={hDis} onPress={runH("cancel")}>{t("跳过并停止", "Skip & stop")}</SmBtn>}
              {tool === "desktop" && ds !== "closed" && (ds === "unavailable" || !d?.imageUrl) && <PreviewPermissionButton session={sel} display={d} />}
              {(pErr || rc || ds === "unavailable") && <SmBtn variant="ghost" onPress={() => client.retry()}>{t("重新连接", "Reconnect")}</SmBtn>}
              {(!chat || !ho) && (
                <SmBtn variant="danger-soft" isDisabled={!connected || busy || (!chat && stopped)} isPending={sPend} aria-label={t(`${endZh}：${title}`, `${endEn}: ${title}`)} onPress={chat ? runH("cancel") : doStop}>
                  <StopGlyph p={sPend} />{!chat && stopped ? t("停止中", "Stopping") : t(endZh, endEn)}
                </SmBtn>
              )}
              <SmBtn variant="secondary" onPress={close}>{t("关闭", "Close")}</SmBtn>
            </div>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
