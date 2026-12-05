import { useEffect, useRef, useState } from "react";
import { Alert, Button, Label, ListBox, Select, Spinner, Switch } from "@heroui/react";
import type { ApnsPushConfigView, CloudP2pView } from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { useI18n, translate as t } from "../../kulo-i18n";
import { PUSH_CONFIG_UPDATED_EVENT, getApnsPushConfig, saveApnsPushConfig } from "./apns-api";
import { CLOUD_P2P_UPDATED_EVENT, getCloudP2pConfig, saveCloudP2pConfig } from "./cloud-p2p-api";
import { SettingsList, SettingsSection } from "./settings-layout";

const sectionTitle = () => t("Kulo 官方服务 (kulo.dev)", "Kulo Official Service (kulo.dev)");
const p2pDirectAccess = () => t("P2P 远程直连", "P2P direct access");
const offlinePush = () => t("离线推送", "Offline push");
const previewLabels = () => ({
  none: t("通用通知", "Generic notification"),
  title: t("仅标题", "Title only"),
  full: t("标题和摘要", "Title and summary"),
});
const secureAccess = () => t("当前连接为只读。请在主机上或通过安全的 HTTPS 连接管理推送设置。", "This connection is read-only. Manage push settings on the host or over a secure HTTPS connection.");

function actionError(error: unknown, fallback: string) {
  if (!(error instanceof KuloApiError)) return fallback;
  if (error.code?.startsWith("connection_vault_")) return t("请在主机上检查或解锁本地凭据库后重试。", "Check or unlock the local credential vault on the host and try again.");
  switch (error.code) {
    case "cluster_handover_in_progress": return t("主机正在切换，请稍后重试。", "Host handover is in progress. Try again shortly.");
    case "apns_secure_transport_required":
    case "device_owner_control_required": return error.status === 403 ? secureAccess() : fallback;
    default: return fallback;
  }
}

export function ApnsPushSection({ refreshRevision }: { refreshRevision?: number } = {}) {
  useI18n();
  const [config, setConfig] = useState<ApnsPushConfigView | null>();
  const [p2pConfig, setP2pConfig] = useState<CloudP2pView | null>();
  const [readError, setReadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<{ kind: "cloudP2pEnabled" | "pushRelayEnabled" | "contentPreview" }>();
  const inFlight = useRef(false);
  const activeRead = useRef<AbortController | null>(null);
  const p2pRead = useRef<AbortController | null>(null);
  const refreshAfterWrite = useRef(false);
  const p2pRefreshAfterWrite = useRef(false);
  const p2pSwitchInput = useRef<HTMLInputElement>(null);
  const pushSwitchInput = useRef<HTMLInputElement>(null);
  const busy = loading || !!pending;

  function loadConfig() {
    if (inFlight.current) { refreshAfterWrite.current = true; return; }
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    getApnsPushConfig(controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      setConfig(next); setReadError("");
    }).catch((cause) => {
      if (!controller.signal.aborted && !accessError(cause)) setReadError(actionError(cause, t("无法读取推送配置。", "Could not load the push configuration.")));
    }).finally(() => {
      if (activeRead.current === controller) activeRead.current = null;
      if (!controller.signal.aborted) setLoading(false);
    });
  }
  function loadP2pConfig() {
    if (inFlight.current) { p2pRefreshAfterWrite.current = true; return; }
    p2pRead.current?.abort();
    const controller = new AbortController();
    p2pRead.current = controller;
    getCloudP2pConfig(controller.signal).then((next) => {
      if (!controller.signal.aborted) setP2pConfig(next);
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      if (cause instanceof KuloApiError && (cause.status === 404 || cause.status === 403)) setP2pConfig(null);
      else setP2pConfig((current) => current ?? null);
    }).finally(() => {
      if (p2pRead.current === controller) p2pRead.current = null;
    });
  }
  useEffect(() => {
    const target = typeof window !== "undefined" ? window : undefined;
    target?.addEventListener(PUSH_CONFIG_UPDATED_EVENT, loadConfig);
    target?.addEventListener(CLOUD_P2P_UPDATED_EVENT, loadP2pConfig);
    loadConfig();
    loadP2pConfig();
    return () => {
      target?.removeEventListener(PUSH_CONFIG_UPDATED_EVENT, loadConfig);
      target?.removeEventListener(CLOUD_P2P_UPDATED_EVENT, loadP2pConfig);
      activeRead.current?.abort();
      p2pRead.current?.abort();
      refreshAfterWrite.current = false;
      p2pRefreshAfterWrite.current = false;
    };
  }, [refreshRevision]);
  function setWriting(writing: boolean) {
    inFlight.current = writing;
    if (writing) {
      if (activeRead.current) { refreshAfterWrite.current = true; activeRead.current.abort(); }
      if (p2pRead.current) { p2pRefreshAfterWrite.current = true; p2pRead.current.abort(); }
    } else {
      if (refreshAfterWrite.current) { refreshAfterWrite.current = false; loadConfig(); }
      if (p2pRefreshAfterWrite.current) { p2pRefreshAfterWrite.current = false; loadP2pConfig(); }
    }
  }
  function refresh() {
    setLoading(true);
    setError(""); setReadError("");
    loadConfig();
    loadP2pConfig();
  }
  function restoreSwitchFocus(ref: { current: HTMLInputElement | null }, hadFocus: boolean) {
    // Disabling a switch while saving drops keyboard focus to body; restore only if the user hasn't Tabbed elsewhere.
    if (!hadFocus || typeof requestAnimationFrame !== "function") return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const target = ref.current;
      if (target && !target.disabled && target.isConnected !== false && target.ownerDocument.activeElement === target.ownerDocument.body) {
        target.focus();
      }
    }));
  }
  function accessError(cause: unknown) {
    if (!(cause instanceof KuloApiError) || cause.status !== 403) return false;
    if (cause.code === "device_owner_control_required") { setConfig(null); setP2pConfig(null); }
    else if (cause.code === "apns_secure_transport_required") {
      setConfig(current => current && { ...current, canManageApnsCredentials: false });
      setP2pConfig(current => current && { ...current, canManageCloudP2p: false });
    } else return false;
    setError(""); setReadError("");
    return true;
  }

  async function saveCloudP2p(enabled: boolean) {
    if (!config?.canManageApnsCredentials || !p2pConfig?.canManageCloudP2p || loading || inFlight.current) return;
    const target = p2pSwitchInput.current;
    const hadFocus = Boolean(target && target.ownerDocument.activeElement === target);
    setWriting(true);
    setPending({ kind: "cloudP2pEnabled" });
    setError("");
    try {
      setP2pConfig(await saveCloudP2pConfig({ enabled }));
    } catch (cause) {
      if (!accessError(cause)) setError(actionError(cause, t("保存 P2P 远程直连设置失败，请重试。", "Could not save P2P direct access settings. Try again.")));
    } finally {
      setWriting(false); setPending(undefined);
      restoreSwitchFocus(p2pSwitchInput, hadFocus);
    }
  }

  async function savePreference(update: { pushRelayEnabled: boolean } | { contentPreview: ApnsPushConfigView["contentPreview"] }) {
    if (!config?.canManageApnsCredentials || loading || inFlight.current) return;
    const isPushToggle = "pushRelayEnabled" in update;
    const target = isPushToggle ? pushSwitchInput.current : null;
    const hadFocus = Boolean(target && target.ownerDocument.activeElement === target);
    setWriting(true);
    setPending({ kind: isPushToggle ? "pushRelayEnabled" : "contentPreview" });
    setError("");
    try {
      setConfig(await saveApnsPushConfig(update));
    } catch (cause) {
      if (!accessError(cause)) setError(actionError(cause, t("保存推送设置失败，请重试。", "Could not save push settings. Try again.")));
    } finally {
      setWriting(false); setPending(undefined);
      if (isPushToggle) restoreSwitchFocus(pushSwitchInput, hadFocus);
    }
  }

  if (config === null) return null;
  if (!config) return <SettingsSection title={sectionTitle()}>
    {loading ? <Spinner size="sm" aria-label={t("正在读取推送配置", "Loading push configuration")} /> :
      <Alert role="alert" status="danger"><Alert.Content>{readError || secureAccess()}</Alert.Content><Button size="sm" variant="secondary" onPress={refresh}>{t("重试", "Retry")}</Button></Alert>}
  </SettingsSection>;

  const manage = config.canManageApnsCredentials;
  const saving = t("保存中", "Saving");
  return <SettingsSection title={sectionTitle()}>
    {manage ? <SettingsList label={sectionTitle()}>
      {p2pConfig?.canManageCloudP2p && <Switch inputRef={p2pSwitchInput} className="w-full" aria-label={p2pDirectAccess()} isSelected={p2pConfig.enabled}
        isDisabled={busy} onChange={value => void saveCloudP2p(value)}>
        <Switch.Content className="kulo-settings-row kulo-settings-row--toggle">
          <Label className="kulo-field-label">{p2pDirectAccess()}{pending?.kind === "cloudP2pEnabled" && <Spinner size="sm" aria-label={saving} />}</Label>
          <Switch.Control><Switch.Thumb /></Switch.Control>
        </Switch.Content>
      </Switch>}
      <Switch inputRef={pushSwitchInput} className="w-full" aria-label={offlinePush()} isSelected={config.pushRelayEnabled}
        isDisabled={busy} onChange={value => void savePreference({ pushRelayEnabled: value })}>
        <Switch.Content className="kulo-settings-row kulo-settings-row--toggle">
          <Label className="kulo-field-label">{offlinePush()}{pending?.kind === "pushRelayEnabled" && <Spinner size="sm" aria-label={saving} />}</Label>
          <Switch.Control><Switch.Thumb /></Switch.Control>
        </Switch.Content>
      </Switch>
      <Select className="kulo-settings-row kulo-settings-row--choice" variant="secondary" value={config.contentPreview} isDisabled={busy}
        onChange={value => { if (value === "none" || value === "title" || value === "full") void savePreference({ contentPreview: value }); }}>
        <Label className="kulo-field-label">{t("锁屏通知预览", "Lock screen preview")}{pending?.kind === "contentPreview" && <Spinner size="sm" aria-label={saving} />}</Label>
        <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
        <Select.Popover><ListBox>{Object.entries(previewLabels()).map(([id, name]) =>
          <ListBox.Item key={id} id={id} textValue={name}>{name}<ListBox.ItemIndicator /></ListBox.Item>)}</ListBox></Select.Popover>
      </Select>
    </SettingsList> : <p className="kulo-item-description">{secureAccess()}</p>}
    {(!config.vaultAvailable || (p2pConfig && !p2pConfig.vaultAvailable)) && <Alert role="alert" status="warning"><Alert.Content>{t("本地凭据库不可用，请在主机上解锁后刷新。", "The credential vault is unavailable. Unlock it on the host and refresh.")}</Alert.Content><Button size="sm" variant="secondary" isDisabled={busy} isPending={loading} onPress={refresh}>{t("刷新", "Refresh")}</Button></Alert>}
    {readError && <Alert role="alert" status="danger"><Alert.Content>{readError}</Alert.Content></Alert>}
    {error && <Alert role="alert" status="danger"><Alert.Content>{error}</Alert.Content></Alert>}
  </SettingsSection>;
}
