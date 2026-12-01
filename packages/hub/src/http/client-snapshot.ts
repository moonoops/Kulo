import type { ClusterClientSummary, HubToClientMessage } from "@kulo/protocol";
import type { KuloHub } from "../hub.js";
import { ProjectError } from "../projects.js";
import { topicActivity } from "../topic-activity.js";
import { mobileFeatures } from "./devices-cluster-routes.js";

export type ClientSnapshot = Extract<HubToClientMessage, { type: "hub.snapshot" }>;
export type PublishClientSnapshot = (
  topicId: string, principalId: string, selectionVersion: number, emit: (frame: ClientSnapshot) => void,
  options?: { fallbackToRoot?: boolean; isCurrent?: () => boolean },
) => Promise<void>;

export function unavailableClientTopic(error: unknown): boolean {
  return error instanceof ProjectError &&
    ["topic_not_found", "topic_deleted", "project_not_found", "project_binding_pending"].includes(error.code);
}

export function createClientSnapshotPublisher(
  hub: Pick<KuloHub, "getFullClientSnapshot" | "publishCurrentTopicView" | "getCurrentTicketBoard">,
  getHubId: () => string, getCluster: () => ClusterClientSummary | undefined,
  getReadCursors: (principalId: string) => Record<string, number> | undefined,
): PublishClientSnapshot {
  return async (topicId, principalId, selectionVersion, emit, { fallbackToRoot, isCurrent = () => true } = {}) => {
    const publish = async (id: string) => {
      const snapshot = await hub.getFullClientSnapshot(id);
      if (!isCurrent()) return;
      await hub.publishCurrentTopicView(snapshot.activeTopicId, (view) => {
        if (!isCurrent()) return;
        // Publish in the same turn as the final topic and board reads so a newer update cannot be overtaken.
        const board = hub.getCurrentTicketBoard();
        const cluster = getCluster();
        const topicReadAt = getReadCursors(principalId);
        emit({
          ...snapshot, ...board, type: "hub.snapshot", activeTopicId: view.topicId, activeConversationId: view.conversationId,
          messages: view.messages, live: view.live, historyBefore: view.historyBefore,
          topicActivities: { ...snapshot.topicActivities, [view.topicId]: topicActivity(view.messages, view.live) },
          selectionVersion, supportsPing: true, ...mobileFeatures, deliveryIdentity: { hubId: getHubId(), principalId },
          ...(cluster ? { cluster } : {}), ...(topicReadAt ? { topicReadAt } : {}),
        });
      });
    };
    try { await publish(topicId); }
    catch (error) {
      if (!isCurrent()) return;
      if (!fallbackToRoot || topicId === "root" || !unavailableClientTopic(error)) throw error;
      await publish("root");
    }
  };
}
