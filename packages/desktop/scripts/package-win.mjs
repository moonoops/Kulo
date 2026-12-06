import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, desktopRoot, resolveTarget, run, slug, stageElectronApp, verifyPackagedBundle, writeSha256File } from "./payload.mjs";

const WIN_ASSETS = ["assets/kulo.ico", "assets/kulo-tray-light.png", "assets/kulo-tray-dark.png"], E = process.env;

async function resolveMakensis() {
  const list = [E.KULO_MAKENSIS_PATH, "makensis.exe", "C:\\Program Files (x86)\\NSIS\\makensis.exe", "C:\\Program Files\\NSIS\\makensis.exe"];
  for (const c of list.filter(Boolean)) {
    if (isAbsolute(c)) { if (existsSync(c)) return c; continue; }
    try { await run(c, ["-VERSION"], { timeout: 5_000, windowsHide: true }); return c; } catch { /* next */ }
  }
}
async function signWin(file, opts = {}) {
  const pfx = (opts.pfxPath ?? E.KULO_WIN_CERT_PFX)?.trim();
  if (!pfx) return false;
  check(existsSync(pfx), `Windows 签名证书文件不存在：${pfx}`);
  const pwd = opts.pfxPassword ?? E.KULO_WIN_CERT_PASSWORD, tool = opts.signtool ?? E.KULO_SIGNTOOL_PATH ?? "signtool.exe";
  const ts = opts.timestampUrl ?? E.KULO_WIN_TIMESTAMP_URL ?? "http://timestamp.digicert.com";
  await run(tool, ["sign", "/fd", "SHA256", "/f", pfx, ...(pwd ? ["/p", pwd] : []), "/tr", ts, "/td", "SHA256", file], { maxBuffer: 2 * 1024 * 1024, windowsHide: true });
  return true;
}
export const verifyWindowsApp = (bundleDir, opts = {}) =>
  verifyPackagedBundle(bundleDir, { platform: "win32", resourcesRel: "resources", executableRel: `${resolveTarget(opts).appName}.exe`, extraFiles: WIN_ASSETS });

export async function packageWindowsApp(opts = {}) {
  check(process.platform === "win32", "当前 Windows 打包仅支持在 Windows 上运行。");
  const icon = join(desktopRoot, "assets/kulo.ico");
  return stageElectronApp({
    platform: "win32", options: opts, tempPrefix: "kulo-desktop-win-", resourcesRel: "resources",
    packagerOptions: ({ appName, appId }) => ({
      icon,
      win32metadata: { CompanyName: "Kulo", FileDescription: appName, OriginalFilename: `${appName}.exe`, ProductName: appName, InternalName: appId },
    }),
    afterFinalize: async ({ bundle, output, manifest, appName, appId, channel }) => {
      await signWin(join(bundle, `${appName}.exe`), opts);
      await verifyWindowsApp(bundle, { channel });
      console.log(`已构建 Windows 应用：${bundle}（通道：${channel}）`);
      const nsis = await resolveMakensis();
      if (!nsis) { check(!opts.requireInstaller, "未检测到 makensis.exe，无法构建 Windows NSIS 安装包。"); return bundle; }
      const out = join(output, `${slug(appName)}-Setup-${manifest.version}-win32-${process.arch}.exe`);
      const { stderr } = await run(nsis, [
        "/V3", `/DAPP_NAME=${appName}`, `/DAPP_ID=${appId}`, `/DAPP_VERSION=${manifest.version}`,
        `/DSOURCE_DIR=${bundle}`, `/DOUTPUT_FILE=${out}`, `/DICON_FILE=${icon}`,
        fileURLToPath(new URL("./nsis/installer.nsi", import.meta.url)),
      ], { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
      if (stderr?.trim()) console.warn(`makensis 提示：\n${stderr.trim()}`);
      await signWin(out, opts);
      await writeSha256File(out);
      console.log(`已生成 Windows 安装包：${out}`);
      return out;
    },
  });
}
