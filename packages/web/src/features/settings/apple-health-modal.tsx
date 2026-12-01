import { useEffect, useRef, useState } from "react";
import { Alert, Button, Chip, Label, ListBox, Modal, Select, Spinner, Switch } from "@heroui/react";
import {
  APPLE_HEALTH_CATEGORIES,
  redactSensitiveText,
  type AppleHealthCategory,
  type AppleHealthImportJobStatus,
  type AppleHealthOwnerConfigUpdate,
  type AppleHealthOwnerStatus,
  type AppleHealthSourceSummary,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import {
  clearAppleHealthData, deleteAppleHealthSource, fetchAppleHealthImportJob,
  fetchAppleHealthStatus, fetchAppleHealthSummary, updateAppleHealthConfig,
  uploadAppleHealthExport, type AppleHealthSummaryPreview,
} from "./health-api";
import { SettingsList, SettingsSection } from "./settings-layout";

const categories: Record<AppleHealthCategory, [string, string]> = {
  activity: ["活动", "Activity"], heart: ["心脏", "Heart"], vitals: ["生命体征", "Vitals"],
  sleep: ["睡眠", "Sleep"], workouts: ["锻炼", "Workouts"], body: ["身体测量", "Body measurements"],
};
const retentionOptions = [30, 90, 365, 0] as const;
const jobLabels: Record<AppleHealthImportJobStatus["status"], [string, string]> = {
  queued: ["等待导入", "Queued"], running: ["正在导入", "Importing"], succeeded: ["导入完成", "Import complete"],
  failed: ["导入失败", "Import failed"], cancelled: ["导入已取消", "Import cancelled"],
};
const sourceKindLabels: Record<AppleHealthSourceSummary["sourceKind"], string> = {
  ios: "iPhone", ipados: "iPad", watch: "Apple Watch", mac_import: "Apple Health",
};
type Confirmation = { kind: "clear"; epoch: number } | { kind: "remove"; source: AppleHealthSourceSummary };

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
  const [status, setStatus] = useState<AppleHealthOwnerStatus>();
  const [summary, setSummary] = useState<AppleHealthSummaryPreview>();
  const [job, setJob] = useState<AppleHealthImportJobStatus>();
  const [reload, setReload] = useState(0);
  const [readError, setReadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [pending, setPending] = useState<"config" | "upload" | "delete">();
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
    }
    setReadError(errorMessage(cause));
  }

  useEffect(() => {
    setReadError(undefined);
    setSummary(undefined);
    if (!open || !connected) {
      setStatus(undefined);
      setJob(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const next = await fetchAppleHealthStatus(signal);
        if (signal.aborted) return;
        setStatus(next);
        setJob(next.importJob);
        if (next.latestDate) {
          const data = await fetchAppleHealthSummary(next.latestDate, signal);
          if (!signal.aborted) setSummary(data);
        }
      } catch (cause) {
        if (!signal.aborted) readFailed(cause);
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
    setPending(kind);
    setActionError(undefined);
    try {
      await action();
    } catch (cause) {
      if (requiresOwner(cause)) {
        readFailed(cause);
        return;
      }
      if (cause instanceof KuloApiError && cause.status === 409) {
        setReload((current) => current + 1);
      }
      setActionError(errorMessage(cause));
    } finally {
      mutating.current = false;
      setPending(undefined);
    }
  };

  const save = (patch: AppleHealthOwnerConfigUpdate) => run("config", async () => {
    const config = await updateAppleHealthConfig(patch);
    setStatus((current) => current && { ...current, config });
    setReload((current) => current + 1);
  });

  const upload = (file: File) => run("upload", async () => {
    setJob(await uploadAppleHealthExport(file));
    setReload((current) => current + 1);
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
      } else {
        await deleteAppleHealthSource(confirmation.source.sourceDeviceId);
        setStatus((current) => current && {
          ...current, sources: current.sources.filter((source) => source.sourceDeviceId !== confirmation.source.sourceDeviceId),
        });
      }
      setSummary(undefined);
      setReload((current) => current + 1);
    } finally {
      setConfirmation(undefined);
    }
  });

  const config = status?.config;
  const blocked = !connected || !status || Boolean(pending);
  const isClearing = confirmation?.kind === "clear";
  const switches = config && [
    { key: "enabled", label: t("启用 Apple 健康数据源", "Enable Apple Health"), selected: config.enabled,
      update: (enabled: boolean) => save({ enabled }) },
    { key: "ai", label: t("允许 Kulo 对话读取健康数据", "Allow Kulo chat to read health data"), selected: config.aiAccessEnabled,
      update: (aiAccessEnabled: boolean) => save({ aiAccessEnabled }) },
  ];
  const formatSyncTime = (ms: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(ms);

  return <>
    <Modal isOpen={open} onOpenChange={(next) => { if (!next && !pending && !confirmation) onClose(); }}>
      <Modal.Backdrop isDismissable={!pending && !confirmation} isKeyboardDismissDisabled={Boolean(pending || confirmation)}>
        <Modal.Container placement="center" size="md" scroll="inside">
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
              {connected && status && config && <div className="kulo-form-stack">
                <SettingsList label={t("同步与对话访问", "Sync and chat access")}>
                  {switches?.map(({ key, label, selected, update }) => <Switch key={key} className="w-full"
                    aria-label={label} isSelected={selected} isDisabled={blocked} onChange={(next) => void update(next)}>
                    <Switch.Content className="kulo-settings-row kulo-settings-row--toggle">
                      <Label>{label}</Label><Switch.Control><Switch.Thumb /></Switch.Control>
                    </Switch.Content>
                  </Switch>)}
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
                <p className="text-sm text-muted">{t(
                  "开启对话访问后，Kulo 会将你查询的健康摘要发送给已配置的 AI 模型提供商。开启集群同步后，中枢会将 health.sqlite 加密复制到配对的备用中枢。",
                  "When chat access is on, Kulo sends the health summaries you request to your configured AI model provider. With cluster sync enabled, health.sqlite is replicated over an encrypted connection to paired standby Hubs.",
                )}</p>
                <SettingsSection headingLevel={3} title={t("同步类别", "Categories to sync")}>
                  <SettingsList label={t("允许同步的健康类别", "Allowed health categories")}>
                    {APPLE_HEALTH_CATEGORIES.map((category) => <Switch key={category} className="w-full" aria-label={t(...categories[category])}
                      isSelected={config.allowedCategories.includes(category)} isDisabled={blocked}
                      onChange={(selected) => void save({ allowedCategories: APPLE_HEALTH_CATEGORIES.filter((item) =>
                        item === category ? selected : config.allowedCategories.includes(item)) })}>
                      <Switch.Content className="kulo-settings-row kulo-settings-row--toggle">
                        <Label>{t(...categories[category])}</Label><Switch.Control><Switch.Thumb /></Switch.Control>
                      </Switch.Content>
                    </Switch>)}
                  </SettingsList>
                </SettingsSection>
                <SettingsSection headingLevel={3} title={t("已存数据", "Stored data")}>
                  {status.earliestDate && status.latestDate && <p className="text-sm">{status.earliestDate} – {status.latestDate}</p>}
                  <p className="text-sm text-muted">{t(
                    `${status.totalDays} 天 · ${status.totalWorkouts} 次锻炼 · ${status.totalSleepNights} 晚睡眠`,
                    `${status.totalDays} days · ${status.totalWorkouts} workouts · ${status.totalSleepNights} nights of sleep`,
                  )}</p>
                  {summary && status.latestDate && <LatestHealthPreview summary={summary} date={status.latestDate} />}
                </SettingsSection>
                <SettingsSection headingLevel={3} title={t("已连接的数据源", "Connected sources")}>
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
                </SettingsSection>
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
              </div>}
            </Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
    <ConfirmDialog open={Boolean(confirmation)} status="danger" isPending={pending === "delete"} isConfirmDisabled={!connected}
      title={isClearing ? t("清空所有健康数据？", "Clear all health data?") : t("移除此数据源？", "Remove this source?")}
      description={isClearing
        ? t("中枢将永久删除全部已同步和已导入的健康记录，并取消正在进行的导入。", "The Hub will permanently delete all synced and imported health records and cancel active imports.")
        : t(`中枢将删除来自「${confirmation?.kind === "remove" ? confirmation.source.deviceName : ""}」的健康记录。`,
          `The Hub will delete health records from ${confirmation?.kind === "remove" ? confirmation.source.deviceName : ""}.`)}
      confirmLabel={isClearing ? t("清空所有健康数据", "Clear all health data") : t("移除数据源", "Remove source")}
      onCancel={() => setConfirmation(undefined)} onConfirm={() => void applyDeletion()}
      onCloseComplete={() => requestAnimationFrame(() => {
        const trigger = returnFocusRef.current;
        (trigger?.isConnected ? trigger : closeRef.current)?.focus();
      })} />
  </>;
}
