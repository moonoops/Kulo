import * as P from "@kulo/protocol";
import { artifactPreviewError, type ArtifactPreviewService } from "./agent-artifact-preview.js";
import { isApprovedWorkerEnv } from "./bridge-execution-env.js";
import type { BridgeState } from "./bridge-ws.js";
import { abortErr, isDesktopPlatform, isOpenWs, runDeviceRpc } from "./rpc-channel.js";

// Stream reconnection keeps descriptor.online true, but a preview cannot be queued or replayed.
export function canRouteArtifactPreview(s: BridgeState, d: P.EnvNodeDescriptor): boolean {
  if (s.closed || !d.online || d.executionKind !== "pi-env" || !isDesktopPlatform(d.platform)) return false;
  if (s.isLocalEnv(d.id)) return d.kind === "local";
  const peer = s.peers.get(d.id);
  return s.remoteOn && !s.revoked.has(d.id) && isApprovedWorkerEnv(s, d.id) &&
    peer?.state === "online" && isOpenWs(peer.ws) && s.leases.acceptsActive(d.id, peer.lease);
}

export async function requestArtifactPreview(
  s: BridgeState, local: ArtifactPreviewService | undefined, id: string, input: P.ArtifactPreviewRequest, signal?: AbortSignal,
): Promise<P.ArtifactPreviewResult> {
  if (signal?.aborted) throw abortErr("artifact_preview_cancelled");
  if (!P.isArtifactPreviewRequest(input)) throw new Error("artifact_preview_invalid_request");
  const isLocal = s.isLocalEnv(id);
  const peer = isLocal ? undefined : s.peers.get(id);
  const descriptor = isLocal ? s.localDescriptor : peer?.descriptor;
  if (!descriptor?.online || (!isLocal && !isOpenWs(peer?.ws))) throw new Error("artifact_preview_offline");
  if (!descriptor.capabilities.includes(P.ARTIFACT_PREVIEW_CAPABILITY) || !canRouteArtifactPreview(s, descriptor) ||
      (isLocal && !local)) throw new Error("artifact_preview_unavailable");
  const request = { html: input.html, widths: [...input.widths], motion: input.motion, images: input.images };
  return runDeviceRpc(s, s.rpc.artifactPreview, id, peer?.ws ?? undefined, request, {
    timeoutMs: 25_000, signal, limit: 16, limitError: "artifact_preview_busy",
    abortMsg: "artifact_preview_cancelled", timeoutMsg: "artifact_preview_timeout",
    reqType: "hub.artifact_preview_request", cancelType: "hub.artifact_preview_cancel", invalidMsg: "artifact_preview_invalid_result",
    localRun: (_active, sig) => local!.render(request, sig), validate: P.isArtifactPreviewResult,
    mapLocalErr: err => new Error(artifactPreviewError(err)),
  });
}
