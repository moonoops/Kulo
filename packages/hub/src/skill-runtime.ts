import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import type { MediaKind } from "@kulo/protocol";
import { parseDocument } from "yaml";
import { isRecord } from "./core/validation.js";
import { makePathPolicy, safeInt } from "./capability-helpers.js";

export interface SkillRuntimeContext {
  platform?: string; capabilities: readonly string[]; reactWorkspace?: boolean;
  executionDomain?: "computer" | "android"; mediaKinds?: readonly MediaKind[];
  androidAvailable?: boolean; customizationEnabled?: boolean;
  memoryKnowledgeEnabled?: boolean; diagnostics?: readonly string[];
}
export class SkillRuntimeError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "SkillRuntimeError"; }
}

type DirReader = ReturnType<ExecutionEnv["openDirReader"]> extends Promise<infer R>
  ? R extends { ok: true; value: infer V } ? V : never : never;
type DirEntry = DirReader extends { next(...a: never[]): Promise<infer R> }
  ? R extends { ok: true; value: { entries: (infer E)[] } } ? E : never : never;

const MAX_MANIFEST = 256 * 1024, MAX_TOTAL = 1024 * 1024, MAX_DIRS = 64, MAX_ENTRIES = 512, MAX_DEPTH = 4, MAX_PATS = 64;
const DEP_KEYS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const safeName = (v: string) => Boolean(v && v.length <= 255 && !v.startsWith(".") && v !== "node_modules" && !/[\x00-\x1f\x7f/\\:]/.test(v));
export const sameFileInfo = (a: FileInfo, b: FileInfo): boolean => a.kind === b.kind && a.size === b.size && a.mtimeMs === b.mtimeMs;

export async function readEnvBinaryFile(
  env: ExecutionEnv, openPath: string, before: FileInfo, context: Context,
  opts: {
    chunkSize: number; onOpened?: (opened: FileInfo) => void;
    onChangedBefore: () => never; onReadFailed: () => never;
    verifyAfter: (afterHandle: FileInfo) => Promise<void> | void;
  },
): Promise<Buffer> {
  const reader = getOrThrow(await env.openBinaryReader(openPath, { noFollow: true }, context));
  try {
    const opened = getOrThrow(await reader.info(context));
    opts.onOpened?.(opened);
    if (!sameFileInfo(before, opened)) opts.onChangedBefore();
    const chunks: Uint8Array[] = [];
    for (let off = 0; off < before.size;) {
      context.abortSignal?.throwIfAborted();
      const size = Math.min(opts.chunkSize, before.size - off), chunk = getOrThrow(await reader.read(off, size, context));
      if (!chunk.length || chunk.length > size) opts.onReadFailed();
      chunks.push(Buffer.from(chunk)); off += chunk.length;
    }
    await opts.verifyAfter(getOrThrow(await reader.info(context)));
    return Buffer.concat(chunks);
  } finally { await reader.close(withoutAbortSignal(context)); }
}

export async function readEnvDirPages(
  env: ExecutionEnv, target: string, context: Context,
  opts: { pageSize: () => number; onInvalidPage: (emptyProgress: boolean) => never; onEntry: (entry: DirEntry) => Promise<void> | void },
): Promise<void> {
  const reader = getOrThrow(await env.openDirReader(target, context));
  try {
    for (;;) {
      context.abortSignal?.throwIfAborted();
      const limit = opts.pageSize();
      if (limit <= 0) break;
      const page = getOrThrow(await reader.next(limit, context));
      if (page.entries.length > limit) opts.onInvalidPage(false);
      if (!page.done && !page.entries.length) opts.onInvalidPage(true);
      for (const entry of page.entries) await opts.onEntry(entry);
      if (page.done) break;
    }
  } finally { await reader.close(withoutAbortSignal(context)); }
}

function parsePattern(v: unknown) {
  if (typeof v !== "string" || !v || v.length > 512 || /[\\\x00-\x1f\x7f:?#[\]{}]/.test(v)) return undefined;
  const negative = v.startsWith("!"), parts = (negative ? v.slice(1) : v).replace(/\/+$/, "").split("/");
  if (!parts.length || parts.length > MAX_DEPTH || parts.some((p) => !safeName(p) || (p.includes("**") && p !== "**") || p.includes("!"))) return undefined;
  return { negative, parts };
}
const segMatch = (pat: string, name: string) =>
  new RegExp(`^${pat.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);
function matches(pat: string[], parts: string[], i = 0, pos = 0): boolean {
  if (i === pat.length) return pos === parts.length;
  if (pat[i] === "**") return matches(pat, parts, i + 1, pos) || (pos < parts.length && matches(pat, parts, i, pos + 1));
  return pos < parts.length && segMatch(pat[i]!, parts[pos]!) && matches(pat, parts, i + 1, pos + 1);
}
const hasReact = (pkg: Record<string, unknown>) =>
  DEP_KEYS.some((k) => isRecord(pkg[k]) && typeof pkg[k].react === "string" && pkg[k].react.trim().length > 0);
const parseJsonRec = (s: string): Record<string, unknown> | undefined => {
  try { const p: unknown = JSON.parse(s); return isRecord(p) ? p : undefined; } catch { return undefined; }
};

/** Reads only manifests declared by the executing workspace. */
export async function detectReactWorkspace(env: ExecutionEnv | undefined, ctx: Context): Promise<boolean> {
  if (!env) return false;
  const ex = env;
  ctx.abortSignal?.throwIfAborted();
  const root = getOrThrow(await ex.absolutePath(".", ctx));
  const info = async (target: string): Promise<FileInfo | undefined> => {
    ctx.abortSignal?.throwIfAborted();
    const res = await ex.fileInfo(target, ctx);
    if (res.ok) return res.value;
    if (isRecord(res.error) && res.error.code === "not_found") return undefined;
    throw res.error;
  };
  if ((await info(root))?.kind !== "directory") return false;
  const canonRoot = getOrThrow(await ex.canonicalPath(root, ctx));
  const { norm, eq } = makePathPolicy(/^[a-z]:[\\/]|^\\\\/i.test(root));
  if (!norm(canonRoot) || /^[a-z]:$/i.test(norm(canonRoot))) return false;
  let totalBytes = 0, dirCount = 0, entryCount = 0;
  const dirs = new Map<string, boolean>([["", true]]), listings = new Map<string, string[]>();
  const join = (parts: string[]) => ex.joinPath(parts, ctx).then(getOrThrow);
  const rtErr = (code: string, msg: string): never => { throw new SkillRuntimeError(code, msg); };

  async function isDir(parts: string[]): Promise<boolean> {
    const key = parts.join("/"), cached = dirs.get(key);
    if (cached !== undefined) return cached;
    if (parts.length > MAX_DEPTH || dirCount >= MAX_DIRS || (parts.length && !await isDir(parts.slice(0, -1)))) return false;
    dirCount++;
    const target = await join([root, ...parts]);
    const valid = (await info(target))?.kind === "directory" && eq(getOrThrow(await ex.canonicalPath(target, ctx)), await join([canonRoot, ...parts]));
    dirs.set(key, valid);
    return valid;
  }

  async function read(parts: string[]): Promise<{ state: "read"; value: string } | { state: "missing" | "unusable" }> {
    if (!await isDir(parts.slice(0, -1))) return { state: "unusable" };
    const target = await join([root, ...parts]), before = await info(target);
    if (!before) return { state: "missing" };
    if (before.kind !== "file" || !safeInt(before.size, 0, MAX_MANIFEST)
      || totalBytes + before.size > MAX_TOTAL || !Number.isFinite(before.mtimeMs)) return { state: "unusable" };
    const expected = await join([canonRoot, ...parts]);
    if (!eq(getOrThrow(await ex.canonicalPath(target, ctx)), expected)) return { state: "unusable" };
    totalBytes += before.size;
    const bytes = await readEnvBinaryFile(ex, target, before, ctx, {
      chunkSize: 32 * 1024,
      onChangedBefore: () => rtErr("skill_workspace_changed", "项目清单在读取前发生变化。"),
      onReadFailed: () => rtErr("skill_workspace_read_failed", "执行设备未返回完整的项目清单。"),
      verifyAfter: async (afterHandle) => {
        const after = await info(target);
        if (!after || !sameFileInfo(before, after) || !sameFileInfo(before, afterHandle)
          || !eq(getOrThrow(await ex.canonicalPath(target, ctx)), expected)) {
          rtErr("skill_workspace_changed", "项目清单在读取期间发生变化。");
        }
      },
    });
    try { return { state: "read", value: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; }
    catch { return { state: "unusable" }; }
  }

  const manifest = await read(["package.json"]);
  if (manifest.state === "unusable") return false;
  const pkgJson = manifest.state === "read" ? parseJsonRec(manifest.value) : undefined;
  if (manifest.state === "read") { if (!pkgJson) return false; if (hasReact(pkgJson)) return true; }
  const ws = pkgJson?.workspaces;
  const patterns: unknown[] = Array.isArray(ws) ? [...ws] : isRecord(ws) && Array.isArray(ws.packages) ? [...ws.packages] : [];
  const pnpm = await read(["pnpm-workspace.yaml"]);
  if (pnpm.state === "read") {
    const doc = parseDocument(pnpm.value, { uniqueKeys: true });
    if (!doc.errors.length) {
      try { const v = doc.toJS({ maxAliasCount: 20 }); if (isRecord(v) && Array.isArray(v.packages)) patterns.push(...v.packages); }
      catch { /* ignore */ }
    }
  }
  if (patterns.length > MAX_PATS) return false;
  const parsed = patterns.map(parsePattern).filter((v): v is NonNullable<typeof v> => v !== undefined);
  const neg = parsed.filter((v) => v.negative).map((v) => v.parts);
  const excluded = (parts: string[]) => neg.some((p) => parts.some((_, i) => matches(p, parts.slice(0, i + 1))) || matches(p, []));
  const candidates = new Map<string, string[]>();

  async function children(parts: string[]): Promise<string[]> {
    const key = parts.join("/"), prev = listings.get(key);
    if (prev) return prev;
    if (entryCount >= MAX_ENTRIES || !await isDir(parts)) return [];
    const target = await join([root, ...parts]), names = new Set<string>(), res: string[] = [];
    await readEnvDirPages(ex, target, ctx, {
      pageSize: () => Math.min(64, MAX_ENTRIES - entryCount),
      onInvalidPage: () => rtErr("skill_workspace_listing_invalid", "执行设备返回的项目目录列表无效。"),
      onEntry: async (entry) => {
        entryCount++;
        if (names.has(entry.name)) rtErr("skill_workspace_listing_invalid", "执行设备返回了重复的项目目录。");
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
    if (parts.length > MAX_DEPTH || candidates.size >= MAX_DIRS || excluded(parts)) return;
    if (idx === pat.length) { if (parts.length && await isDir(parts)) candidates.set(parts.join("/"), parts); return; }
    const seg = pat[idx]!;
    if (seg === "**") {
      await expand(pat, parts, idx + 1);
      if (parts.length < MAX_DEPTH) for (const ch of await children(parts)) await expand(pat, [...parts, ch], idx);
    } else if (seg.includes("*")) {
      if (parts.length < MAX_DEPTH) for (const ch of await children(parts)) if (segMatch(seg, ch)) await expand(pat, [...parts, ch], idx + 1);
    } else if (await isDir([...parts, seg])) await expand(pat, [...parts, seg], idx + 1);
  }
  for (const p of parsed) if (!p.negative) await expand(p.parts, [], 0);
  for (const parts of candidates.values()) {
    const child = await read([...parts, "package.json"]);
    if (child.state === "read" && hasReact(parseJsonRec(child.value) ?? {})) return true;
  }
  return false;
}
