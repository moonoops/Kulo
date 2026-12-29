import { InputWindowDoc } from "./conversation-input-doc.js";
import { hubInterval } from "./runtime-observation.js";
import { blockPastRecovery } from "./conversation-recovery-proof.js";
export { InputWindowDoc } from "./conversation-input-doc.js";
import { endExternal, receiveInputs, rejectInputs, reserveExternal, recoverExternalInputs } from "./conversation-links.js";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import type { ChatDisplayItem, TopicAssistant } from "@kulo/protocol";
import { chatRoutingData, KuloUserEntry } from "./chat-submissions.js";
import type { ChatDeliveryDraft } from "./chat-attachment-deliveries.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import type { MainBrainEnqueueInput } from "./main-brain-acp-helpers.js";
import { KuloStateDoc } from "./state.js";
import { resolveConversationAssistant } from "./topic-assistant.js";
import { ProjectError } from "./projects.js";
import { KuloSettingsDoc } from "./settings.js";
import { AssistantDoc } from "./assistant-state.js";
import { memberGrantKey } from "./workspace-binding.js";
import { KULO_GATEWAY_PROVIDER_ID } from "./provider-connections.js";

const FIRST_MS = 200, NEXT_MS = 350, CAP_MS = 1200;
// Only speak about messages actually visible to this principal. A client's hint is not a read receipt.
export function speechVisibility(messages: readonly ChatDisplayItem[], ids?: number[]) {
  if (!ids?.length || ids.length > 3) return;
  const group = messages.findLast(m => m.role === "assistant" && m.speech?.kind === "reply")?.speech;
  if (!group) return;
  const published = messages.filter(m => m.role === "assistant" && m.speech?.groupId === group.groupId);
  if (!ids.every(id => published.some(m => m.id === id))) return;
  const unseen = published.filter(m => !ids.includes(m.id)).map(m => m.speech!.index + 1);
  return { ids: [...ids], note: unseen.length
    ? `[The sender may not yet have seen parts ${unseen.join(", ")} of the last reply. Do not assume acknowledgement.]` : undefined };
}

type Candidate = ChatDeliveryDraft & { workspaceAuthor?: { id: string }; remaining?: string[] };
export function inputScope(d: Candidate, assistant: TopicAssistant) {
  // Internal submissions may have receipts too, but their callers expect the turn to start immediately.
  if (!d.clientInput || d.topicId !== "root" || !d.receipt || !d.requestId || !d.source?.deviceId || d.requestId.startsWith("kulo:") ||
      d.whenBusy === "followUp" || d.voiceDelegation || d.replyTo || d.attachmentIds.length || d.remaining?.length ||
      (d.workspaceAuthor && d.workspaceAuthor.id !== "kulo") || d.agentDispatchIntent?.targets.length ||
      !d.content.trim() || d.content.length > 1200 || d.content.trimStart().startsWith("{")) return;
  return canonicalFingerprint([d.conversationId, d.principalId, d.source.deviceId, d.source.kind, assistant,
    d.assistantRevision ?? 0, d.projectScope ?? null, d.targetDeviceId]);
}

export async function discardInputInTx(tx: D.Tx, cid: number, reason = "context_changed", notice = false) {
  const doc = await tx.doc(InputWindowDoc);
  if (doc.batch?.cid === cid) { await rejectInputs(tx, doc.batch, reason, notice); doc.batch = null; }
}

async function binding(tx: D.Tx, assistant: TopicAssistant) {
  const cfg = await tx.doc(KuloSettingsDoc);
  const grant = memberGrantKey(assistant, cfg.externalClients, cfg.model);
  const provider = assistant.defaultProvider || KULO_GATEWAY_PROVIDER_ID;
  const epoch = assistant.mainBrain ? undefined : (await tx.doc(AssistantDoc)).providerEpochs?.[provider] ?? 0;
  return canonicalFingerprint([assistant, grant, epoch]);
}

export async function collectInputInTx(
  tx: D.Tx, d: Candidate, scope: string, external: boolean, submission: D.SubmissionId,
) {
  const doc = await tx.doc(InputWindowDoc);
  const id = submission;
  if (!id || !d.source) throw new ProjectError(409, "input_window_conflict", "消息尚未写入，请重新发送。");
  const now = Date.now(), cur = doc.batch;
  const key = await binding(tx, d.assistant ?? await resolveConversationAssistant(tx, d.conversationId));
  if (cur && (cur.scope !== scope || cur.binding !== key)) throw new ProjectError(409, "input_window_conflict", "对话上下文已变更。");
  if (cur) {
    cur.ids.push(Number(id));
    cur.joinedAt?.push(now);
    cur.due = Math.min(cur.firstAt + CAP_MS, now + NEXT_MS);
  } else {
    doc.batch = { cid: d.conversationId, firstAt: now, joinedAt: [now], due: now + FIRST_MS, scope, external, binding: key,
      device: d.source.deviceId, ids: [Number(id)], revision: d.assistantRevision ?? 0, target: d.targetDeviceId, project: d.projectScope ?? null };
  }
  return doc.batch!.due;
}

type Host = {
  harness: D.Harness;
  serial: (fn: () => Promise<void>) => Promise<void>;
  resume: () => void;
  external: (turn: MainBrainEnqueueInput) => void;
  canRun: (assistant: TopicAssistant) => boolean;
};
// One timer for the single principal's root conversation. No callback waits in the admission queue.
export class ConversationInputWindow {
  #timer?: ReturnType<typeof setTimeout>;
  #closed = false;
  constructor(readonly host: Host) {}
  close() { this.#closed = true; clearTimeout(this.#timer); }
  async recover(restore: boolean) {
    if (restore) await this.host.harness.commit(tx => blockPastRecovery(tx), BG);
    await recoverExternalInputs(this.host.harness);
    const batch = (await this.host.harness.snapshot(InputWindowDoc, BG))?.batch;
    if (!batch) return;
    if (restore) await this.host.harness.commit(tx => discardInputInTx(tx, batch.cid, "context_changed", true), BG);
    else this.arm(Math.min(batch.due, Date.now() + FIRST_MS));
  }
  arm(due: number, retry = false) {
    if (this.#closed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      void this.host.serial(() => this.flush()).catch(() => {
        console.warn("[KuloChat] Unable to start committed input window");
        if (!retry) this.arm(Date.now() + 500, true);
      });
    }, Math.max(0, due - Date.now()));
    this.#timer.unref?.();
  }
  async before(scope?: string) {
    const b = (await this.host.harness.snapshot(InputWindowDoc, BG))?.batch;
    if (b && (b.scope !== scope || Date.now() >= b.due || b.ids.length >= 12)) await this.flush(true);
  }
  async flush(force = false) {
    if (this.#closed) return;
    const h = this.host.harness;
    const b = (await h.snapshot(InputWindowDoc, BG))?.batch;
    if (!b) return;
    if (!force && b.due > Date.now() && b.due <= Date.now() + CAP_MS) return this.arm(b.due);
    const cid = b.cid as D.ConversationId;
    const conv = await h.conversation(cid, BG);
    const turn = await h.commit(async tx => {
      const doc = await tx.doc(InputWindowDoc);
      if (!doc.batch || doc.batch.scope !== b.scope || doc.batch.firstAt !== b.firstAt || doc.batch.ids.length !== b.ids.length) return;
      doc.batch = null;
      const reject = async (reason: string) => { await rejectInputs(tx, b, reason, true); };
      const t = (await tx.doc(KuloStateDoc)).topics?.root;
      if (!conv || !t || t.conversationId !== b.cid || t.archived || t.deletedAt || (t.assistantRevision ?? 0) !== b.revision) return reject("context_changed");
      if ((t.targetDeviceId ?? "") !== b.target) return reject("context_changed");
      if (await chatProjectScope(tx, t, b.target || undefined).catch(() => undefined) !== b.project) return reject("context_changed");
      const assistant = await resolveConversationAssistant(tx, b.cid);
      if (await binding(tx, assistant) !== b.binding) return reject("context_changed");
      if (Boolean(assistant.mainBrain) !== b.external || !this.host.canRun(assistant)) return reject("assistant_unavailable");
      const inputs = await Promise.all(b.ids.map(id => tx.submission(id as D.SubmissionId)));
      if (inputs.some(s => s?.conversationId !== cid || !s.entry || s.type !== "write")) return reject("input_unavailable");
      const entries = await Promise.all(inputs.map(s => tx.entry(s!.entry!)));
      const last = entries.at(-1);
      if (!last || !entries.every(e => e && e.conversationId === cid && KuloUserEntry.is(e) && chatRoutingData(e).source?.deviceId === b.device)) return reject("input_unavailable");
      const releasedAt = Date.now(), waits = (b.joinedAt ?? [b.firstAt]).map(at => hubInterval(at, releasedAt));
      const live = await tx.doc(D.LiveDoc, cid);
      if (live.run) {
        const receiver = live.run.inputs[0];
        if (!receiver || !live.run.first || live.run.first <= last.id) return reject("handoff_uncertain");
        await receiveInputs(tx, b.cid, b.ids, +receiver, +live.run.first, waits);
        return;
      }
      if (!b.external) {
        const owner = await conv.admit(tx, { type: "continue", requestId: `kulo:joined:${cid}:${last.id}` });
        await receiveInputs(tx, b.cid, b.ids, +owner, +entries[0]!.id, waits);
        const started = (await tx.doc(D.LiveDoc, cid)).run;
        if (started) started.first ??= entries[0]!.id;
        return true;
      }
      const handoffs = await reserveExternal(tx, b.cid, b.ids, waits);
      const data = chatRoutingData(last);
      const promptText = entries.map(e => {
        const hint = e && KuloUserEntry.is(e) ? e.data.speechVisibility : undefined;
        return [chatRoutingData(e).text, typeof hint === "string" ? hint : undefined].filter(Boolean).join("\n");
      }).join("\n\n");
      return {
        handoffs, expectedAssistantRevision: b.revision, expectedProjectScope: b.project, topicId: "root", conversationId: b.cid,
        inputEntryId: Number(last.id), carriedInputEntryIds: entries.map(e => Number(e!.id)), promptText,
        requestId: data.requestId, source: data.source, sourceDeviceId: b.device, receivedAt: b.firstAt, whenBusy: "steer" as const,
      };
    }, BG);
    if (turn) {
      if (turn !== true) {
        try { this.host.external(turn); }
        catch (error) { await endExternal(h, turn, "handoff_interrupted"); throw error; }
      }
      this.host.resume();
    }
  }
}
