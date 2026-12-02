import { useEffect, useRef, useState } from "react";
import { Alert, Button, Chip, Disclosure, Label, ListBox, Modal, Select, Spinner, Switch, Table, type ChipProps } from "@heroui/react";
import {
  APPLE_HEALTH_CATEGORIES, APPLE_HEALTH_EXT_CATEGORIES, AppleHealthExtConfigSchema, redactSensitiveText,
  type AppleHealthAllCategory, type AppleHealthExtConfig, type AppleHealthImportJobStatus,
  type AppleHealthMetricCoverageStatus, type AppleHealthOwnerConfigUpdate, type AppleHealthSourceSummary,
  type MainCheckin, type MainCheckinScheduleSpec,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { AppleHealthProfileSection } from "./apple-health-profile-section";
import { AppleHealthTrainingSection } from "./apple-health-training-section";
import {
  clearAppleHealthData, deleteAppleHealthCheckin, deleteAppleHealthSource, fetchAppleHealthCheckins,
  fetchAppleHealthCoverage, fetchAppleHealthExtConfig, fetchAppleHealthImportJob, fetchAppleHealthStatus,
  fetchAppleHealthSummary, updateAppleHealthCheckin, updateAppleHealthConfig, updateAppleHealthExtConfig,
  uploadAppleHealthExport, type AppleHealthCoverageResponse, type AppleHealthOwnerStatusView, type AppleHealthSummaryPreview,
} from "./health-api";
import { SettingsList } from "./settings-layout";

const categories: Record<AppleHealthAllCategory, [string, string]> = {
  activity: ["活动", "Activity"], heart: ["心脏", "Heart"], vitals: ["生命体征", "Vitals"],
  sleep: ["睡眠", "Sleep"], workouts: ["锻炼", "Workouts"], body: ["身体测量", "Body measurements"],
  lifestyle: ["生活方式", "Lifestyle"],
};
const metricLabels: Partial<Record<string, [string, string]>> = {
  steps: ["步数", "Steps"], active_energy_kcal: ["活动能量", "Active energy"], basal_energy_kcal: ["静息能量", "Resting energy"],
  distance_walking_running_m: ["步行与跑步距离", "Walking and running distance"], flights_climbed: ["爬楼层数", "Flights climbed"],
  exercise_minutes: ["锻炼时间", "Exercise minutes"], stand_minutes: ["站立时间", "Stand minutes"],
  heart_rate_bpm: ["心率", "Heart rate"], resting_heart_rate_bpm: ["静息心率", "Resting heart rate"],
  walking_heart_rate_avg_bpm: ["平均步行心率", "Walking heart rate"], hrv_sdnn_ms: ["心率变异性", "Heart rate variability"],
  hr_recovery_1m_bpm: ["一分钟心率恢复", "One-minute heart rate recovery"], vo2_max: ["最大摄氧量", "VO₂ max"],
  respiratory_rate_rpm: ["呼吸频率", "Respiratory rate"], spo2_pct: ["血氧饱和度", "Blood oxygen"],
  sleeping_wrist_temp_c: ["睡眠腕温", "Sleeping wrist temperature"], sleep_breathing_disturbances: ["睡眠呼吸紊乱", "Sleep breathing disturbances"],
  bp_systolic_mmhg: ["收缩压", "Systolic blood pressure"], bp_diastolic_mmhg: ["舒张压", "Diastolic blood pressure"],
  blood_glucose_mg_dl: ["血糖", "Blood glucose"], daylight_minutes: ["日照时间", "Time in daylight"],
  env_audio_db: ["环境音量", "Environmental sound"], headphone_audio_db: ["耳机音量", "Headphone audio"],
  dietary_water_ml: ["饮水量", "Water intake"], mindful_minutes: ["正念时间", "Mindful minutes"],
  state_of_mind_valence: ["心理状态", "State of mind"], body_mass_kg: ["体重", "Weight"], height_cm: ["身高", "Height"],
  body_fat_pct: ["体脂率", "Body fat"], bmi: ["身体质量指数", "BMI"], lean_body_mass_kg: ["去脂体重", "Lean body mass"],
  sleep: ["睡眠", "Sleep"], workouts: ["锻炼", "Workouts"],
};
const coverageStates: Record<AppleHealthMetricCoverageStatus, [string, string, ChipProps["color"]]> = {
  ok: ["有数据", "Available", "success"], no_data: ["无数据", "No data", "default"],
  locked: ["已锁定", "Locked", "warning"], backfilling: ["回填中", "Backfilling", "accent"],
  category_disabled: ["类别已停用", "Category disabled", "warning"], os_unsupported: ["系统不支持", "Unsupported on this OS", "default"],
};
const retentionOptions = [30, 90, 365, 0] as const;
const jobLabels: Record<AppleHealthImportJobStatus["status"], [string, string]> = {
  queued: ["等待导入", "Queued"], running: ["正在导入", "Importing"], succeeded: ["导入完成", "Import complete"],
  failed: ["导入失败", "Import failed"], cancelled: ["导入已取消", "Import cancelled"],
};
const sourceKindLabels: Record<AppleHealthSourceSummary["sourceKind"], string> = {
  ios: "iPhone", ipados: "iPad", watch: "Apple Watch", mac_import: "Apple Health",
};
type Confirmation = { kind: "clear"; epoch: number } | { kind: "remove"; source: AppleHealthSourceSummary } | { kind: "checkin"; checkin: MainCheckin };

function syncBadge(status: AppleHealthOwnerStatusView, ext: AppleHealthExtConfig | null | undefined, liveJobId?: string): { color: ChipProps["color"]; label: string } {
  if (status.degraded) return { color: "danger", label: t("已降级", "Degraded") };
  if (status.syncing || liveJobId) return { color: "accent", label: t("同步中", "Syncing") };
  if (ext?.sourceState === "owner_paused" || (!status.config.enabled && status.sources.length > 0)) return { color: "warning", label: t("已暂停", "Paused") };
  if (!status.sources.length && status.lastSyncedAt === undefined) return { color: "default", label: t("未配对", "Unpaired") };
  return { color: "success", label: t("已同步", "Synced") };
}

function scheduleLabel(schedule: MainCheckinScheduleSpec) {
  if (schedule.kind === "interval") {
    const seconds = schedule.everySeconds;
    if (seconds % 3600 === 0) return t(`每 ${seconds / 3600} 小时`, `Every ${seconds / 3600} h`);
    if (seconds % 60 === 0) return t(`每 ${seconds / 60} 分钟`, `Every ${seconds / 60} min`);
    return t(`每 ${seconds} 秒`, `Every ${seconds} s`);
  }
  const time = `${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")} · ${schedule.timezone}`;
  if (schedule.kind === "daily") return t(`每天 ${time}`, `Daily ${time}`);
  const days = schedule.daysOfWeek.map((day) => t(["周日", "周一", "周二", "周三", "周四", "周五", "周六"][day],
    ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day])).join(t("、", ", "));
  return t(`每周 ${days} ${time}`, `Weekly ${days} ${time}`);
}

const pausedLabels: Record<NonNullable<MainCheckin["pausedReason"]>, [string, string]> = {
  owner_paused: ["已暂停", "Paused"], topic_archived: ["话题已归档", "Topic archived"],
  topic_deleted: ["话题已删除", "Topic deleted"], root_rotated: ["主对话已更换", "Main conversation changed"],
};

function disclosureHeading(label: string) {
  return <Disclosure.Heading level={3}>
    <Disclosure.Trigger className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-3 rounded-xl py-2 text-left">
      <span>{label}</span><Disclosure.Indicator className="shrink-0 text-muted" />
    </Disclosure.Trigger>
  </Disclosure.Heading>;
}

function confirmationCopy(action: Confirmation | undefined) {
  if (action?.kind === "clear") return {
    title: t("清空所有健康数据？", "Clear all health data?"), confirmLabel: t("清空所有健康数据", "Clear all health data"),
    description: t("中枢将永久删除全部已同步和已导入的健康记录，并取消正在进行的导入。", "The Hub will permanently delete all synced and imported health records and cancel active imports."),
  };
  if (action?.kind === "checkin") return {
    title: t("删除此定时复盘？", "Delete this check-in?"), confirmLabel: t("删除", "Delete"),
    description: t(`将删除「${action.checkin.title}」的定时复盘。`, `Delete the scheduled check-in “${action.checkin.title}”.`),
  };
  const name = action?.source.deviceName ?? "";
  return {
    title: t("移除此数据源？", "Remove this source?"), confirmLabel: t("移除数据源", "Remove source"),
    description: t(`中枢将删除来自「${name}」的健康记录。`, `The Hub will delete health records from ${name}.`),
  };
}

function requiresOwner(cause: unknown) {
  return cause instanceof KuloApiError && (cause.status === 401 || cause.status === 403);
}

function errorMessage(cause: unknown) {
  if (requiresOwner(cause)) return t("请使用受信任的桌面端或主机管理 Apple 健康。", "Open Apple Health settings on a trusted desktop or the Hub host.");
  if (cause instanceof KuloApiError) {
    if (cause.message === "clear_epoch_mismatch") return t("健康数据已在其他位置清空。请查看最新状态后再确认。", "Health data was cleared elsewhere. Review the refreshed status before confirming again.");
    if ((cause.code ?? cause.message) === "health_source_disabled") return t("请先启用 Apple 健康数据源。", "Enable Apple Health before importing.");
  }
  return redactSensitiveText(cause instanceof Error ? cause.message : t("无法访问 Apple 健康", "Apple Health is unavailable"));
}

function LatestHealthPreview({ summary, date }: { summary: AppleHealthSummaryPreview; date: string }) {
  const { t, locale } = useI18n();
  const steps = summary.dailyMetrics.find((row) => row.metric === "steps")?.sum;
  const heart = summary.dailyMetrics.find((row) => row.metric === "resting_heart_rate_bpm");
  const resting = heart?.avg ?? heart?.latest;
  const sleep = summary.sleepNights[0]?.totalAsleepSec;
  const workout = summary.workouts[0];
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const values = [
    steps == null ? null : t(`${number.format(steps)} 步`, `${number.format(steps)} steps`),
    sleep == null ? null : t(`睡眠 ${number.format(sleep / 3600)} 小时`, `${number.format(sleep / 3600)} h asleep`),
    resting == null ? null : t(`静息心率 ${number.format(resting)} 次/分`, `Resting HR ${number.format(resting)} bpm`),
    workout?.activityType,
  ].filter(Boolean);
  return values.length ? <p className="text-sm">{date} · {values.join(" · ")}</p> : null;
}

export function AppleHealthConfigModal({ open, connected, onClose }: {
  open: boolean; connected: boolean; onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [status, setStatus] = useState<AppleHealthOwnerStatusView>();
  const [extConfig, setExtConfig] = useState<AppleHealthExtConfig | null>();
  const [coverage, setCoverage] = useState<AppleHealthCoverageResponse | null>();
  const [checkins, setCheckins] = useState<MainCheckin[] | null>(null);
  const [reading, setReading] = useState(true);
  const [summary, setSummary] = useState<AppleHealthSummaryPreview>();
  const [job, setJob] = useState<AppleHealthImportJobStatus>();
  const [reload, setReload] = useState(0);
  const [readError, setReadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [pending, setPending] = useState<"config" | "upload" | "delete">();
  const activeRead = useRef<AbortController | null>(null);
  const refreshAfterWrite = useRef(false);
  const mutating = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const liveJobId = job?.status === "running" || job?.status === "queued" ? job.jobId : undefined;

  function readFailed(cause: unknown) {
    if (requiresOwner(cause)) {
      setStatus(undefined);
      setSummary(undefined);
      setJob(undefined);
      setConfirmation(undefined);
    }
    setReadError(errorMessage(cause));
  }

  useEffect(() => {
    setReadError(undefined);
    if (!open || !connected) {
      setStatus(undefined);
      setExtConfig(undefined);
      setCoverage(undefined);
      setCheckins(null);
      setSummary(undefined);
      setJob(undefined);
      setConfirmation(undefined);
      setActionError(undefined);
      return;
    }
    if (mutating.current) { refreshAfterWrite.current = true; return; }
    setReading(true);
    const controller = new AbortController();
    activeRead.current = controller;
    const { signal } = controller;
    async function optional<T>(request: Promise<T>) {
      try {
        return await request;
      } catch (cause) {
        if (!signal.aborted && !(cause instanceof KuloApiError && cause.status === 404)) setReadError(errorMessage(cause));
        return undefined;
      }
    }
    async function load() {
      try {
        const next = await fetchAppleHealthStatus(signal);
        if (signal.aborted) return;
        setStatus(next);
        setJob(next.importJob);
        setSummary(undefined);
        const [ext, metrics, schedules, preview] = await Promise.all([
          optional(next.ext ? AppleHealthExtConfigSchema.parseAsync(next.ext) : fetchAppleHealthExtConfig(signal)),
          optional(fetchAppleHealthCoverage(signal)), optional(fetchAppleHealthCheckins(signal)),
          next.latestDate ? optional(fetchAppleHealthSummary(next.latestDate, signal)) : undefined,
        ]);
        if (signal.aborted) return;
        setExtConfig(ext);
        setCoverage(metrics);
        setCheckins(schedules?.filter((item) => item.domain === "health") ?? null);
        setSummary(preview);
      } catch (cause) {
        if (!signal.aborted) readFailed(cause);
      } finally {
        if (!signal.aborted) setReading(false);
        if (controller === activeRead.current) activeRead.current = null;
      }
    }
    void load();
    return () => controller.abort();
  }, [open, connected, reload]);

  useEffect(() => {
    if (!open || !connected || !liveJobId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (id: string) => {
      try {
        const next = await fetchAppleHealthImportJob(id, signal);
        if (signal.aborted) return;
        setJob(next);
        if (next.status === "running" || next.status === "queued") {
          timer = setTimeout(() => void poll(id), 1000);
        } else {
          setReload((current) => current + 1);
        }
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof KuloApiError && cause.status === 404) {
          setJob(undefined);
          setReload((current) => current + 1);
        } else {
          readFailed(cause);
        }
      }
    };
    timer = setTimeout(() => void poll(liveJobId), 1000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, connected, liveJobId, reload]);

  const run = async (kind: NonNullable<typeof pending>, action: () => Promise<void>) => {
    if (!connected || !status || mutating.current) return;
    mutating.current = true;
    // An older GET must not restore a deleted record or overwrite newly saved consent.
    refreshAfterWrite.current = Boolean(activeRead.current);
    activeRead.current?.abort();
    setPending(kind);
    setActionError(undefined);
    try {
      await action();
    } catch (cause) {
      if (requiresOwner(cause)) {
        refreshAfterWrite.current = false;
        readFailed(cause);
        return;
      }
      if (cause instanceof KuloApiError && cause.status === 409) refreshAfterWrite.current = true;
      setActionError(errorMessage(cause));
    } finally {
      mutating.current = false;
      if (refreshAfterWrite.current) setReload((current) => current + 1);
      setPending(undefined);
    }
  };

  const save = (patch: AppleHealthOwnerConfigUpdate) => run("config", async () => {
    const config = await updateAppleHealthConfig(patch);
    setStatus((current) => current && { ...current, config });
    if (patch.enabled !== undefined && extConfig) {
      try {
        setExtConfig(await updateAppleHealthExtConfig({ sourceState: patch.enabled ? "receiving" : "owner_paused" }));
      } catch (cause) {
        // The v1 write already committed. Reconcile both views before the next attempt.
        refreshAfterWrite.current = true;
        throw cause;
      }
    }
    if (patch.retentionDays !== undefined) refreshAfterWrite.current = true;
  });

  const toggleCheckin = (checkin: MainCheckin) => run("config", async () => {
    const next = await updateAppleHealthCheckin(checkin.id, { enabled: !checkin.enabled });
    setCheckins((items) => items?.map((item) => item.id === next.id ? next : item) ?? null);
  });

  const upload = (file: File) => run("upload", async () => {
    setJob(await uploadAppleHealthExport(file));
    refreshAfterWrite.current = true;
  });

  function confirm(next: Confirmation, trigger: Element) {
    returnFocusRef.current = trigger instanceof HTMLElement ? trigger : null;
    setConfirmation(next);
  }

  const applyDeletion = () => run("delete", async () => {
    if (!confirmation) return;
    try {
      if (confirmation.kind === "clear") {
        const cleared = await clearAppleHealthData(confirmation.epoch);
        setJob(undefined);
        setStatus((current) => current && {
          config: current.config, clearEpoch: cleared.clearEpoch, clearedAt: cleared.clearedAt,
          totalDays: 0, totalWorkouts: 0, totalSleepNights: 0, sources: [],
        });
      } else if (confirmation.kind === "checkin") {
        await deleteAppleHealthCheckin(confirmation.checkin.id);
        setCheckins((items) => items?.filter((item) => item.id !== confirmation.checkin.id) ?? null);
        return;
      } else {
        await deleteAppleHealthSource(confirmation.source.sourceDeviceId);
        setStatus((current) => current && {
          ...current, sources: current.sources.filter((source) => source.sourceDeviceId !== confirmation.source.sourceDeviceId),
        });
      }
      setSummary(undefined);
      refreshAfterWrite.current = true;
    } finally {
      setConfirmation(undefined);
    }
  });

  const config = status?.config;
  const blocked = !connected || !status || Boolean(pending);
  const badge = status && syncBadge(status, extConfig, liveJobId);
  function switchContents(label: string) {
    return <Switch.Content className="kulo-settings-row kulo-settings-row--toggle">
      <Label>{label}</Label><Switch.Control><Switch.Thumb /></Switch.Control>
    </Switch.Content>;
  }
  const formatSyncTime = (ms: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(ms);

  return <>
    <Modal isOpen={open} onOpenChange={(next) => { if (!next && !pending && !confirmation) onClose(); }}>
      <Modal.Backdrop isDismissable={!pending && !confirmation} isKeyboardDismissDisabled={Boolean(pending || confirmation)}>
        <Modal.Container placement="center" size="lg" scroll="inside">
          <Modal.Dialog aria-label={t("Apple 健康", "Apple Health")}>
            <Modal.Header>
              <Modal.Heading>{t("Apple 健康", "Apple Health")}</Modal.Heading>
              <Modal.CloseTrigger ref={closeRef} aria-label={t("关闭 Apple 健康设置", "Close Apple Health settings")} isDisabled={Boolean(pending)} />
            </Modal.Header>
            <Modal.Body>
              {!connected && <p role="status">{t("中枢已离线", "Hub offline")}</p>}
              {connected && !status && !readError && <Spinner size="sm" aria-label={t("读取健康数据设置", "Loading health settings")} />}
              {readError && <Alert status="warning" role="alert">
                <Alert.Content><Alert.Description>{readError}</Alert.Description></Alert.Content>
                <Button size="sm" variant="secondary" onPress={() => setReload((current) => current + 1)}>{t("重试", "Retry")}</Button>
              </Alert>}
              {actionError && <Alert status="danger" role="alert"><Alert.Content><Alert.Description>{actionError}</Alert.Description></Alert.Content></Alert>}
              {connected && status && config && badge && <div className="kulo-form-stack">
                <SettingsList label={t("同步与对话访问", "Sync and chat access")}>
                  <div className="kulo-settings-list-row justify-between">
                    <div className="min-w-0">
                      <span className="text-sm text-foreground">{t("同步状态", "Sync status")}</span>
                      {status.earliestDate && status.latestDate && <p className="text-sm tabular-nums">{status.earliestDate} – {status.latestDate}</p>}
                      <p className="text-sm text-muted">{t(
                        `${status.totalDays} 天 · ${status.totalWorkouts} 次锻炼 · ${status.totalSleepNights} 晚睡眠`,
                        `${status.totalDays} days · ${status.totalWorkouts} workouts · ${status.totalSleepNights} nights of sleep`,
                      )}</p>
                      {summary && status.latestDate && <LatestHealthPreview summary={summary} date={status.latestDate} />}
                    </div>
                    <Chip size="sm" variant="soft" color={badge.color}>{badge.label}</Chip>
                  </div>
                  {status.degraded && status.degradedReason && <Alert status="warning" role="alert">
                    <Alert.Content><Alert.Description className="break-words">{redactSensitiveText(status.degradedReason)}</Alert.Description></Alert.Content>
                  </Alert>}
                  <Switch className="w-full" aria-label={t("启用 Apple 健康数据源", "Enable Apple Health")}
                    isSelected={config.enabled && extConfig?.sourceState !== "owner_paused"} isDisabled={blocked || extConfig === undefined}
                    onChange={(enabled) => void save({ enabled })}>
                    {switchContents(t("启用 Apple 健康数据源", "Enable Apple Health"))}
                  </Switch>
                  <Switch className="w-full" aria-label={t("允许 Kulo 对话读取健康数据", "Allow Kulo chat to read health data")}
                    isSelected={config.aiAccessEnabled} isDisabled={blocked} onChange={(aiAccessEnabled) => void save({ aiAccessEnabled })}>
                    {switchContents(t("允许 Kulo 对话读取健康数据", "Allow Kulo chat to read health data"))}
                  </Switch>
                </SettingsList>
                <p className="text-sm text-muted">{t(
                  "开启对话访问后，Kulo 会将你查询的健康摘要发送给已配置的 AI 模型提供商。开启集群同步后，中枢会将 health.sqlite 加密复制到配对的备用中枢。",
                  "When chat access is on, Kulo sends the health summaries you request to your configured AI model provider. With cluster sync enabled, health.sqlite is replicated over an encrypted connection to paired standby Hubs.",
                )}</p>
                <Disclosure className="min-w-0">
                  {disclosureHeading(t("指标覆盖诊断", "Metrics coverage"))}
                  <Disclosure.Content><Disclosure.Body className="pt-2">
                    <Table variant="secondary" className="kulo-settings-table">
                      <Table.ScrollContainer className="kulo-settings-table-scroll scrollbar overflow-x-auto">
                        <Table.Content aria-label={t("指标覆盖诊断", "Metrics coverage")} selectionMode="none" keyboardNavigationBehavior="tab" className="kulo-settings-table-content">
                          <Table.Header>
                            <Table.Column id="metric" isRowHeader className="kulo-settings-table-column kulo-settings-table-primary">{t("指标", "Metric")}</Table.Column>
                            <Table.Column id="status" className="kulo-settings-table-column kulo-settings-table-status">{t("状态", "Status")}</Table.Column>
                            <Table.Column id="recent30d" className="kulo-settings-table-column kulo-settings-table-meta">{t("近 30 天覆盖", "30-day coverage")}</Table.Column>
                            <Table.Column id="lastDate" className="kulo-settings-table-column kulo-settings-table-meta">{t("最近数据日", "Latest date")}</Table.Column>
                          </Table.Header>
                          <Table.Body items={coverage?.items ?? []} renderEmptyState={() => <div className="kulo-table-empty-state" role="status">
                            {reading ? <Spinner size="sm" aria-label={t("读取指标覆盖", "Loading coverage")} /> : coverage
                              ? t("暂无覆盖数据", "No coverage data yet") : t("指标覆盖不可用", "Coverage unavailable")}
                          </div>}>
                            {(item) => {
                              const labels = Object.hasOwn(metricLabels, item.metric) && metricLabels[item.metric];
                              const name = labels ? t(...labels) : item.metric;
                              const [zh, en, color] = coverageStates[item.status];
                              const days = item.recent30dDays;
                              return <Table.Row id={item.metric} textValue={name}>
                                <Table.Cell className="kulo-settings-table-cell kulo-settings-table-primary">{name}</Table.Cell>
                                <Table.Cell className="kulo-settings-table-cell kulo-settings-table-status"><Chip size="sm" variant="soft" color={color}>{t(zh, en)}</Chip></Table.Cell>
                                <Table.Cell className="kulo-settings-table-cell kulo-settings-table-meta tabular-nums">{days === undefined ? "—" : t(`${days} 天`, `${days} d`)}</Table.Cell>
                                <Table.Cell className="kulo-settings-table-cell kulo-settings-table-meta tabular-nums">{item.lastSampleDate ?? "—"}</Table.Cell>
                              </Table.Row>;
                            }}
                          </Table.Body>
                        </Table.Content>
                      </Table.ScrollContainer>
                    </Table>
                  </Disclosure.Body></Disclosure.Content>
                </Disclosure>
                <Disclosure className="min-w-0">
                  {disclosureHeading(t("我的健康档案", "My health profile"))}
                  <Disclosure.Content><Disclosure.Body className="pt-2">
                    <AppleHealthProfileSection key={status.clearEpoch} connected={connected} reloadKey={reload} />
                  </Disclosure.Body></Disclosure.Content>
                </Disclosure>
                <Disclosure className="min-w-0">
                  {disclosureHeading(t("定时复盘与高级设置", "Scheduled check-ins & advanced"))}
                  <Disclosure.Content><Disclosure.Body className="kulo-form-stack pt-2">
                    {checkins !== null && <>
                      <h4 className="kulo-group-title">{t("定时复盘", "Scheduled check-ins")}</h4>
                      {!checkins.length ? <p className="text-sm text-muted">{t("暂无健康定时复盘。", "No scheduled health check-ins.")}</p> :
                        <SettingsList label={t("健康定时复盘", "Scheduled health check-ins")}>{checkins.map((checkin) =>
                          <div key={checkin.id} className="kulo-settings-list-row flex-wrap justify-between">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2"><span className="kulo-item-title break-words">{checkin.title}</span>
                                <Chip size="sm" variant="soft" color={checkin.enabled ? "success" : "warning"}>
                                  {checkin.enabled ? t("已启用", "Active") : t(...pausedLabels[checkin.pausedReason ?? "owner_paused"])}
                                </Chip>
                              </div>
                              <span className="kulo-item-description">{scheduleLabel(checkin.schedule)}</span>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <Button size="sm" variant="ghost" isDisabled={blocked} onPress={() => void toggleCheckin(checkin)}
                                aria-label={checkin.enabled ? t(`暂停 ${checkin.title}`, `Pause ${checkin.title}`) : t(`恢复 ${checkin.title}`, `Resume ${checkin.title}`)}>
                                {checkin.enabled ? t("暂停", "Pause") : t("恢复", "Resume")}
                              </Button>
                              <Button size="sm" variant="ghost" isDisabled={blocked} aria-label={t(`删除 ${checkin.title}`, `Delete ${checkin.title}`)}
                                onPress={(event) => confirm({ kind: "checkin", checkin }, event.target)}>{t("删除", "Delete")}</Button>
                            </div>
                          </div>)}</SettingsList>}
                    </>}
                    <AppleHealthTrainingSection key={status.clearEpoch} connected={connected}
                      healthEnabled={config.enabled && extConfig?.sourceState !== "owner_paused"} reloadKey={reload} fallbackFocusRef={closeRef} />
                    <SettingsList label={t("数据保留", "Data retention")}>
                      <Select className="kulo-settings-row kulo-settings-row--choice" variant="secondary"
                        value={String(config.retentionDays)} isDisabled={blocked}
                        onChange={(key) => {
                          const days = retentionOptions.find((option) => String(option) === key);
                          if (days !== undefined) void save({ retentionDays: days });
                        }}>
                        <Label>{t("数据保留时间", "Keep health data for")}</Label>
                        <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                        <Select.Popover><ListBox>{retentionOptions.map((days) => {
                          const label = days === 0 ? t("永久", "Forever") : t(`${days} 天`, `${days} days`);
                          return <ListBox.Item key={days} id={String(days)} textValue={label}>{label}<ListBox.ItemIndicator /></ListBox.Item>;
                        })}</ListBox></Select.Popover>
                      </Select>
                    </SettingsList>
                    <h4 className="kulo-group-title">{t("同步类别", "Categories to sync")}</h4>
                    <SettingsList label={t("允许同步的健康类别", "Allowed health categories")}>
                      {APPLE_HEALTH_CATEGORIES.map((category) => <Switch key={category} className="w-full" aria-label={t(...categories[category])}
                        isSelected={config.allowedCategories.includes(category)} isDisabled={blocked}
                        onChange={(selected) => void save({ allowedCategories: APPLE_HEALTH_CATEGORIES.filter((item) =>
                          item === category ? selected : config.allowedCategories.includes(item)) })}>
                        {switchContents(t(...categories[category]))}
                      </Switch>)}
                      {extConfig && APPLE_HEALTH_EXT_CATEGORIES.map((category) => <Switch key={category} className="w-full" aria-label={t(...categories[category])}
                        isSelected={extConfig.extAllowedCategories.includes(category)} isDisabled={blocked}
                        onChange={(selected) => void run("config", async () => {
                          const allowed = APPLE_HEALTH_EXT_CATEGORIES.filter((item) => item === category ? selected : extConfig.extAllowedCategories.includes(item));
                          setExtConfig(await updateAppleHealthExtConfig({ extAllowedCategories: allowed }));
                        })}>
                        {switchContents(t(...categories[category]))}
                      </Switch>)}
                    </SettingsList>
                    <h4 className="kulo-group-title">{t("已连接的数据源", "Connected sources")}</h4>
                    {!status.sources.length ? <p className="text-sm text-muted">{t("尚无设备或导出文件同步数据。", "No device or export has synced data yet.")}</p>
                      : <SettingsList label={t("健康数据源", "Health sources")}>{status.sources.map((source) =>
                        <div key={source.sourceDeviceId} className="kulo-settings-list-row justify-between">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2"><span className="text-sm break-words">{source.deviceName}</span>
                              <Chip size="sm" variant="soft">{sourceKindLabels[source.sourceKind]}</Chip></div>
                            {source.lastSyncedAt !== undefined && <span className="text-xs text-muted">{formatSyncTime(source.lastSyncedAt)}</span>}
                          </div>
                          <Button size="sm" variant="ghost" isDisabled={blocked} aria-label={t(`移除 ${source.deviceName}`, `Remove ${source.deviceName}`)}
                            onPress={(event) => confirm({ kind: "remove", source }, event.target)}>{t("移除", "Remove")}</Button>
                        </div>)}</SettingsList>}
                    <div className="flex flex-wrap items-center gap-2">
                      <input ref={fileInputRef} type="file" accept=".zip,.xml" className="hidden" disabled={blocked || !config.enabled || Boolean(liveJobId)} onChange={(event) => {
                        const file = event.currentTarget.files?.[0];
                        event.currentTarget.value = "";
                        if (file) void upload(file);
                      }} />
                      <Button variant="secondary" isPending={pending === "upload"}
                        isDisabled={blocked || !config.enabled || Boolean(liveJobId)} onPress={() => fileInputRef.current?.click()}>
                        {t("导入健康导出文件 (ZIP / XML)", "Import health export (ZIP / XML)")}
                      </Button>
                      {job && <span role="status" className="text-sm">
                        {t(...jobLabels[job.status])}
                        {job.status === "running" && job.progressRecords !== undefined && t(` · 已读取 ${job.progressRecords} 条`, ` · ${job.progressRecords} records read`)}
                        {job.status === "failed" && job.error && ` · ${redactSensitiveText(job.error)}`}
                      </span>}
                    </div>
                    <Button variant="danger" className="self-start" isDisabled={blocked} onPress={(event) => confirm({ kind: "clear", epoch: status.clearEpoch }, event.target)}>
                      {t("清空所有健康数据", "Clear all health data")}
                    </Button>
                  </Disclosure.Body></Disclosure.Content>
                </Disclosure>
              </div>}
            </Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
    <ConfirmDialog open={Boolean(confirmation)} status="danger" isPending={pending === "delete"} isConfirmDisabled={!connected}
      {...confirmationCopy(confirmation)}
      onCancel={() => setConfirmation(undefined)} onConfirm={() => void applyDeletion()}
      onCloseComplete={() => requestAnimationFrame(() => {
        const trigger = returnFocusRef.current;
        (trigger?.isConnected ? trigger : closeRef.current)?.focus();
      })} />
  </>;
}
