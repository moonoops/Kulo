import path from "node:path";
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { getOrThrow, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import { isHtmlArtifact, type ChatAttachment } from "@kulo/protocol";
import { parse } from "acorn";
import { parseHTML } from "linkedom";
import { UiCardError, type UiAssetPublicationInput } from "./ui-cards.js";
import { MAX_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_BYTES, normalizeUploadMimeType, type KuloUploadStore } from "./uploads.js";

export interface ExecutionAssetOptions {
  allowedRoot: string;
  protectedPaths: readonly string[];
  /** Established by the Hub's environment factory, never supplied by the model. */
  trustedSandbox: boolean;
  ownerId?: string;
  scopeId?: string;
}

const READ_BYTES = 256 * 1024;
const MAX_HTML_RESOURCES = 64;
const MAX_CSS_DEPTH = 8;
const SENSITIVE_NAME = /^(?:credentials?(?:\.[^.]+)?|auth\.json|secrets?(?:\.[^.]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:key|p12|pfx))$/i;
const EXTRA_MIMES: Record<string, string> = {
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".otf": "font/otf", ".ico": "image/x-icon", ".avif": "image/avif", ".bmp": "image/bmp",
};
const ATTR_RULES: ReadonlyArray<[string, string]> = [
  ["img[src],source[src],video[src],audio[src],track[src],input[type=image][src]", "src"],
  ["video[poster]", "poster"], ["image[href]", "href"], ["image[xlink\\:href]", "xlink:href"],
];

const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
const within = (file: string, root: string) => {
  const f = norm(file);
  const r = norm(root);
  return f === r || f.startsWith(`${r}/`);
};

function refuse(message: string): never { throw new UiCardError("asset_publication_denied", message, 403); }
function invalidHtml(message: string): never { throw new UiCardError("html_artifact_unavailable", message, 400); }
function checkAborted(context: Context): void {
  if (context.abortSignal?.aborted) throw new UiCardError("asset_publication_aborted", "资源发布已取消。", 499);
}
function checkInfo(info: FileInfo): void {
  if (info.kind !== "file") refuse("只能发布工作区内的普通文件。");
  if (!Number.isSafeInteger(info.size) || info.size < 1) throw new UiCardError("invalid_published_asset", "资源文件为空或大小无效。");
  if (info.size > MAX_VIDEO_UPLOAD_BYTES) throw new UiCardError("asset_too_large", "资源文件最大支持 250 MiB。", 413);
}

function checkScriptDependencies(source: string, isModule: boolean): void {
  let program: ReturnType<typeof parse>;
  try { program = parse(source, { ecmaVersion: "latest", sourceType: isModule ? "module" : "script" }); }
  catch (error) {
    if (error instanceof SyntaxError) invalidHtml("HTML 的脚本语法无效，请先修正脚本后再交付。");
    throw error;
  }
  const stack: unknown[] = [program];
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item)) { stack.push(...item); continue; }
    const node = item as Record<string, unknown>;
    if (node.type === "ImportDeclaration" || node.type === "ImportExpression" || ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source != null)) {
      invalidHtml(isModule ? "HTML 的模块脚本包含导入或重新导出，请先将脚本打包为独立文件。" : "HTML 的脚本包含模块导入，请先将脚本打包为独立文件。");
    }
    stack.push(...Object.values(node));
  }
}

function isLocalRef(value: string): boolean {
  const ref = value.trim();
  if (/^(?:file|filesystem):/i.test(ref)) invalidHtml("HTML 不能依赖本机文件地址，请使用工作区内的相对资源。");
  if (!ref || ref.startsWith("#") || /^data:/i.test(ref)) return false;
  if (ref.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(ref)) invalidHtml("HTML 依赖外部或临时资源，请将脚本、样式和媒体嵌入后重新生成。");
  return true;
}

async function replaceCssRefs(value: string, expr: RegExp, replace: (m: RegExpExecArray) => Promise<string>): Promise<string> {
  const ignored: Array<[number, number]> = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "/" && value[i + 1] === "*") {
      const stop = value.indexOf("*/", i + 2);
      const end = stop < 0 ? value.length : stop + 2;
      ignored.push([i, end]);
      i = end - 1;
    } else if (ch === '"' || ch === "'") {
      const start = i++;
      while (i < value.length && value[i] !== ch) i += value[i] === "\\" ? 2 : 1;
      ignored.push([start, i + 1]);
    }
  }
  let out = "";
  let end = 0;
  let ig = 0;
  for (const m of value.matchAll(expr)) {
    while (ignored[ig] && ignored[ig]![1] <= m.index!) ig++;
    if (ignored[ig] && ignored[ig]![0] <= m.index!) continue;
    out += value.slice(end, m.index) + (await replace(m));
    end = m.index! + m[0].length;
  }
  return out + value.slice(end);
}

/** Every read is supplied by the publisher's checked execution-node reader. */
export async function bundleHtmlArtifact(
  bytes: Buffer, documentPath: string, read: (absolutePath: string, maximumBytes: number) => Promise<Buffer>,
): Promise<Buffer> {
  const { document } = parseHTML(bytes.toString("utf8"));
  const impl = /^[a-z]:[\\/]/i.test(documentPath) ? path.win32 : path.posix;
  const cache = new Map<string, Buffer>();
  let totalBytes = bytes.length;
  let changed = false;

  const resolveRef = (ref: string, parent: string) => {
    const hashAt = ref.indexOf("#");
    const fragment = hashAt < 0 ? "" : ref.slice(hashAt);
    const pathname = (hashAt < 0 ? ref : ref.slice(0, hashAt)).split("?", 1)[0]!;
    let decoded: string;
    try { decoded = decodeURIComponent(pathname); } catch { invalidHtml("HTML 资源地址编码无效。"); }
    if (!decoded || /[\x00-\x1f\x7f\\]/.test(decoded)) invalidHtml("HTML 资源地址无效。");
    return { absolute: impl.resolve(impl.dirname(parent), decoded), fragment };
  };

  const load = async (absolute: string) => {
    const prior = cache.get(absolute);
    if (prior) return prior;
    if (cache.size >= MAX_HTML_RESOURCES) invalidHtml(`HTML 最多支持 ${MAX_HTML_RESOURCES} 个本地依赖，请先合并资源。`);
    const remaining = MAX_UPLOAD_BYTES - totalBytes;
    if (remaining < 1) invalidHtml("HTML 及其依赖总量不能超过 25 MiB。");
    const content = await read(absolute, remaining);
    if ((totalBytes += content.length) > MAX_UPLOAD_BYTES) invalidHtml("HTML 及其依赖总量不能超过 25 MiB。");
    cache.set(absolute, content);
    return content;
  };

  const resource = async (ref: string, parent: string, kind?: "css" | "script", stack: string[] = []): Promise<string> => {
    if (!isLocalRef(ref)) return ref;
    const { absolute, fragment } = resolveRef(ref.trim(), parent);
    if (stack.includes(absolute) || stack.length >= MAX_CSS_DEPTH) invalidHtml("HTML 样式依赖循环或嵌套过深，请先合并样式。");
    let content = await load(absolute);
    let mimeType = EXTRA_MIMES[impl.extname(absolute).toLowerCase()] ?? normalizeUploadMimeType(undefined, absolute);
    if (kind === "css") {
      content = Buffer.from(await stylesheet(content.toString("utf8"), absolute, [...stack, absolute]));
      mimeType = "text/css";
    } else if (kind === "script") mimeType = "text/javascript";
    changed = true;
    return `data:${mimeType};base64,${content.toString("base64")}${fragment}`;
  };

  async function stylesheet(value: string, parent: string, stack: string[]): Promise<string> {
    const imported = await replaceCssRefs(value, /@import\s+(["'])([^"']+)\1([^;]*);/gi, async (m) =>
      `@import url("${await resource(m[2]!, parent, "css", stack)}")${m[3]};`);
    return replaceCssRefs(imported, /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi, async (m) => {
      const before = imported.slice(Math.max(0, m.index! - 20), m.index);
      return `url("${await resource(m[1] ?? m[2] ?? m[3]!, parent, /@import\s*$/i.test(before) ? "css" : undefined, stack)}")`;
    });
  }

  for (const base of document.querySelectorAll("base[href]")) {
    if (base.getAttribute("href")?.trim()) invalidHtml("HTML 包含 base 地址，请先改为相对于页面文件的资源路径。");
  }
  for (const script of document.querySelectorAll("script")) {
    const src = script.getAttribute("src");
    const type = (script.getAttribute("type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
    const isModule = type === "module";
    const executable = !type || isModule || /^(?:text|application)\/(?:java|ecma)script$/.test(type);
    if (src && isLocalRef(src)) {
      const scriptBytes = await load(resolveRef(src, documentPath).absolute);
      if (executable) checkScriptDependencies(scriptBytes.toString("utf8"), isModule);
      script.setAttribute("src", await resource(src, documentPath, executable ? "script" : undefined));
      script.removeAttribute("integrity");
    } else if (!src && executable) checkScriptDependencies(script.textContent ?? "", isModule);
  }
  for (const link of document.querySelectorAll("link[href]")) {
    const href = link.getAttribute("href")!;
    const rel = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
    if (!rel.some((v: string) => ["stylesheet", "icon", "preload", "modulepreload"].includes(v)) || !isLocalRef(href)) continue;
    if (rel.includes("modulepreload")) invalidHtml("HTML 包含模块预加载，请先将脚本打包为独立文件。");
    link.setAttribute("href", await resource(href, documentPath, rel.includes("stylesheet") ? "css" : undefined));
    link.removeAttribute("integrity");
  }
  for (const el of document.querySelectorAll("style,[style]")) {
    const isTag = el.localName === "style";
    const orig = isTag ? (el.textContent ?? "") : el.getAttribute("style")!;
    const next = await stylesheet(orig, documentPath, []);
    if (next !== orig) {
      if (isTag) el.textContent = next;
      else el.setAttribute("style", next);
    }
  }
  for (const [sel, attr] of ATTR_RULES) {
    for (const el of document.querySelectorAll(sel)) {
      const orig = el.getAttribute(attr)!;
      const next = await resource(orig, documentPath);
      if (next !== orig) el.setAttribute(attr, next);
    }
  }
  for (const el of document.querySelectorAll("img[srcset],source[srcset]")) {
    const orig = el.getAttribute("srcset")!;
    const parts: string[] = [];
    for (let rest = orig; (rest = rest.replace(/^[\s,]+/, ""));) {
      const [, url, tail] = /^(\S+)([\s\S]*)$/.exec(rest)!;
      rest = tail!;
      if (url!.endsWith(",")) { parts.push(await resource(url!.replace(/,+$/, ""), documentPath)); continue; }
      const sep = rest.indexOf(",");
      const desc = (sep < 0 ? rest : rest.slice(0, sep)).trim();
      rest = sep < 0 ? "" : rest.slice(sep + 1);
      parts.push(`${await resource(url!, documentPath)}${desc ? ` ${desc}` : ""}`);
    }
    const next = parts.join(", ");
    if (next !== orig && changed) el.setAttribute("srcset", next);
  }
  if (!changed) return bytes;
  const result = Buffer.from(document.toString());
  if (result.length > MAX_UPLOAD_BYTES) invalidHtml("HTML 打包后超过 25 MiB，请压缩或减少依赖资源。");
  return result;
}

async function openExecutionAsset(inputPath: string, env: ExecutionEnv | undefined, context: Context, options: ExecutionAssetOptions) {
  checkAborted(context);
  if (!env) refuse("当前执行环境不可用，无法发布资源。");
  if (!options.trustedSandbox) refuse("当前执行环境尚未提供受保护的资源访问。");
  if (!inputPath || inputPath.length > 4096 || /[\x00-\x1f\x7f]/.test(inputPath)) refuse("资源路径无效。");
  if (inputPath.replace(/\\/g, "/").split("/").includes("..")) refuse("资源路径不能包含上级目录。");

  const abs = async (p: string) => getOrThrow(await env.absolutePath(p, context));
  const canon = async (p: string) => getOrThrow(await env.canonicalPath(p, context));
  const absoluteRoot = await abs(options.allowedRoot);
  const root = await canon(absoluteRoot);
  if (!norm(root) || /^[A-Za-z]:$/.test(norm(root))) refuse("资源工作区范围无效。");
  const absolute = await abs(inputPath);
  const lexicalRoot = within(absolute, absoluteRoot) ? absoluteRoot : root;
  if (!within(absolute, lexicalRoot) || norm(absolute) === norm(lexicalRoot)) refuse("资源必须位于当前工作区内。");
  const relative = norm(absolute).slice(norm(lexicalRoot).length + 1).split("/");
  if (relative.some((part) => !part || part.startsWith(".") || SENSITIVE_NAME.test(part))) refuse("不能发布隐藏文件或凭据文件。");

  const protectedRoots: string[] = [];
  for (const value of options.protectedPaths) {
    const pAbs = await abs(value);
    if (within(absolute, pAbs)) refuse("不能发布受保护的 Hub 或身份目录文件。");
    const c = await env.canonicalPath(pAbs, context);
    if (c.ok) protectedRoots.push(c.value);
    else if (c.error.code === "not_found" || c.error.code === "permission_denied") protectedRoots.push(pAbs);
    else throw c.error;
  }

  for (let i = 0; i < relative.length; i++) {
    const item = getOrThrow(await env.joinPath([lexicalRoot, ...relative.slice(0, i + 1)], context));
    const info = getOrThrow(await env.fileInfo(item, context));
    if (info.kind === "symlink") refuse("不能发布符号链接资源。");
    if (i < relative.length - 1 && info.kind !== "directory") refuse("资源路径无效。");
    if (i === relative.length - 1) checkInfo(info);
  }
  const canonical = await canon(absolute);
  if (!within(canonical, root)) refuse("资源实际位置超出了当前工作区。");
  if (protectedRoots.some((r) => within(canonical, r))) refuse("不能发布受保护的 Hub 或身份目录文件。");

  checkAborted(context);
  const reader = getOrThrow(await env.openBinaryReader(canonical, { noFollow: true }, context));
  try {
    const info = getOrThrow(await reader.info(context));
    checkInfo(info);
    if (norm(await canon(absolute)) !== norm(canonical)) refuse("资源位置已变化，请重新发布。");
    async function* chunks(): AsyncGenerator<Uint8Array> {
      for (let offset = 0; offset < info.size;) {
        checkAborted(context);
        const len = Math.min(READ_BYTES, info.size - offset);
        const bytes = getOrThrow(await reader.read(offset, len, context));
        if (bytes.length < 1 || bytes.length > len) throw new UiCardError("asset_read_failed", "资源读取中断，请重新发布。", 500);
        offset += bytes.length;
        yield bytes;
      }
      checkAborted(context);
      const finalInfo = getOrThrow(await reader.info(context));
      if (finalInfo.size !== info.size || finalInfo.mtimeMs !== info.mtimeMs) throw new UiCardError("asset_changed", "资源在读取期间发生变化，请重新发布。", 409);
    }
    return { reader, info, absolute, name: relative.at(-1)!, chunks };
  } catch (error) {
    await reader.close(withoutAbortSignal(context));
    throw error;
  }
}

async function collectChunks(iter: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const bytes of iter) parts.push(Buffer.from(bytes));
  return Buffer.concat(parts);
}

/** Import bytes through the actual execution node, with the same cancellation as its tool call. */
export async function publishExecutionAsset(
  input: UiAssetPublicationInput,
  api: Pick<ToolExecutionApi, "env" | "conversationId" | "callId">,
  context: Context,
  uploads: KuloUploadStore,
  options: ExecutionAssetOptions,
): Promise<ChatAttachment> {
  const opened = await openExecutionAsset(input.path, api.env, context, options);
  try {
    const name = input.name || opened.name;
    const mimeType = normalizeUploadMimeType(input.mimeType, name);
    const html = isHtmlArtifact({ name, mimeType });
    async function* publishedChunks(): AsyncGenerator<Uint8Array> {
      if (!html) { yield* opened.chunks(); return; }
      if (opened.info.size > MAX_UPLOAD_BYTES) throw new UiCardError("asset_too_large", "HTML 文件最大支持 25 MiB。", 413);
      yield await bundleHtmlArtifact(await collectChunks(opened.chunks()), opened.absolute, async (depPath, maxBytes) => {
        const dep = await openExecutionAsset(depPath, api.env, context, options);
        try {
          if (dep.info.size > maxBytes) throw new UiCardError("asset_too_large", "HTML 及其依赖总量不能超过 25 MiB。", 413);
          return await collectChunks(dep.chunks());
        } finally { await dep.reader.close(withoutAbortSignal(context)); }
      });
    }
    const attachment = await uploads.saveUploadStream({
      name, mimeType, stream: publishedChunks(), ownerId: options.ownerId, signal: context.abortSignal,
      idempotencyKey: `publication:${api.conversationId}:${api.callId}`,
    });
    if (options.scopeId) uploads.bindAttachments([attachment], options.scopeId, options.ownerId);
    return attachment;
  } finally { await opened.reader.close(withoutAbortSignal(context)); }
}
