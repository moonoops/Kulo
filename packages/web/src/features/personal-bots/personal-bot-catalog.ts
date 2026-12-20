import type * as P from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

export interface PersonalBotCatalogItem {
  kind: P.PersonalExternalAgentKind;
  name: string;
  vendor: string;
  zhSummary: string;
  enSummary: string;
  platformUrl: string;
  zhPrimaryCta: string;
  enPrimaryCta: string;
  zhSteps: readonly [string, string];
  enSteps: readonly [string, string];
  usesPromptSetup?: boolean;
}

export const PERSONAL_BOT_CATALOG: readonly PersonalBotCatalogItem[] = [
  {
    kind: "dots",
    name: "GPT Dots",
    vendor: "OpenAI",
    zhSummary: "连接 ChatGPT Dots 个人分身，同步后台汇报与异步任务",
    enSummary: "Connect ChatGPT Dots for background briefings and async tasks",
    platformUrl: "https://chatgpt.com/#settings/Connectors",
    zhPrimaryCta: "复制连接地址并打开 ChatGPT",
    enPrimaryCta: "Copy link & open ChatGPT",
    zhSteps: [
      "在 ChatGPT 连接器设置中粘贴地址并添加",
      "在弹出的授权页点「允许连接」，此处会自动变绿",
    ],
    enSteps: [
      "Paste the link in ChatGPT Connectors to add Kulo",
      "Click Allow on the consent page — this screen updates automatically",
    ],
  },
  {
    kind: "grok-bot",
    name: "Grok Bot",
    vendor: "xAI",
    zhSummary: "连接 Grok Bot 个人智能体，双向收发消息与执行结果",
    enSummary: "Connect Grok Bot for two-way messages and task results",
    platformUrl: "https://grok.com",
    zhPrimaryCta: "复制连接地址并打开 Grok",
    enPrimaryCta: "Copy link & open Grok",
    zhSteps: [
      "在 Grok Bot 的 MCP 连接设置中粘贴地址",
      "完成授权确认后，此处会自动显示已连接",
    ],
    enSteps: [
      "Paste the link in Grok Bot MCP settings",
      "Approve the connection — status updates automatically",
    ],
  },
  {
    kind: "muse",
    name: "Meta Muse",
    vendor: "Meta",
    zhSummary: "连接 Meta Muse 个人助理，一句话即可完成配置",
    enSummary: "Connect Meta Muse with one pasted setup message",
    platformUrl: "https://muse.ai",
    zhPrimaryCta: "复制配置语并打开 Muse",
    enPrimaryCta: "Copy setup message & open Muse",
    zhSteps: [
      "将复制的一句话直接粘贴到 Muse 对话框发送",
      "在弹出的授权页点「允许连接」，自动同步名称",
    ],
    enSteps: [
      "Paste the copied message into your Muse chat",
      "Click Allow on the consent page to sync automatically",
    ],
    usesPromptSetup: true,
  },
  {
    kind: "gemini-agent",
    name: "Gemini Agent",
    vendor: "Google",
    zhSummary: "连接 Gemini App / Spark，定时巡检与报告直达首页对话",
    enSummary: "Connect Gemini App / Spark for scheduled updates and async tasks",
    platformUrl: "https://gemini.google.com/apps",
    zhPrimaryCta: "复制连接地址并打开 Gemini",
    enPrimaryCta: "Copy link & open Gemini",
    zhSteps: [
      "在 Gemini 设置 → Connected Apps 中添加自定义应用并粘贴地址",
      "在授权页点击「允许连接」，此处自动完成握手",
    ],
    enSteps: [
      "In Gemini Settings → Connected Apps, add a custom app with this link",
      "Click Allow on the consent page — handshake completes automatically",
    ],
  },
];

export function personalBotCatalogItem(kind: P.PersonalExternalAgentKind): PersonalBotCatalogItem {
  return PERSONAL_BOT_CATALOG.find((item) => item.kind === kind) ?? PERSONAL_BOT_CATALOG[0]!;
}

export function personalBotDisplayName(bot: Pick<P.PersonalBridgeAccountView, "displayName" | "label" | "agentKind">): string {
  return bot.displayName?.trim() || bot.label?.trim() || personalBotCatalogItem(bot.agentKind).name;
}

export function personalBotStatusText(bot: Pick<P.PersonalBridgeAccountView, "enabled" | "connected" | "lastSeenAt">): {
  label: string;
  tone: "connected" | "pending" | "disabled";
} {
  if (!bot.enabled) return { label: t("已停用", "Paused"), tone: "disabled" };
  if (bot.connected || bot.lastSeenAt) return { label: t("已连接", "Connected"), tone: "connected" };
  return { label: t("待授权", "Waiting to link"), tone: "pending" };
}

export function personalBotMessageStatusLabel(status: P.PersonalBotMessageStatus): string {
  switch (status) {
    case "queued": return t("已投递，等待对方同步", "Sent · waiting for bot to sync");
    case "claimed": return t("对方已认领", "Claimed by bot");
    case "working": return t("对方处理中", "Bot is working");
    case "attention": return t("需要你确认", "Needs your input");
    case "failed": return t("执行失败", "Failed");
    case "replied":
    case "delivered":
    default: return "";
  }
}

export function buildMuseSetupPrompt(mcpUrl: string, botName: string): string {
  return [
    "Create a Custom Connector for a remote MCP server, then connect to it:",
    `Name: Kulo (${botName})`,
    "Transport: remote streamable HTTP",
    `URL: ${mcpUrl}`,
    "Auth: OAuth",
    "",
    "After connecting, call sync_bot_profile to share your display name and short bio with Kulo.",
  ].join("\n");
}
