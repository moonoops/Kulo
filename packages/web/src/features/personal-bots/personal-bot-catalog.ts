import * as P from "@kulo/protocol";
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
    kind: "muse",
    name: "Meta Muse",
    vendor: "Meta",
    zhSummary: "连接 Meta Muse，MCP 接收消息，官方 Muse Link SDK 实时发送",
    enSummary: "Connect Meta Muse: receive via MCP, send live via official Muse Link SDK",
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
    kind: "grok-bot",
    name: "Grok Bot",
    vendor: "xAI",
    zhSummary: "连接 Grok Bot 个人智能体，通过官方 Webhook 与 MCP 实时双向收发",
    enSummary: "Connect Grok Bot for live two-way messaging via official Webhook & MCP",
    platformUrl: "https://grok.com",
    zhPrimaryCta: "复制连接地址并打开 Grok",
    enPrimaryCta: "Copy link & open Grok",
    zhSteps: [
      "在 Grok Bot 的 MCP 连接设置中粘贴地址并完成授权",
      "为 Bot 创建 Webhook 触发器 Routine，把生成的地址和密钥填回下方开启实时推送",
    ],
    enSteps: [
      "Paste the link in Grok Bot MCP settings and approve access",
      "Create a Webhook trigger Routine and paste its URL & secret below for live push",
    ],
  },
  {
    kind: "gemini-agent",
    name: "Gemini Agent",
    vendor: "Google",
    zhSummary: "连接 Gemini App / Spark，在 Kulo 接收定时汇报与推送消息（仅接收）",
    enSummary: "Connect Gemini App / Spark to receive updates and briefings in Kulo (receive-only)",
    platformUrl: "https://gemini.google.com/apps",
    zhPrimaryCta: "复制连接地址并打开 Gemini",
    enPrimaryCta: "Copy link & open Gemini",
    zhSteps: [
      "在 Gemini 设置 → Connected Apps 中添加自定义应用并粘贴地址",
      "在授权页点击「允许连接」，对方推送的消息会自动同步到 Kulo",
    ],
    enSteps: [
      "In Gemini Settings → Connected Apps, add a custom app with this link",
      "Click Allow on the consent page — updates pushed by Gemini will sync to Kulo",
    ],
  },
];

export function personalBotCatalogItem(kind: P.PersonalExternalAgentKind): PersonalBotCatalogItem {
  return PERSONAL_BOT_CATALOG.find((item) => item.kind === kind) ?? PERSONAL_BOT_CATALOG[0]!;
}

const DEFAULT_SERVER_BIOS = new Set([
  "OpenAI 常驻个人助理，支持通过 MCP 同步定时汇报与异步任务。",
  "xAI 个人智能体，支持云端 MCP 桥接或本机桌面端直连协作。",
  "xAI 个人智能体，支持通过官方 Webhook 触发器与 MCP 实现实时双向收发。",
  "Meta 个人云端助理，支持通过远程 MCP 同步进展与异步任务。",
  "Meta 个人云端助理，通过 MCP 接收消息，支持通过官方 Muse Link SDK 实时发送消息。",
  "Google Gemini / Spark 个人助理，支持定时任务汇报与跨应用异步协作。",
  "Google Gemini / Spark 个人助理，当前仅支持在 Kulo 接收汇报与推送消息。",
]);

export const MUSE_SDK_ACCEPT = P.MUSE_SDK_IMAGE_MIME_TYPES.join(",");
const MUSE_SDK_MIME_SET = new Set<string>(P.MUSE_SDK_IMAGE_MIME_TYPES);

export function validateMuseSdkFile(file: Pick<File, "name" | "type" | "size">): string | undefined {
  const mime = (file.type || "").split(";")[0]!.trim().toLowerCase();
  const extOk = /\.(jpe?g|png|gif|webp)$/i.test(file.name);
  if (!MUSE_SDK_MIME_SET.has(mime) && !(mime === "" && extOk)) {
    return t(
      "Meta Muse（Muse Link SDK）仅支持发送 JPEG / PNG / GIF / WebP 图片。",
      "Meta Muse (Muse Link SDK) only supports JPEG, PNG, GIF, or WebP images.",
    );
  }
  if (!file.size) {
    return t("图片内容为空。", "Image file is empty.");
  }
  if (file.size > P.MUSE_SDK_MAX_IMAGE_BYTES) {
    return t(
      "Meta Muse（Muse Link SDK）单张图片上限为 2 MiB，请压缩后重试。",
      "Meta Muse (Muse Link SDK) supports images up to 2 MiB each.",
    );
  }
  return undefined;
}

export function isPersonalBotReceiveOnly(
  bot: Pick<P.PersonalBridgeAccountView, "deliveryMode"> & { agentKind?: P.PersonalExternalAgentKind },
): boolean {
  return bot.deliveryMode === "receive_only" || P.isPersonalBotReceiveOnlyKind(bot.agentKind);
}

export function personalBotDisplayName(bot: Pick<P.PersonalBridgeAccountView, "displayName" | "label" | "agentKind">): string {
  return bot.displayName?.trim() || bot.label?.trim() || personalBotCatalogItem(bot.agentKind).name;
}

export function personalBotSubtitle(bot: Pick<P.PersonalBridgeAccountView, "agentKind" | "bio">): string {
  const cat = personalBotCatalogItem(bot.agentKind);
  const customBio = bot.bio?.trim();
  if (customBio && !DEFAULT_SERVER_BIOS.has(customBio)) return `${cat.name} · ${customBio}`;
  return `${cat.name} · ${cat.vendor}`;
}

export function personalBotStatusText(bot: Pick<P.PersonalBridgeAccountView, "enabled" | "connected" | "lastSeenAt">): {
  label: string;
  tone: "connected" | "pending" | "disabled";
} {
  if (!bot.enabled) return { label: t("已停用", "Paused"), tone: "disabled" };
  if (bot.connected || bot.lastSeenAt) return { label: t("已连接", "Connected"), tone: "connected" };
  return { label: t("待授权", "Waiting to link"), tone: "pending" };
}

export function isPersonalBotLivePush(
  bot: Pick<P.PersonalBridgeAccountView, "deliveryMode" | "hasEventSubscription" | "hasWebhook" | "hasMuseSdk"> & {
    agentKind?: P.PersonalExternalAgentKind;
  },
): boolean {
  if (isPersonalBotReceiveOnly(bot)) return false;
  const mode = bot.deliveryMode
    ?? (bot.hasEventSubscription ? "push_events" : bot.hasMuseSdk ? "push_sdk" : bot.hasWebhook ? "push_webhook" : "poll");
  return mode === "push_events" || mode === "push_webhook" || mode === "push_sdk";
}

export function personalBotPendingHint(
  bot: Pick<P.PersonalBridgeAccountView, "connected" | "lastSeenAt" | "deliveryMode" | "hasEventSubscription" | "hasWebhook" | "hasMuseSdk"> & {
    agentKind?: P.PersonalExternalAgentKind;
  },
  botName: string,
  optimistic?: boolean,
): string {
  if (optimistic) return t("正在发送…", "Sending…");
  if (!bot.connected && !bot.lastSeenAt) {
    return t(`${botName} 尚未完成连接，连接后自动同步`, `${botName} is not linked yet — will sync once linked`);
  }
  if (isPersonalBotLivePush(bot)) {
    return t(`正在同步给 ${botName}…`, `Syncing to ${botName}…`);
  }
  return t(`已送达 Kulo，等待 ${botName} 下次拉取`, `Sent to Kulo · waiting for ${botName} to pull`);
}

export function personalBotWorkingLabel(status: "claimed" | "working"): string {
  return status === "claimed" ? t("已认领", "Claimed") : t("处理中", "Working");
}

export function personalBotMessageStatusLabel(status: P.PersonalBotMessageStatus): string {
  switch (status) {
    case "queued": return t("等待同步", "Waiting to sync");
    case "claimed": return t("已认领", "Claimed");
    case "working": return t("处理中", "Working");
    case "attention": return t("需要确认", "Needs input");
    case "failed": return t("送达失败", "Failed");
    case "replied":
    case "delivered":
    default: return "";
  }
}

export function personalBotDeliveryModeLabel(
  bot: Pick<P.PersonalBridgeAccountView, "connected" | "lastSeenAt" | "deliveryMode" | "hasEventSubscription" | "hasWebhook" | "hasMuseSdk"> & {
    agentKind?: P.PersonalExternalAgentKind;
  },
): string {
  if (!bot.connected && !bot.lastSeenAt) return "";
  if (isPersonalBotReceiveOnly(bot)) return t("仅接收", "Receive only");
  const mode = bot.deliveryMode
    ?? (bot.hasEventSubscription ? "push_events" : bot.hasMuseSdk ? "push_sdk" : bot.hasWebhook ? "push_webhook" : "poll");
  if (mode === "push_sdk") return t("SDK 实时推送", "SDK live push");
  if (mode === "push_events" || mode === "push_webhook") return t("实时推送", "Live push");
  return t("定时拉取", "Scheduled pull");
}

export function buildPersonalBotWakeupPrompt(kind: P.PersonalExternalAgentKind, botName: string): string | undefined {
  if (P.isPersonalBotReceiveOnlyKind(kind) || kind === "muse") return undefined;
  if (kind === "dots") {
    return [
      `订阅 Kulo（${botName}）连接器的 message.received 事件，收到来自 Kulo 的新消息时自动处理，并通过 post_message 回复结果（带 reply_to_task_id）。`,
      "如果当前工作区未启用 MCP Events 触发器，请创建一个每 5 分钟运行的定时任务：调用 Kulo 的 poll_messages(mark_delivered=true) 检查新消息，有消息时处理并用 post_message 回复。",
    ].join("\n");
  }
  return `为 Kulo（${botName}）连接器创建一个 Webhook 触发器 Routine：当收到 Kulo 推送的 message.received Webhook 时，读取载荷中的 text 与 task_id，立即处理并通过 Kulo MCP 的 post_message（带 reply_to_task_id=task_id）回复；首次连接可调用 sync_bot_profile。创建后请将生成的 POST URL 与密钥粘贴回 Kulo。`;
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
