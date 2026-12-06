import { useEffect, useMemo, useSyncExternalStore } from "react";
import { getAuthTokenFromUrl } from "../../kulo-api";
import { ComputerPreviewClient, EMPTY_PREVIEW_STATE, type PreviewSocket } from "./preview-client";
export function computerPreviewSocketUrl(topicId: string) {
  const u = new URL("/ws/computer-preview", window.location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.searchParams.set("topicId", topicId);
  const tok = getAuthTokenFromUrl();
  if (tok) u.searchParams.set("token", tok);
  return u.toString();
}
export function useComputerPreview(topicId: string, enabled: boolean, surfaceVisible = true) {
  const client = useMemo(() => new ComputerPreviewClient({ connect: () => new WebSocket(computerPreviewSocketUrl(topicId)) as unknown as PreviewSocket }), [topicId]);
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, () => EMPTY_PREVIEW_STATE);
  useEffect(() => client.setSurfaceVisible(surfaceVisible), [client, surfaceVisible]);
  useEffect(() => {
    if (!enabled) return;
    client.start();
    const onVis = () => client.setPageVisible(document.visibilityState !== "hidden");
    onVis();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      client.close();
    };
  }, [client, enabled]);
  return { client, state };
}
