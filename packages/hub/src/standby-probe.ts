import { randomBytes } from "node:crypto";
import * as E from "@kulo/env";
import type { EnvNodeDescriptor } from "@kulo/protocol";
import { buildUrlsFromIps, devErr, equalSecret, isPort, secret } from "./device-helpers.js";
import { isRecord } from "./core/validation.js";

export interface ProbeWindow {
  probeKey: string; probeNonce: string; challenge: string; expiresAt: number;
  ticket?: string; proof?: E.StandbyProbe;
}
export const newProbe = (): ProbeWindow => ({
  probeKey: secret(), probeNonce: secret(), challenge: secret(), expiresAt: Date.now() + 120_000,
});

export async function verifyStandbyProbe(
  window: ProbeWindow, params: { hubId: string; deviceId: string; operationId: string; artifactSha256: string },
  env: EnvNodeDescriptor, raw: unknown, signal: AbortSignal,
) {
  const key = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
  if (Date.now() >= window.expiresAt || window.ticket || !isRecord(raw) || !isPort(raw.listenPort) || raw.listenPort < 1024 ||
      !key(raw.identityPublicKey) || !key(raw.standbyPublicKey) || raw.identityPublicKey === raw.standbyPublicKey ||
      raw.probeNonce !== window.probeNonce || !key(window.probeKey) || typeof raw.proof !== "string") {
    devErr("候选主机的探活信息无效或已过期。", 409, "standby_probe_invalid");
  }
  const data: E.StandbyProbe = {
    hubId: params.hubId, deviceId: params.deviceId, operationId: params.operationId, artifactSha256: params.artifactSha256,
    probeNonce: window.probeNonce, listenPort: raw.listenPort,
    standbyPublicKey: raw.standbyPublicKey, identityPublicKey: raw.identityPublicKey,
  };
  if (!equalSecret(E.standbyProof(window.probeKey, data, window.challenge, "candidate"), raw.proof)) {
    devErr("无法核实候选主机身份。", 403, "standby_proof_invalid");
  }

  // Never accept an arbitrary callback URL. Use the already paired, online device's
  // reported private addresses. No credentials leave the pinned/SSH channel.
  const urls = buildUrlsFromIps(env.info?.ips ?? [], data.listenPort).slice(0, 12);
  const challenge = randomBytes(32).toString("base64url");
  const proof = E.standbyProof(window.probeKey, data, challenge, "challenge");
  await E.probeUrlsHappyEyeballs(urls, async (origin, s) => {
    const res = await fetch(new URL(E.STANDBY_READY, origin), {
      method: "GET", redirect: "error", signal: s, headers: { "x-kulo-standby-challenge": challenge, "x-kulo-standby-proof": proof },
    });
    await res.body?.cancel();
    if (res.status !== 204 || !equalSecret(res.headers.get("x-kulo-standby-proof") ?? "", E.standbyProof(window.probeKey, data, challenge, "answer"))) {
      throw new Error("候选主机未正确响应探活。");
    }
  }, { timeoutMs: 6_000, signal }).catch(() => devErr("主机无法直连此设备，请检查两台设备之间的网络与防火墙。", 409, "standby_unreachable"));
  signal.throwIfAborted();
  if (Date.now() >= window.expiresAt) devErr("候选主机探活已超时。", 409);
  return data;
}
