import { useRef, useState, type ReactNode } from "react";
import { Spinner, Table } from "@heroui/react";
import { redactSecrets, type ExtensionRecord, type ExtensionStatus, type ExtensionWorkspaceSnapshot, type SettingsAssistantContext } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n, type KuloLanguage } from "../../kulo-i18n";
import { generateClientId } from "../../lib/async-hooks";
import { runSnap, td } from "./computer-use-module";
import { SettingsSection } from "./settings-layout";
import {
  actionBtn, bindMapRef, focusLater, FormField, loadingRow, modalFooter, onSubmitForm, srSwitch, statusChip, TableCols, useKeyedAction, useRemoteSnapshot,
} from "./settings-shared-utils";

const TRANSITIONAL = new Set<ExtensionStatus>(["installing", "starting", "stopping", "removing"]);
type Target = NonNullable<SettingsAssistantContext["target"]>;
type PageOp = "install" | "enable" | "stop" | "remove";
type Pair = readonly [string, string];
const BUILTIN_NAMES: Readonly<Record<string, Pair>> = { "billion-context": ["Billion Context 上下文压缩", "Billion Context Compaction"] };
const BUILTIN_STAGES: Readonly<Record<string, string>> = {
  "等待执行": "Waiting to run", "安装并验证上下文压缩内核": "Installing and verifying compaction kernel",
  "接入主会话压缩": "Connecting compaction to main chat", "保存上下文并停止扩展": "Saving context and stopping extension",
  "删除受管程序并保留会话历史": "Removing managed package while preserving history",
  "已完成": "Completed", "未完成": "Failed", "已取消": "Cancelled",
};
const STATUS_LABELS: Record<ExtensionStatus, Pair> = {
  not_installed: ["未安装", "Not installed"], installing: ["安装中", "Installing"], stopped: ["已停止", "Stopped"],
  starting: ["启动中", "Starting"], running: ["运行中", "Running"], stopping: ["停止中", "Stopping"],
  removing: ["删除中", "Deleting"], error: ["异常", "Error"],
};
const pick = (pair: Pair, lang?: KuloLanguage) => (lang ? pair[lang === "en" ? 1 : 0] : t(pair[0], pair[1]));
const stack = (c: ReactNode) => <div className="kulo-settings-table-stack">{c}</div>;

export function extensionDisplayName(ext: Pick<ExtensionRecord, "id" | "name">, language?: KuloLanguage): string {
  const b = BUILTIN_NAMES[ext.id];
  return b && (ext.name === b[0] || ext.name === b[1]) ? pick(b, language) : ext.name;
}
export function extensionJobStageLabel(stage: string, language?: KuloLanguage): string {
  const en = BUILTIN_STAGES[stage];
  return en ? pick([stage, en], language) : redactSecrets(stage);
}
export function extensionVersionLabel(ext: ExtensionRecord): string {
  const p = ext.packageName ? `${ext.packageName} ` : "";
  return ext.installedVersion ? `${p}${ext.installedVersion}`
    : ext.availableVersion ? t(`可安装 ${p}${ext.availableVersion}`, `Available: ${p}${ext.availableVersion}`) : t("未安装", "Not installed");
}

export function OtherExtensionsModule({ snapshot: incoming, connected, disabled = false, target, onRequest, onRefresh }: {
  snapshot?: ExtensionWorkspaceSnapshot; connected: boolean; disabled?: boolean; target?: Target;
  onRequest: (target?: Target, prompt?: string) => void; onRefresh: () => void;
}) {
  const { language } = useI18n();
  const { snapshot, accept, loading, error: loadError, refresh } = useRemoteSnapshot(
    incoming, connected, kuloRest.getExtensions, (prev, next) => (!prev || next.revision >= prev.revision ? next : prev), t("读取扩展失败", "Failed to load extensions"),
  );
  const act = useKeyedAction(t("扩展操作未完成", "Extension action failed"));
  const [remove, setRemove] = useState<ExtensionRecord>();
  const [addUrl, setAddUrl] = useState<string | null>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const off = !connected || disabled || Boolean(act.busy);

  const operate = (ext: ExtensionRecord, operation: PageOp) => {
    if (off || TRANSITIONAL.has(ext.status)) return;
    runSnap(act, accept, onRefresh, `${operation}:${ext.id}`,
      () => kuloRest.manageExtension(ext.id, { operation, expectedRevision: ext.revision, commandId: generateClientId("extension") }),
      {
        onDone: () => {
          if (operation !== "remove") return;
          setRemove(undefined);
          focusLater(() => refs.current.get(`m:${ext.id}`)?.focus());
        },
        onErr: (msg) => {
          act.setError(msg);
          setRemove(undefined);
          void refresh(false);
          onRefresh();
        },
      });
  };
  const visibleError = act.error ?? loadError;
  const rmName = remove ? extensionDisplayName(remove, language) : t("扩展", "Extension");
  const cols = [
    ["name", t("名称", "Name"), "primary", true], ["version", t("版本", "Version"), "meta"],
    ["status", t("状态", "Status"), "meta"], ["enabled", t("启用", "Enable"), "toggle"], ["actions", t("操作", "Actions"), "actions"],
  ] as const;

  const renderExt = (ext: ExtensionRecord) => {
    const name = extensionDisplayName(ext, language);
    const installed = Boolean(ext.installedVersion);
    const blocked = off || TRANSITIONAL.has(ext.status);
    const statusText = pick(STATUS_LABELS[ext.status], language);
    const job = [...snapshot!.jobs].reverse().find((j) => j.extensionId === ext.id && (j.status === "queued" || j.status === "running"));
    const rowBtn = (zh: string, en: string, onPress: () => void, o?: Parameters<typeof actionBtn>[2]) =>
      actionBtn(t(zh, en), onPress, { ariaLabel: t(`${zh}${name}`, `${en} ${name}`), isDisabled: blocked, ...o });
    return (
      <Table.Row key={ext.id} id={ext.id} textValue={name}>
        {td("primary", stack(<><span className="kulo-item-title">{name}</span>{ext.error && <span className="break-words text-xs text-danger">{redactSecrets(ext.error)}</span>}</>))}
        {td("meta", <span className="text-sm">{extensionVersionLabel(ext)}</span>)}
        {td("meta", stack(<>
          {statusChip(statusText, ext.status === "running" ? "success" : ext.status === "error" ? "danger" : "default")}
          {job && (
            <span className="flex items-center gap-1.5 whitespace-normal break-words text-xs text-muted" role="status">
              <Spinner size="sm" aria-label={t(`${name}${statusText}`, `${name}: ${statusText}`)} />{extensionJobStageLabel(job.stage, language)}
            </span>
          )}
        </>))}
        {td("toggle", (
          <div className="kulo-settings-table-toggle-group">
            {srSwitch({
              size: "sm", label: t(`启用${name}`, `Enable ${name}`), isSelected: ext.enabled,
              isDisabled: blocked || !installed, onChange: (e) => operate(ext, e ? "enable" : "stop"),
            })}
          </div>
        ))}
        {td("actions", (
          <div className="kulo-settings-table-action-group">
            {!installed && rowBtn("安装", "Install", () => operate(ext, "install"), { isPending: act.busy === `install:${ext.id}` })}
            {rowBtn("管理", "Manage", () => onRequest({ kind: "extension", id: ext.id }), {
              btnRef: bindMapRef(refs, `m:${ext.id}`), ariaPressed: target?.kind === "extension" && target.id === ext.id, isDisabled: !connected || disabled,
            })}
            {ext.enabled && rowBtn("停止", "Stop", () => operate(ext, "stop"), { isPending: act.busy === `stop:${ext.id}` })}
            {(installed || ext.status === "error") && rowBtn("删除", "Delete", () => setRemove(ext), { btnRef: bindMapRef(refs, `r:${ext.id}`) })}
          </div>
        ))}
      </Table.Row>
    );
  };

  return (
    <SettingsSection
      title={t("其他扩展", "Other extensions")}
      action={actionBtn(t("添加扩展", "Add extension"), () => setAddUrl(""), { btnRef: addBtn, variant: "secondary", isDisabled: off })}
    >
      {visibleError && (
        <StatusAlert status="danger" title={t("操作未完成", "Action failed")} action={actionBtn(t("刷新", "Refresh"), () => {
          act.setError(undefined);
          void refresh();
        }, { variant: "secondary", isDisabled: !connected || loading || Boolean(act.busy) })}>
          {visibleError}
        </StatusAlert>
      )}
      {loading && !snapshot && loadingRow(t("加载扩展…", "Loading extensions…"))}
      {snapshot && (
        <SettingsTable
          wide ariaLabel={t("其他扩展列表", "Other extensions")} className="kulo-capabilities-table"
          emptyState={<div className="kulo-table-empty-state">{t("尚无扩展", "No extensions")}</div>} columns={<TableCols cols={cols} />}
        >
          {snapshot.items.map(renderExt)}
        </SettingsTable>
      )}
      <AppModal
        open={addUrl !== null} onClose={() => setAddUrl(null)} returnFocusTo={addBtn} size="sm"
        title={t("添加扩展", "Add extension")} bodyClassName="kulo-form-stack"
        footer={modalFooter({
          formId: "kulo-extension-add-form", confirmLabel: t("评估接入", "Evaluate"),
          confirmDisabled: !connected || disabled || !(addUrl ?? "").trim(), onCancel: () => setAddUrl(null),
        })}
      >
        <form id="kulo-extension-add-form" className="kulo-form-stack" onSubmit={onSubmitForm(() => {
          const url = (addUrl ?? "").trim();
          if (!url || off) return;
          setAddUrl(null);
          onRequest(undefined, t(`评估这个项目能否接入 Kulo：${url}`, `Evaluate whether this project can be integrated into Kulo: ${url}`));
        })}>
          <FormField
            label={t("项目链接", "Project URL")} type="url" value={addUrl ?? ""} onChange={setAddUrl}
            isRequired isDisabled={!connected || disabled} autoFocus spellCheck={false} placeholder="https://github.com/..."
          />
        </form>
      </AppModal>
      <ConfirmDialog
        open={Boolean(remove)} title={t(`删除${rmName}？`, `Delete ${rmName}?`)}
        description={t("保留主对话和历史记录。", "The main conversation and history will be kept.")}
        confirmLabel={t("删除", "Delete")} isPending={Boolean(act.busy)}
        onCancel={() => {
          const id = remove?.id;
          setRemove(undefined);
          if (id) focusLater(() => refs.current.get(`r:${id}`)?.focus());
        }}
        onConfirm={() => { if (remove) operate(remove, "remove"); }}
      />
    </SettingsSection>
  );
}
