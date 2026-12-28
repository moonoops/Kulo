import type { ReactNode } from "react";

export function SenderAvatar({ name, spacer, children }: { name: string; spacer?: boolean; children: ReactNode }) {
  return spacer ? <div className="kulo-chat-row-avatar" data-spacer="true" aria-hidden="true" /> : (
    <span className="kulo-chat-row-avatar" role="img" aria-label={name} tabIndex={0}>{children}</span>
  );
}
