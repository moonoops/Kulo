import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type * as P from "@kulo/protocol";
import { errMsg, KuloApiError, kuloRest } from "../../kulo-api";

interface PendingRead {
  messageId: string;
  delay: number;
  timer?: ReturnType<typeof setTimeout>;
}

export function usePersonalBots(connected: boolean, deliveryScope?: string) {
  const [loaded, setLoaded] = useState<{ scope?: string; value: P.PersonalBotsWorkspaceSnapshot }>();
  const snapshot = loaded?.scope === deliveryScope ? loaded?.value ?? null : null;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Keep undelivered receipts across reconnects, never across Hub identities.
  const pending = useMemo(() => new Map<string, PendingRead>(), [deliveryScope]);
  const session = useMemo(() => ({ active: false, seq: 0, loaded: false }), [connected, deliveryScope]);

  const refresh = useCallback(async () => {
    if (!session.active) return;
    const seq = ++session.seq;
    if (!session.loaded) setLoading(true);
    try {
      const next = await kuloRest.getPersonalBots();
      if (seq !== session.seq) return;
      session.loaded = true;
      setLoaded({ scope: deliveryScope, value: next });
      setError(null);
    } catch (e) {
      if (seq !== session.seq) return;
      setError(errMsg(e, "无法读取第三方 Personal Agent 列表", "Could not load Personal Agents"));
    } finally {
      if (seq === session.seq) setLoading(false);
    }
  }, [session, deliveryScope]);

  const sendRead = useCallback(async function send(accountId: string, read: PendingRead) {
    const current = () => session.active && pending.get(accountId) === read;
    if (!current()) return;
    try {
      const receipt = await kuloRest.markPersonalBotRead(accountId, read.messageId);
      if (!current()) return;
      if (!receipt?.ok || receipt.accountId !== accountId) throw new Error("Invalid personal bot read receipt");
      const { unreadCount, lastMessageAt } = receipt;
      // A delayed receipt cannot clear a newer reply, nor restore a count
      // another device has already reduced. Retain the ack even if GET fails.
      if (typeof unreadCount === "number" && unreadCount >= 0 && lastMessageAt !== undefined) {
        setLoaded(prev => {
          if (!prev || prev.scope !== deliveryScope) return prev;
          const bots = prev.value.bots.map(bot =>
            bot.accountId === accountId && bot.lastMessageAt === lastMessageAt && unreadCount < (bot.unreadCount ?? 0)
              ? { ...bot, unreadCount } : bot);
          return { ...prev, value: { ...prev.value, bots } };
        });
      }
    } catch (e) {
      if (!current()) return;
      if (e instanceof KuloApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
        await refresh();
        if (!current()) return;
        pending.delete(accountId);
        setError(errMsg(e, "无法同步已读状态", "Could not sync read status"));
        return;
      }
      read.timer = setTimeout(() => void send(accountId, read), read.delay);
      read.delay = Math.min(read.delay * 2, 30_000);
      return;
    }
    pending.delete(accountId);
    void refresh();
  }, [pending, session, refresh, deliveryScope]);

  const markRead = useCallback((accountId: string, messageId: string) => {
    const previous = pending.get(accountId);
    if (!session.active || !messageId || previous?.messageId === messageId) return;
    clearTimeout(previous?.timer);
    const read = { messageId, delay: 1_000 };
    pending.set(accountId, read);
    void sendRead(accountId, read);
  }, [pending, session, sendRead]);

  useLayoutEffect(() => {
    session.active = connected;
    if (connected) {
      void refresh();
      pending.forEach((read, id) => void sendRead(id, read));
    } else setLoading(false);
    return () => {
      session.active = false;
      session.seq++;
      pending.forEach(read => clearTimeout(read.timer));
    };
  }, [connected, pending, session, refresh, sendRead]);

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
