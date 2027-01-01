import fs from "node:fs";
import { join } from "node:path";
import type { RecoveryDataFormat, RecoveryReleaseIdentity } from "@kulo/protocol";
import { asObj, isPlainDir, isPlainFile, readJson, safeInt } from "./manifest.js";

type Marker = { version: number; preparedAt: number; backupFile?: string };

// Some signed releases used the same document schema with incompatible SQLite
// storage. Without a storage declaration only an identical payload is proven.
export function compatibleDesktopStorage(a: RecoveryReleaseIdentity, b: RecoveryReleaseIdentity) {
  return a.dataVersion === b.dataVersion && a.storageFormat === b.storageFormat &&
    (a.storageFormat !== undefined || a.artifactHash === b.artifactHash);
}

type ReadResult = { kind: "absent" } | { kind: "invalid" } | { kind: "newer"; version: number }
  | { kind: "present"; marker: Marker };

// The offline tool and the Hub must agree on the same marker before either
// changes anything. Never return the parser's error or untrusted file contents.
export function readStateMarker(dir: string, supported: number): ReadResult {
  try {
    const file = join(dir, "state-version.json");
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return { kind: "absent" };
    if (!isPlainFile(st) || st.nlink !== 1) return { kind: "invalid" };
    const raw = asObj(readJson(file, 4096));
    const version = safeInt(raw.version, 1);
    if (version > supported) return { kind: "newer", version };
    const preparedAt = safeInt(raw.preparedAt);
    const backupFile = raw.backupFile;
    if (backupFile === undefined) return { kind: "present", marker: { version, preparedAt } };
    // Older valid markers retain the name of the backup made on that
    // migration. Recognizing a path never authorizes an older writer.
    if (typeof backupFile !== "string" || ![2, 3, supported].some(v => v <= version && backupFile === `backups/kulo-before-state-v${v}.sqlite`)) {
      return { kind: "invalid" };
    }
    return { kind: "present", marker: { version, preparedAt, backupFile } };
  } catch { return { kind: "invalid" }; }
}

// Owner locks may be created by the rescue operation itself. A secondary
// database or surviving journal is enough to rule out a fresh installation.
function hasState(dir: string) {
  return fs.readdirSync(dir).some(name =>
    (/\.sqlite(?:-wal|-shm|-journal)?$/.test(name) && !/^(?:hub-owner|kulo-runtime-owner|tool-archive)\.sqlite(?:-|$)/.test(name))
    || name === "backups" || name === "uploads" || name === "attachments")
    || !!fs.lstatSync(join(dir, ".secure/data-key.json"), { throwIfNoEntry: false });
}

export function inspectDataFormat(dataDir: string, hostVersion: number): RecoveryDataFormat {
  const dir = join(dataDir, "hub");
  try {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return { status: "uninitialized", hostVersion };
    if (!isPlainDir(st)) return { status: "invalid", hostVersion };
    const result = readStateMarker(dir, hostVersion);
    if (result.kind === "absent") return { status: hasState(dir) ? "missing" : "uninitialized", hostVersion };
    if (result.kind === "invalid") return { status: "invalid", hostVersion };
    const diskVersion = result.kind === "newer" ? result.version : result.marker.version;
    return { status: diskVersion === hostVersion ? "matched" : "incompatible", diskVersion, hostVersion };
  } catch { return { status: "invalid", hostVersion }; }
}

export function allowsLaunch(format: RecoveryDataFormat) {
  return format.status === "matched" || format.status === "uninitialized";
}

// The Hub owns decryption, backup and marker replacement. The desktop only
// recognizes an existing protection record, without reading any key material.
export function canUnlockForUpgrade(dataDir: string, format: RecoveryDataFormat, from: number) {
  if (format.hostVersion !== 4 || format.status !== "incompatible" || format.diskVersion !== from ||
      (from !== 2 && from !== 3)) return false;
  const dir = join(dataDir, "hub", ".secure");
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st || !isPlainDir(st)) return false;
  const key = fs.lstatSync(join(dir, "data-key.json"), { throwIfNoEntry: false });
  return !!key && isPlainFile(key) && key.nlink === 1 && key.size > 0 && key.size < 2048;
}

export function repairAdvice(format: RecoveryDataFormat) {
  const reason = format.status === "incompatible"
    ? `现有数据格式 ${format.diskVersion} 与宿主写入格式 ${format.hostVersion} 不兼容。`
    : `已有数据的版本标记${format.status === "missing" ? "缺失" : "无法验证"}。`;
  return reason + "请保留完整数据目录和独立备份。先在副本上用最后写入数据的版本或兼容的新版本检查和修复，确认新增记录与撤销仍有效。请勿手改版本号或用旧备份覆盖原数据。";
}
