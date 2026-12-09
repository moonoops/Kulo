import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parseDocument } from "yaml";
import { BACKGROUND_CONTEXT, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import {
  EXTERNAL_AGENT_KINDS, type ExternalAgentKind, type MediaKind, type ProjectRecord, type SkillAudience, type SkillRecord,
} from "@kulo/protocol";
import type { EnvManager } from "@kulo/env";
import { isRecord } from "./core/validation.js";
import {
  PROTO_KEYS, assertAllowedKeys, createTempDir, decodeUtf8, ensurePrivateDir, ignoreEnoent, isCommitHex,
  isRegularFile, isSlug, kset, makePathPolicy, mkdirPrivate, raiseHttp, readSafeText, rmSafe, safeInt, vals, writePrivateFile,
} from "./capability-helpers.js";
import type { KuloProjects } from "./projects.js";
import { SkillSourceError } from "./skill-sources.js";

export interface SkillRuntimeContext {
  platform?: string; capabilities: readonly string[]; reactWorkspace?: boolean;
  executionDomain?: "computer" | "android"; mediaKinds?: readonly MediaKind[];
  androidAvailable?: boolean; customizationEnabled?: boolean; memoryKnowledgeEnabled?: boolean;
  diagnostics?: readonly string[];
}
export class SkillRuntimeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "SkillRuntimeError";
  }
}
export interface StageProjectSkillOptions { stateDir: string; projects: KuloProjects; envManager: EnvManager }
export interface ProjectableSkillBundle { id: string; name: string; description: string; sourceDir: string; digest: string }
export interface SkillPresetCondition {
  capability?: "agent-browser" | "agent-desktop"; platform?: "darwin" | "linux" | "win32"; projectFramework?: "react";
  mediaKind?: MediaKind; androidAvailable?: boolean; customizationEnabled?: boolean; memoryKnowledgeEnabled?: boolean;
}
export interface SkillPreset {
  id: string; directory: string; audiences: SkillAudience[]; enabled: boolean; hidden?: boolean; condition: SkillPresetCondition;
  upstream?: { repository: string; ref: string; version?: string; sourcePath: string; license: string };
}
type DirReader = ReturnType<ExecutionEnv["openDirReader"]> extends Promise<infer R> ? R extends { ok: true; value: infer V } ? V : never : never;
type DirEntry = DirReader extends { next(...a: never[]): Promise<infer R> } ? R extends { ok: true; value: { entries: (infer E)[] } } ? E : never : never;

export const SKILL_AUDIENCES: SkillAudience[] = ["settings", "chat", "worker"];
export const COMPUTER_ONLY_SKILLS = kset("interactive-html diagram-design");
const COND_KEYS = kset("capability platform projectFramework mediaKind androidAvailable customizationEnabled memoryKnowledgeEnabled");
const COND_ENUMS: Record<string, ReadonlySet<string>> = {
  capability: kset("agent-browser agent-desktop"), platform: kset("darwin linux win32"),
  projectFramework: kset("react"), mediaKind: kset("image video"),
};
const COND_BOOLS = ["androidAvailable", "customizationEnabled", "memoryKnowledgeEnabled"] as const;
const MAX_FILE = 4 * 1024 * 1024, MAX_TEXT = 256 * 1024;
const DEP_KEYS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const ENV_SENSITIVE = /^(?:credentials?(?:\..+)?|auth(?:\..+)?|secrets?(?:\..+)?|tokens?(?:\..+)?|cookies?(?:\..+)?|api[-_]?keys?(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:key|pem|p12|pfx))$/i;
const VALID_EXTERNAL_AGENT_KINDS = new Set<string>(EXTERNAL_AGENT_KINDS);
const safeName = (v: string) => Boolean(v && v.length <= 255 && !v.startsWith(".") && v !== "node_modules" && !/[\x00-\x1f\x7f/\\:]/.test(v));
export const sameFileInfo = (a: FileInfo, b: FileInfo): boolean => a.kind === b.kind && a.size === b.size && a.mtimeMs === b.mtimeMs;

/** Normalizes and merges external agent kinds into a skill's syncedAgents list. */
export function mergeSyncedAgentKinds(
  existing: readonly string[] | undefined,
  agentKinds: readonly ExternalAgentKind[],
): string[] {
  const valid = agentKinds.filter((kind) => typeof kind === "string" && VALID_EXTERNAL_AGENT_KINDS.has(kind));
  return [...new Set([...(existing ?? []), ...valid])].sort();
}

export function parseSkillAudiences(v: unknown, onInvalid: (msg: string) => never, fb: SkillAudience[] = ["chat", "worker"]): SkillAudience[] {
  if (v === undefined) return [...fb];
  if (!Array.isArray(v) || !v.length || v.some((x) => !SKILL_AUDIENCES.includes(x))) onInvalid("Skill 使用范围无效。");
  return [...new Set(v as SkillAudience[])].sort();
}

export function loadSkillPresets(dir: string): SkillPreset[] {
  const file = path.join(dir, "presets.json"), info = fs.lstatSync(file);
  if (!isRegularFile(info) || info.size > 64 * 1024) throw new Error("Invalid bundled Skill preset manifest");
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as { schemaVersion?: number; presets?: SkillPreset[] };
  if (data.schemaVersion !== 1 || !Array.isArray(data.presets) || data.presets.length > 32) throw new Error("Invalid bundled Skill preset manifest");
  const ids = new Set<string>();
  for (const p of data.presets) {
    const c = p?.condition as Record<string, unknown> | undefined;
    if (
      !p || !isSlug(p.id) || p.directory !== p.id || ids.has(p.id) || !Array.isArray(p.audiences) || !p.audiences.length
      || p.audiences.some((a) => !SKILL_AUDIENCES.includes(a)) || typeof p.enabled !== "boolean"
      || (p.hidden !== undefined && typeof p.hidden !== "boolean")
      || Object.entries(COND_ENUMS).some(([k, set]) => c?.[k] !== undefined && !set.has(String(c[k])))
      || COND_BOOLS.some((k) => c?.[k] !== undefined && typeof c[k] !== "boolean")
    ) throw new Error("Invalid bundled Skill preset");
    assertAllowedKeys(c, COND_KEYS, () => {
      throw new Error("Invalid bundled Skill preset");
    });
    if (p.upstream !== undefined && (!isRecord(p.upstream) || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(String(p.upstream.repository ?? ""))
      || !isCommitHex(p.upstream.ref) || typeof p.upstream.sourcePath !== "string" || typeof p.upstream.license !== "string"))
      throw new Error("Invalid bundled Skill preset upstream");
    ids.add(p.id);
  }
  return data.presets;
}

export function isSkillApplicable(rec: Pick<SkillRecord, "id" | "source">, presets: ReadonlyMap<string, SkillPreset>, rt?: SkillRuntimeContext): boolean {
  if (rec.source === "builtin" && COMPUTER_ONLY_SKILLS.has(rec.id) && rt?.executionDomain === "android") return false;
  const preset = rec.source === "builtin" ? presets.get(rec.id) : undefined;
  if (!preset || !rt) return !preset;
  const c = preset.condition;
  return (!c.capability || rt.capabilities.includes(c.capability)) && (!c.platform || rt.platform === c.platform)
    && (!c.projectFramework || Boolean(rt.reactWorkspace)) && (!c.mediaKind || Boolean(rt.mediaKinds?.includes(c.mediaKind)))
    && COND_BOOLS.every((k) => !c[k] || Boolean(rt[k]));
}

export function parseSkillFrontmatter(content: string, onInvalid: (msg: string) => never, fallbackAudiences?: SkillAudience[]) {
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content) ?? onInvalid("Skill 需要带有 name 和 description 的 YAML 头部。");
  const val = parseYamlObject(fm[1]!, () => onInvalid("Skill YAML 头部无效。"), () => onInvalid("Skill YAML 引用无效或过多。")) ?? onInvalid("Skill YAML 头部必须为对象。");
  const name = readSafeText(val.name, 64, () => onInvalid("Skill 名称无效。"));
  if (!isSlug(name, 64)) onInvalid("Skill 名称只能使用小写字母、数字和单个连字符。");
  if (typeof val.description !== "string" || !val.description.trim() || val.description.length > 1024) onInvalid("Skill 描述无效。");
  if (val.metadata !== undefined && (!isRecord(val.metadata) || vals(val.metadata).some((v) => typeof v !== "string"))) onInvalid("Skill metadata 需要使用字符串键值。");
  const meta = (val.metadata ?? {}) as Record<string, string>, deps = meta["kulo-dependencies"]?.split(/[\s,]+/).filter(Boolean) ?? [];
  if (deps.length > 32 || deps.some((d) => !/^[A-Za-z0-9._+-]{1,64}$/.test(d))) onInvalid("Skill 依赖需要使用程序名称列表。");
  if (val["disable-model-invocation"] !== undefined && typeof val["disable-model-invocation"] !== "boolean") onInvalid("Skill 自动调用设置无效。");
  return {
    name, description: val.description.trim(),
    audiences: parseSkillAudiences(fallbackAudiences ?? meta["kulo-audiences"]?.split(/[\s,]+/).filter(Boolean), onInvalid),
    dependencies: [...new Set(deps)], diagnostics: [] as string[], manualOnly: val["disable-model-invocation"] === true,
  };
}

export function parseYamlObject(src: string, onSyntax?: () => never, onAlias?: () => never): Record<string, unknown> | undefined {
  const doc = parseDocument(src, { uniqueKeys: true });
  if (doc.errors.length) {
    onSyntax?.();
    return undefined;
  }
  try {
    const v = doc.toJS({ maxAliasCount: 20 });
    return isRecord(v) ? v : undefined;
  } catch {
    onAlias?.();
    return undefined;
  }
}

export async function readEnvBinaryFile(
  env: ExecutionEnv, openPath: string, before: FileInfo, ctx: Context,
  opts: { chunkSize: number; onOpened?: (opened: FileInfo) => void; onChangedBefore: () => never; onReadFailed: () => never; verifyAfter: (after: FileInfo) => Promise<void> | void },
): Promise<Buffer> {
  const reader = getOrThrow(await env.openBinaryReader(openPath, { noFollow: true }, ctx));
  try {
    const opened = getOrThrow(await reader.info(ctx));
    opts.onOpened?.(opened);
    if (!sameFileInfo(before, opened)) opts.onChangedBefore();
    const chunks: Uint8Array[] = [];
    for (let off = 0; off < before.size;) {
      ctx.abortSignal?.throwIfAborted();
      const size = Math.min(opts.chunkSize, before.size - off), chunk = getOrThrow(await reader.read(off, size, ctx));
      if (!chunk.length || chunk.length > size) opts.onReadFailed();
      chunks.push(Buffer.from(chunk));
      off += chunk.length;
    }
    await opts.verifyAfter(getOrThrow(await reader.info(ctx)));
    return Buffer.concat(chunks);
  } finally {
    await reader.close(withoutAbortSignal(ctx));
  }
}

export async function readEnvDirPages(
  env: ExecutionEnv, target: string, ctx: Context,
  opts: { pageSize: () => number; onInvalidPage: (emptyProgress: boolean) => never; onEntry: (entry: DirEntry) => Promise<void> | void },
): Promise<void> {
  const reader = getOrThrow(await env.openDirReader(target, ctx));
  try {
    for (;;) {
      ctx.abortSignal?.throwIfAborted();
      const limit = opts.pageSize();
      if (limit <= 0) break;
      const page = getOrThrow(await reader.next(limit, ctx));
      if (page.entries.length > limit || (!page.done && !page.entries.length)) opts.onInvalidPage(!page.entries.length);
      for (const entry of page.entries) await opts.onEntry(entry);
      if (page.done) break;
    }
  } finally {
    await reader.close(withoutAbortSignal(ctx));
  }
}

async function openEnvTree(env: ExecutionEnv, basePath: string, ctx: Context, win?: boolean) {
  const root = getOrThrow(await env.absolutePath(basePath, ctx));
  const policy = makePathPolicy(win ?? /^[a-z]:[\\/]|^\\\\/i.test(root));
  const join = (parts: string[]) => env.joinPath(parts, ctx).then(getOrThrow);
  const info = async (t: string, optional = true): Promise<FileInfo | undefined> => {
    ctx.abortSignal?.throwIfAborted();
    const res = await env.fileInfo(t, ctx);
    if (res.ok || !optional) return getOrThrow(res);
    if (isRecord(res.error) && res.error.code === "not_found") return undefined;
    throw res.error;
  };
  const canonRoot = getOrThrow(await env.canonicalPath(root, ctx));
  const canonValid = Boolean(policy.norm(canonRoot) && !/^[a-z]:$/i.test(policy.norm(canonRoot)));
  return { root, canonRoot, canonValid, join, info, ...policy };
}

const segMatch = (pat: string, name: string) =>
  new RegExp(`^${pat.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);
const hasReact = (pkg: Record<string, unknown>) =>
  DEP_KEYS.some((k) => isRecord(pkg[k]) && typeof pkg[k].react === "string" && pkg[k].react.trim().length > 0);
const parseJsonRec = (s: string) => {
  try {
    const p: unknown = JSON.parse(s);
    return isRecord(p) ? p : undefined;
  } catch {
    return undefined;
  }
};
const matches = (pat: string[], parts: string[], i = 0, pos = 0): boolean =>
  i === pat.length ? pos === parts.length
    : pat[i] === "**" ? matches(pat, parts, i + 1, pos) || (pos < parts.length && matches(pat, parts, i, pos + 1))
    : pos < parts.length && segMatch(pat[i]!, parts[pos]!) && matches(pat, parts, i + 1, pos + 1);

export async function detectReactWorkspace(maybeEnv: ExecutionEnv | undefined, ctx: Context): Promise<boolean> {
  if (!maybeEnv) return false;
  ctx.abortSignal?.throwIfAborted();
  const env = maybeEnv, { root, canonRoot, canonValid, join, info, eq } = await openEnvTree(env, ".", ctx);
  if (!canonValid || (await info(root))?.kind !== "directory") return false;
  let totalBytes = 0, dirCount = 0, entryCount = 0;
  const dirs = new Map<string, boolean>([["", true]]), listings = new Map<string, string[]>();
  function rtErr(code: string, msg: string): never {
    throw new SkillRuntimeError(code, msg);
  }
  async function isDir(parts: string[]): Promise<boolean> {
    const key = parts.join("/"), cached = dirs.get(key);
    if (cached !== undefined) return cached;
    if (parts.length > 4 || dirCount >= 64 || (parts.length && !await isDir(parts.slice(0, -1)))) return false;
    dirCount++;
    const target = await join([root, ...parts]);
    const valid = (await info(target))?.kind === "directory" && eq(getOrThrow(await env.canonicalPath(target, ctx)), await join([canonRoot, ...parts]));
    dirs.set(key, valid);
    return valid;
  }
  async function readText(parts: string[]): Promise<{ state: "read"; value: string } | { state: "missing" | "unusable" }> {
    if (!await isDir(parts.slice(0, -1))) return { state: "unusable" };
    const target = await join([root, ...parts]), before = await info(target);
    if (!before) return { state: "missing" };
    if (before.kind !== "file" || !safeInt(before.size, 0, MAX_TEXT) || totalBytes + before.size > 1024 * 1024 || !Number.isFinite(before.mtimeMs))
      return { state: "unusable" };
    const expected = await join([canonRoot, ...parts]);
    if (!eq(getOrThrow(await env.canonicalPath(target, ctx)), expected)) return { state: "unusable" };
    totalBytes += before.size;
    const bytes = await readEnvBinaryFile(env, target, before, ctx, {
      chunkSize: 32 * 1024,
      onChangedBefore: () => rtErr("skill_workspace_changed", "项目清单在读取前发生变化。"),
      onReadFailed: () => rtErr("skill_workspace_read_failed", "执行设备未返回完整的项目清单。"),
      verifyAfter: async (h) => {
        const after = await info(target);
        if (!after || !sameFileInfo(before, after) || !sameFileInfo(before, h) || !eq(getOrThrow(await env.canonicalPath(target, ctx)), expected))
          rtErr("skill_workspace_changed", "项目清单在读取期间发生变化。");
      },
    });
    try {
      return { state: "read", value: decodeUtf8(bytes, () => {
        throw new Error();
      }) };
    } catch {
      return { state: "unusable" };
    }
  }
  const manifest = await readText(["package.json"]);
  if (manifest.state === "unusable") return false;
  const pkgJson = manifest.state === "read" ? parseJsonRec(manifest.value) : undefined;
  if (manifest.state === "read" && (!pkgJson || hasReact(pkgJson))) return Boolean(pkgJson);
  const ws = pkgJson?.workspaces, patterns: unknown[] = Array.isArray(ws) ? [...ws] : isRecord(ws) && Array.isArray(ws.packages) ? [...ws.packages] : [];
  const pnpm = await readText(["pnpm-workspace.yaml"]), pnpmObj = pnpm.state === "read" ? parseYamlObject(pnpm.value) : undefined;
  if (pnpmObj && Array.isArray(pnpmObj.packages)) patterns.push(...pnpmObj.packages);
  if (patterns.length > 64) return false;
  const parsed = patterns.flatMap((v) => {
    if (typeof v !== "string" || !v || v.length > 512 || /[\\\x00-\x1f\x7f:?#[\]{}]/.test(v)) return [];
    const negative = v.startsWith("!"), parts = (negative ? v.slice(1) : v).replace(/\/+$/, "").split("/");
    return parts.length && parts.length <= 4 && !parts.some((p) => !safeName(p) || (p.includes("**") && p !== "**") || p.includes("!")) ? [{ negative, parts }] : [];
  });
  const neg = parsed.filter((v) => v.negative).map((v) => v.parts), candidates = new Map<string, string[]>();
  const excluded = (parts: string[]) => neg.some((p) => parts.some((_, i) => matches(p, parts.slice(0, i + 1))) || matches(p, []));
  async function children(parts: string[]): Promise<string[]> {
    const key = parts.join("/"), prev = listings.get(key);
    if (prev) return prev;
    if (entryCount >= 512 || !await isDir(parts)) return [];
    const target = await join([root, ...parts]), names = new Set<string>(), res: string[] = [];
    await readEnvDirPages(env, target, ctx, {
      pageSize: () => Math.min(64, 512 - entryCount),
      onInvalidPage: () => rtErr("skill_workspace_listing_invalid", "执行设备返回的项目目录列表无效。"),
      onEntry: async (entry) => {
        if (names.has(entry.name)) rtErr("skill_workspace_listing_invalid", "执行设备返回了重复的项目目录。");
        entryCount++;
        names.add(entry.name);
        if (!safeName(entry.name) || entry.kind !== "directory") return;
        const childParts = [...parts, entry.name];
        if (!eq(entry.path, await join([target, entry.name]))) rtErr("skill_workspace_listing_invalid", "执行设备返回了越界的项目目录。");
        if (!excluded(childParts) && await isDir(childParts)) res.push(entry.name);
      },
    });
    listings.set(key, res);
    return res;
  }
  async function expand(pat: string[], parts: string[], idx: number): Promise<void> {
    if (parts.length > 4 || candidates.size >= 64 || excluded(parts)) return;
    if (idx === pat.length) {
      if (parts.length && await isDir(parts)) candidates.set(parts.join("/"), parts);
      return;
    }
    const seg = pat[idx]!;
    if (seg === "**") {
      await expand(pat, parts, idx + 1);
      if (parts.length < 4) for (const ch of await children(parts)) await expand(pat, [...parts, ch], idx);
    } else if (seg.includes("*")) {
      if (parts.length < 4) for (const ch of await children(parts)) if (segMatch(seg, ch)) await expand(pat, [...parts, ch], idx + 1);
    } else if (await isDir([...parts, seg])) await expand(pat, [...parts, seg], idx + 1);
  }
  for (const p of parsed) if (!p.negative) await expand(p.parts, [], 0);
  for (const parts of candidates.values()) {
    const c = await readText([...parts, "package.json"]);
    if (c.state === "read" && hasReact(parseJsonRec(c.value) ?? {})) return true;
  }
  return false;
}

function refuse(msg: string, code = "skill_source_denied", status = 403): never {
  return raiseHttp(status, code, msg, SkillSourceError);
}
function srcChanged(msg: string): never {
  return refuse(msg, "skill_source_changed", 409);
}
function tooLarge(msg: string): never {
  return refuse(msg, "skill_source_too_large", 413);
}
function badList(msg: string): never {
  return refuse(msg, "skill_source_listing_invalid", 502);
}
function portableName(v: string, allowHidden = false): string {
  if (!v || v.length > 255 || /[\x00-\x1f\x7f\\/:?#%]/.test(v) || v === "." || v === ".." || (!allowHidden && v.startsWith(".")) || ENV_SENSITIVE.test(v) || PROTO_KEYS.has(v)) {
    refuse("Skill 来源包含不允许的文件或目录名称。");
  }
  return v;
}
const sameBinding = (a: ProjectRecord, b: ProjectRecord) =>
  a.id === b.id && a.deviceId === b.deviceId && a.workspaceDir === b.workspaceDir && a.directoryId === b.directoryId
  && a.revision === b.revision && a.grantRevision === b.grantRevision && a.scratchRoot === b.scratchRoot;

export async function stageProjectSkillSource(options: StageProjectSkillOptions, source: string): Promise<{ directory: string; dispose(): Promise<void> }> {
  if (typeof source !== "string" || source.length > 4096 || /[\x00-\x1f\x7f\\?#]/.test(source)) refuse("项目 Skill 来源地址无效。", "invalid_skill_source", 400);
  const m = /^project:\/\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/(.+)$/.exec(source) ?? refuse("请使用 project://项目ID/相对Skill目录。", "invalid_skill_source", 400);
  const parts = m[2]!.replace(/\/+$/, "").split("/").map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      refuse("项目 Skill 来源编码无效。", "invalid_skill_source", 400);
    }
  });
  const std = (parts[0] === ".agents" || parts[0] === ".pi") && parts[1] === "skills";
  parts.forEach((p, i) => portableName(p, std && i === 0));
  if (std && parts.length < 3) refuse("请指定一个 Skill 目录。", "invalid_skill_source", 400);
  const projectId = m[1]!, ctx = BACKGROUND_CONTEXT, project = await options.projects.ensureAuthorized(projectId, ctx);
  const desc = options.envManager.getEnvDescriptor(project.deviceId);
  if (!desc?.online) refuse("项目所在设备离线。", "skill_source_offline", 409);
  const isWin = (project.platform ?? desc.platform) === "win32", { paths, eq, within } = makePathPolicy(isWin), scratchRoot = project.scratchRoot;
  if (!scratchRoot || !paths.isAbsolute(scratchRoot) || !paths.isAbsolute(project.workspaceDir) || within(scratchRoot, project.workspaceDir) || within(project.workspaceDir, scratchRoot))
    refuse("项目尚未提供独立的受管暂存目录。", "skill_source_scratch_unavailable", 409);
  const scratchDir = paths.join(scratchRoot, `skill-import-${randomUUID()}`);
  if (!within(scratchDir, scratchRoot) || eq(scratchDir, scratchRoot)) refuse("项目暂存授权无效。");
  const env: ExecutionEnv = options.envManager.createWorkerExecutionEnv(project.deviceId, project.workspaceDir, {
    projectId: project.id, grantRevision: project.grantRevision, scratchDir, readOnly: true,
  });
  let directory: string | undefined, ok = false, fileCount = 0, entryCount = 0, totalBytes = 0;
  const observed: Array<{ path: string; canonical: string; info: FileInfo }> = [];
  const checkFile = (f: FileInfo) => {
    if (f.kind !== "file") refuse("Skill 只能包含普通文件和目录。");
    if (!safeInt(f.size, 0, MAX_FILE)) tooLarge("Skill 单个文件最大支持 4 MiB。");
    if (!Number.isFinite(f.mtimeMs)) refuse("Skill 文件元信息无效。");
  };
  try {
    await mkdirPrivate(options.stateDir);
    const stagingRoot = path.join(await fsp.realpath(options.stateDir), "skill-source-staging");
    if (await ensurePrivateDir(stagingRoot, () => refuse("Skill 暂存目录不可用。")) !== stagingRoot) refuse("Skill 暂存目录不可用。");
    await fsp.chmod(stagingRoot, 0o700);
    directory = await createTempDir(stagingRoot, "project-");
    const { root, canonRoot, canonValid, join, info } = await openEnvTree(env, project.workspaceDir, ctx, isWin);
    if (!paths.isAbsolute(canonRoot) || !canonValid) refuse("项目目录边界无效。");
    if ((await info(root, false))?.kind !== "directory") refuse("项目目录不可用。");
    const inspect = async (target: string, expected: string, expectedKind?: "directory" | "file") => {
      if (!within(target, root)) refuse("Skill 来源超出项目目录。");
      const fi = (await info(target, false))!;
      if (fi.kind !== "directory" && fi.kind !== "file") refuse("Skill 不能包含符号链接或特殊文件。");
      if (expectedKind && fi.kind !== expectedKind) srcChanged("Skill 来源文件类型发生变化。");
      const canonical = getOrThrow(await env.canonicalPath(target, ctx));
      if (!within(canonical, canonRoot) || !eq(canonical, expected)) srcChanged("Skill 来源实际位置已变化。");
      return fi;
    };
    const assertBinding = async () => void (!sameBinding(project, await options.projects.get(projectId, ctx)) && srcChanged("项目或授权已变化，请重新导入 Skill。"));
    let pkgRoot = root, canonPkg = canonRoot;
    for (let i = 0; i < parts.length; i++) {
      pkgRoot = await join([root, ...parts.slice(0, i + 1)]);
      canonPkg = await join([canonRoot, ...parts.slice(0, i + 1)]);
      await inspect(pkgRoot, canonPkg, "directory");
    }
    await assertBinding();
    const walk = async (target: string, canonical: string, rel: string[], depth: number) => {
      if (depth > 16) tooLarge("Skill 目录层级过深。");
      const before = await inspect(target, canonical, "directory"), names = new Set<string>();
      await readEnvDirPages(env, target, ctx, {
        pageSize: () => 64,
        onInvalidPage: (e) => badList(e ? "设备返回的 Skill 文件列表未前进。" : "设备返回的 Skill 文件列表无效。"),
        onEntry: async (entry) => {
          if (++entryCount > 1024) tooLarge("Skill 文件和目录数量过多。");
          const name = portableName(entry.name);
          if (names.has(name)) badList("Skill 目录出现重复文件名。");
          names.add(name);
          const child = await join([target, name]), expected = await join([canonical, name]);
          if (!eq(entry.path, child)) badList("设备返回的 Skill 文件路径无效。");
          const fi = await inspect(child, expected);
          if (entry.kind !== fi.kind) srcChanged("Skill 文件类型在列出后发生变化。");
          if (fi.kind === "directory") return walk(child, expected, [...rel, name], depth + 1);
          checkFile(fi);
          if (++fileCount > 512 || (totalBytes += fi.size) > 16 * 1024 * 1024) tooLarge("Skill 最多包含 512 个文件，总计不超过 16 MiB。");
          const bytes = await readEnvBinaryFile(env, expected, fi, ctx, {
            chunkSize: MAX_TEXT, onOpened: checkFile,
            onChangedBefore: () => srcChanged("Skill 文件在读取前发生变化。"),
            onReadFailed: () => refuse("Skill 文件读取中断。", "skill_source_read_failed", 502),
            verifyAfter: async (after) => void ((!sameFileInfo(fi, after) || !sameFileInfo(fi, await inspect(child, expected, "file"))) && srcChanged("Skill 文件在读取期间发生变化。")),
          });
          const dest = path.join(directory!, ...rel, name);
          await mkdirPrivate(path.dirname(dest));
          await writePrivateFile(dest, bytes, true);
          observed.push({ path: child, canonical: expected, info: fi });
        },
      });
      if (!sameFileInfo(before, await inspect(target, canonical, "directory"))) srcChanged("Skill 目录在导入期间发生变化。");
      observed.push({ path: target, canonical, info: before });
    };
    await walk(pkgRoot, canonPkg, [], 0);
    if (!(await ignoreEnoent(fsp.stat(path.join(directory, "SKILL.md"))))?.isFile()) refuse("来源目录中没有 SKILL.md。", "invalid_skill_source", 400);
    for (const item of observed) {
      if (!sameFileInfo(item.info, await inspect(item.path, item.canonical, item.info.kind === "directory" ? "directory" : "file")))
        srcChanged("Skill 来源在导入期间发生变化。");
    }
    await assertBinding();
    if (!options.envManager.getEnvDescriptor(project.deviceId)?.online) refuse("项目所在设备已离线。", "skill_source_offline", 409);
    ok = true;
    return { directory, dispose: () => rmSafe(directory!) };
  } finally {
    try {
      if ((await options.envManager.releaseWorkerExecutionEnv(project.deviceId, project.workspaceDir, { scratchDir })).cleanupPending)
        refuse("项目读取环境尚未完成清理，请稍后重试。", "skill_source_cleanup_pending", 409);
      if (ok && !sameBinding(project, await options.projects.get(projectId, ctx))) srcChanged("项目或授权已变化，请重新导入 Skill。");
    } catch (err) {
      ok = false;
      throw err;
    } finally {
      if (!ok && directory) await rmSafe(directory);
    }
  }
}
