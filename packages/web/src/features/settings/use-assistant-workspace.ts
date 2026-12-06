import { kuloRest, type AssistantWorkspaceView } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useWorkspaceSnapshot } from "../../lib/async-hooks";

export function useAssistantWorkspace({ enabled, connected, assistantBusy }: {
  enabled: boolean;
  connected: boolean;
  assistantBusy: boolean;
}) {
  useI18n();
  const { snapshot, setSnapshot, loading, error, refresh } = useWorkspaceSnapshot<AssistantWorkspaceView>({
    enabled,
    connected,
    pollMs: 3000,
    assistantBusy,
    load: (signal) => kuloRest.getAssistantWorkspace(signal),
    fallbackError: t("加载实时感知状态失败", "Failed to load ambient awareness status"),
  });
  return { snapshot, setSnapshot, loading, error, refresh };
}
