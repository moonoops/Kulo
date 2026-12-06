import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMessageParts, type ChatAttachment, type ChatDisplayItem, type LiveStreamState } from "@kulo/protocol";
import { mergeChatHistory, splitChatTimeline } from "./reliable-outbox";
import { ConnectedMessageContent } from "./connected-message-content";
import { messageQuote } from "./message-actions";
import { messageReply } from "./message-actions";
import { liveResponseMessageId, mergeResponseMessages } from "./conversation-message-row";

const t0 = new Date(2026, 10, 17, 2, 24).getTime();
const html: ChatAttachment = {
  id: "h",
  name: "a.html",
  mimeType: "text/html",
  kind: "file",
  size: 4096,
  url: "/api/uploads/h",
};
const img: ChatAttachment = {
  id: "i",
  name: "p.png",
  mimeType: "image/png",
  kind: "image",
  size: 128,
  url: "/api/uploads/i",
};
const asst = (id: number, p: Partial<ChatDisplayItem> = {}): ChatDisplayItem => ({
  id,
  responseId: 1,
  role: "assistant",
  text: "",
  ...p,
});
const file = (id = 2) => asst(id, {
  text: "HTML",
  createdAt: t0,
  parts: [{ partId: "hp", type: "file", assetId: "h", asset: html, caption: "HTML" }],
});
const body = (id = 4) => asst(id, { text: "已发。", createdAt: t0 + 1200 });
const live = (p: Partial<LiveStreamState> = {}): LiveStreamState => ({
  busy: true,
  responseId: 1,
  streamingText: "已发。",
  activeTools: [],
  queuedCount: 0,
  ...p,
});

afterEach(() => vi.useRealTimers());

describe("assistant response messages", () => {
  it("merges parts/attachments with one timestamp, quote/reply, boundaries & live attachment", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 17, 12));
    const pic = asst(3, { text: "预览", createdAt: t0 + 500, parts: [{ partId: "ip", type: "image", assetId: "i", asset: img, caption: "预览" }] });
    const src = { id: "s1", url: "https://example.com/p", title: "源" };
    const call = { id: "c1", name: "pub", argsSummary: "a.html" };
    const tool = asst(1, { thinking: "检", createdAt: t0 - 1000, toolCalls: [call], sources: [src], searchSuggestions: ["A"] });
    const end = {
      ...body(),
      thinking: "完",
      toolCalls: [{ ...call, result: { text: "ok", isError: false } }],
      sources: [{ ...src, title: "新源" }],
      searchSuggestions: ["A", "B"],
    };
    const merged = mergeResponseMessages([tool, file(), pic, end]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: 2,
      createdAt: t0,
      thinking: "检\n\n完",
      sources: [{ ...src, title: "新源" }],
      searchSuggestions: ["A", "B"],
    });
    expect([
      Object.hasOwn(tool.toolCalls![0]!, "result"),
      getMessageParts(merged[0]!).map((p) => p.partId),
    ]).toEqual([false, ["hp", "ip", "4:text"]]);
    const quote = messageQuote(merged[0]!);
    expect([quote.attachments, messageReply(merged[0]!, quote.text)]).toEqual([
      [html, img],
      { messageId: 2, role: "assistant", text: quote.text },
    ]);
    const out = render(<ConnectedMessageContent item={merged[0]!} onReply={() => {}} />);
    expect([
      out.match(/<time\b/g)?.length,
      out.includes(">02:24</time>"),
      out.indexOf("HTML") < out.indexOf("预览"),
    ]).toEqual([1, true, true]);

    for (const role of ["user", "relay", "system_note"] as const) {
      const sep: ChatDisplayItem = { id: 3, role, responseId: 1, text: "界" };
      expect(mergeResponseMessages([file(), sep, body()])).toEqual([file(), sep, body()]);
    }
    const user: ChatDisplayItem = { id: 1, role: "user", text: "发" };
    const dispatch: ChatDisplayItem = { id: 3, role: "dispatch", responseId: 10, text: "派", dispatch: { ticketId: "t1", title: "派", actionLabel: "派" } };
    const ack = asst(4, { responseId: 10, text: "已派", createdAt: t0 });
    const tl = splitChatTimeline([user, dispatch, ack, { id: -1, role: "user", text: "下", delivery: "queued" }]);
    const dup = mergeResponseMessages([
      { ...file(), parts: [{ partId: "t", type: "markdown", text: "a" }] },
      { ...body(), parts: [{ partId: "t", type: "markdown", text: "b" }] },
    ]);
    expect([
      mergeResponseMessages([file(), { ...body(), responseId: 5 }]).length,
      mergeResponseMessages([{ ...file(), responseId: undefined }, body()]).length,
      mergeResponseMessages(tl.transcript),
      mergeResponseMessages([user, dispatch]),
      mergeResponseMessages(mergeChatHistory([user, file()], [body()])).length,
      dup[0]!.parts?.map((p) => p.partId),
    ]).toEqual([2, 2, [user, ack], [user], 2, ["t", "4:t"]]);

    const pub = mergeResponseMessages([file()]);
    const stream = render(<ConnectedMessageContent item={pub[0]!} onReply={() => {}} trailingContent={<p>已发。</p>} />);
    expect([
      liveResponseMessageId(pub, live()),
      stream.match(/class="kulo-message-with-actions"/g)?.length,
      stream.includes("kulo-message-footer"),
      liveResponseMessageId(pub, live({ busy: false })),
      liveResponseMessageId(pub, live({ responseId: 5 })),
      liveResponseMessageId([asst(1, { thinking: "检" })], live()),
      liveResponseMessageId([file(), { id: 3, role: "user", text: "补" }], live()),
    ]).toEqual([2, 1, false, undefined, undefined, undefined, undefined]);
  });
});
