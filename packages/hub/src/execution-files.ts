import { createHash, randomUUID } from "node:crypto";
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import { KuloHttpError } from "./core/errors.js";

export const EXECUTION_FILE_CHUNK_BYTES = 256 * 1024;
export class ExecutionFileError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "ExecutionFileError"; }
}
export const normExecPath = (v: string) => v.replace(/\\/g, "/").replace(/\/+$/, "");
export const isWithinExecPath = (v: string, r: string) => normExecPath(v) === normExecPath(r) || normExecPath(v).startsWith(`${normExecPath(r)}/`);
function fail(status: number, code: string, msg: string): never { throw new ExecutionFileError(status, code, msg); }

export async function executionFileInfo(env: ExecutionEnv, target: string, ctx: Context): Promise<FileInfo | undefined> {
  const res = await env.fileInfo(target, ctx);
  if (res.ok) return res.value;
  if (res.error.code === "not_found") return undefined;
  throw res.error;
}

export async function checkedExecutionPath(
  env: ExecutionEnv, rootPath: string, targetPath: string, ctx: Context, opts: { createParents?: boolean; allowDirectory?: boolean; assertActive: () => Promise<void> },
): Promise<string> {
  if (!targetPath || targetPath.length > 4096 || /[\x00-\x1f\x7f]/.test(targetPath) || targetPath.replace(/\\/g, "/").split("/").includes("..")) {
    fail(400, "invalid_execution_path", "目标路径无效。");
  }
  await opts.assertActive();
  const root = getOrThrow(await env.absolutePath(rootPath, ctx)), rInfo = await executionFileInfo(env, root, ctx);
  if (!rInfo || rInfo.kind !== "directory") fail(400, "invalid_execution_path", "执行根目录不可用或为符号链接。");
  const canonRoot = getOrThrow(await env.canonicalPath(root, ctx)), abs = getOrThrow(await env.absolutePath(targetPath, ctx));
  const lexRoot = isWithinExecPath(abs, root) ? root : canonRoot;
  if (opts.allowDirectory && normExecPath(abs) === normExecPath(lexRoot)) return abs;
  if (!isWithinExecPath(abs, lexRoot) || normExecPath(abs) === normExecPath(lexRoot)) fail(400, "invalid_execution_path", "目标必须位于当前授权目录内。");
  const parts = normExecPath(abs).slice(normExecPath(lexRoot).length + 1).split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) fail(400, "invalid_execution_path", "目标路径无效。");

  for (let i = 0; i < parts.length; i++) {
    const seg = getOrThrow(await env.joinPath([lexRoot, ...parts.slice(0, i + 1)], ctx));
    let info = await executionFileInfo(env, seg, ctx);
    if (!info && i < parts.length - 1 && opts.createParents) {
      await opts.assertActive();
      getOrThrow(await env.createDir(seg, { recursive: false }, ctx));
      info = await executionFileInfo(env, seg, ctx);
    }
    if (info?.kind === "symlink") fail(403, "execution_symlink_denied", "目标路径不能包含符号链接。");
    if (i < parts.length - 1 || (opts.allowDirectory && info?.kind === "directory")) {
      if (info && info.kind !== "directory") fail(400, "invalid_execution_path", "目标父目录不可用。");
      if (info && !isWithinExecPath(getOrThrow(await env.canonicalPath(seg, ctx)), canonRoot)) fail(403, "execution_path_outside", "目标实际位置超出授权目录。");
    } else if (info && info.kind !== "file") fail(400, "invalid_execution_path", "目标不是普通文件。");
  }
  const parent = getOrThrow(await env.joinPath([abs, ".."], ctx));
  if (await executionFileInfo(env, parent, ctx) && !isWithinExecPath(getOrThrow(await env.canonicalPath(parent, ctx)), canonRoot)) {
    fail(403, "execution_path_outside", "目标父目录超出授权目录。");
  }
  return abs;
}

export async function readExecutionFileChecked(o: {
  env: ExecutionEnv; target: string; expectedSize: number; expectedMtimeMs?: number; context: Context;
  assertActive: () => Promise<void>; onBeforeRead?: () => Promise<void>;
  onChunk: (chunk: Uint8Array, offset: number) => void; onChanged: (reason: "before" | "short" | "after") => never;
}) {
  const { env, target, expectedSize, expectedMtimeMs, context: ctx, assertActive, onBeforeRead, onChunk, onChanged } = o;
  await assertActive();
  const reader = getOrThrow(await env.openBinaryReader(target, { noFollow: true }, ctx));
  try {
    const before = getOrThrow(await reader.info(ctx));
    if (before.kind !== "file" || before.size !== expectedSize || (expectedMtimeMs !== undefined && before.mtimeMs !== expectedMtimeMs)) onChanged("before");
    if (onBeforeRead) await onBeforeRead();
    for (let off = 0; off < expectedSize;) {
      await assertActive();
      const len = Math.min(EXECUTION_FILE_CHUNK_BYTES, expectedSize - off), chunk = getOrThrow(await reader.read(off, len, ctx));
      if (!chunk.length || chunk.length > len) onChanged("short");
      onChunk(chunk, off);
      off += chunk.length;
    }
    const after = getOrThrow(await reader.info(ctx));
    if (after.size !== expectedSize || after.mtimeMs !== before.mtimeMs) onChanged("after");
  } finally { await reader.close(withoutAbortSignal(ctx)); }
}

export async function executionFileHash(env: ExecutionEnv, target: string, size: number, ctx: Context, assertActive: () => Promise<void>) {
  const h = createHash("sha256");
  await readExecutionFileChecked({
    env, target, expectedSize: size, context: ctx, assertActive, onChunk: (b) => { h.update(b); },
    onChanged: (r) => fail(409, "execution_file_changed", r === "short" ? "目标文件读取中断。" : r === "after" ? "目标文件在读取期间发生变化。" : "目标文件已经变化。"),
  });
  return h.digest("hex");
}

const COMMIT_NO_REPLACE = `const fs = require('node:fs');
try { fs.linkSync(process.argv[1], process.argv[2]); fs.unlinkSync(process.argv[1]); }
catch (e) { process.exit(e.code === 'EEXIST' ? 17 : 18); }`;

export async function writeExecutionFile(i: {
  env: ExecutionEnv; root: string; target: string; size: number; hash: string;
  chunks: AsyncIterable<Uint8Array>; overwrite?: boolean; assertActive: () => Promise<void>; context: Context;
  assertScratchCleanup?: (context: Context) => Promise<void>;
}) {
  const { env, context: ctx, assertActive } = i;
  const check = (p: string, cp?: boolean) => checkedExecutionPath(env, i.root, p, ctx, { createParents: cp, assertActive });
  const target = await check(i.target, true), ex = await executionFileInfo(env, target, ctx);
  if (ex) {
    if (ex.size === i.size && await executionFileHash(env, target, i.size, ctx, assertActive) === i.hash) return { path: target, reused: true };
    if (!i.overwrite) fail(409, "execution_file_exists", "目标文件已存在；请使用新文件名或明确允许覆盖。");
  }
  const parent = getOrThrow(await env.joinPath([target, ".."], ctx)), tmp = getOrThrow(await env.joinPath([parent, `.kulo-transfer-${randomUUID()}.partial`], ctx));
  await check(tmp);
  if (await executionFileInfo(env, tmp, ctx)) fail(409, "execution_transfer_conflict", "暂存文件冲突，请重试。");

  let committed = false, created = false;
  try {
    await assertActive();
    getOrThrow(await env.writeFile(tmp, new Uint8Array(), ctx));
    created = true;
    let count = 0;
    const h = createHash("sha256");
    for await (const ch of i.chunks) {
      for (let s = 0; s < ch.length; s += EXECUTION_FILE_CHUNK_BYTES) {
        const part = ch.subarray(s, Math.min(s + EXECUTION_FILE_CHUNK_BYTES, ch.length));
        if (count + part.length > i.size) fail(409, "execution_source_changed", "资源大小发生变化。");
        await assertActive();
        await check(tmp);
        getOrThrow(await env.appendFile(tmp, part, ctx));
        h.update(part);
        count += part.length;
      }
    }
    if (count !== i.size || h.digest("hex") !== i.hash) fail(409, "execution_source_changed", "资源内容发生变化，未提交目标文件。");
    await assertActive();
    getOrThrow(await env.flushFile(tmp, ctx));
    await check(target);
    await check(tmp);
    await assertActive();
    if (i.overwrite) getOrThrow(await env.renameFile(tmp, target, ctx));
    else {
      const r = getOrThrow(await env.exec(["node", "-e", COMMIT_NO_REPLACE, tmp, target], { timeout: 10_000 }, ctx));
      if (r.exitCode === 17) fail(409, "execution_file_exists", "目标文件在转存期间已被创建，未覆盖。");
      if (r.exitCode !== 0) fail(500, "execution_atomic_commit_failed", "目标节点无法原子提交文件，请检查 Node 和文件系统支持。");
    }
    committed = true;
    await assertActive();
    const df = await env.flushDir(parent, ctx);
    if (!df.ok && df.error.code !== "not_supported") throw df.error;
    await check(target);
    if (await executionFileHash(env, target, i.size, ctx, assertActive) !== i.hash) fail(409, "execution_file_changed", "目标文件在提交后发生变化。");
    return { path: target, reused: false };
  } finally {
    if (created && !committed) {
      // Revocation must stop all transfers, but cannot leave the already-written
      // prefix behind. Only remove this call's private temp file, after checking
      // the same root and all path components again without following symlinks.
      const cleanup = withoutAbortSignal(ctx);
      const assertScope = i.assertScratchCleanup;
      await checkedExecutionPath(env, i.root, tmp, cleanup, { assertActive: assertScope ? () => assertScope(cleanup) : assertActive });
      getOrThrow(await env.remove(tmp, { force: true }, cleanup));
    }
  }
}
