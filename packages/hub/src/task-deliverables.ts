import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import {
  hasDisallowedHiddenPathSegment, isBenignProjectDotfile, isSensitiveDeliverableFilename, type TicketRecord,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import * as EF from "./execution-files.js";
import { normalizeUploadMimeType } from "./uploads.js";

export const MAX_TASK_DELIVERABLE_BYTES = 25 * 1024 * 1024;
const EXT = "html?|pdf|txt|md|markdown|json|jsonl|csv|tsv|ya?ml|xml|css|m?js|ts|tsx|jsx|py|sh|log|zip|png|jpe?g|webp|gif|svg|mp3|wav|m4a|ogg|flac|mp4|webm|mov|docx?|xlsx?|pptx?";
const FILE_NAME = new RegExp(`\\.(?:${EXT})$`, "i");
const SIMPLE_REF = new RegExp(`(?:[A-Za-z]:[\\\\/]|/)?(?:[\\w@+~%.-]+[\\\\/])*[\\w@+~%.-]+\\.(?:${EXT})\\b`, "gi");
const DOTFILE_REF = /(?:^|[^\w@+~%./\\-])((?:[A-Za-z]:[\\/]|\/)?(?:[\w@+~%.-]+[\\/])*\.[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(?=$|[\s,.;:!?）)】"'`，。、；：！？]|[^\w@+~%./\\-])/g;
const baseName = (v: string) => EF.normExecPath(v).split("/").at(-1) ?? "";

export class TaskDeliverableError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "TaskDeliverableError"; }
}
export interface TaskDeliverableFile { id: string; name: string; mimeType: string; size: number; url: string; previewable: boolean; }
export interface TaskDeliverableOptions {
  env: ExecutionEnv; ticket: Pick<TicketRecord, "id" | "workspaceDir" | "scratchDir" | "latestReport">;
  protectedPaths: readonly string[]; assertAuthorized: () => Promise<void>; context: Context;
}
interface ResolvedFile { file: TaskDeliverableFile; target: string; canonical: string; root: string; info: FileInfo; }

function fail(status: number, code: string, msg: string): never { throw new TaskDeliverableError(status, code, msg); }

export function reportFileReferences(report: TaskDeliverableOptions["ticket"]["latestReport"]): string[] {
  if (!report) return [];
  const refs = new Set<string>();
  const add = (v: string) => {
    const c = v.trim().replace(/^<|>$/g, "");
    if (c && c.length <= 4096 && (FILE_NAME.test(c) || isBenignProjectDotfile(baseName(c))) && !/^[a-z][a-z\d+.-]*:\/\//i.test(c)) refs.add(c);
  };
  const rest = `${report.deliverable ?? ""}\n${report.summary}`.slice(0, 64_000).replace(/`([^`\n]+)`|\[[^\]\n]*\]\(([^)\n]+)\)|https?:\/\/[^\s<>]+/g, (m, code?: string, link?: string) => {
    if (code || link) add(code ?? link!);
    return " ".repeat(m.length);
  });
  for (const m of rest.matchAll(SIMPLE_REF)) add(m[0]);
  for (const m of rest.matchAll(DOTFILE_REF)) add(m[1]!);
  return [...refs].slice(0, 16);
}

async function resolveFile(o: TaskDeliverableOptions, ref: string): Promise<ResolvedFile | undefined> {
  if (EF.normExecPath(ref).split("/").includes("..") || /[\x00-\x1f\x7f]/.test(ref)) fail(403, "task_deliverable_forbidden", "文件路径无效。");
  const { env, ticket: t, context: ctx, assertAuthorized } = o;
  const roots = [...new Set([t.workspaceDir, t.scratchDir].filter((v): v is string => Boolean(v)))];
  const isAbs = /^(?:\/|[A-Za-z]:[\\/])/.test(ref);
  let matchedRoot = false;
  for (const root of roots) {
    const absRoot = getOrThrow(await env.absolutePath(root, ctx));
    if (isAbs && EF.isWithinExecPath(ref, absRoot)) matchedRoot = true;
    const canonRootRes = await env.canonicalPath(absRoot, ctx);
    if (!canonRootRes.ok && canonRootRes.error.code === "not_found") continue;
    const canonRoot = getOrThrow(canonRootRes);
    const target = isAbs ? ref : getOrThrow(await env.joinPath([absRoot, ref], ctx));
    if (!EF.isWithinExecPath(target, absRoot) && !EF.isWithinExecPath(target, canonRoot)) continue;
    const lexRoot = EF.isWithinExecPath(target, absRoot) ? absRoot : canonRoot;
    const rel = EF.normExecPath(target).slice(EF.normExecPath(lexRoot).length + 1);
    const parts = EF.normExecPath(rel).replace(/^[A-Za-z]:\//, "").split("/").filter(Boolean);
    if (!parts.length || hasDisallowedHiddenPathSegment(parts) || parts.some((p) => isSensitiveDeliverableFilename(p)) || /[\x00-\x1f\x7f]/.test(rel)) {
      fail(403, "task_deliverable_forbidden", "不能读取隐藏文件、凭据文件或上级目录。");
    }
    matchedRoot = true;
    const checked = await EF.checkedExecutionPath(env, absRoot, target, ctx, { assertActive: assertAuthorized });
    const canonical = await env.canonicalPath(checked, ctx);
    const protRoots: string[] = [];
    for (const p of o.protectedPaths) {
      const pAbs = getOrThrow(await env.absolutePath(p, ctx));
      if (EF.isWithinExecPath(checked, pAbs)) fail(403, "task_deliverable_forbidden", "不能读取受保护的应用文件。");
      const pCanon = await env.canonicalPath(pAbs, ctx);
      if (pCanon.ok) protRoots.push(pCanon.value);
      else if (pCanon.error.code !== "not_found" && pCanon.error.code !== "permission_denied") throw pCanon.error;
    }
    const info = await EF.executionFileInfo(env, checked, ctx);
    if (!info) continue;
    if (info.kind !== "file") fail(403, "task_deliverable_forbidden", "只能读取交付的普通文件。");
    if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > MAX_TASK_DELIVERABLE_BYTES) fail(413, "task_deliverable_too_large", "交付文件最大支持 25 MiB。");
    const canonTarget = getOrThrow(canonical);
    if (!EF.isWithinExecPath(canonTarget, canonRoot) || EF.normExecPath(canonTarget) === EF.normExecPath(canonRoot) || protRoots.some((r) => EF.isWithinExecPath(canonTarget, r))) {
      fail(403, "task_deliverable_forbidden", "文件实际位置超出了任务授权目录。");
    }
    const canonParts = EF.normExecPath(canonTarget).slice(EF.normExecPath(canonRoot).length + 1).replace(/^[A-Za-z]:\//, "").split("/").filter(Boolean);
    if (!canonParts.length || hasDisallowedHiddenPathSegment(canonParts) || canonParts.some((p) => isSensitiveDeliverableFilename(p))) {
      fail(403, "task_deliverable_forbidden", "不能读取隐藏文件、凭据文件或上级目录。");
    }
    const name = baseName(checked), id = createHash("sha256").update(checked).digest("hex").slice(0, 32);
    return {
      target: checked, canonical: canonTarget, root: absRoot, info,
      file: { id, name, size: info.size, mimeType: normalizeUploadMimeType(undefined, name), url: `/api/tickets/${encodeURIComponent(t.id)}/deliverables/${id}`, previewable: /\.html?$/i.test(name) },
    };
  }
  if (isAbs && !matchedRoot) fail(403, "task_deliverable_forbidden", "文件不在任务授权目录内。");
  return undefined;
}

export async function listTaskDeliverables(o: TaskDeliverableOptions) {
  await o.assertAuthorized();
  const files = new Map<string, TaskDeliverableFile>(), missing = new Set<string>();
  for (const ref of reportFileReferences(o.ticket.latestReport)) {
    const res = await resolveFile(o, ref);
    if (res) files.set(res.file.id, res.file); else missing.add(baseName(ref));
  }
  for (const f of files.values()) missing.delete(f.name);
  return { files: [...files.values()], ...(missing.size ? { missing: [...missing] } : {}) };
}

export async function readTaskDeliverable(o: TaskDeliverableOptions, id: string) {
  if (!/^[a-f\d]{32}$/.test(id)) fail(404, "task_deliverable_not_found", "交付文件不存在。");
  await o.assertAuthorized();
  let res: ResolvedFile | undefined;
  for (const ref of reportFileReferences(o.ticket.latestReport)) {
    const c = await resolveFile(o, ref);
    if (c?.file.id === id) { res = c; break; }
  }
  if (!res) fail(404, "task_deliverable_not_found", "交付文件不存在或已移动。");
  const bytes = new Uint8Array(res.info.size);
  await EF.readExecutionFileChecked({
    env: o.env, target: res.target, expectedSize: res.info.size, expectedMtimeMs: res.info.mtimeMs,
    context: o.context, assertActive: o.assertAuthorized,
    onBeforeRead: async () => {
      const rechecked = await EF.checkedExecutionPath(o.env, res!.root, res!.target, o.context, { assertActive: o.assertAuthorized });
      if (getOrThrow(await o.env.canonicalPath(rechecked, o.context)) !== res!.canonical) fail(409, "task_deliverable_changed", "交付文件位置已变化，请重新加载。");
    },
    onChunk: (chunk, offset) => { bytes.set(chunk, offset); },
    onChanged: (r) => fail(409, "task_deliverable_changed", r === "short" ? "交付文件读取中断，请重新加载。" : r === "after" ? "交付文件在读取期间发生变化，请重新加载。" : "交付文件已变化，请重新加载。"),
  });
  await o.assertAuthorized();
  return { file: res.file, bytes };
}

export function taskDeliverableError(err: unknown): never {
  if (err instanceof EF.ExecutionFileError) fail(err.status, err.code, err.message);
  throw err;
}
