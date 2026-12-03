import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@kulo/protocol": path.join(rootDir, "packages/protocol/src/index.ts"),
      "@kulo/push-relay": path.join(rootDir, "packages/push-relay/src/index.ts"),
      "@kulo/p2p-signal": path.join(rootDir, "packages/p2p-signal/src/index.ts"),
      "@kulo/recovery": path.join(rootDir, "packages/recovery/src/index.ts"),
      "@kulo/env": path.join(rootDir, "packages/env/src/index.ts"),
      "@kulo/hub": path.join(rootDir, "packages/hub/src/index.ts"),
      "@kulo/cli": path.join(rootDir, "packages/cli/src/index.ts"),
    },
  },
  test: {
    include: [
      "tests/**/*.test.{ts,tsx}",
      "packages/*/test/**/*.test.{ts,tsx}",
      "packages/*/src/**/*.test.{ts,tsx}",
    ],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
