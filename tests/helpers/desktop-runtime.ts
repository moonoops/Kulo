import { createHash } from "node:crypto";
import { runDesktopRuntime } from "../../packages/desktop/src/runtime.js";

// The real forked runtime, with a reproducible synthetic system keystore for reopen tests.
const fixture = process.argv.includes("--fresh-test-store") ? "fresh-desktop-fixture" : "desktop-fixture";
await runDesktopRuntime({
  keyStore: {
    async getOrCreateKey(namespace) {
      return createHash("sha256").update(fixture).update(namespace).digest();
    },
  },
});
