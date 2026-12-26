import { Button, SearchField } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { translate as t } from "../../kulo-i18n";
import { driverName } from "./connection-access";
import { ConnectionIcon } from "./connection-icon";
import { actionBtn, loadingRow } from "./settings-shared-utils";

export type CatalogService = {
  name: string; app?: P.ConnectionApplicationView; preset?: P.McpPresetDefinition; candidate?: P.ConnectionCandidate;
};
type CatalogItem = CatalogService & { key: string; detail: string; driver?: string; disabled?: boolean; select?: () => void };
export type CatalogOptions = {
  applications: P.ConnectionApplicationView[]; presets: P.McpPresetDefinition[]; existingConnections: P.ConnectionRecordView[];
  vaultAvailable: boolean; connected: boolean; localHost: boolean;
  onSelectHealth?: () => void; onSelectHomeAssistant?: () => void; onSelectTelegram?: () => void; onSelectComposio?: () => void;
};

export const needsSignIn = (c: P.ConnectionCandidate) => !c.ready && ["gh", "lark-cli", "spark-mail"].includes(c.driverId);
export const candidateAccount = (c: P.ConnectionCandidate) => [c.accountLabel, c.driverId === "lark-cli" && c.profile !== c.accountLabel && c.profile].filter(Boolean).join(" · ");

export function filterAndRankMcpPresets(presets: readonly P.McpPresetDefinition[], rawQuery: string): P.McpPresetDefinition[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...presets];
  return presets
    .flatMap((preset, idx) => {
      const nameHit = `${preset.name}\0${preset.id}`.toLowerCase().includes(q);
      const metaHit = `${preset.description}\0${preset.category}`.toLowerCase().includes(q)
        || Boolean(preset.keywords?.some((kw) => kw.toLowerCase().includes(q)));
      return nameHit || metaHit ? [{ preset, rank: (preset.hostedAggregator ? 2 : 0) + (nameHit ? 0 : 1), idx }] : [];
    })
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((e) => e.preset);
}

export function catalogItems(p: CatalogOptions, candidates: P.ConnectionCandidate[], query: string) {
  const more: CatalogItem[] = [], found: CatalogItem[] = [];
  const q = query.trim().toLowerCase();
  const matches = (row: CatalogItem) => !q || [!row.candidate && row.key, row.name, row.detail, row.driver, row.app?.name, row.preset?.name, row.candidate?.profile,
    row.app?.id === "github" && "gh", row.app && "api", row.preset && "mcp"].some((s) => s && s.toLowerCase().includes(q));
  const tokenApp = (id: P.ConnectionApplicationId) => p.applications.find((a) => a.id === id && a.authentication === "token");
  const presetFor = (id: string) => p.presets.find((item) => item.id === `${id}-mcp`);
  const setup = (driver: string) => driver === "apple-health" ? p.onSelectHealth : driver === "home-assistant" ? p.onSelectHomeAssistant : undefined;
  const seen = (driver: P.DeviceConnectionDriver) => candidates.some((c) => c.driverId === driver);
  const bound = (driver: P.DeviceConnectionDriver) => p.existingConnections.some((c) => c.driverId === driver || c.appId === driver);
  for (const c of candidates) {
    const driver = c.driverId;
    const app = driver === "gh" ? tokenApp("github") : undefined;
    const preset = driver === "gh" ? presetFor("github") : undefined;
    const needsLogin = needsSignIn(c);
    const select = setup(driver);
    const special = driver === "apple-health" || driver === "home-assistant";
    const extra = needsLogin ? t("需先登录", "Sign in first") : driver === "gh" ? "GitHub CLI" : undefined;
    found.push({ key: c.id, name: driverName(driver), detail: [candidateAccount(c), c.deviceName, extra].filter(Boolean).join(" · "),
      driver, app, preset, candidate: c, select, disabled: special ? !select : needsLogin && !((app || preset) && p.vaultAvailable) });
  }
  for (const id of ["github", "figma"] as const) {
    if (id === "github" && seen("gh")) continue;
    const app = tokenApp(id), preset = presetFor(id);
    if (!app && !preset) continue;
    const name = app?.name ?? (id === "github" ? "GitHub" : "Figma");
    more.push({ key: id, name, app, preset, detail: [app && t("官方 API", "Official API"), preset && "MCP"].filter(Boolean).join(" · "), disabled: !p.vaultAvailable });
  }
  more.push({ key: "telegram tg", name: "Telegram", driver: "telegram", detail: t("通过 Bot 接收 Kulo 通知", "Receive Kulo notifications via a bot"),
    select: p.onSelectTelegram, disabled: !p.onSelectTelegram || !p.vaultAvailable });
  for (const driver of ["lark-cli", "messages", "mail", "macos-notifications", "spark-mail", "apple-health", "home-assistant"] as const) {
    if (seen(driver) || bound(driver)) continue;
    const select = setup(driver);
    const detail = driver === "apple-health" ? t("从 iPhone 同步健康数据", "Sync health data from iPhone")
      : driver === "home-assistant" ? t("连接智能家居设备", "Connect your smart home")
        : driver === "lark-cli" ? t("请先在已配对的电脑上登录 lark-cli", "Sign in to lark-cli on a paired computer first")
          : driver === "spark-mail" ? t("请先在已配对的电脑上登录 Spark Mail", "Sign in to Spark Mail on a paired computer first")
            : t("需要在线且支持此功能的 Mac", "Requires a compatible Mac online");
    more.push({ key: driver, name: driverName(driver), driver, detail, select, disabled: !select });
  }
  const services = more.filter(matches);
  for (const preset of filterAndRankMcpPresets(p.presets, query)) {
    if (preset.id === "github-mcp" || preset.id === "figma-mcp") continue;
    const detail = preset.hostedAggregator ? t("通过云端服务连接第三方应用", "Connect third-party apps through a cloud service") : preset.description;
    services.push({ key: preset.id, name: preset.name, detail, preset,
      select: preset.bootstrapMode === "composio" ? p.onSelectComposio : undefined,
      disabled: !p.vaultAvailable || (preset.bootstrapMode === "composio" && !p.onSelectComposio) });
  }
  return { found: found.filter(matches), services };
}

export function ConnectionCatalog(p: CatalogOptions & {
  candidates: P.ConnectionCandidate[]; loading: boolean; error: boolean; reload: () => void;
  query: string; setQuery: (query: string) => void; onSelect: (entry: CatalogService) => void;
}) {
  const { found, services } = catalogItems(p, p.candidates, p.query);
  const group = (title: string, rows: CatalogItem[]) => rows.length > 0 && <div className="flex min-w-0 flex-col gap-2">
    <span className="kulo-item-title">{title}</span>
    <div className="kulo-list-surface" role="group" aria-label={title}>
      {rows.map((r) => {
        const label = r.candidate ? `${r.name} · ${r.detail}` : r.name;
        return <div key={r.key} className="kulo-settings-list-row justify-between gap-3">
          <div className="kulo-connection-name min-w-0 flex-1">
            <ConnectionIcon appId={r.app?.id} driverId={r.driver} kind={r.preset ? "mcp" : undefined} mcpPresetId={r.preset?.id} mcpTransport="http" />
            <div className="kulo-connection-copy">
              <span className="kulo-item-title">{r.name}</span>
              <span className="kulo-item-description">{r.detail}</span>
            </div>
          </div>
          <Button size="sm" variant="secondary" isDisabled={!p.connected || r.disabled} aria-label={t(`连接 ${label}`, `Connect ${label}`)}
            onPress={r.select ?? (() => p.onSelect(r))}>{t("连接", "Connect")}</Button>
        </div>;
      })}
    </div>
  </div>;
  return <>
    <SearchField className="kulo-context-field" variant="secondary" aria-label={t("搜索应用或设备", "Search apps or devices")} value={p.query} onChange={p.setQuery} fullWidth>
      <SearchField.Group><SearchField.SearchIcon /><SearchField.Input autoFocus placeholder={t("搜索应用、账号或设备…", "Search apps, accounts or devices…")} /><SearchField.ClearButton aria-label={t("清空搜索", "Clear search")} /></SearchField.Group>
    </SearchField>
    <div className="scrollbar flex max-h-96 min-h-0 flex-col gap-4 overflow-y-auto">
      {p.loading && loadingRow(t("正在查找设备上的应用…", "Looking for apps on your devices…"))}
      {p.error && <StatusAlert status="warning" action={actionBtn(t("重试", "Retry"), p.reload)}>{t("未能查找设备上的应用。", "Unable to find apps on your devices.")}</StatusAlert>}
      {group(t("设备上已发现", "Found on devices"), found)}
      {group(t("更多服务", "More services"), services)}
      {!p.loading && !found.length && !services.length && <div className="kulo-table-empty-state">{t("未找到匹配的连接", "No matching connections")}</div>}
    </div>
  </>;
}
