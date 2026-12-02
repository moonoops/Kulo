import { useEffect, useId, useRef, useState, type ClipboardEvent } from "react";
import { Alert, Button, Chip, Input, Label, ListBox, Modal, Select, Spinner, Switch, TextField } from "@heroui/react";
import {
  redactSensitiveText, type ApnsKeyScope, type ApnsPushConfigUpdateRequest, type ApnsPushConfigView,
  type ApnsRegisteredDeviceSummary, type ApnsTestPushResultItem,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { KuloApiError } from "../../kulo-api";
import { useI18n, translate as t } from "../../kulo-i18n";
import { PUSH_CONFIG_UPDATED_EVENT, clearApnsPushConfig, getApnsPushConfig, removeApnsPushDevice, saveApnsPushConfig, sendApnsTestPush } from "./apns-api";
import { SettingsList, SettingsSection } from "./settings-layout";

const sectionTitle = () => t("iPhone 与 Apple Watch 推送", "iPhone and Apple Watch push");
const encryptedPush = () => t("加密推送", "Encrypted push");
const directSettings = (configured: boolean) => configured ? t("直连设置", "Direct settings") : t("开发者直连", "Developer direct");
const clearDirect = () => t("清除直连配置", "Clear direct configuration");
const devicesTitle = () => t("已注册设备", "Registered devices");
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
    case "apns_not_configured": return t("请先配置并启用推送。", "Configure and enable push first.");
    case "push_test_rate_limited": return t("请在十秒后再发送测试推送。", "Wait ten seconds before sending another test push.");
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

type Route = NonNullable<ApnsRegisteredDeviceSummary["route"]>;
function deviceRoute(config: ApnsPushConfigView, device: ApnsRegisteredDeviceSummary): Route {
  if (device.route) return device.route;
  if (config.ready && (device.environment === "sandbox" ? config.sandboxReady : config.productionReady)) return "direct";
  return config.pushRelayEnabled ? "pending" : "unavailable";
}
const routeLabels = () => ({
  direct: t("直连", "Direct"), pushRelay: encryptedPush(), pending: t("等待注册", "Pending registration"), unavailable: t("不可用", "Unavailable"),
});
const routeColors = { direct: "success", pushRelay: "success", pending: "warning", unavailable: "default" } as const;
const testable = (route: Route) => route === "direct" || route === "pushRelay";
const deviceName = (device: ApnsRegisteredDeviceSummary) => device.deviceName.trim() || device.deviceId;
type DeviceAction = "test" | "remove";

function testMessage(item?: ApnsTestPushResultItem) {
  if (!item) return t("设备未能接收测试推送。", "The device was unavailable for the test push.");
  if (item.ok) return t("测试推送已接受。", "Test push accepted.");
  const detail = item.reason ? redactSensitiveText(item.reason) : item.status;
  return [t("测试推送失败", "Test push failed"), detail].filter(Boolean).join(" · ");
}

export function ApnsPushSection({ refreshRevision }: { refreshRevision?: number } = {}) {
  useI18n();
  const [config, setConfig] = useState<ApnsPushConfigView | null>();
  const [readError, setReadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<ApnsPushConfigView>();
  const [removing, setRemoving] = useState<ApnsRegisteredDeviceSummary>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState<{ id: string; ok: boolean; message: string }>();
  const [pending, setPending] = useState<{ kind: DeviceAction; deviceId: string } | { kind: "pushRelayEnabled" | "contentPreview" }>();
  const inFlight = useRef(false);
  const activeRead = useRef<AbortController | null>(null);
  const refreshAfterWrite = useRef(false);
  const directButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const busy = loading || !!pending;

  function loadConfig() {
    if (inFlight.current) { refreshAfterWrite.current = true; return; }
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    getApnsPushConfig(controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      setConfig(next); setReadError("");
      if (!next.canManageApnsCredentials) { setEditing(undefined); setRemoving(undefined); }
    }).catch((cause) => {
      if (!controller.signal.aborted && !accessError(cause)) setReadError(actionError(cause, t("无法读取推送配置。", "Could not load the push configuration.")));
    }).finally(() => {
      if (activeRead.current === controller) activeRead.current = null;
      if (!controller.signal.aborted) setLoading(false);
    });
  }
  useEffect(() => {
    const target = typeof window !== "undefined" ? window : undefined;
    target?.addEventListener(PUSH_CONFIG_UPDATED_EVENT, loadConfig);
    loadConfig();
    return () => {
      target?.removeEventListener(PUSH_CONFIG_UPDATED_EVENT, loadConfig);
      activeRead.current?.abort();
      refreshAfterWrite.current = false;
    };
  }, [refreshRevision]);
  function setWriting(writing: boolean) {
    inFlight.current = writing;
    if (writing && activeRead.current) {
      refreshAfterWrite.current = true;
      activeRead.current.abort();
    } else if (!writing && refreshAfterWrite.current) {
      refreshAfterWrite.current = false;
      loadConfig();
    }
  }
  function refresh() {
    setLoading(true);
    setError(""); setReadError(""); setNotice(""); setResult(undefined);
    loadConfig();
  }
  function restoreFocusAfterClear() {
    // Both overlays unmount on clear. Recover lost focus without overriding the user's next Tab.
    if (directButton.current) requestAnimationFrame(() => requestAnimationFrame(() => {
      const target = directButton.current ?? refreshButton.current;
      if (target && target.ownerDocument.activeElement === target.ownerDocument.body) target.focus();
    }));
  }
  function accessError(cause: unknown) {
    if (!(cause instanceof KuloApiError) || cause.status !== 403) return false;
    if (cause.code === "device_owner_control_required") setConfig(null);
    else if (cause.code === "apns_secure_transport_required") setConfig(current => current && { ...current, canManageApnsCredentials: false });
    else return false;
    setEditing(undefined); setRemoving(undefined); setError(""); setReadError(""); setNotice("");
    return true;
  }

  async function savePreference(update: { pushRelayEnabled: boolean } | { contentPreview: ApnsPushConfigView["contentPreview"] }) {
    if (!config?.canManageApnsCredentials || loading || inFlight.current) return;
    setWriting(true);
    setPending({ kind: "pushRelayEnabled" in update ? "pushRelayEnabled" : "contentPreview" });
    setError(""); setNotice("");
    try {
      setConfig(await saveApnsPushConfig(update));
    } catch (cause) {
      if (!accessError(cause)) setError(actionError(cause, t("保存推送设置失败，请重试。", "Could not save push settings. Try again.")));
    } finally {
      setWriting(false); setPending(undefined);
    }
  }

  async function runDeviceAction(kind: DeviceAction, device: ApnsRegisteredDeviceSummary) {
    if (!config?.canManageApnsCredentials || loading || inFlight.current) return;
    if (kind === "test" && !testable(deviceRoute(config, device))) return;
    if (kind === "remove" && removing?.deviceId !== device.deviceId) return;
    const id = device.deviceId;
    setWriting(true);
    setPending({ kind, deviceId: id });
    setError(""); setNotice(""); setResult(undefined);
    try {
      if (kind === "remove") {
        setConfig(await removeApnsPushDevice(id));
        setRemoving(undefined);
        const name = deviceName(device);
        setNotice(t(`已移除「${name}」的推送注册。`, `Removed push registration for ${name}.`));
      } else {
        const { results } = await sendApnsTestPush({ deviceId: id });
        const item = results.find(entry => entry.deviceId === id);
        setResult({ id, ok: !!item?.ok, message: testMessage(item) });
      }
    } catch (cause) {
      if (accessError(cause)) return;
      if (kind === "remove") setError(actionError(cause, t("移除推送注册失败，请重试。", "Could not remove the push registration. Try again.")));
      else setResult({ id, ok: false, message: actionError(cause, t("发送测试推送失败，请重试。", "Could not send the test push. Try again.")) });
    } finally {
      setWriting(false); setPending(undefined);
    }
  }

  if (config === null) return null;
  if (!config) return <SettingsSection title={sectionTitle()}>
    {loading ? <Spinner size="sm" aria-label={t("正在读取推送配置", "Loading push configuration")} /> :
      <Alert role="alert" status="danger"><Alert.Content>{readError || secureAccess()}</Alert.Content><Button size="sm" variant="secondary" onPress={refresh}>{t("重试", "Retry")}</Button></Alert>}
  </SettingsSection>;

  const manage = config.canManageApnsCredentials;
  const labels = routeLabels();
  const saving = t("保存中", "Saving");
  const removalName = removing ? deviceName(removing) : "";
  return <SettingsSection title={sectionTitle()} action={manage && <Button ref={directButton} size="sm" variant="secondary" isDisabled={busy}
    onPress={() => { setError(""); setNotice(""); setEditing(config); }}>{directSettings(config.configured)}</Button>}>
    {manage ? <SettingsList label={sectionTitle()}>
      <Switch className="w-full" aria-label={encryptedPush()} isSelected={config.pushRelayEnabled ?? false}
        isDisabled={busy} onChange={value => void savePreference({ pushRelayEnabled: value })}>
        <Switch.Content className="kulo-settings-row kulo-settings-row--toggle">
          <Label className="kulo-field-label">{encryptedPush()}{pending?.kind === "pushRelayEnabled" && <Spinner size="sm" aria-label={saving} />}</Label>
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
    {!config.vaultAvailable && <Alert role="alert" status="warning"><Alert.Content>{t("本地凭据库不可用，请在主机上解锁后刷新。", "The credential vault is unavailable. Unlock it on the host and refresh.")}</Alert.Content></Alert>}
    {config.lastConfigError && <Alert role="alert" status="warning"><Alert.Content>{t("APNs 配置错误", "APNs configuration error")} · {redactSensitiveText(config.lastConfigError)}</Alert.Content></Alert>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="kulo-group-title">{devicesTitle()}</h3>
      <Button ref={refreshButton} size="sm" variant="ghost" isDisabled={busy} isPending={loading} onPress={refresh}>{t("刷新", "Refresh")}</Button>
    </div>
    {config.registeredDevices.length === 0 ? <p className="kulo-settings-empty">{t("尚无设备注册推送。", "No devices registered for push.")}</p>
      : <ul className="kulo-list-surface" aria-label={devicesTitle()}>{config.registeredDevices.map(device => {
        const route = deviceRoute(config, device);
        const name = deviceName(device);
        const feedback = result?.id === device.deviceId ? result : undefined;
        return <li key={device.deviceId} className="kulo-settings-list-row flex-wrap justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="kulo-item-title break-all">{name}</span>
            <Chip size="sm" variant="soft" color={routeColors[route]}><Chip.Label>{labels[route]}{device.environment === "sandbox" && t(" · 沙盒", " · Sandbox")}</Chip.Label></Chip>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" aria-label={t(`测试 ${name}`, `Test ${name}`)}
              isDisabled={!manage || busy || !testable(route)} isPending={pending?.kind === "test" && pending.deviceId === device.deviceId}
              onPress={() => void runDeviceAction("test", device)}>{t("测试", "Test")}</Button>
            {manage && <Button size="sm" variant="ghost" aria-label={t(`移除 ${name}`, `Remove ${name}`)} isDisabled={busy}
              onPress={event => { returnFocus.current = event.target as HTMLElement; setError(""); setRemoving(device); }}>{t("移除", "Remove")}</Button>}
          </div>
          {feedback && <p className="basis-full" role={feedback.ok ? "status" : "alert"}>{feedback.message}</p>}
        </li>;
      })}</ul>}
    {notice && <p role="status">{notice}</p>}
    {readError && <Alert role="alert" status="danger"><Alert.Content>{readError}</Alert.Content></Alert>}
    {error && !(manage && removing) && <Alert role="alert" status="danger"><Alert.Content>{error}</Alert.Content></Alert>}
    {manage && editing && <ApnsConfigEditor config={editing} onClose={() => setEditing(undefined)} onSavingChange={setWriting} onAccessError={accessError} onSaved={(next, action) => {
      setConfig(next); setEditing(undefined); setResult(undefined);
      if (action === "clear") restoreFocusAfterClear();
      setNotice(action === "clear" ? t("直连配置已清除。", "Direct configuration cleared.") : t("直连配置已保存。", "Direct configuration saved."));
    }} />}
    {manage && <ConfirmDialog open={!!removing} title={t(`移除「${removalName}」的推送注册？`, `Remove push registration for ${removalName}?`)}
      confirmLabel={t("移除", "Remove")} isPending={pending?.kind === "remove"} description={error && <Alert role="alert" status="danger"><Alert.Content>{error}</Alert.Content></Alert>}
      onConfirm={() => { if (removing) void runDeviceAction("remove", removing); }} onCancel={() => { setError(""); setRemoving(undefined); }}
      onCloseComplete={() => {
        const trigger = returnFocus.current;
        returnFocus.current = null;
        if (trigger) requestAnimationFrame(() => (trigger.isConnected ? trigger : refreshButton.current)?.focus());
      }} />}
  </SettingsSection>;
}
