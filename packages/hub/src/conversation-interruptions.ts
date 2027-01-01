import * as D from "@earendil-works/pi-durable";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloStateDoc } from "./state.js";
import { recoveryText, type MainBrainRecovery } from "./main-brain-recovery.js";

const labels = {
  handoff_interrupted: ["admission", "消息已收到，但本轮交接中断，未确认外部助手开始执行。"],
  external_result_unknown: ["external", "外部助手的执行结果尚未确认。请先核对已执行的操作，避免重复。"],
  external_failed: ["external", "外部助手未能完成本轮回复。请先核对已执行的操作。"],
  context_changed: ["admission", "消息已收到，但运行环境或授权发生变化，已暂停处理。"],
  assistant_unavailable: ["admission", "消息已收到，但所选助手暂时无法开始回复。"],
  handoff_uncertain: ["admission", "消息已收到，但无法确认哪一轮接手了这条消息。请先核对已有回复。"],
} as const;

type Detail = {
  recovery?: MainBrainRecovery;
  path: "builtin" | "acp"; reason: keyof typeof labels;
  sourceMessageId: number; at: number; version: string;
};
export const InterruptionNotice = D.defineEntry<Detail & D.JsonObject>("kulo.input-interrupted");
export function interruptionDisplay(data: Detail) {
  const [failureStage, text] = labels[data.reason];
  const recovery = data.recovery;
  return { text: recovery ? recoveryText(recovery) : text, meta: {
    sourceMessageId: data.sourceMessageId, failureStage, hubVersion: data.version, path: data.path,
    ...(recovery && { failureReason: recovery.reason }),
    ...(recovery?.totalTimeout && { timeoutCategory: "total_timeout" }),
    ...(recovery?.cause === "disconnect" && { failureSignal: "connection_error" }),
  } };
}

type Item = { id: number; cid: number; reason: string; version: string; attempt?: string; recovery?: MainBrainRecovery };

// Append in the same commit as settlement, after all table reads. One
// notice per joined request. Group and delegated inputs have their own UI.
export async function appendInterruptions(tx: D.Tx, items: Item[], path: Detail["path"]) {
  const notices = new Map<string, { cid: D.ConversationId; data: Detail }>();
  for (const { id, cid, reason, version, attempt, recovery } of items) {
    if (!Object.hasOwn(labels, reason)) continue;
    const key = attempt ?? String(cid);
    if (notices.has(key)) continue;
    const sub = await tx.submission(id as D.SubmissionId);
    if (!sub?.entry || sub.conversationId !== cid || sub.type !== "write") continue;
    const e = await tx.entry(sub.entry);
    if (!e || e.conversationId !== cid || !KuloUserEntry.is(e) || e.data.workspaceParallel || e.data.workspaceReceivedId ||
        e.data.workspaceGroup || e.data.workspaceSourceEntryId || e.data.privateContext || e.data.privateHealth) continue;
    const st = await tx.doc(KuloStateDoc), topic = st.topics?.[st.conversationToTopic?.[cid] ?? ""];
    if (!topic || topic.conversationId !== cid || topic.archived || topic.deletedAt ||
        (topic.collaboration && topic.collaboration.kind !== "direct")) continue;
    notices.set(key, { cid: e.conversationId, data: {
      path, reason: reason as Detail["reason"], sourceMessageId: +e.id, at: Date.now(), version, ...(recovery && { recovery }),
    } });
  }
  const receipts = [];
  for (const [attempt, { cid, data }] of notices) {
    const note = await tx.appendEntry(InterruptionNotice, cid, { data });
    receipts.push({ attempt, receipt: { noticeId: +note.id, sourceMessageId: data.sourceMessageId, stage: labels[data.reason][0] } });
  }
  return receipts;
}
