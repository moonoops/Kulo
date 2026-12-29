import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { assertSpecialistTurn, MainBrainScopeError, type SpecialistTurnScope } from "./main-brain-scope.js";

export interface MainBrainConversationWatermarks {
  syncedThroughEntryId?: number;
  consumedPublicationThroughEntryId?: number;
  consumedPublicationRefs?: string[];
  projectScope?: string;
  memoryScope?: string;
}

type Sessions = Record<string, P.MainBrainSessionBinding>;
type Watermarks = Record<string, MainBrainConversationWatermarks>;
type BindingState = { sessions: Sessions; byAssistant?: Sessions; watermarks?: Watermarks } & D.JsonObject;
export const MainBrainStateDoc = D.defineDoc<BindingState>({
  kind: "kulo.main_brain", version: 1, scope: "session",
  initial: () => ({ sessions: {} }) as BindingState,
  checkpointWhen: (_v, _o, i) => i.deltasSinceBase >= 16,
});

export function bindingKey(cid: number, assistant: P.TopicAssistant) {
  const mb = assistant.mainBrain;
  return JSON.stringify([cid, mb?.provider, mb?.clientId, mb?.modelId]);
}

export function isDetachedOwner(cid: number, current?: P.TopicAssistant, owner?: P.TopicAssistant) {
  return Boolean(owner && (!current || bindingKey(cid, current) !== bindingKey(cid, owner)));
}

/** Keep an independent review in the transcript without handing it to an API owner. */
export async function writeDetachedAnswer(tx: D.Tx, cid: number, requestId: string, draft: D.EntryDraft) {
  const conversationId = cid as D.ConversationId;
  if (await tx.submissionByRequest(conversationId, requestId)) return;
  const entry = await tx.appendEntry(conversationId, draft);
  await tx.appendEntry(conversationId, { kind: "kulo.topic.review-scope", edits: [{ target: entry.id, action: "omit" }] });
  await tx.createSubmission({ type: "write", status: "done", conversationId, requestId, entry: entry.id });
}

export async function getMainBrainWatermarks(
  tx: Pick<D.Tx, "doc">, cid: number,
): Promise<MainBrainConversationWatermarks | undefined> {
  const doc = await tx.doc(MainBrainStateDoc);
  const wm = doc.watermarks?.[String(cid)];
  if (wm) return wm;
  const s = doc.sessions?.[String(cid)];
  if (!s) return undefined;
  return compact({
    syncedThroughEntryId: s.syncedThroughEntryId,
    consumedPublicationThroughEntryId: s.consumedPublicationThroughEntryId,
    consumedPublicationRefs: s.consumedPublicationRefs ? [...s.consumedPublicationRefs] : undefined,
    projectScope: s.projectScope,
    memoryScope: s.memoryScope,
  });
}

export async function getMainBrainBinding(tx: Pick<D.Tx, "doc">, cid: number, assistant: P.TopicAssistant) {
  if (!assistant.mainBrain) return undefined;
  const doc = await tx.doc(MainBrainStateDoc);
  const binding = doc.sessions?.[String(cid)];
  const key = bindingKey(cid, assistant);
  if (binding?.assistant && bindingKey(cid, binding.assistant) === key) return binding;
  if (!assistant.mainBrain.clientId && binding?.assistant?.mainBrain?.provider === assistant.mainBrain.provider
      && binding.assistant.mainBrain.modelId === assistant.mainBrain.modelId) return binding;
  if (binding && !binding.assistant && (!assistant.mainBrain.clientId || binding.clientId === assistant.mainBrain.clientId)) return binding;
  return doc.byAssistant?.[key] as P.MainBrainSessionBinding | undefined;
}

/** Omitting the session rotates all assistants without losing conversation delivery watermarks. */
export async function forgetMainBrainSession(tx: Pick<D.Tx, "doc">, cid: number, sessionId?: string) {
  const doc = await tx.doc(MainBrainStateDoc);
  if (sessionId === undefined || doc.sessions[String(cid)]?.sessionId === sessionId) delete doc.sessions[String(cid)];
  for (const [key, binding] of Object.entries(doc.byAssistant ?? {})) {
    if (key.startsWith(`[${cid},`) && (sessionId === undefined || binding.sessionId === sessionId)) delete doc.byAssistant![key];
  }
}

// Invalidate the previous native session *before* returning the sample to Pi.
// Losing the Hub during this turn must never restore a reusable review session.
export function observationAccess(harness: D.Harness, turn: {
  conversationId: number; resumedSessionId?: string; finished: Promise<void>;
  output?: { discard(): void };
  assertScope?: (finishing?: boolean) => Promise<void>;
  checkObservation?: (tx: D.Tx) => Promise<void>;
}, expired: () => boolean) {
  return {
    observationSignal(): AbortSignal {
      const stop = new AbortController();
      if (expired()) stop.abort();
      else void turn.finished.then(() => stop.abort());
      return stop.signal;
    },
    async bindObservation(check: (tx: D.Tx) => Promise<void>) {
      if (expired()) throw new MainBrainScopeError("复盘已结束。");
      turn.checkObservation = check;
      turn.output?.discard();
      const prev = turn.assertScope;
      turn.assertScope = async finishing => {
        await prev?.(finishing);
        await harness.commit(check, BG);
      };
      await harness.commit(async tx => {
        if (turn.resumedSessionId) await forgetMainBrainSession(tx, turn.conversationId, turn.resumedSessionId);
        await check(tx);
      }, BG);
      if (expired()) throw new MainBrainScopeError("复盘已结束。");
    },
  };
}

const BINDING_KEYS = [
  "clientId", "envId", "sessionId", "syncedThroughEntryId", "consumedPublicationThroughEntryId",
  "toolSurfaceVersion", "posture", "projectScope", "memoryScope", "fingerprint", "assistantRevision", "workspaceEpoch",
] as const;
export async function saveMainBrainBinding(
  harness: D.Harness, cid: number, prev: P.MainBrainSessionBinding | undefined, next: P.MainBrainSessionBinding, detached = false,
  turn?: SpecialistTurnScope, assertAuthority?: (tx: D.Tx) => Promise<void>, suppressReuse = false,
) {
  if (!suppressReuse && prev && prev.sessionId && BINDING_KEYS.every((k) => prev[k] === next[k])
    && JSON.stringify(prev.consumedPublicationRefs ?? null) === JSON.stringify(next.consumedPublicationRefs ?? null)
    && JSON.stringify(prev.assistant) === JSON.stringify(next.assistant)
    && JSON.stringify(prev.instructionState ?? null) === JSON.stringify(next.instructionState ?? null)) return;
  await harness.commit(async (tx) => {
    if (turn) await assertSpecialistTurn(tx, turn);
    await assertAuthority?.(tx);
    const doc = await tx.doc(MainBrainStateDoc);
    doc.sessions ??= {};
    if (next.assistant) (doc.byAssistant ??= {})[bindingKey(cid, next.assistant)] = next;
    if (!detached) {
      doc.sessions[String(cid)] = next;
      doc.watermarks ??= {};
      doc.watermarks[String(cid)] = compact({
        syncedThroughEntryId: next.syncedThroughEntryId,
        consumedPublicationThroughEntryId: next.consumedPublicationThroughEntryId,
        consumedPublicationRefs: next.consumedPublicationRefs ? [...next.consumedPublicationRefs] : undefined,
        projectScope: next.projectScope,
        memoryScope: next.memoryScope,
      });
    }
    if (suppressReuse) await forgetMainBrainSession(tx, cid, next.sessionId);
  }, BG);
}
