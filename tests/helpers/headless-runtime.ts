import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createReleaseManifest, writeReleaseManifest } from "@kulo/recovery";
import { useTempDir } from "./temp-env.js";

export async function makeRuntimeTarball(
  version: string,
  body = version,
  dataVersion = 3,
): Promise<{ archivePath: string; expectedArchive: { size: number; sha256: string } }> {
  const tmp = useTempDir("kulo-runtime-archive-");
  const stage = path.join(tmp, `build-${version}`);
  const rootName = `Kulo-Runtime-${version}-linux-${process.arch}`;
  const appDir = path.join(stage, rootName, "app");
  await fsp.mkdir(path.join(appDir, "dist"), { recursive: true });
  await fsp.mkdir(path.join(appDir, "web/dist"), { recursive: true });
  const runtimeBytes = Buffer.from(`// runtime ${body}\n`);
  const webBytes = Buffer.from(`<html>${version}</html>`);
  await fsp.writeFile(path.join(appDir, "dist/runtime.js"), runtimeBytes);
  await fsp.writeFile(path.join(appDir, "web/dist/index.html"), webBytes);
  const root = path.dirname(appDir);
  for (const file of ["runtime/node", "bin/kulo-host", "app/node_modules/@kulo/cli/dist/headless-host.js"]) {
    await fsp.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fsp.writeFile(path.join(root, file), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  await fsp.writeFile(path.join(root, "runtime/bundle.json"), JSON.stringify({
    appId: "io.kulo.desktop", kind: "headless-runtime", platform: "linux", arch: process.arch, appVersion: version,
  }));
  writeReleaseManifest(appDir, await createReleaseManifest(appDir, { kind: "custom", version, platform: "linux", dataVersion }));
  const tarPath = path.join(tmp, `${rootName}.tar.gz`);
  await promisify(execFile)("tar", ["-czf", tarPath, "-C", stage, rootName]);
  const bytes = await fsp.readFile(tarPath);
  return {
    archivePath: tarPath,
    expectedArchive: { size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") },
  };
}
