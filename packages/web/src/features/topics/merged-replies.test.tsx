import { act, createRef, useEffect } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { latestAssistantReply, type ChatAttachment, type ChatDisplayItem, type MessagePart } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeLiveState, makeTopic, noop, stubStorage } from "../../../test/helpers/fixtures";
import { ssr } from "../../../test/helpers/ssr-harness";
import { ConversationMessageList, mergeResponseMessages } from "../chat/conversation-message-row";
import { visibleReplyIds } from "../chat/speech-segments";
import { createNotificationBadges } from "../notifications/notification-badges";
import type { HubConnection } from "../shell/use-workbench-state";
import { useTopicActivity } from "./use-topic-activity";

const dom = createDomHarness();
beforeAll(async () => {
  await dom.setup();
  Object.assign(document, { visibilityState: "visible", hasFocus: () => true });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
});
afterEach(async () => { await dom.cleanup(); });
afterAll(() => dom.teardown());

const file: ChatAttachment = { id: "f", kind: "file", name: "preview.html", mimeType: "text/html", size: 50, url: "/api/uploads/f" };
const reply = (id: number, patch: Partial<ChatDisplayItem> = {}): ChatDisplayItem =>
  ({ id, role: "assistant", text: "reply", createdAt: id * 10, responseId: 1, ...patch });
const box = (top = 0, height = 100) => ({ top, bottom: top + height, left: 0, right: 200, width: 200, height }) as DOMRect;

function transcript(messages: ChatDisplayItem[]) {
  return <ConversationMessageList activeTopicId="root" agentName="Kulo"
    connected showProcess={false} outboxReady responseMessages={mergeResponseMessages(messages)}
    pendingMessages={[]} pendingSubmissions={[]} viewingHistory={false} live={makeLiveState()}
    deliveryStatusNow={100} animateMessageEntry={() => false} animateLiveEntry={false} isEditingSubmission={() => false}
    onPreviewImage={noop} onReply={noop} onSideQuestion={noop} onNavigateReply={noop}
    onRetrySubmission={noop} onEditSubmission={noop} onResumePaused={noop} onAdjustCard={noop} />;
}

function layout(scroller: HTMLElement) {
  scroller.getBoundingClientRect = () => box();
  for (const node of scroller.querySelectorAll<HTMLElement>("div")) node.getBoundingClientRect = () => box();
}

function rendered(messages: ChatDisplayItem[]) {
  stubStorage();
  const el = document.createElement("div");
  el.innerHTML = ssr(transcript(messages));
  layout(el);
  return el;
}

it("keeps the dot and badge until the text below a merged HTML preview enters view", async () => {
  const messages = [
    reply(2, { text: "", thinking: "working" }),
    reply(3, { text: "", parts: [{ type: "file", partId: "file", assetId: file.id, asset: file }] }),
    reply(6), reply(7, { text: "", thinking: "done" }),
    { ...reply(8), role: "system_note" as const, text: "notice" },
  ];
  stubStorage();
  const scroll = createRef<HTMLDivElement>();
  const sendWsWithAck = vi.fn(async () => ({}));
  const hub = {
    connected: true, subscriptionsReady: true, conversationLoaded: true, deliveryScope: "test",
    activeTopicId: "root", messages, topics: [makeTopic({ id: "root", lastAssistantMessageAt: 60 })],
    tickets: [], topicActivities: { root: { busy: false, queuedCount: 0, lastAssistantMessageAt: 60, lastAssistantMessageId: 6 } },
    topicReadAt: { root: 10 }, sendWsWithAck, readChatRoutes: () => hub,
  } as unknown as HubConnection;
  const counts: number[] = [];
  const badges = createNotificationBadges(n => counts.push(n));
  const content = transcript(messages);
  function Probe({ viewing }: { viewing: boolean }) {
    const activity = useTopicActivity(hub, hub.topics, hub.activeTopicId, viewing, scroll);
    useEffect(() => badges.sync(hub, true, activity));
    return <div ref={scroll} data-unread={activity.states.root?.unread}>{content}</div>;
  }
  await dom.mount(<Probe viewing={false} />);
  const current = scroll.current!;
  layout(current);
  expect(current.querySelector('[data-message-id="3"]')?.textContent).toContain("reply");
  expect(current.querySelector('[data-message-id="6"]')).toBeNull();
  const tail = current.querySelector<HTMLElement>(".kulo-chat-content-presence + .kulo-chat-content-presence")!;
  let top = 100;
  tail.getBoundingClientRect = () => box(top, 40);
  await dom.mount(<Probe viewing />);
  expect(current.dataset.unread).toBe("true");
  expect(counts).toEqual([1]);
  expect(sendWsWithAck).not.toHaveBeenCalled();
  top = 60;
  await act(async () => { current.dispatchEvent(new Event("scroll")); });
  expect(current.dataset.unread).toBe("false");
  expect(counts).toEqual([1, 0]);
  expect(sendWsWithAck.mock.calls).toEqual([[{ type: "topic.read", topicId: "root", readAt: 60 }]]);
  // Thinking-only entries can belong to the same merged row without being replies.
  expect(visibleReplyIds(messages, current, 3)).toEqual([]);
});

const parts: MessagePart[] = [
  ...(["image", "audio", "video", "file"] as const).map(type => ({ type, partId: "part", assetId: "a" })),
  { type: "markdown", partId: "part", text: "text" },
  { type: "code", partId: "part", code: "1 + 1" },
  { type: "ui", partId: "part", cardId: "card", fallbackText: "card" },
  { type: "mcp-app", partId: "part", fallbackText: "app", mcpApp: { connectionId: "c", connectionName: "App",
    connectionRevision: 1, toolName: "show", resourceUri: "ui://test", readOnly: true } },
  { type: "device-invitation", partId: "part", hubId: "test", hubName: "Hub" },
];
it.each(parts)("finds a merged $type reply by its original id", part => {
  const rows = [reply(2), reply(13, { text: "", parts: [part] })];
  const scroller = rendered(rows);
  expect(visibleReplyIds(rows, scroller, 1)).toEqual([13]);
  expect(visibleReplyIds([reply(3)], scroller, 0)).toEqual([]);
});

it("keeps separate speakers, turns and speech segments independent when a segment has multiple parts", () => {
  const speech = { groupId: "g", index: 0, kind: "reply" as const };
  const rows = [reply(1, { author: { id: "a", name: "A" }, speech }),
    reply(2, { speech }), reply(3, { speech, text: "", attachments: [{ ...file, name: "file.zip", mimeType: "application/zip" }] }),
    reply(4, { speech: { ...speech, index: 1 } }), reply(5, { speech: { ...speech, index: 1 } })];
  const scroller = rendered(rows);
  const last = scroller.querySelector<HTMLElement>('[data-message-id="4"]')!;
  last.remove();
  expect(visibleReplyIds(rows, scroller, rows.indexOf(latestAssistantReply(rows)!)).at(-1)).toBe(3);
  scroller.append(last);
  expect(visibleReplyIds(rows, scroller, 4).at(-1)).toBe(5);
  const otherTurn = reply(6, { workspaceTurnId: "another", speech: rows[4]!.speech });
  expect(visibleReplyIds([otherTurn], scroller, 0)).toEqual([]);
});
