import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const hubRoot = path.resolve(__dirname, "..");
const manifestPath = path.join(hubRoot, "native", "llama-manifest.json");

function isSharedRuntimeLib(name, platform) {
  if (name === "LICENSE") return true;
  if (platform === "darwin") {
    return /^lib(?:llama|ggml|mtmd).*\.dylib$/i.test(name);
  }
  if (platform === "linux") {
    return /^lib(?:llama|ggml|mtmd).*\.so(?:\.\d+)*$/i.test(name);
  }
  if (platform === "win32") {
    return /\.dll$/i.test(name);
  }
  return false;
}

async function sha256File(filePath) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) h.update(chunk);
  return h.digest("hex");
}

async function downloadToFile(url, destPath) {
  const res = await fetch(url, { headers: { "User-Agent": "kulo-llama-provisioner" }, redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`下载 llama.cpp 运行时失败 (HTTP ${res.status}): ${url}`);
  const out = await fs.open(destPath, "wx", 0o600);
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value?.byteLength) await out.writeFile(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    await out.close().catch(() => {});
  }
}

async function findExtractedDir(rootDir, exeName) {
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  if (entries.some((e) => e.name === exeName)) return rootDir;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const sub = path.join(rootDir, e.name);
    if (existsSync(path.join(sub, exeName))) return sub;
    const nested = await findExtractedDir(sub, exeName).catch(() => null);
    if (nested) return nested;
  }
  throw new Error(`解压结果中未找到 ${exeName}`);
}

export async function ensureLlamaRuntime(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const targetKey = `${platform}-${arch}`;
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const spec = manifest.targets?.[targetKey];
  if (!spec) {
    throw new Error(`llama-manifest.json 未配置目标平台：${targetKey}`);
  }
  const destDir = opts.destDir ?? path.join(hubRoot, "native", `llama-${targetKey}`);
  const exePath = path.join(destDir, spec.executable);
  const stampPath = path.join(destDir, ".manifest.json");
  if (!opts.force && existsSync(exePath) && existsSync(stampPath)) {
    try {
      const stamp = JSON.parse(await fs.readFile(stampPath, "utf8"));
      if (stamp.tag === manifest.tag && stamp.target === targetKey && stamp.sha256 === spec.sha256) {
        return { destDir, exePath, tag: manifest.tag, cached: true };
      }
    } catch { /* re-provision */ }
  }

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `kulo-llama-${targetKey}-`));
  try {
    const archivePath = opts.archivePath
      ? path.resolve(opts.archivePath)
      : path.join(tmpRoot, spec.archive);
    if (!opts.archivePath) {
      await downloadToFile(spec.url, archivePath);
    }
    const gotSha = await sha256File(archivePath);
    if (gotSha !== spec.sha256) {
      throw new Error(`llama.cpp 安装包 SHA-256 校验失败（期望 ${spec.sha256}，实际 ${gotSha}）。`);
    }
    const extractDir = path.join(tmpRoot, "extract");
    await fs.mkdir(extractDir, { recursive: true });
    if (spec.archive.endsWith(".tar.gz")) {
      await execFileAsync("tar", ["-xzf", archivePath, "-C", extractDir], { maxBuffer: 4 * 1024 * 1024 });
    } else if (spec.archive.endsWith(".zip")) {
      if (process.platform === "win32") {
        await execFileAsync("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${archivePath}' -DestinationPath '${extractDir}' -Force`]);
      } else {
        await execFileAsync("unzip", ["-q", archivePath, "-d", extractDir], { maxBuffer: 4 * 1024 * 1024 });
      }
    } else {
      throw new Error(`不支持的归档格式：${spec.archive}`);
    }

    const srcDir = await findExtractedDir(extractDir, spec.executable);
    const stageDir = path.join(tmpRoot, "stage");
    await fs.mkdir(stageDir, { recursive: true, mode: 0o755 });

    const wantedNames = Array.isArray(spec.files) && spec.files.length
      ? spec.files
      : (await fs.readdir(srcDir)).filter((name) => name === spec.executable || isSharedRuntimeLib(name, platform));

    const copiedFiles = {};
    for (const name of wantedNames) {
      const srcPath = path.join(srcDir, name);
      if (!existsSync(srcPath)) {
        throw new Error(`llama.cpp 运行时缺少文件：${name}`);
      }
      // Dereference internal version symlinks into standalone regular files so packaged bundles stay symlink-free.
      const realSrc = await fs.realpath(srcPath);
      const outPath = path.join(stageDir, name);
      await fs.copyFile(realSrc, outPath);
      if (platform !== "win32") {
        const isExec = name === spec.executable || /\.(?:dylib|so(?:\.\d+)*)$/i.test(name);
        await fs.chmod(outPath, isExec ? 0o755 : 0o644);
      }
      copiedFiles[name] = await sha256File(outPath);
    }

    const stageExe = path.join(stageDir, spec.executable);
    if (platform === process.platform && arch === process.arch) {
      const { stdout, stderr } = await execFileAsync(stageExe, ["--version"], {
        timeout: 10_000,
        env: platform === "linux" ? { ...process.env, LD_LIBRARY_PATH: stageDir } : process.env,
      });
      const verOut = `${stdout}\n${stderr}`;
      if (!verOut.includes("version:")) {
        throw new Error(`llama-server 自检异常：${verOut.trim()}`);
      }
    }

    await fs.writeFile(
      path.join(stageDir, ".manifest.json"),
      JSON.stringify({ tag: manifest.tag, target: targetKey, sha256: spec.sha256, gpu: spec.gpu, files: copiedFiles }, null, 2) + "\n",
      { mode: 0o644 },
    );

    await fs.mkdir(path.dirname(destDir), { recursive: true });
    await fs.rm(destDir, { recursive: true, force: true });
    await fs.cp(stageDir, destDir, { recursive: true });
    return { destDir, exePath, tag: manifest.tag, cached: false };
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (k) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  ensureLlamaRuntime({
    platform: flag("--platform"),
    arch: flag("--arch"),
    archivePath: flag("--archive"),
    destDir: flag("--dest"),
    force: args.includes("--force"),
  }).then((res) => {
    console.log(JSON.stringify(res));
  }).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
