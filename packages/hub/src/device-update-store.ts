import * as fs from "node:fs";
import { join } from "node:path";
import * as P from "@kulo/protocol";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";

const FORMAT_VERSION = 1;
const RECEIPTS_DIR = "device-update-receipts";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RECORD_KEYS = new Set(["startedAt", "version", "archiveSha256", "restartingAt", "receipt", "macHealth"]);
const STORED_KEYS = new Set(["format", ...RECORD_KEYS]);

/**
 * Pending desktop or headless update receipt persisted across Hub restarts for
 * status reconciliation only (never authority to run updates, and never stores
 * commands, URLs, credentials, device identifiers, raw errors, or approvals).
 */
export interface PendingDeviceUpdate {
  startedAt: number;
  version?: string;
  archiveSha256?: string;
  restartingAt?: number;
  receipt?: P.HeadlessReleaseReceipt;
  macHealth?: P.KuloMacReleaseHealth;
}

function invalidRecord(): Error {
  return new Error("Invalid device update record");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafePositiveTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isLowerSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value);
}

function resolveReceiptPath(stateDir: string, scope: string): string {
  if (typeof stateDir !== "string" || stateDir.trim().length === 0 || stateDir.includes("\0")) {
    throw new Error("Invalid device update state directory");
  }
  if (!isLowerSha256(scope)) throw new Error("Invalid device update scope");
  return join(stateDir, RECEIPTS_DIR, `${scope}.json`);
}

function sanitizePendingDeviceUpdate(raw: unknown, requireFormat: boolean): PendingDeviceUpdate {
  if (!isPlainObject(raw)) throw invalidRecord();
  const allowedKeys = requireFormat ? STORED_KEYS : RECORD_KEYS;
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) throw invalidRecord();
  }
  if (requireFormat && raw.format !== FORMAT_VERSION) throw invalidRecord();

  const { startedAt, version, archiveSha256, restartingAt, receipt } = raw;
  if (!isSafePositiveTimestamp(startedAt)) throw invalidRecord();
  const out: PendingDeviceUpdate = { startedAt };

  if (version !== undefined) {
    if (typeof version !== "string" || version !== version.trim() || P.parseReleaseSemver(version) === null) {
      throw invalidRecord();
    }
    out.version = version;
  }

  if (archiveSha256 !== undefined) {
    if (out.version === undefined || !isLowerSha256(archiveSha256)) throw invalidRecord();
    out.archiveSha256 = archiveSha256;
  }

  if (restartingAt !== undefined) {
    if (!isSafePositiveTimestamp(restartingAt)) throw invalidRecord();
    out.restartingAt = restartingAt;
  }

  if (receipt !== undefined) {
    if (
      out.restartingAt === undefined || out.version === undefined ||
      out.archiveSha256 === undefined || !P.isHeadlessReleaseReceipt(receipt)
    ) {
      throw invalidRecord();
    }
    const cleanReceipt: P.HeadlessReleaseReceipt = {
      archiveSha256: receipt.archiveSha256,
      runtimeSha256: receipt.runtimeSha256,
    };
    if (cleanReceipt.archiveSha256 !== out.archiveSha256 || !isLowerSha256(cleanReceipt.runtimeSha256)) {
      throw invalidRecord();
    }
    out.receipt = cleanReceipt;
  }

  if (raw.macHealth !== undefined) {
    if (archiveSha256 !== undefined || receipt !== undefined || !P.isMacReleaseHealth(raw.macHealth, version)) throw invalidRecord();
    out.macHealth = raw.macHealth;
  }

  return out;
}

// Atomically retire a confirmed handoff. The single previous receipt is only
// read for diagnostics; older Hubs and update recovery only read the active path.
export function retainVerifiedHandoff(stateDir: string, scope: string): void {
  const file = resolveReceiptPath(stateDir, scope);
  fs.renameSync(file, file + ".verified");
}

export function readDeviceUpdateRecord(stateDir: string, scope: string, kind: "pending" | "verified" = "pending"): PendingDeviceUpdate | undefined {
  const file = resolveReceiptPath(stateDir, scope);
  const raw = readJsonFile<unknown>(kind === "verified" ? file + ".verified" : file, { noFollow: true });
  if (raw === undefined) return undefined;
  return sanitizePendingDeviceUpdate(raw, true);
}

export function writeDeviceUpdateRecord(stateDir: string, scope: string, record?: PendingDeviceUpdate): void {
  const file = resolveReceiptPath(stateDir, scope);
  if (record === undefined) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    return;
  }
  const sanitized = sanitizePendingDeviceUpdate(record, false);
  writeJsonFileAtomic(file, { format: FORMAT_VERSION, ...sanitized });
}
