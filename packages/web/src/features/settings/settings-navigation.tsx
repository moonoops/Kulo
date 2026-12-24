import { useEffect, useState } from "react";
import { Button, SearchField } from "@heroui/react";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { findSettingsPages, pageIcon, pageTitle, SETTINGS_GROUPS, SETTINGS_PAGES, type SettingsPage } from "./settings-pages";

export function SettingsNavigation({ page, onSelect }: { page: SettingsPage; onSelect: (page: SettingsPage) => void }) {
  const { t, language } = useI18n();
  const [query, setQuery] = useState("");
  useEffect(() => { setQuery(""); }, [page]);
  const results = findSettingsPages(query);
  const search = t("搜索设置", "Search settings");
  const selected = page === "assistantProfile" && !query.trim() ? "roles" : page;
  const row = (id: SettingsPage) => (
    <Button key={id} size="sm" variant={id === selected ? "secondary" : "ghost"} aria-current={id === selected ? "page" : undefined}
      className="kulo-settings-navigation-item w-full shrink-0 justify-start gap-2 px-3" onPress={() => onSelect(id)}>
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
    <nav className="scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-1" aria-label={t("设置模块", "Settings sections")}>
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
