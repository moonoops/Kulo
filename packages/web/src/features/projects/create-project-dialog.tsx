import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button, Checkbox, Label, ListBox, Radio, RadioGroup, Select, Spinner } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { DeviceName, DevicePresence, formatDeviceLabel, orderDevices } from "../../components/device-identity";
import { AppModal, FormField, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatRedactedError } from "../../lib/async-hooks";
import { desktopFileBridge, type DesktopFileBridge } from "../chat/file-actions";
import { deviceApi } from "../settings/device-api";
import { ErrAlert, focusEl, icon, ModalActions, raf } from "../topics/topic-row";
import { joinProjectDirectory, knownDeviceId, projectDirectoryBasename, type DeviceView, type ProjectDevice } from "./project-model";

type DevBrief = { name: string; online: boolean };
const uid = () => crypto.randomUUID();
const fetchCurId = (sig: AbortSignal) => deviceApi.get(sig).then((v) => knownDeviceId(v as DeviceView));
export const deviceOption = (d: DevBrief, cur: boolean, cls = "") => (
  <>
    <Label className={`${cls}min-w-0 flex-1 whitespace-normal break-words`}><DeviceName name={d.name} isCurrent={cur} /></Label>
    <DevicePresence online={d.online} className="ml-auto" />
  </>
);
export const deviceBadge = (d: DevBrief, cur: boolean, title?: string, cls = "") => (
  <>
    <span className={`flex min-w-0 flex-1 items-center ${cls}`} title={title}><DeviceName name={d.name} isCurrent={cur} singleLine /></span>
    <DevicePresence online={d.online} showOnlineText={false} />
  </>
);

export function ProjectDirectoryBrowser({ listing, browsing, creating, onBrowse }: {
  listing: P.ProjectDirectoryListing; browsing: boolean; creating: boolean; onBrowse: (path: string) => void;
}) {
  const { t } = useI18n();
  const { entries, path, parentPath } = listing;
  const box = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const refoc = useRef(false);
  const items = entries.filter((e) => !e.name.startsWith("."));
  const off = browsing || creating;
  useEffect(() => { if (list.current) list.current.scrollTop = 0; }, [path]);
  useEffect(() => {
    if (browsing || !refoc.current) return;
    refoc.current = false;
    focusEl(box.current);
  }, [browsing, listing]);
  const go = (p: string, tp: string) => {
    refoc.current = tp === "keyboard" || tp === "virtual";
    onBrowse(p);
  };
  return (
    <section ref={box} tabIndex={-1} aria-label={t("目标设备目录", "Directories on target device")}
      className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border p-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
      <div className="flex min-w-0 items-center gap-2 border-b border-border pb-2">
        <Button size="sm" variant="ghost" isIconOnly className="shrink-0" aria-label={t("上一级目录", "Parent directory")} isDisabled={!parentPath || off}
          onPress={(e) => { if (parentPath) go(parentPath, e.pointerType); }}>{icon("arrow-left")}</Button>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted" title={path}>{path}</span>
        {browsing && <Spinner size="sm" className="shrink-0" aria-label={t("读取目录", "Loading directory")} />}
      </div>
      <div ref={list} className="scrollbar flex max-h-56 min-w-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto pt-1 [--scrollbar-gutter:stable]">
        {items.length ? items.map((e) => (
          <Button key={e.path} variant="ghost" size="sm" className="kulo-directory-entry w-full min-w-0 justify-start px-2" aria-label={e.name}
            isDisabled={off} onPress={(ev) => go(e.path, ev.pointerType)}>
            {icon("folder", 16, true)}<span className="min-w-0 flex-1 truncate text-left" title={e.path}>{e.name}</span>
            {icon("chevron-right", 14, true)}
          </Button>
        )) : <span className="p-3 text-sm text-muted">{t("没有可见子目录", "No visible subdirectories")}</span>}
      </div>
    </section>
  );
}

export interface UseCreateProjectDialogOptions {
  devices: readonly ProjectDevice[]; currentDeviceId?: string; initialDeviceId?: string; onCreated: (project: P.ProjectView) => void;
  desktop?: Pick<DesktopFileBridge, "pickDirectory">; resolveCurrentDeviceId?: (signal: AbortSignal) => Promise<string | undefined>;
  listDirectories?: typeof kuloRest.listProjectDirectories; createProject?: typeof kuloRest.createProject; onNativePickFinished?: () => void;
}
export function useCreateProjectDialog(o: UseCreateProjectDialogOptions) {
  const { t } = useI18n();
  const pickDir = (o.desktop ?? desktopFileBridge())?.pickDirectory;
  const [fetched, setFetched] = useState<string>();
  const curId = o.currentDeviceId ?? fetched;
  const ordered = orderDevices(o.devices, { currentDeviceId: curId });
  const [s, setS] = useState(() => ({
    deviceId: o.initialDeviceId ?? "", deviceOnly: false, name: "", mode: "existing", directory: "", folderName: "", commandId: uid(),
    listing: undefined as P.ProjectDirectoryListing | undefined, browsing: false, pickingNative: false, creating: false, error: undefined as string | undefined,
  }));
  const r = useRef({ mounted: true, ctrl: undefined as AbortController | undefined, picking: false, auto: false, deviceOnly: false }).current;
  const isCur = (id: string) => !!curId && id === curId;
  const dev = ordered.find((d) => d.id === s.deviceId);
  const hasNative = typeof pickDir === "function";
  const canPick = !!(dev && isCur(dev.id) && hasNative);
  const locked = s.creating || s.pickingNative;
  const patch = (p: Partial<typeof s>) => setS((c) => ({ ...c, ...p }));
  const abort = () => {
    r.ctrl?.abort();
    r.ctrl = undefined;
  };
  useEffect(() => { setFetched(undefined); }, [o.currentDeviceId]);
  useEffect(() => {
    r.mounted = true;
    return () => {
      r.mounted = false;
      abort();
    };
  }, [r]);
  const setField = (p: Partial<typeof s>, clear = false) => {
    if (clear && (s.creating || r.picking)) return;
    if (clear) abort();
    patch({ ...p, commandId: uid(), error: undefined, ...(clear ? { listing: undefined, browsing: false } : {}) });
  };
  const setNameValue = (name: string) => {
    r.auto = false;
    setField({ name });
  };
  const browse = async (path?: string) => {
    if (r.deviceOnly || !s.deviceId || !dev?.online || s.creating || r.picking) return;
    abort();
    const ctrl = (r.ctrl = new AbortController());
    const sig = ctrl.signal;
    const fresh = () => !sig.aborted && r.mounted;
    let native = false;
    patch({ browsing: true, error: undefined });
    try {
      let id = curId;
      if (hasNative && !id) {
        id = await (o.resolveCurrentDeviceId ?? fetchCurId)(sig).catch(() => undefined);
        if (!fresh()) return;
        if (id) setFetched(id);
      }
      if (hasNative && id && id === s.deviceId) {
        native = true;
        r.picking = true;
        patch({ pickingNative: true, listing: undefined });
        const def = (path ?? s.directory).trim() || undefined;
        const picked = await pickDir!(def ? { defaultPath: def } : undefined);
        if (!fresh() || !picked) return;
        const base = s.mode === "existing" ? projectDirectoryBasename(picked) : "";
        setS((c) => {
          const auto = !!(base && (!c.name.trim() || r.auto));
          if (auto) r.auto = true;
          return { ...c, directory: picked, name: auto ? base : c.name, commandId: uid() };
        });
      } else {
        const listing = await (o.listDirectories ?? kuloRest.listProjectDirectories)(s.deviceId, path, sig);
        if (!fresh()) return;
        patch({ listing, directory: listing.path, commandId: uid() });
      }
    } catch (err) {
      if (fresh()) patch({ error: formatRedactedError(err, native ? t("选择目录失败", "Failed to select directory") : t("读取目录失败", "Failed to read directory")) });
    } finally {
      if (r.ctrl === ctrl) r.ctrl = undefined;
      if (native) r.picking = false;
      if (fresh()) {
        patch({ browsing: false, ...(native ? { pickingNative: false } : {}) });
        if (native) o.onNativePickFinished?.();
      }
    }
  };
  const create = async () => {
    const nm = s.name.trim();
    const dir = s.directory.trim();
    if (r.deviceOnly || locked || r.picking || s.browsing || !dev?.online || !nm || !dir) return;
    patch({ creating: true, error: undefined });
    try {
      const ws = s.mode === "new" ? joinProjectDirectory(dir, s.folderName.trim() || nm) : dir;
      const res = await (o.createProject ?? kuloRest.createProject)({ commandId: s.commandId, name: nm, deviceId: s.deviceId, workspaceDir: ws, createDirectory: s.mode === "new" });
      if (r.mounted) o.onCreated(res.project);
    } catch (err) {
      if (r.mounted) patch({ error: formatRedactedError(err, t("创建项目失败", "Failed to create project")) });
    } finally { if (r.mounted) patch({ creating: false }); }
  };
  return {
    orderedDevices: ordered, ...s, device: dev, isCurrent: isCur, canPickNativeDirectory: canPick, locked, setNameValue, browse, create,
    setDeviceOnly: (deviceOnly: boolean) => {
      if (locked || r.picking) return;
      r.deviceOnly = deviceOnly;
      setField({ deviceOnly }, true);
    },
    selectDevice: (deviceId: string) => setField({ deviceId, directory: "" }, true),
    setModeValue: (mode: string) => setField({ mode }),
    setDirectoryValue: (directory: string) => setField({ directory }, true),
    setFolderNameValue: (folderName: string) => setField({ folderName }),
  };
}

export function CreateProjectDialog(p: Pick<UseCreateProjectDialogOptions, "devices" | "currentDeviceId" | "initialDeviceId" | "onCreated"> & { onClose: () => void }) {
  const { t } = useI18n();
  const browseRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<() => void>(undefined);
  useEffect(() => () => cancelRef.current?.(), []);
  const s = useCreateProjectDialog({
    ...p,
    onNativePickFinished: () => {
      cancelRef.current?.();
      cancelRef.current = raf(() => focusEl(browseRef.current));
    },
  });
  const { device: dev, locked, isCurrent: cur } = s;
  const ok = !!(dev?.online && s.name.trim() && s.directory.trim() && !s.browsing && !s.pickingNative);
  const goBrowse = () => void s.browse(s.directory.trim() || undefined);
  const nmLbl = t("项目名称", "Project name");
  const onDirKey = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (s.canPickNativeDirectory) void s.create();
    else goBrowse();
  };
  return (
    <AppModal open onClose={p.onClose} title={t("新建项目", "New project")} closeLabel={t("关闭新建项目", "Close new project")} busy={locked} dialogClassName="min-w-0"
      bodyClassName="kulo-form-stack"
      footer={s.deviceOnly ? <Button variant="tertiary" onPress={p.onClose}>{t("取消", "Cancel")}</Button> :
        <ModalActions busy={locked} pending={s.creating} ok={ok} label={t("授权并创建", "Authorize and create")} onCancel={p.onClose} onSubmit={() => void s.create()} />}>
      {s.error && <ErrAlert title={s.error} />}
      <Select className="kulo-form-field" variant="secondary" fullWidth value={s.deviceId || null} isDisabled={locked}
        placeholder={t("选择设备", "Select device")} disabledKeys={s.orderedDevices.filter((d) => !d.online).map((d) => d.id)} onChange={(v) => s.selectDevice(String(v ?? ""))}>
        <Label>{t("设备", "Device")}</Label>
        <Select.Trigger className="min-w-0"><Select.Value className="min-w-0 flex-1">
          {dev && <span className="flex min-w-0 items-center justify-between gap-2">{deviceBadge(dev, cur(dev.id))}</span>}
        </Select.Value><Select.Indicator /></Select.Trigger>
        <Select.Popover><ListBox aria-label={t("项目所在设备", "Project device")}>
          {s.orderedDevices.map((d) => (
            <ListBox.Item key={d.id} id={d.id} textValue={formatDeviceLabel(d.name, cur(d.id))}>{deviceOption(d, cur(d.id))}<ListBox.ItemIndicator /></ListBox.Item>
          ))}
        </ListBox></Select.Popover>
      </Select>
      <Checkbox variant="secondary" isSelected={s.deviceOnly} isDisabled={locked} onChange={s.setDeviceOnly}>
        <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control>
          {t("资料仅留在这台设备", "Keep data on this device only")}
        </Checkbox.Content>
      </Checkbox>
      {s.deviceOnly ? (
        <StatusAlert status="warning" title={t("当前无法保证资料只留在这台设备，未创建项目。", "This device cannot keep all project data local. No project was created.")} />
      ) : <>
      <FormField label={nmLbl} value={s.name} onChange={s.setNameValue} isDisabled={locked} isRequired autoFocus maxLength={120} autoComplete="off" />
      <RadioGroup aria-label={t("项目目录方式", "Project directory mode")} orientation="horizontal" value={s.mode} onChange={s.setModeValue} isDisabled={locked}>
        {([["existing", t("已有目录", "Existing directory")], ["new", t("新建目录", "New directory")]] as const).map(([v, l]) => (
          <Radio key={v} value={v}><Radio.Content><Radio.Control><Radio.Indicator /></Radio.Control>{l}</Radio.Content></Radio>
        ))}
      </RadioGroup>
      <div className="kulo-field-action-row">
        <FormField
          label={s.mode === "new" ? t("父目录", "Parent directory") : t("项目目录", "Project directory")}
          flex actionInput code value={s.directory} onChange={s.setDirectoryValue} isDisabled={locked} isRequired
          autoComplete="off" spellCheck={false} onKeyDown={onDirKey}
        />
        <Button ref={browseRef} variant="secondary" className="kulo-field-action-button shrink-0" isPending={s.browsing}
          isDisabled={!dev?.online || s.creating} onPress={goBrowse}>{t("浏览", "Browse")}</Button>
      </div>
      {s.mode === "new" && (
        <FormField label={t("目录名称", "Directory name")} value={s.folderName} onChange={s.setFolderNameValue} isDisabled={locked} placeholder={s.name || nmLbl} autoComplete="off" />
      )}
      {!s.canPickNativeDirectory && s.listing && <ProjectDirectoryBrowser listing={s.listing} browsing={s.browsing} creating={s.creating} onBrowse={(p) => void s.browse(p)} />}
      </>}
    </AppModal>
  );
}
