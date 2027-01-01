import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, SearchField } from "@heroui/react";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { findSettingsPages, pageIcon, pageTitle, SETTINGS_GROUPS, SETTINGS_PAGES, type SettingsPage } from "./settings-pages";

const useIsoLayout = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface NavPillRect {
  left: number;
  top: number;
  width: number;
  height: number;
  animate: boolean;
}

export function SettingsNavigation({ page, onSelect, onPreloadPage }: {
  page: SettingsPage;
  onSelect: (page: SettingsPage) => void;
  onPreloadPage?: (page: SettingsPage) => void;
}) {
  const { t, language } = useI18n();
  const [query, setQuery] = useState("");
  const navRef = useRef<HTMLElement>(null);
  const hadPillRef = useRef(false);
  const [pill, setPill] = useState<NavPillRect | null>(null);
  useEffect(() => { setQuery(""); }, [page]);
  const results = findSettingsPages(query);
  const search = t("搜索设置", "Search settings");
  const selected = page;

  const measurePill = useCallback((allowAnimate: boolean) => {
    const nav = navRef.current;
    if (!nav) return;
    const active = nav.querySelector<HTMLElement>('.kulo-settings-navigation-item[aria-current="page"]');
    if (!active) {
      hadPillRef.current = false;
      setPill(null);
      return;
    }
    const navRect = nav.getBoundingClientRect();
    const btnRect = active.getBoundingClientRect();
    if (!btnRect.width || !btnRect.height) return;
    const next: NavPillRect = {
      left: Math.round(btnRect.left - navRect.left + nav.scrollLeft),
      top: Math.round(btnRect.top - navRect.top + nav.scrollTop),
      width: Math.round(btnRect.width),
      height: Math.round(btnRect.height),
      animate: allowAnimate && hadPillRef.current,
    };
    hadPillRef.current = true;
    setPill((cur) => (
      cur && cur.left === next.left && cur.top === next.top && cur.width === next.width && cur.height === next.height && cur.animate === next.animate
        ? cur
        : next
    ));
  }, []);

  useIsoLayout(() => {
    measurePill(true);
  }, [selected, query, language, measurePill]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(() => measurePill(false));
    obs.observe(nav);
    return () => obs.disconnect();
  }, [measurePill]);

  const row = (id: SettingsPage) => (
    <Button key={id} size="sm" variant={id === selected ? "secondary" : "ghost"} aria-current={id === selected ? "page" : undefined}
      className="kulo-settings-navigation-item w-full shrink-0 justify-start gap-2 px-3"
      onHoverStart={() => onPreloadPage?.(id)} onFocus={() => onPreloadPage?.(id)} onPress={() => onSelect(id)}>
      <KuloIcon name={pageIcon(id)} size={18} />
      <span className="truncate">{pageTitle(id, language)}</span>
    </Button>
  );
  return <>
    <SearchField variant="secondary" className="kulo-context-field kulo-navigation-search" aria-label={search} value={query} onChange={setQuery} fullWidth>
      <SearchField.Group>
        <SearchField.SearchIcon /><SearchField.Input placeholder={search} />
        <SearchField.ClearButton aria-label={t("清空设置搜索", "Clear settings search")} />
      </SearchField.Group>
    </SearchField>
    <nav
      ref={navRef}
      className="kulo-settings-nav scrollbar relative flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-1"
      data-pill-ready={pill ? "true" : undefined}
      data-pill-animate={pill?.animate ? "true" : undefined}
      aria-label={t("设置模块", "Settings sections")}
    >
      <span
        aria-hidden="true"
        className="kulo-settings-nav-pill"
        style={pill ? { transform: `translate3d(${pill.left}px, ${pill.top}px, 0)`, width: `${pill.width}px`, height: `${pill.height}px` } : undefined}
      />
      {query.trim() ? results.length ? <div className="flex min-w-0 flex-col gap-1">{results.map(row)}</div>
        : <p role="status" className="kulo-settings-empty">{t("没有匹配的设置", "No matching settings")}</p>
        : SETTINGS_GROUPS.map((group) => {
          const items = results.filter((id) => SETTINGS_PAGES[id][0] === group.id);
          const headingId = `kulo-settings-group-${group.id}`;
          return (
            <div key={group.id} role="group" aria-labelledby={headingId} className="flex min-w-0 flex-col gap-1">
              <p id={headingId} className="m-0 px-3 py-1 text-xs font-medium text-muted">{t(group.zh, group.en)}</p>
              {items.map(row)}
            </div>
          );
        })}
    </nav>
  </>;
}
