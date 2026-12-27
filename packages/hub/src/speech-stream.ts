import type { AssistantMessage, AssistantMessageEvent, Models } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { declaresSpeech, holdsSpeechPrefix, parseSpeech, speechText } from "./speech-format.js";

/** Durable stores partials independently of the final answer. Gate the upstream
 * iterator, not just the UI, and never publish an undecided mutable partial.
 * Ordinary answers switch to the original iterator as soon as the prefix fails. */
export function withSpeechModels(models: Models): Models {
  const streamSimple: Models["streamSimple"] = (model, request, options) => {
    const input = models.streamSimple(model, request, options);
    if (!getCurrentSystemMessage(request.messages)?.sections?.kulo_orchestrator?.includes("<messages/>")) return input;
    let ordinary = false;
    function* expose(event: AssistantMessageEvent) {
      if (event.type === "done" || event.type === "error") {
        const msg = event.type === "done" ? event.message : event.error;
        if (msg.stopReason !== "stop") scrubInterruptedSpeech(msg);
        yield event;
      } else if (ordinary) {
        yield event;
      } else {
        const text = speechText(event.partial);
        if (text && !holdsSpeechPrefix(text)) {
          ordinary = true;
          yield event;
        } else if (!text && event.partial.content.every(b => b.type === "thinking")) {
          // The provider may later append text to this same content array.
          yield { ...event, partial: { ...event.partial, content: event.partial.content.map(b => ({ ...b })) } };
        }
      }
    }
    return new Proxy(input, {
      get(target, key) {
        if (key === Symbol.asyncIterator) return async function* () {
          for await (const event of input) yield* expose(event);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return new Proxy(models, {
    get(target, key) {
      if (key === "streamSimple") return streamSimple;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Failed attempts, tool rounds and length limits do not have a deliverable tail. */
export function scrubInterruptedSpeech(msg: AssistantMessage) {
  const text = speechText(msg);
  if (!text || (!declaresSpeech(text) && !holdsSpeechPrefix(text))) return;
  delete msg.responseId;
  delete msg.diagnostics;
  const calls = msg.content.filter(b => b.type === "toolCall");
  msg.content = msg.stopReason === "length" && declaresSpeech(text)
    ? [{ type: "text", text: parseSpeech(text, false).first }] : calls;
}
