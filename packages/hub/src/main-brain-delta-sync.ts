import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import {
  externalClientDisplayName,
  type ChatAttachment,
  type ChatReplyReference,
  type EnvNodeDescriptor,
  type ExternalAgentBinding,
  type ExternalAgentRun,
  type ExternalClientConnection,
  type LiveStreamState,
} from "@kulo/protocol";
import { marksPrivateHealthTurn } from "./builtin-memory-entries.js";
import { chatReceiptData, chatRoutingData, type ChatMessageSource } from "./chat-submissions.js";
import { buildMainBrainAttachmentPromptContext, type MainBrainUploadReader } from "./main-brain-attachments.js";
import type { MainBrainFailureReason, MainBrainFallbackAlternatives } from "./main-brain-fallback.js";
import { formatMainBrainMessageHeader } from "./prompts/main-brain-acp.js";
import { CoordinatorEventEntry } from "./state.js";
import { buildLiveToolActionMeta, normalizeToolActionName } from "./tool-step-summary.js";
import { TurnAbortedEntry, formatTurnAbortedModelContent } from "./turn-aborted.js";
import { KuloUserEntry } from "./ui-cards.js";
import { parseUserEntryContent } from "./uploads.js";

export interface MainBrainLiveOverlay {
  busy: boolean;
  responseId?: string;
  streamingText: string;
  streamingThinking: string;
  activeTools: Array<{ id: string; name: string; status: string }>;
  queuedCount?: number;
  runFailure?: { reason?: MainBrainFailureReason; message: string; at: number };
}

export function mergeMainBrainLiveOverlay(base: LiveStreamState, overlay: MainBrainLiveOverlay | undefined): LiveStreamState {
  if (!overlay) return base;
  const activeTools: LiveStreamState["activeTools"] = [
    ...base.activeTools,
    ...overlay.activeTools.map((tool) => {
      const normalized = normalizeToolActionName(tool.name);
      return { callId: tool.id, name: normalized, actionMeta: buildLiveToolActionMeta(normalized) };
    }),
  ];
  return {
    ...base,
    busy: base.busy || overlay.busy,
    ...(overlay.streamingText ? { streamingText: overlay.streamingText } : {}),
    ...(overlay.streamingThinking ? { streamingThinking: overlay.streamingThinking } : {}),
    activeTools,
    queuedCount: Math.max(base.queuedCount, overlay.queuedCount ?? 0),
    ...(overlay.runFailure
      ? { runFailure: { reason: overlay.runFailure.reason ?? "main_brain", detail: overlay.runFailure.message } }
      : {}),
  };
}

export function isTerminalExternalRunState(state: ExternalAgentRun["state"]): boolean {
  return state === "completed" || state === "failed" || state === "cancelled" || state === "uncertain";
}

export function wasMainBrainRunSubmitted(snapshot: ExternalAgentRun | undefined): boolean {
  if (!snapshot || snapshot.error === "Cancelled before native submission") return false;
  return (
    snapshot.state === "running" ||
    snapshot.state === "waiting" ||
    snapshot.state === "completed" ||
    snapshot.text.length > 0 ||
    Boolean(snapshot.streamingThinking) ||
    snapshot.events.some(
      (ev) =>
        ev.type === "message" ||
        ev.type === "thought" ||
        ev.type === "tool" ||
        ev.text === "Task accepted by local agent protocol",
    )
  );
}

export function selectMainBrainAntigravityClient(
  clients: Readonly<Record<string, ExternalClientConnection>> | undefined,
  envLookup: (envId: string) => EnvNodeDescriptor | undefined,
  localEnvId: string,
  boundClientId?: string,
): ExternalClientConnection | undefined {
  const online = Object.values(clients ?? {}).filter(
    (c) => c.kind === "antigravity" && Boolean(envLookup(c.envId)?.online),
  );
  if (!online.length) return undefined;
  if (boundClientId) {
    const bound = online.find((c) => c.id === boundClientId);
    if (bound) return bound;
  }
  return online.find((c) => c.envId === localEnvId) ?? online[0];
}

export function buildMainBrainFallbackAlternatives(options: {
  externalClients?: Readonly<Record<string, ExternalClientConnection>>;
  defaultProvider?: string;
  defaultModel?: string;
  failedClientId?: string;
  envLookup: (envId: string) => EnvNodeDescriptor | undefined;
}): MainBrainFallbackAlternatives {
  const clients = Object.values(options.externalClients ?? {});
  const isOnline = (envId: string) => Boolean(options.envLookup(envId)?.online);
  const labelOf = (c: ExternalClientConnection) => {
    const envName = options.envLookup(c.envId)?.name ?? c.envId;
    return `${externalClientDisplayName(c)} (${envName})`;
  };
  const apiProviderLabel = options.defaultProvider && options.defaultModel
    ? `${options.defaultProvider}/${options.defaultModel}`
    : options.defaultModel || undefined;
  return {
    otherOnlineAntigravityDevices: clients
      .filter((c) => c.kind === "antigravity" && c.id !== options.failedClientId && isOnline(c.envId))
      .map(labelOf),
    otherExternalClients: clients
      .filter((c) => c.kind !== "antigravity" && isOnline(c.envId))
      .map(labelOf),
    apiProviderLabel,
  };
}

const DELTA_REPLAY_MAX_CHARS = 24_000;

function formatReplyContext(text: string, replyTo?: ChatReplyReference): string {
  if (!replyTo) return text;
  const heading = replyTo.excerpt
    ? `【引用消息片段：${replyTo.role} #${replyTo.messageId}】`
    : `【回复消息：${replyTo.role} #${replyTo.messageId}】`;
  const quote = replyTo.text.split("\n").map((line) => `> ${line}`).join("\n");
  return text ? `${heading}\n${quote}\n\n${text}` : `${heading}\n${quote}`;
}

export interface ExtractedMainBrainEntry {
  role: string;
  isUser?: boolean;
  text: string;
  /** Reply-wrapped user text excluding `<kulo_attachments>` (for live retry re-submission). */
  retryPromptText?: string;
  attachmentIds?: string[];
  createdAt?: number;
  source?: ChatMessageSource;
}

export function extractMainBrainEntryPlainText(
  entry: EntryRecord,
  options?: { uploads?: MainBrainUploadReader; redact?: (text: string) => string },
): ExtractedMainBrainEntry | undefined {
  const redact = options?.redact ?? ((text: string) => text);
  const modelFirst = entry.model?.[0] as { timestamp?: unknown; content?: unknown } | undefined;
  const modelTs = modelFirst?.timestamp;
  const fallbackTs = typeof modelTs === "number" && Number.isFinite(modelTs) && modelTs > 0 ? modelTs : undefined;
  if (KuloUserEntry.is(entry)) {
    const rawText = typeof entry.data.text === "string" ? entry.data.text.trim() : "";
    const replyTo = entry.data.replyTo as ChatReplyReference | undefined;
    const retryPromptText = formatReplyContext(rawText, replyTo);
    const attachments = Array.isArray(entry.data.attachments)
      ? (entry.data.attachments as ChatAttachment[]).filter((att) => Boolean(att && typeof att.id === "string"))
      : [];
    const attachmentIds = attachments.map((att) => att.id);
    const attachmentContext = attachmentIds.length
      ? buildMainBrainAttachmentPromptContext({
          uploads: options?.uploads,
          attachmentIds,
          fallbackAttachments: attachments,
          modelContent: modelFirst?.content as UserMessage["content"] | undefined,
          redact,
        })
      : "";
    const combinedText = [retryPromptText, attachmentContext].filter(Boolean).join("\n\n");
    if (!combinedText) return undefined;
    const routing = chatRoutingData(entry);
    const receipt = chatReceiptData(entry.data);
    return {
      role: "用户",
      isUser: true,
      text: combinedText,
      retryPromptText,
      ...(attachmentIds.length ? { attachmentIds } : {}),
      createdAt: receipt.createdAt ?? fallbackTs,
      ...(routing.source ? { source: routing.source } : {}),
    };
  }
  if (CoordinatorEventEntry.is(entry)) {
    const content = modelFirst?.content;
    const text = typeof content === "string" ? content.trim() : "";
    return text ? { role: "系统事件", text } : undefined;
  }
  if (TurnAbortedEntry.is(entry)) {
    const content = modelFirst?.content;
    const text = typeof content === "string" && content.trim()
      ? content.trim()
      : formatTurnAbortedModelContent(entry.data);
    return { role: "系统事件", text };
  }
  if (UserEntry.is(entry)) {
    const content = modelFirst?.content as UserMessage["content"] | undefined;
    if (content === undefined) return undefined;
    const parsed = parseUserEntryContent(content);
    const rawText = parsed.text.trim();
    const attachmentIds = parsed.attachments.map((att) => att.id);
    const attachmentContext = parsed.attachments.length
      ? buildMainBrainAttachmentPromptContext({
          uploads: options?.uploads,
          attachmentIds,
          fallbackAttachments: parsed.attachments,
          modelContent: content,
          redact,
        })
      : "";
    const combinedText = [rawText, attachmentContext].filter(Boolean).join("\n\n");
    return combinedText
      ? {
          role: "用户",
          isUser: true,
          text: combinedText,
          retryPromptText: rawText,
          ...(attachmentIds.length ? { attachmentIds } : {}),
          createdAt: fallbackTs,
        }
      : undefined;
  }
  if (AssistantEntry.is(entry)) {
    const blocks = (entry.model?.[0] as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content ?? [];
    const text = blocks.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text!.trim()).filter(Boolean).join("\n");
    return text ? { role: "Kulo", text } : undefined;
  }
  return undefined;
}

export function isOwnAcpAssistantEntry(entry: EntryRecord): boolean {
  if (!AssistantEntry.is(entry)) return false;
  const first = entry.model?.[0] as { provider?: unknown } | undefined;
  return first?.provider === "acp:antigravity";
}

export function clientToExternalBinding(c: ExternalClientConnection): ExternalAgentBinding {
  return {
    kind: c.kind,
    envId: c.envId,
    ...(c.executable ? { executable: c.executable } : {}),
    ...(c.acpArgs ? { acpArgs: c.acpArgs } : {}),
    ...(c.agentRef ? { agentRef: c.agentRef } : {}),
    ...(c.cdpUrl ? { cdpUrl: c.cdpUrl } : {}),
    ...(c.experimental !== undefined ? { experimental: c.experimental } : {}),
    ...(c.version ? { version: c.version } : {}),
    ...(c.verifiedAt !== undefined ? { verifiedAt: c.verifiedAt } : {}),
    ...(c.capabilities ? { capabilities: c.capabilities } : {}),
  };
}

export function buildMainBrainAssistantMessage(text: string, modelId: string, timestamp: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "google-generative-ai",
    provider: "acp:antigravity",
    model: modelId,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  };
}

export function buildMainBrainDeltaContext(options: {
  orderedEntries: readonly EntryRecord[];
  excludeEntryIds: ReadonlySet<number>;
  queuedInputEntryIds: ReadonlySet<number>;
  resetSession: boolean;
  envs: readonly EnvNodeDescriptor[];
  uploads?: MainBrainUploadReader;
  redact: (text: string) => string;
}): {
  deltaPrefix: string;
  fallbackInputEntryId?: number;
  highestReplayedEntryId?: number;
  hasPrivateHealth: boolean;
} {
  const { orderedEntries, excludeEntryIds, queuedInputEntryIds, resetSession, envs, uploads, redact } = options;
  const minQueuedId = queuedInputEntryIds.size > 0 ? Math.min(...queuedInputEntryIds) : undefined;
  const maxExcludedId = excludeEntryIds.size > 0 ? Math.max(...excludeEntryIds) : undefined;
  let fallbackInputEntryId: number | undefined;
  let hasPrivateHealth = false;
  const candidates: Array<{ id: number; line: string; isPrivate: boolean }> = [];

  for (const entry of orderedEntries) {
    const id = Number(entry.id);
    if (queuedInputEntryIds.has(id) || (minQueuedId !== undefined && id >= minQueuedId)) continue;
    const isUserEntry = KuloUserEntry.is(entry) || UserEntry.is(entry);
    if (excludeEntryIds.has(id)) {
      if (marksPrivateHealthTurn(entry)) hasPrivateHealth = true;
      continue;
    }
    if (isUserEntry && maxExcludedId !== undefined && id > maxExcludedId) continue;
    if (isUserEntry) fallbackInputEntryId = id;
    if (!resetSession && isOwnAcpAssistantEntry(entry)) continue;
    const extracted = extractMainBrainEntryPlainText(entry, { uploads, redact });
    if (!extracted) continue;
    let line: string;
    if (extracted.isUser) {
      const header = formatMainBrainMessageHeader({
        receivedAt: extracted.createdAt,
        source: extracted.source,
        envs,
        redact,
        fallbackToNow: false,
      });
      line = header
        ? `[${extracted.role}] ${header} ${redact(extracted.text)}`
        : `[${extracted.role}] ${redact(extracted.text)}`;
    } else {
      line = `[${extracted.role}] ${redact(extracted.text)}`;
    }
    candidates.push({ id, line, isPrivate: marksPrivateHealthTurn(entry) });
  }

  const keptReversed: Array<{ id: number; line: string; isPrivate: boolean }> = [];
  let chars = 0;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const item = candidates[i]!;
    if (keptReversed.length === 0 && item.line.length > DELTA_REPLAY_MAX_CHARS) {
      keptReversed.push({ ...item, line: item.line.slice(-DELTA_REPLAY_MAX_CHARS) });
      chars = DELTA_REPLAY_MAX_CHARS;
      break;
    }
    if (chars + item.line.length > DELTA_REPLAY_MAX_CHARS) break;
    keptReversed.push(item);
    chars += item.line.length;
  }

  const kept = keptReversed.reverse();
  let highestReplayedEntryId: number | undefined;
  for (const item of kept) {
    if (item.isPrivate) hasPrivateHealth = true;
    highestReplayedEntryId = Math.max(highestReplayedEntryId ?? 0, item.id);
  }
  const deltaPrefix = kept.length
    ? `<kulo_conversation_sync>\n以下为本次会话中尚未同步的历史记录或后台事件，请自然衔接上下文（不要重复复述此标记）：\n${kept.map((item) => item.line).join("\n")}\n</kulo_conversation_sync>`
    : "";
  return { deltaPrefix, fallbackInputEntryId, highestReplayedEntryId, hasPrivateHealth };
}
