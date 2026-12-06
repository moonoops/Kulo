import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button, Label, ListBox, Select, Table } from "@heroui/react";
import { TableStateContext, type Key } from "react-aria-components/Table";
import type { EnvNodeDescriptor, SystemPermissionKind as Kind, SystemPermissionState as State } from "@kulo/protocol";
import { DeviceName, DevicePresence, formatDeviceLabel, orderDevices } from "../../components/device-identity";
import { AppModal, SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useAbortableResource, useMountedRef } from "../../lib/async-hooks";
import {
  authorizeMicrophone, desktopSystemPermissionBridge, guideDesktopPermissions, type SystemPermissionEntry,
} from "../system-permissions/system-permissions";
import { PermissionStatusLoader } from "../system-permissions/permission-status-loader";
import { deviceApi } from "./device-api";
import { SettingsList, SettingsSection } from "./settings-layout";
import { cellCls, checkItem, focusLater, statusChip, TableCols } from "./settings-shared-utils";

const CLIENT_ID = "__kulo_current_client__";
type DeskKind = "accessibility" | "screen";
type Step = "choose" | "microphone" | "desktop" | "summary";
type Guide = { sel: Kind[]; step: Step; err?: string; started?: boolean };
const ALL_KINDS: readonly Kind[] = ["microphone", "accessibility", "screen"];
const KINDS: Record<Kind, readonly [string, string, string, string]> = {
  microphone: ["麦克风", "Microphone", "语音输入、通话", "Voice input and calls"],
  accessibility: ["辅助功能", "Accessibility", "读取和操作应用", "Read and control apps"],
  screen: ["屏幕录制", "Screen recording", "桌面窗口预览", "Desktop window previews"],
};
const STATES: Record<State, readonly [string, string, "success" | "warning" | "default"]> = {
  granted: ["已授权", "Allowed", "success"], "not-determined": ["未申请", "Not requested", "default"],
  denied: ["未授权", "Not allowed", "warning"], restricted: ["受系统限制", "Restricted", "warning"],
  unknown: ["待确认", "Unknown", "default"], unsupported: ["不支持", "Unsupported", "default"],
};
const TITLES: Record<Step, readonly [string, string]> = {
  choose: ["选择权限", "Choose permissions"], microphone: ["麦克风", "Microphone"],
  desktop: ["桌面权限", "Desktop permissions"], summary: ["授权结果", "Permission results"],
};
const deskOf = (ks: readonly Kind[]) => ks.filter((k): k is DeskKind => k !== "microphone");
const stepOf = (ks: readonly Kind[]): Step => (ks.includes("microphone") ? "microphone" : "desktop");
const kName = (k: Kind) => t(KINDS[k][0], KINDS[k][1]);
const td = (k: string, c: ReactNode) => <Table.Cell className={cellCls(k)}>{c}</Table.Cell>;
const chip = (s?: State) => {
  const [zh, en, color] = STATES[s ?? "unknown"];
  return statusChip(t(zh, en), color);
};
const nextGuide = (g: Guide): Guide => ({
  ...g, err: undefined,
  step: g.step === "choose" && g.sel.includes("microphone") ? "microphone"
    : g.step !== "desktop" && deskOf(g.sel).length > 0 ? "desktop" : "summary",
});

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

export const permissionCanBeRequested = (s?: State): boolean =>
  s !== undefined && s !== "granted" && s !== "restricted" && s !== "unsupported";

export function nextPendingDesktopPermission(selected: readonly Kind[], stateOf: (k: DeskKind) => State | undefined): DeskKind {
  const desk = deskOf(selected);
  return desk.find((k) => stateOf(k) !== "granted") ?? desk[0] ?? "accessibility";
}

export function SystemPermissionsModule({ envs, connected = true, currentDeviceId, entry, onEntryHandled }: {
  envs: EnvNodeDescriptor[]; connected?: boolean; currentDeviceId?: string;
  entry?: SystemPermissionEntry | null; onEntryHandled?: (id: string) => void;
}) {
  useI18n();
  const [pickedId, setPickedId] = useState<string | undefined>(() => (entry?.kind === "microphone" ? undefined : entry?.envId));
  const [loader] = useState(() => new PermissionStatusLoader());
  const { microphone: mic, desktop: desk, microphoneChecking: micChk, desktopChecking: deskChk, microphoneError: micErr, desktopError: deskStateErr } =
    useSyncExternalStore(loader.subscribe, loader.getSnapshot, loader.getSnapshot);
  const [guide, setGuide] = useState<Guide | null>(null);
  const [busy, setBusy] = useState<"microphone" | "desktop" | "check" | null>(null);
  const mounted = useMountedRef();
  const checkBtn = useRef<HTMLButtonElement>(null);
  const meta = useRef({ opener: null as HTMLElement | null, handled: null as string | null });

  const { data: view } = useAbortableResource(
    (sig) => deviceApi.get(sig), [envs.map((d) => `${d.id}:${d.name}:${d.online}`).join("|")],
    { enabled: connected && currentDeviceId === undefined },
  );
  const curId = currentDeviceId ?? (view?.currentDeviceKnown ? view.currentDeviceId : undefined);
  const isCur = (id: string) => Boolean(curId && id === curId);
  const list = orderDevices(
    envs.filter((d) => d.platform === "darwin" || isCur(d.id) || d.id === entry?.envId)
      .map((d) => ({ ...d, name: view?.devices.find((x) => x.id === d.id)?.name ?? d.name })),
    { currentDeviceId: curId },
  );
  const curEnv = envs.find((d) => d.id === curId);
  const defaultId = curEnv?.id ?? (entry && entry.kind !== "microphone" ? (envs[0]?.id ?? CLIENT_ID) : CLIENT_ID);
  const devId = pickedId && (pickedId === CLIENT_ID || envs.some((d) => d.id === pickedId)) ? pickedId : defaultId;
  const isClient = devId === CLIENT_ID;
  const env = isClient ? undefined : (list.find((d) => d.id === devId) ?? envs.find((d) => d.id === devId));
  const showsMic = isClient || Boolean(env && isCur(env.id));
  const showsDesk = !isClient && (!env || env.platform === "darwin");
  const kinds = ALL_KINDS.filter((k) => (k === "microphone" ? showsMic : showsDesk));
  const deskErr = !showsDesk ? null : !env ? t("暂无执行设备", "No execution device") : !connected ? t("与中枢连接已断开", "Disconnected")
    : !env.online ? t("设备离线", "Device offline") : env.platform !== "darwin" ? t("此设备不支持 macOS 系统权限检查", "macOS checks unsupported")
    : !env.capabilities.includes("agent-desktop") ? t("此设备未启用桌面操作", "Desktop control disabled") : null;

  useEffect(() => () => loader.dispose(), [loader]);
  useEffect(() => { loader.configure(env?.id ?? "", showsDesk && !deskErr, deskErr); }, [loader, env?.id, showsDesk, deskErr]);
  const doRefresh = useCallback((scope?: string) => (
    scope === "microphone" || (!scope && showsMic && !showsDesk) ? loader.refreshMicrophone()
      : scope === "desktop" || (!scope && !showsMic) ? loader.refreshDesktop() : loader.refresh()
  ), [loader, showsMic, showsDesk]);
  useEffect(() => {
    const onVis = () => { if (document.visibilityState !== "hidden") void doRefresh(); };
    const evts = [[window, "focus"], [document, "visibilitychange"]] as const;
    evts.forEach(([el, e]) => el.addEventListener(e, onVis));
    return () => evts.forEach(([el, e]) => el.removeEventListener(e, onVis));
  }, [doRefresh]);

  const perm = (k: Kind) => (k === "microphone" ? (mic ?? undefined) : desk?.permissions.find((i) => i.kind === k));
  const canReq = (k: Kind) => permissionCanBeRequested(perm(k)?.state) && (k === "microphone" ? !micErr : (!deskStateErr && !deskErr));
  const reqKinds = kinds.filter(canReq);
  const openGuide = (sel?: Kind[], trigger?: Element) => {
    meta.current.opener = trigger instanceof HTMLElement ? trigger : document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setGuide({ sel: sel ?? reqKinds, step: sel ? stepOf(sel) : kinds.length === 1 ? stepOf(kinds) : "choose" });
  };
  useEffect(() => {
    if (!entry || meta.current.handled === entry.id) return;
    const target = entry.kind === "microphone" ? (curEnv?.id ?? CLIENT_ID) : (entry.envId ?? (isClient ? list[0]?.id : devId));
    if (target && devId !== target) return setPickedId(target);
    if (target && !(entry.kind === "microphone" ? !micChk && (mic || micErr) : !deskChk && (desk || deskStateErr))) return;
    meta.current.handled = entry.id;
    if (target) setGuide({ sel: [entry.kind], step: stepOf([entry.kind]) });
    onEntryHandled?.(entry.id);
  }, [entry, devId, curEnv?.id, isClient, list, mic, desk, micChk, deskChk, micErr, deskStateErr, onEntryHandled]);
  const closeGuide = () => {
    setGuide(null);
    focusLater(() => {
      if (!mounted.current) return;
      const el = meta.current.opener;
      (el?.isConnected && !el.matches(":disabled, [aria-disabled='true']") ? el : checkBtn.current)?.focus();
    });
  };
  useEffect(() => {
    if (!guide || busy || (guide.step === "microphone" && micChk) || (guide.step === "desktop" && deskChk)) return;
    const active = guide.step === "microphone" ? (["microphone"] as const) : guide.step === "desktop" ? deskOf(guide.sel) : [];
    if (active.length && active.every((k) => perm(k)?.state === "granted")) setGuide(nextGuide(guide));
  }, [guide, mic, desk, micChk, deskChk, busy]);

  const run = async (kind: "microphone" | "desktop" | "check") => {
    if (busy || (kind !== "check" && !guide)) return;
    setBusy(kind);
    setGuide((g) => g && { ...g, err: undefined });
    try {
      if (kind === "microphone") await authorizeMicrophone();
      else if (kind === "desktop") {
        if (!env || deskErr) throw new Error(deskErr ?? t("暂无执行设备", "No execution device"));
        await guideDesktopPermissions(env.id, nextPendingDesktopPermission(guide!.sel, (k) => perm(k)?.state));
        if (mounted.current) setGuide((g) => g && { ...g, started: true });
      }
    } catch (c) {
      if (mounted.current) setGuide((g) => g && { ...g, err: c instanceof Error ? c.message : t("授权未完成，请重试", "Authorization failed") });
    } finally {
      await doRefresh(kind === "check" ? (guide?.step === "microphone" || guide?.step === "desktop" ? guide.step : undefined) : kind);
      if (mounted.current) setBusy(null);
    }
  };

  const clientTxt = t("当前客户端", "This client");
  const devName = env ? formatDeviceLabel(env.name, isCur(env.id)) : "";
  const checking = (showsMic && micChk) || (showsDesk && deskChk);
  const micDenied = mic?.state === "denied";
  const browserDenied = micDenied && !desktopSystemPermissionBridge();
  const step = guide?.step ?? "summary";
  const isMic = step === "microphone";
  const gChecking = isMic ? micChk : step === "desktop" ? deskChk : checking;
  const deskSel = deskOf(guide?.sel ?? []);
  const gKinds = isMic ? (["microphone"] as const) : step === "desktop" ? deskSel : (guide?.sel ?? []);
  const hasNextDesk = isMic && deskSel.length > 0;
  const modalErrs = [
    guide?.err,
    step !== "choose" && guide?.sel.includes("microphone") && micErr,
    step === "desktop" && deskStateErr,
  ].filter(Boolean) as string[];
  const mBtn = (v: "primary" | "secondary" | "tertiary", label: string, onPress: () => void, dis?: boolean, pend?: boolean) =>
    <Button variant={v} isDisabled={dis} isPending={pend} onPress={onPress}>{label}</Button>;
  const guideFooter = guide && <>
    {step !== "summary" && mBtn(
      "tertiary", hasNextDesk ? t("跳过", "Skip") : t("取消", "Cancel"),
      () => (hasNextDesk ? setGuide(nextGuide(guide)) : closeGuide()), Boolean(busy),
    )}
    {step !== "choose" && mBtn(
      "secondary", t("重新检查", "Check again"), () => void run("check"), Boolean(busy && busy !== "check"), busy === "check" || gChecking,
    )}
    {step === "choose" ? mBtn("primary", t("继续", "Continue"), () => setGuide(nextGuide(guide)), !guide.sel.length)
      : step === "summary" ? mBtn("primary", t("完成", "Done"), closeGuide, Boolean(busy))
      : !(isMic && browserDenied) && mBtn(
        "primary", isMic && !micDenied ? t("授权麦克风", "Allow microphone") : t("打开系统设置", "Open System Settings"),
        () => void run(isMic ? "microphone" : "desktop"), Boolean(busy) || gChecking || (isMic ? !canReq("microphone") : Boolean(deskErr)), busy === step,
      )}
  </>;
  const hint = isMic
    ? (browserDenied ? t("请在浏览器网站设置中允许麦克风后检查。", "Allow microphone in site settings, then check.")
      : micDenied ? t("请在系统设置中允许麦克风，必要时重启 Kulo 后检查。", "Allow microphone in System Settings, then check.")
      : t("用于当前客户端的语音输入和通话。", "For voice input and calls on this client."))
    : (guide?.started ? t(`在「${devName}」的系统设置完成授权后检查。`, `Finish in System Settings on “${devName}”, then check.`)
      : t(`打开「${devName}」的系统设置完成授权。`, `Open System Settings on “${devName}” to allow.`));
  const allGranted = Boolean(guide?.sel.length && guide.sel.every((k) => perm(k)?.state === "granted"));

  const renderKind = (k: Kind) => {
    const cur = perm(k);
    const name = kName(k);
    const rowState = cur?.state ?? (k !== "microphone" && env && env.platform !== "darwin" ? "unsupported" : undefined);
    const btnText = cur?.state === "granted" ? t("已授权", "Allowed") : cur?.state === "denied" ? t("前往设置", "Open settings") : t("授权", "Allow");
    return (
      <Table.Row key={k} id={k}>
        {td("primary", <><span className="kulo-item-title">{name}</span><div className="kulo-item-description">{t(KINDS[k][2], KINDS[k][3])}</div></>)}
        {td("meta", <>{chip(rowState)}{cur?.detail && <div className="kulo-item-description mt-2 max-w-56 whitespace-normal">{cur.detail}</div>}</>)}
        <Table.Cell focusMode="child" className={cellCls("actions")}>
          {({ id }) => (
            <PermBtn
              id={id!} label={t(`设置${name}权限`, `Set up ${name} permission`)}
              disabled={!canReq(k) || (k === "microphone" ? micChk : deskChk)} onPress={(el) => openGuide([k], el)}
            >
              {btnText}
            </PermBtn>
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

  return (
    <section className="flex min-w-0 flex-col gap-6" aria-label={t("系统权限", "System permissions")}>
      <SettingsSection
        title={t("权限状态", "Permission status")}
        action={
          <div className="kulo-settings-actions">
            <Button ref={checkBtn} variant="secondary" isPending={checking} isDisabled={!showsMic && Boolean(deskErr)} onPress={() => void doRefresh()}>
              {t("检查权限", "Check permissions")}
            </Button>
            <Button variant="primary" isDisabled={!reqKinds.length} onPress={(e) => openGuide(undefined, e.target)}>
              {t("开始授权", "Set up permissions")}
            </Button>
          </div>
        }
      >
        {devicePicker}
        {showsMic && micErr && <StatusAlert status="danger">{micErr}</StatusAlert>}
        {showsDesk && deskStateErr && <StatusAlert status={deskErr ? "warning" : "danger"} role={deskErr ? "status" : "alert"}>{deskStateErr}</StatusAlert>}
        <SettingsTable
          ariaLabel={t("系统权限列表", "System permission list")}
          columns={<TableCols cols={[["permission", t("权限", "Permission"), "primary", true], ["status", t("状态", "Status"), "meta"], ["action", t("操作", "Actions"), "actions"]]} />}
        >
          {kinds.map(renderKind)}
        </SettingsTable>
      </SettingsSection>
      <AppModal
        open={Boolean(guide)} onClose={closeGuide} size="sm" busy={Boolean(busy)}
        ariaLabel={t("权限授权引导", "Permission setup")} title={t(...TITLES[step])} bodyClassName="flex min-w-0 flex-col gap-4" footer={guideFooter}
      >
        {guide && (step === "choose" ? kinds.map((k) => checkItem({
          key: k, isSelected: guide.sel.includes(k), isDisabled: !canReq(k),
          onChange: (on) => setGuide({ ...guide, sel: on ? [...guide.sel, k] : guide.sel.filter((i) => i !== k) }),
          children: <span>{kName(k)}</span>,
        })) : <>
          {step === "summary" ? (
            <p className="text-sm" role="status">
              {allGranted ? t("所选权限已就绪", "Selected permissions are ready") : t("部分权限尚未授权", "Some permissions are still not allowed")}
            </p>
          ) : <p className="text-sm text-muted">{hint}</p>}
          <div className="flex flex-col gap-3">
            {gKinds.map((k) => (
              <div key={k} className="flex items-center justify-between gap-4">
                <span className="text-sm">{kName(k)}</span>{chip(perm(k)?.state)}
              </div>
            ))}
          </div>
        </>)}
        {modalErrs.map((e, i) => <StatusAlert key={i} status="danger">{e}</StatusAlert>)}
      </AppModal>
    </section>
  );
}
