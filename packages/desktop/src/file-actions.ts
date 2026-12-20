import fs from "node:fs/promises";
import { constants } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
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
export interface DesktopFileConnection { url: string; token: string }
interface FileMeta { id: string; name: string; size: number; mimeType: string; kind: string; presentation?: "voice" | "diagram" }
interface PreparedFile { metadata: FileMeta; bytes: Buffer; connection: DesktopFileConnection }

const ASSET_ID = /^att_[a-z0-9_]{6,48}$/;
const DOC_EXTS = new Set(
  ".ppt .pptx .odp .key .doc .docx .odt .rtf .pages .xls .xlsx .ods .numbers .csv .tsv .pdf .txt .md .markdown .log .json .jsonl .yaml .yml .xml .png .jpg .jpeg .webp .gif .bmp .tif .tiff .heic .mp3 .wav .m4a .aac .ogg .opus .flac .aiff .mp4 .webm .mov .mkv .zip".split(" "),
);
function fail(ok: unknown, msg: string): asserts ok { if (!ok) throw new Error(msg); }
function sanitizeName(v: string) {
  const clean = v.replace(/[/\\\x00-\x1f\x7f<>:"|?*]/g, "_").replace(/^[. ]+|[. ]+$/g, ""), ext = extname(clean);
  return `${Array.from(clean.slice(0, clean.length - ext.length)).slice(0, 120).join("") || "file"}${ext.slice(0, 20)}`;
}
async function readBounded(res: Response, limit: number) {
  fail(res.body, "文件读取失败。");
  const chunks: Buffer[] = [], reader = res.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new Error("文件大小超过限制。"); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
}
export function createDesktopFileActions(opts: {
  dataDir: string; connection(): DesktopFileConnection | undefined; fetch?: typeof fetch;
  openPath(file: string): Promise<string>; openExternal(url: string): Promise<void>; chooseSavePath(name: string): Promise<string | undefined>;
}) {
  const reqFn = opts.fetch ?? fetch, docs = new Map<string, { file: string; size: number; csp: string }>();
  let server: Server | undefined, previewOrigin: Promise<string> | undefined, closed = false;
  const assertConn = (c: DesktopFileConnection) => fail(!closed && opts.connection() === c, "后台连接已变化，请重试。");

  async function prepare(value: unknown): Promise<PreparedFile> {
    fail(typeof value === "string" && ASSET_ID.test(value), "文件标识无效。");
    const conn = opts.connection();
    fail(!closed && conn, "后台尚未就绪，请稍后重试。");
    const origin = localHttpOrigin(conn.url);
    fail(origin, "后台文件地址无效。");
    const init: RequestInit = { headers: { Authorization: `Bearer ${conn.token}` }, redirect: "error", signal: AbortSignal.timeout(60_000) };
    const fetchUp = async (suf: string, errMsg: string) => {
      const r = await reqFn(new URL(`/api/uploads/${value}${suf}`, origin), init);
      fail(r.ok, r.status === 404 ? "文件已不可用。" : errMsg);
      return r;
    };
    let raw: unknown;
    try { raw = JSON.parse((await readBounded(await fetchUp("/meta", "无法读取文件信息，请重试。"), 64 * 1024)).toString("utf8")); }
    catch { throw new Error("文件信息无效。"); }
    const m = (raw as { attachment?: FileMeta } | null)?.attachment;
    const maxMb = m?.kind === "video" ? 250 : m?.kind === "audio" ? 50 : 25;
    fail(
      m && m.id === value && typeof m.name === "string" && m.name && m.name.length <= 720 && !/[\x00-\x1f\x7f]/.test(m.name) &&
      typeof m.mimeType === "string" && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(m.mimeType) &&
      ["image", "audio", "video", "file"].includes(m.kind) && Number.isSafeInteger(m.size) && m.size > 0 && m.size <= maxMb * 1024 * 1024,
      "文件信息无效。",
    );
    assertConn(conn);
    const fileRes = await fetchUp("", "文件读取失败，请重试。"), len = fileRes.headers.get("content-length");
    fail(len === null || (/^\d+$/.test(len) && Number(len) === m.size), "文件已变化，请重新加载。");
    const bytes = await readBounded(fileRes, m.size);
    fail(bytes.length === m.size, "文件读取中断，请重试。");
    assertConn(conn);
    return { metadata: m, bytes, connection: conn };
  }
  async function cachedFile(file: PreparedFile, bytes = file.bytes) {
    const root = join(opts.dataDir, "artifacts");
    await ensurePrivateDir(root, "文件缓存目录不可用。");
    const dir = await fs.mkdtemp(join(root, `${file.metadata.id}-`));
    await safeDesktopChmod(dir, 0o700);
    const target = join(dir, sanitizeName(file.metadata.name));
    await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 });
    return target;
  }
  function browserOrigin() {
    if (closed) return Promise.reject(new Error("文件预览已关闭。"));
    return previewOrigin ??= new Promise<string>((resolve, reject) => {
      const hostOf = () => { const a = server?.address(); return a && typeof a === "object" ? `127.0.0.1:${a.port}` : undefined; };
      server = createServer(async (req, res) => {
        const host = hostOf();
        const html = req.url && host !== undefined && req.headers.host === host ? docs.get(req.url) : undefined;
        if (!html || (req.method !== "GET" && req.method !== "HEAD")) { res.writeHead(404); res.end(); return; }
        let h: Awaited<ReturnType<typeof fs.open>> | undefined;
        try {
          h = await fs.open(html.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          const stat = await h.stat();
          fail(stat.isFile() && stat.size === html.size, "预览文件已变化。");
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8", "content-length": html.size, "content-security-policy": html.csp,
            "referrer-policy": "no-referrer", "cache-control": "private, no-store",
            "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
          });
          if (req.method === "HEAD") res.end(); else await pipeline(h.createReadStream({ autoClose: false }), res);
        } catch { if (!res.headersSent) { res.writeHead(410); res.end(); } else res.destroy(); }
        finally { await h?.close(); }
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const host = hostOf();
        if (!host) return reject(new Error("无法启动文件预览。"));
        server?.unref(); resolve(`http://${host}`);
      });
    });
  }
  return {
    async openFile(id: unknown, target: unknown) {
      fail(target === "default" || target === "browser", "文件打开方式无效。");
      const file = await prepare(id), name = sanitizeName(file.metadata.name);
      if (isHtmlArtifact(file.metadata)) {
        const origin = await browserOrigin(), route = `/${randomBytes(24).toString("hex")}/${encodeURIComponent(name)}`;
        const diagram = file.metadata.presentation === "diagram";
        const html = Buffer.from((diagram ? htmlDiagramBrowserDocument : htmlArtifactBrowserDocument)(file.bytes.toString("utf8"), file.metadata.name));
        docs.set(route, { file: await cachedFile(file, html), size: html.length, csp: diagram ? HTML_DIAGRAM_BROWSER_CSP : HTML_ARTIFACT_BROWSER_CSP });
        assertConn(file.connection);
        try { await opts.openExternal(`${origin}${route}`); } catch { docs.delete(route); throw new Error("无法打开浏览器，请检查系统默认浏览器。"); }
        return;
      }
      fail(target !== "browser" && DOC_EXTS.has(extname(name).toLowerCase()), "此文件请先下载后打开。");
      const cached = await cachedFile(file);
      assertConn(file.connection);
      fail(!(await opts.openPath(cached)), "无法打开文件，请检查系统默认应用。");
    },
    async saveFile(id: unknown): Promise<"saved" | "canceled"> {
      const file = await prepare(id), target = await opts.chooseSavePath(sanitizeName(file.metadata.name));
      if (!target) return "canceled";
      fail(isAbsolute(target), "保存位置无效。");
      assertConn(file.connection);
      await writeSecureFileAsync(target, file.bytes, { prefix: "kulo-save", invalidTarget: "保存位置不是普通文件。", checkUid: false });
      return "saved";
    },
    async close() {
      closed = true; docs.clear();
      const cur = server; server = undefined;
      if (!cur) return;
      cur.closeAllConnections();
      await new Promise<void>((res, rej) => cur.close((e) => (e ? rej(e) : res())));
    },
  };
}
