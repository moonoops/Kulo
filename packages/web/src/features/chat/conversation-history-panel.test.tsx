import { act } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatDisplayItem, ConversationSearchMatch } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeTopic, noop, stubStorage } from "../../../test/helpers/fixtures";
import { ssr } from "../../../test/helpers/ssr-harness";
import { kuloRest } from "../../kulo-api";
import { conversationDay, historyRange } from "./conversation-day";
import { visibleMessageId } from "./conversation-files-button";
import { ConversationHistoryPanel, historyResults } from "./conversation-history-panel";
import { ConversationSearchDialog } from "./conversation-library";
import { ConversationMessageList, liveResponseMessageId, mergeResponseMessages } from "./conversation-message-row";
import { messageReply, MessageReply } from "./message-actions";
import { responseMotionScopes } from "./message-motion";

const topic = makeTopic({ id: "chat", title: "开发", collaboration: { kind: "topic", members: ["code", "design"], revision: 1 } });
const coder = { id: "code", name: "Coder", avatar: "dog" };
const designer = { id: "design", name: "Designer", avatar: "bunny" };
const now = new Date(2025, 2, 10, 14, 0);
const match: ConversationSearchMatch = {
  kind: "message", role: "assistant", author: coder, topicId: topic.id, topicTitle: topic.title, messageId: 44,
  excerpt: "验收清单见附件", createdAt: now.getTime(), files: [{ id: "a", name: "进度.md", size: 234, kind: "file" }],
};
const live = { responseId: 200, busy: true, activeTools: [], queuedCount: 0, author: designer };

describe("collaboration history", () => {
  it("keeps distinct authors and live streams separate even with the same response id", () => {
    const messages: ChatDisplayItem[] = [
      { role: "assistant", id: 1, responseId: 200, author: coder, text: "代码", createdAt: now.getTime() },
      { role: "assistant", id: 2, responseId: 200, author: coder, text: "已更新", createdAt: now.getTime() },
      { role: "assistant", id: 3, responseId: 200, author: designer, text: "图片", createdAt: now.getTime() },
    ];
    const merged = mergeResponseMessages(messages);
    expect(merged.map((m) => m.author?.id)).toEqual(["code", "design"]);
    expect(visibleMessageId(messages, merged, 2)).toBe(1);
    expect(visibleMessageId(messages, merged.slice(1), 2)).toBeUndefined();
    expect(liveResponseMessageId(merged, live)).toBe(3);
    expect(liveResponseMessageId(merged, { ...live, author: coder })).toBeUndefined();
    const scopes = responseMotionScopes(merged, [], live);
    expect(scopes.messages.get(1)).not.toBe(scopes.live);
    expect(scopes.messages.get(3)).toBe(scopes.live);
    const round = [...messages, { ...messages[0]!, id: 4 }, { ...messages[1]!, id: 5 }];
    const rows = mergeResponseMessages(round);
    expect(visibleMessageId(round, rows, 5)).toBe(4);
    const turn = responseMotionScopes(rows, [], { ...live, author: coder });
    expect(turn.messages.get(1)).not.toBe(turn.messages.get(4));
    expect(turn.messages.get(4)).toBe(turn.live);
    const reply = messageReply(messages[2]!, "图片")!;
    expect(ssr(<MessageReply reply={reply} />)).toContain("Designer");
    stubStorage();
    const content = ssr(<ConversationMessageList topic={topic} activeTopicId={topic.id} agentName="Kulo"
      connected showProcess={false} outboxReady responseMessages={merged} pendingMessages={[]} pendingSubmissions={[]}
      viewingHistory live={live} deliveryStatusNow={now.getTime()} animateMessageEntry={() => false} animateLiveEntry={false}
      isEditingSubmission={() => false} onPreviewImage={noop} onReply={noop} onSideQuestion={noop} onNavigateReply={noop}
      onRetrySubmission={noop} onEditSubmission={noop} onResumePaused={noop} onAdjustCard={noop} />);
    expect(content.match(/class="kulo-chat-day"/g)).toHaveLength(1);
    expect(content.match(/class="kulo-chat-row-avatar"/g)).toHaveLength(2);
    expect(content.match(/class="kulo-message-timestamp"/g)).toHaveLength(2);
    expect(content).toContain('aria-label="Coder"');
    expect(content).toContain('aria-label="Designer"');
    expect(content).not.toContain('data-spacer="true"');
    vi.unstubAllGlobals();
  });

  it("uses local day boundaries around DST and deduplicates files within each topic", () => {
    const start = new Date(2025, 2, 10).getTime();
    const yesterday = new Date(2025, 2, 9).getTime();
    expect(historyRange("yesterday", now)).toEqual({ after: yesterday, before: start });
    expect(historyRange("7", now)).toEqual({ after: new Date(2025, 2, 4).getTime(), before: new Date(2025, 2, 11).getTime() });
    expect(conversationDay(start - 1, now)).toBe("昨天");
    expect(conversationDay(start, now)).toBe("今天");
    const items = [match, { ...match, messageId: 43 }, { ...match, messageId: 42, topicId: "item" }];
    expect(historyResults(items, false).map((r) => r.match.messageId)).toEqual([44, 43, 42]);
    expect(historyResults(items, true).map((r) => r.match.messageId)).toEqual([44, 42]);
  });
});

describe("conversation history interactions", () => {
  const dom = createDomHarness();
  beforeAll(() => dom.setup());
  afterEach(async () => { vi.restoreAllMocks(); await dom.cleanup(); });
  afterAll(() => dom.teardown());

  it("opens the existing attachment in context and clears filters without stealing IME enter", async () => {
    const nav = vi.fn(), close = vi.fn();
    const request = vi.spyOn(kuloRest, "searchConversations").mockResolvedValue({ items: [match], senders: [coder] });
    await dom.mount(<ConversationHistoryPanel topicId={topic.id} topics={[topic]} onNavigate={nav} onClose={close} />);
    expect(request.mock.calls[0]?.[0]).toMatchObject({ topicId: topic.id, view: "messages", query: "" });
    const input = dom.q("input");
    const key = (key: string, composing = false) => act(async () => {
      input.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }),
        { key, keyCode: composing ? 229 : 13, isComposing: composing }));
    });
    await key("Enter", true);
    expect(nav).not.toHaveBeenCalled();
    await dom.click("文件");
    expect(request.mock.calls.at(-1)?.[0].view).toBe("files");
    await dom.click("定位文件 进度.md");
    expect(nav).toHaveBeenCalledExactlyOnceWith({ topicId: "chat", messageId: 44, assetId: "a" });
    await key("Escape");
    expect(request.mock.calls.at(-1)?.[0].view).toBe("messages");
    expect(close).not.toHaveBeenCalled();
    await key("Escape");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("lists archived conversations separately and restores only the chosen topic", async () => {
    const restore = vi.fn();
    const archived = makeTopic({ id: "archive", title: "旧讨论", archived: true });
    await dom.mount(<ConversationSearchDialog isOpen topicId={topic.id} topics={[topic, archived]} onOpenChange={noop}
      onNavigate={noop} onUnarchive={restore} />);
    await dom.click("已归档");
    expect(dom.find("开发", "button")).toBeUndefined();
    await dom.click("移出归档 旧讨论");
    expect(restore).toHaveBeenCalledExactlyOnceWith("archive");
  });
});
