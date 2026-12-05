import { translate as t, useI18n } from "../../kulo-i18n";
import { useCallback, useEffect, useRef, useState, type Key } from "react";
import { Alert, Button, Card, Chip, Dropdown, Input, Label, Modal, Popover, Separator, Skeleton, Switch, TextField, toast } from "@heroui/react";
import type {
  ClusterFailoverCandidate,
  ClusterLocalStatusView,
  ClusterSyncStatus,
  ConnectionWorkspaceSnapshot,
  DeviceInterconnectionView,
  EnvNodeDescriptor,
  InterconnectedDevice,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { DeviceTypeIcon, WatchConnectionBadge, deviceDisplayKind } from "../../components/device-identity";
import { KuloApiError } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { AddDeviceModal } from "./add-device-modal";
import { ApnsPushSection } from "./apns-push-section";
import { PushChannelsSection } from "./push-channels-section";
import { JoinDeviceModal } from "./join-device-modal";
import { PublicAccessModal, publicAccessBadge } from "./public-access-modal";
import { deviceApi } from "./device-api";
import { deviceAddresses } from "./device-addresses";
import { copyDeviceText } from "./device-clipboard";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import { SettingsSection } from "./settings-layout";
import "./device-interconnection.css";

const statusLabels = () => ({ online: t("在线", "Online"), offline: t("离线", "Offline"), pending: t("等待接入", "Awaiting connection") });

function deviceSystem(device: InterconnectedDevice): string {
  if (deviceDisplayKind(device) === "watchos") return ["watchOS", device.info?.arch].filter(Boolean).join(" · ");
  if (!device.info) return "";
  const names: Record<string, string> = {
    darwin: "macOS",
    macos: "macOS",
    win32: "Windows",
    windows: "Windows",
    linux: "Linux",
    android: "Android",
    ios: "iOS",
  };
  const platformKey = device.info.platform.toLowerCase();
  return [names[platformKey] ?? device.info.platform, device.info.arch].filter(Boolean).join(" · ");
}

function deviceMemory(device: InterconnectedDevice): string {
  return device.info && device.info.memoryBytes > 0 ? `${Math.round(device.info.memoryBytes / 1024 ** 3 * 10) / 10} GB` : "";
}

function DeviceStatus({ status }: { status: InterconnectedDevice["status"] }) {
  useI18n();
  return <Chip className="kulo-device-status" size="sm" variant="soft" color={status === "online" ? "success" : status === "pending" ? "warning" : "default"}>
    <span className="kulo-device-status-dot" aria-hidden="true" /><Chip.Label>{statusLabels()[status]}</Chip.Label>
  </Chip>;
}

function StandbySyncBadge({ syncStatus }: { syncStatus?: ClusterSyncStatus }) {
  useI18n();
  if (!syncStatus) return null;
  const label = syncStatus.state === "synced"
    ? t("已同步", "Synced")
    : syncStatus.state === "error"
      ? t("同步异常", "Sync error")
      : t("同步中", "Syncing");
  const color = syncStatus.state === "synced"
    ? "success"
    : syncStatus.state === "error"
      ? "danger"
      : "default";
  return <Chip size="sm" variant="soft" color={color}><Chip.Label>{label}</Chip.Label></Chip>;
}

function DeviceAddresses({ device }: { device: InterconnectedDevice }) {
  useI18n();
  const addresses = deviceAddresses(device.info?.ips ?? []);
  const copy = async (address: string) => {
    try {
      await copyDeviceText(address);
      toast.success(t("IP 地址已复制", "IP address copied"));
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : t("复制失败", "Failed to copy"));
    }
  };
  if (!addresses.all.length) return null;
  return <div className="kulo-device-network">
    <div className="kulo-device-address-preview" aria-label={t("常用 IP 地址", "Common IP addresses")}>
      {addresses.preview.map((address) => <code className="kulo-device-ip" key={address}>{address}</code>)}
    </div>
    <Popover>
      <Button size="sm" variant="ghost" className="kulo-device-address-trigger" aria-label={t(`查看${device.name}的全部 ${addresses.all.length} 个 IP 地址`, `View all ${addresses.all.length} IP addresses for ${device.name}`)}>
        {addresses.all.length > 2 ? t(`全部 ${addresses.all.length} 个`, `All ${addresses.all.length}`) : t("查看地址", "View addresses")}<KuloIcon name="chevron-down" size={14} />
      </Button>
      <Popover.Content placement="bottom end" className="kulo-device-address-popover">
        <Popover.Dialog className="kulo-device-address-dialog">
          <div className="kulo-device-address-heading"><Popover.Heading>{t("IP 地址", "IP addresses")}</Popover.Heading><span className="text-xs text-muted">{t(`${addresses.all.length} 个`, `${addresses.all.length} addresses`)}</span></div>
          <div className="kulo-device-address-scroll">
            {[{ label: "IPv4", ips: addresses.ipv4 }, { label: "IPv6", ips: addresses.ipv6 }, { label: t("其他", "Other"), ips: addresses.other }].map(({ label, ips }) => {
              return ips.length > 0 && <section key={label} className="kulo-device-address-group" aria-label={label}>
                <h4 className="text-xs font-medium text-muted">{label}</h4>
                {ips.map((address) => <div className="kulo-device-address-item" key={address}>
                  <code>{address}</code>
                  <Button size="sm" variant="ghost" isIconOnly aria-label={t(`复制 ${address}`, `Copy ${address}`)} onPress={() => void copy(address)}><KuloIcon name="copy" size={15} /></Button>
                </div>)}
              </section>;
            })}
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  </div>;
}

function DeviceCard({
  device,
  view,
  disabled,
  actionBusy,
  promoteCandidate,
  onRename,
  onPublicAccess,
  onRemove,
  onSetStandby,
  onUnsetStandby,
  onHandover,
  onPromote,
}: {
  device: InterconnectedDevice;
  view: DeviceInterconnectionView;
  disabled?: boolean;
  actionBusy?: boolean;
  promoteCandidate?: ClusterFailoverCandidate;
  onRename: () => void;
  onPublicAccess: () => void;
  onRemove: () => void;
  onSetStandby: () => void;
  onUnsetStandby: () => void;
  onHandover: () => void;
  onPromote?: () => void;
}) {
  useI18n();
  const isPrimary = device.kind === "local" || device.clusterRole === "primary";
  const isStandby = !isPrimary && device.clusterRole === "standby";
  const isCurrent = device.id === view.currentDeviceId;
  const deviceKind = deviceDisplayKind(device);
  const isWatch = deviceKind === "watchos";
  const companion = isWatch && device.companionDeviceId
    ? view.devices.find((candidate) => candidate.id === device.companionDeviceId)
    : undefined;
  const roleBase = isPrimary
    ? t("主机", "Host")
    : isStandby
      ? t("备用主机", "Standby host")
      : t("设备", "Device");
  const role = isCurrent ? `${roleBase} · ${t("本机", "This device")}` : roleBase;
  const canGrantStandby = Boolean(!isPrimary && !isStandby && view.canManageStandby && !view.hubError && device.status === "online" && device.warmStandbyCapable);
  const canHandover = Boolean(isStandby && view.canManageStandby && !view.hubError && device.status === "online");
  const canRevokeStandby = Boolean(isStandby && view.canManageStandby && !view.hubError);
  const canPromoteOffline = Boolean(isStandby && view.hubError && promoteCandidate?.reachable && promoteCandidate?.canPromote && onPromote);
  const canManageDevices = view.canManageHub ?? true;
  const canConfigurePublic = Boolean(view.canManagePublicAccess) && (isPrimary ||
    (deviceKind === "computer" && (device.publicRelayCapable || device.publicAccess?.enabled)));
  const publicAction = isPrimary ? t("公网直连设置", "Public connection settings") : t("公网中继设置", "Public relay settings");
  const publicStatus = device.publicAccess?.enabled && (isPrimary || device.status === "online") ? device.publicAccessStatus : undefined;
  const badge = publicAccessBadge(publicStatus, isPrimary);

  const handleMenuAction = (key: Key) => {
    if (key === "rename") onRename();
    else if (key === "public-access") onPublicAccess();
    else if (key === "set-standby") onSetStandby();
    else if (key === "unset-standby") onUnsetStandby();
    else if (key === "handover") onHandover();
    else if (key === "remove") onRemove();
  };

  return <Card className="kulo-device-card" variant="secondary" role="listitem" aria-label={device.name}>
    <Card.Header className="kulo-device-card-header">
      <div className="kulo-device-card-role">
        <span>{role}</span>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {isStandby && !view.hubError && <StandbySyncBadge syncStatus={device.syncStatus} />}
          <DeviceStatus status={device.status} />
          {badge && <Chip size="sm" variant="soft" color={badge.color}><Chip.Label>{badge.label}</Chip.Label></Chip>}
          {isWatch && device.status === "online" && <WatchConnectionBadge mode={device.connectionMode} />}
        </div>
      </div>
      <div className="kulo-device-card-identity" data-device-kind={deviceKind}>
        <div className="kulo-device-icon"><DeviceTypeIcon kind={deviceKind} size={22} /></div>
        <Card.Title className="kulo-device-card-name" title={device.name}>{device.name}</Card.Title>
        <div className="kulo-device-actions">
          {canPromoteOffline && (
            <Button size="sm" variant="primary" isDisabled={actionBusy} onPress={onPromote}>
              {t("切为主机", "Switch to host")}
            </Button>
          )}
          {(canManageDevices || canConfigurePublic || canGrantStandby || canRevokeStandby) && <Dropdown>
            <Button size="sm" isIconOnly variant="ghost" isDisabled={disabled} aria-label={t(`${device.name}操作`, `Actions for ${device.name}`)}><KuloIcon name="more" size={18} /></Button>
            <Dropdown.Popover placement="bottom end">
              <Dropdown.Menu aria-label={t(`${device.name}操作`, `Actions for ${device.name}`)} onAction={handleMenuAction}>
                {canManageDevices && <Dropdown.Item id="rename" textValue={t("重命名", "Rename")}><Label>{t("重命名", "Rename")}</Label></Dropdown.Item>}
                {canConfigurePublic && <Dropdown.Item id="public-access" textValue={publicAction}><Label>{publicAction}</Label></Dropdown.Item>}
                {canGrantStandby && <Dropdown.Item id="set-standby" textValue={t("设为备用主机", "Set as standby host")}><Label>{t("设为备用主机", "Set as standby host")}</Label></Dropdown.Item>}
                {canHandover && <Dropdown.Item id="handover" textValue={t("切换为主机", "Switch to host")}><Label>{t("切换为主机", "Switch to host")}</Label></Dropdown.Item>}
                {canRevokeStandby && <Dropdown.Item id="unset-standby" textValue={t("取消备用主机", "Remove standby role")}><Label>{t("取消备用主机", "Remove standby role")}</Label></Dropdown.Item>}
                {!isPrimary && canManageDevices && <Separator />}
                {!isPrimary && canManageDevices && <Dropdown.Item id="remove" textValue={t("移除设备", "Remove device")}><Label>{t("移除设备", "Remove device")}</Label></Dropdown.Item>}
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>}
        </div>
      </div>
    </Card.Header>
    <Card.Content>
      {device.info || isWatch ? <dl className="kulo-device-specs">
        <div><dt>{t("系统", "System")}</dt><dd>{deviceSystem(device)}</dd></div>
        {device.info?.cpu && <div><dt>{t("处理器", "Processor")}</dt><dd>{device.info.cpu}</dd></div>}
        {deviceMemory(device) && <div><dt>{t("内存", "Memory")}</dt><dd>{deviceMemory(device)}</dd></div>}
        {isWatch && device.companionDeviceId && <div className="col-span-full">
          <dt>{t("关联 iPhone", "Paired iPhone")}</dt><dd>{companion?.name ?? t("名称未知", "Name unavailable")}</dd>
        </div>}
      </dl> : <p className="text-sm text-muted">{t("等待设备信息", "Waiting for device information")}</p>}
      {device.error && <p role="alert" className="break-words text-xs text-danger">{device.error}</p>}
      {publicStatus?.state === "unreachable" && publicStatus.error && <p className="truncate text-xs text-danger" title={publicStatus.error}>{publicStatus.error}</p>}
      {isStandby && device.syncStatus?.state === "error" && device.syncStatus.error && (
        <p role="alert" className="break-words text-xs text-danger">{device.syncStatus.error}</p>
      )}
    </Card.Content>
    {!!device.info?.ips.length && <Card.Footer className="kulo-device-card-network"><DeviceAddresses device={device} /></Card.Footer>}
  </Card>;
}

export function MachinesModule({
  envs,
  entryIntent,
  onIntentHandled,
  onRoleChanged,
  clusterStatus,
  suppressHubOfflineAlert = false,
  onPromoteCandidate,
  onRequestHandover,
  connections,
  connectionsLoading = false,
  onOpenSshCredentials,
}: {
  envs: EnvNodeDescriptor[];
  entryIntent?: SettingsAssistantEntryIntent | null;
  onIntentHandled?: (id: string) => void;
  onRoleChanged?: () => Promise<void> | void;
  clusterStatus?: ClusterLocalStatusView | null;
  suppressHubOfflineAlert?: boolean;
  onPromoteCandidate?: (candidate: ClusterFailoverCandidate) => void;
  onRequestHandover?: (targetNodeId: string, targetName: string) => void;
  connections?: ConnectionWorkspaceSnapshot | null;
  connectionsLoading?: boolean;
  onOpenSshCredentials?: (action: "create" | "verify") => void;
}) {
  useI18n();
  const [view, setView] = useState<DeviceInterconnectionView>();
  const [loadingError, setLoadingError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [pushConfigRevision, setPushConfigRevision] = useState(0);
  const [joinOpen, setJoinOpen] = useState(false);
  const [publicAccessId, setPublicAccessId] = useState<string>();
  const [rename, setRename] = useState<InterconnectedDevice>();
  const [name, setName] = useState("");
  const [renameError, setRenameError] = useState<string>();
  const [confirm, setConfirm] = useState<
    | { kind: "disable" }
    | { kind: "leave" }
    | { kind: "remove"; device: InterconnectedDevice; force?: boolean }
    | { kind: "unset-standby"; device: InterconnectedDevice }
  >();
  const [confirmError, setConfirmError] = useState<string>();
  const requestRef = useRef<AbortController | null>(null);
  const viewJsonRef = useRef<string | undefined>(undefined);

  const applyView = useCallback((next: DeviceInterconnectionView) => {
    const serialized = JSON.stringify(next);
    if (serialized === viewJsonRef.current) return;
    viewJsonRef.current = serialized;
    setView(next);
  }, []);

  const refresh = useCallback(async () => {
    if (requestRef.current && !requestRef.current.signal.aborted) return;
    const controller = new AbortController();
    requestRef.current = controller;
    try {
      const next = await deviceApi.get(controller.signal);
      if (!controller.signal.aborted) {
        applyView(next);
        setLoadingError((cur) => (cur === undefined ? cur : undefined));
      }
    } catch (err) {
      if (!controller.signal.aborted) setLoadingError(err instanceof Error ? err.message : t("读取设备失败", "Failed to load devices"));
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
    }
  }, [applyView]);

  useEffect(() => {
    if (joinOpen || (busy && confirm?.kind === "leave")) return;
    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      void refresh();
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void refresh();
    }, 3_000);
    const onVisibilityChange = () => {
      if (document.visibilityState !== "hidden") void refresh();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      requestRef.current?.abort();
    };
  }, [refresh, envs, joinOpen, busy, confirm?.kind]);

  const setEnabled = async (enabled: boolean, force = false): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setActionError(undefined);
    setConfirmError(undefined);
    try {
      requestRef.current?.abort();
      const next = await deviceApi.setEnabled(enabled, force);
      requestRef.current?.abort();
      applyView(next);
      setConfirm(undefined);
      return true;
    } catch (err) {
      if (!enabled && !force && err instanceof KuloApiError && err.code === "remote_tasks_running") {
        setConfirm({ kind: "disable" });
      } else if (force) {
        setConfirmError(err instanceof Error ? err.message : t("关闭设备互联失败", "Failed to turn off device connections"));
      } else setActionError(err instanceof Error ? err.message : t("更改设备互联失败", "Failed to update device connections"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!entryIntent || entryIntent.module !== "machines" || !view) return;
    onIntentHandled?.(entryIntent.id);
    if (entryIntent.intent === "join-device" && view.role === "hub" && view.canSwitchRole) {
      setJoinOpen(true);
    } else if (entryIntent.intent === "add-device" && !view.hubError && (view.canManageHub ?? true)) {
      if (view.enabled) setAddOpen(true);
      else if (view.role === "hub") void setEnabled(true).then((ok) => { if (ok) setAddOpen(true); });
    }
  }, [entryIntent, view, onIntentHandled]);

  const leaveHost = async () => {
    if (busy || confirm?.kind !== "leave") return;
    setBusy(true);
    setConfirmError(undefined);
    try {
      await deviceApi.leave();
      setConfirm(undefined);
      requestRef.current?.abort();
      await refresh();
      await onRoleChanged?.();
      toast.success(t("已切换回独立模式", "Switched to standalone mode"));
    } catch (err) {
      setConfirmError(err instanceof Error ? err.message : t("断开连接失败", "Failed to disconnect"));
    } finally {
      setBusy(false);
    }
  };

  const handleJoined = async () => {
    setJoinOpen(false);
    requestRef.current?.abort();
    await refresh();
    await onRoleChanged?.();
  };

  const removeDevice = async () => {
    if (busy || confirm?.kind !== "remove") return;
    setBusy(true);
    setConfirmError(undefined);
    try {
      await deviceApi.remove(confirm.device.id, confirm.force);
      setPushConfigRevision(revision => revision + 1);
      setConfirm(undefined);
      requestRef.current?.abort();
      await refresh();
      toast.success(t("设备已移除", "Device removed"));
    } catch (err) {
      if (!confirm.force && err instanceof KuloApiError && err.code === "remote_tasks_running") {
        setConfirm({ ...confirm, force: true });
      } else setConfirmError(err instanceof Error ? err.message : t("移除设备失败", "Failed to remove device"));
    } finally {
      setBusy(false);
    }
  };

  const renameDevice = async () => {
    if (busy || !rename || !name.trim()) return;
    setBusy(true);
    setRenameError(undefined);
    try {
      const next = await deviceApi.rename(rename.id, name.trim());
      requestRef.current?.abort();
      applyView(next);
      setRename(undefined);
      toast.success(t(`${rename.kind === "local" ? "主机" : "设备"}已重命名`, `${rename.kind === "local" ? "Host" : "Device"} renamed`));
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : t("重命名失败", "Failed to rename"));
    } finally {
      setBusy(false);
    }
  };

  const setStandby = async (device: InterconnectedDevice, enabled: boolean) => {
    if (busy) return;
    setBusy(true);
    setActionError(undefined);
    setConfirmError(undefined);
    try {
      requestRef.current?.abort();
      const next = await deviceApi.setStandby(device.id, enabled);
      applyView(next);
      setConfirm(undefined);
      toast.success(
        enabled
          ? t(`已将「${device.name}」设为备用主机`, `${device.name} set as standby host`)
          : t(`已取消「${device.name}」的备用主机`, `Removed standby role from ${device.name}`),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("更新备用主机设置失败", "Failed to update standby host");
      if (!enabled) setConfirmError(msg);
      else setActionError(msg);
    } finally {
      setBusy(false);
    }
  };

  const isHostDevice = (device: InterconnectedDevice) =>
    device.kind === "local" || device.clusterRole === "primary" || device.clusterRole === "standby";
  const hostDevices = (view?.devices.filter(isHostDevice) ?? []).sort((a, b) => {
    const aPrimary = a.kind === "local" || a.clusterRole === "primary" ? 0 : 1;
    const bPrimary = b.kind === "local" || b.clusterRole === "primary" ? 0 : 1;
    return aPrimary - bPrimary;
  });
  const remoteDevices = view?.devices.filter((device) => !isHostDevice(device)) ?? [];
  const currentDevice = view?.devices.find((device) => device.id === view.currentDeviceId);
  const publicAccessDevice = view?.devices.find((device) => device.id === publicAccessId);
  const mode = !view?.enabled ? t("单机模式", "Standalone mode") : view.role === "joined" ? t(`已连接主机 ${view.hubName}`, `Connected to host ${view.hubName}`) : t("本机作为主机", "This device is the host");
  const renameKind = rename && (rename.kind === "local" || rename.clusterRole === "primary") ? t("主机", "Host") : t("设备", "Device");
  const error = actionError ?? loadingError;
  const failoverCandidatesById = new Map(
    (clusterStatus?.failoverOffer?.candidates ?? []).map((candidate) => [candidate.nodeId, candidate]),
  );
  const renderDevice = (device: InterconnectedDevice) => {
    const candidate = failoverCandidatesById.get(device.id);
    return (
      <DeviceCard
        key={device.id}
        device={device}
        view={view!}
        disabled={busy || Boolean(view?.hubError)}
        actionBusy={busy}
        promoteCandidate={candidate}
        onRename={() => { setRename(device); setName(device.name); setRenameError(undefined); }}
        onPublicAccess={() => setPublicAccessId(device.id)}
        onRemove={() => { setConfirm({ kind: "remove", device }); setConfirmError(undefined); }}
        onSetStandby={() => void setStandby(device, true)}
        onUnsetStandby={() => { setConfirm({ kind: "unset-standby", device }); setConfirmError(undefined); }}
        onHandover={() => onRequestHandover?.(device.id, device.name)}
        onPromote={candidate && onPromoteCandidate ? () => onPromoteCandidate(candidate) : undefined}
      />
    );
  };

  return (
    <div className="kulo-settings-form kulo-device-root">
      {error && (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content><Alert.Title>{error}</Alert.Title></Alert.Content>
          <Button size="sm" variant="tertiary" onPress={() => { setActionError(undefined); void refresh(); }}>{t("重试", "Retry")}</Button>
        </Alert>
      )}
      {!view ? (
        !loadingError && <div className="kulo-device-loading" role="status" aria-label={t("正在读取设备", "Loading devices")}>
          <Skeleton className="h-10 w-full rounded-xl" />
          <Skeleton className="h-52 w-full rounded-2xl" />
        </div>
      ) : (
        <>
          {view.hubError && !suppressHubOfflineAlert && (
            <Alert status="warning">
              <Alert.Indicator />
              <Alert.Content><Alert.Title>{view.hubError}</Alert.Title></Alert.Content>
            </Alert>
          )}
          <div className="kulo-device-toggle">
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-sm font-semibold">{view.role === "joined" ? t("设备互联", "Device connections") : t("启用设备互联", "Enable device connections")}</span>
              <span className="break-words text-xs text-muted" aria-live="polite">{mode}</span>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {view.role === "hub" && view.canSwitchRole && (
                <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => setJoinOpen(true)}>
                  {t("接入现有主机", "Join host")}
                </Button>
              )}
              {view.role === "joined" && view.canSwitchRole ? (
                <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => { setConfirm({ kind: "leave" }); setConfirmError(undefined); }}>
                  {t("断开连接", "Disconnect")}
                </Button>
              ) : (
                <Switch aria-label={t("启用设备互联", "Enable device connections")} isSelected={view.enabled} isDisabled={busy || view.role === "joined"} onChange={(enabled) => void setEnabled(enabled)}>
                  <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                </Switch>
              )}
            </div>
          </div>
          <SettingsSection title={t("主机", "Host")}>
            <div className="kulo-device-grid kulo-device-host" role="list" aria-label={t("主机列表", "Hosts")}>
              {hostDevices.map(renderDevice)}
            </div>
          </SettingsSection>
          {view.enabled && <SettingsSection title={t("设备", "Device")}>
            <div className="kulo-device-grid" role="list" aria-label={t("设备列表", "Devices")}>
              {remoteDevices.map(renderDevice)}
              {!view.hubError && (view.canManageHub ?? true) && <Card className="kulo-device-add-card" variant="transparent" role="listitem" aria-label={t("添加设备", "Add device")}>
                <Card.Content className="kulo-device-add-content">
                  <div className="kulo-device-empty-icon"><KuloIcon name="devices" size={26} /></div>
                  {remoteDevices.length === 0 && <p className="text-sm text-muted">{t("尚未添加设备", "No devices added")}</p>}
                  <Button size="sm" variant="primary" isDisabled={busy} onPress={() => setAddOpen(true)}><KuloIcon name="add" size={17} />{t("添加设备", "Add device")}</Button>
                </Card.Content>
              </Card>}
            </div>
          </SettingsSection>}
          {view.enabled && !view.hubError && (view.canManageHub ?? true) && currentDevice && currentDevice.kind !== "ssh" && deviceDisplayKind(currentDevice) === "computer" &&
            <ApnsPushSection key={`apns/${view.hubId}/${view.currentDeviceId}`} refreshRevision={pushConfigRevision} />}
          {!view.hubError && (view.canManageHub ?? true) && (!currentDevice || (currentDevice.kind !== "ssh" && deviceDisplayKind(currentDevice) === "computer")) &&
            <PushChannelsSection key={`${view.hubId}/${view.currentDeviceId}`} />}
          <AddDeviceModal
            open={addOpen}
            view={view}
            pollError={loadingError}
            connections={connections}
            connectionsLoading={connectionsLoading}
            onOpenSshCredentials={onOpenSshCredentials}
            onMobilePushSaved={() => setPushConfigRevision(revision => revision + 1)}
            onClose={() => { setAddOpen(false); setPushConfigRevision(revision => revision + 1); }}
            onRefresh={refresh}
          />
          <JoinDeviceModal open={joinOpen} onClose={() => setJoinOpen(false)} onJoined={handleJoined} />
          {view.canManagePublicAccess && publicAccessDevice && <PublicAccessModal key={publicAccessDevice.id} device={publicAccessDevice} view={view}
            onClose={() => setPublicAccessId(undefined)} onSaved={(next) => { requestRef.current?.abort(); applyView(next); }} />}
        </>
      )}
      <Modal isOpen={!!rename} onOpenChange={(open) => { if (!open && !busy) setRename(undefined); }}>
        <Modal.Backdrop isDismissable={!busy}>
          <Modal.Container placement="center" size="sm">
            <Modal.Dialog aria-label={t(`重命名${renameKind}`, `Rename ${renameKind}`)}>
              <Modal.Header><Modal.Heading>{t("重命名", "Rename ")}{renameKind}</Modal.Heading><Modal.CloseTrigger aria-label={t(`关闭重命名${renameKind}`, `Close rename ${renameKind}`)} isDisabled={busy} /></Modal.Header>
              <Modal.Body>
                <form id="kulo-device-rename" onSubmit={(event) => { event.preventDefault(); void renameDevice(); }} className="kulo-form-stack"
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
                  }}>
                  <TextField className="kulo-form-field" variant="secondary" value={name} onChange={setName} isDisabled={busy} isRequired maxLength={100} fullWidth>
                    <Label>{t(`${renameKind}名称`, `${renameKind} name`)}</Label><Input autoFocus />
                  </TextField>
                  {renameError && <Alert status="danger"><Alert.Content><Alert.Title>{renameError}</Alert.Title></Alert.Content></Alert>}
                </form>
              </Modal.Body>
              <Modal.Footer>
                <Button variant="tertiary" isDisabled={busy} onPress={() => setRename(undefined)}>{t("取消", "Cancel")}</Button>
                <Button type="submit" form="kulo-device-rename" isPending={busy} isDisabled={!name.trim() || busy}>{t("保存", "Save")}</Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      <ConfirmDialog
        open={!!confirm}
        title={
          confirm?.kind === "leave"
            ? t("断开与主机的连接？", "Disconnect from host?")
            : confirm?.kind === "disable"
              ? t("关闭设备互联？", "Turn off device connections?")
              : confirm?.kind === "unset-standby"
                ? t(`取消「${confirm.device.name}」的备用主机？`, `Remove standby role from “${confirm.device.name}”?`)
                : t(`${confirm?.kind === "remove" && confirm.force ? "中断任务并移除" : "移除"} ${confirm?.kind === "remove" ? confirm.device.name : "设备"}？`, `${confirm?.kind === "remove" && confirm.force ? "Interrupt tasks and remove" : "Remove"} ${confirm?.kind === "remove" ? confirm.device.name : "device"}?`)
        }
        description={<div className="flex flex-col gap-3">
          <p>{
            confirm?.kind === "leave"
              ? t("断开后将切换回本机独立运行模式。", "This device will return to standalone mode.")
              : confirm?.kind === "disable"
                ? t("正在执行的远程任务将被中断，已添加的设备会保留。", "Running remote tasks will be interrupted. Added devices will be kept.")
                : confirm?.kind === "unset-standby"
                  ? t("将停止同步并清除该设备上的备用数据，设备仍保留在互联列表中。", "Syncing will stop and standby data on that device will be cleared. The device stays paired.")
                  : confirm?.kind === "remove" && deviceDisplayKind(confirm.device) === "watchos"
                    ? t("将解除这只 Apple Watch 与主机的配对。", "This will unpair this Apple Watch from the host.")
                  : confirm?.kind === "remove" && confirm.force
                    ? t("这台设备上正在执行的任务将被中断，执行连接和界面访问将被撤销。", "Running tasks on this device will be interrupted. Execution connections and interface access will be revoked.")
                    : t("这台设备的执行连接和界面访问将被撤销。", "Execution connections and interface access for this device will be revoked.")
          }</p>
          {confirmError && <p role="alert" className="text-danger">{confirmError}</p>}
        </div>}
        confirmLabel={
          confirm?.kind === "leave"
            ? t("断开连接", "Disconnect")
            : confirm?.kind === "disable"
              ? t("中断任务并关闭", "Interrupt tasks and turn off")
              : confirm?.kind === "unset-standby"
                ? t("取消备用主机", "Remove standby")
                : confirm?.kind === "remove" && confirm.force
                  ? t("中断任务并移除", "Interrupt tasks and remove")
                  : t("移除设备", "Remove device")
        }
        isPending={busy}
        onCancel={() => { setConfirm(undefined); setConfirmError(undefined); }}
        onConfirm={() =>
          confirm?.kind === "leave"
            ? void leaveHost()
            : confirm?.kind === "disable"
              ? void setEnabled(false, true)
              : confirm?.kind === "unset-standby"
                ? void setStandby(confirm.device, false)
                : void removeDevice()
        }
      />
    </div>
  );
}
