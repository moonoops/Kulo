import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ChatDisplayItem, LiveStreamState, TopicCollaboration, WorkspaceEffortMember } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeLiveState, makeTopic, noop, stubStorage } from "../../../test/helpers/fixtures";
import { CollaborationContext } from "../collaboration/context";
import { saveChatDisplayPreferences } from "./chat-display-preferences";
import { visibleMessageId } from "./conversation-files-button";
import { ConversationMessageList, liveResponseMessageId, mergeResponseMessages } from "./conversation-message-row";
import { responseMotionScopes } from "./message-motion";

const dom = createDomHarness();
const coder = { id: "code", name: "Coder" };
const current: WorkspaceEffortMember = {
  ...coder, name: "Builder", defaultLevel: "high", effort: "low", options: [{ id: "low" }, { id: "high" }],
};
const reply: ChatDisplayItem = {
  role: "assistant", id: 12, responseId: 20, text: "**已检查**", author: { ...coder, thinkingLevelOverride: "xhigh" },
};
const text = "🧑‍💻 @coDER 帮忙看看 ＠Coder\n> @Coder\n`@Coder` https://example.test/@Coder";
const mention = (word: string) => ({ ...coder, start: text.indexOf(word), end: text.indexOf(word) + word.length });
const user: ChatDisplayItem = {
  role: "user", id: 11, text, workspaceMentions: [mention("@coDER"), mention("＠Coder")],
};

function list(kind: TopicCollaboration["kind"], messages: ChatDisplayItem[], {
  members = [current], live = makeLiveState(), readOnly = false,
}: { members?: WorkspaceEffortMember[]; live?: LiveStreamState; readOnly?: boolean } = {}) {
  const topic = makeTopic({ id: kind, collaboration: { kind, members: members.map(m => m.id), revision: 1,
    parentId: kind === "item" ? "topic" : undefined } });
  const view = { topicId: kind, groupId: kind === "direct" ? undefined : "topic", revision: "1", members };
  return (
    <CollaborationContext.Provider value={{ agents: [], available: true, reload: async () => {}, editAgent: noop,
      editTopic: noop, openTopic: noop, efforts: { view, busy: false, select: noop } }}>
      <ConversationMessageList topic={topic} activeTopicId={kind} agentName="Kulo" readOnly={readOnly}
        connected showProcess={false} outboxReady responseMessages={messages} pendingMessages={[]} pendingSubmissions={[]}
        viewingHistory={false} live={live} deliveryStatusNow={0} animateMessageEntry={() => false} animateLiveEntry={false}
        isEditingSubmission={() => false} onPreviewImage={noop} onReply={noop} onSideQuestion={noop} onNavigateReply={noop}
        onRetrySubmission={noop} onEditSubmission={noop} onResumePaused={noop} onAdjustCard={noop} />
    </CollaborationContext.Provider>
  );
}

beforeAll(async () => { stubStorage(); await dom.setup(); });
afterEach(() => dom.cleanup());
afterAll(() => dom.teardown());

describe("group message effort controls", () => {
  it.each(["topic", "item"] as const)("binds only addressed text, the avatar and sender to the same member (%s)", async kind => {
    await dom.mount(list(kind, [user, reply]));
    const sent = document.querySelector(".kulo-chat-user-text")!;
    expect(sent.textContent).toBe(text);
    expect(Array.from(sent.querySelectorAll(".kulo-chat-member-mention"), el => el.textContent)).toEqual(["@coDER", "＠Coder"]);
    const buttons = document.querySelectorAll('[role="button"].kulo-chat-member-mention, button.kulo-chat-member-avatar, button.kulo-chat-member-name');
    expect(buttons.length).toBe(4);
    for (const trigger of buttons) {
      expect(trigger.getAttribute("aria-label")).toContain("Builder");
      expect(["true", "menu"]).toContain(trigger.getAttribute("aria-haspopup"));
      expect(trigger.closest('[aria-hidden="true"]')).toBeNull();
    }
    expect(document.querySelector(".kulo-chat-member-name")?.textContent).toBe("Coder (XHigh)");
    expect(document.querySelector(".kulo-assistant-bubble strong")?.textContent).toBe("已检查");
    await dom.press(document.querySelector<HTMLElement>('[data-role="user"] .kulo-message-action')!);
    expect(dom.clipboardWrites).toEqual([text]);
    await dom.mount(list(kind, [user, reply], { members: [{ ...current, effort: "high" }] }));
    expect(document.querySelector(".kulo-chat-member-name")?.textContent).toBe("Coder (XHigh)");
  });

  it("preserves snapshots without assigning old or stale mentions to a namesake", async () => {
    const untracked = { ...user, id: 1, workspaceMentions: undefined };
    const stale = { ...user, id: 2, workspaceMentions: [{ ...mention("@coDER"), end: 99 }, { ...mention("＠Coder"), name: "Else" }] };
    await dom.mount(list("topic", [untracked, stale, { ...reply, author: coder }]));
    expect(document.querySelector(".kulo-chat-member-mention")).toBeNull();
    expect(document.querySelector(".kulo-chat-member-name")?.textContent).toBe("Coder");
    await dom.mount(list("topic", [user, reply], { members: [{ ...current, id: "new", name: "Coder" }] }));
    expect(document.querySelector('[class*="kulo-chat-member-"]')).toBeNull();
    expect(document.querySelector(".kulo-chat-sender-effort")?.textContent).toBe(" (XHigh)");
    await dom.mount(list("item", [user, reply], { readOnly: true }));
    expect(document.querySelector('[class*="kulo-chat-member-"]')).toBeNull();
    expect(dom.qa(".kulo-chat-mention-label").map(el => el.textContent)).toEqual(["@coDER", "＠Coder"]);
    saveChatDisplayPreferences({ chatStyle: "bubble" });
    await dom.mount(list("direct", [user, reply]));
    expect(document.querySelector('[class*="kulo-chat-member-"], .kulo-chat-sender-effort')).toBeNull();
    expect(dom.q(".kulo-chat-mention-label")).toBeNull();
  });

  it("keeps the reserved @Kulo alias actionable after a rename and leaves fixed-effort members alone", async () => {
    const primary = { ...current, id: "kulo", name: "K" };
    const fixed = { ...current, ...coder, effort: undefined, options: [{ id: "high" }] };
    await dom.mount(list("item", [{ ...user, text: "＠Kulo @Coder", workspaceMentions: [
      { id: primary.id, name: primary.name, start: 0, end: 5 }, { ...coder, start: 6, end: 12 },
    ] }, reply], { members: [primary, fixed] }));
    expect(Array.from(document.querySelectorAll(".kulo-chat-member-mention"), el => el.textContent)).toEqual(["＠Kulo"]);
    expect(dom.qa(".kulo-chat-mention-label").map(el => el.textContent)).toEqual(["＠Kulo", "@Coder"]);
    expect(document.querySelector(".kulo-chat-member-avatar, .kulo-chat-member-name")).toBeNull();
    expect(document.querySelector(".kulo-chat-sender-effort")?.textContent).toBe(" (XHigh)");
  });

  it("uses the recorded custom label and never resolves old answers against a changed option list", async () => {
    const answer = (id: number, thinkingLevelLabel?: string) => ({
      ...reply, id, author: { ...coder, thinkingLevelOverride: "ch", thinkingLevelLabel },
    });
    const rows = mergeResponseMessages([answer(1), answer(2, "深度"), answer(3, "深度")]);
    expect(rows.map(m => m.id)).toEqual([1, 2]);
    const live = makeLiveState({ busy: true, author: answer(4, "深入").author, responseId: 20, streamingText: "下一步" });
    expect(liveResponseMessageId(rows, live)).toBeUndefined();
    const member = { ...current, options: [{ id: "ch", label: "当前选项" }, { id: "low" }] };
    await dom.mount(list("topic", rows, { live, members: [member] }));
    expect(Array.from(document.querySelectorAll(".kulo-chat-member-name"), el => el.textContent))
      .toEqual(["Coder (ch)", "Coder (深度)", "Coder (深入)"]);
    await dom.mount(list("item", [{ ...reply, author: { ...coder, thinkingLevelLabel: "深度" } }]));
    expect(document.querySelector(".kulo-chat-sender-effort")).toBeNull();
  });

  it("keeps a changed effort separate from earlier chunks, even for a reused response id", async () => {
    const high = { ...reply, id: 13, author: { ...coder, thinkingLevelOverride: "high" } };
    const messages = [reply, { ...reply, id: 14 }, high];
    const merged = mergeResponseMessages(messages);
    expect(merged.map(m => m.id)).toEqual([12, 13]);
    expect(visibleMessageId(messages, merged, 14)).toBe(12);
    expect(visibleMessageId(messages, [reply], 13)).toBeUndefined();
    const live = makeLiveState({ busy: true, author: coder, responseId: 20, streamingText: "下一步" });
    expect(liveResponseMessageId(merged, live)).toBeUndefined();
    const scopes = responseMotionScopes(merged, [], live);
    expect(new Set([...scopes.messages.values(), scopes.live]).size).toBe(3);
    await dom.mount(list("topic", merged, { live }));
    expect(Array.from(document.querySelectorAll(".kulo-chat-member-name"), el => el.textContent))
      .toEqual(["Coder (XHigh)", "Coder (High)", "Coder"]);
  });
});
