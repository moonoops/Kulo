import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as P from "@kulo/protocol";
import { errMsg, kuloRest } from "../../kulo-api";

export function usePersonalBots(connected: boolean) {
  const [snapshot, setSnapshot] = useState<P.PersonalBotsWorkspaceSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqSeq = useRef(0);
  const hasSnapshotRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!connected) return;
    const seq = ++reqSeq.current;
    if (!hasSnapshotRef.current) setLoading(true);
    try {
      const next = await kuloRest.getPersonalBots();
      if (seq !== reqSeq.current) return;
      hasSnapshotRef.current = true;
      setSnapshot(next);
      setError(null);
    } catch (e) {
      if (seq !== reqSeq.current) return;
      setError(errMsg(e, "无法读取第三方 Personal Agent 列表", "Could not load Personal Agents"));
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    if (!connected) return;
    void refresh();
  }, [connected, refresh]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUpdated = () => { void refresh(); };
    window.addEventListener("kulo:personal-bots-updated", onUpdated);
    return () => window.removeEventListener("kulo:personal-bots-updated", onUpdated);
  }, [refresh]);

  const bots = useMemo(() => snapshot?.bots ?? [], [snapshot]);
  const enabledBots = useMemo(() => bots.filter((b) => b.enabled), [bots]);

  const connectBot = useCallback(async (input: Parameters<typeof kuloRest.connectPersonalBot>[0]) => {
    const res = await kuloRest.connectPersonalBot(input);
    await refresh();
    return res;
  }, [refresh]);

  const updateBot = useCallback(async (accountId: string, patch: Parameters<typeof kuloRest.updatePersonalBot>[1]) => {
    const updated = await kuloRest.updatePersonalBot(accountId, patch);
    await refresh();
    return updated;
  }, [refresh]);

  const deleteBot = useCallback(async (accountId: string) => {
    await kuloRest.deletePersonalBot(accountId);
    await refresh();
  }, [refresh]);

  const configureIngress = useCallback(async (config: P.RemoteBridgeIngressConfig) => {
    const status = await kuloRest.configurePersonalBridgeIngress(config);
    await refresh();
    return status;
  }, [refresh]);

  const markRead = useCallback(async (accountId: string) => {
    setSnapshot((prev) => prev ? {
      ...prev,
      bots: prev.bots.map((b) => (b.accountId === accountId ? { ...b, unreadCount: 0 } : b)),
    } : prev);
    try {
      await kuloRest.markPersonalBotRead(accountId);
    } catch { /* next snapshot reconciles */ }
  }, []);

  return {
    snapshot,
    ingress: snapshot?.ingress ?? null,
    bots,
    enabledBots,
    loading,
    error,
    refresh,
    connectBot,
    updateBot,
    deleteBot,
    configureIngress,
    markRead,
  };
}

export type PersonalBotsController = ReturnType<typeof usePersonalBots>;
