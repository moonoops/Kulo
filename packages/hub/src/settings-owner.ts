import { canonicalFingerprint } from "./capability-helpers.js";
import type { KuloHubConfig } from "./config.js";
import { KuloHttpError } from "./core/errors.js";
import { desktopReviewOwner, type SettingsScope } from "./customization-owner.js";
import type { StoredSettingsAction } from "./settings-doc.js";

export const settingsFingerprint = (action: StoredSettingsAction) => canonicalFingerprint(["settings_update", action]);
export type SettingsDecision = { fingerprint: string; approved: boolean };

// A managed installation requires review outside the running Web view.
// Missing native review must not turn a card click into owner approval.
export function settingsOwner(config: Pick<KuloHubConfig, "customization" | "managedProgramPaths">, redact: (v: string) => string) {
  const host = config.customization;
  if (!host?.trustedRoot && !config.managedProgramPaths?.length) return;
  const ask = host?.trustedRoot && desktopReviewOwner(host.trustedRoot, host.nodePath);
  const controller = new AbortController();
  const pending = new Map<string, Promise<SettingsDecision>>();
  const confirm = async (operation: SettingsScope["operation"], fingerprint: string, text: string): Promise<SettingsDecision> => {
    controller.signal.throwIfAborted();
    if (!ask) {
      if (operation === "settings_apply" || operation === "settings_undo") {
        throw new KuloHttpError(403, "settings_owner_unavailable", "此主机无法独立核对本人，设置未更改。可在设置页核对并保存。");
      }
      throw new KuloHttpError(403, "decision_owner_unavailable", "此主机无法独立核对本人，本次操作未执行。");
    }
    const sourceDigest = canonicalFingerprint([operation, fingerprint]);
    const prior = pending.get(sourceDigest);
    if (prior) return prior;
    const review = ask({ scope: { operation, sourceDigest }, diff: redact(text) }, controller.signal)
      .then(approved => ({ fingerprint, approved }))
      .finally(() => pending.delete(sourceDigest));
    pending.set(sourceDigest, review);
    return review;
  };
  return {
    close() { controller.abort(); },
    confirm,
    async review(action: StoredSettingsAction, undo = false): Promise<SettingsDecision> {
      const { title, description, changes } = action.view;
      if (!changes.length) throw new Error("没有可供核对的修改，请在设置页直接检查并保存。");
      const diff = [title, ...(description && !undo ? [description] : []), ...changes].join("\n");
      return confirm(undo ? "settings_undo" : "settings_apply", settingsFingerprint(action), diff);
    },
  };
}
export type ConfirmDecision = NonNullable<ReturnType<typeof settingsOwner>>["confirm"];
