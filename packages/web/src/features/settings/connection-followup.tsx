import { useEffect, useRef, useState, type RefObject } from "react";
import { Button, Card } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConnectionAccessFields, initialAccess } from "./connection-access";
import { AppModal, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useKeyedAction } from "../../lib/async-hooks";
import { openNativeAppPermissionSettings } from "../system-permissions/system-permissions";
import {
  buildCheckedSaveRequest, clearConnectionDraftSecrets, connectionKindLabel, createConnectionDraft,
  CredentialFormFields, nativePermissionPromptMessage, safeConnectionInputError, switchDraftKind, useDraftFields,
} from "./connection-setup-inputs";
import { deviceApi, guardImeEnter } from "./device-api";
import type { SshCredentialPrefill } from "./settings-assistant-actions";
import { loadingRow, modalFooter, Note, onSubmitForm } from "./settings-shared-utils";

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
]);

function sshError(code?: P.ConnectionTestErrorCode) {
  switch (code) {
    case "connection_local_network_blocked": return t("请允许 Kulo 访问本地网络。", "Allow Kulo to access your local network.");
    case "connection_host_scan_failed": return t("无法读取服务器指纹，请检查地址和端口。", "Check the server address and port, then scan again.");
    case "connection_host_mismatch": return t("服务器指纹已变化，请重新核对。", "The server fingerprint changed. Verify it again.");
    case "connection_auth_failed": return t("请检查 SSH 账号和凭据。", "Check the SSH account and credentials.");
    case "connection_key_invalid": return t("请检查 SSH 私钥和口令。", "Check the SSH key and passphrase.");
    case "connection_program_unavailable": return t("请在主机上安装 SSH 客户端。", "Install an SSH client on the host.");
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
    error: sshError(res.errorCode),
    ...(res.errorCode ? { errorCode: res.errorCode } : {}), ...mismatch,
  };
}

export async function checkConnectionFollowup(id: string, options?: string | ConnectionFollowupCheckOptions): Promise<ConnectionFollowupState> {
  const opts = typeof options === "string" ? { fingerprint: options } : (options ?? {});
  if (opts.fingerprint) await kuloRest.trustConnection(id, opts.fingerprint);
  return connectionFollowupResult(await kuloRest.testConnection(id, opts.rescan ? { rescan: true } : undefined));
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
      {s.phase === "error" && (
        <Button size="sm" variant="secondary" isDisabled={!canAct || p.openingSettings} onPress={() => p.onCheck(s.hostMismatch ? { rescan: true } : undefined)}>
          {s.hostMismatch ? t("重新扫描指纹", "Rescan fingerprint") : t("重试连接", "Retry connection")}
        </Button>
      )}
    </>
  );
}

interface FollowupProps {
  connection: P.ConnectionRecordView; connected: boolean; available: boolean;
  localHost?: boolean; onChanged: () => void; onClose: () => void;
}

function FollowupView(p: FollowupProps & { mode: "card" | "modal"; open?: boolean }) {
  useI18n();
  const [state, setState] = useState<ConnectionFollowupState>({ phase: "checking" });
  const [notice, setNotice] = useState<string | null>(null);
  const net = useKeyedAction();
  const gen = useRef(0);
  const statusRef = useRef<HTMLDivElement>(null);
  const changedRef = useRef(p.onChanged);
  changedRef.current = p.onChanged;

  const check = async (opts?: string | ConnectionFollowupCheckOptions) => {
    const id = ++gen.current;
    setNotice(null);
    if (!p.connected || !p.available) {
      setState({ phase: "error", error: !p.connected ? t("与中枢连接已断开。", "Disconnected from the hub.") : t("本地凭据库暂不可用。", "The local credential vault is unavailable.") });
      return;
    }
    setState({ phase: "checking" });
    try {
      const next = await checkConnectionFollowup(p.connection.id, opts);
      if (gen.current !== id) return;
      setState(next);
      changedRef.current();
    } catch (cause) {
      if (gen.current !== id) return;
      const raw = cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string" ? cause.code : "";
      const errorCode = KNOWN_CODES.has(raw as P.ConnectionTestErrorCode) ? (raw as P.ConnectionTestErrorCode) : undefined;
      setState({ phase: "error", error: sshError(errorCode), ...(errorCode ? { errorCode } : {}) });
      changedRef.current();
    }
  };

  const openNet = () => {
    if (!p.connected) return;
    void net.run("net", async () => {
      const out = await openNativeAppPermissionSettings("local-network", { localHost: p.localHost });
      if (net.mounted.current) setNotice(nativePermissionPromptMessage("local-network", out, p.connection.name));
    }, { onError: () => setNotice(nativePermissionPromptMessage("local-network", "manual", p.connection.name)) });
  };
  useEffect(() => {
    void check();
    return () => { gen.current++; };
  }, [p.connection.id, p.connection.revision, p.connected, p.available]);
  useEffect(() => { if (state.phase !== "checking" || notice) statusRef.current?.focus(); }, [state.phase, notice]);
  const body = <ConnectionFollowupBody state={state} permissionNotice={notice} statusRef={statusRef} />;
  const actions = <ConnectionFollowupActions state={state} connected={p.connected} available={p.available} localHost={p.localHost} openingSettings={Boolean(net.busy)} onClose={p.onClose} onCheck={(o) => void check(o)} onOpenLocalNetwork={openNet} />;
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
  localHost?: boolean; sshSupported?: boolean;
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
  const [localHosts, setLocalHosts] = useState<P.LocalSshConfigHost[]>([]);
  const [pickedAlias, setPickedAlias] = useState<string | null>(null);
  const act = useKeyedAction();
  const ops = useDraftFields(setDraft, draft, () => act.setError(undefined));
  useEffect(() => {
    if (!p.open) return;
    const next = createConnectionDraft(makeCredInput(effKind, p.existing, p.sshPrefill), p.existing);
    setAccess(initialAccess(p.existing));
    setInitDraft(next);
    setDraft(next);
    setPickedAlias(null);
    act.setError(undefined);
    setFollowup(null);
  }, [p.open, p.mode, effKind, p.existing?.id, p.existing?.revision, p.sshPrefill]);
  useEffect(() => {
    if (!p.open || p.mode !== "create" || !sshOk || !p.connected) return;
    const ctrl = new AbortController();
    void deviceApi.listLocalSshHosts(ctrl.signal).then(
      ({ hosts }) => { if (!ctrl.signal.aborted) setLocalHosts(hosts); },
      () => { if (!ctrl.signal.aborted) setLocalHosts([]); },
    );
    return () => ctrl.abort();
  }, [p.open, p.mode, sshOk, p.connected]);
  useEffect(() => { if (!p.connected || !p.available) setDraft(clearConnectionDraftSecrets); }, [p.connected, p.available]);
  if (followup) {
    return (
      <SshFollowupModal
        key={`${followup.id}:${followup.revision}`} open={p.open} connection={followup}
        connected={p.connected} available={p.available} localHost={p.localHost}
        onChanged={() => p.onSaved(followup)} onClose={p.onClose}
      />
    );
  }
  const busy = Boolean(act.busy), off = !p.connected || !p.available || busy;
  const submit = () => {
    if (off) return;
    void act.run("save", async () => {
      const { connection: saved } = await kuloRest.saveConnection({ ...buildCheckedSaveRequest(draft, input, p.existing), allAgentsAvailable: access.allAgentsAvailable });
      if (!act.mounted.current) return;
      setDraft(clearConnectionDraftSecrets);
      p.onSaved(saved);
      if (saved.kind === "ssh" && saved.hasCredential && saved.host && saved.username && saved.status !== "verified") setFollowup(saved);
      else p.onClose();
    }, { onError: (_, c) => act.setError(safeConnectionInputError(c, draft)) });
  };
  const title = p.mode === "edit"
    ? t(`编辑${p.existing?.name ? `「${p.existing.name}」` : "凭据"}`, p.existing?.name ? `Edit “${p.existing.name}”` : "Edit credentials")
    : draft.kind === "ssh" ? t("添加 SSH 凭据", "Add SSH credentials") : t("添加凭据", "Add credentials");

  return (
    <AppModal
      open={p.open} onClose={p.onClose} title={title} size="lg" busy={busy}
      isDirty={JSON.stringify(draft) !== JSON.stringify(initDraft) || access.allAgentsAvailable !== !!p.existing?.allAgentsAvailable} confirmDiscardWhenDirty
      dialogClassName="w-full max-w-[560px] rounded-3xl"
      footer={modalFooter({
        formId: "kulo-credential-config-form", busy, pending: busy, confirmDisabled: off, onCancel: p.onClose,
        confirmLabel: draft.kind === "ssh" ? t("保存并连接", "Save and connect") : t("保存凭据", "Save credentials"),
      })}
    >
      <form onKeyDown={guardImeEnter} ref={ops.formRef} id="kulo-credential-config-form" className="kulo-form-stack" autoComplete="off" onSubmit={onSubmitForm(submit)}>
        {!p.available && <StatusAlert status="warning" title={t("本地凭据库不可用", "Local credential vault unavailable")} />}
        {act.error && <StatusAlert status="danger" title={act.error} />}
        {p.mode === "create" && (
          <SelectField<CredentialModalKind>
            label={t("凭据类型", "Credential type")} value={draft.kind as CredentialModalKind} isDisabled={off}
            options={kinds.map((k) => ({ value: k, label: connectionKindLabel(k) }))}
            onChange={(k) => {
              act.setError(undefined);
              setDraft((c) => switchDraftKind(c, k));
            }}
          />
        )}
        {p.mode === "create" && draft.kind === "ssh" && localHosts.length > 0 && (
          <SelectField
            label={t("从本机 ~/.ssh 填入", "Fill from local ~/.ssh")} value={pickedAlias} isDisabled={off}
            placeholder={t("选择主机自动填写", "Select a host to autofill")}
            options={localHosts.map((h) => ({
              value: h.alias, label: h.alias,
              description: `${h.user ? `${h.user}@` : ""}${h.hostname}${h.port !== 22 ? `:${h.port}` : ""}`,
            }))}
            onChange={(alias) => {
              const h = localHosts.find((x) => x.alias === alias);
              if (!h) return;
              setPickedAlias(alias);
              act.setError(undefined);
              setDraft((c) => ({ ...c, name: h.alias, host: h.hostname, port: String(h.port), username: h.user ?? "" }));
            }}
          />
        )}
        <FormField label={t("名称", "Name")} value={draft.name} onChange={(v) => ops.change("name", v)} autoFocus maxLength={120} isRequired isDisabled={off} placeholder={draft.kind === "ssh" ? t("例如：开发服务器", "e.g. Dev server") : ""} />
        {draft.kind === "custom" && <FormField label={t("分类说明", "Type label")} value={draft.typeLabel} onChange={(v) => ops.change("typeLabel", v)} maxLength={120} isRequired isDisabled={off} />}
        <CredentialFormFields draft={draft} existing={p.existing} disabled={off} fieldVariant="secondary" ops={ops} />
        <ConnectionAccessFields value={access} onChange={setAccess} disabled={off} sharingOnly />
        <FormField label={t("用途", "Purpose")} multiline rows={2} value={draft.instructions} onChange={(v) => ops.change("instructions", v)} maxLength={8000} isDisabled={off} />
      </form>
    </AppModal>
  );
}
