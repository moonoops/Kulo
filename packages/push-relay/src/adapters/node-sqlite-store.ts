// SPDX-License-Identifier: Apache-2.0
import { checkStateTime } from "@kulo/edge-core";
import { BaseSqliteAttestStore } from "@kulo/edge-core/node";
import type { RelayAttestStateStore } from "../core/handler.js";
import type { RelayBundleId, RelayEnv, RelayPlatform } from "../core/schema.js";

const EXTRA_SCHEMA = `
  CREATE TABLE IF NOT EXISTS revoked_grants (grant_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS revoked_grant_expiry ON revoked_grants(expires_at);
`;

export class NodeSqliteRelayStateStore
  extends BaseSqliteAttestStore<RelayEnv, RelayPlatform, RelayBundleId>
  implements RelayAttestStateStore {
  readonly #ext;

  constructor(path: string) {
    super(path, EXTRA_SCHEMA, ["challenges", "revoked_grants", "rate_limits"]);
    this.#ext = {
      revoked: this.db.prepare("SELECT expires_at FROM revoked_grants WHERE grant_key = ?"),
      removeExpiredGrant: this.db.prepare("DELETE FROM revoked_grants WHERE grant_key = ? AND expires_at <= ?"),
      revoke: this.db.prepare(`INSERT INTO revoked_grants(grant_key, expires_at) VALUES (?, ?)
        ON CONFLICT(grant_key) DO UPDATE SET expires_at = excluded.expires_at
        WHERE revoked_grants.expires_at < excluded.expires_at`),
    };
  }

  async isGrantRevoked(grantKey: string, now: number): Promise<boolean> {
    checkStateTime(now);
    const row = this.#ext.revoked.get(grantKey);
    if (!row) return false;
    if ((row.expires_at as number) > now) return true;
    return this.transaction(() => {
      this.#ext.removeExpiredGrant.run(grantKey, now);
      return this.#ext.revoked.get(grantKey) !== undefined;
    }, now);
  }

  async revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void> {
    this.transaction(() => {
      checkStateTime(expiresAt);
      if (expiresAt > now) this.#ext.revoke.run(grantKey, expiresAt);
    }, now);
  }
}
