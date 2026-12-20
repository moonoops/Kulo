import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Table, Tabs } from "@heroui/react";
import { redactSensitiveText as redact } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { kuloRest, type AssistantWorkspaceView } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useKeyedAction } from "../../lib/async-hooks";
import { AppleHealthConfigModal } from "./apple-health-modal";
import { AssistantAwarenessSection, HomeAssistantConfigModal } from "./assistant-awareness-section";
import { ComposioAppsModal, ComposioConfigModal, McpOAuthModal } from "./composio-config-modal";
import { CredentialConfigModal, SshFollowupModal, type CredentialModalKind } from "./connection-followup";
import { ConnectionIcon } from "./connection-icon";
import { AddAppModal } from "./mcp-add-modal";
import type { SettingsAssistantEntryIntent, SshCredentialPrefill } from "./settings-assistant-actions";
import { ActionMenu, TabStrip } from "./model-selection-fields";
import { SettingsSection } from "./settings-layout";
import { actionBtn, focusLater, loadingRow, statusChip, TableCols, td } from "./settings-shared-utils";
import "./connections-module.css";

export type ConnectionPrepare = (fields?: Omit<P.ConnectionPrepareRequest, "clientId">) => Promise<void>;
type ActiveModal =
  | { kind: "add" | "ha" | "health" }
  | { kind: "oauth"; c: P.ConnectionRecordView; force: boolean }
  | { kind: "comp-cfg"; c: P.ConnectionRecordView | null }
  | { kind: "comp-apps" | "ssh"; c: P.ConnectionRecordView }
  | { kind: "cred"; mode: "create"; init: CredentialModalKind; sshPrefill?: SshCredentialPrefill }
  | { kind: "cred"; mode: "edit"; c: P.ConnectionRecordView }
  | { kind: "remove"; id: string; name: string; cat: P.ConnectionCategory; comp?: boolean };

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
  c.category ?? (c.kind === "app" || c.kind === "mcp" ? "app" : "credential");

export const applicationStatusLabel = (app: P.ConnectionApplicationView): string => ({
  connected: t("已连接", "Connected"), needs_attention: t("需要处理", "Needs attention"),
  unavailable: t("暂不可用", "Unavailable"), disconnected: t("未连接", "Disconnected"),
})[app.status];

function connRow(id: string, name: string, icon: ReactNode, sub: string | undefined, badges: ReactNode, err: string | undefined, actions: ReactNode) {
  return (
    <Table.Row key={id} id={id} textValue={name}>
      {td("primary", (
        <div className="kulo-connection-name">
          {icon}
          <div className="kulo-connection-copy">
            <span className="kulo-item-title">{name}</span>
            {sub && <span className="kulo-item-description">{sub}</span>}
          </div>
        </div>
      ))}
      {td("meta", (
        <div className="flex flex-col items-start gap-1">
          {badges}
          {err && <span className="whitespace-normal break-words text-xs text-danger">{redact(err)}</span>}
        </div>
      ))}
      {td("actions", <div className="kulo-settings-table-action-group">{actions}</div>)}
    </Table.Row>
  );
}

const rowBtn = (zh: string, en: string, name: string, onPress: () => void, o?: { v?: "ghost" | "secondary"; off?: boolean; pending?: boolean; aria?: string }) =>
  actionBtn(t(zh, en), onPress, { variant: o?.v ?? "ghost", ariaLabel: o?.aria ?? t(`${zh}${name}`, `${en} ${name}`), isPending: o?.pending, isDisabled: o?.off });

export function ConnectionsModule(p: {
  clientId?: string; snapshot: P.ConnectionWorkspaceSnapshot | null; loading: boolean;
  error: string | null; connected: boolean; localEnvId?: string; preparing?: boolean;
  onPrepare: ConnectionPrepare; onRefresh: () => void;
  entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
  assistant?: AssistantWorkspaceView | null; onAssistantUpdated?: (next: AssistantWorkspaceView) => void;
  onRequestAssistantPrompt?: (prompt: string) => void;
}) {
  useI18n();
  const { snapshot: snap, connected, loading, onRefresh, assistant } = p;
  const [view, setView] = useState<P.ConnectionCategory>("app");
  const [healthRev, setHealthRev] = useState(0);
  const [modal, setModal] = useState<ActiveModal | null>(null);
  const act = useKeyedAction();
  const rootRef = useRef<HTMLElement>(null);
  const retFocus = useRef<HTMLElement | null>(null);
  const sshOk = snap?.sshSupported !== false;
  const canManage = Boolean(assistant?.canManageHub ?? snap?.canManageHub ?? assistant?.localHost ?? snap?.localHost);

  useEffect(() => {
    const it = p.entryIntent;
    if (!it || it.module !== "connections") return;
    if (it.tab) setView(it.tab);
    if (it.intent === "add-ssh-credential" || it.intent === "add-connection") {
      setView("credential");
      act.setError(undefined);
      setModal({
        kind: "cred", mode: "create", init: it.intent === "add-ssh-credential" && sshOk ? "ssh" : "account",
        ...(it.sshPrefill ? { sshPrefill: it.sshPrefill } : {}),
      });
      p.onIntentHandled?.(it.id);
    } else if (it.tab) p.onIntentHandled?.(it.id);
  }, [p.entryIntent?.id, p.entryIntent?.module, p.entryIntent?.intent, p.entryIntent?.tab, p.onIntentHandled]);

  const prepare: ConnectionPrepare = async (fields) => {
    await act.run("prep", () => p.onPrepare(fields));
  };

  const open = (next: ActiveModal) => {
    act.setError(undefined);
    retFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setModal(next);
  };

  const close = (o?: { refresh?: boolean; removed?: boolean; health?: boolean }) => {
    setModal(null);
    if (o?.health) setHealthRev((n) => n + 1);
    if (o?.refresh) onRefresh();
    focusLater(() => {
      if (!o?.removed && retFocus.current?.isConnected) retFocus.current.focus();
      else (rootRef.current?.querySelector<HTMLElement>('[role="tabpanel"]:not([inert]) button:not(:disabled)')
        ?? rootRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'))?.focus();
    });
  };

  const disconnect = () => {
    if (modal?.kind !== "remove" || !connected) return;
    void act.run(`rm:${modal.id}`, async () => {
      await kuloRest.deleteConnection(modal.id);
      close({ refresh: true, removed: true });
    });
  };

  const runTest = (c: P.ConnectionRecordView) => {
    if (!connected) return;
    void act.run(`test:${c.id}`, () => kuloRest.testConnection(c.id), { onFinally: onRefresh });
  };

  const unavail = Boolean(snap && !snap.vault.available);
  const busy = Boolean(act.busy);
  const off = !connected || Boolean(p.preparing) || busy;
  const apps = snap?.applications ?? [];
  const mcps = snap?.connections.filter((c) => c.kind === "mcp") ?? [];
  const isPending = (id: string) => Boolean(p.clientId && snap?.inputs.some((i) => i.clientId === p.clientId && i.status === "pending" && i.connectionId === id));
  const retryBtn = actionBtn(t("重试", "Retry"), onRefresh, { variant: "secondary", isDisabled: !connected || loading });
  const addBtn = (aria: string, onPress?: () => void, pending?: boolean) => (
    <Button size="sm" variant="secondary" aria-label={aria} isPending={pending} isDisabled={off} onPress={onPress}>
      <KuloIcon name="add" size={16} />{t("添加", "Add")}
    </Button>
  );
  const cols = (primary: string) => <TableCols cols={[["name", primary, "primary", true], ["status", t("状态", "Status"), "meta"], ["actions", t("操作", "Actions"), "actions"]]} />;

  const appRows = () => [
    ...apps.map((app) => {
      const on = app.status === "connected";
      const [zh, en] = on ? ["取消连接", "Disconnect"] : app.status === "needs_attention" ? ["重新连接", "Reconnect"] : ["连接", "Connect"];
      const prep = () => void prepare({ category: "app", appId: app.id, ...(app.connectionId ? { connectionId: app.connectionId } : {}) });
      return connRow(
        app.id, app.name, <ConnectionIcon appId={app.id} />, app.description,
        statusChip(applicationStatusLabel(app), on ? "success" : app.status === "needs_attention" ? "danger" : "default"),
        app.error,
        rowBtn(zh, en, app.name, () => on ? (app.connectionId && open({ kind: "remove", id: app.connectionId, name: app.name, cat: "app" })) : prep(), {
          pending: act.busy === `rm:${app.connectionId}`, off: off || (on ? !app.connectionId : (unavail && app.authentication !== "macos") || app.status === "unavailable"),
        }),
      );
    }),
    ...mcps.map((c) => {
      const comp = c.mcpPresetId === "composio";
      const st = mcpConnectionStatus(c);
      const reauth = c.status === "error";
      const needAuth = c.mcpTransport === "http" && c.mcpAuthMode === "oauth" && (!c.mcpOAuthAuthorized || reauth);
      const sub = comp ? (c.mcpAllowedToolkits?.length ? c.mcpAllowedToolkits.join(", ") : "composio.dev")
        : c.mcpServerName && c.mcpServerName !== c.name ? c.mcpServerName : connectionAddress(c);
      return connRow(
        `mcp:${c.id}`, c.name, <ConnectionIcon kind="mcp" mcpPresetId={c.mcpPresetId} mcpTransport={c.mcpTransport} />, sub,
        <div className="flex flex-wrap items-center gap-1">{statusChip(st.label, st.color)}{c.mcpAppsEnabled && !comp && statusChip("MCP App")}</div>,
        c.error,
        <>
          {comp && rowBtn("管理应用", "Apps", c.name, () => open({ kind: "comp-apps", c }), { v: "secondary", off: off || unavail, aria: t(`管理${c.name}应用`, `Manage ${c.name} apps`) })}
          {needAuth && rowBtn(reauth ? "重新授权" : "授权登录", reauth ? "Re-authorize" : "Sign in", c.name, () => open({ kind: "oauth", c, force: reauth }), { v: "secondary", off: off || unavail, aria: reauth ? undefined : t(`授权登录${c.name}`, `Sign in to ${c.name}`) })}
          {rowBtn("测试", "Test", c.name, () => runTest(c), { pending: act.busy === `test:${c.id}`, off: off || unavail || (c.mcpTransport === "http" && c.mcpAuthMode === "oauth" && !c.mcpOAuthAuthorized) })}
          {rowBtn("编辑", "Edit", c.name, () => comp ? open({ kind: "comp-cfg", c }) : void prepare({ connectionId: c.id }), { off: off || (c.mcpTransport === "stdio" && !(snap?.canManageHub ?? snap?.localHost)) })}
          {rowBtn("取消连接", "Disconnect", c.name, () => open({ kind: "remove", id: c.id, name: c.name, cat: "app", comp }), { off: !connected || busy })}
        </>,
      );
    }),
  ];

  const renderRecords = (cat: "credential" | "information") => (
    <SettingsTable
      ariaLabel={cat === "credential" ? t("凭据列表", "Credentials") : t("其他信息列表", "Other information")} columns={cols(t("名称", "Name"))}
      emptyState={<div className="kulo-table-empty-state">{cat === "credential" ? t("尚未添加凭据", "No credentials added") : t("尚未保存其他信息", "No other information saved")}</div>}
    >
      {(snap?.connections.filter((c) => connectionCategory(c) === cat) ?? []).map((c) => {
        const locked = off || isPending(c.id);
        const ok = c.status === "verified";
        return connRow(
          c.id, c.name, <ConnectionIcon kind={c.kind} category={cat} />, connectionAddress(c),
          statusChip(connectionStatusLabel(c), ok ? "success" : c.status === "error" ? "danger" : "default"), c.error,
          <>
            {c.kind === "ssh" && c.hasCredential && Boolean(c.host && c.username) && rowBtn(ok ? "测试" : "连接", ok ? "Test" : "Connect", c.name, () => open({ kind: "ssh", c }), { off: locked || unavail })}
            {rowBtn("编辑", "Edit", c.name, () => cat === "credential" ? open({ kind: "cred", mode: "edit", c }) : void prepare({ connectionId: c.id }), { off: locked })}
            {rowBtn("移除", "Remove", c.name, () => open({ kind: "remove", id: c.id, name: c.name, cat }), { off: !connected || busy })}
          </>,
        );
      })}
    </SettingsTable>
  );

  const renderModal = () => {
    if (!modal) return null;
    const base = { open: true, connected, onClose: () => close() };
    const closeRef = () => close({ refresh: true });
    if (modal.kind === "add" && snap) {
      return (
        <AddAppModal
          {...base} applications={apps} presets={snap.mcpPresets ?? []} existingConnections={snap.connections}
          vaultAvailable={snap.vault.available} localHost={Boolean(snap.canManageHub ?? snap.localHost)}
          onSelectApplication={(app) => void prepare({ category: "app", appId: app.id, ...(app.connectionId ? { connectionId: app.connectionId } : {}) })}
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
    if (modal.kind === "health" && canManage) return <AppleHealthConfigModal {...base} onClose={() => close({ health: true })} />;
    if (modal.kind === "ha" && assistant?.homeAssistant) {
      return <HomeAssistantConfigModal {...base} snapshot={assistant.homeAssistant} localHost={canManage} onUpdated={p.onAssistantUpdated} onRequestGuide={p.onRequestAssistantPrompt ? () => p.onRequestAssistantPrompt!(HA_GUIDE()) : undefined} />;
    }
    if (modal.kind === "ssh" && snap) return <SshFollowupModal {...base} connection={modal.c} available={snap.vault.available} localHost={snap.localHost} onChanged={onRefresh} onClose={closeRef} />;
    if (modal.kind === "cred" && snap) {
      return <CredentialConfigModal {...base} mode={modal.mode} initialKind={modal.mode === "create" ? modal.init : undefined} sshPrefill={modal.mode === "create" ? modal.sshPrefill : undefined} existing={modal.mode === "edit" ? modal.c : undefined} available={snap.vault.available} localHost={snap.localHost} sshSupported={sshOk} onSaved={onRefresh} onClose={closeRef} />;
    }
    if (modal.kind !== "remove") return null;
    const desc = modal.cat === "information" ? t("将移除本地保存的信息。", "Locally saved information will be removed.")
      : modal.comp ? t("将清除本地授权与 API Key 并撤销任务权限；云端第三方应用请在「管理应用」中断开。", "Local records and API Key will be deleted. Disconnect cloud apps in Manage apps if needed.")
        : t("将清除本地授权记录和凭据，并撤销任务使用权限。", "Local access records and credentials will be deleted.");
    return (
      <ConfirmDialog
        open isPending={busy} confirmLabel={modal.cat === "app" ? t("取消连接", "Disconnect") : t("移除", "Remove")}
        title={modal.cat === "app" ? t(`取消与「${modal.name}」的连接？`, `Disconnect from “${modal.name}”?`) : t(`移除「${modal.name}」？`, `Remove “${modal.name}”?`)}
        description={<div className="space-y-2"><p>{desc}</p>{act.error && <p role="alert" className="text-danger">{act.error}</p>}</div>}
        onConfirm={disconnect} onCancel={base.onClose}
      />
    );
  };

  const credMenu = [
    ...(sshOk ? [{ id: "ssh", label: t("SSH 服务器", "SSH server") }] : []),
    { id: "account", label: t("账号", "Account") }, { id: "api-key", label: "API Key" }, { id: "custom", label: t("自定义凭据", "Custom credentials") },
  ];

  return (
    <section ref={rootRef} className="kulo-connections" aria-label={t("授权凭据", "Credentials & access")}>
      {(p.error || act.error) && <StatusAlert status="danger" action={retryBtn}>{redact(act.error || p.error || "")}</StatusAlert>}
      {unavail && <StatusAlert status="warning" title={t("本地凭据库不可用", "Local credential vault unavailable")} action={retryBtn}>{snap?.vault.error ? redact(snap.vault.error) : undefined}</StatusAlert>}
      {!connected && <StatusAlert status="warning">{t("与中枢连接已断开", "Disconnected from the hub")}</StatusAlert>}
      {loading && !snap && loadingRow(t("加载中…", "Loading…"))}
      {snap && (
        <TabStrip<P.ConnectionCategory>
          selectedKey={view} onChange={setView} rootClass="flex min-w-0 flex-col gap-6"
          ariaLabel={t("授权凭据视图", "Credentials & access views")}
          items={[{ id: "app", label: t("应用", "Apps") }, { id: "credential", label: t("凭据", "Credentials") }, { id: "information", label: t("其他", "Other") }]}
        >
          <Tabs.Panel id="app" shouldForceMount className={PANEL_CLS}>
            <div className="flex min-w-0 flex-col gap-6">
              <SettingsSection title={t("应用", "Apps")} action={addBtn(t("添加应用", "Add app"), () => open({ kind: "add" }))}>
                <SettingsTable ariaLabel={t("应用列表", "Apps")} columns={cols(t("应用", "Apps"))} emptyState={<div className="kulo-table-empty-state">{t("暂无可连接应用", "No apps available")}</div>}>{appRows()}</SettingsTable>
              </SettingsSection>
              {assistant && (
                <AssistantAwarenessSection
                  assistant={assistant} connected={connected} localEnvId={p.localEnvId} onUpdated={p.onAssistantUpdated}
                  appleHealthRevision={healthRev} onOpenHomeAssistant={() => open({ kind: "ha" })}
                  onOpenAppleHealth={canManage ? () => open({ kind: "health" }) : undefined}
                />
              )}
            </div>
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
          <Tabs.Panel id="information" shouldForceMount className={PANEL_CLS}>
            <SettingsSection title={t("其他", "Other")} action={addBtn(t("记住其他信息", "Save other information"), () => void prepare({ category: "information", kind: "custom" }))}>
              {renderRecords("information")}
            </SettingsSection>
          </Tabs.Panel>
        </TabStrip>
      )}
      {renderModal()}
    </section>
  );
}
