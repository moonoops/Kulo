import { useEffect, useId, useState } from "react";
import { Modal, toast } from "@heroui/react";
import { DEFAULT_PUBLIC_ACCESS_PORT, validateNodePublicAccessConfig } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { FoldSection, FormField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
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
export function formatPublicAccessError(raw?: string): string | undefined {
  const msg = raw?.trim();
  if (!msg) return undefined;
  if (/\b(?:EHOSTUNREACH|ENETUNREACH|EAFNOSUPPORT|EADDRNOTAVAIL)\b/i.test(msg)) {
    return t(
      "外部节点暂无法直连该公网地址（可能受路由器防火墙或 IPv6 入站策略限制）。",
      "External peers could not reach this public address (router firewall or IPv6 inbound policy may block it).",
    );
  }
  return msg;
}
export function publicAccessBadge(
  st: P.PublicAccessRuntimeStatus | undefined,
  primary: boolean,
  cfg?: Pick<P.NodePublicAccessConfig, "allowRelay" | "allowVoiceEdge">,
) {
  if (primary && st?.autoIpv6) {
    if (st.state === "ready") return { label: t("IPv6 公网直连", "IPv6 public direct"), color: "success" as const };
    if (st.state === "unverified_local") return { label: t("IPv6 待实测", "IPv6 unverified"), color: "default" as const };
    if (st.state === "unreachable") return { label: t("IPv6 暂不可达", "IPv6 unreachable"), color: "warning" as const };
  }
  if (st?.state === "ready") {
    if (primary) return { label: t("公网直连", "Public direct"), color: "success" as const };
    const hasRelay = cfg ? cfg.allowRelay !== false : true;
    const hasVoiceEdge = cfg?.allowVoiceEdge === true;
    const label = hasRelay && hasVoiceEdge
      ? t("公网 + 音视频中继", "Public + Voice relay")
      : hasVoiceEdge
        ? t("音视频中继", "Voice edge relay")
        : t("公网中继", "Public relay");
    return { label, color: "success" as const };
  }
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
  const autoIpv6 = primary && !saved && device.publicAccessStatus?.autoIpv6 === true;
  const savedRelayOn = !primary && Boolean(saved?.enabled) && saved?.allowRelay !== false;
  const savedVoiceEdgeOn = !primary && Boolean(saved?.enabled) && saved?.allowVoiceEdge === true;
  const savedOn = primary ? Boolean(saved?.enabled || autoIpv6) : (savedRelayOn || savedVoiceEdgeOn);
  const directOnly = !primary && saved?.enabled === true && saved.allowRelay === false && !saved.allowVoiceEdge;
  const det = candidate ?? view.discoverableRelays?.find((i) => i.deviceId === device.id);
  const defPort = det?.defaultPort ?? DEFAULT_PUBLIC_ACCESS_PORT;
  const [f, setF] = useState({
    enabled: Boolean(candidate) || Boolean(saved?.enabled) || autoIpv6,
    host: saved?.customHost ?? "",
    port: String(saved?.port ?? defPort),
    ext: saved?.externalPort?.toString() ?? "",
    allowRelay: primary ? saved?.allowRelay === true : (Boolean(candidate) || savedRelayOn),
    allowVoiceEdge: savedVoiceEdgeOn,
  });
  const [status, setStatus] = useState(device.publicAccessStatus);
  const [retry, setRetry] = useState<Action>();
  const act = useKeyedAction();
  const busy = Boolean(act.busy);
  const { enabled, host, port, ext, allowRelay, allowVoiceEdge } = f;
  const set = <K extends keyof typeof f>(k: K) => (v: (typeof f)[K]) => setF((c) => ({ ...c, [k]: v }));
  useEffect(() => { setStatus(device.publicAccessStatus); }, [device.publicAccessStatus]);

  const title = primary ? t("公网直连设置", "Public direct access settings") : t("公网中继设置", "Public relay settings");
  const showRelay = primary && (view.devices.some((i) => i.clusterRole === "standby") || (view.primaryNodeId === device.id && device.id !== "local"));
  const showRemoteRelay = !primary && (device.publicRelayCapable !== false || savedRelayOn || Boolean(candidate));
  const showRemoteVoiceEdge = !primary && (device.voiceEdgeCapable !== false || savedVoiceEdgeOn);
  const origin = !saved?.customHost && status?.effectiveOrigin;
  const autoHost = status?.detectedPublicIps?.[0] ?? det?.detectedPublicIps[0] ?? det?.sshHost
    ?? (origin && URL.canParse(origin) ? new URL(origin).hostname : undefined);
  const allowVoiceEdgeField = primary
    ? (saved?.allowVoiceEdge !== undefined ? { allowVoiceEdge: saved.allowVoiceEdge } : {})
    : (allowVoiceEdge ? { allowVoiceEdge: true } : saved?.allowVoiceEdge ? { allowVoiceEdge: false } : {});
  const cfg = validateNodePublicAccessConfig({
    enabled: primary ? enabled : (allowRelay || allowVoiceEdge || directOnly),
    port: parsePort(port),
    ...(host.trim() && { customHost: host.trim() }),
    ...(ext.trim() && { externalPort: parsePort(ext) }),
    allowRelay,
    ...allowVoiceEdgeField,
  });
  const sameEp = Boolean(cfg.ok && (
    saved
      ? cfg.config.port === saved.port && cfg.config.customHost === saved.customHost && cfg.config.externalPort === saved.externalPort
      : autoIpv6 && cfg.config.port === defPort && !cfg.config.customHost && !cfg.config.externalPort
  ));
  const currentOn = primary ? enabled : (allowRelay || allowVoiceEdge);
  const showSt = savedOn && currentOn;
  const statusErr = showSt && status?.state === "unreachable" ? formatPublicAccessError(status.error) : undefined;
  const alertMsg = act.error ?? statusErr;
  const alertTone: "danger" | "warning" = !act.error && autoIpv6 ? "warning" : "danger";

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
  const sw = (k: "enabled" | "allowRelay" | "allowVoiceEdge", label: string) => (
    <SwitchRow layout="form" label={label} isSelected={f[k]} onChange={set(k)} isDisabled={busy} />
  );
  const stLabel = publicAccessBadge(status, primary, saved)?.label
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
              {primary ? (
                sw("enabled", t("启用公网直连", "Enable public direct access"))
              ) : (
                <>
                  {showRemoteRelay && sw("allowRelay", t("启用公网中继", "Enable public relay"))}
                  {showRemoteVoiceEdge && sw("allowVoiceEdge", t("启用音视频中继", "Enable voice edge relay"))}
                </>
              )}
              {showSt && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span role="status">{stLabel}</span>
                  {actionBtn(verifyLabel, () => run("verify"), { variant: "secondary", isPending: act.busy === "verify", isDisabled: busy || !sameEp })}
                </div>
              )}
              <FoldSection
                title={t("高级设置", "Advanced settings")}
                defaultExpanded={Boolean(saved?.customHost || saved?.externalPort || (saved?.port !== undefined && saved.port !== defPort) || (!autoIpv6 && status?.state === "unreachable"))}
              >
                {ff("host", t("公网地址或域名", "Public address or domain"), autoHost ?? t("自动检测", "Detect automatically"))}
                <div className="kulo-form-grid kulo-form-grid--pair">
                  {ff("port", t("监听端口", "Listening port"), undefined, true)}
                  {ff("ext", t("外部端口", "External port"), port.trim() || String(defPort), true)}
                </div>
                {showRelay && sw("allowRelay", t("降级后允许中继", "Allow relay after demotion"))}
              </FoldSection>
              {alertMsg && (
                <StatusAlert
                  status={alertTone} title={alertMsg}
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
