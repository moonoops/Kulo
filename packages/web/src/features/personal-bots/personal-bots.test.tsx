import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type * as P from "@kulo/protocol";
import { PersonalBotSidebarList } from "./personal-bot-sidebar-list";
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

describe("Personal Bots UI", () => {
  it("renders all 4 presets in settings and displays synced bot names with status", () => {
    const html = renderToStaticMarkup(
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
    for (const label of ["GPT Dots", "Grok Bot", "Meta Muse", "Gemini Agent", "Spark 晨报助手", "已连接", "高级网络选项"]) {
      expect(html).toContain(label);
    }
  });

  it("hides sidebar list when empty and shows synced names and unread counts when present", () => {
    expect(renderToStaticMarkup(<PersonalBotSidebarList bots={[]} selectedBotId={null} onSelectBot={() => {}} />)).toBe("");
    const html = renderToStaticMarkup(
      <PersonalBotSidebarList
        bots={[
          {
            accountId: "dots",
            agentKind: "dots",
            label: "我的 Dots",
            displayName: "我的 Dots",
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
      />,
    );
    expect(html).toContain("我的 Dots");
    expect(html).toContain(">3<");
    expect(html).toContain('aria-current="page"');
  });
});
