import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { SETTINGS_OWNER_REVIEW_TIMEOUT_MS } from "@kulo/protocol";
import { verifyMacApplication } from "@kulo/recovery";
import { KuloHttpError } from "./core/errors.js";
import type { CustomizationScope } from "./customization-review.js";
import { CustomizationError } from "./customization-source.js";

export type AuthorizeReview = (review: { scope: CustomizationScope; diff: string }, signal: AbortSignal) => Promise<boolean>;
const run = promisify(execFile);

// The installed shell owns this prompt. Never resolve an executable from
// the current Web release, its staging directory or a model-supplied path.
export type DecisionOperation = "experiment" | "schedule" | "adopt" | "rollback" | "background" | "device_update";
export type SettingsScope = { operation: "settings_apply" | "settings_undo" | DecisionOperation; sourceDigest: string };
type ReviewScope = CustomizationScope | SettingsScope | { operation: "trial" | "source_apply" | "source_restore"; baseHash: string; sourceDigest: string };
export function desktopReviewOwner(trustedRoot: string, nodePath: string): (
  review: { scope: ReviewScope; diff: string }, signal: AbortSignal,
) => Promise<boolean> {
  return async ({ scope, diff }, signal) => {
    const bundle = resolve(trustedRoot, "../../..");
    const resources = join(bundle, "Contents/Resources"), runtime = join(resources, "runtime");
    const helper = join(runtime, "kulo-owner-auth");
    const decision = !("baseHash" in scope);
    const settings = scope.operation === "settings_apply" || scope.operation === "settings_undo";
    const hashes = decision ? [scope.sourceDigest] : [scope.baseHash, scope.sourceDigest];
    if (scope.operation === "apply" || scope.operation === "withdraw") hashes.push(scope.artifact?.hash ?? "");
    try {
      if (process.platform === "darwin" && trustedRoot === join(resources, "app")
          && nodePath === join(runtime, "node") && await realpath(helper) === helper
          && hashes.every(h => /^[a-f0-9]{64}$/.test(h))) {
        await verifyMacApplication(bundle);
        signal.throwIfAborted();
        // Multiple arguments make older, update-only helpers fail closed.
        // Keep the diff out of the process list and out of the environment.
        const mode = decision ? (settings ? "--settings-review" : "--decision-review") :
          scope.operation === "validate" || scope.operation === "apply" || scope.operation === "withdraw" ? "--web-review" : "--source-review";
        const request = run(helper, [mode, scope.operation, ...hashes], {
          signal, timeout: SETTINGS_OWNER_REVIEW_TIMEOUT_MS, maxBuffer: 1024, cwd: "/", env: { PATH: "/usr/bin:/bin" },
        });
        const [{ stdout }] = await Promise.all([request, pipeline([Buffer.from(diff)], request.child.stdin!)]);
        if (stdout === "approved\n") return true;
        if (stdout === "cancelled\n") return false;
      }
    } catch {
      signal.throwIfAborted();
      // Never include child output or source text in an authorization error.
    }
    if (settings) throw new KuloHttpError(403, "settings_owner_unavailable", "无法在运行 Kulo 的 Mac 上核对这次修改，未更改设置。可在设置页直接核对并保存。");
    if (decision) throw new KuloHttpError(403, "decision_owner_unavailable", "无法在运行 Kulo 的 Mac 上核对本人，本次操作未执行。");
    throw new CustomizationError("customization_owner_unavailable", "无法在运行 Kulo 的 Mac 上核对改动。本次未执行，已保留副本。", 403);
  };
}
