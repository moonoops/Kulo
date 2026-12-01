import { useEffect, useId, useRef, useState, type ClipboardEvent } from "react";
import { Button, Chip, Description, Input, Label, ListBox, Modal, Select, Switch, TextField } from "@heroui/react";
import type {
  ApnsContentPreviewMode, ApnsKeyScope, ApnsPushConfigUpdateRequest, ApnsPushConfigView, ApnsTestPushResponse,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { KuloApiError } from "../../kulo-api";
import { useI18n, translate as t } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { clearApnsPushConfig, getApnsPushConfig, saveApnsPushConfig, sendApnsTestPush } from "./apns-api";
import { SettingsSection } from "./settings-layout";

const sectionTitle = () => t("iOS 推送通知", "iOS push notifications");
const scopeLabels = () => ({
  sandbox: t("沙盒", "Sandbox"), production: t("生产", "Production"), both: t("沙盒和生产", "Sandbox and production"),
});
const previewLabels = () => ({
  none: t("通用通知", "Generic notification"),
  title: t("仅标题（默认）", "Title only (default)"),
  full: t("标题和摘要", "Title and summary"),
});
const invalidKey = () => t("请选择或粘贴不超过 8 KiB 的 Apple APNs .p8 私钥。", "Choose or paste an Apple APNs .p8 private key of up to 8 KiB.");
const secureAccess = () => t("当前连接为只读。请在主机上或通过安全的 HTTPS 连接管理推送凭据。", "This connection is read-only. Manage push credentials on the host or over a secure HTTPS connection.");

function actionError(error: unknown, fallback: string) {
  if (!(error instanceof KuloApiError)) return fallback;
  switch (error.code) {
    case "invalid_apns_credentials": return t("请核对 Key ID、Team ID 和 Apple 签名私钥。", "Check the Key ID, Team ID and Apple signing key.");
    case "invalid_apns_proxy": return t("请输入有效的 HTTP 或 HTTPS 代理地址。", "Enter a valid HTTP or HTTPS proxy address.");
    case "connection_vault_locked":
    case "connection_vault_unavailable": return t("请在主机上解锁本地凭据库，然后重试。", "Unlock the credential vault on the host and try again.");
    case "apns_secure_transport_required":
    case "device_owner_control_required": return secureAccess();
    case "apns_not_configured": return t("请先配置并启用推送。", "Configure and enable push first.");
    default: return fallback;
  }
}

export function ApnsConfigEditor({ config, onClose, onSaved }: {
  config: ApnsPushConfigView; onClose: () => void; onSaved: (next: ApnsPushConfigView) => void;
}) {
  useI18n();
  const formId = useId();
  const [enabled, setEnabled] = useState(config.enabled);
  const [keyId, setKeyId] = useState(config.keyId ?? "");
  const [teamId, setTeamId] = useState(config.teamId ?? "");
  const [bundleId, setBundleId] = useState(config.bundleId);
  const [keyScope, setKeyScope] = useState<ApnsKeyScope>(config.keyScope);
  const [contentPreview, setContentPreview] = useState<ApnsContentPreviewMode>(config.contentPreview);
  const proxy = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const privateKey = useRef("");
  const fileRead = useRef(0);
  const [keyState, setKeyState] = useState<"empty" | "reading" | "ready" | "invalid">("empty");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState("");

  useEffect(() => () => { fileRead.current++; privateKey.current = ""; }, []);

  function acceptPrivateKey(value: string) {
    const pem = value.replace(/\r\n/g, "\n").trim();
    if (value.length > 8192 || new TextEncoder().encode(value).length > 8192
      || !/^-----BEGIN PRIVATE KEY-----\n[A-Za-z\d+/=\n]+\n-----END PRIVATE KEY-----$/.test(pem)) {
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
    if (!config.canManageApnsCredentials || savingRef.current || keyState === "reading" || keyState === "invalid") return;
    const proxyUrl = (proxy.current?.value ?? config.proxyUrl ?? "").trim();
    const disableOnly = config.enabled && !enabled && !privateKey.current && proxyUrl === (config.proxyUrl ?? "") &&
      keyId.trim() === (config.keyId ?? "") && teamId.trim() === (config.teamId ?? "") && bundleId.trim() === config.bundleId &&
      keyScope === config.keyScope && contentPreview === config.contentPreview;
    const request: ApnsPushConfigUpdateRequest = { enabled };
    if (!disableOnly) {
      const appleId = /^[A-Z0-9]{10}$/;
      if (!appleId.test(keyId.trim())) { setError(t("Key ID 应为 10 位大写字母或数字。", "Key ID must contain 10 uppercase letters or digits.")); return; }
      if (!appleId.test(teamId.trim())) { setError(t("Team ID 应为 10 位大写字母或数字。", "Team ID must contain 10 uppercase letters or digits.")); return; }
      if (!bundleId.trim()) { setError(t("请输入 App 的 Bundle ID。", "Enter the app’s Bundle ID.")); return; }
      if (!config.hasPrivateKey && !privateKey.current) { setError(invalidKey()); return; }
      Object.assign(request, { keyId: keyId.trim(), teamId: teamId.trim(), bundleId: bundleId.trim(), keyScope, contentPreview });
    }
    if (proxyUrl !== (config.proxyUrl ?? "")) {
      if (proxyUrl) {
        const url = URL.canParse(proxyUrl) ? new URL(proxyUrl) : null;
        if (!url || !["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash) {
          setError(t("请输入 HTTP 或 HTTPS 代理地址，仅包含主机、端口及可选的凭据。", "Enter an HTTP or HTTPS proxy host and port, with optional credentials."));
          return;
        }
      }
      request.proxyUrl = proxyUrl || null;
    }
    if (privateKey.current) request.privateKeyPem = privateKey.current;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      const next = await saveApnsPushConfig(request);
      privateKey.current = "";
      if (proxy.current) proxy.current.value = "";
      onSaved(next);
    } catch (cause) {
      setError(actionError(cause, t("保存推送配置失败，请重试。", "Could not save the push configuration. Try again.")));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const changeOpen = (open: boolean) => { if (!open && !savingRef.current) onClose(); };
  const scopes = scopeLabels(), previews = previewLabels();
  if (!config.canManageApnsCredentials) return null;
  return <Modal isOpen onOpenChange={changeOpen}>
    <Modal.Backdrop isOpen isDismissable={!saving} isKeyboardDismissDisabled={saving} onOpenChange={changeOpen}>
      <Modal.Container placement="center" size="md" scroll="inside">
        <Modal.Dialog aria-label={t("推送配置", "Push configuration")}>
          <Modal.Header><Modal.Heading>{t("推送配置", "Push configuration")}</Modal.Heading></Modal.Header>
          <Modal.Body>
            <form id={formId} className="kulo-form-stack" autoComplete="off" noValidate onSubmit={(event) => { event.preventDefault(); void save(); }}>
              <Switch isSelected={enabled} isDisabled={saving} onChange={setEnabled}>
                <Switch.Content className="kulo-form-toggle"><Label>{t("启用推送", "Enable push")}</Label><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
              </Switch>
              <div className="grid gap-3 sm:grid-cols-2">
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
              <Select className="kulo-form-field" variant="secondary" value={contentPreview} isDisabled={saving}
                onChange={(value) => { if (value === "none" || value === "title" || value === "full") setContentPreview(value); }}>
                <Label>{t("锁屏通知预览", "Lock screen preview")}</Label><Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                <Select.Popover><ListBox>{Object.entries(previews).map(([id, name]) =>
                  <ListBox.Item key={id} id={id} textValue={name}>{name}</ListBox.Item>)}</ListBox></Select.Popover>
              </Select>
              <TextField className="kulo-form-field" type="password" isDisabled={saving} defaultValue={config.proxyUrl ?? ""}>
                <Label>{t("代理地址（可选）", "Proxy URL (optional)")}</Label>
                <Input ref={proxy} variant="secondary" autoComplete="new-password" spellCheck={false} placeholder="http://proxy:8080" />
                {config.proxyUrl && <Description>{config.hasProxyAuth
                  ? t(`已保存 ${config.proxyUrl}（含凭据）。清空此项可移除代理。`, `Saved ${config.proxyUrl} with credentials. Empty this field to remove the proxy.`)
                  : t(`已保存 ${config.proxyUrl}。清空此项可移除代理。`, `Saved ${config.proxyUrl}. Empty this field to remove the proxy.`)}</Description>}
              </TextField>
              <div className="kulo-form-stack">
                <TextField className="kulo-form-field" type="password" value="" isDisabled={saving}
                  onChange={(value) => { if (value) { fileRead.current++; acceptPrivateKey(value); } }}>
                  <Label>{t("Apple 签名私钥 (.p8)", "Apple signing key (.p8)")}</Label>
                  <Input variant="secondary" autoComplete="new-password" spellCheck={false} onPaste={pasteKey}
                    placeholder={t("在此粘贴完整私钥", "Paste the complete key here")} />
                  <Description>{keyState === "ready" ? t("已选择新私钥，保存后生效。", "New key selected. Save to use it.")
                    : config.hasPrivateKey ? t("留空可保留当前私钥。", "Leave blank to keep the existing key.")
                    : t("也可从文件中导入私钥。", "You can also import the key from a file.")}</Description>
                </TextField>
                <input type="file" className="hidden" ref={picker} accept=".p8" aria-label={t("导入 .p8 文件", "Import .p8 file")}
                  onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; void pickKey(file); }} />
                <Button className="self-start" size="sm" variant="secondary" isDisabled={saving} isPending={keyState === "reading"} onPress={() => picker.current?.click()}>
                  {t("选择 .p8 文件", "Choose .p8 file")}
                </Button>
              </div>
              {error && <p role="alert" className="text-sm text-danger">{error}</p>}
            </form>
          </Modal.Body>
          <Modal.Footer>
            <Button variant="tertiary" isDisabled={saving} onPress={onClose}>{t("取消", "Cancel")}</Button>
            <Button variant="primary" type="submit" form={formId} isPending={saving} isDisabled={saving || keyState === "reading" || keyState === "invalid"}>{t("保存", "Save")}</Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  </Modal>;
}

export function ApnsPushSection() {
  useI18n();
  const [config, setConfig] = useState<ApnsPushConfigView | null>();
  const [revision, setRevision] = useState(0);
  const [dialog, setDialog] = useState<"edit" | "clear">();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [results, setResults] = useState<ApnsTestPushResponse["results"]>();
  const [busy, setBusy] = useState<"clear" | "test">();
  const inFlight = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    getApnsPushConfig(controller.signal).then((next) => {
      if (!controller.signal.aborted) setConfig(next);
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      if (cause instanceof KuloApiError && cause.code === "device_owner_control_required") setConfig(null);
      else setError(t("无法读取推送配置。", "Could not load the push configuration."));
    });
    return () => controller.abort();
  }, [revision]);

  function refresh() {
    setConfig(undefined); setError(""); setNotice(""); setResults(undefined);
    setRevision((current) => current + 1);
  }
  function saved(next: ApnsPushConfigView, message: string) {
    setConfig(next); setDialog(undefined); setResults(undefined); setError(""); setNotice(message);
  }
  async function clear() {
    if (!config?.canManageApnsCredentials || dialog !== "clear" || inFlight.current) return;
    inFlight.current = true;
    setBusy("clear"); setError("");
    try {
      saved(await clearApnsPushConfig(), t("推送配置已清除。", "Push configuration cleared."));
    } catch (cause) {
      setError(actionError(cause, t("清除配置失败，请重试。", "Could not clear the configuration. Try again.")));
    } finally {
      inFlight.current = false; setBusy(undefined);
    }
  }
  async function test() {
    if (!config?.ready || !config.registeredDevices.length || inFlight.current) return;
    inFlight.current = true;
    setBusy("test"); setError(""); setNotice(""); setResults(undefined);
    try {
      setResults((await sendApnsTestPush()).results);
    } catch (cause) {
      setError(actionError(cause, t("发送测试推送失败，请重试。", "Could not send the test push. Try again.")));
    } finally {
      inFlight.current = false; setBusy(undefined);
    }
  }
  const open = (next: "edit" | "clear") => { setError(""); setNotice(""); setDialog(next); };
  if (config === null) return null;
  if (!config) return <SettingsSection title={sectionTitle()}>
    {error ? <div className="flex items-center gap-2"><p role="alert" className="text-sm text-danger">{error}</p>
      <Button size="sm" variant="tertiary" onPress={refresh}>{t("重试", "Retry")}</Button></div>
      : <p role="status" className="text-sm text-muted">{t("正在读取推送配置…", "Loading push configuration…")}</p>}
  </SettingsSection>;

  const scopes = scopeLabels();
  const readyScope = config.sandboxReady && config.productionReady ? scopes.both : config.sandboxReady ? scopes.sandbox : scopes.production;
  const status = !config.configured ? t("未配置", "Unconfigured") : !config.enabled ? t("已关闭", "Off")
    : config.ready ? t(`${readyScope}可用`, `${readyScope} ready`) : t("尚未就绪", "Unavailable");

  return <SettingsSection title={sectionTitle()} status={<Chip size="sm" variant="soft" color={config.ready ? "success" : "default"}><Chip.Label>{status}</Chip.Label></Chip>}
    action={config.canManageApnsCredentials && <Button size="sm" variant="secondary" isDisabled={!!busy} onPress={() => open("edit")}>
      {t("配置推送", "Configure push")}
    </Button>}>
    {config.configured && <dl className="grid gap-2 text-sm sm:grid-cols-2">
      {[
        ["Bundle ID", config.bundleId], [t("锁屏通知预览", "Lock screen preview"), previewLabels()[config.contentPreview]],
        ["Key ID", config.keyId], ["Team ID", config.teamId], [t("密钥适用环境", "Key scope"), scopes[config.keyScope]],
        [t("公钥指纹", "Key fingerprint"), config.keyFingerprint], [t("代理", "Proxy"), config.proxyUrl],
        [t("凭据来源", "Credentials"), config.source === "env" ? t("主机环境变量", "Host environment") : t("主机凭据库", "Host vault")],
      ].map(([label, value]) => value && <div key={label} className="min-w-0"><dt className="text-xs text-muted">{label}</dt><dd className="break-words">{value}</dd></div>)}
    </dl>}
    {!config.canManageApnsCredentials && <p className="text-sm text-muted">{secureAccess()}</p>}
    {!config.vaultAvailable && <p role="alert" className="text-sm text-warning">{t("本地凭据库不可用，请在主机上解锁后刷新。", "The credential vault is unavailable. Unlock it on the host and refresh.")}</p>}
    {config.lastConfigError && <p role="alert" className="text-sm text-warning">{t(`APNs 配置错误（${config.lastConfigError}）`, `APNs configuration error (${config.lastConfigError})`)}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">{t("已注册的 iOS 设备", "Registered iOS devices")}</h3>
      <Button size="sm" variant="ghost" isDisabled={!!busy} onPress={refresh}>{t("刷新", "Refresh")}</Button>
    </div>
    {config.registeredDevices.length === 0 ? <p className="text-sm text-muted">{t("尚无设备注册推送。", "No devices have registered for push.")}</p>
      : <ul className="flex flex-col gap-3" aria-label={t("已注册的 iOS 设备", "Registered iOS devices")}>{config.registeredDevices.map((device) =>
        <li key={device.deviceId} className="flex flex-col gap-1">
          <span className="break-words text-sm font-medium">{device.deviceName}</span>
          <span className="break-words text-xs text-muted">{[
            device.online ? t("在线", "Online") : t("离线", "Offline"),
            device.online && (device.foreground ? t("前台", "Foreground") : t("后台", "Background")),
            scopes[device.environment], device.tokenPrefix,
            t(`实时活动 ${device.activeLiveActivityCount} 个`, device.activeLiveActivityCount === 1 ? "1 Live Activity" : `${device.activeLiveActivityCount} Live Activities`),
            device.hasPushToStartToken && t("支持远程启动", "Remote start available"),
          ].filter(Boolean).join(" · ")}</span>
        </li>)}</ul>}
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="secondary" isDisabled={!config.ready || !config.registeredDevices.length || !!busy} isPending={busy === "test"} onPress={() => void test()}>
        <KuloIcon name="bell" size={16} />{config.registeredDevices.length > 1 ? t("向所有设备发送测试推送", "Send test push to all devices") : t("发送测试推送", "Send test push")}
      </Button>
      {config.canManageApnsCredentials && (config.configured || config.source !== "none") &&
        <Button size="sm" variant="danger-soft" isDisabled={!!busy} onPress={() => open("clear")}>{t("清除配置", "Clear configuration")}</Button>}
    </div>
    {results && <div role="status" className="flex flex-col gap-1 text-sm">
      {!results.length && t("没有可接收测试推送的设备。", "No devices were available for the test push.")}
      {results.map((item) => <p key={item.deviceId}>{item.deviceName} · {item.ok ? t("APNs 已接受", "Accepted by APNs")
        : [t("发送失败", "Send failed"), item.reason ?? item.status].filter(Boolean).join(" · ")}</p>)}
    </div>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {error && dialog !== "clear" && <p role="alert" className="text-sm text-danger">{error}</p>}
    {config.canManageApnsCredentials && dialog === "edit" && <ApnsConfigEditor config={config} onClose={() => setDialog(undefined)}
      onSaved={(next) => saved(next, t("推送配置已保存。", "Push configuration saved."))} />}
    {config.canManageApnsCredentials && <ConfirmDialog open={dialog === "clear"} title={t("清除推送配置？", "Clear push configuration?")}
      description={<><p>{config.source === "env" ? t("主机将关闭 iOS 推送，包括通过环境变量配置的推送。", "The host will turn off iOS push, including push configured through its environment.")
        : t("主机将关闭 iOS 推送并删除已保存的签名私钥和代理凭据。", "The host will turn off iOS push and remove its saved signing key and proxy credentials.")}</p>
        {error && <p role="alert" className="text-danger">{error}</p>}</>}
      confirmLabel={t("清除配置", "Clear configuration")} isPending={busy === "clear"}
      onCancel={() => { setDialog(undefined); setError(""); }} onConfirm={() => void clear()} />}
  </SettingsSection>;
}
