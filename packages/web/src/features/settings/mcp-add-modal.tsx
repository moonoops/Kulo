import { useEffect, useState } from "react";
import { Button, Link } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { AppModal, SecretField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAbortableResource, useKeyedAction } from "../../lib/async-hooks";
import { openNativeAppPermissionSettings } from "../system-permissions/system-permissions";
import { accountLabel, ConnectionAccessFields, deviceLabel, initialAccess, methodLabel } from "./connection-access";
import { candidateAccount, ConnectionCatalog, needsSignIn, type CatalogOptions, type CatalogService } from "./connection-catalog";
import { clearConnectionDraftSecrets, connectionSaveRequest, createConnectionDraft, mcpAuthModeLabel, nativePermissionKindForError, safeConnectionInputError } from "./connection-setup-inputs";
import { McpCustomForm } from "./mcp-custom-form";
import { guardImeEnter } from "./device-api";
import { useSettingsPending } from "./settings-save-activity";
import { kvRow, onSubmitForm } from "./settings-shared-utils";

export { filterAndRankMcpPresets } from "./connection-catalog";

const BLANK_MCP: P.ConnectionSetupInput = {
  id: "add-mcp-modal", clientId: "add-mcp-modal", kind: "mcp", category: "app",
  mcpTransport: "http", mcpAuthMode: "oauth", status: "pending", createdAt: 0,
};

type Method = "device" | "api" | "mcp";
const methodOptions = ({ app, candidate, preset }: CatalogService) => {
  const options: { value: Method; label: string }[] = [];
  if (candidate) options.push({ value: "device", label: candidate.driverId === "gh" ? "GitHub CLI" : t("设备授权", "Device access") });
  if (app) options.push({ value: "api", label: t("官方 API", "Official API") });
  if (preset) options.push({ value: "mcp", label: app || candidate ? preset.name : "MCP" });
  return options;
};
const freshDraft = (item?: P.McpPresetDefinition) => createConnectionDraft(!item ? BLANK_MCP : {
  ...BLANK_MCP, name: item.name, mcpPresetId: item.id, mcpTransport: item.transport, url: item.url, mcpAuthMode: item.authMode,
  headerName: item.headerName, mcpOAuthScope: item.defaultOAuthScope,
});
function syncNotice(driver: P.DeviceConnectionDriver) {
  if (driver === "lark-cli") return t("连接后将持续同步这个账号的消息和日历。", "Kulo will keep syncing this account’s messages and calendar.");
  if (driver === "macos-notifications") return t("连接后将持续同步这台 Mac 的通知。", "Kulo will keep syncing notifications from this Mac.");
  if (driver === "spark-mail") return t("连接后将持续同步这个账号的邮件。", "Kulo will keep syncing this account’s mail.");
  if (driver === "mail") return t("允许 Kulo 读取邮件、保存草稿和发送邮件。", "Allow Kulo to read mail, save drafts and send messages.");
  if (driver === "messages") return t("允许 Kulo 读取本机对话、发送 iMessage 或短信。", "Allow Kulo to read local chats and send iMessages or texts.");
}

export function AddAppModal(p: CatalogOptions & {
  open: boolean; hubName?: string; localEnvId?: string;
  onSavedMcp: (c: P.ConnectionRecordView) => void; onStartOAuth: (c: P.ConnectionRecordView) => void; onClose: () => void;
}) {
  useI18n();
  const [selected, setSelected] = useState<CatalogService | null>(null);
  const [method, setMethod] = useState<Method>("device");
  const [query, setQuery] = useState("");
  const [access, setAccess] = useState(initialAccess());
  const [draft, setDraft] = useState(() => freshDraft());
  const [consumed, setConsumed] = useState<string>();
  const [permission, setPermission] = useState<P.NativeAppPermissionKind>();
  const act = useKeyedAction();
  const discovery = useAbortableResource((signal) => kuloRest.discoverConnections(signal), [], {
    enabled: p.open && p.connected && p.localHost, keepPreviousOnReload: false,
  });
  useEffect(() => {
    if (!p.connected || !p.vaultAvailable) setDraft(clearConnectionDraftSecrets);
  }, [p.connected, p.vaultAvailable]);

  const { candidate, app, preset } = selected ?? {};
  const device = method === "device" ? candidate : undefined;
  const rescan = !!device && (device.id === consumed || needsSignIn(device));
  const choices = selected ? methodOptions(selected) : [];
  const compactMcp = method === "mcp" && !!preset && !preset.requiresClientId && !preset.headerName;
  const fullMcp = method === "mcp" && !compactMcp;
  const oauth = method === "mcp" && draft.mcpTransport === "http" && draft.mcpAuthMode === "oauth";
  const needsToken = method === "api" || (compactMcp && draft.mcpAuthMode === "bearer");
  const busy = Boolean(act.busy);
  useSettingsPending(busy);
  const unavailable = busy || !p.connected || (!device && !p.vaultAvailable) || rescan;
  const changeMethod = (next: Method, service = selected) => {
    setMethod(next); setDraft(freshDraft(next === "mcp" ? service?.preset : undefined));
    setAccess(initialAccess()); setPermission(undefined); act.setError(undefined);
  };
  const choose = (item: CatalogService) => {
    setSelected(item);
    changeMethod(item.candidate ? "device" : item.app ? "api" : "mcp", item);
  };
  const back = () => {
    if (rescan || consumed) void discovery.reload();
    setConsumed(undefined);
    setSelected(null); changeMethod("device", null);
  };
  const submit = () => {
    if (!selected || unavailable || (needsToken && !draft.apiKey.trim())) return;
    const metadata = { ...access, remark: access.remark.trim() };
    let body: P.ConnectionSaveRequest | undefined;
    if (method === "mcp") {
      if (preset?.requiresClientId && oauth && !draft.mcpOAuthClientId.trim()) {
        act.setError(t("此服务需要填写 Client ID。", "Client ID is required.")); return;
      }
      try { body = { ...connectionSaveRequest(draft, BLANK_MCP), ...metadata }; }
      catch (e) { act.setError(safeConnectionInputError(e, draft)); return; }
    } else if (method === "api" && app) {
      body = { kind: "app", appId: app.id, name: app.name, category: "app", secrets: { apiKey: draft.apiKey.trim() }, ...metadata };
    }
    if (!device && !body) return;
    void act.run("save", async () => {
      const { connection } = device ? await kuloRest.bindConnection({ candidateId: device.id, ...metadata }) : await kuloRest.saveConnection(body!);
      if (connection.kind === "mcp" && !oauth) {
        try { return (await kuloRest.testConnection(connection.id)).connection; }
        catch { return connection; } // Already stored. Leave the record available for recovery instead of creating another.
      }
      return connection;
    }, {
      onSuccess: (connection) => {
        setDraft(clearConnectionDraftSecrets);
        p.onSavedMcp(connection);
        if (oauth) p.onStartOAuth(connection);
        else p.onClose();
      },
      onError: (_msg, error) => {
        if (device) setConsumed(device.id);
        const kind = nativePermissionKindForError(error);
        setPermission(kind ?? undefined);
        act.setError(device ? (kind
          ? t(`请在 ${device.deviceName} 的系统设置中授权 Kulo，然后重新查找。`, `Grant Kulo access in System Settings on ${device.deviceName}, then retry.`)
          : t(`请确认 ${device.deviceName} 在线且账号已登录，然后重新查找。`, `Check that ${device.deviceName} is online and signed in, then select it again.`))
          : t("连接失败，请检查授权信息后重试。", "Connection failed. Check your credentials and try again."));
      },
    });
  };

  const dirty = Boolean(selected && (access.remark || access.allAgentsAvailable || JSON.stringify(draft) !== JSON.stringify(freshDraft(method === "mcp" ? preset : undefined))));
  const title = !selected ? t("添加连接", "Add connection") : selected.name ? t(`连接 ${selected.name}`, `Connect ${selected.name}`) : t("添加自定义 MCP", "Add custom MCP");
  const guide = method === "api" ? app?.helpUrl : compactMcp ? preset?.helpUrl : undefined;
  const notice = device && syncNotice(device.driverId);
  const editor = selected && <>
    {choices.length > 1 && <SelectField<Method> label={methodLabel()} value={method} options={choices} isDisabled={busy} onChange={(next) => changeMethod(next)} />}
    <div className="kulo-list-surface">
      {device && candidateAccount(device) && kvRow(accountLabel(), candidateAccount(device))}
      {kvRow(deviceLabel(), device?.deviceName ?? p.hubName ?? "Hub")}
    </div>
    {notice && <p className="kulo-item-description">{notice}</p>}
    {device && needsSignIn(device) && <StatusAlert status="warning">{t("请在这台设备登录后重新查找。", "Sign in on this device, then search again.")}</StatusAlert>}
    {!device && !p.vaultAvailable && <StatusAlert status="warning">{t("本地凭据库不可用", "Local credential vault unavailable")}</StatusAlert>}
    {compactMcp && preset.supportedAuthModes.length > 1 && <SelectField<P.McpAuthMode> label={t("授权方式", "Authentication")}
      options={preset.supportedAuthModes.map((value) => ({ value, label: mcpAuthModeLabel(value) }))} value={draft.mcpAuthMode} isDisabled={busy}
      onChange={(mcpAuthMode) => { setDraft((d) => ({ ...clearConnectionDraftSecrets(d), mcpAuthMode })); act.setError(undefined); }} />}
    {guide && <Link className="self-start text-xs" href={guide} target="_blank" rel="noopener noreferrer">{t("官方指南", "Official guide")}<Link.Icon /></Link>}
    {needsToken && <SecretField label={t("访问令牌", "Access token")} value={draft.apiKey} isDisabled={unavailable} isRequired autoComplete="new-password"
      onChange={(apiKey) => { setDraft((d) => ({ ...d, apiKey })); act.setError(undefined); }} />}
    {fullMcp && <McpCustomForm mode={preset ? "preset" : "custom"} selectedPreset={preset ?? null} draft={draft} busy={unavailable} localHost={p.localHost}
      authModes={preset?.supportedAuthModes ?? ["oauth", "bearer", "header", "none"]}
      onChange={(k, v) => { setDraft((d) => ({ ...d, [k]: v })); act.setError(undefined); }}
      onUpdateDraft={setDraft} onClearError={() => act.setError(undefined)} onSubmit={submit} />}
    <ConnectionAccessFields value={access} onChange={setAccess} disabled={unavailable} />
    {act.error && <StatusAlert status="danger" action={permission && device?.deviceId === p.localEnvId && <Button size="sm" variant="secondary" isDisabled={busy}
      onPress={() => void act.run("permission", () => openNativeAppPermissionSettings(permission, { localHost: true }), {
        keepError: true, onError: () => act.setError(t("请在系统设置中授权 Kulo。", "Grant Kulo access in System Settings.")),
      })}>{t("打开系统设置", "Open System Settings")}</Button>}>{act.error}</StatusAlert>}
  </>;
  return <AppModal open={p.open} onClose={p.onClose} title={title} busy={busy} confirmDiscardWhenDirty isDirty={dirty}
    dialogClassName="w-full max-w-[560px] rounded-3xl" bodyClassName="kulo-form-stack" footerClassName="flex flex-row items-center justify-between gap-2"
    footer={!selected ? <>
      <Button size="sm" variant="secondary" isDisabled={!p.vaultAvailable || !p.connected} onPress={() => choose({ name: "" })}>
        <KuloIcon name="add" size={16} />{t("自定义 MCP", "Custom MCP")}
      </Button>
      <Button size="sm" variant="tertiary" onPress={p.onClose}>{t("关闭", "Close")}</Button>
    </> : <>
      <Button size="sm" variant="ghost" aria-label={t("返回连接列表", "Back to catalog")} isDisabled={busy} onPress={back}>
        <KuloIcon name="arrow-left" size={16} />{t("返回", "Back")}
      </Button>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="tertiary" isDisabled={busy} onPress={p.onClose}>{t("取消", "Cancel")}</Button>
        {rescan ? <Button size="sm" variant="primary" onPress={back} isDisabled={busy || !p.connected}>{t("重新查找", "Search again")}</Button>
          : <Button size="sm" type="submit" form="kulo-add-mcp-form" variant="primary" isPending={act.busy === "save"} isDisabled={unavailable || (needsToken && !draft.apiKey.trim())}>
          {oauth ? t("保存并授权", "Save & sign in") : t("确认连接", "Connect")}
        </Button>}
      </div>
    </>}>
    {!selected ? <ConnectionCatalog {...p} candidates={discovery.data?.candidates ?? []} loading={discovery.loading} error={!!discovery.error}
      reload={() => void discovery.reload()} query={query} setQuery={setQuery} onSelect={choose} />
      : fullMcp ? editor : <form onKeyDown={guardImeEnter} id="kulo-add-mcp-form" className="kulo-form-stack" onSubmit={onSubmitForm(submit)}>{editor}</form>}
  </AppModal>;
}
