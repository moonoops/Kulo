import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { Button, Tooltip } from "@heroui/react";
import { useFocusVisible } from "react-aria";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { activeConversationTurn, conversationTurnId, TURN_SCROLL_PADDING, type ConversationTurn } from "./conversation-outline-model";
import { getReducedContentMotion, listenAll, useReducedContentMotion } from "./use-content-motion";
import "./conversation-outline.css";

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
  const listRef = useRef<HTMLDivElement>(null);
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const reducedMotion = useReducedContentMotion();
  const { isFocusVisible } = useFocusVisible();

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || turns.length < 2) return patch({ scrollable: false, scrolling: false });
    const s = { overflow: false, reading: false, lastInput: -Infinity, prevTop: scroll.scrollTop, measure: true, frame: 0, anchors: [] as Array<{ id: number; top: number }>, idle: undefined as ReturnType<typeof setTimeout> | undefined, resize: undefined as ReturnType<typeof setTimeout> | undefined };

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
    const schedule = () => { if (!s.frame) s.frame = requestAnimationFrame(updateActive); };
    const measureOverflow = () => {
      s.overflow = scroll.scrollHeight - scroll.clientHeight > 2;
      if (!s.overflow) {
        s.reading = false;
        clearTimeout(s.idle);
      }
      setSt((c) => ({ ...c, scrollable: s.overflow, scrolling: s.overflow ? c.scrolling : false }));
    };
    const mark = () => { s.lastInput = performance.now(); };
    const unbind = listenAll([
      [scroll, "wheel", ((e: WheelEvent) => { if (e.deltaY) mark(); }) as EventListener, { passive: true }],
      [scroll, "touchmove", mark, { passive: true }],
      [scroll, "pointerdown", ((e: PointerEvent) => { if (e.button === 0) mark(); }) as EventListener, { passive: true }],
      [scroll, "pointermove", ((e: PointerEvent) => { if (e.buttons === 1) mark(); }) as EventListener, { passive: true }],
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

  const has = (id?: number) => (id !== undefined && turns.some((t) => t.id === id) ? id : undefined);
  const currentId = has(st.active) ?? turns.at(-1)?.id;
  const hoveredId = has(st.hovered);
  const focusedId = has(st.focused);
  const visible = st.scrollable && (st.scrolling || hoveredId !== undefined || (focusedId !== undefined && isFocusVisible) || has(st.preview) !== undefined);
  const emphasized = turns.findIndex((t) => t.id === (hoveredId ?? focusedId ?? currentId));

  useLayoutEffect(() => {
    const list = listRef.current;
    const id = focusedId ?? currentId;
    const btn = id === undefined ? undefined : buttons.current.get(id);
    if (!visible || !list || !btn || hoveredId !== undefined) return;
    const row = btn.getBoundingClientRect();
    const vp = list.getBoundingClientRect();
    if (row.top < vp.top || row.bottom > vp.bottom) {
      list.scrollTo({ top: list.scrollTop + row.top - vp.top - (list.clientHeight - row.height) / 2, behavior: reducedMotion ? "instant" : "smooth" });
    }
  }, [currentId, focusedId, hoveredId, reducedMotion, turns.length, visible]);

  const navigate = (turn: ConversationTurn) => {
    const scroll = scrollRef.current;
    const node = document.getElementById(conversationTurnId(topicId, turn.id));
    if (!scroll || !node || !scroll.contains(node)) return;
    const top = Math.max(0, Math.min(scroll.scrollHeight - scroll.clientHeight, nodeTop(node, scroll) - TURN_SCROLL_PADDING));
    if (Math.abs(top - scroll.scrollTop) < 1) return;
    onNavigate();
    scroll.scrollTo({ top, behavior: reducedMotion || getReducedContentMotion() ? "instant" : "smooth" });
  };

  if (turns.length < 2) return null;
  return (
    <nav className="kulo-chat-outline" aria-label={tr("对话分段", "Conversation sections")} data-visible={visible || undefined} aria-hidden={!visible} inert={!visible}>
      <div ref={listRef} className="kulo-chat-outline-list">
        {turns.map((turn, index) => {
          const dist = Math.min(Math.abs(index - emphasized), 4);
          return (
            <Tooltip key={turn.id} delay={180} closeDelay={80} onOpenChange={(open) => setSt((c) => ({ ...c, preview: open ? turn.id : c.preview === turn.id ? undefined : c.preview }))}>
              <Button
                ref={(node) => { if (node) buttons.current.set(turn.id, node); else buttons.current.delete(turn.id); }}
                type="button" isIconOnly variant="ghost" size="sm" className="kulo-chat-outline-step"
                aria-label={tr(`第 ${index + 1} 段：${turn.label}`, `Section ${index + 1}: ${turn.label}`)}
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
