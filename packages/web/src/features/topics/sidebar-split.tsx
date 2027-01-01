import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Separator } from "@heroui/react";
import { useI18n } from "../../kulo-i18n";
import { clampPaneSize, PaneResizer, usePanePreference } from "../shell/pane-resizer";

export function SidebarSplit({ agents, children }: { agents: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  const id = useId();
  const upper = useRef<HTMLDivElement>(null);
  const lower = useRef<HTMLDivElement>(null);
  const [saved, saveRatio] = usePanePreference("kulo:sidebar-agent-ratio");
  const ratio = saved !== null && saved < 1 ? saved : null;
  const [drag, setDrag] = useState<number | null>(null);
  const [layout, setLayout] = useState({ available: 0, sidebar: 0, current: 0, min: 0, max: 0 });
  const hasAgents = Boolean(agents);
  const automatic = ratio === null && drag === null;

  useLayoutEffect(() => {
    const list = upper.current;
    const topics = lower.current;
    const split = list?.parentElement;
    const sidebar = split?.parentElement;
    if (!list || !topics || !split || !sidebar) return;
    const measure = () => {
      // Only the lists share space. Call controls, the updater and the footer stay outside.
      const available = list.clientHeight + topics.clientHeight;
      const min = parseFloat(getComputedStyle(list).minHeight) || 0;
      const minTopics = parseFloat(getComputedStyle(topics).minHeight) || 0;
      const max = Math.max(min, available - minTopics);
      setLayout({ available, min, max, sidebar: sidebar.clientHeight, current: list.clientHeight });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(sidebar);
    observer.observe(split);
    if (automatic) observer.observe(list);
    return () => observer.disconnect();
  }, [hasAgents, automatic]);

  const height = automatic ? undefined : clampPaneSize(drag ?? (ratio ?? 0) * layout.available, layout);
  const maxHeight = automatic ? Math.min(layout.sidebar * 0.35, layout.max) : undefined;

  return <div className="kulo-sidebar-lists flex flex-1 flex-col" data-split={hasAgents || undefined} data-resizing={drag !== null || undefined}>
    {hasAgents && (
      <div ref={upper} id={id} className="kulo-sidebar-agents flex flex-col" style={{ height, maxHeight }}>
        {agents}
      </div>
    )}
    {hasAgents ? (
      <PaneResizer side="top" paneId={id} label={t("调整 Agent 列表高度", "Resize agent list height")}
        size={height ?? clampPaneSize(layout.current, layout)} bounds={layout} resizing={drag !== null}
        onPreview={setDrag} onChange={value => saveRatio(value === null ? null : value / layout.available)} />
    ) : <Separator className="mb-2" />}
    <div ref={lower} className="kulo-sidebar-topics flex flex-1 flex-col gap-2">{children}</div>
  </div>;
}
