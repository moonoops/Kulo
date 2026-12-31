import { useId, useRef, useState, type ReactNode } from "react";
import { Button, Popover, toast } from "@heroui/react";
import { compareReleaseSemver } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { DeviceTypeIcon, deviceDisplayKind } from "../../components/device-identity";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { deviceAddresses, errText, isPrimaryDevice } from "./device-api";
import { copyDeviceText } from "./device-clipboard";
import type { DesktopUpdaterState } from "./desktop-updater";
import {
  buildTopology, deviceTime, edgeIpFamily, hardwareModel, hopIpFamily, ipFamilyLabel, nodeRole,
  routeBaseLabel, routeLabel, standbySyncState, standbyUpgradeLabel, syncLabel, systemName,
  type DeviceBranch, type StandbySyncState,
} from "./device-topology-model";
import { TopologyLines } from "./device-topology-lines";
import { ActionMenu } from "./model-selection-fields";
import { formatPublicAccessError, publicAccessBadge } from "./public-access-modal";
import { statusChip } from "./settings-shared-utils";

type Device = P.InterconnectedDevice;
interface TopologyProps {
  view: P.DeviceInterconnectionView;
  busy: boolean;
  onAction: (device: Device, key: string) => void;
  failover?: P.ClusterFailoverOffer;
  onPromote?: (candidate: P.ClusterFailoverCandidate) => void;
  desktopUpdater?: DesktopUpdaterState;
}

function safeSemverGt(next?: string, cur?: string): boolean {
  if (!next) return false;
  if (!cur) return true;
  try {
    return compareReleaseSemver(next, cur) > 0;
  } catch {
    return false;
  }
}

function newestSemver(...versions: (string | undefined)[]): string | undefined {
  let best: string | undefined;
  for (const v of versions) {
    if (!v) continue;
    if (!best || safeSemverGt(v, best)) best = v;
  }
  return best;
}

function resolveComputerUpdateUi(
  d: Device,
  view: P.DeviceInterconnectionView,
  primary: boolean,
  canManage: boolean,
  desktopUpdater?: DesktopUpdaterState,
) {
  const isLocalCurrentDesktop = Boolean(
    primary &&
    view.currentDeviceKnown !== false &&
    d.id === view.currentDeviceId &&
    desktopUpdater?.supported &&
    desktopUpdater.status?.canAutoApply &&
    desktopUpdater.status.state !== "unconfigured",
  );
  const localSt = isLocalCurrentDesktop ? desktopUpdater!.status : undefined;
  const currentVersion = d.kuloVersion ?? localSt?.currentVersion;
  const versionLabel = currentVersion ? `v${currentVersion}` : t("未上报", "Not reported");

  const isPeerBundle = d.updateMode === "peer-bundle" || (!primary && !d.updateMode);
  const targetVersion = isPeerBundle
    ? view.hubVersion
    : newestSemver(view.latestRelease?.version, localSt?.availableVersion);
  const upgradeable = Boolean(targetVersion && safeSemverGt(targetVersion, currentVersion));
  const supportedMode = isLocalCurrentDesktop || Boolean(d.remoteUpdateCapable);
  const online = d.status === "online";

  let phaseText: string | undefined;
  let updateError: string | undefined;
  if (localSt) {
    const next = localSt.availableVersion ? ` v${localSt.availableVersion}` : "";
    if (localSt.state === "checking") phaseText = t("检查中", "Checking");
    else if (localSt.state === "downloading") {
      const pct = localSt.totalBytes && localSt.totalBytes > 0 && localSt.downloadedBytes !== undefined
        ? Math.min(100, Math.round((localSt.downloadedBytes / localSt.totalBytes) * 100))
        : undefined;
      phaseText = pct !== undefined
        ? t(`正在下载${next} (${pct}%)`, `Downloading${next} (${pct}%)`)
        : t(`正在下载${next}`, `Downloading${next}`);
    } else if (localSt.state === "verifying") phaseText = t("正在校验", "Verifying");
    else if (localSt.state === "applying") phaseText = t("正在重启", "Restarting");
    else if (localSt.state === "error") updateError = localSt.error;
    if (!updateError && desktopUpdater?.actionError) updateError = desktopUpdater.actionError;
  } else if (d.updateStatus) {
    const st = d.updateStatus;
    const next = st.targetVersion ? ` v${st.targetVersion}` : "";
    if (st.state === "checking") phaseText = t("检查中", "Checking");
    else if (st.state === "downloading") {
      const pct = st.totalBytes && st.totalBytes > 0 && st.downloadedBytes !== undefined
        ? Math.min(100, Math.round((st.downloadedBytes / st.totalBytes) * 100))
        : undefined;
      phaseText = pct !== undefined
        ? t(`正在下载${next} (${pct}%)`, `Downloading${next} (${pct}%)`)
        : t(`正在下载${next}`, `Downloading${next}`);
    } else if (st.state === "verifying") phaseText = t("正在校验", "Verifying");
    else if (st.state === "updating") phaseText = t("正在升级", "Updating");
    else if (st.state === "restarting") phaseText = t("正在重启", "Restarting");
    else if (st.state === "error") updateError = st.error;
  }

  const readyRestart = localSt?.state === "ready" && localSt.availableVersion;
  const btnLabel = readyRestart
    ? t(`重启升级至 v${localSt.availableVersion}`, `Restart to v${localSt.availableVersion}`)
    : upgradeable && targetVersion
      ? isPeerBundle
        ? t(`同步至 v${targetVersion}`, `Sync to v${targetVersion}`)
        : t(`升级至 v${targetVersion}`, `Update to v${targetVersion}`)
      : t("检查并升级", "Check & update");

  const canAct = online && canManage && !view.hubError && supportedMode;
  return {
    versionLabel,
    phaseText,
    updateError,
    btnLabel,
    canTriggerInline: canAct && !phaseText && Boolean(readyRestart || upgradeable),
    canTriggerMenu: canAct && !phaseText,
  };
}

const glyph = (d: Device, size: number) => <DeviceTypeIcon kind={deviceDisplayKind(d)} size={size} formFactor={d.info?.formFactor} />;

function Presence({ device }: { device: Device }) {
  const s = device.status;
  return <span className="kulo-node-status" data-status={s}>
    <span className="kulo-device-presence-dot" aria-hidden="true" data-online={s === "online"} />
    {s === "online" ? t("在线", "Online") : s === "pending" ? t("等待接入", "Pending") : t("离线", "Offline")}
  </span>;
}

function DeviceAddresses({ device }: { device: P.InterconnectedDevice }) {
  useI18n();
  const { all, ipv4, ipv6, other } = deviceAddresses(device.info?.ips ?? []);
  const n = all.length;
  if (!n) return null;
  const groups = [["IPv4", ipv4], ["IPv6", ipv6], [t("其他", "Other"), other]] as const;
  const copyIp = (a: string) => void copyDeviceText(a).then(
    () => toast.success(t("IP 地址已复制", "IP address copied")),
    (e) => toast.danger(errText(e, t("复制失败", "Failed to copy"))),
  );
  if (n === 1) return (
    <div className="flex min-w-0 items-center justify-end gap-1 -mr-2">
      <span className="truncate text-sm tabular-nums" title={all[0]}>{all[0]}</span>
      <Button size="sm" variant="ghost" isIconOnly className="shrink-0"
        aria-label={t("复制 " + all[0], "Copy " + all[0])} onPress={() => copyIp(all[0]!)}>
        <KuloIcon name="copy" size={15} />
      </Button>
    </div>
  );
  return (
    <div className="flex min-w-0 items-center justify-end -mr-2">
      <Popover>
        <Button size="sm" variant="ghost" className="min-w-0 max-w-full px-2"
          aria-label={t(`查看${device.name}的全部 ${n} 个 IP 地址`, `View all ${n} IP addresses for ${device.name}`)}>
          <span className="truncate tabular-nums">{all[0]}</span>
          <span className="shrink-0 text-muted tabular-nums">+{n - 1}</span>
          <KuloIcon name="chevron-down" size={14} />
        </Button>
        <Popover.Content placement="bottom end" className="w-[min(360px,calc(100vw-24px))]">
          <Popover.Dialog className="flex max-h-[inherit] flex-col">
            <div className="flex shrink-0 items-center justify-between gap-4 pb-3">
              <Popover.Heading>{t("IP 地址", "IP addresses")}</Popover.Heading>
              <span className="text-xs text-muted">{t(`${n} 个`, `${n} addresses`)}</span>
            </div>
            <div className="kulo-device-address-scroll flex flex-col gap-3">
              {groups.map(([label, ips]) => ips.length > 0 && (
                <section key={label} aria-label={label}>
                  <h4 className="mb-1 text-xs font-medium text-muted">{label}</h4>
                  {ips.map((a) => (
                    <div className="flex items-center gap-2 py-1" key={a}>
                      <code className="min-w-0 flex-1 break-all text-sm">{a}</code>
                      <Button size="sm" variant="ghost" isIconOnly aria-label={t(`复制 ${a}`, `Copy ${a}`)} onPress={() => copyIp(a)}>
                        <KuloIcon name="copy" size={15} />
                      </Button>
                    </div>
                  ))}
                </section>
              ))}
            </div>
          </Popover.Dialog>
        </Popover.Content>
      </Popover>
    </div>
  );
}

function DeviceDetails({ view, busy, onAction, onPromote, failover, desktopUpdater, device: d, path }: TopologyProps & { device: Device; path: Device[] }) {
  const { info } = d;
  const kind = deviceDisplayKind(d);
  const isComputer = kind === "computer";
  const primary = isPrimaryDevice(d);
  const standby = !primary && d.clusterRole === "standby";
  const online = d.status === "online";
  const upgrade = d.standbyUpgrade;
  const upgrading = !!upgrade && upgrade.phase !== "failed" && upgrade.phase !== "cancelled";
  const candidate = standby && !upgrading && view.hubError ? failover?.candidates.find((c) => c.nodeId === d.id && c.canPromote && c.reachable) : undefined;
  const canStandby = Boolean(view.canManageStandby && !view.hubError && !upgrading);
  const canManage = view.canManageHub ?? true;
  const updateUi = isComputer ? resolveComputerUpdateUi(d, view, primary, canManage && !upgrading, desktopUpdater) : undefined;
  const canUpgrade = view.enabled && canStandby && !primary && !standby && isComputer && !d.warmStandbyCapable && !updateUi?.phaseText;
  const reconnectSsh = canUpgrade && !d.standbyUpgradeCapable && canManage && view.sshSupported !== false && d.kind === "reverse-ws" &&
    !d.sshConnectionId && !d.sshConfigHost && info?.platform.toLowerCase() === "linux" &&
    (!d.updateMode || d.updateMode === "unknown" || d.updateMode === "peer-bundle");
  const autoIpv6 = primary && !d.publicAccess && d.publicAccessStatus?.autoIpv6 === true;
  const canPublic = Boolean(view.canManagePublicAccess) && (primary || (isComputer && (d.publicRelayCapable || d.voiceEdgeCapable || d.publicAccess?.enabled)));
  const pubSt = (d.publicAccess?.enabled || autoIpv6) && (primary || online) ? d.publicAccessStatus : undefined;
  const badge = publicAccessBadge(pubSt, primary, d.publicAccess);
  const syncSt = standbySyncState(d, view);
  const baseItems: Array<{ id: string; label: string; separatorBefore?: boolean }> = [
    ...(canManage ? [{ id: "rename", label: t("重命名", "Rename") }] : []),
    ...(updateUi?.canTriggerMenu ? [{ id: "update", label: updateUi.btnLabel }] : []),
    ...(canPublic ? [{ id: "public-access", label: primary ? t("公网直连设置", "Public connection settings") : t("公网中继设置", "Public relay settings") }] : []),
    ...(canUpgrade && online && d.standbyUpgradeCapable ? [{ id: "upgrade-standby", label: upgrade?.phase === "failed"
      ? t("重试升级为备用主机", "Retry standby upgrade") : t("升级为备用主机", "Upgrade to standby host") }] : []),
    ...(reconnectSsh ? [{ id: "reconnect-ssh", label: t("通过 SSH 重新接入", "Pair again via SSH") }] : []),
    ...(!primary && !standby && canStandby && online && d.warmStandbyCapable ? [{ id: "set-standby", label: t("设为备用主机", "Set as standby host") }] : []),
    ...(standby && canStandby && online ? [{ id: "handover", label: t("切换为主机", "Switch to host") }] : []),
    ...(standby && canStandby ? [{ id: "unset-standby", label: t("取消备用主机", "Remove standby role") }] : []),
  ];
  const menuItems = baseItems.length && !primary && canManage && !upgrading
    ? [...baseItems, { id: "remove", label: t("移除设备", "Remove device"), separatorBefore: true }] : baseItems;
  const paired = kind === "watchos" && d.companionDeviceId ? view.devices.find((x) => x.id === d.companionDeviceId) : undefined;
  const model = hardwareModel(d);
  const unavailable = t("未上报", "Not reported");
  const role = nodeRole(d, view);
  const versionCell = updateUi && (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <span className="tabular-nums">{updateUi.versionLabel}</span>
      {updateUi.phaseText ? (
        <span className="text-xs text-muted">{updateUi.phaseText}</span>
      ) : updateUi.canTriggerInline ? (
        <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => onAction(d, "update")}>
          {updateUi.btnLabel}
        </Button>
      ) : null}
    </div>
  );
  const connBase = routeLabel(d, view);
  const connText = connBase && d.transportRoute === "relay" && d.relayIpFamily && path.length <= 2
    ? `${connBase} · ${t("中继回程", "Relay backhaul")} ${ipFamilyLabel(d.relayIpFamily)}`
    : connBase;
  const specs: [string, ReactNode][] = [
    [t("备用主机", "Standby host"), upgrade && !view.hubError && upgrade.phase !== "failed" && (
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span role="status">{standbyUpgradeLabel(upgrade.phase)}</span>
        {upgrading && upgrade.phase !== "switching" && view.canManageStandby && (
          <Button size="sm" variant="tertiary" isDisabled={busy} onPress={() => onAction(d, "cancel-standby-upgrade")}
            aria-label={t(`取消升级「${d.name}」`, `Cancel upgrade for ${d.name}`)}>
            {t("取消升级", "Cancel upgrade")}
          </Button>
        )}
      </div>
    )],
    [t("最后在线", "Last online"), <span className="tabular-nums">{online && !d.lastSeenAt ? t("当前在线", "Online now") : deviceTime(d.lastSeenAt)}</span>],
    [t("设备型号", "Model"), model ? <span title={model.code}>{model.label}</span> : unavailable],
    [t("操作系统", "OS"), systemName(d) || unavailable],
    [t("Kulo 版本", "Kulo version"), isComputer ? versionCell : undefined],
    [t("处理器", "Processor"), info?.cpu !== model?.code && info?.cpu],
    [t("架构", "Architecture"), info?.arch],
    [t("内存", "Memory"), info && info.memoryBytes > 0 && Math.round(info.memoryBytes / 1024 ** 3 * 10) / 10 + " GB"],
    [t("连接方式", "Connection"), connText],
    [t("接入方式", "Paired via"), d.kind === "ssh" && "SSH"],
    [t("关联 iPhone", "Paired iPhone"), paired?.name],
    [t("同步状态", "Sync status"), syncSt && <span role="status" className={syncSt === "error" ? "text-danger" : undefined}>{syncLabel(syncSt)}</span>],
    [t("上次同步", "Last sync"), standby && !!d.syncStatus?.syncedAt && <span className="tabular-nums">{deviceTime(d.syncStatus.syncedAt)}</span>],
    [t("公网入口", "Public access"), badge && statusChip(badge.label, badge.color)],
    [online ? t("IP 地址", "IP addresses") : t("上次 IP", "Last IP"), !!info?.ips.length && <DeviceAddresses device={d} />],
  ];
  return (
    <>
      <div className="kulo-device-detail-head">
        {glyph(d, 32)}
        <div className="min-w-0">
          <h3 className="kulo-group-title break-words">{d.name}</h3>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted"><Presence device={d} />{role}</div>
        </div>
        {menuItems.length > 0 && <ActionMenu ariaLabel={t(d.name + "操作", "Actions for " + d.name)} icon="more"
          disabled={busy || Boolean(view.hubError)} items={menuItems} onAction={(key) => onAction(d, key)} />}
      </div>
      {candidate && onPromote && (
        <Button variant="primary" isDisabled={busy} onPress={() => onPromote(candidate)}>{t("切为主机", "Switch to host")}</Button>
      )}
      {!view.hubError && upgrade?.phase === "failed" && (
        <p role="alert" className="break-words text-xs text-danger">{standbyUpgradeLabel(upgrade.phase)}{upgrade.error}</p>
      )}
      <dl className="kulo-device-specs">
        {specs.map(([label, value]) => value ? <div key={label}><dt>{label}</dt><dd>{value}</dd></div> : null)}
      </dl>
      {[d.error, isComputer && updateUi?.updateError, syncSt === "error" && d.syncStatus?.error,
        !autoIpv6 && pubSt?.state === "unreachable" && formatPublicAccessError(pubSt.error)].map((msg, i) => (
        msg && <p key={i} role="alert" className="break-words text-xs text-danger">{msg}</p>
      ))}
      {autoIpv6 && pubSt?.state === "unreachable" && pubSt.error && (
        <p role="status" className="break-words text-xs text-muted">{formatPublicAccessError(pubSt.error)}</p>
      )}
      {path.length > 2 && <div className="kulo-device-hops">
        <h4 className="text-sm text-muted">{t("连接路径", "Connection path")}</h4>
        <ol>{path.map((item, idx) => {
          const fam = idx > 0 ? hopIpFamily(path, idx, view) : undefined;
          const famLabel = ipFamilyLabel(fam);
          return (
            <li key={item.id}>
              {glyph(item, 20)}<span className="min-w-0 break-words">{item.name}</span>
              {famLabel && <span className="kulo-topology-ip-badge" data-family={fam}>{famLabel}</span>}
            </li>
          );
        })}</ol>
      </div>}
    </>
  );
}

interface TreeContext {
  view: P.DeviceInterconnectionView;
  selected: Device;
  path: Device[];
  detailsId: string;
  select: (id: string) => void;
}

function DeviceNode({ device: d, ctx, sync, childrenBranches }: { device: Device; ctx: TreeContext; sync?: StandbySyncState; childrenBranches?: DeviceBranch[] }) {
  const description = useId();
  const { selected, view } = ctx;
  const role = nodeRole(d, view);
  const seen = d.status === "offline" && d.lastSeenAt && t("最后在线 ", "Last online ") + deviceTime(d.lastSeenAt, true);
  const subtitle = role || seen || systemName(d) || t("设备", "Device");
  const link = routeLabel(d, view, childrenBranches);
  return (
    <div role="listitem" aria-label={d.name} className="kulo-topology-node" data-selected={selected === d} data-state={d.status}>
      {glyph(d, 26)}
      <div id={description} className="min-w-0">
        {link && <span className="sr-only">{link}</span>}
        <div className="kulo-node-name" title={d.name}>{d.name}</div>
        <div className="kulo-node-meta">
          <span className="truncate" title={subtitle}>{subtitle}</span>
          <Presence device={d} />
        </div>
        {sync && <span className="sr-only">{t("同步状态", "Sync status")} {syncLabel(sync)}</span>}
      </div>
      <Button variant="ghost" className="kulo-topology-select" aria-label={t("查看" + d.name + "详情", "View details for " + d.name)}
        aria-describedby={description} aria-pressed={selected === d} aria-controls={ctx.detailsId} onPress={() => ctx.select(d.id)} />
    </div>
  );
}

function Branches({ nodes, ctx }: { nodes: DeviceBranch[]; ctx: TreeContext }) {
  return <div className="kulo-topology-branches">
    {nodes.map(({ device, children }) => {
      const sync = standbySyncState(device, ctx.view);
      const baseRoute = routeBaseLabel(device, ctx.view);
      const ipFam = edgeIpFamily(device, ctx.view, children);
      const ipLabel = ipFamilyLabel(ipFam);
      return (
        <div key={device.id} className="kulo-topology-branch" data-active={ctx.path.includes(device)} data-sync={sync}
          data-connected={device.status === "online" && !ctx.view.hubError && ctx.view.enabled}>
          <div className="kulo-topology-edge" aria-hidden="true">
            <span className="kulo-topology-edge-label">
              <span>{baseRoute}</span>
              {ipLabel && <span className="kulo-topology-ip-badge" data-family={ipFam}>{ipLabel}</span>}
            </span>
            {sync && <span className="kulo-topology-sync">
              <KuloIcon name={sync === "synced" ? "check-circle" : sync === "error" ? "error" : "refresh"} size={14} />
              {syncLabel(sync)}
            </span>}
          </div>
          <DeviceNode device={device} ctx={ctx} sync={sync} childrenBranches={children} />
          {children.length > 0 && <Branches nodes={children} ctx={ctx} />}
        </div>
      );
    })}
  </div>;
}

export function DeviceTopology(props: TopologyProps) {
  useI18n();
  const { view } = props;
  const [id, select] = useState<string>();
  const detailsId = useId();
  const inspector = useRef<HTMLDivElement>(null);
  const { primary, selected, branches, path } = buildTopology(view, id);
  if (!selected) return <p className="text-sm text-muted">{t("暂无设备信息", "Device information unavailable")}</p>;
  const graph = branches.length > 0 && (!!primary || branches.length > 1);
  function selectDevice(next: string) {
    select(next);
    requestAnimationFrame(() => {
      const details = inspector.current;
      const plot = details?.previousElementSibling;
      if (details && plot && details.getBoundingClientRect().top >= plot.getBoundingClientRect().bottom) {
        details.scrollIntoView?.({ block: "nearest" });
      }
    });
  }
  const ctx: TreeContext = { view, selected, path, detailsId, select: selectDevice };
  return <div className="kulo-device-topology" data-single={!graph}>
    {graph && <div role="list" className="kulo-topology-plot" aria-label={t("设备列表", "Devices")} data-tree={!!primary && view.enabled}>
      {primary && view.enabled && <TopologyLines />}
      {primary && <div className="kulo-topology-host"><DeviceNode device={primary} ctx={ctx} /></div>}
      <Branches nodes={branches} ctx={ctx} />
    </div>}
    <div className="kulo-topology-inspector" role="region" aria-label={t("设备详情", "Device details")} ref={inspector} id={detailsId}>
      <DeviceDetails {...props} key={selected.id} device={selected} path={path} />
    </div>
  </div>;
}
