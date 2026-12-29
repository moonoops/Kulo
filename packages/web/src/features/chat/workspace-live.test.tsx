import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { validWorkspaceTurns, type ChatDisplayItem, type WorkspaceLiveTurn } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeLiveState, makeTopic, noop, stubStorage } from "../../../test/helpers/fixtures";
import { ConversationMessageList, mergeResponseMessages } from "./conversation-message-row";
import { buildConversationTurns } from "./conversation-scene";
import { responseMotionScopes } from "./message-motion";

const dom = createDomHarness();
const topic = makeTopic({ collaboration: { kind: "topic", members: ["a", "b"], revision: 1 } });
const messages: ChatDisplayItem[] = [
  { id: 11, role: "user", text: "@A 核实人数" },
  { id: 12, role: "user", text: "@B 核对预算" },
];
function member(name: string, sourceMessageId: number, streamingText?: string): WorkspaceLiveTurn {
  return { ...makeLiveState(), busy: true, author: { id: name.toLowerCase(), name },
    workspaceTurnId: name + "-" + sourceMessageId, sourceMessageId, responseId: 3, streamingText };
}
const a = member("A", 11, "现场 36 人");
const b = member("B", 12, "最多 39 份");
const answer = (turn: WorkspaceLiveTurn, id: number): ChatDisplayItem => ({
  id, role: "assistant", responseId: turn.responseId, text: turn.streamingText!, author: turn.author,
  workspaceTurnId: turn.workspaceTurnId, workspaceSourceMessageId: turn.sourceMessageId,
});
const control = vi.fn(async (_action: "chat.abort" | "chat.retry", _id: string) => {});
const navigate = vi.fn();
const render = (workspaceTurns: WorkspaceLiveTurn[], rows = messages, options: { connected?: boolean; readOnly?: boolean; viewingHistory?: boolean } = {}) =>
  dom.mount(<ConversationMessageList topic={topic} activeTopicId={topic.id} agentName="Kulo" connected
    showProcess={false} outboxReady responseMessages={rows} pendingMessages={[]} pendingSubmissions={[]}
    viewingHistory={false} live={{ ...a, workspaceTurns }} deliveryStatusNow={0} animateMessageEntry={() => false} animateLiveEntry={false}
    isEditingSubmission={() => false} onPreviewImage={noop} onReply={noop} onSideQuestion={noop} onNavigateReply={navigate}
    onRetrySubmission={noop} onEditSubmission={noop} onResumePaused={noop} onAdjustCard={noop} onWorkspaceControl={control}
    {...options} />);
const pick = (selector: string) => document.querySelector<HTMLElement>(selector);
const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));

beforeAll(async () => { stubStorage(); await dom.setup(); });
afterEach(async () => { await dom.cleanup(); control.mockReset(); navigate.mockReset(); });
afterAll(() => dom.teardown());

describe("independent group replies", () => {
  it("keeps each live author and exact stop, then replaces committed streams even when the last row belongs to someone else", async () => {
    await render([a, b]);
    expect(all(".kulo-streaming-message .kulo-bubble-sender").map(el => el.textContent)).toEqual(["A", "B"]);
    await dom.press(pick('[aria-label^="停止 B"]')!);
    expect(control).toHaveBeenCalledWith("chat.abort", b.workspaceTurnId);
    // The group has its own response numbering after publication from a member session.
    const final = [...messages, { ...answer(a, 13), responseId: 9 }, { id: 14, role: "user" as const, text: "还有问题" }];
    await render([a, b], final);
    expect(all(".kulo-streaming-message .kulo-bubble-sender").map(el => el.textContent)).toEqual(["B"]);
    expect(pick('[data-message-id="13"] .kulo-message-reply-text')?.textContent).toBe(messages[0]!.text);
    await dom.press(pick('[data-message-id="13"] .kulo-message-reply-trigger')!);
    expect(navigate).toHaveBeenCalledWith(11);
    const finished = [...final, answer(b, 15)];
    await render([], finished);
    expect(all(".kulo-streaming-message")).toHaveLength(0);
    expect(all(".kulo-assistant-bubble")).toHaveLength(2);
    expect(buildConversationTurns(finished).map(t => t.preview)).toEqual(["现场 36 人", "最多 39 份", ""]);
  });

  it("keeps a wait on its own question while the same member answers a new one", async () => {
    const waiting = { ...b, busy: false, waitingFor: "等 A 核实人数" };
    const c = member("B", 14, "请出示报名码");
    const rows = [...messages, answer(b, 13), { id: 14, role: "user" as const, text: "@B 再写一句签到提示" }];
    await render([a, waiting, c], rows);
    expect(pick('[data-message-id="12"] [role="status"]')?.textContent).toBe("B 等 A 核实人数");
    expect(pick('[data-workspace-turn="B-14"]')?.textContent).toContain("请出示报名码");
    expect(pick('[data-message-id="12"] .kulo-thinking-indicator')).toBeNull();
    await dom.press(pick('[aria-label^="取消 B"]')!);
    await dom.press(pick('[aria-label^="停止 B"]')!);
    expect(control.mock.calls).toEqual([["chat.abort", "B-12"], ["chat.abort", "B-14"]]);
    const adjacent = mergeResponseMessages([answer(b, 13), answer(c, 15)]);
    expect(adjacent).toHaveLength(2);
    expect(new Set(responseMotionScopes(adjacent, [], a).messages.values()).size).toBe(2);
  });

  it("allows an independent retry during a sibling's stream and exposes errors, read-only and offline state", async () => {
    const failed = { ...b, busy: false, runFailure: { reason: "interrupted" } };
    const action = '[data-message-id="12"] [aria-label^="重试 B"]';
    await render([a, failed]);
    expect(pick('[data-message-id="12"] [role="alert"]')?.textContent).toContain("B");
    control.mockRejectedValueOnce(new Error("执行已失效"));
    await dom.press(pick(action)!);
    expect(control).toHaveBeenCalledWith("chat.retry", b.workspaceTurnId);
    expect(document.body.textContent).toContain("执行已失效");
    await render([a, failed], messages, { connected: false });
    expect(pick(action)?.hasAttribute("disabled")).toBe(true);
    await render([a, failed], messages, { readOnly: true });
    expect(pick(action)).toBeNull();
    await render([a, failed], messages, { viewingHistory: true });
    expect(pick("[data-workspace-turn]")).toBeNull();
  });

  it("rejects duplicate, empty or malformed control identities while accepting legacy frames", () => {
    expect(validWorkspaceTurns(makeLiveState())).toBe(true);
    expect(validWorkspaceTurns({ ...a, workspaceTurns: [a, b] })).toBe(true);
    for (const changed of [{ workspaceTurnId: a.workspaceTurnId }, { workspaceTurnId: " " }, { sourceMessageId: -1 },
      { runSeq: -1 }, { author: { id: "", name: "B" } }]) {
      expect(validWorkspaceTurns({ ...a, workspaceTurns: [a, { ...b, ...changed }] })).toBe(false);
    }
  });

  it("keeps pending members separate from published replies and confirmed failures across disconnect", async () => {
    const c = member("C", 11);
    const failed = { ...b, busy: false, sourceMessageId: undefined,
      runFailure: { reason: "interrupted", stage: "tool", sourceMessageId: 12 } };
    await render([a, failed, c], messages, { connected: false });
    expect(pick('[data-workspace-turn="A-11"]')?.textContent).toContain(a.streamingText);
    expect(pick('[data-workspace-turn="C-11"]')?.textContent).toContain("C");
    expect(document.body.textContent?.match(/连接中断，回复状态待核实/g)).toHaveLength(2);
    expect(pick(".kulo-thinking-indicator")).toBeNull();
    expect(pick('[data-message-id="12"] [role="alert"]')?.textContent).toContain("执行工具");
    await render([a, failed, c], [...messages, answer(a, 13)], { connected: false });
    expect(document.body.textContent?.match(/连接中断，回复状态待核实/g)).toHaveLength(1);
    await render([failed, c], [...messages, answer(a, 13)]);
    expect(document.body.textContent).not.toContain("连接中断");
    expect(pick('[data-workspace-turn="C-11"] .kulo-thinking-indicator')).toBeTruthy();
  });

  it("links a system notice to the original question only with a valid source id", async () => {
    const note = { id: 14, role: "system_note" as const, text: "未能发表回复" };
    await render([], [...messages, { ...note, meta: { sourceMessageId: 11 } }]);
    await dom.press(all("button").find(btn => btn.textContent === "查看原消息")!);
    expect(navigate).toHaveBeenCalledWith(11);
    await render([], [...messages, { ...note, meta: { sourceMessageId: "11" } }]);
    expect(document.body.textContent).not.toContain("查看原消息");
  });

  it("validates additive failure context in direct and group frames without limiting future stages", () => {
    const failure = { reason: "interrupted", stage: "changed", sourceMessageId: 12 };
    expect(validWorkspaceTurns({ ...a, runFailure: failure })).toBe(true);
    for (const value of [{ stage: 3 }, { sourceMessageId: 0 }, { sourceMessageId: 1.5 }, { sourceMessageId: 2 ** 53 }]) {
      const runFailure = { ...failure, ...value } as typeof failure;
      expect(validWorkspaceTurns({ ...a, runFailure })).toBe(false);
      expect(validWorkspaceTurns({ ...a, workspaceTurns: [{ ...b, runFailure }] })).toBe(false);
    }
  });
});
