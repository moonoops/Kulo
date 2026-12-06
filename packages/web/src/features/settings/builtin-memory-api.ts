import type { BuiltinMemoryClearRequest as ClearReq, BuiltinMemoryEnabledRequest as EnabledReq, BuiltinMemoryStateView as State } from "@kulo/protocol";
import { rest } from "../../kulo-api";
import { createMiniEventBus } from "../../lib/async-hooks";

export const BUILTIN_MEMORY_CHANGED_EVENT = "kulo:builtin-memory-changed";
const bus = createMiniEventBus<{ changed: State }>();
export const publishBuiltinMemoryState = (s: State) => bus.emit("changed", s);
export function subscribeBuiltinMemoryState(fn: (s: State) => void): () => void {
  const off = bus.on("changed", fn);
  if (typeof window === "undefined") return off;
  const onWin = ({ detail }: CustomEvent<State>) => { if (detail && typeof detail.revision === "number") fn(detail); };
  window.addEventListener(BUILTIN_MEMORY_CHANGED_EVENT, onWin as EventListener);
  return () => {
    off();
    window.removeEventListener(BUILTIN_MEMORY_CHANGED_EVENT, onWin as EventListener);
  };
}
const BASE = "/api/builtin-memory";
export const builtinMemoryApi = {
  getState: (signal?: AbortSignal) => rest.get<State>(BASE, signal ? { signal } : undefined),
  setEnabled: (b: EnabledReq) => rest.post<State>(`${BASE}/enabled`, b),
  clear: (b: ClearReq) => rest.post<State>(`${BASE}/clear`, b),
};
