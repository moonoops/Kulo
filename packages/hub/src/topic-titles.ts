import { BACKGROUND_CONTEXT as BG, withCancel } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationId as ConvId, type Extension, type Harness } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import { TITLE_INSTRUCTIONS } from "./prompts.js";
import { KuloStateDoc, listSortedTopics, type KuloDurableState, type TopicTitleJob } from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";

export { TITLE_INSTRUCTIONS };
const GREET = /^(?:你好|您好|嗨|哈{1,4}|在吗|测试|hello|hi|hey)[\s\p{P}\p{S}]*$/iu;
const BAD = "Invalid title response";
type Fail = NonNullable<TopicTitleJob["failure"]>;
class TitleError extends Error {
  constructor(readonly failure: Fail) { super(failure.message); }
}
export function createTopicTitleJob(raw: string, atts: string[], fb: string, o?: { localOnly?: boolean }): TopicTitleJob | undefined {
  const t = raw.trim();
  if (!(/\p{L}/u.test(t) && Array.from(t).length >= 3 && !GREET.test(t)) && !atts.length) return;
  return compact({
    status: "pending" as const, fallbackTitle: fb, userText: t.slice(0, 4000),
    attachmentNames: atts.slice(0, 20).map((n) => n.slice(0, 240)), localOnly: o?.localOnly ? (true as const) : undefined,
  });
}
export function parseTopicTitle(raw: string): string | null {
  const r: unknown = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  if (!isRecord(r) || !("title" in r) || (r.title !== null && typeof r.title !== "string")) throw new Error(BAD);
  if (r.title === null) return null;
  const t = r.title.trim();
  if (!t || Array.from(t).length > 48 || /[\r\n\u0000-\u001f\u007f]/.test(t)) throw new Error(BAD);
  return t;
}
export function titleGenerationFailure(e: unknown): Fail {
  if (e instanceof TitleError) return e.failure;
  if (e instanceof SyntaxError || (e instanceof Error && e.message === BAD)) {
    return { code: "invalid_response", message: "Title response was not valid bounded JSON." };
  }
  return { code: "generation_error", message: "Title generation did not complete." };
}
export function completedTopicTitle(status: string, m: AssistantMessage | undefined): string | null {
  if (m?.stopReason === "error") {
    const t = /thinking (?:budget|level)|thinkingBudget|thinkingLevel/i.test(m.errorMessage ?? "");
    throw new TitleError(t
      ? { code: "thinking_configuration", message: "Provider rejected the model thinking configuration." }
      : { code: "provider_error", message: "Provider rejected the title request." });
  }
  if (status !== "done" || m?.stopReason !== "stop") throw new Error("Title generation did not complete");
  return parseTopicTitle(m.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
}
export function retryFailedTopicTitle(j: Pick<TopicTitleJob, "retryCount" | "failure" | "conversationId"> & { status: string }) {
  if (j.status !== "failed" || (j.retryCount ?? 0) >= 1 || j.failure?.code === "invalid_response") return;
  Object.assign(j, { status: "pending", retryCount: (j.retryCount ?? 0) + 1 });
  delete j.conversationId;
  delete j.failure;
}
const eligible = (st: Readonly<KuloDurableState> | undefined, id: string, reqP = true) => {
  const t = st?.topics?.[id];
  const j = st?.topicTitles?.[id];
  return Boolean(t && !t.deletedAt && !t.master && j && t.title === j.fallbackTitle && (!reqP || j.status === "pending"));
};
interface TopicTitleHost {
  harness: Harness; agent: () => { model: { provider: string; modelId: string }; thinkingLevel: P.BuiltinThinkingEffort };
  publish: (ts: P.TopicSummary[]) => void; extensions?: () => Extension[]; redact?: (t: string) => string;
  completeBackgroundTitle?: (i: { systemPrompt: string; userContent: string; signal?: AbortSignal; localOnly?: boolean }) => Promise<string | undefined>;
}
export class KuloTopicTitles {
  readonly #h: TopicTitleHost;
  readonly #pend = new Set<string>();
  readonly #act = new Map<string, Promise<void>>();
  readonly #life = withCancel(BG);
  #closed = false;
  constructor(h: TopicTitleHost) { this.#h = h; }
  track(id: string) { this.#pend.add(id); }
  #tx = <T>(fn: (st: KuloDurableState) => T) => this.#h.harness.commit(async (tx) => fn(await tx.doc(KuloStateDoc)), this.#life.context);
  async start(): Promise<string[]> {
    await this.#tx((st) => { for (const [id, j] of Object.entries(st.topicTitles ?? {})) if (eligible(st, id, false)) retryFailedTopicTitle(j); });
    const st = await this.#h.harness.snapshot(KuloStateDoc, this.#life.context);
    const ids = Object.keys(st?.topicTitles ?? {}).filter((id) => eligible(st, id));
    for (const id of ids) {
      this.track(id);
      if (st?.topicTitles?.[id]?.assistantText != null) this.#queue(id);
    }
    return ids.filter((id) => st?.topicTitles?.[id]?.assistantText == null);
  }
  observe(id: string, msgs: readonly P.ChatDisplayItem[], busy: boolean) {
    if (this.#closed || busy || !this.#pend.has(id)) return;
    const reply = msgs.find((m) => m.role === "assistant" && m.text.trim());
    if (reply) this.#queue(id, reply.text);
  }
  #queue(id: string, reply?: string) {
    if (this.#closed || this.#act.has(id)) return;
    const run = this.#gen(id, reply).catch(async (e: unknown) => {
      if (this.#closed) return;
      const f = titleGenerationFailure(e);
      await this.#finish(id, "failed", undefined, f);
      console.warn("[KuloTopicTitle]", id, f.code, f.message);
    }).catch((e: unknown) => {
      if (!this.#closed) console.error("[KuloTopicTitle] Could not persist generation outcome", id, e instanceof Error ? e.name : "error");
    }).finally(() => this.#act.delete(id));
    this.#act.set(id, run);
  }
  async #gen(id: string, reply?: string) {
    const { harness: h, agent, completeBackgroundTitle: bg } = this.#h;
    const ctx = this.#life.context;
    const job = await this.#tx((st) => {
      if (!eligible(st, id)) return;
      const cur = st.topicTitles![id]!;
      if (cur.assistantText == null && reply == null) return;
      if (cur.assistantText == null) cur.assistantText = reply!.slice(0, 4000);
      return clone(cur);
    });
    if (!job) return void this.#pend.delete(id);
    const uc = JSON.stringify({ user: job.userText, attachments: job.attachmentNames, assistant: job.assistantText });
    if (job.conversationId == null && bg) {
      try {
        const raw = await bg(compact({ systemPrompt: TITLE_INSTRUCTIONS, userContent: uc, signal: ctx.abortSignal, localOnly: job.localOnly }));
        if (raw) return this.#finish(id, "done", parseTopicTitle(raw));
      } catch { /* fallback */ }
    }
    if (job.localOnly) return this.#closed ? undefined : this.#finish(id, "cancelled");
    let conv = job.conversationId == null ? undefined : await h.conversation(job.conversationId as ConvId, ctx);
    if (!conv) {
      conv = await h.createConversation({
        ownership: { kind: "ownerless" },
        agent: { ...agent(), extensions: this.#h.extensions?.() ?? [], tools: [], modelTools: [], maxTurns: 1, instructions: TITLE_INSTRUCTIONS },
      }, ctx);
      const cid = Number(conv.id);
      const ok = await this.#tx((st) => {
        if (!eligible(st, id)) return false;
        st.topicTitles![id]!.conversationId = cid;
        return true;
      });
      if (!ok) return void this.#pend.delete(id);
    }
    const sub = await conv.submit({ type: "input", whenBusy: "reject", requestId: `kulo:topic-title:${id}`, content: uc }, ctx);
    const settled = await sub.wait(ctx);
    const entry = (await conv.entries({}, 8, undefined, ctx)).items.find(AssistantEntry.is);
    if (!entry || !AssistantEntry.is(entry)) throw new Error("Title generation returned no response");
    const m = entry.model?.[0];
    await this.#finish(id, "done", completedTopicTitle(settled.status, m?.role === "assistant" ? m : undefined));
  }
  async #finish(id: string, status: "done" | "failed" | "cancelled", title?: string | null, failure?: Fail) {
    const ts = await this.#tx((st) => {
      const j = st.topicTitles?.[id];
      if (!j || j.status !== "pending") return;
      if (!eligible(st, id)) {
        j.status = "cancelled";
        return;
      }
      j.status = status;
      if (failure) j.failure = failure;
      const safe = title ? (this.#h.redact ? this.#h.redact(title).trim() : title) : undefined;
      if (!safe) return;
      st.topics![id]!.title = safe;
      return listSortedTopics(st);
    });
    this.#pend.delete(id);
    if (ts) this.#h.publish(ts);
  }
  async close() {
    this.#closed = true;
    this.#life.cancel();
    await Promise.allSettled(this.#act.values());
    this.#pend.clear();
  }
}
