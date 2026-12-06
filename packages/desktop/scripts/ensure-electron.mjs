import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const req = createRequire(import.meta.url), readJson = async (f) => JSON.parse(await fs.readFile(f, "utf8"));

export async function ensureElectron() {
  const mp = req.resolve("electron/package.json"), dir = dirname(mp), { version } = await readJson(mp), p = process.platform;
  const binary = p === "darwin" ? "Electron.app/Contents/MacOS/Electron" : p === "win32" ? "electron.exe" : "electron";
  const exe = join(dir, "dist", binary);
  try {
    if ((await fs.readFile(join(dir, "dist/version"), "utf8")).trim().replace(/^v/, "") === version) {
      await fs.access(exe, fs.constants.X_OK); return exe;
    }
  } catch (e) { if (e.code !== "ENOENT" && e.code !== "EACCES") throw e; }
  const dep = createRequire(mp);
  const { downloadArtifact } = await import(pathToFileURL(dep.resolve("@electron/get")).href);
  const { default: extractZip } = await import(pathToFileURL(dep.resolve("@electron-internal/extract-zip")).href);
  const checksums = await readJson(join(dir, "checksums.json"));
  const downloader = {
    download: (url, target) => new Promise((res, rej) => {
      const c = spawn(p === "win32" ? "curl.exe" : "curl",
        ["--fail", "--location", "--silent", "--show-error", "--connect-timeout", "30", "--max-time", "600", "--output", target, url],
        { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
      c.once("error", rej); c.once("exit", (code) => (code === 0 ? res() : rej(new Error(`Electron 下载失败（${code}）。`))));
    }),
  };
  console.log(`正在准备 Electron ${version}（${p}/${process.arch}）…`);
  const archive = await downloadArtifact({ version, artifactName: "electron", platform: p, arch: process.arch, checksums, downloader });
  await extractZip(archive, { dir: join(dir, "dist") });
  await fs.writeFile(join(dir, "path.txt"), binary);
  return exe;
}
