import { mainBrainPostureForKind, type ExternalAgentKind, type MainBrainPosture } from "@kulo/protocol";

// An older implicit Hermes default could have run isolated while workers
// existed. Removing them must never grant native filesystem or shell access.
export function resolveEffectiveMainBrainPosture(
  kind: ExternalAgentKind, posture?: MainBrainPosture, explicit = true,
): MainBrainPosture {
  if (kind === "hermes" && (!explicit || !posture)) return "isolated_brain";
  return posture ?? mainBrainPostureForKind(kind);
}
