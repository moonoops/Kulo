import { useId, useRef, useState, type ReactNode } from "react";
import { Button, Popover, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { DeviceTypeIcon, deviceDisplayKind } from "../../components/device-identity";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { deviceAddresses, errText, isPrimaryDevice } from "./device-api";
import { copyDeviceText } from "./device-clipboard";
import { buildTopology, deviceTime, hardwareModel, nodeRole, routeLabel, syncLabel, systemName, type DeviceBranch } from "./device-topology-model";
import { TopologyLines } from "./device-topology-lines";
import { ActionMenu } from "./model-selection-fields";
import { publicAccessBadge } from "./public-access-modal";
import { statusChip } from "./settings-shared-utils";

type Device = P.InterconnectedDevice;
interface TopologyProps {
  view: P.DeviceInterconnectionView;
  busy: boolean;
  onAction: (device: Device, key: string) => void;
  failover?: P.ClusterFailoverOffer;
  onPromote?: (candidate: P.ClusterFailoverCandidate) => void;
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
  const { all, preview, ipv4, ipv6, other } = deviceAddresses(device.info?.ips ?? []);
  const n = all.length;
  if (!n) return null;
  const groups = [["IPv4", ipv4], ["IPv6", ipv6], [t("其他", "Other"), other]] as const;
  const copyIp = (a: string) => void copyDeviceText(a).then(
    () => toast.success(t("IP 地址已复制", "IP address copied")),
    (e) => toast.danger(errText(e, t("复制失败", "Failed to copy"))),
  );
  if (n === 1) return (
    <div className="flex min-w-0 items-center justify-end gap-1">
      <code className="min-w-0 break-all text-xs">{all[0]}</code>
      <Button size="sm" variant="ghost" isIconOnly aria-label={t("复制 " + all[0], "Copy " + all[0])} onPress={() => copyIp(all[0]!)}>
        <KuloIcon name="copy" size={15} />
      </Button>
    </div>
  );
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <div className="flex min-w-0 flex-col gap-1" aria-label={t("常用 IP 地址", "Common IP addresses")}>
        {preview.map((a) => <code key={a} className="min-w-0 break-all text-xs">{a}</code>)}
      </div>
      <Popover>
        <Button size="sm" variant="ghost" className="ml-auto px-2 text-sm"
          aria-label={t(`查看${device.name}的全部 ${n} 个 IP 地址`, `View all ${n} IP addresses for ${device.name}`)}>
          {t(`全部 ${n} 个`, `All ${n}`)}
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
                      <code className="min-w-0 flex-1 break-all text-xs">{a}</code>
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

function DeviceDetails({ view, busy, onAction, onPromote, failover, device: d, path }: TopologyProps & { device: Device; path: Device[] }) {
  const { info } = d;
  const kind = deviceDisplayKind(d);
  const primary = isPrimaryDevice(d);
  const standby = !primary && d.clusterRole === "standby";
  const online = d.status === "online";
  const candidate = standby && view.hubError ? failover?.candidates.find((c) => c.nodeId === d.id && c.canPromote && c.reachable) : undefined;
  const canStandby = Boolean(view.canManageStandby && !view.hubError);
  const canManage = view.canManageHub ?? true;
  const canPublic = Boolean(view.canManagePublicAccess) && (primary || (kind === "computer" && (d.publicRelayCapable || d.publicAccess?.enabled)));
  const pubSt = d.publicAccess?.enabled && (primary || online) ? d.publicAccessStatus : undefined;
  const badge = publicAccessBadge(pubSt, primary);
  const syncSt = standby && !view.hubError ? d.syncStatus?.state : undefined;
  const baseItems: Array<{ id: string; label: string; separatorBefore?: boolean }> = [
    ...(canManage ? [{ id: "rename", label: t("重命名", "Rename") }] : []),
    ...(canPublic ? [{ id: "public-access", label: primary ? t("公网直连设置", "Public connection settings") : t("公网中继设置", "Public relay settings") }] : []),
    ...(!primary && !standby && canStandby && online && d.warmStandbyCapable ? [{ id: "set-standby", label: t("设为备用主机", "Set as standby host") }] : []),
    ...(standby && canStandby && online ? [{ id: "handover", label: t("切换为主机", "Switch to host") }] : []),
    ...(standby && canStandby ? [{ id: "unset-standby", label: t("取消备用主机", "Remove standby role") }] : []),
  ];
  const menuItems = baseItems.length && !primary && canManage
    ? [...baseItems, { id: "remove", label: t("移除设备", "Remove device"), separatorBefore: true }] : baseItems;
  const paired = kind === "watchos" && d.companionDeviceId ? view.devices.find((x) => x.id === d.companionDeviceId) : undefined;
  const model = hardwareModel(d);
  const unavailable = t("未上报", "Not reported");
  const role = nodeRole(d, view);
  const specs: [string, ReactNode][] = [
    [t("设备型号", "Model"), model ? <span title={model.code}>{model.label}</span> : unavailable],
    [t("操作系统", "OS"), systemName(d) || unavailable],
    [t("处理器", "Processor"), info?.cpu !== model?.code && info?.cpu],
    [t("架构", "Architecture"), info?.arch],
    [t("内存", "Memory"), info && info.memoryBytes > 0 && Math.round(info.memoryBytes / 1024 ** 3 * 10) / 10 + " GB"],
    [t("连接方式", "Connection"), routeLabel(d, view)],
    [t("接入方式", "Paired via"), d.kind === "ssh" && "SSH"],
    [t("关联 iPhone", "Paired iPhone"), paired?.name],
    [t("同步状态", "Sync status"), syncSt && syncLabel(syncSt)],
    [t("上次同步", "Last sync"), standby && !!d.syncStatus?.syncedAt && deviceTime(d.syncStatus.syncedAt)],
    [t("公网入口", "Public access"), badge && statusChip(badge.label, badge.color)],
    [online ? t("IP 地址", "IP addresses") : t("上次 IP", "Last IP"), !!info?.ips.length && <DeviceAddresses device={d} />],
  ];
  return (
    <>
      <div className="kulo-device-detail-head">
        {glyph(d, 36)}
        <div className="min-w-0">
          <h3 className="break-words text-lg font-semibold">{d.name}</h3>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted"><Presence device={d} />{role}</div>
        </div>
        {menuItems.length > 0 && <ActionMenu ariaLabel={t(d.name + "操作", "Actions for " + d.name)} icon="more"
          disabled={busy || Boolean(view.hubError)} items={menuItems} onAction={(key) => onAction(d, key)} />}
      </div>
      {candidate && onPromote && (
        <Button variant="primary" isDisabled={busy} onPress={() => onPromote(candidate)}>{t("切为主机", "Switch to host")}</Button>
      )}
      <div className="kulo-device-last">
        <span className="text-xs text-muted">{t("最后在线", "Last online")}</span>
        <span className="text-sm tabular-nums">{online && !d.lastSeenAt ? t("当前在线", "Online now") : deviceTime(d.lastSeenAt)}</span>
      </div>
      <dl className="kulo-device-specs">
        {specs.map(([label, value]) => value ? <div key={label}><dt>{label}</dt><dd>{value}</dd></div> : null)}
      </dl>
      {[d.error, standby && d.syncStatus?.state === "error" && d.syncStatus.error,
        pubSt?.state === "unreachable" && pubSt.error].map((msg, i) => (
        msg && <p key={i} role="alert" className="break-words text-xs text-danger">{msg}</p>
      ))}
      {path.length > 2 && <div className="kulo-device-hops">
        <h4 className="text-xs text-muted">{t("连接路径", "Connection path")}</h4>
        <ol>{path.map((item) => <li key={item.id}>
          {glyph(item, 20)}<span className="min-w-0 break-words">{item.name}</span>
        </li>)}</ol>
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

function DeviceNode({ device: d, ctx }: { device: Device; ctx: TreeContext }) {
  const description = useId();
  const { selected, view } = ctx;
  const role = nodeRole(d, view);
  const sync = !view.hubError && d.clusterRole === "standby" && d.syncStatus?.state;
  const seen = d.status === "offline" && d.lastSeenAt && t("最后在线 ", "Last online ") + deviceTime(d.lastSeenAt, true);
  const subtitle = role || seen || systemName(d) || t("设备", "Device");
  const link = routeLabel(d, view);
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
        {sync && <div className={sync === "error" ? "text-xs text-danger" : "text-xs text-muted"}>{syncLabel(sync)}</div>}
      </div>
      <Button variant="ghost" className="kulo-topology-select" aria-label={t("查看" + d.name + "详情", "View details for " + d.name)}
        aria-describedby={description} aria-pressed={selected === d} aria-controls={ctx.detailsId} onPress={() => ctx.select(d.id)} />
    </div>
  );
}

function Branches({ nodes, ctx }: { nodes: DeviceBranch[]; ctx: TreeContext }) {
  return <div className="kulo-topology-branches">
    {nodes.map(({ device, children }) => (
      <div key={device.id} className="kulo-topology-branch" data-active={ctx.path.includes(device)}
        data-connected={device.status === "online" && !ctx.view.hubError && ctx.view.enabled}>
        <div className="kulo-topology-edge"><span>{routeLabel(device, ctx.view)}</span></div>
        <DeviceNode device={device} ctx={ctx} />
        {children.length > 0 && <Branches nodes={children} ctx={ctx} />}
      </div>
    ))}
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
