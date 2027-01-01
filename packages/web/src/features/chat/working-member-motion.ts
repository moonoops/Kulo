import { useLayoutEffect, useRef, type RefObject } from "react";
import { useReducedContentMotion } from "./message-motion";

type Box = { x: number; y: number; width: number; height: number };
const easing = "cubic-bezier(.22, .75, .2, 1)";

// Capture positions relative to the composer. Only structural changes need layout reads.
export function useWorkingMemberMotion(list: RefObject<HTMLDivElement | null>, exits: RefObject<HTMLDivElement | null>, layout: string) {
  const reduced = useReducedContentMotion();
  const previous = useRef(new Map<HTMLElement, Box>());
  const viewport = useRef({ height: 0, scroll: 0 });
  useLayoutEffect(() => {
    const row = list.current, overlay = exits.current;
    const open = row?.querySelector<HTMLElement>('.kulo-work-pill[data-open="true"]');
    if (row && open && row.scrollHeight > row.clientHeight) {
      const top = open.offsetTop - 4;
      const bottom = open.offsetTop + open.offsetHeight + 4;
      if (top < row.scrollTop) row.scrollTop = top;
      else if (bottom > row.scrollTop + row.clientHeight) row.scrollTop = bottom - row.clientHeight;
    }
    if (!row || !overlay || reduced || !row.animate) {
      previous.current.clear();
      overlay?.replaceChildren();
      return;
    }
    const before = previous.current;
    const after = new Map<HTMLElement, Box>();
    const bottom = row.clientHeight;
    const oldViewport = viewport.current;
    viewport.current = { height: bottom, scroll: row.scrollTop };
    for (const item of Array.from(row.children) as HTMLElement[]) {
      after.set(item, { x: item.offsetLeft, y: item.offsetTop - bottom, width: item.offsetWidth, height: item.offsetHeight });
    }
    previous.current = after;
    let exiting = false;
    for (const [item, box] of before) {
      const top = box.y - oldViewport.scroll;
      if (after.has(item) || top < -oldViewport.height || top + box.height > 0) continue;
      exiting = true;
      // Keep the live control out of the tab order as soon as the task is gone.
      const copy = item.cloneNode(true) as HTMLElement;
      for (const node of copy.querySelectorAll("[id]")) node.removeAttribute("id");
      Object.assign(copy.style, { position: "absolute", top: top + "px", left: box.x + "px", width: box.width + "px" });
      overlay.append(copy);
      const fade = copy.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(-3px)" }], { duration: 160, easing });
      fade.onfinish = fade.oncancel = () => copy.remove();
    }
    for (const [item, box] of after) {
      const old = before.get(item);
      if (!old) {
        item.animate([{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }],
          { duration: 255, delay: exiting ? 110 : 0, fill: "backwards", easing });
        continue;
      }
      if (box.x !== old.x || box.y !== old.y) {
        item.animate([{ transform: `translate(${old.x - box.x}px, ${old.y - box.y}px)` }, { transform: "none" }], { duration: 280, easing });
      }
      if (old.width !== box.width && box.width) {
        item.querySelector(".kulo-work-plate")?.animate(
          [{ transform: `scaleX(${old.width / box.width})` }, { transform: "none" }], { duration: 280, easing });
      }
    }
  }, [list, exits, layout, reduced]);
  return () => { viewport.current.scroll = list.current?.scrollTop ?? 0; };
}
