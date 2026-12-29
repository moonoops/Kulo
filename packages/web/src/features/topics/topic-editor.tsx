import { useState } from "react";
import { Button, Dropdown, Label } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { AppModal, FormField, SelectField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";
import { useCollaboration } from "../collaboration/context";
import type { SidebarSharedProps } from "../projects/project-model";
import { TabStrip } from "../settings/model-selection-fields";
import { WorkspaceAvatar, WorkspaceAvatarPicker } from "../settings/workspace-avatar";
import { TopicAvatar } from "./topic-avatar";
import { authorizeDirectories, currentDirectory, linkedDirectory, type TopicDirectory } from "./topic-directories";
import { TopicDirectoryList } from "./topic-directory-picker";
import { icon } from "./topic-row";
import { isChatParticipant, mergeSavedTopic } from "./topic-tree";
import "./topic-editor.css";

type TopicEditorProps = Pick<SidebarSharedProps, "topics" | "projects" | "envs" | "connected" | "onProjectsChange" | "onTopicsChange"> & {
  id?: string; parentId?: string; activeTopicId?: string; settings?: P.KuloSettingsView | null; onClose: () => void;
};

interface TopicDraft {
  title: string;
  members: string[];
  avatar?: string;
  adminId?: string;
  note: string;
  directories: TopicDirectory[];
}

export function changeMembership(draft: TopicDraft, id: string): TopicDraft {
  const members = draft.members.includes(id) ? draft.members.filter((m) => m !== id) : [...draft.members, id];
  return { ...draft, members, adminId: draft.adminId && members.includes(draft.adminId) ? draft.adminId : undefined };
}

function MemberPicker({ members, agents, available, disabled, onToggle }: {
  members: string[]; agents: readonly P.WorkspaceAgent[]; available: readonly P.WorkspaceAgent[];
  disabled: boolean; onToggle: (id: string) => void;
}) {
  const { t } = useI18n();
  const label = t("添加成员", "Add member");
  return <section aria-label={t("成员", "Members")} className="flex min-w-0 flex-col gap-1">
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm font-medium">{t("成员", "Members")}</span>
      <Dropdown>
        <Button variant="ghost" size="sm" className="gap-1" isDisabled={disabled || !available.length || members.length >= 32}>
          {icon("add")}{label}
        </Button>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu aria-label={label} onAction={(id) => onToggle(String(id))}>
            {available.map((agent) => <Dropdown.Item key={agent.id} id={agent.id} textValue={agent.name}>
              <WorkspaceAvatar agentId={agent.id} avatar={agent.avatar} name={agent.name} size={22} />
              <Label className="min-w-0 truncate">{agent.name}</Label>
            </Dropdown.Item>)}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    </div>
    <div className="flex min-w-0 flex-wrap gap-2">
      {members.map((id) => {
        const agent = agents.find((a) => a.id === id);
        const name = agent?.name ?? t("成员不可用", "Member unavailable");
        return <span key={id} className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-default pl-1.5">
          <WorkspaceAvatar agentId={agent?.id} avatar={agent?.avatar} name={name} size={22} />
          <span className="min-w-0 truncate text-sm" title={name}>{name}</span>
          {agent?.enabled === false && <span className="shrink-0 text-xs text-muted">{t("已停用", "Disabled")}</span>}
          <Button variant="ghost" size="sm" isIconOnly isDisabled={disabled} aria-label={t(`移除 ${name}`, `Remove ${name}`)}
            onPress={() => onToggle(id)}>{icon("close", 14, true)}</Button>
        </span>;
      })}
      {!members.length && <span role="status" className="text-sm text-muted">{t("至少添加一位成员", "Add at least one member")}</span>}
    </div>
  </section>;
}

export function TopicEditor(p: TopicEditorProps) {
  const { t } = useI18n();
  const { agents, openTopic, reload } = useCollaboration();
  const { id, projects, topics, connected, onClose } = p;
  const live = topics.find((topic) => topic.id === id);
  const [base] = useState(live);
  const parentId = p.parentId ?? base?.collaboration?.parentId;
  const parent = topics.find((topic) => topic.id === parentId);
  const item = !!parentId;
  const parentMembers = item ? parent?.collaboration?.members ?? ["kulo"] : undefined;
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const candidates = agents.filter(a => isChatParticipant(a) && (!parentMembers || parentMembers.includes(a.id)));
  // Preserve the parent's order. Never add an outsider or revive a hidden service as a fallback.
  const inherited = parentMembers?.filter(key => candidates.some(a => a.id === key));
  const title = item ? id ? t("事项设置", "Item settings") : t("新建事项", "New item")
    : id ? t("话题设置", "Topic settings") : t("新建话题", "New topic");
  const [initial] = useState<TopicDraft>(() => {
    const original = base?.collaboration;
    const grants = [...original?.directories ?? []];
    if (!item && base?.projectId && !grants.some(d => d.projectId === base.projectId)) {
      const folder = projects.find(d => d.id === base.projectId && !d.dataPolicy && d.deletedAt == null);
      grants.unshift({ projectId: base.projectId, grantRevision: folder?.grantRevision ?? 0 });
    }
    const current = candidates.find((agent) => agent.topicId === p.activeTopicId);
    const defaults = inherited ?? [base ? "kulo" : current?.id ?? "kulo"];
    return {
      title: base?.title ?? "", avatar: original?.avatar, members: original?.members ?? defaults,
      adminId: original?.adminId, note: original?.note ?? "",
      directories: grants.map((grant) => linkedDirectory(grant, projects)),
    };
  });
  const [draft, setDraft] = useState(initial);
  const [tab, setTab] = useState<"basic" | "note">("basic");
  const [conflict, setConflict] = useState(false);
  const available = candidates.filter((a) => !draft.members.includes(a.id));
  const retainedAdmin = agents.find(a => a.id === draft.adminId && !isChatParticipant(a));
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const label = draft.title.trim();
  const save = useAsyncAction(saveTopic, {
    fallbackError: t("保存失败，修改已保留。", "Could not save. Your edits are preserved."),
    onError: (_, cause) => {
      if (cause instanceof KuloApiError && cause.code === "collaboration_changed") setConflict(true);
    },
  });
  // The Hub broadcasts our own write before the POST resolves. Recheck conflicts
  // against the live list when the form is editable again, including after failure.
  const duplicate = !save.busy && label && label !== initial.title && topics.some((topic) => topic.id !== id && !topic.master && !topic.archived &&
    !topic.deletedAt && topic.collaboration?.kind !== "direct" &&
    topic.collaboration?.parentId === parentId && topic.title === label);
  const missing = (id && (!base || !live || live.archived || live.deletedAt || live.master || live.collaboration?.kind === "direct")) ||
    (item && (!parent || parent.deletedAt || parent.archived || parent.draft));
  const stale = conflict || (!save.busy && !!base && (base.collaboration?.revision !== live?.collaboration?.revision || base.title !== live?.title));
  const missingAgent = (retainedAdmin && retainedAdmin.id !== base?.collaboration?.adminId)
    || draft.members.some(key => !byId.has(key) || (parentMembers && !parentMembers.includes(key)) ||
      (!base?.collaboration?.members.includes(key) && !candidates.some(a => a.id === key)));
  const stranded = id && !item && topics.find((topic) => !topic.deletedAt && topic.collaboration?.parentId === id &&
    !topic.collaboration.members.some((member) => draft.members.includes(member)));
  const unavailable = !item && draft.directories.some((row) => row.grant && !currentDirectory(row, projects));
  const needsApproval = !item && draft.directories.some(row => currentDirectory(row, projects)?.requiresAuthorization);
  const needsGrant = !item && draft.directories.some((row) => !row.grant);
  const issue = !connected ? t("连接已断开。", "Disconnected.")
    : missing ? t("找不到可编辑的话题。", "The topic is no longer available.")
    : stale ? t("话题已在其他窗口修改，请重新打开设置。", "The topic changed elsewhere. Reopen its settings.")
    : missingAgent ? t("成员列表已变更，请重新选择。", "Membership changed. Select members again.")
    : !id && item && !candidates.length ? t("请先为所属话题添加一位可参与对话的成员。", "Add an active participant to the parent topic first.")
    : stranded && draft.members.length ? t(`请先给「${stranded.title}」保留一位成员。`, `Keep a member in “${stranded.title}” first.`)
    : undefined;
  const refresh = useAsyncAction(reload);
  const canSave = !!label && !!draft.members.length && (!id || dirty) && !issue && !unavailable && !needsApproval && !duplicate;

  function onGranted(row: TopicDirectory, project: P.ProjectView) {
    const grant = { projectId: project.id, grantRevision: project.grantRevision };
    p.onProjectsChange((old) => old.some((entry) => entry.id === project.id) ? old : [project, ...old]);
    setDraft((prev) => ({ ...prev, directories: prev.directories.map((entry) =>
      row === entry ? linkedDirectory(grant, [project]) : entry) }));
  }

  async function saveTopic() {
    if (!canSave) return;
    const input: P.CollaborationTopicInput = {
      title: label, members: draft.members,
      ...(id ? { id, revision: base?.collaboration?.revision ?? 0 } : {}),
    };
    if (item) input.parentId = parentId;
    else {
      input.avatar = draft.avatar ?? null;
      input.adminId = draft.adminId ?? null;
      input.note = draft.note;
      input.directories = await authorizeDirectories(draft.directories, projects, kuloRest.createProject, onGranted);
    }
    const saved = await collaborationApi.saveTopic(input);
    p.onTopicsChange((old) => mergeSavedTopic(old, saved, !id));
    if (!id) await openTopic(saved.id, "created");
    onClose();
  }
  const update = (change: Partial<TopicDraft>) => {
    save.clearError();
    setDraft((old) => ({ ...old, ...change }));
  };
  const submit = () => {
    if (!canSave || save.busy) return;
    if (needsGrant && tab !== "basic") setTab("basic");
    else void save.run();
  };
  const info = <div className="kulo-form-stack text-foreground">
    <div className="flex min-w-0 items-center gap-4">
      {!item && <WorkspaceAvatarPicker size={64} name={draft.title} avatar={draft.avatar} onChange={(avatar) => update({ avatar })}
        disabled={save.busy || !connected} settings={p.settings} resetLabel={t("使用成员头像", "Use member avatars")}>
        {draft.avatar ? undefined : <TopicAvatar title={draft.title} size={64} members={draft.members} agents={agents} />}
      </WorkspaceAvatarPicker>}
      <FormField flex label={item ? t("事项名称", "Item name") : t("名称", "Name")}
        value={draft.title} maxLength={120} autoFocus={!id} onChange={(name) => update({ title: name })}
        isReadOnly={save.busy} onEnter={needsGrant ? undefined : submit}
        errorMessage={duplicate ? t("名称已使用。", "This name is already in use.") : undefined} />
    </div>
    <MemberPicker members={draft.members} agents={agents} available={available} disabled={save.busy}
      onToggle={(member) => update(changeMembership(draft, member))} />
    {!item && <>
      <SelectField label={t("管理员", "Admin")} value={retainedAdmin ? null : draft.adminId ?? "none"} isDisabled={save.busy}
        placeholder={retainedAdmin?.enabled === false ? t(`${retainedAdmin.name}（已停用）`, `${retainedAdmin.name} (disabled)`) : retainedAdmin?.name}
        onChange={(value) => update({ adminId: value === "none" ? undefined : value })}
        options={[{ value: "none", label: t("无", "None") }, ...draft.members.filter(id =>
          candidates.some(a => a.id === id)).map((value) => ({
          value, label: byId.get(value)?.name ?? t("成员不可用", "Member unavailable"),
        }))]} />
      <TopicDirectoryList fixedDirectory={base?.projectId ?? undefined} rows={draft.directories} projects={projects} onProjectsChange={p.onProjectsChange} envs={p.envs}
        connected={connected} disabled={save.busy} onChange={(directories) => update({ directories })} />
    </>}
  </div>;
  return <AppModal open title={title} onClose={onClose} size={item ? "md" : "lg"} busy={save.busy}
    isDirty={dirty} confirmDiscardWhenDirty dialogClassName={item ? undefined : "kulo-topic-editor"}
    bodyClassName="flex min-h-0 flex-1 flex-col gap-3"
    footer={<>
      <Button variant="ghost" isDisabled={save.busy} onPress={onClose}>{t("取消", "Cancel")}</Button>
      <Button isPending={save.busy} isDisabled={!canSave} onPress={submit}>
        {needsGrant ? tab === "basic" ? id ? t("授权并保存", "Allow and save") : t("授权并创建", "Allow and create")
          : t("核对目录", "Review folders") : id ? t("保存", "Save") : t("创建", "Create")}
      </Button>
    </>}>
    {(issue || save.error || refresh.error) && <StatusAlert status="danger" action={missingAgent && connected && (
      <Button variant="ghost" size="sm" isPending={refresh.busy} onPress={() => void refresh.run()}>{t("刷新成员", "Refresh members")}</Button>
    )}>{save.error || refresh.error || issue}</StatusAlert>}
    {!missing && (item ? info : <TabStrip ariaLabel={title} selectedKey={tab} onChange={setTab}
      rootClass="flex min-h-0 min-w-0 flex-1 flex-col" panelClass="scrollbar min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 pt-4"
      items={[
        { id: "basic", label: t("基本信息", "General"), content: info },
        { id: "note", label: "TOPIC.md", content: <FormField ariaLabel="TOPIC.md" multiline rows={14} maxLength={32_000}
          inputClassName="kulo-topic-document" value={draft.note} isReadOnly={save.busy} onChange={(note) => update({ note })} /> },
      ]} />)}
  </AppModal>;
}
