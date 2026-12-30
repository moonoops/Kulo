import { createHmac } from "node:crypto";
import type { DevicePeerConfig, PeerConnectionEndpoint } from "@kulo/protocol";
import { fetchPeerHub } from "./peer-config.js";
import { safeTokenEqual } from "./platform-fs.js";

export const STANDBY_READY = "/_kulo/standby-ready";
export const STANDBY_CONTROL = "/api/devices/standby-bootstrap";
export type UpgradeTask = {
  operationId: string; deviceId: string; hubId: string; version: string; artifactSha256: string;
  control: string; tunnel: string;
};
export interface CandidateTask extends UpgradeTask {
  old: DevicePeerConfig; hubEndpoints: PeerConnectionEndpoint[]; hubSpkiSHA256: string;
}
export interface StandbyProbe {
  operationId: string; hubId: string; deviceId: string; probeNonce: string;
  listenPort: number; standbyPublicKey: string; identityPublicKey: string; artifactSha256: string;
}

export function standbyProof(key: string, data: StandbyProbe, challenge: string, role: "candidate" | "challenge" | "answer") {
  const { operationId, hubId, deviceId, probeNonce, listenPort, standbyPublicKey, identityPublicKey, artifactSha256 } = data;
  return createHmac("sha256", key).update(JSON.stringify([
    "kulo-standby-v1", role, operationId, hubId, deviceId, probeNonce, challenge, listenPort,
    standbyPublicKey, identityPublicKey, artifactSha256,
  ])).digest("hex");
}
export interface StandbyReply {
  decision: "pending" | "granted" | "commit" | "rollback";
  hubEndpoints?: PeerConnectionEndpoint[]; hubSpkiSHA256?: string;
  probeKey?: string; probeNonce?: string; challenge?: string; ticket?: string;
  config?: DevicePeerConfig;
}

export async function standbyRequest(
  task: UpgradeTask, token: string, action: string, extra: Record<string, unknown> = {},
  direct?: { origin: string; pin: string },
): Promise<StandbyReply> {
  const url = new URL(direct?.origin ?? task.tunnel);
  if (direct ? url.protocol !== "https:" || !direct.pin : url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    throw new Error("备用主机连接地址无效。");
  }
  const response = await fetchPeerHub(new URL(STANDBY_CONTROL, url), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...extra, action, operationId: task.operationId, control: task.control }),
  }, direct?.pin);
  if (!response.ok) throw new Error(`备用主机交接未确认（HTTP ${response.status}）。`);
  const data = await response.json() as StandbyReply & { operationId?: unknown };
  if (!safeTokenEqual(data?.operationId, task.operationId) || !["pending", "granted", "commit", "rollback"].includes(data.decision)) {
    throw new Error("备用主机交接结果无法核实。");
  }
  return data;
}
