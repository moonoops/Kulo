import { lazy, Suspense, useEffect, useMemo, useReducer, useState } from "react";
import { toast } from "@heroui/react";
import type { ProposalLink, TopicSummary, WorkspaceAgent } from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { KuloApiError } from "../../kulo-api-rest";
import { translate as t } from "../../kulo-i18n";
import type { CollaborationContextValue } from "./context";
import { discussionSelection, pairTopic, type Selection } from "./proposal-selection";

const DiscussionDialog = lazy(() => import("./proposal-dialog"));
export type Destination = { topicId: string; messageId: number };
interface Props {
  scope?: string; connected: boolean; topics: TopicSummary[];
  navigate: (dest: Destination) => void;
}

function label(s: Selection) {
  if (s.kind === "share") return t("带到话题", "Share in topic");
  if (s.kind === "return") return t("带回提案", "Bring back");
  if (s.link.status === "withdrawn") return t("已撤回关联", "Link withdrawn");
  if (s.link.status === "unavailable") return t("关联失效", "Link unavailable");
  if (s.link.status === "superseded") return t("原提案（旧版）", "Earlier proposal");
  return t("原提案", "Original proposal");
}

export function useProposalDiscussions(p: Props, active: TopicSummary | undefined, agents: WorkspaceAgent[]) {
  const c = active?.collaboration;
  const direct = !!active && c?.kind === "direct" && c.enabled !== false && !active.deletedAt && !active.archived
    && !active.archivedFromRoot && !active.draft && c.members.length === 1 && c.members[0] === "evolver"
    && agents.some(a => a.id === "evolver" && a.enabled !== false && a.topicId === active.id);
  const topicId = active && (direct || pairTopic(active)) ? active.id : undefined;
  const target = useMemo(() => topicId ? { topicId, direct } : undefined,
    [p.scope, topicId, direct, active?.conversationId]);
  type Target = NonNullable<typeof target>;
  const [snapshot, setSnapshot] = useState<{ target: Target; links: ProposalLink[] }>();
  const [draft, setDraft] = useState<{ target: Target; value: Selection }>();
  const [retry, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => { setDraft(undefined); setSnapshot(undefined); }, [target]);
  // Read once per visit to a discussion, never per message or per render.
  useEffect(() => {
    if (!p.connected || !target || target.direct) return;
    const ctrl = new AbortController();
    void collaborationApi.discussionLinks(target.topicId, ctrl.signal).then(links => {
      if (!ctrl.signal.aborted) setSnapshot({ target, links });
    }).catch((e: unknown) => {
      if (ctrl.signal.aborted) return;
      setSnapshot(undefined);
      if (e instanceof KuloApiError && [403, 404].includes(e.status)) return;
      toast.danger(t("未能读取提案关联", "Could not load proposal links"), {
        actionProps: { children: t("重试", "Retry"), onPress: () => { if (!ctrl.signal.aborted) refresh(); } },
      });
    });
    return () => ctrl.abort();
  }, [target, p.connected, c?.revision, active?.assistantRevision, retry]);
  const action = useMemo<CollaborationContextValue["discussionAction"]>(() => {
    if (!p.connected || !target || (!target.direct && snapshot?.target !== target)) return;
    return item => {
      const s = discussionSelection(target.direct, snapshot?.links ?? [], item);
      if (s) return { label: label(s), open: selection => setDraft({ target, value: s.kind === "link" ? s : { ...s, selection } }) };
    };
  }, [target, p.connected, snapshot]);
  const dialog = target && draft?.target === target && <Suspense fallback={null}>
    <DiscussionDialog source={target.topicId} value={draft.value} connected={p.connected} topics={p.topics}
      onClose={() => setDraft(undefined)} onRefresh={refresh} navigate={p.navigate} />
  </Suspense>;
  return { action, dialog };
}
