import { useEffect, useRef, useState, type RefObject } from "react";
import { Button, Card, Spinner } from "@heroui/react";
import { redactSensitiveText } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { AppModal, SelectField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { formatRedactedError } from "../../lib/async-hooks";
import { openNativeAppPermissionSettings } from "../system-permissions/system-permissions";
import {
  buildCheckedSaveRequest, clearConnectionDraftSecrets, connectionKindLabel, createConnectionDraft,
  CredentialFormFields, FormField, nativePermissionPromptMessage, safeConnectionInputError,
  switchDraftKind, useDraftFields,
} from "./connection-setup-inputs";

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
    error: redactSensitiveText(res.connection.error || t("连接尚不可用，请重试。", "Connection unavailable. Try again.")),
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
      {s.phase === "checking" && <span className="flex items-center gap-2 text-muted" role="status"><Spinner size="sm" />{t("正在连接…", "Connecting…")}</span>}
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
            : <p className="break-words text-danger" role="alert">{s.error}</p>}
          {p.permissionNotice && <p className="break-words text-xs text-muted" role="status">{p.permissionNotice}</p>}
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
  const { state: s } = p, canAct = p.connected && p.available;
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
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const gen = useRef(0), statusRef = useRef<HTMLDivElement>(null), changedRef = useRef(p.onChanged);
  changedRef.current = p.onChanged;

  const check = async (opts?: string | ConnectionFollowupCheckOptions) => {
    const id = ++gen.current;
    setNotice(null);
    if (!p.connected || !p.available) {
      return setState({ phase: "error", error: !p.connected ? t("与中枢连接已断开。", "Disconnected from the hub.") : t("本地凭据库暂不可用。", "The local credential vault is unavailable.") });
    }
    setState({ phase: "checking" });
    try {
      const next = await checkConnectionFollowup(p.connection.id, opts);
      if (gen.current === id) { setState(next); changedRef.current(); }
    } catch (cause) {
      if (gen.current !== id) return;
      const raw = cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string" ? cause.code : "";
      const errorCode = KNOWN_CODES.has(raw as P.ConnectionTestErrorCode) ? (raw as P.ConnectionTestErrorCode) : undefined;
      setState({ phase: "error", error: formatRedactedError(cause, t("连接失败，请重试。", "Connection failed.")), ...(errorCode ? { errorCode } : {}) });
      changedRef.current();
    }
  };

  const openNet = async () => {
    if (!p.connected || opening) return;
    setOpening(true);
    try { setNotice(nativePermissionPromptMessage("local-network", await openNativeAppPermissionSettings("local-network", { localHost: p.localHost }), p.connection.name)); }
    catch (c) { setNotice(nativePermissionPromptMessage("local-network", "manual", p.connection.name, c instanceof Error ? redactSensitiveText(c.message) : undefined)); }
    finally { setOpening(false); }
  };

  useEffect(() => { void check(); return () => { gen.current++; }; }, [p.connection.id, p.connection.revision, p.connected, p.available]);
  useEffect(() => { if (state.phase !== "checking" || notice) statusRef.current?.focus(); }, [state.phase, notice]);

  const body = <ConnectionFollowupBody state={state} permissionNotice={notice} statusRef={statusRef} />;
  const actions = <ConnectionFollowupActions state={state} connected={p.connected} available={p.available} localHost={p.localHost} openingSettings={opening} onClose={p.onClose} onCheck={(o) => void check(o)} onOpenLocalNetwork={() => void openNet()} />;
  if (p.mode === "modal") {
    return (
      <AppModal open={Boolean(p.open)} onClose={p.onClose} title={p.connection.name} ariaLabel={t(`连接 ${p.connection.name}`, `Connect ${p.connection.name}`)} size="lg" busy={state.phase === "checking" || opening} dialogClassName="w-full max-w-[560px] rounded-3xl" bodyClassName="kulo-form-stack" footer={actions}>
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

const makeCredInput = (kind: CredentialModalKind, ex?: P.ConnectionRecordView): P.ConnectionSetupInput => ({
  id: ex ? `credential-modal-edit-${ex.id}` : "credential-modal-create",
  clientId: "credential-modal", kind: ex?.kind ?? kind, category: "credential",
  ...(ex ? { connectionId: ex.id, expectedRevision: ex.revision } : {}), status: "pending", createdAt: 0,
});

export function CredentialConfigModal(p: {
  open: boolean; mode: "create" | "edit"; initialKind?: CredentialModalKind;
  existing?: P.ConnectionRecordView; connected: boolean; available: boolean;
  localHost?: boolean; sshSupported?: boolean;
  onSaved: (saved: P.ConnectionRecordView) => void; onClose: () => void;
}) {
  useI18n();
  const sshOk = p.sshSupported !== false;
  const kinds = sshOk ? MODAL_KINDS : MODAL_KINDS.filter((k) => k !== "ssh");
  const initKind: CredentialModalKind = !sshOk && (p.initialKind ?? "ssh") === "ssh" ? "account" : (p.initialKind ?? "ssh");
  const effKind: CredentialModalKind = p.existing && MODAL_KINDS.includes(p.existing.kind as CredentialModalKind)
    ? (p.existing.kind as CredentialModalKind) : initKind;
  const input = makeCredInput(effKind, p.existing);
  const [initDraft, setInitDraft] = useState(() => createConnectionDraft(input, p.existing));
  const [draft, setDraft] = useState(() => createConnectionDraft(input, p.existing));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [followup, setFollowup] = useState<P.ConnectionRecordView | null>(null);
  const mounted = useRef(true);
  const ops = useDraftFields(setDraft, draft, () => setError(null));

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!p.open) return;
    const next = createConnectionDraft(makeCredInput(effKind, p.existing), p.existing);
    setInitDraft(next); setDraft(next); setBusy(false); setError(null); setFollowup(null);
  }, [p.open, p.mode, effKind, p.existing?.id, p.existing?.revision]);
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

  const off = !p.connected || !p.available || busy;
  const submit = async () => {
    if (off) return;
    setBusy(true); setError(null);
    try {
      const { connection: saved } = await kuloRest.saveConnection(buildCheckedSaveRequest(draft, input, p.existing));
      if (!mounted.current) return;
      setDraft(clearConnectionDraftSecrets); p.onSaved(saved);
      if (saved.kind === "ssh" && saved.hasCredential && saved.host && saved.username && saved.status !== "verified") setFollowup(saved);
      else p.onClose();
    } catch (c) {
      if (mounted.current) setError(safeConnectionInputError(c, draft));
    } finally { if (mounted.current) setBusy(false); }
  };

  const title = p.mode === "edit"
    ? t(`编辑${p.existing?.name ? `「${p.existing.name}」` : "凭据"}`, p.existing?.name ? `Edit “${p.existing.name}”` : "Edit credentials")
    : draft.kind === "ssh" ? t("添加 SSH 凭据", "Add SSH credentials") : t("添加凭据", "Add credentials");

  return (
    <AppModal
      open={p.open} onClose={p.onClose} title={title} size="lg" busy={busy}
      isDirty={JSON.stringify(draft) !== JSON.stringify(initDraft)} confirmDiscardWhenDirty
      dialogClassName="w-full max-w-[560px] rounded-3xl"
      footer={
        <>
          <Button variant="tertiary" isDisabled={busy} onPress={p.onClose}>{t("取消", "Cancel")}</Button>
          <Button type="submit" form="kulo-credential-config-form" variant="primary" isPending={busy} isDisabled={off}>
            {draft.kind === "ssh" ? t("保存并连接", "Save and connect") : t("保存凭据", "Save credentials")}
          </Button>
        </>
      }
    >
      <form ref={ops.formRef} id="kulo-credential-config-form" className="kulo-form-stack" autoComplete="off" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {!p.available && <StatusAlert status="warning" title={t("本地凭据库不可用", "Local credential vault unavailable")} />}
        {error && <StatusAlert status="danger" title={error} />}
        {p.mode === "create" && (
          <SelectField<CredentialModalKind>
            label={t("凭据类型", "Credential type")} value={draft.kind as CredentialModalKind} isDisabled={off}
            options={kinds.map((k) => ({ value: k, label: connectionKindLabel(k) }))}
            onChange={(k) => { setError(null); setDraft((c) => switchDraftKind(c, k)); }}
          />
        )}
        <FormField label={t("名称", "Name")} value={draft.name} onChange={(v) => ops.change("name", v)} autoFocus maxLength={120} isRequired isDisabled={off} placeholder={draft.kind === "ssh" ? t("例如：开发服务器", "e.g. Dev server") : ""} />
        {draft.kind === "custom" && <FormField label={t("分类说明", "Type label")} value={draft.typeLabel} onChange={(v) => ops.change("typeLabel", v)} maxLength={120} isRequired isDisabled={off} />}
        <CredentialFormFields draft={draft} existing={p.existing} disabled={off} fieldVariant="secondary" ops={ops} />
        <FormField label={t("用途", "Purpose")} multiline rows={2} value={draft.instructions} onChange={(v) => ops.change("instructions", v)} maxLength={8000} isDisabled={off} />
      </form>
    </AppModal>
  );
}
