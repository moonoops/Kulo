import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { KuloIcon } from "../../kulo-icon";
import { KuloApiError } from "../../kulo-api-rest";
import { translate as t, useI18n } from "../../kulo-i18n";
import { SettingsList, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import {
  cancelKey, cancelRestore, confirmKey, dataStatus, restoreData, saveProtectedData, transferError, verifyFiles, type DataStatus,
} from "./data-transfer";

type Action = "backup" | "restore" | "key";
type Result = { row: Action; text: string };

export function DataProtectionSection({ connected }: { connected: boolean }) {
  useI18n();
  const [status, setStatus] = useState<DataStatus | null>();
  const [error, setError] = useState("");
  const [action, setAction] = useState<Action>();
  const [notice, setNotice] = useState<Result>();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    setError("");
    setStatus(undefined);
    if (!connected) return;
    const ctrl = new AbortController();
    void dataStatus(ctrl.signal).then(next => {
      if (!ctrl.signal.aborted) setStatus(next);
    }, err => {
      if (ctrl.signal.aborted) return;
      if (err instanceof KuloApiError && err.status === 403 && err.code !== "data_secure_transport_required") {
        setAction(undefined);
        setStatus(null);
      } else setError(transferError(err));
    });
    return () => ctrl.abort();
  }, [connected, refresh]);
  if (status === null) return null;
  const row = (id: Action, label: string, button: string) => (
    <div className="kulo-settings-row kulo-settings-row--toggle">
      <span className="kulo-field-label text-sm font-normal text-foreground">{label}</span>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 justify-self-end">
        {notice?.row === id && <span className="kulo-item-description" role="status">{notice.text}</span>}
        <Button size="sm" variant="outline" isDisabled={!status || !connected || (id === "restore" && !status.canRestore)}
          onPress={() => { setNotice(undefined); setAction(id); }}>{button}</Button>
      </div>
    </div>
  );
  return (
    <SettingsSection title={t("数据", "Data")} status={connected && !status && !error && <Spinner size="sm" aria-label={t("正在读取数据设置", "Loading data settings")} />}>
      {status && <SettingsList label={t("数据备份与恢复", "Backup and restore")}>
        {row("backup", t("数据备份", "Data backup"), t("下载备份", "Download backup"))}
        {row("restore", t("数据恢复", "Data restore"), t("导入备份", "Import backup"))}
        {row("key", t("数据密钥", "Data key"), status?.saved ? t("更换并保存密钥", "Replace and save key") : t("保存密钥", "Save key"))}
      </SettingsList>}
      {error && <StatusAlert status="danger" action={<Button size="sm" variant="tertiary" onPress={() => setRefresh(x => x + 1)}>{t("重试", "Retry")}</Button>}>{error}</StatusAlert>}
      {action && <DataDialog mode={action} initial={status} onStatus={setStatus} onClose={result => {
        setAction(undefined);
        if (result) setNotice(result);
        setRefresh(n => n + 1);
      }} />}
    </SettingsSection>
  );
}

function DataDialog({ mode, initial, onStatus, onClose }: {
  mode: Action; initial?: DataStatus; onStatus: (next: DataStatus) => void; onClose: (notice?: Result) => void;
}) {
  const [status, update] = useState(initial);
  const [step, navigate] = useState<Action | "verify" | "changed">(mode === "backup" && !initial?.saved ? "key" : mode);
  const [busy, setBusy] = useState(false);
  const [restored, setRestored] = useState(false);
  const [problem, fail] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [pair, select] = useState<[File?, File?]>([]);
  const [ticket, setTicket] = useState<string>();
  const [hover, setHover] = useState(-1);
  const working = useRef(false);
  const backupInput = useRef<HTMLInputElement>(null), keyInput = useRef<HTMLInputElement>(null);
  const pending = useRef<{ key?: boolean; ticket?: string }>({});
  const rotating = step === "key" && !!status?.saved;
  useSettingsPending(busy);
  // Let the save guard's layout effect settle before the verified restart.
  useEffect(() => {
    if (restored && !busy) window.location.reload();
  }, [restored, busy]);

  const clear = useCallback(async () => {
    const p = pending.current;
    if (p.key) await cancelKey();
    if (p.ticket) await cancelRestore(p.ticket);
    pending.current = {};
  }, []);
  useEffect(() => () => {
    void clear().catch(() => console.warn("Kulo data transfer cleanup deferred to timeout."));
  }, [clear]);

  async function run(fn: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    fail("");
    try { await fn(); }
    catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) fail(transferError(err));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  const close = () => void run(async () => { await clear(); onClose(); });
  const recorded = async () => {
    pending.current.key = false;
    const next = await dataStatus();
    update(next);
    onStatus(next);
    if (mode === "backup") navigate("backup");
    else if (status?.saved) navigate("changed");
    else onClose({ row: "key", text: t("已保存", "Saved") });
  };
  async function saveKey() {
    if (!status) return;
    const result = await saveProtectedData("key", status);
    if (result === "verify") {
      pending.current.key = true;
      navigate("verify");
    } else if (result === "saved") await recorded();
  }
  async function download() {
    if (!status) return;
    const result = await saveProtectedData("backup", status);
    if (result !== "canceled") onClose({ row: "backup", text: result === "saved" ? t("已保存", "Saved") : t("已开始下载", "Download started") });
  }
  function receive(index: 0 | 1, file?: File) {
    if (!file || working.current) return;
    if (step === "verify") return void run(async () => { await confirmKey(file); await recorded(); });
    if (step !== "restore") return;
    const next: [File?, File?] = [...pair];
    next[index] = file;
    select(next);
    setTicket(undefined);
    void run(async () => {
      await clear();
      if (next[0] && next[1]) {
        const id = await verifyFiles(next[0], next[1]);
        pending.current.ticket = id;
        setTicket(id);
      }
    });
  }
  function restore() {
    if (!ticket || working.current) return;
    setConfirm(false);
    void run(async () => {
      const id = ticket;
      setTicket(undefined);
      await restoreData(id);
      pending.current = {};
      setRestored(true);
    });
  }

  const entry = (index: 0 | 1, label: string) => (
    <div className={`flex min-w-0 items-center gap-3 rounded-xl border p-3 ${hover === index ? "border-foreground" : "border-border"}`}
      onDragOver={e => { e.preventDefault(); setHover(index); }} onDragLeave={() => setHover(-1)}
      onDrop={e => { e.preventDefault(); setHover(-1); receive(index, e.dataTransfer.files[0]); }}>
      <KuloIcon name={index ? "key" : "archive"} size={18} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="kulo-field-label">{label}</span>
        {pair[index] && <span title={pair[index]?.name} className="kulo-item-description truncate">{pair[index]?.name}</span>}
      </div>
      <Button size="sm" variant="outline" aria-label={index ? t("选择密钥文件", "Select key file") : t("选择备份文件", "Select backup file")}
        isDisabled={busy} onPress={() => (index ? keyInput : backupInput).current?.click()}>
        {pair[index] ? t("重新选择", "Replace") : t("选择文件", "Choose file")}
      </Button>
    </div>
  );

  const cancel = <Button variant="tertiary" isDisabled={busy} onPress={close}>{t("取消", "Cancel")}</Button>;
  let title, body, footer;
  if (step === "restore") {
    title = t("恢复数据", "Restore data");
    body = <>
      {entry(0, t("备份文件", "Backup file"))}
      {entry(1, t("密钥文件", "Key file"))}
      {busy ? <span role="status">{pending.current.ticket ? t("正在恢复数据…", "Restoring…") : t("正在验证文件…", "Verifying files…")}</span>
        : ticket && <span className="inline-flex items-center gap-2 text-success" role="status"><KuloIcon name="check-circle" size={16} />
          {t("验证通过，可以恢复数据。", "Files verified. Ready to restore.")}</span>}
      <p>{t("恢复将覆盖当前 Kulo 的全部数据，此操作无法撤销。", "Restoring replaces all current Kulo data. This cannot be undone.")}</p>
    </>;
    footer = <>{cancel}<Button variant="danger" isDisabled={!ticket || busy} onPress={() => setConfirm(true)}>{title}</Button></>;
  } else if (step === "key") {
    title = mode === "backup" ? t("先保存数据密钥", "Save your data key first") : t("保存数据密钥", "Save data key");
    body = <p>{t("恢复数据需要备份文件和对应的密钥文件。当前密钥只能下载一次，请妥善保管。", "You need the backup and its matching key to restore data. You can download this key only once.")}</p>;
    footer = <>{cancel}<Button isPending={busy} isDisabled={busy} onPress={() => void run(saveKey)}>{t("保存密钥", "Save key")}</Button></>;
  } else if (step === "verify") {
    title = t("验证密钥文件", "Verify key file");
    body = <p>{t("请重新选择刚刚下载的密钥文件，验证后生效。", "Choose the key file you just downloaded. It will take effect after verification.")}</p>;
    footer = <>{cancel}<Button isPending={busy} isDisabled={busy} onPress={() => keyInput.current?.click()}>{t("选择密钥文件", "Select key file")}</Button></>;
  } else if (step === "changed") {
    title = t("密钥已更换", "Key replaced");
    body = <p>{t("建议使用新密钥重新备份。历史备份仍需对应的旧密钥。", "Make a new backup with this key. Earlier backups still require their original key.")}</p>;
    footer = <><Button variant="tertiary" onPress={close}>{t("完成", "Done")}</Button>
      <Button onPress={() => navigate("backup")}>{t("立即备份", "Back up now")}</Button></>;
  } else {
    title = t("数据备份", "Back up data");
    body = <p>{t("生成备份可能需要一些时间。恢复数据时需要提供对应的密钥文件。", "Creating a backup may take some time. You will need the matching key file to restore it.")}</p>;
    footer = <>{cancel}<Button isPending={busy} isDisabled={busy} onPress={() => void run(download)}>
      {busy ? t("正在生成备份…", "Preparing backup…") : t("生成并下载备份", "Create and download backup")}</Button></>;
  }

  if (rotating) return <ConfirmDialog open title={t("更换数据密钥？", "Replace data key?")}
    description={<><p>{t("启用新密钥后，旧密钥将无法解锁当前数据和新备份。历史备份仍需对应的旧密钥。新密钥只能下载一次。", "The old key will no longer unlock current data or new backups. Keep it for earlier backups. You can download the new key only once.")}</p>
      {problem && <StatusAlert status="danger">{problem}</StatusAlert>}</>}
    confirmLabel={t("更换并保存", "Replace and save")} isPending={busy} onConfirm={() => void run(saveKey)} onCancel={close} />;
  return <>
    <AppModal open title={title} onClose={close} size="sm" busy={busy} footer={footer}>
      <div className="flex min-w-0 flex-col gap-3">
        {body}
        {problem && <StatusAlert status="danger">{problem}</StatusAlert>}
        <input type="file" hidden ref={backupInput} accept=".kulobackup" aria-label={t("备份文件", "Backup file")}
          onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; receive(0, file); }} />
        <input type="file" hidden ref={keyInput} accept=".kulokey" aria-label={t("密钥文件", "Key file")}
          onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; receive(1, file); }} />
      </div>
    </AppModal>
    <ConfirmDialog open={confirm} title={t("确认覆盖当前数据？", "Replace current data?")}
      description={t("备份将替换当前 Kulo 数据，持续任务将暂停。恢复后需重新授权关联目录。", "The backup will replace current Kulo data. Ongoing tasks will pause and linked folders will need authorization again.")}
      confirmLabel={t("确认恢复", "Confirm restore")} onCancel={() => setConfirm(false)} onConfirm={restore} />
  </>;
}
