import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createReleaseManifest, readReleaseManifest, RecoveryError, verifyRelease } from "@kulo/recovery";

const CP_OPTS = {
  recursive: true, dereference: false, verbatimSymlinks: true, force: false,
  errorOnExist: true, mode: constants.COPYFILE_FICLONE,
} as const;
const STRIP_FILES = ["kulo-release.json", "kulo-release.identity.json", "kulo-source.json", "kulo-source.json.gz"];
function fail(msg: string): never { throw new RecoveryError("customization_payload_invalid", msg); }
const owned = (st: { uid: number }) => typeof process.getuid !== "function" || st.uid === process.getuid();
const regDir = (st: { isDirectory(): boolean; isSymbolicLink(): boolean }) => st.isDirectory() && !st.isSymbolicLink();
const inside = (root: string, cand: string) => {
  const rel = path.relative(root, cand);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
};

async function checkedDir(root: string, cand: string): Promise<string> {
  if (!path.isAbsolute(cand) || !inside(root, path.resolve(cand))) fail("界面制品目录必须位于本次候选工作区。");
  const rel = path.relative(root, path.resolve(cand));
  let cur = root;
  for (const part of ["", ...(rel ? rel.split(path.sep) : [])]) {
    cur = part ? path.join(cur, part) : cur;
    const st = await fs.lstat(cur);
    if (!regDir(st) || !owned(st)) fail("界面制品路径包含不支持的目录或链接。");
    if (!inside(root, await fs.realpath(cur))) fail("界面制品目录超出候选工作区。");
  }
  return cur;
}

async function validateWebTree(root: string) {
  const walk = async (dir: string) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name), st = await fs.lstat(f);
      if (!owned(st)) fail("界面制品包含不属于当前用户的文件。");
      if (st.isSymbolicLink()) {
        if (path.isAbsolute(await fs.readlink(f)) || !inside(root, await fs.realpath(f))) fail("界面制品链接指向构建目录外部。");
      } else if (st.isDirectory()) await walk(f);
      else if (!st.isFile() || st.nlink !== 1) fail("界面制品包含不支持的文件或硬链接。");
    }
  };
  await walk(root);
}

/** Only directories change mode; verified backend file bytes and executable bits stay intact. */
async function writableDirs(root: string) {
  const st = await fs.lstat(root);
  if (!regDir(st) || !owned(st)) fail("候选制品目录不可用。");
  await fs.chmod(root, 0o700);
  for (const e of await fs.readdir(root, { withFileTypes: true })) {
    if (regDir(e)) await writableDirs(path.join(root, e.name));
  }
}

/** Stable, sandboxed packager: candidate build scripts never prepare the runtime payload. */
export async function prepareWebCustomizationPayload(
  outputRoot: string, opts: { workRoot: string; sourceRoot: string; basePayloadRoot: string; baseReleaseId: string },
): Promise<void> {
  if (!path.isAbsolute(opts.workRoot) || !path.isAbsolute(opts.basePayloadRoot)
    || !/^release_[a-f0-9]{24}$/.test(opts.baseReleaseId)) fail("定制基线身份或工作目录无效。");
  const rootSt = await fs.lstat(opts.workRoot);
  if (!regDir(rootSt) || !owned(rootSt)) fail("候选工作目录不可用。");
  const workRoot = await fs.realpath(opts.workRoot), sourceRoot = await checkedDir(workRoot, opts.sourceRoot);
  const webRoot = await checkedDir(workRoot, path.join(sourceRoot, "packages/web/dist"));
  const parent = await checkedDir(workRoot, path.dirname(outputRoot));
  if (!path.isAbsolute(outputRoot) || path.resolve(outputRoot) !== path.join(parent, path.basename(outputRoot))
    || outputRoot === workRoot || inside(sourceRoot, outputRoot) || inside(outputRoot, sourceRoot)) {
    fail("候选制品与源码目录不能重叠。");
  }
  if (!regDir(await fs.lstat(opts.basePayloadRoot))) fail("定制基线制品目录无效。");
  const baseRoot = await fs.realpath(opts.basePayloadRoot);
  if (inside(workRoot, baseRoot) || inside(baseRoot, workRoot)) fail("定制基线不能与候选工作目录重叠。");
  const manifest = readReleaseManifest(baseRoot);
  if (manifest.id !== opts.baseReleaseId || manifest.webDir !== "web/dist") fail("定制基线身份或界面布局与请求不一致。");
  await verifyRelease(baseRoot, manifest, { full: true });
  await validateWebTree(webRoot);
  try {
    const st = await fs.lstat(outputRoot);
    if (!regDir(st) || !owned(st) || (await fs.readdir(outputRoot)).length) fail("候选制品输出目录必须为空。");
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  let copied = false;
  try {
    copied = true;
    await fs.cp(baseRoot, outputRoot, CP_OPTS);
    await verifyRelease(outputRoot, manifest, { full: true });
    await writableDirs(outputRoot);
    for (const f of STRIP_FILES) await fs.rm(path.join(outputRoot, f), { force: true });
    const outWeb = await checkedDir(outputRoot, path.join(outputRoot, "web"));
    await fs.rm(path.join(outWeb, "dist"), { recursive: true, force: true });
    await fs.cp(webRoot, path.join(outWeb, "dist"), CP_OPTS);
    const {
      version, shellVersion, platform, arch, nodeMajor, protocolVersion,
      dataVersion, minDataVersion, maxDataVersion, runtimeEntry, webDir, id,
    } = manifest;
    const cand = await createReleaseManifest(outputRoot, {
      version, kind: "custom", shellVersion, platform, arch, nodeMajor, protocolVersion,
      dataVersion, minDataVersion, maxDataVersion, runtimeEntry, webDir, baseReleaseId: id,
    });
    await verifyRelease(outputRoot, cand, { full: true });
  } catch (e) {
    const exists = copied && await fs.lstat(outputRoot)
      .catch((e2: NodeJS.ErrnoException) => e2.code === "ENOENT" ? undefined : Promise.reject(e2));
    if (exists) { await writableDirs(outputRoot); await fs.rm(outputRoot, { recursive: true, force: true }); }
    throw e;
  }
}
