import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import { MobilePresenceReportSchema } from "@kulo/protocol";
import type { DeviceInterconnectionManager } from "./devices.js";
import { ProjectError } from "./projects.js";

type Cursors = Record<string, number>;
type ReadState = { hubId: string; topicReadAt: Cursors } & JsonObject;
export const TopicReadsDoc = defineDoc<ReadState>({
  kind: "kulo.topic_reads", version: 1, scope: "session",
  initial: () => ({ hubId: "", topicReadAt: {} }),
  checkpointWhen: (_value, _op, i) => i.deltasSinceBase >= 16,
});

export function parseTopicRead(topicId: unknown, readAt: unknown): Cursors {
  const report = typeof topicId === "string" && MobilePresenceReportSchema.safeParse({ topicReadAt: { [topicId]: readAt } });
  if (!report || !report.success || !Object.hasOwn(report.data.topicReadAt!, topicId) || Number(readAt) > Date.now()) {
    throw new ProjectError(400, "invalid_topic_read", "消息已读位置无效。");
  }
  return report.data.topicReadAt!;
}

export type WriteTopicReads = (principal: string, update: Cursors | undefined) => Promise<Cursors>;

// Serialize HTTP and WebSocket reports against the same committed snapshot. In
// particular, a delayed phone report must not undo a more recent desktop read.
export async function createTopicReadWriter(
  harness: Harness, devices: DeviceInterconnectionManager,
  publish: (source: string, topicReadAt: Cursors, topics: string[], mobileIds: string[]) => void,
): Promise<WriteTopicReads> {
  const { mobilePresence: presence, hubId } = devices;
  const saved = await harness.snapshot(TopicReadsDoc, BG);
  if (saved?.hubId === hubId) presence.prepareReads("local", saved.topicReadAt).apply();
  let tail = Promise.resolve();
  return async (principal, update) => {
    if (!update || !Object.keys(update).length) return presence.readCursors(principal);
    const write = tail.then(async () => {
      const next = presence.prepareReads(principal, update);
      if (!next.advancedTopicIds.length) return next.topicReadAt;
      await harness.commit(async tx => {
        const doc = await tx.doc(TopicReadsDoc);
        if (devices.hubId !== hubId || !devices.isPersonalClient(principal)) {
          throw new ProjectError(403, "topic_access_denied", "设备没有会话访问权限。");
        }
        doc.hubId = hubId;
        doc.topicReadAt = next.topicReadAt;
      }, BG);
      next.apply();
      publish(principal, next.topicReadAt, next.advancedTopicIds, next.readCursorDeviceIds);
      return next.topicReadAt;
    });
    // The original rejection goes to the caller. Allow the next report to retry.
    tail = write.then(() => undefined, () => undefined);
    return write;
  };
}
