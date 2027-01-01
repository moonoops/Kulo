import { act } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { SidebarSplit } from "../topics/sidebar-split";
import { PaneResizer, stepPaneSize } from "./pane-resizer";
import { WorkbenchShell } from "./workbench-shell";

const dom = createDomHarness();
const storage = new Map<string, string>();
beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});
afterEach(async () => { await dom.cleanup(); storage.clear(); });
afterAll(() => dom.teardown());

async function send(target: EventTarget, type: string, props: Record<string, unknown> = {}) {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }),
    { pointerId: 1, button: 0, clientX: 0, clientY: 0 }, props);
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

it("previews both widths, persists only on release, and restores the preferred size after remount", async () => {
  const shell = <WorkbenchShell sizeClass="expanded" leftCollapsed={false} rightCollapsed={false} sheet={undefined}
    onCloseSheet={vi.fn()} leftLabel="导航" rightLabel="记录" leftControl={null} titlebarContent={null}
    rightControl={null} leftContent="导航" centerContent="对话" rightContent="记录" rightResize={{ width: 780, onWidthChange: vi.fn() }} />;
  const start = () => dom.q('[data-side="start"]');
  const width = () => start().getAttribute("aria-valuenow");
  const right = () => dom.q('[data-side="end"]').getAttribute("aria-valuenow");
  await dom.mount(shell);
  expect([width(), right()]).toEqual(["248", "780"]);
  await send(start(), "pointerdown", { clientX: 250 });
  await send(window, "pointermove", { clientX: 350 });
  expect([width(), right()]).toEqual(["348", "692"]);
  expect(storage.size).toBe(0);
  await send(window, "pointerup");
  expect(storage.get("kulo:navigation-width")).toBe("348");
  await dom.unmount();
  await dom.mount(shell);
  expect(width()).toBe("348");
  await send(start(), "keydown", { key: "ArrowLeft" });
  expect(width()).toBe("324");
  await send(start(), "dblclick");
  expect(width()).toBe("248");
  expect(storage.size).toBe(0);
});

it.each(["Escape", "pointercancel", "blur", "unmount"])("cancels the height preview on %s and drops listeners", async reason => {
  const preview = vi.fn(), change = vi.fn();
  await dom.mount(<PaneResizer side="top" paneId="agents" label="Agents" size={180} bounds={{ min: 46, max: 300 }}
    resizing={false} onPreview={preview} onChange={change} />);
  const handle = dom.q('[role="separator"]');
  await send(handle, "pointerdown", { clientY: 190 });
  await send(window, "pointermove", { clientY: 90, clientX: 500 });
  await send(window, "pointerup", { pointerId: 2 });
  expect(preview).toHaveBeenLastCalledWith(80);
  if (reason === "Escape") expect((await send(document, "keydown", { key: "Escape" })).defaultPrevented).toBe(true);
  else if (reason === "unmount") await dom.unmount();
  else await send(window, reason);
  await send(window, "pointermove", { clientY: 210 });
  await send(window, "pointerup");
  expect(preview).toHaveBeenLastCalledWith(null);
  expect(change).not.toHaveBeenCalled();
});

it("keeps topic edits mounted when agents appear or disappear", async () => {
  const list = (visible: boolean) => <div><SidebarSplit agents={visible ? <div>Agent</div> : null}>
    <input aria-label="Rename" />
  </SidebarSplit></div>;
  await dom.mount(list(false));
  const input = dom.q("input");
  expect(document.querySelector('[data-side="top"]')).toBeNull();
  await dom.mount(list(true));
  expect(dom.q('[data-side="top"]').getAttribute("aria-orientation")).toBe("horizontal");
  expect(dom.q("input")).toBe(input);
  await dom.mount(list(false));
  expect(dom.q("input")).toBe(input);
});

it("remembers the list split as a fraction and only clamps it while space is tight", async () => {
  const observers = new Map<Element, () => void>();
  const OriginalObserver = ResizeObserver;
  vi.stubGlobal("ResizeObserver", class {
    constructor(private notify: () => void) {}
    observe(el: Element) { observers.set(el, this.notify); }
    disconnect() { observers.clear(); }
  });
  try {
    await dom.mount(<div><SidebarSplit agents={<div>Agent</div>}>Topics</SidebarSplit></div>);
    const split = dom.q(".kulo-sidebar-lists");
    const handle = dom.q('[data-side="top"]');
    const list = dom.q(".kulo-sidebar-agents");
    const topics = dom.q(".kulo-sidebar-topics");
    let available = 500;
    list.style.minHeight = "46px";
    topics.style.minHeight = "96px";
    Object.defineProperty(split.parentElement, "clientHeight", { value: 700 });
    Object.defineProperty(list, "clientHeight", { get: () => parseFloat(list.style.height) || 180 });
    Object.defineProperty(topics, "clientHeight", { get: () => available - list.clientHeight });
    await act(async () => { observers.get(split)!(); });
    await send(handle, "pointerdown", { clientY: 200 });
    await send(window, "pointermove", { clientY: 270 });
    await send(window, "pointerup");
    expect(list.style.height).toBe("250px");
    expect(storage.get("kulo:sidebar-agent-ratio")).toBe("0.5");
    for (const [space, upper] of [[160, 64], [700, 350]]) {
      available = space;
      await act(async () => { observers.get(split)!(); });
      expect(list.style.height).toBe(`${upper}px`);
      expect(handle.getAttribute("aria-valuenow")).toBe(String(upper));
    }
    await send(handle, "keydown", { key: "Enter" });
    expect(storage.size).toBe(0);
    expect(parseFloat(list.style.maxHeight)).toBeCloseTo(245);
  } finally {
    vi.stubGlobal("ResizeObserver", OriginalObserver);
  }
});

it("uses the correct direction and limits for horizontal and vertical separators", () => {
  const bounds = { min: 46, max: 300 };
  expect(stepPaneSize(180, "ArrowUp", false, bounds, "top", true)).toBe(156);
  expect(stepPaneSize(180, "ArrowDown", true, bounds, "top")).toBe(244);
  expect(stepPaneSize(180, "ArrowRight", false, bounds, "top")).toBeNull();
  expect(stepPaneSize(180, "ArrowRight", false, bounds, "start", true)).toBe(156);
  expect(stepPaneSize(180, "Home", false, bounds, "top")).toBe(46);
  expect(stepPaneSize(280, "ArrowDown", false, bounds, "top")).toBe(300);
  expect(stepPaneSize(180, "Enter", false, bounds, "top")).toBe("reset");
});
