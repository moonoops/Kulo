import { failureSignal, RecoveryInput, RunFailureEntry, type Fault } from "./run-failure-entry.js";
import { recoveryProof } from "./conversation-recovery-proof.js";
export { RunFailureEntry } from "./run-failure-entry.js";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import * as D from "@earendil-works/pi-durable";
import { KULO_VERSION } from "@kulo/protocol";
import { KuloUserEntry } from "./chat-submissions.js";
import { asRecord, compact } from "./core/validation.js";
import { classifyToolAction } from "./tool-surface.js";
import { inputSubmission, submissionLink } from "./conversation-links.js";

// A transport may return arbitrary error text. Only the local guard can set this marker.
export const contextFailure = Symbol("kulo.contextFailure");
export function tagFailureTask(message: AssistantMessage, api: D.HookApi) {
  if (message.stopReason !== "error") return;
  const marker = asRecord(asRecord(message)?.kuloFailure);
  if (marker) { marker.taskId = +api.taskId; marker.version = KULO_VERSION; }
}

function markerFor(entry: D.EntryRecord, task: number) {
  const m = entry.model?.[0];
  if (!D.AssistantEntry.is(entry) || m?.role !== "assistant" || m.stopReason !== "error") return;
  const marker = asRecord(asRecord(m)?.kuloFailure);
  return marker?.taskId === task ? marker : undefined;
}

const directInput = (e: D.EntryRecord) => RecoveryInput.is(e) || (KuloUserEntry.is(e) && !e.data.workspaceGroup &&
  !e.data.workspaceReceivedId && !e.data.workspaceParallel && !e.data.workspaceSourceEntryId);
const sourceId = (e: D.EntryRecord) => RecoveryInput.is(e) ? e.data.sourceMessageId : +e.id;

export function failureEvidence(f: D.RunFailure, entries: readonly D.EntryRecord[]): Fault | undefined {
  if (!f.first || f.reason === "aborted" || f.reason === "reset" || f.reason === "nothing_to_answer") return;
  const source = entries.find(e => e.id === f.first);
  if (!source || !directInput(source)) return;
  const existing = entries.findLast(e => RunFailureEntry.is(e) && e.data.failureTaskId === f.taskId);
  if (existing && RunFailureEntry.is(existing)) return existing.data;
  const last = entries.findLast(e => markerFor(e, f.taskId));
  const marker = last && markerFor(last, f.taskId);
  const stage = marker?.stage, timeout = marker?.timeout;
  const failureStage: Fault["failureStage"] = f.reason === "no_model" ? "model_start"
    : f.reason === "turn_limit" ? "continuation"
    : f.reason === "model_error" && (stage === "context" || stage === "model_start" || stage === "model_stream" || stage === "continuation")
      ? stage : undefined;
  return compact({
    failureTaskId: +f.taskId, sourceMessageId: sourceId(source), failureStage,
    signal: f.reason === "model_error" ? failureSignal(marker?.signal) : undefined,
    timeout: timeout === "first_response_timeout" || timeout === "idle_timeout" || timeout === "total_timeout" ? timeout : undefined,
  }) as Fault;
}

export function failureText(f: Fault) {
  if (f.failureStage === "tool") return "工具返回了错误，这轮没有收到文字回复。";
  if (f.failureStage === "publication") return "这轮处理已结束，但没有返回文字回复。";
  if (f.failureStage === "context") return "这次回复在准备或校验上下文时中断了。";
  if (f.failureStage === "continuation") return "工具步骤结束后，未能继续生成回复。请先核对执行结果。";
  if (f.timeout === "first_response_timeout") return "等待模型首次响应超时，这次回复已中断。";
  if (f.timeout === "idle_timeout") return "模型长时间没有新输出，这次回复已中断。";
  if (f.timeout === "total_timeout") return "模型生成超过时限，这次回复已中断。";
  if (f.failureStage === "model_start") return "模型未能开始输出，这次回复已中断。";
  if (f.failureStage === "model_stream") return "模型输出中途停止，这次回复未完成。";
  return "这次回复已中断，暂时无法确认在哪一步停止。";
}

// Recovery eligibility is optional. A diagnostic failure cannot turn an
// interrupted response into silence or make an unverified retry available.
async function optionalProof(...args: Parameters<typeof recoveryProof>) {
  try { return await recoveryProof(...args); }
  catch {
    console.warn("[KuloChat] Could not verify recovery eligibility for an interrupted response.");
    return undefined;
  }
}

// A successful Pi settlement with no text may be an intentional handoff,
// attachment, or background task. Only explain an isolated direct chat
// whose entire interval consists of this input and resolved read calls.
function emptyAnswer(entries: readonly D.EntryRecord[]) {
  const source = entries[0], tail = entries.at(-1), answer = tail?.model?.[0];
  if (!source || !directInput(source) ||
    !tail || !D.AssistantEntry.is(tail) || answer?.role !== "assistant" ||
    answer.stopReason !== "stop" || answer.content.some(b => b.type !== "thinking" && (b.type !== "text" || b.text.trim()))) return;
  const calls = new Map<string, string>();
  let failed = false;
  for (const e of entries.slice(1, -1)) {
    if (D.SystemEntry.is(e)) continue;
    const m = e.model?.[0];
    if (D.AssistantEntry.is(e) && m?.role === "assistant" && m.stopReason === "toolUse") {
      for (const b of m.content) {
        if (b.type === "thinking") continue;
        if (b.type !== "toolCall" || classifyToolAction({ name: b.name, args: b.arguments }).category !== "read") return;
        calls.set(b.id, b.name);
      }
    } else if (D.ToolResultEntry.is(e) && m?.role === "toolResult" && calls.get(m.toolCallId) === m.toolName) {
      failed ||= m.isError;
      calls.delete(m.toolCallId);
    } else return;
  }
  if (calls.size) return;
  return { source, failed };
}

export async function recordEmptyAnswer(h: D.Harness, end: Extract<D.RunEnd, { kind: "answered" }>, api: D.RunEndApi, ctx: Context) {
  if (end.reason !== "answer" || end.cut || end.first === end.answer) return;
  const cid = api.conversationId;
  await h.commit(async tx => {
    const live = await tx.doc(D.LiveDoc, cid);
    if (live.run || live.runFailure) return;
    const page = await tx.scanEntries({ conversationId: cid, order: "ascending", minEntryId: end.first }, 64);
    if (page.next || page.items[0]?.id !== end.first || page.items.at(-1)?.id !== end.answer) return;
    const empty = emptyAnswer(page.items);
    if (!empty) return;
    const { source, failed } = empty;
    const recovery = await optionalProof(tx, source, end.answer);
    await tx.appendEntry(RunFailureEntry, cid, { data: { sourceMessageId: sourceId(source), failureTaskId: +end.taskId,
      failureStage: failed ? "tool" : "publication", reason: "no_publication", at: api.now(), version: KULO_VERSION,
      ...(recovery && { recovery }) } });
  }, ctx);
}

// An error entry alone can be an automatic retry. Only a committed terminal
// run owns a note. Append no model content and never submit a new turn.
export async function recordRunFailure(h: D.Harness, end: D.RunEnd, api: D.RunEndApi, ctx: Context) {
  if (end.kind !== "unanswered" || !end.first || end.reason === "aborted" || end.reason === "reset" || end.reason === "nothing_to_answer") return;
  const cid = api.conversationId;
  await h.commit(async tx => {
    const live = await tx.doc(D.LiveDoc, cid);
    const f = live.runFailure;
    if (live.run || f?.taskId !== end.taskId || f.first !== end.first) return;
    const first = await tx.entry(end.first!);
    if (!first || first.conversationId !== cid || !directInput(first)) return;
    const tail = (await tx.scanEntries({ conversationId: cid, order: "descending" }, 1)).items[0];
    if (!tail || tail.id !== end.last) return;
    const evidence = failureEvidence(f, [first, tail]);
    if (!evidence) return;
    const recovery = await optionalProof(tx, first, tail.id, f);
    await tx.appendEntry(RunFailureEntry, cid, { data: { ...evidence, reason: f.reason, at: api.now(), version: KULO_VERSION,
      ...(recovery && { recovery }) } });
  }, ctx);
}

// A run-end callback can be lost after Durable has settled the submission.
// Reconcile only the last terminal attempt still owned by the live document.
// Never assign today's version or today's permissions to a past failure.
export async function repairInterruptedRun(h: D.Harness, cid: D.ConversationId, ctx: Context) {
  return h.commit(async tx => {
    const live = await tx.doc(D.LiveDoc, cid);
    const f = live.runFailure;
    // Durable may retain a queued follow-up after settling the preceding
    // failure. Check only that failure's inputs, never settle the queue.
    if (live.run || (!f && (await tx.doc(D.InboxDoc, cid)).items.length)) return false;
    const rows = (await tx.scanEntries({ conversationId: cid, order: "descending" }, 128)).items.slice().reverse();
    const tail = rows.at(-1), message = tail?.model?.[0];
    if (!tail) return false;
    if (f) {
      if (!f.first || !f.inputs.length || rows.some(e => RunFailureEntry.is(e) && e.data.failureTaskId === f.taskId)) return false;
      const evidence = failureEvidence(f, rows);
      if (!evidence) return false;
      for (const id of f.inputs) {
        const s = await tx.submission(id);
        if (s?.conversationId !== cid || s.status !== "unanswered" || s.reason !== f.reason) return false;
      }
      const failed = rows.findLast(e => markerFor(e, f.taskId));
      const version = failed && markerFor(failed, f.taskId)?.version;
      const at = failed?.model?.[0]?.timestamp;
      await tx.appendEntry(RunFailureEntry, cid, { data: { ...evidence, reason: f.reason, noticeAt: Date.now(),
        ...(at && { at }), ...(typeof version === "string" && { version }) } });
    } else {
      if (!tail.byTaskId || message?.role !== "assistant" || message.stopReason !== "stop") return false;
      const start = rows.findLastIndex(directInput);
      if (start < 0 || rows.length - start > 64) return false;
      const empty = emptyAnswer(rows.slice(start));
      if (!empty || !KuloUserEntry.is(empty.source)) return false;
      const sub = await inputSubmission(tx, empty.source);
      if (!sub) return false;
      const id = sub.type === "write" ? (await submissionLink(tx, +cid, +sub.id)).owner : +sub.id;
      const owner = id && await tx.submission(id as D.SubmissionId);
      if (!owner || owner.conversationId !== cid || owner.answer !== tail.id) return false;
      await tx.appendEntry(RunFailureEntry, cid, { data: {
        sourceMessageId: +empty.source.id, failureTaskId: +tail.byTaskId, failureStage: empty.failed ? "tool" : "publication",
        reason: "no_publication", at: message.timestamp, noticeAt: Date.now(),
      } });
    }
    return true;
  }, ctx);
}

export async function watchWithFailureRecovery(h: D.Harness, conv: D.Conversation, ctx: Context) {
  const watch = () => conv.watch(ctx, { min: 80, max: 160 });
  const current = await watch();
  const live = current.value.docs["pi.live"] as D.LiveState | undefined;
  const tail = current.value.entries.at(-1), m = tail?.model?.[0];
  const empty = m?.role === "assistant" && m.stopReason === "stop" && !m.content.some(b => b.type === "toolCall" || (b.type === "text" && b.text.trim()));
  if (live?.run || (!live?.runFailure && !empty) || (tail && RunFailureEntry.is(tail) && tail.data.failureTaskId === live?.runFailure?.taskId)) return current;
  const added = await repairInterruptedRun(h, conv.id, ctx).catch(() => {
    console.warn("[KuloChat] Could not reconcile the latest interrupted response.");
    return false;
  });
  if (!added) return current;
  await current.stop();
  return watch();
}
