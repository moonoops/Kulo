import type { ReactNode } from "react";
import "./work-avatar.css";

export type AvatarRingTone = "working" | "attention" | "failed";

export function resolveAvatarRing(input: {
  working?: boolean;
  attention?: boolean;
  failed?: boolean;
  disconnected?: boolean;
}): AvatarRingTone | undefined {
  if (input.disconnected) return undefined;
  if (input.failed) return "failed";
  if (input.attention) return "attention";
  if (input.working) return "working";
  return undefined;
}

export function WorkAvatar({
  working,
  ring,
  disconnected,
  children,
}: {
  working?: boolean;
  ring?: AvatarRingTone;
  disconnected?: boolean;
  children: ReactNode;
}) {
  const effectiveRing: AvatarRingTone | undefined = disconnected ? undefined : (ring ?? (working ? "working" : undefined));
  return (
    <span
      className="kulo-work-avatar"
      data-working={effectiveRing === "working" || undefined}
      data-ring={effectiveRing}
      data-disconnected={disconnected || undefined}
      aria-hidden="true"
    >
      <span className="kulo-work-avatar-media">{children}</span>
      <span className="kulo-work-avatar-ring" />
      <svg className="kulo-work-avatar-dashed" viewBox="0 0 40 40" focusable="false">
        <circle cx="20" cy="20" r="19" fill="none" stroke="currentColor" strokeWidth="1.45" strokeDasharray="4.2 3.4" strokeLinecap="round" />
      </svg>
    </span>
  );
}
