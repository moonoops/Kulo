import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { pipeline } from "node:stream/promises";
import {
  HTML_ARTIFACT_BROWSER_CSP, HTML_DIAGRAM_BROWSER_CSP,
  htmlArtifactBrowserDocument, htmlDiagramBrowserDocument, isHtmlArtifact,
} from "@kulo/protocol";
import { localHttpOrigin } from "./desktop-config.js";
import { ensurePrivateDir, isTrustedFileActionSender, safeDesktopChmod, writeSecureFileAsync } from "./desktop-fs.js";

export { isTrustedFileActionSender };

const ASSET_ID = /^att_[a-z0-9_]{6,48}$/;
const DOC_EXTS = new Set(
  ".ppt .pptx .odp .key .doc .docx .odt .rtf .pages .xls .xlsx .ods .numbers .csv .tsv .pdf .txt .md .markdown .log .json .jsonl .yaml .yml .xml .png .jpg .jpeg .webp .gif .bmp .tif .tiff .heic .mp3 .wav .m4a .aac .ogg .opus .flac .aiff .mp4 .webm .mov .mkv .zip".split(" "),
);

export interface DesktopFileConnection { url: string; token: string }
interface FileMetadata { id: string; name: string; size: number; mimeType: string; kind: string; presentation?: "voice" | "diagram" }
interface PreparedFile { metadata: FileMetadata; bytes: Buffer; connection: DesktopFileConnection }
export interface DesktopFileActionsOptions {
  dataDir: string; connection(): DesktopFileConnection | undefined; fetch?: typeof fetch;
  openPath(file: string): Promise<string>; openExternal(url: string): Promise<void>; chooseSavePath(name: string): Promise<string | undefined>;
}

function sanitizeName(value: string): string {
  const clean = value.replace(/[/\\\x00-\x1f\x7f<>:"|?*]/g, "_").replace(/^[. ]+|[. ]+$/g, "");
  const ext = path.extname(clean);
  return `${Array.from(clean.slice(0, clean.length - ext.length)).slice(0, 120).join("") || "file"}${ext.slice(0, 20)}`;
}

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error("文件读取失败。");
  const chunks: Buffer[] = [], reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new Error("文件大小超过限制。"); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } finally { reader.releaseLock(); }
}

export function createDesktopFileActions(opts: DesktopFileActionsOptions) {
  const request = opts.fetch ?? fetch;
  const docs = new Map<string, { file: string; size: number; csp: string }>();
  let server: Server | undefined, previewOrigin: Promise<string> | undefined, closed = false;

  const assertConn = (c: DesktopFileConnection) => {
    if (closed || opts.connection() !== c) throw new Error("后台连接已变化，请重试。");
  };

  async function prepare(value: unknown): Promise<PreparedFile> {
    if (typeof value !== "string" || !ASSET_ID.test(value)) throw new Error("文件标识无效。");
    const conn = opts.connection();
    if (closed || !conn) throw new Error("后台尚未就绪，请稍后重试。");
    const origin = localHttpOrigin(conn.url);
    if (!origin) throw new Error("后台文件地址无效。");
    const init: RequestInit = { headers: { Authorization: `Bearer ${conn.token}` }, redirect: "error", signal: AbortSignal.timeout(60_000) };
    const fetchUpload = async (suffix: string, errMsg: string) => {
      const res = await request(new URL(`/api/uploads/${value}${suffix}`, origin), init);
      if (!res.ok) throw new Error(res.status === 404 ? "文件已不可用。" : errMsg);
      return res;
    };
    const metaRes = await fetchUpload("/meta", "无法读取文件信息，请重试。");
    let raw: unknown;
    try { raw = JSON.parse((await readBounded(metaRes, 64 * 1024)).toString("utf8")); }
    catch { throw new Error("文件信息无效。"); }
    const m = (raw as { attachment?: FileMetadata } | null)?.attachment;
    const maxMb = m?.kind === "video" ? 250 : m?.kind === "audio" ? 50 : 25;
    if (!m || m.id !== value || typeof m.name !== "string" || !m.name || m.name.length > 720 || /[\x00-\x1f\x7f]/.test(m.name) ||
        typeof m.mimeType !== "string" || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(m.mimeType) ||
        !["image", "audio", "video", "file"].includes(m.kind) || !Number.isSafeInteger(m.size) || m.size <= 0 || m.size > maxMb * 1024 * 1024) {
      throw new Error("文件信息无效。");
    }
    assertConn(conn);
    const fileRes = await fetchUpload("", "文件读取失败，请重试。");
    const len = fileRes.headers.get("content-length");
    if (len !== null && (!/^\d+$/.test(len) || Number(len) !== m.size)) throw new Error("文件已变化，请重新加载。");
    const bytes = await readBounded(fileRes, m.size);
    if (bytes.length !== m.size) throw new Error("文件读取中断，请重试。");
    assertConn(conn);
    return { metadata: m, bytes, connection: conn };
  }

  async function cachedFile(file: PreparedFile, bytes = file.bytes): Promise<string> {
    const root = path.join(opts.dataDir, "artifacts");
    await ensurePrivateDir(root, "文件缓存目录不可用。");
    const dir = await fs.mkdtemp(path.join(root, `${file.metadata.id}-`));
    await safeDesktopChmod(dir, 0o700);
    const target = path.join(dir, sanitizeName(file.metadata.name));
    await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 });
    return target;
  }

  function browserOrigin(): Promise<string> {
    if (closed) return Promise.reject(new Error("文件预览已关闭。"));
    return previewOrigin ??= new Promise<string>((resolve, reject) => {
      server = createServer(async (req, res) => {
        const addr = server?.address();
        const host = addr && typeof addr === "object" ? `127.0.0.1:${addr.port}` : undefined;
        const html = req.url && req.headers.host === host ? docs.get(req.url) : undefined;
        if (!html || (req.method !== "GET" && req.method !== "HEAD")) { res.writeHead(404); res.end(); return; }
        let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
        try {
          handle = await fs.open(html.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size !== html.size) throw new Error("预览文件已变化。");
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8", "content-length": html.size,
            "content-security-policy": html.csp, "referrer-policy": "no-referrer",
            "cache-control": "private, no-store", "x-content-type-options": "nosniff",
            "cross-origin-resource-policy": "same-origin",
          });
          if (req.method === "HEAD") res.end();
          else await pipeline(handle.createReadStream({ autoClose: false }), res);
        } catch { if (!res.headersSent) { res.writeHead(410); res.end(); } else res.destroy(); }
        finally { await handle?.close(); }
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server?.address();
        if (!addr || typeof addr !== "object") { reject(new Error("无法启动文件预览。")); return; }
        server?.unref();
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
  }

  return {
    async openFile(id: unknown, target: unknown): Promise<void> {
      if (target !== "default" && target !== "browser") throw new Error("文件打开方式无效。");
      const file = await prepare(id), name = sanitizeName(file.metadata.name);
      if (isHtmlArtifact(file.metadata)) {
        const origin = await browserOrigin(), route = `/${randomBytes(24).toString("hex")}/${encodeURIComponent(name)}`;
        const diagram = file.metadata.presentation === "diagram";
        const html = Buffer.from((diagram ? htmlDiagramBrowserDocument : htmlArtifactBrowserDocument)(file.bytes.toString("utf8"), file.metadata.name));
        docs.set(route, { file: await cachedFile(file, html), size: html.length, csp: diagram ? HTML_DIAGRAM_BROWSER_CSP : HTML_ARTIFACT_BROWSER_CSP });
        assertConn(file.connection);
        try { await opts.openExternal(`${origin}${route}`); }
        catch { docs.delete(route); throw new Error("无法打开浏览器，请检查系统默认浏览器。"); }
        return;
      }
      if (target === "browser" || !DOC_EXTS.has(path.extname(name).toLowerCase())) throw new Error("此文件请先下载后打开。");
      const cached = await cachedFile(file);
      assertConn(file.connection);
      if (await opts.openPath(cached)) throw new Error("无法打开文件，请检查系统默认应用。");
    },
    async saveFile(id: unknown): Promise<"saved" | "canceled"> {
      const file = await prepare(id), target = await opts.chooseSavePath(sanitizeName(file.metadata.name));
      if (!target) return "canceled";
      if (!path.isAbsolute(target)) throw new Error("保存位置无效。");
      assertConn(file.connection);
      await writeSecureFileAsync(target, file.bytes, { prefix: "kulo-save", invalidTarget: "保存位置不是普通文件。", checkUid: false });
      return "saved";
    },
    async close(): Promise<void> {
      closed = true; docs.clear();
      if (!server) return;
      const cur = server; server = undefined; cur.closeAllConnections();
      await new Promise<void>((resolve, reject) => cur.close((e) => (e ? reject(e) : resolve())));
    },
  };
}
