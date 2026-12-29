import { useMemo } from "react";
import { isDeviceConfigSsh, type ConnectionRecordView, type DeviceInterconnectionView, type LocalSshConfigHost } from "@kulo/protocol";
import { deviceDisplayKind, orderDevices } from "../../components/device-identity";
import { useI18n } from "../../kulo-i18n";
import { useAbortableResource } from "../../lib/async-hooks";
import { deviceApi, isPrimaryDevice } from "./device-api";
import { distinctLabels } from "./option-labels";

export const localHostKey = (alias: string) => `local:${alias}`;
export const credHostKey = (id: string) => `cred:${id}`;
export const sshCredEndpoint = (c: ConnectionRecordView) =>
  c.host ? `${c.username ? `${c.username}@` : ""}${c.host}${c.port && c.port !== 22 ? `:${c.port}` : ""}` : "";
export const localHostEndpoint = (h: LocalSshConfigHost) =>
  `${h.user ? `${h.user}@` : ""}${h.hostname}${h.port !== 22 ? `:${h.port}` : ""}`;
function matches(entry: LocalSshConfigHost | ConnectionRecordView, query: string) {
  const text = "alias" in entry ? `${entry.alias} ${localHostEndpoint(entry)}` : `${entry.name} ${sshCredEndpoint(entry)}`;
  return text.toLowerCase().includes(query.trim().toLowerCase());
}

export const isSshCredVerified = (i: ConnectionRecordView) =>
  i.status === "verified" && i.hasCredential && Boolean(i.host && i.username && i.hostFingerprint);

export function classifySshCredentialsForDevice(connections: readonly ConnectionRecordView[], boundIds: ReadonlySet<string>) {
  // A reference to a device alias belongs only in that computer's ~/.ssh list.
  const all = connections.filter((i) => i.kind === "ssh" && !isDeviceConfigSsh(i));
  const ok = (i: ConnectionRecordView) => isSshCredVerified(i) && !boundIds.has(i.id);
  const unverified = all.filter(i => !boundIds.has(i.id) && !isSshCredVerified(i));
  return {
    all, eligible: all.filter(ok), disabledKeys: all.filter((i) => !ok(i)).map((i) => i.id),
    unverified, unverifiedCount: unverified.length,
  };
}

export function classifyLocalSshHostsForDevice(hosts: readonly LocalSshConfigHost[], boundAliases: ReadonlySet<string>) {
  const isBound = (h: LocalSshConfigHost) => Boolean(h.alreadyDeviceId || boundAliases.has(h.alias));
  return {
    all: hosts, eligible: hosts.filter((h) => !isBound(h)),
    disabledKeys: hosts.filter(isBound).map((h) => localHostKey(h.alias)), isBound,
  };
}

export type SshPickerState = { sourceId: string; key?: string; query: string };
export const hubSshSource = (view: DeviceInterconnectionView) => view.devices.find(isPrimaryDevice)?.id ?? view.primaryNodeId ?? "local";
export function initialSshPicker(view: DeviceInterconnectionView): SshPickerState {
  const current = view.devices.find(d => d.id === view.currentDeviceId && deviceDisplayKind(d) === "computer" && d.status !== "pending");
  return { sourceId: current?.id ?? hubSshSource(view), query: "" };
}

export function useAddDeviceSsh(
  view: DeviceInterconnectionView, active: boolean, state: SshPickerState, connections?: readonly ConnectionRecordView[],
) {
  const { t } = useI18n();
  const { sourceId, query, key } = state;
  const hubId = hubSshSource(view);
  const sources = useMemo(() => {
    const computers = view.devices.filter(d => d.status !== "pending" && deviceDisplayKind(d) === "computer");
    const labels = distinctLabels(computers, d => d.name, d => d.id);
    return orderDevices(computers.map(d => ({
      id: d.id, name: labels.get(d.id)!, kind: d.kind, clusterRole: d.clusterRole, formFactor: d.info?.formFactor, online: d.status === "online",
      role: [d.id === view.currentDeviceId && t("本机", "This device"), d.id === hubId && "Hub",
        d.status === "offline" && t("离线", "Offline")].filter(Boolean).join(" · "),
    })), { currentDeviceId: view.currentDeviceId, preferHub: true });
  }, [view.devices, view.currentDeviceId, hubId, t]);
  const source = sources.find(d => d.id === sourceId);
  const hub = sourceId === hubId;
  const sshSourceDeviceId = hub ? undefined : sourceId;
  const allowed = view.canManageHub !== false;
  const enabled = Boolean(active && allowed && source?.online);
  const resource = useAbortableResource(
    signal => deviceApi.listLocalSshHosts(signal, sshSourceDeviceId),
    [sourceId, hubId, view.hubId],
    { enabled, keepPreviousOnReload: false, fallbackError: t("读取 SSH 配置失败", "Failed to load SSH config") },
  );
  const data = enabled && resource.data?.sshSourceDeviceId === sshSourceDeviceId ? resource.data : null;
  const loading = enabled && (resource.loading || (!data && !resource.error));
  const error = !allowed ? t("没有管理 Hub 的权限。", "You don't have permission to manage this Hub.")
    : !source?.online || data?.unsupportedReason === "offline" ? t("设备离线", "Device offline")
      : resource.error || (data?.sshSupported === false
        ? data.unsupportedReason === "upgrade_required" ? t("请更新该设备上的 Kulo，并确认已通过安全连接互联。", "Update Kulo on this device and connect it securely.")
          : t("此设备暂不支持使用 SSH 配置接入。", "This device does not support SSH onboarding.")
        : undefined);
  const boundCredIds = useMemo(() => new Set(view.devices.flatMap(d => d.sshConnectionId ? [d.sshConnectionId] : [])), [view.devices]);
  const local = useMemo(() => {
    const bound = new Set(view.devices.flatMap(d =>
      d.sshConfigHost && (d.sshSourceDeviceId ?? hubId) === sourceId ? [d.sshConfigHost] : []));
    return classifyLocalSshHostsForDevice(data?.sshSupported ? data.hosts : [], bound);
  }, [data, view.devices, sourceId, hubId]);
  const showCredentials = enabled && hub;
  const cred = useMemo(() => classifySshCredentialsForDevice(showCredentials && connections ? connections : [], boundCredIds),
    [showCredentials, connections, boundCredIds]);
  const q = query.trim();
  const hosts = q ? local.all.filter(h => matches(h, q)) : local.all;
  const saved = q ? cred.all.filter(c => matches(c, q)) : cred.all;
  // Only the first visit preselects a host. Never carry an alias across two computers.
  const initialKey = !loading && !q && !error
    ? local.eligible[0] ? localHostKey(local.eligible[0].alias) : cred.eligible[0] ? credHostKey(cred.eligible[0].id) : ""
    : "";
  const candidate = key ?? initialKey;
  const selectedHost = hosts.find(h => localHostKey(h.alias) === candidate && !local.isBound(h));
  const selectedCred = saved.find(c => credHostKey(c.id) === candidate && !cred.disabledKeys.includes(c.id));
  const selected = selectedHost ?? selectedCred;
  const selectedKey = selected ? candidate : "";
  const withQuery = (query: string) => ({ sourceId, query, key: selected && matches(selected, query) ? selectedKey : "" });
  return {
    sourceId, source, sources, sshSourceDeviceId, showCredentials, allowed, enabled, loading, error, reload: resource.reload,
    hosts, saved, local, cred, boundCredIds, query, withQuery, selectedKey, selectedHost, selectedCred,
  };
}
export type AddDeviceSshPicker = ReturnType<typeof useAddDeviceSsh>;
