// SPDX-License-Identifier: Apache-2.0
import { BaseSqliteAttestStore } from "@kulo/edge-core/node";
import type { BridgeAuthStateStore } from "../core/handler.js";

/** SQLite-backed challenge & rate-limit store for standalone Node 22 deployments. */
export class NodeSqliteBridgeAuthStore extends BaseSqliteAttestStore implements BridgeAuthStateStore {
  constructor(databasePath: string) {
    super(databasePath, "", ["challenges", "rate_limits"]);
  }
}
