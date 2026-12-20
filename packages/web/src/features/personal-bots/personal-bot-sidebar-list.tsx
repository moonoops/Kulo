import { Button } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { PersonalBotAvatar } from "./personal-bot-avatar";
import { personalBotDisplayName, personalBotStatusText } from "./personal-bot-catalog";
import "./personal-bots.css";

export function PersonalBotSidebarList({
  bots,
  selectedBotId,
  onSelectBot,
}: {
  bots: readonly P.PersonalBridgeAccountView[];
  selectedBotId: string | null;
  onSelectBot: (accountId: string) => void;
}) {
  const { t } = useI18n();
  if (!bots.length) return null;

  return (
    <nav className="kulo-personal-bot-sidebar shrink-0" aria-label={t("第三方个人助理", "Personal Bots")}>
      {bots.map((bot) => {
        const name = personalBotDisplayName(bot);
        const status = personalBotStatusText(bot);
        const selected = selectedBotId === bot.accountId;
        const unread = bot.unreadCount ?? 0;
        return (
          <Button
            key={bot.accountId}
            size="sm"
            variant={selected ? "secondary" : "ghost"}
            aria-current={selected ? "page" : undefined}
            aria-label={unread > 0 ? t(`${name}，${unread} 条未读`, `${name}, ${unread} unread`) : name}
            className="w-full shrink-0 justify-start gap-2 px-2.5"
            onPress={() => onSelectBot(bot.accountId)}
          >
            <PersonalBotAvatar kind={bot.agentKind} name={name} avatarUrl={bot.avatarUrl} size={22} />
            <span className="min-w-0 flex-1 truncate text-left">{name}</span>
            {unread > 0 ? (
              <span className="kulo-personal-bot-unread">{unread > 99 ? "99+" : unread}</span>
            ) : (
              <span className="kulo-personal-bot-dot" data-tone={status.tone} />
            )}
          </Button>
        );
      })}
    </nav>
  );
}
