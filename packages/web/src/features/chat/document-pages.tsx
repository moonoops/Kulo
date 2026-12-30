import { Button } from "@heroui/react";
import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { translate as tr } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { resetPdfPageScroll } from "./office-preview-shell";
import "./document-pages.css";

function canScroll(el: HTMLElement, horizontal: boolean, delta: number) {
  const offset = horizontal ? el.scrollLeft : el.scrollTop;
  const end = horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
  return delta < 0 ? offset > 1 : offset < end - 1;
}

export function DocumentPages({ kind, page, total, onPage, label, controls, children }: {
  kind: "pdf" | "pptx" | "docx"; page: number; total: number; onPage: (n: number) => void;
  label: string; controls?: ReactNode; children: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const previous = useRef(page);
  const wheel = useRef({ at: 0, distance: 0, turned: false });
  useLayoutEffect(() => {
    resetPdfPageScroll(viewport.current, previous.current, page);
    previous.current = page;
  }, [page]);

  const turn = useCallback((next: number) => {
    const el = viewport.current;
    if (!el || next === page || next < 1 || next > total) return;
    el.dataset.turn = next < page ? "back" : "forward";
    el.style.setProperty("--kulo-last-page-height", el.clientHeight + "px");
    // Keep keyboard navigation inside the reader when a link unmounts or a pager button becomes disabled.
    const active = document.activeElement;
    if (el.contains(active) || ((next === 1 || next === total) && el.parentElement?.contains(active))) {
      el.focus({ preventScroll: true });
    }
    onPage(next);
  }, [page, total, onPage]);

  useEffect(() => {
    const el = viewport.current;
    if (!el || total < 2) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.cancelable || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      const delta = horizontal ? e.deltaX : e.deltaY;
      if (!delta) return;
      const g = wheel.current;
      if (e.timeStamp - g.at > 160 || g.distance * delta < 0) {
        g.distance = 0;
        g.turned = false;
      }
      g.at = e.timeStamp;
      const next = page + Math.sign(delta);
      if (next < 1 || next > total) return;
      // A single trackpad flick can emit dozens of events. Consume its tail only if another page exists.
      if (g.turned) return e.preventDefault();
      const table = e.target instanceof Element ? e.target.closest<HTMLElement>(".kulo-office-table-scroll") : null;
      if (canScroll(el, horizontal, delta) || (table && canScroll(table, horizontal, delta))) {
        g.distance = 0;
        return;
      }
      e.preventDefault();
      g.distance += delta;
      if (e.deltaMode === 0 && Math.abs(g.distance) < 36) return;
      g.turned = true;
      turn(next);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [page, total, turn]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return;
    const next = page + (e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0);
    if (next < 1 || next > total || next === page) return;
    e.preventDefault();
    turn(next);
  };
  return (
    <div className="kulo-document-pages" data-paged={kind} onKeyDown={onKeyDown}>
      <div ref={viewport} className="kulo-document-scroll scrollbar" role="region" aria-label={label}
        aria-keyshortcuts={total > 1 ? "ArrowLeft ArrowRight" : undefined} tabIndex={0}
        onAnimationEnd={(e) => { if (e.animationName === "kulo-document-turn") delete e.currentTarget.dataset.turn; }}>
        <div key={page} className="kulo-document-sheet">{children}</div>
      </div>
      {(total > 1 || controls) && (
        <div className={`kulo-document-pager kulo-${kind}-toolbar`} role="group" aria-label={tr("阅读工具", "Reading controls")}>
          {controls}
          {total > 1 && (
            <div className="kulo-document-page-buttons">
              <Button size="sm" variant="ghost" isIconOnly aria-label={tr("上一页", "Previous page")} isDisabled={page <= 1} onPress={() => turn(page - 1)}>
                <KuloIcon name="chevron-right" className="rotate-180" size={16} />
              </Button>
              <span className="whitespace-nowrap text-xs tabular-nums" aria-live="polite" aria-atomic="true">
                <span aria-hidden="true">{page} / {total}</span>
                <span className="sr-only">{tr(`第 ${page} 页，共 ${total} 页`, `Page ${page} of ${total}`)}</span>
              </span>
              <Button size="sm" variant="ghost" isIconOnly aria-label={tr("下一页", "Next page")} isDisabled={page >= total} onPress={() => turn(page + 1)}>
                <KuloIcon name="chevron-right" size={16} />
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
