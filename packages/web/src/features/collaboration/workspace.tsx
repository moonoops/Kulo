import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KuloSettingsView, TopicSummary, WorkspaceAgent } from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { translate as t } from "../../kulo-i18n";
import type { FirstChatSetup } from "../chat/first-chat-ai";
import type { SidebarSharedProps } from "../projects/project-model";
import { chatModelPicker } from "../settings/main-brain-provider-options";
import type { CollaborationContextValue } from "./context";
import { useWorkspaceEfforts } from "./use-workspace-efforts";
import { disabledDirect, followedModel, specialistClients, specialistRole } from "./workspace-agents";

const TopicEditor = lazy(() => import("../topics/topic-editor").then(m => ({ default: m.TopicEditor })));
const AgentEditor = lazy(() => import("../settings/agent-editor").then(m => ({ default: m.AgentEditor })));

type Editor = { kind: "agent" | "topic"; id?: string; parentId?: string };
type Props = Pick<SidebarSharedProps, "topics" | "activeTopicId" | "connected" | "projects" | "envs" | "onProjectsChange" | "onTopicsChange"> & {
  scope?: string;
  settingsMode?: boolean;
  settings: KuloSettingsView | null;
  onSettingsUpdated: (settings: KuloSettingsView) => void;
  openTopic: (id: string) => void;
};

export function workspaceComposerSetup(
  topic: TopicSummary | undefined, workspace: Pick<CollaborationContextValue, "agents" | "editAgent">, firstChat?: FirstChatSetup,
  settings?: KuloSettingsView | null, openModels?: () => void,
) {
  if (topic?.assistant?.defaultModel || topic?.assistant?.mainBrain || disabledDirect(topic, workspace.agents)) return {};
  const scope = topic?.collaboration;
  if (!scope || topic.id === "root") return { firstChat };
  const members = workspace.agents.filter(a => a.enabled !== false && scope.members.includes(a.id));
  if (scope.legacyAssistant || members.some(a => a.assistant)) return {};
  if (members.some(a => specialistRole(a))) {
    if (followedModel(workspace.agents, settings)) return {};
    if (scope.kind === "direct" && members.length === 1 && settings &&
        chatModelPicker(settings.blocks.model.value, [], specialistClients(settings)).groups.length) {
      return { onConfigure: () => workspace.editAgent(members[0].id) };
    }
    if (openModels) return { onConfigure: openModels };
  }
  const id = scope.adminId ?? (scope.members.length === 1 ? scope.members[0] : undefined);
  if (id && !firstChat && members.some(a => a.id === id)) return { onConfigure: () => workspace.editAgent(id) };
  return { firstChat };
}

export function useWorkspaceCollaboration(p: Props) {
  const [editor, setEditor] = useState<Editor>();
  const [profiles, setAgents] = useState<WorkspaceAgent[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const reload = useCallback(async () => {
    if (!p.connected) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(undefined);
    try {
      const entries = await collaborationApi.listAgents(controller.signal);
      if (!controller.signal.aborted) setAgents(entries);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : t("无法读取 Agent", "Failed to load agents"));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [p.connected, p.scope]);
  useEffect(() => { setAgents([]); setEditor(undefined); }, [p.scope]);
  // Topic broadcasts also carry direct-chat creation, removal and rename across clients.
  const directs = p.topics.filter(x => x.id === "root" || x.collaboration?.kind === "direct");
  const roster = directs.map(x => [x.id, x.title, x.collaboration?.revision, x.collaboration?.enabled,
    x.collaboration?.avatar, x.assistantRevision, x.effortRevision].join(":")).sort().join("|");
  const disabledId = directs.find(x => x.collaboration?.enabled === false)?.id;
  const agents = useMemo(() => disabledId ? profiles.map(a => a.topicId === disabledId && a.enabled !== false
    ? { ...a, enabled: false } : a) : profiles, [profiles, disabledId]);
  useEffect(() => {
    void reload();
    window.addEventListener("kulo:workspace-agents-changed", reload);
    return () => {
      request.current?.abort();
      window.removeEventListener("kulo:workspace-agents-changed", reload);
    };
  }, [reload, roster, p.settings?.blocks.presentation.revision, p.settings?.blocks.model.revision, p.settings?.blocks.roles.revision]);
  const active = p.topics.find(topic => topic.id === p.activeTopicId);
  const readonly = disabledDirect(active, agents);
  const efforts = useWorkspaceEfforts(p.scope, p.connected && !p.settingsMode && !readonly ? active : undefined, p.settings, roster);
  const openTopic = useRef(p.openTopic);
  openTopic.current = p.openTopic;
  const value = useMemo<CollaborationContextValue>(() => ({
    agents, efforts, error, loading: p.connected && loading, available: agents.length > 0,
    reload, openTopic: id => openTopic.current(id), editAgent: id => setEditor({ kind: "agent", id }),
    editTopic: (id, parentId) => setEditor({ kind: "topic", id, parentId }),
  }), [agents, efforts, error, p.connected, loading, reload]);
  const onClose = () => setEditor(undefined);
  const dialogs = editor && <Suspense fallback={null}>
    {editor.kind === "agent" ?
      <AgentEditor key={editor.id ?? "new"} id={editor.id} settings={p.settings} topics={p.topics} onCreated={p.settingsMode ? undefined : p.openTopic} envs={p.envs} connected={p.connected}
        onSettingsUpdated={p.onSettingsUpdated} onClose={onClose} /> :
      <TopicEditor key={editor.id ?? "new"} id={editor.id} parentId={editor.parentId} topics={p.topics} projects={p.projects} envs={p.envs}
        connected={p.connected} activeTopicId={p.activeTopicId} settings={p.settings}
        onProjectsChange={p.onProjectsChange} onTopicsChange={p.onTopicsChange} onClose={onClose} />}
  </Suspense>;
  const historyOnly = active && readonly ? (
    <p role="status" className="break-words py-3 text-center text-sm text-muted">
      {t(`${active.title} 已关闭，当前会话只读。`, `${active.title} is disabled. This conversation is read-only.`)}
    </p>
  ) : undefined;
  return { value, dialogs, historyOnly };
}

export function useHistoryRail(scope: string | undefined, conversationMode: boolean, expanded: boolean, toggle: () => void) {
  const [search, setSearch] = useState(false);
  useEffect(() => { setSearch(false); }, [scope, conversationMode]);
  const history = search && conversationMode && expanded;
  const openHistory = () => {
    if (!expanded || history) toggle();
    setSearch(!history);
  };
  const toggleTasks = () => {
    setSearch(false);
    if (!history) toggle();
  };
  const closeHistory = () => {
    setSearch(false);
    if (expanded) toggle();
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>("[data-chat-history]")?.focus({ preventScroll: true }));
  };
  return { history, openHistory, toggleTasks, closeHistory };
}
