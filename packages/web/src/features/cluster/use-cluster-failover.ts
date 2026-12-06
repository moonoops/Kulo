import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "@heroui/react";
import type { ClusterClientSummary, ClusterFailoverCandidate, ClusterLocalStatusView } from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";
import { deviceApi } from "../settings/device-api";

export type ClusterConfirmState =
  | { kind: "failover"; candidate: ClusterFailoverCandidate }
  | { kind: "handover"; targetNodeId: string; targetName: string; force: boolean };

export function useClusterFailover({ connected, cluster, onRoleChanged }: {
  connected: boolean; cluster: ClusterClientSummary | null; onRoleChanged?: () => Promise<void> | void;
}) {
  const [status, setStatus] = useState<ClusterLocalStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<ClusterConfirmState | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [dismissedFailbackKey, setDismissedFailbackKey] = useState<string | null>(null);
  const inFlightRef = useRef<AbortController | null>(null);

  const shouldPollOffline = !connected;
  const shouldPollFailback = Boolean(connected && cluster && cluster.primaryNodeId !== cluster.preferredPrimaryNodeId);

  const refresh = useCallback(async () => {
    if (inFlightRef.current && !inFlightRef.current.signal.aborted) return;
    const ctrl = new AbortController();
    inFlightRef.current = ctrl;
    try {
      const next = await deviceApi.clusterStatus(ctrl.signal);
      if (!ctrl.signal.aborted) setStatus(next);
    } catch { /* best-effort probe */ }
    finally { if (inFlightRef.current === ctrl) inFlightRef.current = null; }
  }, []);

  useEffect(() => {
    void refresh();
    if (!shouldPollOffline && !shouldPollFailback) return;
    const timer = window.setInterval(() => void refresh(), shouldPollOffline ? 2_500 : 8_000);
    return () => {
      window.clearInterval(timer);
      inFlightRef.current?.abort();
    };
  }, [refresh, shouldPollOffline, shouldPollFailback, cluster?.epoch, cluster?.primaryNodeId]);

  const promotable = (status?.failoverOffer?.candidates ?? []).filter((c) => c.reachable && c.canPromote);
  const hasFailoverOffer = Boolean(!connected && status?.failoverOffer && promotable.length > 0);
  const failbackOffer = status?.failbackOffer;
  const failbackKey = failbackOffer && status ? `${status.epoch}:${failbackOffer.preferredPrimaryNodeId}` : null;
  const hasFailbackOffer = Boolean(connected && failbackOffer?.ready && failbackKey && failbackKey !== dismissedFailbackKey);
  const hasConflictNotice = Boolean(connected && status?.conflictBackupNotice);
  const hasBanner = hasFailoverOffer || hasFailbackOffer || hasConflictNotice;

  const requestPromote = useCallback((candidate: ClusterFailoverCandidate) => {
    setConfirmError(null);
    setConfirm({ kind: "failover", candidate });
  }, []);
  const requestHandover = useCallback((targetNodeId: string, targetName: string) => {
    setConfirmError(null);
    setConfirm({ kind: "handover", targetNodeId, targetName, force: false });
  }, []);
  const cancelConfirm = useCallback(() => {
    if (busy) return;
    setConfirm(null);
    setConfirmError(null);
  }, [busy]);

  const executeConfirm = useCallback(async () => {
    if (!confirm || busy) return;
    setBusy(true);
    setConfirmError(null);
    try {
      const name = confirm.kind === "failover" ? confirm.candidate.name : confirm.targetName;
      if (confirm.kind === "failover") await deviceApi.promote(confirm.candidate.isSelf ? undefined : confirm.candidate.nodeId);
      else await deviceApi.handover(confirm.targetNodeId, confirm.force);
      setConfirm(null);
      toast.success(t(`已切换至「${name}」`, `Switched to ${name}`));
      await refresh();
      await onRoleChanged?.();
    } catch (err) {
      if (confirm.kind === "handover" && !confirm.force && err instanceof KuloApiError && err.code === "handover_busy") {
        setConfirm({ ...confirm, force: true });
      } else {
        setConfirmError(err instanceof Error ? err.message : t("切换主机失败，请重试。", "Failed to switch host. Please retry."));
      }
    } finally {
      setBusy(false);
    }
  }, [busy, confirm, onRoleChanged, refresh]);

  const dismissFailback = useCallback(() => { if (failbackKey) setDismissedFailbackKey(failbackKey); }, [failbackKey]);
  const dismissConflictNotice = useCallback(async () => {
    try { await deviceApi.dismissConflictNotice(); } catch { /* already cleared */ }
    setStatus((prev) => (prev ? { ...prev, conflictBackupNotice: undefined } : prev));
  }, []);

  return {
    status, busy, hasFailoverOffer, hasFailbackOffer, hasConflictNotice, hasBanner, confirm, confirmError,
    requestPromote, requestHandover, executeConfirm, cancelConfirm, dismissFailback, dismissConflictNotice, refresh,
  };
}
export type ClusterFailoverController = ReturnType<typeof useClusterFailover>;
