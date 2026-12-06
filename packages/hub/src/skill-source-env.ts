import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import type { ProjectRecord } from "@kulo/protocol";
import type { EnvManager } from "@kulo/env";
import {
  createTempDir, ignoreEnoent, isRegularDir, makePathPolicy, mkdirPrivate,
  PROTO_KEYS, rmSafe, safeInt, writePrivateFile,
} from "./capability-helpers.js";
import type { KuloProjects } from "./projects.js";
import { readEnvBinaryFile, readEnvDirPages, sameFileInfo } from "./skill-runtime.js";
import { SkillSourceError } from "./skill-sources.js";

export { SkillSourceError };

const MAX_FILES = 512, MAX_ENTRIES = 1024, MAX_DEPTH = 16;
const MAX_FILE_BYTES = 4 * 1024 * 1024, MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const SENSITIVE = /^(?:credentials?(?:\..+)?|auth(?:\..+)?|secrets?(?:\..+)?|tokens?(?:\..+)?|cookies?(?:\..+)?|api[-_]?keys?(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:key|pem|p12|pfx))$/i;

function refuse(msg: string, code = "skill_source_denied", status = 403): never {
  throw new SkillSourceError(status, code, msg);
}
function portableName(v: string, allowHidden = false): string {
  if (!v || v.length > 255 || /[\x00-\x1f\x7f\\/:?#%]/.test(v) || v === "." || v === ".."
    || (!allowHidden && v.startsWith(".")) || SENSITIVE.test(v) || PROTO_KEYS.has(v)) {
    refuse("Skill 来源包含不允许的文件或目录名称。");
  }
  return v;
}
function parseSource(source: string) {
  if (typeof source !== "string" || source.length > 4096 || /[\x00-\x1f\x7f\\?#]/.test(source)) {
    refuse("项目 Skill 来源地址无效。", "invalid_skill_source", 400);
  }
  const m = /^project:\/\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/(.+)$/.exec(source);
  if (!m) refuse("请使用 project://项目ID/相对Skill目录。", "invalid_skill_source", 400);
  const parts = m[2]!.replace(/\/+$/, "").split("/").map((p) => {
    try { return decodeURIComponent(p); } catch { refuse("项目 Skill 来源编码无效。", "invalid_skill_source", 400); }
  });
  const std = (parts[0] === ".agents" || parts[0] === ".pi") && parts[1] === "skills";
  parts.forEach((p, i) => portableName(p, std && i === 0));
  if (std && parts.length < 3) refuse("请指定一个 Skill 目录。", "invalid_skill_source", 400);
  return { projectId: m[1]!, parts };
}
const sameBinding = (a: ProjectRecord, b: ProjectRecord) =>
  a.id === b.id && a.deviceId === b.deviceId && a.workspaceDir === b.workspaceDir && a.directoryId === b.directoryId
  && a.revision === b.revision && a.grantRevision === b.grantRevision && a.scratchRoot === b.scratchRoot;

function checkFile(info: FileInfo) {
  if (info.kind !== "file") refuse("Skill 只能包含普通文件和目录。");
  if (!safeInt(info.size, 0, MAX_FILE_BYTES)) refuse("Skill 单个文件最大支持 4 MiB。", "skill_source_too_large", 413);
  if (!Number.isFinite(info.mtimeMs)) refuse("Skill 文件元信息无效。");
}

export interface StageProjectSkillOptions { stateDir: string; projects: KuloProjects; envManager: EnvManager }

/** Copy a version-checked project source through its actual read-only execution node. */
export async function stageProjectSkillSource(
  options: StageProjectSkillOptions, source: string,
): Promise<{ directory: string; dispose(): Promise<void> }> {
  const { projectId, parts } = parseSource(source), ctx = BACKGROUND_CONTEXT;
  const project = await options.projects.ensureAuthorized(projectId, ctx);
  const desc = options.envManager.getEnvDescriptor(project.deviceId);
  if (!desc?.online) refuse("项目所在设备离线。", "skill_source_offline", 409);
  const { paths, norm, eq, within } = makePathPolicy((project.platform ?? desc.platform) === "win32");
  const scratchRoot = project.scratchRoot;
  if (!scratchRoot || !paths.isAbsolute(scratchRoot) || !paths.isAbsolute(project.workspaceDir)
    || within(scratchRoot, project.workspaceDir) || within(project.workspaceDir, scratchRoot)) {
    refuse("项目尚未提供独立的受管暂存目录。", "skill_source_scratch_unavailable", 409);
  }
  const scratchDir = paths.join(scratchRoot, `skill-import-${randomUUID()}`);
  if (!within(scratchDir, scratchRoot) || eq(scratchDir, scratchRoot)) refuse("项目暂存授权无效。");
  const env: ExecutionEnv = options.envManager.createWorkerExecutionEnv(project.deviceId, project.workspaceDir, {
    projectId: project.id, grantRevision: project.grantRevision, scratchDir, readOnly: true,
  });
  let directory: string | undefined, ok = false, fileCount = 0, entryCount = 0, totalBytes = 0;
  const observed: Array<{ path: string; canonical: string; info: FileInfo }> = [];
  const join = (segs: string[]) => env.joinPath(segs, ctx).then(getOrThrow);
  try {
    await mkdirPrivate(options.stateDir);
    const stagingRoot = path.join(await fs.realpath(options.stateDir), "skill-source-staging");
    await mkdirPrivate(stagingRoot);
    if (!isRegularDir(await fs.lstat(stagingRoot)) || await fs.realpath(stagingRoot) !== stagingRoot) {
      refuse("Skill 暂存目录不可用。");
    }
    await fs.chmod(stagingRoot, 0o700);
    directory = await createTempDir(stagingRoot, "project-");
    const root = getOrThrow(await env.absolutePath(project.workspaceDir, ctx));
    const canonRoot = getOrThrow(await env.canonicalPath(root, ctx));
    if (!paths.isAbsolute(canonRoot) || !norm(canonRoot) || /^[A-Za-z]:$/.test(norm(canonRoot))) refuse("项目目录边界无效。");
    if (getOrThrow(await env.fileInfo(root, ctx)).kind !== "directory") refuse("项目目录不可用。");

    const inspect = async (target: string, expected: string, expectedKind?: "directory" | "file") => {
      if (!within(target, root)) refuse("Skill 来源超出项目目录。");
      const info = getOrThrow(await env.fileInfo(target, ctx));
      if (info.kind !== "directory" && info.kind !== "file") refuse("Skill 不能包含符号链接或特殊文件。");
      if (expectedKind && info.kind !== expectedKind) refuse("Skill 来源文件类型发生变化。", "skill_source_changed", 409);
      const canonical = getOrThrow(await env.canonicalPath(target, ctx));
      if (!within(canonical, canonRoot) || !eq(canonical, expected)) {
        refuse("Skill 来源实际位置已变化。", "skill_source_changed", 409);
      }
      return info;
    };
    const assertBinding = async () => {
      if (!sameBinding(project, await options.projects.get(projectId, ctx))) {
        refuse("项目或授权已变化，请重新导入 Skill。", "skill_source_changed", 409);
      }
    };

    let pkgRoot = root, canonPkg = canonRoot;
    for (let i = 0; i < parts.length; i++) {
      pkgRoot = await join([root, ...parts.slice(0, i + 1)]);
      canonPkg = await join([canonRoot, ...parts.slice(0, i + 1)]);
      await inspect(pkgRoot, canonPkg, "directory");
    }
    await assertBinding();

    async function copyFile(target: string, canonical: string, rel: string[], before: FileInfo) {
      checkFile(before);
      if (++fileCount > MAX_FILES || (totalBytes += before.size) > MAX_TOTAL_BYTES) {
        refuse("Skill 最多包含 512 个文件，总计不超过 16 MiB。", "skill_source_too_large", 413);
      }
      const bytes = await readEnvBinaryFile(env, canonical, before, ctx, {
        chunkSize: 256 * 1024, onOpened: checkFile,
        onChangedBefore: () => refuse("Skill 文件在读取前发生变化。", "skill_source_changed", 409),
        onReadFailed: () => refuse("Skill 文件读取中断。", "skill_source_read_failed", 502),
        verifyAfter: async (after) => {
          if (!sameFileInfo(before, after) || !sameFileInfo(before, await inspect(target, canonical, "file"))) {
            refuse("Skill 文件在读取期间发生变化。", "skill_source_changed", 409);
          }
        },
      });
      const dest = path.join(directory!, ...rel);
      await mkdirPrivate(path.dirname(dest));
      await writePrivateFile(dest, bytes, true);
      observed.push({ path: target, canonical, info: before });
    }

    async function walk(target: string, canonical: string, rel: string[], depth: number) {
      if (depth > MAX_DEPTH) refuse("Skill 目录层级过深。", "skill_source_too_large", 413);
      const before = await inspect(target, canonical, "directory"), names = new Set<string>();
      await readEnvDirPages(env, target, ctx, {
        pageSize: () => 64,
        onInvalidPage: (empty) => refuse(
          empty ? "设备返回的 Skill 文件列表未前进。" : "设备返回的 Skill 文件列表无效。",
          "skill_source_listing_invalid", 502,
        ),
        onEntry: async (entry) => {
          if (++entryCount > MAX_ENTRIES) refuse("Skill 文件和目录数量过多。", "skill_source_too_large", 413);
          const name = portableName(entry.name);
          if (names.has(name)) refuse("Skill 目录出现重复文件名。", "skill_source_listing_invalid", 502);
          names.add(name);
          const child = await join([target, name]), expected = await join([canonical, name]);
          if (!eq(entry.path, child)) refuse("设备返回的 Skill 文件路径无效。", "skill_source_listing_invalid", 502);
          const info = await inspect(child, expected);
          if (entry.kind !== info.kind) refuse("Skill 文件类型在列出后发生变化。", "skill_source_changed", 409);
          if (info.kind === "directory") await walk(child, expected, [...rel, name], depth + 1);
          else await copyFile(child, expected, [...rel, name], info);
        },
      });
      if (!sameFileInfo(before, await inspect(target, canonical, "directory"))) {
        refuse("Skill 目录在导入期间发生变化。", "skill_source_changed", 409);
      }
      observed.push({ path: target, canonical, info: before });
    }

    await walk(pkgRoot, canonPkg, [], 0);
    if (!(await ignoreEnoent(fs.stat(path.join(directory, "SKILL.md"))))?.isFile()) {
      refuse("来源目录中没有 SKILL.md。", "invalid_skill_source", 400);
    }
    for (const item of observed) {
      const kind = item.info.kind === "directory" ? "directory" : "file";
      if (!sameFileInfo(item.info, await inspect(item.path, item.canonical, kind))) {
        refuse("Skill 来源在导入期间发生变化。", "skill_source_changed", 409);
      }
    }
    await assertBinding();
    if (!options.envManager.getEnvDescriptor(project.deviceId)?.online) refuse("项目所在设备已离线。", "skill_source_offline", 409);
    ok = true;
    const staged = directory;
    return { directory: staged, dispose: () => rmSafe(staged) };
  } finally {
    try {
      const rel = await options.envManager.releaseWorkerExecutionEnv(project.deviceId, project.workspaceDir, { scratchDir });
      if (rel.cleanupPending) refuse("项目读取环境尚未完成清理，请稍后重试。", "skill_source_cleanup_pending", 409);
      if (ok && !sameBinding(project, await options.projects.get(projectId, ctx))) {
        refuse("项目或授权已变化，请重新导入 Skill。", "skill_source_changed", 409);
      }
    } catch (err) { ok = false; throw err; }
    finally { if (!ok && directory) await rmSafe(directory); }
  }
}
