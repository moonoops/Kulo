import { useEffect, useRef, type CSSProperties } from "react";
import { getReducedContentMotion, listenAll, useReducedContentMotion } from "../features/chat/message-motion";
import { CAT_NATIVE_FRAME_SIZE, CAT_SHEET_GRID, CAT_SHEET_URLS, getCatAppearance, getCatAppearanceCrop, type CatAppearance } from "./cat-catalog";
import { CAT_REACTION_COOLDOWN_MS, catAppearanceForState, catCanReact, catIsSleeping, catMotion, createCatAnimationLoop, type CatFrame, type CatState } from "./cat-motion";
import "./cat-avatar.css";

export type { CatState } from "./cat-motion";
const pos = (col: CatFrame, row: number) => `${col * 100 / (CAT_SHEET_GRID - 1)}% ${row * 100 / (CAT_SHEET_GRID - 1)}%`;

export function catFrameStyle(app: ReturnType<typeof getCatAppearance>, frame: CatFrame): CSSProperties {
  const [x, y, size] = getCatAppearanceCrop(app.id);
  // Keep hats inside the circle. Center full-body poses and anchor portraits at the base.
  const fullBody = size === CAT_NATIVE_FRAME_SIZE;
  const target = fullBody ? 86 : 92;
  const inset = (100 - target) / 2;
  const scale = `${CAT_NATIVE_FRAME_SIZE / size * target}%`;
  return {
    backgroundImage: `url("${CAT_SHEET_URLS[app.sheet]}")`, backgroundPosition: pos(frame, app.row),
    width: scale, height: scale, left: `${inset - x / size * target}%`,
    top: `${(fullBody ? inset : 2 * inset) - y / size * target}%`,
  };
}

function loadSheet(el: HTMLElement, sheet: number, onReady?: () => void) {
  const img = new Image();
  delete el.dataset.assetState;
  const unbind = listenAll([
    [img, "load", () => { el.dataset.assetState = "ready"; onReady?.(); }],
    [img, "error", () => {
      el.dataset.assetState = "error";
      console.error(`Kulo cat image could not be loaded: ${CAT_SHEET_URLS[sheet]}`);
    }],
  ]);
  img.src = CAT_SHEET_URLS[sheet]!;
  return unbind;
}

export function CatAvatar({ state = "idle", appearance = "auto", animated = true, attentionTarget = null, reactionKey = 0, className = "" }: {
  state?: CatState; appearance?: CatAppearance; animated?: boolean; attentionTarget?: HTMLElement | null; reactionKey?: number; className?: string;
}) {
  const reduced = useReducedContentMotion();
  const timeline = useRef({ state, since: -1, reactionKey: 0, reactionSince: -Infinity });
  const elRef = useRef<HTMLSpanElement>(null);
  const spriteRef = useRef<HTMLSpanElement>(null);
  const selected = getCatAppearance(catAppearanceForState(appearance, state, Boolean(attentionTarget)));
  const initialFrame = catMotion(state, 0, { reduced: !animated || reduced }).frame;

  useEffect(() => {
    const el = elRef.current!;
    const sprite = spriteRef.current!;
    const clock = timeline.current;
    const now = performance.now();
    if (clock.since < 0 || clock.state !== state) Object.assign(clock, { state, since: now, reactionSince: -Infinity });
    if (clock.reactionKey !== reactionKey) {
      clock.reactionKey = reactionKey;
      if (catCanReact(state) && now - clock.reactionSince >= CAT_REACTION_COOLDOWN_MS) clock.reactionSince = now;
    }
    const write = (frame: CatFrame) => {
      el.dataset.frame = String(frame);
      sprite.style.backgroundPosition = pos(frame, selected.row);
    };
    const still = reduced || getReducedContentMotion();
    el.dataset.reducedMotion = String(still);
    el.dataset.animated = "false";
    if (!animated || still) {
      write(catMotion(state, now - clock.since, { reduced: true }).frame);
      return loadSheet(el, selected.sheet);
    }

    let loaded = false;
    let visible = typeof IntersectionObserver === "undefined";
    let hoverTimer: ReturnType<typeof setTimeout> | undefined;
    const loop = createCatAnimationLoop(() => {
      const at = performance.now();
      const step = catMotion(state, at - clock.since, { sleeping: catIsSleeping(selected.id), reactionElapsed: at - clock.reactionSince });
      write(step.frame);
      el.dataset.animated = String(step.nextIn !== null);
      return step;
    });
    const update = () => {
      const ok = loaded && visible && !document.hidden;
      if (!ok) {
        clearTimeout(hoverTimer);
        el.dataset.animated = "false";
      }
      loop.setActive(ok);
    };
    const react = () => {
      const at = performance.now();
      if (!loaded || !visible || document.hidden || !catCanReact(state) || at - clock.reactionSince < CAT_REACTION_COOLDOWN_MS) return;
      clock.reactionSince = at;
      loop.wake();
    };
    const hover = (e: Event) => {
      clearTimeout(hoverTimer);
      if ((e as PointerEvent).pointerType !== "touch" && catCanReact(state)) hoverTimer = setTimeout(react, 650);
    };
    const target = el.closest("button") ?? el;
    const unbind = listenAll([
      [target, "pointerenter", hover], [target, "pointerleave", () => clearTimeout(hoverTimer)], [target, "focus", react],
      [document, "visibilitychange", update],
    ]);
    const obs = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting === true;
      update();
    }) : undefined;
    obs?.observe(el);
    const unbindSheet = loadSheet(el, selected.sheet, () => { loaded = true; update(); });
    return () => {
      unbindSheet();
      clearTimeout(hoverTimer);
      loop.dispose();
      obs?.disconnect();
      unbind();
    };
  }, [animated, state, selected.id, selected.row, selected.sheet, reactionKey, reduced]);

  return (
    <span ref={elRef} className={`kulo-cat-avatar ${className}`.trim()} data-state={state} data-appearance={selected.id} data-frame={initialFrame} data-animated="false" aria-hidden="true">
      <span ref={spriteRef} className="kulo-cat-avatar-sprite" style={catFrameStyle(selected, initialFrame)} />
    </span>
  );
}
