import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { TelegramChannelView } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";

const dom = createDomHarness();
const { click, field, fill, mockHttp, mount, submitForm, q } = dom;
let Modal: typeof import("./push-channel-telegram").TelegramConnectionModal;
let useTelegram: typeof import("./push-channel-telegram").useTelegramConnections;
beforeAll(async () => {
  await dom.setup();
  ({ TelegramConnectionModal: Modal, useTelegramConnections: useTelegram } = await import("./push-channel-telegram"));
});
afterEach(() => dom.cleanup());
afterAll(() => dom.teardown());
const base = "/api/push/channels/telegram";
const channel: TelegramChannelView = {
  id: randomUUID(), type: "telegram", accountLabel: "@fixture_bot · …5555", name: "个人", remark: "个人", deviceId: "host",
  accountFingerprint: "a".repeat(64), enabled: true, ready: true, endpointSummary: "https://api.telegram.org", boundAt: 123,
  updatedAt: 123, categories: null, contentPreview: "none", triggerMode: "fallback_when_no_apns", allAgentsAvailable: false,
};
const reference = { id: channel.id, updatedAt: channel.updatedAt };

describe("Telegram connection form", () => {
  it("requires a private chat and verifies without resubmitting the bot token or enabling sharing", async () => {
    const challengeId = randomUUID();
    const calls = mockHttp({
      ["POST " + base + "/begin"]: { challengeId, accountLabel: channel.accountLabel, expiresAt: Date.now() + 9000 },
      ["POST " + base + "/confirm"]: { channel },
    }, { requireNoRedirect: true });
    const saved = vi.fn();
    await mount(<Modal onClose={vi.fn()} onSaved={saved} />);
    expect(field("Bot 令牌").type).toBe("password");
    dom.expectImeEnterGuard(field("Bot 令牌"));
    await fill("Bot 令牌", "12345:" + randomUUID().replaceAll("-", ""));
    await fill("个人会话 ID", "-1234");
    await submitForm("发送验证码");
    expect(calls).toHaveLength(0);
    await fill("个人会话 ID", "12345555");
    await fill("备注", "个人");
    await submitForm("发送验证码");
    expect(document.body.textContent).toContain(channel.accountLabel);
    expect(document.body.textContent).not.toContain("Bot 令牌");
    await fill("Telegram 验证码", "123456");
    await submitForm("确认绑定");
    expect(calls[1]?.body).toEqual({ challengeId, code: "123456", allAgentsAvailable: false, remark: "个人" });
    expect(saved).toHaveBeenCalledOnce();
  });
  it("distinguishes an unknown test result from acceptance and confirms disconnect", async () => {
    const test = vi.fn().mockReturnValueOnce({ ok: false, code: "timeout" }).mockReturnValueOnce({ ok: true, status: 200 });
    const calls = mockHttp({ ["POST " + base + "/test"]: test, ["DELETE " + base]: { ok: true } }, { requireNoRedirect: true });
    const saved = vi.fn();
    await mount(<Modal channel={channel} onClose={vi.fn()} onSaved={saved} />);
    await click("试发通知");
    expect(document.body.textContent).toContain("试发结果未知");
    expect(test).toHaveBeenCalledOnce();
    await click("试发通知");
    expect(document.body.textContent).toContain("Telegram 已接受试发");
    await click("断开连接");
    expect(calls).toHaveLength(2);
    await click("断开", "button", q('[role="alertdialog"]'));
    expect(calls[2]?.body).toEqual(reference);
    expect(saved).toHaveBeenCalledOnce();
  });
  it("suppresses queries until enabled and sends only the revision and sharing change", async () => {
    const calls = mockHttp({
      ["GET " + base]: { channels: [channel], canManagePushCredentials: true, vaultAvailable: true },
      ["PATCH " + base]: { channel: { ...channel, allAgentsAvailable: true, updatedAt: 124 } },
    }, { requireNoRedirect: true });
    let state!: ReturnType<typeof useTelegram>;
    function Test({ enabled }: { enabled: boolean }) { state = useTelegram(enabled); return null; }
    await mount(<Test enabled={false} />);
    expect(calls).toHaveLength(0);
    await mount(<Test enabled />);
    expect(state.channels).toEqual([channel]);
    const { act } = await import("react");
    await act(() => state.setShared(channel, true));
    expect(calls[1]?.body).toEqual({ ...reference, allAgentsAvailable: true });
    expect(state.channels[0]?.allAgentsAvailable).toBe(true);
  });
});
