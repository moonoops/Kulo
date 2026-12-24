import { useState } from "react";
import type * as P from "@kulo/protocol";
import { WorkspaceAvatar } from "../settings/workspace-avatar";
import { ensureMediaSession, resolveAssetUrl } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import type { KuloIconName } from "../../kulo-icons";
import { resolveImageThumbUrl } from "../chat/asset-preview";
import { personalBotCatalogItem } from "./personal-bot-catalog";

export interface PersonalBotIconPreset {
  readonly id: PersonalBotIconPresetId;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly kuloIcon?: KuloIconName;
}

export const PERSONAL_BOT_ICON_PRESETS = [
  { id: "spark", labelZh: "星芒", labelEn: "Spark" },
  { id: "bot", labelZh: "智能体", labelEn: "Agent" },
  { id: "message", labelZh: "对话", labelEn: "Chat", kuloIcon: "message" },
  { id: "mail", labelZh: "邮件", labelEn: "Mail", kuloIcon: "mail" },
  { id: "schedule", labelZh: "日程", labelEn: "Schedule", kuloIcon: "schedule" },
  { id: "bulb", labelZh: "灵感", labelEn: "Ideas", kuloIcon: "bulb" },
  { id: "code", labelZh: "代码", labelEn: "Code", kuloIcon: "code" },
  { id: "terminal", labelZh: "终端", labelEn: "Terminal", kuloIcon: "terminal" },
  { id: "document", labelZh: "文档", labelEn: "Docs", kuloIcon: "document" },
  { id: "shield", labelZh: "安全", labelEn: "Shield", kuloIcon: "shield" },
  { id: "heart", labelZh: "生活", labelEn: "Life", kuloIcon: "heart" },
] as const;

export type PersonalBotIconPresetId = (typeof PERSONAL_BOT_ICON_PRESETS)[number]["id"];

const PRESET_BY_ID = new Map<string, (typeof PERSONAL_BOT_ICON_PRESETS)[number]>(
  PERSONAL_BOT_ICON_PRESETS.map((preset) => [preset.id, preset]),
);

export function personalBotPresetIconUrl(id: PersonalBotIconPresetId): string {
  return `icon:${id}`;
}

export function parsePersonalBotPresetIcon(avatarUrl?: string): PersonalBotIconPresetId | undefined {
  if (!avatarUrl?.startsWith("icon:")) return undefined;
  const id = avatarUrl.slice(5);
  return PRESET_BY_ID.has(id) ? (id as PersonalBotIconPresetId) : undefined;
}

const catalogPrefix = "icon:avatar-";
const defaultAvatars: Record<P.PersonalExternalAgentKind, string> = {
  dots: "coffee-bot", muse: "muse-beat", "grok-bot": "grok-bot", "gemini-agent": "spark-cloud",
};

// Preserve the transport contract for legacy icon presets, uploaded files and
// existing remote images. Asset ids never leave the UI as remote image URLs.
export function personalAvatarValue(url: string) {
  return url.startsWith(catalogPrefix) ? url.slice(catalogPrefix.length) : url || undefined;
}

export function personalAvatarUrl(value?: string) {
  if (!value) return "";
  return value.startsWith("icon:") || value.startsWith("/api/uploads/") || /^https:\/\//i.test(value)
    ? value : catalogPrefix + value;
}

export function BrandGlyph({ kind, size }: { kind: P.PersonalExternalAgentKind; size: number }) {
  const s = Math.round(size * 0.56);
  if (kind === "gemini-agent") {
    return (
      <svg width={s} height={s} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2c1.2 5.2 4.8 8.8 10 10-5.2 1.2-8.8 4.8-10 10-1.2-5.2-4.8-8.8-10-10 5.2-1.2 8.8-4.8 10-10Z" />
      </svg>
    );
  }
  if (kind === "dots") {
    return (
      <svg width={s} height={s} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <circle cx="7" cy="7" r="2.75" />
        <circle cx="17" cy="7" r="2.75" />
        <circle cx="7" cy="17" r="2.75" />
        <circle cx="17" cy="17" r="2.75" />
      </svg>
    );
  }
  if (kind === "grok-bot") {
    return (
      <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 19 19 5M7 5h12v12" />
      </svg>
    );
  }
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 12c0-3 2-5 4.5-5 2.4 0 3.5 2.4 3.5 5s1.1 5 3.5 5C18 17 20 15 20 12s-2-5-4.5-5c-2.4 0-3.5 2.4-3.5 5s-1.1 5-3.5 5C6 17 4 15 4 12Z" />
    </svg>
  );
}

function PresetGlyph({ id, size }: { id: PersonalBotIconPresetId; size: number }) {
  const s = Math.max(12, Math.round(size * 0.58));
  const preset = PRESET_BY_ID.get(id);
  if (preset && "kuloIcon" in preset && preset.kuloIcon) {
    return <KuloIcon name={preset.kuloIcon} size={s} />;
  }
  if (id === "spark") {
    return (
      <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 3.5 14.3 9.7 20.5 12l-6.2 2.3L12 20.5l-2.3-6.2L3.5 12l6.2-2.3L12 3.5Z" />
      </svg>
    );
  }
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4.5" y="7" width="15" height="12" rx="3.5" />
      <path d="M12 3.5V7M9.25 13h.01M14.75 13h.01M9.5 16h5" />
    </svg>
  );
}

export function PersonalBotAvatar({
  kind,
  name,
  avatarUrl,
  size = 28,
}: {
  kind: P.PersonalExternalAgentKind;
  name?: string;
  avatarUrl?: string;
  size?: number;
}) {
  const preset = parsePersonalBotPresetIcon(avatarUrl);
  const catalogAvatar = !avatarUrl ? defaultAvatars[kind] : avatarUrl.startsWith(catalogPrefix) ? personalAvatarValue(avatarUrl) : undefined;
  const resolvedSrc = !preset && !catalogAvatar && avatarUrl ? resolveAssetUrl(avatarUrl) : "";
  const thumbSrc = resolvedSrc ? resolveImageThumbUrl(resolvedSrc) : "";
  const [imgState, setImgState] = useState<{ forUrl: string; useOriginal: boolean; failed: boolean }>({
    forUrl: resolvedSrc,
    useOriginal: false,
    failed: false,
  });
  const cur = imgState.forUrl === resolvedSrc
    ? imgState
    : { forUrl: resolvedSrc, useOriginal: false, failed: false };
  const displaySrc = resolvedSrc ? (cur.useOriginal ? resolvedSrc : thumbSrc) : "";
  const label = name || personalBotCatalogItem(kind).name;
  const showImage = Boolean(displaySrc && !cur.failed);

  return (
    <span
      className="kulo-personal-bot-avatar"
      data-kind={kind}
      data-custom-image={Boolean(catalogAvatar) || showImage || undefined}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {catalogAvatar ? (
        <WorkspaceAvatar name={label} avatar={catalogAvatar} size={size} />
      ) : showImage ? (
        <img
          src={displaySrc}
          alt={label}
          className="h-full w-full object-cover"
          onError={() => {
            if (!cur.useOriginal && thumbSrc !== resolvedSrc) {
              if (resolvedSrc.startsWith("/api/uploads/")) {
                void ensureMediaSession(true).catch(() => undefined);
              }
              setImgState({ forUrl: resolvedSrc, useOriginal: true, failed: false });
            } else {
              setImgState({ forUrl: resolvedSrc, useOriginal: true, failed: true });
            }
          }}
        />
      ) : preset ? (
        <PresetGlyph id={preset} size={size} />
      ) : (
        <BrandGlyph kind={kind} size={size} />
      )}
    </span>
  );
}
