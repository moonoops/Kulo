import { useState } from "react";
import { Button } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { BrandGlyph, PersonalBotAvatar } from "./personal-bot-avatar";
import { personalBotDisplayName, personalBotStatusText } from "./personal-bot-catalog";
import { PersonalBotIdentityPopover } from "./personal-bot-identity-editor";
import "./personal-bots.css";

function PersonalBotSidebarRow({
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
  const brand = t(`第三方 Agent · ${status.label}`, `Third-party Agent · ${status.label}`);

  return (
    <div
      className="kulo-navigation-row kulo-personal-bot-nav-row"
      data-selected={selected || undefined}
      data-menu-open={editing || undefined}
      data-editable={onUpdateBot ? "true" : undefined}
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
        <PersonalBotAvatar kind={bot.agentKind} name={name} avatarUrl={bot.avatarUrl} size={26} />
        <span className="min-w-0 flex-1 truncate text-left">{name}</span>
        {unread > 0 && <span className="kulo-personal-bot-unread">{unread > 99 ? "99+" : unread}</span>}
        <span className="kulo-personal-bot-nav-status" title={brand} aria-hidden="true">
          <BrandGlyph kind={bot.agentKind} size={24} />
        </span>
      </Button>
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
                className="kulo-topic-action"
                aria-label={t(`设置 ${name} 的图标和名称`, `Customize ${name} icon and name`)}
              >
                <KuloIcon name="settings" size={15} />
              </Button>
            )}
          />
        </div>
      )}
    </div>
  );
}

export function PersonalBotSidebarList({
  bots,
  selectedBotId,
  connected = true,
  onSelectBot,
  onUpdateBot,
}: {
  bots: readonly P.PersonalBridgeAccountView[];
  selectedBotId: string | null;
  connected?: boolean;
  onSelectBot: (accountId: string) => void;
  onUpdateBot?: (accountId: string, patch: { displayName?: string; avatarUrl?: string }) => Promise<unknown>;
}) {
  const { t } = useI18n();
  if (!bots.length) return null;

  return (
    <nav className="kulo-personal-bot-sidebar shrink-0" aria-label={t("第三方 Personal Agent", "Personal Agents")}>
      {bots.map((bot) => (
        <PersonalBotSidebarRow
          key={bot.accountId}
          bot={bot}
          selected={selectedBotId === bot.accountId}
          connected={connected}
          onSelect={() => onSelectBot(bot.accountId)}
          onUpdateBot={onUpdateBot}
        />
      ))}
    </nav>
  );
}
