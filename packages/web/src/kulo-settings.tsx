/** Kulo Settings Board & Right Settings Assistant Rail (HeroUI v3). */
import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { Button, Spinner } from "@heroui/react";
import type { CapabilitiesWorkspaceSnapshot, ClusterFailoverCandidate, ClusterLocalStatusView, ConnectionWorkspaceSnapshot, EnvNodeDescriptor, KuloSettingsView, ProjectView, TicketCardView, TopicSummary } from "@kulo/protocol";
import { StatusAlert } from "./components/ui-primitives";
import { ArchivedConversationsModule } from "./features/settings/archived-conversations-module";
import type { CapabilityAssistantRequest, CapabilityTarget } from "./features/settings/capabilities-module";
import type { CapabilityView } from "./features/settings/capability-views";
import type { ConnectionPrepare } from "./features/settings/connections-module";
import type { RecentWorkSource } from "./features/settings/recent-work-updates";
import { ScheduledTasksModule, type ScheduledTaskActions } from "./features/settings/scheduled-tasks-module";
import type { SettingsAssistantEntryIntent, SshCredentialPrefill } from "./features/settings/settings-assistant-actions";
import { SETTINGS_MODULES, type SettingsModuleId } from "./features/settings/settings-helpers";
import type { PersonalBotsController } from "./features/personal-bots/use-personal-bots";
import type { SettingsPage } from "./features/settings/settings-pages";
import type { SystemPermissionEntry } from "./features/system-permissions/system-permissions";
import type { AssistantWorkspaceView } from "./kulo-api";
import { translate as t, useI18n } from "./kulo-i18n";

export { KuloSettingsRail } from "./features/settings/settings-rail";
export { SETTINGS_MODULES, type SettingsModuleId };

const ExecutorPreferences = lazy(() => import("./features/settings/executor-preferences").then(m => ({ default: m.ExecutorPreferences })));
const AppearanceModule = lazy(() => import("./features/settings/appearance-module").then((m) => ({ default: m.AppearanceModule })));
const AgentsModule = lazy(() => import("./features/settings/agents-module").then((m) => ({ default: m.AgentsModule })));
const IdentityModule = lazy(() => import("./features/settings/identity-module").then((m) => ({ default: m.IdentityModule })));
const MachinesModule = lazy(() => import("./features/settings/machines-module").then((m) => ({ default: m.MachinesModule })));
const SystemPermissionsModule = lazy(() => import("./features/settings/system-permissions-module").then((m) => ({ default: m.SystemPermissionsModule })));
const ModelsModule = lazy(() => import("./features/settings/models-module").then((m) => ({ default: m.ModelsModule })));
const CapabilitiesModule = lazy(() => import("./features/settings/capabilities-module").then((m) => ({ default: m.CapabilitiesModule })));
const ConnectionsModule = lazy(() => import("./features/settings/connections-module").then((m) => ({ default: m.ConnectionsModule })));
const UserPreferencesModule = lazy(() => import("./features/settings/user-preferences-module").then((m) => ({ default: m.UserPreferencesModule })));
const BuiltinMemorySection = lazy(() => import("./features/settings/builtin-memory-section").then((m) => ({ default: m.BuiltinMemorySection })));
const DataProtectionSection = lazy(() => import("./features/settings/data-protection-section").then((m) => ({ default: m.DataProtectionSection })));

export interface KuloSettingsBoardProps {
  page?: SettingsPage; onSelectSettingsPage?: (page: SettingsPage) => void;
  module: SettingsModuleId; settings: KuloSettingsView | null; envs: EnvNodeDescriptor[];
  tickets?: TicketCardView[]; ticketsLoaded?: boolean; scheduledTaskActions?: ScheduledTaskActions;
  topics?: TopicSummary[]; projects?: Pick<ProjectView, "id" | "name">[]; topicsLoaded?: boolean;
  snapshotError?: string | null; onSnapshotRefresh?: () => Promise<void> | void; onTopicRestored?: (topic: TopicSummary) => void;
  onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
  entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
  capabilities?: CapabilitiesWorkspaceSnapshot | null; clientId?: string; capabilitiesLoading?: boolean;
  capabilitiesError?: string | null; connected?: boolean; capabilityRequestsDisabled?: boolean;
  capabilityTarget?: CapabilityTarget; capabilityView?: CapabilityView; onCapabilityViewChange?: (view: CapabilityView) => void;
  voiceSettingsRequested?: boolean; onCapabilityRequest?: CapabilityAssistantRequest; onCapabilitiesRefresh?: () => void;
  topicId?: string; recentWorkSource?: RecentWorkSource; connections?: ConnectionWorkspaceSnapshot | null;
  connectionsLoading?: boolean; connectionsError?: string | null; connectionPreparing?: boolean;
  onConnectionPrepare?: ConnectionPrepare; onConnectionsRefresh?: () => void;
  assistantWorkspace?: AssistantWorkspaceView | null; onAssistantWorkspaceUpdated?: (next: AssistantWorkspaceView) => void;
  onRequestAssistantPrompt?: (prompt: string) => void;
  permissionEntry?: SystemPermissionEntry | null; onPermissionEntryHandled?: (id: string) => void;
  onOpenModels?: () => void; onNavigateSettings?: (entry: SettingsAssistantEntryIntent) => Promise<void>;
  clusterStatus?: ClusterLocalStatusView | null; suppressHubOfflineAlert?: boolean;
  onPromoteCandidate?: (candidate: ClusterFailoverCandidate) => void;
  onRequestHandover?: (targetNodeId: string, targetName: string) => void;
  personalBots?: PersonalBotsController;
  onOpenPersonalBot?: (accountId: string) => void;
}

const HUB_MODULES = new Set<SettingsModuleId>(["models", "workers", "identity"]);
const EAGER_MODULES = new Set<SettingsModuleId>(["schedules", "archives"]);
const NOOP = () => {};
const ASYNC_NOOP = async () => {};

export function KuloSettingsBoard(p: KuloSettingsBoardProps) {
  useI18n();
  const { module, settings, envs, connected = true, projects = [], suppressHubOfflineAlert = false } = p;
  const localEnvId = envs.find((d) => d.kind === "local")?.id;
  const openModels = p.onOpenModels ?? (p.onSelectSettingsPage ? () => {
    p.onSelectSettingsPage!("models");
  } : p.onNavigateSettings ? () => { void p.onNavigateSettings!({ id: crypto.randomUUID(), module: "models" }).catch(NOOP); } : undefined);
  const openSshCredentials = p.onNavigateSettings ? (action: "create" | "verify", sshPrefill?: SshCredentialPrefill) => {
    void p.onNavigateSettings!({
      id: crypto.randomUUID(), module: "connections", tab: "credential",
      ...(action === "create" ? { intent: "add-ssh-credential" as const } : {}),
      ...(sshPrefill ? { sshPrefill } : {}),
    }).catch(NOOP);
  } : undefined;

  const { page } = p;
  useEffect(() => {
    if (page !== "memory" || p.entryIntent?.intent !== "configure-memory") return;
    p.onIntentHandled?.(p.entryIntent.id);
  }, [page, p.entryIntent?.id, p.onIntentHandled]);
  const intent = { entryIntent: p.entryIntent, onIntentHandled: p.onIntentHandled };
  const hubCommon = { connected, onSettingsUpdated: p.onSettingsUpdated, onDirtyChange: p.onDirtyChange };
  const snapCommon = { connected, loadError: p.snapshotError ?? null, onRefresh: p.onSnapshotRefresh };

  const renderers: Record<SettingsModuleId, () => ReactNode> = {
    schedules: () => <ScheduledTasksModule {...snapCommon} tickets={p.tickets ?? []} loaded={Boolean(p.ticketsLoaded)} actions={p.scheduledTaskActions} />,
    archives: () => <ArchivedConversationsModule {...snapCommon} topics={p.topics ?? []} projects={projects} loaded={Boolean(p.topicsLoaded)} onRestored={p.onTopicRestored} />,
    connections: () => (
      <ConnectionsModule {...intent} envs={envs} clientId={p.clientId} snapshot={p.connections ?? null} loading={Boolean(p.connectionsLoading)} error={p.connectionsError ?? null} connected={connected}
        localEnvId={localEnvId} preparing={Boolean(p.connectionPreparing)} onPrepare={p.onConnectionPrepare ?? ASYNC_NOOP} onRefresh={p.onConnectionsRefresh ?? NOOP}
        assistant={p.assistantWorkspace} onAssistantUpdated={p.onAssistantWorkspaceUpdated} onRequestAssistantPrompt={p.onRequestAssistantPrompt} />
    ),
    capabilities: () => (
      <CapabilitiesModule
        clientId={p.clientId} snapshot={p.capabilities ?? null} settings={settings} loading={Boolean(p.capabilitiesLoading)} error={p.capabilitiesError ?? null}
        connected={connected} requestsDisabled={Boolean(p.capabilityRequestsDisabled)} localHost={Boolean(p.connections?.localHost)} envs={envs} target={p.capabilityTarget}
        view={p.capabilityView} onViewChange={p.onCapabilityViewChange} voiceSettingsRequested={Boolean(p.voiceSettingsRequested)}
        onRequest={p.onCapabilityRequest ?? NOOP} onRefresh={p.onCapabilitiesRefresh ?? NOOP} onDirtyChange={p.onDirtyChange} onOpenModels={openModels} />
    ),
    models: () => settings && (
      <ModelsModule {...hubCommon} {...intent} settings={settings} envs={envs} />
    ),
    workers: () => settings && (
      <AgentsModule connected={connected} settings={settings} envs={envs}
        personalBots={p.personalBots} onOpenPersonalBot={p.onOpenPersonalBot} />
    ),
    identity: () => {
      if (!settings) return null;
      if (page === "profile") return <UserPreferencesModule {...hubCommon} settings={settings} />;
      if (page === "memory") return <>
        <DataProtectionSection connected={connected} />
        <ExecutorPreferences page="memory" settings={settings} {...hubCommon} />
        <BuiltinMemorySection connected={connected} settings={settings} topics={p.topics} onOpenModels={openModels} />
        <ConnectionsModule {...intent} informationOnly clientId={p.clientId} snapshot={p.connections ?? null} loading={Boolean(p.connectionsLoading)}
          error={p.connectionsError ?? null} connected={connected} preparing={Boolean(p.connectionPreparing)}
          onPrepare={p.onConnectionPrepare ?? ASYNC_NOOP} onRefresh={p.onConnectionsRefresh ?? NOOP} />
      </>;
      return <IdentityModule {...hubCommon} {...intent} profileOnly={page === "assistantProfile"} settings={settings} topicId={p.topicId} recentWorkSource={p.recentWorkSource} />;
    },
    machines: () => (
      <MachinesModule {...intent} envs={envs} onRoleChanged={p.onSnapshotRefresh} clusterStatus={p.clusterStatus} suppressHubOfflineAlert={suppressHubOfflineAlert}
        onPromoteCandidate={p.onPromoteCandidate} onRequestHandover={p.onRequestHandover} connections={p.connections ?? null}
        connectionsLoading={Boolean(p.connectionsLoading)} onOpenSshCredentials={openSshCredentials} />
    ),
    permissions: () => <>
      <SystemPermissionsModule envs={envs} connected={connected} entry={p.permissionEntry} onEntryHandled={p.onPermissionEntryHandled} />
      {settings && <ExecutorPreferences page="permissions" settings={settings} {...hubCommon} />}
    </>,
    appearance: () => <>
      <AppearanceModule settings={settings} {...hubCommon} />
      {settings && <ExecutorPreferences page="appearance" settings={settings} {...hubCommon} />}
    </>,
  };

  const content = renderers[module]();
  const fallback = <div className="flex flex-1 items-center justify-center py-12"><Spinner size="md" aria-label={t("加载设置", "Loading settings")} /></div>;
  return (
    <div className="kulo-settings-board" data-settings-module={module} data-kulo-navigation-key={`settings:${page ?? module}`} data-kulo-navigation="content">
      <div key={page ?? module} className="kulo-settings-page">
        {HUB_MODULES.has(module) && !settings && !(suppressHubOfflineAlert && !connected) && (
          <div className="kulo-settings-form">
            <StatusAlert
              status={connected ? "default" : "warning"}
              title={connected ? t("正在读取设置…", "Loading settings…") : t("与主机连接已断开，可在「设备互联」检查连接或断开主机。", "Disconnected from host. Check Device Connections to reconnect or leave.")}
              action={p.onSnapshotRefresh && <Button size="sm" variant="tertiary" onPress={() => void p.onSnapshotRefresh!()}>{t("重试", "Retry")}</Button>}
            />
          </div>
        )}
        {EAGER_MODULES.has(module) ? content : <Suspense fallback={fallback}>{content}</Suspense>}
      </div>
    </div>
  );
}
