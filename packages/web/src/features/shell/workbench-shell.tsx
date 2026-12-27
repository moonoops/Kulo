import {
  useCallback, useEffect, useId, useRef, useState,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react";
import { Drawer } from "@heroui/react";
import { useI18n } from "../../kulo-i18n";
import { listenAll } from "../chat/message-motion";

export const SETTINGS_RAIL_WIDTH_STORAGE_KEY = "kulo:settings-rail-width";
export const SETTINGS_RAIL_MIN_WIDTH = 320;
export const SETTINGS_RAIL_MAX_WIDTH = 912;
export const RESIZE_KEYBOARD_STEP = 24;
export const RESIZE_KEYBOARD_LARGE_STEP = 64;
export interface RailWidthBounds { min: number; max: number }

export function clampRailWidth(width: number, bounds: RailWidthBounds): number {
  const min = Math.round(bounds.min);
  return Math.min(Math.max(min, Math.round(bounds.max)), Math.max(min, Math.round(width)));
}
export const parseRailWidthPreference = (raw: unknown, min = SETTINGS_RAIL_MIN_WIDTH, max = SETTINGS_RAIL_MAX_WIDTH): number | null =>
  typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? clampRailWidth(raw, { min, max }) : null;
export function readSettingsRailWidth(): number | null {
  try {
    const raw = localStorage.getItem(SETTINGS_RAIL_WIDTH_STORAGE_KEY);
    return raw === null ? null : parseRailWidthPreference(JSON.parse(raw));
  } catch {
    return null;
  }
}
export function writeSettingsRailWidth(width: number | null): void {
  try {
    const normalized = width === null ? null : parseRailWidthPreference(width);
    if (normalized === null) localStorage.removeItem(SETTINGS_RAIL_WIDTH_STORAGE_KEY);
    else localStorage.setItem(SETTINGS_RAIL_WIDTH_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // ignore
  }
}
export function computeRightRailBounds({ workbenchWidth, leftVisible, minWidth = SETTINGS_RAIL_MIN_WIDTH, maxWidth = SETTINGS_RAIL_MAX_WIDTH, minMainWidth = 360 }: {
  workbenchWidth: number; leftVisible: boolean; minWidth?: number; maxWidth?: number; minMainWidth?: number;
}): RailWidthBounds {
  const min = Math.round(minWidth);
  const available = Math.max(0, workbenchWidth - (30 + (leftVisible ? 258 : 0)));
  return { min, max: Math.max(min, Math.min(Math.max(min, Math.round(maxWidth)), Math.floor(available - minMainWidth))) };
}
export const defaultSettingsRailWidth = (workbenchWidth: number, bounds: RailWidthBounds): number =>
  clampRailWidth(Math.min(400, Math.max(340, Math.round(workbenchWidth * 0.28))), bounds);
export function stepRailWidth(currentWidth: number, key: string, shiftKey: boolean, bounds: RailWidthBounds, rtl = false): number | "reset" | null {
  const delta = (shiftKey ? RESIZE_KEYBOARD_LARGE_STEP : RESIZE_KEYBOARD_STEP) * (rtl ? -1 : 1);
  if (key === "ArrowLeft") return clampRailWidth(currentWidth + delta, bounds);
  if (key === "ArrowRight") return clampRailWidth(currentWidth - delta, bounds);
  if (key === "Home") return rtl ? bounds.min : bounds.max;
  if (key === "End") return rtl ? bounds.max : bounds.min;
  return key === "Enter" ? "reset" : null;
}

export type WindowSizeClass = "expanded" | "medium" | "compact";
export interface WorkbenchRailResizeConfig {
  width: number | null; onWidthChange: (width: number | null) => void;
  minWidth?: number; maxWidth?: number; minMainWidth?: number; label?: string;
}
interface ResizeDrag {
  pointerId: number; startX: number; startWidth: number; latestWidth: number;
  moved: boolean; rtl: boolean; target: HTMLDivElement; cleanup: () => void;
}

function WorkbenchDrawer(p: {
  open: boolean; onClose: () => void; placement: "left" | "right"; contentClassName: string;
  label: string; closeLabel: string; headerActions?: ReactNode; showHeading?: boolean; children: ReactNode;
}) {
  const onOpenChange = (next: boolean) => void (!next && p.onClose());
  return (
    <Drawer isOpen={p.open} onOpenChange={onOpenChange}>
      <Drawer.Backdrop isOpen={p.open} onOpenChange={onOpenChange}>
        <Drawer.Content placement={p.placement} className={p.contentClassName}>
          <Drawer.Dialog data-kulo-overlay="workbench-drawer" aria-label={p.label} className="flex h-full flex-col">
            <div className={p.showHeading ? "mb-2 flex items-center justify-between" : "mb-2 flex shrink-0 items-center justify-end gap-2"}>
              <Drawer.Heading className={p.showHeading ? "font-semibold text-muted" : "sr-only"}>{p.label}</Drawer.Heading>
              {p.open ? p.headerActions : null}
              <Drawer.CloseTrigger className={p.showHeading ? undefined : "static"} aria-label={p.closeLabel} />
            </div>
            <Drawer.Body className="min-h-0 flex-1 overflow-hidden p-0">{p.children}</Drawer.Body>
          </Drawer.Dialog>
        </Drawer.Content>
      </Drawer.Backdrop>
    </Drawer>
  );
}

export interface WorkbenchShellProps {
  sizeClass: WindowSizeClass; leftCollapsed: boolean; rightCollapsed: boolean; sheet: "left" | "right" | undefined;
  onCloseSheet: () => void; leftLabel: string; rightLabel: string; leftControl: ReactNode; titlebarContent: ReactNode;
  rightHeaderActions?: ReactNode; rightControl: ReactNode; leftContent: ReactNode; centerContent: ReactNode;
  rightContent: ReactNode; settingsMode?: boolean; rightResize?: WorkbenchRailResizeConfig;
}

export function WorkbenchShell(p: WorkbenchShellProps) {
  const { sizeClass, leftCollapsed, rightCollapsed, settingsMode = false, rightResize } = p;
  const { t } = useI18n();
  const rightPaneId = useId();
  const workbenchRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const dragRef = useRef<ResizeDrag | null>(null);
  const [showInlineLeft, showInlineRight] = [sizeClass !== "compact", sizeClass === "expanded"];
  const [leftVisible, rightVisible] = [showInlineLeft && !leftCollapsed, showInlineRight && !rightCollapsed];
  const rightResizable = Boolean(showInlineRight && rightResize);
  const nativeTitlebar = typeof navigator !== "undefined" && /\bElectron\/\d/.test(navigator.userAgent) && /Macintosh|Mac OS X/.test(navigator.userAgent);

  const [workbenchWidth, setWorkbenchWidth] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1440));
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const resizing = dragWidth !== null;

  useEffect(() => {
    const sync = () => {
      const measured = workbenchRef.current?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 0);
      if (measured > 0) setWorkbenchWidth(measured);
    };
    sync();
    const el = workbenchRef.current;
    const observer = typeof ResizeObserver !== "undefined" && el ? new ResizeObserver(sync) : null;
    observer?.observe(el!);
    const unbind = listenAll([[window, "resize", sync]]);
    return () => {
      observer?.disconnect();
      unbind();
    };
  }, []);

  const railBounds = computeRightRailBounds({ workbenchWidth, leftVisible, minWidth: rightResize?.minWidth, maxWidth: rightResize?.maxWidth, minMainWidth: rightResize?.minMainWidth });
  const liveRef = useRef({ railBounds, rightResize });
  liveRef.current = { railBounds, rightResize };

  const cancelDrag = useCallback(() => {
    const s = dragRef.current;
    if (!s) return;
    dragRef.current = null;
    s.cleanup();
    try {
      if (s.target.hasPointerCapture?.(s.pointerId)) s.target.releasePointerCapture(s.pointerId);
    } catch {
      // ignore
    }
    setDragWidth(null);
  }, []);
  useEffect(() => void ((!rightResizable || rightCollapsed) && cancelDrag()), [rightResizable, rightCollapsed, cancelDrag]);
  useEffect(() => cancelDrag, [cancelDrag]);

  const displayedRightWidth = !rightResizable ? null : dragWidth !== null ? clampRailWidth(dragWidth, railBounds) : rightResize?.width != null ? clampRailWidth(rightResize.width, railBounds) : null;
  const ariaRightWidth = displayedRightWidth ?? defaultSettingsRailWidth(workbenchWidth, railBounds);
  const isRtl = (el: HTMLElement) => typeof getComputedStyle === "function" && getComputedStyle(el).direction === "rtl";
  const measuredRail = () => {
    const w = railRef.current?.getBoundingClientRect().width;
    return w && w > 0 ? w : null;
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!rightResizable || rightCollapsed || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.preventDefault();
    cancelDrag();
    const target = event.currentTarget;
    const w = measuredRail();
    const startWidth = w ? clampRailWidth(w, liveRef.current.railBounds) : ariaRightWidth;
    try {
      target.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
    const finish = (commit: boolean) => {
      const s = dragRef.current;
      if (!s) return;
      const finalWidth = commit && s.moved ? s.latestWidth : null;
      cancelDrag();
      if (finalWidth !== null) liveRef.current.rightResize?.onWidthChange(finalWidth);
    };
    const cleanup = listenAll([
      [window, "pointermove", ((e: PointerEvent) => {
        const s = dragRef.current;
        if (!s || e.pointerId !== s.pointerId) return;
        const delta = s.rtl ? e.clientX - s.startX : s.startX - e.clientX;
        if (!s.moved && Math.abs(delta) < 1) return;
        const next = clampRailWidth(s.startWidth + delta, liveRef.current.railBounds);
        Object.assign(s, { moved: true, latestWidth: next });
        setDragWidth(next);
      }) as EventListener],
      [window, "pointerup", ((e: PointerEvent) => void (dragRef.current?.pointerId === e.pointerId && finish(true))) as EventListener],
      [window, "pointercancel", ((e: PointerEvent) => void (dragRef.current?.pointerId === e.pointerId && finish(false))) as EventListener],
      [window, "blur", () => finish(false)],
      [document, "keydown", ((e: KeyboardEvent) => {
        if (e.key !== "Escape" || !dragRef.current) return;
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }) as EventListener, true],
    ]);
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth, latestWidth: startWidth, moved: false, rtl: isRtl(target), target, cleanup };
    setDragWidth(startWidth);
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!rightResizable || rightCollapsed || !rightResize) return;
    const w = measuredRail();
    const next = stepRailWidth(displayedRightWidth ?? (w ? Math.round(w) : ariaRightWidth), event.key, event.shiftKey, railBounds, isRtl(event.currentTarget));
    if (next === null) return;
    event.preventDefault();
    rightResize.onWidthChange(next === "reset" ? null : next);
  };

  return (
    <div
      ref={workbenchRef} style={displayedRightWidth !== null ? ({ "--kulo-rail-custom-width": `${displayedRightWidth}px` } as CSSProperties) : undefined}
      className="kulo-workbench" data-layout={settingsMode ? "settings" : "conversation"} data-native-titlebar={nativeTitlebar || undefined}
      data-left-visible={leftVisible} data-right-visible={rightVisible} data-resizing={resizing || undefined}
    >
      <header className="kulo-window-titlebar" aria-label={t("窗口工具栏", "Window toolbar")}>
        <div className="kulo-window-navigation-control">{p.leftControl}</div>
        {p.titlebarContent}
        {(rightVisible || p.rightControl) && <div className="kulo-window-rail-control">{rightVisible ? p.rightHeaderActions : null}{p.rightControl}</div>}
      </header>
      <div className="kulo-workbench-panes">
        {showInlineLeft && (
          <aside aria-label={p.leftLabel} aria-hidden={leftCollapsed || undefined} inert={leftCollapsed} data-collapsed={leftCollapsed} className="kulo-workbench-navigation">
            <div className="kulo-workbench-panel-content">{p.leftContent}</div>
          </aside>
        )}
        <main className="kulo-workbench-main" tabIndex={-1}><div className="kulo-workbench-main-content">{p.centerContent}</div></main>
        {rightResizable && (
          <div
            role="separator" aria-orientation="vertical" aria-label={rightResize?.label ?? t("调整设置对话宽度", "Resize settings chat width")}
            aria-controls={rightPaneId} aria-valuemin={railBounds.min} aria-valuemax={railBounds.max} aria-valuenow={ariaRightWidth}
            aria-hidden={rightCollapsed || undefined} inert={rightCollapsed} tabIndex={rightCollapsed ? -1 : 0}
            data-collapsed={rightCollapsed} data-resizing={resizing || undefined} className="kulo-workbench-resizer"
            onPointerDown={handleResizePointerDown} onKeyDown={handleResizeKeyDown}
            onDoubleClick={() => {
              if (!rightResizable || rightCollapsed || !rightResize) return;
              cancelDrag();
              rightResize.onWidthChange(null);
            }}
          />
        )}
        {showInlineRight && (
          <aside id={rightResizable ? rightPaneId : undefined} ref={railRef} aria-label={p.rightLabel} aria-hidden={rightCollapsed || undefined} inert={rightCollapsed} data-collapsed={rightCollapsed} className={settingsMode ? "kulo-workbench-rail kulo-workbench-settings-rail" : "kulo-workbench-rail"}>
            <div className={settingsMode ? "kulo-workbench-panel-content kulo-workbench-settings-content" : "kulo-workbench-panel-content"}>{p.rightContent}</div>
          </aside>
        )}
      </div>
      <WorkbenchDrawer open={!showInlineLeft && p.sheet === "left"} onClose={p.onCloseSheet} placement="left" contentClassName="max-w-[300px]" label={p.leftLabel} closeLabel={t("关闭导航", "Close navigation")} showHeading>{p.leftContent}</WorkbenchDrawer>
      <WorkbenchDrawer open={!showInlineRight && p.sheet === "right"} onClose={p.onCloseSheet} placement="right" contentClassName={settingsMode ? "w-full max-w-[420px]" : "max-w-[332px]"} label={p.rightLabel} closeLabel={settingsMode ? t("关闭设置对话", "Close settings chat") : t(`关闭${p.rightLabel}`, `Close ${p.rightLabel}`)} headerActions={p.rightHeaderActions}>{p.rightContent}</WorkbenchDrawer>
    </div>
  );
}
