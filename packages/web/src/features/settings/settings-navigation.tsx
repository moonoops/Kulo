import { useEffect, useState } from "react";
import { Button, SearchField } from "@heroui/react";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { findSettingsPages, pageTitle, SETTINGS_GROUPS, SETTINGS_PAGES, type SettingsPage } from "./settings-pages";

export function SettingsNavigation({ page, onSelect }: { page: SettingsPage; onSelect: (page: SettingsPage) => void }) {
  const { t, language } = useI18n();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<string>(SETTINGS_PAGES[page][0]);
  useEffect(() => { setExpanded(SETTINGS_PAGES[page][0]); setQuery(""); }, [page]);
  const results = findSettingsPages(query);
  const search = t("搜索设置", "Search settings");
  const row = (id: SettingsPage) => (
    <Button key={id} size="sm" variant={id === page ? "secondary" : "ghost"} aria-current={id === page ? "page" : undefined}
      className="kulo-settings-navigation-item w-full shrink-0 justify-start px-3" onPress={() => onSelect(id)}>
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
    <nav className="scrollbar flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto" aria-label={t("设置模块", "Settings sections")}>
      {query.trim() ? results.length ? results.map(row) : <p role="status" className="kulo-settings-empty">{t("没有匹配的设置", "No matching settings")}</p>
        : SETTINGS_GROUPS.map((group) => {
          const open = expanded === group.id;
          return (
            <div key={group.id} className="flex min-w-0 flex-col gap-1">
              <Button variant="ghost" className="kulo-settings-navigation-item w-full justify-start gap-2 px-3"
                aria-expanded={open} onPress={() => setExpanded(open ? "" : group.id)}>
                <KuloIcon name={group.icon} size={18} />
                <span className="min-w-0 flex-1 truncate text-left">{t(group.zh, group.en)}</span>
                <KuloIcon name={open ? "chevron-down" : "chevron-right"} size={16} />
              </Button>
              {open && <div className="flex min-w-0 flex-col gap-1 pl-5">{results.filter((id) => SETTINGS_PAGES[id][0] === group.id).map(row)}</div>}
            </div>
          );
        })}
    </nav>
  </>;
}
