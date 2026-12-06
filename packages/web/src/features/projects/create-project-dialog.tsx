import { useEffect, useRef, useState } from "react";
import { Button, Input, Label, ListBox, Radio, RadioGroup, Select, Spinner, TextField } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { DeviceName, DevicePresence, formatDeviceLabel, orderDevices } from "../../components/device-identity";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { desktopFileBridge, type DesktopFileBridge } from "../chat/file-actions";
import { deviceApi } from "../settings/device-api";
import { joinProjectDirectory, projectDirectoryBasename, type ProjectDevice } from "./project-model";

export function ProjectDirectoryBrowser({ listing, browsing, creating, onBrowse }: {
  listing: P.ProjectDirectoryListing; browsing: boolean; creating: boolean; onBrowse: (path: string) => void;
}) {
  const { t } = useI18n();
  const browserRef = useRef<HTMLElement>(null);
  const entriesRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  const entries = listing.entries.filter((e) => !e.name.startsWith("."));

  useEffect(() => { if (entriesRef.current) entriesRef.current.scrollTop = 0; }, [listing.path]);
  useEffect(() => {
    if (browsing || !restoreFocus.current) return;
    restoreFocus.current = false;
    browserRef.current?.focus({ preventScroll: true });
  }, [browsing, listing]);

  const navigate = (path: string, pointerType: string) => {
    restoreFocus.current = pointerType === "keyboard" || pointerType === "virtual";
    onBrowse(path);
  };

  return (
    <section ref={browserRef} tabIndex={-1} className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border p-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus" aria-label={t("目标设备目录", "Directories on target device")}>
      <div className="flex min-w-0 items-center gap-2 border-b border-border pb-2">
        <Button size="sm" variant="ghost" isIconOnly className="shrink-0" aria-label={t("上一级目录", "Parent directory")} isDisabled={!listing.parentPath || browsing || creating} onPress={(e) => { if (listing.parentPath) navigate(listing.parentPath, e.pointerType); }}><KuloIcon name="arrow-left" size={16} /></Button>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted" title={listing.path}>{listing.path}</span>
        {browsing && <Spinner size="sm" className="shrink-0" aria-label={t("读取目录", "Loading directory")} />}
      </div>
      <div ref={entriesRef} className="scrollbar flex max-h-56 min-w-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto pt-1 [--scrollbar-gutter:stable]">
        {entries.length ? entries.map((entry) => (
          <Button key={entry.path} variant="ghost" size="sm" className="kulo-directory-entry w-full min-w-0 justify-start px-2" aria-label={entry.name} isDisabled={browsing || creating} onPress={(e) => navigate(entry.path, e.pointerType)}>
            <KuloIcon name="folder" size={16} className="shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate text-left" title={entry.path}>{entry.name}</span>
            <KuloIcon name="chevron-right" size={14} className="shrink-0 text-muted" />
          </Button>
        )) : <span className="p-3 text-sm text-muted">{t("没有可见子目录", "No visible subdirectories")}</span>}
      </div>
    </section>
  );
}

const fetchKnownCurrentDeviceId = async (signal: AbortSignal): Promise<string | undefined> => {
  const view = await deviceApi.get(signal) as P.DeviceInterconnectionView & { currentDeviceKnown?: boolean };
  return view.currentDeviceKnown === true ? view.currentDeviceId : undefined;
};

export interface UseCreateProjectDialogOptions {
  devices: readonly ProjectDevice[]; currentDeviceId?: string; initialDeviceId?: string;
  onCreated: (project: P.ProjectView) => void; desktop?: Pick<DesktopFileBridge, "pickDirectory">;
  resolveCurrentDeviceId?: (signal: AbortSignal) => Promise<string | undefined>;
  listDirectories?: typeof kuloRest.listProjectDirectories; createProject?: typeof kuloRest.createProject;
  onNativePickFinished?: () => void;
}

export function useCreateProjectDialog({
  devices, currentDeviceId, initialDeviceId, onCreated, desktop = desktopFileBridge(),
  resolveCurrentDeviceId = fetchKnownCurrentDeviceId, listDirectories = kuloRest.listProjectDirectories,
  createProject = kuloRest.createProject, onNativePickFinished,
}: UseCreateProjectDialogOptions) {
  const { t } = useI18n();
  const [fetchedCurrentId, setFetchedCurrentId] = useState<string>();
  const effectiveCurrentDeviceId = currentDeviceId ?? fetchedCurrentId;
  const orderedDevices = orderDevices(devices, { currentDeviceId: effectiveCurrentDeviceId });
  const [form, setForm] = useState(() => ({ deviceId: initialDeviceId ?? "", name: "", mode: "existing", directory: "", folderName: "", commandId: crypto.randomUUID() }));
  const [listing, setListing] = useState<P.ProjectDirectoryListing>();
  const [status, setStatus] = useState({ browsing: false, pickingNative: false, creating: false, error: undefined as string | undefined });

  const refs = useRef({ mounted: true, seq: 0, ctrl: undefined as AbortController | undefined, pickingNative: false, autoNamed: false });
  const isCurrent = (id: string) => Boolean(effectiveCurrentDeviceId && id === effectiveCurrentDeviceId);
  const device = orderedDevices.find((d) => d.id === form.deviceId);
  const hasNativePicker = typeof desktop?.pickDirectory === "function";
  const canPickNativeDirectory = Boolean(device && isCurrent(device.id) && hasNativePicker);
  const locked = status.creating || status.pickingNative;

  useEffect(() => { setFetchedCurrentId(undefined); }, [currentDeviceId]);
  useEffect(() => {
    refs.current.mounted = true;
    return () => {
      refs.current.mounted = false;
      refs.current.seq++;
      refs.current.ctrl?.abort();
    };
  }, []);

  const patchStatus = (patch: Partial<typeof status>) => setStatus((cur) => ({ ...cur, ...patch }));
  const patchForm = (patch: Partial<typeof form>) => {
    setForm((cur) => ({ ...cur, ...patch, commandId: crypto.randomUUID() }));
    patchStatus({ error: undefined });
  };
  const cancelBrowse = () => {
    refs.current.seq++;
    refs.current.ctrl?.abort();
    refs.current.ctrl = undefined;
    patchStatus({ browsing: false });
    setListing(undefined);
  };
  const setNameValue = (name: string) => {
    refs.current.autoNamed = false;
    patchForm({ name });
  };
  const setModeValue = (mode: string) => patchForm({ mode });
  const setFolderNameValue = (folderName: string) => patchForm({ folderName });
  const updateResettingBrowse = (patch: Partial<typeof form>) => {
    if (status.creating || refs.current.pickingNative) return;
    cancelBrowse();
    patchForm(patch);
  };
  const selectDevice = (deviceId: string) => updateResettingBrowse({ deviceId, directory: "" });
  const setDirectoryValue = (directory: string) => updateResettingBrowse({ directory });

  const browse = async (path?: string) => {
    if (!form.deviceId || !device?.online || status.creating || refs.current.pickingNative) return;
    const seq = ++refs.current.seq;
    const isFresh = (ctrl?: AbortController) => !ctrl?.signal.aborted && refs.current.mounted && refs.current.seq === seq;
    refs.current.ctrl?.abort();
    refs.current.ctrl = undefined;
    patchStatus({ error: undefined });

    const runAbortable = async <T,>(task: (signal: AbortSignal) => Promise<T>): Promise<{ fresh: boolean; value?: T }> => {
      const ctrl = new AbortController();
      refs.current.ctrl = ctrl;
      patchStatus({ browsing: true });
      try {
        const value = await task(ctrl.signal);
        return { fresh: isFresh(ctrl), value };
      } finally {
        if (refs.current.ctrl === ctrl) refs.current.ctrl = undefined;
      }
    };

    let resolvedId = effectiveCurrentDeviceId;
    const pickDir = desktop?.pickDirectory;
    if (typeof pickDir === "function" && !resolvedId) {
      try {
        const res = await runAbortable(resolveCurrentDeviceId);
        if (!res.fresh) return;
        resolvedId = res.value;
        if (res.value) setFetchedCurrentId(res.value);
      } catch {
        if (!isFresh()) return;
        resolvedId = undefined;
      }
    }

    if (typeof pickDir === "function" && resolvedId && resolvedId === form.deviceId) {
      refs.current.pickingNative = true;
      patchStatus({ pickingNative: true, browsing: true });
      setListing(undefined);
      const defaultPath = (path ?? form.directory).trim() || undefined;
      try {
        const selected = await pickDir(defaultPath ? { defaultPath } : undefined);
        if (!isFresh()) return;
        if (selected) {
          const suggested = form.mode === "existing" ? projectDirectoryBasename(selected) : undefined;
          setForm((cur) => {
            const auto = Boolean(suggested && (!cur.name.trim() || refs.current.autoNamed));
            if (auto) refs.current.autoNamed = true;
            return { ...cur, directory: selected, name: auto ? suggested! : cur.name, commandId: crypto.randomUUID() };
          });
          patchStatus({ error: undefined });
        }
      } catch (err) {
        if (isFresh()) patchStatus({ error: err instanceof Error ? err.message : t("选择目录失败", "Failed to select directory") });
      } finally {
        refs.current.pickingNative = false;
        if (isFresh()) {
          patchStatus({ pickingNative: false, browsing: false });
          onNativePickFinished?.();
        }
      }
      return;
    }

    try {
      const res = await runAbortable((signal) => listDirectories(form.deviceId, path, signal));
      if (!res.fresh || !res.value) return;
      setListing(res.value);
      patchForm({ directory: res.value.path });
    } catch (err) {
      if (isFresh()) patchStatus({ error: err instanceof Error ? err.message : t("读取目录失败", "Failed to read directory") });
    } finally {
      if (isFresh()) patchStatus({ browsing: false });
    }
  };

  const create = async () => {
    if (status.creating || refs.current.pickingNative || status.browsing || !device?.online || !form.name.trim() || !form.directory.trim()) return;
    patchStatus({ creating: true, error: undefined });
    try {
      const workspaceDir = form.mode === "new" ? joinProjectDirectory(form.directory.trim(), form.folderName.trim() || form.name.trim()) : form.directory.trim();
      const result = await createProject({ commandId: form.commandId, name: form.name.trim(), deviceId: form.deviceId, workspaceDir, createDirectory: form.mode === "new" });
      if (refs.current.mounted) onCreated(result.project);
    } catch (err) {
      if (refs.current.mounted) patchStatus({ error: err instanceof Error ? err.message : t("创建项目失败", "Failed to create project") });
    } finally {
      if (refs.current.mounted) patchStatus({ creating: false });
    }
  };

  return {
    orderedDevices, ...form, device, effectiveCurrentDeviceId, isCurrent, canPickNativeDirectory, hasNativePicker,
    listing, ...status, locked, selectDevice, setNameValue, setModeValue, setDirectoryValue, setFolderNameValue, browse, create,
  };
}

export function CreateProjectDialog({ devices, currentDeviceId, initialDeviceId, onCreated, onClose }: {
  devices: readonly ProjectDevice[]; currentDeviceId?: string; initialDeviceId?: string;
  onCreated: (project: P.ProjectView) => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const browseBtnRef = useRef<HTMLButtonElement>(null);
  const focusFrame = useRef<number | undefined>(undefined);
  const cancelFrame = () => { if (focusFrame.current !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(focusFrame.current); };
  useEffect(() => cancelFrame, []);

  const state = useCreateProjectDialog({
    devices, currentDeviceId, initialDeviceId, onCreated,
    onNativePickFinished: () => {
      if (typeof requestAnimationFrame !== "function") return;
      cancelFrame();
      focusFrame.current = requestAnimationFrame(() => {
        focusFrame.current = undefined;
        browseBtnRef.current?.focus({ preventScroll: true });
      });
    },
  });

  return (
    <AppModal
      open onClose={onClose} title={t("新建项目", "New project")} closeLabel={t("关闭新建项目", "Close new project")}
      busy={state.locked} dialogClassName="min-w-0" bodyClassName="kulo-form-stack"
      footer={<><Button variant="tertiary" isDisabled={state.locked} onPress={onClose}>{t("取消", "Cancel")}</Button><Button isPending={state.creating} isDisabled={!state.device?.online || !state.name.trim() || !state.directory.trim() || state.browsing || state.pickingNative} onPress={() => void state.create()}>{t("授权并创建", "Authorize and create")}</Button></>}
    >
      {state.error && <StatusAlert status="danger" title={state.error} />}
      <Select className="kulo-form-field" variant="secondary" fullWidth value={state.deviceId || null} isDisabled={state.locked} placeholder={t("选择设备", "Select device")} disabledKeys={state.orderedDevices.filter((d) => !d.online).map((d) => d.id)} onChange={(v) => state.selectDevice(String(v ?? ""))}>
        <Label>{t("设备", "Device")}</Label>
        <Select.Trigger className="min-w-0">
          <Select.Value className="min-w-0 flex-1">
            {state.device ? <span className="flex min-w-0 items-center justify-between gap-2"><DeviceName name={state.device.name} isCurrent={state.isCurrent(state.device.id)} singleLine /><DevicePresence online={state.device.online} showOnlineText={false} /></span> : undefined}
          </Select.Value>
          <Select.Indicator />
        </Select.Trigger>
        <Select.Popover>
          <ListBox aria-label={t("项目所在设备", "Project device")}>
            {state.orderedDevices.map((d) => (
              <ListBox.Item key={d.id} id={d.id} textValue={formatDeviceLabel(d.name, state.isCurrent(d.id))}>
                <Label className="min-w-0 flex-1 whitespace-normal break-words"><DeviceName name={d.name} isCurrent={state.isCurrent(d.id)} /></Label>
                <DevicePresence online={d.online} className="ml-auto" />
                <ListBox.ItemIndicator />
              </ListBox.Item>
            ))}
          </ListBox>
        </Select.Popover>
      </Select>
      <TextField className="kulo-form-field" variant="secondary" fullWidth value={state.name} onChange={state.setNameValue} isDisabled={state.locked} isRequired><Label>{t("项目名称", "Project name")}</Label><Input autoFocus maxLength={120} autoComplete="off" /></TextField>
      <RadioGroup aria-label={t("项目目录方式", "Project directory mode")} orientation="horizontal" value={state.mode} onChange={state.setModeValue} isDisabled={state.locked}>
        <Radio value="existing"><Radio.Content><Radio.Control><Radio.Indicator /></Radio.Control>{t("已有目录", "Existing directory")}</Radio.Content></Radio>
        <Radio value="new"><Radio.Content><Radio.Control><Radio.Indicator /></Radio.Control>{t("新建目录", "New directory")}</Radio.Content></Radio>
      </RadioGroup>
      <div className="kulo-field-action-row">
        <TextField variant="secondary" fullWidth className="kulo-form-field min-w-0 flex-1" value={state.directory} onChange={state.setDirectoryValue} isDisabled={state.locked} isRequired>
          <Label>{state.mode === "new" ? t("父目录", "Parent directory") : t("项目目录", "Project directory")}</Label>
          <Input
            className="kulo-field-action-input min-w-0 font-mono text-sm" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              e.preventDefault();
              if (state.canPickNativeDirectory) void state.create();
              else void state.browse(state.directory.trim() || undefined);
            }}
          />
        </TextField>
        <Button ref={browseBtnRef} variant="secondary" className="kulo-field-action-button shrink-0" isPending={state.browsing} isDisabled={!state.device?.online || state.creating} onPress={() => void state.browse(state.directory.trim() || undefined)}>{t("浏览", "Browse")}</Button>
      </div>
      {state.mode === "new" && <TextField className="kulo-form-field" variant="secondary" fullWidth value={state.folderName} onChange={state.setFolderNameValue} isDisabled={state.locked}><Label>{t("目录名称", "Directory name")}</Label><Input placeholder={state.name || t("项目名称", "Project name")} autoComplete="off" /></TextField>}
      {!state.canPickNativeDirectory && state.listing && <ProjectDirectoryBrowser listing={state.listing} browsing={state.browsing} creating={state.creating} onBrowse={(p) => void state.browse(p)} />}
    </AppModal>
  );
}
