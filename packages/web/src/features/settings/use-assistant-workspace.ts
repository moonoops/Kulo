import { translate as t, useI18n } from "../../kulo-i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { redactSensitiveText } from "@kulo/protocol";
import { kuloRest, type AssistantWorkspaceView } from "../../kulo-api";

export function useAssistantWorkspace({ enabled, connected, assistantBusy }: {
  enabled: boolean;
  connected: boolean;
  assistantBusy: boolean;
}) {
  useI18n();
  const [snapshot, setSnapshotState] = useState<AssistantWorkspaceView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const snapshotJsonRef = useRef<string | null>(null);
  const wasBusyRef = useRef(assistantBusy);
  const active = useRef({ enabled, connected });
  active.current = { enabled, connected };

  const setSnapshot = useCallback((next: AssistantWorkspaceView | null) => {
    snapshotJsonRef.current = next ? JSON.stringify(next) : null;
    setSnapshotState(next);
  }, []);

  const fetchSnapshot = useCallback(async (background: boolean) => {
    if (!active.current.enabled || !active.current.connected) return;
    const current = ++generation.current;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!background || snapshotJsonRef.current === null) setLoading(true);
    try {
      const next = await kuloRest.getAssistantWorkspace(controller.signal);
      if (current !== generation.current || controller.signal.aborted) return;
      const serialized = JSON.stringify(next);
      if (serialized !== snapshotJsonRef.current) {
        snapshotJsonRef.current = serialized;
        setSnapshotState(next);
      }
      setError((cur) => (cur === null ? cur : null));
    } catch (cause) {
      if (current === generation.current && !controller.signal.aborted) {
        setError(redactSensitiveText(cause instanceof Error ? cause.message : t("加载实时感知状态失败", "Failed to load ambient awareness status")));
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
      return;
    }
    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      void fetchSnapshot(snapshotJsonRef.current !== null);
    }
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void fetchSnapshot(true);
    }, 3000);
    const visible = () => { if (document.visibilityState !== "hidden") void fetchSnapshot(true); };
    document.addEventListener("visibilitychange", visible);
    return () => {
      ++generation.current;
      request.current?.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [enabled, connected, fetchSnapshot]);

  useEffect(() => {
    const finished = wasBusyRef.current && !assistantBusy;
    wasBusyRef.current = assistantBusy;
    if (finished && enabled && connected && (typeof document === "undefined" || document.visibilityState !== "hidden")) {
      void fetchSnapshot(true);
    }
  }, [assistantBusy, enabled, connected, fetchSnapshot]);

  return { snapshot, setSnapshot, loading, error, refresh };
}
