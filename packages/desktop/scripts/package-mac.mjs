import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { patchMacAppBundleUuids } from "./macho-uuid.mjs";
import { MAC_TRAY_ICONS } from "./icon-assets.mjs";
import {
  APP_ID, check, copyTree, desktopRoot, readMacBundleId, resolveTarget, rmForce, run, slug,
  stageElectronApp, verifyCodesign, verifyPackagedBundle,
  verifyRecoveryCleanupRuntime, withTempDir, writeSha256File,
} from "./payload.mjs";

const DEV_ID = "Developer ID Application:";
const VAULT_HELPER_ID = "io.kulo.connection-vault-helper";
const OWNER_HELPER = "kulo-owner-auth";
export const DEFAULT_APPLE_NOTARY_PROFILE = "kulo-notary";
const NOTARY_KEYCHAIN_ACCT_PREFIX = "com.apple.gke.notary.tool.saved-creds.";
const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
export const MAC_APP_ENTITLEMENTS_PATH = join(SCRIPTS_DIR, "entitlements", "mac-app.entitlements.plist");
export const MAC_RUNTIME_ENTITLEMENTS_PATH = join(SCRIPTS_DIR, "entitlements", "mac-runtime.entitlements.plist");

const adhoc = (source, extra) => ({
  identity: "-", label: "ad-hoc", useTimestamp: false, useHardenedRuntime: false, source, ...extra,
});

export function parseCodeSigningIdentities(output) {
  const out = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(?:\s+\(([^)]+)\))?\s*$/.exec(line);
    if (m && !(m[3] && /CSSMERR|REVOKED|EXPIRED|INVALID/i.test(m[3]))) out.push({ hash: m[1].toUpperCase(), name: m[2] });
  }
  return out;
}

export async function resolveMacSignIdentity(opts = {}) {
  const raw = opts.signIdentity ?? process.env.KULO_MAC_SIGN_IDENTITY, exp = typeof raw === "string" ? raw.trim() : "";
  if (exp) {
    if (exp === "-" || exp.toLowerCase() === "adhoc") return adhoc("explicit-adhoc");
    check(exp.length <= 256 && !/[\x00-\x1f\x7f]/.test(exp) && !exp.startsWith("-"), "macOS 签名证书标识无效。");
    const isDevId = exp.startsWith(DEV_ID);
    return { identity: exp, label: exp, source: "explicit", useTimestamp: isDevId, useHardenedRuntime: isDevId };
  }
  const list = opts.listIdentities ?? (async () =>
    (await run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { timeout: 5_000, maxBuffer: 256 * 1024 })).stdout);
  let ids = [];
  try { ids = parseCodeSigningIdentities(await list()); } catch { return adhoc("fallback-adhoc"); }
  const pick = ids.find((e) => /^Kulo\b/i.test(e.name)) ?? ids.find((e) => e.name.startsWith(DEV_ID)) ?? ids.find((e) => e.name.startsWith("Apple Development:"));
  if (!pick) return adhoc("fallback-adhoc");
  const isDevId = pick.name.startsWith(DEV_ID);
  return { identity: pick.hash, label: pick.name, source: "auto", useTimestamp: isDevId, useHardenedRuntime: isDevId };
}

export async function classifyMachOFile(filePath) {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    if (bytesRead < 16) return null;
    const magic = buf.readUInt32BE(0);
    if (magic === 0xfeedface || magic === 0xfeedfacf) {
      return buf.readUInt32BE(12) === 2 ? "executable" : "library";
    }
    if (magic === 0xcefaedfe || magic === 0xcffaedfe) {
      return buf.readUInt32LE(12) === 2 ? "executable" : "library";
    }
    if (magic === 0xcafebabe || magic === 0xcafebabf || magic === 0xbebafeca || magic === 0xbfbafeca) {
      const nfat = magic === 0xbebafeca || magic === 0xbfbafeca ? buf.readUInt32LE(4) : buf.readUInt32BE(4);
      if (nfat < 1 || nfat > 16) return null;
      return /\.(?:dylib|so|node)$/i.test(filePath) ? "library" : "executable";
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function collectMachOFiles(rootDir) {
  if (!existsSync(rootDir)) return [];
  const results = [];
  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const kind = await classifyMachOFile(full);
        if (kind) results.push({ path: full, kind });
      }
    }
  };
  await walk(rootDir);
  return results;
}

async function withWritableMode(filePath, fn) {
  let st;
  try { st = await fs.lstat(filePath); } catch { return fn(); }
  if (!st.isFile() || (st.mode & 0o200) !== 0) return fn();
  await fs.chmod(filePath, (st.mode & 0o777) | 0o200);
  try { return await fn(); }
  finally { await fs.chmod(filePath, st.mode & 0o777); }
}

function buildCodesignArgs(targetPath, resolved, { identifier, entitlements, runtime = false, preserveMetadata = false } = {}) {
  const args = ["--force", "--sign", resolved.identity];
  if (resolved.identity === "-") {
    if (preserveMetadata) args.push("--preserve-metadata=entitlements");
    if (identifier) args.push("--identifier", identifier);
    args.push(targetPath);
    return args;
  }
  if (runtime && resolved.useHardenedRuntime) args.push("--options", "runtime");
  if (entitlements) args.push("--entitlements", entitlements);
  else if (preserveMetadata) args.push("--preserve-metadata=entitlements");
  if (identifier) args.push("--identifier", identifier);
  args.push(resolved.useTimestamp ? "--timestamp" : "--timestamp=none", targetPath);
  return args;
}

async function signMachOEntry(entry, resolved, exec, entitlements) {
  const name = basename(entry.path);
  const identifier = name === "kulo-vault-keychain" ? VAULT_HELPER_ID :
    name === OWNER_HELPER ? "io.kulo.owner-auth" : undefined;
  const args = buildCodesignArgs(entry.path, resolved, {
    identifier,
    entitlements: entry.kind === "executable" && name !== OWNER_HELPER ? entitlements : undefined,
    runtime: true,
  });
  await withWritableMode(entry.path, () => exec("/usr/bin/codesign", args, { maxBuffer: 1024 * 1024 }));
}

export async function signMacResourcesPayload(bundle, opts = {}) {
  const resolved = opts.resolved ?? await resolveMacSignIdentity(opts);
  if (resolved.identity === "-") return { resolved, count: 0 };
  const exec = opts.run ?? run;
  const entitlements = opts.runtimeEntitlements ?? MAC_RUNTIME_ENTITLEMENTS_PATH;
  const targets = [
    ...(await collectMachOFiles(join(bundle, "Contents", "Resources", "app"))),
    ...(await collectMachOFiles(join(bundle, "Contents", "Resources", "runtime"))),
  ];
  for (const entry of targets) await signMachOEntry(entry, resolved, exec, entitlements);
  const cleanupDir = join(bundle, "Contents", "Resources", "runtime", "recovery");
  const cleanupBin = join(cleanupDir, "macos-worker-cleanup");
  const cleanupMeta = join(cleanupDir, "kulo-cleanup-runtime.json");
  if (existsSync(cleanupBin) && existsSync(cleanupMeta)) {
    const digest = createHash("sha256").update(await fs.readFile(cleanupBin)).digest("hex");
    await rmForce(cleanupMeta);
    await fs.writeFile(
      cleanupMeta,
      `${JSON.stringify({ formatVersion: 1, file: "macos-worker-cleanup", sha256: digest })}\n`,
      { flag: "wx", mode: 0o444 },
    );
  }
  return { resolved, count: targets.length };
}

async function signMacFrameworksAndHelpers(bundle, resolved, exec, opts = {}) {
  const fwDir = join(bundle, "Contents", "Frameworks");
  if (!existsSync(fwDir)) return;
  const appEntitlements = opts.appEntitlements ?? MAC_APP_ENTITLEMENTS_PATH;
  const runtimeEntitlements = opts.runtimeEntitlements ?? MAC_RUNTIME_ENTITLEMENTS_PATH;
  const entries = (await fs.readdir(fwDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  // 1. Frameworks (inside-out: nested libraries/helpers first, then framework bundle)
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.endsWith(".framework")) continue;
    const fwPath = join(fwDir, entry.name);
    for (const m of await collectMachOFiles(fwPath)) {
      await signMachOEntry(m, resolved, exec, runtimeEntitlements);
    }
    await exec("/usr/bin/codesign", buildCodesignArgs(fwPath, resolved, { runtime: true }), { maxBuffer: 1024 * 1024 });
  }
  // 2. Helper .app bundles (inside-out: nested Mach-O first, then helper .app with app entitlements)
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.endsWith(".app")) continue;
    const helperApp = join(fwDir, entry.name);
    const helperFw = join(helperApp, "Contents", "Frameworks");
    if (existsSync(helperFw)) {
      for (const m of await collectMachOFiles(helperFw)) {
        await signMachOEntry(m, resolved, exec, runtimeEntitlements);
      }
    }
    await exec(
      "/usr/bin/codesign",
      buildCodesignArgs(helperApp, resolved, { entitlements: resolved.useHardenedRuntime ? appEntitlements : undefined, runtime: true, preserveMetadata: !resolved.useHardenedRuntime }),
      { maxBuffer: 1024 * 1024 },
    );
  }
}

export async function signMacAppBundle(bundle, opts = {}) {
  const resolved = opts.resolved ?? await resolveMacSignIdentity(opts), exec = opts.run ?? run, appId = opts.appId ?? APP_ID;
  const appEntitlements = opts.appEntitlements ?? MAC_APP_ENTITLEMENTS_PATH;
  const signOuter = async (sig) => {
    if (sig.identity !== "-") {
      if (!opts.resourcesAlreadySigned && existsSync(join(bundle, "Contents", "Resources"))) {
        await signMacResourcesPayload(bundle, { ...opts, resolved: sig, run: exec });
      }
      await signMacFrameworksAndHelpers(bundle, sig, exec, opts);
      const args = buildCodesignArgs(bundle, sig, {
        entitlements: sig.useHardenedRuntime ? appEntitlements : undefined,
        runtime: true,
        preserveMetadata: !sig.useHardenedRuntime,
      });
      await exec("/usr/bin/codesign", args, { maxBuffer: 1024 * 1024 });
      return;
    }
    const args = buildCodesignArgs(bundle, sig, { identifier: appId, preserveMetadata: true });
    await exec("/usr/bin/codesign", args, { maxBuffer: 1024 * 1024 });
  };
  if (resolved.identity === "-") { await signOuter(resolved); return resolved; }
  try { await signOuter(resolved); return resolved; }
  catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (resolved.source === "explicit") throw e;
    if (resolved.label.startsWith(DEV_ID)) throw new Error(`Developer ID 签名失败（钥匙串可能已锁定，禁止静默降级为 ad-hoc）：${msg}`, { cause: e });
    const fb = adhoc("fallback-adhoc", { fallbackReason: msg });
    await signOuter(fb);
    return fb;
  }
}

export async function createMacZip(bundle, opts = {}) {
  const appName = opts.appName ?? basename(bundle, ".app"), ver = opts.version ?? "0.0.0", arch = opts.arch ?? process.arch;
  const zip = join(opts.outputDir ?? dirname(dirname(bundle)), `${slug(appName)}-${ver}-darwin-${arch}.zip`);
  await rmForce(zip);
  await run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", bundle, zip], { maxBuffer: 4 * 1024 * 1024 });
  await writeSha256File(zip);
  return zip;
}

export function resolveAppleNotaryAuth(opts = {}) {
  const env = opts.env ?? process.env;
  const keyId = (opts.keyId ?? env.KULO_APPLE_API_KEY_ID ?? "").trim();
  const issuerId = (opts.issuerId ?? env.KULO_APPLE_API_ISSUER_ID ?? "").trim();
  const keyPath = (opts.keyPath ?? env.KULO_APPLE_API_KEY_PATH ?? "").trim();
  const keyP8 = (opts.keyP8 ?? env.KULO_APPLE_API_KEY_P8 ?? "").trim();
  if (keyId && issuerId && (keyPath || keyP8)) {
    return { mode: "api-key", keyId, issuerId, ...(keyPath ? { keyPath } : {}), ...(keyP8 ? { keyP8 } : {}) };
  }
  const profile = (opts.keychainProfile ?? env.KULO_APPLE_NOTARY_PROFILE ?? "").trim();
  if (profile) {
    const keychain = (opts.keychain ?? env.KULO_APPLE_NOTARY_KEYCHAIN ?? "").trim();
    return { mode: "keychain-profile", profile, ...(keychain ? { keychain } : {}) };
  }
  return null;
}

export async function hasLocalAppleNotaryProfile(profile = DEFAULT_APPLE_NOTARY_PROFILE, opts = {}) {
  if (process.platform !== "darwin" || !profile) return false;
  const exec = opts.run ?? run;
  const args = ["find-generic-password", "-a", `${NOTARY_KEYCHAIN_ACCT_PREFIX}${profile}`];
  const keychain = (opts.keychain ?? "").trim();
  if (keychain) args.push(keychain);
  try {
    await exec("/usr/bin/security", args, { timeout: 5_000, maxBuffer: 64 * 1024 });
    return true;
  } catch {
    return false;
  }
}

export async function resolveEffectiveAppleNotaryAuth(opts = {}) {
  const direct = resolveAppleNotaryAuth(opts);
  if (direct) return direct;
  if (opts.disableAutoKeychainProfile || (opts.env !== undefined && opts.hasKeychainProfile === undefined)) return null;
  if (process.platform !== "darwin" && opts.hasKeychainProfile === undefined) return null;
  const env = opts.env ?? process.env;
  const profile = (opts.defaultProfile ?? DEFAULT_APPLE_NOTARY_PROFILE).trim();
  const keychain = (opts.keychain ?? env.KULO_APPLE_NOTARY_KEYCHAIN ?? "").trim();
  const exists = await (opts.hasKeychainProfile ?? hasLocalAppleNotaryProfile)(profile, { keychain, run: opts.run });
  return exists ? { mode: "keychain-profile", profile, autoDetected: true, ...(keychain ? { keychain } : {}) } : null;
}

export async function verifyMacGatekeeper(targetPath, opts = {}) {
  const exec = opts.run ?? run;
  const spctlArgs = targetPath.endsWith(".dmg")
    ? ["-a", "-t", "open", "--context", "context:primary-signature", "-v", targetPath]
    : ["-a", "-t", "exec", "-vv", targetPath];
  await exec("/usr/sbin/spctl", spctlArgs, { maxBuffer: 2 * 1024 * 1024 });
}

export async function notarizeMacArtifact(targetPath, opts = {}) {
  const auth = await resolveEffectiveAppleNotaryAuth(opts);
  if (!auth) {
    if (opts.requireNotarize) {
      throw new Error("缺少 Apple 公证凭据（请配置 KULO_APPLE_API_KEY_ID / KULO_APPLE_API_ISSUER_ID / KULO_APPLE_API_KEY_P8，或在本机钥匙串保存 kulo-notary / 设置 KULO_APPLE_NOTARY_PROFILE）。");
    }
    return false;
  }
  const exec = opts.run ?? run;
  return withTempDir("kulo-notary-", async (tmp) => {
    let authArgs;
    if (auth.mode === "keychain-profile") {
      authArgs = ["--keychain-profile", auth.profile, ...(auth.keychain ? ["--keychain", auth.keychain] : [])];
    } else {
      let keyFile = auth.keyPath;
      if (!keyFile) {
        keyFile = join(tmp, `AuthKey_${auth.keyId}.p8`);
        const raw = auth.keyP8.includes("BEGIN PRIVATE KEY")
          ? auth.keyP8
          : Buffer.from(auth.keyP8, "base64").toString("utf8");
        await fs.writeFile(keyFile, raw, { mode: 0o600 });
      }
      authArgs = ["--key", keyFile, "--key-id", auth.keyId, "--issuer", auth.issuerId];
    }
    let submitPath = targetPath;
    if (targetPath.endsWith(".app")) {
      submitPath = join(tmp, `${basename(targetPath, ".app")}.zip`);
      await exec("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", targetPath, submitPath], { maxBuffer: 4 * 1024 * 1024 });
    }
    await exec("/usr/bin/xcrun", [
      "notarytool", "submit", submitPath,
      ...authArgs,
      "--wait", "--timeout", "30m",
    ], { maxBuffer: 4 * 1024 * 1024 });
    await exec("/usr/bin/xcrun", ["stapler", "staple", targetPath], { maxBuffer: 2 * 1024 * 1024 });
    await exec("/usr/bin/xcrun", ["stapler", "validate", targetPath], { maxBuffer: 2 * 1024 * 1024 });
    if (opts.skipGatekeeperCheck !== true) await verifyMacGatekeeper(targetPath, { run: exec });
    return true;
  });
}

export async function createMacDmg(bundle, opts = {}) {
  const appName = opts.appName ?? basename(bundle, ".app"), ver = opts.version ?? "0.0.0", arch = opts.arch ?? process.arch;
  const dmg = join(opts.outputDir ?? dirname(dirname(bundle)), `${slug(appName)}-${ver}-darwin-${arch}.dmg`);
  return withTempDir("kulo-dmg-stage-", async (stg) => {
    await copyTree(bundle, join(stg, `${appName}.app`));
    await fs.symlink("/Applications", join(stg, "Applications"));
    await rmForce(dmg);
    await run("/usr/bin/hdiutil", ["create", "-volname", appName, "-srcfolder", stg, "-ov", "-format", "UDZO", dmg], { maxBuffer: 4 * 1024 * 1024 });
    const signed = opts.resolved ?? await resolveMacSignIdentity({ signIdentity: opts.signIdentity });
    if (signed.identity !== "-") {
      await run("/usr/bin/codesign", ["--force", "--sign", signed.identity, signed.useTimestamp ? "--timestamp" : "--timestamp=none", dmg]);
      if (signed.label.startsWith(DEV_ID) && opts.notarize !== false) {
        if (await notarizeMacArtifact(dmg, { ...opts.notary, requireNotarize: opts.requireNotarize })) {
          console.log(`已完成 macOS DMG 公证、钉票与 Gatekeeper 校验：${dmg}`);
        }
      } else if (opts.requireNotarize) {
        throw new Error("启用了强制公证（--require-notarize），但当前 DMG 未使用 Developer ID Application 证书签名。");
      }
    } else if (opts.requireNotarize) {
      throw new Error("启用了强制公证（--require-notarize），但未找到 Developer ID Application 签名证书。");
    }
    await writeSha256File(dmg);
    return dmg;
  });
}

// This helper belongs to the installed shell. Managed Web candidates cannot
// supply or change the program that requests user presence for an update.
export async function buildMacOwnerAuth(runtimeDir) {
  const helper = join(runtimeDir, OWNER_HELPER);
  await run("/usr/bin/clang", [
    "-fobjc-arc", "-fblocks", "-O2", "-arch", "arm64", "-mmacosx-version-min=13.0", "-Wall", "-Wextra", "-Werror",
    "-framework", "Foundation", "-framework", "AppKit", "-framework", "LocalAuthentication",
    join(SCRIPTS_DIR, "kulo-owner-auth.m"), "-o", helper,
  ]);
  return helper;
}

export async function verifyMacApp(bundle, opts = {}) {
  const t = resolveTarget(opts);
  check(await readMacBundleId(bundle) === t.appId, "安装包应用标识不匹配。");
  return verifyPackagedBundle(bundle, {
    platform: "darwin", resourcesRel: "Contents/Resources", executableRel: `Contents/MacOS/${t.appName}`,
    extraFiles: MAC_TRAY_ICONS,
    extraVerify: async ({ runtimeDir }) => {
      for (const entry of Array.isArray(opts.patchedUuids) ? opts.patchedUuids : []) {
        const { stdout: dump } = await run("/usr/bin/dwarfdump", ["--uuid", entry.executablePath]);
        check(!entry.slices.some((s) => !dump.includes(s.patchedUuid) || dump.includes(s.originalUuid)),
          `安装包可执行文件 Mach-O UUID 隔离校验失败：${entry.executablePath}`);
      }
      await verifyCodesign(bundle);
      if (opts.expectHardenedRuntime) {
        const { stderr, stdout } = await run("/usr/bin/codesign", ["-dv", "--verbose=2", bundle]);
        const info = `${stdout}\n${stderr}`;
        check(/flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)/i.test(info), `macOS 应用缺少 Hardened Runtime 标志：${bundle}`);
      }
      await verifyRecoveryCleanupRuntime(join(runtimeDir, "recovery"));
      const helper = await fs.lstat(join(runtimeDir, OWNER_HELPER));
      check(helper.isFile() && (helper.mode & 0o111) !== 0, "macOS 本机身份验证组件不可用。");
    },
  });
}

export async function packageMacApp(opts = {}) {
  check(process.platform === "darwin", "当前 macOS 打包仅支持在 macOS 上运行。");
  const requireNotarize = Boolean(opts.requireNotarize);
  const skipNotarize = Boolean(opts.skipNotarize) || process.env.KULO_SKIP_NOTARIZE === "1";
  check(!(requireNotarize && skipNotarize), "不能同时启用 --require-notarize 与 --skip-notarize。");
  const allowNotarize = opts.notarize !== false && !skipNotarize;
  const resolved = await resolveMacSignIdentity({ signIdentity: opts.signIdentity });
  if (requireNotarize && !resolved.label.startsWith(DEV_ID)) {
    throw new Error("启用了强制公证（--require-notarize），但未找到 Developer ID Application 签名证书。");
  }
  return stageElectronApp({
    platform: "darwin", options: opts, tempPrefix: "kulo-desktop-package-", resourcesRel: "Contents/Resources",
    resolveBundlePath: (dir, appName) => join(dir, `${appName}.app`),
    packagerOptions: ({ appName, appId }) => ({
      appBundleId: appId, appCategoryType: "public.app-category.productivity",
      icon: join(desktopRoot, "assets/kulo.icns"), darwinDarkModeSupport: true,
      extendInfo: {
        CFBundleDisplayName: appName, LSMinimumSystemVersion: "14.0",
        NSMicrophoneUsageDescription: "Kulo 使用麦克风进行语音输入和通话。",
        NSDesktopFolderUsageDescription: "Kulo 按你的授权处理桌面上的任务文件。",
        NSDocumentsFolderUsageDescription: "Kulo 按你的授权处理文稿中的任务文件。",
        NSDownloadsFolderUsageDescription: "Kulo 按你的授权处理下载目录中的任务文件。",
        NSCameraUsageDescription: "在你开启通话摄像头时，Kulo 将实时画面分享给所选模型。",
        NSLocalNetworkUsageDescription: "Kulo 按任务访问和诊断同一局域网内的设备与本地服务。",
        NSBluetoothAlwaysUsageDescription: "Kulo 通过蓝牙与手机 Muse App 完成一次性设备配对，用于向 Meta Muse 发送消息。",
        NSAppleEventsUsageDescription: "Kulo 按你的授权通过系统事件操作应用，或通过信息和邮件读取、发送内容。"
      },
    }),
    beforeFinalize: async ({ bundle, appId, appName }) => {
      const patchedUuids = await patchMacAppBundleUuids(bundle, { appId, appName });
      await buildMacOwnerAuth(join(bundle, "Contents/Resources/runtime"));
      // Sign embedded Mach-O payloads BEFORE finalizePackagedRelease hashes Contents/Resources/app into kulo-release.json.
      let resourcesSigned = false;
      if (resolved.identity !== "-") {
        const res = await signMacResourcesPayload(bundle, { resolved });
        resourcesSigned = true;
        console.log(`已预签内嵌 Mach-O 组件（${res.count} 个，Hardened Runtime: ${resolved.useHardenedRuntime ? "on" : "off"}）`);
      }
      return { patchedUuids, resourcesSigned };
    },
    afterFinalize: async ({ bundle, output, manifest, appName, appId, hookResult }) => {
      const { patchedUuids, resourcesSigned } = hookResult ?? {};
      const signed = await signMacAppBundle(bundle, {
        resolved, signIdentity: opts.signIdentity, appId, resourcesAlreadySigned: Boolean(resourcesSigned),
      });
      await verifyMacApp(bundle, { patchedUuids, expectHardenedRuntime: signed.useHardenedRuntime });
      const signedLabel = process.env.CI && signed.label.startsWith(DEV_ID) ? "Developer ID Application" : signed.label;
      console.log(`已构建：${bundle}（签名：${signedLabel}）`);
      if (signed.identity === "-") {
        console.warn("提示：当前使用 ad-hoc 临时签名；配置本机签名证书或 KULO_MAC_SIGN_IDENTITY 可保留系统权限。");
      } else if (signed.label.startsWith(DEV_ID) && allowNotarize) {
        if (await notarizeMacArtifact(bundle, { ...opts.notary, requireNotarize })) {
          console.log(`已完成 macOS 应用公证、钉票与 Gatekeeper 校验：${bundle}`);
        } else {
          console.warn("提示：未找到 Apple 公证凭据（KULO_APPLE_API_* 或本机钥匙串 kulo-notary），已跳过 notarytool 公证。");
        }
      }
      if (opts.createZip) console.log(`已生成自更新包：${await createMacZip(bundle, { appName, version: manifest.version, outputDir: output })}`);
      if (opts.createDmg) console.log(`已生成安装包：${await createMacDmg(bundle, { appName, version: manifest.version, outputDir: output, resolved: signed, signIdentity: opts.signIdentity, notarize: allowNotarize, notary: opts.notary, requireNotarize })}`);
      return bundle;
    },
  });
}
