import { useEffect, useId, useRef, useState, type ClipboardEvent } from "react";
import { Alert, Button, Input, Label, ListBox, Modal, Select, Spinner, Switch, TextField } from "@heroui/react";
import { redactSensitiveText, type ApnsKeyScope, type ApnsPushConfigUpdateRequest, type ApnsPushConfigView, type CloudP2pView } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { KuloApiError } from "../../kulo-api";
import { useI18n, translate as t } from "../../kulo-i18n";
import { PUSH_CONFIG_UPDATED_EVENT, clearApnsPushConfig, getApnsPushConfig, saveApnsPushConfig } from "./apns-api";
import { CLOUD_P2P_UPDATED_EVENT, getCloudP2pConfig, saveCloudP2pConfig } from "./cloud-p2p-api";
import { SettingsList, SettingsSection } from "./settings-layout";

const sectionTitle = () => t("Kulo 官方服务 (kulo.dev)", "Kulo Official Service (kulo.dev)");
const p2pDirectAccess = () => t("P2P 远程直连", "P2P direct access");
const offlinePush = () => t("离线推送", "Offline push");
const directSettings = (configured: boolean) => configured ? t("直连设置", "Direct settings") : t("开发者直连", "Developer direct");
const clearDirect = () => t("清除直连配置", "Clear direct configuration");
const scopeLabels = () => ({
  sandbox: t("沙盒", "Sandbox"), production: t("生产", "Production"), both: t("沙盒和生产", "Sandbox and production"),
});
const previewLabels = () => ({
  none: t("通用通知", "Generic notification"),
  title: t("仅标题", "Title only"),
  full: t("标题和摘要", "Title and summary"),
});
const invalidKey = () => t("请选择或粘贴不超过 8 KiB 的 Apple APNs .p8 私钥。", "Choose or paste an Apple APNs .p8 private key of up to 8 KiB.");
const secureAccess = () => t("当前连接为只读。请在主机上或通过安全的 HTTPS 连接管理推送设置。", "This connection is read-only. Manage push settings on the host or over a secure HTTPS connection.");

function actionError(error: unknown, fallback: string) {
  if (!(error instanceof KuloApiError)) return fallback;
  if (error.code?.startsWith("connection_vault_")) return t("请在主机上检查或解锁本地凭据库后重试。", "Check or unlock the local credential vault on the host and try again.");
  switch (error.code) {
    case "invalid_apns_credentials": return t("请核对 Key ID、Team ID 和 Apple 签名私钥。", "Check the Key ID, Team ID and Apple signing key.");
    case "apns_proxy_scheme_unsupported":
    case "invalid_apns_proxy": return t("请输入有效的 HTTP 或 HTTPS 代理地址。", "Enter a valid HTTP or HTTPS proxy address.");
    case "cluster_handover_in_progress": return t("主机正在切换，请稍后重试。", "Host handover is in progress. Try again shortly.");
    case "apns_secure_transport_required":
    case "device_owner_control_required": return error.status === 403 ? secureAccess() : fallback;
    default: return fallback;
  }
}

export function ApnsConfigEditor({ config, onClose, onSaved, onSavingChange, onAccessError }: {
  config: ApnsPushConfigView; onClose: () => void; onSaved: (next: ApnsPushConfigView, action: "save" | "clear") => void;
  onSavingChange: (saving: boolean) => void;
  onAccessError?: (error: unknown) => boolean;
}) {
  useI18n();
  const formId = useId();
  const [enabled, setEnabled] = useState(config.enabled);
  const [keyId, setKeyId] = useState(config.keyId ?? "");
  const [teamId, setTeamId] = useState(config.teamId ?? "");
  const [bundleId, setBundleId] = useState(config.bundleId);
  const [keyScope, setKeyScope] = useState<ApnsKeyScope>(config.keyScope);
  const proxy = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const privateKey = useRef("");
  const fileRead = useRef(0);
  const [keyState, setKeyState] = useState<"empty" | "reading" | "ready" | "invalid">("empty");
  const [saving, setSaving] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState("");

  useEffect(() => () => { fileRead.current++; privateKey.current = ""; }, []);

  function markSaving(value: boolean) {
    savingRef.current = value;
    setSaving(value);
    onSavingChange(value);
  }

  function acceptPrivateKey(value: string) {
    const pem = value.replace(/\r\n/g, "\n").trim();
    if (value.length > 8192 || new TextEncoder().encode(value).length > 8192
      || !/^-----BEGIN PRIVATE KEY-----\n(?:[A-Za-z\d+/]+={0,2}\n)+-----END PRIVATE KEY-----$/.test(pem)) {
      privateKey.current = "";
      setKeyState("invalid");
      setError(invalidKey());
      return;
    }
    privateKey.current = pem;
    setKeyState("ready");
    setError("");
  }

  async function pickKey(file: File | undefined) {
    if (!file) return;
    const version = ++fileRead.current;
    privateKey.current = "";
    if (file.size > 8192 || !/\.p8$/i.test(file.name)) { acceptPrivateKey(""); return; }
    setKeyState("reading");
    try {
      const content = await file.text();
      if (fileRead.current === version) acceptPrivateKey(content);
    } catch {
      if (fileRead.current === version) {
        setKeyState("invalid");
        setError(t("无法读取所选文件，请重新选择。", "Could not read the file. Choose it again."));
      }
    }
  }

  function pasteKey(event: ClipboardEvent<HTMLInputElement>) {
    // A single-line password field would discard the PEM's line breaks on paste.
    event.preventDefault();
    fileRead.current++;
    acceptPrivateKey(event.clipboardData.getData("text/plain"));
  }

  async function save() {
    if (!config.canManageApnsCredentials || confirmClear || savingRef.current || keyState === "reading" || keyState === "invalid") return;
    const proxyUrl = (proxy.current?.value ?? config.proxyUrl ?? "").trim();
    const disableOnly = config.enabled && !enabled && !privateKey.current && proxyUrl === (config.proxyUrl ?? "") &&
      keyId.trim() === (config.keyId ?? "") && teamId.trim() === (config.teamId ?? "") && bundleId.trim() === config.bundleId &&
      keyScope === config.keyScope;
    const request: ApnsPushConfigUpdateRequest = { enabled };
    if (!disableOnly) {
      const appleId = /^[A-Z0-9]{10}$/;
      if (!appleId.test(keyId.trim())) { setError(t("Key ID 应为 10 位大写字母或数字。", "Key ID must contain 10 uppercase letters or digits.")); return; }
      if (!appleId.test(teamId.trim())) { setError(t("Team ID 应为 10 位大写字母或数字。", "Team ID must contain 10 uppercase letters or digits.")); return; }
      if (!bundleId.trim()) { setError(t("请输入 App 的 Bundle ID。", "Enter the app’s Bundle ID.")); return; }
      if (!config.hasPrivateKey && !privateKey.current) { setError(invalidKey()); return; }
      Object.assign(request, { keyId: keyId.trim(), teamId: teamId.trim(), bundleId: bundleId.trim(), keyScope });
    }
    if (proxyUrl !== (config.proxyUrl ?? "")) {
      if (proxyUrl && (!/^https?:\/\/[^\s\\/?#]+\/?$/i.test(proxyUrl) || !URL.canParse(proxyUrl))) {
        setError(t("请输入 HTTP 或 HTTPS 代理地址，仅包含主机、端口及可选的凭据。", "Enter an HTTP or HTTPS proxy host and port, with optional credentials."));
        return;
      }
      request.proxyUrl = proxyUrl || null;
    }
    if (privateKey.current) request.privateKeyPem = privateKey.current;
    markSaving(true);
    setError("");
    try {
      const next = await saveApnsPushConfig(request);
      privateKey.current = "";
      if (proxy.current) proxy.current.value = "";
      onSaved(next, "save");
    } catch (cause) {
      if (!onAccessError?.(cause)) setError(actionError(cause, t("保存推送配置失败，请重试。", "Could not save the push configuration. Try again.")));
    } finally {
      markSaving(false);
    }
  }

  async function clear() {
    if (!confirmClear || !config.canManageApnsCredentials || savingRef.current) return;
    markSaving(true);
    setError("");
    try {
      onSaved(await clearApnsPushConfig(), "clear");
    } catch (cause) {
      if (!onAccessError?.(cause)) setError(actionError(cause, t("清除直连配置失败，请重试。", "Could not clear the direct configuration. Try again.")));
    } finally {
      markSaving(false);
    }
  }

  const changeOpen = (open: boolean) => { if (!open && !savingRef.current) onClose(); };
  const scopes = scopeLabels();
  if (!config.canManageApnsCredentials) return null;
  return <><Modal isOpen onOpenChange={changeOpen}>
    <Modal.Backdrop isOpen isDismissable={!saving} isKeyboardDismissDisabled={saving} onOpenChange={changeOpen}>
      <Modal.Container placement="center" size="md" scroll="inside">
        <Modal.Dialog aria-label={directSettings(config.configured)}>
          <Modal.Header><Modal.Heading>{directSettings(config.configured)}</Modal.Heading></Modal.Header>
          <Modal.Body>
            <form id={formId} className="kulo-form-stack" autoComplete="off" noValidate onKeyDown={(event) => {
              if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
            }} onSubmit={(event) => { event.preventDefault(); void save(); }}>
              <Switch isSelected={enabled} isDisabled={saving} onChange={setEnabled}>
                <Switch.Content className="kulo-form-toggle"><Label>{t("启用直连", "Enable direct push")}</Label><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
              </Switch>
              <div className="kulo-form-grid kulo-form-grid--pair">
                <TextField className="kulo-form-field" value={keyId} isRequired isDisabled={saving} onChange={setKeyId}>
                  <Label>Key ID</Label><Input variant="secondary" autoCapitalize="characters" spellCheck={false} />
                </TextField>
                <TextField className="kulo-form-field" value={teamId} isRequired isDisabled={saving} onChange={setTeamId}>
                  <Label>Team ID</Label><Input variant="secondary" autoCapitalize="characters" spellCheck={false} />
                </TextField>
              </div>
              <TextField className="kulo-form-field" value={bundleId} isRequired isDisabled={saving} onChange={setBundleId}>
                <Label>Bundle ID</Label><Input variant="secondary" autoCapitalize="none" spellCheck={false} />
              </TextField>
              <Select className="kulo-form-field" variant="secondary" value={keyScope} isDisabled={saving}
                onChange={(value) => { if (value === "both" || value === "sandbox" || value === "production") setKeyScope(value); }}>
                <Label>{t("密钥适用环境", "Key scope")}</Label><Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                <Select.Popover><ListBox>{Object.entries(scopes).map(([id, name]) =>
                  <ListBox.Item key={id} id={id} textValue={name}>{name}</ListBox.Item>)}</ListBox></Select.Popover>
              </Select>
              <TextField className="kulo-form-field" type="password" isDisabled={saving} defaultValue={config.proxyUrl ?? ""}>
                <Label>{t("代理地址（可选）", "Proxy URL (optional)")}{config.proxyUrl && <span className="break-all"> · {config.proxyUrl}</span>}</Label>
                <Input ref={proxy} variant="secondary" autoComplete="new-password" spellCheck={false} placeholder="http://proxy:8080" />
              </TextField>
              <div className="kulo-form-stack">
                <TextField className="kulo-form-field" type="password" value="" isDisabled={saving}
                  onChange={(value) => { if (value) { fileRead.current++; acceptPrivateKey(value); } }}>
                  <Label>{t("Apple 签名私钥 (.p8)", "Apple signing key (.p8)")}</Label>
                  <Input variant="secondary" autoComplete="new-password" spellCheck={false} onPaste={pasteKey}
                    placeholder={keyState === "ready" ? t("已选择新私钥", "New key selected") : config.hasPrivateKey
                      ? t("已保存私钥", "Saved signing key") : t("在此粘贴完整私钥", "Paste the complete key here")} />
                </TextField>
                <span className="sr-only" role="status">{keyState === "ready" && t("已选择新私钥", "New key selected")}</span>
                <input type="file" className="hidden" ref={picker} accept=".p8" aria-label={t("导入 .p8 文件", "Import .p8 file")}
                  onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; void pickKey(file); }} />
                <Button className="self-start" size="sm" variant="secondary" isDisabled={saving} isPending={keyState === "reading"} onPress={() => picker.current?.click()}>
                  {t("选择 .p8 文件", "Choose .p8 file")}
                </Button>
                {config.keyFingerprint && <div>{t("公钥指纹", "Key fingerprint")} · <code>{config.keyFingerprint}</code></div>}
              </div>
              {error && !confirmClear && <Alert role="alert" status="danger"><Alert.Content>{error}</Alert.Content></Alert>}
              {(config.configured || config.source !== "none") && <Button className="self-start" variant="danger-soft" isDisabled={saving}
                onPress={() => { setError(""); setConfirmClear(true); }}>{clearDirect()}</Button>}
            </form>
          </Modal.Body>
          <Modal.Footer>
            <Button variant="tertiary" isDisabled={saving} onPress={onClose}>{t("取消", "Cancel")}</Button>
            <Button variant="primary" type="submit" form={formId} isPending={saving} isDisabled={saving || keyState === "reading" || keyState === "invalid"}>{t("保存", "Save")}</Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  </Modal>
    <ConfirmDialog open={confirmClear} title={t("清除直连配置？", "Clear direct configuration?")} confirmLabel={clearDirect()} isPending={saving && confirmClear}
      description={<>{config.source === "env" ? t("主机将关闭通过环境变量配置的直连推送。", "The host will turn off direct push configured through its environment.")
        : t("主机将关闭直连推送，并删除已保存的签名私钥和代理凭据。", "The host will turn off direct push and remove its saved signing key and proxy credentials.")}
        {error && <Alert role="alert" status="danger"><Alert.Content>{error}</Alert.Content></Alert>}</>}
      onCancel={() => { setError(""); setConfirmClear(false); }} onConfirm={() => void clear()} />
  </>;
}

export function ApnsPushSection({ refreshRevision }: { refreshRevision?: number } = {}) {
  useI18n();
  const [config, setConfig] = useState<ApnsPushConfigView | null>();
  const [p2pConfig, setP2pConfig] = useState<CloudP2pView | null>();
  const [readError, setReadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<ApnsPushConfigView>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<{ kind: "cloudP2pEnabled" | "pushRelayEnabled" | "contentPreview" }>();
  const inFlight = useRef(false);
  const activeRead = useRef<AbortController | null>(null);
  const p2pRead = useRef<AbortController | null>(null);
  const refreshAfterWrite = useRef(false);
  const p2pRefreshAfterWrite = useRef(false);
  const directButton = useRef<HTMLButtonElement>(null);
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
      if (!next.canManageApnsCredentials) setEditing(undefined);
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
    setError(""); setReadError(""); setNotice("");
    loadConfig();
    loadP2pConfig();
  }
  function restoreFocusAfterClear() {
    // Both overlays unmount on clear. Recover lost focus without overriding the user's next Tab.
    if (directButton.current) requestAnimationFrame(() => requestAnimationFrame(() => {
      const target = directButton.current;
      if (target && target.ownerDocument.activeElement === target.ownerDocument.body) target.focus();
    }));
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
    setEditing(undefined); setError(""); setReadError(""); setNotice("");
    return true;
  }

  async function saveCloudP2p(enabled: boolean) {
    if (!config?.canManageApnsCredentials || !p2pConfig?.canManageCloudP2p || loading || inFlight.current) return;
    const target = p2pSwitchInput.current;
    const hadFocus = Boolean(target && target.ownerDocument.activeElement === target);
    setWriting(true);
    setPending({ kind: "cloudP2pEnabled" });
    setError(""); setNotice("");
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
    setError(""); setNotice("");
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
  return <SettingsSection title={sectionTitle()} action={manage && <Button ref={directButton} size="sm" variant="secondary" isDisabled={busy}
    onPress={() => { setError(""); setNotice(""); setEditing(config); }}>{directSettings(config.configured)}</Button>}>
    {manage ? <SettingsList label={sectionTitle()}>
      {p2pConfig?.canManageCloudP2p && <Switch inputRef={p2pSwitchInput} className="w-full" aria-label={p2pDirectAccess()} isSelected={p2pConfig.enabled}
        isDisabled={busy} onChange={value => void saveCloudP2p(value)}>
        <Switch.Content className="kulo-settings-row kulo-settings-row--toggle">
          <Label className="kulo-field-label">{p2pDirectAccess()}{pending?.kind === "cloudP2pEnabled" && <Spinner size="sm" aria-label={saving} />}</Label>
          <Switch.Control><Switch.Thumb /></Switch.Control>
        </Switch.Content>
      </Switch>}
      <Switch inputRef={pushSwitchInput} className="w-full" aria-label={offlinePush()} isSelected={config.pushRelayEnabled ?? false}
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
    {config.lastConfigError && <Alert role="alert" status="warning"><Alert.Content>{t("APNs 配置错误", "APNs configuration error")} · {redactSensitiveText(config.lastConfigError)}</Alert.Content></Alert>}
    {notice && <p role="status">{notice}</p>}
    {readError && <Alert role="alert" status="danger"><Alert.Content>{readError}</Alert.Content></Alert>}
    {error && <Alert role="alert" status="danger"><Alert.Content>{error}</Alert.Content></Alert>}
    {manage && editing && <ApnsConfigEditor config={editing} onClose={() => setEditing(undefined)} onSavingChange={setWriting} onAccessError={accessError} onSaved={(next, action) => {
      setConfig(next); setEditing(undefined);
      if (action === "clear") restoreFocusAfterClear();
      setNotice(action === "clear" ? t("直连配置已清除。", "Direct configuration cleared.") : t("直连配置已保存。", "Direct configuration saved."));
    }} />}
  </SettingsSection>;
}
