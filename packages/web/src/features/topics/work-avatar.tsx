import type { ReactNode } from "react";
import "./work-avatar.css";

export function WorkAvatar({ working, children }: { working?: boolean; children: ReactNode }) {
  return <span className="kulo-work-avatar" data-working={working || undefined} aria-hidden="true">
    {children}
    <span className="kulo-work-avatar-ring" />
  </span>;
}
