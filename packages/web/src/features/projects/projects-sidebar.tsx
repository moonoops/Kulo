import { ReauthorizeProject } from "./reauthorize-project";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Disclosure, Dropdown, Input, Label, Separator, Spinner, TextField } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { formatDeviceLabel } from "../../components/device-identity";
import { AppModal } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAbortableResource, useAsyncAction } from "../../lib/async-hooks";
import { deviceApi } from "../settings/device-api";
import { DeleteConfirmDialog, ErrAlert, icon, ModalActions, navMenuItem, topicRows, type TopicPatch } from "../topics/topic-row";
import { focusEl, groupBy, indexTopicNotifications, isObj, raf, readStorage, writeStorage } from "../topics/use-topic-activity";
import { CreateProjectDialog, deviceBadge, deviceOption } from "./create-project-dialog";
import { ALL_PROJECT_DEVICES as ALL, initialProjectDevice, knownDeviceId, projectDevices, projectTickets, unfinishedTicket, type DeviceView, type SidebarSharedProps } from "./project-model";

const FILTER_KEY = "kulo:projects:device";
const EXPANDED_KEY = "kulo:projects:expanded";
const savedFilter = () => ((v) => (typeof v === "string" ? v : null))(readStorage(FILTER_KEY));
export interface ProjectsSidebarProps extends SidebarSharedProps {
  currentDeviceId?: string; creating: boolean; onCreatingChange: (creating: boolean) => void;
  selectedProjectId?: string; onSelectedProjectChange: (projectId: string | undefined) => void;
  query: string; onQueryChange: (query: string) => void;
  onRequestDeleteTopic: (topic: P.TopicSummary) => void; onManageDevices: () => void;
}
type ModalOp = { kind: "rename" | "delete"; project: P.ProjectView; text: string; stop?: boolean };

export function ProjectsSidebar(p: ProjectsSidebarProps) {
  const { t } = useI18n();
  const {
    projects: prs, topics: tps, tickets: tks, topicActivity: act = {}, envs, connected: conn, query, activeTopicId: tid, selectedProjectId: spid,
    currentDeviceId: curDev, creating, projectNavigation: nav, onSelectedProjectChange: onSelPr, onCreatingChange: onAdd, onProjectsChange: setPrs, onCreateTopic: addTp,
  } = p;
  const activePid = tps.find((tp) => tp.id === tid)?.projectId;
  const [filter, setFilter] = useState<string | undefined>(() => savedFilter() ?? prs.find((pr) => pr.id === activePid && pr.dataPolicy === undefined)?.deviceId);
  const [exp, setExp] = useState<Record<string, boolean>>(() => {
    const raw = readStorage(EXPANDED_KEY);
    const s = isObj(raw) ? Object.fromEntries(Object.entries(raw).filter((e): e is [string, boolean] => typeof e[1] === "boolean")) : {};
    return activePid && !(activePid in s) ? { ...s, [activePid]: true } : s;
  });
  const [modal, setModal] = useState<ModalOp | null>(null);
  const [arch, setArch] = useState<Record<string, boolean>>({});
  const listRef = useRef<HTMLElement | null>(null);
  const devBtn = useRef<HTMLButtonElement>(null);
  const r = useRef({ tp: activePid ? `${tid}:${activePid}` : undefined, add: creating, p }).current;
  r.p = p;
  const setOpen = (id: string, o = true) => setExp((c) => {
    const next = { ...c, [id]: o };
    writeStorage(EXPANDED_KEY, next);
    return next;
  });
  const reveal = (pr: P.ProjectView) => {
    setOpen(pr.id, true);
    setFilter((c) => (c === ALL || pr.dataPolicy !== undefined ? ALL : pr.deviceId));
  };
  useEffect(() => {
    const prev = r.add;
    r.add = creating;
    if (prev && !creating) return raf(() => focusEl(devBtn.current));
  }, [creating]);
  const devRes = useAbortableResource(
    (sig) => deviceApi.get(sig) as Promise<DeviceView>,
    [curDev, envs.map((e) => `${e.id}:${e.name}:${e.online}`).join("|")],
    {
      enabled: conn, keepPreviousOnReload: false, fallbackError: t("读取设备失败", "Failed to load devices"),
      onSuccess: (v) => {
        const id = knownDeviceId(v, curDev);
        setFilter((c) => initialProjectDevice(c ?? savedFilter(), id, !!id, projectDevices(envs, r.p.projects, v.devices, id)));
      },
    },
  );
  useEffect(() => { if (conn && devRes.error) setFilter((c) => c ?? ALL); }, [conn, devRes.error]);
  const devView = conn ? devRes.data : null;
  const curId = knownDeviceId(devView, curDev);
  const devs = useMemo(() => projectDevices(envs, prs, devView?.devices, curId), [envs, prs, devView, curId]);
  useEffect(() => {
    const k = `${tid}:${activePid ?? ""}`;
    if (r.tp === k) return;
    const pr = prs.find((x) => x.id === activePid);
    if (activePid && !pr) return;
    r.tp = k;
    if (pr) reveal(pr);
  }, [tid, activePid, prs]);
  useEffect(() => { if (filter !== undefined) writeStorage(FILTER_KEY, filter); }, [filter]);
  useEffect(() => {
    const pr = nav && prs.find((x) => x.id === nav.projectId);
    if (!pr) return;
    p.onQueryChange("");
    reveal(pr);
    return raf(() => {
      const row = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-project-id]") ?? [])].find((el) => el.dataset.projectId === pr.id);
      row?.scrollIntoView({ block: "nearest" });
      focusEl(row?.querySelector("[data-project-trigger]"));
      p.onProjectNavigationHandled?.();
    });
  }, [nav]);

  const byProj = useMemo(() => {
    const m = groupBy(tps, (tp) => (tp.deletedAt ? undefined : tp.projectId ?? undefined));
    for (const l of m.values()) l.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt);
    return m;
  }, [tps]);
  const notices = useMemo(() => indexTopicNotifications(tks), [tks]);
  const onPatch = useCallback((patch: TopicPatch, tp: P.TopicSummary) => { void r.p.onPatchTopic(tp.id, patch); }, []);
  const rowCbs = { onSelect: p.onSelectTopic, onPatch, onRequestDelete: p.onRequestDeleteTopic };
  const all = !filter || filter === ALL;
  const selDev = devs.find((d) => d.id === filter);
  const cur = (id: string) => !!curId && id === curId;
  const dLbl = (d: { id: string; name: string }) => formatDeviceLabel(d.name, cur(d.id));
  const allLbl = t("全部设备", "All devices");
  const offLbl = t("离线", "Offline");
  const renLbl = t("重命名项目", "Rename project");
  const delLbl = t("删除项目", "Delete project");
  const selLbl = selDev ? dLbl(selDev) : devRes.loading && !filter ? t("读取设备…", "Loading devices…") : allLbl;
  const selTitle = selDev ? `${selLbl} · ${selDev.online ? t("在线", "Online") : offLbl}` : selLbl;
  const q = query.trim().toLowerCase();
  const pausedLabel = t("已暂停的项目", "Paused project");
  const paused = prs.filter((pr) => pr.dataPolicy !== undefined && !pr.deletedAt && (!q || pausedLabel.toLowerCase().includes(q)));
  const matching = useMemo(() => prs
    .filter((pr) => pr.dataPolicy === undefined && !pr.deletedAt && (all || pr.deviceId === filter)
      && (!q || pr.name.toLowerCase().includes(q) || (byProj.get(pr.id) ?? []).some((tp) => tp.title.toLowerCase().includes(q))))
    .sort((a, b) => b.updatedAt - a.updatedAt), [prs, all, filter, q, byProj]);
  useEffect(() => {
    if (!matching.some((pr) => pr.id === spid)) onSelPr(matching.find((pr) => pr.id === activePid)?.id ?? matching[0]?.id);
  }, [matching, spid, activePid, onSelPr]);
  const groups = useMemo(() => (all ? devs.flatMap((device) => {
    const projects = matching.filter((pr) => pr.deviceId === device.id);
    return projects.length ? [{ device, projects }] : [];
  }) : [{ device: selDev, projects: matching }]), [all, selDev, matching, devs]);

  const ren = modal?.kind === "rename" ? modal : null;
  const del = modal?.kind === "delete" ? modal : null;
  const stop = !!(del && (del.stop || projectTickets(del.project.id, tps, tks).some(unfinishedTicket)));
  const mAct = useAsyncAction(async (op: ModalOp) => {
    if (op.kind === "rename") {
      const { project } = await kuloRest.patchProject(op.project.id, { name: op.text.trim(), expectedRevision: op.project.revision });
      setPrs((c) => c.map((pr) => (pr.id === project.id ? project : pr)));
    } else {
      const { deleted } = await kuloRest.deleteProject(op.project.id, stop);
      setPrs((c) => c.filter((pr) => pr.id !== deleted));
      p.onTopicsChange((c) => c.filter((tp) => tp.projectId !== deleted));
    }
    setModal(null);
  }, {
    fallbackError: ren ? t("重命名失败", "Failed to rename") : t("删除项目失败", "Failed to delete project"),
    onError: (_m, err) => { if (err instanceof KuloApiError && err.code === "project_tasks_running") setModal((c) => (c ? { ...c, stop: true } : c)); },
  });
  const setOp = (next: ModalOp | null) => {
    mAct.clearError();
    setModal(next);
  };
  const submit = () => { if (modal && (modal.kind === "delete" || modal.text.trim())) void mAct.run(modal); };
  const onDevAct = (k: unknown) => (k === "manage" ? p.onManageDevices() : k === "create" ? onAdd(true)
    : setFilter(String(k) === ALL ? ALL : String(k).slice(7)));
  const renderProj = (pr: P.ProjectView) => {
    const list = byProj.get(pr.id) ?? [];
    const isArch = !!arch[pr.id];
    const vis = list.filter((tp) => !!tp.archived === isArch && (!q || pr.name.toLowerCase().includes(q) || tp.title.toLowerCase().includes(q)));
    const open = !!exp[pr.id] || !!q;
    const sel = pr.id === spid;
    const mLbl = t(`${pr.name} 项目操作`, `${pr.name} project actions`);
    return (
      <Disclosure key={pr.id} data-project-id={pr.id} isExpanded={open} onExpandedChange={(o) => setOpen(pr.id, o)} className="flex min-w-0 flex-col">
        <div className="kulo-navigation-row kulo-project-row" data-selected={sel || undefined}>
          <Disclosure.Heading className="min-w-0">
            <Disclosure.Trigger data-project-trigger className="kulo-project-trigger" onPress={() => onSelPr(pr.id)} aria-current={sel ? "true" : undefined}
              aria-label={t(`${open ? "收起" : "展开"}项目 ${pr.name}`, `${open ? "Collapse" : "Expand"} project ${pr.name}`)}>
              <Disclosure.Indicator className="ms-0 size-3.5 -rotate-90 text-muted data-[expanded=true]:rotate-0" />
              {icon("folder", 18, true)}<span className="truncate" title={`${pr.name}\n${pr.workspaceDir}`}>{pr.name}</span>
              {pr.availability !== "ready" && (
                <span className="shrink-0 text-xs font-normal text-muted" title={pr.error}>{pr.availability === "offline" ? offLbl : t("不可用", "Unavailable")}</span>
              )}
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Button size="sm" variant="ghost" isIconOnly className="kulo-project-action" aria-label={t(`在 ${pr.name} 新建会话`, `New conversation in ${pr.name}`)} isDisabled={!conn}
            onPress={() => void addTp(pr.id)}>{icon("add")}</Button>
          <Dropdown>
            <Button size="sm" variant="ghost" isIconOnly className="kulo-project-action" aria-label={mLbl}>{icon("more")}</Button>
            <Dropdown.Popover placement="bottom end">
              <Dropdown.Menu className="kulo-navigation-menu" aria-label={mLbl} disabledKeys={conn ? [] : ["rename", "delete"]}
                onAction={(k) => setOp(k === "rename" || k === "delete" ? { kind: k, project: pr, text: pr.name } : null)}>
                {navMenuItem("rename", t("重命名", "Rename"), icon("edit"), renLbl)}
                <Separator />
                {navMenuItem("delete", delLbl, <KuloIcon name="delete" size={16} />)}
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
        </div>
        <Disclosure.Content className="kulo-project-content"><Disclosure.Body className="kulo-project-topic-list flex min-w-0 flex-col gap-0 p-0">
          {pr.requiresAuthorization && <ReauthorizeProject project={pr} disabled={!conn} onChange={setPrs} />}
          {topicRows(vis, notices, act, p.projectedTicketId ? "" : tid, rowCbs, "project")}
          {!vis.length && (
            <Button variant="ghost" size="sm" className="min-w-0 justify-start gap-2 px-2 font-normal" isDisabled={!conn} onPress={() => void addTp(pr.id)}>
              {icon("chat-add", 16, "shrink-0")}{t("新建会话", "New conversation")}
            </Button>
          )}
          {(list.some((tp) => tp.archived) || isArch) && (
            <Button variant="ghost" size="sm" className="self-start px-2 font-normal" onPress={() => setArch((c) => ({ ...c, [pr.id]: !isArch }))}>
              {isArch ? t("返回活跃会话", "Back to active conversations") : t("已归档会话", "Archived conversations")}
            </Button>
          )}
        </Disclosure.Body></Disclosure.Content>
      </Disclosure>
    );
  };
  const onCreated = (pr: P.ProjectView) => {
    setPrs((c) => [pr, ...c.filter((x) => x.id !== pr.id)]);
    p.onQueryChange("");
    reveal(pr);
    onSelPr(pr.id);
    onAdd(false);
  };
  const devMenu = (
    <div className="shrink-0">
      <Dropdown>
        <Button ref={devBtn} size="sm" variant="ghost" fullWidth aria-label={t("选择项目设备", "Select project device")}
          className="kulo-navigation-control kulo-navigation-surface min-w-0 justify-start gap-2 px-2">
          {icon("devices", 17, true)}
          {selDev ? deviceBadge(selDev, cur(selDev.id), selTitle, "text-left") : <span className="min-w-0 flex-1 truncate text-left" title={selTitle}>{selLbl}</span>}
          {icon("chevron-down", 15, true)}
        </Button>
        <Dropdown.Popover placement="bottom start" className="w-72 max-w-[calc(100vw-2rem)]">
          <Dropdown.Menu className="kulo-navigation-menu" aria-label={t("项目设备", "Project devices")} selectionMode="single"
            selectedKeys={new Set([all ? ALL : `device:${filter}`])} disabledKeys={conn ? [] : ["create"]} onAction={onDevAct}>
            {navMenuItem(ALL, allLbl, <Dropdown.ItemIndicator />)}
            <Separator />
            {devs.map((d) => (
              <Dropdown.Item key={d.id} id={`device:${d.id}`} textValue={dLbl(d)} className="kulo-navigation-menu-item">
                <Dropdown.ItemIndicator />{deviceOption(d, cur(d.id), "kulo-navigation-menu-label ")}
              </Dropdown.Item>
            ))}
            <Separator />
            {navMenuItem("create", t("新建项目", "New project"), icon("add"))}
            {navMenuItem("manage", t("管理设备", "Manage devices"), icon("devices"))}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    </div>
  );
  return (
    <>
      {devMenu}
      {devRes.error && <ErrAlert title={devRes.error} cls="shrink-0" v="tertiary" retry={() => void devRes.reload()} />}
      <nav ref={listRef} className="kulo-navigation-list scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label={t("项目列表", "Projects")}>
        {groups.map((g, i) => (
          <div key={g.device?.id ?? i} role="group" aria-label={g.device ? t(`${dLbl(g.device)}的项目`, `Projects on ${dLbl(g.device)}`) : undefined} className="flex min-w-0 flex-col">
            {all && g.device && (
              <div className="flex h-8 min-w-0 items-center gap-2 px-2 text-xs text-muted">
                {icon("devices", 14, "shrink-0")}{deviceBadge(g.device, cur(g.device.id), dLbl(g.device), "font-medium")}
              </div>
            )}
            {g.projects.map(renderProj)}
          </div>
        ))}
        {all && paused.map((pr) => (
          <Disclosure key={pr.id} data-project-id={pr.id} className="flex min-w-0 flex-col" isExpanded={!!exp[pr.id]} onExpandedChange={(v) => setOpen(pr.id, v)}>
            <Disclosure.Heading>
              <Disclosure.Trigger data-project-trigger className="kulo-project-trigger">
                <Disclosure.Indicator className="ms-0 size-3.5 -rotate-90 text-muted data-[expanded=true]:rotate-0" />
                {icon("folder", 18, true)}<span className="truncate">{pausedLabel}</span>
              </Disclosure.Trigger>
            </Disclosure.Heading>
            <Disclosure.Content><Disclosure.Body className="px-2 text-sm text-muted">
              {t("当前无法保证资料只留在这台设备，项目已暂停。", "This project is paused because its data cannot be kept on this device.")}
            </Disclosure.Body></Disclosure.Content>
          </Disclosure>
        ))}
        {!matching.length && !(all && paused.length) && (
          <div className="flex flex-col items-center gap-2 py-8 text-sm text-muted">
            {devRes.loading ? <Spinner size="sm" /> : icon("folder", 22)}<span>{q ? t("没有匹配的项目", "No matching projects") : t("暂无项目", "No projects yet")}</span>
          </div>
        )}
      </nav>
      {creating && <CreateProjectDialog devices={devs} currentDeviceId={curId} initialDeviceId={all ? undefined : filter} onClose={() => onAdd(false)} onCreated={onCreated} />}
      <AppModal open={!!ren} onClose={() => setOp(null)} title={renLbl} size="sm" hideCloseButton busy={mAct.busy} bodyClassName="kulo-form-stack"
        footer={<ModalActions busy={mAct.busy} ok={!!ren?.text.trim()} label={t("保存", "Save")} onCancel={() => setOp(null)} onSubmit={submit} />}>
        {mAct.error && <ErrAlert title={mAct.error} />}
        <TextField className="kulo-form-field" variant="secondary" fullWidth value={ren?.text ?? ""} isDisabled={mAct.busy} onChange={(text) => setModal((c) => (c ? { ...c, text } : c))}>
          <Label>{t("项目名称", "Project name")}</Label>
          <Input autoFocus maxLength={120} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) submit(); }} />
        </TextField>
      </AppModal>
      <DeleteConfirmDialog open={!!del} title={t("删除项目？", "Delete project?")} stop={stop}
        body={del ? t(`删除「${del.project.name}」及其会话，保留磁盘文件。`, `Delete “${del.project.name}” and its conversations. Files on disk will be kept.`) : ""}
        confirmLabel={delLbl} busy={mAct.busy} error={mAct.error} onCancel={() => setOp(null)} onConfirm={submit} />
    </>
  );
}
