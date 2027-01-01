import { createContext, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from "react";
import { Button, Spinner } from "@heroui/react";
import {
  getMessageParts, messagePartFallback, redactDeviceInvitationText,
  type ChatAttachment, type ChatDisplayItem, type ChatReplyReference,
} from "@kulo/protocol";
import { createPortal } from "react-dom";
import { useUserProfilePreferences } from "../../components/user-profile-preferences";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useVoiceWorkspace } from "../voice/voice-context";
import { useCollaboration } from "../collaboration/context";
import { bubbleActionEvents } from "./bubble-meta";
import { listenAll, useClipboardCopy } from "./message-motion";
import "./chat-ui.css";

export type ReplyDrafts = Partial<Record<string, ChatReplyReference>>;
export function messageReply(item: ChatDisplayItem, text: string, options?: { excerpt?: boolean }): ChatReplyReference | undefined {
  if (item.role !== "user" && item.role !== "assistant" && item.role !== "dispatch") return undefined;
  const snapshot = text.trim().slice(0, 8000);
  return snapshot ? { messageId: item.id, role: item.role, text: snapshot, ...(options?.excerpt ? { excerpt: true } : {}),
    ...(item.author?.name ? { authorName: item.author.name } : {}) } : undefined;
}
export function replyPreview(reply: ChatReplyReference): string {
  const text = redactDeviceInvitationText(reply.text).replace(/\s+/g, " ").trim();
  return text.length > 180 ? `${text.slice(0, 180)}…` : text;
}
export function consumeReplyDraft(drafts: ReplyDrafts, key: string, sent: ChatReplyReference | undefined): ReplyDrafts {
  if (!sent || drafts[key] !== sent) return drafts;
  const next = { ...drafts };
  delete next[key];
  return next;
}
export const restoreReplyDraft = (drafts: ReplyDrafts, key: string, reply: ChatReplyReference | undefined): ReplyDrafts =>
  reply && !drafts[key] ? { ...drafts, [key]: reply } : drafts;

const pad = (v: number) => String(v).padStart(2, "0");
export function formatMessageTime(createdAt: number | undefined, now = new Date()): { label: string; title: string; dateTime: string } | undefined {
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return undefined;
  const d = new Date(createdAt);
  if (!Number.isFinite(d.getTime())) return undefined;
  const y = d.getFullYear();
  const day = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = y === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const off = -d.getTimezoneOffset();
  const zone = `UTC${off < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  return {
    label: sameDay ? time : `${y === now.getFullYear() ? "" : `${y}-`}${day} ${time}`,
    title: `${y}-${day} ${time}:${pad(d.getSeconds())} ${zone}`,
    dateTime: d.toISOString(),
  };
}

export function MessageReply({ reply, onNavigateReply }: { reply: ChatReplyReference; onNavigateReply?: (messageId: number) => void }) {
  const { t } = useI18n();
  const { userName } = useUserProfilePreferences();
  const author = reply.role === "user" ? (userName || t("你", "You")) : reply.authorName || "Kulo";
  const preview = replyPreview(reply);
  const content = <><span className="kulo-message-reply-author">{author}</span><span className="kulo-message-reply-text">{preview}</span></>;
  return (
    <aside className="kulo-message-reply" aria-label={t("回复引用", "Reply reference")} data-source-message-id={reply.messageId}>
      {onNavigateReply ? (
        <Button variant="ghost" className="kulo-message-reply-trigger" aria-label={t(`查看原消息：${author}，${preview}`, `View original message: ${author}, ${preview}`)} onPress={() => onNavigateReply(reply.messageId)}>
          {content}
        </Button>
      ) : content}
    </aside>
  );
}

const MessageReplyContext = createContext<((excerpt: string) => void) | undefined>(undefined);
export const useMessageReply = () => useContext(MessageReplyContext);

const NON_QUOTE = "chat-code-toolbar chat-code-footer chat-playback-row artifact-header artifact-collapsed artifact-feedback artifact-error document-pager xlsx-bar message-reply message-sources message-device-source message-footer selection-quote-bar bubble-sender bubble-time personal-bot-micro-status"
  .split(" ").map((s) => `.kulo-${s}`).join(", ");
const EXCLUDED = `${NON_QUOTE}, button, input, textarea, [role="dialog"], iframe`;
const STRIP = `[aria-hidden="true"], ${NON_QUOTE}`;
const CLIP_RE = /^(?:auto|scroll|hidden|clip)$/;

interface Rect { top: number; bottom: number; left: number; right: number }
export interface SelectionQuoteBarPosition { text: string; top: number; left: number; placement: "above" | "below" }

const elOf = (n: Node | null): Element | null => (!n ? null : n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement);
const isFinePointer = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: fine)").matches;
const intersect = (a: Rect, b: Rect): Rect | null => {
  const r = { top: Math.max(a.top, b.top), bottom: Math.min(a.bottom, b.bottom), left: Math.max(a.left, b.left), right: Math.min(a.right, b.right) };
  return r.right <= r.left || r.bottom <= r.top ? null : r;
};

function resolveSelectionRect(range: Range, anchorEl: Element | null, vw: number, vh: number): Rect | null {
  let clip: Rect | null = { top: 0, left: 0, right: vw, bottom: vh };
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const body = typeof document !== "undefined" ? document.body : null;
    const docEl = typeof document !== "undefined" ? document.documentElement : null;
    for (let cur = anchorEl; cur && cur !== body && cur !== docEl && clip; cur = cur.parentElement) {
      const s = window.getComputedStyle(cur);
      const cx = CLIP_RE.test(s.overflowX || s.overflow);
      const cy = CLIP_RE.test(s.overflowY || s.overflow);
      if (!cx && !cy) continue;
      const b = cur.getBoundingClientRect();
      if (b.width || b.height) clip = intersect(clip, { top: cy ? b.top : clip.top, bottom: cy ? b.bottom : clip.bottom, left: cx ? b.left : clip.left, right: cx ? b.right : clip.right });
    }
  }
  if (!clip) return null;
  const rects = typeof range.getClientRects === "function"
    ? [...range.getClientRects()].filter((c) => c.width || c.height).map((c) => intersect(c, clip!)).filter((r): r is Rect => Boolean(r))
    : [];
  if (rects.length) {
    const minTop = Math.min(...rects.map((r) => r.top));
    const top = rects.filter((r) => r.top - minTop <= 4);
    return { top: Math.min(...top.map((r) => r.top)), bottom: Math.max(...top.map((r) => r.bottom)), left: Math.min(...top.map((r) => r.left)), right: Math.max(...top.map((r) => r.right)) };
  }
  const box = range.getBoundingClientRect();
  return !box.width && !box.height ? null : intersect(box, clip);
}

export function extractValidMessageSelection(rootEl: HTMLElement | null): SelectionQuoteBarPosition | null {
  if (!rootEl || typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !sel.anchorNode || !sel.focusNode) return null;
  if (!rootEl.contains(sel.anchorNode) || !rootEl.contains(sel.focusNode)) return null;
  const aEl = elOf(sel.anchorNode);
  const fEl = elOf(sel.focusNode);
  if (aEl?.isConnected === false || fEl?.isConnected === false || aEl?.closest(EXCLUDED) || fEl?.closest(EXCLUDED)) return null;
  const range = sel.getRangeAt(0);
  if (!rootEl.contains(range.commonAncestorContainer) || (range.startContainer && !rootEl.contains(range.startContainer)) || (range.endContainer && !rootEl.contains(range.endContainer))) return null;
  let text = sel.toString();
  if (typeof document !== "undefined") {
    const frag = range.cloneContents();
    if (frag.querySelector(STRIP)) {
      frag.querySelectorAll(STRIP).forEach((el) => el.remove());
      text = frag.textContent ?? "";
    }
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const rect = resolveSelectionRect(range, elOf(range.commonAncestorContainer) ?? aEl, vw, vh);
  if (!rect) return null;
  const left = Math.min(Math.max((rect.left + rect.right) / 2, 48), Math.max(48, vw - 48));
  return rect.top >= 48
    ? { text: trimmed, top: rect.top - 8, left, placement: "above" }
    : { text: trimmed, top: Math.min(Math.max(12, vh - 44), rect.bottom + 8), left, placement: "below" };
}

export function messageQuote(item: ChatDisplayItem): { text: string; attachments: ChatAttachment[] } {
  const parts = getMessageParts(item);
  return {
    text: parts.map(messagePartFallback).filter(Boolean).join("\n\n"),
    attachments: [...new Map(parts.flatMap((p) => ("asset" in p && p.asset ? [[p.asset.id, p.asset] as const] : []))).values()],
  };
}

interface SelectionEntry { root: RefObject<HTMLElement | null>; setBar: Dispatch<SetStateAction<SelectionQuoteBarPosition | null>> }
const entries = new Set<SelectionEntry>();
let activeEntry: SelectionEntry | null = null;
let unbindObs: (() => void) | null = null;

function clearBar() {
  activeEntry?.setBar(null);
  activeEntry = null;
}
function onSelectionChange() {
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || !sel.rangeCount || !sel.anchorNode || !sel.focusNode) return clearBar();
  const next = [...entries].find((e) => e.root.current?.contains(sel.anchorNode) && e.root.current.contains(sel.focusNode)) ?? null;
  const pos = next ? extractValidMessageSelection(next.root.current) : null;
  if (activeEntry && activeEntry !== next) activeEntry.setBar(null);
  activeEntry = next && pos ? next : null;
  next?.setBar(pos);
}
function subscribeSelection(entry: SelectionEntry): () => void {
  entries.add(entry);
  if (!unbindObs && typeof document !== "undefined" && typeof window !== "undefined") {
    unbindObs = listenAll([
      [document, "selectionchange", onSelectionChange],
      [document, "keydown", (e) => void ((e as KeyboardEvent).key === "Escape" && clearBar())],
      [window, "scroll", clearBar, true], [window, "resize", clearBar], [window, "blur", clearBar],
    ]);
  }
  return () => {
    entries.delete(entry);
    if (activeEntry === entry) activeEntry = null;
    if (!entries.size) {
      unbindObs?.();
      unbindObs = null;
    }
  };
}

export type WrapBubble = (content: ReactNode, copyText: string, last: boolean) => ReactNode;

export function MessageActionTarget({ role, children, bubbleName, copyText, timestamp, actions, persistent, onInteract }: {
  role: ChatDisplayItem["role"]; children: ReactNode; bubbleName?: string; copyText?: string;
  timestamp?: ReturnType<typeof formatMessageTime>; actions?: ReactNode; persistent?: boolean;
  onInteract?: (e: { currentTarget: EventTarget & HTMLElement; target: EventTarget }) => void;
}) {
  const [error, setError] = useState("");
  const { copied, copy } = useClipboardCopy(setError);
  return (
    <div className="kulo-message-with-actions" data-role={role} {...(bubbleName ? bubbleActionEvents : undefined)}>
      {children}
      {(timestamp || copyText || actions) && (
        <div className="kulo-message-footer" data-persistent={error || persistent ? true : undefined}>
          {bubbleName && <span className="kulo-bubble-by">{bubbleName}</span>}
          {timestamp && <time className="kulo-message-timestamp" dateTime={timestamp.dateTime} title={timestamp.title}>{timestamp.label}</time>}
          {(copyText || actions) && (
            <div className="kulo-message-actions" onPointerDownCapture={onInteract} onFocusCapture={onInteract}>
              {copyText && <Button size="sm" variant="ghost" className="kulo-message-action" aria-label={tr("复制消息", "Copy message")} onPress={() => {
                setError("");
                copy(copyText);
              }}><KuloIcon name="copy" size={12} />{copied ? tr("已复制", "Copied") : tr("复制", "Copy")}</Button>}
              {actions}
              {error && <span className="kulo-message-action-error" role="status">{error}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MessageActions({ item, children, onReply, onSideQuestion, showFooter = true, bubbleName }: {
  item: ChatDisplayItem; children: ReactNode | ((wrapBubble: WrapBubble) => ReactNode); onReply?: (reply: ChatReplyReference) => void;
  onSideQuestion?: (input: { quoteSnippet: string; sourceMessageId?: number }) => void; showFooter?: boolean; bubbleName?: string;
}) {
  useI18n();
  const voice = useVoiceWorkspace();
  const { discussionAction } = useCollaboration();
  const discussion = onReply && showFooter ? discussionAction?.(item) : undefined;
  const root = useRef<HTMLDivElement>(null);
  const selRef = useRef("");
  const [error, setError] = useState("");
  const [bar, setBar] = useState<SelectionQuoteBarPosition | null>(null);
  const quote = useMemo(() => messageQuote(item), [item]);
  const speechKey = `${item.role}:${item.id}:${quote.text}`;
  const speech = voice?.speech?.key === speechKey ? voice.speech : null;
  const quotable = item.role === "user" || item.role === "assistant" || item.role === "dispatch";
  const ts = quotable ? formatMessageTime(item.createdAt) : undefined;
  const canSide = Boolean(onSideQuestion && quotable);
  const onQuote = useMemo(() => (onReply && quotable ? (excerpt: string) => {
    const reply = messageReply(item, excerpt, { excerpt: true });
    if (reply) onReply(reply);
  } : undefined), [quotable, item, onReply]);

  useEffect(() => {
    if ((!onQuote && !canSide) || !isFinePointer()) return setBar(null);
    return subscribeSelection({ root, setBar });
  }, [onQuote, canSide]);

  const remember = (e: { currentTarget: EventTarget & HTMLElement; target: EventTarget }) => {
    if (e.currentTarget.contains(e.target as Node)) selRef.current = extractValidMessageSelection(root.current)?.text ?? "";
  };
  const useSel = (fn: (s: string) => void) => {
    if (!bar) return;
    const s = bar.text;
    setBar(null);
    window.getSelection()?.removeAllRanges();
    fn(s);
  };
  const phase = speech?.phase;
  const actions = showFooter && quote.text && (
    <>
      {item.role === "assistant" && voice?.snapshot?.tts.enabled && (
        <Button
          size="sm" variant="ghost" className="kulo-message-action" aria-busy={phase === "loading" || undefined}
          aria-label={phase === "loading" ? tr("取消朗读", "Cancel reading") : phase === "playing" ? tr("停止朗读", "Stop reading") : tr("朗读消息", "Read message aloud")}
          isDisabled={!voice.connected || voice.call.active}
          onPress={() => {
            if (speech && phase !== "error") return voice.stopSpeech();
            setError("");
            void voice.speak(quote.text, speechKey).catch((f: unknown) => setError(f instanceof Error ? f.message : tr("朗读失败，请重试", "Unable to read aloud. Please retry.")));
          }}
        >
          {phase === "loading" ? <Spinner size="sm" className="kulo-message-action-icon" /> : <KuloIcon name="speaker" size={12} className="kulo-message-action-icon" />}
          {phase === "loading" ? tr("取消", "Cancel") : phase === "playing" ? tr("停止", "Stop") : phase === "error" ? tr("重试朗读", "Retry reading") : tr("朗读", "Read aloud")}
        </Button>
      )}
      {onReply && messageReply(item, quote.text) && (
        <Button size="sm" variant="ghost" className="kulo-message-action" aria-label={tr("回复消息", "Reply to message")} onPress={() => {
          const r = messageReply(item, selRef.current || quote.text, { excerpt: Boolean(selRef.current) });
          if (r) onReply(r);
        }}>{tr("回复", "Reply")}</Button>
      )}
      {discussion && <Button size="sm" variant="ghost" className="kulo-message-action"
        onPress={() => discussion.open(selRef.current)}>{discussion.label}</Button>}
      {(error || speech?.error) && <span className="kulo-message-action-error" role="status">{error || speech?.error}</span>}
    </>
  );

  // Selection and reply identity span the message. Only its last block owns the message-wide actions.
  const wrap: WrapBubble = (content, text, last) => (
    <MessageActionTarget role={item.role} bubbleName={bubbleName} copyText={showFooter ? text : undefined}
      timestamp={showFooter && last ? ts : undefined} actions={last && actions}
      persistent={last && Boolean(error || speech)} onInteract={last ? remember : undefined}>
      {content}
    </MessageActionTarget>
  );

  return (
    <MessageReplyContext.Provider value={onQuote}>
      <div ref={root} className="w-full min-w-0">
        {typeof children === "function" ? children(wrap) : wrap(children, quote.text, true)}
        {bar && (onQuote || canSide) && typeof document !== "undefined" && createPortal(
          <div className="kulo-selection-quote-bar" data-placement={bar.placement} role="toolbar" aria-label={tr("引用选中内容", "Quote selection")} style={{ top: bar.top, left: bar.left }} onPointerDown={(e) => e.preventDefault()}>
            {onQuote && <Button size="sm" variant="secondary" aria-label={tr("引用选中文本", "Quote selected text")} onPress={() => useSel(onQuote)}>{tr("引用", "Quote")}</Button>}
            {discussion && item.role === "assistant" && <Button size="sm" variant="secondary"
              onPress={() => useSel(discussion.open)}>{discussion.label}</Button>}
            {canSide && onSideQuestion && (
              <Button size="sm" variant="secondary" aria-label={tr("支线追问选中文本", "Ask side question about selected text")} onPress={() => useSel((quoteSnippet) => onSideQuestion({ quoteSnippet, ...(item.id > 0 ? { sourceMessageId: item.id } : {}) }))}>
                {tr("支线追问", "Side question")}
              </Button>
            )}
          </div>,
          document.body,
        )}
      </div>
    </MessageReplyContext.Provider>
  );
}
