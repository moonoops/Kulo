import { act } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { SidebarReorderList } from "./sidebar-reorder-list";

const dom = createDomHarness();
beforeAll(() => dom.setup());
afterEach(() => dom.cleanup());
afterAll(() => dom.teardown());

it.each([
  ["kulo-personal-bot-select", "keydown"],
  ["kulo-topic-select", "focusout"],
])("limits pointer drag focus to the current interaction on %s", async (className, reset) => {
  const rows = ["A", "B"].map(id => ({ id, label: id, content: <button className={className}>{id}</button> }));
  await dom.mount(<SidebarReorderList label="List" className="list" rows={rows} onReorder={vi.fn()} />);
  const nav = dom.q("nav");
  const button = dom.named("B");
  const row = button.closest(".kulo-sidebar-entry")!;
  const dataTransfer = { items: { add: vi.fn() }, dropEffect: "move" };
  async function send(target: Element, type: string) {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer, key: "ArrowUp" });
    await act(async () => { target.dispatchEvent(event); });
  }

  await send(button, "pointerdown");
  expect(nav.hasAttribute("data-pointer-drag-focus")).toBe(false);
  await send(row, "dragstart");
  // Moving a focused DOM node can fire focusout before the native drag ends.
  await send(button, "focusout");
  await send(row, "dragend");
  expect(nav.hasAttribute("data-pointer-drag-focus")).toBe(true);
  await send(button, reset);
  expect(nav.hasAttribute("data-pointer-drag-focus")).toBe(false);
});
