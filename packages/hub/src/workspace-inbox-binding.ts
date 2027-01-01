import { canonicalFingerprint } from "./capability-helpers.js";
import type { KuloDurableSettings } from "./settings.js";
import type { KuloDurableState } from "./state.js";
import { memberGrantKey } from "./workspace-binding.js";
import type { Route } from "./workspace-routing.js";

// Keep the original empty slot stable for all groups that never had a role.
// Only the startup migration supplies a legacy value to verify an old receipt.
export function workspaceInboxBinding(
  st: Readonly<KuloDurableState>, route: Route, cfg: Readonly<KuloDurableSettings>, legacyRole?: string,
) {
  return canonicalFingerprint([route.revision, legacyRole, route.members.map(({ id, name, assistant }) =>
    [id, name, assistant, st.workspaceAgents?.[id]?.bindingRevision, memberGrantKey(assistant, cfg.externalClients, cfg.model)])]);
}
