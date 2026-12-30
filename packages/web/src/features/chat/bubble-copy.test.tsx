import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { ChatAttachment, ChatDisplayItem } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { noop, stubStorage } from "../../../test/helpers/fixtures";
import { PersonalBotChatView } from "../personal-bots/personal-bot-chat";
import { ConnectedMessageContent } from "./connected-message-content";
import { mergeResponseMessages } from "./conversation-message-row";

const dom = createDomHarness();
beforeAll(async () => {
  stubStorage();
  await dom.setup();
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
});
afterEach(() => dom.cleanup());
afterAll(() => dom.teardown());

const file: ChatAttachment = {
  id: "preview", kind: "file", name: "赴约.html", mimeType: "text/html", size: 80, url: "/api/uploads/preview",
};
const text = "这次写了个《赴约》。\n\n里面藏了**回信**。";
const [merged] = mergeResponseMessages<ChatDisplayItem>([
  { id: 1, role: "assistant", responseId: 4, text: "", attachments: [file] },
  { id: 2, role: "assistant", responseId: 4, text },
]);

function copyButton(element: Element) {
  return dom.named("复制消息", "button", element.closest(".kulo-message-with-actions")!);
}

it("copies only the visible prose after a merged HTML preview, preserving paragraphs and Markdown", async () => {
  const onReply = vi.fn();
  await dom.mount(<ConnectedMessageContent item={merged!} bubbleMode bubbleName="Kulo" onReply={onReply} />);
  const prose = copyButton(dom.q(".kulo-assistant-bubble"));
  await dom.press(prose);
  expect(dom.clipboardWrites).toEqual([text]);
  const preview = copyButton(dom.q('[data-kind="html"]'));
  expect(prose.textContent).toContain("已复制");
  expect(preview.textContent).toBe("复制");
  await dom.press(preview);
  expect(dom.clipboardWrites).toEqual([text, file.name]);
  await dom.click("回复消息");
  expect(onReply).toHaveBeenCalledWith({ messageId: 1, role: "assistant", text: file.name + "\n\n" + text });
});

it("copies each Markdown segment and each subsequent message part independently", async () => {
  const table = "| 名字 | 数量 |\n| --- | --- |\n| 茶 | 2 |";
  const [item] = mergeResponseMessages<ChatDisplayItem>([
    { id: 1, role: "assistant", responseId: 4, text: "前文\n\n" + table + "\n\n后文" },
    { id: 2, role: "assistant", responseId: 4, text: "补充" },
  ]);
  await dom.mount(<ConnectedMessageContent item={item!} bubbleMode bubbleName="Kulo" readOnly />);
  const blocks = dom.qa(".kulo-assistant-bubble, .kulo-chat-breakout");
  for (const block of blocks) await dom.press(copyButton(block));
  expect(dom.clipboardWrites).toEqual(["前文", table, "后文", "补充"]);
  expect(dom.find("回复消息", "button")).toBeUndefined();
});

it("leaves the message actions on the last visible bubble when the final part is blank", async () => {
  const item: ChatDisplayItem = { id: 4, role: "assistant", text, createdAt: 42, parts: [
    { partId: "body", type: "markdown", text }, { partId: "empty", type: "markdown", text: "  \n" },
  ] };
  await dom.mount(<ConnectedMessageContent item={item} bubbleMode bubbleName="Kulo" onReply={noop} />);
  await dom.click("复制消息");
  expect(dom.clipboardWrites).toEqual([text]);
  expect(dom.qa(".kulo-message-footer")).toHaveLength(1);
  expect(dom.find("回复消息", "button")).toBeDefined();
  expect(dom.q(".kulo-bubble-time")).not.toBeNull();
});

it("keeps copy failures local and retries with the same segment", async () => {
  const item: ChatDisplayItem = { id: 5, role: "assistant", text: "开头\n\n~~~txt\n内容\n~~~\n\n结尾" };
  await dom.mount(<ConnectedMessageContent item={item} bubbleMode bubbleName="Kulo" trailingContent={<p>生成中</p>} />);
  expect(dom.q(".kulo-message-footer")).toBeNull();
  await dom.mount(<ConnectedMessageContent item={item} bubbleMode bubbleName="Kulo" />);
  const [first, last] = dom.qa(".kulo-assistant-bubble").map(copyButton);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("denied"));
  await dom.press(first!);
  expect(first!.parentElement?.querySelector('[role="status"]')?.textContent).toContain("复制失败");
  expect(last!.parentElement?.querySelector('[role="status"]')).toBeNull();
  await dom.press(last!);
  await dom.press(first!);
  expect(dom.clipboardWrites).toEqual(["结尾", "开头"]);
  expect(dom.q(".kulo-message-action-error")).toBeNull();
  write.mockRestore();
});

it("excludes user attachments from the text bubble and keeps document mode whole", async () => {
  const user: ChatDisplayItem = { id: 3, role: "user", text, attachments: [file] };
  await dom.mount(<ConnectedMessageContent item={user} bubbleMode bubbleName="我" />);
  await dom.press(copyButton(dom.q(".kulo-chat-user-text")));
  expect(dom.clipboardWrites).toEqual([text]);
  await dom.mount(<ConnectedMessageContent item={user} />);
  expect(dom.qa('[aria-label="复制消息"]')).toHaveLength(1);
  await dom.click("复制消息");
  expect(dom.clipboardWrites).toEqual([text, file.name + "\n\n" + text]);
});

it.each([true, false])("copies a personal bot title only with its own bubble (leading prose %s)", async (leadingProse) => {
  const onHandOffToKulo = vi.fn();
  const code = "~~~txt\n22°C\n~~~";
  const body = (leadingProse ? "早上好\n\n" : "") + code + "\n\n带把伞。";
  await dom.mount(<PersonalBotChatView connected={false} onOpenSettings={noop} onMarkRead={noop} onHandOffToKulo={onHandOffToKulo}
    bot={{ accountId: "dots", label: "Dots", agentKind: "dots", enabled: true, hasToken: true, hasWebhook: false,
      privacyTier: "public_safe", createdAt: 1, updatedAt: 1 }}
    initialMessages={[{ id: "1", accountId: "dots", direction: "bot", title: "晨报", text: body,
      status: "delivered", createdAt: 2, updatedAt: 2 }]} />);
  for (const block of dom.qa(".kulo-assistant-bubble, .kulo-chat-breakout")) await dom.press(copyButton(block));
  expect(dom.clipboardWrites).toEqual([leadingProse ? "晨报\n\n早上好" : "晨报", code, "带把伞。"]);
  await dom.click("转交 Kulo");
  expect(onHandOffToKulo).toHaveBeenCalledWith(expect.stringContaining(body));
});
