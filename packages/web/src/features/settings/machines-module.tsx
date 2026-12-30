import { useEffect, useRef, useState } from "react";
import { Button, Skeleton, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { deviceDisplayKind } from "../../components/device-identity";
import { AppModal, FormField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useKeyedAction, useWorkspaceSnapshot } from "../../lib/async-hooks";
import { AddDeviceFlow } from "./add-device-flow";
import { ApnsPushSection } from "./apns-push-section";
import { useDesktopUpdater } from "./desktop-updater";
import { deviceApi, errText, guardImeEnter, isPrimaryDevice } from "./device-api";
import { PublicAccessModal } from "./public-access-modal";
import { PushChannelsSection } from "./push-channels-section";
import { DeviceTopology } from "./device-topology";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import { SettingsSection } from "./settings-layout";
import { actionBtn, focusLater, modalFooter, onSubmitForm, srSwitch } from "./settings-shared-utils";
import { isComposingKeyboardEvent } from "../shortcuts/shortcuts";
import "./device-interconnection.css";

const isCode = (e: unknown, code: string) => e instanceof KuloApiError && e.code === code;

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
      <form
        id="kulo-device-join" className="kulo-form-stack" onSubmit={onSubmitForm(() => submit(force))}
        onKeyDown={(e) => {
          if (!isComposingKeyboardEvent(e) && (e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            void submit(force);
          }
        }}
      >
        <FormField
          label={t("接入命令", "Connection command")} multiline rows={4} code autoFocus isRequired isReadOnly={busy}
          textAreaRef={areaRef} inputClassName="resize-y" value={input}
          placeholder="curl -fsSL 'http://192.168.1.10:7788/connect/install.sh' | sh -s -- ..."
          onChange={(v) => upd({ input: v, force: false, error: undefined })}
        />
        {error && <StatusAlert status={force ? "warning" : "danger"} title={error} />}
      </form>
    </AppModal>
  );
}

type ConfirmDlg =
  | { kind: "disable" | "leave"; error?: string }
  | { kind: "remove"; device: P.InterconnectedDevice; force?: boolean; error?: string }
  | { kind: "unset-standby"; device: P.InterconnectedDevice; error?: string }
  | { kind: "update-force"; device: P.InterconnectedDevice; error?: string }
  | { kind: "update-desktop-restart"; device: P.InterconnectedDevice; version: string; error?: string };
type Dialog =
  | ConfirmDlg | { kind: "add" | "join" | "reconnect-ssh" } | { kind: "public"; id: string }
  | { kind: "rename"; device: P.InterconnectedDevice; name: string; error?: string };
const isConfirmDlg = (d?: Dialog): d is ConfirmDlg =>
  Boolean(d && (d.kind === "disable" || d.kind === "leave" || d.kind === "remove" || d.kind === "unset-standby" || d.kind === "update-force" || d.kind === "update-desktop-restart"));

export function MachinesModule({
  envs, entryIntent, onIntentHandled, onRoleChanged, clusterStatus, suppressHubOfflineAlert = false,
  onPromoteCandidate, onRequestHandover, connections, connected = true, connectionsLoading = false, connectionsError, onConnectionsRefresh,
}: {
  envs: P.EnvNodeDescriptor[]; entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
  onRoleChanged?: () => Promise<void> | void; clusterStatus?: P.ClusterLocalStatusView | null; suppressHubOfflineAlert?: boolean;
  onPromoteCandidate?: (c: P.ClusterFailoverCandidate) => void; onRequestHandover?: (id: string, name: string) => void;
  connections?: P.ConnectionWorkspaceSnapshot | null; connectionsLoading?: boolean;
  connected?: boolean; connectionsError?: string | null; onConnectionsRefresh?: () => void;
}) {
  useI18n();
  const [pushRev, setPushRev] = useState(0);
  const [dlg, setDlg] = useState<Dialog>();
  const desktopUpdater = useDesktopUpdater();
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

  const checkUpdates = () => void act.run("check-updates", async () => {
    const [hubRes] = await Promise.all([
      deviceApi.checkUpdates(),
      desktopUpdater.supported ? desktopUpdater.check() : Promise.resolve(),
    ]);
    applyFresh(hubRes.view);
    if (hubRes.latestRelease) toast.success(t(`最新可用版本：v${hubRes.latestRelease.version}`, `Latest release: v${hubRes.latestRelease.version}`));
    else if (hubRes.unconfigured) toast.success(t(`主机当前版本：v${hubRes.hubVersion}`, `Host version: v${hubRes.hubVersion}`));
    return true;
  }, { onError: (_m, e) => act.setError(errText(e, t("检查更新失败", "Failed to check for updates"))) });

  const triggerRemoteUpdate = (d: P.InterconnectedDevice, force = false) => void act.run("update", async () => {
    const res = await deviceApi.updateDevice(d.id, force);
    applyFresh(res.view);
    closeDlg();
    toast.success(
      res.status === "up-to-date"
        ? t(`「${d.name}」已是最新版本`, `${d.name} is up to date`)
        : t(`已开始升级「${d.name}」，完成后将自动重启`, `Updating ${d.name}; it will restart automatically`),
    );
    return true;
  }, {
    keepError: force,
    onError: (_m, err) => {
      if (!force && (isCode(err, "remote_tasks_running") || isCode(err, "local_tasks_running"))) {
        setDlg({ kind: "update-force", device: d });
      } else if (force) setDlgErr(errText(err, t("发起升级失败", "Failed to start update")));
      else act.setError(errText(err, t("发起升级失败", "Failed to start update")));
    },
  });

  const findDev = (id?: string) => view?.devices.find((d) => d.id === id);
  const curDev = findDev(view?.currentDeviceId);
  const pubDev = dlg?.kind === "public" ? findDev(dlg.id) : undefined;
  const canShowHost = Boolean(view && !view.hubError && (view.canManageHub ?? true));
  const isCurComp = Boolean(curDev && curDev.kind !== "ssh" && deviceDisplayKind(curDev) === "computer");
  const mode = view?.hubError ? t("主机不可达", "Host unreachable")
    : !view?.enabled ? t("单机模式", "Standalone mode")
    : view.currentDeviceKnown === false ? t("主机 · " + view.hubName, "Host · " + view.hubName)
    : view.role === "joined" ? t(`已连接主机 ${view.hubName}`, `Connected to host ${view.hubName}`) : t("本机作为主机", "This device is the host");
  const renameOpen = dlg?.kind === "rename";
  const renameKind = renameOpen && isPrimaryDevice(dlg.device) ? t("主机", "Host") : t("设备", "Device");
  const onDeviceAction = (d: P.InterconnectedDevice, key: string) => {
    const acts: Record<string, () => void> = {
      rename: () => setDlg({ kind: "rename", device: d, name: d.name }),
      update: () => {
        const isLocalCurrentDesktop = Boolean(
          isPrimaryDevice(d) &&
          view?.currentDeviceKnown !== false &&
          d.id === view?.currentDeviceId &&
          desktopUpdater.supported &&
          desktopUpdater.status?.canAutoApply &&
          desktopUpdater.status.state !== "unconfigured",
        );
        if (isLocalCurrentDesktop) {
          const st = desktopUpdater.status!;
          if (st.state === "ready") {
            setDlg({ kind: "update-desktop-restart", device: d, version: st.availableVersion ?? "" });
          } else if (st.state === "available") {
            void desktopUpdater.download();
          } else {
            void desktopUpdater.check();
          }
          return;
        }
        triggerRemoteUpdate(d, false);
      },
      "public-access": () => setDlg({ kind: "public", id: d.id }),
      "reconnect-ssh": () => setDlg({ kind: "reconnect-ssh" }),
      "upgrade-standby": () => void applyOp("upgrade-standby", () => deviceApi.upgradeStandby(d.id)),
      "cancel-standby-upgrade": () => {
        const id = d.standbyUpgrade?.operationId;
        if (id) void applyOp("cancel-standby-upgrade", () => deviceApi.cancelStandbyUpgrade(d.id, id));
      },
      "set-standby": () => setStandby(d, true),
      "unset-standby": () => setDlg({ kind: "unset-standby", device: d }),
      handover: () => onRequestHandover?.(d.id, d.name),
      remove: () => setDlg({ kind: "remove", device: d }),
    };
    acts[key]?.();
  };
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
  ] as const : confirm?.kind === "update-force" ? [
    t(`中断任务并升级「${confirm.device.name}」？`, `Interrupt tasks and update “${confirm.device.name}”?`),
    t("这台设备上仍有正在执行的任务，继续升级将中断这些任务并重启服务。", "Running tasks on this device will be interrupted and the service will restart."),
    t("中断任务并升级", "Interrupt and update"), () => triggerRemoteUpdate(confirm.device, true),
  ] as const : confirm?.kind === "update-desktop-restart" ? [
    t(`重启并升级至 v${confirm.version}？`, `Restart and update to v${confirm.version}?`),
    t("更新包已校验就绪，点击后将关闭并自动重启 Kulo。", "The update is verified and ready. Kulo will close and restart automatically."),
    t("重启更新", "Restart to update"), () => {
      closeDlg();
      void desktopUpdater.applyAndRestart();
    },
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
          <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-sm font-semibold">
                {view.role === "joined" ? t("设备互联", "Device connections") : t("启用设备互联", "Enable device connections")}
              </span>
              <span className="break-words text-xs text-muted" aria-live="polite">{mode}</span>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {view.role === "hub" && view.canSwitchRole && roleBtn(t("接入现有主机", "Join host"), "join")}
              {view.role === "joined" && view.canSwitchRole ? roleBtn(t("断开连接", "Disconnect"), "leave")
                : srSwitch({ label: t("启用设备互联", "Enable device connections"), isSelected: view.enabled, isDisabled: busy || view.role === "joined", onChange: (v) => void setEnabled(v) })}
            </div>
          </div>
          <SettingsSection
            title={view.enabled ? t("设备拓扑", "Device topology") : t("主机", "Host")}
            action={canShowHost && (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="tertiary" isDisabled={busy} isPending={act.busy === "check-updates"} onPress={checkUpdates}>
                  {t("检查更新", "Check updates")}
                </Button>
                {view.enabled && (
                  <Button size="sm" variant="primary" isDisabled={busy} onPress={() => setDlg({ kind: "add" })}>
                    <KuloIcon name="add" size={17} />{t("添加设备", "Add device")}
                  </Button>
                )}
              </div>
            )}
          >
            <DeviceTopology key={view.hubId} view={view} busy={busy} onAction={onDeviceAction}
              failover={clusterStatus?.failoverOffer ?? view.failoverOffer} onPromote={onPromoteCandidate} desktopUpdater={desktopUpdater} />
          </SettingsSection>
          {view.enabled && canShowHost && isCurComp && <ApnsPushSection key={`apns/${view.hubId}/${view.currentDeviceId}`} refreshRevision={pushRev} />}
          {canShowHost && (!curDev || isCurComp) && <PushChannelsSection key={`${view.hubId}/${view.currentDeviceId}`} />}
          <AddDeviceFlow key={`${view.hubId}/${view.primaryNodeId}/${view.currentDeviceId}`}
            open={dlg?.kind === "add" || dlg?.kind === "reconnect-ssh"} reconnectSsh={dlg?.kind === "reconnect-ssh"}
            view={view} pollError={loadErr ?? undefined} connections={connections} connectionsLoading={connectionsLoading}
            connected={connected} connectionsError={connectionsError} onConnectionsRefresh={onConnectionsRefresh}
            onMobilePushSaved={bumpPush} onRefresh={async () => { await refresh(); }}
            onClose={() => {
              closeDlg();
              bumpPush();
            }}
          />
          <JoinDeviceModal open={dlg?.kind === "join"} onClose={closeDlg} onJoined={async () => {
            await reloadAfter();
            await onRoleChanged?.();
          }} />
          {view.canManagePublicAccess && pubDev && <PublicAccessModal key={pubDev.id} device={pubDev} view={view} onClose={closeDlg} onSaved={applyFresh} />}
        </>
      )}
      <AppModal
        open={renameOpen} onClose={closeDlg} busy={busy} size="sm" title={`${t("重命名", "Rename ")}${renameKind}`}
        ariaLabel={t(`重命名${renameKind}`, `Rename ${renameKind}`)} closeLabel={t(`关闭重命名${renameKind}`, `Close rename ${renameKind}`)}
        footer={modalFooter({ formId: "kulo-device-rename", confirmLabel: t("保存", "Save"), busy, pending: busy, confirmDisabled: !renameOpen || !dlg.name.trim() || busy, onCancel: closeDlg })}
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
        description={
          <div className="flex flex-col gap-3">
            <p>{copy[1]}</p>
            {confirm?.error && <p role="alert" className="text-danger">{confirm.error}</p>}
          </div>
        }
      />
    </div>
  );
}
