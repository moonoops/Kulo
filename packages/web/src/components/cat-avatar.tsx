import { useEffect, useRef, useState, type CSSProperties } from "react";
import { getReducedContentMotion, listenAll, useReducedContentMotion } from "../features/chat/message-motion";
import { ensureMediaSession, resolveAssetUrl } from "../kulo-api";
import { useImageRefresh } from "../lib/use-image-refresh";
import {
  CAT_NATIVE_FRAME_SIZE, CAT_SHEET_GRID, CAT_SHEET_URLS,
  getAnimalAvatar, getCatAppearance, getCatAppearanceCrop, isCustomAvatarUrl,
  useAvatarCatalog, type CatAppearance,
} from "./cat-catalog";
import {
  CAT_REACTION_COOLDOWN_MS, catAppearanceForState, catCanReact, catIsSleeping,
  catMotion, createCatAnimationLoop, type CatFrame, type CatState,
} from "./cat-motion";
import "./cat-avatar.css";

export type { CatState } from "./cat-motion";
const pos = (col: CatFrame, row: number) => `${col * 100 / (CAT_SHEET_GRID - 1)}% ${row * 100 / (CAT_SHEET_GRID - 1)}%`;
const IMAGE_REACT_MS = 540;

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

function ImageMascotAvatar({
  kind, styleId, appearance, src, fallbackSrc, state, animated, reactionKey, className,
}: {
  kind: "cat" | "animal" | "custom"; styleId?: string; appearance: string; src: string; fallbackSrc?: string;
  state: CatState; animated: boolean; reactionKey: number; className: string;
}) {
  const reduced = useReducedContentMotion();
  const elRef = useRef<HTMLSpanElement>(null);
  const lastReactAt = useRef(-Infinity);
  const lastReactionKey = useRef(reactionKey);
  const [loadState, setLoadState] = useState<{ src: string; activeSrc: string; status?: "ready" | "error"; retried: boolean; retryKey: number }>({
    src,
    activeSrc: src,
    retried: false,
    retryKey: 0,
  });
  const [reacting, setReacting] = useState(false);
  const cur = loadState.src === src ? loadState : { src, activeSrc: src, retried: false, retryKey: 0 };
  const refresh = useImageRefresh(src);
  const still = !animated || reduced || getReducedContentMotion();

  useEffect(() => {
    if (kind === "custom" && src.startsWith("/api/uploads/")) {
      void ensureMediaSession().catch(() => undefined);
    }
  }, [kind, src]);

  useEffect(() => {
    if (still) {
      setReacting(false);
      return;
    }
    const el = elRef.current;
    if (!el) return;
    let reactTimer: ReturnType<typeof setTimeout> | undefined;
    let hoverTimer: ReturnType<typeof setTimeout> | undefined;
    const triggerReact = (force = false) => {
      const now = performance.now();
      if (!force && (!catCanReact(state) || now - lastReactAt.current < CAT_REACTION_COOLDOWN_MS)) return;
      lastReactAt.current = now;
      setReacting(true);
      clearTimeout(reactTimer);
      reactTimer = setTimeout(() => setReacting(false), IMAGE_REACT_MS);
    };
    if (lastReactionKey.current !== reactionKey) {
      lastReactionKey.current = reactionKey;
      triggerReact();
    } else if (state === "success") {
      triggerReact(true);
    }
    const hover = (e: Event) => {
      clearTimeout(hoverTimer);
      if ((e as PointerEvent).pointerType !== "touch" && catCanReact(state)) hoverTimer = setTimeout(() => triggerReact(), 650);
    };
    const target = el.closest("button") ?? el;
    const unbind = listenAll([
      [target, "pointerenter", hover],
      [target, "pointerleave", () => clearTimeout(hoverTimer)],
      [target, "focus", () => triggerReact()],
    ]);
    return () => {
      clearTimeout(reactTimer);
      clearTimeout(hoverTimer);
      unbind();
    };
  }, [still, state, reactionKey]);

  const activeMotion = !still && (reacting || state === "thinking" || state === "working" || state === "listening" || state === "speaking");
  const handleError = () => {
    if (kind === "animal" && fallbackSrc && cur.activeSrc !== fallbackSrc) {
      setLoadState({ src, activeSrc: fallbackSrc, retried: true, retryKey: cur.retryKey + 1 });
      return;
    }
    if (kind === "custom" && src.startsWith("/api/uploads/") && !cur.retried) {
      refresh((renewed) => setLoadState({
        src, activeSrc: src, retried: true, retryKey: cur.retryKey + (renewed ? 1 : 0), status: renewed ? undefined : "error",
      }));
      return;
    }
    setLoadState({ src, activeSrc: cur.activeSrc, status: "error", retried: true, retryKey: cur.retryKey });
  };

  return (
    <span
      ref={elRef}
      className={`kulo-cat-avatar ${className}`.trim()}
      data-state={state}
      data-appearance={appearance}
      data-avatar-kind={kind}
      data-avatar-style={styleId}
      data-asset-state={cur.status}
      data-animated={String(activeMotion)}
      data-reacting={reacting && !still ? "true" : undefined}
      data-reduced-motion={String(still)}
      aria-hidden="true"
    >
      {cur.activeSrc && (
        <img
          key={`${cur.activeSrc}:${cur.retryKey}`}
          src={cur.activeSrc}
          alt=""
          className="kulo-cat-avatar-image"
          draggable={false}
          onLoad={() => setLoadState({ src, activeSrc: cur.activeSrc, status: "ready", retried: cur.retried, retryKey: cur.retryKey })}
          onError={handleError}
        />
      )}
    </span>
  );
}

function SpriteCatAvatar({
  state, selected, animated, reactionKey, className,
}: {
  state: CatState; selected: ReturnType<typeof getCatAppearance>; animated: boolean;
  reactionKey: number; className: string;
}) {
  const reduced = useReducedContentMotion();
  const timeline = useRef({ state, since: -1, reactionKey: 0, reactionSince: -Infinity });
  const elRef = useRef<HTMLSpanElement>(null);
  const spriteRef = useRef<HTMLSpanElement>(null);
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

export function CatAvatar({ state = "idle", appearance = "auto", animated = true, attentionTarget = null, reactionKey = 0, className = "" }: {
  state?: CatState; appearance?: CatAppearance; animated?: boolean; attentionTarget?: HTMLElement | null; reactionKey?: number; className?: string;
}) {
  useAvatarCatalog();
  const animal = getAnimalAvatar(appearance);
  if (animal) {
    return (
      <ImageMascotAvatar
        kind="animal"
        styleId={animal.style}
        appearance={animal.id}
        src={resolveAssetUrl(animal.src)}
        fallbackSrc={animal.fallbackSrc ? resolveAssetUrl(animal.fallbackSrc) : undefined}
        state={state}
        animated={animated}
        reactionKey={reactionKey}
        className={className}
      />
    );
  }
  if (isCustomAvatarUrl(appearance)) {
    return (
      <ImageMascotAvatar
        kind="custom"
        appearance={appearance}
        src={resolveAssetUrl(appearance)}
        state={state}
        animated={animated}
        reactionKey={reactionKey}
        className={className}
      />
    );
  }
  const selected = getCatAppearance(catAppearanceForState(appearance, state, Boolean(attentionTarget)));
  return selected.portraitSrc ? (
    <ImageMascotAvatar kind="cat" appearance={selected.id} src={selected.portraitSrc}
      state={state} animated={animated} reactionKey={reactionKey} className={className} />
  ) : (
    <SpriteCatAvatar selected={selected} state={state} animated={animated} reactionKey={reactionKey} className={className} />
  );
}
