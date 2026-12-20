import { useEffect, useState } from "react";
import type { EnvNodeDescriptor, KuloSettingsView, ProjectView, SlotSummary } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { ConcurrencyModule } from "./concurrency-module";
import { ExternalClientsModule } from "./external-agents-list";
import { TabStrip } from "./model-selection-fields";
import { WorkersModule } from "./workers-module";

export function AgentsModule({ advanced, settings, slots, envs, projects, onSettingsUpdated, onDirtyChange }: {
  advanced?: boolean; settings: KuloSettingsView; slots?: SlotSummary; envs?: EnvNodeDescriptor[];
  projects?: Pick<ProjectView, "id" | "name">[];
  onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const [agentsDirty, setAgentsDirty] = useState(false);
  const [runtimeDirty, setRuntimeDirty] = useState(false);
  const dirty = agentsDirty || runtimeDirty;
  useEffect(() => { onDirtyChange?.(dirty); return () => onDirtyChange?.(false); }, [dirty, onDirtyChange]);

  return (
    <TabStrip
      ariaLabel={t("智能体设置", "Agents")} defaultSelectedKey="agents" forceMount
      rootClass="flex min-w-0 flex-1 flex-col gap-6" panelClass="mt-0 min-w-0 flex-1 p-0 data-[inert]:hidden"
      items={[
        { id: "agents", label: t("智能体", "Agents"), content: <WorkersModule settings={settings} envs={envs} projects={projects} onSettingsUpdated={onSettingsUpdated} onDirtyChange={setAgentsDirty} /> },
        { id: "external-agents", label: t("第三方 Agent", "Third-party Agents"), content: <ExternalClientsModule settings={settings} envs={envs} onSettingsUpdated={onSettingsUpdated} /> },
        { id: "runtime", label: t("运行设置", "Runtime"), content: <ConcurrencyModule settings={settings} slots={slots} onSettingsUpdated={onSettingsUpdated} onDirtyChange={setRuntimeDirty} /> },
      ].filter((item) => !advanced || item.id !== "external-agents")}
    />
  );
}
