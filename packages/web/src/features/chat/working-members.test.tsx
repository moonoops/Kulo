import { act } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { setLanguage } from "../../kulo-i18n";
import type { WorkingMember } from "./chat-work";
import { WorkingMembers } from "./working-members";

const dom = createDomHarness();
const now = 1_800_000_000_000;
function working(id: string, epoch = 1, elapsed = 87_000): WorkingMember {
  const startedAt = now - elapsed;
  return { id, name: id, startedAt, ticketId: "ticket-" + id,
    work: { topicId: "team", conversationId: 42, memberId: id, runEpoch: epoch, startedAt } };
}
const a = working("Neon"), b = working("Astra", 4, 3_599_000);
const summary = (name: string) => dom.named(name + " 正在工作");
const pillOf = (name: string) => summary(name).closest<HTMLElement>(".kulo-work-pill")!;
const currentTimer = () => dom.q('[role="timer"]')?.textContent;
const stopLabel = (name: string) => `停止 ${name} 的本次任务`;
const pointer = (type: "pointerover" | "pointerout", pointerType = "mouse", relatedTarget: EventTarget | null = null) =>
  Object.assign(new Event(type, { bubbles: true, cancelable: true }), { pointerType, relatedTarget });

describe("WorkingMembers", () => {
  beforeAll(async () => {
    await dom.setup();
    setLanguage("zh-CN");
  });
  afterEach(async () => {
    await dom.cleanup();
    vi.restoreAllMocks();
  });
  afterAll(() => dom.teardown());

  it("only shows connected work and unmounts the elapsed clock on collapse or disconnect", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now });
    const onStop = vi.fn();
    const mount = (members: WorkingMember[], connected = true) =>
      dom.mount(<WorkingMembers members={members} onStop={onStop} connected={connected} />);
    await mount([]);
    expect(dom.q('[role="group"]')).toBeNull();
    await mount([a, b]);
    expect(dom.qa(".kulo-work-dots i")).toHaveLength(6);
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");
    expect(dom.q(".kulo-work-stop")).toBeNull();
    await dom.press(summary(a.name));
    expect(currentTimer()).toBe("01:27");
    await dom.press(summary(b.name));
    expect(dom.qa('[aria-expanded="true"]')).toHaveLength(1);
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");
    expect(currentTimer()).toBe("59:59");
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => vi.advanceTimersByTime(1000));
    expect(currentTimer()).toBe("01:00:00");
    await dom.press(summary(b.name));
    expect(vi.getTimerCount()).toBe(0);
    await dom.press(summary(a.name));
    await mount([a, b], false);
    expect(dom.q("button")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await mount([a, b]);
    expect(dom.q(".kulo-work-stop")).toBeNull();
    expect(onStop).not.toHaveBeenCalled();
  });

  it("closes with Escape inside the stop control and restores focus without bubbling", async () => {
    const onStop = vi.fn(), keyDown = vi.fn();
    await dom.mount(<div onKeyDown={keyDown}><WorkingMembers members={[a]} onStop={onStop} connected /></div>);
    await dom.press(summary(a.name));
    const focus = vi.spyOn(summary(a.name), "focus");
    const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
    await act(async () => { dom.named(stopLabel(a.name)).dispatchEvent(event); });
    expect(focus).toHaveBeenCalled();
    expect(keyDown).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(dom.q(".kulo-work-stop")).toBeNull();
    expect(onStop).not.toHaveBeenCalled();
  });

  it("only submits the selected member once, and acknowledges a confirmed stop even when the snapshot arrives first", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let confirm!: () => void;
    const onStop = vi.fn(() => new Promise<void>((resolve) => { confirm = resolve; }));
    const mount = (members: WorkingMember[]) => dom.mount(<WorkingMembers members={members} onStop={onStop} connected />);
    await mount([a, b]);
    await dom.press(summary(a.name));
    await dom.click(stopLabel(a.name));
    const pending = dom.named(stopLabel(a.name));
    expect(pending.hasAttribute("disabled") || pending.getAttribute("aria-disabled") === "true").toBe(true);
    await act(async () => { pending.click(); });
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledWith(a);
    await mount([b]);
    expect(dom.q(".kulo-work-stopped")).toBeNull();
    await dom.press(summary(b.name));
    await act(async () => { confirm(); });
    expect(dom.q(".kulo-work-stopped").textContent).toContain("Neon已停止");
    await act(async () => vi.advanceTimersByTime(740));
    expect(dom.q(".kulo-work-stopped")).toBeNull();
    expect(summary(b.name).getAttribute("aria-expanded")).toBe("true");
  });

  it("reports stop failure, keeps the work visible, and allows retry", async () => {
    const onStop = vi.fn().mockRejectedValueOnce(new Error("操作被拒绝")).mockResolvedValueOnce(undefined);
    await dom.mount(<WorkingMembers members={[a, b]} onStop={onStop} connected />);
    await dom.press(summary(a.name));
    await dom.click(stopLabel(a.name));
    expect(dom.q('[role="alert"]').textContent).toContain("操作被拒绝");
    expect(dom.named("Neon 停止失败").getAttribute("aria-expanded")).toBe("true");
    expect(dom.named(stopLabel(a.name)).textContent).toContain("重试");
    await dom.click(stopLabel(a.name));
    expect(onStop).toHaveBeenCalledTimes(2);
    expect(dom.q('[role="alert"]')).toBeNull();
    expect(dom.q(".kulo-work-stopped")).not.toBeNull();
  });

  it("keeps a delegating coordinator visible and timed without allowing a cascading stop", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now });
    const kulo = working("Kulo"), onStop = vi.fn().mockResolvedValue(undefined);
    const mount = (member: WorkingMember) => dom.mount(<WorkingMembers members={[member, b]} onStop={onStop} connected />);
    await mount(kulo);
    await dom.press(summary(kulo.name));
    await mount({ ...kulo, work: { ...kulo.work, stopBlocked: "delegating" } });
    expect(currentTimer()).toBe("01:27");
    expect(dom.named("Kulo 正在协调成员任务").getAttribute("aria-expanded")).toBe("true");
    const disabled = dom.named(stopLabel(kulo.name));
    expect(disabled.hasAttribute("disabled")).toBe(true);
    expect(document.getElementById(disabled.getAttribute("aria-describedby")!)?.textContent).toBe("正在协调成员任务");
    await act(async () => { disabled.click(); });
    expect(onStop).not.toHaveBeenCalled();
    await mount(kulo);
    await dom.click(stopLabel(kulo.name));
    expect(onStop).toHaveBeenCalledWith(kulo);
  });

  it("invalidates open controls when a run changes and ignores late responses for the old generation", async () => {
    let confirm!: () => void;
    const onStop = vi.fn(() => new Promise<void>((resolve) => { confirm = resolve; }));
    const mount = (member: WorkingMember) => dom.mount(<WorkingMembers members={[member]} onStop={onStop} connected />);
    await mount(a);
    await dom.press(summary(a.name));
    const oldStop = dom.named(stopLabel(a.name));
    await dom.press(oldStop);
    await mount(working(a.id, 2));
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");
    await dom.press(summary(a.name));
    await act(async () => { confirm(); oldStop.click(); });
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(dom.q(".kulo-work-stopped")).toBeNull();
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("true");
    await mount(working(a.id, 2, 2000));
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");
    await dom.press(summary(a.name));
    await mount({ ...working(a.id, 2, 2000), ticketId: "parallel-work" });
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");
  });

  it("does not reopen a successfully stopped run while the previous snapshot is still visible", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onStop = vi.fn().mockResolvedValue(undefined);
    const mount = (member: WorkingMember) => dom.mount(<WorkingMembers members={[member]} onStop={onStop} connected />);
    await mount(a);
    await dom.press(summary(a.name));
    await dom.click(stopLabel(a.name));
    expect(dom.q(".kulo-work-stopped")).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(740));
    expect(dom.q(".kulo-work-stopped")).toBeNull();
    expect(dom.q("button")).toBeNull();
    await mount(working(a.id, 2));
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");
  });

  it("expands on mouse hover after a brief intent delay, switches immediately across pills, and collapses on mouse leave", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now });
    const onStop = vi.fn().mockResolvedValue(undefined);
    await dom.mount(<WorkingMembers members={[a, b]} onStop={onStop} connected />);

    // Touch pointers never trigger hover expansion.
    await act(async () => { pillOf(a.name).dispatchEvent(pointer("pointerover", "touch")); });
    await act(async () => vi.advanceTimersByTime(200));
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");

    // Mouse hover opens after the intent delay and cancels if the cursor leaves early.
    await act(async () => { pillOf(a.name).dispatchEvent(pointer("pointerover", "mouse")); });
    await act(async () => vi.advanceTimersByTime(20));
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");
    await act(async () => { pillOf(a.name).dispatchEvent(pointer("pointerout", "mouse")); });
    await act(async () => vi.advanceTimersByTime(100));
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");

    await act(async () => { pillOf(a.name).dispatchEvent(pointer("pointerover", "mouse")); });
    await act(async () => vi.advanceTimersByTime(45));
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("true");
    expect(currentTimer()).toBe("01:27");

    // Clicking summary right after hover opened does not snap it shut in the user's face.
    await dom.press(summary(a.name));
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("true");

    // Moving directly to another pill switches immediately without waiting for the enter delay.
    await act(async () => {
      pillOf(a.name).dispatchEvent(pointer("pointerout", "mouse", pillOf(b.name)));
      pillOf(b.name).dispatchEvent(pointer("pointerover", "mouse", pillOf(a.name)));
    });
    expect(summary(a.name).getAttribute("aria-expanded")).toBe("false");
    expect(summary(b.name).getAttribute("aria-expanded")).toBe("true");
    expect(currentTimer()).toBe("59:59");

    // Leaving with the mouse collapses after the grace buffer.
    await act(async () => { pillOf(b.name).dispatchEvent(pointer("pointerout", "mouse")); });
    await act(async () => vi.advanceTimersByTime(100));
    expect(summary(b.name).getAttribute("aria-expanded")).toBe("true");
    await act(async () => vi.advanceTimersByTime(50));
    expect(summary(b.name).getAttribute("aria-expanded")).toBe("false");
    expect(dom.q(".kulo-work-stop")).toBeNull();
  });

  it("keeps pending and failed stop controls pinned open when the mouse leaves or hovers another pill", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now });
    let rejectStop!: (err: Error) => void;
    const onStop = vi.fn(() => new Promise<void>((_, reject) => { rejectStop = reject; }));
    await dom.mount(<WorkingMembers members={[a, b]} onStop={onStop} connected />);

    await act(async () => { pillOf(a.name).dispatchEvent(pointer("pointerover", "mouse")); });
    await act(async () => vi.advanceTimersByTime(45));
    await dom.click(stopLabel(a.name));

    // Pending stop stays pinned even on leave and hover over another pill.
    await act(async () => {
      dom.named("Neon 正在停止").closest<HTMLElement>(".kulo-work-pill")!.dispatchEvent(pointer("pointerout", "mouse"));
      pillOf(b.name).dispatchEvent(pointer("pointerover", "mouse"));
    });
    await act(async () => vi.advanceTimersByTime(300));
    expect(dom.named("Neon 正在停止").getAttribute("aria-expanded")).toBe("true");
    expect(summary(b.name).getAttribute("aria-expanded")).toBe("false");

    // Failed stop remains pinned so the retry control stays visible.
    await act(async () => { rejectStop(new Error("网络异常")); });
    await act(async () => {
      dom.named("Neon 停止失败").closest<HTMLElement>(".kulo-work-pill")!.dispatchEvent(pointer("pointerout", "mouse"));
    });
    await act(async () => vi.advanceTimersByTime(300));
    expect(dom.named("Neon 停止失败").getAttribute("aria-expanded")).toBe("true");
    expect(dom.named(stopLabel(a.name)).textContent).toContain("重试");
  });
});
