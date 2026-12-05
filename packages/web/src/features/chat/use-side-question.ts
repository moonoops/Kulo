import { useCallback, useEffect, useRef, useState } from "react";
import type { SideQuestionView } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";
import type { TopicDraftStore } from "../topics/topic-drafts";
import { newDeliveryId } from "./reliable-intents";

const ACTIVE_POLL_INTERVAL_MS = 650;
const IDLE_POLL_INTERVAL_MS = 1000;
const MAX_IDLE_WAIT_POLLS = 35;

export interface SideQuestionSelectionInput {
  quoteSnippet: string;
  sourceMessageId?: number;
}

export interface UseSideQuestionParams {
  activeTopicId: string;
  activeTopicConvId?: number;
  deliveryScope?: string;
  connected: boolean;
  topicDrafts: Pick<TopicDraftStore, "isLocal" | "ensure">;
}

export function isSideQuestionAwaitingReply(view: SideQuestionView | null): boolean {
  if (!view || view.record.status !== "active") return false;
  if (view.live.busy || view.live.queuedCount > 0) return true;
  if (view.live.runFailure) return false;
  const last = view.messages[view.messages.length - 1];
  return last?.role === "user";
}

export function useSideQuestion(params: UseSideQuestionParams) {
  const [open, setOpen] = useState(false);
  const [sideQuestion, setSideQuestion] = useState<SideQuestionView | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopeKey = `${params.deliveryScope ?? ""}:${params.activeTopicId}:${params.activeTopicConvId ?? ""}`;
  const generationRef = useRef(0);
  const idleWaitPollsRef = useRef(0);
  const sideQuestionRef = useRef<SideQuestionView | null>(null);
  const sideQuestionJsonRef = useRef<string | null>(null);
  sideQuestionRef.current = sideQuestion;

  const applySideQuestion = useCallback((next: SideQuestionView | null) => {
    const serialized = next ? JSON.stringify(next) : null;
    if (serialized === sideQuestionJsonRef.current) return;
    sideQuestionJsonRef.current = serialized;
    setSideQuestion(next);
  }, []);

  useEffect(() => {
    generationRef.current += 1;
    idleWaitPollsRef.current = 0;
    setOpen(false);
    applySideQuestion(null);
    setLoading(false);
    setSubmitting(false);
    setError(null);
  }, [scopeKey, applySideQuestion]);

  const resolveTopicId = useCallback(async () => {
    if (params.topicDrafts.isLocal(params.activeTopicId)) {
      const created = await params.topicDrafts.ensure(params.activeTopicId, { draft: true });
      return created.id;
    }
    return params.activeTopicId;
  }, [params.activeTopicId, params.topicDrafts]);

  const openFromBtw = useCallback(async (question: string): Promise<boolean> => {
    const gen = ++generationRef.current;
    idleWaitPollsRef.current = 0;
    setOpen(true);
    setError(null);
    setLoading(true);
    applySideQuestion(null);
    try {
      const topicId = await resolveTopicId();
      if (generationRef.current !== gen) return true;
      const view = await kuloRest.createSideQuestion(topicId, {
        ...(question.trim() ? { question: question.trim() } : {}),
        ...(params.activeTopicConvId !== undefined ? { expectedParentConversationId: params.activeTopicConvId } : {}),
        requestId: newDeliveryId("sideq"),
      });
      if (generationRef.current !== gen) return true;
      applySideQuestion(view);
      return true;
    } catch (err) {
      if (generationRef.current === gen) {
        setError(err instanceof Error ? err.message : t("开启支线提问失败", "Could not start the side question"));
      }
      return true;
    } finally {
      if (generationRef.current === gen) {
        setLoading(false);
      }
    }
  }, [params.activeTopicConvId, resolveTopicId, applySideQuestion]);

  const openFromSelection = useCallback((input: SideQuestionSelectionInput) => {
    const snippet = input.quoteSnippet.trim();
    if (!snippet) return;
    const gen = ++generationRef.current;
    idleWaitPollsRef.current = 0;
    setOpen(true);
    setError(null);
    setLoading(true);
    applySideQuestion(null);
    void (async () => {
      try {
        const topicId = await resolveTopicId();
        if (generationRef.current !== gen) return;
        const view = await kuloRest.createSideQuestion(topicId, {
          quoteSnippet: snippet,
          ...(input.sourceMessageId !== undefined && input.sourceMessageId > 0
            ? { sourceMessageId: input.sourceMessageId }
            : {}),
          ...(params.activeTopicConvId !== undefined ? { expectedParentConversationId: params.activeTopicConvId } : {}),
        });
        if (generationRef.current !== gen) return;
        applySideQuestion(view);
      } catch (err) {
        if (generationRef.current === gen) {
          setError(err instanceof Error ? err.message : t("开启支线提问失败", "Could not start the side question"));
        }
      } finally {
        if (generationRef.current === gen) {
          setLoading(false);
        }
      }
    })();
  }, [params.activeTopicConvId, resolveTopicId, applySideQuestion]);

  const sendMessage = useCallback(async (questionRaw: string): Promise<boolean> => {
    const question = questionRaw.trim();
    const current = sideQuestionRef.current;
    if (!question || !current) return false;
    const gen = generationRef.current;
    idleWaitPollsRef.current = 0;
    setSubmitting(true);
    setError(null);
    try {
      const next = await kuloRest.sendSideQuestionMessage(current.record.id, {
        question,
        requestId: newDeliveryId("sideq"),
      });
      if (generationRef.current !== gen) return false;
      applySideQuestion(next);
      return true;
    } catch (err) {
      if (generationRef.current === gen) {
        setError(err instanceof Error ? err.message : t("发送支线追问失败", "Could not send the side question"));
      }
      return false;
    } finally {
      if (generationRef.current === gen) {
        setSubmitting(false);
      }
    }
  }, [applySideQuestion]);

  const hideDrawer = useCallback(() => {
    setOpen(false);
  }, []);

  const closeAndDiscard = useCallback(async () => {
    const current = sideQuestionRef.current;
    generationRef.current += 1;
    idleWaitPollsRef.current = 0;
    setOpen(false);
    applySideQuestion(null);
    setLoading(false);
    setSubmitting(false);
    setError(null);
    if (current) {
      await kuloRest.closeSideQuestion(current.record.id).catch(() => {});
    }
  }, [applySideQuestion]);

  const awaitingReply = isSideQuestionAwaitingReply(sideQuestion);
  const pollTopicId = sideQuestion?.record.parentTopicId;
  const pollSideId = sideQuestion?.record.id;

  useEffect(() => {
    if (!open || !params.connected || !awaitingReply || !pollTopicId || !pollSideId) return;
    let alive = true;
    let timer: number | undefined;
    let controller: AbortController | null = null;
    const gen = generationRef.current;

    const scheduleNext = (delayMs: number) => {
      if (!alive || generationRef.current !== gen) return;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        void pollOnce();
      }, delayMs);
    };

    const pollOnce = async () => {
      if (!alive || generationRef.current !== gen) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const latest = sideQuestionRef.current;
      if (!latest || latest.record.id !== pollSideId) return;
      const activelyRunning = latest.live.busy || latest.live.queuedCount > 0;
      if (!activelyRunning) {
        idleWaitPollsRef.current += 1;
        if (idleWaitPollsRef.current > MAX_IDLE_WAIT_POLLS) return;
      } else {
        idleWaitPollsRef.current = 0;
      }
      controller?.abort();
      controller = new AbortController();
      try {
        const next = await kuloRest.getActiveSideQuestion(pollTopicId, controller.signal);
        if (!alive || generationRef.current !== gen) return;
        if (!next || next.record.id !== pollSideId) {
          applySideQuestion(null);
          setOpen(false);
          return;
        }
        applySideQuestion(next);
        if (isSideQuestionAwaitingReply(next)) {
          scheduleNext(next.live.busy || next.live.queuedCount > 0 ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS);
        }
      } catch {
        // Ignore transient poll cancellations or disconnects; retry on next tick if still alive.
        if (alive && generationRef.current === gen) scheduleNext(IDLE_POLL_INTERVAL_MS);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== "hidden") scheduleNext(0);
      else if (timer !== undefined) { window.clearTimeout(timer); timer = undefined; }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    scheduleNext(ACTIVE_POLL_INTERVAL_MS);

    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      controller?.abort();
    };
  }, [open, params.connected, awaitingReply, pollTopicId, pollSideId, applySideQuestion]);

  return {
    open,
    sideQuestion,
    loading,
    submitting,
    error,
    awaitingReply,
    openFromBtw,
    openFromSelection,
    sendMessage,
    hideDrawer,
    closeAndDiscard,
  };
}
