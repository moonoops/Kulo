import { translate as t, useI18n } from "../../kulo-i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { redactSensitiveText, type ConnectionWorkspaceSnapshot } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";

export function useConnectionsWorkspace({ enabled, poll = enabled, connected, clientId, assistantBusy }: {
  enabled: boolean;
  poll?: boolean;
  connected: boolean;
  clientId: string;
  assistantBusy: boolean;
}) {
  useI18n();
  const [snapshot, setSnapshot] = useState<ConnectionWorkspaceSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const snapshotJsonRef = useRef<string | null>(null);
  const wasBusyRef = useRef(assistantBusy);
  const active = useRef({ enabled, connected, clientId });
  active.current = { enabled, connected, clientId };

  const fetchSnapshot = useCallback(async (background: boolean) => {
    if (!active.current.enabled || !active.current.connected) return;
    const current = ++generation.current;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!background || snapshotJsonRef.current === null) setLoading(true);
    try {
      const next = await kuloRest.getConnectionsWorkspace(active.current.clientId, controller.signal);
      if (current !== generation.current || controller.signal.aborted) return;
      const serialized = JSON.stringify(next);
      if (serialized !== snapshotJsonRef.current) {
        snapshotJsonRef.current = serialized;
        setSnapshot(next);
      }
      setError((cur) => (cur === null ? cur : null));
    } catch (cause) {
      if (current === generation.current && !controller.signal.aborted) {
        setError(redactSensitiveText(cause instanceof Error ? cause.message : t("加载连接失败", "Failed to load connections")));
      }
    } finally {
      if (current === generation.current) setLoading((cur) => (cur ? false : cur));
    }
  }, []);

  const refresh = useCallback(() => fetchSnapshot(false), [fetchSnapshot]);

  useEffect(() => {
    if (!enabled || !connected) {
      ++generation.current;
      request.current?.abort();
      setLoading(false);
      setSnapshot((current) => {
        if (!current || current.inputs.length === 0) return current;
        const cleared = { ...current, inputs: [] };
        snapshotJsonRef.current = JSON.stringify(cleared);
        return cleared;
      });
      return;
    }
    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      void fetchSnapshot(snapshotJsonRef.current !== null);
    }
    const timer = poll
      ? setInterval(() => {
          if (document.visibilityState !== "hidden") void fetchSnapshot(true);
        }, 2500)
      : undefined;
    const visible = () => { if (document.visibilityState !== "hidden") void fetchSnapshot(true); };
    document.addEventListener("visibilitychange", visible);
    return () => {
      ++generation.current;
      request.current?.abort();
      if (timer !== undefined) clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [enabled, poll, connected, clientId, fetchSnapshot]);

  useEffect(() => {
    const finished = wasBusyRef.current && !assistantBusy;
    wasBusyRef.current = assistantBusy;
    if (finished && enabled && connected && (typeof document === "undefined" || document.visibilityState !== "hidden")) {
      void fetchSnapshot(true);
    }
  }, [assistantBusy, enabled, connected, fetchSnapshot]);

  return { snapshot, loading, error, refresh };
}
