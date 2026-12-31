import { randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import { compact } from "../core/validation.js";

export interface PersonalBotPresetDefaults {
  kind: P.PersonalExternalAgentKind;
  defaultName: string;
  defaultBio: string;
  platformSettingsUrl: string;
  buildSetupPrompt?: (mcpUrl: string, botName: string) => string;
}

export const PERSONAL_BOT_DEFAULTS: Readonly<Record<P.PersonalExternalAgentKind, PersonalBotPresetDefaults>> = {
  dots: {
    kind: "dots",
    defaultName: "GPT Dots",
    defaultBio: "OpenAI 常驻个人助理，支持通过 MCP 同步定时汇报与异步任务。",
    platformSettingsUrl: "https://chatgpt.com/#settings/Connectors",
  },
  "grok-bot": {
    kind: "grok-bot",
    defaultName: "Grok Bot",
    defaultBio: "xAI 个人智能体，支持通过官方 Webhook 触发器与 MCP 实现实时双向收发。",
    platformSettingsUrl: "https://grok.com",
  },
  muse: {
    kind: "muse",
    defaultName: "Meta Muse",
    defaultBio: "Meta 个人云端助理，通过 MCP 接收消息，支持通过官方 Muse Link SDK 实时发送消息。",
    platformSettingsUrl: "https://muse.ai",
    buildSetupPrompt: (mcpUrl, botName) => [
      "Create a Custom Connector for a remote MCP server, then connect to it:",
      `Name: Kulo (${botName})`,
      "Transport: remote streamable HTTP",
      `URL: ${mcpUrl}`,
      "Auth: OAuth",
      "",
      "After connecting, call sync_bot_profile to share your display name and short bio with Kulo.",
    ].join("\n"),
  },
  "gemini-agent": {
    kind: "gemini-agent",
    defaultName: "Gemini Agent",
    defaultBio: "Google Gemini / Spark 个人助理，当前仅支持在 Kulo 接收汇报与推送消息。",
    platformSettingsUrl: "https://gemini.google.com/apps",
  },
};

export const PERSONAL_BOT_CHAT_MCP_TOOLS = [
  {
    name: "sync_bot_profile",
    description: "Report this Personal Bot's display name, short bio, optional avatar URL, and capabilities so Kulo displays your real identity.",
    inputSchema: {
      type: "object",
      properties: {
        display_name: { type: "string" },
        bio: { type: "string" },
        avatar_url: { type: "string" },
        capabilities: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
  },
  {
    name: "post_message",
    description: "Push a proactive notification, scheduled briefing, report, or direct reply into this bot's Kulo conversation.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        title: { type: "string" },
        reply_to_task_id: { type: "string" },
        artifacts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              mimeType: { type: "string" },
              url: { type: "string" },
              text: { type: "string" },
            },
            required: ["name"],
          },
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "poll_messages",
    description: "List unread or pending messages sent by the user to this Personal Bot from Kulo. Set mark_delivered=true to mark returned messages as delivered so they are not fetched twice.",
    inputSchema: {
      type: "object",
      properties: {
        include_acknowledged: { type: "boolean" },
        mark_delivered: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ack_messages",
    description: "Acknowledge specific user message IDs from Kulo as delivered/received so subsequent polls will not return them again.",
    inputSchema: {
      type: "object",
      properties: {
        message_ids: { type: "array", items: { type: "string" } },
      },
      required: ["message_ids"],
      additionalProperties: false,
    },
  },
  {
    name: "wait_for_message",
    description: "Long-poll Kulo for up to 25 seconds until the user sends a new message to this Personal Bot, returning immediately when one arrives.",
    inputSchema: {
      type: "object",
      properties: {
        timeout_seconds: { type: "number" },
        include_acknowledged: { type: "boolean" },
        mark_delivered: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
] as const;

export function allocatePersonalBotAccountId(
  kind: P.PersonalExternalAgentKind,
  existingIds: ReadonlySet<string>,
): string {
  if (!existingIds.has(kind)) return kind;
  for (let i = 2; i < 64; i += 1) {
    const candidate = `${kind}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${kind}-${randomUUID().slice(0, 6)}`;
}

export function resolveBridgeEndpointBase(ingress: P.RemoteBridgeIngressStatus | undefined): string | undefined {
  if (!ingress) return undefined;
  if (ingress.publicMcpUrl) return ingress.publicMcpUrl.replace(/\/mcp\/?$/, "");
  const clean = ingress.publicBaseUrl?.replace(/\/+$/, "");
  if (!clean) return undefined;
  return ingress.mode === "official_relay" || clean.endsWith(P.PERSONAL_BRIDGE_BASE_PATH)
    ? clean
    : `${clean}${P.PERSONAL_BRIDGE_BASE_PATH}`;
}

export function buildPersonalBotWakeupPrompt(kind: P.PersonalExternalAgentKind, botName: string): string | undefined {
  if (P.isPersonalBotReceiveOnlyKind(kind) || kind === "muse") return undefined;
  if (kind === "dots") {
    return [
      `订阅 Kulo（${botName}）连接器的 message.received 事件，收到来自 Kulo 的新消息时自动处理，并通过 post_message 回复结果（带 reply_to_task_id）。`,
      "如果当前工作区未启用 MCP Events 触发器，请创建一个每 5 分钟运行的定时任务：调用 Kulo 的 poll_messages(mark_delivered=true) 检查新消息，有消息时处理并用 post_message 回复。",
    ].join("\n");
  }
  return `为 Kulo（${botName}）连接器创建一个 Webhook 触发器 Routine：当收到 Kulo 推送的 message.received Webhook 时，读取载荷中的 text 与 task_id，立即处理并通过 Kulo MCP 的 post_message（带 reply_to_task_id=task_id）回复；首次连接可调用 sync_bot_profile。创建后请将生成的 Webhook URL 与签名密钥（whsec_...）粘贴回 Kulo。`;
}

export function buildPersonalBotConnectGuide(input: {
  accountId: string;
  agentKind: P.PersonalExternalAgentKind;
  displayName: string;
  publicBaseUrl?: string;
  bearerToken?: string;
  transport: P.PersonalBridgeTransport;
  localDetected?: boolean;
}): P.PersonalBotConnectGuide {
  const defaults = PERSONAL_BOT_DEFAULTS[input.agentKind];
  const cleanBase = input.publicBaseUrl?.replace(/\/+$/, "");
  const mcpUrl = cleanBase ? `${cleanBase}/a/${encodeURIComponent(input.accountId)}/mcp` : undefined;
  const setupPrompt = mcpUrl && defaults.buildSetupPrompt
    ? defaults.buildSetupPrompt(mcpUrl, input.displayName)
    : undefined;
  const wakeupPrompt = mcpUrl ? buildPersonalBotWakeupPrompt(input.agentKind, input.displayName) : undefined;
  return compact({
    accountId: input.accountId,
    agentKind: input.agentKind,
    mcpUrl,
    oauthReady: Boolean(mcpUrl),
    bearerToken: input.bearerToken,
    setupPrompt,
    wakeupPrompt,
    platformSettingsUrl: defaults.platformSettingsUrl,
    transport: input.transport,
    localDetected: input.localDetected,
  });
}
