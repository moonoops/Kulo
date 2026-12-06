import { expect, it } from "vitest";
import type { PendingSubmissionBackup as Bkp } from "./chat-submissions";
import { resolveFailedChatRetryEnvelope as retryEnv } from "./use-target-device-selection";

const backup = (over: Partial<Bkp> = {}): Bkp => ({
  localMessageId: -1, createdAt: 100, localSequence: 7, outboxScope: "h1::p1",
  topicId: "root", draftKey: "topic:root", rawUserText: "看日志", draftAttachments: [],
  state: "failed", errorCode: "target_device_unavailable", error: "未连接",
  envelope: {
    type: "chat.send", topicId: "root", content: "看日志",
    requestId: "web:old-1", whenBusy: "steer", targetDeviceId: "device-offline",
  },
  ...over,
});

const run = (over: Partial<Parameters<typeof retryEnv>[0]> = {}) =>
  retryEnv({
    backup: backup(), activeTopicId: "root", isProjectTopic: false,
    selectedTargetDeviceId: "", persistedTargetDeviceId: "", ...over,
  });

it.each([
  ["Auto", "", "web:fresh-auto", undefined],
  ["online local", "local", "web:fresh-local", "local"],
])("builds replacement chat.send for %s", (_l, dev, reqId, expected) => {
  const next = run({
    selectedTargetDeviceId: dev,
    persistedTargetDeviceId: dev,
    createRequestId: () => reqId,
  });
  expect(next).toEqual({
    type: "chat.send", topicId: "root", content: "看日志",
    requestId: reqId, whenBusy: "steer", ...(expected ? { targetDeviceId: expected } : {}),
  });
  expect("targetDeviceId" in (next ?? {})).toBe(Boolean(expected));
});

it.each([
  ["unchanged", { selectedTargetDeviceId: "device-offline", persistedTargetDeviceId: "device-offline" }],
  ["unconfirmed_disconnect", { backup: backup({ state: "unconfirmed_disconnect" }) }],
  ["project topic", { isProjectTopic: true }],
  ["ticket.steer", { backup: backup({ envelope: { type: "ticket.steer", ticketId: "T-1", text: "继续", commandId: "steer:1" } }) }],
])("returns null for %s", (_l, over) => expect(run(over)).toBeNull());
