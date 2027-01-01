import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Drawer } from "@heroui/react";
import { useI18n } from "../../kulo-i18n";
import { clampPaneSize, PaneResizer, usePanePreference, type PaneBounds } from "./pane-resizer";

export const SETTINGS_RAIL_WIDTH_STORAGE_KEY = "kulo:settings-rail-width";
export const SETTINGS_RAIL_MIN_WIDTH = 320;
export const SETTINGS_RAIL_MAX_WIDTH = 912;
const NAVIGATION_WIDTH = 248;
const PANE_GAP = 10;
const PANE_INSETS = 20;
const MIN_MAIN_WIDTH = 360;

export const parseRailWidthPreference = (raw: unknown, min = SETTINGS_RAIL_MIN_WIDTH, max = SETTINGS_RAIL_MAX_WIDTH): number | null =>
  typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? clampPaneSize(raw, { min, max }) : null;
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
export function navigationBounds(workbenchWidth: number, minRightWidth: number, minMainWidth = MIN_MAIN_WIDTH): PaneBounds {
  const available = workbenchWidth - PANE_INSETS - PANE_GAP - minMainWidth - (minRightWidth ? minRightWidth + PANE_GAP : 0);
  return { min: 216, max: Math.max(216, Math.min(480, Math.floor(available))) };
}

export function computeRightRailBounds({ workbenchWidth, leftWidth, minWidth = SETTINGS_RAIL_MIN_WIDTH, maxWidth = SETTINGS_RAIL_MAX_WIDTH, minMainWidth = MIN_MAIN_WIDTH }: {
  workbenchWidth: number; leftWidth: number; minWidth?: number; maxWidth?: number; minMainWidth?: number;
}): PaneBounds {
  const min = Math.round(minWidth);
  const available = workbenchWidth - PANE_INSETS - PANE_GAP - (leftWidth ? leftWidth + PANE_GAP : 0);
  return { min, max: Math.max(min, Math.min(Math.round(maxWidth), Math.floor(available - minMainWidth))) };
}
export const defaultSettingsRailWidth = (workbenchWidth: number, bounds: PaneBounds): number =>
  clampPaneSize(Math.min(400, Math.max(340, Math.round(workbenchWidth * 0.28))), bounds);

export type WindowSizeClass = "expanded" | "medium" | "compact";
export interface WorkbenchRailResizeConfig {
  width: number | null; onWidthChange: (width: number | null) => void;
  minWidth?: number; maxWidth?: number; minMainWidth?: number; label?: string;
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
  const leftPaneId = useId();
  const rightPaneId = useId();
  const workbenchRef = useRef<HTMLDivElement>(null);
  const [showInlineLeft, showInlineRight] = [sizeClass !== "compact", sizeClass === "expanded"];
  const [leftVisible, rightVisible] = [showInlineLeft && !leftCollapsed, showInlineRight && !rightCollapsed];
  const rightResizable = Boolean(showInlineRight && rightResize);
  const nativeTitlebar = typeof navigator !== "undefined" && /\bElectron\/\d/.test(navigator.userAgent) && /Macintosh|Mac OS X/.test(navigator.userAgent);

  const [workbenchWidth, setWorkbenchWidth] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1440));
  const [savedLeft, saveLeft] = usePanePreference("kulo:navigation-width");
  const [dragLeft, setDragLeft] = useState<number | null>(null);
  const [dragRight, setDragRight] = useState<number | null>(null);
  const resizing = dragLeft !== null || dragRight !== null;

  useEffect(() => {
    const sync = () => {
      const measured = workbenchRef.current?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 0);
      if (measured > 0) setWorkbenchWidth(measured);
    };
    sync();
    const el = workbenchRef.current;
    const observer = typeof ResizeObserver !== "undefined" && el ? new ResizeObserver(sync) : null;
    observer?.observe(el!);
    window.addEventListener("resize", sync);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, []);

  // Keep the preferred widths intact when a smaller window temporarily constrains either pane.
  const minRight = rightVisible ? rightResize?.minWidth ?? (rightResize ? SETTINGS_RAIL_MIN_WIDTH : 280) : 0;
  const leftBounds = navigationBounds(workbenchWidth, minRight, rightResize?.minMainWidth);
  const leftWidth = clampPaneSize(dragLeft ?? savedLeft ?? NAVIGATION_WIDTH, leftBounds);
  const railBounds = computeRightRailBounds({
    workbenchWidth, leftWidth: leftVisible ? leftWidth : 0,
    minWidth: rightResize?.minWidth, maxWidth: rightResize?.maxWidth, minMainWidth: rightResize?.minMainWidth,
  });
  const rightWidth = clampPaneSize(dragRight ?? rightResize?.width ?? defaultSettingsRailWidth(workbenchWidth, railBounds), railBounds);
  const widths = {
    "--kulo-navigation-width": `${leftWidth}px`,
    "--kulo-rail-custom-width": rightResizable ? `${rightWidth}px` : undefined,
  } as CSSProperties;

  return (
    <div
      ref={workbenchRef} style={widths}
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
          <aside id={leftPaneId} aria-label={p.leftLabel} aria-hidden={leftCollapsed || undefined} inert={leftCollapsed} data-collapsed={leftCollapsed} className="kulo-workbench-navigation">
            <div className="kulo-workbench-panel-content">{p.leftContent}</div>
          </aside>
        )}
        {showInlineLeft && (
          <PaneResizer side="start" paneId={leftPaneId} label={t("调整侧栏宽度", "Resize sidebar width")}
            collapsed={leftCollapsed} bounds={leftBounds} size={leftWidth} resizing={dragLeft !== null}
            onPreview={setDragLeft} onChange={saveLeft} />
        )}
        <main className="kulo-workbench-main" tabIndex={-1}><div className="kulo-workbench-main-content">{p.centerContent}</div></main>
        {showInlineRight && rightResize && (
          <PaneResizer side="end" paneId={rightPaneId} label={rightResize.label ?? t("调整设置对话宽度", "Resize settings chat width")}
            collapsed={rightCollapsed} bounds={railBounds} size={rightWidth} resizing={dragRight !== null}
            onPreview={setDragRight} onChange={rightResize.onWidthChange} />
        )}
        {showInlineRight && (
          <aside id={rightResizable ? rightPaneId : undefined} aria-label={p.rightLabel} aria-hidden={rightCollapsed || undefined} inert={rightCollapsed} data-collapsed={rightCollapsed} className={settingsMode ? "kulo-workbench-rail kulo-workbench-settings-rail" : "kulo-workbench-rail"}>
            <div className={settingsMode ? "kulo-workbench-panel-content kulo-workbench-settings-content" : "kulo-workbench-panel-content"}>{p.rightContent}</div>
          </aside>
        )}
      </div>
      <WorkbenchDrawer open={!showInlineLeft && p.sheet === "left"} onClose={p.onCloseSheet} placement="left" contentClassName="max-w-[300px]" label={p.leftLabel} closeLabel={t("关闭导航", "Close navigation")} showHeading>{p.leftContent}</WorkbenchDrawer>
      <WorkbenchDrawer open={!showInlineRight && p.sheet === "right"} onClose={p.onCloseSheet} placement="right" contentClassName={settingsMode ? "w-full max-w-[420px]" : "max-w-[332px]"} label={p.rightLabel} closeLabel={settingsMode ? t("关闭设置对话", "Close settings chat") : t(`关闭${p.rightLabel}`, `Close ${p.rightLabel}`)} headerActions={p.rightHeaderActions}>{p.rightContent}</WorkbenchDrawer>
    </div>
  );
}
