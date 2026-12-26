import { useState } from "react";
import { Button } from "@heroui/react";
import type { EnvNodeDescriptor, KuloSettingsView, TopicAssistant, TopicAssistantChange, TopicSummary } from "@kulo/protocol";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";
import { AgentModelField } from "../settings/agent-model-field";

// A migrated private topic can have its own pin. Changing the global Agent would leave it blocked.
export function LegacyTopicModel(p: {
  topic: TopicSummary; connected: boolean; settings: KuloSettingsView | null; envs: EnvNodeDescriptor[];
  onSettingsUpdated: (settings: KuloSettingsView) => void; onClose: () => void;
  onChangeAssistant: (id: string, change: TopicAssistantChange) => Promise<void>;
}) {
  const { t } = useI18n();
  const [choice, select] = useState<TopicAssistant | null>();
  const save = useAsyncAction(async () => {
    if (!choice || !p.connected) return;
    await p.onChangeAssistant(p.topic.id, { assistant: choice, expectedConversationId: p.topic.conversationId,
      expectedAssistantRevision: p.topic.assistantRevision ?? 0 });
    p.onClose();
  }, { fallbackError: t("切换本话题的 AI 失败", "Failed to change the AI for this topic") });
  return <AppModal open title={t("重新选择本话题的模型", "Choose a new model for this topic")} busy={save.busy}
    onClose={p.onClose} footer={<Button variant="primary" isPending={save.busy} isDisabled={!choice || !p.connected}
      onPress={() => void save.run()}>{t("保存", "Save")}</Button>}>
    <div className="kulo-form-stack">
      <AgentModelField primary settings={p.settings} envs={p.envs} disabled={!p.connected || save.busy}
        value={choice ?? p.topic.collaboration?.legacyAssistant ?? p.topic.assistant} onSettingsUpdated={p.onSettingsUpdated}
        onChange={next => { save.clearError(); select(next); }} />
      {save.error && <StatusAlert status="danger">{save.error}</StatusAlert>}
    </div>
  </AppModal>;
}
