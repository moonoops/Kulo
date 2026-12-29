import { useEffect, useMemo, useState } from "react";
import { Button, Spinner, Table } from "@heroui/react";
import { isPlanServiceAgent, type EnvNodeDescriptor, type KuloSettingsView, type WorkspaceAgent } from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { KuloApiError } from "../../kulo-api";
import { SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useKeyedAction } from "../../lib/async-hooks";
import { useCollaboration } from "../collaboration/context";
import { specialistClients, specialistRole } from "../collaboration/workspace-agents";
import { PersonalBotsModule } from "../personal-bots/personal-bots-settings";
import type { PersonalBotsController } from "../personal-bots/use-personal-bots";
import { chatModelPicker } from "./main-brain-provider-options";
import { buildProviderModelGroups } from "./settings-helpers";
import { SettingsSection } from "./settings-layout";
import type { SettingsAssistantEntryIntent } from "./settings-assistant-actions";
import { useSettingsPending } from "./settings-save-activity";
import { cellCls, srSwitch, TableCols, td } from "./settings-shared-utils";
import { useProviderCatalog } from "./use-provider-catalog";
import { WorkspaceAvatar } from "./workspace-avatar";
import "./agents-module.css";

function agentRank(agent: WorkspaceAgent) {
  if (agent.id === "kulo") return 0;
  return agent.systemRole === "evolver" ? 1 : 2;
}

function canToggleAgent(agent: WorkspaceAgent) {
  return agent.id !== "kulo" && !isPlanServiceAgent(agent);
}

export function AgentsModule({
  settings, envs, personalBots, onOpenPersonalBot, entryIntent, onIntentHandled, connected = true,
}: {
  settings: KuloSettingsView; envs?: EnvNodeDescriptor[];
  connected?: boolean; personalBots?: PersonalBotsController;
  onOpenPersonalBot?: (accountId: string) => void;
  entryIntent?: SettingsAssistantEntryIntent | null; onIntentHandled?: (id: string) => void;
}) {
  const { t, locale } = useI18n();
  const { agents, editAgent, loading, error, reload } = useCollaboration();
  useEffect(() => {
    if (entryIntent?.module !== "identity" || entryIntent.intent !== "edit-soul") return;
    if (!agents.some((a) => a.id === "kulo")) return;
    editAgent("kulo", "soul");
    onIntentHandled?.(entryIntent.id);
  }, [entryIntent?.id, agents, editAgent, onIntentHandled]);
  const orderedAgents = useMemo(() => {
    const names = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    return agents.filter(a => !isPlanServiceAgent(a)).sort((a, b) => agentRank(a) - agentRank(b) || names.compare(a.name, b.name));
  }, [agents, locale]);
  const { providers, loading: loadingModels } = useProviderCatalog(settings);
  const toggle = useKeyedAction(t("未能更改启用状态，请重试。", "Could not change the Agent status. Try again."));
  const [conflict, setConflict] = useState(false);
  const changing = !!toggle.busy;
  useSettingsPending(changing);
  function setEnabled(agent: WorkspaceAgent, enabled: boolean) {
    if (!canToggleAgent(agent) || !connected || loading || changing || conflict || error) return;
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

  return (
    <>
      <SettingsSection title="Agent"
        status={loading && !orderedAgents.length && <Spinner size="sm" aria-label={t("加载中", "Loading")} />}
        action={(
          <Button variant="secondary" size="sm" isDisabled={!connected || !orderedAgents.length} onPress={() => editAgent()}>
            <KuloIcon name="add" size={16} />{t("新建 Agent", "New Agent")}
          </Button>
        )}>
        {error && <StatusAlert status="danger" action={
          <Button variant="ghost" size="sm" isDisabled={loading || !connected} onPress={() => void reload()}>{t("重试", "Retry")}</Button>
        }>{error}</StatusAlert>}
        {orderedAgents.length > 0 && (
          <SettingsTable ariaLabel="Agent" busy={loading || changing} contentClassName="kulo-agents-table" columns={<TableCols cols={[
            ["name", t("名称", "Name"), "primary", true], ["model", t("模型", "Model"), "model"],
            ["enabled", t("启用", "Enable"), "toggle"], ["actions", t("操作", "Actions"), "actions"],
          ]} />}>
            {orderedAgents.map((a) => {
              const role = specialistRole(a);
              const canToggle = canToggleAgent(a);
              const saving = toggle.busy === a.id;
              const edit = () => editAgent(a.id);
              const model = a.assistant ? { ...base, ...a.assistant, mainBrain: a.assistant.mainBrain, defaultProvider: a.assistant.defaultProvider } : base;
              const picker = chatModelPicker(model, groups, role ? specialistClients(settings) : settings.externalClients, envs, a.id === "kulo" ? "kulo" : "member");
              const selected = picker.selected?.models.find((m) => m.id === picker.active.modelId);
              const source = selected ? [picker.selected?.label, picker.selected?.accountLabel].filter(Boolean).join(" · ") : picker.missing ?? (loadingModels ? t("加载中…", "Loading…") : t("不可用", "Unavailable"));
              const label = a.assistant ? [source, selected?.name ?? picker.active.modelId].filter(Boolean).join(" · ")
                : role ? t("跟随 Kulo", "Follow Kulo") : t("未选择", "Not selected");
              return (
                <Table.Row key={a.id} id={a.id} textValue={a.name} onAction={saving ? undefined : edit}>
                  {td("primary", <div className="flex min-w-0 items-center gap-3 @max-[480px]:gap-2">
                    <WorkspaceAvatar agentId={a.id} name={a.name} avatar={a.avatar} size={32} />
                    <span className="kulo-item-title min-w-0">{a.name}</span>
                  </div>)}
                  {td("model", <span className="wrap-anywhere text-muted">{label}</span>)}
                  <Table.Cell className={cellCls("toggle")} focusMode={canToggle ? "child" : "cell"} allowsArrowNavigation>
                    <div className="kulo-settings-table-toggle-group">
                      {srSwitch({
                        label: canToggle ? t(`启用 ${a.name}`, `Enable ${a.name}`) : t(`${a.name} 始终启用`, `${a.name} always enabled`),
                        isSelected: canToggle ? a.enabled !== false : true,
                        isDisabled: !canToggle || !connected || conflict || !!error,
                        isReadOnly: canToggle && (changing || loading),
                        onChange: canToggle ? (enabled) => setEnabled(a, enabled) : () => {},
                      })}
                    </div>
                  </Table.Cell>
                  <Table.Cell className={cellCls("actions")} focusMode="child" allowsArrowNavigation>
                    <Button isIconOnly variant="ghost" size="sm" isDisabled={saving}
                      aria-label={t(`设置 ${a.name}`, `Edit ${a.name}`)} aria-description={label} onPress={edit}>
                      {saving ? <Spinner size="sm" aria-label={t("保存中", "Saving")} /> : <KuloIcon name="chevron-right" size={16} />}
                    </Button>
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </SettingsTable>
        )}
        {toggle.error && <StatusAlert status="danger" action={conflict && (
          <Button variant="ghost" size="sm" isDisabled={!connected || loading} onPress={() => {
            void reload().then(() => { setConflict(false); toggle.setError(undefined); });
          }}>{t("重新加载", "Reload")}</Button>
        )}>{toggle.error}</StatusAlert>}
      </SettingsSection>
      {personalBots && <PersonalBotsModule connected={connected} controller={personalBots} settings={settings} onOpenPersonalBot={onOpenPersonalBot} />}
    </>
  );
}
