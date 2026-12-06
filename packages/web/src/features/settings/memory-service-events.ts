import type { MemoryServiceOperation as Op, MemoryServiceSnapshot } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { createMiniEventBus } from "../../lib/async-hooks";

export type MemoryDialogueOperation = Extract<Op, "deploy" | "configure" | "uninstall">;
export const isMemoryDialogueOperation = (op: Op): op is MemoryDialogueOperation =>
  op === "deploy" || op === "configure" || op === "uninstall";

export const memoryEvents = createMiniEventBus<{
  intent: Op; prefill: string; changed: MemoryServiceSnapshot; focus: undefined;
}>();

const slot = { intent: null as Op | null, prefill: null as string | null, focus: false };
function take<K extends keyof typeof slot>(key: K, reset: (typeof slot)[K]) {
  const val = slot[key];
  slot[key] = reset;
  return val;
}
function push<K extends "intent" | "prefill" | "focus">(
  key: K, val: (typeof slot)[K], payload: K extends "focus" ? undefined : (typeof slot)[K],
) {
  slot[key] = val;
  memoryEvents.emit(key, payload as never);
}

export const requestMemoryConnectionFocus = () => push("focus", true, undefined);
export const requestMemoryAssistantPrefill = (draft: string) => push("prefill", draft, draft);
export const requestMemoryService = (op: Op) =>
  isMemoryDialogueOperation(op) ? push("intent", op, op) : requestMemoryConnectionFocus();
export const takeMemoryAssistantPrefill = () => take("prefill", null);
export const takePendingMemoryConnectionFocus = () => take("focus", false);
export const takeMemoryServiceIntent = () => take("intent", null);
export const publishMemoryService = (s: MemoryServiceSnapshot) => memoryEvents.emit("changed", s);
export const fetchMemoryProviders = () => kuloRest.listProviders().then((r) => r.providers).catch(() => undefined);
