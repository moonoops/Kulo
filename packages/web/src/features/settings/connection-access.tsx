import { useState, type ReactNode } from "react";
import { Button, Table } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { AppModal, FormField, SettingsTable, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { translate as t } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { ConnectionIcon } from "./connection-icon";
import { guardImeEnter } from "./device-api";
import { kvRow, modalFooter, onSubmitForm, srSwitch, TableCols, td } from "./settings-shared-utils";

export type AccessFields = { remark: string; allAgentsAvailable: boolean };
export const initialAccess = (c?: Partial<AccessFields>): AccessFields => ({ remark: c?.remark ?? "", allAgentsAvailable: c?.allAgentsAvailable === true });
export const sharingLabel = () => t("所有Agent可用", "Available to all Agents");
export const deviceLabel = () => t("所在设备", "Device");
export const accountLabel = () => t("账号", "Account");
export const methodLabel = () => t("接入方式", "Connection method");
export const saveError = () => t("保存失败，请刷新后重试。", "Couldn’t save. Refresh and try again.");
export const driverName = (driver: P.DeviceConnectionDriver) => ({
  "lark-cli": t("飞书", "Lark"), gh: "GitHub", "macos-notifications": t("macOS 通知中心", "macOS Notification Center"),
  messages: t("信息", "Messages"), mail: t("邮件", "Mail"), "spark-mail": "Spark Mail",
  "apple-health": t("Apple 健康", "Apple Health"), "home-assistant": t("米家 / Home Assistant", "Mi Home / Home Assistant"),
})[driver];
export const transportName = (c: P.ConnectionRecordView) => {
  if (c.kind === "mcp") return "MCP";
  if (c.driverId === "gh") return "GitHub CLI";
  if (c.driverId === "lark-cli") return "lark-cli";
  if (c.appId === "messages" || c.appId === "mail") return t("系统授权", "System access");
  return ({
    native: t("系统授权", "System access"), api: t("官方 API", "Official API"), cli: "CLI", mcp: "MCP", ssh: "SSH",
    webhook: "Webhook", sync: t("设备同步", "Device sync"), channel: t("消息渠道", "Messaging channel"),
  })[c.transport ?? (c.kind === "app" ? "api" : "native")];
};

export function ConnectionAccessFields(p: {
  value: AccessFields; onChange: (value: AccessFields) => void; disabled: boolean; sharingOnly?: boolean;
}) {
  return <>
    {!p.sharingOnly && <FormField label={t("备注", "Note")} placeholder={t("可选，例如工作账号", "Optional, e.g. Work account")} maxLength={120}
      isDisabled={p.disabled} value={p.value.remark} onChange={(remark) => p.onChange({ ...p.value, remark })} />}
    <SwitchRow layout="form" label={sharingLabel()} isSelected={p.value.allAgentsAvailable} isDisabled={p.disabled}
      description={t("关闭时仅 Kulo 主 Agent 和内置计划管理服务可直接使用。", "When off, only the main Kulo Agent and the built-in plan management service have direct access.")}
      onChange={(allAgentsAvailable) => p.onChange({ ...p.value, allAgentsAvailable })} />
  </>;
}

export type ConnectionRow = {
  id: string; service: string; title: string; icon: ReactNode; account?: string; remark?: string; method: string;
  device: string; deviceId?: string; issue?: string; shared?: boolean; disabled: boolean; readOnly: boolean;
  onOpen?: () => void; onShare: (value: boolean) => void;
};

export function ConnectionTable({ rows, loading }: { rows: ConnectionRow[]; loading: boolean }) {
  if (!rows.length) return <div className="kulo-list-surface"><div className="kulo-table-empty-state" role="status">
    {loading ? t("加载中…", "Loading…") : t("尚未添加连接", "No connections added")}
  </div></div>;
  const rowKey = (r: ConnectionRow) => JSON.stringify([r.service, r.deviceId || r.device, r.account?.toLowerCase()]);
  const methods = new Map<string, Set<string>>();
  for (const row of rows) {
    const key = rowKey(row);
    if (!methods.has(key)) methods.set(key, new Set());
    methods.get(key)!.add(row.method);
  }
  return <SettingsTable className="kulo-connection-table" ariaLabel={t("我的连接", "My connections")} busy={loading} columns={<TableCols cols={[
    ["account", t("应用与账号", "App & account"), "primary", true], ["device", deviceLabel(), "detail"],
    ["shared", sharingLabel(), "actions"],
  ]} />}>
    {rows.map((row) => {
      const method = methods.get(rowKey(row))!.size > 1 ? row.method : undefined;
      const detail = [row.account, row.remark !== row.account && row.remark, method].filter(Boolean).join(" · ");
      const label = [row.title, detail, row.device].filter(Boolean).join(" · ");
      return <Table.Row id={row.id} key={row.id} textValue={label} className={row.onOpen ? "cursor-pointer" : undefined} onAction={row.onOpen}>
        {td("primary", <div className="kulo-connection-name">
          {row.icon}
          <div className="kulo-connection-copy">
            <span className="kulo-item-title">{row.title}</span>
            {detail && <span className="kulo-item-description">{detail}</span>}
            {row.issue && <span className="text-xs text-warning">{row.issue}</span>}
          </div>
        </div>)}
        {td("detail", <span className="whitespace-normal break-words">{row.device}</span>)}
        {td("actions", <div className="kulo-settings-table-action-group">
          {srSwitch({ label: `${label} · ${sharingLabel()}`, isSelected: !!row.shared, isDisabled: row.disabled, isReadOnly: row.readOnly, onChange: row.onShare })}
          <Button isIconOnly size="sm" variant="ghost" isDisabled={!row.onOpen} aria-label={t(`管理 ${label}`, `Manage ${label}`)} onPress={row.onOpen}>
            <KuloIcon name="chevron-right" size={16} />
          </Button>
        </div>)}
      </Table.Row>;
    })}
  </SettingsTable>;
}

export function ConnectionDetails(p: {
  connection: P.ConnectionRecordView; device: string; issue?: string; children?: ReactNode; busy: boolean; disabled: boolean;
  error?: string; onClose: () => void; onSave: (fields: P.ConnectionAccessUpdate) => void; onDisconnect?: () => void;
}) {
  const { connection: c, disabled } = p;
  const [access, setAccess] = useState(() => initialAccess(c));
  const remark = access.remark.trim();
  const changed = remark !== (c.remark ?? "") || access.allAgentsAvailable !== Boolean(c.allAgentsAvailable);
  const name = c.driverId ? driverName(c.driverId) : c.name;
  const account = c.accountLabel || c.username || (c.driverId === "lark-cli" ? c.profile : undefined);
  const save = () => {
    if (changed && !disabled) p.onSave({ expectedRevision: c.revision, remark, allAgentsAvailable: access.allAgentsAvailable });
  };
  return <AppModal open title={name} onClose={p.onClose} busy={p.busy} isDirty={changed} confirmDiscardWhenDirty
    titleAddon={<ConnectionIcon {...c} />} footer={
      <>
        {p.onDisconnect && <Button className="mr-auto" variant="danger-soft" isDisabled={disabled} onPress={p.onDisconnect}>{t("断开连接", "Disconnect")}</Button>}
        {modalFooter({ formId: "kulo-connection-access", busy: p.busy, confirmDisabled: disabled || !changed,
          confirmLabel: t("保存", "Save"), onCancel: p.onClose })}
      </>
    }>
    <form onKeyDown={guardImeEnter} id="kulo-connection-access" className="kulo-form-stack" onSubmit={onSubmitForm(save)}>
      <div className="kulo-list-surface">
        {account && kvRow(accountLabel(), account)}
        {kvRow(deviceLabel(), p.device)}
        {kvRow(methodLabel(), transportName(c))}
      </div>
      {p.issue && <StatusAlert status="warning">{p.issue}</StatusAlert>}
      <ConnectionAccessFields value={access} onChange={setAccess} disabled={disabled} />
      {p.children}
      {p.error && <StatusAlert status="danger">{p.error}</StatusAlert>}
    </form>
  </AppModal>;
}
