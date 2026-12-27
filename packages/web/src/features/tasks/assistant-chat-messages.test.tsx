import type { AssistantItemView } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { ssr } from "../../../test/helpers/ssr-harness";
import { AssistantChatMessages } from "./assistant-chat-messages";

function reminder(id: string, patch: Partial<AssistantItemView> = {}): AssistantItemView {
  return {
    id, revision: 1, situationId: id, kind: "alert", sourceApp: "calendar", sourceLabel: "日历",
    title: "设计评审改期", summary: "明天两点有客户会", createdAt: Date.now(), updatedAt: Date.now(), ...patch,
  };
}

const reply = reminder("decision", {
  kind: "decision", sourceApp: "lark", sourceLabel: "飞书", title: "回复林晓",
  pendingAction: {
    actionId: "reply", kind: "lark_send_reply", label: "确认发送", targetLabel: "林晓", driverId: "lark-cli",
    operation: "im.messages.reply", params: {}, previewText: "林晓，方便改到三点半吗？", fullBody: "林晓，方便改到三点半吗？谢谢！",
  },
});

describe("Kulo reminders and confirmations in the main chat", () => {
  const dom = createDomHarness();
  beforeAll(async () => {
    await dom.setup();
    vi.stubGlobal("Image", window.Image);
  });
  afterEach(() => dom.cleanup());
  afterAll(() => dom.teardown());

  it("renders the latest revision once, keeps concurrent decisions and skips expired reminders", () => {
    const items = [
      reminder("stale", { expiresAt: Date.now() - 100 }),
      reminder("notice", { revision: 2, title: "新时间" }), reminder("notice", { title: "旧时间" }),
      reply, { ...reply, id: "second", title: "另一个决定" },
    ];
    const markup = ssr(<AssistantChatMessages agentName="Kulo" connected assistantItems={items} />);
    expect(markup.match(/data-assistant-item-id=/g)).toHaveLength(3);
    expect(markup).toContain("新时间");
    expect(markup).toContain("另一个决定");
    expect(markup).not.toMatch(/旧时间|设计评审改期|全部知道了|后台任务|待关注事项/);
    expect(ssr(<AssistantChatMessages agentName="Kulo" connected assistantItems={[]} />)).toBe("");
  });

  it("keeps secondary options by the heading and preserves the full-text check on compact confirmations", () => {
    const markup = ssr(<AssistantChatMessages agentName="Kulo" connected assistantItems={[reply]} />);
    expect(markup).toContain("更多操作：回复林晓");
    expect(markup.indexOf("更多操作")).toBeLessThan(markup.indexOf("查看全文"));
    expect(markup).not.toContain(">确认发送<");
  });

  it("uses the conversation clock for expiry without expiring pending decisions", async () => {
    const items = [reminder("clock", { expiresAt: 200 }), { ...reply, expiresAt: 100 }];
    const mount = (now: number) => dom.mount(<AssistantChatMessages agentName="Kulo" assistantItems={items} connected now={now} />);
    await mount(199);
    expect(dom.qa("[data-assistant-item-id]")).toHaveLength(2);
    await mount(200);
    expect(dom.qa("[data-assistant-item-id]")).toHaveLength(1);
    expect(dom.q("[data-assistant-item-id]").dataset.assistantItemId).toBe("decision");
  });

  it("never submits by reading, closing, or revising a confirmation and only confirms the version reviewed", async () => {
    const action = vi.fn();
    const mount = (item: AssistantItemView, connected = true) => dom.mount(
      <AssistantChatMessages agentName="Kulo" assistantItems={[item]} connected={connected} onAssistantItemAction={action} />,
    );
    await mount(reply, false);
    expect(dom.named("查看全文").hasAttribute("disabled")).toBe(true);
    await mount(reply);
    expect(dom.find("确认发送", "button")).toBeUndefined();
    await dom.click("查看全文");
    expect(dom.q('[role="dialog"]').textContent).toContain("谢谢！");
    const revised = { ...reply, revision: 2, pendingAction: { ...reply.pendingAction!, fullBody: "四点可以吗？" } };
    await mount(revised);
    expect(dom.q('[role="dialog"]')).toBeNull();
    await dom.click("查看全文");
    expect(dom.q('[role="dialog"]').textContent).toContain("四点可以吗？");
    await dom.click("关闭");
    expect(action).not.toHaveBeenCalled();
    await dom.click("查看全文");
    await dom.click("确认发送");
    expect(action).toHaveBeenCalledExactlyOnceWith(revised, "confirm_action");
    expect(dom.find("查看全文", "button")).toBeUndefined();
  });

  it("prevents a repeat send while running or when the outcome is unknown", async () => {
    const action = vi.fn();
    const running = { ...reply, pendingAction: { ...reply.pendingAction!, executionState: "dispatched" as const } };
    const uncertain = { ...reply, revision: 2, pendingAction: { ...reply.pendingAction!, executionState: "unknown" as const } };
    const mount = (item: AssistantItemView) => dom.mount(
      <AssistantChatMessages agentName="Kulo" assistantItems={[item]} connected onAssistantItemAction={action} />,
    );
    await mount(running);
    expect(document.body.textContent).toContain("执行中…");
    expect(dom.qa("button")).toHaveLength(0);
    await mount(uncertain);
    expect(document.body.textContent).toContain("请核对目标应用");
    await dom.click("查看全文");
    expect(document.body.textContent).not.toContain("确认发送");
    await dom.click("已核对，收起");
    expect(action).toHaveBeenCalledExactlyOnceWith(uncertain, "acknowledge");
  });

  it("retains a failed dismissal for retry and never hides a later revision by mistake", async () => {
    const action = vi.fn().mockRejectedValueOnce(new Error("连接失败")).mockResolvedValue(undefined);
    const item = reminder("a");
    const mount = (it: AssistantItemView) => dom.mount(
      <AssistantChatMessages agentName="Kulo" assistantItems={[it]} connected onAssistantItemAction={action} />,
    );
    await mount(item);
    await dom.click("知道了");
    expect(dom.q('[role="alert"]').textContent).toContain("连接失败");
    await dom.click("知道了");
    expect(dom.q("[data-assistant-item-id]")).toBeNull();
    await mount({ ...item, revision: 2, title: "时间已更新" });
    expect(document.body.textContent).toContain("时间已更新");
  });
});
