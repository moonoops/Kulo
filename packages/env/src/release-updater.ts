import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  compareReleaseSemver,
  isSafeUpdateUrl,
  validateReleaseFeed,
  validateReleaseSignatureEnvelope,
  type KuloReleaseArtifact,
  type KuloReleaseFeed,
  type KuloUpdateInstallKind,
  type KuloUpdateTarget,
} from "@kulo/protocol";
import { atomicReplaceFile } from "./platform-fs.js";

export const DEFAULT_MAC_TEAM_ID = "6R3VSV5MYW";
export const DEFAULT_RELEASE_FEED_URLS = [
  "https://releases.kulo.dev/latest.json",
  "https://github.com/moonoops/Kulo/releases/latest/download/latest.json",
] as const;

const MAX_FEED_BYTES = 2 * 1024 * 1024;
const MAX_SIG_BYTES = 16 * 1024;
const MAX_TRUST_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const KEY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const RAW_SIG_B64_RE = /^[A-Za-z0-9+/]{86}==$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface ReleaseUpdateTrustConfig {
  formatVersion: 1;
  keys: Record<string, string>;
  feedUrls: string[];
  macTeamId: string;
}

export interface ReleaseUpdateCheckResult {
  upToDate: boolean;
  currentVersion: string;
  target: KuloUpdateTarget;
  installKind: KuloUpdateInstallKind;
  feedUrl: string;
  feed: KuloReleaseFeed;
  artifact?: KuloReleaseArtifact;
  incompatibleReason?: string;
}

export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
}

export interface DownloadedReleaseArtifact {
  version: string;
  tag: string;
  target: KuloUpdateTarget;
  archivePath: string;
  artifact: KuloReleaseArtifact;
  reusedCache: boolean;
}

type WebReadable = import("node:stream/web").ReadableStream<Uint8Array>;

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function sha256File(filePath: string): Promise<{ size: number; sha256: string }> {
  const handle = await fsp.open(filePath, "r");
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error("更新文件类型无效。");
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return { size: st.size, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

function assertObj(v: unknown, msg: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(msg);
  return v as Record<string, unknown>;
}

/**
 * Load and verify `kulo-update-trust.json` from an installed application root.
 * When `kulo-release.json` exists, enforces SHA-256 match against the manifest entry.
 */
export async function loadReleaseUpdateTrust(
  appRoot: string,
  opts: { allowLocalHttp?: boolean } = {},
): Promise<ReleaseUpdateTrustConfig | null> {
  const trustPath = path.join(appRoot, "kulo-update-trust.json");
  let bytes: Buffer;
  try {
    const st = await fsp.lstat(trustPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_TRUST_BYTES) {
      throw new Error("更新信任配置文件无效。");
    }
    bytes = await fsp.readFile(trustPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }

  const manifestPath = path.join(appRoot, "kulo-release.json");
  if (existsSync(manifestPath)) {
    const rawManifest = assertObj(JSON.parse(await fsp.readFile(manifestPath, "utf8")), "版本清单无效。");
    const files = Array.isArray(rawManifest.files) ? rawManifest.files : [];
    const expected = files.find((e) => e && typeof e === "object" && (e as { path?: unknown }).path === "kulo-update-trust.json" && (e as { kind?: unknown }).kind === "file") as { sha256?: unknown } | undefined;
    if (!expected || expected.sha256 !== sha256Hex(bytes)) {
      throw new Error("更新信任配置与已验证制品不匹配。");
    }
  }

  const raw = assertObj(JSON.parse(bytes.toString("utf8")), "更新信任配置无效。");
  if (raw.formatVersion !== 1) throw new Error("更新信任配置版本不受支持。");
  const rawKeys = assertObj(raw.keys ?? {}, "更新信任公钥配置无效。");
  const keyEntries = Object.entries(rawKeys);
  if (keyEntries.length === 0 || keyEntries.length > 16) return null;

  const keys: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [id, pem] of keyEntries) {
    if (!KEY_ID_RE.test(id) || typeof pem !== "string" || pem.length > 8192) {
      throw new Error("更新信任公钥配置无效。");
    }
    const pub = createPublicKey(pem);
    if (pub.asymmetricKeyType !== "ed25519") throw new Error("仅支持 Ed25519 更新信任公钥。");
    keys[id] = pem;
  }

  const urls: string[] = [];
  if (raw.feedUrls !== undefined) {
    if (!Array.isArray(raw.feedUrls) || raw.feedUrls.length > 8) throw new Error("更新地址列表无效。");
    for (const u of raw.feedUrls) {
      if (!isSafeUpdateUrl(u, opts)) throw new Error("更新地址不安全。");
      if (!urls.includes(u)) urls.push(u);
    }
  }
  if (raw.feedUrl !== undefined) {
    if (!isSafeUpdateUrl(raw.feedUrl, opts)) throw new Error("更新地址不安全。");
    if (!urls.includes(raw.feedUrl)) urls.unshift(raw.feedUrl);
  }
  if (urls.length === 0) return null;

  let macTeamId = DEFAULT_MAC_TEAM_ID;
  if (raw.macTeamId !== undefined) {
    if (typeof raw.macTeamId !== "string" || !TEAM_ID_RE.test(raw.macTeamId)) {
      throw new Error("macOS 签名团队标识无效。");
    }
    macTeamId = raw.macTeamId;
  }

  return { formatVersion: 1, keys, feedUrls: urls, macTeamId };
}

/**
 * Verify Ed25519 signature over raw `latest.json` bytes before parsing any field.
 * Accepts both JSON envelope (`{ formatVersion: 1, keyId, signature }`) and raw base64 line.
 */
export function verifyReleaseFeedSignature(
  rawJsonBytes: Buffer,
  rawSigText: string,
  trustedKeys: Readonly<Record<string, string>>,
): { keyId: string } {
  const keyIds = Object.keys(trustedKeys);
  if (keyIds.length === 0) throw new Error("未配置更新验证公钥。");
  const trimmed = rawSigText.trim();
  if (!trimmed) throw new Error("更新签名为空。");

  if (trimmed.startsWith("{")) {
    const env = validateReleaseSignatureEnvelope(JSON.parse(trimmed));
    if (!Object.hasOwn(trustedKeys, env.keyId)) throw new Error(`未受信任的更新签名密钥：${env.keyId}`);
    const pub = createPublicKey(trustedKeys[env.keyId]!);
    if (pub.asymmetricKeyType !== "ed25519" || !verify(null, rawJsonBytes, pub, Buffer.from(env.signature, "base64"))) {
      throw new Error("更新清单 Ed25519 签名校验失败。");
    }
    return { keyId: env.keyId };
  }

  if (!RAW_SIG_B64_RE.test(trimmed)) throw new Error("更新签名格式无效。");
  const sigBuf = Buffer.from(trimmed, "base64");
  for (const id of keyIds) {
    const pub = createPublicKey(trustedKeys[id]!);
    if (pub.asymmetricKeyType === "ed25519" && verify(null, rawJsonBytes, pub, sigBuf)) {
      return { keyId: id };
    }
  }
  throw new Error("更新清单签名与任何受信任公钥不匹配。");
}

/** Safe HTTP(S) GET with manual redirect validation (up to 5 hops, never downgrades HTTPS or allows credentials). */
export async function fetchUpdateResource(
  initialUrl: string,
  opts: { fetch?: typeof fetch; signal?: AbortSignal; timeoutMs?: number; allowLocalHttp?: boolean } = {},
): Promise<{ response: Response; finalUrl: string }> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  if (!fetchFn) throw new Error("当前环境缺少 fetch 支持。");
  let current = initialUrl;
  const timeoutSig = opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined;
  const signal = opts.signal && timeoutSig
    ? AbortSignal.any([opts.signal, timeoutSig])
    : opts.signal ?? timeoutSig;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isSafeUpdateUrl(current, { allowLocalHttp: opts.allowLocalHttp })) {
      throw new Error(`拒绝访问不安全的更新地址：${current}`);
    }
    const res = await fetchFn(current, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      signal,
      headers: { Accept: "application/octet-stream, application/json, text/plain" },
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc || hop === MAX_REDIRECTS) throw new Error("更新地址重定向次数过多或缺少目标。");
      current = new URL(loc, current).href;
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`更新请求失败（HTTP ${res.status}）。`);
    }
    return { response: res, finalUrl: current };
  }
  throw new Error("更新地址重定向超限。");
}

async function readBoundedBytes(res: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const stream = Readable.fromWeb(res.body as WebReadable);
  try {
    for await (const raw of stream) {
      if (signal?.aborted) throw new DOMException("下载已取消。", "AbortError");
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      total += chunk.length;
      if (total > maxBytes) throw new Error("更新元数据超过大小限制。");
      chunks.push(chunk);
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks, total);
}

export function resolveHostUpdateTarget(opts: {
  platform?: NodeJS.Platform;
  arch?: string;
  mode: "desktop" | "headless-runtime";
  appImagePath?: string;
  debRoot?: boolean;
}): { target: KuloUpdateTarget | null; installKind: KuloUpdateInstallKind } {
  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  if (arch !== "arm64" && arch !== "x64") return { target: null, installKind: "unsupported" };
  if (opts.mode === "headless-runtime") {
    if (plat === "linux") return { target: `linux-${arch}-runtime`, installKind: "headless-runtime" };
    return { target: null, installKind: "unsupported" };
  }
  if (plat === "darwin" && arch === "arm64") {
    return { target: "darwin-arm64-app-zip", installKind: "mac-bundle" };
  }
  if (plat === "linux") {
    if (opts.appImagePath) return { target: `linux-${arch}-appimage`, installKind: "linux-appimage" };
    if (opts.debRoot) return { target: `linux-${arch}-deb`, installKind: "linux-deb" };
    return { target: `linux-${arch}-appimage`, installKind: "linux-appimage" };
  }
  if (plat === "win32" && arch === "x64") {
    return { target: "win32-x64-nsis", installKind: "win-nsis" };
  }
  return { target: null, installKind: "unsupported" };
}

function signatureUrlFor(feedUrl: string): string {
  const u = new URL(feedUrl);
  u.pathname = u.pathname.endsWith(".json") ? `${u.pathname}.sig` : `${u.pathname.replace(/\/$/, "")}/latest.json.sig`;
  return u.href;
}

function siblingArtifactUrl(feedUrl: string, tag: string, name: string): string {
  const u = new URL(feedUrl);
  if (u.hostname === "github.com" && u.pathname.includes("/releases/latest/download/")) {
    const repoPrefix = u.pathname.split("/releases/")[0]!;
    u.pathname = `${repoPrefix}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
    return u.href;
  }
  const baseDir = u.pathname.slice(0, u.pathname.lastIndexOf("/") + 1);
  u.pathname = `${baseDir}releases/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
  return u.href;
}

export async function fetchVerifiedReleaseFeed(opts: {
  feedUrls: readonly string[];
  trustedKeys: Readonly<Record<string, string>>;
  requireStable?: boolean;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  allowLocalHttp?: boolean;
}): Promise<{ feedUrl: string; feed: KuloReleaseFeed }> {
  if (!opts.feedUrls.length) throw new Error("未配置更新源地址。");
  const errors: string[] = [];
  for (const feedUrl of opts.feedUrls) {
    try {
      const feedRes = await fetchUpdateResource(feedUrl, {
        fetch: opts.fetch, signal: opts.signal, timeoutMs: opts.timeoutMs ?? 15_000, allowLocalHttp: opts.allowLocalHttp,
      });
      const rawFeedBytes = await readBoundedBytes(feedRes.response, MAX_FEED_BYTES, opts.signal);
      const sigRes = await fetchUpdateResource(signatureUrlFor(feedUrl), {
        fetch: opts.fetch, signal: opts.signal, timeoutMs: opts.timeoutMs ?? 15_000, allowLocalHttp: opts.allowLocalHttp,
      });
      const rawSigText = (await readBoundedBytes(sigRes.response, MAX_SIG_BYTES, opts.signal)).toString("utf8");
      verifyReleaseFeedSignature(rawFeedBytes, rawSigText, opts.trustedKeys);
      const raw = JSON.parse(rawFeedBytes.toString("utf8"));
      const feed = validateReleaseFeed(raw, { allowLocalHttp: opts.allowLocalHttp });
      // Existing signed latest.json files identify their channel by the release tag.
      if (opts.requireStable && ((raw.channel !== undefined && raw.channel !== "stable") ||
          feed.tag !== `v${feed.version}` || !/^\d+\.\d+\.\d+$/.test(feed.version))) {
        throw new Error("备用主机只接受正式发布的稳定版本。");
      }
      return { feedUrl, feed };
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      errors.push(`${feedUrl}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`无法检查更新：${errors.join("；")}`);
}

export async function checkForReleaseUpdate(opts: {
  currentVersion: string;
  currentDataVersion?: number;
  feedUrls: readonly string[];
  trustedKeys: Readonly<Record<string, string>>;
  target: KuloUpdateTarget;
  installKind: KuloUpdateInstallKind;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  allowLocalHttp?: boolean;
}): Promise<ReleaseUpdateCheckResult> {
  const { feedUrl, feed } = await fetchVerifiedReleaseFeed({
    feedUrls: opts.feedUrls,
    trustedKeys: opts.trustedKeys,
    fetch: opts.fetch,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    allowLocalHttp: opts.allowLocalHttp,
  });
  const artifact = feed.artifacts.find((a) => a.target === opts.target);
  if (compareReleaseSemver(feed.version, opts.currentVersion) <= 0) {
    return {
      upToDate: true,
      currentVersion: opts.currentVersion,
      target: opts.target,
      installKind: opts.installKind,
      feedUrl,
      feed,
      artifact,
    };
  }
  if (opts.currentDataVersion !== undefined && feed.minDataVersion !== undefined && opts.currentDataVersion < feed.minDataVersion) {
    return {
      upToDate: false,
      currentVersion: opts.currentVersion,
      target: opts.target,
      installKind: opts.installKind,
      feedUrl,
      feed,
      artifact,
      incompatibleReason: `此版本需要数据格式 v${feed.minDataVersion}（当前为 v${opts.currentDataVersion}），请手动升级。`,
    };
  }
  if (!artifact) {
    return {
      upToDate: false,
      currentVersion: opts.currentVersion,
      target: opts.target,
      installKind: opts.installKind,
      feedUrl,
      feed,
      incompatibleReason: `v${feed.version} 暂未提供 ${opts.target} 安装包。`,
    };
  }
  if (opts.installKind === "mac-bundle" && !artifact.macHealth) {
    return {
      upToDate: false, currentVersion: opts.currentVersion, target: opts.target, installKind: opts.installKind,
      feedUrl, feed, artifact,
      incompatibleReason: "此 macOS 版本缺少更新前的对话验证结果，已保留当前版本。",
    };
  }
  return {
    upToDate: false,
    currentVersion: opts.currentVersion,
    target: opts.target,
    installKind: opts.installKind,
    feedUrl,
    feed,
    artifact,
  };
}

export async function downloadAndVerifyReleaseArtifact(opts: {
  feedUrl: string;
  version: string;
  tag: string;
  artifact: KuloReleaseArtifact;
  stagingRoot: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  allowLocalHttp?: boolean;
  onProgress?: (progress: DownloadProgress) => void;
}): Promise<DownloadedReleaseArtifact> {
  const versionDir = path.join(opts.stagingRoot, `v${opts.version}`);
  const archivePath = path.join(versionDir, opts.artifact.name);
  const stampPath = path.join(versionDir, "verified.json");
  await fsp.mkdir(versionDir, { recursive: true, mode: 0o700 });

  // Reuse verified cache when size + sha256 still match.
  if (existsSync(stampPath) && existsSync(archivePath)) {
    try {
      const stamp = assertObj(JSON.parse(await fsp.readFile(stampPath, "utf8")), "");
      if (stamp.version === opts.version && stamp.target === opts.artifact.target && stamp.sha256 === opts.artifact.sha256) {
        const digest = await sha256File(archivePath);
        if (digest.size === opts.artifact.size && digest.sha256 === opts.artifact.sha256) {
          opts.onProgress?.({ downloadedBytes: digest.size, totalBytes: opts.artifact.size });
          return {
            version: opts.version, tag: opts.tag, target: opts.artifact.target,
            archivePath, artifact: opts.artifact, reusedCache: true,
          };
        }
      }
    } catch {
      // Cache invalid — re-download cleanly.
    }
  }

  const candidateUrls: string[] = [];
  for (const u of opts.artifact.urls ?? []) {
    if (isSafeUpdateUrl(u, { allowLocalHttp: opts.allowLocalHttp }) && !candidateUrls.includes(u)) {
      candidateUrls.push(u);
    }
  }
  const fallbackSibling = siblingArtifactUrl(opts.feedUrl, opts.tag, opts.artifact.name);
  if (isSafeUpdateUrl(fallbackSibling, { allowLocalHttp: opts.allowLocalHttp }) && !candidateUrls.includes(fallbackSibling)) {
    candidateUrls.push(fallbackSibling);
  }
  if (candidateUrls.length === 0) throw new Error("更新包缺少可用下载地址。");

  const errors: string[] = [];
  for (const url of candidateUrls) {
    const partPath = path.join(versionDir, `.${opts.artifact.name}.${randomUUID()}.part`);
    try {
      const { response } = await fetchUpdateResource(url, {
        fetch: opts.fetch, signal: opts.signal, timeoutMs: opts.timeoutMs ?? 15 * 60_000, allowLocalHttp: opts.allowLocalHttp,
      });
      const hash = createHash("sha256");
      let written = 0;
      let lastReport = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          written += chunk.length;
          if (written > opts.artifact.size) {
            return cb(new Error("下载文件大小超过签名清单声明上限。"));
          }
          hash.update(chunk);
          const now = Date.now();
          if (now - lastReport >= 120 || written === opts.artifact.size) {
            lastReport = now;
            opts.onProgress?.({ downloadedBytes: written, totalBytes: opts.artifact.size });
          }
          cb(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(response.body as WebReadable),
        meter,
        createWriteStream(partPath, { flags: "wx", mode: 0o600 }),
        { signal: opts.signal },
      );
      if (written !== opts.artifact.size) {
        throw new Error(`下载大小不匹配（实际 ${written}，预期 ${opts.artifact.size}）。`);
      }
      const actualHash = hash.digest("hex");
      if (actualHash !== opts.artifact.sha256) {
        throw new Error("下载文件 SHA-256 校验失败。");
      }
      await atomicReplaceFile(partPath, archivePath);
      const stampTmp = `${stampPath}.${randomUUID()}.tmp`;
      await fsp.writeFile(stampTmp, JSON.stringify({
        version: opts.version, tag: opts.tag, target: opts.artifact.target,
        name: opts.artifact.name, size: written, sha256: actualHash, verifiedAt: Date.now(),
      }, null, 2) + "\n", { mode: 0o600 });
      await atomicReplaceFile(stampTmp, stampPath);
      await pruneOldStagingDirs(opts.stagingRoot, `v${opts.version}`);
      return {
        version: opts.version, tag: opts.tag, target: opts.artifact.target,
        archivePath, artifact: opts.artifact, reusedCache: false,
      };
    } catch (err) {
      await fsp.rm(partPath, { force: true }).catch(() => {});
      if (opts.signal?.aborted) throw err;
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`更新包下载失败：${errors.join("；")}`);
}

async function pruneOldStagingDirs(stagingRoot: string, keepDirName: string): Promise<void> {
  let entries: string[];
  try {
    entries = await fsp.readdir(stagingRoot);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === keepDirName || !name.startsWith("v")) continue;
    await fsp.rm(path.join(stagingRoot, name), { recursive: true, force: true }).catch(() => {});
  }
}
