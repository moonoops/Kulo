import { useLayoutEffect, useRef, type RefObject } from "react";
import { useReducedContentMotion } from "./message-motion";

type Box = { x: number; y: number; width: number; height: number };
type ExtraSnapshot = { elapsed: string; stop: string; coordinating: boolean; pending: boolean };
type SpringMode = "expand" | "collapse" | "resize";

interface PillSpring {
  mode: SpringMode;
  collapsedW: number;
  expandedW: number;
  delta: number;
  x: number;
  v: number;
  target: number;
  ghost: HTMLElement | null;
}

const ENTRY_EASING = "cubic-bezier(.34, 1.45, .64, 1)";
const EXIT_EASING = "cubic-bezier(.22, .75, .2, 1)";
const EXPAND_SPRING = { k: 420, c: 25 };
const COLLAPSE_SPRING = { k: 470, c: 27.5 };
const RESIZE_SPRING = { k: 440, c: 28 };
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

function snapshotExtra(item: HTMLElement): ExtraSnapshot | null {
  const stop = item.querySelector<HTMLElement>(".kulo-work-stop-label")?.textContent?.trim();
  if (!stop) return null;
  const elapsed = item.querySelector<HTMLElement>(".kulo-work-elapsed")?.textContent?.trim() ?? "";
  return {
    elapsed,
    stop,
    coordinating: item.hasAttribute("data-coordinating"),
    pending: item.querySelector(".kulo-work-stop")?.getAttribute("data-pending") === "true",
  };
}

function createGhost(snap: ExtraSnapshot): HTMLElement {
  const ghost = document.createElement("span");
  ghost.className = "kulo-work-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  if (snap.elapsed) {
    const elapsed = document.createElement("span");
    elapsed.className = "kulo-work-ghost-elapsed";
    elapsed.textContent = snap.elapsed;
    ghost.append(elapsed);
  }
  const divider = document.createElement("span");
  divider.className = "kulo-work-divider";
  ghost.append(divider);
  const stop = document.createElement("span");
  stop.className = "kulo-work-ghost-stop";
  if (snap.coordinating) stop.dataset.coordinating = "true";
  if (snap.pending) stop.dataset.pending = "true";
  const label = document.createElement("span");
  label.className = "kulo-work-stop-label";
  label.textContent = snap.stop;
  stop.append(label);
  ghost.append(stop);
  return ghost;
}

function clearSpringDom(item: HTMLElement, spring?: PillSpring) {
  spring?.ghost?.remove();
  delete item.dataset.springing;
  item.style.width = "";
  item.style.transform = "";
  for (const selector of [".kulo-work-elapsed", ".kulo-work-divider", ".kulo-work-stop"]) {
    const el = item.querySelector<HTMLElement>(selector);
    if (!el) continue;
    el.style.opacity = "";
    el.style.transform = "";
  }
}

function applySpringFrame(item: HTMLElement, s: PillSpring) {
  const visualW = Math.max(s.collapsedW, s.collapsedW + s.x * s.delta);
  item.style.width = `${visualW.toFixed(2)}px`;

  if (s.x < 0 && s.mode === "collapse") {
    const squish = Math.max(-0.14, s.x);
    item.style.transform = `scale(${(1 + squish * 0.36).toFixed(4)}, ${(1 - squish * 0.24).toFixed(4)})`;
  } else if (s.x > 0.01 && s.mode !== "resize") {
    const velBreath = Math.min(0.026, Math.max(-0.018, s.v * 0.002));
    item.style.transform = `scale(1, ${(1 + velBreath).toFixed(4)})`;
  } else {
    item.style.transform = "";
  }

  if (s.mode === "resize") return;

  const clamped = Math.max(0, s.x);
  const overshootPx = Math.max(0, s.x - 1) * s.delta * 0.65;
  const elapsedEl = s.mode === "collapse"
    ? s.ghost?.querySelector<HTMLElement>(".kulo-work-ghost-elapsed")
    : item.querySelector<HTMLElement>(".kulo-work-elapsed");
  const dividerEl = s.mode === "collapse"
    ? s.ghost?.querySelector<HTMLElement>(".kulo-work-divider")
    : item.querySelector<HTMLElement>(".kulo-work-divider");
  const stopEl = s.mode === "collapse"
    ? s.ghost?.querySelector<HTMLElement>(".kulo-work-ghost-stop")
    : item.querySelector<HTMLElement>(".kulo-work-stop");

  if (elapsedEl) {
    const op = clamp01((clamped - 0.1) / 0.52);
    const dx = (1 - Math.min(1, clamped)) * -10 + overshootPx * 0.45;
    elapsedEl.style.opacity = op.toFixed(3);
    elapsedEl.style.transform = `translate3d(${dx.toFixed(2)}px, 0, 0)`;
  }
  if (dividerEl) {
    const op = clamp01((clamped - 0.2) / 0.45);
    const dx = (1 - Math.min(1, clamped)) * -12 + overshootPx * 0.68;
    dividerEl.style.opacity = op.toFixed(3);
    dividerEl.style.transform = `translate3d(${dx.toFixed(2)}px, 0, 0)`;
  }
  if (stopEl) {
    const op = clamp01((clamped - 0.24) / 0.52);
    const dx = (1 - Math.min(1, clamped)) * -14 + overshootPx * 0.9;
    stopEl.style.opacity = op.toFixed(3);
    stopEl.style.transform = `translate3d(${dx.toFixed(2)}px, 0, 0)`;
  }
}

// Capture positions relative to the composer. Only structural changes need layout reads.
export function useWorkingMemberMotion(list: RefObject<HTMLDivElement | null>, exits: RefObject<HTMLDivElement | null>, layout: string) {
  const reduced = useReducedContentMotion();
  const previous = useRef(new Map<HTMLElement, Box>());
  const prevOpen = useRef(new Map<HTMLElement, boolean>());
  const lastExtra = useRef(new Map<HTMLElement, ExtraSnapshot>());
  const springs = useRef(new Map<HTMLElement, PillSpring>());
  const raf = useRef<number | null>(null);
  const lastTick = useRef(0);
  const viewport = useRef({ height: 0, scroll: 0 });

  useLayoutEffect(() => () => {
    if (raf.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf.current);
    raf.current = null;
    for (const [item, spring] of springs.current) clearSpringDom(item, spring);
    springs.current.clear();
  }, []);

  useLayoutEffect(() => {
    const row = list.current, overlay = exits.current;
    const open = row?.querySelector<HTMLElement>('.kulo-work-pill[data-open="true"]');
    if (row && open && row.scrollHeight > row.clientHeight) {
      const top = open.offsetTop - 4;
      const bottom = open.offsetTop + open.offsetHeight + 4;
      if (top < row.scrollTop) row.scrollTop = top;
      else if (bottom > row.scrollTop + row.clientHeight) row.scrollTop = bottom - row.clientHeight;
    }

    const cancelAllSprings = () => {
      if (raf.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf.current);
      raf.current = null;
      lastTick.current = 0;
      for (const [item, spring] of springs.current) clearSpringDom(item, spring);
      springs.current.clear();
    };

    if (!row || !overlay || reduced || !row.animate || typeof requestAnimationFrame !== "function") {
      cancelAllSprings();
      previous.current.clear();
      prevOpen.current.clear();
      lastExtra.current.clear();
      overlay?.replaceChildren();
      return;
    }

    // Preserve mid-flight spring state before measuring natural layout widths.
    const inFlight = new Map<HTMLElement, { w: number; vPx: number; expandedW: number; collapsedW: number }>();
    for (const [item, s] of springs.current) {
      inFlight.set(item, {
        w: Math.max(s.collapsedW, s.collapsedW + s.x * s.delta),
        vPx: s.v * s.delta,
        expandedW: s.expandedW,
        collapsedW: s.collapsedW,
      });
      clearSpringDom(item, s);
    }
    springs.current.clear();

    const before = previous.current;
    const beforeOpen = prevOpen.current;
    const after = new Map<HTMLElement, Box>();
    const afterOpen = new Map<HTMLElement, boolean>();
    const bottom = row.clientHeight;
    const oldViewport = viewport.current;
    viewport.current = { height: bottom, scroll: row.scrollTop };

    const items = Array.from(row.children) as HTMLElement[];
    for (const item of items) {
      after.set(item, { x: item.offsetLeft, y: item.offsetTop - bottom, width: item.offsetWidth, height: item.offsetHeight });
      const isOpen = item.dataset.open === "true";
      afterOpen.set(item, isOpen);
      if (isOpen) {
        const snap = snapshotExtra(item);
        if (snap) lastExtra.current.set(item, snap);
      }
    }
    previous.current = after;
    prevOpen.current = afterOpen;

    let exiting = false;
    for (const [item, box] of before) {
      if (after.has(item)) continue;
      lastExtra.current.delete(item);
      const top = box.y - oldViewport.scroll;
      if (top < -oldViewport.height || top + box.height > 0) continue;
      exiting = true;
      // Keep the live control out of the tab order as soon as the task is gone.
      const copy = item.cloneNode(true) as HTMLElement;
      for (const node of copy.querySelectorAll("[id]")) node.removeAttribute("id");
      Object.assign(copy.style, { position: "absolute", top: `${top}px`, left: `${box.x}px`, width: `${box.width}px` });
      overlay.append(copy);
      const fade = copy.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(-3px) scale(0.97)" }], { duration: 170, easing: EXIT_EASING });
      fade.onfinish = fade.oncancel = () => copy.remove();
    }

    let entering = false;
    let anySpringStarted = false;
    for (const [item, box] of after) {
      const old = before.get(item);
      if (!old) {
        entering = true;
        if (box.width > 0) {
          item.animate(
            [{ opacity: 0, transform: "translateY(5px) scale(0.95)" }, { opacity: 1, transform: "none" }],
            { duration: 280, delay: exiting ? 95 : 0, fill: "backwards", easing: ENTRY_EASING },
          );
        }
        continue;
      }

      const flight = inFlight.get(item);
      const startW = flight ? flight.w : old.width;
      const startVPx = flight ? flight.vPx : 0;
      const targetW = box.width;
      const wasOpen = beforeOpen.get(item) === true;
      const isOpen = afterOpen.get(item) === true;

      if (targetW > 0 && startW > 0 && Math.abs(targetW - startW) > 0.5) {
        let mode: SpringMode = "resize";
        if (!wasOpen && isOpen) mode = "expand";
        else if (wasOpen && !isOpen) mode = "collapse";

        const collapsedW = mode === "expand"
          ? Math.min(startW, flight?.collapsedW ?? startW)
          : mode === "collapse"
            ? targetW
            : Math.min(startW, targetW);
        const expandedW = mode === "expand"
          ? targetW
          : mode === "collapse"
            ? Math.max(startW, flight?.expandedW ?? old.width)
            : Math.max(startW, targetW);
        const delta = Math.max(1, expandedW - collapsedW);

        let x = (startW - collapsedW) / delta;
        let v = startVPx / delta;
        const target = targetW >= expandedW - 0.5 ? 1 : 0;
        if (mode === "expand" && v < 1.2) v += 1.4;

        let ghost: HTMLElement | null = null;
        if (mode === "collapse") {
          const snap = lastExtra.current.get(item);
          if (snap) {
            ghost = createGhost(snap);
            item.append(ghost);
          }
        }

        const spring: PillSpring = { mode, collapsedW, expandedW, delta, x, v, target, ghost };
        springs.current.set(item, spring);
        item.dataset.springing = "true";
        applySpringFrame(item, spring);
        anySpringStarted = true;
      }
    }

    // Sibling FLIP: same-row neighbors naturally ride width springs; only animate row wraps or membership changes.
    const membershipChanged = exiting || entering;
    for (const [item, box] of after) {
      const old = before.get(item);
      if (!old || springs.current.has(item)) continue;
      const dy = old.y - box.y;
      const dx = old.x - box.x;
      if (Math.abs(dy) > 0.5 || (membershipChanged && Math.abs(dx) > 0.5)) {
        item.animate(
          [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }],
          { duration: 280, easing: ENTRY_EASING },
        );
      }
    }

    if (anySpringStarted && raf.current === null) {
      const step = (now: number) => {
        if (!lastTick.current) lastTick.current = now;
        const dt = Math.min(0.032, (now - lastTick.current) / 1000);
        lastTick.current = now;

        for (const [item, s] of Array.from(springs.current)) {
          if (!item.isConnected) {
            springs.current.delete(item);
            continue;
          }
          const cfg = s.mode === "expand" ? EXPAND_SPRING : s.mode === "collapse" ? COLLAPSE_SPRING : RESIZE_SPRING;
          const h = dt / 2;
          for (let i = 0; i < 2; i++) {
            const a = -cfg.k * (s.x - s.target) - cfg.c * s.v;
            s.v += a * h;
            s.x += s.v * h;
          }

          if (Math.abs(s.x - s.target) < 0.0015 && Math.abs(s.v) < 0.008) {
            clearSpringDom(item, s);
            springs.current.delete(item);
          } else {
            applySpringFrame(item, s);
          }
        }

        if (springs.current.size > 0) {
          raf.current = requestAnimationFrame(step);
        } else {
          raf.current = null;
          lastTick.current = 0;
        }
      };
      lastTick.current = 0;
      raf.current = requestAnimationFrame(step);
    }
  }, [list, exits, layout, reduced]);

  return () => { viewport.current.scroll = list.current?.scrollTop ?? 0; };
}
