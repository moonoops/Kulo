import { timingSafeEqual } from "node:crypto";
import type { WebSocket } from "ws";

export interface DeviceConnectionLeaseOptions {
  mode?: "replace" | "staged";
  ttlMs?: number;
}

export function sameToken(actual: unknown, expected: unknown): boolean {
  if (typeof actual !== "string" || typeof expected !== "string" || !actual || !expected) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export function isConnectionLease(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/\s/.test(value);
}

interface LeaseState {
  // A connected legacy peer can have an active route without a lease token.
  active?: { connectionLease?: string };
  staged?: { lease: string; expiresAt: number };
}

export class BridgeConnectionLeases {
  readonly #devices = new Map<string, LeaseState>();

  issue(envId: string, lease: string, options: DeviceConnectionLeaseOptions, peer?: { connectionLease?: string }): void {
    if (typeof envId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(envId) || !isConnectionLease(lease)) {
      throw new Error("Invalid device connection lease");
    }
    const mode = options.mode ?? "replace";
    if (mode === "replace") {
      this.#devices.set(envId, { active: { connectionLease: lease } });
      return;
    }
    if (mode !== "staged") throw new Error("Invalid device connection lease mode");
    const ttlMs = options.ttlMs ?? 60_000;
    const expiresAt = Date.now() + ttlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || !Number.isSafeInteger(expiresAt)) throw new Error("Invalid staged lease TTL");
    const previous = this.#devices.get(envId);
    const active = previous ? previous.active : peer && { connectionLease: peer.connectionLease };
    this.#devices.set(envId, { active, staged: { lease, expiresAt } });
  }

  acceptsActive(envId: string, lease?: string): boolean {
    const state = this.#devices.get(envId);
    if (!state) return true;
    if (!state.active) return false;
    return state.active.connectionLease === undefined ? lease === undefined : sameToken(lease, state.active.connectionLease);
  }

  registration(envId: string, lease?: string): "active" | "staged" | undefined {
    const state = this.#devices.get(envId);
    if (state?.staged && Date.now() >= state.staged.expiresAt) delete state.staged;
    if (this.acceptsActive(envId, lease)) return "active";
    if (state?.staged && sameToken(lease, state.staged.lease)) return "staged";
  }

  acknowledgeHandoff(envId: string, lease: string | undefined, ws: WebSocket, acknowledge: () => void): boolean {
    if (ws.readyState !== ws.OPEN) return false;
    const registration = this.registration(envId, lease);
    if (!registration) {
      ws.close(4009, "Stale connection lease");
      return false;
    }
    const state = this.#devices.get(envId);
    // Queue the acknowledgement and commit on the same event-loop turn, before retiring the old socket.
    try {
      acknowledge();
    } catch {
      ws.close(1011, "Registration acknowledgement failed");
      return false;
    }
    if (ws.readyState !== ws.OPEN) return false;
    if (state !== this.#devices.get(envId) || this.registration(envId, lease) !== registration) {
      ws.close(4009, "Stale connection lease");
      return false;
    }
    if (registration === "staged") this.#devices.set(envId, { active: { connectionLease: lease } });
    return true;
  }

  delete(envId: string): void {
    this.#devices.delete(envId);
  }

  clear(): void {
    this.#devices.clear();
  }
}
