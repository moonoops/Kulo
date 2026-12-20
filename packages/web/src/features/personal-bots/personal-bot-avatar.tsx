import { useState } from "react";
import type * as P from "@kulo/protocol";
import { personalBotCatalogItem } from "./personal-bot-catalog";

function BrandGlyph({ kind, size }: { kind: P.PersonalExternalAgentKind; size: number }) {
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
  const [imgFailed, setImgFailed] = useState(false);
  const label = name || personalBotCatalogItem(kind).name;
  const showImage = Boolean(avatarUrl && !imgFailed);
  return (
    <span
      className="kulo-personal-bot-avatar"
      data-kind={kind}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          src={avatarUrl}
          alt={label}
          className="h-full w-full object-cover"
          onError={() => setImgFailed(true)}
        />
      ) : (
        <BrandGlyph kind={kind} size={size} />
      )}
    </span>
  );
}
