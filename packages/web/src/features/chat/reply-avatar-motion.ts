import type { RefCallback } from "react";

export interface ReplyAvatarMotion {
  follow: RefCallback<HTMLDivElement>;
  finish: RefCallback<HTMLDivElement>;
}

/** The live row and the saved message are separate DOM trees. Carry just the
 * last position and any unfinished travel across that handoff. */
export function createReplyAvatarMotion(): ReplyAvatarMotion {
  let last: { height: number; bottom: number } | undefined;
  let carry = 0;

  function attach(row: HTMLDivElement | null, final: boolean) {
    if (!row || typeof ResizeObserver === "undefined") return;
    const avatar = row.querySelector<HTMLElement>(".kulo-chat-row-avatar:not([data-spacer])");
    if (!avatar || typeof avatar.animate !== "function") return;
    let animation: Animation | undefined;
    let offset = 0;
    const remaining = () => offset * (1 - (animation?.effect?.getComputedTiming().progress ?? 1));
    const observer = new ResizeObserver(([entry]) => {
      if (final) observer.disconnect();
      if (!entry || !row.isConnected) return;
      const before = last;
      const { height, bottom } = row.getBoundingClientRect();
      last = { height, bottom };
      if (!before || !height || !before.height) {
        carry = 0;
        return;
      }

      // A pinned transcript scrolls up as the bubble grows. Only compensate
      // for the visible part of that growth, never for scrolling itself.
      const growth = height - before.height;
      const moved = bottom - before.bottom;
      const shift = Math.sign(growth) === Math.sign(moved)
        ? Math.sign(moved) * Math.min(Math.abs(growth), Math.abs(moved)) : 0;
      if (!shift && !carry) return;
      const scale = entry.contentRect.height / height;
      offset = remaining() + carry - shift * scale;
      carry = 0;
      animation?.cancel();
      if (Math.abs(offset) < 1 || document.hidden) return;
      // Don't fly across the whole viewport after a large recovery snapshot.
      offset = Math.max(-80, Math.min(80, offset));
      animation = avatar.animate([{ translate: `0 ${offset}px` }, { translate: "0 0" }],
        { duration: 200, easing: "cubic-bezier(.22,.65,.33,1)" });
    });
    observer.observe(row);
    return () => {
      observer.disconnect();
      // Strict Mode can detach and reattach the final row before its first
      // resize notification. Don't erase the live row's unfinished motion.
      if (animation) carry = remaining();
      animation?.cancel();
    };
  }

  return { follow: row => attach(row, false), finish: row => attach(row, true) };
}
