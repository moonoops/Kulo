/** Signed online release feed contracts, SemVer comparison, and desktop updater status types. */

export const KULO_UPDATE_TARGETS = [
  "darwin-arm64-app-zip",
  "darwin-arm64-dmg",
  "linux-x64-appimage",
  "linux-arm64-appimage",
  "linux-x64-deb",
  "linux-arm64-deb",
  "linux-x64-runtime",
  "linux-arm64-runtime",
  "win32-x64-nsis",
] as const;

export type KuloUpdateTarget = (typeof KULO_UPDATE_TARGETS)[number];
export type KuloReleasePlatform = "darwin" | "linux" | "win32";
export type KuloReleaseArch = "arm64" | "x64";
export type KuloReleaseArtifactKind = "app-zip" | "dmg" | "appimage" | "deb" | "headless-runtime" | "nsis";
export type KuloUpdateInstallKind =
  | "mac-bundle"
  | "linux-appimage"
  | "linux-deb"
  | "win-nsis"
  | "headless-runtime"
  | "unsupported";

export type KuloMacReleaseHealth = {
  formatVersion: 1;
  version: string;
  archiveSha256: string;
  inventoryHash: string;
};

export interface KuloReleaseArtifact {
  target: KuloUpdateTarget;
  platform: KuloReleasePlatform;
  arch: KuloReleaseArch;
  kind: KuloReleaseArtifactKind;
  name: string;
  size: number;
  sha256: string;
  urls?: string[];
  macHealth?: KuloMacReleaseHealth;
}

export interface KuloReleaseFeed {
  formatVersion: 1;
  version: string;
  tag: string;
  publishedAt: string;
  minDataVersion?: number;
  notes?: string;
  artifacts: KuloReleaseArtifact[];
}

export interface KuloReleaseSignatureEnvelope {
  formatVersion: 1;
  keyId: string;
  signature: string;
}

export type KuloDesktopUpdateState =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "verifying"
  | "ready"
  | "applying"
  | "up-to-date"
  | "unconfigured"
  | "error";

export interface KuloDesktopUpdateStatus {
  state: KuloDesktopUpdateState;
  currentVersion: string;
  availableVersion?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  releaseNotes?: string;
  publishedAt?: string;
  checkedAt?: number;
  installKind?: KuloUpdateInstallKind;
  canAutoApply: boolean;
  error?: string;
}

export interface ParsedReleaseSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
}

const TARGET_SET = new Set<string>(KULO_UPDATE_TARGETS);
const PLAT_SET = new Set<string>(["darwin", "linux", "win32"]);
const ARCH_SET = new Set<string>(["arm64", "x64"]);
const KIND_SET = new Set<string>(["app-zip", "dmg", "appimage", "deb", "headless-runtime", "nsis"]);
const ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]{1,160}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const KEY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const ED25519_SIG_B64_RE = /^[A-Za-z0-9+/]{86}==$/;
const MAX_FEED_ARTIFACTS = 32;
const MAX_ARTIFACT_URLS = 8;
const MAX_ARTIFACT_BYTES = 4 * 1024 ** 3;
const MAX_NOTES_LEN = 16 * 1024;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** Parse a strict SemVer version (optional leading `v`). Returns null when invalid. */
export function parseReleaseSemver(raw: string): ParsedReleaseSemver | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const m = SEMVER_RE.exec(trimmed);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const prerelease = m[4] ? m[4].split(".") : [];
  for (const part of prerelease) {
    if (/^\d+$/.test(part) && part.length > 1 && part.startsWith("0")) return null;
  }
  return { major, minor, patch, prerelease };
}

/** Compare two SemVer strings: returns >0 if a > b, <0 if a < b, 0 if equal. Throws on invalid input. */
export function compareReleaseSemver(a: string, b: string): number {
  const pa = parseReleaseSemver(a);
  const pb = parseReleaseSemver(b);
  if (!pa || !pb) throw new Error(`无效的版本号：${!pa ? a : b}`);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return BigInt(ai) < BigInt(bi) ? -1 : 1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function isSafeUpdateUrl(value: unknown, opts: { allowLocalHttp?: boolean } = {}): value is string {
  if (typeof value !== "string" || !value || value.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (opts.allowLocalHttp && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]")) {
    return true;
  }
  return false;
}

export function validateReleaseSignatureEnvelope(raw: unknown): KuloReleaseSignatureEnvelope {
  if (!isPlainRecord(raw)) throw new Error("更新签名信封无效。");
  if (raw.formatVersion !== 1 || typeof raw.keyId !== "string" || !KEY_ID_RE.test(raw.keyId)) {
    throw new Error("更新签名标识无效。");
  }
  if (typeof raw.signature !== "string" || !ED25519_SIG_B64_RE.test(raw.signature)) {
    throw new Error("更新签名格式无效。");
  }
  return { formatVersion: 1, keyId: raw.keyId, signature: raw.signature };
}

export function isReleaseInventoryHash(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

/** A pre-release trial is evidence for one signed archive. It does not authorize installation. */
export function isMacReleaseHealth(value: unknown, version: unknown): value is KuloMacReleaseHealth {
  return isPlainRecord(value) && Object.keys(value).length === 4 &&
    ["formatVersion", "version", "archiveSha256", "inventoryHash"].every(k => Object.hasOwn(value, k)) &&
    value.formatVersion === 1 && value.version === version && typeof version === "string" &&
    !!parseReleaseSemver(version) && !version.startsWith("v") &&
    typeof value.archiveSha256 === "string" && SHA256_RE.test(value.archiveSha256) && isReleaseInventoryHash(value.inventoryHash);
}

export function validateMacReleaseHealth(value: unknown, version: string, sha256: string): KuloMacReleaseHealth {
  if (!isMacReleaseHealth(value, version) || value.archiveSha256 !== sha256) {
    throw new Error("未找到与此 macOS 更新包匹配的对话验证结果。");
  }
  return { formatVersion: 1, version, archiveSha256: sha256, inventoryHash: value.inventoryHash };
}

export function validateReleaseFeed(raw: unknown, opts: { allowLocalHttp?: boolean } = {}): KuloReleaseFeed {
  if (!isPlainRecord(raw)) throw new Error("更新清单无效。");
  if (raw.formatVersion !== 1) throw new Error("不支持的更新清单版本。");
  if (typeof raw.version !== "string" || !parseReleaseSemver(raw.version)) throw new Error("更新清单版本号无效。");
  const normalizedVersion = raw.version.trim().replace(/^v/, "");
  if (typeof raw.tag !== "string" || !raw.tag.trim() || raw.tag.length > 120 || /[\x00-\x1f\x7f\\/\s]/.test(raw.tag)) {
    throw new Error("更新清单标签无效。");
  }
  if (typeof raw.publishedAt !== "string" || Number.isNaN(Date.parse(raw.publishedAt))) {
    throw new Error("更新清单发布时间无效。");
  }
  if (raw.minDataVersion !== undefined && (typeof raw.minDataVersion !== "number" || !Number.isSafeInteger(raw.minDataVersion) || raw.minDataVersion < 1)) {
    throw new Error("更新清单数据版本要求无效。");
  }
  if (raw.notes !== undefined && (typeof raw.notes !== "string" || raw.notes.length > MAX_NOTES_LEN)) {
    throw new Error("更新说明无效。");
  }
  if (!Array.isArray(raw.artifacts) || raw.artifacts.length === 0 || raw.artifacts.length > MAX_FEED_ARTIFACTS) {
    throw new Error("更新清单制品列表无效。");
  }
  const seenTargets = new Set<string>();
  const artifacts: KuloReleaseArtifact[] = raw.artifacts.map((item) => {
    if (!isPlainRecord(item)) throw new Error("更新制品记录无效。");
    if (typeof item.target !== "string" || !TARGET_SET.has(item.target)) throw new Error("更新制品目标不受支持。");
    if (seenTargets.has(item.target)) throw new Error("更新清单包含重复目标。");
    seenTargets.add(item.target);
    if (typeof item.platform !== "string" || !PLAT_SET.has(item.platform)) throw new Error("更新制品平台无效。");
    if (typeof item.arch !== "string" || !ARCH_SET.has(item.arch)) throw new Error("更新制品架构无效。");
    if (typeof item.kind !== "string" || !KIND_SET.has(item.kind)) throw new Error("更新制品类型无效。");
    if (
      typeof item.name !== "string" || !ARTIFACT_NAME_RE.test(item.name) ||
      item.name === "." || item.name === ".." || item.name.includes("..")
    ) {
      throw new Error("更新制品文件名无效。");
    }
    if (typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > MAX_ARTIFACT_BYTES) {
      throw new Error("更新制品大小无效。");
    }
    if (typeof item.sha256 !== "string" || !SHA256_RE.test(item.sha256)) {
      throw new Error("更新制品摘要无效。");
    }
    let urls: string[] | undefined;
    if (item.urls !== undefined) {
      if (!Array.isArray(item.urls) || item.urls.length > MAX_ARTIFACT_URLS) throw new Error("更新制品下载地址无效。");
      urls = item.urls.map((u) => {
        if (!isSafeUpdateUrl(u, opts)) throw new Error("更新制品下载地址不安全。");
        return u;
      });
    }
    let macHealth: KuloMacReleaseHealth | undefined;
    if (item.macHealth !== undefined) {
      if (
        item.target !== "darwin-arm64-app-zip" ||
        item.platform !== "darwin" ||
        item.arch !== "arm64" ||
        item.kind !== "app-zip"
      ) {
        throw new Error("仅 macOS arm64 更新压缩包允许包含发布健康证明。");
      }
      macHealth = validateMacReleaseHealth(item.macHealth, normalizedVersion, item.sha256);
    }
    return {
      target: item.target as KuloUpdateTarget,
      platform: item.platform as KuloReleasePlatform,
      arch: item.arch as KuloReleaseArch,
      kind: item.kind as KuloReleaseArtifactKind,
      name: item.name,
      size: item.size,
      sha256: item.sha256,
      ...(urls && urls.length > 0 ? { urls } : {}),
      ...(macHealth ? { macHealth } : {}),
    };
  });
  return {
    formatVersion: 1,
    version: normalizedVersion,
    tag: raw.tag.trim(),
    publishedAt: raw.publishedAt,
    ...(raw.minDataVersion !== undefined ? { minDataVersion: raw.minDataVersion } : {}),
    ...(raw.notes !== undefined ? { notes: raw.notes } : {}),
    artifacts,
  };
}

// --- Remote Device Version & Upgrade Protocol ---

export const DEVICE_UPDATE_MODES = ["desktop", "headless-runtime", "peer-bundle", "git-checkout", "unknown"] as const;
export type DeviceUpdateMode = (typeof DEVICE_UPDATE_MODES)[number];
const DEVICE_UPDATE_MODE_SET = new Set<string>(DEVICE_UPDATE_MODES);
export const isDeviceUpdateMode = (v: unknown): v is DeviceUpdateMode =>
  typeof v === "string" && DEVICE_UPDATE_MODE_SET.has(v);

export type DeviceRemoteUpdatePhase =
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "updating"
  | "restarting"
  | "up-to-date"
  | "error";

const REMOTE_UPDATE_REPORT_PHASES = new Set<string>([
  "checking",
  "downloading",
  "verifying",
  "updating",
  "restarting",
  "up-to-date",
  "error",
]);

export interface DeviceRemoteUpdateStatus {
  state: DeviceRemoteUpdatePhase;
  targetVersion?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  error?: string;
  updatedAt: number;
}

export interface HubLatestReleaseInfo {
  version: string;
  publishedAt?: string;
  checkedAt: number;
}

export type RemoteDeviceUpdateErrorCode =
  | "remote_tasks_running"
  | "update_unsupported"
  | "update_unconfigured"
  | "update_in_progress"
  | "update_failed";

const REMOTE_UPDATE_ERROR_CODES = new Set<string>([
  "remote_tasks_running",
  "update_unsupported",
  "update_unconfigured",
  "update_in_progress",
  "update_failed",
]);

export interface RemoteDeviceUpdateRequest {
  mode: "official" | "peer-bundle";
  expectedVersion?: string;
  expectedArchiveSha256?: string;
  expectedMacHealth?: KuloMacReleaseHealth;
  peerBundleSha256?: string;
  depsScriptSha256?: string;
  force?: boolean;
}

export interface RemoteDeviceUpdateResult {
  status: "accepted" | "up-to-date" | "failed";
  version?: string;
  targetVersion?: string;
  error?: string;
  errorCode?: RemoteDeviceUpdateErrorCode;
}

/** The downloaded release and the installed runtime measured on the same host. */
export interface HeadlessReleaseReceipt {
  archiveSha256: string;
  runtimeSha256: string;
}

export function isHeadlessReleaseReceipt(v: unknown): v is HeadlessReleaseReceipt {
  return isPlainRecord(v) && Object.keys(v).length === 2 &&
    typeof v.archiveSha256 === "string" && SHA256_RE.test(v.archiveSha256) &&
    typeof v.runtimeSha256 === "string" && SHA256_RE.test(v.runtimeSha256);
}

export interface RemoteDeviceUpdateStatusReport {
  state: Exclude<DeviceRemoteUpdatePhase, "idle">;
  targetVersion?: string;
  headlessReceipt?: HeadlessReleaseReceipt;
  macHealth?: KuloMacReleaseHealth;
  downloadedBytes?: number;
  totalBytes?: number;
  error?: string;
}

const MAX_REMOTE_ERR_LEN = 2000;
const MAX_REMOTE_VER_LEN = 64;
const ALLOWED_REQ_KEYS = new Set(["mode", "expectedVersion", "expectedArchiveSha256", "expectedMacHealth", "peerBundleSha256", "depsScriptSha256", "force"]);
const isOptSemver = (v: unknown) =>
  v === undefined || (typeof v === "string" && v.length > 0 && v.length <= MAX_REMOTE_VER_LEN && parseReleaseSemver(v) !== null);
const isOptSha256 = (v: unknown) => v === undefined || (typeof v === "string" && SHA256_RE.test(v));
const isOptSafeCount = (v: unknown) =>
  v === undefined || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_ARTIFACT_BYTES);
const isOptErrStr = (v: unknown) => v === undefined || (typeof v === "string" && v.length <= MAX_REMOTE_ERR_LEN);

export function isRemoteDeviceUpdateRequest(v: unknown): v is RemoteDeviceUpdateRequest {
  if (!isPlainRecord(v)) return false;
  for (const key of Object.keys(v)) if (!ALLOWED_REQ_KEYS.has(key)) return false;
  if (v.mode !== "official" && v.mode !== "peer-bundle") return false;
  if (!isOptSemver(v.expectedVersion)) return false;
  if (v.expectedArchiveSha256 !== undefined && (v.mode !== "official" || !v.expectedVersion || !isOptSha256(v.expectedArchiveSha256))) return false;
  if (v.expectedMacHealth !== undefined && (v.mode !== "official" || v.expectedArchiveSha256 !== undefined ||
      !isMacReleaseHealth(v.expectedMacHealth, v.expectedVersion))) return false;
  if (!isOptSha256(v.peerBundleSha256) || !isOptSha256(v.depsScriptSha256)) return false;
  if (v.force !== undefined && typeof v.force !== "boolean") return false;
  if (v.mode === "official" && (v.peerBundleSha256 !== undefined || v.depsScriptSha256 !== undefined)) return false;
  return true;
}

export function isRemoteDeviceUpdateResult(v: unknown): v is RemoteDeviceUpdateResult {
  if (!isPlainRecord(v)) return false;
  if (v.status !== "accepted" && v.status !== "up-to-date" && v.status !== "failed") return false;
  if (!isOptSemver(v.version) || !isOptSemver(v.targetVersion)) return false;
  if (!isOptErrStr(v.error)) return false;
  if (v.errorCode !== undefined && (typeof v.errorCode !== "string" || !REMOTE_UPDATE_ERROR_CODES.has(v.errorCode))) return false;
  return true;
}

export function isRemoteDeviceUpdateStatusReport(v: unknown): v is RemoteDeviceUpdateStatusReport {
  if (!isPlainRecord(v)) return false;
  if (typeof v.state !== "string" || !REMOTE_UPDATE_REPORT_PHASES.has(v.state)) return false;
  if (!isOptSemver(v.targetVersion)) return false;
  if (v.headlessReceipt !== undefined && (v.state !== "restarting" || !v.targetVersion || !isHeadlessReleaseReceipt(v.headlessReceipt))) return false;
  if (v.macHealth !== undefined && (v.state !== "restarting" || v.headlessReceipt !== undefined ||
      !isMacReleaseHealth(v.macHealth, v.targetVersion))) return false;
  if (!isOptSafeCount(v.downloadedBytes) || !isOptSafeCount(v.totalBytes)) return false;
  if (!isOptErrStr(v.error)) return false;
  return true;
}
