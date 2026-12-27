import fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { patchMacAppBundleUuids } from "./macho-uuid.mjs";
import {
  APP_ID, check, copyTree, desktopRoot, readMacBundleId, resolveTarget, rmForce, run, slug,
  stageElectronApp, TRAY_BADGES, TRAY_TEMPLATES, verifyCodesign, verifyPackagedBundle,
  verifyRecoveryCleanupRuntime, withTempDir, writeSha256File,
} from "./payload.mjs";

const DEV_ID = "Developer ID Application:";
const adhoc = (source, extra) => ({ identity: "-", label: "ad-hoc", useTimestamp: false, source, ...extra });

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
    return { identity: exp, label: exp, source: "explicit", useTimestamp: exp.startsWith(DEV_ID) };
  }
  const list = opts.listIdentities ?? (async () =>
    (await run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { timeout: 5_000, maxBuffer: 256 * 1024 })).stdout);
  let ids = [];
  try { ids = parseCodeSigningIdentities(await list()); } catch { return adhoc("fallback-adhoc"); }
  const pick = ids.find((e) => /^Kulo\b/i.test(e.name)) ?? ids.find((e) => e.name.startsWith(DEV_ID)) ?? ids.find((e) => e.name.startsWith("Apple Development:"));
  return pick ? { identity: pick.hash, label: pick.name, source: "auto", useTimestamp: pick.name.startsWith(DEV_ID) } : adhoc("fallback-adhoc");
}

export async function signMacAppBundle(bundle, opts = {}) {
  const resolved = await resolveMacSignIdentity(opts), exec = opts.run ?? run, appId = opts.appId ?? APP_ID;
  const sign = (id, ts) => exec("/usr/bin/codesign", [
    "--force", "--deep", "--sign", id, "--preserve-metadata=entitlements",
    ...(id === "-" ? ["--identifier", appId] : [ts ? "--timestamp" : "--timestamp=none"]), bundle,
  ], { maxBuffer: 1024 * 1024 });
  if (resolved.identity === "-") { await sign("-", false); return resolved; }
  try { await sign(resolved.identity, Boolean(resolved.useTimestamp)); return resolved; }
  catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (resolved.source === "explicit") throw e;
    if (resolved.label.startsWith(DEV_ID)) throw new Error(`Developer ID 签名失败（钥匙串可能已锁定，禁止静默降级为 ad-hoc）：${msg}`, { cause: e });
    await sign("-", false);
    return adhoc("fallback-adhoc", { fallbackReason: msg });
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
  if (!keyId || !issuerId || (!keyPath && !keyP8)) return null;
  return { keyId, issuerId, ...(keyPath ? { keyPath } : {}), ...(keyP8 ? { keyP8 } : {}) };
}

export async function notarizeMacArtifact(targetPath, opts = {}) {
  const auth = resolveAppleNotaryAuth(opts);
  if (!auth) return false;
  const exec = opts.run ?? run;
  return withTempDir("kulo-notary-", async (tmp) => {
    let keyFile = auth.keyPath;
    if (!keyFile) {
      keyFile = join(tmp, `AuthKey_${auth.keyId}.p8`);
      const raw = auth.keyP8.includes("BEGIN PRIVATE KEY")
        ? auth.keyP8
        : Buffer.from(auth.keyP8, "base64").toString("utf8");
      await fs.writeFile(keyFile, raw, { mode: 0o600 });
    }
    let submitPath = targetPath;
    if (targetPath.endsWith(".app")) {
      submitPath = join(tmp, `${basename(targetPath, ".app")}.zip`);
      await exec("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", targetPath, submitPath], { maxBuffer: 4 * 1024 * 1024 });
    }
    await exec("/usr/bin/xcrun", [
      "notarytool", "submit", submitPath,
      "--key", keyFile, "--key-id", auth.keyId, "--issuer", auth.issuerId,
      "--wait", "--timeout", "30m",
    ], { maxBuffer: 4 * 1024 * 1024 });
    await exec("/usr/bin/xcrun", ["stapler", "staple", targetPath], { maxBuffer: 2 * 1024 * 1024 });
    await exec("/usr/bin/xcrun", ["stapler", "validate", targetPath], { maxBuffer: 2 * 1024 * 1024 });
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
    const signed = await resolveMacSignIdentity({ signIdentity: opts.signIdentity });
    if (signed.identity !== "-") {
      await run("/usr/bin/codesign", ["--force", "--sign", signed.identity, signed.useTimestamp ? "--timestamp" : "--timestamp=none", dmg]);
      if (signed.label.startsWith(DEV_ID) && opts.notarize !== false) {
        if (await notarizeMacArtifact(dmg, opts.notary)) console.log(`已完成 macOS DMG 公证：${dmg}`);
      }
    }
    await writeSha256File(dmg);
    return dmg;
  });
}

export async function verifyMacApp(bundle, opts = {}) {
  const t = resolveTarget(opts);
  check(await readMacBundleId(bundle) === t.appId, "安装包应用标识不匹配。");
  return verifyPackagedBundle(bundle, {
    platform: "darwin", resourcesRel: "Contents/Resources", executableRel: `Contents/MacOS/${t.appName}`,
    extraFiles: [...TRAY_TEMPLATES, ...TRAY_BADGES],
    extraVerify: async ({ runtimeDir }) => {
      for (const entry of Array.isArray(opts.patchedUuids) ? opts.patchedUuids : []) {
        const { stdout: dump } = await run("/usr/bin/dwarfdump", ["--uuid", entry.executablePath]);
        check(!entry.slices.some((s) => !dump.includes(s.patchedUuid) || dump.includes(s.originalUuid)),
          `安装包可执行文件 Mach-O UUID 隔离校验失败：${entry.executablePath}`);
      }
      await verifyCodesign(bundle);
      await verifyRecoveryCleanupRuntime(join(runtimeDir, "recovery"));
    },
  });
}

export async function packageMacApp(opts = {}) {
  check(process.platform === "darwin", "当前 macOS 打包仅支持在 macOS 上运行。");
  return stageElectronApp({
    platform: "darwin", options: opts, tempPrefix: "kulo-desktop-package-", resourcesRel: "Contents/Resources",
    resolveBundlePath: (dir, appName) => join(dir, `${appName}.app`),
    packagerOptions: ({ appName, appId }) => ({
      appBundleId: appId, appCategoryType: "public.app-category.productivity",
      icon: join(desktopRoot, "assets/kulo.icns"), darwinDarkModeSupport: true,
      extendInfo: {
        CFBundleDisplayName: appName, LSMinimumSystemVersion: "14.0",
        NSMicrophoneUsageDescription: "Kulo 使用麦克风进行语音输入和通话。",
        NSCameraUsageDescription: "在你开启通话摄像头时，Kulo 将实时画面分享给所选模型。",
        NSLocalNetworkUsageDescription: "Kulo 按任务访问和诊断同一局域网内的设备与本地服务。",
        NSAppleEventsUsageDescription: "Kulo 在你连接消息和邮件后，按任务读取内容、发送消息或邮件。",
      },
    }),
    beforeFinalize: ({ bundle, appId, appName }) => patchMacAppBundleUuids(bundle, { appId, appName }),
    afterFinalize: async ({ bundle, output, manifest, appName, appId, hookResult: patchedUuids }) => {
      const signed = await signMacAppBundle(bundle, { signIdentity: opts.signIdentity, appId });
      await verifyMacApp(bundle, { patchedUuids });
      const signedLabel = process.env.CI && signed.label.startsWith(DEV_ID) ? "Developer ID Application" : signed.label;
      console.log(`已构建：${bundle}（签名：${signedLabel}）`);
      if (signed.identity === "-") console.warn("提示：当前使用 ad-hoc 临时签名；配置本机签名证书或 KULO_MAC_SIGN_IDENTITY 可保留系统权限。");
      else if (signed.label.startsWith(DEV_ID) && opts.notarize !== false && (opts.createDmg || opts.createZip)) {
        if (await notarizeMacArtifact(bundle, opts.notary)) console.log(`已完成 macOS 应用公证与钉票：${bundle}`);
        else console.warn("提示：未配置 Apple 公证凭据（KULO_APPLE_API_KEY_ID / ISSUER_ID / P8），已跳过 notarytool 公证。");
      }
      if (opts.createZip) console.log(`已生成自更新包：${await createMacZip(bundle, { appName, version: manifest.version, outputDir: output })}`);
      if (opts.createDmg) console.log(`已生成安装包：${await createMacDmg(bundle, { appName, version: manifest.version, outputDir: output, signIdentity: opts.signIdentity, notarize: opts.notarize, notary: opts.notary })}`);
      return bundle;
    },
  });
}
