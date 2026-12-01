import { useEffect, useId, useRef, useState } from "react";
import { Alert, Button, Disclosure, Input, Label, Modal, Switch, TextField, toast } from "@heroui/react";
import {
  DEFAULT_PUBLIC_ACCESS_PORT,
  validateNodePublicAccessConfig,
  type DeviceInterconnectionView,
  type DiscoverableRelayCandidate,
  type InterconnectedDevice,
  type PublicAccessRuntimeStatus,
} from "@kulo/protocol";
import { translate as t, useI18n } from "../../kulo-i18n";
import { deviceApi } from "./device-api";

export function publicAccessBadge(
  status: PublicAccessRuntimeStatus | undefined,
  isPrimary: boolean,
): { label: string; color: "success" | "warning" | "default" | "danger" } | undefined {
  switch (status?.state) {
    case "ready":
      return { label: isPrimary ? t("公网直连", "Public direct") : t("公网中继", "Public relay"), color: "success" };
    case "unverified_local":
      return { label: t("公网待实测", "Awaiting external verification"), color: "warning" };
    case "starting":
    case "verifying":
      return { label: t("公网检查中", "Checking public access"), color: "default" };
    case "unreachable":
      return { label: t("公网不可达", "Public access unreachable"), color: "danger" };
  }
}

type Action = "save" | "verify";

function parsePort(value: string): number {
  const digits = value.trim();
  return /^\d+$/.test(digits) ? Number(digits) : Number.NaN;
}

const validationMessages: Record<string, string> = {
  "公网监听端口无效。": "Enter a valid listening port.",
  "公网映射端口无效。": "Enter a valid external port.",
  "请输入公网 IP 地址或完整域名。": "Enter a public IP address or a fully qualified domain name.",
};

export function PublicAccessModal({ device, view, candidate, onClose, onSaved }: {
  device: InterconnectedDevice;
  view: DeviceInterconnectionView;
  candidate?: DiscoverableRelayCandidate;
  onClose(): void;
  onSaved(updated: DeviceInterconnectionView): void;
}) {
  useI18n();
  const formId = useId();
  const isPrimary = device.kind === "local" || device.clusterRole === "primary";
  const showRelayOption = isPrimary && (
    view.devices.some((item) => item.clusterRole === "standby") ||
    (view.primaryNodeId === device.id && device.id !== "local")
  );
  const saved = device.publicAccess;
  const savedEnabled = !!saved?.enabled && (isPrimary || saved.allowRelay !== false);
  // A demoted host can keep direct access for its next promotion while its relay is off.
  const directOnly = !isPrimary && saved?.enabled === true && saved.allowRelay === false;
  const detected = candidate ?? view.discoverableRelays?.find((item) => item.deviceId === device.id);
  const defaultPort = detected?.defaultPort ?? DEFAULT_PUBLIC_ACCESS_PORT;
  const [enabled, setEnabled] = useState(!!candidate || savedEnabled);
  const [host, setHost] = useState(saved?.customHost ?? "");
  const [port, setPort] = useState(String(saved?.port ?? defaultPort));
  const [externalPort, setExternalPort] = useState(saved?.externalPort?.toString() ?? "");
  const [allowRelay, setAllowRelay] = useState(saved?.allowRelay === true);
  const [status, setStatus] = useState(device.publicAccessStatus);
  const [error, setError] = useState<{ message: string; retry?: Action }>();
  const [pending, setPending] = useState<Action>();
  const active = useRef<Action | undefined>(undefined);
  useEffect(() => () => { active.current = undefined; }, []);
  useEffect(() => { setStatus(device.publicAccessStatus); }, [device.publicAccessStatus]);

  const title = isPrimary ? t("公网直连设置", "Public direct access settings") : t("公网中继设置", "Public relay settings");
  // Enabled SSH relays leave the discovery list. Their automatic address remains in the runtime origin.
  const autoOrigin = !saved?.customHost && status?.effectiveOrigin;
  const autoHost = status?.detectedPublicIps?.[0] ?? detected?.detectedPublicIps[0] ?? detected?.sshHost ??
    (autoOrigin && URL.canParse(autoOrigin) ? new URL(autoOrigin).hostname : undefined);
  const badge = publicAccessBadge(status, isPrimary);
  const busy = !!pending;
  const showStatus = savedEnabled && enabled;
  const runtimeError = showStatus && status?.state === "unreachable" ? status.error : undefined;
  const alertMessage = error?.message ?? runtimeError;
  const retry = error?.retry;
  const config = validateNodePublicAccessConfig({
    enabled: enabled || directOnly,
    port: parsePort(port),
    ...(host.trim() && { customHost: host.trim() }),
    ...(externalPort.trim() && { externalPort: parsePort(externalPort) }),
    allowRelay: isPrimary ? allowRelay : enabled,
  });
  const sameEndpoint = config.ok && saved && config.config.port === saved.port &&
    config.config.customHost === saved.customHost && config.config.externalPort === saved.externalPort;

  async function run(action: Action) {
    if (active.current || !view.canManagePublicAccess) return;
    if (action === "save" && !config.ok) {
      setError({ message: t(config.error, validationMessages[config.error] ?? "Invalid public access settings.") });
      return;
    }
    active.current = action;
    setPending(action);
    setError(undefined);
    let updated: DeviceInterconnectionView | undefined;
    try {
      if (action === "verify") {
        const result = await deviceApi.verifyPublicAccess(device.id);
        if (active.current === action) setStatus(result);
      } else if (config.ok) {
        updated = await deviceApi.setPublicAccess(device.id, config.config);
      }
    } catch (cause) {
      if (active.current === action) {
        const fallback = action === "save"
          ? t("保存公网设置失败。", "Could not save public access settings.")
          : t("检测公网连接失败。", "Could not check public access.");
        setError({ message: cause instanceof Error ? cause.message : fallback, retry: action });
      }
    } finally {
      if (active.current === action) {
        active.current = undefined;
        setPending(undefined);
        if (updated) {
          toast.success(t("公网设置已保存", "Public access settings saved"));
          onSaved(updated);
          onClose();
        }
      }
    }
  }

  if (!view.canManagePublicAccess) return null;
  return (
    <Modal.Backdrop isOpen isDismissable={!busy} isKeyboardDismissDisabled={busy}
      onOpenChange={(open) => { if (!open && !active.current) onClose(); }}>
      <Modal.Container placement="center" size="md" scroll="inside">
        {/* The pairing panel can nest this dialog inside Add Device, which owns a separate dialog ID. */}
        <Modal.Dialog slot={null} aria-label={title}>
          <Modal.Header>
            <Modal.Heading>{title}</Modal.Heading>
            <Modal.CloseTrigger aria-label={t("关闭", "Close")} isDisabled={busy} />
          </Modal.Header>
          <Modal.Body>
            <form id={formId} className="kulo-form-stack" noValidate autoComplete="off"
              onSubmit={(event) => { event.preventDefault(); void run("save"); }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
              }}
              onChange={() => setError(undefined)}
            >
              <Switch isSelected={enabled} onChange={setEnabled} isDisabled={busy}>
                <Switch.Content className="kulo-form-toggle">
                  <Label>{isPrimary ? t("启用公网直连", "Enable public direct access") : t("启用公网中继", "Enable public relay")}</Label>
                  <Switch.Control><Switch.Thumb /></Switch.Control>
                </Switch.Content>
              </Switch>
              <TextField className="kulo-form-field" variant="secondary" value={host} onChange={setHost} isDisabled={busy}>
                <Label>{t("公网地址或域名", "Public address or domain")}</Label>
                <Input placeholder={autoHost ?? t("自动检测", "Detect automatically")} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
              </TextField>
              <div className="kulo-form-grid kulo-form-grid--pair">
                <TextField className="kulo-form-field" variant="secondary" value={port} onChange={setPort} isDisabled={busy}>
                  <Label>{t("监听端口", "Listening port")}</Label>
                  <Input inputMode="numeric" />
                </TextField>
                <TextField className="kulo-form-field" variant="secondary" value={externalPort} onChange={setExternalPort} isDisabled={busy}>
                  <Label>{t("外部端口", "External port")}</Label>
                  <Input inputMode="numeric" placeholder={port.trim() || String(defaultPort)} />
                </TextField>
              </div>
              {showRelayOption && (
                <Disclosure>
                  <Disclosure.Heading><Disclosure.Trigger>{t("高级设置", "Advanced settings")}<Disclosure.Indicator /></Disclosure.Trigger></Disclosure.Heading>
                  <Disclosure.Content><Disclosure.Body>
                    <Switch isSelected={allowRelay} onChange={setAllowRelay} isDisabled={busy}>
                      <Switch.Content className="kulo-form-toggle">
                        <Label>{t("降级后允许中继", "Allow relay after demotion")}</Label>
                        <Switch.Control><Switch.Thumb /></Switch.Control>
                      </Switch.Content>
                    </Switch>
                  </Disclosure.Body></Disclosure.Content>
                </Disclosure>
              )}
              {showStatus && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span role="status">{badge?.label ?? (status?.state === "disabled"
                    ? t("公网已停用", "Public access disabled") : t("尚未检测", "Not checked yet"))}</span>
                  <Button type="button" size="sm" variant="secondary" isPending={pending === "verify"} isDisabled={busy || !sameEndpoint}
                    onPress={() => void run("verify")}>
                    {pending === "verify" ? t("检测中…", "Checking…") : t("重新检测", "Re-check")}
                  </Button>
                </div>
              )}
              {alertMessage && (
                <Alert status="danger" role="alert">
                  <Alert.Indicator /><Alert.Content><Alert.Title>{alertMessage}</Alert.Title></Alert.Content>
                  {retry && <Button type="button" size="sm" variant="tertiary" isDisabled={busy}
                    onPress={() => void run(retry)}>{t("重试", "Retry")}</Button>}
                </Alert>
              )}
            </form>
          </Modal.Body>
          <Modal.Footer>
            <Button variant="tertiary" isDisabled={busy} onPress={onClose}>{t("取消", "Cancel")}</Button>
            <Button type="submit" form={formId} variant="primary" isPending={pending === "save"} isDisabled={busy}>
              {pending === "save" ? t("保存中…", "Saving…") : t("保存", "Save")}
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
