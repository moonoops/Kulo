export * from "./payload.mjs";
export * from "./payload-prune.mjs";
export * from "./package-mac.mjs";
export * from "./package-win.mjs";
export * from "./package-linux.mjs";

import { isDirectRun } from "./payload.mjs";
import { packageMacApp } from "./package-mac.mjs";
import { packageWindowsApp } from "./package-win.mjs";
import { packageLinuxApp } from "./package-linux.mjs";

const PACKAGERS = { darwin: packageMacApp, win32: packageWindowsApp, linux: packageLinuxApp };
export function packageDesktopApp(opts = {}) {
  const plat = opts.platform ?? process.platform, fn = PACKAGERS[plat];
  if (!fn) throw new Error(`不支持的桌面打包平台：${plat}`);
  return fn(opts);
}
const flag = (argv, name) => argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
if (isDirectRun(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes("--dev") || flag(argv, "--channel") === "dev") {
    console.error("Kulo Dev 已移除，桌面客户端仅构建唯一正式版 Kulo.app。");
    process.exitCode = 1;
  } else {
    packageDesktopApp({
      platform: flag(argv, "--platform"),
      updateTrustFile: flag(argv, "--update-trust-file") ?? (process.env.KULO_UPDATE_TRUST_FILE?.trim() || undefined),
      createDmg: argv.includes("--dmg"),
      createZip: argv.includes("--zip") || argv.includes("--dmg"),
      runtimeOnly: argv.includes("--runtime-only"),
      requireInstaller: argv.includes("--require-installer"), requireDeb: argv.includes("--require-deb"),
      requireNotarize: argv.includes("--require-notarize") || process.env.KULO_REQUIRE_NOTARIZE === "1",
      skipNotarize: argv.includes("--skip-notarize") || process.env.KULO_SKIP_NOTARIZE === "1",
    }).catch((e) => { console.error(e instanceof Error ? e.message : "Kulo 桌面打包失败。"); process.exitCode = 1; });
  }
}
