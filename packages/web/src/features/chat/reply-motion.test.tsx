import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatDisplayItem, LiveStreamState } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeLiveState, makeTopic, noop, stubStorage } from "../../../test/helpers/fixtures";
import { ConversationMessageList, KuloLiveWaitRow } from "./conversation-message-row";
import { StreamingMessage } from "./message-motion";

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

  it("keeps the same three dots across thinking, tool batches and the next wait by default", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await mount([], waiting);
    const dots = one(".kulo-live-wait-pill .kulo-thinking-indicator");
    expect(dots?.children).toHaveLength(3);
    expect(dots?.getAttribute("aria-label")).toBe("思考中");
    const tools = [{ callId: "1", name: "read" }, { callId: "2", name: "bash" }];
    const pill = one(".kulo-live-wait-pill");
    animations.length = 0;
    for (const step of [{ streamingThinking: "检查中" }, { activeTools: tools }, { activeTools: tools.slice(1) }, {}, { activeTools: tools.slice(0, 1) }, {}]) {
      await mount([], { ...waiting, ...step });
      expect(one(".kulo-live-wait-pill")).toBe(pill);
      expect(one(".kulo-live-wait-status")?.textContent).toBe("");
      expect(one(".kulo-live-wait-pill [role=status]")).toBe(dots);
      expect(dots?.getAttribute("aria-label")).toBe("思考中");
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(animations).toHaveLength(0);
  });

  it.each([true, false])("only describes tools with process enabled, but always announces retries (bubble %s)", async bubbleMode => {
    const tool = { ...waiting, activeTools: [{ name: "read", callId: "1" }] };
    for (const showProcess of [true, false]) {
      const render = (live: LiveStreamState) => dom.mount(<KuloLiveWaitRow topicKey="root" bubbleMode={bubbleMode} live={live} showProcess={showProcess} />);
      await render(tool);
      expect(one("[role=status]")?.textContent).toBe(showProcess ? (bubbleMode ? "正在读取文件" : "正在读取文件…") : "");
      await render({ ...tool, retrying: { attempt: 2, at: now } });
      expect(one("[role=status]")?.textContent).toContain("重试（第 2 次）");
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
    expect(one(".kulo-stream-delta")?.textContent).toBe("好了");
    await mount([reply], stream);
    expect(one(".kulo-streaming-message")).toBeNull();
    expect(one(".kulo-stream-delta")).toBeNull();
    expect(document.querySelectorAll(".kulo-assistant-bubble")).toHaveLength(1);
    expect(animations.some(a => a.frames[0]?.transform)).toBe(false);
    await mount([reply], { ...waiting, activeTools: [{ name: "read", callId: "1" }] });
    expect(one(".kulo-live-wait-pill [role=status]")?.getAttribute("aria-label")).toBe("思考中");
  });

  it("protects independent members, retries and separate responses when a snapshot arrives", async () => {
    const live = { ...waiting, author: a, streamingText: reply.text };
    await mount([], live, true);
    await mount([{ ...reply, author: b }], live, true);
    expect(one(".kulo-streaming-message .kulo-bubble-sender")?.textContent).toBe("Echo");
    await mount([reply], { ...waiting, responseId: 8, retrying: { attempt: 1, at: now } });
    expect(one(".kulo-live-wait-pill")?.textContent).toContain("重试");
  });

  it("keeps the previous face until a new one arrives, without replaying on each chunk", async () => {
    const faces = () => Array.from(document.querySelectorAll(".kulo-chat-cat-avatar"), el => el.getAttribute("data-state"));
    await mount([], waiting);
    const thinking = one(".kulo-chat-cat-avatar");
    expect(faces()).toEqual(["thinking"]);
    await mount([], { ...waiting, streamingText: "准备" });
    expect(faces()).toEqual(["speaking", "thinking"]);
    expect(one('[data-state="thinking"].kulo-chat-cat-avatar')).toBe(thinking);
    const speaking = one(".kulo-chat-cat-avatar");
    await mount([], { ...waiting, streamingText: reply.text });
    expect(one(".kulo-chat-cat-avatar")).toBe(speaking);
    await mount([reply], makeLiveState());
    expect(faces()).toEqual(["idle", "speaking"]);
    expect(document.querySelectorAll(".kulo-chat-row-avatar")).toHaveLength(1);
  });

  it("does not replay a previous face when motion is re-enabled after a reply", async () => {
    document.documentElement.dataset.reduceMotion = "true";
    await mount([], waiting);
    await mount([], { ...waiting, streamingText: reply.text });
    expect(one(".kulo-reply-cat")).toBeNull();
    await mount([reply], makeLiveState());
    delete document.documentElement.dataset.reduceMotion;
    await mount([reply], makeLiveState());
    expect(document.querySelectorAll(".kulo-chat-cat-avatar")).toHaveLength(1);
    expect(one(".kulo-chat-cat-avatar")?.getAttribute("data-state")).toBe("idle");
  });
});

describe("incremental reply text", () => {
  const render = (text: string, bubbleMode = false) => dom.mount(<StreamingMessage text={text} bubbleMode={bubbleMode} />);

  it.each([false, true])("keeps the prefix and recent chunks stable, even in a burst (bubble %s)", async bubble => {
    const start = "我看过**报告**，";
    await render(start, bubble);
    expect(one(".kulo-stream-delta")).toBeNull();
    const bold = one("strong");
    await render(start + "有两点", bubble);
    const added = one(".kulo-stream-delta");
    expect(added?.textContent).toBe("有两点");
    let text = start + "有两点建议";
    await render(text, bubble);
    expect(one(".kulo-stream-delta")).toBe(added);
    for (let i = 0; i < 20; i++) await render(text += "嗯", bubble);
    expect(one("strong")).toBe(bold);
    expect(one("p")?.textContent).toBe(text.replaceAll("**", ""));
    expect(document.querySelectorAll(".kulo-stream-delta").length).toBeLessThanOrEqual(4);
    await render("更正后的正文", bubble);
    expect(one(".kulo-stream-delta")).toBeNull();
    expect(animations).toHaveLength(0);
  });

  it("fades a new list once and only its appended item or text afterwards", async () => {
    const list = "行李\n\n- 雨伞\n- 水";
    await render("行李");
    await render(list);
    expect(animations.map(a => a.node.tagName)).toEqual(["UL"]);
    animations.length = 0;
    await render(list + "壶");
    expect(one("li:last-child .kulo-stream-delta")?.textContent).toBe("壶");
    expect(animations).toHaveLength(0);
    await render(list + "壶\n- 钥匙");
    expect(animations.map(a => a.node.textContent)).toEqual(["钥匙"]);
  });

  it("picks up after formatting without splitting a joined emoji", async () => {
    await render("**出发**");
    const bold = one("strong");
    await render("**出发**吧 👩");
    expect(one("strong")).toBe(bold);
    expect(one(".kulo-stream-delta")?.textContent).toBe("吧 👩");
    await render("**出发**吧 👩‍💻");
    expect(one(".kulo-stream-delta")).toBeNull();
    expect(one("p")?.textContent).toBe("出发吧 👩‍💻");
  });

  it("bounds catch-up work and leaves all received paragraphs readable", async () => {
    await render("开始");
    await render("开始" + "\n\n正文".repeat(60));
    expect(document.querySelectorAll("p")).toHaveLength(61);
    expect(animations).toHaveLength(4);
    expect(animations.every(a => a.node.tagName === "P")).toBe(true);
  });

  it("shows full snapshots, rewrites and reduced-motion updates without replay", async () => {
    await render("第一段\n\n下一段");
    await render("全新内容\n\n替换\n\n最后");
    expect(animations).toHaveLength(0);
    document.documentElement.dataset.reduceMotion = "true";
    await render("全新内容\n\n替换\n\n最后一句");
    await render("全新内容\n\n替换\n\n最后一句\n\n完成");
    expect(one(".kulo-stream-delta")).toBeNull();
    expect(one(".kulo-chat-markdown")?.textContent).toContain("最后一句");
    expect(animations).toHaveLength(0);
  });
});
