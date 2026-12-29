import type { ProposalLink, TopicSummary } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeTopic, noop } from "../../../test/helpers/fixtures";
import { CollaborationContext, useCollaboration } from "./context";
import { discussionSelection, pairTopic } from "./proposal-selection";

const dom = createDomHarness();
const { mount, click, mockHttp, q, fill, field } = dom;
let Dialog: typeof import("./proposal-dialog").default;
let MessageActions: typeof import("../chat/message-actions").MessageActions;
let useProposalDiscussions: typeof import("./use-proposal-discussions").useProposalDiscussions;
beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("FocusEvent", window.FocusEvent ?? Event);
  ({ default: Dialog } = await import("./proposal-dialog"));
  ({ MessageActions } = await import("../chat/message-actions"));
  ({ useProposalDiscussions } = await import("./use-proposal-discussions"));
});
afterEach(async () => { vi.restoreAllMocks(); await dom.cleanup(); });
afterAll(() => dom.teardown());

const base = "/api/collaboration/discussions";
const preview = "POST " + base + "/preview";
const publish = "POST " + base + "/publish";
const list = "GET " + base + "?topicId=team";
const target = (members: string[]) => makeTopic({ id: "team", title: "讨论", collaboration: { kind: "topic", revision: 5, members } });
const group = target(["kulo", "evolver"]);
const item = { id: 12, role: "assistant" as const, text: "私密\n可分享\n私密" };
const link: ProposalLink = { id: "link", messageId: 16, topicId: group.id, sourceTopicId: "private",
  sourceMessageId: item.id, version: 2, status: "active" };
const review = { id: "preview-id", destination: "讨论", text: "仅供讨论\n可分享", members: ["Kulo", "Evolver"], version: 2 };
const props = () => ({ source: "private", connected: true, topics: [group] as TopicSummary[],
  onClose: vi.fn(), onRefresh: vi.fn(), navigate: vi.fn() });

describe("discuss a private proposal", () => {
  it("exposes links only to the owner who opened this discussion and clears the private destination on scope change", async () => {
    const p = props();
    let owner = true;
    function Topic({ scope }: { scope: string }) {
      const c = useCollaboration();
      const { action, dialog } = useProposalDiscussions({ ...p, scope }, group, []);
      return <CollaborationContext.Provider value={{ ...c, discussionAction: action }}>
        <MessageActions item={{ id: 16, role: "user", text: "可分享" }} onReply={noop}>可分享</MessageActions>
        <MessageActions item={{ ...item, id: 19 }} onReply={noop}>意见</MessageActions>
        {dialog}
      </CollaborationContext.Provider>;
    }
    const calls = mockHttp({ [list]: () => owner ? [link] : [] });
    await mount(<Topic scope="owner" />);
    expect(calls).toHaveLength(1);
    expect(document.body.textContent).toContain("带回提案");
    expect(document.body.innerHTML).not.toContain('sourceTopicId');
    await click("原提案");
    await click("查看原提案");
    expect(p.navigate).toHaveBeenCalledWith({ topicId: "private", messageId: 12 });
    owner = false;
    await mount(<Topic scope="other" />);
    expect(document.body.textContent).not.toContain("原提案");
    expect(document.body.textContent).not.toContain("带回提案");
  });
  it("uses stable pair identities and limits actions to published, eligible messages", () => {
    expect(pairTopic(group)).toBe(true);
    expect(pairTopic(target(["kulo", "other", "evolver"]))).toBe(false);
    expect(pairTopic(target(["kulo", "Evolver"]))).toBe(false);
    expect(pairTopic({ ...group, archived: true })).toBe(false);
    expect(discussionSelection(true, [], { ...item, id: -1 })).toBeUndefined();
    expect(discussionSelection(true, [], { ...item, role: "user" })).toBeUndefined();
    expect(discussionSelection(false, [], { ...item, id: 18 })).toBeUndefined();
    expect(discussionSelection(false, [link], item)).toBeUndefined();
    expect(discussionSelection(false, [link], { ...item, id: 19, workspaceSourceMessageId: 13 })).toBeUndefined();
    expect(discussionSelection(false, [link], { ...item, id: 19 })).toMatchObject({ kind: "return", links: [link] });
    expect(discussionSelection(false, [{ ...link, status: "withdrawn" }], { ...item, id: 19 })).toBeUndefined();
  });

  it("retains the draft on preview failure and publishes only a confirmed review ID", async () => {
    const p = props();
    let tries = 0;
    const calls = mockHttp({
      [preview]: () => ++tries === 1 ? Response.json({ error: "请重试" }, { status: 409 }) : review,
      [publish]: { topicId: group.id, messageId: 16 },
    });
    await mount(<Dialog {...p} topics={[]} value={{ kind: "share", item }} />);
    await fill("话题名称", "讨论");
    Object.assign(q<HTMLTextAreaElement>("textarea"), { selectionStart: 3, selectionEnd: 6 });
    await click("仅保留选中文字");
    await click("预览");
    expect(q<HTMLTextAreaElement>("textarea").value).toBe("可分享");
    expect(field("话题名称").value).toBe("讨论");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ topicId: p.source, messageId: item.id, excerpt: "可分享", newTitle: "讨论" });
    await click("预览");
    expect(document.body.textContent).not.toContain("私密");
    expect(document.body.textContent).toContain("Kulo · Evolver");
    expect(p.navigate).not.toHaveBeenCalled();
    await click("确认分享");
    expect(calls[2]!.body).toEqual({ id: review.id });
    expect(p.navigate).toHaveBeenCalledWith({ topicId: "team", messageId: 16 });
  });

  it("shows only a selected opinion and binds the reply to the original share", async () => {
    const p = props();
    const calls = mockHttp({ [preview]: { ...review, returning: true, destination: "Evolver" },
      [publish]: { topicId: p.source, messageId: 23 } });
    await mount(<Dialog {...p} source={group.id} value={{ kind: "return", item: { ...item, id: 18 }, links: [link], selection: "可分享" }} />);
    await click("预览");
    expect(calls[0]!.body).toEqual({ topicId: "team", messageId: 18, excerpt: "可分享", shareId: link.id });
    expect(document.body.textContent).not.toContain("私密");
    await click("确认带回");
    expect(p.navigate).toHaveBeenCalledWith({ topicId: p.source, messageId: 23 });
  });

  it("rechecks a private shortcut and requires explicit confirmation to withdraw the link", async () => {
    const p = props();
    const calls = mockHttp({ [list]: [], ["POST " + base + "/withdraw"]: { withdrawn: true } });
    await mount(<Dialog {...p} source={group.id} value={{ kind: "link", link }} />);
    await click("查看原提案");
    expect(p.navigate).not.toHaveBeenCalled();
    await click("撤回关联");
    expect(calls).toHaveLength(1);
    await click("撤回关联", "button", q('[role="alertdialog"]'));
    expect(calls[1]!.body).toEqual({ id: link.id });
    expect(p.onClose).toHaveBeenCalled();
  });
});
