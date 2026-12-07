import type * as D from "@earendil-works/pi-durable";
import { isMainBrainProviderId } from "@kulo/protocol";
import { asRecord, compact } from "./core/validation.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import { KuloSettingsDoc } from "./settings.js";
import * as S from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";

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
export async function submitAutomaticChatInput(tx: D.Tx, conv: D.ConversationHandle, d: AutomaticChatInputDraft): Promise<D.SubmissionId | undefined> {
  const k = d.entry?.kind;
  if (!k || !ALLOWED.has(k)) {
    throw new Error(`submitAutomaticChatInput requires an internal coordinator entry kind; received '${String(k ?? "none")}'.`);
  }
  const st = await tx.doc(S.KuloStateDoc);
  const ck = String(conv.id);
  const tid = st.conversationToTopic?.[ck];
  const t = tid ? st.topics?.[tid] : undefined;
  if (t && (t.deletedAt != null || t.archived)) return;
  const def = st.pausedChats?.[ck];
  const dropPaused = k === S.WorkerWatchdogEntry.kind || (k === S.CoordinatorEventEntry.kind && asRecord(d.entry.data)?.eventKind === "main_scheduled_checkin");
  if (def && dropPaused) return;
  const cfg = await tx.doc(KuloSettingsDoc);
  const reqId = d.requestId;
  if (shouldSubmitAsContextOnlyWrite(isMainBrainProviderId(cfg.model?.mainBrain?.provider), Number(conv.id), st)) {
    if (reqId && (await tx.submissionByRequest(conv.id, reqId))) return;
    const data: Record<string, unknown> = { ...(asRecord(d.entry.data) ?? {}) };
    if (k !== S.CoordinatorEventEntry.kind && data.sourceEntryKind === undefined) data.sourceEntryKind = k;
    const entry = buildContextOnlyWriteEntry(extractDraftText(d.content), S.CoordinatorEventEntry.kind, data);
    return conv.admit(tx, compact({ type: "write" as const, requestId: reqId, entry }));
  }
  if (!def) return conv.admit(tx, d);
  if (reqId && (def.some((i) => i.requestId === reqId) || (await tx.submissionByRequest(conv.id, reqId)))) return;
  def.push(clone(d) as D.InputSubmissionDraft);
}
export interface AcpMainBrainRelayDispatch {
  topicId: string; conversationId: number; submissionId: number; promptText: string; requestId: string; receivedAt: number;
}
export type AcpMainBrainRelayTurnHandle = { turnId: string; done: Promise<void> };
export async function isAcpMainBrainConversationInTx(tx: D.Tx, conversationId: number): Promise<boolean> {
  const [st, cfg] = await Promise.all([tx.doc(S.KuloStateDoc), tx.doc(KuloSettingsDoc)]);
  return shouldSubmitAsContextOnlyWrite(isMainBrainProviderId(cfg.model?.mainBrain?.provider), conversationId, st);
}
export async function submitAutomaticChatInputWithMeta(
  tx: D.Tx, conv: D.ConversationHandle, d: AutomaticChatInputDraft, now = Date.now(),
): Promise<{ submissionId?: D.SubmissionId; acpRelay?: AcpMainBrainRelayDispatch; isAcp?: boolean }> {
  const [st, cfg] = await Promise.all([tx.doc(S.KuloStateDoc), tx.doc(KuloSettingsDoc)]);
  const ck = String(conv.id);
  const paused = Boolean(st.pausedChats?.[ck]);
  const isAcp = shouldSubmitAsContextOnlyWrite(isMainBrainProviderId(cfg.model?.mainBrain?.provider), Number(conv.id), st);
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
