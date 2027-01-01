import { createHash, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_R2_URL = "https://releases.kulo.dev";
const DEFAULT_REPO = "moonoops/Kulo";
const DEFAULT_MAC_TEAM_ID = "6R3VSV5MYW";

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

// Publishing runs without installed dependencies. Keep the signed fields in sync with validateMacReleaseHealth.
function validateMacHealth(value, version, sha256) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 4 ||
      !["formatVersion", "version", "archiveSha256", "inventoryHash"].every(k => Object.hasOwn(value, k)) ||
      value.formatVersion !== 1 || value.version !== version || value.archiveSha256 !== sha256 ||
      typeof value.inventoryHash !== "string" || !/^[0-9a-f]{64}$/.test(value.inventoryHash)) {
    throw new Error("未找到与此 macOS 更新包匹配的对话验证结果，已停止生成更新清单。");
  }
  return { formatVersion: 1, version, archiveSha256: sha256, inventoryHash: value.inventoryHash };
}

export function compareTagSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a ?? "").trim());
  const mb = SEMVER_RE.exec(String(b ?? "").trim());
  if (!ma || !mb) return String(a).localeCompare(String(b));
  for (let i = 1; i <= 3; i += 1) {
    const da = Number(ma[i]), db = Number(mb[i]);
    if (da !== db) return da < db ? -1 : 1;
  }
  const pa = ma[4] ? ma[4].split(".") : [];
  const pb = mb[4] ? mb[4].split(".") : [];
  if (!pa.length && !pb.length) return 0;
  if (!pa.length) return 1;
  if (!pb.length) return -1;
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (pa[i] === pb[i]) continue;
    const na = /^\d+$/.test(pa[i]), nb = /^\d+$/.test(pb[i]);
    if (na && nb) return BigInt(pa[i]) < BigInt(pb[i]) ? -1 : 1;
    if (na) return -1;
    if (nb) return 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function classifyReleaseArtifact(name) {
  const macZip = /^Kulo-(.+)-darwin-arm64\.zip$/.exec(name);
  if (macZip && SEMVER_RE.test(macZip[1])) {
    return { target: "darwin-arm64-app-zip", platform: "darwin", arch: "arm64", kind: "app-zip" };
  }
  if (/^Kulo-[^-]+-darwin-arm64\.dmg$/.test(name)) {
    return { target: "darwin-arm64-dmg", platform: "darwin", arch: "arm64", kind: "dmg" };
  }
  if (/^Kulo-[^-]+-linux-x64\.AppImage$/.test(name)) {
    return { target: "linux-x64-appimage", platform: "linux", arch: "x64", kind: "appimage" };
  }
  if (/^Kulo-[^-]+-linux-arm64\.AppImage$/.test(name)) {
    return { target: "linux-arm64-appimage", platform: "linux", arch: "arm64", kind: "appimage" };
  }
  if (/^Kulo-[^-]+-linux-amd64\.deb$/.test(name)) {
    return { target: "linux-x64-deb", platform: "linux", arch: "x64", kind: "deb" };
  }
  if (/^Kulo-[^-]+-linux-arm64\.deb$/.test(name)) {
    return { target: "linux-arm64-deb", platform: "linux", arch: "arm64", kind: "deb" };
  }
  if (/^Kulo-Runtime-[^-]+-linux-x64\.tar\.gz$/.test(name)) {
    return { target: "linux-x64-runtime", platform: "linux", arch: "x64", kind: "headless-runtime" };
  }
  if (/^Kulo-Runtime-[^-]+-linux-arm64\.tar\.gz$/.test(name)) {
    return { target: "linux-arm64-runtime", platform: "linux", arch: "arm64", kind: "headless-runtime" };
  }
  if (/^Kulo-Setup-[^-]+-win32-x64\.exe$/.test(name)) {
    return { target: "win32-x64-nsis", platform: "win32", arch: "x64", kind: "nsis" };
  }
  return null;
}

export function buildReleaseFeed({ dir, tag, repo = DEFAULT_REPO, r2PublicUrl, minDataVersion, notes, publishedAt, macHealth }) {
  const version = String(tag).trim().replace(/^v/, "");
  if (!SEMVER_RE.test(version)) throw new Error(`无效的发布版本标签：${tag}`);
  const r2Base = r2PublicUrl ? String(r2PublicUrl).replace(/\/+$/, "") : "";
  const ghBase = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`;

  const names = fs.readdirSync(dir)
    .filter((f) => !f.endsWith(".sha256") && f !== "latest.json" && f !== "latest.json.sig" && f !== "runtime-catalog.json" && f !== "runtime-catalog.json.sig")
    .sort();

  const expectedMacZipName = `Kulo-${version}-darwin-arm64.zip`;
  let matchedMacZip = false;
  const artifacts = [];
  const legacyEntries = [];
  for (const name of names) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (!st.isFile()) continue;
    const bytes = fs.readFileSync(full);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    legacyEntries.push({ name, size: bytes.byteLength, sha256 });
    const meta = classifyReleaseArtifact(name);
    if (!meta) continue;
    const urls = [];
    if (r2Base) urls.push(`${r2Base}/releases/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`);
    urls.push(`${ghBase}/${encodeURIComponent(name)}`);
    const artifact = { ...meta, name, size: bytes.byteLength, sha256, urls };
    if (meta.kind === "app-zip") {
      if (name !== expectedMacZipName) throw new Error("macOS 更新包文件名与发布版本不匹配。");
      artifact.macHealth = validateMacHealth(macHealth, version, sha256);
      matchedMacZip = true;
    }
    artifacts.push(artifact);
  }

  if (macHealth !== undefined && !matchedMacZip) {
    throw new Error("提供了 macOS 发布健康证明，但未找到对应的 darwin-arm64 更新压缩包。");
  }

  const nowIso = publishedAt ?? new Date().toISOString();
  const feed = {
    formatVersion: 1,
    version,
    tag,
    publishedAt: nowIso,
    ...(minDataVersion !== undefined ? { minDataVersion: Number(minDataVersion) } : {}),
    ...(notes ? { notes: String(notes).slice(0, 16 * 1024) } : {}),
    artifacts,
  };
  const catalog = {
    formatVersion: 1,
    tag,
    generatedAt: nowIso,
    artifacts: legacyEntries,
  };
  return { feed, catalog };
}

export function signReleaseFeed(payloadText, privateKeyPem, keyId = "default") {
  const sig = sign(null, Buffer.from(payloadText, "utf8"), privateKeyPem).toString("base64");
  return {
    envelope: { formatVersion: 1, keyId, signature: sig },
    rawBase64: `${sig}\n`,
  };
}

export function buildDefaultUpdateTrustJson({
  publicKeyPem,
  keyId = "default",
  r2PublicUrl = DEFAULT_R2_URL,
  repo = DEFAULT_REPO,
  macTeamId = DEFAULT_MAC_TEAM_ID,
}) {
  const feedUrls = [];
  if (r2PublicUrl) feedUrls.push(`${String(r2PublicUrl).replace(/\/+$/, "")}/latest.json`);
  feedUrls.push(`https://github.com/${repo}/releases/latest/download/latest.json`);
  return {
    formatVersion: 1,
    keys: { [keyId]: String(publicKeyPem).trim() + "\n" },
    feedUrls,
    macTeamId,
  };
}

/**
 * Rolling R2 retention policy to stay comfortably under Cloudflare R2's 10 GB free tier:
 * - Keep the newest `keepReleases` (default: 2) release prefixes for auto-update archives.
 * - Remove `.dmg` installers from every release except the single newest tag.
 */
export function selectR2ObjectsToPrune(existingTags, currentTag, { keepReleases = 2 } = {}) {
  const unique = [...new Set([...existingTags, currentTag].filter((t) => SEMVER_RE.test(t)))];
  unique.sort((a, b) => compareTagSemver(b, a));
  const keepSet = new Set(unique.slice(0, Math.max(1, keepReleases)));
  const newestTag = unique[0];
  return {
    newestTag,
    keepTags: [...keepSet],
    deletePrefixes: unique.filter((t) => !keepSet.has(t)).map((t) => `releases/${t}/`),
    pruneDmgFromTags: unique.filter((t) => keepSet.has(t) && t !== newestTag),
  };
}

function parseArg(argv, name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
}

const isDirect = Boolean(process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);
if (isDirect) {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (cmd === "generate") {
    const dir = path.resolve(parseArg(argv, "--dir") ?? "dist/release-final");
    const tag = parseArg(argv, "--tag") ?? process.env.RELEASE_TAG;
    const repo = parseArg(argv, "--repo") ?? process.env.GITHUB_REPOSITORY ?? DEFAULT_REPO;
    const r2PublicUrl = parseArg(argv, "--r2-url") ?? process.env.KULO_R2_PUBLIC_URL ?? "";
    const minDataVersion = parseArg(argv, "--min-data-version") ?? process.env.KULO_MIN_DATA_VERSION;
    const keyId = parseArg(argv, "--key-id")?.trim() || process.env.KULO_RELEASE_KEY_ID?.trim() || "default";
    const privKey = process.env.KULO_RELEASE_SIGNING_KEY?.trim();
    if (!tag) throw new Error("缺少 --tag 或 RELEASE_TAG。");
    let macHealth;
    const raw = process.env.KULO_MAC_HEALTH?.trim();
    if (raw) {
      try { macHealth = JSON.parse(raw); }
      catch { throw new Error("macOS 更新包的对话验证结果格式无效。"); }
    }
    fs.mkdirSync(dir, { recursive: true });
    const { feed, catalog } = buildReleaseFeed({
      dir, tag, repo, r2PublicUrl: r2PublicUrl || undefined,
      minDataVersion: minDataVersion ? Number(minDataVersion) : undefined,
      macHealth,
    });
    const feedText = JSON.stringify(feed, null, 2) + "\n";
    const catalogText = JSON.stringify(catalog, null, 2) + "\n";
    fs.writeFileSync(path.join(dir, "latest.json"), feedText);
    fs.writeFileSync(path.join(dir, "runtime-catalog.json"), catalogText);
    if (privKey) {
      const signedFeed = signReleaseFeed(feedText, privKey, keyId);
      const signedCatalog = signReleaseFeed(catalogText, privKey, keyId);
      fs.writeFileSync(path.join(dir, "latest.json.sig"), JSON.stringify(signedFeed.envelope, null, 2) + "\n");
      fs.writeFileSync(path.join(dir, "runtime-catalog.json.sig"), signedCatalog.rawBase64);
    }
    console.log(`Generated latest.json (${feed.artifacts.length} typed artifacts) and runtime-catalog.json (${catalog.artifacts.length} files).`);
  } else if (cmd === "trust") {
    const out = path.resolve(parseArg(argv, "--out") ?? "kulo-update-trust.json");
    const pubKey = process.env.KULO_RELEASE_PUBLIC_KEY?.trim();
    if (!pubKey) throw new Error("缺少 KULO_RELEASE_PUBLIC_KEY。");
    const trust = buildDefaultUpdateTrustJson({
      publicKeyPem: pubKey,
      keyId: parseArg(argv, "--key-id")?.trim() || process.env.KULO_RELEASE_KEY_ID?.trim() || "default",
      r2PublicUrl: process.env.KULO_R2_PUBLIC_URL?.trim() || DEFAULT_R2_URL,
      repo: process.env.GITHUB_REPOSITORY?.trim() || DEFAULT_REPO,
    });
    fs.writeFileSync(out, JSON.stringify(trust, null, 2) + "\n");
    console.log(`Generated update trust config: ${out}`);
  } else if (cmd === "prune-plan") {
    const currentTag = parseArg(argv, "--current");
    const rawTags = (parseArg(argv, "--tags") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const keepReleases = Number(parseArg(argv, "--keep") ?? "2");
    if (!currentTag) throw new Error("缺少 --current。");
    process.stdout.write(JSON.stringify(selectR2ObjectsToPrune(rawTags, currentTag, { keepReleases })) + "\n");
  } else {
    throw new Error(`未知命令：${cmd ?? "(empty)"}`);
  }
}
