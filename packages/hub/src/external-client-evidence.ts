import * as P from "@kulo/protocol";

/** Only a successful, authenticated Codex protocol probe can attest an account. */
export function probeAccount(d: P.ExternalAgentDetection | undefined): string | undefined {
  return d?.kind === "codex" && d.installed === true && d.authenticated === true && !d.error
    && typeof d.version === "string" && Boolean(d.version.trim()) && P.isExternalAccountRef(d.accountRef)
    ? d.accountRef : undefined;
}

export function withoutAccountRef<T extends { accountRef?: string; kind?: P.ExternalAgentKind; capabilities?: P.ExternalAgentCapabilities }>(value: T): T {
  const copy = { ...value };
  if (copy.kind === "codex" && copy.capabilities?.mainBrain && !P.isExternalAccountRef(copy.accountRef)) {
    copy.capabilities = { ...copy.capabilities, mainBrain: false };
  }
  delete copy.accountRef;
  return copy;
}

export function sameClientBinding(a: P.ExternalAgentBinding, b: P.ExternalAgentBinding): boolean {
  return a.kind === b.kind && a.envId === b.envId && a.executable === b.executable
    && a.agentRef === b.agentRef && a.cdpUrl === b.cdpUrl
    && a.executionPlane === b.executionPlane && a.bridgeTransport === b.bridgeTransport
    && a.endpointUrl === b.endpointUrl && a.webhookRef === b.webhookRef
    && a.credentialRef === b.credentialRef && a.bridgeAccountId === b.bridgeAccountId
    && a.privacyTier === b.privacyTier
    && JSON.stringify(a.acpArgs ?? []) === JSON.stringify(b.acpArgs ?? []);
}

export function matchesAccountProbe(previous: P.ExternalClientConnection, d: P.ExternalAgentDetection): boolean {
  return previous.accountRef === probeAccount(d) && previous.version === d.version
    && (!previous.executable || d.executable === previous.executable);
}

export function invalidateClientVerification(c: P.ExternalClientConnection, roles: Record<string, P.RolePreset>) {
  delete c.verifiedAt;
  delete c.accountRef;
  for (const r of Object.values(roles)) {
    if (!r.external || (r.externalClientId?.trim() || P.externalClientConnectionId(r.external)) !== c.id) continue;
    delete r.external.verifiedAt;
    r.enabled = false;
  }
}

export function detectedToolHints(d: P.ExternalAgentDetection): P.AgentCapabilityHints | undefined {
  const hints = d.capabilityHints;
  if (d.capabilities.collaboration === false && d.kind !== "grok-bot") return { ...hints, httpMcp: false };
  return hints && { ...hints };
}
