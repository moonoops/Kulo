import { useEffect, useMemo, useRef, useState } from "react";
import type { SideQuestionView } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";
import type { TopicDraftStore } from "../topics/topic-drafts";
import { newDeliveryId } from "./reliable-intents";
import { listenAll } from "./use-content-motion";

export interface SideQuestionSelectionInput { quoteSnippet: string; sourceMessageId?: number }
export interface UseSideQuestionParams {
  activeTopicId: string; activeTopicConvId?: number; deliveryScope?: string;
  connected: boolean; topicDrafts: Pick<TopicDraftStore, "isLocal" | "ensure">;
}

export const isSideQuestionAwaitingReply = (v: SideQuestionView | null): boolean =>
  Boolean(v?.record.status === "active" && (v.live.busy || v.live.queuedCount > 0 || (!v.live.runFailure && v.messages.at(-1)?.role === "user")));

interface SideState { open: boolean; sideQuestion: SideQuestionView | null; loading: boolean; submitting: boolean; error: string | null }
const EMPTY: SideState = { open: false, sideQuestion: null, loading: false, submitting: false, error: null };

export function useSideQuestion(params: UseSideQuestionParams) {
  const [st, setSt] = useState(EMPTY);
  const scopeKey = `${params.deliveryScope ?? ""}:${params.activeTopicId}:${params.activeTopicConvId ?? ""}`;
  const rt = useRef({ gen: 0, idlePolls: 0, view: null as SideQuestionView | null, json: null as string | null, params });
  rt.current.view = st.sideQuestion;
  rt.current.params = params;

  const ctrl = useMemo(() => {
    const r = rt.current;
    const patch = (p: Partial<SideState>) => setSt((c) => ({ ...c, ...p }));
    const applyView = (next: SideQuestionView | null) => {
      const json = next ? JSON.stringify(next) : null;
      if (json === r.json) return;
      r.json = json;
      patch({ sideQuestion: next });
    };
    const resetState = () => {
      r.gen++;
      r.idlePolls = 0;
      r.json = null;
      setSt(EMPTY);
    };
    const run = async (gen: number, flag: "loading" | "submitting", fallback: string, fn: () => Promise<SideQuestionView | null>): Promise<boolean> => {
      try {
        const view = await fn();
        if (r.gen !== gen || !view) return false;
        applyView(view);
        return true;
      } catch (e) {
        if (r.gen === gen) patch({ error: e instanceof Error ? e.message : fallback });
        return false;
      } finally {
        if (r.gen === gen) patch({ [flag]: false });
      }
    };
    const start = async (body: Parameters<typeof kuloRest.createSideQuestion>[1]) => {
      const gen = ++r.gen;
      const { activeTopicId, activeTopicConvId, topicDrafts } = r.params;
      r.idlePolls = 0;
      r.json = null;
      setSt({ ...EMPTY, open: true, loading: true });
      await run(gen, "loading", t("开启支线提问失败", "Could not start the side question"), async () => {
        const tid = topicDrafts.isLocal(activeTopicId) ? (await topicDrafts.ensure(activeTopicId, { draft: true })).id : activeTopicId;
        return r.gen === gen ? kuloRest.createSideQuestion(tid, { ...body, ...(activeTopicConvId !== undefined ? { expectedParentConversationId: activeTopicConvId } : {}) }) : null;
      });
    };
    return {
      patch, applyView, resetState,
      api: {
        openFromBtw: async (q: string) => {
          await start({ ...(q.trim() ? { question: q.trim() } : {}), requestId: newDeliveryId("sideq") });
          return true;
        },
        openFromSelection: ({ quoteSnippet, sourceMessageId }: SideQuestionSelectionInput) => {
          const snippet = quoteSnippet.trim();
          if (snippet) void start({ quoteSnippet: snippet, ...(sourceMessageId && sourceMessageId > 0 ? { sourceMessageId } : {}) });
        },
        sendMessage: async (raw: string) => {
          const question = raw.trim();
          const cur = r.view;
          if (!question || !cur) return false;
          r.idlePolls = 0;
          patch({ submitting: true, error: null });
          return run(r.gen, "submitting", t("发送支线追问失败", "Could not send the side question"), () =>
            kuloRest.sendSideQuestionMessage(cur.record.id, { question, requestId: newDeliveryId("sideq") }));
        },
        hideDrawer: () => patch({ open: false }),
        closeAndDiscard: async () => {
          const cur = r.view;
          resetState();
          if (cur) await kuloRest.closeSideQuestion(cur.record.id).catch(() => {});
        },
      },
    };
  }, []);

  useEffect(ctrl.resetState, [scopeKey, ctrl]);
  const awaitingReply = isSideQuestionAwaitingReply(st.sideQuestion);
  const pollRec = st.sideQuestion?.record;
  const pollTopicId = pollRec?.parentTopicId;
  const pollSideId = pollRec?.id;

  useEffect(() => {
    if (!st.open || !params.connected || !awaitingReply || !pollTopicId || !pollSideId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ac: AbortController | null = null;
    const gen = rt.current.gen;
    const active = () => alive && rt.current.gen === gen;
    const schedule = (ms: number) => {
      if (!active()) return;
      clearTimeout(timer);
      timer = setTimeout(() => void pollOnce(), ms);
    };
    const pollOnce = async () => {
      if (!active() || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
      const latest = rt.current.view;
      if (!latest || latest.record.id !== pollSideId) return;
      if (latest.live.busy || latest.live.queuedCount > 0) rt.current.idlePolls = 0;
      else if (++rt.current.idlePolls > 35) return;
      ac?.abort();
      ac = new AbortController();
      try {
        const next = await kuloRest.getActiveSideQuestion(pollTopicId, ac.signal);
        if (!active()) return;
        if (!next || next.record.id !== pollSideId) {
          ctrl.applyView(null);
          return ctrl.patch({ open: false });
        }
        ctrl.applyView(next);
        if (isSideQuestionAwaitingReply(next)) schedule(next.live.busy || next.live.queuedCount > 0 ? 650 : 1000);
      } catch {
        if (active()) schedule(1000);
      }
    };
    const unbind = listenAll([[document, "visibilitychange", () => (document.visibilityState !== "hidden" ? schedule(0) : clearTimeout(timer))]]);
    schedule(650);
    return () => {
      alive = false;
      clearTimeout(timer);
      unbind();
      ac?.abort();
    };
  }, [st.open, params.connected, awaitingReply, pollTopicId, pollSideId, ctrl]);

  return { ...st, awaitingReply, ...ctrl.api };
}
