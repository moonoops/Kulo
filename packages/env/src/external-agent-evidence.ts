import * as P from "@kulo/protocol";
import { getAcpFlavor } from "./external-agent-acp.js";
import type { StoredRun } from "./external-agent-persist.js";
import { asObj, sha256, type RpcValue } from "./external-agent-rpc.js";

type Req = Extract<P.ExternalAgentRequest, { operation: "run" }>;
type Feature = P.ExternalAgentFeature;
export type DriverEvidence = {
  version?: unknown; modelId?: unknown; accountRef?: string; sentImages?: boolean; imageInput?: boolean;
};
export interface RunEvidence extends P.ExternalCapabilityObservation {
  source: "codex_app_server" | "claude_sdk" | "acp" | "observed";
  deviceId: string; clientFingerprint: string; conversationId?: number; memberId?: string;
  accountRef?: string; version?: string; modelId?: string;
  /** An observation from a mixed-model run cannot be promoted to a model catalog. */
  mixed?: true;
}
const clientFingerprint = (b: P.ExternalAgentBinding, exe: string) =>
  sha256(JSON.stringify([b.kind, b.envId, exe, b.agentRef, b.acpArgs, b.cdpUrl]));

export function initialEvidence(req: Req, exe: string): RunEvidence {
  const { kind, envId } = req.binding;
  return {
    source: kind === "codex" ? "codex_app_server" : kind === "claude-code" ? "claude_sdk" : kind === "grok-bot" ? "observed" : "acp",
    mode: req.mainBrain ? req.mainBrain.posture ?? P.mainBrainPostureForKind(kind) : req.workspaceMode ?? (req.readOnly ? "read_only" : "direct"),
    ...(req.mainBrain && { conversationId: req.mainBrain.conversationId }),
    ...(req.mainBrain?.memberId && { memberId: req.mainBrain.memberId }),
    deviceId: envId, clientFingerprint: clientFingerprint(req.binding, exe), verified: {},
  };
}

export function recordNativeIdentity(st: StoredRun, ev: DriverEvidence) {
  const record = st.evidence;
  if (!record || record.mixed) return;
  const version = typeof ev.version === "string" ? ev.version.trim() : undefined;
  // Never substitute a requested model, user-supplied binding version, email or device ID.
  if (version && version.length <= 200 && !/[\p{C}@]/u.test(version)) record.version = version;
  if (P.isExternalAccountRef(ev.accountRef)) record.accountRef = ev.accountRef;
  if (P.isExactModelId(ev.modelId)) {
    if (record.modelId && record.modelId !== ev.modelId) {
      delete record.modelId;
      record.mixed = true;
    } else record.modelId = ev.modelId;
  }
}

export function markObserved(st: StoredRun, feature: Feature) {
  if (st.evidence) st.evidence.verified[feature] = Date.now();
}

export function recordCompletion(st: StoredRun, resumed: boolean, sentImages: boolean) {
  const { run, evidence } = st;
  if (!evidence || run.state !== "completed" || run.error) return;
  if (evidence.mode === "isolated_brain" || evidence.mode === "federated_os") {
    if (run.text.trim()) markObserved(st, "chat");
  } else markObserved(st, "execute");
  if (resumed) markObserved(st, "resume");
  if (sentImages) markObserved(st, "attachments");
}

/** A native member session cannot cross speakers, conversations or clients.
 * Codex additionally requires the verified account and model. */
export function matchesChatThread(st: StoredRun, req: Req, exe: string) {
  const e = st.evidence;
  if (req.mainBrain?.memberId || e?.memberId) {
    if (!e?.memberId || e.memberId !== req.mainBrain?.memberId || e.conversationId !== req.mainBrain.conversationId
      || e.mode !== "isolated_brain" || e.clientFingerprint !== clientFingerprint(req.binding, exe)) return false;
  }
  if (req.binding.kind !== "codex" || !req.mainBrain) return true;
  return !!e && e.conversationId === req.mainBrain.conversationId && e.mode === "isolated_brain" && e.clientFingerprint === clientFingerprint(req.binding, exe)
    && !!req.modelRequirement && e.modelId === req.modelRequirement.modelId && e.version === req.modelRequirement.version
    && e.accountRef === req.modelRequirement.accountRef;
}

/** Only portable, matching receipts leave the Env. Never copy identities into a public model list. */
export function attachMatchingHistory(d: P.ExternalAgentDetection, binding: P.ExternalAgentBinding, runs: Iterable<StoredRun>) {
  if (!d.installed || d.error || d.authenticated !== true || !d.version || !P.isExternalAccountRef(d.accountRef) || !d.executable) return;
  const client = clientFingerprint(binding, d.executable);
  const history = new Map<string, Map<RunEvidence["mode"], P.ExternalCapabilityObservation>>();
  for (const { evidence: e, run } of runs) {
    if (!e || !e.verified || e.mixed || e.deviceId !== binding.envId || run.kind !== d.kind
      || e.clientFingerprint !== client || e.version !== d.version || e.accountRef !== d.accountRef || !P.isExactModelId(e.modelId)) continue;
    const model = history.get(e.modelId) ?? new Map<RunEvidence["mode"], P.ExternalCapabilityObservation>();
    const obs = model.get(e.mode) ?? { mode: e.mode, verified: {} as RunEvidence["verified"] };
    for (const key of P.EXTERNAL_AGENT_FEATURES) {
      const at = e.verified[key];
      if (at && Number.isSafeInteger(at) && at > (obs.verified[key] ?? 0)) obs.verified[key] = at;
    }
    if (!Object.keys(obs.verified).length) continue;
    model.set(e.mode, obs);
    history.set(e.modelId, model);
  }
  for (const m of d.models) {
    const proofs = history.get(m.id);
    if (proofs) m.observations = [...proofs.values()];
  }
}

type DriverCapabilityHints = P.AgentCapabilityHints & { nativeResume?: boolean };

export function buildAcpCapabilityHints(kind: P.ExternalAgentKind, caps: RpcValue, postureOverride?: P.MainBrainPosture): DriverCapabilityHints {
  const flavor = getAcpFlavor(kind), hints = flavor?.capabilityHints;
  const promptCaps = asObj(caps.promptCapabilities);
  return {
    nativeResume: Boolean(caps.loadSession || asObj(caps.sessionCapabilities).resume),
    httpMcp: Boolean(asObj(caps.mcpCapabilities).http || flavor?.supportsHttpMcpWithoutCap),
    nativeWebSearch: hints?.nativeWebSearch ?? false,
    imageInput: Boolean(promptCaps.image),
    ...(promptCaps.audio ? { audioInput: true } : {}),
    nativeBrowser: hints?.nativeBrowser ?? false,
    posture: hints?.posture ?? postureOverride ?? P.mainBrainPostureForKind(kind),
  };
}

/** Keep driver-only observations in the existing capability bits on the wire. */
export function setWireHints(det: P.ExternalAgentDetection, hints: DriverCapabilityHints) {
  const { httpMcp, nativeResume, ...wire } = hints;
  det.capabilityHints = wire;
  if (nativeResume !== undefined) det.capabilities.resume = nativeResume;
  if (httpMcp !== undefined) det.capabilities.collaboration = httpMcp;
}
