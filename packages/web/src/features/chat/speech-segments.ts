import type { ChatDisplayItem, SpeechSegment } from "@kulo/protocol";
import { sameResponseAuthor } from "./chat-bubble-layout";

export const sameSpeechSegment = (a?: SpeechSegment, b?: SpeechSegment) =>
  a === b || Boolean(a && b && a.groupId === b.groupId && a.index === b.index && a.kind === b.kind);

/** A rendering hint for the user's next turn. It never advances the shared read cursor. */
export function visibleSpeechIds(rows: readonly ChatDisplayItem[], scroller: HTMLElement | null): number[] {
  const last = rows.at(-1);
  if (!scroller || !last?.speech || last.role !== "assistant" || scroller.ownerDocument.visibilityState === "hidden" ||
    scroller.closest?.('[inert], [aria-hidden="true"]')) return [];
  const viewport = scroller.getBoundingClientRect();
  const top = Math.max(0, viewport.top);
  const bottom = Math.min(scroller.ownerDocument.defaultView?.innerHeight ?? viewport.bottom, viewport.bottom);
  const visible: number[] = [];
  for (let i = rows.length - 1; i >= 0 && visible.length < 3; i--) {
    const row = rows[i]!;
    if (row.role !== "assistant" || row.speech?.groupId !== last.speech.groupId || !sameResponseAuthor(row.author, last.author)) break;
    if (!Number.isSafeInteger(row.id) || row.id <= 0) continue;
    const rect = scroller.querySelector<HTMLElement>(`[data-role="assistant"][data-message-id="${row.id}"]`)?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0 && rect.right > viewport.left && rect.left < viewport.right
      && Math.min(rect.bottom, bottom) - Math.max(rect.top, top) >= Math.min(rect.height, 20)) visible.push(row.id);
  }
  return visible.reverse();
}
