import "./bubble-actions.css";
import type { PointerEvent, FocusEvent, MouseEvent } from "react";
import type { WorkspaceAuthor } from "@kulo/protocol";
import { effortLabel, MemberEffortMenu } from "./effort-menu";

/** Visual copy only. The footer keeps the full, accessible date outside selectable prose. */
export function BubbleTime({ label }: { label?: string }) {
  return <span className="kulo-bubble-time" data-time={label?.slice(-5)} aria-hidden="true" />;
}

export function GroupSender({ author, name, readOnly }: { author?: WorkspaceAuthor; name: string; readOnly?: boolean }) {
  const by = author?.name || name;
  const level = author?.thinkingLevelOverride
    ? author.thinkingLevelLabel?.trim() || effortLabel(author.thinkingLevelOverride) : undefined;
  const label = level
    ? <><span className="truncate">{by}</span><span className="kulo-chat-sender-effort"> ({level})</span></>
    : by;
  // Stable, subdued name colors even as participants enter or leave.
  let tone = 0;
  if (author && author.id !== "kulo") {
    for (const char of author.id) tone = (tone * 31 + char.charCodeAt(0)) % 3;
    tone += 1;
  }
  return (
    <span className="kulo-bubble-sender" data-tone={tone}>
      {author && !readOnly ? <MemberEffortMenu agentId={author.id} className="kulo-chat-member-name">{label}</MemberEffortMenu> : label}
    </span>
  );
}

/** Position on demand, not on every token or on every row in a long conversation. */
function placeBubbleActions(event: PointerEvent<HTMLDivElement> | FocusEvent<HTMLDivElement>) {
  const message = event.currentTarget;
  const footer = message.querySelector<HTMLElement>(":scope > .kulo-message-footer");
  const row = message.closest<HTMLElement>(".kulo-chat-row-body");
  if (!footer || !row || getComputedStyle(footer).position !== "absolute") return;
  const box = message.getBoundingClientRect();
  const viewport = message.closest(".mc-chat-scroll")?.getBoundingClientRect();
  const side = row.clientWidth - box.width >= footer.offsetWidth + 8;
  const above = box.top - (viewport?.top ?? 0) >= footer.offsetHeight + 6;
  footer.dataset.placement = side ? "side" : above ? "above" : "below";
}

/** A touch user can bring up the same toolbar without disturbing links or text selection. */
export const bubbleActionEvents = {
  onPointerEnter: placeBubbleActions,
  onFocusCapture: placeBubbleActions,
  onClick(event: MouseEvent<HTMLDivElement>) {
    if (!window.matchMedia?.("(hover: none), (pointer: coarse)").matches ||
      (event.target as Element).closest("button, a, input, textarea, select, [role=button], [contenteditable], .kulo-message-footer") ||
      window.getSelection()?.isCollapsed === false) return;
    const message = event.currentTarget;
    if (!message.querySelector(":scope > .kulo-message-footer")) return;
    message.tabIndex = -1;
    message.focus({ preventScroll: true });
  },
};
