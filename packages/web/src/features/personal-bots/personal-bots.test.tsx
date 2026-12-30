import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type * as P from "@kulo/protocol";
import { PersonalBotAvatar } from "./personal-bot-avatar";
import { PERSONAL_BOT_CATALOG, personalBotDeliveryModeLabel } from "./personal-bot-catalog";
import { PersonalBotChatView } from "./personal-bot-chat";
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
    expect(html).toContain("设置 我的 Dots 的图标和名称");
    expect(html).not.toContain("button--secondary");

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
    expect(populatedChatHtml).toContain("已投递，等待对方同步");
    expect(populatedChatHtml).toContain("转交 Kulo");
    expect(populatedChatHtml).not.toContain("kulo-personal-bot-chat-bubble");
    expect(populatedChatHtml).not.toContain("kulo-personal-bot-composer");
  });
});
