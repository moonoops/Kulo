import { useEffect, useRef, useState, type RefObject } from "react";
import { Alert, Button, Chip, FieldError, Input, Label, Spinner, Switch, TextField, type ChipProps } from "@heroui/react";
import { redactSensitiveText, type TrainingFileImportResponse, type XunjiSyncStatus } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { configureXunjiSource, disconnectXunjiSource, fetchXunjiSyncStatus, syncXunjiSource, uploadTrainingImportFile } from "./health-api";
import { SettingsList } from "./settings-layout";

const defaultOrigin = "https://trains.xunjiapp.cn";
type Action = "save" | "sync" | "disconnect";

function sourceBadge(status: XunjiSyncStatus): { label: string; color: ChipProps["color"] } {
  if (!status.configured) return { label: t("未连接", "Not connected"), color: "default" };
  if (status.authStatus === "reauth_required") return { label: t("需要重新验证", "Reauth required"), color: "warning" };
  if (status.authStatus === "error") return { label: t("错误", "Error"), color: "danger" };
  if (status.backfillInProgress) {
    const { backfillProgressDays: progress, backfillTotalDays: total } = status;
    const days = progress === undefined ? "" : total === undefined ? t(` · ${progress} 天`, ` · ${progress} d`) : ` · ${progress}/${total}`;
    return { label: t("回填中", "Backfilling") + days, color: "accent" };
  }
  return { label: t("已连接", "Connected"), color: "success" };
}

function safeMessage(message: string, key?: string) {
  return redactSensitiveText(message, key ? [key] : []).replace(/xjllm_[\w-]*/gi, "••••");
}

function errorMessage(cause: unknown, key?: string) {
  if (cause instanceof KuloApiError) {
    if (cause.status === 401 || cause.status === 403) {
      return t("请在受信任的桌面端或中枢主机上管理训记。", "Manage Xunji on a trusted desktop or the Hub host.");
    }
    switch (cause.code ?? cause.message) {
      case "xunji_auth_failed": return t("训记拒绝了此 API 密钥。请重新输入。", "Xunji rejected this API key. Enter a new key.");
      case "xunji_invalid_url": case "xunji_ssrf_blocked": return t("无法使用此训记地址。", "This Xunji URL is unavailable.");
      case "xunji_rate_limited": case "xunji_daily_budget_exhausted": return t("已达训记请求上限，请稍后重试。", "Xunji reached its request limit. Try again later.");
    }
  }
  return safeMessage(cause instanceof Error ? cause.message : t("无法连接训记。", "Xunji is unavailable."), key);
}

function detail(label: string, value: string | number) {
  return <div className="kulo-settings-list-row flex-wrap justify-between">
    <span>{label}</span><span className="min-w-0 break-all tabular-nums">{value}</span>
  </div>;
}

export function AppleHealthTrainingSection({ connected, healthEnabled, reloadKey, fallbackFocusRef }: {
  connected: boolean; healthEnabled: boolean; reloadKey?: number; fallbackFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { t, locale } = useI18n();
  const [status, setStatus] = useState<XunjiSyncStatus | null>();
  const [apiKey, setApiKey] = useState("");
  // undefined uses the saved origin, null explicitly switches back to the official endpoint.
  const [urlDraft, setUrlDraft] = useState<string | null>();
  const [error, setError] = useState<{ message: string; retry?: boolean }>();
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState<Action | "import">();
  const [importResult, setImportResult] = useState<TrainingFileImportResponse>();
  const [importError, setImportError] = useState<string>();
  const importRequest = useRef<Promise<TrainingFileImportResponse> | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [confirming, setConfirming] = useState(false);
  const read = useRef<AbortController | null>(null);
  const write = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const keyInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!connected) {
      setStatus(undefined); setApiKey(""); setUrlDraft(undefined); setError(undefined); setPending(undefined); setConfirming(false);
      setImportResult(undefined); setImportError(undefined);
    }
    return () => { write.current?.abort(); write.current = null; importRequest.current = null; };
  }, [connected]);

  useEffect(() => {
    if (!connected || write.current) return;
    const controller = new AbortController();
    read.current = controller;
    setError(undefined);
    void fetchXunjiSyncStatus(controller.signal).then((next) => {
      if (!controller.signal.aborted) setStatus(next);
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      if (cause instanceof KuloApiError && (cause.status === 401 || cause.status === 403)) {
        setStatus(undefined); setApiKey(""); setUrlDraft(undefined); setConfirming(false);
      }
      setError({ message: errorMessage(cause), retry: true });
    });
    return () => controller.abort();
  }, [connected, reloadKey, refresh]);

  useEffect(() => {
    if (!connected || !status?.backfillInProgress || pending || error) return;
    const timer = setTimeout(() => setRefresh((n) => n + 1), 2500);
    return () => clearTimeout(timer);
  }, [connected, status, pending, error]);

  const origin = status?.boundOrigin;
  const savedOrigin = origin && origin !== defaultOrigin && URL.parse(origin)?.origin === origin && !/xjllm_/i.test(origin) ? origin : null;
  useEffect(() => { setApiKey(""); }, [savedOrigin]);
  const customUrl = urlDraft === undefined ? savedOrigin : urlDraft;
  const url = customUrl ? URL.parse(customUrl.trim()) : null;
  const invalidUrl = customUrl !== null && (!url || url.protocol !== "https:" || Boolean(url.username || url.password || url.search || url.hash));
  const busy = Boolean(pending);
  const importing = pending === "import";
  const importDisabled = busy || !healthEnabled || !connected;

  async function importFile(file: File) {
    if (importDisabled || write.current || importRequest.current) return;
    setPending("import");
    setImportResult(undefined);
    setImportError(undefined);
    const request = uploadTrainingImportFile(file);
    importRequest.current = request;
    try {
      const result = await request;
      if (importRequest.current === request) setImportResult(result);
    } catch (cause) {
      if (importRequest.current === request) setImportError(safeMessage(
        cause instanceof Error && cause.message ? cause.message : t("无法导入训练记录。", "Could not import training records.")));
    } finally {
      if (importRequest.current === request) {
        importRequest.current = null;
        setPending(undefined);
      }
    }
  }

  async function execute(action: Action) {
    if (!connected || !status || write.current || importRequest.current || (action !== "disconnect" && !healthEnabled)) return;
    if (action === "save" && (!apiKey.trim() || invalidUrl)) return;
    const controller = new AbortController();
    write.current = controller;
    read.current?.abort();
    setPending(action);
    setError(undefined);
    try {
      let next: XunjiSyncStatus;
      if (action === "save") {
        setApiKey("");
        // Bind the new key to the displayed endpoint even if another client reconfigures the Hub concurrently.
        next = await configureXunjiSource({ apiKey: apiKey.trim(), baseUrl: customUrl?.trim() ?? defaultOrigin }, controller.signal);
      } else if (action === "disconnect") {
        next = await disconnectXunjiSource(controller.signal);
      } else {
        const result = await syncXunjiSource(undefined, controller.signal);
        next = result.status;
        if (!controller.signal.aborted && !result.ok) setError({ message: result.reason === "workouts_disallowed"
          ? t("请在同步类别中启用锻炼。", "Enable Workouts in Categories to sync.") : t("未执行同步。", "Sync was skipped.") });
      }
      if (controller.signal.aborted) return;
      setStatus(next.lastError ? { ...next, lastError: safeMessage(next.lastError, apiKey) } : next);
      if (action !== "sync") {
        setApiKey("");
        // Status exposes only the origin. Keep a custom proxy path entered in this form.
        setUrlDraft(action === "save" && customUrl && url?.origin === next.boundOrigin && url?.pathname !== "/" ? customUrl.trim() : undefined);
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof KuloApiError && cause.status === 404) {
        setStatus(null); setApiKey(""); setUrlDraft(undefined);
      } else {
        if (cause instanceof KuloApiError && (cause.status === 401 || cause.status === 403)) {
          setStatus(undefined); setApiKey(""); setUrlDraft(undefined);
        }
        setError({ message: errorMessage(cause, apiKey), retry: true });
      }
    } finally {
      if (write.current === controller) {
        write.current = null;
        setPending(undefined);
        setConfirming(false);
      }
    }
  }

  function restoreFocus() {
    requestAnimationFrame(() => {
      const target = [trigger.current, fallbackFocusRef?.current, keyInput.current].find((node) => node?.isConnected);
      target?.focus();
    });
  }

  const badge = status && sourceBadge(status);
  const message = error?.message ?? (status?.lastError && safeMessage(status.lastError, apiKey));
  const xunji = <section className="kulo-form-stack" aria-label={t("训记", "Xunji")}>
    <h4 className="kulo-group-title">{t("训记", "Xunji")}</h4>
    {!connected ? <span className="text-sm" role="status">{t("中枢已离线", "Hub offline")}</span>
      : status === null ? <span className="text-sm text-muted">{t("升级中枢后可连接训记。", "Upgrade the Hub to connect Xunji.")}</span>
      : !status && !error && <Spinner size="sm" aria-label={t("读取训记状态", "Loading Xunji status")} />}
    {connected && status && badge && <>
      <SettingsList label={t("训记连接", "Xunji connection")}>
        <div className="kulo-settings-list-row justify-between"><span>{t("连接状态", "Connection status")}</span>
          <Chip size="sm" variant="soft" color={badge.color} role="status">{badge.label}</Chip></div>
        {status.lastSyncedDate && detail(t("最近同步日期", "Last synced date"), status.lastSyncedDate)}
        {status.lastSyncAt !== undefined && detail(t("上次同步时间", "Last sync"), new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(status.lastSyncAt))}
        {status.schemaDriftCount > 0 && detail(t("未识别字段次数", "Schema drift count"), status.schemaDriftCount)}
        {savedOrigin && detail(t("绑定来源", "Bound origin"), savedOrigin)}
        <Switch className="w-full" aria-label={t("自定义服务地址", "Custom base URL")} isSelected={customUrl !== null}
          isDisabled={busy || !healthEnabled} onChange={(selected) => { setUrlDraft(selected ? savedOrigin ?? "" : null); setApiKey(""); }}>
          <Switch.Content className="kulo-settings-row kulo-settings-row--toggle">
            <Label>{t("自定义服务地址", "Custom base URL")}</Label><Switch.Control><Switch.Thumb /></Switch.Control>
          </Switch.Content>
        </Switch>
      </SettingsList>
      {customUrl !== null && <TextField className="kulo-form-field" variant="secondary" value={customUrl} isDisabled={busy || !healthEnabled}
        isInvalid={Boolean(customUrl) && invalidUrl} onChange={(value) => { setUrlDraft(value); setApiKey(""); }}>
        <Label>{t("服务地址", "Base URL")}</Label><Input type="url" autoComplete="off" />
        {customUrl && invalidUrl && <FieldError>{t("请输入有效的 HTTPS 地址。", "Enter a valid HTTPS URL.")}</FieldError>}
      </TextField>}
      <TextField className="kulo-form-field" variant="secondary" value={apiKey} onChange={setApiKey} isDisabled={busy || !healthEnabled}>
        <Label>{t("API 密钥", "API key")}</Label><Input ref={keyInput} type="password" autoComplete="new-password" />
      </TextField>
    </>}
    {connected && message && <Alert status="warning" role="alert">
      <Alert.Content><Alert.Description>{message}</Alert.Description></Alert.Content>
      {error?.retry && <Button size="sm" variant="secondary" onPress={() => setRefresh((n) => n + 1)}>{t("重试", "Retry")}</Button>}
    </Alert>}
    {connected && status && <div className="flex flex-wrap gap-2">
      <Button variant="primary" isDisabled={busy || !healthEnabled || !apiKey.trim() || invalidUrl} isPending={pending === "save"}
        onPress={() => void execute("save")}>{status.configured ? t("保存", "Save") : t("连接", "Connect")}</Button>
      {status.configured && <>
        <Button variant="secondary" isDisabled={busy || !healthEnabled || !status.enabled} isPending={pending === "sync"}
          onPress={() => void execute("sync")}>{t("立即同步", "Sync Now")}</Button>
        <Button variant="ghost" isDisabled={busy} onPress={(event) => {
          trigger.current = event.target instanceof HTMLElement ? event.target : null; setConfirming(true);
        }}>{t("断开连接", "Disconnect")}</Button>
      </>}
    </div>}
    <ConfirmDialog open={confirming} title={t("断开训记连接？", "Disconnect Xunji?")} confirmLabel={t("断开连接", "Disconnect")}
      status="danger" isPending={pending === "disconnect"} isConfirmDisabled={!connected}
      onCancel={() => setConfirming(false)} onConfirm={() => void execute("disconnect")} onCloseComplete={restoreFocus} />
  </section>;

  const firstError = importResult?.errors[0];
  return <>
    {xunji}
    <SettingsList label={t("训练记录导入", "Training record import")}>
      <div className="kulo-settings-list-row flex-wrap justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="kulo-group-title">{t("训练记录导入", "Training record import")}</h4>
          {importResult && <Chip size="sm" variant="soft" color={firstError ? "warning" : "success"} role="status">
            {firstError ? t("有错误", "Completed with errors") : t("导入完成", "Import complete")}
          </Chip>}
        </div>
        <input ref={fileInput} type="file" accept=".csv,.json,text/csv,application/json" className="hidden" disabled={importDisabled}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void importFile(file);
          }} />
        <Button variant="secondary" isPending={importing} isDisabled={importDisabled} onPress={() => fileInput.current?.click()}>
          {importing ? t("正在导入…", "Importing…") : t("导入 CSV / JSON", "Import CSV / JSON")}
        </Button>
      </div>
      {importResult && <>
        {detail(t("新增训练", "Imported sessions"), importResult.importedSessions)}
        {detail(t("更新训练", "Updated sessions"), importResult.updatedSessions)}
        {detail(t("融合锻炼", "Fused workouts"), importResult.fusedWorkouts)}
        {detail(t("错误数", "Errors"), importResult.errors.length)}
      </>}
    </SettingsList>
    {(importError || firstError) && <Alert status={importError ? "danger" : "warning"} role="alert">
      <Alert.Content>
        <Alert.Title>{firstError?.row !== undefined ? t(`第 ${firstError.row} 行`, `Row ${firstError.row}`)
          : firstError ? t("记录错误", "Record error") : t("导入失败", "Import failed")}</Alert.Title>
        <Alert.Description>{firstError ? safeMessage(firstError.message) : importError}</Alert.Description>
      </Alert.Content>
    </Alert>}
  </>;
}
