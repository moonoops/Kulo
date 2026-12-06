import fs from "node:fs/promises";
import path from "node:path";
import { patchMacAppBundleUuids } from "./macho-uuid.mjs";
import {
  APP_ID, copyTree, desktopRoot, readMacBundleId, resolveDesktopChannel, run, stageElectronApp,
  TRAY_BADGES, TRAY_TEMPLATES, verifyPackagedBundle, verifyRecoveryCleanupRuntime, withTempDir, writeSha256File,
} from "./payload.mjs";

const ADHOC = { identity: "-", label: "ad-hoc", useTimestamp: false };

export function parseCodeSigningIdentities(output) {
  const out = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(?:\s+\(([^)]+)\))?\s*$/.exec(line);
    if (m && !(m[3] && /CSSMERR|REVOKED|EXPIRED|INVALID/i.test(m[3]))) out.push({ hash: m[1].toUpperCase(), name: m[2] });
  }
  return out;
}

export async function resolveMacSignIdentity(opts = {}) {
  const raw = opts.signIdentity ?? process.env.KULO_MAC_SIGN_IDENTITY;
  const explicit = typeof raw === "string" ? raw.trim() : "";
  if (explicit) {
    if (explicit === "-" || explicit.toLowerCase() === "adhoc") return { ...ADHOC, source: "explicit-adhoc" };
    if (explicit.length > 256 || /[\x00-\x1f\x7f]/.test(explicit) || explicit.startsWith("-")) {
      throw new Error("macOS 签名证书标识无效。");
    }
    return { identity: explicit, label: explicit, source: "explicit", useTimestamp: explicit.startsWith("Developer ID Application:") };
  }
  const list = opts.listIdentities ?? (async () => (
    await run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { timeout: 5_000, maxBuffer: 256 * 1024 })
  ).stdout);
  let ids = [];
  try { ids = parseCodeSigningIdentities(await list()); }
  catch { return { ...ADHOC, source: "fallback-adhoc" }; }
  const pick = ids.find((e) => /^Kulo\b/i.test(e.name))
    ?? ids.find((e) => e.name.startsWith("Developer ID Application:"))
    ?? ids.find((e) => e.name.startsWith("Apple Development:"));
  return pick
    ? { identity: pick.hash, label: pick.name, source: "auto", useTimestamp: pick.name.startsWith("Developer ID Application:") }
    : { ...ADHOC, source: "fallback-adhoc" };
}

export async function signMacAppBundle(bundle, opts = {}) {
  const resolved = await resolveMacSignIdentity(opts);
  const exec = opts.run ?? run, appId = opts.appId ?? APP_ID;
  const sign = (id, ts) => exec("/usr/bin/codesign", id === "-"
    ? ["--force", "--deep", "--sign", "-", "--preserve-metadata=entitlements", "--identifier", appId, bundle]
    : ["--force", "--deep", "--sign", id, "--preserve-metadata=entitlements", ts ? "--timestamp" : "--timestamp=none", bundle],
  { maxBuffer: 1024 * 1024 });
  if (resolved.identity === "-") { await sign("-", false); return resolved; }
  try { await sign(resolved.identity, Boolean(resolved.useTimestamp)); return resolved; }
  catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (resolved.source === "explicit") throw e;
    if (resolved.label.startsWith("Developer ID Application:")) {
      throw new Error(`Developer ID 签名失败（钥匙串可能已锁定，禁止静默降级为 ad-hoc）：${msg}`, { cause: e });
    }
    await sign("-", false);
    return { ...ADHOC, source: "fallback-adhoc", fallbackReason: msg };
  }
}

export async function createMacDmg(bundle, opts = {}) {
  const appName = opts.appName ?? path.basename(bundle, ".app");
  const version = opts.version ?? "0.0.0", arch = opts.arch ?? process.arch;
  const dmgPath = path.join(
    opts.outputDir ?? path.dirname(path.dirname(bundle)),
    `${appName.replace(/\s+/g, "-")}-${version}-darwin-${arch}.dmg`,
  );
  return withTempDir("kulo-dmg-stage-", async (staging) => {
    await copyTree(bundle, path.join(staging, `${appName}.app`));
    await fs.symlink("/Applications", path.join(staging, "Applications"));
    await fs.rm(dmgPath, { force: true });
    await run("/usr/bin/hdiutil", ["create", "-volname", appName, "-srcfolder", staging, "-ov", "-format", "UDZO", dmgPath], { maxBuffer: 4 * 1024 * 1024 });
    const signed = await resolveMacSignIdentity({ signIdentity: opts.signIdentity });
    if (signed.identity !== "-") {
      await run("/usr/bin/codesign", ["--force", "--sign", signed.identity, signed.useTimestamp ? "--timestamp" : "--timestamp=none", dmgPath]);
    }
    await writeSha256File(dmgPath);
    return dmgPath;
  });
}

export async function verifyMacApp(bundle, opts = {}) {
  const target = opts.appName && opts.appId ? opts : resolveDesktopChannel({ channel: opts.channel });
  if (await readMacBundleId(bundle) !== target.appId) throw new Error("安装包应用标识不匹配。");
  return verifyPackagedBundle(bundle, {
    platform: "darwin", resourcesRel: "Contents/Resources", executableRel: `Contents/MacOS/${target.appName}`,
    extraFiles: [...TRAY_TEMPLATES, ...TRAY_BADGES],
    extraVerify: async ({ runtimeDir }) => {
      for (const entry of Array.isArray(opts.patchedUuids) ? opts.patchedUuids : []) {
        const { stdout: dump } = await run("/usr/bin/dwarfdump", ["--uuid", entry.executablePath]);
        if (entry.slices.some((s) => !dump.includes(s.patchedUuid) || dump.includes(s.originalUuid))) {
          throw new Error(`安装包可执行文件 Mach-O UUID 隔离校验失败：${entry.executablePath}`);
        }
      }
      await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
      await verifyRecoveryCleanupRuntime(path.join(runtimeDir, "recovery"));
    },
  });
}

export async function packageMacApp(opts = {}) {
  if (process.platform !== "darwin") throw new Error("当前 macOS 打包仅支持在 macOS 上运行。");
  return stageElectronApp({
    platform: "darwin", options: opts, tempPrefix: "kulo-desktop-package-", resourcesRel: "Contents/Resources",
    resolveBundlePath: (dir, appName) => path.join(dir, `${appName}.app`),
    packagerOptions: ({ appName, appId }) => ({
      appBundleId: appId, appCategoryType: "public.app-category.productivity",
      icon: path.join(desktopRoot, "assets/kulo.icns"), darwinDarkModeSupport: true,
      extendInfo: {
        CFBundleDisplayName: appName, LSMinimumSystemVersion: "14.0",
        NSMicrophoneUsageDescription: "Kulo 使用麦克风进行语音输入和通话。",
        NSLocalNetworkUsageDescription: "Kulo 按任务访问和诊断同一局域网内的设备与本地服务。",
        NSAppleEventsUsageDescription: "Kulo 在你连接消息和邮件后，按任务读取内容、发送消息或邮件。",
      },
    }),
    beforeFinalize: ({ bundle, appId, appName }) => patchMacAppBundleUuids(bundle, { appId, appName }),
    afterFinalize: async ({ bundle, output, manifest, appName, appId, channel, hookResult: patchedUuids }) => {
      const signed = await signMacAppBundle(bundle, { signIdentity: opts.signIdentity, appId });
      await verifyMacApp(bundle, { channel, patchedUuids });
      console.log(`已构建：${bundle}（通道：${channel}，签名：${signed.label}）`);
      if (signed.identity === "-") console.warn("提示：当前使用 ad-hoc 临时签名；配置本机签名证书或 KULO_MAC_SIGN_IDENTITY 可保留系统权限。");
      if (opts.createDmg) {
        const dmg = await createMacDmg(bundle, { appName, version: manifest.version, outputDir: output, signIdentity: opts.signIdentity });
        console.log(`已生成安装包：${dmg}`);
      }
      return bundle;
    },
  });
}
