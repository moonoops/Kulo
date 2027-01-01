import type { SidebarEntry } from "./sidebar-order";

export interface SpringState {
  value: number;
  velocity: number;
  target: number;
}

export interface SpringConfig {
  stiffness: number;
  damping: number;
}

// "灵动弹簧" tuned physics constants
export const REORDER_SPRING = {
  move: { stiffness: 420, damping: 28 } as SpringConfig,
  follow: { stiffness: 1250, damping: 68 } as SpringConfig,
  tilt: { stiffness: 260, damping: 22 } as SpringConfig,
  elevation: { stiffness: 360, damping: 32 } as SpringConfig,
  // Slightly softer, clearly legible springs for expanded-topic tuck-in & cascade re-expand
  collapse: { stiffness: 280, damping: 23 } as SpringConfig,
  expand: { stiffness: 260, damping: 20 } as SpringConfig,
  pressScale: 0.985,
  liftScale: 1.03,
  liftVelocityImpulse: 0.55,
  maxTiltDeg: 1.8,
  xResistance: 0.14,
  maxXOffsetPx: 14,
  holdDelayMouseMs: 180,
  holdDelayTouchMs: 220,
  moveThresholdPx: 7,
  touchCancelThresholdPx: 10,
  hysteresisPx: 4,
  expandStaggerMs: 26,
} as const;

export function createSpring(initial = 0): SpringState {
  return { value: initial, velocity: 0, target: initial };
}

export function stepSpring(s: SpringState, cfg: SpringConfig, dt: number): void {
  const substeps = 2;
  const h = Math.min(Math.max(dt, 0.001), 0.032) / substeps;
  for (let i = 0; i < substeps; i++) {
    const force = -cfg.stiffness * (s.value - s.target) - cfg.damping * s.velocity;
    s.velocity += force * h;
    s.value += s.velocity * h;
  }
}

export function isSpringSettled(s: SpringState, posEps = 0.2, velEps = 0.5): boolean {
  return Math.abs(s.value - s.target) < posEps && Math.abs(s.velocity) < velEps;
}

export interface MeasuredRow {
  id: string;
  parentId?: string;
  pinned?: boolean;
  top: number;
  height: number;
}

export interface DragSiblingUnit {
  id: string;
  initialTop: number;
  height: number;
  /** Effective slot height during drag (excludes own collapsed children for source row). */
  slotHeight: number;
  /** Dependent child row IDs that move together with this sibling (for OTHER expanded topics). */
  childIds: string[];
}

export interface CollapsedChildInfo {
  id: string;
  initialTop: number;
  height: number;
}

export interface DragLayoutPlan {
  sourceId: string;
  groupBaseTop: number;
  gap: number;
  siblings: DragSiblingUnit[];
  originIndex: number;
  collapsedChildren: CollapsedChildInfo[];
  collapsedHeight: number;
  /** Rows strictly below the movable sibling group (shift up/down when source collapses/expands). */
  trailingRowIds: string[];
}

const groupKey = (row: SidebarEntry) => `${row.pinned ? 1 : 0}:${row.parentId ?? ""}`;

export function buildDragLayout(rows: readonly MeasuredRow[], sourceId: string): DragLayoutPlan | null {
  const sourceIdx = rows.findIndex(r => r.id === sourceId);
  if (sourceIdx < 0) return null;
  const source = rows[sourceIdx]!;
  const targetGroup = groupKey(source);
  const isTopLevel = !source.parentId;

  // Infer row gap from first adjacent pair (fallback 2px matching .kulo-sidebar-order gap)
  let gap = 2;
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i]!.top - (rows[i - 1]!.top + rows[i - 1]!.height);
    if (d >= 0 && d <= 16) {
      gap = d;
      break;
    }
  }

  // Group child rows under their parent when moving top-level rows
  const childrenByParent = new Map<string, MeasuredRow[]>();
  if (isTopLevel) {
    for (const row of rows) {
      if (!row.parentId) continue;
      const list = childrenByParent.get(row.parentId) ?? [];
      list.push(row);
      childrenByParent.set(row.parentId, list);
    }
  }

  const siblings: DragSiblingUnit[] = [];
  let originIndex = -1;
  let lastGroupRowIndex = -1;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (groupKey(row) !== targetGroup) continue;
    const ownedChildren = isTopLevel ? (childrenByParent.get(row.id) ?? []) : [];
    const isSource = row.id === sourceId;
    if (isSource) originIndex = siblings.length;

    // Source topic's children collapse smoothly into the dragged card during drag;
    // other expanded sibling topics move as solid parent+children blocks.
    const slotHeight = isSource
      ? row.height + gap
      : row.height + gap + ownedChildren.reduce((sum, ch) => sum + ch.height + gap, 0);

    siblings.push({
      id: row.id,
      initialTop: row.top,
      height: row.height,
      slotHeight,
      childIds: isSource ? [] : ownedChildren.map(c => c.id),
    });

    lastGroupRowIndex = i;
    if (ownedChildren.length) {
      const lastChildId = ownedChildren[ownedChildren.length - 1]!.id;
      const lastChildIdx = rows.findIndex(r => r.id === lastChildId);
      if (lastChildIdx > lastGroupRowIndex) lastGroupRowIndex = lastChildIdx;
    }
  }

  if (siblings.length < 2 || originIndex < 0) return null;

  const collapsedSourceRows = isTopLevel ? (childrenByParent.get(sourceId) ?? []) : [];
  const collapsedChildren: CollapsedChildInfo[] = collapsedSourceRows.map(c => ({
    id: c.id,
    initialTop: c.top,
    height: c.height,
  }));
  const collapsedHeight = collapsedChildren.reduce((sum, c) => sum + c.height + gap, 0);

  const trailingRowIds: string[] = [];
  if (lastGroupRowIndex >= 0) {
    for (let i = lastGroupRowIndex + 1; i < rows.length; i++) {
      trailingRowIds.push(rows[i]!.id);
    }
  }

  return {
    sourceId,
    groupBaseTop: siblings[0]!.initialTop,
    gap,
    siblings,
    originIndex,
    collapsedChildren,
    collapsedHeight,
    trailingRowIds,
  };
}

export function computeTargetIndex(
  plan: DragLayoutPlan,
  liveOrder: readonly string[],
  currentIndex: number,
  draggedCenterY: number,
  hysteresis = REORDER_SPRING.hysteresisPx,
): number {
  const byId = new Map(plan.siblings.map(s => [s.id, s]));
  let cursor = plan.groupBaseTop;
  const bounds: { top: number; mid: number; height: number }[] = [];
  for (const id of liveOrder) {
    const unit = byId.get(id)!;
    bounds.push({ top: cursor, mid: cursor + unit.slotHeight / 2, height: unit.slotHeight });
    cursor += unit.slotHeight;
  }

  let nextIdx = currentIndex;
  for (let i = 0; i < bounds.length; i++) {
    if (i < currentIndex && draggedCenterY < bounds[i]!.mid - hysteresis) {
      nextIdx = i;
      break;
    }
    if (i > currentIndex && draggedCenterY > bounds[i]!.mid + hysteresis) {
      nextIdx = i;
    }
  }
  return nextIdx;
}

export interface LayoutTargets {
  pocketTop: number;
  siblingOffsets: Map<string, number>;
  trailingOffset: number;
}

export function computeLayoutTargets(
  plan: DragLayoutPlan,
  liveOrder: readonly string[],
): LayoutTargets {
  const byId = new Map(plan.siblings.map(s => [s.id, s]));
  const siblingOffsets = new Map<string, number>();
  let y = plan.groupBaseTop;
  let pocketTop = plan.groupBaseTop;

  for (const id of liveOrder) {
    const unit = byId.get(id)!;
    if (id === plan.sourceId) {
      pocketTop = y;
    } else {
      siblingOffsets.set(id, y - unit.initialTop);
    }
    y += unit.slotHeight;
  }

  return {
    pocketTop,
    siblingOffsets,
    trailingOffset: -plan.collapsedHeight,
  };
}
