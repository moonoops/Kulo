import { lazy, Suspense, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button, Input } from "@heroui/react";
import type { ChatDisplayItem, ChatReplyReference, DeviceInterconnectionView, MessagePart, UiCardSnapshot, UiValues } from "@kulo/protocol";
import { apiRequest, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { KuloMarkdown } from "../../kulo-markdown";
import { useAbortableResource } from "../../lib/async-hooks";
import { McpAppFrame } from "../genui/mcp-app-frame";
import { deviceApi } from "../settings/device-api";
import type { PreviewableImage } from "./asset-preview";
import { CodeBlock } from "./code-block";
import { deviceInvitationCopies, type IssuedInvitation } from "./device-invitation-copies";
import { MessageActions } from "./message-actions";
import { MessageContent } from "./message-content";

const LazyGeneratedCard = lazy(() => import("../genui/generated-card").then((m) => ({ default: m.GeneratedCard })));
type UiPart = Extract<MessagePart, { type: "ui" }>;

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

function ConnectedCard({ part, connected, conversationKey, onAdjust, onPreviewImage }: {
  part: UiPart; connected: boolean; conversationKey: string; onAdjust?: (card: UiCardSnapshot, values: UiValues) => void; onPreviewImage?: (image: PreviewableImage) => void;
}) {
  const [card, setCard] = useState(part.card);
  useEffect(() => { if (part.card) setCard(part.card); }, [part.card]);
  useEffect(() => {
    if (part.card) return;
    let alive = true;
    void kuloRest.getUiCard(part.cardId).then(({ card: latest }) => { if (alive) setCard(latest); }, () => {});
    return () => { alive = false; };
  }, [part.cardId, part.card]);
  const fallback = <KuloMarkdown text={part.fallbackText} onPreviewImage={onPreviewImage} />;
  if (!card || card.schemaVersion !== 1 || card.catalogVersion !== 1) return fallback;
  return (
    <Suspense fallback={fallback}>
      <LazyGeneratedCard
        card={card} fallbackText={part.fallbackText} isConnected={connected} onAdjust={onAdjust}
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

export function ConnectedMessageContent({ connected = true, conversationKey = "root", deliveryScope, onAdjust, onReply, onSideQuestion, contentOnly = false, trailingContent, ...rest }: {
  item: ChatDisplayItem; connected?: boolean; conversationKey?: string; deliveryScope?: string;
  onPreviewImage?: (image: PreviewableImage) => void; onAdjust?: (card: UiCardSnapshot, values: UiValues) => void;
  animateEntry?: boolean; contentOnly?: boolean; trailingContent?: ReactNode;
  onReply?: (reply: ChatReplyReference) => void; onSideQuestion?: (input: { quoteSnippet: string; sourceMessageId?: number }) => void; onNavigateReply?: (messageId: number) => void;
}) {
  const content = (
    <MessageContent
      {...rest} conversationKey={conversationKey}
      renderDeviceInvitation={(p) => <DeviceInvitationCopy key={`${deliveryScope ?? ""}:${conversationKey}:${p.hubId}`} hubId={p.hubId} hubName={p.hubName} partId={p.partId} connected={connected} deliveryScope={deliveryScope} />}
      renderUiPart={(p) => <ConnectedCard part={p} connected={connected} conversationKey={conversationKey} onPreviewImage={rest.onPreviewImage} onAdjust={onAdjust} />}
      renderMcpAppPart={(p) => <McpAppFrame key={p.partId} partId={p.partId} mcpApp={p.mcpApp} fallbackText={p.fallbackText} connected={connected} conversationKey={conversationKey} />}
    />
  );
  return contentOnly ? <>{content}{trailingContent}</> : <MessageActions item={rest.item} onReply={onReply} onSideQuestion={onSideQuestion} showFooter={!trailingContent}>{content}{trailingContent}</MessageActions>;
}
