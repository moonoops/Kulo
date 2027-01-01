import { act } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { SidebarReorderList } from "./sidebar-reorder-list";

const dom = createDomHarness();
beforeAll(() => dom.setup());
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.querySelectorAll(".kulo-sidebar-floating").forEach(el => el.remove());
  await dom.cleanup();
});
afterAll(() => dom.teardown());

function makeRect(x: number, y: number, width: number, height: number): DOMRect {
  return { x, y, width, height, top: y, left: x, right: x + width, bottom: y + height, toJSON: () => ({}) } as DOMRect;
}

function stubRowRects(root: Element, heights: number[], gap = 2) {
  const list = root.querySelector(".kulo-sidebar-order")!;
  let y = 0;
  const entries = [...root.querySelectorAll<HTMLElement>(".kulo-sidebar-entry")];
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(makeRect(0, 0, 260, heights.reduce((a, b) => a + b + gap, 0)));
  entries.forEach((entry, i) => {
    const h = heights[i] ?? 46;
    const r = makeRect(0, y, 260, h);
    vi.spyOn(entry, "getBoundingClientRect").mockReturnValue(r);
    // Simulate React Aria GridListItem's display:contents gridcell returning a 0x0 box in real browsers.
    const gridCell = entry.querySelector<HTMLElement>('[role="gridcell"]');
    if (gridCell) vi.spyOn(gridCell, "getBoundingClientRect").mockReturnValue(makeRect(0, 0, 0, 0));
    const navRow = entry.querySelector<HTMLElement>(".kulo-navigation-row");
    if (navRow) vi.spyOn(navRow, "getBoundingClientRect").mockReturnValue(r);
    y += h + gap;
  });
}

function pointer(type: string, init: { clientX?: number; clientY?: number; pointerId?: number; pointerType?: string; button?: number } = {}) {
  return Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    button: init.button ?? 0,
    pointerId: init.pointerId ?? 1,
    pointerType: init.pointerType ?? "mouse",
    clientX: init.clientX ?? 40,
    clientY: init.clientY ?? 20,
  });
}

function mockReducedMotion(matches: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? matches : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    onchange: null,
    dispatchEvent: vi.fn(),
  }));
}

it.each([
  ["kulo-personal-bot-select", "keydown"],
  ["kulo-topic-select", "focusout"],
])("limits pointer drag focus to the current interaction on %s", async (className, reset) => {
  mockReducedMotion(true);
  const onReorder = vi.fn();
  const rows = ["A", "B"].map(id => ({ id, label: id, content: <div className="kulo-navigation-row"><button className={className}>{id}</button></div> }));
  await dom.mount(<SidebarReorderList label="List" className="list" rows={rows} onReorder={onReorder} />);
  const nav = dom.q("nav");
  stubRowRects(nav, [46, 46]);
  const button = dom.named("B");

  await act(async () => { button.dispatchEvent(pointer("pointerdown", { clientY: 70 })); });
  expect(nav.hasAttribute("data-pointer-drag-focus")).toBe(false);

  // Moving > 7px lifts into spring reorder and marks pointer-drag focus suppression
  await act(async () => { window.dispatchEvent(pointer("pointermove", { clientY: 16 })); });
  expect(nav.hasAttribute("data-pointer-drag-focus")).toBe(true);
  const floating = document.querySelector<HTMLElement>(".kulo-sidebar-floating");
  expect(floating).not.toBeNull();
  expect(floating?.style.width).toBe("260px");
  expect(floating?.style.height).toBe("46px");
  expect(floating?.querySelector(".kulo-sidebar-grip")).toBeNull();

  // Releasing commits the reorder and clears the floating overlay
  await act(async () => { window.dispatchEvent(pointer("pointerup", { clientY: 16 })); });
  expect(onReorder).toHaveBeenCalledWith(["B", "A"]);
  expect(document.querySelector(".kulo-sidebar-floating")).toBeNull();
  expect(nav.hasAttribute("data-pointer-drag-focus")).toBe(true);

  await act(async () => {
    button.dispatchEvent(Object.assign(new Event(reset, { bubbles: true }), { key: "ArrowUp" }));
  });
  expect(nav.hasAttribute("data-pointer-drag-focus")).toBe(false);
});

it("activates spring lift on long-press and cancels cleanly on Escape without reordering", async () => {
  vi.useFakeTimers();
  mockReducedMotion(true);
  const onReorder = vi.fn();
  const rows = ["A", "B"].map(id => ({ id, label: id, content: <div className="kulo-navigation-row"><button className="kulo-personal-bot-select">{id}</button></div> }));
  await dom.mount(<SidebarReorderList label="List" className="list" rows={rows} onReorder={onReorder} />);
  const nav = dom.q("nav");
  stubRowRects(nav, [46, 46]);
  const button = dom.named("B");

  await act(async () => { button.dispatchEvent(pointer("pointerdown", { clientY: 70 })); });
  expect(document.querySelector(".kulo-sidebar-floating")).toBeNull();

  await act(async () => { vi.advanceTimersByTime(190); });
  expect(document.querySelector(".kulo-sidebar-floating")).not.toBeNull();

  await act(async () => { window.dispatchEvent(pointer("pointermove", { clientY: 12 })); });
  await act(async () => { window.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" })); });
  expect(onReorder).not.toHaveBeenCalled();
  expect(document.querySelector(".kulo-sidebar-floating")).toBeNull();
});

it("animates spring collapse on lift and spring re-expand after landing an expanded topic", async () => {
  mockReducedMotion(false);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const rafQueue: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

  const advanceFrames = async (count: number) => {
    for (let i = 0; i < count; i++) {
      now += 16;
      const batch = rafQueue.splice(0, rafQueue.length);
      await act(async () => { batch.forEach(cb => cb(now)); });
    }
  };

  const onReorder = vi.fn();
  const rows = [
    { id: "t1", label: "Topic 1", content: <div className="kulo-navigation-row kulo-topic-row"><button className="kulo-topic-select">Topic 1</button></div> },
    { id: "c1", label: "Item 1", parentId: "t1", content: <div className="kulo-navigation-row kulo-topic-row"><button className="kulo-topic-select">Item 1</button></div> },
    { id: "c2", label: "Item 2", parentId: "t1", content: <div className="kulo-navigation-row kulo-topic-row"><button className="kulo-topic-select">Item 2</button></div> },
    { id: "t2", label: "Topic 2", content: <div className="kulo-navigation-row kulo-topic-row"><button className="kulo-topic-select">Topic 2</button></div> },
  ];
  await dom.mount(<SidebarReorderList label="Topics" className="kulo-topic-tree" rows={rows} onReorder={onReorder} />);
  const nav = dom.q("nav");
  stubRowRects(nav, [46, 32, 32, 46]);
  const t1Btn = dom.named("Topic 1");
  const c1El = nav.querySelector<HTMLElement>('[data-row-id="c1"]')!;
  const t2El = nav.querySelector<HTMLElement>('[data-row-id="t2"]')!;

  // Lift via vertical drag > 7px
  await act(async () => { t1Btn.dispatchEvent(pointer("pointerdown", { clientY: 20 })); });
  await act(async () => { window.dispatchEvent(pointer("pointermove", { clientY: 32 })); });

  const floating = document.querySelector(".kulo-sidebar-floating");
  expect(floating).not.toBeNull();
  expect(floating?.querySelector(".kulo-sidebar-bundle-badge")?.textContent).toBe("+2");

  // During spring collapse, c1 glides upward into t1 and t2 springs upward to close the 68px gap
  await advanceFrames(10);
  expect(c1El.style.transform).toContain("translate3d(");
  expect(Number(c1El.style.opacity)).toBeLessThan(1);
  expect(t2El.style.transform).toContain("translate3d(0, -");

  // Drag below Topic 2 and release
  await act(async () => { window.dispatchEvent(pointer("pointermove", { clientY: 96 })); });
  await advanceFrames(4);
  await act(async () => { window.dispatchEvent(pointer("pointerup", { clientY: 96 })); });

  // Advance frames until settle completes and commits reorder
  await advanceFrames(45);
  expect(onReorder).toHaveBeenCalledWith(["t2", "t1"]);
  expect(document.querySelector(".kulo-sidebar-floating")).toBeNull();

  // Immediately after commit, children are actively animating spring re-expand, then clean up once settled
  await advanceFrames(60);
  expect(c1El.style.transform).toBe("");
  expect(c1El.style.opacity).toBe("");
  expect(t2El.style.transform).toBe("");
});
