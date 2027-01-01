import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@kulo\/env\/local-instance$/, replacement: path.join(rootDir, "packages/env/src/local-instance.ts") },
      { find: /^@kulo\/hub\/cluster-lifecycle$/, replacement: path.join(rootDir, "packages/hub/src/cluster-lifecycle.ts") },
      { find: /^@kulo\/hub\/muse-ble$/, replacement: path.join(rootDir, "packages/hub/src/muse-ble.ts") },
      { find: /^@kulo\/edge-core\/test-fixtures$/, replacement: path.join(rootDir, "packages/edge-core/test/fixtures.ts") },
      { find: /^@kulo\/edge-core\/node$/, replacement: path.join(rootDir, "packages/edge-core/src/node/index.ts") },
      { find: /^@kulo\/edge-core$/, replacement: path.join(rootDir, "packages/edge-core/src/index.ts") },
      { find: "@kulo/protocol", replacement: path.join(rootDir, "packages/protocol/src/index.ts") },
      { find: "@kulo/push-relay", replacement: path.join(rootDir, "packages/push-relay/src/index.ts") },
      { find: "@kulo/p2p-signal", replacement: path.join(rootDir, "packages/p2p-signal/src/index.ts") },
      { find: "@kulo/bridge-relay", replacement: path.join(rootDir, "packages/bridge-relay/src/index.ts") },
      { find: "@kulo/recovery", replacement: path.join(rootDir, "packages/recovery/src/index.ts") },
      { find: "@kulo/env", replacement: path.join(rootDir, "packages/env/src/index.ts") },
      { find: "@kulo/hub", replacement: path.join(rootDir, "packages/hub/src/index.ts") },
      { find: "@kulo/cli", replacement: path.join(rootDir, "packages/cli/src/index.ts") },
    ],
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
