import { describe, expect, it } from "vitest";
import {
  buildDragLayout,
  computeLayoutTargets,
  computeTargetIndex,
  createSpring,
  isSpringSettled,
  REORDER_SPRING,
  stepSpring,
  type MeasuredRow,
} from "./sidebar-reorder-spring";

describe("sidebar reorder spring physics & layout", () => {
  it("converges smoothly under spring physics without divergence", () => {
    const s = createSpring(0);
    s.target = 100;
    let peak = 0;
    for (let i = 0; i < 60; i++) {
      stepSpring(s, REORDER_SPRING.move, 1 / 60);
      if (s.value > peak) peak = s.value;
    }
    expect(peak).toBeGreaterThan(100);
    expect(peak).toBeLessThan(112);
    expect(isSpringSettled(s)).toBe(true);
    expect(Math.abs(s.value - 100)).toBeLessThan(0.2);
  });

  it("collapses an expanded dragged topic while keeping other expanded topics as solid blocks", () => {
    const rows: MeasuredRow[] = [
      { id: "pin1", pinned: true, top: 0, height: 46 },
      { id: "topicA", top: 48, height: 46 },
      { id: "childA1", parentId: "topicA", top: 96, height: 32 },
      { id: "childA2", parentId: "topicA", top: 130, height: 32 },
      { id: "topicB", top: 164, height: 46 },
      { id: "childB1", parentId: "topicB", top: 212, height: 32 },
      { id: "topicC", top: 246, height: 46 },
    ];

    const plan = buildDragLayout(rows, "topicA");
    expect(plan).not.toBeNull();
    expect(plan!.groupBaseTop).toBe(48);
    expect(plan!.originIndex).toBe(0);
    expect(plan!.siblings.map(s => s.id)).toEqual(["topicA", "topicB", "topicC"]);
    // Dragged topic collapses its 2 children (32+2 + 32+2 = 68px)
    expect(plan!.collapsedChildren.map(c => c.id)).toEqual(["childA1", "childA2"]);
    expect(plan!.collapsedHeight).toBe(68);
    expect(plan!.siblings[0]!.slotHeight).toBe(48); // 46 + 2
    // Sibling topicB retains its childB1 as a solid block (46+2 + 32+2 = 82px)
    expect(plan!.siblings[1]!.childIds).toEqual(["childB1"]);
    expect(plan!.siblings[1]!.slotHeight).toBe(82);

    // Initially (before swapping), topicB & topicC shift up by -68px to close collapsed gap
    const initialTargets = computeLayoutTargets(plan!, ["topicA", "topicB", "topicC"]);
    expect(initialTargets.pocketTop).toBe(48);
    expect(initialTargets.siblingOffsets.get("topicB")).toBe(-68);
    expect(initialTargets.siblingOffsets.get("topicC")).toBe(-68);

    // After swapping topicA below topicB: topicB moves to top=48 (delta = 48 - 164 = -116), pocket sits at 48 + 82 = 130
    const swappedTargets = computeLayoutTargets(plan!, ["topicB", "topicA", "topicC"]);
    expect(swappedTargets.pocketTop).toBe(130);
    expect(swappedTargets.siblingOffsets.get("topicB")).toBe(48 - 164);
    expect(swappedTargets.siblingOffsets.get("topicC")).toBe(178 - 246);
  });

  it("tracks trailing rows below pinned groups so collapsing a pinned topic pulls unpinned rows up seamlessly", () => {
    const rows: MeasuredRow[] = [
      { id: "p1", pinned: true, top: 0, height: 46 },
      { id: "p1-c", parentId: "p1", top: 48, height: 32 },
      { id: "p2", pinned: true, top: 82, height: 46 },
      { id: "u1", top: 130, height: 46 },
      { id: "u2", top: 178, height: 46 },
    ];
    const plan = buildDragLayout(rows, "p1");
    expect(plan).not.toBeNull();
    expect(plan!.siblings.map(s => s.id)).toEqual(["p1", "p2"]);
    expect(plan!.trailingRowIds).toEqual(["u1", "u2"]);
    expect(plan!.collapsedHeight).toBe(34);
    const targets = computeLayoutTargets(plan!, ["p1", "p2"]);
    expect(targets.trailingOffset).toBe(-34);
  });

  it("keeps child item reordering scoped strictly inside its parent", () => {
    const rows: MeasuredRow[] = [
      { id: "topicA", top: 0, height: 46 },
      { id: "c1", parentId: "topicA", top: 48, height: 32 },
      { id: "c2", parentId: "topicA", top: 82, height: 32 },
      { id: "topicB", top: 116, height: 46 },
    ];
    const plan = buildDragLayout(rows, "c1");
    expect(plan).not.toBeNull();
    expect(plan!.siblings.map(s => s.id)).toEqual(["c1", "c2"]);
    expect(plan!.collapsedChildren).toEqual([]);
    expect(computeTargetIndex(plan!, ["c1", "c2"], 0, 106)).toBe(1);
    expect(computeTargetIndex(plan!, ["c2", "c1"], 1, 56)).toBe(0);
  });

  it("returns null for solitary non-movable groups", () => {
    const rows: MeasuredRow[] = [
      { id: "only", top: 0, height: 46 },
      { id: "onlyChild", parentId: "only", top: 48, height: 32 },
    ];
    expect(buildDragLayout(rows, "only")).toBeNull();
    expect(buildDragLayout(rows, "onlyChild")).toBeNull();
  });
});
