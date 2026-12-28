import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatDisplayItem, LiveStreamState } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeLiveState, makeTopic, noop, stubStorage } from "../../../test/helpers/fixtures";
import { ConversationMessageList } from "./conversation-message-row";

const dom = createDomHarness();
const a = { id: "a", name: "Echo" };
const b = { id: "b", name: "Evolver" };
const now = new Date(2026, 11, 28, 12, 0).getTime();
const reply: ChatDisplayItem = { id: 2, role: "assistant", text: "准备好了", createdAt: now, responseId: 4 };
const waiting = makeLiveState({ busy: true, responseId: 4 });
const animations: { node: Element; frames: Keyframe[] }[] = [];
const one = (selector: string) => document.querySelector(selector);
function mount(messages: ChatDisplayItem[], live: LiveStreamState, group = false, withCard = false) {
  const topic = group ? makeTopic({ collaboration: { kind: "topic", members: ["a", "b"], revision: 1 } }) : undefined;
  return dom.mount(
    <ConversationMessageList activeTopicId={topic?.id ?? "root"} topic={topic} agentName="Kulo"
      connected showProcess={false} outboxReady responseMessages={messages} pendingMessages={[]} pendingSubmissions={[]}
      updates={withCard ? [{ at: now + 1, node: <div key="card" /> }] : undefined}
      viewingHistory={false} live={live} deliveryStatusNow={now} animateMessageEntry={() => true} animateLiveEntry
      isEditingSubmission={() => false} onPreviewImage={noop} onReply={noop} onSideQuestion={noop} onNavigateReply={noop}
      onRetrySubmission={noop} onEditSubmission={noop} onResumePaused={noop} onAdjustCard={noop} />,
  );
}

beforeAll(async () => {
  stubStorage();
  await dom.setup();
  vi.stubGlobal("Image", class extends EventTarget {});
  Object.defineProperty(Element.prototype, "animate", { configurable: true, value(this: Element, frames: Keyframe[]) {
    animations.push({ node: this, frames });
    return { cancel: noop, finished: Promise.resolve() };
  } });
});
afterEach(async () => {
  await dom.cleanup();
  delete document.documentElement.dataset.reduceMotion;
  animations.length = 0;
});
afterAll(() => { Reflect.deleteProperty(Element.prototype, "animate"); dom.teardown(); });

describe("bubble groups and response handoff", () => {
  it("keeps one sender at the start, one avatar and time at the end, with per-message actions", async () => {
    const first = { ...reply, author: a };
    const next = { ...first, id: 3, responseId: 5, createdAt: now + 2 };
    const idle = makeLiveState();
    await mount([first, next], idle, true);
    expect(one('[data-message-id="2"] .kulo-bubble-sender')?.textContent).toBe("Echo");
    expect(one('[data-message-id="2"] [data-spacer]')).not.toBeNull();
    expect(one('[data-message-id="2"] .kulo-bubble-time')).toBeNull();
    expect(one('[data-message-id="3"] .kulo-bubble-sender')).toBeNull();
    expect(one('[data-message-id="3"] .kulo-chat-row-avatar[aria-label="Echo"]')).not.toBeNull();
    expect(one('[data-message-id="3"] .kulo-bubble-time')?.getAttribute("data-time")).toBe("12:00");
    expect(document.querySelectorAll(".kulo-message-footer time")).toHaveLength(2);
    await mount([first, next], idle, true, true);
    expect(document.querySelectorAll(".kulo-bubble-sender")).toHaveLength(2);
    expect(document.querySelectorAll(".kulo-bubble-time")).toHaveLength(2);
  });

  it("keeps a single untimed indicator when a bubble alternates between waiting and thinking", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await mount([], waiting);
    const dots = one(".kulo-live-wait-pill .kulo-thinking-indicator");
    expect(dots?.children).toHaveLength(3);
    expect(dots?.getAttribute("aria-label")).toBe("思考中");
    for (const streamingThinking of [undefined, "检查中", ""]) {
      await mount([], { ...waiting, streamingThinking });
      expect(one(".kulo-live-wait-status")?.textContent).toBe("");
      expect(one(".kulo-live-wait-pill [role=status]")).toBe(dots);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it.each([false, true])("hands a wait directly to a complete reply, including reduced motion (%s)", async reduced => {
    if (reduced) document.documentElement.dataset.reduceMotion = "true";
    await mount([], waiting);
    expect(one(".kulo-live-wait-pill [role=status]")).not.toBeNull();
    expect(animations.some(a => a.frames[0]?.transform)).toBe(!reduced);
    animations.length = 0;
    await mount([reply], { ...waiting });
    expect(one(".kulo-live-wait-pill")).toBeNull();
    expect(animations.some(a => a.frames[0]?.opacity !== undefined)).toBe(true);
    expect(animations.some(a => a.frames[0]?.clipPath)).toBe(!reduced);
    animations.length = 0;
    await mount([reply], { ...waiting });
    expect(one(".kulo-live-wait-pill")).toBeNull();
    await mount([reply], makeLiveState());
    expect(animations).toHaveLength(0);
  });

  it("does not duplicate a stream, replay an entrance on each token, or insert a second wait", async () => {
    await mount([], waiting);
    await mount([], { ...waiting, streamingText: "准备" });
    expect(animations.filter(a => a.frames[0]?.clipPath)).toHaveLength(1);
    const stream = { ...waiting, streamingText: reply.text };
    animations.length = 0;
    await mount([], stream);
    expect(animations).toHaveLength(0);
    await mount([reply], stream);
    expect(one(".kulo-streaming-message")).toBeNull();
    expect(document.querySelectorAll(".kulo-assistant-bubble")).toHaveLength(1);
    expect(animations.some(a => a.frames[0]?.transform)).toBe(false);
    await mount([reply], { ...waiting, activeTools: [{ name: "read", callId: "1" }] });
    expect(one(".kulo-live-wait-pill [role=status]")?.textContent).toBe("正在读取文件");
  });

  it("protects independent members, retries and separate responses when a snapshot arrives", async () => {
    const live = { ...waiting, author: a, streamingText: reply.text };
    await mount([], live, true);
    await mount([{ ...reply, author: b }], live, true);
    expect(one(".kulo-streaming-message .kulo-bubble-sender")?.textContent).toBe("Echo");
    await mount([reply], { ...waiting, responseId: 8, retrying: { attempt: 1, at: now } });
    expect(one(".kulo-live-wait-pill")?.textContent).toContain("重试");
  });
});
