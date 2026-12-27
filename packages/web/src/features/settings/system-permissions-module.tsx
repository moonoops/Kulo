import { useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button, Label, ListBox, Select, Table } from "@heroui/react";
import { TableStateContext, type Key } from "react-aria-components/Table";
import { isDesktopPermissionKind, type EnvNodeDescriptor, type SystemPermissionKind as Kind, type SystemPermissionState as State } from "@kulo/protocol";
import { DeviceName, DevicePresence, formatDeviceLabel, orderDevices } from "../../components/device-identity";
import { AppModal, SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useAbortableResource, useMountedRef } from "../../lib/async-hooks";
import {
  authorizeMedia, authorizeNotifications, desktopSystemPermissionBridge, guideDesktopPermissions, type SystemPermissionEntry,
} from "../system-permissions/system-permissions";
import { canRequest, effectiveState, manualPermission, permissionHint, permissionLabel, ready, sessionHint } from "../system-permissions/permission-guide";
import { PermissionStatusLoader } from "../system-permissions/permission-status-loader";
import { deviceApi } from "./device-api";
import { SettingsList, SettingsSection } from "./settings-layout";
import { cellCls, checkItem, focusLater, statusChip, TableCols, td } from "./settings-shared-utils";

const CLIENT_ID = "__kulo_current_client__";
const STATES: Record<State, readonly [string, string, "success" | "warning" | "default"]> = {
  granted: ["已授权", "Allowed", "success"], "not-determined": ["未申请", "Not requested", "default"],
  denied: ["未授权", "Not allowed", "warning"], restricted: ["受系统限制", "Restricted", "warning"],
  unknown: ["待确认", "Unknown", "default"], unsupported: ["不支持", "Unsupported", "default"],
  "not-required": ["无需授权", "Not required", "default"],
};
const BASIC: Kind[] = ["accessibility", "screen"];
const MAC: Kind[] = ["automation", "automation-mail", "automation-messages", "local-network", "files-folders", "full-disk-access"];
const OPTIONAL = new Set<Kind>(["camera", "automation-mail", "automation-messages", "full-disk-access", "files-folders", "notifications"]);
type Guide = {
  device: string; selected: Kind[]; index: number; auto?: boolean; started?: boolean; error?: string; reviewed: Kind[];
};
function advance(g: Guide, reviewed = false): Guide {
  return {
    device: g.device, selected: g.selected, index: g.index + 1, auto: true,
    reviewed: reviewed ? [...g.reviewed, g.selected[g.index]!] : g.reviewed,
  };
}

function PermBtn({ id, label, disabled, onPress, children }: {
  id: Key; label: string; disabled: boolean; onPress: (el: Element) => void; children: ReactNode;
}) {
  const table = useContext(TableStateContext);
  const keep = () => table?.selectionManager.setFocusedKey(id);
  return (
    <Button size="sm" variant="secondary" aria-label={label} isDisabled={disabled} onFocus={keep} onPressStart={keep} onPress={(e) => onPress(e.target)}>
      {children}
    </Button>
  );
}

export function SystemPermissionsModule({ envs, connected = true, currentDeviceId, entry, onEntryHandled }: {
  envs: EnvNodeDescriptor[]; connected?: boolean; currentDeviceId?: string;
  entry?: SystemPermissionEntry | null; onEntryHandled?: (id: string) => void;
}) {
  useI18n();
  const [pickedId, setPickedId] = useState<string | undefined>(() => entry && isDesktopPermissionKind(entry.kind) ? entry.envId : undefined);
  const [loader] = useState(() => new PermissionStatusLoader());
  const { client, desktop: desk, clientError, desktopError, checking, desktopChecking, clientChecking } =
    useSyncExternalStore(loader.subscribe, loader.getSnapshot, loader.getSnapshot);
  const [guide, setGuide] = useState<Guide | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useMountedRef();
  const checkBtn = useRef<HTMLButtonElement>(null);
  const operation = useRef<AbortController | null>(null);
  const meta = useRef({ opener: null as HTMLElement | null, handled: null as string | null });

  const { data: view, error: deviceError, reload: reloadDevices } = useAbortableResource(
    (sig) => deviceApi.get(sig), [envs.map((d) => `${d.id}:${d.name}:${d.online}`).join("|")],
    { enabled: connected && currentDeviceId === undefined },
  );
  const curId = currentDeviceId ?? (view?.currentDeviceKnown ? view.currentDeviceId : undefined);
  const isCur = (id: string) => Boolean(curId && id === curId);
  const list = orderDevices(
    envs.filter((d) => d.executionKind !== "native-device" && ["darwin", "win32", "linux"].includes(d.platform)
      && (d.platform === "darwin" || d.capabilities.includes("agent-desktop") || isCur(d.id) || d.id === entry?.envId))
      .map((d) => ({ ...d, name: view?.devices.find((x) => x.id === d.id)?.name ?? d.name })),
    { currentDeviceId: curId },
  );
  const curEnv = list.find((d) => isCur(d.id));
  const env = list.find((d) => d.id === pickedId) ?? curEnv;
  const devId = env?.id ?? CLIENT_ID;
  const isClient = !env, showsClient = isClient || isCur(devId);
  const mac = env?.platform === "darwin";
  const deskErr = !env ? null : !connected ? t("与中枢连接已断开", "Disconnected from Hub")
    : !env.online ? t("设备离线", "Device offline") : !env.capabilities.includes("agent-desktop")
      ? t("此设备未启用桌面操作", "Desktop control disabled") : null;
  const bridge = desktopSystemPermissionBridge();
  const canReveal = Boolean(mac && showsClient && client?.canRevealApp && bridge?.revealApp);
  const clientTxt = t("当前客户端", "This client");
  const devName = env ? formatDeviceLabel(env.name, isCur(env.id)) : clientTxt;
  const platform = env?.platform ?? client?.platform;
  const info = sessionHint(desk);
  const perm = (k: Kind) => (isDesktopPermissionKind(k) ? desk : client)?.permissions.find((p) => p.kind === k);
  const localSettingsOnly = (k: Kind) => k === "full-disk-access" && canReveal && Boolean(deskErr || desktopError);
  const state = (k: Kind) => localSettingsOnly(k) ? "unknown" : effectiveState(k, perm(k)?.state, desk);
  const manual = (k: Kind) => manualPermission(k, Boolean(bridge));
  const description = (k: Kind) => permissionLabel(k, isDesktopPermissionKind(k) ? platform : client?.platform);
  const label = (k: Kind) => description(k)[0];
  const kinds: Kind[] = [];
  if (env) kinds.push(...BASIC);
  if (mac) kinds.push(...MAC.filter((k) => !desk || perm(k)));
  if (showsClient) {
    kinds.push("microphone", "camera");
    if (perm("notifications")) kinds.push("notifications");
  }
  const canGuide = (k: Kind) => {
    if (!canRequest(state(k))) return false;
    if (localSettingsOnly(k)) return true;
    if (!isDesktopPermissionKind(k)) return showsClient && !clientError;
    return mac && !deskErr && !desktopError && (showsClient || BASIC.includes(k));
  };
  const candidates = kinds.filter(canGuide).sort((a, b) => Number(manual(a)) - Number(manual(b)));
  const chosen = candidates.filter((k) => guide?.selected.includes(k));
  const chip = (k: Kind, reviewed = false) => {
    const s = state(k);
    if (!s && (isDesktopPermissionKind(k) ? desktopChecking : clientChecking)) return statusChip(t("检查中", "Checking"));
    if (manual(k) && s === "unknown") return statusChip(reviewed ? t("已手动核对", "Reviewed") : t("手动核对", "Check manually"));
    if (!mac && isDesktopPermissionKind(k) && s === "granted") return statusChip(t("可用", "Available"), "success");
    if (!mac && isDesktopPermissionKind(k) && s === "denied") return statusChip(t("不可用", "Unavailable"), "warning");
    const [zh, en, color] = STATES[s ?? "unknown"];
    return statusChip(t(zh, en), color);
  };

  useEffect(() => () => { operation.current?.abort(); loader.dispose(); }, [loader]);
  useEffect(() => {
    loader.configure(env?.id ?? "", Boolean(env && !deskErr), deskErr, showsClient);
  }, [loader, env?.id, deskErr, showsClient]);
  useEffect(() => {
    const onVis = () => { if (!operation.current && document.visibilityState !== "hidden") void loader.refresh(); };
    window.addEventListener("focus", onVis);
    document.addEventListener("visibilitychange", onVis);
    return () => { window.removeEventListener("focus", onVis); document.removeEventListener("visibilitychange", onVis); };
  }, [loader]);

  const openGuide = (single?: Kind, trigger?: Element) => {
    meta.current.opener = trigger instanceof HTMLElement ? trigger : document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setGuide({ device: devId, selected: single ? [single] : candidates.filter((k) => !OPTIONAL.has(k)), index: single ? 0 : -1, reviewed: [] });
  };
  const closeGuide = () => {
    operation.current?.abort();
    operation.current = null;
    setBusy(false);
    setGuide(null);
    focusLater(() => {
      if (!mounted.current) return;
      const el = meta.current.opener;
      (el?.isConnected && !el.matches(":disabled, [aria-disabled='true']") ? el : checkBtn.current)?.focus();
    });
  };
  useEffect(() => {
    if (!entry || meta.current.handled === entry.id || guide) return;
    if (connected && currentDeviceId === undefined && !view && !deviceError) return;
    const target = isDesktopPermissionKind(entry.kind) ? entry.envId ?? env?.id ?? list[0]?.id : curEnv?.id ?? CLIENT_ID;
    if (target && target !== devId && (target === CLIENT_ID || list.some((d) => d.id === target))) return setPickedId(target);
    if (target === devId && (isDesktopPermissionKind(entry.kind) ? !desk && !desktopError : !client && !clientError)) return;
    meta.current.handled = entry.id;
    if (target === devId && kinds.includes(entry.kind)) openGuide(entry.kind);
    onEntryHandled?.(entry.id);
  }, [entry, guide, devId, curEnv?.id, list, desk, client, desktopError, clientError, onEntryHandled, connected, currentDeviceId, view, deviceError]);

  const active = guide?.selected[guide.index];
  const choosing = guide?.index === -1;
  const summary = Boolean(guide && !choosing && !active);
  const clientPlatform = client?.platform ?? "browser";
  const siteBlocked = active && !isDesktopPermissionKind(active) && state(active) === "denied"
    && (clientPlatform === "browser" || clientPlatform === "linux");
  const showFinder = canReveal && active && (BASIC.includes(active) || active === "full-disk-access");
  const settingsFallback = active && mac && showsClient && bridge && guide?.error && isDesktopPermissionKind(active);
  const run = async (action: "request" | "reveal" | "settings") => {
    if (!guide || !active || guide.device !== devId || operation.current || (action === "request" && !canGuide(active))) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setGuide({ ...guide, auto: false, error: undefined });
    try {
      if (action === "reveal") await bridge!.revealApp!();
      else if (action === "settings" && bridge && showsClient) {
        await bridge.openSettings(active === "automation-mail" || active === "automation-messages" ? "automation" : active);
      } else {
        if (active === "camera" || active === "microphone") await authorizeMedia(active);
        else if (active === "notifications") await authorizeNotifications();
        else if (localSettingsOnly(active)) await bridge!.openSettings("full-disk-access");
        else {
          const result = await guideDesktopPermissions(devId, active, controller.signal);
          if (!controller.signal.aborted) loader.acceptGuide(devId, result);
        }
        if (!controller.signal.aborted) {
          setGuide((g) => g && { ...g, started: true });
          if (!isDesktopPermissionKind(active)) await loader.refreshClient();
        }
      }
    } catch (cause) {
      if (!controller.signal.aborted) setGuide((g) => g && { ...g, error: cause instanceof Error ? cause.message : t("授权未完成，请重试", "Authorization failed") });
    } finally {
      if (operation.current === controller) { operation.current = null; setBusy(false); }
    }
  };
  // Only explicit selection starts a sequence. Stop at each unresolved switch;
  // neither returning to Kulo nor opening Settings counts as a grant.
  useEffect(() => {
    if (!guide) return;
    if (guide.device !== devId || (!showsClient && guide.selected.some((k) => !isDesktopPermissionKind(k)))) return closeGuide();
    if (!active || busy || checking) return;
    if (ready(state(active))) setGuide(advance(guide));
    else if (guide.auto && canGuide(active) && !siteBlocked) void run("request");
  }, [guide, active, busy, checking, client, desk, devId, showsClient, deskErr, clientError, desktopError]);

  const renderKind = (k: Kind) => {
    const [name, purpose] = description(k);
    const current = state(k);
    const controllable = canGuide(k);
    const checkOnly = !mac && isDesktopPermissionKind(k);
    const localOnly = mac && !showsClient && MAC.includes(k);
    const btnText = current === "granted" ? t("已授权", "Allowed")
      : manual(k) ? t("核对", "Review") : current === "denied" ? t("前往设置", "Settings") : t("授权", "Allow");
    return (
      <Table.Row key={k} id={k}>
        {td("primary", <><span className="kulo-item-title">{name}</span><div className="kulo-item-description">{purpose}</div></>)}
        {td("meta", <>{chip(k)}{perm(k)?.detail && <div className="kulo-item-description mt-2 max-w-56 whitespace-normal">{perm(k)?.detail}</div>}</>)}
        <Table.Cell focusMode="child" className={cellCls("actions")}>
          {({ id }) => checkOnly || localOnly ? <span className="text-sm text-muted">{localOnly && !ready(current) ? t("在目标电脑设置", "Set up on device") : "—"}</span> : (
            <PermBtn id={id!} label={t(`设置${name}`, `Set up ${name}`)}
              disabled={!controllable || checking} onPress={(el) => openGuide(k, el)}>{btnText}</PermBtn>
          )}
        </Table.Cell>
      </Table.Row>
    );
  };

  const devicePicker = list.length > 0 && (
    <SettingsList label={t("设备", "Device")}>
      <Select variant="secondary" className="kulo-settings-row" value={devId} isDisabled={Boolean(guide)} onChange={(v) => typeof v === "string" && setPickedId(v)}>
        <Label>{t("设备", "Device")}</Label>
        <Select.Trigger>
          <Select.Value className="min-w-0">
            {isClient ? <span className="truncate">{clientTxt}</span> : env && (
              <span className="flex min-w-0 items-center justify-between gap-2">
                <DeviceName name={env.name} isCurrent={isCur(env.id)} singleLine /><DevicePresence online={env.online} showOnlineText={false} />
              </span>
            )}
          </Select.Value>
          <Select.Indicator />
        </Select.Trigger>
        <Select.Popover>
          <ListBox>
            {(curEnv ? list : [null, ...list]).map((d) => (
              <ListBox.Item key={d?.id ?? CLIENT_ID} id={d?.id ?? CLIENT_ID} textValue={d ? formatDeviceLabel(d.name, isCur(d.id)) : clientTxt}>
                <Label className="min-w-0 flex-1 whitespace-normal break-words">{d ? <DeviceName name={d.name} isCurrent={isCur(d.id)} /> : clientTxt}</Label>
                {d && <DevicePresence online={d.online} className="ml-auto" />}
                <ListBox.ItemIndicator />
              </ListBox.Item>
            ))}
          </ListBox>
        </Select.Popover>
      </Select>
    </SettingsList>
  );

  const reviewed = Boolean(active && manual(active) && guide?.started);
  const done = guide?.selected.every((k) => ready(state(k)));
  const remaining = guide?.selected.filter((k) => !ready(state(k)) && !guide.reviewed.includes(k)) ?? [];
  const requestLabel = active === "notifications" && bridge ? t("测试通知", "Test notification")
    : active === "full-disk-access"
    || (active && !isDesktopPermissionKind(active) && (state(active) === "denied" || clientPlatform === "win32"))
    ? t("打开系统设置", "Open settings") : guide?.started ? t("再次申请", "Try again") : t("申请授权", "Request access");
  const footer = guide && <>
    {choosing ? <>
      <Button variant="tertiary" onPress={closeGuide}>{t("取消", "Cancel")}</Button>
      <Button variant="primary" isDisabled={checking || !chosen.length}
        onPress={() => setGuide(advance({ ...guide, selected: chosen }))}>{t("申请所选权限", "Request selected")}</Button>
    </> : <>
      {active && <Button variant="tertiary" onPress={() => busy || guide.selected.length === 1 && !reviewed ? closeGuide() : setGuide(advance(guide))}>
        {busy || guide.selected.length === 1 && !reviewed ? t("取消", "Cancel") : t("跳过", "Skip")}
      </Button>}
      {(!active || !manual(active)) && (
        <Button variant="secondary" isPending={checking} isDisabled={busy} onPress={() => void loader.refresh()}>{t("重新检查", "Check again")}</Button>
      )}
      {summary ? <Button variant="primary" onPress={closeGuide}>{t("完成", "Done")}</Button>
        : reviewed ? <Button variant="primary" isDisabled={busy} onPress={() => setGuide(advance(guide, true))}>{t("已核对，继续", "Reviewed, continue")}</Button>
        : active && !siteBlocked && canGuide(active) && (
          <Button variant="primary" isPending={busy} isDisabled={checking} onPress={() => void run("request")}>{requestLabel}</Button>
        )}
    </>}
  </>;
  const modalError = guide?.error || (active && !localSettingsOnly(active) && (isDesktopPermissionKind(active) ? desktopError : clientError));
  return (
    <section className="flex min-w-0 flex-col gap-6" aria-label={t("系统权限", "System permissions")}>
      <SettingsSection
        title={t("权限状态", "Permission status")}
        action={
          <div className="kulo-settings-actions">
            <Button ref={checkBtn} variant="secondary" isPending={checking} isDisabled={!showsClient && Boolean(deskErr)} onPress={() => {
              if (deviceError && connected) void reloadDevices();
              void loader.refresh();
            }}>
              {t("检查权限", "Check permissions")}
            </Button>
            <Button variant="primary" isDisabled={checking || !candidates.length} onPress={(e) => openGuide(undefined, e.target)}>
              {t("开始授权", "Set up permissions")}
            </Button>
          </div>
        }
      >
        {devicePicker}
        {deviceError && <StatusAlert status="warning">{deviceError}</StatusAlert>}
        {showsClient && clientError && <StatusAlert status="danger">{clientError}</StatusAlert>}
        {env && desktopError && <StatusAlert status={deskErr ? "warning" : "danger"} role={deskErr ? "status" : "alert"}>{desktopError}</StatusAlert>}
        {info && <p className="text-sm text-muted" role="status">{info}</p>}
        <SettingsTable
          className="kulo-permissions-table"
          ariaLabel={t("系统权限列表", "System permission list")}
          columns={<TableCols cols={[["permission", t("权限", "Permission"), "primary", true], ["status", t("状态", "Status"), "meta"], ["action", t("操作", "Actions"), "actions"]]} />}
        >
          {kinds.map(renderKind)}
        </SettingsTable>
      </SettingsSection>
      <AppModal
        open={Boolean(guide)} onClose={closeGuide} size="sm" ariaLabel={t("权限授权引导", "Permission setup")}
        title={choosing ? t("选择权限", "Choose permissions") : active ? label(active) : t("授权结果", "Permission results")}
        bodyClassName="flex min-w-0 flex-col gap-4" footer={footer}
      >
        {guide && (choosing ? <>
          <p className="text-sm text-muted">{t(`在「${devName}」依次申请，系统可能逐项要求确认。`,
            `Request access on “${devName}”. You may need to confirm each prompt.`)}</p>
          {checkItem({
            isSelected: candidates.length > 0 && candidates.every((k) => guide.selected.includes(k)),
            onChange: (on) => setGuide({ ...guide, selected: on ? candidates : [] }), children: t("全选", "Select all"),
          })}
          {candidates.map((k) => checkItem({
            key: k, ariaLabel: label(k), isSelected: guide.selected.includes(k),
            onChange: (on) => setGuide({ ...guide, selected: candidates.filter((i) => i === k ? on : guide.selected.includes(i)) }),
            children: <span>{label(k)}<span className="kulo-item-description block">{description(k)[1]}</span></span>,
          }))}
        </> : active ? <>
          <div className="flex items-center justify-between gap-3 text-sm" role="status">
            <span className="min-w-0 break-words">{guide.index + 1} / {guide.selected.length} · {devName}</span>{chip(active)}
          </div>
          <p className="text-sm">{isDesktopPermissionKind(active) && !mac
            ? info ?? t("在目标电脑检查桌面会话。", "Check the desktop session on the target computer.")
            : permissionHint(active, isDesktopPermissionKind(active) ? env?.platform ?? "" : clientPlatform, canReveal, state(active))}</p>
          {(showFinder || reviewed || settingsFallback) && <div className="flex flex-wrap gap-2">
            {showFinder && <Button variant="secondary" size="sm" isDisabled={busy} onPress={() => void run("reveal")}>{t("在访达中显示 Kulo", "Show Kulo in Finder")}</Button>}
            {settingsFallback && !reviewed && <Button variant="secondary" size="sm" isDisabled={busy} onPress={() => void run("settings")}>{t("打开系统设置", "Open settings")}</Button>}
            {reviewed && !(active === "notifications" && clientPlatform === "linux") &&
              <Button variant="secondary" size="sm" isDisabled={busy} onPress={() => void run("settings")}>{t("重新打开设置", "Reopen settings")}</Button>}
          </div>}
        </> : <>
          <p className="text-sm" role="status">{done ? t("所选权限已就绪", "Selected permissions are ready")
            : remaining.length ? t(`还有 ${remaining.length} 项尚未确认`, `${remaining.length} still unconfirmed`)
            : t("已核对。手动项目以系统设置为准。", "Reviewed. Check manual items in system settings.")}</p>
          {guide.selected.map((k) => <div key={k} className="flex items-center justify-between gap-4 text-sm">
            <span>{label(k)}</span>{chip(k, guide.reviewed.includes(k))}
          </div>)}
        </>)}
        {modalError && <StatusAlert status="danger">{modalError}</StatusAlert>}
      </AppModal>
    </section>
  );
}
