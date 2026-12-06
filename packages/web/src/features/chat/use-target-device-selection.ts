import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { TopicSummary } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import type { PendingSubmissionBackup, SubmissionBackupInput } from "./chat-submissions";
import { newDeliveryId } from "./reliable-intents";

export function resolveFailedChatRetryEnvelope(input: {
  backup: PendingSubmissionBackup; activeTopicId: string; isProjectTopic: boolean;
  selectedTargetDeviceId: string; persistedTargetDeviceId: string; createRequestId?: () => string;
}): Extract<SubmissionBackupInput["envelope"], { type: "chat.send" }> | null {
  const { backup } = input;
  if (backup.state !== "failed" || backup.envelope.type !== "chat.send" || backup.topicId !== input.activeTopicId || input.isProjectTopic || backup.localSequence === undefined || !backup.outboxScope) return null;
  const desired = input.selectedTargetDeviceId || input.persistedTargetDeviceId ? input.selectedTargetDeviceId : undefined;
  if ((backup.envelope.targetDeviceId ?? "") === (desired ?? "")) return null;
  const { targetDeviceId: _prev, ...rest } = backup.envelope;
  return { ...rest, requestId: (input.createRequestId ?? (() => newDeliveryId("web")))(), ...(desired !== undefined ? { targetDeviceId: desired } : {}) };
}

function omitTopic<T>(cur: Record<string, T>, topicId: string): Record<string, T> {
  if (!Object.hasOwn(cur, topicId)) return cur;
  const next = { ...cur };
  delete next[topicId];
  return next;
}

export function useTargetDeviceSelection({ activeTopicId, activeTopic, topics, setTopics, isLocalTopic, patchTopicTarget, onError }: {
  activeTopicId: string; activeTopic?: TopicSummary; topics: TopicSummary[];
  setTopics: Dispatch<SetStateAction<TopicSummary[]>>; isLocalTopic: (topicId: string) => boolean;
  patchTopicTarget: (topicId: string, targetDeviceId: string) => Promise<TopicSummary>; onError: (message: string) => void;
}) {
  const [topicTargetOverrides, setTopicTargetOverrides] = useState<Record<string, string>>({});
  const [savingTopics, setSavingTopics] = useState<Record<string, boolean>>({});
  const pendingRef = useRef(new Map<string, Promise<void>>());
  const seqRef = useRef(new Map<string, number>());

  const persistedTargetDeviceId = activeTopic?.projectId ? "" : (activeTopic?.targetDeviceId ?? "");
  const selectedTargetDeviceId = activeTopic?.projectId ? "" : Object.hasOwn(topicTargetOverrides, activeTopicId) ? topicTargetOverrides[activeTopicId]! : persistedTargetDeviceId;

  useEffect(() => {
    setTopicTargetOverrides((cur) => {
      const entries = Object.entries(cur);
      if (!entries.length) return cur;
      const kept = entries.filter(([id, val]) => !topics.some((item) => item.id === id && (item.targetDeviceId ?? "") === val));
      return kept.length === entries.length ? cur : Object.fromEntries(kept);
    });
  }, [topics]);

  const selectTargetDevice = useCallback((deviceId: string) => {
    if (activeTopic?.projectId) return;
    const topicId = activeTopicId;
    const nextValue = deviceId.trim();
    if (isLocalTopic(topicId)) return setTopicTargetOverrides((cur) => ({ ...cur, [topicId]: nextValue }));
    if (nextValue === selectedTargetDeviceId && nextValue === persistedTargetDeviceId) return;
    const seq = (seqRef.current.get(topicId) ?? 0) + 1;
    seqRef.current.set(topicId, seq);
    setTopicTargetOverrides((cur) => ({ ...cur, [topicId]: nextValue }));
    setSavingTopics((cur) => ({ ...cur, [topicId]: true }));
    const clearIfLatest = () => { if (seqRef.current.get(topicId) === seq) setTopicTargetOverrides((cur) => omitTopic(cur, topicId)); };
    const task: Promise<void> = patchTopicTarget(topicId, nextValue)
      .then((updated) => {
        setTopics((cur) => cur.map((item) => (item.id === topicId ? updated : item)));
        clearIfLatest();
      })
      .catch((error: unknown) => {
        clearIfLatest();
        onError(error instanceof Error ? error.message : t("切换执行设备失败", "Could not switch target device"));
      })
      .finally(() => {
        if (pendingRef.current.get(topicId) === task) pendingRef.current.delete(topicId);
        if (seqRef.current.get(topicId) === seq) setSavingTopics((cur) => omitTopic(cur, topicId));
      });
    pendingRef.current.set(topicId, task);
  }, [activeTopic?.projectId, activeTopicId, isLocalTopic, onError, patchTopicTarget, persistedTargetDeviceId, selectedTargetDeviceId, setTopics]);

  const waitForPendingTargetDevice = useCallback(async (topicId: string) => { await pendingRef.current.get(topicId); }, []);
  return {
    persistedTargetDeviceId, selectedTargetDeviceId, savingTargetDevice: Boolean(savingTopics[activeTopicId]),
    topicTargetOverrides, setTopicTargetOverrides, selectTargetDevice, waitForPendingTargetDevice,
  };
}
