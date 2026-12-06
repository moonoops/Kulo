import { useCallback, useState } from "react";
import { Button, ProgressBar, Spinner } from "@heroui/react";
import type { UsageCapsConfig, UsageCapsScope, UsageCapsSnapshot } from "@kulo/protocol";
import { SelectField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError, useAbortableResource } from "../../lib/async-hooks";
import { HelpTip } from "./model-selection-fields";
import { SettingsList, SettingsNumberField, SettingsSection } from "./settings-layout";

const fmtTokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);

function primaryProgress(snapshot: UsageCapsSnapshot): { pct: number; label: string } | null {
  const { config: c, today, week } = snapshot;
  if (!c.enabled) return null;
  const rows: Array<[number, number | null, (v: number) => string]> = [
    [today.totalTokens, c.dailyTokenLimit, fmtTokens],
    [today.costUsd, c.dailyCostUsdLimit, (v) => `$${v.toFixed(2)}`],
    [week.totalTokens, c.weeklyTokenLimit, fmtTokens],
    [week.costUsd, c.weeklyCostUsdLimit, (v) => `$${v.toFixed(2)}`],
  ];
  return rows
    .filter((row): row is [number, number, (v: number) => string] => Boolean(row[1]))
    .map(([used, limit, fmt]) => ({ pct: Math.min(100, Math.round((used / limit) * 100)), label: `${fmt(used)} / ${fmt(limit)}` }))
    .sort((a, b) => b.pct - a.pct)[0] ?? null;
}

export function UsageCapsSection() {
  const { t } = useI18n();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dailyK, setDailyK] = useState(1000);
  const [weeklyK, setWeeklyK] = useState(0);
  const [dailyCost, setDailyCost] = useState(0);

  const syncDrafts = useCallback((next: UsageCapsSnapshot) => {
    setDailyK(next.config.dailyTokenLimit ? Math.round(next.config.dailyTokenLimit / 1000) : 0);
    setWeeklyK(next.config.weeklyTokenLimit ? Math.round(next.config.weeklyTokenLimit / 1000) : 0);
    setDailyCost(next.config.dailyCostUsdLimit ?? 0);
  }, []);

  const { data: snapshot, setData: setSnapshot, loading, error: loadError, reload } = useAbortableResource(
    (signal) => kuloRest.getUsageCaps(signal), [],
    { fallbackError: t("加载后台额度配置失败", "Failed to load background usage caps"), onSuccess: syncDrafts },
  );

  const persist = async (patch: Partial<UsageCapsConfig>) => {
    if (!snapshot) return;
    setSaving(true);
    setSaveError(null);
    const nextConfig: UsageCapsConfig = { ...snapshot.config, ...patch };
    if (nextConfig.enabled && !nextConfig.dailyTokenLimit && !nextConfig.weeklyTokenLimit && !nextConfig.dailyCostUsdLimit && !nextConfig.weeklyCostUsdLimit) {
      nextConfig.dailyTokenLimit = 1_000_000;
    }
    try {
      const updated = await kuloRest.saveUsageCaps({ expectedRevision: snapshot.revision, config: nextConfig });
      setSnapshot(updated);
      syncDrafts(updated);
    } catch (err) {
      if (err instanceof KuloApiError && err.status === 409) await reload();
      setSaveError(formatRedactedError(err, t("保存失败", "Save failed")));
    } finally {
      setSaving(false);
    }
  };

  const scopeOptions: ReadonlyArray<{ value: UsageCapsScope; label: string }> = [
    { value: "all_background", label: t("全部无人值守后台", "All unattended background") },
    { value: "schedules_only", label: t("仅定时任务", "Scheduled tasks only") },
    { value: "assistant_only", label: t("仅个人助理云端分拣", "Assistant cloud sorting only") },
  ];

  const progress = snapshot ? primaryProgress(snapshot) : null;
  const statusText = snapshot
    ? snapshot.capped
      ? t("已触发后台暂停", "Background paused")
      : progress?.label ?? (snapshot.today.calls > 0 ? `${fmtTokens(snapshot.today.totalTokens)} Tokens` : undefined)
    : undefined;
  const error = saveError ?? loadError;

  const limitFields = [
    { label: t("每日云端 Token 上限", "Daily token limit"), value: dailyK, onChange: setDailyK, max: 1_000_000, step: 50, unit: "k", onCommit: (v: number) => persist({ dailyTokenLimit: v > 0 ? Math.round(v) * 1000 : null }) },
    { label: t("每周云端 Token 上限", "Weekly token limit"), value: weeklyK, onChange: setWeeklyK, max: 1_000_000, step: 100, unit: "k", onCommit: (v: number) => persist({ weeklyTokenLimit: v > 0 ? Math.round(v) * 1000 : null }) },
    { label: t("每日费用上限", "Daily cost limit"), value: dailyCost, onChange: setDailyCost, max: 100_000, step: 0.5, unit: "USD", onCommit: (v: number) => persist({ dailyCostUsdLimit: v > 0 ? v : null }) },
  ];

  return (
    <SettingsSection
      title={t("后台用量保护", "Background usage caps")}
      status={loading ? <Spinner size="sm" aria-label={t("加载后台用量保护", "Loading usage caps")} /> : undefined}
      action={statusText ? <span className="text-sm tabular-nums text-muted" role="status">{statusText}</span> : undefined}
    >
      {progress && snapshot && (
        <ProgressBar
          aria-label={t("后台用量进度", "Background usage progress")} value={progress.pct} size="sm"
          color={snapshot.capped ? "danger" : progress.pct >= 80 ? "warning" : "accent"} className="w-full"
        >
          <ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track>
        </ProgressBar>
      )}
      {snapshot && (
        <SettingsList label={t("后台用量保护", "Background usage caps")}>
          <SwitchRow
            label={t("启用后台额度上限", "Enable background usage caps")}
            labelAction={(
              <HelpTip
                inSwitch
                label={t("后台用量保护说明", "About background usage caps")}
                text={t(
                  "仅限制云端模型的无人值守后台消耗；本机免费模型、前台手动对话与安防告警始终不受影响。设为 0 表示不限制该项。",
                  "Caps unattended cloud model usage only. Local models, foreground chats, and Home Assistant security alerts are never blocked. Set 0 for no limit.",
                )}
              />
            )}
            isSelected={snapshot.config.enabled} isReadOnly={saving} onChange={(enabled) => void persist({ enabled })}
          />
          {snapshot.config.enabled && (
            <>
              <SelectField
                label={t("达上限后暂停范围", "Pause scope")} layout="settings" choice variant="secondary"
                value={snapshot.config.scope} options={scopeOptions} isDisabled={saving}
                onChange={(scope) => void persist({ scope })}
              />
              {limitFields.map((field) => (
                <SettingsNumberField
                  key={field.label} label={field.label} value={field.value} onChange={field.onChange}
                  onCommit={field.onCommit} minValue={0} maxValue={field.max} step={field.step} unit={field.unit} isPending={saving}
                />
              ))}
            </>
          )}
        </SettingsList>
      )}
      {error && (
        <StatusAlert status="danger" className="rounded-2xl p-3"
          action={<Button size="sm" variant="ghost" onPress={() => void reload()}>{t("重试", "Retry")}</Button>}>
          {error}
        </StatusAlert>
      )}
    </SettingsSection>
  );
}
