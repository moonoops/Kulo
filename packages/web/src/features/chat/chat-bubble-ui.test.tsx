import { afterEach, describe, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { makeSettings, noop, stubStorage } from "../../../test/helpers/fixtures";
import { has, ssr } from "../../../test/helpers/ssr-harness";
import { syncPresentationAvatar } from "../../components/avatar-sync";
import {
  DEFAULT_USER_AVATAR, getUserProfilePreferences, parseUserProfilePreferences,
  saveUserProfilePreferences,
} from "../../components/user-profile-preferences";
import { setLanguage } from "../../kulo-i18n";
import { PersonalBotChatView } from "../personal-bots/personal-bot-chat";
import { AppearanceModule } from "../settings/appearance-module";
import { resolveChatGroupFlags, splitBubbleMarkdownSegments } from "./chat-bubble-layout";
import {
  applyChatDisplayToRoot, DEFAULT_CHAT_DISPLAY, getChatDisplayPreferences,
  getUserBubblePreset, parseChatDisplayPreferences, saveChatDisplayPreferences,
} from "./chat-display-preferences";
import { ConnectedMessageContent } from "./connected-message-content";
import { ConversationMessageList } from "./conversation-message-row";

const EMPTY_LIVE: P.LiveStreamState = {
  busy: false, streamingText: "", activeTools: [], queuedCount: 0,
};

afterEach(() => {
  setLanguage("zh-CN");
  saveChatDisplayPreferences(DEFAULT_CHAT_DISPLAY);
  saveUserProfilePreferences({ userName: "", userAvatar: DEFAULT_USER_AVATAR });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Plan C adaptive bubble markdown splitting & grouping", () => {
  it("splits prose from top-level fenced code blocks, GFM tables, and standalone images", () => {
    const md = [
      "好的，这是修改后的配置：",
      "",
      "```json",
      '{ "port": 8080 }',
      "```",
      "",
      "参数说明如下：",
      "",
      "| 字段 | 含义 |",
      "| --- | --- |",
      "| port | 监听端口 |",
      "",
      "![示意图](https://example.test/arch.png)",
      "",
      "改完重启即可。",
    ].join("\n");

    const segments = splitBubbleMarkdownSegments(md);
    expect(segments.map((s) => s.kind)).toEqual([
      "prose", "breakout", "prose", "breakout", "breakout", "prose",
    ]);
    expect(segments[0]!.text).toContain("这是修改后的配置");
    expect(segments[1]!.text).toContain('"port": 8080');
    expect(segments[3]!.text).toContain("| port | 监听端口 |");
    expect(segments[4]!.text).toBe("![示意图](https://example.test/arch.png)");
    expect(segments[5]!.text).toBe("改完重启即可。");
  });

  it("handles unclosed streaming code fences as breakout blocks without waiting for closure", () => {
    const segments = splitBubbleMarkdownSegments("马上给你写：\n\n```ts\nconst answer = 42;");
    expect(segments.map((s) => s.kind)).toEqual(["prose", "breakout"]);
    expect(segments[1]!.text).toContain("const answer = 42;");
  });

  it("keeps reference-link markdown intact in a single prose segment", () => {
    const refMd = "查看 [文档][doc]\n\n```sh\necho hi\n```\n\n[doc]: https://example.test";
    const segments = splitBubbleMarkdownSegments(refMd);
    expect(segments).toEqual([{ kind: "prose", text: refMd }]);
  });

  it("groups for at most five minutes, without crossing cards, local midnight or a change of member", () => {
    const start = new Date(2026, 11, 28, 23, 54).getTime();
    const row = { role: "assistant" as const, author: { id: "a", name: "A" }, createdAt: start };
    const end = { ...row, createdAt: start + 300_000 };
    const next = { ...row, createdAt: start + 360_000 };
    const joins = (...rows: Parameters<typeof resolveChatGroupFlags>[0]) => resolveChatGroupFlags(rows).map(f => f.continued);
    expect(joins(row, end, next)).toEqual([false, true, false]);
    expect(joins(row, null, end)).toEqual([false, false, false]);
    for (const override of [{ createdAt: start + 300_001 }, { createdAt: undefined }, { createdAt: start - 1 },
      { author: { id: "b", name: "A" } }, { author: { ...row.author, thinkingLevelOverride: "high" } }]) {
      expect(joins(row, { ...end, ...override })).toEqual([false, false]);
    }
  });

  it("groups consecutive same-speaker rows and resets on system notes", () => {
    const roles = ["user", "user", "assistant", "assistant", "system_note", "assistant"] as const;
    expect(resolveChatGroupFlags(roles.map((role, createdAt) => ({ role, createdAt })))).toEqual([
      { continued: false, hasNextSame: true },
      { continued: true, hasNextSame: false },
      { continued: false, hasNextSame: true },
      { continued: true, hasNextSame: false },
      { continued: false, hasNextSame: false },
      { continued: false, hasNextSame: false },
    ]);
  });
});

describe("chat display & user profile preferences", () => {
  it("defaults to bubbles following the selected theme on both sides", () => {
    expect(parseChatDisplayPreferences(undefined)).toEqual({
      chatStyle: "bubble",
      userBubbleColor: "theme",
      assistantBubbleColor: "theme",
    });
    expect(parseChatDisplayPreferences("{invalid")).toEqual(DEFAULT_CHAT_DISPLAY);
    expect(parseChatDisplayPreferences({ chatStyle: "document", userBubbleColor: "green", assistantBubbleColor: "mist" })).toEqual({
      chatStyle: "document",
      userBubbleColor: "green",
      assistantBubbleColor: "mist",
    });
  });

  it("applies Morandi slate blue CSS custom properties per light/dark theme and keeps dark neutral/graphite distinct", () => {
    const vars = new Map<string, string>();
    const dataset: Record<string, string> = {};
    const root = {
      dataset,
      style: {
        setProperty: (k: string, v: string) => { vars.set(k, v); },
        removeProperty: (k: string) => { vars.delete(k); },
      },
    } as unknown as HTMLElement;

    applyChatDisplayToRoot({ ...DEFAULT_CHAT_DISPLAY, userBubbleColor: "blue" }, "light", root);
    expect(dataset.chatStyle).toBe("bubble");
    expect(vars.get("--kulo-user-bubble-bg")).toBe("#4A6FA5");
    expect(vars.get("--kulo-user-bubble-fg")).toBe("#FFFFFF");

    applyChatDisplayToRoot({ chatStyle: "document", userBubbleColor: "blue", assistantBubbleColor: "mist" }, "dark", root);
    expect(dataset.chatStyle).toBe("document");
    expect(vars.get("--kulo-user-bubble-bg")).toBe("#3F6490");
    expect(vars.get("--kulo-user-bubble-fg")).toBe("#F5F5F7");
    expect(vars.get("--kulo-assistant-bubble-bg")).toBe("#212933");

    expect(getUserBubblePreset("neutral").swatch.dark).not.toBe(getUserBubblePreset("graphite").swatch.dark);
  });

  it("defaults user avatar to high-contrast shiba, migrates legacy aliases, and preserves sibling presentation fields on sync", async () => {
    expect(parseUserProfilePreferences(undefined)).toEqual({
      userName: "",
      userAvatar: "shiba",
    });
    expect(parseUserProfilePreferences({ userName: "小艺\n注入", userAvatar: "clay-capybara" })).toEqual({
      userName: "小艺 注入",
      userAvatar: "capybara",
    });

    const initial = makeSettings({
      blocks: {
        presentation: {
          revision: 3,
          value: {
            agentName: "Kulo",
            workbenchName: "Kulo's table",
            language: "zh-CN",
            avatar: "sunglasses",
            userName: "阿明",
            userAvatar: "shiba",
          },
        },
      },
    });
    const savedValues: Array<P.PresentationConfig> = [];
    const api = {
      getSettings: vi.fn(async () => initial),
      saveSettingsBlock: vi.fn(async (_b: "presentation", _rev: number, v: P.PresentationConfig) => {
        savedValues.push(v);
        return { settings: makeSettings({ blocks: { presentation: { revision: 4, value: v } } }) };
      }),
    };

    await syncPresentationAvatar(initial, { avatar: "beret" }, undefined, api);
    expect(savedValues[0]).toMatchObject({
      avatar: "beret",
      userName: "阿明",
      userAvatar: "shiba",
    });

    await syncPresentationAvatar(initial, { userAvatar: "capybara" }, undefined, api);
    expect(savedValues[1]).toMatchObject({
      avatar: "sunglasses",
      userName: "阿明",
      userAvatar: "capybara",
    });

    await syncPresentationAvatar(initial, { userName: null }, undefined, api);
    expect(savedValues[2]?.userName).toBe("");
    expect(savedValues[2]?.avatar).toBe("sunglasses");
  });
});

describe("bubble mode rendering across main chat, personal bots, and settings", () => {
  it("renders bubble mode cleanly by default and switches to document mode when selected", () => {
    stubStorage();
    const messages: P.ChatDisplayItem[] = [
      { id: 1, role: "user", text: "给我看一段代码", createdAt: 1000 },
      { id: 2, role: "user", text: "顺便解释一下", createdAt: 1001 },
      { id: 3, role: "assistant", text: "好的，看这里：\n\n```ts\nconsole.log(1)\n```\n\n这就是示例。", createdAt: 1002 },
    ];
    const commonProps = {
      activeTopicId: "root",
      agentName: "Kulo",
      connected: true,
      showProcess: false,
      outboxReady: true,
      responseMessages: messages,
      pendingMessages: [],
      pendingSubmissions: [],
      viewingHistory: false,
      live: EMPTY_LIVE,
      deliveryStatusNow: 2000,
      animateMessageEntry: () => false,
      animateLiveEntry: false,
      isEditingSubmission: () => false,
      onPreviewImage: noop,
      onReply: noop,
      onSideQuestion: noop,
      onNavigateReply: noop,
      onRetrySubmission: noop,
      onEditSubmission: noop,
      onResumePaused: noop,
      onAdjustCard: noop,
    };

    saveUserProfilePreferences({ userName: "阿卡", userAvatar: "clay-capybara" });
    expect(getChatDisplayPreferences().chatStyle).toBe("bubble");
    expect(getUserProfilePreferences().userAvatar).toBe("capybara");

    const bubbleHtml = ssr(<ConversationMessageList {...commonProps} />);
    has(bubbleHtml, [
      "kulo-chat-row",
      "kulo-assistant-bubble",
      "kulo-chat-breakout",
      "kulo-user-avatar",
      "kulo-chat-cat-avatar",
      'data-continued="true"',
      'data-spacer="true"',
      "/mascots/animals/capybara.webp",
    ]);

    saveChatDisplayPreferences({ chatStyle: "document", userBubbleColor: "blue", assistantBubbleColor: "mist" });
    expect(getChatDisplayPreferences().chatStyle).toBe("document");

    const docHtml = ssr(<ConversationMessageList {...commonProps} />);
    has(docHtml, ["kulo-chat-user-text", "kulo-chat-code"], ["kulo-assistant-bubble", "kulo-user-avatar"]);

    // Non-markdown parts (like GenUI fallback / code part) render outside .kulo-assistant-bubble
    const codePartHtml = ssr(
      <ConnectedMessageContent
        bubbleMode
        contentOnly
        item={{
          id: 9,
          role: "assistant",
          text: "",
          parts: [
            { partId: "p1", type: "markdown", text: "先看说明" },
            { partId: "p2", type: "code", code: "const x = 1;", language: "ts" },
          ],
        }}
      />,
    );
    has(codePartHtml, ["kulo-assistant-bubble", "先看说明", "kulo-chat-code"]);
    expect(codePartHtml.indexOf("kulo-assistant-bubble")).toBeLessThan(codePartHtml.indexOf("kulo-chat-code"));
  });

  it("renders third-party Personal Bot chats in bubble mode with bot and user avatars", () => {
    stubStorage();
    saveChatDisplayPreferences({ chatStyle: "bubble" });
    saveUserProfilePreferences({ userName: "阿卡", userAvatar: "paper-red-panda" });
    const bot: P.PersonalBridgeAccountView = {
      accountId: "bot-tron",
      agentKind: "dots",
      label: "Tron",
      displayName: "Tron",
      enabled: true,
      hasToken: true,
      hasWebhook: false,
      hasEventSubscription: true,
      deliveryMode: "push_events",
      privacyTier: "public_safe",
      connected: true,
      unreadCount: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const html = ssr(
      <PersonalBotChatView
        bot={bot}
        connected
        onMarkRead={noop}
        onOpenSettings={noop}
        onHandOffToKulo={noop}
        initialMessages={[
          { id: "m1", accountId: "bot-tron", direction: "user", text: "早安", status: "delivered", createdAt: 10, updatedAt: 10 },
          { id: "m2", accountId: "bot-tron", direction: "bot", title: "晨报", text: "今天天气不错\n\n```txt\n22°C 晴\n```", status: "delivered", createdAt: 20, updatedAt: 20 },
        ]}
      />,
    );
    has(html, [
      "kulo-chat-row",
      "kulo-assistant-bubble",
      "kulo-chat-breakout",
      "kulo-personal-bot-avatar",
      "kulo-user-avatar",
      "/mascots/animals/red-panda.webp",
      "晨报",
    ]);
  });

  it("shows reply bubble color swatches and avatar preview by default and hides reply swatches in document mode", () => {
    stubStorage();
    saveUserProfilePreferences({ userName: "阿卡", userAvatar: "shiba" });
    const defaultHtml = ssr(<AppearanceModule settings={makeSettings()} />);
    has(defaultHtml, [
      "Agent 气泡颜色",
      "我的气泡颜色",
      "对话样式预览",
      "好的，阿卡！",
      "kulo-assistant-bubble",
      "kulo-user-avatar",
      "kulo-chat-cat-avatar",
    ]);

    expect(defaultHtml.match(/class="kulo-bubble-time"/g)).toHaveLength(2);
    saveChatDisplayPreferences({ chatStyle: "document", userBubbleColor: "indigo", assistantBubbleColor: "sage" });
    const docHtml = ssr(<AppearanceModule settings={makeSettings()} />);
    has(docHtml, ["我的气泡颜色", "对话样式预览", "好的，阿卡！"], ["Agent 气泡颜色", "kulo-assistant-bubble"]);
  });
});
