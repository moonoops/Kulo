import { useState } from "react";
import { Button, Tooltip } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { isPersonalBotDisconnected, resolveSidebarNotice, SidebarStatusBadge } from "../topics/sidebar-status";
import { WorkAvatar } from "../topics/work-avatar";
import { BrandGlyph, PERSONAL_BOT_VENDOR_LABELS, PersonalBotAvatar } from "./personal-bot-avatar";
import { personalBotDisplayName, personalBotStatusText } from "./personal-bot-catalog";
import { PersonalBotIdentityPopover } from "./personal-bot-identity-editor";
import "./personal-bots.css";

export function PersonalBotSidebarRow({
  bot,
  selected,
  connected,
  onSelect,
  onUpdateBot,
}: {
  bot: P.PersonalBridgeAccountView;
  selected: boolean;
  connected: boolean;
  onSelect: () => void;
  onUpdateBot?: (accountId: string, patch: { displayName?: string; avatarUrl?: string }) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const name = personalBotDisplayName(bot);
  const status = personalBotStatusText(bot);
  const unread = bot.unreadCount ?? 0;
  const disconnected = isPersonalBotDisconnected(bot);
  const badge = resolveSidebarNotice({ disconnected, unread: unread > 0, unreadCount: unread });
  const vendorLabel = PERSONAL_BOT_VENDOR_LABELS[bot.agentKind];
  const brand = `${vendorLabel} · ${status.label}`;

  return (
    <div
      className="kulo-navigation-row kulo-personal-bot-nav-row"
      data-selected={selected || undefined}
      data-menu-open={editing || undefined}
      data-editable={onUpdateBot ? "true" : undefined}
      data-has-vendor="true"
      data-disconnected={disconnected || undefined}
      data-has-status={badge ? "true" : undefined}
      data-unread={badge?.kind === "unread" ? "true" : undefined}
      onDoubleClick={(e) => {
        if (!onUpdateBot || (e.target instanceof Element && e.target.closest(".kulo-personal-bot-nav-actions"))) return;
        setEditing(true);
      }}
      onContextMenu={(e) => {
        if (!onUpdateBot) return;
        e.preventDefault();
        setEditing(true);
      }}
    >
      <Button
        variant="ghost"
        aria-current={selected ? "page" : undefined}
        aria-label={unread > 0 ? t(`${name}，${unread} 条未读，${brand}`, `${name}, ${unread} unread, ${brand}`) : `${name} · ${brand}`}
        className="kulo-personal-bot-select"
        onPress={onSelect}
      >
        <WorkAvatar disconnected={disconnected}>
          <PersonalBotAvatar kind={bot.agentKind} name={name} avatarUrl={bot.avatarUrl} size={32} />
        </WorkAvatar>
        <span className="kulo-sidebar-row-name min-w-0 flex-1 truncate text-left">{name}</span>
      </Button>
      {badge && (
        <span className="kulo-sidebar-status-slot" data-notice={badge.kind} aria-hidden="true">
          <SidebarStatusBadge notice={badge} />
        </span>
      )}
      <Tooltip delay={180} closeDelay={0}>
        <Tooltip.Trigger
          className="kulo-personal-bot-nav-status"
          data-vendor={bot.agentKind}
          role="img"
          tabIndex={-1}
          aria-label={vendorLabel}
          onClick={onSelect}
        >
          <BrandGlyph kind={bot.agentKind} size={24} />
        </Tooltip.Trigger>
        <Tooltip.Content placement="top">{vendorLabel}</Tooltip.Content>
      </Tooltip>
      {onUpdateBot && (
        <div className="kulo-personal-bot-nav-actions">
          <PersonalBotIdentityPopover
            bot={bot}
            connected={connected}
            open={editing}
            onOpenChange={setEditing}
            onSave={(patch) => onUpdateBot(bot.accountId, patch)}
            trigger={(
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                aria-label={t(`设置 ${name} 的图标和名称`, `Customize ${name} icon and name`)}
              >
                <KuloIcon name="settings" size={16} />
              </Button>
            )}
          />
        </div>
      )}
    </div>
  );
}
