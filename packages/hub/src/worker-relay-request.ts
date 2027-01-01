import type { TicketRecord } from "@kulo/protocol";
import { isInternalAssignment } from "./execution-wait-guard.js";

// Bridge completion can follow an attention request in the same epoch.
// Keep its distinct request ID and bind that additional suffix to the receipt.
export const isWorkerRelayRequest = (id?: string) => /^kulo:(?:relay|remote-relay|external-permission):/.test(id ?? "");
export const parseWorkerRelayRequest = (id: string) =>
  /^kulo:(relay|remote-relay|external-permission):([^:]+):(\d+)(?::(.+))?$/.exec(id);

export function relayRequestMatches(t: Readonly<TicketRecord>, match: RegExpExecArray) {
  if (isInternalAssignment(t)) return false;
  if (match[1] === "relay") return !match[4];
  const receipt = t.finalRelay;
  return Boolean(match[4] && t.externalExecution?.runId && receipt?.state === "submitted"
    && receipt.runEpoch === t.runEpoch && receipt.key === match[4]);
}
