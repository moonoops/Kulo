import { useEffect, useRef, useState, type Key, type ReactNode } from "react";
import { Button, Card, Chip, Dropdown, Label, Popover, Separator, Skeleton, Switch, TextArea, TextField, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { DeviceTypeIcon, WatchConnectionBadge, deviceDisplayKind } from "../../components/device-identity";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useWorkspaceSnapshot } from "../../lib/async-hooks";
import { AddDeviceModal } from "./add-device-modal";
import { ApnsPushSection } from "./apns-push-section";
import { deviceAddresses } from "./device-addresses";
import { deviceApi, errText, guardImeEnter, isPrimaryDevice } from "./device-api";
import { copyDeviceText } from "./device-clipboard";
import { PublicAccessModal, publicAccessBadge } from "./public-access-modal";
import { PushChannelsSection } from "./push-channels-section";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import { SettingsSection } from "./settings-layout";
import { actionBtn, focusLater, FormField, modalFooter, onSubmitForm, statusChip, useKeyedAction } from "./settings-shared-utils";
import "./device-interconnection.css";

const OS_NAMES: Record<string, string> = {
  darwin: "macOS", macos: "macOS", win32: "Windows", windows: "Windows",
  linux: "Linux", android: "Android", ios: "iOS",
};
const isCode = (e: unknown, code: string) => e instanceof KuloApiError && e.code === code;
const statusLabel = (s: P.InterconnectedDevice["status"]) =>
  s === "online" ? t("在线", "Online") : s === "pending" ? t("等待接入", "Awaiting connection") : t("离线", "Offline");
const syncChip = (s: string) =>
  s === "synced" ? statusChip(t("已同步", "Synced"), "success")
    : s === "error" ? statusChip(t("同步异常", "Sync error"), "danger") : statusChip(t("同步中", "Syncing"), "default");
const deviceSystem = (d: P.InterconnectedDevice) =>
  deviceDisplayKind(d) === "watchos" ? ["watchOS", d.info?.arch].filter(Boolean).join(" · ")
    : d.info ? [OS_NAMES[d.info.platform.toLowerCase()] ?? d.info.platform, d.info.arch].filter(Boolean).join(" · ") : "";
const deviceMemory = (d: P.InterconnectedDevice) =>
  d.info && d.info.memoryBytes > 0 ? `${Math.round((d.info.memoryBytes / 1024 ** 3) * 10) / 10} GB` : "";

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
  return (
    <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1" aria-label={t("常用 IP 地址", "Common IP addresses")}>
        {preview.map((a) => <code className="break-words text-xs text-muted" key={a}>{a}</code>)}
      </div>
      <Popover>
        <Button
          size="sm" variant="ghost" className="ml-auto px-2 text-sm"
          aria-label={t(`查看${device.name}的全部 ${n} 个 IP 地址`, `View all ${n} IP addresses for ${device.name}`)}
        >
          {n > 2 ? t(`全部 ${n} 个`, `All ${n}`) : t("查看地址", "View addresses")}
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
                      <code className="min-w-0 flex-1 break-words text-xs">{a}</code>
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

function JoinDeviceModal({ open, onClose, onJoined }: { open: boolean; onClose: () => void; onJoined: () => Promise<void> | void }) {
  useI18n();
  const [st, setSt] = useState<{ input: string; busy: boolean; force: boolean; error?: string }>({ input: "", busy: false, force: false });
  const reqRef = useRef<AbortController | null>(null);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const { input, busy, force, error } = st;
  const upd = (p: Partial<typeof st>) => setSt((c) => ({ ...c, ...p }));
  useEffect(() => { if (open) setSt({ input: "", busy: false, force: false }); }, [open]);
  useEffect(() => () => reqRef.current?.abort(), []);
  const close = () => {
    if (busy) return;
    reqRef.current?.abort();
    onClose();
  };
  const submit = async (f: boolean) => {
    const cmd = input.trim();
    if (busy || !cmd) return;
    upd({ busy: true, error: undefined });
    const ctrl = (reqRef.current = new AbortController());
    try {
      await deviceApi.join(cmd, f, undefined, ctrl.signal);
      if (ctrl.signal.aborted) return;
      upd({ input: "" });
      toast.success(t("已接入主机", "Joined host"));
      await onJoined();
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const needForce = !f && isCode(err, "local_tasks_running");
      upd({ force: needForce || force, error: needForce ? (err as Error).message : errText(err, t("接入主机失败", "Failed to join host")) });
      focusLater(() => areaRef.current?.focus());
    } finally { if (!ctrl.signal.aborted) upd({ busy: false }); }
  };
  return (
    <AppModal
      open={open} onClose={close} busy={busy} size="md"
      title={t("接入现有主机", "Join host")} closeLabel={t("关闭接入现有主机", "Close join host")}
      footer={
        <>
          <Button variant="tertiary" isDisabled={busy} onPress={close}>{t("取消", "Cancel")}</Button>
          <Button type="submit" form="kulo-device-join" variant={force ? "danger" : "primary"} isPending={busy} isDisabled={!input.trim()}>
            {busy ? t("正在接入", "Joining host") : force ? t("停止本地任务并接入", "Stop local tasks and join") : t("接入主机", "Join host")}
          </Button>
        </>
      }
    >
      <form id="kulo-device-join" className="kulo-form-stack" onSubmit={onSubmitForm(() => submit(force))}>
        <TextField
          className="kulo-form-field" variant="secondary" fullWidth isRequired isReadOnly={busy}
          value={input} onChange={(v) => upd({ input: v, force: false, error: undefined })}
        >
          <Label>{t("接入命令", "Connection command")}</Label>
          <TextArea
            ref={areaRef} className="scrollbar resize-y" rows={4} autoFocus autoCapitalize="off" autoCorrect="off" spellCheck={false}
            placeholder="curl -fsSL 'http://192.168.1.10:7788/connect/install.sh' | sh -s -- ..."
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void submit(force);
              }
            }}
          />
        </TextField>
        {error && <StatusAlert status={force ? "warning" : "danger"} title={error} />}
      </form>
    </AppModal>
  );
}

function DeviceCard({ d, view, busy, onAction, onPromote }: {
  d: P.InterconnectedDevice; view: P.DeviceInterconnectionView; busy: boolean;
  onAction: (key: string) => void; onPromote?: () => void;
}) {
  useI18n();
  const { info } = d;
  const primary = isPrimaryDevice(d);
  const standby = !primary && d.clusterRole === "standby";
  const online = d.status === "online";
  const kind = deviceDisplayKind(d);
  const isWatch = kind === "watchos";
  const role = primary ? t("主机", "Host") : standby ? t("备用主机", "Standby host") : t("设备", "Device");
  const canStandby = Boolean(view.canManageStandby && !view.hubError);
  const canManage = view.canManageHub ?? true;
  const canPublic = Boolean(view.canManagePublicAccess) && (primary || (kind === "computer" && (d.publicRelayCapable || d.publicAccess?.enabled)));
  const pubSt = d.publicAccess?.enabled && (primary || online) ? d.publicAccessStatus : undefined;
  const badge = publicAccessBadge(pubSt, primary);
  const syncSt = standby && !view.hubError ? d.syncStatus?.state : undefined;
  const items = [
    canManage && ["rename", t("重命名", "Rename")],
    canPublic && ["public-access", primary ? t("公网直连设置", "Public connection settings") : t("公网中继设置", "Public relay settings")],
    !primary && !standby && canStandby && online && d.warmStandbyCapable && ["set-standby", t("设为备用主机", "Set as standby host")],
    standby && canStandby && online && ["handover", t("切换为主机", "Switch to host")],
    standby && canStandby && ["unset-standby", t("取消备用主机", "Remove standby role")],
  ].filter((x): x is [string, string] => Boolean(x));
  const mem = deviceMemory(d);
  const specs = [
    [t("系统", "System"), deviceSystem(d)],
    info?.cpu && [t("处理器", "Processor"), info.cpu],
    mem && [t("内存", "Memory"), mem],
    isWatch && d.companionDeviceId && [
      t("关联 iPhone", "Paired iPhone"),
      view.devices.find((c) => c.id === d.companionDeviceId)?.name ?? t("名称未知", "Name unavailable"),
      "col-span-full",
    ],
  ].filter((x): x is string[] => Boolean(x));
  const actionsLabel = t(`${d.name}操作`, `Actions for ${d.name}`);
  const remLabel = t("移除设备", "Remove device");

  return (
    <Card
      className="kulo-device-card min-w-0 gap-4 rounded-(--kulo-card-radius) border border-(--kulo-card-edge) p-4 shadow-none"
      variant="secondary" role="listitem" aria-label={d.name}
    >
      <Card.Header className="flex flex-col gap-3">
        <div className="flex min-h-6 items-center justify-between gap-3 text-xs text-muted">
          <span>{d.id === view.currentDeviceId ? `${role} · ${t("本机", "This device")}` : role}</span>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {syncSt && syncChip(syncSt)}
            <Chip
              className="gap-1 px-2 whitespace-nowrap" size="sm" variant="soft"
              color={online ? "success" : d.status === "pending" ? "warning" : "default"}
            >
              <span className="size-[5px] shrink-0 rounded-full bg-current" aria-hidden="true" />
              <Chip.Label>{statusLabel(d.status)}</Chip.Label>
            </Chip>
            {badge && statusChip(badge.label, badge.color)}
            {isWatch && online && <WatchConnectionBadge mode={d.connectionMode} />}
          </div>
        </div>
        <div className="kulo-device-card-identity" data-device-kind={kind}>
          <div className="kulo-device-icon grid size-9 shrink-0 place-items-center rounded-[10px] bg-surface text-muted">
            <DeviceTypeIcon kind={kind} size={22} />
          </div>
          <Card.Title className="kulo-device-card-name" title={d.name}>{d.name}</Card.Title>
          <div className="flex items-center gap-1">
            {onPromote && actionBtn(t("切为主机", "Switch to host"), onPromote, { variant: "primary", isDisabled: busy })}
            {items.length > 0 && (
              <Dropdown>
                <Button size="sm" isIconOnly variant="ghost" isDisabled={busy || Boolean(view.hubError)} aria-label={actionsLabel}>
                  <KuloIcon name="more" size={18} />
                </Button>
                <Dropdown.Popover placement="bottom end">
                  <Dropdown.Menu aria-label={actionsLabel} onAction={(k: Key) => onAction(String(k))}>
                    {items.map(([id, label]) => <Dropdown.Item key={id} id={id} textValue={label}><Label>{label}</Label></Dropdown.Item>)}
                    {!primary && canManage && <Separator />}
                    {!primary && canManage && <Dropdown.Item id="remove" textValue={remLabel}><Label>{remLabel}</Label></Dropdown.Item>}
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown>
            )}
          </div>
        </div>
      </Card.Header>
      <Card.Content>
        {info || isWatch
          ? <dl className="kulo-device-specs">{specs.map(([dt, dd, cls]) => <div key={dt} className={cls}><dt>{dt}</dt><dd>{dd}</dd></div>)}</dl>
          : <p className="text-sm text-muted">{t("等待设备信息", "Waiting for device information")}</p>}
        {[d.error, standby && d.syncStatus?.state === "error" && d.syncStatus.error].map((msg, i) => (
          msg && <p key={i} role="alert" className="break-words text-xs text-danger">{msg}</p>
        ))}
        {pubSt?.state === "unreachable" && pubSt.error && <p className="truncate text-xs text-danger" title={pubSt.error}>{pubSt.error}</p>}
      </Card.Content>
      {Boolean(info?.ips.length) && <Card.Footer className="mt-auto border-t border-separator pt-3"><DeviceAddresses device={d} /></Card.Footer>}
    </Card>
  );
}

type ConfirmDlg =
  | { kind: "disable" | "leave"; error?: string }
  | { kind: "remove"; device: P.InterconnectedDevice; force?: boolean; error?: string }
  | { kind: "unset-standby"; device: P.InterconnectedDevice; error?: string };
type Dialog =
  | ConfirmDlg | { kind: "add" | "join" } | { kind: "public"; id: string }
  | { kind: "rename"; device: P.InterconnectedDevice; name: string; error?: string };
const isConfirmDlg = (d?: Dialog): d is ConfirmDlg =>
  Boolean(d && (d.kind === "disable" || d.kind === "leave" || d.kind === "remove" || d.kind === "unset-standby"));

export function MachinesModule({
  envs, entryIntent, onIntentHandled, onRoleChanged, clusterStatus, suppressHubOfflineAlert = false,
  onPromoteCandidate, onRequestHandover, connections, connectionsLoading = false, onOpenSshCredentials,
}: {
  envs: P.EnvNodeDescriptor[]; entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
  onRoleChanged?: () => Promise<void> | void; clusterStatus?: P.ClusterLocalStatusView | null; suppressHubOfflineAlert?: boolean;
  onPromoteCandidate?: (c: P.ClusterFailoverCandidate) => void; onRequestHandover?: (id: string, name: string) => void;
  connections?: P.ConnectionWorkspaceSnapshot | null; connectionsLoading?: boolean; onOpenSshCredentials?: (a: "create" | "verify") => void;
}) {
  useI18n();
  const [pushRev, setPushRev] = useState(0);
  const [dlg, setDlg] = useState<Dialog>();
  const act = useKeyedAction();
  const busy = Boolean(act.busy);
  const pollOn = dlg?.kind !== "join" && !(busy && dlg?.kind === "leave");
  const { snapshot: view, setSnapshot: applyFresh, error: loadErr, refresh } = useWorkspaceSnapshot({
    enabled: true, connected: true, load: deviceApi.get, pollMs: 3_000, poll: pollOn,
    deps: [envs], fallbackError: t("读取设备失败", "Failed to load devices"),
  });
  const closeDlg = () => setDlg(undefined);
  const bumpPush = () => setPushRev((r) => r + 1);
  const setDlgErr = (error: string) => setDlg((c) => (c?.kind === "rename" || isConfirmDlg(c) ? { ...c, error } : c));
  const dlgErr = (fb: string) => (_m: string, e: unknown) => setDlgErr(errText(e, fb));
  const reloadAfter = async () => {
    closeDlg();
    await refresh();
  };
  const applyOp = (key: string, work: () => Promise<P.DeviceInterconnectionView>, onOk?: () => void, opts?: Parameters<typeof act.run>[2]) =>
    act.run(key, async () => {
      applyFresh(await work());
      closeDlg();
      onOk?.();
      return true;
    }, opts);

  const setEnabled = (enabled: boolean, force = false) => applyOp("enabled", () => deviceApi.setEnabled(enabled, force), undefined, {
    onError: (_m, err) => {
      if (!enabled && !force && isCode(err, "remote_tasks_running")) setDlg({ kind: "disable" });
      else if (force) setDlgErr(errText(err, t("关闭设备互联失败", "Failed to turn off device connections")));
      else act.setError(errText(err, t("更改设备互联失败", "Failed to update device connections")));
    },
  });

  useEffect(() => {
    if (!entryIntent || entryIntent.module !== "machines" || !view) return;
    onIntentHandled?.(entryIntent.id);
    if (entryIntent.intent === "join-device" && view.role === "hub" && view.canSwitchRole) setDlg({ kind: "join" });
    else if (entryIntent.intent === "add-device" && !view.hubError && (view.canManageHub ?? true)) {
      if (view.enabled) setDlg({ kind: "add" });
      else if (view.role === "hub") void setEnabled(true).then((ok) => { if (ok) setDlg({ kind: "add" }); });
    }
  }, [entryIntent, view, onIntentHandled]);

  const setStandby = (d: P.InterconnectedDevice, on: boolean) => void applyOp("standby", () => deviceApi.setStandby(d.id, on), () => {
    toast.success(on ? t(`已将「${d.name}」设为备用主机`, `${d.name} set as standby host`) : t(`已取消「${d.name}」的备用主机`, `Removed standby role from ${d.name}`));
  }, {
    onError: (_m, e) => {
      const m = errText(e, t("更新备用主机设置失败", "Failed to update standby host"));
      if (on) act.setError(m);
      else setDlgErr(m);
    },
  });
  const renameDevice = () => {
    if (dlg?.kind !== "rename" || !dlg.name.trim()) return;
    const { device: d, name } = dlg;
    void applyOp("rename", () => deviceApi.rename(d.id, name.trim()), () => {
      toast.success(t(`${d.kind === "local" ? "主机" : "设备"}已重命名`, `${d.kind === "local" ? "Host" : "Device"} renamed`));
    }, { keepError: true, onError: dlgErr(t("重命名失败", "Failed to rename")) });
  };
  const leaveHost = () => void act.run("leave", async () => {
    await deviceApi.leave();
    await reloadAfter();
    await onRoleChanged?.();
    toast.success(t("已切换回独立模式", "Switched to standalone mode"));
  }, { keepError: true, onError: dlgErr(t("断开连接失败", "Failed to disconnect")) });
  const removeDevice = () => {
    if (dlg?.kind !== "remove") return;
    const { device: dev, force } = dlg;
    void act.run("remove", async () => {
      await deviceApi.remove(dev.id, force);
      bumpPush();
      await reloadAfter();
      toast.success(t("设备已移除", "Device removed"));
    }, {
      keepError: true,
      onError: (_m, e) => {
        if (!force && isCode(e, "remote_tasks_running")) setDlg({ kind: "remove", device: dev, force: true });
        else setDlgErr(errText(e, t("移除设备失败", "Failed to remove device")));
      },
    });
  };

  const isHost = (d: P.InterconnectedDevice) => isPrimaryDevice(d) || d.clusterRole === "standby";
  const hosts = (view?.devices.filter(isHost) ?? []).sort((a, b) => (isPrimaryDevice(a) ? 0 : 1) - (isPrimaryDevice(b) ? 0 : 1));
  const remotes = view?.devices.filter((d) => !isHost(d)) ?? [];
  const findDev = (id?: string) => view?.devices.find((d) => d.id === id);
  const curDev = findDev(view?.currentDeviceId);
  const pubDev = dlg?.kind === "public" ? findDev(dlg.id) : undefined;
  const failover = new Map((clusterStatus?.failoverOffer?.candidates ?? []).map((c) => [c.nodeId, c]));
  const canShowHost = Boolean(view && !view.hubError && (view.canManageHub ?? true));
  const isCurComp = Boolean(curDev && curDev.kind !== "ssh" && deviceDisplayKind(curDev) === "computer");
  const mode = !view?.enabled ? t("单机模式", "Standalone mode")
    : view.role === "joined" ? t(`已连接主机 ${view.hubName}`, `Connected to host ${view.hubName}`) : t("本机作为主机", "This device is the host");
  const renameOpen = dlg?.kind === "rename";
  const renameKind = renameOpen && isPrimaryDevice(dlg.device) ? t("主机", "Host") : t("设备", "Device");

  const renderCard = (d: P.InterconnectedDevice) => {
    const cand = failover.get(d.id);
    const canProm = !isPrimaryDevice(d) && d.clusterRole === "standby"
      && Boolean(view?.hubError && cand?.reachable && cand?.canPromote && onPromoteCandidate);
    const acts: Record<string, () => void> = {
      rename: () => setDlg({ kind: "rename", device: d, name: d.name }),
      "public-access": () => setDlg({ kind: "public", id: d.id }),
      "set-standby": () => setStandby(d, true),
      "unset-standby": () => setDlg({ kind: "unset-standby", device: d }),
      handover: () => onRequestHandover?.(d.id, d.name),
      remove: () => setDlg({ kind: "remove", device: d }),
    };
    return (
      <DeviceCard
        key={d.id} d={d} view={view!} busy={busy} onAction={(k) => acts[k]?.()}
        onPromote={canProm ? () => onPromoteCandidate!(cand!) : undefined}
      />
    );
  };
  const gridSec = (title: string, label: string, body: ReactNode) => (
    <SettingsSection title={title}><div className="kulo-device-grid" role="list" aria-label={label}>{body}</div></SettingsSection>
  );
  const roleBtn = (lbl: string, kind: "join" | "leave") => actionBtn(lbl, () => setDlg({ kind }), { variant: "secondary", isDisabled: busy });

  const confirm = isConfirmDlg(dlg) ? dlg : undefined;
  const rem = confirm?.kind === "remove" ? confirm : undefined;
  const remBody = rem?.device && deviceDisplayKind(rem.device) === "watchos"
    ? t("将解除这只 Apple Watch 与主机的配对。", "This will unpair this Apple Watch from the host.")
    : rem?.force
      ? t("这台设备上正在执行的任务将被中断，执行连接和界面访问将被撤销。", "Running tasks on this device will be interrupted. Execution connections and interface access will be revoked.")
      : t("这台设备的执行连接和界面访问将被撤销。", "Execution connections and interface access for this device will be revoked.");
  const remVerb = rem?.force ? t("中断任务并移除", "Interrupt tasks and remove") : t("移除", "Remove");
  const copy = confirm?.kind === "leave" ? [
    t("断开与主机的连接？", "Disconnect from host?"), t("断开后将切换回本机独立运行模式。", "This device will return to standalone mode."),
    t("断开连接", "Disconnect"), leaveHost,
  ] as const : confirm?.kind === "disable" ? [
    t("关闭设备互联？", "Turn off device connections?"),
    t("正在执行的远程任务将被中断，已添加的设备会保留。", "Running remote tasks will be interrupted. Added devices will be kept."),
    t("中断任务并关闭", "Interrupt tasks and turn off"), () => void setEnabled(false, true),
  ] as const : confirm?.kind === "unset-standby" ? [
    t(`取消「${confirm.device.name}」的备用主机？`, `Remove standby role from “${confirm.device.name}”?`),
    t("将停止同步并清除该设备上的备用数据，设备仍保留在互联列表中。", "Syncing will stop and standby data on that device will be cleared. The device stays paired."),
    t("取消备用主机", "Remove standby"), () => setStandby(confirm.device, false),
  ] as const : [
    t(`${remVerb} ${rem?.device.name ?? "设备"}？`, `${remVerb} ${rem?.device.name ?? "device"}?`),
    remBody, rem?.force ? remVerb : t("移除设备", "Remove device"), removeDevice,
  ] as const;

  const err = act.error ?? loadErr ?? undefined;
  const retryLoad = () => {
    act.setError(undefined);
    void refresh();
  };
  return (
    <div className="kulo-settings-form min-w-0">
      {err && <StatusAlert status="danger" title={err} action={<Button size="sm" variant="tertiary" onPress={retryLoad}>{t("重试", "Retry")}</Button>} />}
      {!view ? (
        !loadErr && (
          <div className="flex flex-col gap-6" role="status" aria-label={t("正在读取设备", "Loading devices")}>
            <Skeleton className="h-10 w-full rounded-xl" /><Skeleton className="h-52 w-full rounded-2xl" />
          </div>
        )
      ) : (
        <>
          {view.hubError && !suppressHubOfflineAlert && <StatusAlert status="warning" title={view.hubError} />}
          <div className="flex items-center justify-between gap-4 pt-1">
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-sm font-semibold">
                {view.role === "joined" ? t("设备互联", "Device connections") : t("启用设备互联", "Enable device connections")}
              </span>
              <span className="break-words text-xs text-muted" aria-live="polite">{mode}</span>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {view.role === "hub" && view.canSwitchRole && roleBtn(t("接入现有主机", "Join host"), "join")}
              {view.role === "joined" && view.canSwitchRole ? roleBtn(t("断开连接", "Disconnect"), "leave") : (
                <Switch
                  aria-label={t("启用设备互联", "Enable device connections")}
                  isSelected={view.enabled} isDisabled={busy || view.role === "joined"} onChange={(v) => void setEnabled(v)}
                >
                  <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                </Switch>
              )}
            </div>
          </div>
          {gridSec(t("主机", "Host"), t("主机列表", "Hosts"), hosts.map(renderCard))}
          {view.enabled && gridSec(t("设备", "Device"), t("设备列表", "Devices"), (
            <>
              {remotes.map(renderCard)}
              {canShowHost && (
                <Card
                  className="min-w-0 min-h-[180px] rounded-(--kulo-card-radius) border border-dashed border-border p-4 shadow-none"
                  variant="transparent" role="listitem" aria-label={t("添加设备", "Add device")}
                >
                  <Card.Content className="flex flex-col items-center justify-center gap-3">
                    <div className="text-muted"><KuloIcon name="devices" size={26} /></div>
                    {remotes.length === 0 && <p className="text-sm text-muted">{t("尚未添加设备", "No devices added")}</p>}
                    <Button size="sm" variant="primary" isDisabled={busy} onPress={() => setDlg({ kind: "add" })}>
                      <KuloIcon name="add" size={17} />{t("添加设备", "Add device")}
                    </Button>
                  </Card.Content>
                </Card>
              )}
            </>
          ))}
          {view.enabled && canShowHost && isCurComp && <ApnsPushSection key={`apns/${view.hubId}/${view.currentDeviceId}`} refreshRevision={pushRev} />}
          {canShowHost && (!curDev || isCurComp) && <PushChannelsSection key={`${view.hubId}/${view.currentDeviceId}`} />}
          <AddDeviceModal
            open={dlg?.kind === "add"} view={view} pollError={loadErr ?? undefined} connections={connections} connectionsLoading={connectionsLoading}
            onOpenSshCredentials={onOpenSshCredentials} onMobilePushSaved={bumpPush} onRefresh={async () => { await refresh(); }}
            onClose={() => {
              closeDlg();
              bumpPush();
            }}
          />
          <JoinDeviceModal open={dlg?.kind === "join"} onClose={closeDlg} onJoined={async () => {
            await reloadAfter();
            await onRoleChanged?.();
          }} />
          {view.canManagePublicAccess && pubDev && (
            <PublicAccessModal key={pubDev.id} device={pubDev} view={view} onClose={closeDlg} onSaved={applyFresh} />
          )}
        </>
      )}
      <AppModal
        open={renameOpen} onClose={closeDlg} busy={busy} size="sm" title={`${t("重命名", "Rename ")}${renameKind}`}
        ariaLabel={t(`重命名${renameKind}`, `Rename ${renameKind}`)} closeLabel={t(`关闭重命名${renameKind}`, `Close rename ${renameKind}`)}
        footer={modalFooter({
          formId: "kulo-device-rename", confirmLabel: t("保存", "Save"), busy, pending: busy,
          confirmDisabled: !renameOpen || !dlg.name.trim() || busy, onCancel: closeDlg,
        })}
      >
        <form id="kulo-device-rename" className="kulo-form-stack" onSubmit={onSubmitForm(renameDevice)} onKeyDown={guardImeEnter}>
          <FormField
            label={t(`${renameKind}名称`, `${renameKind} name`)} value={renameOpen ? dlg.name : ""} isDisabled={busy} isRequired maxLength={100} autoFocus
            onChange={(name) => setDlg((c) => (c?.kind === "rename" ? { ...c, name } : c))}
          />
          {renameOpen && dlg.error && <StatusAlert status="danger" title={dlg.error} />}
        </form>
      </AppModal>
      <ConfirmDialog
        open={Boolean(confirm)} title={copy[0]} confirmLabel={copy[2]} isPending={busy} onCancel={closeDlg} onConfirm={copy[3]}
        description={(
          <div className="flex flex-col gap-3">
            <p>{copy[1]}</p>
            {confirm?.error && <p role="alert" className="text-danger">{confirm.error}</p>}
          </div>
        )}
      />
    </div>
  );
}
