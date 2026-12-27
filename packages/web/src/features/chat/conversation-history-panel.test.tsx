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
import { visibleSpeechIds } from "./speech-segments";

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
  it("keeps each published speech segment independently addressable across replay, live and motion", () => {
    const segment = (id: number, index: number, text: string): ChatDisplayItem => ({
      role: "assistant", author: designer, responseId: 200, id, text, speech: { kind: "reply", groupId: "g", index },
    });
    const first = segment(10, 0, "要不先试一句。"), second = segment(11, 1, "之后再选模型。");
    const pieces = [first, second, segment(12, 1, "补充"), second];
    const rows = mergeResponseMessages(pieces);
    expect(rows.map(row => [row.id, row.text])).toEqual([[10, first.text], [11, second.text + "\n\n补充"]]);
    expect(visibleMessageId(pieces, rows, 12)).toBe(11);
    expect(visibleMessageId(pieces, rows.slice(0, 1), 12)).toBeUndefined();
    expect(messageReply(rows[1]!, rows[1]!.text)?.messageId).toBe(11);
    expect(liveResponseMessageId(rows, live)).toBeUndefined();
    expect(liveResponseMessageId(rows, { ...live, speech: first.speech })).toBeUndefined();
    expect(liveResponseMessageId(rows, { ...live, speech: second.speech })).toBe(11);
    const scopes = responseMotionScopes(rows, [], { ...live, speech: second.speech });
    expect(scopes.messages.get(10)).not.toBe(scopes.messages.get(11));
    expect(scopes.messages.get(11)).toBe(scopes.live);
    expect(mergeResponseMessages([first, { ...second, speech: undefined }])).toHaveLength(2);
    expect(mergeResponseMessages([first, { ...second, speech: { kind: "progress", groupId: "p", index: 0 } },
      { ...segment(12, 0, "完成"), speech: { kind: "result", groupId: "r", index: 0 } }])).toHaveLength(3);
  });

  it("inserts current decisions once in time order without grouping across them or replaying them in history", () => {
    stubStorage();
    const rows: ChatDisplayItem[] = [
      { role: "assistant", id: 1, text: "前一条", createdAt: 10 },
      { role: "assistant", id: 2, text: "后一条", createdAt: 30 },
    ];
    const list = (viewingHistory: boolean) => ssr(<ConversationMessageList activeTopicId="root" agentName="Kulo"
      connected showProcess={false} outboxReady responseMessages={rows} pendingMessages={[]} pendingSubmissions={[]}
      updates={[{ at: 20, node: <div key="notice">中间的确认</div> }, { at: 50, node: <div key="last">最后的结果</div> }]}
      viewingHistory={viewingHistory} live={{ busy: false, activeTools: [], queuedCount: 0 }} deliveryStatusNow={now.getTime()}
      animateMessageEntry={() => false} animateLiveEntry={false} isEditingSubmission={() => false}
      onPreviewImage={noop} onReply={noop} onSideQuestion={noop} onNavigateReply={noop}
      onRetrySubmission={noop} onEditSubmission={noop} onResumePaused={noop} onAdjustCard={noop} />);
    const output = list(false);
    expect(output).toMatch(/前一条[\s\S]*中间的确认[\s\S]*后一条[\s\S]*最后的结果/);
    expect(output.match(/中间的确认/g)).toHaveLength(1);
    expect(output).not.toContain('data-continued="true"');
    expect(list(true)).not.toMatch(/中间的确认|最后的结果/);
  });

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

  it("identifies only the tail group's published segments in the actual viewport", () => {
    const scroller = document.createElement("div");
    const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 70, width: 70, height }) as DOMRect;
    scroller.getBoundingClientRect = () => box(60, 130);
    const messages = [1, 2, 3, 4, 5].map((id): ChatDisplayItem => {
      const row = document.createElement("div");
      row.dataset.messageId = String(id);
      row.dataset.role = "assistant";
      row.getBoundingClientRect = () => box(40 * id, 30);
      scroller.append(row);
      return { role: "assistant", author: designer, id, text: String(id), speech: { groupId: "chat", index: id - 1, kind: "reply" } };
    });
    expect(visibleSpeechIds(messages, scroller)).toEqual([2, 3, 4]);
    scroller.getBoundingClientRect = () => box(0, 400);
    expect(visibleSpeechIds(messages, scroller)).toEqual([3, 4, 5]);
    expect(visibleSpeechIds([...messages, { ...messages[0]!, id: 6, speech: { kind: "progress", index: 0, groupId: "work" } }], scroller)).toEqual([]);
    expect(visibleSpeechIds([...messages, { role: "user", id: 7, text: "已收到" }], scroller)).toEqual([]);
    expect(visibleSpeechIds(messages, null)).toEqual([]);
  });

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

  it("opens files directly and shows just one empty state without duplicating the type in search", async () => {
    const request = vi.spyOn(kuloRest, "searchConversations").mockResolvedValue({ items: [] });
    const changed = vi.fn();
    const panel = (initialFilter?: "file") => <ConversationHistoryPanel topicId={topic.id} topics={[topic]} initialFilter={initialFilter}
      onFilesChange={changed} onNavigate={noop} onClose={noop} />;
    await dom.mount(panel("file"));
    expect(request.mock.calls.map(([input]) => input.view)).toEqual(["files"]);
    expect(dom.named("文件").getAttribute("aria-pressed")).toBe("true");
    expect(dom.find("移除筛选 文件", "button")).toBeUndefined();
    expect(dom.find("清除筛选", "button")).toBeUndefined();
    expect(dom.qa('[role="status"]').map(el => el.textContent)).toEqual(["暂无文件"]);
    expect(changed).not.toHaveBeenCalled();
    await dom.mount(panel());
    expect(request.mock.calls.at(-1)?.[0].view).toBe("messages");
    await dom.mount(panel("file"));
    expect(request.mock.calls.at(-1)?.[0].view).toBe("files");
    expect(changed).not.toHaveBeenCalled();
    await dom.click("图片与视频");
    expect(request.mock.calls.at(-1)?.[0].view).toBe("media");
    expect(changed).toHaveBeenLastCalledWith(false);
    expect(dom.q('[role="status"]').textContent).toBe("暂无图片与视频");
    await dom.click("文件");
    expect(changed).toHaveBeenLastCalledWith(true);
    await act(async () => {
      dom.q("input").dispatchEvent(Object.assign(new Event("keydown", { bubbles: true }), { key: "Backspace" }));
    });
    expect(request.mock.calls.at(-1)?.[0].view).toBe("messages");
    expect(changed).toHaveBeenLastCalledWith(false);
    expect(dom.q('[role="status"]').textContent).toBe("暂无聊天记录");
  });

  it("shows a distinct icon per attachment in both messages and filtered file rows", async () => {
    const files = [...match.files!, { id: "b", name: "附件.pdf", size: 182, kind: "file" as const }];
    vi.spyOn(kuloRest, "searchConversations").mockResolvedValue({ items: [{ ...match, files }] });
    await dom.mount(<ConversationHistoryPanel topicId={topic.id} topics={[topic]} onNavigate={noop} onClose={noop} />);
    const types = () => dom.qa(".kulo-history-result [data-file-type]").map(icon => icon.getAttribute("data-file-type"));
    expect(types()).toEqual(["markdown", "pdf"]);
    expect(dom.qa(".kulo-history-result")).toHaveLength(1);
    await dom.click("文件");
    expect(types()).toEqual(["markdown", "pdf"]);
    expect(dom.named("定位文件 附件.pdf").querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(dom.q("input").getAttribute("placeholder")).toBe("搜索文件名或内容");
  });

  it("clears combined filters in one action while keeping a single type directly reversible", async () => {
    const request = vi.spyOn(kuloRest, "searchConversations").mockResolvedValue({ items: [match] });
    await dom.mount(<ConversationHistoryPanel topicId={topic.id} topics={[topic]} onNavigate={noop} onClose={noop} />);
    await dom.click("文件");
    expect(dom.q('[role="status"]').textContent).toBe("1 个文件");
    await dom.click("文件");
    expect(request.mock.calls.at(-1)?.[0].view).toBe("messages");
    await dom.click("链接");
    const input = dom.q<HTMLInputElement>("input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "进度");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await dom.click("清除筛选");
    expect(input.value).toBe("");
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ view: "messages", query: "" });
  });

  it("keeps selected dates and members removable outside the search field", async () => {
    const request = vi.spyOn(kuloRest, "searchConversations").mockResolvedValue({ items: [match], senders: [coder] });
    await dom.mount(<ConversationHistoryPanel topicId={topic.id} topics={[topic]} onNavigate={noop} onClose={noop} />);
    await dom.click("日期");
    await dom.click("近 7 天", '[role="menuitemradio"]');
    await dom.click("成员");
    await dom.click(coder.name, '[role="menuitemradio"]');
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ sender: coder.id, ...historyRange("7") });
    const field = dom.q("input").parentElement!;
    expect(field.contains(dom.named("移除筛选 近 7 天"))).toBe(false);
    expect(field.contains(dom.named("移除筛选 Coder"))).toBe(false);
    await dom.click("移除筛选 近 7 天");
    expect(request.mock.calls.at(-1)?.[0].after).toBeUndefined();
    expect(request.mock.calls.at(-1)?.[0].sender).toBe(coder.id);
    await dom.click("移除筛选 Coder");
    expect(request.mock.calls.at(-1)?.[0].sender).toBeUndefined();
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
