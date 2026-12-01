import {
  CLUSTER_AUTH_HEADER,
  createClusterAuthHeader,
  pinnedFetch,
  verifyAndDecryptClusterEnvelope,
  type ClusterEncryptedEnvelope,
  type ClusterNodeKeyMaterial,
} from "@kulo/env";
import type { ClusterHubEndpoint } from "@kulo/protocol";
import { APNS_HEALTH_MANIFEST_RESOURCE } from "./cluster-sync-extras.js";
import { isAllowedLegacyHubUrl } from "./device-helpers.js";

export class ClusterSyncHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ClusterSyncHttpError";
  }
}

export interface ClusterSyncTransportConfig {
  hubId: string;
  nodeId: string;
  syncToken: string;
  getPrimaryUrl: () => string;
  getPrimaryNodeId?: () => string;
  getPrimarySpkiSHA256?: () => string | undefined;
  getClusterEpoch: () => number;
}

export function clusterNodeUrls(hub: Pick<ClusterHubEndpoint, "urls" | "endpoints">): string[] {
  return [...new Set([...hub.urls, ...(hub.endpoints ?? []).map((endpoint) => endpoint.origin)].filter(isAllowedLegacyHubUrl))];
}

export function fetchClusterNode(
  url: string,
  init: RequestInit,
  spkiSHA256?: string,
  nodeId?: string,
): Promise<Response> {
  if (spkiSHA256 !== undefined && new URL(url).protocol === "https:") {
    return pinnedFetch(url, { ...init, redirect: "error" }, { expectedSpkiSHA256: spkiSHA256, nodeId });
  }
  return fetch(url, init);
}

export interface ClusterSyncRequestContext {
  config: ClusterSyncTransportConfig;
  stopSignal: AbortSignal;
  keys: ClusterNodeKeyMaterial;
  senderIdentityPub: string;
}

export async function fetchEncryptedJson<T>(
  context: ClusterSyncRequestContext,
  method: "GET" | "POST",
  pathWithQuery: string,
  body: unknown,
  expectedResourceId: string,
): Promise<T> {
  const { plaintext } = await fetchAndDecryptEnvelope(context, method, pathWithQuery, body, expectedResourceId);
  return JSON.parse(plaintext.toString("utf8")) as T;
}

export async function fetchAndDecryptEnvelope(
  { config, stopSignal, keys, senderIdentityPub }: ClusterSyncRequestContext,
  method: "GET" | "POST",
  pathWithQuery: string,
  body: unknown,
  expectedResourceId: string,
): Promise<{ envelope: ClusterEncryptedEnvelope; plaintext: Buffer }> {
  const primaryUrl = config.getPrimaryUrl().replace(/\/$/, "");
  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  const { header, nonce } = createClusterAuthHeader({
    secret: config.syncToken,
    nodeId: config.nodeId,
    method,
    pathWithQuery,
    body: serializedBody,
  });
  const res = await fetchClusterNode(`${primaryUrl}${pathWithQuery}`, {
    method,
    headers: {
      [CLUSTER_AUTH_HEADER]: header,
      ...(serializedBody !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(serializedBody !== undefined ? { body: serializedBody } : {}),
    signal: AbortSignal.any([stopSignal, AbortSignal.timeout(30_000)]),
  }, config.getPrimarySpkiSHA256?.(), config.getPrimaryNodeId?.());
  const raw = await res.text();
  if (!res.ok) {
    let code = "sync_http_error";
    let message = `同步请求失败（HTTP ${res.status}）`;
    try {
      const parsed = JSON.parse(raw) as { code?: string; error?: string };
      if (parsed.code) code = parsed.code;
      if (parsed.error) message = parsed.error;
    } catch {
      // Keep fallback message
    }
    throw new ClusterSyncHttpError(res.status, code, message);
  }
  const envelope = JSON.parse(raw) as ClusterEncryptedEnvelope;
  const plaintext = verifyAndDecryptClusterEnvelope({
    envelope,
    expectedHubId: config.hubId,
    expectedMinEpoch: config.getClusterEpoch(),
    expectedTargetNodeId: config.nodeId,
    expectedRequestNonce: nonce,
    expectedResourceId: expectedResourceId === "manifest" && envelope.header?.resourceId === APNS_HEALTH_MANIFEST_RESOURCE
      ? APNS_HEALTH_MANIFEST_RESOURCE : expectedResourceId,
    expectedSenderIdentityPublicKey: senderIdentityPub,
    recipientX25519PrivateDerB64: keys.x25519PrivateDerB64,
  });
  return { envelope, plaintext };
}
