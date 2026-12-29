import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { GenerationProof } from "./delivery-observation.js";
import { fingerprint, prefixDigest } from "./model-native-tools.js";
import { project, type TurnContextState } from "./turn-projection.js";

// The caller supplies one authorized window. Reuse the frozen inputs, never
// render a new prompt or fill a gap with the user's current settings.
export function decisionInputs(entries: readonly EntryRecord[], state: Pick<TurnContextState, "baseline" | "turns">) {
  let system: SystemMessage | undefined;
  try {
    system = state.baseline ? JSON.parse(state.baseline) : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // A damaged context cannot invalidate an independent publication receipt.
    return () => undefined;
  }
  if (system?.role !== "system") return () => undefined;
  const history: Message[] = [], positions = new Map<number, number>();
  for (const entry of entries) {
    if (!entry.model?.length) continue;
    const user = entry.model.findLastIndex(m => m.role === "user");
    if (user >= 0) positions.set(history.length + user, +entry.id);
    history.push(...entry.model);
  }
  const messages = project(history, positions, system, state, -1, [], undefined);
  const projection = fingerprint({ messages });

  // The recorded assistant response terminates the request. Only the
  // comparison result may leave the local review, never the input itself.
  return (choice: EntryRecord, call: GenerationProof) => {
    const response = choice.model?.[0];
    if (response?.role !== "assistant" || choice.byTaskId !== call.task ||
        projection.systemHash !== call.system || projection.toolsHash !== call.tools) return;
    const end = messages.indexOf(response);
    if (end < 1) return;
    const digest = prefixDigest({ ...projection, messageDigests: projection.messageDigests.slice(0, end - 1) });
    if (digest === call.request) return messages.slice(0, end);
  };
}
