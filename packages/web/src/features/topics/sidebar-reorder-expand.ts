import {
  createSpring,
  isSpringSettled,
  REORDER_SPRING,
  stepSpring,
  type SpringState,
} from "./sidebar-reorder-spring";

export interface ExpandAnimationPlan {
  topicId: string;
  childIds: string[];
  collapsedHeight: number;
}

export interface ExpandAnimationHandle {
  cancel: () => void;
}

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function queryRowElements(listEl: HTMLElement): Map<string, HTMLElement> {
  const map = new Map<string, HTMLElement>();
  for (const el of listEl.querySelectorAll<HTMLElement>(".kulo-sidebar-entry[data-row-id]")) {
    const id = el.dataset.rowId;
    if (id) map.set(id, el);
  }
  return map;
}

export function findRowVisualEl(sourceEl: HTMLElement): HTMLElement {
  const row = sourceEl.querySelector<HTMLElement>(".kulo-navigation-row");
  if (row) return row;
  const first = sourceEl.firstElementChild;
  if (first instanceof HTMLElement && getComputedStyle(first).display !== "contents") {
    return first;
  }
  return sourceEl;
}

export function createFloatingClone(
  navEl: HTMLElement,
  sourceEl: HTMLElement,
  rect: DOMRect,
  collapsedCount: number,
): { wrapper: HTMLElement; badge: HTMLElement | null; chevron: HTMLElement | null } {
  const wrapper = document.createElement("div");
  const isTopicTree = navEl.classList.contains("kulo-topic-tree");
  wrapper.className = isTopicTree
    ? "kulo-sidebar kulo-topic-tree kulo-sidebar-floating"
    : "kulo-sidebar kulo-sidebar-floating";
  wrapper.setAttribute("aria-hidden", "true");
  wrapper.style.width = `${rect.width}px`;
  wrapper.style.height = `${rect.height}px`;

  // Clone the actual visual row (skipping React Aria GridListItem's display:contents gridcell & grip)
  const contentRoot = findRowVisualEl(sourceEl);
  let badge: HTMLElement | null = null;
  let chevron: HTMLElement | null = null;
  if (contentRoot) {
    const clone = contentRoot.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("[id]").forEach(node => node.removeAttribute("id"));
    clone.querySelectorAll<HTMLElement>("button, a, input, [tabindex]").forEach(node => {
      node.setAttribute("tabindex", "-1");
    });
    if (collapsedCount > 0) {
      chevron = clone.querySelector<HTMLElement>(".kulo-topic-disclosure svg");
      badge = document.createElement("span");
      badge.className = "kulo-sidebar-bundle-badge";
      badge.textContent = `+${collapsedCount}`;
      clone.appendChild(badge);
    }
    wrapper.appendChild(clone);
  }

  document.body.appendChild(wrapper);
  return { wrapper, badge, chevron };
}

/**
 * Spring re-expand choreography after an expanded topic lands:
 * - Sub-items cascade out from behind the landed parent card with spring scale + opacity
 * - Every row below the last sub-item springs downward to open space smoothly
 * - Parent chevron springs back from collapsed (-90deg) to open (0deg)
 */
export function runTopicExpandSpring(
  listEl: HTMLElement,
  plan: ExpandAnimationPlan,
  onDone?: () => void,
): ExpandAnimationHandle | null {
  const allRowEls = [...listEl.querySelectorAll<HTMLElement>(".kulo-sidebar-entry[data-row-id]")];
  const parentEl = allRowEls.find(el => el.dataset.rowId === plan.topicId);
  if (!parentEl) return null;

  const parentTop = parentEl.getBoundingClientRect().top;
  const childIdSet = new Set(plan.childIds);
  const childTracks: { el: HTMLElement; startDy: number; spring: SpringState; delayMs: number }[] = [];
  let lastChildDomIdx = -1;

  allRowEls.forEach((el, idx) => {
    const id = el.dataset.rowId;
    if (!id || !childIdSet.has(id)) return;
    lastChildDomIdx = idx;
    const startDy = parentTop - el.getBoundingClientRect().top;
    const spring = createSpring(0);
    spring.target = 1;
    childTracks.push({
      el,
      startDy,
      spring,
      delayMs: childTracks.length * REORDER_SPRING.expandStaggerMs,
    });
  });

  if (!childTracks.length) return null;

  const belowEls = lastChildDomIdx >= 0 ? allRowEls.slice(lastChildDomIdx + 1) : [];
  const belowSpring = createSpring(-plan.collapsedHeight);
  belowSpring.target = 0;

  const chevronEl = parentEl.querySelector<HTMLElement>(".kulo-topic-disclosure svg");
  const chevronSpring = createSpring(-90);
  chevronSpring.target = 0;

  // Apply initial pre-paint frame synchronously inside useLayoutEffect
  for (const c of childTracks) {
    c.el.style.transform = `translate3d(0, ${c.startDy.toFixed(2)}px, 0) scale(0.94)`;
    c.el.style.opacity = "0";
    c.el.style.pointerEvents = "none";
  }
  for (const el of belowEls) {
    el.style.transform = `translate3d(0, ${(-plan.collapsedHeight).toFixed(2)}px, 0)`;
  }
  if (chevronEl) chevronEl.style.transform = "rotate(-90deg)";

  const cleanup = () => {
    for (const c of childTracks) {
      c.el.style.transform = "";
      c.el.style.opacity = "";
      c.el.style.pointerEvents = "";
    }
    for (const el of belowEls) el.style.transform = "";
    if (chevronEl) chevronEl.style.transform = "";
  };

  let cancelled = false;
  let rafId = 0;
  const startMs = performance.now();
  let prevMs = startMs;

  const step = (now: number) => {
    if (cancelled) return;
    const dt = Math.min(Math.max((now - prevMs) / 1000, 0.001), 0.032);
    prevMs = now;
    const elapsed = now - startMs;

    let alive = false;
    for (const c of childTracks) {
      if (elapsed >= c.delayMs) {
        stepSpring(c.spring, REORDER_SPRING.expand, dt);
      } else {
        alive = true;
      }
      const p = c.spring.value;
      const dy = c.startDy * (1 - p);
      const sc = 0.94 + 0.06 * Math.min(1.03, Math.max(0, p));
      const op = Math.max(0, Math.min(1, p * 1.25));
      c.el.style.transform = `translate3d(0, ${dy.toFixed(2)}px, 0) scale(${sc.toFixed(4)})`;
      c.el.style.opacity = op.toFixed(3);
      if (!isSpringSettled(c.spring, 0.004, 0.02)) alive = true;
    }

    if (belowEls.length) {
      stepSpring(belowSpring, REORDER_SPRING.expand, dt);
      const tf = `translate3d(0, ${belowSpring.value.toFixed(2)}px, 0)`;
      for (const el of belowEls) el.style.transform = tf;
      if (!isSpringSettled(belowSpring, 0.2, 0.5)) alive = true;
    }

    if (chevronEl) {
      stepSpring(chevronSpring, REORDER_SPRING.expand, dt);
      chevronEl.style.transform = `rotate(${chevronSpring.value.toFixed(1)}deg)`;
      if (!isSpringSettled(chevronSpring, 0.4, 1)) alive = true;
    }

    if (alive) {
      rafId = requestAnimationFrame(step);
    } else {
      cleanup();
      onDone?.();
    }
  };

  rafId = requestAnimationFrame(step);

  return {
    cancel() {
      if (cancelled) return;
      cancelled = true;
      cancelAnimationFrame(rafId);
      cleanup();
    },
  };
}
