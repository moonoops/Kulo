import { type ConnectionWorkspaceSnapshot } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useWorkspaceSnapshot } from "../../lib/async-hooks";

export function useConnectionsWorkspace({ enabled, poll = enabled, connected, clientId, assistantBusy }: {
  enabled: boolean;
  poll?: boolean;
  connected: boolean;
  clientId: string;
  assistantBusy: boolean;
}) {
  useI18n();
  const { snapshot, loading, error, refresh } = useWorkspaceSnapshot<ConnectionWorkspaceSnapshot>({
    enabled,
    connected,
    poll,
    pollMs: 2500,
    assistantBusy,
    deps: [clientId],
    load: (signal) => kuloRest.getConnectionsWorkspace(clientId, signal),
    fallbackError: t("加载连接失败", "Failed to load connections"),
    onInactive: (cur) => (cur && cur.inputs.length > 0 ? { ...cur, inputs: [] } : cur),
  });
  return { snapshot, loading, error, refresh };
}
