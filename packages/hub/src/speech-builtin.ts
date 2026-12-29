import { AssistantEntry, GenerationTask, LiveDoc, SystemEntry, hook } from "@earendil-works/pi-durable";
import { declaresSpeech, parseSpeech, readSpeech, speechText } from "./speech-format.js";
import { prepareSpeech, publishAfterFirst, type SpeechAnswer, type SpeechHost } from "./speech-publication.js";

/** Run after attachment checks. Durable calls onYield before writing the
 * AssistantEntry; afterRun supplies the actual committed entry ID. */
export function builtinSpeech(getHost: () => SpeechHost) {
  type Pending = { draft: NonNullable<SpeechAnswer["draft"]>; timer: ReturnType<typeof setTimeout> };
  const pending = new Map<number, Pending>();
  function take(id: number) {
    const item = pending.get(id);
    if (item) { clearTimeout(item.timer); pending.delete(id); }
    return item?.draft;
  }
  return hook(GenerationTask, {
    onYield: async (answer, api, ctx) => {
      const text = speechText(answer);
      if (!declaresSpeech(text)) return;
      // A hook fault is recoverable in Durable. Remove all raw text and native
      // continuation data before awaiting anything (including authorization).
      const plain = answer.content.every(b => b.type === "text" || b.type === "thinking");
      answer.content = [{ type: "text", text: parseSpeech(text, false).first }];
      delete answer.responseId;
      delete answer.diagnostics;
      const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
      if (run?.first == null) return;
      const page = await api.entries({ minEntryId: run.first }, 32, undefined, ctx);
      const ids = page.items.filter(e => !SystemEntry.is(e)).map(e => Number(e.id));
      const allowed = plain && answer.stopReason === "stop" && !!run.inputs.length && !run.turns && page.items.length < 32;
      const candidate = await prepareSpeech(getHost(), Number(api.conversationId), ids, text, allowed);
      if (ctx.abortSignal?.aborted) return;
      answer.content = [{ type: "text", text: candidate.text }];
      const draft = candidate.draft;
      if (!draft) return;
      Object.assign(answer, { speech: draft.speech, speechCount: draft.tail.length + 1 });
      const task = Number(api.taskId);
      take(task);
      const timer = setTimeout(() => take(task), 15_000);
      timer.unref?.();
      pending.set(task, { draft, timer });
    },
    afterRun: async (run, api, ctx) => {
      const draft = take(Number(api.taskId));
      if (!draft || run.reason !== "answer" || ctx.abortSignal?.aborted) return;
      const entry = await api.entry(AssistantEntry, run.answer, ctx);
      if (readSpeech(entry?.model?.[0])?.groupId === draft.speech.groupId) {
        publishAfterFirst(getHost(), draft, run.answer);
      }
      return undefined;
    },
  });
}
