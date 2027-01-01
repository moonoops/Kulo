import type * as D from "@earendil-works/pi-durable";
import { isMainBrainProviderId } from "@kulo/protocol";
import { isolateVoiceInput } from "./voice-delivery.js";
import { asRecord, compact } from "./core/validation.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import { isDetachedOwner } from "./main-brain-state.js";
import { isWorkerDecisionRequest, isWorkerRelayWakeCurrent, relayAssistantForRequest } from "./scheduler-relay.js";
import { KuloSettingsDoc } from "./settings.js";
import * as S from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { workspaceSpeakerEnabled } from "./workspace-system-agents.js";
import { workspaceTopic } from "./workspace-topic.js";

const AUTO = [
  S.WorkerRelayEntry.kind, S.WorkerWatchdogEntry.kind, S.WorkerRecoveryEntry.kind,
  S.MediaRelayEntry.kind, S.CoordinatorEventEntry.kind,
] as const;
export type AutomaticChatEntryKind = (typeof AUTO)[number];
const ALLOWED = new Set<string>(AUTO);
export type AutomaticChatInputDraft = Omit<D.InputSubmissionDraft, "entry"> & {
  entry: NonNullable<D.InputSubmissionDraft["entry"]> & { kind: AutomaticChatEntryKind };
};
const PREFIXES: ReadonlyArray<[string, S.CoordinatorEventKind]> = [
  ["[KULO_CONNECTION_REQUEST]", "connection_request"],
  ["[KULO_HOST_ACTION_RESULT]", "host_action_result"],
  ["[KULO_USER_TASK_INSTRUCTION]", "user_task_instruction"],
  ["[KULO_ASSISTANT_WAKE]", "assistant_proactive_wake"],
  ["[KULO_MAIN_CHECKIN]", "main_scheduled_checkin"],
];

export function extractDraftText(c: D.InputSubmissionDraft["content"]): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.flatMap((p) => (p && typeof p === "object" && "type" in p && p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n");
}
export function normalizePausedAutomaticDraft(d: D.InputSubmissionDraft): D.InputSubmissionDraft {
  if (d.entry?.kind && ALLOWED.has(d.entry.kind)) return d;
  const t = extractDraftText(d.content).trimStart();
  const ek = PREFIXES.find(([p]) => t.startsWith(p))?.[1] ?? "host_action_request";
  const data = { eventKind: ek, createdAt: Date.now() } as unknown as D.JsonObject;
  return { ...d, entry: { kind: S.CoordinatorEventEntry.kind, data } };
}
export async function submitAutomaticChatInput(tx: D.Tx, conv: D.ConversationHandle, d: AutomaticChatInputDraft,
  options?: { independentPlan?: boolean }): Promise<D.SubmissionId | undefined> {
  const k = d.entry?.kind;
  if (!k || !ALLOWED.has(k)) {
    throw new Error(`submitAutomaticChatInput requires an internal coordinator entry kind; received '${String(k ?? "none")}'.`);
  }
  const st = await tx.doc(S.KuloStateDoc);
  const ck = String(conv.id);
  const t = workspaceTopic(st, +conv.id);
  if (st.workspaceLanes?.[ck] && !t) return;
  const event = asRecord(d.entry.data)?.eventKind;
  const authorizedPlan = options?.independentPlan && k === S.CoordinatorEventEntry.kind &&
    (event === "main_scheduled_checkin" || event === "assistant_proactive_wake");
  if (t && (t.deletedAt != null || t.archivedFromRoot || (t.archived && !authorizedPlan) || !workspaceSpeakerEnabled(st, t))) return;
  const def = st.pausedChats?.[ck];
  const dropPaused = k === S.WorkerWatchdogEntry.kind || (k === S.CoordinatorEventEntry.kind && asRecord(d.entry.data)?.eventKind === "main_scheduled_checkin");
  if (def && dropPaused) return;
  const reqId = d.requestId;
  if (isWorkerDecisionRequest(reqId) && !await isWorkerRelayWakeCurrent(tx, reqId, Number(conv.id))) return;
  const { native, detached } = await automaticRoute(tx, Number(conv.id), reqId);
  if (native) {
    if (reqId && (await tx.submissionByRequest(conv.id, reqId))) return;
    const data: Record<string, unknown> = { ...(asRecord(d.entry.data) ?? {}) };
    if (isWorkerDecisionRequest(reqId)) data.requestId = reqId;
    if (k !== S.CoordinatorEventEntry.kind && data.sourceEntryKind === undefined) data.sourceEntryKind = k;
    if (detached) data.detachedReview = true;
    const entry = buildContextOnlyWriteEntry(extractDraftText(d.content), S.CoordinatorEventEntry.kind, data);
    return conv.admit(tx, compact({ type: "write" as const, requestId: reqId, entry }));
  }
  if (!def && asRecord(d.entry.data)?.voiceReply) await isolateVoiceInput(tx, conv.id, true);
  if (!def) return conv.admit(tx, d);
  if (reqId && (def.some((i) => i.requestId === reqId) || (await tx.submissionByRequest(conv.id, reqId)))) return;
  def.push(clone(d) as D.InputSubmissionDraft);
}
export interface AcpMainBrainRelayDispatch {
  topicId: string; conversationId: number; submissionId: number; promptText: string; requestId: string; receivedAt: number;
}
export type AcpMainBrainRelayTurnHandle = { turnId: string; done: Promise<void> };
export async function automaticRoute(tx: D.Tx, cid: number, requestId?: string) {
  const [st, cfg] = await Promise.all([tx.doc(S.KuloStateDoc), tx.doc(KuloSettingsDoc)]);
  const owner = requestId ? await relayAssistantForRequest(tx, cid, requestId) : undefined;
  const current = workspaceTopic(st, cid)?.assistant ?? cfg.model;
  return {
    native: shouldSubmitAsContextOnlyWrite(isMainBrainProviderId(cfg.model?.mainBrain?.provider), cid, st, owner),
    detached: isDetachedOwner(cid, current, owner),
  };
}
export async function isAcpMainBrainConversationInTx(tx: D.Tx, conversationId: number, requestId?: string): Promise<boolean> {
  return (await automaticRoute(tx, conversationId, requestId)).native;
}
export async function submitAutomaticChatInputWithMeta(
  tx: D.Tx, conv: D.ConversationHandle, d: AutomaticChatInputDraft, now = Date.now(),
): Promise<{ submissionId?: D.SubmissionId; acpRelay?: AcpMainBrainRelayDispatch; isAcp?: boolean }> {
  const st = await tx.doc(S.KuloStateDoc);
  const ck = String(conv.id);
  const paused = Boolean(st.pausedChats?.[ck]);
  const isAcp = await isAcpMainBrainConversationInTx(tx, Number(conv.id), d.requestId);
  const submissionId = await submitAutomaticChatInput(tx, conv, d);
  const acpRelay = isAcp && !paused && submissionId !== undefined && d.requestId
    ? {
        topicId: st.conversationToTopic?.[ck] ?? "root",
        conversationId: Number(conv.id),
        submissionId: Number(submissionId),
        promptText: extractDraftText(d.content),
        requestId: d.requestId,
        receivedAt: now,
      }
    : undefined;
  return compact({ submissionId, acpRelay, isAcp: isAcp ? true : undefined });
}
