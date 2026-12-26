import { useEffect, useRef, useState } from "react";
import { Button, Table, Tabs } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { kuloRest, type AssistantWorkspaceView } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useKeyedAction } from "../../lib/async-hooks";
import { AppleHealthConfigModal } from "./apple-health-modal";
import { HomeAssistantConfigModal } from "./assistant-awareness-section";
import { ComposioAppsModal, ComposioConfigModal, McpOAuthModal } from "./composio-config-modal";
import { CredentialConfigModal, SshFollowupModal, type CredentialModalKind } from "./connection-followup";
import { ConnectionDetails, ConnectionTable, driverName, saveError, sharingLabel, transportName, type ConnectionRow } from "./connection-access";
import { TelegramConnectionModal, useTelegramConnections, type TelegramChannel } from "./push-channel-telegram";
import { openNativeAppPermissionSettings } from "../system-permissions/system-permissions";
import { ConnectionIcon } from "./connection-icon";
import { AddAppModal } from "./mcp-add-modal";
import type { SettingsAssistantEntryIntent, SshCredentialPrefill } from "./settings-assistant-actions";
import { ActionMenu, TabStrip } from "./model-selection-fields";
import { useSettingsPending } from "./settings-save-activity";
import { SettingsSection } from "./settings-layout";
import { actionBtn, focusLater, loadingRow, srSwitch, statusChip, TableCols, td } from "./settings-shared-utils";
import "./connections-module.css";

export type ConnectionPrepare = (fields?: Omit<P.ConnectionPrepareRequest, "clientId">) => Promise<void>;
type ActiveModal =
  | { kind: "add" | "ha" | "health" }
  | { kind: "telegram"; channel?: TelegramChannel }
  | { kind: "details"; c: P.ConnectionRecordView }
  | { kind: "oauth"; c: P.ConnectionRecordView; force: boolean }
  | { kind: "comp-cfg"; c: P.ConnectionRecordView | null }
  | { kind: "comp-apps" | "ssh"; c: P.ConnectionRecordView }
  | { kind: "cred"; mode: "create"; init: CredentialModalKind; sshPrefill?: SshCredentialPrefill }
  | { kind: "cred"; mode: "edit"; c: P.ConnectionRecordView }
  | { kind: "remove"; c: P.ConnectionRecordView; cat: P.ConnectionCategory };

const PANEL_CLS = "data-[inert=true]:hidden";
const HA_GUIDE = () => t(
  "请引导我一步步将米家无损接入 Home Assistant，并说明如何在 Home Assistant 生成长期访问令牌。",
  "Guide me step-by-step to connect Mi Home to Home Assistant and generate a long-lived access token.",
);

export const connectionStatusLabel = (c: P.ConnectionRecordView): string => ({
  verified: t("可用", "Available"), incomplete: t("待补全", "Incomplete"),
  error: t("需要处理", "Needs attention"), saved: t("已保存", "Saved"),
})[c.status];

export function mcpConnectionStatus(c: P.ConnectionRecordView): { color: "success" | "warning" | "danger" | "default"; label: string } {
  if (c.mcpDisabled) return { color: "default", label: t("已禁用", "Disabled") };
  if (c.status === "verified") {
    const n = c.mcpTools?.length;
    return { color: "success", label: n ? t(`已连接 · ${n} 项工具`, `Connected · ${n} tools`) : t("已连接", "Connected") };
  }
  if (c.mcpTransport === "http" && c.mcpAuthMode === "oauth" && !c.mcpOAuthAuthorized) {
    return c.status === "error"
      ? { color: "danger", label: t("需要重新授权", "Re-authorization required") }
      : { color: "warning", label: t("待授权", "Sign in required") };
  }
  return c.status === "error" ? { color: "danger", label: t("需要处理", "Needs attention") } : { color: "default", label: t("已保存", "Saved") };
}

const urlHost = (url?: string) => (url ? URL.parse(url)?.host ?? url : "");

export function connectionAddress(c: P.ConnectionRecordView): string {
  if (c.kind === "ssh") return c.host ? `${c.host}${c.port && c.port !== 22 ? `:${c.port}` : ""}` : "";
  if (c.kind === "mcp") return c.mcpTransport === "stdio" ? (c.mcpCommand ?? "") : urlHost(c.url);
  if (c.kind === "custom" || c.category === "information") return "";
  return c.username || urlHost(c.url);
}

export const connectionCategory = (c: P.ConnectionRecordView): P.ConnectionCategory =>
  c.category ?? (c.kind === "app" || c.kind === "mcp" || c.kind === "connector" ? "app" : "credential");

export const applicationStatusLabel = (app: P.ConnectionApplicationView): string => ({
  connected: t("已连接", "Connected"), needs_attention: t("需要处理", "Needs attention"),
  unavailable: t("暂不可用", "Unavailable"), disconnected: t("未连接", "Disconnected"),
})[app.status];

function connectionIssue(c: P.ConnectionRecordView) {
  if (c.deviceStatus) return ({
    offline: t("设备离线", "Device offline"), unsupported: t("设备暂不支持", "Unsupported on this device"),
    needs_auth: t("需重新授权", "Sign in again"), paused: t("已停用", "Paused"),
  })[c.deviceStatus];
  if (c.kind === "mcp") return c.mcpDisabled || c.status !== "verified" ? mcpConnectionStatus(c).label : undefined;
  return c.status !== "verified" ? connectionStatusLabel(c) : undefined;
}

const rowBtn = (zh: string, en: string, name: string, onPress: () => void, o?: { v?: "ghost" | "secondary"; off?: boolean; pending?: boolean; aria?: string }) =>
  actionBtn(t(zh, en), onPress, { variant: o?.v ?? "ghost", ariaLabel: o?.aria ?? t(`${zh}${name}`, `${en} ${name}`), isPending: o?.pending, isDisabled: o?.off });

export function ConnectionsModule(p: {
  informationOnly?: boolean; envs?: P.EnvNodeDescriptor[]; clientId?: string; snapshot: P.ConnectionWorkspaceSnapshot | null; loading: boolean;
  error: string | null; connected: boolean; localEnvId?: string; preparing?: boolean;
  onPrepare: ConnectionPrepare; onRefresh: () => void;
  entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
  assistant?: AssistantWorkspaceView | null; onAssistantUpdated?: (next: AssistantWorkspaceView) => void;
  onRequestAssistantPrompt?: (prompt: string) => void;
}) {
  useI18n();
  const { snapshot: snap, connected, loading, onRefresh, assistant } = p;
  const [view, setView] = useState<"app" | "credential">("app");
  const telegram = useTelegramConnections(Boolean(!p.informationOnly && snap && connected));
  const [modal, setModal] = useState<ActiveModal | null>(null);
  const act = useKeyedAction();
  const rootRef = useRef<HTMLElement>(null);
  const retFocus = useRef<HTMLElement | null>(null);
  const sshOk = snap?.sshSupported !== false;
  const canManage = Boolean(snap?.canManageHub ?? assistant?.canManageHub ?? snap?.localHost ?? assistant?.localHost);

  const hub = p.envs?.find((env) => env.kind === "local");
  const hubName = hub?.name ? `${hub.name} (Hub)` : "Hub";
  const device = (c: { deviceId?: string; deviceName?: string }) => {
    const env = p.envs?.find((env) => env.id === c.deviceId);
    const name = env?.name || c.deviceName;
    if (!name) return c.deviceId && c.deviceId !== "local" ? c.deviceId : hubName;
    if (env?.kind === "local") return hubName;
    return p.envs?.some((d) => d.id !== c.deviceId && d.name === name) ? `${name} · ${c.deviceId?.slice(-6)}` : name;
  };
  useEffect(() => {
    const it = p.entryIntent;
    if (!it || it.module !== "connections" || !snap) return;
    if (!canManage && it.intent) {
      act.setError(t("请在有管理权限的电脑上添加。", "Add this connection from an authorized computer."));
      p.onIntentHandled?.(it.id);
      return;
    }
    if (it.tab === "information") {
      if (it.intent === "add-connection") void prepare({ category: "information", kind: "custom" });
      p.onIntentHandled?.(it.id);
      return;
    }
    if (p.informationOnly) return;
    if (it.tab) setView(it.tab);
    if (it.intent === "add-connection" && it.tab !== "credential") {
      setView("app");
      open({ kind: "add" });
      p.onIntentHandled?.(it.id);
    } else if (it.intent === "add-ssh-credential" || it.intent === "add-connection") {
      setView("credential");
      act.setError(undefined);
      setModal({
        kind: "cred", mode: "create", init: it.intent === "add-ssh-credential" && sshOk ? "ssh" : "account",
        ...(it.sshPrefill ? { sshPrefill: it.sshPrefill } : {}),
      });
      p.onIntentHandled?.(it.id);
    } else if (it.tab) p.onIntentHandled?.(it.id);
  }, [p.entryIntent?.id, p.entryIntent?.module, p.entryIntent?.intent, p.entryIntent?.tab, p.onIntentHandled, !!snap, canManage]);

  const prepare: ConnectionPrepare = async (fields) => {
    await act.run("prep", () => p.onPrepare(fields), { onError: () => act.setError(t("无法打开设置，请重试。", "Could not open settings. Try again.")) });
  };

  const open = (next: ActiveModal) => {
    act.setError(undefined);
    retFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setModal(next);
  };

  const close = (o?: { refresh?: boolean; removed?: boolean }) => {
    setModal(null);
    act.setError(undefined);
    if (o?.refresh) onRefresh();
    focusLater(() => {
      if (!o?.removed && retFocus.current?.isConnected) retFocus.current.focus();
      else (rootRef.current?.querySelector<HTMLElement>('[role="tabpanel"]:not([inert]) button:not(:disabled)')
        ?? rootRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?? rootRef.current?.querySelector<HTMLElement>('button:not(:disabled)'))?.focus();
    });
  };

  const failed = () => { act.setError(saveError()); onRefresh(); };
  const disconnect = () => {
    if (modal?.kind !== "remove" || !connected || !canManage) return;
    const { c } = modal;
    void act.run(`rm:${c.id}`, () => kuloRest.deleteConnection(c.id, c.revision), {
      onSuccess: () => close({ refresh: true, removed: true }), onError: failed,
    });
  };
  const update = (c: P.ConnectionRecordView, fields: P.ConnectionAccessUpdate, dismiss = false) => {
    if (!connected || !canManage) return;
    void act.run(`save:${c.id}`, () => kuloRest.updateConnectionAccess(c.id, fields), {
      onSuccess: () => dismiss ? close({ refresh: true }) : onRefresh(), onError: failed,
    });
  };
  const share = (c: P.ConnectionRecordView) => (allAgentsAvailable: boolean) => update(c, { expectedRevision: c.revision, allAgentsAvailable });

  const unavail = Boolean(snap && !snap.vault.available);
  const busy = Boolean(act.busy);
  useSettingsPending(busy);
  // Disabling a focused switch during a save blurs it. A temporary read-only state preserves Tab navigation.
  const unavailable = !connected || Boolean(p.preparing) || !canManage;
  const off = unavailable || busy;
  const apps = snap?.applications ?? [];
  const isPending = (id: string) => Boolean(p.clientId && snap?.inputs.some((i) => i.clientId === p.clientId && i.status === "pending" && i.connectionId === id));
  const retryBtn = actionBtn(t("重试", "Retry"), () => { act.setError(undefined); onRefresh(); }, { variant: "secondary", isDisabled: !connected || loading });
  const addBtn = (aria: string, onPress?: () => void, pending?: boolean, label?: string) => (
    <Button size="sm" variant="secondary" aria-label={aria} isPending={pending} isDisabled={off} onPress={onPress}>
      <KuloIcon name="add" size={16} />{label ?? t("添加", "Add")}
    </Button>
  );
  const appRows = (): ConnectionRow[] => [
    ...(snap?.connections.filter((c) => connectionCategory(c) === "app") ?? []).map((c) => ({
      id: c.id, title: c.driverId ? driverName(c.driverId) : c.name,
      service: c.driverId === "gh" ? "github" : c.driverId || c.appId || c.mcpPresetId?.replace(/-mcp$/, "") || c.name,
      account: c.accountLabel || c.username || (c.driverId === "lark-cli" ? c.profile : undefined), remark: c.remark, method: transportName(c), icon: <ConnectionIcon {...c} />,
      issue: connectionIssue(c), device: device(c), deviceId: c.deviceId ?? hub?.id, shared: c.allAgentsAvailable,
      disabled: unavailable || isPending(c.id), readOnly: busy, onOpen: () => open({ kind: "details", c }), onShare: share(c),
    })),
    ...telegram.channels.map((channel) => ({
      id: `telegram:${channel.id}`, title: "Telegram", service: "telegram", icon: <ConnectionIcon driverId="telegram" />,
      account: channel.accountLabel || channel.name, remark: channel.remark, method: "Bot", device: channel.deviceId === "local" ? hubName : device(channel), deviceId: channel.deviceId,
      issue: !channel.enabled ? t("已停用", "Paused") : !channel.ready ? t("需重新绑定", "Bind again") : channel.lastErrorCode ? t("投递异常", "Delivery failed") : undefined,
      shared: channel.allAgentsAvailable, disabled: !connected || !telegram.canManage, readOnly: busy || telegram.loading,
      onOpen: telegram.canManage ? () => open({ kind: "telegram", channel }) : undefined,
      onShare: (value: boolean) => void act.run(`tg:${channel.id}`, () => telegram.setShared(channel, value), { onError: () => { act.setError(saveError()); void telegram.refresh(); } }),
    })),
  ];

  const renderRecords = (cat: "credential" | "information") => (
    <SettingsTable ariaLabel={cat === "credential" ? t("凭据列表", "Credentials") : t("参考信息列表", "Reference information")}
      columns={<TableCols cols={[
        ["name", t("名称", "Name"), "primary", true], ["status", t("状态", "Status"), "meta"],
        ...(cat === "credential" ? [["share", sharingLabel(), "actions"] as const] : []), ["actions", t("操作", "Actions"), "actions"],
      ]} />}
      emptyState={<div className="kulo-table-empty-state">{cat === "credential" ? t("尚未添加凭据", "No credentials added") : t("尚未保存参考信息", "No reference information saved")}</div>}
    >
      {(snap?.connections.filter((c) => connectionCategory(c) === cat) ?? []).map((c) => {
        const disabled = unavailable || isPending(c.id);
        const locked = disabled || busy;
        const ok = c.status === "verified";
        const detail = [connectionAddress(c), c.remark].filter(Boolean).join(" · ");
        return <Table.Row key={c.id} id={c.id} textValue={c.name}>
          {td("primary", <div className="kulo-connection-name"><ConnectionIcon kind={c.kind} category={cat} />
            <div className="kulo-connection-copy"><span className="kulo-item-title">{c.name}</span>
              {detail && <span className="kulo-item-description">{detail}</span>}
            </div>
          </div>)}
          {td("meta", statusChip(connectionStatusLabel(c), ok ? "success" : c.status === "error" ? "danger" : "default"))}
          {cat === "credential" && td("actions", srSwitch({ label: `${c.name} · ${sharingLabel()}`, isSelected: !!c.allAgentsAvailable, isDisabled: disabled, isReadOnly: busy, onChange: share(c) }))}
          {td("actions", <div className="kulo-settings-table-action-group">
            {c.kind === "ssh" && c.hasCredential && Boolean(c.host && c.username) && rowBtn(ok ? "重新验证" : "连接", ok ? "Verify again" : "Connect", c.name, () => open({ kind: "ssh", c }), { off: locked || unavail })}
            {rowBtn("编辑", "Edit", c.name, () => cat === "credential" ? open({ kind: "cred", mode: "edit", c }) : void prepare({ connectionId: c.id, category: cat }), { off: locked })}
            {rowBtn("移除", "Remove", c.name, () => open({ kind: "remove", c, cat }), { off: locked })}
          </div>)}
        </Table.Row>;
      })}
    </SettingsTable>
  );

  const reconnect = (c: P.ConnectionRecordView) => {
    void act.run("reconnect", () => kuloRest.testConnection(c.id), {
      onSuccess: ({ connection }) => {
        if (connection.status === "verified" && !connection.deviceStatus) close({ refresh: true });
        else {
          setModal({ kind: "details", c: { ...c, status: connection.status, deviceStatus: connection.deviceStatus } });
          onRefresh();
        }
      },
      onError: () => act.setError(t("无法恢复原账号。更换账号请先断开，再添加连接。", "Could not restore the original account. Disconnect before adding a different account.")),
    });
  };
  const details = (c: P.ConnectionRecordView) => {
    const issue = connectionIssue(c);
    const ha = c.driverId === "home-assistant", health = c.driverId === "apple-health";
    const comp = c.mcpPresetId === "composio", oauth = c.mcpTransport === "http" && c.mcpAuthMode === "oauth";
    const notifications = c.driverId === "macos-notifications";
    const native = notifications || c.driverId === "mail" || c.driverId === "messages";
    const permission = c.driverId === "mail" ? "automation" : "full-disk-access";
    const local = !!snap?.localHost && (!c.deviceId || c.deviceId === p.localEnvId);
    const disabled = off || isPending(c.id);
    const configure = () => { close(); void prepare({ connectionId: c.id }); };
    const edit = c.kind === "app" || c.kind === "mcp";
    const recoverable = c.kind === "connector" && !ha && !health;
    const recovery = !recoverable || !issue ? issue : c.deviceStatus === "offline" ? t("设备离线，请联网后重新连接。", "Device offline. Reconnect once it’s online.")
      : c.deviceStatus === "unsupported" ? t("请在原设备更新 Kulo。", "Update Kulo on the original device.")
      : c.deviceStatus === "paused" ? t("请在原设备恢复连接。", "Resume the connection on the original device.")
      : native ? t(`请在 ${device(c)} 的系统设置中授权 Kulo。`, `Grant Kulo access in System Settings on ${device(c)}.`)
        : t(`请在 ${device(c)} 上用原账号重新登录。更换账号请先断开连接。`, `Sign in to the original account on ${device(c)}. Disconnect before changing accounts.`);
    return <ConnectionDetails connection={c} device={device(c)} issue={act.error ? undefined : recovery} disabled={disabled} busy={busy} error={act.error}
      onSave={(fields) => update(c, fields, true)} onClose={() => close()}
      onDisconnect={ha || health ? undefined : () => setModal({ kind: "remove", c, cat: "app" })}>
      <div className="flex flex-wrap gap-2">
        {(ha || health) && rowBtn("管理配置", "Settings", c.name, () => setModal({ kind: ha ? "ha" : "health" }), { off: disabled || (ha && !assistant?.homeAssistant) })}
        {comp && rowBtn("管理应用", "Apps", c.name, () => setModal({ kind: "comp-apps", c }), { off: disabled || unavail })}
        {oauth && rowBtn(c.mcpOAuthAuthorized ? "重新授权" : "授权登录", c.mcpOAuthAuthorized ? "Re-authorize" : "Sign in", c.name,
          () => setModal({ kind: "oauth", c, force: !!c.mcpOAuthAuthorized || c.status === "error" }), { off: disabled || unavail })}
        {edit && rowBtn(c.kind === "app" ? "重新授权" : "编辑配置", c.kind === "app" ? "Re-authorize" : "Edit settings", c.name,
          () => comp ? setModal({ kind: "comp-cfg", c }) : configure(), { off: disabled || unavail })}
        {native && issue && local && actionBtn(t("打开系统设置", "Open System Settings"), () => void act.run("permissions",
          () => openNativeAppPermissionSettings(permission, { localHost: true }), {
            onError: () => act.setError(t("请在系统设置中授权 Kulo。", "Grant Kulo access in System Settings.")),
          }), { isDisabled: disabled })}
        {issue && recoverable && rowBtn("重新连接", "Reconnect", c.name, () => reconnect(c), { off: disabled, pending: act.busy === "reconnect" })}
      </div>
      {notifications && !!assistant?.mutedApps.length && <div className="flex flex-wrap items-center gap-2">
        <span className="kulo-item-description">{t("已屏蔽应用", "Muted apps")}</span>
        {assistant.mutedApps.map((id) => <Button key={id} size="sm" variant="ghost" aria-label={t(`取消屏蔽 ${id}`, `Unmute ${id}`)} isDisabled={disabled}
          onPress={() => void act.run(`unmute:${id}`, () => kuloRest.configureAssistantNotifications({ unmuteApp: id }), { onSuccess: p.onAssistantUpdated, onError: failed })}>
          {id.split(".").at(-1)}<KuloIcon name="close" size={14} />
        </Button>)}
      </div>}
    </ConnectionDetails>;
  };

  const renderModal = () => {
    if (!modal) return null;
    const base = { open: true, connected: connected && canManage, onClose: () => close() };
    const closeRef = () => close({ refresh: true });
    if (modal.kind === "details") return details(modal.c);
    if (modal.kind === "telegram" && telegram.canManage) return <TelegramConnectionModal channel={modal.channel} onClose={base.onClose} onSaved={() => { close(); void telegram.refresh(); }} />;
    if (modal.kind === "add" && snap) {
      return (
        <AddAppModal
          {...base} applications={apps} presets={snap.mcpPresets ?? []} existingConnections={snap.connections}
          vaultAvailable={snap.vault.available} localHost={canManage} hubName={hubName} localEnvId={snap.localHost ? p.localEnvId : undefined}
          onSelectTelegram={telegram.canManage ? () => setModal({ kind: "telegram" }) : undefined}
          onSelectHealth={canManage ? () => setModal({ kind: "health" }) : undefined}
          onSelectHomeAssistant={canManage && assistant?.homeAssistant ? () => setModal({ kind: "ha" }) : undefined}
          onSavedMcp={onRefresh} onStartOAuth={(c) => setModal({ kind: "oauth", c, force: false })}
          onSelectComposio={() => setModal({ kind: "comp-cfg", c: null })}
        />
      );
    }
    if (modal.kind === "comp-cfg" && snap) {
      return (
        <ComposioConfigModal
          {...base} existing={modal.c} vaultAvailable={snap.vault.available}
          onSaved={(saved, isNew) => {
            onRefresh();
            if (isNew) setModal({ kind: "comp-apps", c: saved });
            else close();
          }}
        />
      );
    }
    if (modal.kind === "comp-apps") return <ComposioAppsModal {...base} connection={modal.c} onClose={closeRef} />;
    if (modal.kind === "oauth") {
      return <McpOAuthModal open connection={modal.c} clientId={p.clientId} forceReauth={modal.force} hostedAggregator={Boolean(snap?.mcpPresets?.find((x) => x.id === modal.c.mcpPresetId)?.hostedAggregator)} onCompleted={onRefresh} onClose={base.onClose} />;
    }
    if (modal.kind === "health" && canManage) return <AppleHealthConfigModal {...base} onClose={closeRef} />;
    if (modal.kind === "ha" && assistant?.homeAssistant) {
      return <HomeAssistantConfigModal {...base} onClose={closeRef} snapshot={assistant.homeAssistant} localHost={canManage} onUpdated={p.onAssistantUpdated} onRequestGuide={p.onRequestAssistantPrompt ? () => p.onRequestAssistantPrompt!(HA_GUIDE()) : undefined} />;
    }
    if (modal.kind === "ssh" && snap) return <SshFollowupModal {...base} connection={modal.c} available={snap.vault.available} localHost={snap.localHost} onChanged={onRefresh} onClose={closeRef} />;
    if (modal.kind === "cred" && snap) {
      return <CredentialConfigModal {...base} mode={modal.mode} initialKind={modal.mode === "create" ? modal.init : undefined} sshPrefill={modal.mode === "create" ? modal.sshPrefill : undefined} existing={modal.mode === "edit" ? modal.c : undefined} available={snap.vault.available} localHost={snap.localHost} sshSupported={sshOk} onSaved={onRefresh} onClose={closeRef} />;
    }
    if (modal.kind !== "remove") return null;
    const desc = modal.cat === "information" ? t("将移除本地保存的信息。", "Locally saved information will be removed.")
      : modal.c.kind === "connector" ? t(`将停止使用 ${device(modal.c)} 上的这条连接，其他账号和设备不受影响。`, `Only this connection on ${device(modal.c)} will be disconnected.`)
      : modal.c.mcpPresetId === "composio" ? t("将清除本地授权与 API Key 并撤销任务权限。云端第三方应用请在「管理应用」中断开。", "Local records and API Key will be deleted. Disconnect cloud apps in Manage apps if needed.")
        : t("将清除本地授权记录和凭据，并撤销任务使用权限。", "Local access records and credentials will be deleted.");
    return (
      <ConfirmDialog
        open isPending={busy} confirmLabel={modal.cat === "app" ? t("断开连接", "Disconnect") : t("移除", "Remove")}
        title={modal.cat === "app" ? t(`断开与「${modal.c.name}」的连接？`, `Disconnect from “${modal.c.name}”?`) : t(`移除「${modal.c.name}」？`, `Remove “${modal.c.name}”?`)}
        description={<div className="space-y-2"><p>{desc}</p>{act.error && <p role="alert" className="text-danger">{act.error}</p>}</div>}
        onConfirm={disconnect} onCancel={() => {
          if (modal.cat !== "app") return close();
          act.setError(undefined); setModal({ kind: "details", c: modal.c });
        }}
      />
    );
  };

  const credMenu = [
    ...(sshOk ? [{ id: "ssh", label: t("SSH 服务器", "SSH server") }] : []),
    { id: "account", label: t("账号", "Account") }, { id: "api-key", label: "API Key" }, { id: "custom", label: t("自定义凭据", "Custom credentials") },
  ];

  return (
    <section ref={rootRef} className="kulo-connections" aria-label={p.informationOnly ? t("参考信息", "Reference information") : t("连接与凭据", "Connections & credentials")}>
      {(p.error || (!modal && act.error)) && <StatusAlert status="danger" action={retryBtn}>{act.error || t("加载失败，请重试。", "Failed to load. Try again.")}</StatusAlert>}
      {telegram.error && !unavail && !p.informationOnly && <StatusAlert status="warning" action={actionBtn(t("重试", "Retry"), () => void telegram.refresh())}>{telegram.error}</StatusAlert>}
      {unavail && <StatusAlert status="warning" title={t("本地凭据库不可用", "Local credential vault unavailable")} action={retryBtn} />}
      {!connected && <StatusAlert status="warning">{t("与中枢连接已断开", "Disconnected from the hub")}</StatusAlert>}
      {loading && !snap && loadingRow(t("加载中…", "Loading…"))}
      {snap && !canManage && <StatusAlert status="warning">{t("请在有管理权限的电脑上修改。", "Make changes from an authorized computer.")}</StatusAlert>}
      {snap && (p.informationOnly ? (
        <SettingsSection title={t("参考信息", "Reference information")} action={addBtn(t("添加参考信息", "Add reference information"), () => void prepare({ category: "information", kind: "custom" }))}>
          {renderRecords("information")}
        </SettingsSection>
      ) : <TabStrip<"app" | "credential">
          selectedKey={view} onChange={setView} rootClass="flex min-w-0 flex-col gap-6"
          ariaLabel={t("连接与凭据视图", "Connections & credentials views")}
          items={[{ id: "app", label: t("连接器", "Connectors") }, { id: "credential", label: t("凭据", "Credentials") }]}
        >
          <Tabs.Panel id="app" shouldForceMount className={PANEL_CLS}>
            <SettingsSection title={t("我的连接", "My connections")} action={addBtn(t("添加连接", "Add connection"), () => open({ kind: "add" }), false, t("添加连接", "Add connection"))}>
              <ConnectionTable rows={appRows()} loading={telegram.loading} />
            </SettingsSection>
          </Tabs.Panel>
          <Tabs.Panel id="credential" shouldForceMount className={PANEL_CLS}>
            <SettingsSection
              title={t("凭据", "Credentials")}
              action={
                <ActionMenu
                  ariaLabel={t("选择凭据类型", "Select credential type")} items={credMenu}
                  trigger={addBtn(t("添加凭据", "Add credentials"), undefined, Boolean(p.preparing))}
                  onAction={(k) => open({ kind: "cred", mode: "create", init: k as CredentialModalKind })}
                />
              }
            >
              {renderRecords("credential")}
            </SettingsSection>
          </Tabs.Panel>
        </TabStrip>
      )}
      {renderModal()}
    </section>
  );
}
