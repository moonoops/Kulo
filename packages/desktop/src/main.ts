import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { app, clipboard, dialog } from "electron";
import { resolveDesktopAppIdentity, resolveDesktopDataDirectory, resolvePackagedRescuePath } from "./desktop-config.js";
import { ensurePrivateDirSync } from "./desktop-fs.js";

const identity = resolveDesktopAppIdentity();
const appName = identity.appName;
let dataDir: string | undefined;
app.setName(appName);
if (process.platform === "win32") app.setAppUserModelId(identity.bundleId);
void app.whenReady().then(() => { app.dock?.setIcon(fileURLToPath(new URL("../assets/kulo-icon.png", import.meta.url))); });

try {
  dataDir = resolveDesktopDataDirectory(process.argv, path.join(app.getPath("appData"), appName));
  const sessionDir = path.join(dataDir, "chromium");
  app.setPath("userData", dataDir);
  ensurePrivateDirSync(sessionDir, "桌面会话目录不可用。", false);
  app.setPath("sessionData", sessionDir);
  await import("./shell.js");
} catch (error) {
  if (!dataDir) { dialog.showErrorBox(appName, "Kulo 数据目录参数无效。"); app.exit(1); }
  await app.whenReady();
  let instructions = dataDir ? `Kulo 数据目录：${dataDir}` : "Kulo 数据目录参数无效，请检查启动参数。";
  let diagnostic = error instanceof Error ? error.name : "Error";
  if (dataDir) {
    try {
      const { RecoveryManager, redactDiagnosticText } = await import("@kulo/recovery");
      instructions = await new RecoveryManager(dataDir).repairInstructions();
      diagnostic = redactDiagnosticText(error instanceof Error ? error.stack ?? error.message : String(error)).slice(0, 16_384);
    } catch { instructions += "\n恢复模块无法加载，请使用独立救援入口检查。"; }
    try {
      const dir = path.join(dataDir, "recovery");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, "bootstrap-failure.json"), JSON.stringify({ at: Date.now(), phase: "desktop-import", error: diagnostic }), { mode: 0o600 });
    } catch { console.error("Kulo 启动诊断未能保存，请使用独立救援入口检查。"); }
  }
  const launcher = app.isPackaged ? resolvePackagedRescuePath(process.resourcesPath, process.platform) : undefined;
  if (launcher) instructions += `\n独立救援入口：${launcher}`;
  const res = await dialog.showMessageBox({
    type: "error", title: appName, message: "Kulo 暂时无法启动。",
    buttons: ["复制修复信息", "退出"], defaultId: 0, cancelId: 1,
  });
  if (res.response === 0) clipboard.writeText(instructions);
  app.exit(1);
}
