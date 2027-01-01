import { useEffect, useState } from "react";
import { Button, Dropdown, Label, Tooltip, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { useKeyedAction } from "../../lib/async-hooks";
import { SenderAvatar } from "../chat/sender-avatar";
import { PersonalBotAvatar } from "./personal-bot-avatar";
import { isPersonalBotLivePush, personalBotWorkingLabel } from "./personal-bot-catalog";

export type DisplayPersonalBotMessage = P.PersonalBotMessageRecord & { optimistic?: boolean };

export const PERSONAL_BOT_QUIET_PUSH_MS = 2_000;

function pendingStartAt(msg: DisplayPersonalBotMessage): number {
  return Math.max(msg.createdAt, msg.updatedAt);
}

export function shouldShowPersonalBotClock(
  msg: DisplayPersonalBotMessage,
  bot: Pick<P.PersonalBridgeAccountView, "connected" | "lastSeenAt" | "deliveryMode" | "hasEventSubscription" | "hasWebhook" | "hasMuseSdk"> & {
    agentKind?: P.PersonalExternalAgentKind;
  },
  now: number,
): boolean {
  if (msg.direction !== "user") return false;
  if (msg.optimistic) return now - msg.createdAt >= PERSONAL_BOT_QUIET_PUSH_MS;
  if (msg.status !== "queued") return false;
  if (!bot.connected && !bot.lastSeenAt) return true;
  if (!isPersonalBotLivePush(bot)) return true;
  return now - pendingStartAt(msg) >= PERSONAL_BOT_QUIET_PUSH_MS;
}

export function nextPersonalBotClockRevealMs(
  messages: readonly DisplayPersonalBotMessage[],
  bot: Pick<P.PersonalBridgeAccountView, "connected" | "lastSeenAt" | "deliveryMode" | "hasEventSubscription" | "hasWebhook" | "hasMuseSdk"> & {
    agentKind?: P.PersonalExternalAgentKind;
  },
  now: number,
): number | undefined {
  const liveLinked = Boolean((bot.connected || bot.lastSeenAt) && isPersonalBotLivePush(bot));
  const delays: number[] = [];
  for (const msg of messages) {
    if (msg.direction !== "user") continue;
    if (msg.optimistic) {
      const rem = msg.createdAt + PERSONAL_BOT_QUIET_PUSH_MS - now;
      if (rem > 0) delays.push(rem);
    } else if (msg.status === "queued" && liveLinked) {
      const rem = pendingStartAt(msg) + PERSONAL_BOT_QUIET_PUSH_MS - now;
      if (rem > 0) delays.push(rem);
    }
  }
  return delays.length ? Math.min(...delays) : undefined;
}

export function usePersonalBotQuietClock(
  messages: readonly DisplayPersonalBotMessage[],
  bot: Pick<P.PersonalBridgeAccountView, "connected" | "lastSeenAt" | "deliveryMode" | "hasEventSubscription" | "hasWebhook" | "hasMuseSdk"> & {
    agentKind?: P.PersonalExternalAgentKind;
  },
): number {
  const [, setTick] = useState(0);
  const now = Date.now();
  const delay = nextPersonalBotClockRevealMs(messages, bot, now);
  useEffect(() => {
    if (delay === undefined) return;
    const timer = window.setTimeout(() => setTick((v) => v + 1), delay);
    return () => window.clearTimeout(timer);
  }, [delay]);
  return now;
}

export function resolveTrailingWorkingStatus(
  messages: readonly DisplayPersonalBotMessage[],
): "claimed" | "working" | undefined {
  let found: "claimed" | "working" | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.direction === "bot") break;
    if (msg.direction !== "user") continue;
    if (msg.status === "working") return "working";
    if (msg.status === "claimed") found ??= "claimed";
  }
  return found;
}

export function PersonalBotPendingClock({
  label,
  withTime,
  imageOnly,
}: {
  label: string;
  withTime?: boolean;
  imageOnly?: boolean;
}) {
  return (
    <Tooltip delay={180} closeDelay={0}>
      <Tooltip.Trigger
        className={imageOnly ? "kulo-personal-bot-micro-status kulo-personal-bot-micro-status--media" : "kulo-personal-bot-micro-status"}
        data-with-time={withTime ? "true" : undefined}
        aria-label={label}
      >
        <KuloIcon name="schedule" size={12} strokeWidth={1.8} />
      </Tooltip.Trigger>
      <Tooltip.Content placement="top">{label}</Tooltip.Content>
    </Tooltip>
  );
}

export function PersonalBotFailedActions({
  msg,
  connected,
  onRetry,
  onOpenSettings,
}: {
  msg: DisplayPersonalBotMessage;
  connected: boolean;
  onRetry: (messageId: string) => Promise<void>;
  onOpenSettings: () => void;
}) {
  const { t } = useI18n();
  const { run, busy } = useKeyedAction();
  const detail = msg.statusDetail?.trim() || t("发送或执行失败", "Delivery or execution failed");
  const preview = msg.text.trim() || msg.artifacts?.[0]?.name || t("消息", "Message");
  const label = t(`发送失败：${preview.slice(0, 24)}`, `Failed: ${preview.slice(0, 24)}`);
  const retryLabel = t("重试发送", "Retry");
  const settingsLabel = t("检查连接配置", "Check connection");
  return (
    <span className="kulo-chat-send-failure">
      <span role="alert" className="sr-only">{detail}</span>
      <Dropdown>
        <Button isIconOnly size="sm" variant="ghost" isDisabled={Boolean(busy)} aria-label={label}>
          <KuloIcon name="error" size={20} strokeWidth={2} className="size-5 text-danger" />
        </Button>
        <Dropdown.Popover placement="bottom end" className="max-w-64">
          <div className="break-words px-3 py-2 text-xs text-muted">{detail}</div>
          <Dropdown.Menu
            className="kulo-navigation-menu"
            aria-label={label}
            onAction={(key) => {
              if (key === "retry") {
                void run("retry", () => onRetry(msg.id), {
                  onError: (err) => toast.danger(err),
                });
              }
              if (key === "settings") onOpenSettings();
            }}
          >
            <Dropdown.Item id="retry" textValue={retryLabel} isDisabled={!connected || Boolean(busy)} className="kulo-navigation-menu-item">
              <KuloIcon name="refresh" size={16} />
              <Label className="kulo-navigation-menu-label">{retryLabel}</Label>
            </Dropdown.Item>
            <Dropdown.Item id="settings" textValue={settingsLabel} className="kulo-navigation-menu-item">
              <KuloIcon name="settings" size={16} />
              <Label className="kulo-navigation-menu-label">{settingsLabel}</Label>
            </Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    </span>
  );
}

export function PersonalBotWorkingRow({
  bot,
  botName,
  status,
  bubbleMode,
}: {
  bot: P.PersonalBridgeAccountView;
  botName: string;
  status: "claimed" | "working";
  bubbleMode: boolean;
}) {
  const label = personalBotWorkingLabel(status);
  const pill = (
    <div className="kulo-assistant-bubble kulo-live-wait-pill" role="status" aria-live="polite">
      <div className="kulo-live-wait-status">
        <span className="kulo-thinking-indicator" aria-hidden="true">
          <span className="kulo-thinking-plane" />
          <span className="kulo-thinking-plane" />
          <span className="kulo-thinking-plane" />
        </span>
        <span className="text-xs">{label}</span>
      </div>
    </div>
  );
  return (
    <div data-role="assistant" className="kulo-message-target">
      {bubbleMode ? (
        <div className="kulo-chat-row" data-role="assistant" data-bubble="true">
          <SenderAvatar name={botName}>
            <PersonalBotAvatar kind={bot.agentKind} name={botName} avatarUrl={bot.avatarUrl} size={40} />
          </SenderAvatar>
          <div className="kulo-chat-row-body">{pill}</div>
        </div>
      ) : pill}
    </div>
  );
}
