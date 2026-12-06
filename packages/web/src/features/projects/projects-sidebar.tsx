import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Disclosure, Dropdown, Input, Label, Separator, Spinner, TextField } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { DeviceName, DevicePresence, formatDeviceLabel } from "../../components/device-identity";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAbortableResource } from "../../lib/async-hooks";
import { deviceApi } from "../settings/device-api";
import { TopicRow, type TopicRowActivity } from "../topics/topic-row";
import { EMPTY_TOPIC_NOTIFICATIONS, indexTopicNotifications } from "../topics/use-topic-activity";
import { CreateProjectDialog } from "./create-project-dialog";
import { ALL_PROJECT_DEVICES, initialProjectDevice, projectDevices, projectTickets, unfinishedTicket, type ProjectNavigationRequest, type UpdateProjectCollection } from "./project-model";

const EMPTY_TOPICS: readonly P.TopicSummary[] = [];
const FILTER_KEY = "kulo:projects:device";
const EXPANDED_KEY = "kulo:projects:expanded";

const readPref = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch { return fallback; }
};
const writePref = (key: string, value: unknown) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* unavailable */ }
};
const savedDeviceFilter = () => {
  const s = readPref<unknown>(FILTER_KEY, null);
  return typeof s === "string" ? s : null;
};
const savedExpandedProjects = (): Record<string, boolean> => {
  const s = readPref<unknown>(EXPANDED_KEY, {});
  return s && typeof s === "object" && !Array.isArray(s) ? Object.fromEntries(Object.entries(s).filter((e): e is [string, boolean] => typeof e[1] === "boolean")) : {};
};

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string | undefined): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (!key) continue;
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  }
  return map;
}

export interface ProjectsSidebarProps {
  projects: P.ProjectView[]; topics: P.TopicSummary[]; tickets: P.TicketCardView[];
  topicActivity?: Record<string, TopicRowActivity>; envs: P.EnvNodeDescriptor[];
  connected: boolean; currentDeviceId?: string; creating: boolean; onCreatingChange: (creating: boolean) => void;
  selectedProjectId?: string; onSelectedProjectChange: (projectId: string | undefined) => void;
  query: string; onQueryChange: (query: string) => void; activeTopicId: string; projectedTicketId?: string;
  projectNavigation?: ProjectNavigationRequest; onProjectNavigationHandled?: () => void;
  onCreateTopic: (projectId?: string) => Promise<void>; onSelectTopic: (topicId: string) => void;
  onPatchTopic: (topicId: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) => Promise<void>;
  onRequestDeleteTopic: (topic: P.TopicSummary) => void;
  onProjectsChange: UpdateProjectCollection<P.ProjectView>; onTopicsChange: UpdateProjectCollection<P.TopicSummary>;
  onManageDevices: () => void;
}

type ModalOp = { kind: "rename"; project: P.ProjectView; text: string; busy: boolean; error?: string }
  | { kind: "delete"; project: P.ProjectView; needsStop: boolean; busy: boolean; error?: string };

export function ProjectsSidebar(p: ProjectsSidebarProps) {
  const { t } = useI18n();
  const topicActivity = p.topicActivity ?? {};
  const activeProjectId = p.topics.find((tp) => tp.id === p.activeTopicId)?.projectId;
  const [deviceFilter, setDeviceFilter] = useState<string | undefined>(() => savedDeviceFilter() ?? p.projects.find((pr) => pr.id === activeProjectId)?.deviceId);
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const saved = savedExpandedProjects();
    return activeProjectId && !(activeProjectId in saved) ? { ...saved, [activeProjectId]: true } : saved;
  });
  const [modal, setModal] = useState<ModalOp | null>(null);
  const [showArchived, setShowArchived] = useState<Record<string, boolean>>({});
  const previousTopic = useRef<string | undefined>(activeProjectId ? `${p.activeTopicId}:${activeProjectId}` : undefined);
  const listRef = useRef<HTMLElement | null>(null);
  const deviceBtnRef = useRef<HTMLButtonElement>(null);
  const wasCreating = useRef(p.creating);
  const projectsRef = useRef(p.projects);
  projectsRef.current = p.projects;

  const expandProject = (id: string, open = true) => setExpanded((cur) => {
    const next = { ...cur, [id]: open };
    writePref(EXPANDED_KEY, next);
    return next;
  });

  useEffect(() => {
    const restore = wasCreating.current && !p.creating;
    wasCreating.current = p.creating;
    if (!restore) return;
    const frame = requestAnimationFrame(() => deviceBtnRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [p.creating]);

  const envKey = p.envs.map((e) => `${e.id}:${e.name}:${e.online}`).join("|");
  const deviceRes = useAbortableResource(
    (signal) => deviceApi.get(signal) as Promise<P.DeviceInterconnectionView & { currentDeviceKnown?: boolean }>,
    [p.currentDeviceId, envKey],
    {
      enabled: p.connected, keepPreviousOnReload: false, fallbackError: t("读取设备失败", "Failed to load devices"),
      onSuccess: (known) => {
        const knownId = p.currentDeviceId ?? (known.currentDeviceKnown === true ? known.currentDeviceId : undefined);
        const list = projectDevices(p.envs, projectsRef.current, known.devices, knownId);
        setDeviceFilter((cur) => initialProjectDevice(cur ?? savedDeviceFilter(), knownId, Boolean(knownId), list));
      },
    },
  );
  useEffect(() => {
    if (!p.connected) deviceRes.setData(null);
    else if (deviceRes.error) setDeviceFilter((cur) => cur ?? ALL_PROJECT_DEVICES);
  }, [p.connected, deviceRes.error]);

  const deviceView = p.connected ? deviceRes.data : null;
  const resolvedCurrentId = p.currentDeviceId ?? (deviceView?.currentDeviceKnown === true ? deviceView.currentDeviceId : undefined);
  const devices = useMemo(() => projectDevices(p.envs, p.projects, deviceView?.devices, resolvedCurrentId), [p.envs, p.projects, deviceView, resolvedCurrentId]);

  useEffect(() => {
    const key = `${p.activeTopicId}:${activeProjectId ?? ""}`;
    if (previousTopic.current === key) return;
    const proj = p.projects.find((pr) => pr.id === activeProjectId);
    if (activeProjectId && !proj) return;
    previousTopic.current = key;
    if (!activeProjectId) return;
    expandProject(activeProjectId, true);
    if (proj) setDeviceFilter((cur) => (cur === ALL_PROJECT_DEVICES ? cur : proj.deviceId));
  }, [p.activeTopicId, activeProjectId, p.projects]);
  useEffect(() => { if (deviceFilter !== undefined) writePref(FILTER_KEY, deviceFilter); }, [deviceFilter]);

  useEffect(() => {
    if (!p.projectNavigation) return;
    const proj = p.projects.find((pr) => pr.id === p.projectNavigation!.projectId);
    if (!proj) return;
    p.onQueryChange("");
    setDeviceFilter((cur) => (cur === ALL_PROJECT_DEVICES ? cur : proj.deviceId));
    expandProject(proj.id, true);
    const frame = requestAnimationFrame(() => {
      const row = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-project-id]") ?? [])].find((el) => el.dataset.projectId === proj.id);
      row?.scrollIntoView({ block: "nearest" });
      row?.querySelector<HTMLButtonElement>("[data-project-trigger]")?.focus({ preventScroll: true });
      p.onProjectNavigationHandled?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [p.projectNavigation]);

  const topicsByProject = useMemo(() => {
    const map = groupBy(p.topics, (tp) => (tp.deletedAt ? undefined : tp.projectId ?? undefined));
    for (const list of map.values()) list.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
    return map;
  }, [p.topics]);

  const notificationsByTopic = useMemo(() => indexTopicNotifications(p.tickets), [p.tickets]);
  const cbRef = useRef({ onSelectTopic: p.onSelectTopic, onPatchTopic: p.onPatchTopic, onRequestDeleteTopic: p.onRequestDeleteTopic });
  cbRef.current = { onSelectTopic: p.onSelectTopic, onPatchTopic: p.onPatchTopic, onRequestDeleteTopic: p.onRequestDeleteTopic };
  const handleSelectTopic = useCallback((id: string) => cbRef.current.onSelectTopic(id), []);
  const handlePatchTopic = useCallback((patch: { title?: string; pinned?: boolean; archived?: boolean }, tp: P.TopicSummary) => { void cbRef.current.onPatchTopic(tp.id, patch); }, []);
  const handleRequestDeleteTopic = useCallback((tp: P.TopicSummary) => cbRef.current.onRequestDeleteTopic(tp), []);

  const selectedDevice = devices.find((d) => d.id === deviceFilter);
  const isCurrent = (id: string) => Boolean(resolvedCurrentId && id === resolvedCurrentId);
  const deviceLabel = (id: string, name: string) => formatDeviceLabel(name, isCurrent(id));
  const selectedLabel = selectedDevice ? deviceLabel(selectedDevice.id, selectedDevice.name) : deviceRes.loading && deviceFilter === undefined ? t("读取设备…", "Loading devices…") : t("全部设备", "All devices");
  const selectedTitle = selectedDevice ? `${selectedLabel} · ${selectedDevice.online ? t("在线", "Online") : t("离线", "Offline")}` : selectedLabel;
  const normalizedQuery = p.query.trim().toLowerCase();

  const matchingProjects = useMemo(
    () => p.projects
      .filter((pr) => !pr.deletedAt && (deviceFilter === undefined || deviceFilter === ALL_PROJECT_DEVICES || pr.deviceId === deviceFilter))
      .filter((pr) => !normalizedQuery || pr.name.toLowerCase().includes(normalizedQuery) || (topicsByProject.get(pr.id) ?? EMPTY_TOPICS).some((tp) => tp.title.toLowerCase().includes(normalizedQuery)))
      .sort((a, b) => b.updatedAt - a.updatedAt),
    [p.projects, deviceFilter, normalizedQuery, topicsByProject],
  );

  const visibleIds = matchingProjects.map((pr) => pr.id).join("\0");
  useEffect(() => {
    if (matchingProjects.some((pr) => pr.id === p.selectedProjectId)) return;
    p.onSelectedProjectChange(matchingProjects.find((pr) => pr.id === activeProjectId)?.id ?? matchingProjects[0]?.id);
  }, [visibleIds, p.selectedProjectId, activeProjectId, p.onSelectedProjectChange]);

  const groups = useMemo(() => {
    if (deviceFilter !== ALL_PROJECT_DEVICES && deviceFilter !== undefined) return [{ device: selectedDevice, projects: matchingProjects }];
    const byDevice = groupBy(matchingProjects, (pr) => pr.deviceId);
    return devices.map((device) => ({ device, projects: byDevice.get(device.id) ?? [] })).filter((g) => g.projects.length);
  }, [deviceFilter, selectedDevice, matchingProjects, devices]);

  const renameOp = modal?.kind === "rename" ? modal : null;
  const deleteOp = modal?.kind === "delete" ? modal : null;
  const mustStop = Boolean(deleteOp && (deleteOp.needsStop || projectTickets(deleteOp.project.id, p.topics, p.tickets).some(unfinishedTicket)));

  const submitModal = async () => {
    if (!modal || modal.busy || (modal.kind === "rename" && !modal.text.trim())) return;
    setModal((cur) => (cur ? { ...cur, busy: true, error: undefined } : cur));
    try {
      if (modal.kind === "rename") {
        const res = await kuloRest.patchProject(modal.project.id, { name: modal.text.trim(), expectedRevision: modal.project.revision });
        p.onProjectsChange((cur) => cur.map((pr) => (pr.id === res.project.id ? res.project : pr)));
      } else {
        const res = await kuloRest.deleteProject(modal.project.id, mustStop);
        p.onProjectsChange((cur) => cur.filter((pr) => pr.id !== res.deleted));
        p.onTopicsChange((cur) => cur.filter((tp) => tp.projectId !== res.deleted));
      }
      setModal(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : modal.kind === "rename" ? t("重命名失败", "Failed to rename") : t("删除项目失败", "Failed to delete project");
      const needStop = err instanceof KuloApiError && err.code === "project_tasks_running";
      setModal((cur) => (cur ? { ...cur, busy: false, error: msg, ...(cur.kind === "delete" && needStop ? { needsStop: true } : {}) } : cur));
    }
  };

  const handleCreated = (project: P.ProjectView) => {
    p.onProjectsChange((cur) => [project, ...cur.filter((pr) => pr.id !== project.id)]);
    p.onQueryChange("");
    setDeviceFilter((cur) => (cur === ALL_PROJECT_DEVICES ? cur : project.deviceId));
    expandProject(project.id, true);
    p.onSelectedProjectChange(project.id);
    p.onCreatingChange(false);
  };

  return (
    <>
      <div className="flex shrink-0 flex-col gap-2">
        <Dropdown>
          <Button ref={deviceBtnRef} size="sm" variant="ghost" fullWidth className="kulo-navigation-control kulo-navigation-surface min-w-0 justify-start gap-2 px-2" aria-label={t("选择项目设备", "Select project device")}>
            <KuloIcon name="devices" size={17} className="shrink-0 text-muted" />
            {selectedDevice ? (
              <>
                <span className="flex min-w-0 flex-1 items-center text-left" title={selectedTitle}><DeviceName name={selectedDevice.name} isCurrent={isCurrent(selectedDevice.id)} singleLine /></span>
                <DevicePresence online={selectedDevice.online} showOnlineText={false} />
              </>
            ) : <span className="min-w-0 flex-1 truncate text-left" title={selectedTitle}>{selectedLabel}</span>}
            <KuloIcon name="chevron-down" size={15} className="shrink-0 text-muted" />
          </Button>
          <Dropdown.Popover placement="bottom start" className="w-72 max-w-[calc(100vw-2rem)]">
            <Dropdown.Menu
              className="kulo-navigation-menu" aria-label={t("项目设备", "Project devices")} selectionMode="single"
              selectedKeys={new Set([deviceFilter && deviceFilter !== ALL_PROJECT_DEVICES ? `device:${deviceFilter}` : ALL_PROJECT_DEVICES])}
              disabledKeys={p.connected ? [] : ["create"]}
              onAction={(key) => {
                if (key === "manage") p.onManageDevices();
                else if (key === "create") p.onCreatingChange(true);
                else setDeviceFilter(String(key) === ALL_PROJECT_DEVICES ? ALL_PROJECT_DEVICES : String(key).slice(7));
              }}
            >
              <Dropdown.Item id={ALL_PROJECT_DEVICES} textValue={t("全部设备", "All devices")} className="kulo-navigation-menu-item"><Dropdown.ItemIndicator /><Label className="kulo-navigation-menu-label">{t("全部设备", "All devices")}</Label></Dropdown.Item>
              <Separator />
              {devices.map((d) => (
                <Dropdown.Item key={d.id} id={`device:${d.id}`} textValue={deviceLabel(d.id, d.name)} className="kulo-navigation-menu-item">
                  <Dropdown.ItemIndicator />
                  <Label className="kulo-navigation-menu-label min-w-0 flex-1 whitespace-normal break-words"><DeviceName name={d.name} isCurrent={isCurrent(d.id)} /></Label>
                  <DevicePresence online={d.online} className="ml-auto" />
                </Dropdown.Item>
              ))}
              <Separator />
              <Dropdown.Item id="create" textValue={t("新建项目", "New project")} className="kulo-navigation-menu-item"><KuloIcon name="add" size={16} /><Label className="kulo-navigation-menu-label">{t("新建项目", "New project")}</Label></Dropdown.Item>
              <Dropdown.Item id="manage" textValue={t("管理设备", "Manage devices")} className="kulo-navigation-menu-item"><KuloIcon name="devices" size={16} /><Label className="kulo-navigation-menu-label">{t("管理设备", "Manage devices")}</Label></Dropdown.Item>
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      </div>

      {deviceRes.error && <StatusAlert status="danger" title={deviceRes.error} className="shrink-0" action={<Button size="sm" variant="tertiary" onPress={() => void deviceRes.reload()}>{t("重试", "Retry")}</Button>} />}

      <nav ref={listRef} className="kulo-navigation-list scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label={t("项目列表", "Projects")}>
        {groups.map((group, idx) => (
          <div key={group.device?.id ?? idx} role="group" aria-label={group.device ? t(`${deviceLabel(group.device.id, group.device.name)}的项目`, `Projects on ${deviceLabel(group.device.id, group.device.name)}`) : undefined} className="flex min-w-0 flex-col">
            {(deviceFilter === ALL_PROJECT_DEVICES || deviceFilter === undefined) && group.device && (
              <div className="flex h-8 min-w-0 items-center gap-2 px-2 text-xs text-muted">
                <KuloIcon name="devices" size={14} className="shrink-0" />
                <span className="flex min-w-0 flex-1 items-center font-medium" title={deviceLabel(group.device.id, group.device.name)}><DeviceName name={group.device.name} isCurrent={isCurrent(group.device.id)} singleLine /></span>
                <DevicePresence online={group.device.online} showOnlineText={false} />
              </div>
            )}
            {group.projects.map((project) => {
              const projTopics = topicsByProject.get(project.id) ?? EMPTY_TOPICS;
              const archived = Boolean(showArchived[project.id]);
              const projMatch = Boolean(normalizedQuery && project.name.toLowerCase().includes(normalizedQuery));
              const visible = projTopics.filter((tp) => Boolean(tp.archived) === archived && (!normalizedQuery || projMatch || tp.title.toLowerCase().includes(normalizedQuery)));
              const isOpen = Boolean(expanded[project.id]) || Boolean(normalizedQuery);
              const menuLabel = t(`${project.name} 项目操作`, `${project.name} project actions`);
              return (
                <Disclosure key={project.id} data-project-id={project.id} isExpanded={isOpen} onExpandedChange={(open) => expandProject(project.id, open)} className="flex min-w-0 flex-col">
                  <div className="kulo-navigation-row kulo-project-row" data-selected={project.id === p.selectedProjectId || undefined}>
                    <Disclosure.Heading className="min-w-0">
                      <Disclosure.Trigger data-project-trigger className="kulo-project-trigger" onPress={() => p.onSelectedProjectChange(project.id)} aria-current={project.id === p.selectedProjectId ? "true" : undefined} aria-label={t(`${isOpen ? "收起" : "展开"}项目 ${project.name}`, `${isOpen ? "Collapse" : "Expand"} project ${project.name}`)}>
                        <Disclosure.Indicator className="ms-0 size-3.5 -rotate-90 text-muted data-[expanded=true]:rotate-0" />
                        <KuloIcon name="folder" size={18} className="shrink-0 text-muted" />
                        <span className="truncate" title={`${project.name}\n${project.workspaceDir}`}>{project.name}</span>
                        {project.availability !== "ready" && <span className="shrink-0 text-xs font-normal text-muted" title={project.error}>{project.availability === "offline" ? t("离线", "Offline") : t("不可用", "Unavailable")}</span>}
                      </Disclosure.Trigger>
                    </Disclosure.Heading>
                    <Button size="sm" variant="ghost" isIconOnly className="kulo-project-action" aria-label={t(`在 ${project.name} 新建会话`, `New conversation in ${project.name}`)} isDisabled={!p.connected} onPress={() => void p.onCreateTopic(project.id)}><KuloIcon name="add" size={16} /></Button>
                    <Dropdown>
                      <Button size="sm" variant="ghost" isIconOnly className="kulo-project-action" aria-label={menuLabel}><KuloIcon name="more" size={16} /></Button>
                      <Dropdown.Popover placement="bottom end">
                        <Dropdown.Menu className="kulo-navigation-menu" aria-label={menuLabel} disabledKeys={p.connected ? [] : ["rename", "delete"]} onAction={(k) => setModal(k === "rename" ? { kind: "rename", project, text: project.name, busy: false } : k === "delete" ? { kind: "delete", project, needsStop: false, busy: false } : null)}>
                          <Dropdown.Item id="rename" textValue={t("重命名项目", "Rename project")} className="kulo-navigation-menu-item"><KuloIcon name="edit" size={16} /><Label className="kulo-navigation-menu-label">{t("重命名", "Rename")}</Label></Dropdown.Item>
                          <Separator />
                          <Dropdown.Item id="delete" textValue={t("删除项目", "Delete project")} className="kulo-navigation-menu-item"><KuloIcon name="delete" size={16} /><Label className="kulo-navigation-menu-label">{t("删除项目", "Delete project")}</Label></Dropdown.Item>
                        </Dropdown.Menu>
                      </Dropdown.Popover>
                    </Dropdown>
                  </div>
                  <Disclosure.Content className="kulo-project-content">
                    <Disclosure.Body className="kulo-project-topic-list flex min-w-0 flex-col gap-0 p-0">
                      {visible.map((topic) => {
                        const counts = notificationsByTopic.get(topic.id) ?? EMPTY_TOPIC_NOTIFICATIONS;
                        return <TopicRow key={topic.id} layout="project" topic={topic} selected={topic.id === p.activeTopicId && !p.projectedTicketId} activity={topicActivity[topic.id]} attentionCount={counts.attentionCount} failureCount={counts.failureCount} onSelect={handleSelectTopic} onPatch={handlePatchTopic} onRequestDelete={handleRequestDeleteTopic} />;
                      })}
                      {visible.length === 0 && (
                        <Button variant="ghost" size="sm" className="min-w-0 justify-start gap-2 px-2 font-normal" isDisabled={!p.connected} onPress={() => void p.onCreateTopic(project.id)}>
                          <KuloIcon name="chat-add" size={16} className="shrink-0" />{t("新建会话", "New conversation")}
                        </Button>
                      )}
                      {(projTopics.some((tp) => tp.archived) || archived) && (
                        <Button variant="ghost" size="sm" className="self-start px-2 font-normal" onPress={() => setShowArchived((cur) => ({ ...cur, [project.id]: !archived }))}>
                          {archived ? t("返回活跃会话", "Back to active conversations") : t("已归档会话", "Archived conversations")}
                        </Button>
                      )}
                    </Disclosure.Body>
                  </Disclosure.Content>
                </Disclosure>
              );
            })}
          </div>
        ))}
        {!matchingProjects.length && (
          <div className="flex flex-col items-center gap-2 py-8 text-sm text-muted">
            {deviceRes.loading ? <Spinner size="sm" /> : <KuloIcon name="folder" size={22} />}
            <span>{p.query.trim() ? t("没有匹配的项目", "No matching projects") : t("暂无项目", "No projects yet")}</span>
          </div>
        )}
      </nav>

      {p.creating && <CreateProjectDialog devices={devices} currentDeviceId={resolvedCurrentId} initialDeviceId={deviceFilter !== ALL_PROJECT_DEVICES ? deviceFilter : undefined} onClose={() => p.onCreatingChange(false)} onCreated={handleCreated} />}

      <AppModal
        open={Boolean(renameOp)} onClose={() => setModal(null)} title={t("重命名项目", "Rename project")} size="sm" hideCloseButton busy={Boolean(renameOp?.busy)} bodyClassName="kulo-form-stack"
        footer={<><Button variant="tertiary" isDisabled={Boolean(renameOp?.busy)} onPress={() => setModal(null)}>{t("取消", "Cancel")}</Button><Button isPending={Boolean(renameOp?.busy)} isDisabled={!renameOp?.text.trim()} onPress={() => void submitModal()}>{t("保存", "Save")}</Button></>}
      >
        {renameOp?.error && <StatusAlert status="danger" title={renameOp.error} />}
        <TextField className="kulo-form-field" variant="secondary" fullWidth value={renameOp?.text ?? ""} onChange={(text) => setModal((cur) => (cur?.kind === "rename" ? { ...cur, text } : cur))} isDisabled={Boolean(renameOp?.busy)}>
          <Label>{t("项目名称", "Project name")}</Label>
          <Input autoFocus maxLength={120} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void submitModal(); }} />
        </TextField>
      </AppModal>

      <ConfirmDialog
        open={Boolean(deleteOp)} title={t("删除项目？", "Delete project?")}
        description={(
          <div className="flex flex-col gap-2">
            <span>
              {deleteOp ? t(`删除「${deleteOp.project.name}」及其会话，保留磁盘文件。`, `Delete “${deleteOp.project.name}” and its conversations. Files on disk will be kept.`) : ""}
              {mustStop ? t("关联的未结束任务将取消。", "Unfinished tasks will be cancelled.") : ""}
            </span>
            {deleteOp?.error && <span className="text-danger" role="alert">{deleteOp.error}</span>}
          </div>
        )}
        confirmLabel={mustStop ? t("停止任务并删除", "Stop tasks and delete") : t("删除项目", "Delete project")}
        isPending={Boolean(deleteOp?.busy)} onCancel={() => setModal(null)} onConfirm={() => void submitModal()}
      />
    </>
  );
}
