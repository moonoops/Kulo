import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { redactSensitiveText, type DeviceInterconnectionView, type KuloSettingsView, type SettingsBlockName } from "@kulo/protocol";
import { apiRequest, KuloApiError, kuloRest } from "../kulo-api";
import { translate as t } from "../kulo-i18n";
import { useSettingsPending } from "../features/settings/settings-save-activity";

export interface MiniEventBus<Events extends Record<string, unknown>> {
  on<K extends keyof Events>(event: K, listener: (payload: Events[K]) => void): () => void;
  emit<K extends keyof Events>(event: K, payload: Events[K]): void;
  clear(): void;
}

export function createMiniEventBus<Events extends Record<string, unknown>>(): MiniEventBus<Events> {
  const listeners = new Map<keyof Events, Set<(payload: unknown) => void>>();
  return {
    on(event, listener) {
      const bucket = listeners.get(event) ?? new Set();
      listeners.set(event, bucket);
      const fn = listener as (payload: unknown) => void;
      bucket.add(fn);
      return () => {
        bucket.delete(fn);
        if (bucket.size === 0) listeners.delete(event);
      };
    },
    emit(event, payload) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
    },
    clear: () => listeners.clear(),
  };
}

export const formatRedactedError = (cause: unknown, fallback: string) =>
  redactSensitiveText(cause instanceof Error && cause.message.trim() ? cause.message : fallback);

export function generateClientId(prefix = "web"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return `${prefix}-${crypto.randomUUID()}`;
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    return `${prefix}-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const isDocVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
const LOAD_ERR = () => t("加载失败，请重试。", "Failed to load. Try again.");
const is409Error = (cause: unknown) => cause instanceof KuloApiError && cause.status === 409;
const jsonEqual = <T,>(a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);

function useAbortSlot() {
  const slot = useRef({ gen: 0, ctrl: null as AbortController | null }).current;
  const abort = useCallback(() => {
    ++slot.gen;
    slot.ctrl?.abort();
    slot.ctrl = null;
  }, [slot]);
  const start = useCallback(() => {
    const gen = ++slot.gen;
    slot.ctrl?.abort();
    return { gen, ctrl: (slot.ctrl = new AbortController()) };
  }, [slot]);
  return { slot, abort, start };
}

export function useMountedRef(): RefObject<boolean> {
  const ref = useRef(true);
  useLayoutEffect(() => {
    ref.current = true;
    return () => { ref.current = false; };
  }, []);
  return ref;
}

export function useDirtyEffect(dirty: boolean, onDirtyChange?: (dirty: boolean) => void): void {
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
}

export function useMonotonicSnapshot<T>(incoming: T, accept: (prev: T, next: T) => T) {
  const [snapshot, setSnapshot] = useState<T>(incoming);
  const apply = useCallback((next: T) => setSnapshot((prev) => accept(prev, next)), [accept]);
  useEffect(() => { if (incoming !== null && incoming !== undefined) apply(incoming); }, [incoming, apply]);
  return [snapshot, apply, setSnapshot] as const;
}

export function useRemoteSnapshot<T>(
  incoming: T | undefined, connected: boolean, load: () => Promise<T>,
  acceptFn: (prev: T | undefined, next: T) => T, fallbackError: string,
) {
  const [st, setSt] = useState<{ snapshot?: T; loading: boolean; error?: string }>({ snapshot: incoming, loading: !incoming });
  const mounted = useMountedRef(), seqRef = useRef(0), latest = useRef({ load, acceptFn, fallbackError });
  latest.current = { load, acceptFn, fallbackError };

  const accept = useCallback((next: T) => setSt((c) => ({ ...c, snapshot: latest.current.acceptFn(c.snapshot, next) })), []);
  const setError = useCallback((error?: string) => setSt((c) => ({ ...c, error })), []);
  useEffect(() => {
    if (incoming === undefined) return;
    ++seqRef.current;
    setSt((c) => ({ snapshot: latest.current.acceptFn(c.snapshot, incoming), loading: false, error: undefined }));
  }, [incoming]);

  const refresh = useCallback(async (clearError = true) => {
    const seq = ++seqRef.current;
    setSt((c) => ({ ...c, loading: true, ...(clearError ? { error: undefined } : {}) }));
    try {
      const next = await latest.current.load();
      if (mounted.current && seq === seqRef.current) setSt((c) => ({ snapshot: latest.current.acceptFn(c.snapshot, next), loading: false, error: undefined }));
    } catch (cause) {
      if (mounted.current && seq === seqRef.current) setSt((c) => ({ ...c, loading: false, error: formatRedactedError(cause, latest.current.fallbackError) }));
    }
  }, [mounted]);

  useEffect(() => { if (incoming === undefined && connected) void refresh(); }, [incoming, connected, refresh]);
  return { snapshot: st.snapshot, accept, loading: st.loading, error: st.error, setError, refresh };
}

export function useKeyedAction(fallbackError?: string) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const lockRef = useRef(false), mounted = useMountedRef(), fbRef = useRef(fallbackError);
  fbRef.current = fallbackError;

  const run = useCallback(async <R,>(
    op: string, work: () => Promise<R>,
    opts?: { onError?: (msg: string, cause: unknown) => void; keepError?: boolean; onFinally?: () => void },
  ): Promise<R | undefined> => {
    if (lockRef.current) return undefined;
    lockRef.current = true;
    setBusy(op);
    if (!opts?.keepError) setError(undefined);
    try { return await work(); }
    catch (cause) {
      if (mounted.current) {
        const msg = formatRedactedError(cause, fbRef.current ?? t("操作失败，请重试。", "Action failed. Please retry."));
        if (opts?.onError) opts.onError(msg, cause);
        else setError(msg);
      }
      return undefined;
    } finally {
      lockRef.current = false;
      if (mounted.current) setBusy(undefined);
      opts?.onFinally?.();
    }
  }, [mounted]);

  return { busy, setBusy, error, setError, lockRef, mounted, run };
}

export interface AbortableResourceOptions<T> {
  enabled?: boolean; initialData?: T | null; keepPreviousOnReload?: boolean;
  fallbackError?: string; onSuccess?: (data: T) => void;
}

export function useAbortableResource<T>(
  loader: (signal: AbortSignal) => Promise<T>, deps: readonly unknown[], options: AbortableResourceOptions<T> = {},
) {
  const { enabled = true, initialData = null, keepPreviousOnReload = true } = options;
  const [st, setSt] = useState<{ data: T | null; loading: boolean; error: string | null }>({ data: initialData, loading: false, error: null });
  const { slot, abort, start } = useAbortSlot(), latest = useRef({ loader, options });
  latest.current = { loader, options };

  const setData = useCallback((next: T | null | ((prev: T | null) => T | null)) =>
    setSt((c) => ({ ...c, data: typeof next === "function" ? (next as (p: T | null) => T | null)(c.data) : next })), []);
  const setError = useCallback((error: string | null) => setSt((c) => ({ ...c, error })), []);
  const reload = useCallback(async (): Promise<T | undefined> => {
    const { gen, ctrl } = start();
    setSt((c) => ({ data: keepPreviousOnReload ? c.data : null, loading: true, error: null }));
    try {
      const next = await latest.current.loader(ctrl.signal);
      if (gen !== slot.gen || ctrl.signal.aborted) return undefined;
      setSt({ data: next, loading: false, error: null });
      latest.current.options.onSuccess?.(next);
      return next;
    } catch (cause) {
      if (gen === slot.gen && !ctrl.signal.aborted) {
        setSt((c) => ({ ...c, loading: false, error: formatRedactedError(cause, latest.current.options.fallbackError ?? LOAD_ERR()) }));
      }
      return undefined;
    } finally { if (gen === slot.gen) setSt((c) => (c.loading ? { ...c, loading: false } : c)); }
  }, [slot, keepPreviousOnReload, start]);

  useEffect(() => {
    if (!enabled) {
      abort();
      setSt((c) => (c.loading ? { ...c, loading: false } : c));
      return;
    }
    void reload();
    return abort;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, abort, reload, ...deps]);

  return { data: st.data, setData, loading: st.loading, error: st.error, setError, reload };
}

export function usePolling(
  callback: () => void | Promise<unknown>, intervalMs: number,
  options: { enabled?: boolean; runImmediately?: boolean; pauseWhenHidden?: boolean } = {},
): void {
  const { enabled = true, runImmediately = false, pauseWhenHidden = true } = options;
  const cbRef = useRef(callback);
  cbRef.current = callback;

  useEffect(() => {
    if (!enabled || intervalMs <= 0) return;
    let inFlight = false;
    const canRun = () => !pauseWhenHidden || isDocVisible();
    const tick = () => {
      if (inFlight || !canRun()) return;
      inFlight = true;
      void Promise.resolve(cbRef.current()).finally(() => { inFlight = false; });
    };
    if (runImmediately) tick();
    const timer = setInterval(tick, intervalMs);
    const onVis = () => { if (canRun()) tick(); };
    if (pauseWhenHidden && typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(timer);
      if (pauseWhenHidden && typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [enabled, intervalMs, runImmediately, pauseWhenHidden]);
}

export function useAsyncAction<Args extends unknown[], R = void>(
  action: (...args: Args) => Promise<R>,
  options: { fallbackError?: string; onError?: (message: string, cause: unknown) => void } = {},
) {
  const keyed = useKeyedAction(options.fallbackError), latest = useRef({ action, options });
  latest.current = { action, options };
  const setError = useCallback((next: string | null) => keyed.setError(next ?? undefined), [keyed.setError]);
  const clearError = useCallback(() => keyed.setError(undefined), [keyed.setError]);
  const run = useCallback((...args: Args): Promise<R | undefined> => keyed.run("run", () => latest.current.action(...args), {
    onError: (msg, cause) => {
      keyed.setError(msg);
      latest.current.options.onError?.(msg, cause);
    },
  }), [keyed.run, keyed.setError]);
  return { run, busy: Boolean(keyed.busy), error: keyed.error ?? null, clearError, setError };
}

function legacyCopyText(text: string): boolean {
  if (typeof document === "undefined") return false;
  const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = Object.assign(document.createElement("textarea"), { value: text });
  area.setAttribute("readonly", "");
  area.style.cssText = "position:fixed;opacity:0";
  document.body.appendChild(area);
  area.select();
  try { return document.execCommand("copy"); }
  catch { return false; }
  finally {
    area.remove();
    prev?.focus({ preventScroll: true });
  }
}

export function useCopyText(resetMs = 2_000) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reset = useCallback(() => {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
    setCopiedKey(null);
  }, []);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const copy = useCallback(async (text: string, key = "default"): Promise<boolean> => {
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch { ok = false; }
    if (!ok) ok = legacyCopyText(text);
    if (ok) {
      setCopiedKey(key);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopiedKey(null), resetMs);
    }
    return ok;
  }, [resetMs]);

  return { copied: copiedKey !== null, copiedKey, copy, reset };
}

let cachedDeviceId: { value: string; expiresAt: number } | null = null;
let inFlightDeviceId: Promise<string | null> | null = null;
export function invalidateCurrentDeviceIdCache(): void { cachedDeviceId = null; }

async function fetchCurrentDeviceId(force = false): Promise<string | null> {
  if (!force && cachedDeviceId && cachedDeviceId.expiresAt > Date.now()) return cachedDeviceId.value;
  if (!force && inFlightDeviceId) return inFlightDeviceId;
  const req = apiRequest<DeviceInterconnectionView>("/api/devices", { redirect: "error" }).then((view) => {
    const id = view.currentDeviceId || null;
    if (id) cachedDeviceId = { value: id, expiresAt: Date.now() + 30_000 };
    return id;
  }).finally(() => { if (inFlightDeviceId === req) inFlightDeviceId = null; });
  return (inFlightDeviceId = req);
}

export function useCurrentDeviceId(options: { enabled?: boolean } = {}) {
  const { enabled = true } = options;
  const [deviceId, setDeviceId] = useState<string | null>(() => (cachedDeviceId && cachedDeviceId.expiresAt > Date.now() ? cachedDeviceId.value : null));
  const act = useAsyncAction(async (force: boolean) => {
    const id = await fetchCurrentDeviceId(force);
    setDeviceId(id);
    return id;
  }, { fallbackError: t("读取设备信息失败", "Failed to load device info") });
  useEffect(() => { if (enabled) void act.run(false); }, [enabled, act.run]);
  return { deviceId, loading: act.busy, error: act.error, refresh: useCallback(async () => (await act.run(true)) ?? null, [act.run]) };
}

export interface WorkspaceSnapshotOptions<T> {
  enabled: boolean; connected: boolean; load: (signal: AbortSignal) => Promise<T>;
  pollMs?: number; poll?: boolean; assistantBusy?: boolean; deps?: readonly unknown[];
  fallbackError?: string; onInactive?: (current: T | null) => T | null;
}

export function useWorkspaceSnapshot<T>(options: WorkspaceSnapshotOptions<T>) {
  const { enabled, connected, pollMs = 0, poll = pollMs > 0, assistantBusy = false, deps = [] } = options;
  const [st, setSt] = useState<{ snapshot: T | null; loading: boolean; error: string | null }>({ snapshot: null, loading: false, error: null });
  const { slot, abort, start } = useAbortSlot();
  const refs = useRef({ json: null as string | null, wasBusy: assistantBusy, options });
  refs.current.options = options;

  const setSnapshot = useCallback((next: T | null) => {
    refs.current.json = next !== null ? JSON.stringify(next) : null;
    setSt((c) => ({ ...c, snapshot: next }));
  }, []);
  const setError = useCallback((error: string | null) => setSt((c) => ({ ...c, error })), []);

  const fetchSnapshot = useCallback(async (background: boolean) => {
    const opts = refs.current.options;
    if (!opts.enabled || !opts.connected) return;
    const { gen, ctrl } = start();
    if (!background || refs.current.json === null) setSt((c) => ({ ...c, loading: true }));
    try {
      const next = await opts.load(ctrl.signal);
      if (gen !== slot.gen || ctrl.signal.aborted) return;
      const serialized = JSON.stringify(next);
      const changed = serialized !== refs.current.json;
      if (changed) refs.current.json = serialized;
      setSt((c) => ({ snapshot: changed ? next : c.snapshot, loading: false, error: null }));
    } catch (cause) {
      if (gen === slot.gen && !ctrl.signal.aborted) {
        setSt((c) => ({ ...c, loading: false, error: formatRedactedError(cause, opts.fallbackError ?? LOAD_ERR()) }));
      }
    } finally { if (gen === slot.gen) setSt((c) => (c.loading ? { ...c, loading: false } : c)); }
  }, [slot, start]);

  useEffect(() => {
    if (!enabled || !connected) {
      abort();
      setSt((c) => {
        const next = refs.current.options.onInactive ? refs.current.options.onInactive(c.snapshot) : c.snapshot;
        if (next !== c.snapshot) refs.current.json = next !== null ? JSON.stringify(next) : null;
        return c.loading || next !== c.snapshot ? { ...c, snapshot: next, loading: false } : c;
      });
      return;
    }
    if (isDocVisible()) void fetchSnapshot(refs.current.json !== null);
    const onVis = () => { if (isDocVisible()) void fetchSnapshot(true); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => {
      abort();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, connected, abort, fetchSnapshot, ...deps]);

  usePolling(() => fetchSnapshot(true), pollMs, { enabled: enabled && connected && poll && pollMs > 0 });
  useEffect(() => {
    const finished = refs.current.wasBusy && !assistantBusy;
    refs.current.wasBusy = assistantBusy;
    if (finished && enabled && connected && isDocVisible()) void fetchSnapshot(true);
  }, [assistantBusy, enabled, connected, fetchSnapshot]);

  return { snapshot: st.snapshot, setSnapshot, loading: st.loading, error: st.error, setError, refresh: useCallback(() => fetchSnapshot(false), [fetchSnapshot]) };
}

export interface SettingsBlockDraftOptions<T, S = KuloSettingsView> {
  block?: SettingsBlockName; serverRevision: number; serverValue: T;
  onSettingsUpdated?: (next: S) => void; onDirtyChange?: (dirty: boolean) => void;
  equals?: (a: T, b: T) => boolean;
  save?: (expectedRevision: number, value: T) => Promise<{ settings: S; summary?: string }>;
  reload?: () => Promise<S>;
  extract?: (saved: S) => { revision: number; value: T } | undefined;
  markConflictOnExternalChange?: boolean; conflictMessage?: string; fallbackError?: string;
  isConflict?: (cause: unknown) => boolean;
}

export function useSettingsBlockDraft<T, S = KuloSettingsView>(options: SettingsBlockDraftOptions<T, S>) {
  const { block, serverRevision, serverValue, onSettingsUpdated, onDirtyChange, equals = jsonEqual, markConflictOnExternalChange = false } = options;
  const [st, setSt] = useState(() => ({ rev: serverRevision, base: serverValue, draft: serverValue, conflict: false }));
  const act = useKeyedAction(options.fallbackError);
  const dirty = !equals(st.draft, st.base);
  useSettingsPending(Boolean(act.busy));
  useDirtyEffect(dirty, onDirtyChange);
  const latest = useRef({ st, serverRevision, serverValue, options });
  latest.current = { st, serverRevision, serverValue, options };

  const extractBlock = useCallback((saved: S): { revision: number; value: T } | undefined => {
    if (latest.current.options.extract) return latest.current.options.extract(saved);
    const found = block ? (saved as KuloSettingsView).blocks?.[block] : undefined;
    return found ? { revision: found.revision, value: found.value as T } : undefined;
  }, [block]);

  const setDraft = useCallback((next: T | ((prev: T) => T)) =>
    setSt((c) => ({ ...c, draft: typeof next === "function" ? (next as (p: T) => T)(c.draft) : next })), []);
  const setConflict = useCallback((conflict: boolean) => setSt((c) => (c.conflict === conflict ? c : { ...c, conflict })), []);
  const syncBase = useCallback((rev: number, base: T, draft: T = base) => setSt({ rev, base, draft, conflict: false }), []);
  const setError = useCallback((next: string | null) => act.setError(next ?? undefined), [act.setError]);

  useEffect(() => {
    if (serverRevision <= st.rev) return;
    if (equals(serverValue, st.base)) return setSt((c) => ({ ...c, rev: serverRevision }));
    if (!dirty) syncBase(serverRevision, serverValue);
    else if (markConflictOnExternalChange) setConflict(true);
  }, [dirty, serverRevision, serverValue, st.rev, st.base, equals, markConflictOnExternalChange, syncBase, setConflict]);

  const saveDraft = useCallback(async (overrideValue?: T, expectedRev?: number): Promise<S | undefined> => {
    const { st: cur, options: opts } = latest.current;
    if (act.lockRef.current) return undefined;
    const targetRev = expectedRev ?? cur.rev;
    const value = overrideValue !== undefined ? overrideValue : cur.draft;
    act.lockRef.current = true;
    act.setBusy("save");
    act.setError(undefined);
    setConflict(false);
    try {
      const res = await (opts.save ? opts.save(targetRev, value)
        : kuloRest.saveSettingsBlock(block!, targetRev, value) as unknown as Promise<{ settings: S }>);
      if (!act.mounted.current) return res.settings;
      const nb = extractBlock(res.settings);
      syncBase(nb ? nb.revision : targetRev + 1, nb ? nb.value : value);
      onSettingsUpdated?.(res.settings);
      return res.settings;
    } catch (cause) {
      if (act.mounted.current) {
        if ((opts.isConflict ?? is409Error)(cause)) {
          setConflict(true);
          act.setError(opts.conflictMessage ?? t("配置已被其他会话修改，本地输入已保留。", "Settings changed in another session. Your input has been kept."));
        } else act.setError(formatRedactedError(cause, opts.fallbackError ?? t("保存失败", "Failed to save")));
      }
      return undefined;
    } finally {
      act.lockRef.current = false;
      if (act.mounted.current) act.setBusy(undefined);
    }
  }, [act.lockRef, act.mounted, act.setBusy, act.setError, block, extractBlock, onSettingsUpdated, setConflict, syncBase]);

  const discard = useCallback(() => {
    syncBase(latest.current.serverRevision, latest.current.serverValue);
    act.setError(undefined);
  }, [act.setError, syncBase]);

  const reloadLatest = useCallback(async (): Promise<S | undefined> => {
    if (act.lockRef.current) return undefined;
    act.lockRef.current = true;
    act.setBusy("reload");
    act.setError(undefined);
    try {
      const res = await (latest.current.options.reload ? latest.current.options.reload() : kuloRest.getSettings() as unknown as Promise<S>);
      if (!act.mounted.current) return res;
      const nb = extractBlock(res);
      if (nb) syncBase(nb.revision, nb.value);
      else setConflict(false);
      onSettingsUpdated?.(res);
      return res;
    } catch (cause) {
      if (act.mounted.current) act.setError(formatRedactedError(cause, t("重新加载配置失败", "Failed to reload settings")));
      return undefined;
    } finally {
      act.lockRef.current = false;
      if (act.mounted.current) act.setBusy(undefined);
    }
  }, [act.lockRef, act.mounted, act.setBusy, act.setError, extractBlock, onSettingsUpdated, setConflict, syncBase]);

  return {
    draft: st.draft, setDraft, baseRevision: st.rev, baseValue: st.base, dirty,
    saving: act.busy === "save", reloading: act.busy === "reload", busy: Boolean(act.busy),
    conflict: st.conflict, setConflict, error: act.error ?? null, setError, syncBase, saveDraft, discard, reloadLatest,
  };
}
