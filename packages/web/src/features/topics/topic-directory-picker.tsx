import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button, Checkbox, Dropdown, Label, SearchField, Spinner } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { DevicePresence } from "../../components/device-identity";
import { AppModal } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAbortableResource, useAsyncAction } from "../../lib/async-hooks";
import { desktopFileBridge } from "../chat/file-actions";
import { knownDeviceId, projectDevices, projectDirectoryBasename, type DeviceView, type ProjectDevice } from "../projects/project-model";
import { ReauthorizeProject } from "../projects/reauthorize-project";
import { deviceApi } from "../settings/device-api";
import { currentDirectory, directoryKey, directoryTrail, pickDirectory, type TopicDirectory } from "./topic-directories";
import { ErrAlert, icon } from "./topic-row";

interface DirectoryProps {
  rows: TopicDirectory[];
  fixedDirectory?: string;
  envs: P.EnvNodeDescriptor[];
  projects: P.ProjectView[];
  onProjectsChange: (projects: P.ProjectView[]) => void;
  connected: boolean;
  disabled: boolean;
  onChange: (next: TopicDirectory[]) => void;
}

export function TopicDirectoryList(p: DirectoryProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const title = t("关联目录", "Linked folders");
  return <section aria-label={title} className="flex min-w-0 flex-col">
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm font-medium">{title}</span>
      <Button size="sm" isIconOnly variant="ghost" aria-label={t("添加目录", "Add folders")}
        isDisabled={p.disabled || !p.connected || p.rows.length >= 32} onPress={() => setOpen(true)}>{icon("add")}</Button>
    </div>
    {p.rows.map((row) => {
      const project = currentDirectory(row, p.projects);
      const stale = row.grant && !project;
      const fixed = !!p.fixedDirectory && row.grant?.projectId === p.fixedDirectory;
      const name = project?.deviceName ?? row.deviceName;
      return <div key={row.grant?.projectId ?? row.commandId}
        className="flex min-w-0 items-center gap-3 border-b border-separator py-2 last:border-0">
        <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-default text-muted">{icon("folder", 18)}</span>
        <div className="flex min-w-0 flex-1 flex-col gap-1" title={row.path}>
          <span className="truncate">{projectDirectoryBasename(row.path) || t("目录不可用", "Folder unavailable")}</span>
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted">
            {name && <span title={name} className="max-w-[45%] shrink-0 truncate rounded bg-default px-1.5">{name}</span>}
            {stale ? <span className="text-danger">{fixed ? t("原目录授权已失效", "Original access expired") : t("授权已失效，请移除后重新添加", "Access expired. Remove and add again.")}</span>
              : <span dir="auto" className="min-w-0 truncate">{row.path}</span>}
          </div>
        </div>
        {project?.requiresAuthorization && project.availability !== "offline" ?
          <ReauthorizeProject project={project} disabled={p.disabled || !p.connected} onChange={p.onProjectsChange} />
          : project && project.availability !== "ready" && <span className="shrink-0 text-xs text-muted">
          {project.availability === "offline" ? t("离线", "Offline") : t("不可用", "Unavailable")}
        </span>}
        {!fixed && <Button size="sm" variant="ghost" isIconOnly isDisabled={p.disabled}
          aria-label={t(`移除目录 ${name} ${row.path}`, `Remove folder ${name} ${row.path}`)}
          onPress={() => p.onChange(p.rows.filter((item) => item !== row))}>{icon("close")}</Button>}
      </div>;
    })}
    {open && <DirectoryPicker {...p} onClose={() => setOpen(false)} />}
  </section>;
}

function DirectoryPicker({ envs, projects, connected, rows, onChange, onClose }: DirectoryProps & { onClose: () => void }) {
  const { t } = useI18n();
  const [chosen, setChosen] = useState<TopicDirectory[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<string>();
  const [places, setPlaces] = useState<Map<string, string | undefined>>(new Map());
  const [homes, setHomes] = useState<Map<string, string>>(new Map());
  const previous = useRef(new Map<string, string>());
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const contents = useRef<HTMLDivElement>(null);
  const trail = useRef<HTMLElement>(null);
  const shouldFocus = useRef(false);
  const deviceInfo = useAbortableResource((signal) => deviceApi.get(signal) as Promise<DeviceView>, [], {
    enabled: connected, keepPreviousOnReload: false, fallbackError: t("读取设备失败", "Could not load devices"),
  });
  const current = knownDeviceId(deviceInfo.data);
  const devices = projectDevices(envs, projects, deviceInfo.data?.devices, current);
  const device = devices.find((d) => d.id === selectedDevice) ?? (!selectedDevice ? devices.find((d) => d.online) ?? devices[0] : undefined);
  const id = device?.id ?? "";
  const online = connected && !!device?.online;
  const requested = places.get(id);
  const home = homes.get(id);
  const initialized = !!(deviceInfo.data || deviceInfo.error);
  const listing = useAbortableResource(async (signal) => {
    const data = await kuloRest.listProjectDirectories(id, requested, signal);
    if (data.deviceId !== id) throw new Error(t("设备已变更，请重新选择。", "The device changed. Select it again."));
    return { ...data, requested };
  }, [id, requested], {
    enabled: initialized && online, keepPreviousOnReload: false,
    fallbackError: t("无法读取目录", "Could not read folder"),
    onSuccess: (data) => {
      if (!data.requested) setHomes((old) => new Map(old).set(data.deviceId, data.path));
      previous.current.set(data.deviceId, data.path);
      setSelectedDevice(data.deviceId);
    },
  });
  const data = listing.data?.deviceId === id && listing.data.requested === requested ? listing.data : null;
  const query = search.trim();
  const path = data?.path;
  const busy = listing.loading || deviceInfo.loading;
  const linked = new Set(rows.map((e) => directoryKey(e.deviceId, e.path)));
  const marked = new Set(chosen.map((e) => directoryKey(e.deviceId, e.path)));
  const full = rows.length + chosen.length >= 32;
  const pickNative = id && current === id ? desktopFileBridge()?.pickDirectory : undefined;

  useEffect(() => {
    if (contents.current) contents.current.scrollTop = 0;
    if (trail.current) trail.current.scrollLeft = trail.current.scrollWidth;
    if (shouldFocus.current && data && contents.current) {
      shouldFocus.current = false;
      (contents.current.querySelector<HTMLElement>("[data-dir-enter]") ?? contents.current).focus();
    }
  }, [data, query, id]);

  function browse(next?: string, focus = false) {
    shouldFocus.current = focus;
    setPlaces((prev) => new Map(prev).set(id, next));
    setSearch("");
    setError("");
    if (next === requested && listing.error) void listing.reload();
  }
  const previousPath = previous.current.get(id);
  const backTo = listing.error && previousPath !== requested ? previousPath : data?.parentPath;

  function toggle(dev: ProjectDevice, folder: string) {
    const key = directoryKey(dev.id, folder);
    if (linked.has(key)) return;
    setError("");
    if (marked.has(key)) return setChosen((old) => old.filter((e) => directoryKey(e.deviceId, e.path) !== key));
    if (full || !dev.online || !connected) return;
    if (!projectDirectoryBasename(folder) || folder !== folder.trim() || folder === homes.get(dev.id)) {
      setError(t("请选择子目录", "Select a subfolder"));
      return;
    }
    try {
      const next = pickDirectory(dev, folder, projects);
      setChosen((old) => [...old, next]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("无法添加目录", "Could not add folder"));
    }
  }

  const native = useAsyncAction(async () => {
    if (!pickNative || !device) return;
    const folder = await pickNative(path ? { defaultPath: path } : undefined);
    if (folder) {
      const key = directoryKey(id, folder);
      if (linked.has(key) || marked.has(key)) return setError(t("已选择该目录", "This folder is already selected"));
      toggle(device, folder);
    }
  }, { fallbackError: t("无法选择目录", "Could not select folder") });

  function onKeys(e: KeyboardEvent<HTMLDivElement>) {
    if (!device || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowLeft" && data?.parentPath && !query) {
      e.preventDefault();
      browse(data.parentPath, true);
      return;
    }
    const button = e.target instanceof Element && e.target.closest<HTMLElement>("[data-dir-enter]");
    if (!button || !button.dataset.dirEnter) return;
    if (e.key === "ArrowRight" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === " ") toggle(device, button.dataset.dirEnter);
      else browse(button.dataset.dirEnter, true);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const all = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-dir-enter]")];
      all[all.indexOf(button) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
    }
  }

  const atHome = path && path === home;
  const children = data?.entries.filter((e) => !e.name.startsWith(".")) ?? [];
  const recent = projects.filter((p) => p.deviceId === id && !p.deletedAt && !p.dataPolicy && (p.availability === "ready" || p.requiresAuthorization) &&
    !children.some((entry) => entry.path === p.workspaceDir)).map((p) => ({ name: projectDirectoryBasename(p.workspaceDir), path: p.workspaceDir }));
  const found = query ? [...children, ...recent].filter((e) => e.path.toLowerCase().includes(query.toLowerCase())) : children;
  const here = path ? directoryKey(id, path) : "";
  const missing = chosen.some((e) => !devices.some((dev) => dev.id === e.deviceId && dev.online));
  const canApply = chosen.length > 0 && connected && !missing && !native.busy;
  const renderFolder = (e: P.ProjectDirectoryEntry, showPath = false) => {
    const key = directoryKey(id, e.path);
    const exists = linked.has(key);
    const picked = marked.has(key);
    const locked = exists || (!picked && full) || e.path === home || !projectDirectoryBasename(e.path);
    return <div key={key} className="flex min-w-0 items-center gap-1 px-2">
      <Checkbox variant="primary" isSelected={picked || exists} isDisabled={locked}
        aria-label={exists ? t(`已关联 ${e.path}`, `Linked ${e.path}`) : t(`选择 ${e.path}`, `Select ${e.path}`)}
        onChange={() => device && toggle(device, e.path)}>
        <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content>
      </Checkbox>
      <Button variant="ghost" className="min-w-0 flex-1 justify-start gap-2"
        aria-label={t(`打开 ${e.path}`, `Open ${e.path}`)} data-dir-enter={e.path} onPress={(evt) => browse(e.path, evt.pointerType === "keyboard")}>
        {icon("folder", 16, true)}
        <span className="min-w-0 truncate" title={e.path}>{e.name}</span>
        {showPath && <span className="min-w-0 flex-1 truncate text-left text-xs text-muted">{e.path}</span>}
        {exists && <span className="text-xs text-muted">{t("已关联", "Linked")}</span>}
        <span className="ml-auto">{icon("chevron-right", 14, true)}</span>
      </Button>
    </div>;
  };
  const searchLabel = t("搜索目录或输入路径", "Search folders or enter a path");

  return <AppModal open title={t("关联目录", "Link folders")} size="lg" busy={native.busy} onClose={onClose}
    closeLabel={t("返回话题设置", "Back to topic settings")}
    footer={<>
      <Button variant="tertiary" isDisabled={native.busy} onPress={onClose}>{t("返回", "Back")}</Button>
      <Button isDisabled={!canApply} onPress={() => { onChange([...rows, ...chosen]); onClose(); }}>
        {chosen.length ? t(`添加 ${chosen.length} 个目录`, `Add folders (${chosen.length})`) : t("添加目录", "Add folders")}
      </Button>
    </>}>
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Dropdown>
          <Button variant="outline" className="max-w-full gap-2" isDisabled={!devices.length || native.busy}
            aria-label={t("切换设备", "Switch device")}>
            {icon("devices", 16)}<span className="min-w-0 truncate">{device?.name ?? t("选择设备", "Choose device")}</span>{icon("chevron-down", 14)}
          </Button>
          <Dropdown.Popover placement="bottom start">
            <Dropdown.Menu aria-label={t("选择设备", "Choose device")} onAction={(key) => {
              setSelectedDevice(String(key)); setSearch(""); setError(""); native.clearError();
            }}>
              {devices.map((dev) => <Dropdown.Item key={dev.id} id={dev.id} textValue={dev.name}>
                <Label>{dev.name}{dev.id === current && t("（本机）", " (this device)")}</Label>
                <DevicePresence online={dev.online} showOnlineText={false} />
                {id === dev.id && icon("check", 14)}
              </Dropdown.Item>)}
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
        <div className="min-w-0 flex-[1_1_11rem]">
          <SearchField variant="secondary" className="kulo-context-field" fullWidth value={search} onChange={setSearch}
            aria-label={searchLabel} isDisabled={!online || native.busy} onSubmit={(value) => {
              const input = value.trim();
              if (home && input.startsWith("~/")) browse(home + input.slice(1), true);
              else if (input.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(input)) browse(input, true);
              else if (found.length === 1) browse(found[0]!.path, true);
            }}>
            <SearchField.Group><SearchField.SearchIcon /><SearchField.Input placeholder={searchLabel} />
              <SearchField.ClearButton aria-label={t("清空目录搜索", "Clear folder search")} />
            </SearchField.Group>
          </SearchField>
        </div>
      </div>
      <section className="flex min-w-0 flex-col rounded-xl border border-separator" aria-label={t("目录", "Folders")}>
        <div className="flex min-w-0 items-center gap-1 border-b border-separator p-1">
          <Button size="sm" variant="ghost" isIconOnly aria-label={query ? t("返回当前目录", "Back to folder") : t("上一级目录", "Parent folder")}
            isDisabled={!query && !backTo && !listing.error} onPress={() => query ? setSearch("") : browse(backTo ?? undefined)}>
            {icon("arrow-left")}
          </Button>
          <nav ref={trail} className="scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap text-xs text-muted"
            aria-label={t("目录位置", "Directory path")}>
            {query ? t(`搜索结果 · ${found.length}`, `Search results · ${found.length}`) : listing.error ? requested : path && directoryTrail(path, home).map((crumb) =>
              <Fragment key={crumb.path}>
                {crumb.path === path ? <span aria-current="location" title={crumb.path}>{crumb.label}</span> : <>
                  <Button size="sm" variant="ghost" className="shrink-0" onPress={() => browse(crumb.path)}><span title={crumb.path}>{crumb.label}</span></Button>
                  {icon("chevron-right", 12)}
                </>}
              </Fragment>)}
          </nav>
          {online && device && !query && path && data.parentPath && !atHome && (
            <Button variant="ghost" size="sm" className="shrink-0" isDisabled={linked.has(here) || (!marked.has(here) && full)}
              onPress={() => toggle(device, path)}>
              {linked.has(here) ? t("已关联", "Linked") : marked.has(here) ? t("取消选择", "Unselect") : t("选此目录", "Select folder")}
            </Button>
          )}
        </div>
        <div className="scrollbar h-[clamp(9rem,32dvh,20rem)] overflow-y-auto py-1" tabIndex={-1} role="group" ref={contents}
          aria-label={t("可选文件夹", "Available folders")} onKeyDownCapture={onKeys}>
          {busy || !initialized && connected ? <div className="grid h-full place-items-center"><Spinner aria-label={t("正在读取目录", "Loading folders")} /></div>
            : !online ? <div role="status" className="flex h-full flex-col items-center justify-center gap-2 text-muted">
              {device ? t(`${device.name} 已离线`, `${device.name} is offline`) : t("暂无可用设备", "No devices available")}
              <Button variant="ghost" size="sm" isDisabled={!connected} onPress={() => { setSelectedDevice(undefined); void deviceInfo.reload(); }}>
                {t("刷新设备", "Refresh devices")}
              </Button>
            </div>
            : listing.error ? <ErrAlert msg={listing.error} retry={listing.reload} />
            : <>
              {!query && atHome && !!recent.length && <>
                <div className="px-3 py-2 text-xs text-muted">{t("已授权目录", "Authorized folders")}</div>
                {recent.map((e) => renderFolder(e, true))}
                <div className="px-3 py-2 text-xs text-muted">{t("当前目录", "Current folder")}</div>
              </>}
              {found.map((e) => renderFolder(e, !!query))}
              {!found.length && <div role="status" className="p-5 text-center text-sm text-muted">
                {query ? t("没有匹配的目录", "No matching folders") : t("没有子目录", "No subfolders")}
              </div>}
            </>}
        </div>
      </section>
      {pickNative && online && <Button size="sm" variant="ghost" className="self-start gap-2" isPending={native.busy}
        isDisabled={full} onPress={() => void native.run()}>{icon("folder")}{t("从本机选择目录", "Choose folder on this device")}</Button>}
      {!!chosen.length && <div className="scrollbar flex max-h-24 flex-wrap gap-2 overflow-y-auto" aria-label={t("已选择", "Selected")}>
        {chosen.map((e) => <Button key={e.commandId ?? e.grant?.projectId} size="sm" variant="secondary" className="max-w-full gap-1"
          aria-label={t(`移除 ${e.deviceName} ${e.path}`, `Remove ${e.deviceName} ${e.path}`)}
          onPress={() => setChosen((old) => old.filter((item) => item !== e))}>
          <span title={e.path} className="min-w-0 truncate">{e.deviceName} · {projectDirectoryBasename(e.path)}</span>{icon("close", 14)}
        </Button>)}
      </div>}
      {missing && <ErrAlert msg={t("所选设备已离线，请移除或重新连接。", "A selected device is offline. Remove its folders or reconnect.")} />}
      {deviceInfo.error && <ErrAlert msg={deviceInfo.error} retry={deviceInfo.reload} />}
      {(native.error || error) && <ErrAlert msg={native.error || error} />}
    </div>
  </AppModal>;
}
