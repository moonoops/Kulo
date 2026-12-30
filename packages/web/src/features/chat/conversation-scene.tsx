import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Alert, Button, Chip, Disclosure, Dropdown, Label, Skeleton, toast, Tooltip } from "@heroui/react";
import { previewText, getMessageParts, isLegacyRelayDisplayText, type ChatDisplayItem, type FriendlyErrorDescriptor } from "@kulo/protocol";
import { useFocusVisible } from "react-aria";
import { translate as t, useI18n } from "../../kulo-i18n";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { useKeyedAction } from "../../lib/async-hooks";
import { KuloIcon } from "../../kulo-icon";
import { getReducedContentMotion, listenAll, useClipboardCopy, useReducedContentMotion } from "./message-motion";
import { chatDeliveryLabel, legacyInvitationCode, legacyMentionCode, type ChatViewItem, type PendingSubmissionBackup, type SubmissionState } from "./reliable-outbox";
import { ReplySourceAction } from "./reply-status";
import "./chat-ui.css";
import "./conversation-outline.css";
import "./conversation-welcome.css";

export const TRANSIENT_DELIVERY_DELAY_MS = 2000;
const isTransient = (state: SubmissionState | undefined, connected: boolean) => connected && (state === "queued" || state === "sending");
const hidden = (state: SubmissionState | undefined, createdAt: number | undefined, connected: boolean, now: number) =>
  isTransient(state, connected) && (createdAt !== undefined ? now - createdAt : 0) < TRANSIENT_DELIVERY_DELAY_MS;

export const visibleChatDeliveryLabel = (item: ChatViewItem, connected: boolean, now: number) => {
  const label = chatDeliveryLabel(item);
  return !label || hidden(item.clientSubmission?.state, item.createdAt, connected, now) ? undefined : label;
};
export const visibleTaskSubmissionStatus = (sub: PendingSubmissionBackup | undefined, connected: boolean, now: number) =>
  !sub || hidden(sub.state, sub.createdAt, connected, now) ? undefined
    : sub.state === "sending" ? t("发送中", "Sending") : sub.state === "queued" ? t("待发送", "Queued") : t("待确认", "Awaiting confirmation");
export function nextTransientDeliveryRevealMs(entries: readonly { state?: SubmissionState; createdAt?: number }[], connected: boolean, now: number): number | undefined {
  const rems = connected ? entries.filter((e) => isTransient(e.state, true) && e.createdAt !== undefined).map((e) => e.createdAt! + TRANSIENT_DELIVERY_DELAY_MS - now).filter((r) => r > 0) : [];
  return rems.length ? Math.min(...rems) : undefined;
}
export function useDeliveryStatusClock(entries: readonly { state?: SubmissionState; createdAt?: number }[], connected: boolean): number {
  const [, setTick] = useState(0);
  const now = Date.now();
  const delay = nextTransientDeliveryRevealMs(entries, connected, now);
  useEffect(() => {
    if (delay === undefined) return;
    const timer = window.setTimeout(() => setTick((v) => v + 1), delay);
    return () => window.clearTimeout(timer);
  }, [delay]);
  return now;
}

export function FailedMessageActions(p: {
  item: ChatViewItem; status: string; backup?: PendingSubmissionBackup; outboxReady: boolean; editing: boolean;
  onRetry: (b: PendingSubmissionBackup) => void | Promise<unknown>; onEdit: (b: PendingSubmissionBackup) => void;
  onDelete?: (b: PendingSubmissionBackup) => Promise<void>;
}) {
  const { t } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const { run, busy, error, setError } = useKeyedAction();
  const { backup, onDelete } = p;
  const icon = <KuloIcon name="error" size={20} strokeWidth={2} className="size-5 text-danger" />;
  if (!backup) return <span className="kulo-chat-send-failure" title={p.status} role="img" aria-label={p.status}>{icon}</span>;
  const preview = p.item.text.trim() || p.item.attachments?.[0]?.name || t("附件消息", "Attachment message");
  const name = preview.slice(0, 24);
  const label = t(`发送失败：${name}`, `Sending failed: ${name}`);
  const canRetry = backup.errorCode !== "request_intent_conflict" && backup.errorCode !== legacyInvitationCode && backup.errorCode !== legacyMentionCode;
  const resend = t("重发", "Resend"), edit = t("编辑", "Edit"), remove = t("删除", "Delete");
  return (
    <span className="kulo-chat-send-failure">
      <span role="alert" className="sr-only">{p.status}</span>
      <Dropdown>
        <Button isIconOnly size="sm" variant="ghost" isDisabled={!!busy} aria-label={label}>{icon}</Button>
        <Dropdown.Popover placement="bottom end" className="max-w-64">
          <div className="break-words px-3 py-2 text-xs text-muted">{backup.error || p.status}</div>
          <Dropdown.Menu className="kulo-navigation-menu" aria-label={label} onAction={key => {
            if (key === "retry") void run("retry", async () => p.onRetry(backup), { onError: msg => toast.danger(msg) });
            if (key === "edit") p.onEdit(backup);
            if (key === "delete") setConfirm(true);
          }}>
            {canRetry && <Dropdown.Item id="retry" textValue={resend} isDisabled={!p.outboxReady || p.editing} className="kulo-navigation-menu-item">
              <KuloIcon name="refresh" size={16} /><Label className="kulo-navigation-menu-label">{resend}</Label>
            </Dropdown.Item>}
            <Dropdown.Item id="edit" textValue={edit} className="kulo-navigation-menu-item">
              <KuloIcon name="edit" size={16} /><Label className="kulo-navigation-menu-label">{edit}</Label>
            </Dropdown.Item>
            {onDelete && <Dropdown.Item id="delete" textValue={remove} className="kulo-navigation-menu-item text-danger">
              <KuloIcon name="delete" size={16} /><Label className="kulo-navigation-menu-label">{remove}</Label>
            </Dropdown.Item>}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
      {confirm && onDelete && <ConfirmDialog open title={t("删除这条未发送的消息？", "Delete this unsent message?")}
        description={<><p className="truncate">{preview}</p>{error && <span role="alert" className="text-danger">{error}</span>}</>}
        confirmLabel={remove} isPending={busy === "delete"} isKeyboardDismissDisabled={false}
        onCancel={() => { setError(undefined); setConfirm(false); }}
        onConfirm={() => void run("delete", () => onDelete(backup), { onSuccess: () => setConfirm(false) })} />}
    </span>
  );
}

export function UserDeliveryStatus(p: {
  item: ChatViewItem; status: string; outboxReady: boolean; isLastPaused: boolean;
  resumingPaused: boolean; liveBusy: boolean; onResumePaused: () => void;
}) {
  return (
    <div className="flex max-w-full flex-wrap items-center justify-end gap-1.5 text-xs text-muted">
      <span role="status">{p.status}</span>
      {p.item.delivery === "paused" && p.isLastPaused && <Button size="sm" variant="secondary" isPending={p.resumingPaused} isDisabled={!p.outboxReady || p.liveBusy || p.resumingPaused} onPress={p.onResumePaused}>{t("继续处理", "Resume")}</Button>}
    </div>
  );
}

export function KuloTurnErrorCard({ descriptor, modelId, retrying, onRetry, onOpenModelSettings, onDismiss, connected = true, sourceMessageId, onNavigateReply, notice }: {
  descriptor: FriendlyErrorDescriptor; modelId?: string; retrying: boolean;
  connected?: boolean; sourceMessageId?: number; onNavigateReply?: (id: number) => void; notice?: ChatDisplayItem;
  onRetry: () => void; onOpenModelSettings?: () => void; onDismiss: () => void;
}) {
  useI18n();
  const { copied, copy } = useClipboardCopy((msg) => toast.danger(msg), 1600);
  return (
    <Alert status="danger" className="flex flex-col gap-3">
      <div className="flex w-full items-start gap-3">
        <Alert.Indicator />
        <Alert.Content className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Alert.Title className="font-semibold">{descriptor.title}</Alert.Title>
            {descriptor.statusCode !== undefined && <Chip size="sm" variant="soft" color="danger" className="font-mono">HTTP {descriptor.statusCode}</Chip>}
            {modelId && <Chip size="sm" variant="soft" className="font-mono">{modelId}</Chip>}
          </div>
          <Alert.Description>{descriptor.hint}</Alert.Description>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {descriptor.retryable && (
              <Button size="sm" variant="secondary" isPending={retrying} isDisabled={!connected || retrying} onPress={onRetry}>
                <KuloIcon name="refresh" size={16} />{retrying ? t("正在重试…", "Retrying…") : descriptor.kind === "turn_limit" ? t("继续生成", "Continue generating") : t("重试", "Retry")}
              </Button>
            )}
            {descriptor.suggestModelSettings && onOpenModelSettings && <Button size="sm" variant="tertiary" onPress={onOpenModelSettings}>{t("前往模型设置", "Open model settings")}</Button>}
            <ReplySourceAction notice={notice} sourceMessageId={sourceMessageId ?? notice?.meta?.sourceMessageId} onNavigateReply={onNavigateReply} />
            <Button size="sm" variant="ghost" onPress={onDismiss}>{t("关闭", "Close")}</Button>
          </div>
          {descriptor.rawDetail && (
            <Disclosure className="mt-1 w-full">
              <Disclosure.Heading>
                <Disclosure.Trigger className="flex items-center gap-1.5 py-1 text-xs font-medium text-muted hover:text-foreground">
                  <Disclosure.Indicator />{t("查看原始诊断信息", "View diagnostic details")}
                </Disclosure.Trigger>
              </Disclosure.Heading>
              <Disclosure.Content>
                <Disclosure.Body className="mt-1 rounded-xl border border-border bg-surface p-2.5">
                  <div className="mb-1.5 flex justify-end">
                    <Button size="sm" variant="ghost" onPress={() => descriptor.rawDetail && copy(descriptor.rawDetail)}>
                      <KuloIcon name={copied ? "check" : "copy"} size={14} />{copied ? t("已复制", "Copied") : t("复制", "Copy")}
                    </Button>
                  </div>
                  <pre className="scrollbar max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-xs text-muted">{descriptor.rawDetail}</pre>
                </Disclosure.Body>
              </Disclosure.Content>
            </Disclosure>
          )}
        </Alert.Content>
        <Button isIconOnly size="sm" variant="ghost" aria-label={t("关闭错误提示", "Dismiss error")} onPress={onDismiss}><KuloIcon name="close" size={16} /></Button>
      </div>
    </Alert>
  );
}

export interface ConversationTurn { id: number; label: string; preview: string }
export const TURN_SCROLL_PADDING = 24;
export const isConversationTurn = (item: ChatDisplayItem) => item.role === "user" && !(!item.requestId && isLegacyRelayDisplayText(item.text));
export const conversationTurnId = (topicId: string, messageId: number) => `kulo-chat-turn-${encodeURIComponent(topicId)}-${messageId}`;

const FALLBACK_LABELS: Record<string, readonly [string, string]> = { image: ["图片", "Image"], audio: ["语音", "Voice"], video: ["视频", "Video"], file: ["文件", "File"] };
const truncate = (s: string, len: number) => (s.length > len ? `${s.slice(0, len).trimEnd()}…` : s);

function messagePreview(item: ChatDisplayItem): string {
  const parts = getMessageParts(item);
  const text = parts.flatMap((p) => (
    p.type === "markdown" ? [p.text] : p.type === "code" ? [p.code] : p.type === "ui" || p.type === "mcp-app" ? [p.fallbackText]
      : p.type === "device-invitation" ? [t(`邀请设备加入 ${p.hubName}`, `Invite a device to ${p.hubName}`)] : p.caption ? [p.caption] : []
  )).join("\n");
  if (text.trim()) return previewText(text);
  return parts.flatMap((p) => (FALLBACK_LABELS[p.type] ? [("asset" in p && p.asset?.name) || t(...FALLBACK_LABELS[p.type]!)] : [])).join(" · ");
}

export function buildConversationTurns(messages: ChatDisplayItem[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  const byMessage = new Map<number, ConversationTurn>();
  for (const item of messages) {
    if (isConversationTurn(item)) {
      const turn = { id: item.id, label: truncate(messagePreview(item), 64) || t("消息", "Message"), preview: "" };
      turns.push(turn);
      byMessage.set(item.id, turn);
    } else if (item.role === "assistant") {
      const turn = item.workspaceSourceMessageId ? byMessage.get(item.workspaceSourceMessageId) : turns.at(-1);
      if (turn && !turn.preview) turn.preview = truncate(messagePreview(item), 180);
    }
  }
  return turns;
}

export function activeConversationTurn(anchors: Array<{ id: number; top: number }>, scrollTop: number, viewportHeight: number, scrollHeight: number): number | undefined {
  if (!anchors.length) return undefined;
  if (scrollHeight - scrollTop - viewportHeight <= 2) return anchors.at(-1)!.id;
  const readingLine = scrollTop + TURN_SCROLL_PADDING + 1;
  let active = anchors[0]!.id;
  for (const anchor of anchors) {
    if (anchor.top > readingLine) break;
    active = anchor.id;
  }
  return active;
}

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const nodeTop = (node: HTMLElement, scroll: HTMLElement) => node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientTop + scroll.scrollTop;

export function ConversationOutline({ turns, topicId, scrollRef, onNavigate }: {
  turns: ConversationTurn[]; topicId: string; scrollRef: RefObject<HTMLDivElement | null>; onNavigate: () => void;
}) {
  useI18n();
  const [st, setSt] = useState<{ active?: number; hovered?: number; focused?: number; preview?: number; scrollable: boolean; scrolling: boolean }>(
    () => ({ active: turns.at(-1)?.id, scrollable: false, scrolling: false }),
  );
  const patch = (p: Partial<typeof st>) => setSt((c) => ({ ...c, ...p }));
  const listRef = useRef<HTMLDivElement>(null), buttons = useRef(new Map<number, HTMLButtonElement>());
  const reducedMotion = useReducedContentMotion();
  const { isFocusVisible } = useFocusVisible();
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || turns.length < 2) return patch({ scrollable: false, scrolling: false });
    const s = {
      overflow: false, reading: false, lastInput: -Infinity, prevTop: scroll.scrollTop, measure: true, frame: 0,
      anchors: [] as Array<{ id: number; top: number }>,
      idle: undefined as ReturnType<typeof setTimeout> | undefined,
      resize: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    const updateActive = () => {
      s.frame = 0;
      if (s.measure) {
        s.anchors = turns.flatMap((turn) => {
          const node = document.getElementById(conversationTurnId(topicId, turn.id));
          return node && scroll.contains(node) ? [{ id: turn.id, top: nodeTop(node, scroll) }] : [];
        });
        s.measure = false;
      }
      patch({ active: activeConversationTurn(s.anchors, scroll.scrollTop, scroll.clientHeight, scroll.scrollHeight) });
    };
    const schedule = () => void (!s.frame && (s.frame = requestAnimationFrame(updateActive)));
    const measureOverflow = () => {
      s.overflow = scroll.scrollHeight - scroll.clientHeight > 2;
      if (!s.overflow) {
        s.reading = false;
        clearTimeout(s.idle);
      }
      setSt((c) => ({ ...c, scrollable: s.overflow, scrolling: s.overflow ? c.scrolling : false }));
    };
    const mark = () => void (s.lastInput = performance.now());
    const unbind = listenAll([
      [scroll, "wheel", ((e: WheelEvent) => void (e.deltaY && mark())) as EventListener, { passive: true }],
      [scroll, "touchmove", mark, { passive: true }],
      [scroll, "pointerdown", ((e: PointerEvent) => void (e.button === 0 && mark())) as EventListener, { passive: true }],
      [scroll, "pointermove", ((e: PointerEvent) => void (e.buttons === 1 && mark())) as EventListener, { passive: true }],
      [scroll, "keydown", ((e: KeyboardEvent) => {
        if (!(e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) && SCROLL_KEYS.has(e.key)) mark();
      }) as EventListener],
      [scroll, "scroll", () => {
        schedule();
        const moved = s.prevTop !== scroll.scrollTop;
        s.prevTop = scroll.scrollTop;
        const active = performance.now() - s.lastInput < 700 || (s.reading && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight > 2);
        if (!moved || !s.overflow || !active) return;
        s.reading = true;
        setSt((c) => (c.scrolling ? c : { ...c, scrolling: true }));
        clearTimeout(s.idle);
        s.idle = setTimeout(() => {
          s.reading = false;
          patch({ scrolling: false });
        }, 1000);
      }, { passive: true }],
    ]);
    const observer = new ResizeObserver(() => {
      measureOverflow();
      if (s.resize !== undefined) return;
      s.resize = setTimeout(() => {
        s.resize = undefined;
        s.measure = true;
        schedule();
      }, 180);
    });
    observer.observe(scroll);
    if (scroll.firstElementChild) observer.observe(scroll.firstElementChild);
    measureOverflow();
    schedule();
    return () => {
      clearTimeout(s.idle);
      clearTimeout(s.resize);
      cancelAnimationFrame(s.frame);
      observer.disconnect();
      unbind();
    };
  }, [scrollRef, topicId, turns]);
  const has = (id?: number) => (id !== undefined && turns.some((x) => x.id === id) ? id : undefined);
  const currentId = has(st.active) ?? turns.at(-1)?.id, hoveredId = has(st.hovered), focusedId = has(st.focused);
  const visible = st.scrollable && (st.scrolling || hoveredId !== undefined || (focusedId !== undefined && isFocusVisible) || has(st.preview) !== undefined);
  const emphasized = turns.findIndex((x) => x.id === (hoveredId ?? focusedId ?? currentId));
  useLayoutEffect(() => {
    const list = listRef.current, id = focusedId ?? currentId, btn = id === undefined ? undefined : buttons.current.get(id);
    if (!visible || !list || !btn || hoveredId !== undefined) return;
    const row = btn.getBoundingClientRect(), vp = list.getBoundingClientRect();
    if (row.top < vp.top || row.bottom > vp.bottom) {
      list.scrollTo({ top: list.scrollTop + row.top - vp.top - (list.clientHeight - row.height) / 2, behavior: reducedMotion ? "instant" : "smooth" });
    }
  }, [currentId, focusedId, hoveredId, reducedMotion, turns.length, visible]);
  const navigate = (turn: ConversationTurn) => {
    const scroll = scrollRef.current, node = document.getElementById(conversationTurnId(topicId, turn.id));
    if (!scroll || !node || !scroll.contains(node)) return;
    const top = Math.max(0, Math.min(scroll.scrollHeight - scroll.clientHeight, nodeTop(node, scroll) - TURN_SCROLL_PADDING));
    if (Math.abs(top - scroll.scrollTop) < 1) return;
    onNavigate();
    scroll.scrollTo({ top, behavior: reducedMotion || getReducedContentMotion() ? "instant" : "smooth" });
  };
  if (turns.length < 2) return null;
  return (
    <nav className="kulo-chat-outline" aria-label={t("对话分段", "Conversation sections")} data-visible={visible || undefined} aria-hidden={!visible} inert={!visible}>
      <div ref={listRef} className="kulo-chat-outline-list">
        {turns.map((turn, index) => {
          const dist = Math.min(Math.abs(index - emphasized), 4);
          return (
            <Tooltip key={turn.id} delay={180} closeDelay={80} onOpenChange={(open) => setSt((c) => ({ ...c, preview: open ? turn.id : c.preview === turn.id ? undefined : c.preview }))}>
              <Button
                ref={(node) => void (node ? buttons.current.set(turn.id, node) : buttons.current.delete(turn.id))}
                type="button" isIconOnly variant="ghost" size="sm" className="kulo-chat-outline-step"
                aria-label={t(`第 ${index + 1} 段：${turn.label}`, `Section ${index + 1}: ${turn.label}`)}
                aria-current={turn.id === currentId ? "location" : undefined} aria-controls={conversationTurnId(topicId, turn.id)}
                excludeFromTabOrder={!visible || turn.id !== (focusedId ?? currentId)}
                style={{ "--outline-scale": 1 - dist * 0.19, "--outline-opacity": 0.6 - dist * 0.09 } as CSSProperties}
                onHoverStart={() => patch({ hovered: turn.id })} onHoverEnd={() => patch({ hovered: undefined })}
                onFocus={() => patch({ focused: turn.id, hovered: undefined })} onBlur={() => patch({ focused: undefined })}
                onPress={() => navigate(turn)}
                onKeyDown={(e) => {
                  const target = e.key === "ArrowUp" ? index - 1 : e.key === "ArrowDown" ? index + 1 : e.key === "Home" ? 0 : e.key === "End" ? turns.length - 1 : undefined;
                  if (target === undefined) return;
                  e.preventDefault();
                  patch({ hovered: undefined });
                  const next = turns[Math.max(0, Math.min(turns.length - 1, target))];
                  if (next) buttons.current.get(next.id)?.focus({ preventScroll: true });
                }}
              ><span className="kulo-chat-outline-tick" aria-hidden="true" /></Button>
              <Tooltip.Content placement="left" offset={10} className="kulo-chat-outline-preview">
                <p className="kulo-chat-outline-title">{turn.label}</p>
                {turn.preview && <p className="kulo-chat-outline-excerpt">{turn.preview}</p>}
              </Tooltip.Content>
            </Tooltip>
          );
        })}
      </div>
    </nav>
  );
}

export interface RecommendedTask { id: string; title: string; prompt: string }
export const EMPTY_RECOMMENDED_TASKS: readonly RecommendedTask[] = [];
export function RecommendedTasks({ tasks = EMPTY_RECOMMENDED_TASKS, onChoose }: { tasks?: readonly RecommendedTask[]; onChoose: (task: RecommendedTask) => void }) {
  useI18n();
  return tasks.length ? (
    <div className="kulo-recommended-tasks" aria-label={t("推荐任务", "Suggested tasks")}>
      {tasks.map((task) => <Button key={task.id} variant="secondary" size="sm" className="whitespace-normal" onPress={() => onChoose(task)}>{task.title}</Button>)}
    </div>
  ) : null;
}

export const shouldCenterConversation = ({ empty, ready, sameConversation, wasCentered }: {
  empty: boolean; ready: boolean; sameConversation: boolean; wasCentered: boolean;
}): boolean => empty && (ready || (sameConversation && wasCentered));

const wordmarkUrl = new URL("./kulo-wordmark.svg", import.meta.url).href;

export function ConversationScene({ conversationKey, empty, ready, transcript, composer, welcomeTitle, recommendations = EMPTY_RECOMMENDED_TASKS, onChooseRecommendation }: {
  conversationKey: string; empty: boolean; ready: boolean; transcript: ReactNode; composer: ReactNode;
  welcomeTitle?: string;
  recommendations?: readonly RecommendedTask[]; onChooseRecommendation: (task: RecommendedTask) => void;
}) {
  useI18n();
  const reduced = useReducedContentMotion(), sceneRef = useRef<HTMLDivElement>(null), composerRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null), headingRef = useRef<HTMLDivElement>(null);
  const prevRef = useRef<{ key: string; centered: boolean; top: number } | undefined>(undefined);
  const [departure, setDeparture] = useState<string>(), [loadingKey, setLoadingKey] = useState<string>();
  useEffect(() => {
    setLoadingKey(undefined);
    if (ready) return;
    const timer = setTimeout(() => setLoadingKey(conversationKey), 180);
    return () => clearTimeout(timer);
  }, [conversationKey, ready]);
  const sameConversation = prevRef.current?.key === conversationKey;
  const hasWordmark = welcomeTitle === undefined;
  const centered = shouldCenterConversation({ empty, ready, sameConversation, wasCentered: Boolean(prevRef.current?.centered) });
  const departing = departure === conversationKey && !reduced;
  useLayoutEffect(() => {
    const scene = sceneRef.current, capsule = composerRef.current;
    if (!scene || !capsule) return;
    const before = prevRef.current;
    const measure = () => {
      if (!centered) return;
      const [sh, ch] = [scene.clientHeight, capsule.offsetHeight];
      const room = Math.max(0, sh - ch);
      if (hasWordmark) headingRef.current?.style.setProperty("--kulo-intro-room", `${room}px`);
      const heading = headingRef.current?.offsetHeight ?? 0;
      const targetTop = hasWordmark ? (room + heading) / 2 : Math.max(heading + 32, sh * 0.44 - ch / 2);
      capsule.style.setProperty("--kulo-intro-offset", `${Math.min(0, targetTop - room)}px`);
      prevRef.current = { key: conversationKey, centered: true, top: capsule.getBoundingClientRect().top };
    };
    const animations: Animation[] = [];
    let finishTimer: ReturnType<typeof setTimeout> | undefined;
    if (centered) {
      setDeparture(undefined);
      measure();
    } else {
      prevRef.current = { key: conversationKey, centered: false, top: capsule.getBoundingClientRect().top };
      if (before?.key === conversationKey && before.centered && !empty && !reduced && !getReducedContentMotion() && typeof capsule.animate === "function") {
        setDeparture(conversationKey);
        animations.push(capsule.animate([{ transform: `translateY(${before.top - capsule.getBoundingClientRect().top}px)` }, { transform: "translateY(0)" }], { duration: 360, easing: "cubic-bezier(.22,.61,.36,1)" }));
        if (transcriptRef.current) animations.push(transcriptRef.current.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, delay: 120, fill: "backwards", easing: "ease-out" }));
        finishTimer = setTimeout(() => setDeparture((cur) => (cur === conversationKey ? undefined : cur)), 360);
      } else setDeparture(undefined);
    }
    const observer = new ResizeObserver(measure);
    for (const el of [scene, capsule, headingRef.current]) if (el) observer.observe(el);
    return () => {
      observer.disconnect();
      clearTimeout(finishTimer);
      animations.forEach((a) => a.cancel());
    };
  }, [conversationKey, centered, empty, reduced, hasWordmark]);

  return (
    <div ref={sceneRef} className="kulo-conversation-scene" data-intro={centered || undefined} data-wordmark={(hasWordmark && (centered || departing)) || undefined}>
      <div ref={transcriptRef} className="kulo-conversation-transcript" data-kulo-navigation-key={conversationKey} data-kulo-navigation="content" data-kulo-navigation-ready={ready} aria-busy={!ready || undefined}>
        {!ready && loadingKey === conversationKey && (
          <div className="kulo-conversation-loading" role="status" aria-label={t("加载对话", "Loading conversation")}>
            <Skeleton animationType="none" className="h-9 w-2/5 self-end rounded-2xl" />
            <Skeleton animationType="none" className="h-3 w-4/5 rounded" />
            <Skeleton animationType="none" className="h-3 w-3/5 rounded" />
          </div>
        )}
        <div className="kulo-conversation-history" hidden={!ready}>{transcript}</div>
      </div>
      <div ref={composerRef} className="kulo-conversation-composer">
        {(centered || departing) && (
          <div ref={headingRef} className="kulo-conversation-welcome" data-kulo-navigation-key={conversationKey} data-exiting={!centered || undefined} aria-hidden={!centered || undefined}>
            <h2 className="kulo-page-title">
              {welcomeTitle ?? <img className="kulo-conversation-wordmark" src={wordmarkUrl} alt="KULO.DEV" draggable={false} />}
            </h2>
          </div>
        )}
        {composer}
        {(centered || departing) && recommendations.length > 0 && (
          <div className="kulo-conversation-recommendations" data-exiting={!centered || undefined} inert={!centered || undefined}>
            <RecommendedTasks tasks={recommendations} onChoose={onChooseRecommendation} />
          </div>
        )}
      </div>
    </div>
  );
}
