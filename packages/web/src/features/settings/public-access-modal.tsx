import { useEffect, useId, useState } from "react";
import { Disclosure, Modal, toast } from "@heroui/react";
import { DEFAULT_PUBLIC_ACCESS_PORT, validateNodePublicAccessConfig } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { StatusAlert, SwitchRow, FormField } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";
import { deviceApi, errText, guardImeEnter, isPrimaryDevice } from "./device-api";
import { actionBtn, modalFooter, onSubmitForm } from "./settings-shared-utils";
import { useKeyedAction } from "../../lib/async-hooks";

type Action = "save" | "verify";
const parsePort = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : Number.NaN);
const VALID_EN: Record<string, string> = {
  "公网监听端口无效。": "Enter a valid listening port.",
  "公网映射端口无效。": "Enter a valid external port.",
  "请输入公网 IP 地址或完整域名。": "Enter a public IP address or a fully qualified domain name.",
};
const BADGES: Record<string, readonly [string, string, "warning" | "default" | "danger"]> = {
  unverified_local: ["公网待实测", "Awaiting external verification", "warning"],
  starting: ["公网检查中", "Checking public access", "default"],
  unreachable: ["公网不可达", "Public access unreachable", "danger"],
};
export function publicAccessBadge(st: P.PublicAccessRuntimeStatus | undefined, primary: boolean) {
  if (st?.state === "ready") return { label: primary ? t("公网直连", "Public direct") : t("公网中继", "Public relay"), color: "success" as const };
  const b = st && BADGES[st.state === "verifying" ? "starting" : st.state];
  return b ? { label: t(b[0], b[1]), color: b[2] } : undefined;
}
export function PublicAccessModal({ device, view, candidate, onClose, onSaved }: {
  device: P.InterconnectedDevice; view: P.DeviceInterconnectionView; candidate?: P.DiscoverableRelayCandidate;
  onClose(): void; onSaved(updated: P.DeviceInterconnectionView): void;
}) {
  useI18n();
  const formId = useId();
  const primary = isPrimaryDevice(device);
  const saved = device.publicAccess;
  const savedOn = Boolean(saved?.enabled) && (primary || saved?.allowRelay !== false);
  const directOnly = !primary && saved?.enabled === true && saved.allowRelay === false;
  const det = candidate ?? view.discoverableRelays?.find((i) => i.deviceId === device.id);
  const defPort = det?.defaultPort ?? DEFAULT_PUBLIC_ACCESS_PORT;
  const [f, setF] = useState({
    enabled: Boolean(candidate) || savedOn, host: saved?.customHost ?? "",
    port: String(saved?.port ?? defPort), ext: saved?.externalPort?.toString() ?? "", allowRelay: saved?.allowRelay === true,
  });
  const [status, setStatus] = useState(device.publicAccessStatus);
  const [retry, setRetry] = useState<Action>();
  const act = useKeyedAction();
  const busy = Boolean(act.busy);
  const { enabled, host, port, ext, allowRelay } = f;
  const set = <K extends keyof typeof f>(k: K) => (v: (typeof f)[K]) => setF((c) => ({ ...c, [k]: v }));
  useEffect(() => { setStatus(device.publicAccessStatus); }, [device.publicAccessStatus]);

  const title = primary ? t("公网直连设置", "Public direct access settings") : t("公网中继设置", "Public relay settings");
  const showRelay = primary && (view.devices.some((i) => i.clusterRole === "standby") || (view.primaryNodeId === device.id && device.id !== "local"));
  const origin = !saved?.customHost && status?.effectiveOrigin;
  const autoHost = status?.detectedPublicIps?.[0] ?? det?.detectedPublicIps[0] ?? det?.sshHost
    ?? (origin && URL.canParse(origin) ? new URL(origin).hostname : undefined);
  const cfg = validateNodePublicAccessConfig({
    enabled: enabled || directOnly, port: parsePort(port),
    ...(host.trim() && { customHost: host.trim() }),
    ...(ext.trim() && { externalPort: parsePort(ext) }),
    allowRelay: primary ? allowRelay : enabled,
  });
  const sameEp = cfg.ok && saved && cfg.config.port === saved.port
    && cfg.config.customHost === saved.customHost && cfg.config.externalPort === saved.externalPort;
  const showSt = savedOn && enabled;
  const alertMsg = act.error ?? (showSt && status?.state === "unreachable" ? status.error : undefined);

  const run = (action: Action) => {
    if (!view.canManagePublicAccess) return;
    setRetry(undefined);
    if (action === "save" && !cfg.ok) return act.setError(t(cfg.error, VALID_EN[cfg.error] ?? "Invalid public access settings."));
    const fb = action === "save" ? t("保存公网设置失败。", "Could not save public access settings.") : t("检测公网连接失败。", "Could not check public access.");
    void act.run(action, async () => {
      if (action === "verify") {
        const res = await deviceApi.verifyPublicAccess(device.id);
        if (act.mounted.current) setStatus(res);
      } else if (cfg.ok) {
        const updated = await deviceApi.setPublicAccess(device.id, cfg.config);
        if (!act.mounted.current) return;
        toast.success(t("公网设置已保存", "Public access settings saved"));
        onSaved(updated);
        onClose();
      }
    }, {
      onError: (_m, c) => {
        act.setError(errText(c, fb));
        setRetry(action);
      },
    });
  };
  if (!view.canManagePublicAccess) return null;
  const ff = (k: "host" | "port" | "ext", label: string, ph?: string, num?: boolean) => (
    <FormField
      label={label} value={f[k]} onChange={set(k)} isDisabled={busy}
      placeholder={ph} inputMode={num ? "numeric" : undefined} spellCheck={num ? undefined : false}
    />
  );
  const sw = (k: "enabled" | "allowRelay", label: string) => (
    <SwitchRow layout="form" label={label} isSelected={f[k]} onChange={set(k)} isDisabled={busy} />
  );
  const stLabel = publicAccessBadge(status, primary)?.label
    ?? (status?.state === "disabled" ? t("公网已停用", "Public access disabled") : t("尚未检测", "Not checked yet"));
  const verifyLabel = act.busy === "verify" ? t("检测中…", "Checking…") : t("重新检测", "Re-check");
  const saveLabel = act.busy === "save" ? t("保存中…", "Saving…") : t("保存", "Save");
  return (
    <Modal.Backdrop
      isOpen isDismissable={!busy} isKeyboardDismissDisabled={busy}
      onOpenChange={(o) => { if (!o && !act.lockRef.current) onClose(); }}
    >
      <Modal.Container placement="center" size="md" scroll="inside">
        <Modal.Dialog slot={null} aria-label={title}>
          <Modal.Header>
            <Modal.Heading>{title}</Modal.Heading>
            <Modal.CloseTrigger aria-label={t("关闭", "Close")} isDisabled={busy} />
          </Modal.Header>
          <Modal.Body>
            <form
              id={formId} className="kulo-form-stack" noValidate autoComplete="off"
              onSubmit={onSubmitForm(() => run("save"))} onKeyDown={guardImeEnter} onChange={() => act.setError(undefined)}
            >
              {sw("enabled", primary ? t("启用公网直连", "Enable public direct access") : t("启用公网中继", "Enable public relay"))}
              {ff("host", t("公网地址或域名", "Public address or domain"), autoHost ?? t("自动检测", "Detect automatically"))}
              <div className="kulo-form-grid kulo-form-grid--pair">
                {ff("port", t("监听端口", "Listening port"), undefined, true)}
                {ff("ext", t("外部端口", "External port"), port.trim() || String(defPort), true)}
              </div>
              {showRelay && (
                <Disclosure>
                  <Disclosure.Heading><Disclosure.Trigger>{t("高级设置", "Advanced settings")}<Disclosure.Indicator /></Disclosure.Trigger></Disclosure.Heading>
                  <Disclosure.Content><Disclosure.Body>{sw("allowRelay", t("降级后允许中继", "Allow relay after demotion"))}</Disclosure.Body></Disclosure.Content>
                </Disclosure>
              )}
              {showSt && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span role="status">{stLabel}</span>
                  {actionBtn(verifyLabel, () => run("verify"), { variant: "secondary", isPending: act.busy === "verify", isDisabled: busy || !sameEp })}
                </div>
              )}
              {alertMsg && (
                <StatusAlert
                  status="danger" title={alertMsg}
                  action={retry && actionBtn(t("重试", "Retry"), () => run(retry), { isDisabled: busy })}
                />
              )}
            </form>
          </Modal.Body>
          <Modal.Footer>{modalFooter({ formId, busy, pending: act.busy === "save", onCancel: onClose, confirmLabel: saveLabel })}</Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
