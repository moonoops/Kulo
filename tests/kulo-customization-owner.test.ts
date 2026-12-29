import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { desktopReviewOwner } from "../packages/hub/src/customization-owner.js";
import { useTempDir, writeFile } from "./helpers/temp-env.js";

const verify = vi.hoisted(() => vi.fn());
vi.mock("@kulo/recovery", async original => ({
  ...await original<typeof import("@kulo/recovery")>(), verifyMacApplication: verify,
}));

describe.runIf(process.platform === "darwin")("Web review in the installed Mac shell", () => {
  const scope = { operation: "validate" as const, baseReleaseId: "base", baseHash: "b".repeat(64), sourceDigest: "a".repeat(64) };
  const artifact = { releaseId: "candidate", hash: "d".repeat(64), checks: ["build"], manifestDigest: "e".repeat(64) };
  const diff = "--- old\n+++ new\n-灰色\n+蓝色\n";
  const signal = new AbortController().signal;

  function host() {
    const bundle = join(useTempDir(), "Kulo.app");
    const app = join(bundle, "Contents/Resources/app"), runtime = join(bundle, "Contents/Resources/runtime");
    const helper = join(runtime, "kulo-owner-auth"), node = join(runtime, "node");
    // Synthetic executable only. Never open the user's authentication dialog.
    writeFile(helper, `#!/bin/sh
set -eu
test "$(cat)" = "${diff.trimEnd()}"
if test "$1" = "--decision-review"; then
  test "$#" = 3
  test "$3" = "${scope.sourceDigest}"
  case "$2" in
    experiment|schedule|background|device_update) echo approved ;;
    adopt|rollback) echo cancelled ;;
    *) exit 1 ;;
  esac
  exit 0
fi
if test "$1" = "--settings-review"; then
  test "$#" = 3
  test "$3" = "${scope.sourceDigest}"
  case "$2" in
    settings_apply) echo approved ;;
    settings_undo) echo cancelled ;;
    *) exit 1 ;;
  esac
  exit 0
fi
test "$1" = "--web-review" || test "$1" = "--source-review"
test "$3" = "${scope.baseHash}"
test "$4" = "${scope.sourceDigest}"
case "$2" in
  trial|source_apply|source_restore) test "$#" = 4; test "$1" = "--source-review"; echo approved ;;
  validate) test "$#" = 4; test "$1" = "--web-review"; echo approved ;;
  apply|withdraw) test "$1" = "--web-review"; test "$#" = 5; test "$5" = "${artifact.hash}"; echo cancelled ;;
  *) exit 1 ;;
esac
`, 0o700);
    return { bundle, node, helper, owner: desktopReviewOwner(app, node) };
  }

  it("uses a freshly checked shell each time, with fixed arguments and plain diff on stdin", async () => {
    const { owner, bundle } = host();
    verify.mockReset().mockResolvedValue({});
    expect(await owner({ scope, diff }, signal)).toBe(true);
    for (const operation of ["apply", "withdraw"] as const)
      expect(await owner({ scope: { ...scope, operation, artifact }, diff }, signal)).toBe(false);
    expect(await owner({ scope: { ...scope, operation: "trial" }, diff }, signal)).toBe(true);
    for (const operation of ["source_apply", "source_restore"] as const)
      expect(await owner({ scope: { ...scope, operation }, diff }, signal)).toBe(true);
    expect(verify.mock.calls).toEqual(Array.from({ length: 6 }, () => [bundle]));
  });

  it("uses only the installed helper to authorize the exact settings change and undo", async () => {
    const { owner, helper } = host();
    verify.mockReset().mockResolvedValue({});
    const request = { diff, scope: { operation: "settings_apply" as const, sourceDigest: scope.sourceDigest } };
    expect(await owner(request, signal)).toBe(true);
    expect(await owner({ diff, scope: { ...request.scope, operation: "settings_undo" } }, signal)).toBe(false);
    expect(verify).toHaveBeenCalledTimes(2);
    writeFile(helper, "#!/bin/sh\ncat >/dev/null\necho unknown\n");
    await expect(owner(request, signal)).rejects.toThrow(/未更改设置/);
  });

  it("binds a separate owner response to the exact experiment, grant or policy decision", async () => {
    const { owner, helper } = host();
    verify.mockReset().mockResolvedValue({});
    for (const operation of ["experiment", "schedule", "adopt", "rollback", "background", "device_update"] as const) {
      expect(await owner({ scope: { operation, sourceDigest: scope.sourceDigest }, diff }, signal))
        .toBe(!["adopt", "rollback"].includes(operation));
    }
    expect(verify).toHaveBeenCalledTimes(6);
    writeFile(helper, "#!/bin/sh\ncat >/dev/null\necho unknown\n");
    await expect(owner({ scope: { operation: "experiment", sourceDigest: scope.sourceDigest }, diff }, signal))
      .rejects.toMatchObject({ code: "decision_owner_unavailable", status: 403 });
  });

  it("leaves the draft alone without the trusted shell and an exact receipt", async () => {
    const { node, owner, helper } = host();
    const unavailable = { code: "customization_owner_unavailable" };
    verify.mockReset().mockRejectedValueOnce(new Error("not a signed application"));
    await expect(owner({ scope, diff }, signal)).rejects.toMatchObject(unavailable);
    await expect(desktopReviewOwner(join(useTempDir(), "candidate"), node)({ scope, diff }, signal)).rejects.toMatchObject(unavailable);
    writeFile(helper, "#!/bin/sh\ncat >/dev/null\necho approved; echo cancelled\n");
    await expect(owner({ scope, diff }, signal)).rejects.toMatchObject(unavailable);
  });
});
