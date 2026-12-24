import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { toast } from "@heroui/react";
import type { KuloSettingsView, TopicSummary, WorkspaceEffortView } from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { KuloApiError } from "../../kulo-api-rest";
import { translate as t } from "../../kulo-i18n";
import type { ChatEfforts } from "./context";

interface Target { topicId: string; groupId?: string }

function matches(target: Target, view: WorkspaceEffortView) {
  return view.topicId === target.topicId && view.groupId === target.groupId;
}

export function useWorkspaceEfforts(
  scope: string | undefined, topic: TopicSummary | undefined, settings: KuloSettingsView | null, roster: string,
): ChatEfforts {
  const collab = topic?.collaboration;
  const topicId = topic && !topic.deletedAt && !topic.archived && (topic.id === "root" || collab) ? topic.id : undefined;
  const groupId = collab?.kind === "item" ? collab.parentId : collab?.kind === "topic" ? topicId : undefined;
  // Separate visits to the same topic must not share in-flight reads, writes or menus.
  const membership = JSON.stringify(collab?.members);
  const target = useMemo(() => topicId ? { topicId, groupId } : undefined, [scope, topicId, topic?.conversationId, groupId, membership]);
  const [snapshot, setSnapshot] = useState<{ target: Target; view: WorkspaceEffortView }>();
  const [pending, setPending] = useState<Target>();
  const [retry, refresh] = useReducer(n => n + 1, 0);
  const read = useRef<AbortController | null>(null);
  const current = useRef(target);
  const busy = !!pending && pending === target;
  const view = snapshot && snapshot.target === target ? snapshot.view : undefined;

  useEffect(() => {
    current.current = target;
    window.addEventListener("kulo:workspace-agents-changed", refresh);
    return () => {
      current.current = undefined;
      window.removeEventListener("kulo:workspace-agents-changed", refresh);
    };
  }, [target]);

  useEffect(() => {
    if (!target || busy) return;
    const controller = new AbortController();
    read.current = controller;
    const { signal } = controller;
    void collaborationApi.getEfforts(target.topicId, signal).then(next => {
      if (signal.aborted || !matches(target, next)) return;
      setSnapshot(last => last?.target === target && last.view.revision === next.revision ? last : { target, view: next });
    }).catch((error: unknown) => {
      if (signal.aborted) return;
      if (error instanceof KuloApiError && [403, 404].includes(error.status)) {
        setSnapshot(undefined);
        return;
      }
      toast.danger(t("未能读取思考强度", "Could not load thinking effort"), {
        actionProps: { children: t("重试", "Retry"), onPress: () => { if (!signal.aborted) refresh(); } },
      });
    });
    return () => controller.abort();
  }, [target, busy, retry, roster, collab?.revision, topic?.effortRevision, topic?.assistantRevision,
    settings?.blocks.model.revision, settings?.blocks.roles.revision]);

  const select = useCallback(async (agentId: string, thinkingLevel: string | null) => {
    if (!target || !view || busy || current.current !== target) return;
    read.current?.abort();
    setPending(target);
    try {
      const next = await collaborationApi.saveEffort({ topicId: target.topicId, agentId, thinkingLevel, revision: view.revision });
      if (current.current === target && matches(target, next)) setSnapshot({ target, view: next });
    } catch (error) {
      if (current.current !== target) return;
      if (error instanceof KuloApiError && error.code === "collaboration_busy") {
        toast.warning(t("Agent 正在工作，请稍后重试。", "The Agent is busy. Please try again later."));
      } else if (error instanceof KuloApiError && error.status === 409) {
        toast.warning(t("设置已变更，请重新选择思考强度。", "Settings changed. Choose the thinking effort again."));
      } else {
        toast.danger(t("未能保存思考强度，请重试。", "Could not save thinking effort. Try again."));
      }
    } finally {
      // Re-read after settlement, including conflicts and broadcasts received while saving.
      setPending(last => last === target ? undefined : last);
    }
  }, [target, view, busy]);
  return useMemo(() => ({ view, busy, select }), [view, busy, select]);
}
