import type { RecoveryInspection, RecoveryReleaseRecord } from "@kulo/protocol";
import { releaseId } from "./manifest.js";

const kinds = new Set([
  "fallback-unavailable", "release-staged", "launch-interrupted", "launch-started", "launch-ready",
  "launch-failed", "offline-rollback", "history-cleanup-prepared", "activation-blocked", "desktop-restored", "desktop-preserved", "customization-withdrawn",
]);

function event(value: unknown) {
  if (!value || typeof value !== "object") return [];
  const { at, kind, releaseId: id } = value as Record<string, unknown>;
  if (typeof kind !== "string" || !kinds.has(kind) || typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) return [];
  try { return [{ at, kind, ...(id === undefined ? {} : { releaseId: releaseId(id) }) }]; }
  catch { return []; }
}

// Local inspect is for the owner. A transferable report excludes paths, arbitrary strings,
// error details, process identifiers, manifest metadata, file lists and unrecognised events.
export function recoveryDiagnostics(info: RecoveryInspection, events: unknown[], exportedAt: number) {
  function release(r: RecoveryReleaseRecord | null) {
    return r && {
      id: r.id, managed: r.managed, status: r.status, bytes: r.bytes, registeredAt: r.registeredAt,
      startupInterruptions: r.startupInterruptions, dataVersion: r.manifest.dataVersion,
      nodeMajor: r.manifest.nodeMajor, protocolVersion: r.manifest.protocolVersion,
    };
  }
  const tx = info.transaction;
  return {
    formatVersion: 1, exportedAt,
    inspection: {
      dataFormat: info.dataFormat,
      initialized: info.initialized, current: release(info.current), pending: release(info.pending),
      baseline: release(info.baseline), history: info.history.map(release), releases: info.releases.map(release),
      warningCount: info.warnings.length, storage: { managedBytes: info.storage.managedBytes, budgetBytes: info.storage.budgetBytes },
      transaction: tx && { from: tx.from, target: tx.target, phase: tx.phase, startedAt: tx.startedAt, finishedAt: tx.finishedAt },
    },
    events: events.flatMap(event),
  };
}
