import { useState } from "react";
import type * as P from "@kulo/protocol";
import { WorkspaceAvatar } from "../settings/workspace-avatar";
import { resolveAssetUrl } from "../../kulo-api";
import { useImageRefresh } from "../../lib/use-image-refresh";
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
export const DEFAULT_PERSONAL_BOT_AVATARS: Readonly<Record<P.PersonalExternalAgentKind, string>> = {
  dots: "agent-dots",
  muse: "agent-muse",
  "grok-bot": "agent-grok",
  "gemini-agent": "agent-gemini",
};

export const PERSONAL_BOT_VENDOR_LABELS: Readonly<Record<P.PersonalExternalAgentKind, string>> = {
  dots: "OpenAI Dots",
  muse: "Meta Muse",
  "grok-bot": "xAI Grok Bot",
  "gemini-agent": "Gemini Agent",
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
  const s = Math.max(12, Math.round(size * 0.54));
  if (kind === "gemini-agent") {
    return (
      <svg width={s} height={s} viewBox="-1 -1 26 26" fill="currentColor" aria-hidden="true">
        <path d="M12 1Q13 11 23 12 13 13 12 23 11 13 1 12 11 11 12 1Z" />
      </svg>
    );
  }
  if (kind === "dots") {
    return (
      <svg width={s} height={s} viewBox="-1 -1 26 26" fill="currentColor" aria-hidden="true">
        <path d="M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z" />
      </svg>
    );
  }
  if (kind === "grok-bot") {
    return (
      <svg width={s} height={s} viewBox="-1 -1 26 26" fill="currentColor" aria-hidden="true">
        <path d="M9.269 15.27l7.979-5.897c.391-.289.95-.176 1.137.273.981 2.368.542 5.214-1.409 7.168-1.952 1.954-4.667 2.383-7.149 1.407l-2.712 1.257c3.889 2.661 8.612 2.003 11.563-.953 2.341-2.344 3.066-5.539 2.388-8.419l.006.006c-.983-4.232.242-5.924 2.75-9.383.06-.082.119-.164.178-.248l-3.301 3.305v-.01L9.267 15.272Z" />
        <path d="M7.623 16.703c-2.791-2.67-2.31-6.801.072-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.251c-.487-.353-1.112-.732-1.829-.999-3.24-1.335-7.119-.67-9.752 1.964-2.533 2.537-3.33 6.437-1.962 9.764 1.022 2.487-.653 4.247-2.341 6.022-.598.63-1.198 1.259-1.681 1.925l7.62-6.816Z" />
      </svg>
    );
  }
  return (
    <svg width={s} height={s} viewBox="-1 -1 26 26" fill="currentColor" aria-hidden="true">
      <path d="M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z" />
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
  const catalogAvatar = !avatarUrl ? DEFAULT_PERSONAL_BOT_AVATARS[kind] : avatarUrl.startsWith(catalogPrefix) ? personalAvatarValue(avatarUrl) : undefined;
  const resolvedSrc = !preset && !catalogAvatar && avatarUrl ? resolveAssetUrl(avatarUrl) : "";
  const thumbSrc = resolvedSrc ? resolveImageThumbUrl(resolvedSrc) : "";
  const refresh = useImageRefresh(resolvedSrc);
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
              refresh(() => setImgState({ forUrl: resolvedSrc, useOriginal: true, failed: false }));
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
