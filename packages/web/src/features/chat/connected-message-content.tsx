import { Component, Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from "react";
import { Button, Input } from "@heroui/react";
import {
  getMessageParts, messagePartFallback, type ChatAttachment, type ChatDisplayItem,
  type ChatReplyReference, type DeviceInterconnectionView, type MessagePart, type UiCardSnapshot, type UiValues,
} from "@kulo/protocol";
import { WatchMessageSourceBadge } from "../../components/device-identity";
import { apiRequest, kuloRest } from "../../kulo-api";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { KuloMarkdown } from "../../kulo-markdown";
import { useAbortableResource } from "../../lib/async-hooks";
import { McpAppFrame } from "../genui/mcp-app-frame";
import { deviceApi } from "../settings/device-api";
import { AssetImageGallery, FileMessage, type PreviewableImage } from "./asset-preview";
import { BubbleTime } from "./bubble-meta";
import { splitBubbleMarkdownSegments } from "./chat-bubble-layout";
import { CodeBlock } from "./code-block";
import { filePreviewKind } from "./file-actions";
import { inlineMarkdown, isStandaloneMarkdown, markdownMode } from "./markdown-document";
import { MemberEffortMenu } from "./effort-menu";
import { MediaMessage } from "./media-message";
import { formatMessageTime, MessageActions, MessageReply, type WrapBubble } from "./message-actions";
import { MessageSources } from "./message-sources";
import { deviceInvitationCopies, type IssuedInvitation } from "./use-chat-submission";
import { ContentPresence } from "./message-motion";
import { VoiceMessage } from "./voice-message";
import "./chat-bubbles.css";
import "./chat-content.css";

const LazyGeneratedCard = lazy(() => import("../genui/generated-card").then((m) => ({ default: m.GeneratedCard })));
type AssetPart = Extract<MessagePart, { assetId: string }>;
type UiPart = Extract<MessagePart, { type: "ui" }>;
export interface ContentGroup { id: string; parts: MessagePart[] }
interface ContentRow { group: ContentGroup; present: boolean; animateEntry: boolean }

export function groupMessageParts(parts: MessagePart[]): ContentGroup[] {
  const groups: ContentGroup[] = [];
  for (const part of parts) {
    const prev = groups.at(-1);
    if (part.type === "image" && prev?.parts[0]?.type === "image") prev.parts.push(part);
    else groups.push({ id: part.partId, parts: [part] });
  }
  return groups;
}

function reconcileRows(previous: ContentRow[], groups: ContentGroup[]): ContentRow[] {
  const next = new Map(groups.map((g) => [g.id, g]));
  const rows = previous.map((r) => ({ ...r, group: next.get(r.group.id) ?? r.group, present: next.has(r.group.id) }));
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!;
    if (rows.some((r) => r.group.id === group.id)) continue;
    const following = groups.slice(i + 1).find((c) => rows.some((r) => r.group.id === c.id));
    rows.splice(following ? rows.findIndex((r) => r.group.id === following.id) : rows.length, 0, { group, present: true, animateEntry: true });
  }
  return rows;
}

class ContentBoundary extends Component<{ children: ReactNode; fallback: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Chat content failed to render", error, info.componentStack);
  }
  render() {
    return !this.state.failed ? this.props.children : (
      <div className="kulo-chat-content-error">
        <p className="kulo-chat-meta">{tr("内容暂时无法显示", "Content temporarily unavailable")}</p>
        <pre className="kulo-chat-fallback-text">{this.props.fallback}</pre>
        <Button size="sm" variant="secondary" onPress={() => this.setState({ failed: false })}>{tr("重试", "Retry")}</Button>
      </div>
    );
  }
}

const assetRequests = new Map<string, Promise<ChatAttachment>>();
function loadAsset(id: string): Promise<ChatAttachment> {
  const cached = assetRequests.get(id);
  if (cached) return cached;
  const req = kuloRest.getAsset(id).then(({ attachment }) => attachment);
  assetRequests.set(id, req);
  if (assetRequests.size > 128) assetRequests.delete(assetRequests.keys().next().value!);
  req.catch(() => assetRequests.delete(id));
  return req;
}

function ResolvedAssets({ parts, conversationKey, onPreviewImage, role }: {
  parts: AssetPart[]; conversationKey?: string; onPreviewImage?: (image: PreviewableImage) => void; role: ChatDisplayItem["role"];
}) {
  const [resolved, setResolved] = useState(() => new Map<string, ChatAttachment>());
  const [failures, setFailures] = useState(() => new Set<string>());
  const [attempt, setAttempt] = useState(0);
  const missingKey = parts.filter((p) => !p.asset).map((p) => p.assetId).join("\u0000");

  useEffect(() => {
    let alive = true;
    setFailures(new Set());
    for (const id of missingKey ? missingKey.split("\u0000") : []) {
      void loadAsset(id).then(
        (asset) => void (alive && setResolved((prev) => new Map(prev).set(id, asset))),
        () => void (alive && setFailures((prev) => new Set(prev).add(id))),
      );
    }
    return () => void (alive = false);
  }, [missingKey, attempt]);

  const assets = parts.map((p) => p.asset ?? resolved.get(p.assetId)).filter((a): a is ChatAttachment => Boolean(a));
  const unavailable = parts.filter((p) => !p.asset && !resolved.has(p.assetId));
  const fallbackByAsset = new Map(parts.filter((p) => p.fallbackText).map((p) => [p.assetId, p.fallbackText!]));
  return (
    <>
      {parts[0]?.type === "image" ? <AssetImageGallery compact={role === "user"} assets={assets} onPreviewImage={onPreviewImage} /> : assets.map((asset) => (
        asset.kind === "audio" && asset.presentation === "voice"
          ? <VoiceMessage key={asset.id} asset={asset} conversationKey={conversationKey} />
          : <MediaMessage key={asset.id} asset={asset} conversationKey={conversationKey} onPreviewImage={onPreviewImage} defaultExpanded={role !== "user"} compact={role === "user"} fallbackText={fallbackByAsset.get(asset.id)} />
      ))}
      {unavailable.map((part) => (
        <div key={part.partId} className="kulo-chat-unavailable-part" role="status">
          <span>{failures.has(part.assetId) ? tr("附件不可用", "Attachment unavailable") : tr("正在加载附件", "Loading attachment")}</span>
          {failures.has(part.assetId) && <Button size="sm" variant="secondary" onPress={() => setAttempt((v) => v + 1)}>{tr("重试", "Retry")}</Button>}
        </div>
      ))}
      {parts.some((p) => p.caption) && <p className="kulo-chat-media-caption">{parts.map((p) => p.caption).filter(Boolean).join("\n")}</p>}
    </>
  );
}

export function stableUserParts(item: Pick<ChatDisplayItem, "role" | "requestId">, parts: MessagePart[]): MessagePart[] {
  if (item.role !== "user" || !item.requestId) return parts;
  return parts.map((part) => {
    const m = /^-?\d+:(text|asset:.+)$/.exec(part.partId);
    return m ? { ...part, partId: `request:${item.requestId}:${m[1]}` } : part;
  });
}

// The Hub records actual addressees. A name in an old quote, URL or code block
// must never acquire an action from today's roster.
function MentionedText({ text, mentions, readOnly }: { text: string; mentions: NonNullable<ChatDisplayItem["workspaceMentions"]>; readOnly?: boolean }) {
  const nodes: ReactNode[] = [];
  let offset = 0;
  for (const { id, start, end, name } of mentions) {
    if (!id || id === "*" || !name || !Number.isInteger(start) || !Number.isInteger(end) ||
        start < offset || end <= start + 1 || end > text.length) continue;
    const token = text.slice(start, end);
    const label = token.normalize("NFKC").toLowerCase();
    if (label !== "@" + name.normalize("NFKC").toLowerCase() && !(id === "kulo" && label === "@kulo")) continue;
    const labelNode = <span key={start} className="kulo-chat-mention-label">{token}</span>;
    nodes.push(text.slice(offset, start), readOnly ? labelNode :
      <MemberEffortMenu key={start} agentId={id} inlineText className="kulo-chat-member-mention">{labelNode}</MemberEffortMenu>);
    offset = end;
  }
  nodes.push(text.slice(offset));
  return nodes;
}

export function MessageContent({ item, readOnly, workspaceGroup, onPreviewImage, renderUiPart, renderMcpAppPart, renderDeviceInvitation, conversationKey, animateEntry = false, onNavigateReply, bubbleMode = false, wrapBubble, bubbleSender, bubbleTime, deliveryFailure }: {
  bubbleSender?: ReactNode; bubbleTime?: ReactNode; deliveryFailure?: ReactNode; wrapBubble?: WrapBubble;
  item: ChatDisplayItem & { mergedMessageIds?: readonly number[] }; readOnly?: boolean; workspaceGroup?: boolean; onPreviewImage?: (image: PreviewableImage) => void;
  renderUiPart?: (part: Extract<MessagePart, { type: "ui" }>) => ReactNode;
  renderMcpAppPart?: (part: Extract<MessagePart, { type: "mcp-app" }>) => ReactNode;
  renderDeviceInvitation?: (part: Extract<MessagePart, { type: "device-invitation" }>) => ReactNode;
  conversationKey?: string; animateEntry?: boolean; onNavigateReply?: (messageId: number) => void; bubbleMode?: boolean;
}) {
  useI18n();
  const groups = useMemo(() => {
    const grouped = groupMessageParts(stableUserParts(item, getMessageParts(item)));
    if (!bubbleMode || item.role !== "assistant") return grouped;
    return grouped.filter(({ parts: [part] }) => part?.type !== "markdown" || part.text.trim());
  }, [bubbleMode, item.id, item.role, item.requestId, item.text, item.parts, item.attachments]);
  const scope = `${conversationKey ?? ""}:${item.role === "user" && item.requestId ? `request:${item.requestId}` : item.id}`;
  const toRows = (enter: boolean): ContentRow[] => groups.map((group) => ({ group, present: true, animateEntry: enter }));
  const [snap, setSnap] = useState(() => ({ scope, rows: toRows(animateEntry) }));
  useLayoutEffect(() => setSnap((prev) => ({ scope, rows: prev.scope === scope ? reconcileRows(prev.rows, groups) : toRows(false) })), [groups, scope]);
  const [highlightedSourceUrl, setHighlightedSourceUrl] = useState<string | undefined>();
  const sources = item.role === "assistant" && item.sources?.length ? item.sources : undefined;
  const rows = snap.scope === scope ? snap.rows : toRows(false);
  const inlineTime = !sources && item.sourceDeviceKind !== "watchos" && bubbleTime;

  const hasMarkdownFile = groups.some(g => g.parts.some(p => p.type === "file" && (!p.asset || filePreviewKind(p.asset) === "markdown")));
  const markdownOptions = { sources, highlightedSourceUrl, onHighlightSource: sources ? setHighlightedSourceUrl : undefined, onPreviewImage };
  const renderPart = (group: ContentGroup) => {
    const part = group.parts[0]!;
    if (part.type === "markdown") {
      if (item.role === "user") return (
        <div className="mc-user-message kulo-chat-user-text">
          {workspaceGroup && item.workspaceMentions?.length && part.text === item.text
            ? <MentionedText text={part.text} mentions={item.workspaceMentions} readOnly={readOnly} /> : part.text}{group === groups.at(-1) && inlineTime}
        </div>
      );
      return <KuloMarkdown text={part.text} documentBlocks={item.role === "assistant"} {...markdownOptions} />;
    }
    if (part.type === "code") {
      const mode = item.role === "assistant" && markdownMode(part.language, part.fileName);
      return mode ? <FileMessage asset={inlineMarkdown(part.code, mode, part.fileName)} markdownOptions={markdownOptions} />
        : <CodeBlock code={part.code} language={part.language} fileName={part.fileName} />;
    }
    if (part.type === "ui") return renderUiPart ? renderUiPart(part) : <KuloMarkdown text={part.fallbackText} sources={sources} onPreviewImage={onPreviewImage} />;
    if (part.type === "mcp-app") return renderMcpAppPart ? renderMcpAppPart(part) : <KuloMarkdown text={part.fallbackText} sources={sources} onPreviewImage={onPreviewImage} />;
    if (part.type === "device-invitation") return item.role === "assistant" && renderDeviceInvitation ? renderDeviceInvitation(part) : <span>{messagePartFallback(part)}</span>;
    return <ResolvedAssets parts={group.parts as AssetPart[]} conversationKey={conversationKey} onPreviewImage={onPreviewImage} role={item.role} />;
  };

  const renderBlock: WrapBubble = (node, text, last) => {
    const content = <ContentBoundary fallback={text}>{node}</ContentBoundary>;
    return wrapBubble ? wrapBubble(content, text, last) : content;
  };

  const renderGroup = (group: ContentGroup) => {
    const part = group.parts[0]!;
    const lastGroup = group === groups.at(-1);
    if (item.role === "assistant" && part.type === "markdown" && !hasMarkdownFile && isStandaloneMarkdown(part.text)) {
      return renderBlock(<>
        {group === groups[0] && !item.replyTo && bubbleSender}
        <FileMessage asset={inlineMarkdown(part.text, "preview")} markdownOptions={markdownOptions} />
      </>, part.text, lastGroup);
    }
    if (!bubbleMode || item.role !== "assistant" || part.type !== "markdown") {
      return renderBlock(renderPart(group), group.parts.map(messagePartFallback).filter(Boolean).join("\n\n"), lastGroup);
    }
    const segments = splitBubbleMarkdownSegments(part.text);
    if (!segments.length) return null;
    return (
      <div className="kulo-chat-bubble-stack">
        {segments.map((seg, idx) => {
          const last = lastGroup && idx === segments.length - 1;
          const content = (
            <div className={seg.kind === "prose" ? "kulo-assistant-bubble" : "kulo-chat-breakout"}>
              {group === groups[0] && idx === 0 && !item.replyTo && bubbleSender}
              <KuloMarkdown text={seg.text} documentBlocks={item.role === "assistant"} {...markdownOptions} />
              {last && seg.kind === "prose" && inlineTime}
            </div>
          );
          return <Fragment key={idx}>{renderBlock(content, seg.text, last)}</Fragment>;
        })}
      </div>
    );
  };

  return (
    <div className="kulo-chat-content" data-role={item.role}>
      {(item.replyTo || groups[0]?.parts[0]?.type !== "markdown") && bubbleSender}
      {item.replyTo && <MessageReply reply={item.replyTo} onNavigateReply={onNavigateReply} />}
      {rows.map((row) => (
        <ContentPresence key={row.group.id} present={row.present} animateEntry={row.animateEntry}
          mergedReplyIds={item.role === "assistant" && row.group === groups.at(-1) ? item.mergedMessageIds : undefined}
          onExited={() => setSnap((prev) => ({ ...prev, rows: prev.rows.filter((c) => c.group.id !== row.group.id || c.present) }))}>
          {row.group === groups.at(-1) && deliveryFailure}
          {renderGroup(row.group)}
        </ContentPresence>
      ))}
      {item.role === "user" && item.sourceDeviceKind === "watchos" && <WatchMessageSourceBadge />}
      {sources && <MessageSources sources={sources} searchSuggestions={item.searchSuggestions} highlightedSourceUrl={highlightedSourceUrl} onHighlightSource={setHighlightedSourceUrl} />}
    </div>
  );
}

export function DeviceInvitationCopy({ hubId, hubName, connected, deliveryScope, partId }: {
  hubId: string; hubName: string; connected: boolean; deliveryScope?: string; partId: string;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<DeviceInterconnectionView>();
  const [attempt, setAttempt] = useState(0);
  const snap = () => deviceInvitationCopies.get(deliveryScope, partId);
  const copy = useSyncExternalStore(deviceInvitationCopies.subscribe, snap, snap);
  const busy = copy.status === "copying";
  const copied = copy.status === "copied";
  const manual = copy.status === "manual" ? copy.invitation : undefined;
  const res = useAbortableResource((s) => deviceApi.get(s), [hubId, attempt], { onSuccess: setView, fallbackError: t("无法读取设备状态。", "Could not read device status.") });
  useEffect(() => {
    if (copy.status === "failed") setAttempt((n) => n + 1);
    if (copied || manual) setView((cur) => (cur ? { ...cur, enabled: true } : cur));
  }, [copy, copied, manual]);

  const local = view?.hubId === hubId && Boolean(view.canManageHub ?? (view.role === "hub" && view.currentDeviceKnown === true));
  if (view && !local) return <span className="text-sm text-muted">{t(`请在主脑「${hubName}」上复制接入指令。`, `Copy this instruction on the Hub “${hubName}”.`)}</span>;
  if (!connected && !busy && !copied && !manual) return <span className="text-sm text-muted">{t("连接主脑后可复制接入指令。", "Reconnect to the Hub to copy the instruction.")}</span>;
  const retry = !view && Boolean(res.error);
  const error = res.error || (copy.status === "failed" ? copy.message : "");
  return (
    <div className="flex flex-col items-start gap-2">
      <Button size="sm" variant="secondary" isDisabled={!connected || !deliveryScope || (!view && !retry) || busy} isPending={busy} onPress={() => {
        if (retry) return setAttempt((n) => n + 1);
        if (connected && local && view && deliveryScope) {
          void deviceInvitationCopies.copy(deliveryScope, partId, (signal) => apiRequest<IssuedInvitation>("/api/devices/chat-invitations", { method: "POST", body: { hubId, enable: !view.enabled }, signal }));
        }
      }}>
        <KuloIcon name="copy" size={16} />
        {retry ? t("重试", "Retry") : view && !view.enabled ? t("开启互联并复制", "Enable connections and copy") : t("复制接入指令", "Copy connection instruction")}
      </Button>
      {error && <span role="alert" className="text-sm">{error}</span>}
      <span role="status" className={copied || manual ? "text-sm text-muted" : "sr-only"}>
        {copied ? t("已复制，粘贴到另一台 Kulo 的主会话即可。", "Copied. Paste it into the other Kulo’s main chat.")
          : manual ? t("浏览器未允许自动复制，请选中下方指令复制。", "Select and copy the instruction below. The browser blocked automatic copying.") : ""}
      </span>
      {manual && (
        <Input
          variant="secondary" fullWidth className="kulo-context-field" readOnly autoFocus autoComplete="off"
          aria-label={t("接入指令", "Connection instruction")} value={manual.instruction} onFocus={(e) => e.currentTarget.select()}
        />
      )}
    </div>
  );
}

function ConnectedCard({ part, connected, readOnly, conversationKey, onAdjust, onPreviewImage }: {
  part: UiPart; connected: boolean; readOnly?: boolean; conversationKey: string; onAdjust?: (card: UiCardSnapshot, values: UiValues) => void; onPreviewImage?: (image: PreviewableImage) => void;
}) {
  const [card, setCard] = useState(part.card);
  useEffect(() => void (part.card && setCard(part.card)), [part.card]);
  useEffect(() => {
    if (part.card) return;
    let alive = true;
    void kuloRest.getUiCard(part.cardId).then(({ card: latest }) => void (alive && setCard(latest)), () => {});
    return () => void (alive = false);
  }, [part.cardId, part.card]);
  const fallback = <KuloMarkdown text={part.fallbackText} onPreviewImage={onPreviewImage} />;
  if (!card || card.schemaVersion !== 1 || card.catalogVersion !== 1) return fallback;
  return (
    <Suspense fallback={fallback}>
      <LazyGeneratedCard
        card={card} fallbackText={part.fallbackText} isConnected={connected} historyOnly={readOnly} onAdjust={readOnly ? undefined : onAdjust}
        onAction={async (input) => {
          const r = await kuloRest.submitUiAction(input);
          if (r.card) setCard(r.card);
          return r;
        }}
        renderCode={(p) => <CodeBlock {...p} />}
        renderMedia={({ assetId, alt }) => (
          <MessageContent
            conversationKey={conversationKey} onPreviewImage={onPreviewImage}
            item={{ id: -1, role: "assistant", text: alt ?? "", parts: [{ partId: `card-asset:${assetId}`, type: "file", assetId, ...(alt ? { caption: alt } : {}) }] }}
          />
        )}
      />
    </Suspense>
  );
}

export function ConnectedMessageContent({ connected = true, readOnly, conversationKey = "root", deliveryScope, onAdjust, onReply, onSideQuestion, contentOnly = false, trailingContent, bubbleMode = false, bubbleName, hasNextSame, ...rest }: {
  bubbleName?: string; bubbleSender?: ReactNode; hasNextSame?: boolean; deliveryFailure?: ReactNode;
  item: ChatDisplayItem; connected?: boolean; readOnly?: boolean; workspaceGroup?: boolean; conversationKey?: string; deliveryScope?: string;
  onPreviewImage?: (image: PreviewableImage) => void; onAdjust?: (card: UiCardSnapshot, values: UiValues) => void;
  animateEntry?: boolean; contentOnly?: boolean; trailingContent?: ReactNode; bubbleMode?: boolean;
  onReply?: (reply: ChatReplyReference) => void; onSideQuestion?: (input: { quoteSnippet: string; sourceMessageId?: number }) => void; onNavigateReply?: (messageId: number) => void;
}) {
  const stamp = bubbleMode && !contentOnly && !trailingContent && !hasNextSame && formatMessageTime(rest.item.createdAt);
  const content = (wrapBubble?: WrapBubble) => <>
    <MessageContent
      {...rest} readOnly={readOnly} conversationKey={conversationKey} bubbleMode={bubbleMode} wrapBubble={wrapBubble}
      bubbleTime={stamp && <BubbleTime label={stamp.label} />}
      renderDeviceInvitation={readOnly ? undefined : (p) => <DeviceInvitationCopy key={`${deliveryScope ?? ""}:${conversationKey}:${p.hubId}`} hubId={p.hubId} hubName={p.hubName} partId={p.partId} connected={connected} deliveryScope={deliveryScope} />}
      renderUiPart={(p) => <ConnectedCard part={p} readOnly={readOnly} connected={connected} conversationKey={conversationKey} onPreviewImage={rest.onPreviewImage} onAdjust={onAdjust} />}
      renderMcpAppPart={readOnly ? undefined : (p) => <McpAppFrame key={p.partId} partId={p.partId} mcpApp={p.mcpApp} fallbackText={p.fallbackText} connected={connected} conversationKey={conversationKey} />}
    />
    {trailingContent}
  </>;
  return contentOnly ? content() : (
    <MessageActions item={rest.item} bubbleName={bubbleMode ? bubbleName : undefined}
      onReply={readOnly ? undefined : onReply} onSideQuestion={readOnly ? undefined : onSideQuestion} showFooter={!trailingContent}>
      {bubbleMode ? content : content()}
    </MessageActions>
  );
}
