import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type * as P from "@kulo/protocol";
import {
  DEFAULT_PERSONAL_BOT_AVATARS,
  PERSONAL_BOT_VENDOR_LABELS,
  PersonalBotAvatar,
} from "./personal-bot-avatar";
import {
  buildPersonalBotWakeupPrompt,
  PERSONAL_BOT_CATALOG,
  personalBotDeliveryModeLabel,
} from "./personal-bot-catalog";
import { PersonalBotChatView } from "./personal-bot-chat";
import { shouldShowPersonalBotClock, resolveTrailingWorkingStatus } from "./personal-bot-delivery";
import { AgentNavigation } from "../topics/topic-navigation";
import { PersonalBotsModule } from "./personal-bots-settings";
import type { PersonalBotsController } from "./use-personal-bots";

const noopAsync = async () => { throw new Error("not called"); };

function makeController(bots: P.PersonalBridgeAccountView[] = []): PersonalBotsController {
  return {
    snapshot: { ingress: { mode: "official_relay", connected: true, publicBaseUrl: "https://bridge.kulo.dev/b/r_demo" }, bots },
    ingress: { mode: "official_relay", connected: true, publicBaseUrl: "https://bridge.kulo.dev/b/r_demo" },
    bots,
    enabledBots: bots.filter((b) => b.enabled),
    loading: false,
    error: null,
    refresh: async () => {},
    connectBot: noopAsync,
    updateBot: noopAsync,
    deleteBot: async () => {},
    configureIngress: noopAsync,
    markRead: async () => {},
  };
}

describe("Third-party Personal Agents UI", () => {
  it("renders a compact connection list with separate management menus and an empty state", () => {
    const emptyHtml = renderToStaticMarkup(
      <PersonalBotsModule connected controller={makeController([])} />,
    );
    expect(emptyHtml).toContain("第三方 Agent");
    expect(emptyHtml).toContain("连接");
    expect(emptyHtml).toContain("尚未连接第三方 Agent");
    expect(emptyHtml).not.toContain("高级网络选项");
    expect(emptyHtml).not.toContain("kulo-personal-bot-grid");

    expect(PERSONAL_BOT_CATALOG.map((item) => item.name)).toEqual(["GPT Dots", "Meta Muse", "Grok Bot", "Gemini Agent"]);

    const listHtml = renderToStaticMarkup(
      <PersonalBotsModule
        connected
        controller={makeController([
          {
            accountId: "gemini-agent",
            agentKind: "gemini-agent",
            label: "Spark 晨报助手",
            displayName: "Spark 晨报助手",
            bio: "每天 8 点同步 Gmail 摘要",
            enabled: true,
            hasToken: true,
            hasWebhook: false,
            privacyTier: "public_safe",
            connected: true,
            unreadCount: 2,
            createdAt: 1,
            updatedAt: 2,
          },
        ])}
      />,
    );
    for (const label of ["管理 Spark 晨报助手", "已连接", "Gemini Agent", "每天 8 点同步 Gmail 摘要"]) {
      expect(listHtml).toContain(label);
    }
    expect(listHtml).not.toContain("高级网络选项");
    expect(listHtml).not.toContain("kulo-personal-bot-grid");
    expect(listHtml).not.toContain("再添一个");
  });

  it("renders native sidebar rows with synced names, unread counts, custom icons, and inline customize action", () => {
    const nav = { agents: [], activeId: "", activity: {}, connected: true };
    expect(renderToStaticMarkup(<AgentNavigation {...nav} bots={[]} selectedBotId={null} onSelectBot={() => {}} />)).toBe("");
    const html = renderToStaticMarkup(
      <AgentNavigation {...nav}
        bots={[
          {
            accountId: "dots",
            agentKind: "dots",
            label: "我的 Dots",
            displayName: "我的 Dots",
            avatarUrl: "icon:code",
            enabled: true,
            hasToken: true,
            hasWebhook: false,
            privacyTier: "public_safe",
            connected: true,
            unreadCount: 3,
            createdAt: 1,
            updatedAt: 2,
          },
        ]}
        selectedBotId="dots"
        onSelectBot={() => {}}
        onUpdateBot={noopAsync}
      />,
    );
    expect(html).toContain("我的 Dots");
    expect(html).toContain(">3<");
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("kulo-navigation-row");
    expect(html).toContain("kulo-personal-bot-select");
    expect(html).toContain('data-has-vendor="true"');
    expect(html).toContain('data-vendor="dots"');
    expect(html).toContain('aria-label="OpenAI Dots"');
    expect(html).toContain("设置 我的 Dots 的图标和名称");
    expect(html).not.toContain("button--secondary");

    const allFourHtml = renderToStaticMarkup(
      <AgentNavigation {...nav}
        bots={[
          { accountId: "dots", agentKind: "dots", label: "Dots", enabled: true, hasToken: true, hasWebhook: false, privacyTier: "public_safe", connected: true, createdAt: 1, updatedAt: 1 },
          { accountId: "muse", agentKind: "muse", label: "Muse", enabled: true, hasToken: true, hasWebhook: false, privacyTier: "public_safe", connected: true, createdAt: 2, updatedAt: 2 },
          { accountId: "grok-bot", agentKind: "grok-bot", label: "Grok", enabled: true, hasToken: true, hasWebhook: false, privacyTier: "public_safe", connected: true, createdAt: 3, updatedAt: 3 },
          { accountId: "gemini-agent", agentKind: "gemini-agent", label: "Gemini", enabled: true, hasToken: true, hasWebhook: false, privacyTier: "public_safe", connected: true, createdAt: 4, updatedAt: 4 },
        ]}
        selectedBotId={null}
        onSelectBot={() => {}}
      />,
    );
    for (const [kind, avatarId] of Object.entries(DEFAULT_PERSONAL_BOT_AVATARS) as [P.PersonalExternalAgentKind, string][]) {
      expect(allFourHtml).toContain(`data-vendor="${kind}"`);
      expect(allFourHtml).toContain(`aria-label="${PERSONAL_BOT_VENDOR_LABELS[kind]}"`);
      expect(allFourHtml).toContain(`/mascots/animals/${avatarId}.webp`);
    }

    const imgAvatarHtml = renderToStaticMarkup(
      <PersonalBotAvatar kind="dots" name="我的 Dots" avatarUrl="/api/uploads/att_avatar1" size={24} />,
    );
    expect(imgAvatarHtml).toContain("/api/uploads/att_avatar1?variant=thumb");
    expect(imgAvatarHtml).toContain('data-custom-image="true"');
  });

  it("unifies PersonalBotChatView with ConversationScene, KuloComposer, and main-chat message rows", () => {
    const dotsWork: P.PersonalBridgeAccountView = {
      accountId: "dots",
      agentKind: "dots",
      label: "Dots 工作助理",
      displayName: "Dots 工作助理",
      enabled: true,
      hasToken: true,
      hasWebhook: false,
      hasEventSubscription: true,
      deliveryMode: "push_events",
      privacyTier: "public_safe",
      connected: true,
      unreadCount: 0,
      createdAt: 1,
      updatedAt: 2,
    };
    const dotsLife: P.PersonalBridgeAccountView = {
      accountId: "dots-2",
      agentKind: "dots",
      label: "Dots 生活助理",
      displayName: "Dots 生活助理",
      enabled: true,
      hasToken: true,
      hasWebhook: false,
      hasEventSubscription: false,
      deliveryMode: "poll",
      privacyTier: "public_safe",
      connected: true,
      unreadCount: 1,
      createdAt: 3,
      updatedAt: 4,
    };

    const settingsHtml = renderToStaticMarkup(
      <PersonalBotsModule connected controller={makeController([dotsWork, dotsLife])} />,
    );
    for (const expected of ["Dots 工作助理", "Dots 生活助理", "实时推送", "定时拉取", "GPT Dots · OpenAI"]) {
      expect(settingsHtml).toContain(expected);
    }

    expect(personalBotDeliveryModeLabel(dotsWork)).toBe("实时推送");
    expect(personalBotDeliveryModeLabel(dotsLife)).toBe("定时拉取");

    const emptyChatHtml = renderToStaticMarkup(
      <PersonalBotChatView
        bot={dotsWork}
        connected
        initialMessages={[]}
        onMarkRead={() => {}}
        onOpenSettings={() => {}}
        onHandOffToKulo={() => {}}
      />,
    );
    expect(emptyChatHtml).toContain("kulo-conversation-scene");
    expect(emptyChatHtml).toContain('data-intro="true"');
    expect(emptyChatHtml).toContain("想和 Dots 工作助理 聊点什么？");
    expect(emptyChatHtml).toContain("kulo-composer");
    expect(emptyChatHtml).toContain("kulo-composer-input");
    expect(emptyChatHtml).not.toContain("kulo-personal-bot-chat-meta");
    expect(emptyChatHtml).not.toContain("kulo-personal-bot-composer");

    const populatedChatHtml = renderToStaticMarkup(
      <PersonalBotChatView
        bot={dotsWork}
        connected
        initialMessages={[
          {
            id: "m1",
            accountId: "dots",
            direction: "user",
            text: "帮我查一下今天日程",
            status: "queued",
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          },
          {
            id: "m2",
            accountId: "dots",
            direction: "bot",
            title: "今日日程",
            text: "下午 2 点有**产品评审会**。",
            status: "replied",
            createdAt: 1_700_000_060_000,
            updatedAt: 1_700_000_060_000,
          },
        ]}
        onMarkRead={() => {}}
        onOpenSettings={() => {}}
        onHandOffToKulo={() => {}}
      />,
    );
    expect(populatedChatHtml).toContain("kulo-chat-user-text");
    expect(populatedChatHtml).toContain("kulo-chat-markdown");
    expect(populatedChatHtml).toContain("kulo-message-footer");
    expect(populatedChatHtml).toContain("kulo-message-action");
    expect(populatedChatHtml).toContain("kulo-personal-bot-micro-status");
    expect(populatedChatHtml).not.toContain("已投递，等待对方同步");
    expect(populatedChatHtml).toContain("转交 Kulo");
    expect(populatedChatHtml).not.toContain("kulo-personal-bot-chat-bubble");
    expect(populatedChatHtml).not.toContain("kulo-personal-bot-composer");

    // Plan A quiet window: live push hides clock for first 2s; poll mode shows clock immediately; delivered/replied are silent
    const now = 1_700_000_001_000;
    const freshLiveMsg: P.PersonalBotMessageRecord = {
      id: "fresh", accountId: "dots", direction: "user", text: "hi", status: "queued",
      createdAt: now - 500, updatedAt: now - 500,
    };
    const slowLiveMsg: P.PersonalBotMessageRecord = {
      ...freshLiveMsg, id: "slow", createdAt: now - 2_500, updatedAt: now - 2_500,
    };
    const deliveredMsg: P.PersonalBotMessageRecord = {
      ...slowLiveMsg, id: "deliv", status: "delivered",
    };
    expect(shouldShowPersonalBotClock(freshLiveMsg, dotsWork, now)).toBe(false);
    expect(shouldShowPersonalBotClock(slowLiveMsg, dotsWork, now)).toBe(true);
    expect(shouldShowPersonalBotClock(freshLiveMsg, dotsLife, now)).toBe(true);
    expect(shouldShowPersonalBotClock(deliveredMsg, dotsLife, now)).toBe(false);

    // Working state renders Kulo's assistant wait pill rather than text under the user bubble; failed renders left error trigger
    const workingAndFailedHtml = renderToStaticMarkup(
      <PersonalBotChatView
        bot={dotsWork}
        connected
        initialMessages={[
          {
            id: "f1", accountId: "dots", direction: "user", text: "失败消息",
            status: "failed", statusDetail: "Webhook 401", createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000,
          },
          {
            id: "w1", accountId: "dots", direction: "user", text: "处理中消息",
            status: "working", createdAt: 1_700_000_010_000, updatedAt: 1_700_000_010_000,
          },
        ]}
        onMarkRead={() => {}}
        onOpenSettings={() => {}}
        onHandOffToKulo={() => {}}
      />,
    );
    expect(workingAndFailedHtml).toContain("kulo-chat-send-failure");
    expect(workingAndFailedHtml).toContain("Webhook 401");
    expect(workingAndFailedHtml).toContain("kulo-live-wait-pill");
    expect(workingAndFailedHtml).toContain("处理中");
    expect(resolveTrailingWorkingStatus([
      { id: "u1", accountId: "dots", direction: "user", text: "x", status: "working", createdAt: 1, updatedAt: 1 },
      { id: "b1", accountId: "dots", direction: "bot", text: "done", status: "replied", createdAt: 2, updatedAt: 2 },
    ])).toBeUndefined();
  });

  it("renders disabled composer for receive-only Gemini Agent, SDK attachments for Muse, and Grok Webhook errors", () => {
    const geminiBot: P.PersonalBridgeAccountView = {
      accountId: "gemini-agent",
      agentKind: "gemini-agent",
      label: "Spark 晨报",
      displayName: "Spark 晨报",
      enabled: true,
      hasToken: true,
      hasWebhook: false,
      deliveryMode: "receive_only",
      privacyTier: "public_safe",
      connected: true,
      unreadCount: 1,
      createdAt: 1,
      updatedAt: 2,
    };
    const museBot: P.PersonalBridgeAccountView = {
      accountId: "muse",
      agentKind: "muse",
      label: "我的 Muse",
      displayName: "我的 Muse",
      enabled: true,
      hasToken: true,
      hasWebhook: false,
      hasMuseSdk: true,
      museSdkNodeId: "node-muse-1",
      deliveryMode: "push_sdk",
      lastPushError: "Muse 设备令牌已失效",
      privacyTier: "public_safe",
      connected: true,
      unreadCount: 0,
      createdAt: 2,
      updatedAt: 3,
    };
    const grokBot: P.PersonalBridgeAccountView = {
      accountId: "grok-bot",
      agentKind: "grok-bot",
      label: "我的 Grok",
      displayName: "我的 Grok",
      enabled: true,
      hasToken: true,
      hasWebhook: true,
      webhookUrl: "https://grok.com/webhook/demo",
      deliveryMode: "push_webhook",
      lastPushError: "Webhook delivery returned HTTP 401",
      privacyTier: "public_safe",
      connected: true,
      unreadCount: 0,
      createdAt: 3,
      updatedAt: 4,
    };

    expect(personalBotDeliveryModeLabel(geminiBot)).toBe("仅接收");
    expect(personalBotDeliveryModeLabel(museBot)).toBe("SDK 实时推送");
    expect(personalBotDeliveryModeLabel(grokBot)).toBe("实时推送");
    expect(buildPersonalBotWakeupPrompt("gemini-agent", "Spark 晨报")).toBeUndefined();
    expect(buildPersonalBotWakeupPrompt("muse", "我的 Muse")).toBeUndefined();
    const grokPrompt = buildPersonalBotWakeupPrompt("grok-bot", "我的 Grok");
    expect(grokPrompt).toContain("Webhook");
    expect(grokPrompt).toContain("POST URL");
    expect(grokPrompt).not.toContain("每 5 分钟");

    const geminiEmptyHtml = renderToStaticMarkup(
      <PersonalBotChatView
        bot={geminiBot}
        connected
        initialMessages={[]}
        onMarkRead={() => {}}
        onOpenSettings={() => {}}
        onHandOffToKulo={() => {}}
      />,
    );
    expect(geminiEmptyHtml).toContain("等待接收 Spark 晨报 的消息");
    expect(geminiEmptyHtml).toContain("kulo-composer-input");
    expect(geminiEmptyHtml).toContain('data-disabled="true"');
    expect(geminiEmptyHtml).toContain("暂不支持向 Spark 晨报 发送消息");
    expect(geminiEmptyHtml).toMatch(/<textarea[^>]*disabled=""/);

    const geminiPopulatedHtml = renderToStaticMarkup(
      <PersonalBotChatView
        bot={geminiBot}
        connected
        initialMessages={[
          {
            id: "g1",
            accountId: "gemini-agent",
            direction: "bot",
            title: "晨报",
            text: "今天有 2 场会议。",
            status: "replied",
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          },
        ]}
        onMarkRead={() => {}}
        onOpenSettings={() => {}}
        onHandOffToKulo={() => {}}
      />,
    );
    expect(geminiPopulatedHtml).toContain("今天有 2 场会议。");
    expect(geminiPopulatedHtml).toContain("转交 Kulo");
    expect(geminiPopulatedHtml).toContain('data-disabled="true"');

    const museHtml = renderToStaticMarkup(
      <PersonalBotChatView
        bot={museBot}
        connected
        initialMessages={[]}
        onMarkRead={() => {}}
        onOpenSettings={() => {}}
        onHandOffToKulo={() => {}}
      />,
    );
    expect(museHtml).toContain("实时推送失败");
    expect(museHtml).toContain("Muse 设备令牌已失效");
    expect(museHtml).toContain("检查 SDK 配置");
    expect(museHtml).toContain('accept="image/jpeg,image/png,image/gif,image/webp"');

    const grokErrorHtml = renderToStaticMarkup(
      <PersonalBotChatView
        bot={grokBot}
        connected
        initialMessages={[]}
        onMarkRead={() => {}}
        onOpenSettings={() => {}}
        onHandOffToKulo={() => {}}
      />,
    );
    expect(grokErrorHtml).toContain("实时推送失败");
    expect(grokErrorHtml).toContain("Webhook delivery returned HTTP 401");
    expect(grokErrorHtml).toContain("检查 Webhook");
    expect(grokErrorHtml).toContain("kulo-composer-input");
  });
});
