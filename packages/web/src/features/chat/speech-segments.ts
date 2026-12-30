import { isUserFacingAssistantMessage, type ChatDisplayItem, type SpeechSegment } from "@kulo/protocol";
import { sameResponseAuthor } from "./chat-bubble-layout";

export const sameSpeechSegment = (a?: SpeechSegment, b?: SpeechSegment) =>
  a === b || Boolean(a && b && a.groupId === b.groupId && a.index === b.index && a.kind === b.kind);

/** Capture only speech segments for the user's next turn. */
export function visibleSpeechIds(rows: readonly ChatDisplayItem[], scroller: HTMLElement | null): number[] {
  return rows.at(-1)?.speech ? visibleReplyIds(rows, scroller, rows.length - 1) : [];
}

/** A trailing tool trace, outgoing row or typing indicator isn't the reply. */
export function visibleReplyIds(rows: readonly ChatDisplayItem[], scroller: HTMLElement | null, index: number): number[] {
  const last = rows[index];
  if (!scroller || last?.role !== "assistant" || scroller.ownerDocument.visibilityState === "hidden" ||
    scroller.closest?.('[inert], [aria-hidden="true"]')) return [];
  const viewport = scroller.getBoundingClientRect();
  const top = Math.max(0, viewport.top);
  const bottom = Math.min(scroller.ownerDocument.defaultView?.innerHeight ?? viewport.bottom, viewport.bottom);
  const visible: number[] = [];
  for (let i = index; i >= 0 && visible.length < 3; i--) {
    const row = rows[i]!;
    if (i !== index && (!last.speech || row.role !== "assistant" || row.speech?.groupId !== last.speech.groupId || !sameResponseAuthor(row.author, last.author))) break;
    if (row.delivery || !Number.isSafeInteger(row.id) || row.id <= 0 || !isUserFacingAssistantMessage(row)) continue;
    // A merged row keeps its first content ID for navigation. Its last content
    // group must be visible before acknowledging a later publication in that row.
    const rect = scroller.querySelector<HTMLElement>(
      `[data-role="assistant"][data-message-id="${row.id}"], [data-merged-reply-ids~="${row.id}"]`,
    )?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0 && rect.right > viewport.left && rect.left < viewport.right
      && Math.min(rect.bottom, bottom) - Math.max(rect.top, top) >= Math.min(rect.height, 20)) visible.push(row.id);
  }
  return visible.reverse();
}
