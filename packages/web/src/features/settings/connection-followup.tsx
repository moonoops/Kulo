import { useEffect, useRef, useState, type RefObject } from "react";
import { Button, Card, Disclosure } from "@heroui/react";
import * as P from "@kulo/protocol";
import { ConnectionAccessFields, deviceLabel, initialAccess } from "./connection-access";
import { AppModal, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useKeyedAction } from "../../lib/async-hooks";
import { openNativeAppPermissionSettings } from "../system-permissions/system-permissions";
import {
  buildCheckedSaveRequest, clearConnectionDraftSecrets, connectionKindLabel, createConnectionDraft,
  CredentialFormFields, nativePermissionPromptMessage, safeConnectionInputError, switchDraftKind, useDraftFields,
} from "./connection-setup-inputs";
import { guardImeEnter } from "./device-api";
import type { SshCredentialPrefill } from "./settings-assistant-actions";
import { kvRow, loadingRow, modalFooter, Note, onSubmitForm } from "./settings-shared-utils";
import { SshDeviceHostPicker, useSshDeviceHosts } from "./ssh-device-picker";

export type ConnectionFollowupState =
  | { phase: "checking" }
  | { phase: "trust"; fingerprint: string; hostMismatch?: boolean; previousFingerprint?: string }
  | { phase: "ready" }
  | { phase: "error"; error: string; errorCode?: P.ConnectionTestErrorCode; hostMismatch?: boolean; previousFingerprint?: string };
export interface ConnectionFollowupCheckOptions { fingerprint?: string; rescan?: boolean }
export type CredentialModalKind = "ssh" | "account" | "api-key" | "custom";

const MODAL_KINDS: readonly CredentialModalKind[] = ["ssh", "account", "api-key", "custom"];
const KNOWN_CODES = new Set<P.ConnectionTestErrorCode>([
  "connection_local_network_blocked", "connection_host_scan_failed", "connection_host_mismatch",
  "connection_auth_failed", "connection_key_invalid", "connection_program_unavailable",
  "connection_cancelled", "connection_execution_failed",
  "connection_device_offline", "connection_device_unsupported", "connection_ssh_proxy_trust_manual",
]);

function sshError(code?: P.ConnectionTestErrorCode, isDeviceSsh = false) {
  switch (code) {
    case "connection_local_network_blocked": return t("请允许 Kulo 访问本地网络。", "Allow Kulo to access your local network.");
    case "connection_host_scan_failed": return t("无法读取服务器指纹，请检查地址和端口。", "Check the server address and port, then scan again.");
    case "connection_host_mismatch": return t("服务器指纹已变化，请重新核对。", "The server fingerprint changed. Verify it again.");
    case "connection_auth_failed": return isDeviceSsh
      ? t("通过该设备 ~/.ssh 免密登录失败，请检查其密钥或 SSH Agent。", "Could not sign in with that device's ~/.ssh keys or SSH Agent.")
      : t("请检查 SSH 账号和凭据。", "Check the SSH account and credentials.");
    case "connection_key_invalid": return t("请检查 SSH 私钥和口令。", "Check the SSH key and passphrase.");
    case "connection_program_unavailable": return t("请在主机上安装 SSH 客户端。", "Install an SSH client on the host.");
    case "connection_device_offline": return t("所在设备当前离线，请联网后重试。", "The device is offline. Reconnect and try again.");
    case "connection_device_unsupported": return t("所在设备暂不支持读取 ~/.ssh 配置，请更新该设备上的 Kulo。", "Update Kulo on this device to use its ~/.ssh config.");
    case "connection_ssh_proxy_trust_manual": return t("此主机配置了 ProxyJump，请先在对应设备终端运行 ssh 确认服务器指纹。", "This host uses ProxyJump. Run ssh in that device's terminal first to trust its fingerprint.");
    case "connection_cancelled": return t("连接已取消。", "Connection cancelled.");
    default: return t("无法连接，请检查服务器和网络。", "Check the server and network, then reconnect.");
  }
}

export function connectionFollowupResult(res: P.ConnectionTestResult): ConnectionFollowupState {
  const mismatch = res.hostMismatch ? { hostMismatch: true, previousFingerprint: res.previousFingerprint } : {};
  if (res.requiresTrust) {
    return res.fingerprint
      ? { phase: "trust", fingerprint: res.fingerprint, ...mismatch }
      : { phase: "error", error: t("缺少服务器指纹，请重新连接。", "Server fingerprint missing. Reconnect.") };
  }
  if (res.connection.status === "verified") return { phase: "ready" };
  return {
    phase: "error",
    error: sshError(res.errorCode, P.isDeviceConfigSsh(res.connection)),
    ...(res.errorCode ? { errorCode: res.errorCode } : {}), ...mismatch,
  };
}

async function testFollowup(id: string, options?: string | ConnectionFollowupCheckOptions) {
  const opts = typeof options === "string" ? { fingerprint: options } : (options ?? {});
  if (opts.fingerprint) await kuloRest.trustConnection(id, opts.fingerprint);
  return kuloRest.testConnection(id, opts.rescan ? { rescan: true } : undefined);
}

export async function checkConnectionFollowup(id: string, options?: string | ConnectionFollowupCheckOptions): Promise<ConnectionFollowupState> {
  return connectionFollowupResult(await testFollowup(id, options));
}

export function ConnectionFollowupBody(p: { state: ConnectionFollowupState; permissionNotice?: string | null; statusRef: RefObject<HTMLDivElement | null> }) {
  useI18n();
  const { state: s } = p;
  return (
    <div ref={p.statusRef} tabIndex={-1} className="min-w-0 space-y-3 rounded-lg text-xs outline-offset-4">
      {s.phase === "checking" && loadingRow(t("正在连接…", "Connecting…"))}
      {s.phase === "trust" && (
        <div className="space-y-2">
          {s.hostMismatch
            ? <StatusAlert status="danger" title={t("服务器指纹已变更", "Server fingerprint changed")}>{t("核对新指纹无误后再信任。", "Verify the new fingerprint before trusting.")}</StatusAlert>
            : <p className="text-sm text-foreground">{t("核对服务器指纹", "Verify server fingerprint")}</p>}
          {s.hostMismatch && s.previousFingerprint && (
            <div className="space-y-1">
              <p className="text-xs text-muted">{t("原指纹", "Previous fingerprint")}</p>
              <div className="break-all rounded-2xl bg-surface-secondary p-3 font-mono text-xs text-muted">{s.previousFingerprint}</div>
            </div>
          )}
          <div className="space-y-1">
            {s.hostMismatch && <p className="text-xs text-foreground">{t("新指纹", "New fingerprint")}</p>}
            <div className="break-all rounded-2xl bg-surface-secondary p-3 font-mono text-xs text-foreground">{s.fingerprint}</div>
          </div>
        </div>
      )}
      {s.phase === "error" && (
        <div className="space-y-2">
          {s.hostMismatch
            ? <StatusAlert status="danger" title={t("服务器指纹校验未通过", "Host key verification failed")}><span className="break-words">{s.error}</span></StatusAlert>
            : <Note tone="danger" alert>{s.error}</Note>}
          {p.permissionNotice && <Note>{p.permissionNotice}</Note>}
        </div>
      )}
      {s.phase === "ready" && <p className="text-sm text-foreground" role="status">{t("连接已就绪", "Connection ready")}</p>}
    </div>
  );
}

export function ConnectionFollowupActions(p: {
  state: ConnectionFollowupState; connected: boolean; available: boolean; localHost?: boolean;
  openingSettings: boolean; onClose: () => void; onCheck: (o?: ConnectionFollowupCheckOptions) => void; onOpenLocalNetwork: () => void;
  onEdit?: () => void;
}) {
  useI18n();
  const { state: s } = p;
  const canAct = p.connected && p.available;
  return (
    <>
      <Button size="sm" variant="tertiary" isDisabled={s.phase === "checking" || p.openingSettings} onPress={p.onClose}>{s.phase === "ready" ? t("完成", "Done") : t("关闭", "Close")}</Button>
      {s.phase === "trust" && (
        <Button size="sm" variant={s.hostMismatch ? "danger" : "secondary"} isDisabled={!canAct} onPress={() => p.onCheck({ fingerprint: s.fingerprint })}>
          {s.hostMismatch ? t("信任新指纹并连接", "Trust new fingerprint and connect") : t("信任并连接", "Trust and connect")}
        </Button>
      )}
      {s.phase === "error" && s.errorCode === "connection_local_network_blocked" && p.localHost && (
        <Button size="sm" variant="secondary" isPending={p.openingSettings} isDisabled={!p.connected} onPress={p.onOpenLocalNetwork}>{t("打开系统设置", "Open System Settings")}</Button>
      )}
      {s.phase === "error" && p.onEdit && (
        <Button size="sm" variant="secondary" isDisabled={!canAct || p.openingSettings} onPress={p.onEdit}>{t("修改凭据", "Edit credentials")}</Button>
      )}
      {s.phase === "error" && (
        <Button size="sm" variant="secondary" isDisabled={!canAct || p.openingSettings} onPress={() => p.onCheck(s.hostMismatch ? { rescan: true } : undefined)}>
          {s.hostMismatch ? t("重新扫描指纹", "Rescan fingerprint") : t("重试连接", "Retry connection")}
        </Button>
      )}
    </>
  );
}

interface HubSshOnboarding {
  hubName: string;
  onVerified: (connection: P.ConnectionRecordView) => boolean;
  onEdit: (connection: P.ConnectionRecordView) => void;
}

interface FollowupProps {
  connection: P.ConnectionRecordView; connected: boolean; available: boolean;
  localHost?: boolean; localEnvId?: string; onChanged: () => void; onClose: () => void;
  hubSsh?: HubSshOnboarding;
}

function FollowupView(p: FollowupProps & { mode: "card" | "modal"; open?: boolean }) {
  useI18n();
  const isDeviceSsh = P.isDeviceConfigSsh(p.connection);
  const canUseLocalNet = Boolean(p.localHost && (!isDeviceSsh || p.connection.deviceId === p.localEnvId));
  const vaultReady = p.available || isDeviceSsh;
  const [state, setState] = useState<ConnectionFollowupState>({ phase: "checking" });
  const [notice, setNotice] = useState<string | null>(null);
  const net = useKeyedAction();
  const gen = useRef(0);
  const statusRef = useRef<HTMLDivElement>(null);
  const tested = useRef(p.connection);
  const changedRef = useRef(p.onChanged);
  changedRef.current = p.onChanged;
  const hubSsh = useRef(p.hubSsh);
  hubSsh.current = p.hubSsh;

  const check = async (opts?: string | ConnectionFollowupCheckOptions) => {
    const id = ++gen.current;
    setNotice(null);
    if (!p.connected || !vaultReady) {
      const error = !p.connected ? t("与中枢连接已断开。", "Disconnected from the hub.")
        : p.hubSsh ? t("Hub 凭据库不可用", "Hub vault unavailable")
          : t("本地凭据库暂不可用。", "The local credential vault is unavailable.");
      setState({ phase: "error", error });
      return;
    }
    setState({ phase: "checking" });
    try {
      const result = await testFollowup(p.connection.id, opts);
      if (gen.current !== id) return;
      if (hubSsh.current && (result.connection.id !== p.connection.id || result.connection.kind !== "ssh" || P.isDeviceConfigSsh(result.connection))) {
        setState({ phase: "error", error: t("连接已变更，请重新打开。", "The connection changed. Reopen it and try again.") });
        changedRef.current();
        return;
      }
      tested.current = result.connection;
      const next = connectionFollowupResult(result);
      if (next.phase === "ready" && hubSsh.current) {
        if (hubSsh.current.onVerified(result.connection)) return;
        setState({ phase: "error", error: t("此 SSH 凭据尚未就绪，请重新验证。", "This SSH credential is not ready. Verify it again.") });
      } else setState(next);
      changedRef.current();
    } catch (cause) {
      if (gen.current !== id) return;
      const raw = cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string" ? cause.code : "";
      const errorCode = KNOWN_CODES.has(raw as P.ConnectionTestErrorCode) ? (raw as P.ConnectionTestErrorCode) : undefined;
      setState({ phase: "error", error: sshError(errorCode, isDeviceSsh), ...(errorCode ? { errorCode } : {}) });
      changedRef.current();
    }
  };

  const openNet = () => {
    if (!p.connected) return;
    void net.run("net", async () => {
      const out = await openNativeAppPermissionSettings("local-network", { localHost: canUseLocalNet });
      if (net.mounted.current) setNotice(nativePermissionPromptMessage("local-network", out, p.connection.name));
    }, { onError: () => setNotice(nativePermissionPromptMessage("local-network", "manual", p.connection.name)) });
  };
  useEffect(() => {
    void check();
    return () => { gen.current++; };
  }, [p.connection.id, p.connection.revision, p.connected, vaultReady]);
  useEffect(() => { if (state.phase !== "checking" || notice) statusRef.current?.focus(); }, [state.phase, notice]);
  const body = <ConnectionFollowupBody state={state} permissionNotice={notice} statusRef={statusRef} />;
  const actions = <ConnectionFollowupActions state={state} connected={p.connected} available={vaultReady} localHost={canUseLocalNet} openingSettings={Boolean(net.busy)} onClose={p.onClose} onCheck={(o) => void check(o)} onOpenLocalNetwork={openNet}
    onEdit={p.hubSsh && (() => p.hubSsh?.onEdit(tested.current))} />;
  if (p.mode === "modal") {
    return (
      <AppModal open={Boolean(p.open)} onClose={p.onClose} title={p.connection.name} ariaLabel={t(`连接 ${p.connection.name}`, `Connect ${p.connection.name}`)} size="lg" busy={state.phase === "checking" || Boolean(net.busy)} dialogClassName="w-full max-w-[560px] rounded-3xl" bodyClassName="kulo-form-stack" footer={actions}>
        {body}
      </AppModal>
    );
  }
  return (
    <Card variant="secondary" className="min-w-0 gap-3 rounded-2xl p-3" aria-label={t("SSH 连接确认", "Confirm SSH connection")}>
      <Card.Header><Card.Title className="text-sm">{p.connection.name}</Card.Title></Card.Header>
      <Card.Content className="min-w-0">{body}</Card.Content>
      <Card.Footer className="flex-wrap justify-end gap-2">{actions}</Card.Footer>
    </Card>
  );
}
export const ConnectionFollowup = (props: FollowupProps) => <FollowupView {...props} mode="card" />;
export const SshFollowupModal = (props: FollowupProps & { open: boolean }) => <FollowupView {...props} mode="modal" />;
const makeCredInput = (kind: CredentialModalKind, ex?: P.ConnectionRecordView, prefill?: SshCredentialPrefill): P.ConnectionSetupInput => ({
  id: ex ? `credential-modal-edit-${ex.id}` : "credential-modal-create",
  clientId: "credential-modal", kind: ex?.kind ?? kind, category: "credential",
  ...(ex ? { connectionId: ex.id, expectedRevision: ex.revision } : prefill && kind === "ssh" ? {
    ...(prefill.name ? { name: prefill.name } : {}),
    ...(prefill.host ? { host: prefill.host } : {}),
    ...(prefill.port !== undefined ? { port: prefill.port } : {}),
    ...(prefill.username ? { username: prefill.username } : {}),
  } : {}),
  status: "pending", createdAt: 0,
});
export function CredentialConfigModal(p: {
  open: boolean; mode: "create" | "edit"; initialKind?: CredentialModalKind; sshPrefill?: SshCredentialPrefill;
  existing?: P.ConnectionRecordView; connected: boolean; available: boolean;
  envs?: readonly P.EnvNodeDescriptor[]; localEnvId?: string; currentDeviceId?: string;
  localHost?: boolean; sshSupported?: boolean;
  hubSsh?: HubSshOnboarding;
  onSaved: (saved: P.ConnectionRecordView) => void; onClose: () => void;
}) {
  useI18n();
  const sshOk = p.sshSupported !== false, kinds = sshOk ? MODAL_KINDS : MODAL_KINDS.filter((k) => k !== "ssh");
  const initKind: CredentialModalKind = !sshOk && (p.initialKind ?? "ssh") === "ssh" ? "account" : (p.initialKind ?? "ssh");
  const effKind: CredentialModalKind = p.existing && MODAL_KINDS.includes(p.existing.kind as CredentialModalKind) ? (p.existing.kind as CredentialModalKind) : initKind;
  const input = makeCredInput(effKind, p.existing, p.sshPrefill);
  const [access, setAccess] = useState(() => initialAccess(p.existing));
  const [initDraft, setInitDraft] = useState(() => createConnectionDraft(input, p.existing));
  const [draft, setDraft] = useState(() => createConnectionDraft(input, p.existing));
  const [followup, setFollowup] = useState<P.ConnectionRecordView | null>(null);
  const manualOnly = Boolean(p.hubSsh);
  const startManual = manualOnly || Boolean(p.sshPrefill);
  const [manualOpen, setManualOpen] = useState(startManual);
  const [pickerOpened, setPickerOpened] = useState(!startManual);
  const autoNameRef = useRef("");
  const pickedHostRef = useRef<{ envId: string; host: P.LocalSshConfigHost } | null>(null);
  const act = useKeyedAction();
  const ops = useDraftFields(setDraft, draft, () => act.setError(undefined));
  const isCreateSsh = p.mode === "create" && draft.kind === "ssh";
  const isEditDeviceSsh = p.mode === "edit" && P.isDeviceConfigSsh(p.existing);
  const isDeviceSshMode = (isCreateSsh && !manualOpen) || isEditDeviceSsh;
  const sshPicker = useSshDeviceHosts({
    envs: p.envs, currentDeviceId: p.currentDeviceId, connected: p.connected, open: p.open && isCreateSsh && !followup && (pickerOpened || !manualOpen),
  });

  useEffect(() => {
    if (!p.open) return;
    const next = createConnectionDraft(makeCredInput(effKind, p.existing, p.sshPrefill), p.existing);
    setAccess(initialAccess(p.existing));
    setInitDraft(next);
    setDraft(next);
    setManualOpen(startManual);
    setPickerOpened(!startManual);
    autoNameRef.current = "";
    pickedHostRef.current = null;
    act.setError(undefined);
    setFollowup(null);
  }, [p.open, p.mode, effKind, p.existing?.id, p.existing?.revision, p.sshPrefill, startManual]);
  useEffect(() => { if (!p.connected || !p.available) setDraft(clearConnectionDraftSecrets); }, [p.connected, p.available]);

  if (followup) {
    return (
      <SshFollowupModal
        key={`${followup.id}:${followup.revision}`} open={p.open} connection={followup}
        connected={p.connected} available={p.available} localHost={p.localHost} localEnvId={p.localEnvId}
        onChanged={() => p.onSaved(followup)} onClose={p.onClose} hubSsh={p.hubSsh}
      />
    );
  }
  const busy = Boolean(act.busy);
  const needsVault = !isDeviceSshMode;
  const off = !p.connected || (needsVault && !p.available) || busy;
  const confirmDisabled = off || (isCreateSsh && !manualOpen && (!draft.sshDeviceId || !draft.sshConfigHost || !draft.name.trim()));
  const toggleManual = (next: boolean) => {
    setManualOpen(next);
    if (!next) setPickerOpened(true);
    act.setError(undefined);
    if (next) {
      setDraft((c) => ({ ...c, sshDeviceId: "", sshConfigHost: "" }));
    } else {
      const saved = pickedHostRef.current;
      const keep = saved && (!sshPicker.resolvedEnvId || saved.envId === sshPicker.resolvedEnvId)
        && sshPicker.hosts.some((h) => h.alias === saved.host.alias && !h.matchedConnectionId);
      setDraft((c) => clearConnectionDraftSecrets(keep ? {
        ...c,
        sshDeviceId: saved.envId,
        sshConfigHost: saved.host.alias,
        host: saved.host.hostname,
        port: String(saved.host.port),
        username: saved.host.user ?? "",
      } : { ...c, sshDeviceId: "", sshConfigHost: "" }));
      if (!keep) pickedHostRef.current = null;
    }
  };
  const submit = () => {
    if (confirmDisabled) return;
    void act.run("save", async () => {
      const { connection: saved } = await kuloRest.saveConnection({ ...buildCheckedSaveRequest(draft, input, p.existing), allAgentsAvailable: access.allAgentsAvailable });
      if (!act.mounted.current) return;
      setDraft(clearConnectionDraftSecrets);
      p.onSaved(saved);
      if (manualOnly && (saved.kind !== "ssh" || P.isDeviceConfigSsh(saved) || (p.existing && saved.id !== p.existing.id))) {
        act.setError(t("连接已变更，请重新打开。", "The connection changed. Reopen it and try again."));
        return;
      }
      const shouldVerifySsh = saved.kind === "ssh" && (P.isDeviceConfigSsh(saved) || (saved.hasCredential && saved.host && saved.username)) && saved.status !== "verified";
      if (shouldVerifySsh || manualOnly) setFollowup(saved);
      else p.onClose();
    }, { onError: (_, c) => act.setError(safeConnectionInputError(c, draft)) });
  };
  const title = p.mode === "edit"
    ? t(`编辑${p.existing?.name ? `「${p.existing.name}」` : "凭据"}`, p.existing?.name ? `Edit “${p.existing.name}”` : "Edit credentials")
    : draft.kind === "ssh" ? t("添加 SSH 凭据", "Add SSH credentials") : t("添加凭据", "Add credentials");
  const editEndpoint = p.existing?.host
    ? `${p.existing.username ? `${p.existing.username}@` : ""}${p.existing.host}${p.existing.port && p.existing.port !== 22 ? `:${p.existing.port}` : ""}`
    : "";

  return (
    <AppModal
      open={p.open} onClose={p.onClose} title={title} size="lg" busy={busy}
      isDirty={JSON.stringify(draft) !== JSON.stringify(initDraft) || access.allAgentsAvailable !== !!p.existing?.allAgentsAvailable} confirmDiscardWhenDirty
      dialogClassName="w-full max-w-[560px] rounded-3xl"
      footer={modalFooter({
        formId: "kulo-credential-config-form", busy, pending: busy, confirmDisabled, onCancel: p.onClose,
        confirmLabel: draft.kind === "ssh" ? (p.mode === "edit" ? t("保存", "Save") : t("保存并连接", "Save and connect")) : t("保存凭据", "Save credentials"),
      })}
    >
      <form onKeyDown={guardImeEnter} ref={ops.formRef} id="kulo-credential-config-form" className="kulo-form-stack" autoComplete="off" onSubmit={onSubmitForm(submit)}>
        {p.hubSsh && kvRow(t("保存到", "Save to"), t(`${p.hubSsh.hubName} · Hub 凭据库`, `${p.hubSsh.hubName} · Hub vault`))}
        {!p.connected && p.hubSsh && <StatusAlert status="warning" title={t("与主机的连接已断开", "Disconnected from the hub")} />}
        {!p.available && needsVault && <StatusAlert status="warning" title={p.hubSsh ? t("Hub 凭据库不可用", "Hub vault unavailable") : t("本地凭据库不可用", "Local credential vault unavailable")} />}
        {act.error && <StatusAlert status="danger" title={act.error} />}
        {p.mode === "create" && !manualOnly && (
          <SelectField<CredentialModalKind>
            label={t("凭据类型", "Credential type")} value={draft.kind as CredentialModalKind} isDisabled={!p.connected || busy}
            options={kinds.map((k) => ({ value: k, label: connectionKindLabel(k) }))}
            onChange={(k) => {
              act.setError(undefined);
              setManualOpen(false);
              autoNameRef.current = "";
              pickedHostRef.current = null;
              setDraft((c) => switchDraftKind(c, k));
            }}
          />
        )}
        {isCreateSsh && !manualOpen && (
          <SshDeviceHostPicker
            picker={sshPicker} connected={p.connected} disabled={!p.connected || busy}
            selectedAlias={draft.sshConfigHost}
            onDeviceChange={() => {
              act.setError(undefined);
              const prevAuto = autoNameRef.current;
              autoNameRef.current = "";
              pickedHostRef.current = null;
              setDraft((c) => ({
                ...c, sshDeviceId: "", sshConfigHost: "", host: "", port: "22", username: "",
                name: c.name === prevAuto ? "" : c.name,
              }));
            }}
            onSelectHost={(envId, _deviceName, h) => {
              act.setError(undefined);
              const prevAuto = autoNameRef.current;
              autoNameRef.current = h.alias;
              pickedHostRef.current = { envId, host: h };
              setDraft((c) => ({
                ...c, sshDeviceId: envId, sshConfigHost: h.alias,
                host: h.hostname, port: String(h.port), username: h.user ?? "",
                name: !c.name.trim() || c.name === prevAuto ? h.alias : c.name,
              }));
            }}
          />
        )}
        {isEditDeviceSsh && p.existing && (
          <div className="kulo-list-surface">
            {kvRow(deviceLabel(), p.existing.deviceName || p.existing.sshDeviceId || "")}
            {kvRow(t("~/.ssh 主机", "~/.ssh host"), [p.existing.sshConfigHost, editEndpoint].filter(Boolean).join(" · "))}
          </div>
        )}
        <FormField label={t("名称", "Name")} value={draft.name} onChange={(v) => ops.change("name", v)} autoFocus={!isCreateSsh || manualOpen} maxLength={120} isRequired isDisabled={off} placeholder={draft.kind === "ssh" ? t("例如：开发服务器", "e.g. Dev server") : ""} />
        {draft.kind === "custom" && <FormField label={t("分类说明", "Type label")} value={draft.typeLabel} onChange={(v) => ops.change("typeLabel", v)} maxLength={120} isRequired isDisabled={off} />}
        {isCreateSsh && !manualOnly ? (
          <Disclosure isDisabled={!p.connected || busy} isExpanded={manualOpen} onExpandedChange={toggleManual} className="min-w-0">
            <Disclosure.Heading>
              <Disclosure.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 py-1 text-left text-sm text-muted">
                <span>{t("手动填写主机与密码/私钥", "Enter host and password/key manually")}</span>
                <Disclosure.Indicator className="shrink-0 text-muted" />
              </Disclosure.Trigger>
            </Disclosure.Heading>
            <Disclosure.Content>
              <Disclosure.Body className="kulo-form-stack pt-2">
                {manualOpen && <CredentialFormFields draft={draft} existing={p.existing} disabled={!p.connected || !p.available || busy} fieldVariant="secondary" ops={ops} />}
              </Disclosure.Body>
            </Disclosure.Content>
          </Disclosure>
        ) : !isEditDeviceSsh && (
          <CredentialFormFields draft={draft} existing={p.existing} disabled={off} fieldVariant="secondary" ops={ops} />
        )}
        <ConnectionAccessFields value={access} onChange={setAccess} disabled={off} sharingOnly />
        <FormField label={t("用途", "Purpose")} multiline rows={2} value={draft.instructions} onChange={(v) => ops.change("instructions", v)} maxLength={8000} isDisabled={off} />
      </form>
    </AppModal>
  );
}
