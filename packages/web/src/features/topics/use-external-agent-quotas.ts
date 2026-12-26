import { useCallback, useEffect, useRef, useState } from "react";
import type { ExternalClientQuotasView } from "@kulo/protocol";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { usePolling } from "../../lib/async-hooks";

export interface QuotaState {
  view?: ExternalClientQuotasView;
  clockOffsetMs: number;
  busy: boolean;
  error?: "permission" | "request";
}

const denied = (error: unknown) => error instanceof KuloApiError && (error.status === 401 || error.status === 403);

// A short reopen can use the same snapshot until its first expiry or reset.
function reuseFor(view: ExternalClientQuotasView) {
  if (!view.items.length) return 0;
  let ms = view.minRefreshCooldownMs;
  for (const item of view.items) {
    if (!item.canRefresh) continue;
    if (item.stale || item.refreshError || item.status === "unavailable") return 0;
    if (item.fetchedAt) ms = Math.min(ms, item.fetchedAt + view.softTtlMs - view.serverTime);
    for (const w of item.windows) if (w.resetsAt) ms = Math.min(ms, w.resetsAt - view.serverTime);
  }
  return Math.max(0, ms);
}

// The owner is keyed to the Hub and client bindings. Nothing persists across accounts.
export function useExternalAgentQuotas(open: boolean) {
  const [state, setState] = useState<QuotaState>({ clockOffsetMs: 0, busy: false });
  const request = useRef<AbortController | null>(null);
  const reuseUntil = useRef(0);
  const load = useCallback(async (manualView?: ExternalClientQuotasView) => {
    if (request.current || (!manualView && Date.now() < reuseUntil.current)) return;
    const ctrl = new AbortController();
    const { signal } = ctrl;
    request.current = ctrl;
    reuseUntil.current = 0;
    setState(prev => ({ ...prev, busy: true, error: undefined }));
    try {
      const view = manualView ?? await kuloRest.getExternalClientQuotas({ signal });
      if (signal.aborted) return;
      let current = view;
      const publish = () => setState({ view: current, clockOffsetMs: Date.now() - current.serverTime, busy: true });
      if (!manualView) publish();
      const targets = view.items.filter(i => i.canRefresh && (manualView || i.stale));
      let failed = false;
      // Each response is a full snapshot. Take only the requested row so a slow
      // device cannot delay or roll back a faster device's freshly returned quota.
      await Promise.all(targets.map(async ({ clientId }) => {
        try {
          const next = await kuloRest.refreshExternalClientQuotas({ clientId, force: !!manualView }, { signal });
          if (signal.aborted) return;
          const row = next.items.find(i => i.clientId === clientId);
          current = { ...next, items: row ? current.items.map(i => i.clientId === clientId ? row : i)
            : current.items.filter(i => i.clientId !== clientId) };
          publish();
        } catch (error) {
          if (denied(error)) throw error;
          failed = true;
        }
      }));
      if (signal.aborted) return;
      if (!failed) reuseUntil.current = Date.now() + reuseFor(current);
      setState(prev => ({ ...prev, busy: false, error: failed ? "request" : undefined }));
    } catch (error) {
      if (signal.aborted) return;
      if (denied(error)) {
        ctrl.abort();
        setState({ clockOffsetMs: 0, busy: false, error: "permission" });
      } else setState(prev => ({ ...prev, busy: false, error: "request" }));
    } finally {
      if (request.current === ctrl) request.current = null;
    }
  }, []);

  // Let an in-flight read finish on close, but stop polling immediately.
  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, []);
  usePolling(() => load(), 60_000, { enabled: open, runImmediately: true });
  useEffect(() => {
    if (!open) return;
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [open, load]);
  return { ...state, refresh: () => load(state.view?.items.some(i => i.canRefresh) ? state.view : undefined) };
}
