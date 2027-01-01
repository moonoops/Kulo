import {
  isHubRemoteAgentBinding,
  isKuloMainBrainProvider,
  parseMainBrainProviderId,
  type EnvNodeDescriptor,
  type KuloSettingsView,
  type PersonalBridgeAccountView,
  type WorkspaceAgent,
} from "@kulo/protocol";
import { KuloIcon } from "../../kulo-icon";
import "./sidebar-status.css";

export type SidebarNotice =
  | { kind: "failed" }
  | { kind: "attention" }
  | { kind: "disconnected" }
  | { kind: "unread"; count: number };

export function resolveSidebarNotice(input: {
  failed?: boolean;
  attention?: boolean;
  disconnected?: boolean;
  unread?: boolean;
  unreadCount?: number;
}): SidebarNotice | undefined {
  if (input.failed) return { kind: "failed" };
  if (input.attention) return { kind: "attention" };
  if (input.disconnected) return { kind: "disconnected" };
  const count = input.unreadCount ?? (input.unread ? 1 : 0);
  if (input.unread || count > 0) return { kind: "unread", count: Math.max(1, count) };
  return undefined;
}

export function isWorkspaceAgentDisconnected(
  agent: Pick<WorkspaceAgent, "assistant">,
  settings?: KuloSettingsView | null,
  envs?: readonly EnvNodeDescriptor[],
): boolean {
  const mainBrain = agent.assistant?.mainBrain;
  if (!mainBrain || !settings) return false;
  const clients = settings.externalClients ?? {};
  if (mainBrain.clientId) {
    const client = clients[mainBrain.clientId];
    if (!client) return true;
    if (isHubRemoteAgentBinding(client) || !envs?.length) return false;
    const env = envs.find((item) => item.id === client.envId);
    return env ? !env.online : false;
  }
  if (isKuloMainBrainProvider(mainBrain.provider)) return false;
  const kind = parseMainBrainProviderId(mainBrain.provider);
  if (!kind || !envs?.length) return false;
  const matching = Object.values(clients).filter((client) => client.kind === kind);
  if (!matching.length) return false;
  return matching.every((client) => {
    if (isHubRemoteAgentBinding(client)) return false;
    const env = envs.find((item) => item.id === client.envId);
    return env ? !env.online : false;
  });
}

export function isPersonalBotDisconnected(
  bot: Pick<PersonalBridgeAccountView, "enabled" | "connected" | "lastSeenAt">,
): boolean {
  return !bot.enabled || (!bot.connected && !bot.lastSeenAt);
}

export function SidebarStatusBadge({ notice, className }: { notice?: SidebarNotice; className?: string }) {
  if (!notice) return null;
  if (notice.kind === "failed") {
    return (
      <span className={["kulo-status-badge kulo-status-badge--square kulo-status-badge--failed kulo-topic-failure", className].filter(Boolean).join(" ")} data-status-kind="failed">
        !
      </span>
    );
  }
  if (notice.kind === "attention") {
    return (
      <span className={["kulo-status-badge kulo-status-badge--square kulo-status-badge--attention kulo-topic-attention", className].filter(Boolean).join(" ")} data-status-kind="attention">
        ?
      </span>
    );
  }
  if (notice.kind === "disconnected") {
    return (
      <span className={["kulo-status-badge kulo-status-badge--square kulo-status-badge--disconnected kulo-topic-disconnected", className].filter(Boolean).join(" ")} data-status-kind="disconnected">
        <KuloIcon name="unlink" size={14} />
      </span>
    );
  }
  const text = notice.count > 99 ? "99+" : String(notice.count);
  const square = text.length === 1;
  return (
    <span
      className={[
        "kulo-status-badge kulo-status-badge--unread kulo-topic-unread",
        square && "kulo-status-badge--square",
        className,
      ].filter(Boolean).join(" ")}
      data-status-kind="unread"
    >
      {text}
    </span>
  );
}
