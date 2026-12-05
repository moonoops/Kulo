import { useCallback, useEffect, useRef, useState } from "react";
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
      return () => { bucket.delete(fn); if (bucket.size === 0) listeners.delete(event); };
    },
    emit(event, payload) {
      const bucket = listeners.get(event);
      if (bucket) for (const fn of [...bucket]) fn(payload);
    },
    clear() { listeners.clear(); },
  };
}

export function formatRedactedError(cause: unknown, fallback: string): string {
  return redactSensitiveText(cause instanceof Error && cause.message.trim() ? cause.message : fallback);
}

export function generateClientId(prefix = "web"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return `${prefix}-${crypto.randomUUID()}`;
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const hex = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
    return `${prefix}-${hex}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface AbortableResourceOptions<T> {
  enabled?: boolean; initialData?: T | null; keepPreviousOnReload?: boolean;
  fallbackError?: string; onSuccess?: (data: T) => void;
}

export function useAbortableResource<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  options: AbortableResourceOptions<T> = {},
) {
  const { enabled = true, initialData = null, keepPreviousOnReload = true } = options;
  const [data, setData] = useState<T | null>(initialData);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const genRef = useRef(0);
  const ctrlRef = useRef<AbortController | null>(null);
  const latestRef = useRef({ loader, options });
  latestRef.current = { loader, options };

  const reload = useCallback(async (): Promise<T | undefined> => {
    const gen = ++genRef.current;
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    setLoading(true);
    setError(null);
    if (!keepPreviousOnReload) setData(null);
    try {
      const next = await latestRef.current.loader(ctrl.signal);
      if (gen !== genRef.current || ctrl.signal.aborted) return undefined;
      setData(next);
      latestRef.current.options.onSuccess?.(next);
      return next;
    } catch (cause) {
      if (gen === genRef.current && !ctrl.signal.aborted) {
        setError(formatRedactedError(cause, latestRef.current.options.fallbackError ?? t("加载失败，请重试。", "Failed to load. Try again.")));
      }
      return undefined;
    } finally { if (gen === genRef.current) setLoading(false); }
  }, [keepPreviousOnReload]);

  useEffect(() => {
    if (!enabled) { ++genRef.current; ctrlRef.current?.abort(); ctrlRef.current = null; setLoading(false); return; }
    void reload();
    return () => { ++genRef.current; ctrlRef.current?.abort(); ctrlRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, reload, ...deps]);

  return { data, setData, loading, error, setError, reload };
}

export function usePolling(
  callback: () => void | Promise<unknown>,
  intervalMs: number,
  options: { enabled?: boolean; runImmediately?: boolean; pauseWhenHidden?: boolean } = {},
): void {
  const { enabled = true, runImmediately = false, pauseWhenHidden = true } = options;
  const cbRef = useRef(callback);
  cbRef.current = callback;

  useEffect(() => {
    if (!enabled || intervalMs <= 0) return;
    let inFlight = false;
    const visible = () => !pauseWhenHidden || typeof document === "undefined" || document.visibilityState !== "hidden";
    const tick = () => {
      if (inFlight || !visible()) return;
      inFlight = true;
      void Promise.resolve(cbRef.current()).finally(() => { inFlight = false; });
    };
    if (runImmediately) tick();
    const timer = setInterval(tick, intervalMs);
    const onVis = () => { if (visible()) tick(); };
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const latestRef = useRef({ action, options });
  latestRef.current = { action, options };

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const clearError = useCallback(() => setError(null), []);
  const run = useCallback(async (...args: Args): Promise<R | undefined> => {
    if (busyRef.current) return undefined;
    busyRef.current = true; setBusy(true); setError(null);
    try { return await latestRef.current.action(...args); }
    catch (cause) {
      const msg = formatRedactedError(cause, latestRef.current.options.fallbackError ?? t("操作失败，请重试。", "Action failed. Try again."));
      if (mountedRef.current) setError(msg);
      latestRef.current.options.onError?.(msg, cause);
      return undefined;
    } finally { busyRef.current = false; if (mountedRef.current) setBusy(false); }
  }, []);

  return { run, busy, error, clearError, setError };
}

function legacyCopyText(text: string): boolean {
  if (typeof document === "undefined") return false;
  const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.cssText = "position:fixed;opacity:0";
  document.body.appendChild(area);
  area.select();
  try { return document.execCommand("copy"); }
  catch { return false; }
  finally { area.remove(); prev?.focus({ preventScroll: true }); }
}

export function useCopyText(resetMs = 2_000) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reset = useCallback(() => { clearTimeout(timerRef.current); timerRef.current = undefined; setCopiedKey(null); }, []);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const copy = useCallback(async (text: string, key = "default"): Promise<boolean> => {
    let ok = false;
    try { if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); ok = true; } }
    catch { ok = false; }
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

const DEVICE_ID_CACHE_TTL_MS = 30_000;
let cachedDeviceId: { value: string; expiresAt: number } | null = null;
let inFlightDeviceId: Promise<string | null> | null = null;
export function invalidateCurrentDeviceIdCache(): void { cachedDeviceId = null; }

async function fetchCurrentDeviceId(force = false): Promise<string | null> {
  if (!force && cachedDeviceId && cachedDeviceId.expiresAt > Date.now()) return cachedDeviceId.value;
  if (!force && inFlightDeviceId) return inFlightDeviceId;
  const req = apiRequest<DeviceInterconnectionView>("/api/devices", { redirect: "error" })
    .then((view) => {
      const id = view.currentDeviceId || null;
      if (id) cachedDeviceId = { value: id, expiresAt: Date.now() + DEVICE_ID_CACHE_TTL_MS };
      return id;
    })
    .finally(() => { if (inFlightDeviceId === req) inFlightDeviceId = null; });
  inFlightDeviceId = req;
  return req;
}

export function useCurrentDeviceId(options: { enabled?: boolean } = {}) {
  const { enabled = true } = options;
  const [deviceId, setDeviceId] = useState<string | null>(() => (cachedDeviceId && cachedDeviceId.expiresAt > Date.now() ? cachedDeviceId.value : null));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const load = useCallback(async (force: boolean): Promise<string | null> => {
    setLoading(true); setError(null);
    try { const id = await fetchCurrentDeviceId(force); if (mountedRef.current) setDeviceId(id); return id; }
    catch (cause) { if (mountedRef.current) setError(formatRedactedError(cause, t("读取设备信息失败", "Failed to load device info"))); return null; }
    finally { if (mountedRef.current) setLoading(false); }
  }, []);

  useEffect(() => { if (enabled) void load(false); }, [enabled, load]);
  return { deviceId, loading, error, refresh: useCallback(() => load(true), [load]) };
}

export interface WorkspaceSnapshotOptions<T> {
  enabled: boolean; connected: boolean; load: (signal: AbortSignal) => Promise<T>;
  pollMs?: number; poll?: boolean; assistantBusy?: boolean; deps?: readonly unknown[];
  fallbackError?: string; onInactive?: (current: T | null) => T | null;
}

export function useWorkspaceSnapshot<T>(options: WorkspaceSnapshotOptions<T>) {
  const { enabled, connected, pollMs = 0, poll = pollMs > 0, assistantBusy = false, deps = [] } = options;
  const [snapshot, setSnapshotState] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const genRef = useRef(0);
  const reqRef = useRef<AbortController | null>(null);
  const jsonRef = useRef<string | null>(null);
  const wasBusyRef = useRef(assistantBusy);
  const latestRef = useRef(options);
  latestRef.current = options;

  const setSnapshot = useCallback((next: T | null) => {
    jsonRef.current = next !== null ? JSON.stringify(next) : null;
    setSnapshotState(next);
  }, []);

  const fetchSnapshot = useCallback(async (background: boolean) => {
    if (!latestRef.current.enabled || !latestRef.current.connected) return;
    const gen = ++genRef.current;
    reqRef.current?.abort();
    const ctrl = new AbortController();
    reqRef.current = ctrl;
    if (!background || jsonRef.current === null) setLoading(true);
    try {
      const next = await latestRef.current.load(ctrl.signal);
      if (gen !== genRef.current || ctrl.signal.aborted) return;
      const serialized = JSON.stringify(next);
      if (serialized !== jsonRef.current) { jsonRef.current = serialized; setSnapshotState(next); }
      setError((cur) => (cur === null ? cur : null));
    } catch (cause) {
      if (gen === genRef.current && !ctrl.signal.aborted) {
        setError(formatRedactedError(cause, latestRef.current.fallbackError ?? t("加载失败，请重试。", "Failed to load. Try again.")));
      }
    } finally { if (gen === genRef.current) setLoading((cur) => (cur ? false : cur)); }
  }, []);

  useEffect(() => {
    if (!enabled || !connected) {
      ++genRef.current; reqRef.current?.abort(); reqRef.current = null; setLoading(false);
      if (latestRef.current.onInactive) {
        setSnapshotState((cur) => {
          const next = latestRef.current.onInactive!(cur);
          if (next !== cur) jsonRef.current = next !== null ? JSON.stringify(next) : null;
          return next;
        });
      }
      return;
    }
    const isVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
    if (isVisible()) void fetchSnapshot(jsonRef.current !== null);
    const timer = poll && pollMs > 0 ? setInterval(() => { if (isVisible()) void fetchSnapshot(true); }, pollMs) : undefined;
    const onVis = () => { if (isVisible()) void fetchSnapshot(true); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => {
      ++genRef.current; reqRef.current?.abort(); reqRef.current = null;
      if (timer !== undefined) clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, connected, poll, pollMs, fetchSnapshot, ...deps]);

  useEffect(() => {
    const finished = wasBusyRef.current && !assistantBusy;
    wasBusyRef.current = assistantBusy;
    if (finished && enabled && connected && (typeof document === "undefined" || document.visibilityState !== "hidden")) void fetchSnapshot(true);
  }, [assistantBusy, enabled, connected, fetchSnapshot]);

  return { snapshot, setSnapshot, loading, error, setError, refresh: useCallback(() => fetchSnapshot(false), [fetchSnapshot]) };
}

export interface SettingsBlockDraftOptions<T> {
  block: SettingsBlockName; serverRevision: number; serverValue: T;
  onSettingsUpdated: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
  equals?: (a: T, b: T) => boolean;
  save?: (expectedRevision: number, value: T) => Promise<{ settings: KuloSettingsView; summary?: string }>;
  reload?: () => Promise<KuloSettingsView>; conflictMessage?: string; fallbackError?: string;
}

const jsonEqual = <T,>(a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);

export function useSettingsBlockDraft<T>(options: SettingsBlockDraftOptions<T>) {
  const { block, serverRevision, serverValue, onSettingsUpdated, onDirtyChange, equals = jsonEqual } = options;
  const [baseRevision, setBaseRevision] = useState(serverRevision);
  const [baseValue, setBaseValue] = useState<T>(serverValue);
  const [draft, setDraft] = useState<T>(serverValue);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = !equals(draft, baseValue);
  const busy = saving || reloading;
  useSettingsPending(busy);

  const latestRef = useRef({ draft, baseRevision, serverRevision, serverValue, options });
  latestRef.current = { draft, baseRevision, serverRevision, serverValue, options };
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const syncBase = useCallback((rev: number, val: T) => {
    setBaseRevision(rev);
    setBaseValue(val);
    setDraft(val);
    setConflict(false);
  }, []);

  useEffect(() => {
    if (!dirty && serverRevision !== baseRevision) syncBase(serverRevision, serverValue);
  }, [dirty, serverRevision, serverValue, baseRevision, syncBase]);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const saveDraft = useCallback(async (overrideValue?: T): Promise<KuloSettingsView | undefined> => {
    if (savingRef.current) return undefined;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    setConflict(false);
    const { draft: curDraft, baseRevision: rev, options: opts } = latestRef.current;
    const value = overrideValue !== undefined ? overrideValue : curDraft;
    try {
      const result = opts.save ? await opts.save(rev, value) : await kuloRest.saveSettingsBlock(block, rev, value);
      if (!mountedRef.current) return result.settings;
      const nextBlock = result.settings.blocks[block];
      syncBase(nextBlock?.revision ?? rev + 1, (nextBlock?.value as T | undefined) ?? value);
      onSettingsUpdated(result.settings);
      return result.settings;
    } catch (cause) {
      if (mountedRef.current) {
        if (cause instanceof KuloApiError && cause.status === 409) {
          setConflict(true);
          setError(opts.conflictMessage ?? t("配置已被其他会话修改，本地输入已保留。", "Settings changed in another session. Your input has been kept."));
        } else {
          setError(formatRedactedError(cause, opts.fallbackError ?? t("保存失败", "Failed to save")));
        }
      }
      return undefined;
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [block, onSettingsUpdated, syncBase]);

  const discard = useCallback(() => {
    syncBase(latestRef.current.serverRevision, latestRef.current.serverValue);
    setError(null);
  }, [syncBase]);

  const reloadLatest = useCallback(async (): Promise<KuloSettingsView | undefined> => {
    setReloading(true);
    setError(null);
    try {
      const latest = latestRef.current.options.reload ? await latestRef.current.options.reload() : await kuloRest.getSettings();
      if (!mountedRef.current) return latest;
      const nextBlock = latest.blocks[block];
      if (nextBlock) syncBase(nextBlock.revision, nextBlock.value as T);
      else setConflict(false);
      onSettingsUpdated(latest);
      return latest;
    } catch (cause) {
      if (mountedRef.current) setError(formatRedactedError(cause, t("重新加载配置失败", "Failed to reload settings")));
      return undefined;
    } finally {
      if (mountedRef.current) setReloading(false);
    }
  }, [block, onSettingsUpdated, syncBase]);

  return { draft, setDraft, baseRevision, baseValue, dirty, saving, reloading, busy, conflict, error, setError, saveDraft, discard, reloadLatest };
}
