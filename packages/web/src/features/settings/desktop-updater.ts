import { useCallback, useEffect, useRef, useState } from "react";
import type { KuloDesktopUpdateStatus } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

export interface DesktopUpdaterBridge {
  getStatus(): Promise<KuloDesktopUpdateStatus>;
  check(): Promise<KuloDesktopUpdateStatus>;
  download(): Promise<KuloDesktopUpdateStatus>;
  applyAndRestart(): Promise<void>;
  onChange?(listener: (status: KuloDesktopUpdateStatus) => void): () => void;
}

export interface DesktopUpdaterState {
  supported: boolean;
  status: KuloDesktopUpdateStatus | null;
  busy: boolean;
  actionError: string | null;
  check(): Promise<void>;
  download(): Promise<void>;
  applyAndRestart(): Promise<void>;
}

const VALID_STATES = new Set<string>([
  "idle", "checking", "available", "downloading", "verifying",
  "ready", "applying", "up-to-date", "unconfigured", "error",
]);

export const desktopUpdaterBridge = (): DesktopUpdaterBridge | undefined =>
  typeof window === "undefined" ? undefined : window.kuloDesktop?.updater;

export function normalizeDesktopUpdateStatus(raw: unknown): KuloDesktopUpdateStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.state !== "string" || !VALID_STATES.has(r.state)) return null;
  if (typeof r.currentVersion !== "string" || !r.currentVersion) return null;
  if (typeof r.canAutoApply !== "boolean") return null;
  return {
    state: r.state as KuloDesktopUpdateStatus["state"],
    currentVersion: r.currentVersion,
    canAutoApply: r.canAutoApply,
    ...(typeof r.availableVersion === "string" ? { availableVersion: r.availableVersion } : {}),
    ...(typeof r.downloadedBytes === "number" ? { downloadedBytes: r.downloadedBytes } : {}),
    ...(typeof r.totalBytes === "number" ? { totalBytes: r.totalBytes } : {}),
    ...(typeof r.releaseNotes === "string" ? { releaseNotes: r.releaseNotes } : {}),
    ...(typeof r.publishedAt === "string" ? { publishedAt: r.publishedAt } : {}),
    ...(typeof r.checkedAt === "number" ? { checkedAt: r.checkedAt } : {}),
    ...(typeof r.installKind === "string" ? { installKind: r.installKind as KuloDesktopUpdateStatus["installKind"] } : {}),
    ...(typeof r.error === "string" ? { error: r.error } : {}),
  };
}

export function formatDesktopUpdateSummary(status: KuloDesktopUpdateStatus): string {
  const cur = `v${status.currentVersion}`;
  const next = status.availableVersion ? `v${status.availableVersion}` : "";
  switch (status.state) {
    case "checking":
      return t(`${cur} · 正在检查`, `${cur} · Checking`);
    case "up-to-date":
      return t(`${cur} · 已是最新`, `${cur} · Up to date`);
    case "available":
      return next ? t(`${cur} · 可更新至 ${next}`, `${cur} · ${next} available`) : cur;
    case "downloading": {
      const pct = status.totalBytes && status.totalBytes > 0 && status.downloadedBytes !== undefined
        ? Math.min(100, Math.round((status.downloadedBytes / status.totalBytes) * 100))
        : undefined;
      return pct !== undefined
        ? t(`正在下载 ${next} (${pct}%)`, `Downloading ${next} (${pct}%)`)
        : t(`正在下载 ${next}`, `Downloading ${next}`);
    }
    case "verifying":
      return t(`正在校验 ${next}`, `Verifying ${next}`);
    case "ready":
      return t(`${next} 已就绪`, `${next} ready`);
    case "applying":
      return t(`正在更新至 ${next}`, `Updating to ${next}`);
    case "error":
      return cur;
    default:
      return cur;
  }
}

export function useDesktopUpdater(bridgeOverride?: DesktopUpdaterBridge): DesktopUpdaterState {
  const bridge = bridgeOverride ?? desktopUpdaterBridge();
  const [status, setStatus] = useState<KuloDesktopUpdateStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!bridge) {
      setStatus(null);
      setActionError(null);
      return () => { mountedRef.current = false; };
    }
    let active = true;
    void bridge.getStatus().then((raw) => {
      if (!active || !mountedRef.current) return;
      const parsed = normalizeDesktopUpdateStatus(raw);
      if (parsed) setStatus(parsed);
    }).catch((err: unknown) => {
      if (!active || !mountedRef.current) return;
      setActionError(err instanceof Error && err.message ? err.message : t("无法读取更新状态。", "Cannot read update status."));
    });
    const off = bridge.onChange?.((raw) => {
      if (!mountedRef.current) return;
      const parsed = normalizeDesktopUpdateStatus(raw);
      if (parsed) {
        setStatus(parsed);
        if (parsed.state !== "error") setActionError(null);
      }
    });
    return () => {
      active = false;
      mountedRef.current = false;
      off?.();
    };
  }, [bridge]);

  const runAction = useCallback(async (fn: () => Promise<KuloDesktopUpdateStatus | void>, fallback: string) => {
    if (!bridge) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await fn();
      if (!mountedRef.current) return;
      const parsed = normalizeDesktopUpdateStatus(res);
      if (parsed) setStatus(parsed);
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(err instanceof Error && err.message ? err.message : fallback);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [bridge]);

  const check = useCallback(
    () => runAction(() => bridge!.check(), t("检查更新失败，请重试。", "Failed to check for updates.")),
    [bridge, runAction],
  );
  const download = useCallback(
    () => runAction(() => bridge!.download(), t("下载更新失败，请重试。", "Failed to download update.")),
    [bridge, runAction],
  );
  const applyAndRestart = useCallback(
    () => runAction(() => bridge!.applyAndRestart(), t("启动更新失败，请重试。", "Failed to apply update.")),
    [bridge, runAction],
  );

  return { supported: Boolean(bridge), status, busy, actionError, check, download, applyAndRestart };
}
