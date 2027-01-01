import { act } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeTopic } from "../../../test/helpers/fixtures";
import { TopicTreeRow } from "./topic-navigation";

const dom = createDomHarness();
beforeAll(() => dom.setup());
afterEach(() => dom.cleanup());
afterAll(() => dom.teardown());

it("keeps the topic button and its keyboard target intact across working, attention, failed, and idle transitions", async () => {
  const topic = makeTopic({ id: "group", title: "设计" });
  const onSelect = vi.fn();
  const render = (working: boolean, attentionCount = 0, failureCount = 0) => dom.mount(
    <TopicTreeRow topic={topic} connected selected expanded={false} expandable={false} attentionCount={attentionCount} failureCount={failureCount}
      activity={{ working, running: false, queued: false, unread: false }} onSelect={onSelect}
      onToggle={vi.fn()} onTopicsChange={vi.fn()} onPatch={vi.fn()} onRequestDelete={vi.fn()} />,
  );
  await render(false);
  const button = dom.named(topic.title);
  const avatar = dom.q(".kulo-work-avatar", button);
  expect(avatar.getAttribute("aria-hidden")).toBe("true");
  expect(avatar.querySelector("button, [tabindex]")).toBeNull();
  expect(avatar.hasAttribute("data-working")).toBe(false);
  await render(true);
  expect(dom.named(topic.title)).toBe(button);
  expect(avatar.dataset.working).toBe("true");
  expect(avatar.dataset.ring).toBe("working");
  await render(true, 1);
  expect(avatar.dataset.ring).toBe("attention");
  expect(document.getElementById(button.getAttribute("aria-describedby")!)?.getAttribute("aria-label"))
    .toBe("正在工作，1 项待处理");
  await render(true, 1, 1);
  expect(avatar.dataset.ring).toBe("failed");
  await act(async () => {
    for (const type of ["keydown", "keyup"]) {
      button.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { key: "Enter", code: "Enter", keyCode: 13 }));
    }
  });
  expect(onSelect).toHaveBeenCalledWith(topic.id);
  expect(onSelect).toHaveBeenCalledTimes(1);
  await render(false, 1);
  expect(avatar.hasAttribute("data-working")).toBe(false);
  expect(avatar.dataset.ring).toBe("attention");
  expect(document.getElementById(button.getAttribute("aria-describedby")!)?.getAttribute("aria-label")).toBe("1 项待处理");
});
