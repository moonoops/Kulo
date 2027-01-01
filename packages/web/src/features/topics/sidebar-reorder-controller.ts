import type { SidebarEntry } from "./sidebar-order";
import {
  createFloatingClone,
  findRowVisualEl,
  prefersReducedMotion,
  queryRowElements,
  runTopicExpandSpring,
  type ExpandAnimationHandle,
  type ExpandAnimationPlan,
} from "./sidebar-reorder-expand";
import {
  buildDragLayout,
  computeLayoutTargets,
  computeTargetIndex,
  createSpring,
  isSpringSettled,
  REORDER_SPRING,
  stepSpring,
  type DragLayoutPlan,
  type MeasuredRow,
  type SpringState,
} from "./sidebar-reorder-spring";

export type { ExpandAnimationPlan };

export interface ReorderCommitPayload {
  siblings?: string[];
  expand?: ExpandAnimationPlan;
}

export interface SidebarReorderControllerOptions {
  getNav: () => HTMLElement | null;
  getList: () => HTMLElement | null;
  getPocket: () => HTMLElement | null;
  getRows: () => readonly SidebarEntry[];
  onPointerDragFocus: (active: boolean) => void;
  onCommit: (payload: ReorderCommitPayload) => void;
}

interface CollapsedChildRuntime { id: string; el: HTMLElement; initialTop: number; tuckSpring: SpringState; delayMs: number; }
interface SiblingRuntime { id: string; el: HTMLElement; childEls: HTMLElement[]; springY: SpringState; }
interface TrailingRuntime { el: HTMLElement; springY: SpringState; }

interface ActiveDrag {
  sourceId: string;
  sourceEl: HTMLElement;
  sourceButton: HTMLElement;
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  lastMoveMs: number;
  vx: number;
  vy: number;
  status: "arming" | "dragging" | "settling";
  holdTimer: number | null;
  reducedMotion: boolean;
  plan: DragLayoutPlan | null;
  liveOrder: string[];
  currentIndex: number;
  liftMs: number;
  hasSwapped: boolean;
  floatingEl: HTMLElement | null;
  floatingBadgeEl: HTMLElement | null;
  floatingChevronEl: HTMLElement | null;
  pocketEl: HTMLElement | null;
  siblings: SiblingRuntime[];
  collapsedChildren: CollapsedChildRuntime[];
  trailing: TrailingRuntime[];
  cardLeft: number;
  cardWidth: number;
  cardHeight: number;
  grabOffsetY: number;
  dragX: SpringState;
  dragY: SpringState;
  scale: SpringState;
  tilt: SpringState;
  elevation: SpringState;
  pocketY: SpringState;
  collapseBadge: SpringState;
  cancelled: boolean;
}

const IGNORED_TARGET_SELECTOR =
  ".kulo-topic-rename, .kulo-topic-disclosure, .kulo-topic-action-bar, .kulo-personal-bot-nav-actions, .checkbox, .kulo-sidebar-grip";

export class SidebarReorderController {
  private readonly opts: SidebarReorderControllerOptions;
  private drag: ActiveDrag | null = null;
  private rafId: number | null = null;
  private lastFrameMs = 0;
  private suppressSyntheticCancel = false;
  private suppressClickUntilMs = 0;
  private pendingCleanup: (() => void) | null = null;
  private activeExpand: ExpandAnimationHandle | null = null;
  private clickTrapAttached = false;

  constructor(opts: SidebarReorderControllerOptions) {
    this.opts = opts;
  }

  isDragging(): boolean {
    return this.drag !== null && this.drag.status !== "arming";
  }

  handlePointerDown(event: PointerEvent, rowId: string): void {
    if (event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLElement>("[data-movable] :is(.kulo-topic-select, .kulo-personal-bot-select)");
    if (!target || !button || target.closest(IGNORED_TARGET_SELECTOR)) return;
    const sourceEl = button.closest<HTMLElement>(".kulo-sidebar-entry");
    if (!sourceEl) return;

    this.flushPendingVisualCleanup();
    this.cancelExpand();
    if (this.drag) this.finishDragNow(true);

    const reducedMotion = prefersReducedMotion();
    const drag: ActiveDrag = {
      sourceId: rowId, sourceEl, sourceButton: button,
      pointerId: event.pointerId, pointerType: event.pointerType || "mouse",
      startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY,
      lastMoveMs: performance.now(), vx: 0, vy: 0,
      status: "arming", holdTimer: null, reducedMotion,
      plan: null, liveOrder: [], currentIndex: 0, liftMs: 0, hasSwapped: false,
      floatingEl: null, floatingBadgeEl: null, floatingChevronEl: null, pocketEl: null,
      siblings: [], collapsedChildren: [], trailing: [],
      cardLeft: 0, cardWidth: 0, cardHeight: 0, grabOffsetY: 0,
      dragX: createSpring(0), dragY: createSpring(0), scale: createSpring(1),
      tilt: createSpring(0), elevation: createSpring(0), pocketY: createSpring(0), collapseBadge: createSpring(0),
      cancelled: false,
    };

    this.drag = drag;
    if (!reducedMotion) sourceEl.dataset.arming = "true";

    const delay = drag.pointerType === "touch" ? REORDER_SPRING.holdDelayTouchMs : REORDER_SPRING.holdDelayMouseMs;
    drag.holdTimer = window.setTimeout(() => {
      if (this.drag === drag && drag.status === "arming") this.liftDrag(drag);
    }, delay);
    this.attachListeners();
  }

  completeCommitAndExpand(expand?: ExpandAnimationPlan): void {
    this.flushPendingVisualCleanup();
    const listEl = this.opts.getList();
    if (!expand || !listEl || prefersReducedMotion()) return;
    this.cancelExpand();
    this.activeExpand = runTopicExpandSpring(listEl, expand, () => { this.activeExpand = null; });
  }

  dispose(): void {
    this.detachListeners();
    this.removeClickTrap();
    this.cancelExpand();
    if (this.rafId !== null) { cancelAnimationFrame(this.rafId); this.rafId = null; }
    if (this.drag) {
      if (this.drag.holdTimer !== null) clearTimeout(this.drag.holdTimer);
      this.clearDragDom(this.drag);
      this.drag = null;
    }
    this.flushPendingVisualCleanup();
  }

  private attachListeners(): void {
    window.addEventListener("pointermove", this.onPointerMove, { passive: false });
    window.addEventListener("touchmove", this.onTouchMove, { passive: false });
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerCancel);
    window.addEventListener("keydown", this.onKeyDown);
  }

  private detachListeners(): void {
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("touchmove", this.onTouchMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerCancel);
    window.removeEventListener("keydown", this.onKeyDown);
  }

  private installClickTrap(): void {
    this.suppressClickUntilMs = performance.now() + 400;
    if (this.clickTrapAttached) return;
    this.clickTrapAttached = true;
    window.addEventListener("click", this.onWindowClickCapture, true);
  }

  private removeClickTrap(): void {
    if (!this.clickTrapAttached) return;
    this.clickTrapAttached = false;
    window.removeEventListener("click", this.onWindowClickCapture, true);
  }

  private readonly onWindowClickCapture = (event: MouseEvent): void => {
    if (performance.now() <= this.suppressClickUntilMs) {
      event.preventDefault();
      event.stopPropagation();
    }
    this.removeClickTrap();
  };

  private cancelReactAriaPress(drag: ActiveDrag): void {
    this.suppressSyntheticCancel = true;
    try {
      const ev = typeof PointerEvent === "function"
        ? new PointerEvent("pointercancel", { bubbles: true, pointerId: drag.pointerId, pointerType: drag.pointerType })
        : new Event("pointercancel", { bubbles: true });
      drag.sourceButton.dispatchEvent(ev);
    } finally {
      this.suppressSyntheticCancel = false;
    }
  }

  private liftDrag(drag: ActiveDrag): void {
    if (drag.status !== "arming") return;
    if (drag.holdTimer !== null) { clearTimeout(drag.holdTimer); drag.holdTimer = null; }

    const navEl = this.opts.getNav();
    const listEl = this.opts.getList();
    if (!navEl || !listEl) { this.abortArming(drag); return; }

    const rowEls = queryRowElements(listEl);
    const listRect = listEl.getBoundingClientRect();
    const measured: MeasuredRow[] = [];
    for (const row of this.opts.getRows()) {
      const el = rowEls.get(row.id);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      measured.push({ id: row.id, parentId: row.parentId, pinned: row.pinned, top: r.top - listRect.top, height: r.height });
    }

    const plan = buildDragLayout(measured, drag.sourceId);
    if (!plan) { this.abortArming(drag); return; }

    drag.status = "dragging";
    drag.plan = plan;
    drag.liftMs = performance.now();
    drag.liveOrder = plan.siblings.map(s => s.id);
    drag.currentIndex = plan.originIndex;

    this.cancelReactAriaPress(drag);
    this.installClickTrap();
    this.opts.onPointerDragFocus(true);

    delete drag.sourceEl.dataset.arming;
    const contentEl = findRowVisualEl(drag.sourceEl);
    const sourceRect = contentEl.getBoundingClientRect();
    drag.cardLeft = sourceRect.left;
    drag.cardWidth = sourceRect.width;
    drag.cardHeight = sourceRect.height;
    drag.grabOffsetY = drag.startY - sourceRect.top;

    drag.siblings = plan.siblings.map(unit => ({
      id: unit.id,
      el: rowEls.get(unit.id)!,
      childEls: unit.childIds.map(id => rowEls.get(id)).filter((el): el is HTMLElement => !!el),
      springY: createSpring(0),
    }));
    drag.collapsedChildren = plan.collapsedChildren
      .map((child, idx) => {
        const el = rowEls.get(child.id);
        return el ? { id: child.id, el, initialTop: child.initialTop, tuckSpring: createSpring(drag.reducedMotion ? 1 : 0), delayMs: idx * 18 } : null;
      })
      .filter((x): x is CollapsedChildRuntime => x !== null);
    drag.trailing = plan.trailingRowIds
      .map(id => rowEls.get(id))
      .filter((el): el is HTMLElement => !!el)
      .map(el => ({ el, springY: createSpring(0) }));

    const { wrapper, badge, chevron } = createFloatingClone(navEl, drag.sourceEl, sourceRect, drag.collapsedChildren.length);
    drag.floatingEl = wrapper;
    drag.floatingBadgeEl = badge;
    drag.floatingChevronEl = chevron;
    drag.sourceEl.dataset.dragSource = "true";

    const pocketEl = this.opts.getPocket();
    drag.pocketEl = pocketEl;
    const originTop = plan.siblings[plan.originIndex]!.initialTop;
    drag.pocketY = createSpring(originTop);
    if (pocketEl) {
      pocketEl.style.height = `${sourceRect.height}px`;
      pocketEl.dataset.tree = this.opts.getRows().find(r => r.id === drag.sourceId)?.parentId ? "item" : "row";
      pocketEl.dataset.visible = "true";
      pocketEl.style.transform = `translate3d(0, ${originTop}px, 0)`;
    }

    drag.dragX = createSpring(0);
    drag.dragY = createSpring(sourceRect.top);
    drag.scale = createSpring(drag.reducedMotion ? 1 : REORDER_SPRING.pressScale);
    drag.scale.target = drag.reducedMotion ? 1 : REORDER_SPRING.liftScale;
    if (!drag.reducedMotion) drag.scale.velocity = REORDER_SPRING.liftVelocityImpulse;
    drag.tilt = createSpring(0);
    drag.elevation = createSpring(drag.reducedMotion ? 1 : 0);
    drag.elevation.target = 1;
    drag.collapseBadge = createSpring(drag.reducedMotion ? 1 : 0);
    drag.collapseBadge.target = 1;

    for (const c of drag.collapsedChildren) c.tuckSpring.target = 1;
    this.applyLayoutTargets(drag, drag.reducedMotion);
    this.updatePointerTargets(drag);
    this.applyDragFrame(drag);
    this.startLoop();
  }

  private applyLayoutTargets(drag: ActiveDrag, snap = false): void {
    const plan = drag.plan;
    if (!plan) return;
    const targets = computeLayoutTargets(plan, drag.liveOrder);
    drag.pocketY.target = targets.pocketTop;
    if (snap) { drag.pocketY.value = targets.pocketTop; drag.pocketY.velocity = 0; }
    for (const sib of drag.siblings) {
      if (sib.id === drag.sourceId) continue;
      const offset = targets.siblingOffsets.get(sib.id) ?? 0;
      sib.springY.target = offset;
      if (snap) { sib.springY.value = offset; sib.springY.velocity = 0; }
    }
    for (const tr of drag.trailing) {
      tr.springY.target = targets.trailingOffset;
      if (snap) { tr.springY.value = targets.trailingOffset; tr.springY.velocity = 0; }
    }
  }

  private updatePointerTargets(drag: ActiveDrag): void {
    const plan = drag.plan;
    const listEl = this.opts.getList();
    if (!plan || !listEl) return;

    const dx = drag.lastX - drag.startX;
    drag.dragX.target = drag.reducedMotion
      ? 0
      : Math.max(-REORDER_SPRING.maxXOffsetPx, Math.min(REORDER_SPRING.maxXOffsetPx, dx * REORDER_SPRING.xResistance));

    const listRect = listEl.getBoundingClientRect();
    const rawY = drag.lastY - drag.grabOffsetY;
    drag.dragY.target = rawY;
    if (drag.reducedMotion) { drag.dragX.value = drag.dragX.target; drag.dragY.value = rawY; }
    else {
      drag.tilt.target = Math.max(-REORDER_SPRING.maxTiltDeg, Math.min(REORDER_SPRING.maxTiltDeg, drag.vy * 0.0022 + drag.vx * 0.004));
    }

    const draggedCenterLocalY = rawY + drag.cardHeight / 2 - listRect.top;
    const nextIdx = computeTargetIndex(plan, drag.liveOrder, drag.currentIndex, draggedCenterLocalY);
    if (nextIdx !== drag.currentIndex) {
      const [moved] = drag.liveOrder.splice(drag.currentIndex, 1);
      drag.liveOrder.splice(nextIdx, 0, moved!);
      drag.currentIndex = nextIdx;
      drag.hasSwapped = true;
      this.applyLayoutTargets(drag, drag.reducedMotion);
    }
  }

  private startSettle(drag: ActiveDrag, cancelled: boolean): void {
    if (drag.status !== "dragging" || !drag.plan) return;
    drag.status = "settling";
    drag.cancelled = cancelled;
    this.detachListeners();

    if (cancelled) {
      drag.liveOrder = drag.plan.siblings.map(s => s.id);
      drag.currentIndex = drag.plan.originIndex;
      this.applyLayoutTargets(drag, drag.reducedMotion);
    }

    const listEl = this.opts.getList();
    if (drag.reducedMotion || !listEl) { this.finishDragNow(cancelled); return; }

    const targets = computeLayoutTargets(drag.plan, drag.liveOrder);
    drag.dragX.target = 0;
    drag.dragY.target = listEl.getBoundingClientRect().top + targets.pocketTop;
    drag.dragY.velocity = Math.max(-850, Math.min(850, drag.vy * 0.4));
    drag.scale.target = 1;
    drag.tilt.target = 0;
    drag.elevation.target = 0;
    drag.collapseBadge.target = 0;
    drag.pocketY.target = targets.pocketTop;
    if (drag.pocketEl) delete drag.pocketEl.dataset.visible;
    this.startLoop();
  }

  private finishDragNow(cancelled: boolean): void {
    const drag = this.drag;
    if (!drag) return;
    if (drag.holdTimer !== null) clearTimeout(drag.holdTimer);
    this.detachListeners();
    this.drag = null;
    if (this.rafId !== null) { cancelAnimationFrame(this.rafId); this.rafId = null; }

    const plan = drag.plan;
    const moved = !cancelled && !!plan && drag.currentIndex !== plan.originIndex;
    const expand: ExpandAnimationPlan | undefined = plan && plan.collapsedChildren.length > 0
      ? { topicId: plan.sourceId, childIds: plan.collapsedChildren.map(c => c.id), collapsedHeight: plan.collapsedHeight }
      : undefined;

    this.pendingCleanup = () => this.clearDragDom(drag);
    this.opts.onCommit({ siblings: moved ? [...drag.liveOrder] : undefined, expand });
  }

  private clearDragDom(drag: ActiveDrag): void {
    delete drag.sourceEl.dataset.arming;
    delete drag.sourceEl.dataset.dragSource;
    drag.floatingEl?.remove();
    if (drag.pocketEl) {
      delete drag.pocketEl.dataset.visible;
      drag.pocketEl.style.transform = "";
      drag.pocketEl.style.height = "";
    }
    for (const sib of drag.siblings) {
      sib.el.style.transform = "";
      for (const ch of sib.childEls) ch.style.transform = "";
    }
    for (const ch of drag.collapsedChildren) {
      ch.el.style.transform = "";
      ch.el.style.opacity = "";
      ch.el.style.visibility = "";
      ch.el.style.pointerEvents = "";
    }
    for (const tr of drag.trailing) tr.el.style.transform = "";
  }

  private flushPendingVisualCleanup(): void {
    const fn = this.pendingCleanup;
    if (!fn) return;
    this.pendingCleanup = null;
    fn();
  }

  private abortArming(drag: ActiveDrag): void {
    if (drag.holdTimer !== null) clearTimeout(drag.holdTimer);
    delete drag.sourceEl.dataset.arming;
    this.detachListeners();
    if (this.drag === drag) this.drag = null;
  }

  private cancelExpand(): void {
    this.activeExpand?.cancel();
    this.activeExpand = null;
  }

  private startLoop(): void {
    if (this.rafId !== null) return;
    this.lastFrameMs = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number): void => {
    this.rafId = null;
    const drag = this.drag;
    if (!drag || drag.status === "arming") return;

    const dt = Math.min(Math.max((now - this.lastFrameMs) / 1000, 0.001), 0.032);
    this.lastFrameMs = now;

    if (drag.status === "dragging") {
      const navEl = this.opts.getNav();
      if (navEl && navEl.scrollHeight > navEl.clientHeight + 2) {
        const nr = navEl.getBoundingClientRect();
        const edge = 36;
        const delta = drag.lastY < nr.top + edge
          ? -Math.ceil(((nr.top + edge - drag.lastY) / edge) * 6)
          : drag.lastY > nr.bottom - edge
            ? Math.ceil(((drag.lastY - (nr.bottom - edge)) / edge) * 6)
            : 0;
        if (delta !== 0) {
          const prev = navEl.scrollTop;
          navEl.scrollTop += delta;
          if (navEl.scrollTop !== prev) this.updatePointerTargets(drag);
        }
      }
    }

    const isSettling = drag.status === "settling";
    const followCfg = isSettling ? REORDER_SPRING.move : REORDER_SPRING.follow;
    const sibCfg = !drag.hasSwapped && drag.collapsedChildren.length > 0 ? REORDER_SPRING.collapse : REORDER_SPRING.move;

    stepSpring(drag.dragX, followCfg, dt);
    stepSpring(drag.dragY, followCfg, dt);
    stepSpring(drag.scale, REORDER_SPRING.move, dt);
    stepSpring(drag.tilt, REORDER_SPRING.tilt, dt);
    stepSpring(drag.elevation, REORDER_SPRING.elevation, dt);
    stepSpring(drag.pocketY, REORDER_SPRING.move, dt);
    stepSpring(drag.collapseBadge, REORDER_SPRING.collapse, dt);

    drag.vx *= 0.82;
    drag.vy *= 0.82;
    if (!isSettling) drag.tilt.target *= 0.85;

    const elapsedSinceLift = now - drag.liftMs;
    let tuckSettled = true;
    for (const child of drag.collapsedChildren) {
      if (elapsedSinceLift >= child.delayMs) {
        stepSpring(child.tuckSpring, REORDER_SPRING.collapse, dt);
        if (!isSpringSettled(child.tuckSpring, 0.04, 0.15)) tuckSettled = false;
      } else {
        tuckSettled = false;
      }
    }

    let layoutSettled = true;
    for (const sib of drag.siblings) {
      if (sib.id === drag.sourceId) continue;
      stepSpring(sib.springY, sibCfg, dt);
      if (!isSpringSettled(sib.springY)) layoutSettled = false;
    }
    for (const tr of drag.trailing) {
      stepSpring(tr.springY, REORDER_SPRING.collapse, dt);
      if (!isSpringSettled(tr.springY)) layoutSettled = false;
    }

    this.applyDragFrame(drag);

    if (isSettling) {
      const done = isSpringSettled(drag.dragX, 0.25, 0.6) && isSpringSettled(drag.dragY, 0.25, 0.6)
        && isSpringSettled(drag.scale, 0.0025, 0.015) && tuckSettled && layoutSettled;
      if (done) { this.finishDragNow(drag.cancelled); return; }
    }

    this.rafId = requestAnimationFrame(this.tick);
  };

  private applyDragFrame(drag: ActiveDrag): void {
    const listEl = this.opts.getList();
    const listTop = listEl ? listEl.getBoundingClientRect().top : 0;

    if (drag.floatingEl) {
      const x = drag.cardLeft + drag.dragX.value;
      drag.floatingEl.style.transform =
        `translate3d(${x.toFixed(2)}px, ${drag.dragY.value.toFixed(2)}px, 0) rotate(${drag.tilt.value.toFixed(2)}deg) scale(${drag.scale.value.toFixed(4)})`;
      drag.floatingEl.style.setProperty("--kulo-drag-elevation", Math.max(0, Math.min(1.2, drag.elevation.value)).toFixed(3));
    }
    if (drag.floatingBadgeEl) {
      const b = Math.max(0, drag.collapseBadge.value);
      drag.floatingBadgeEl.style.opacity = Math.min(1, b).toFixed(3);
      drag.floatingBadgeEl.style.transform = `scale(${(0.55 + 0.45 * b).toFixed(3)})`;
    }
    if (drag.floatingChevronEl) {
      drag.floatingChevronEl.style.transform = `rotate(${(-90 * Math.max(0, Math.min(1.08, drag.collapseBadge.value))).toFixed(1)}deg)`;
    }
    if (drag.pocketEl) {
      drag.pocketEl.style.transform = `translate3d(0, ${drag.pocketY.value.toFixed(2)}px, 0)`;
    }

    const liveCardLocalY = drag.dragY.value - listTop;
    for (const child of drag.collapsedChildren) {
      const p = Math.max(0, Math.min(1.08, child.tuckSpring.value));
      if (p >= 0.99 && Math.abs(child.tuckSpring.velocity) < 0.08) {
        child.el.style.opacity = "0";
        child.el.style.visibility = "hidden";
        child.el.style.pointerEvents = "none";
      } else {
        child.el.style.visibility = "visible";
        child.el.style.pointerEvents = "none";
        child.el.style.opacity = Math.max(0, 1 - p * 1.35).toFixed(3);
        child.el.style.transform = `translate3d(0, ${((liveCardLocalY - child.initialTop) * p).toFixed(2)}px, 0) scale(${(1 - 0.06 * Math.min(1, p)).toFixed(4)})`;
      }
    }

    for (const sib of drag.siblings) {
      if (sib.id === drag.sourceId) continue;
      const ty = sib.springY.value;
      const tf = Math.abs(ty) < 0.05 && Math.abs(sib.springY.target) < 0.05 ? "" : `translate3d(0, ${ty.toFixed(2)}px, 0)`;
      sib.el.style.transform = tf;
      for (const ch of sib.childEls) ch.style.transform = tf;
    }
    for (const tr of drag.trailing) {
      const ty = tr.springY.value;
      tr.el.style.transform = Math.abs(ty) < 0.05 && Math.abs(tr.springY.target) < 0.05 ? "" : `translate3d(0, ${ty.toFixed(2)}px, 0)`;
    }
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;

    const now = performance.now();
    const dt = Math.max(0.004, (now - drag.lastMoveMs) / 1000);
    drag.vx = drag.vx * 0.5 + ((event.clientX - drag.lastX) / dt) * 0.5;
    drag.vy = drag.vy * 0.5 + ((event.clientY - drag.lastY) / dt) * 0.5;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    drag.lastMoveMs = now;

    if (drag.status === "arming") {
      const dist = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (drag.pointerType === "touch") {
        if (dist > REORDER_SPRING.touchCancelThresholdPx) this.abortArming(drag);
      } else if (dist > REORDER_SPRING.moveThresholdPx) {
        this.liftDrag(drag);
      }
    } else if (drag.status === "dragging") {
      event.preventDefault();
      this.updatePointerTargets(drag);
    }
  };

  private readonly onTouchMove = (event: TouchEvent): void => {
    if (this.drag && this.drag.status === "dragging") event.preventDefault();
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (drag.status === "arming") this.abortArming(drag);
    else if (drag.status === "dragging") this.startSettle(drag, false);
  };

  private readonly onPointerCancel = (): void => {
    if (this.suppressSyntheticCancel) return;
    const drag = this.drag;
    if (!drag) return;
    if (drag.status === "arming") this.abortArming(drag);
    else if (drag.status === "dragging") this.startSettle(drag, true);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    const drag = this.drag;
    if (!drag) return;
    if (drag.status === "dragging") { event.preventDefault(); this.startSettle(drag, true); }
    else if (drag.status === "arming") this.abortArming(drag);
  };
}
