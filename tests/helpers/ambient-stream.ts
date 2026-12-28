import { fauxAssistantMessage, type AssistantMessage, type Models } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { vi } from "vitest";

/** A buffered model still reports its final result through the stream API. */
export function bufferedTestStream(completion: Promise<AssistantMessage>) {
  const stream = new AssistantMessageEventStream();
  void completion.then(message => stream.end(message), err => {
    stream.end(fauxAssistantMessage("", { stopReason: "error", errorMessage: err instanceof Error ? err.message : String(err) }));
  });
  return stream;
}

export function spyAmbientCompletion(models: Models, beforePayload?: () => Promise<void>) {
  const original = models.streamSimple.bind(models);
  const complete = vi.fn<Models["completeSimple"]>(async (model, context, opts) => {
    if (opts?.onPayload) {
      await beforePayload?.();
      await opts.onPayload(context, model);
    }
    return original(model, context, opts).result();
  });
  vi.spyOn(models, "streamSimple").mockImplementation((...args) => bufferedTestStream(complete(...args)));
  return complete;
}
