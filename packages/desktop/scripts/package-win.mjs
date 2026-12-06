import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { desktopRoot, resolveDesktopChannel, run, stageElectronApp, verifyPackagedBundle, writeSha256File } from "./payload.mjs";

const WIN_ASSETS = ["assets/kulo.ico", "assets/kulo-tray-light.png", "assets/kulo-tray-dark.png"];

async function resolveMakensis() {
  for (const c of [process.env.KULO_MAKENSIS_PATH, "makensis.exe", "C:\\Program Files (x86)\\NSIS\\makensis.exe", "C:\\Program Files\\NSIS\\makensis.exe"].filter(Boolean)) {
    if (path.isAbsolute(c)) { if (existsSync(c)) return c; continue; }
    try { await run(c, ["-VERSION"], { timeout: 5_000, windowsHide: true }); return c; } catch { /* next */ }
  }
  return undefined;
}

async function signWindowsBinary(filePath, opts = {}) {
  const pfx = (opts.pfxPath ?? process.env.KULO_WIN_CERT_PFX)?.trim();
  if (!pfx) return false;
  if (!existsSync(pfx)) throw new Error(`Windows 签名证书文件不存在：${pfx}`);
  const pwd = opts.pfxPassword ?? process.env.KULO_WIN_CERT_PASSWORD;
  const signtool = opts.signtool ?? process.env.KULO_SIGNTOOL_PATH ?? "signtool.exe";
  const ts = opts.timestampUrl ?? process.env.KULO_WIN_TIMESTAMP_URL ?? "http://timestamp.digicert.com";
  await run(signtool, ["sign", "/fd", "SHA256", "/f", pfx, ...(pwd ? ["/p", pwd] : []), "/tr", ts, "/td", "SHA256", filePath], {
    maxBuffer: 2 * 1024 * 1024, windowsHide: true,
  });
  return true;
}

export async function verifyWindowsApp(bundleDir, opts = {}) {
  const target = opts.appName && opts.appId ? opts : resolveDesktopChannel({ channel: opts.channel });
  return verifyPackagedBundle(bundleDir, { platform: "win32", resourcesRel: "resources", executableRel: `${target.appName}.exe`, extraFiles: WIN_ASSETS });
}

export async function packageWindowsApp(opts = {}) {
  if (process.platform !== "win32") throw new Error("当前 Windows 打包仅支持在 Windows 上运行。");
  const icon = path.join(desktopRoot, "assets/kulo.ico");
  return stageElectronApp({
    platform: "win32", options: opts, tempPrefix: "kulo-desktop-win-", resourcesRel: "resources",
    packagerOptions: ({ appName, appId }) => ({
      icon, win32metadata: { CompanyName: "Kulo", FileDescription: appName, OriginalFilename: `${appName}.exe`, ProductName: appName, InternalName: appId },
    }),
    afterFinalize: async ({ bundle: bundleDir, output, manifest, appName, appId, channel }) => {
      await signWindowsBinary(path.join(bundleDir, `${appName}.exe`), opts);
      await verifyWindowsApp(bundleDir, { channel });
      console.log(`已构建 Windows 应用：${bundleDir}（通道：${channel}）`);
      const makensis = await resolveMakensis();
      if (!makensis) {
        if (opts.requireInstaller) throw new Error("未检测到 makensis.exe，无法构建 Windows NSIS 安装包。");
        return bundleDir;
      }
      const installer = path.join(output, `${appName.replace(/\s+/g, "-")}-Setup-${manifest.version}-win32-${process.arch}.exe`);
      const { stderr } = await run(makensis, [
        "/V3", `/DAPP_NAME=${appName}`, `/DAPP_ID=${appId}`, `/DAPP_VERSION=${manifest.version}`,
        `/DSOURCE_DIR=${bundleDir}`, `/DOUTPUT_FILE=${installer}`, `/DICON_FILE=${icon}`,
        fileURLToPath(new URL("./nsis/installer.nsi", import.meta.url)),
      ], { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
      if (stderr?.trim()) console.warn(`makensis 提示：\n${stderr.trim()}`);
      await signWindowsBinary(installer, opts);
      await writeSha256File(installer);
      console.log(`已生成 Windows 安装包：${installer}`);
      return installer;
    },
  });
}
