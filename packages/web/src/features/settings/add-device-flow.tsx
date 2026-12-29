import { useEffect, useMemo, useState, type ComponentProps } from "react";
import type * as P from "@kulo/protocol";
import { AppModal, SelectField } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";
import { AddDeviceModal } from "./add-device-modal";
import { sshCredEndpoint } from "./add-device-ssh-panel";
import { CredentialConfigModal, SshFollowupModal } from "./connection-followup";
import { isPrimaryDevice } from "./device-api";
import type { SshCredentialPrefill } from "./settings-assistant-actions";
import { modalFooter } from "./settings-shared-utils";
import { classifySshCredentialsForDevice, isSshCredVerified } from "./use-add-device-ssh";

type CredentialDialog =
  | { mode: "create"; prefill?: SshCredentialPrefill }
  | { mode: "choose"; id?: string }
  | { mode: "edit" | "verify"; record: P.ConnectionRecordView };

type Props = Omit<ComponentProps<typeof AddDeviceModal>, "verifiedHubCredential" | "onOpenSshCredentials"> & { connected: boolean };

export function AddDeviceFlow({ connected, ...p }: Props) {
  useI18n();
  const [dialog, setDialog] = useState<CredentialDialog>();
  const [verified, setVerified] = useState<{ record: P.ConnectionRecordView; before: Props["connections"] }>();
  const canManage = p.view.canManageHub !== false && p.connections?.sshSupported !== false &&
    Boolean(p.connections?.canManageHub ?? p.connections?.localHost);
  const online = connected && !p.view.hubError;
  useEffect(() => {
    if (!p.open || !canManage) {
      setDialog(undefined);
      setVerified(undefined);
    }
  }, [p.open, canManage]);

  // Use the confirmed result until the next authoritative snapshot replaces it.
  const connections = useMemo(() => {
    if (!p.connections || !verified || verified.before !== p.connections) return p.connections;
    return { ...p.connections, connections: [verified.record, ...p.connections.connections.filter(c => c.id !== verified.record.id)] };
  }, [p.connections, verified]);
  const candidates = () => {
    const bound = new Set(p.view.devices.flatMap(d => d.sshConnectionId ? [d.sshConnectionId] : []));
    return classifySshCredentialsForDevice(connections?.connections ?? [], bound).unverified;
  };
  const check = (record: P.ConnectionRecordView) => {
    const complete = record.hasCredential && record.host && record.username;
    setDialog({ mode: complete ? "verify" : "edit", record });
  };
  const openCredentials = (action: "create" | "verify", prefill?: SshCredentialPrefill) => {
    if (action === "create") return setDialog({ mode: "create", prefill });
    const pending = candidates();
    if (pending.length === 1) check(pending[0]!);
    else if (pending.length > 1) setDialog({ mode: "choose" });
  };
  const refresh = () => p.onConnectionsRefresh?.();
  const common = {
    open: true, connected: online, available: Boolean(connections?.vault.available), localHost: connections?.localHost,
    onClose: () => setDialog(undefined),
    hubSsh: {
      hubName: p.view.devices.find(isPrimaryDevice)?.name || p.view.hubName,
      onEdit: (record: P.ConnectionRecordView) => setDialog({ mode: "edit", record }),
      onVerified: (record: P.ConnectionRecordView) => {
        if (!isSshCredVerified(record)) return false;
        setDialog(undefined);
        setVerified({ record, before: p.connections });
        refresh();
        return true;
      },
    },
  };
  const credentialDialog = () => {
    if (!p.open || !dialog || !canManage) return null;
    if (dialog.mode === "choose") {
      const pending = candidates(), selected = pending.find(c => c.id === dialog.id);
      return <AppModal open title={t("验证 SSH 凭据", "Verify SSH credential")} onClose={common.onClose}
        footer={modalFooter({ confirmLabel: t("继续", "Continue"), confirmDisabled: !online || !selected, onCancel: common.onClose,
          onConfirm: () => selected && check(selected) })}>
        <SelectField label={t("Hub 保存的 SSH 凭据", "SSH credentials saved on the Hub")} value={selected?.id ?? null}
          placeholder={t("选择 SSH 凭据", "Select SSH credential")} options={pending.map(c => ({ value: c.id, label: c.name, description: sshCredEndpoint(c) }))}
          onChange={(id) => setDialog({ mode: "choose", id })} />
      </AppModal>;
    }
    if (dialog.mode === "verify") {
      return <SshFollowupModal {...common} connection={dialog.record} onChanged={refresh} />;
    }
    const existing = dialog.mode === "edit" ? dialog.record : undefined;
    return <CredentialConfigModal {...common} key={existing?.revision ?? "new"} mode={dialog.mode} initialKind="ssh"
      existing={existing} sshPrefill={dialog.mode === "create" ? dialog.prefill : undefined} onSaved={refresh} />;
  };
  return <>
    <AddDeviceModal {...p} connections={connections} verifiedHubCredential={verified?.record}
      onOpenSshCredentials={canManage ? openCredentials : undefined} />
    {credentialDialog()}
  </>;
}
