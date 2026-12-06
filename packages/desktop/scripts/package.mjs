import path from "node:path";
import { pathToFileURL } from "node:url";

export {
  APP_ID, APP_NAME, RELEASE_APP_ID, RELEASE_APP_NAME,
  assertClosedLinks, assertRegularFile, contained, createBuildIdentity, desktopRoot,
  finalizePackagedRelease, materializeWindowsNodeModules, portableNode, prepareAgentClis,
  prepareMacAgentClis, prepareRecoveryRuntime, prepareRuntimePayload, preserveConnectorBroker,
  readUpdateTrustFile, repairDeployedSelfLink, resolveDesktopChannel, resolvePnpmInvocation,
  runPackagedSmokeTest, stageElectronApp, verifyPackagedBundle, verifyRecoveryCleanupRuntime,
  withPreservedWorkspaceState, workspaceRoot, writeSha256File,
} from "./payload.mjs";
export { createMacDmg, packageMacApp, parseCodeSigningIdentities, resolveMacSignIdentity, signMacAppBundle, verifyMacApp } from "./package-mac.mjs";
export { packageWindowsApp, verifyWindowsApp } from "./package-win.mjs";
export { packageLinuxApp, packageLinuxRuntime, renderLinuxCliWrapper, renderLinuxRuntimeHostWrapper, verifyLinuxApp } from "./package-linux.mjs";

import { packageMacApp } from "./package-mac.mjs";
import { packageWindowsApp } from "./package-win.mjs";
import { packageLinuxApp, packageLinuxRuntime } from "./package-linux.mjs";

export async function packageDesktopApp(opts = {}) {
  const plat = opts.platform ?? process.platform;
  if (plat === "darwin") return packageMacApp(opts);
  if (plat === "win32") return packageWindowsApp(opts);
  if (plat === "linux") return opts.runtimeOnly ? packageLinuxRuntime(opts) : packageLinuxApp(opts);
  throw new Error(`不支持的桌面打包平台：${plat}`);
}

const flagVal = (argv, flag) => argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  packageDesktopApp({
    channel: flagVal(argv, "--channel") ?? (argv.includes("--release") ? "release" : argv.includes("--dev") ? "dev" : undefined),
    platform: flagVal(argv, "--platform"),
    updateTrustFile: flagVal(argv, "--update-trust-file") ?? (process.env.KULO_UPDATE_TRUST_FILE?.trim() || undefined),
    createDmg: argv.includes("--dmg"), runtimeOnly: argv.includes("--runtime-only"),
    requireInstaller: argv.includes("--require-installer"), requireDeb: argv.includes("--require-deb"),
  }).catch((e) => { console.error(e instanceof Error ? e.message : "Kulo 桌面打包失败。"); process.exitCode = 1; });
}
