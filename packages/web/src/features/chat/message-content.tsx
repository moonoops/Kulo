import { Component, useEffect, useLayoutEffect, useMemo, useState, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@heroui/react";
import { getMessageParts, messagePartFallback, type ChatAttachment, type ChatDisplayItem, type MessagePart } from "@kulo/protocol";
import { WatchMessageSourceBadge } from "../../components/device-identity";
import { kuloRest } from "../../kulo-api";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloMarkdown } from "../../kulo-markdown";
import { AssetImageGallery, type PreviewableImage } from "./asset-preview";
import { CodeBlock } from "./code-block";
import { MediaMessage } from "./media-message";
import { MessageReply } from "./message-reply";
import { MessageSources } from "./message-sources";
import { ContentPresence } from "./use-content-motion";
import { VoiceMessage } from "./voice-message";
import "./chat-content.css";

type AssetPart = Extract<MessagePart, { assetId: string }>;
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
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error("Chat content failed to render", error, info.componentStack); }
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
        (asset) => { if (alive) setResolved((prev) => new Map(prev).set(id, asset)); },
        () => { if (alive) setFailures((prev) => new Set(prev).add(id)); },
      );
    }
    return () => { alive = false; };
  }, [missingKey, attempt]);

  const assets = parts.map((p) => p.asset ?? resolved.get(p.assetId)).filter((a): a is ChatAttachment => Boolean(a));
  const unavailable = parts.filter((p) => !p.asset && !resolved.has(p.assetId));
  const fallbackByAsset = new Map(parts.filter((p) => p.fallbackText).map((p) => [p.assetId, p.fallbackText!]));
  return (
    <>
      {parts[0]?.type === "image" ? <AssetImageGallery assets={assets} onPreviewImage={onPreviewImage} /> : assets.map((asset) => (
        role === "user" && asset.kind === "audio" && asset.presentation === "voice"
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

export function MessageContent({ item, onPreviewImage, renderUiPart, renderMcpAppPart, renderDeviceInvitation, conversationKey, animateEntry = false, onNavigateReply }: {
  item: ChatDisplayItem; onPreviewImage?: (image: PreviewableImage) => void;
  renderUiPart?: (part: Extract<MessagePart, { type: "ui" }>) => ReactNode;
  renderMcpAppPart?: (part: Extract<MessagePart, { type: "mcp-app" }>) => ReactNode;
  renderDeviceInvitation?: (part: Extract<MessagePart, { type: "device-invitation" }>) => ReactNode;
  conversationKey?: string; animateEntry?: boolean; onNavigateReply?: (messageId: number) => void;
}) {
  useI18n();
  const groups = useMemo(() => groupMessageParts(stableUserParts(item, getMessageParts(item))), [item.id, item.role, item.requestId, item.text, item.parts, item.attachments]);
  const scope = `${conversationKey ?? ""}:${item.role === "user" && item.requestId ? `request:${item.requestId}` : item.id}`;
  const toRows = (enter: boolean): ContentRow[] => groups.map((group) => ({ group, present: true, animateEntry: enter }));
  const [snap, setSnap] = useState(() => ({ scope, rows: toRows(animateEntry) }));
  useLayoutEffect(() => { setSnap((prev) => ({ scope, rows: prev.scope === scope ? reconcileRows(prev.rows, groups) : toRows(false) })); }, [groups, scope]);
  const [highlightedSourceUrl, setHighlightedSourceUrl] = useState<string | undefined>();
  const sources = item.role === "assistant" && item.sources?.length ? item.sources : undefined;
  const rows = snap.scope === scope ? snap.rows : toRows(false);

  const renderGroup = (group: ContentGroup) => {
    const part = group.parts[0]!;
    if (part.type === "markdown") return item.role === "user"
      ? <div className="mc-user-message kulo-chat-user-text">{part.text}</div>
      : <KuloMarkdown text={part.text} sources={sources} highlightedSourceUrl={highlightedSourceUrl} onHighlightSource={sources ? setHighlightedSourceUrl : undefined} onPreviewImage={onPreviewImage} />;
    if (part.type === "code") return <CodeBlock code={part.code} language={part.language} fileName={part.fileName} />;
    if (part.type === "ui") return renderUiPart ? renderUiPart(part) : <KuloMarkdown text={part.fallbackText} sources={sources} onPreviewImage={onPreviewImage} />;
    if (part.type === "mcp-app") return renderMcpAppPart ? renderMcpAppPart(part) : <KuloMarkdown text={part.fallbackText} sources={sources} onPreviewImage={onPreviewImage} />;
    if (part.type === "device-invitation") return item.role === "assistant" && renderDeviceInvitation ? renderDeviceInvitation(part) : <span>{messagePartFallback(part)}</span>;
    return <ResolvedAssets parts={group.parts as AssetPart[]} conversationKey={conversationKey} onPreviewImage={onPreviewImage} role={item.role} />;
  };

  return (
    <div className="kulo-chat-content" data-role={item.role}>
      {item.replyTo && <MessageReply reply={item.replyTo} onNavigateReply={onNavigateReply} />}
      {rows.map((row) => (
        <ContentPresence key={row.group.id} present={row.present} animateEntry={row.animateEntry} onExited={() => setSnap((prev) => ({ ...prev, rows: prev.rows.filter((c) => c.group.id !== row.group.id || c.present) }))}>
          <ContentBoundary fallback={row.group.parts.map(messagePartFallback).join("\n\n")}>{renderGroup(row.group)}</ContentBoundary>
        </ContentPresence>
      ))}
      {item.role === "user" && item.sourceDeviceKind === "watchos" && <WatchMessageSourceBadge />}
      {sources && <MessageSources sources={sources} searchSuggestions={item.searchSuggestions} highlightedSourceUrl={highlightedSourceUrl} onHighlightSource={setHighlightedSourceUrl} />}
    </div>
  );
}
