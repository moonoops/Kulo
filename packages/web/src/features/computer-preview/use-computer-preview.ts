import { useEffect, useMemo, useSyncExternalStore } from "react";
import { getAuthTokenFromUrl } from "../../kulo-api-rest";
import { ComputerPreviewClient, EMPTY_PREVIEW_STATE, type PreviewSocket } from "./preview-client";

function computerPreviewSocketUrl(topicId: string) {
  const url = new URL("/ws/computer-preview", window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("topicId", topicId);
  const token = getAuthTokenFromUrl();
  if (token) url.searchParams.set("token", token);
  return url.toString();
}

export function useComputerPreview(topicId: string, enabled: boolean, surfaceVisible = true, deliveryScope?: string) {
  // Session frames have no topic field. Isolate the store before the old socket's effect cleans up.
  const client = useMemo(() => new ComputerPreviewClient({
    connect: () => new WebSocket(computerPreviewSocketUrl(topicId)) as unknown as PreviewSocket,
  }), [topicId, deliveryScope]);
  const active = enabled && !!topicId && topicId !== "*";
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, () => EMPTY_PREVIEW_STATE);
  useEffect(() => client.setSurfaceVisible(surfaceVisible), [client, surfaceVisible]);
  useEffect(() => {
    if (!active) return;
    const onVisibilityChange = () => client.setPageVisible(document.visibilityState !== "hidden");
    onVisibilityChange();
    client.start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      client.close();
    };
  }, [client, active]);
  return { client, state: active ? state : EMPTY_PREVIEW_STATE };
}
