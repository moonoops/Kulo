import type { ReactNode } from "react";

export function SenderAvatar({ name, continued, children }: { name: string; continued?: boolean; children: ReactNode }) {
  return continued ? <div className="kulo-chat-row-avatar" data-spacer="true" aria-hidden="true" /> : (
    <span className="kulo-chat-row-avatar" role="img" aria-label={name} tabIndex={0}>{children}</span>
  );
}
