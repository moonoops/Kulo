import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Button, Spinner, TextArea, TextField } from "@heroui/react";
import type { TicketCardView, TopicSummary } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { disabledDirect } from "../collaboration/workspace-agents";
import { isComposingKeyboardEvent } from "../shortcuts/shortcuts";
import { handleComposerEnter } from "../../kulo-composer";
import { listenAll } from "./message-motion";
import "./chat-ui.css";

export interface ModalFooterComposerTarget {
  targetKind: "file" | "chat_preview" | "ticket_preview"; topicId: string;
  conversationId?: number; ticketId?: string; previewSessionId?: string; fileLabel?: string;
}
export type ModalComposerRoute = "send_to_topic" | "steer_ticket" | "resolve_handoff";

const draftSaved = (zh: string, en: string) => tr(`${zh}，输入草稿已保留`, `${en}. Your draft is saved.`);

export function resolveModalComposerRoute(target: ModalFooterComposerTarget, intent: "message" | "resolve_handoff"): ModalComposerRoute {
  if (intent === "resolve_handoff") return "resolve_handoff";
  return target.targetKind === "file" || target.targetKind === "chat_preview" || target.ticketId?.startsWith("chat:") ? "send_to_topic" : "steer_ticket";
}

export function getFrozenTargetUnavailableReason(
  target: ModalFooterComposerTarget,
  options: { connected?: boolean; topics?: readonly TopicSummary[]; tickets?: readonly TicketCardView[]; previewClosed?: boolean },
): string | undefined {
  if (options.connected === false) return draftSaved("当前与中枢连接已断开", "Disconnected from the hub");
  if (resolveModalComposerRoute(target, "message") === "send_to_topic") {
    if (!options.topics?.length) return undefined;
    const topic = options.topics.find((item) => item.id === target.topicId);
    if (!topic || topic.deletedAt !== undefined) return draftSaved("原话题已删除", "The original topic was deleted");
    if (disabledDirect(topic)) return draftSaved("Agent 已关闭", "The Agent is disabled");
    if (topic.archived && !topic.master) return draftSaved("原话题已归档，请还原后再发送", "The original topic is archived. Restore it before sending");
    if (target.conversationId !== undefined && topic.conversationId !== undefined && topic.conversationId !== target.conversationId) return draftSaved("原会话已归档", "The original conversation has been archived");
    return undefined;
  }
  if (options.previewClosed) return draftSaved("原任务预览已结束", "The preview session has ended");
  if (options.tickets?.length && target.ticketId) {
    const ticket = options.tickets.find((item) => item.id === target.ticketId);
    if (!ticket) return draftSaved("原任务已不存在", "The original task is no longer available");
    if (ticket.status === "stopped" || ticket.status === "closed") return draftSaved("原任务已结束", "The original task has ended");
  }
  return undefined;
}

export interface PreviewCommandContextValue {
  topicId: string; conversationId?: number; connected: boolean;
  getUnavailableReason?: (target: ModalFooterComposerTarget) => string | undefined;
  onSendToTopic: (target: ModalFooterComposerTarget, text: string) => Promise<void> | void;
}
const PreviewCommandContext = createContext<PreviewCommandContextValue | null>(null);
export const PreviewCommandProvider = ({ value, children }: { value: PreviewCommandContextValue | null; children: ReactNode }) => (
  <PreviewCommandContext.Provider value={value}>{children}</PreviewCommandContext.Provider>
);
export const usePreviewCommandContext = () => useContext(PreviewCommandContext);

export interface ModalFooterComposerProps {
  target: ModalFooterComposerTarget; interactiveHandoff?: boolean; connected?: boolean; unavailableReason?: string;
  placeholder?: string; onBeforeExpand?: () => void; onExpandChange?: (expanded: boolean) => void; onCollapseFocusReturn?: () => void;
  onSendToTopic?: (target: ModalFooterComposerTarget, text: string) => Promise<void> | void;
  onSteerTicket?: (target: ModalFooterComposerTarget, text: string) => Promise<void> | void;
  onResolveHandoff?: (target: ModalFooterComposerTarget, text: string) => Promise<void> | void;
}

export function ModalFooterComposer({
  target, interactiveHandoff = false, connected = true, unavailableReason, placeholder,
  onBeforeExpand, onExpandChange, onCollapseFocusReturn, onSendToTopic, onSteerTicket, onResolveHandoff,
}: ModalFooterComposerProps) {
  const { t } = useI18n();
  const [st, setSt] = useState<{ expanded: boolean; draft: string; error?: string; pending?: "message" | "resolve_handoff"; status: string }>({
    expanded: false, draft: "", status: "",
  });
  const patch = (next: Partial<typeof st>) => setSt((c) => ({ ...c, ...next }));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const rt = useRef({ composing: false, submitting: false, mounted: true, onExpandChange, onCollapseFocusReturn });
  rt.current.onExpandChange = onExpandChange;
  rt.current.onCollapseFocusReturn = onCollapseFocusReturn;

  useEffect(() => {
    rt.current.mounted = true;
    return () => void (rt.current.mounted = false);
  }, []);

  const collapse = useCallback((returnFocus: boolean) => {
    patch({ expanded: false });
    rt.current.onExpandChange?.(false);
    if (!returnFocus) return;
    const focusTrigger = () => triggerRef.current?.focus({ preventScroll: true });
    if (rt.current.onCollapseFocusReturn) rt.current.onCollapseFocusReturn();
    else if (typeof requestAnimationFrame === "function") requestAnimationFrame(focusTrigger);
    else focusTrigger();
  }, []);

  useLayoutEffect(() => {
    if (!st.expanded) return;
    const focusInput = () => textareaRef.current?.focus({ preventScroll: true });
    focusInput();
    if (typeof requestAnimationFrame !== "function") return;
    const frame = requestAnimationFrame(focusInput);
    return () => cancelAnimationFrame(frame);
  }, [st.expanded]);

  const handleEscape = useCallback((e: ReactKeyboardEvent | KeyboardEvent) => {
    if (e.defaultPrevented || e.key !== "Escape" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (isComposingKeyboardEvent(e) || rt.current.composing) return;
    e.preventDefault();
    e.stopPropagation();
    collapse(true);
  }, [collapse]);

  useEffect(() => (st.expanded && typeof document !== "undefined" ? listenAll([[document, "keydown", (e) => handleEscape(e as KeyboardEvent), true]]) : undefined), [st.expanded, handleEscape]);

  const busy = st.pending !== undefined;
  const trimmed = st.draft.trim();
  const activeUnavailable = unavailableReason ?? (connected ? undefined : draftSaved("当前与中枢连接已断开", "Disconnected from the hub"));
  const displayedError = st.error ?? (st.expanded ? activeUnavailable : undefined);

  const submit = async (intent: "message" | "resolve_handoff") => {
    if (rt.current.submitting || busy || (intent === "message" && !trimmed)) return;
    if (activeUnavailable) return patch({ error: activeUnavailable });
    const route = resolveModalComposerRoute(target, intent);
    const dispatch = route === "resolve_handoff" ? onResolveHandoff : route === "send_to_topic" ? onSendToTopic : onSteerTicket;
    if (!dispatch) return patch({ error: draftSaved("当前预览目标暂不可用", "This preview target is unavailable") });
    rt.current.submitting = true;
    patch({ pending: intent, error: undefined });
    try {
      await dispatch(target, trimmed);
      if (!rt.current.mounted) return;
      patch({ draft: "", error: undefined, status: intent === "resolve_handoff" ? t("已完成接管", "Handoff completed") : t("指令已发送", "Instruction sent") });
      collapse(true);
    } catch (err) {
      if (rt.current.mounted) patch({ error: err instanceof Error && err.message.trim() ? err.message : draftSaved("发送失败", "Failed to send") });
    } finally {
      rt.current.submitting = false;
      if (rt.current.mounted) patch({ pending: undefined });
    }
  };

  const onTextKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") return handleEscape(event);
    if (isComposingKeyboardEvent(event) || rt.current.composing) return;
    handleComposerEnter(event, st.draft, (draft) => patch({ draft, error: undefined }), () => void (trimmed && !busy && submit("message")));
  };
  const sendBtn = (intent: "message" | "resolve_handoff", action: string, variant: "primary" | "secondary", label: string, needText = true) => (
    <Button type="button" size="sm" variant={variant} data-modal-composer-action={action} isDisabled={(needText && !trimmed) || busy} isPending={st.pending === intent} onPress={() => void submit(intent)}>
      {st.pending === intent && <Spinner size="sm" color="current" />}{label}
    </Button>
  );

  return (
    <div className="kulo-modal-footer-composer" data-expanded={st.expanded ? "true" : "false"} data-target-kind={target.targetKind} onKeyDownCapture={st.expanded ? handleEscape : undefined}>
      {!st.expanded ? (
        <Button ref={triggerRef} type="button" size="sm" variant="secondary" aria-expanded={false} onPress={() => {
          onBeforeExpand?.();
          patch({ error: undefined, expanded: true });
          rt.current.onExpandChange?.(true);
        }}><KuloIcon name="message" size={14} />{t("发指令…", "Send instruction…")}</Button>
      ) : (
        <>
          <div className="kulo-modal-footer-composer-row">
            <TextField className="kulo-context-field flex-1 min-w-0" variant="secondary" aria-label={interactiveHandoff ? t("向当前接管任务发送说明", "Send a note for the current handoff") : t("向当前预览目标发送指令", "Send an instruction for the current preview")} value={st.draft} isDisabled={busy} onChange={(draft) => patch({ draft, ...(st.error ? { error: undefined } : {}) })}>
              <TextArea ref={textareaRef} variant="secondary" rows={1} className="scrollbar resize-none" placeholder={placeholder ?? (interactiveHandoff ? t("补充说明或操作结果…", "Add a note or follow-up…") : t("输入快捷指令…", "Send a quick instruction…"))} onKeyDown={onTextKeyDown} onCompositionStart={() => void (rt.current.composing = true)} onCompositionEnd={() => void (rt.current.composing = false)} />
            </TextField>
            <div className="kulo-modal-footer-composer-actions">
              {interactiveHandoff
                ? <>{sendBtn("message", "message", "secondary", t("发消息", "Send message"))}{sendBtn("resolve_handoff", "resolve", "primary", t("完成接管", "Finish handoff"), false)}</>
                : sendBtn("message", "send", "primary", t("发送", "Send"))}
              <Button type="button" size="sm" variant="ghost" isIconOnly isDisabled={busy} aria-label={t("收起指令输入", "Collapse instruction input")} onPress={() => collapse(true)}><KuloIcon name="close" size={16} /></Button>
            </div>
          </div>
          {displayedError && <p className="kulo-modal-footer-composer-feedback text-xs text-danger" role="alert">{displayedError}</p>}
        </>
      )}
      {st.status && <span className="sr-only" role="status">{st.status}</span>}
    </div>
  );
}
