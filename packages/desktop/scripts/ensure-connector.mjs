import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const defaultWorkspaceRoot = path.resolve(scriptsDir, "../../..");
const defaultManifestPath = path.join(scriptsDir, "connector-manifest.json");
const DEFAULT_BASE_URL = "https://releases.kulo.dev";

const sha256Buffer = (buf) => createHash("sha256").update(buf).digest("hex");
const sha256File = async (file) => sha256Buffer(await fs.readFile(file));

export async function ensureConnectorBinary(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const target = `${platform}-${arch}`;
  const workspaceRoot = path.resolve(opts.workspaceRoot ?? defaultWorkspaceRoot);
  const manifestPath = path.resolve(opts.manifestPath ?? defaultManifestPath);
  const baseUrl = (opts.baseUrl ?? process.env.KULO_R2_PUBLIC_URL ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  const fetchImpl = opts.fetch ?? globalThis.fetch;

  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const entry = manifest?.binaries?.[target];
  if (!entry?.filename || !/^[a-f0-9]{64}$/.test(entry?.sha256 ?? "")) {
    throw new Error(`connector-manifest.json 缺少有效的 ${target} 条目。`);
  }

  const nativeDir = path.join(workspaceRoot, "packages/hub/native");
  const outPath = path.join(nativeDir, entry.filename);
  const mode = platform === "win32" ? 0o644 : 0o755;

  try {
    const stat = await fs.lstat(outPath);
    if (stat.isFile() && !stat.isSymbolicLink() && (await sha256File(outPath)) === entry.sha256) {
      if (platform !== "win32") await fs.chmod(outPath, mode);
      return { target, filename: entry.filename, sha256: entry.sha256, path: outPath, cached: true };
    }
  } catch {
    // Missing or unreadable local binary; fetch verified copy below.
  }

  const url = `${baseUrl}/connectors/v1/${encodeURIComponent(entry.filename)}`;
  const res = await fetchImpl(url);
  if (!res.ok) {
    throw new Error(`下载 kulo-connector 失败（${target}，HTTP ${res.status}）：${url}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const actual = sha256Buffer(bytes);
  if (actual !== entry.sha256) {
    throw new Error(`kulo-connector SHA-256 校验失败（${target}）：期望 ${entry.sha256}，实际 ${actual}`);
  }

  await fs.mkdir(nativeDir, { recursive: true });
  const tmpPath = `${outPath}.tmp-${process.pid}`;
  await fs.writeFile(tmpPath, bytes, { mode });
  if (platform !== "win32") await fs.chmod(tmpPath, mode);
  await fs.rename(tmpPath, outPath);
  return { target, filename: entry.filename, sha256: entry.sha256, path: outPath, cached: false };
}

const isDirect = Boolean(process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);
if (isDirect) {
  const res = await ensureConnectorBinary();
  console.log(`${res.cached ? "Verified cached" : "Downloaded verified"} kulo-connector (${res.target}): ${res.filename} (${res.sha256})`);
}
