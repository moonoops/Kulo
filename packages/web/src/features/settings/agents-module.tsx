import { useState } from "react";
import { Button, Spinner } from "@heroui/react";
import type { EnvNodeDescriptor, KuloSettingsView, ProjectView, SlotSummary, WorkspaceAgent } from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { KuloApiError } from "../../kulo-api";
import { FoldSection, StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useDirtyEffect, useKeyedAction } from "../../lib/async-hooks";
import { useCollaboration } from "../collaboration/context";
import { specialistClients, specialistRole } from "../collaboration/workspace-agents";
import { PersonalBotsModule } from "../personal-bots/personal-bots-settings";
import type { PersonalBotsController } from "../personal-bots/use-personal-bots";
import { ConcurrencyModule } from "./concurrency-module";
import { chatModelPicker } from "./main-brain-provider-options";
import { buildProviderModelGroups } from "./settings-helpers";
import { SettingsList, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { srSwitch } from "./settings-shared-utils";
import { useProviderCatalog } from "./use-provider-catalog";
import { WorkspaceAvatar } from "./workspace-avatar";

export function AgentsModule({
  settings, slots, envs, onSettingsUpdated, onDirtyChange,
  personalBots, onOpenPersonalBot, connected = true, onShowIdentity,
}: {
  settings: KuloSettingsView; slots?: SlotSummary; envs?: EnvNodeDescriptor[];
  projects?: Pick<ProjectView, "id" | "name">[];
  onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
  connected?: boolean; personalBots?: PersonalBotsController;
  onOpenPersonalBot?: (accountId: string) => void; onShowIdentity?: () => void;
}) {
  const { t } = useI18n();
  const [dirty, setRuntimeDirty] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  useDirtyEffect(dirty, onDirtyChange);
  const { agents, editAgent, openTopic, loading, error, reload } = useCollaboration();
  const { providers, loading: loadingModels } = useProviderCatalog(settings);
  const toggle = useKeyedAction(t("未能更改启用状态，请重试。", "Could not change the Agent status. Try again."));
  const [conflict, setConflict] = useState(false);
  const changing = !!toggle.busy;
  useSettingsPending(changing);
  function setEnabled(agent: WorkspaceAgent, enabled: boolean) {
    if (agent.systemRole !== "evolver" || !connected || changing || conflict) return;
    const { id, name, revision } = agent;
    void toggle.run(id, () => collaborationApi.saveAgent({ id, name, revision, enabled }), {
      onError: (message, cause) => {
        const stale = cause instanceof KuloApiError && cause.code === "collaboration_changed";
        setConflict(stale);
        toggle.setError(stale ? t("Agent 已在其他窗口修改，请重新加载。", "This Agent changed elsewhere. Reload it to continue.") : message);
      },
    });
  }
  const base = settings.blocks.model.value;
  const groups = buildProviderModelGroups(base, providers);
  const orchestrator = agents.find((a) => specialistRole(a) === "orchestrator");

  return (
    <>
      <SettingsSection title="Agent"
        status={loading && !agents.length && <Spinner size="sm" aria-label={t("加载中", "Loading")} />}
        action={(
          <Button variant="secondary" size="sm" isDisabled={!connected || !agents.length} onPress={() => editAgent()}>
            <KuloIcon name="add" size={16} />{t("新建 Agent", "New Agent")}
          </Button>
        )}>
        {error && <StatusAlert status="danger" action={
          <Button variant="ghost" size="sm" isDisabled={loading || !connected} onPress={() => void reload()}>{t("重试", "Retry")}</Button>
        }>{error}</StatusAlert>}
        {agents.length > 0 && (
          <SettingsList label="Agent">
            {agents.map((a) => {
              const role = specialistRole(a);
              const canToggle = role === "evolver";
              const model = a.assistant ? { ...base, ...a.assistant, mainBrain: a.assistant.mainBrain, defaultProvider: a.assistant.defaultProvider } : base;
              const picker = chatModelPicker(model, groups, role ? specialistClients(settings) : settings.externalClients, envs);
              const selected = picker.selected?.models.find((m) => m.id === picker.active.modelId);
              const source = selected ? picker.selected?.label : picker.missing ?? (loadingModels ? t("加载中…", "Loading…") : t("不可用", "Unavailable"));
              const label = a.assistant ? [source, selected?.name ?? picker.active.modelId].filter(Boolean).join(" · ")
                : role ? t("跟随 Kulo", "Follow Kulo") : t("未选择", "Not selected");
              return (
                <div key={a.id} className="flex min-w-0 items-center">
                  <Button variant="ghost" className="kulo-settings-list-row min-w-0 flex-1 justify-start" isDisabled={changing && canToggle}
                    aria-label={t(`设置 ${a.name}`, `Edit ${a.name}`)} aria-description={label} onPress={() => editAgent(a.id)}>
                    <WorkspaceAvatar agentId={a.id} name={a.name} avatar={a.avatar} size={32} />
                    <span className="contents min-w-0 flex-1 flex-col text-start @max-[480px]:flex">
                      <span className="min-w-0 flex-1 truncate text-start font-normal @max-[480px]:flex-none">{a.name}</span>
                      <span className="max-w-[50%] truncate font-normal text-muted @max-[480px]:max-w-full @max-[480px]:text-xs" title={label}>{label}</span>
                    </span>
                    <KuloIcon name="chevron-right" size={16} />
                  </Button>
                  {canToggle && <div className="flex shrink-0 items-center gap-2 pe-4">
                    {changing && <Spinner size="sm" aria-label={t("保存中", "Saving")} />}
                    {srSwitch({ label: t(`启用 ${a.name}`, `Enable ${a.name}`), isSelected: a.enabled !== false,
                      isDisabled: !connected || conflict || !!error, isReadOnly: changing || loading,
                      onChange: enabled => setEnabled(a, enabled) })}
                  </div>}
                </div>
              );
            })}
          </SettingsList>
        )}
        {toggle.error && <StatusAlert status="danger" action={conflict && (
          <Button variant="ghost" size="sm" isDisabled={!connected || loading} onPress={() => {
            void reload().then(() => { setConflict(false); toggle.setError(undefined); });
          }}>{t("重新加载", "Reload")}</Button>
        )}>{toggle.error}</StatusAlert>}
      </SettingsSection>
      {personalBots && <PersonalBotsModule connected={connected} controller={personalBots} settings={settings} onOpenPersonalBot={onOpenPersonalBot} />}
      <FoldSection title={t("运行设置", "Runtime")}
        isExpanded={advanced || dirty} onExpandedChange={setAdvanced}>
        {(onShowIdentity || orchestrator?.topicId) && (
          <div className="flex flex-wrap items-center gap-2">
            {onShowIdentity && <Button variant="secondary" size="sm"
              onPress={onShowIdentity}>{t("助理身份", "Assistant identity")}<KuloIcon name="chevron-right" size={16} /></Button>}
            {orchestrator?.topicId && <Button variant="secondary" size="sm" isDisabled={!connected}
              onPress={() => openTopic(orchestrator.topicId)}><KuloIcon name="forum" size={16} />{t(`打开 ${orchestrator.name} 原话题`, `Open ${orchestrator.name} conversation`)}</Button>}
          </div>
        )}
        <ConcurrencyModule settings={settings} slots={slots} onSettingsUpdated={onSettingsUpdated} onDirtyChange={setRuntimeDirty} />
      </FoldSection>
    </>
  );
}
