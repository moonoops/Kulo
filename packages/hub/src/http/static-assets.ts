import { createHash } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

export type ResponseEncoding = "br" | "gzip";
interface StatStamp { ino: number; size: number; mtimeMs: number }
interface AssetMeta extends StatStamp { canonicalFile: string; ext: string; mime: string; etag: string }
interface HtmlEntry extends StatStamp { sandboxOrigin: string; csp: string; etag: string; raw: Buffer; br?: Buffer; gzip?: Buffer }

const COMPRESS_THRESHOLD = 1024;
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2", ".ico": "image/x-icon",
};
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg"]);
const SEC_HEADERS: http.OutgoingHttpHeaders = { "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(", ") : header;
  if (!raw) return false;
  const target = etag.replace(/^W\//, "").trim();
  return raw.split(",").some((p) => {
    const c = p.trim();
    return Boolean(c) && (c === "*" || c.replace(/^W\//, "").trim() === target);
  });
}

export function selectContentEncoding(acceptEncoding: string | string[] | undefined): ResponseEncoding | null {
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding;
  if (!raw) return null;
  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(",")) {
    const [tokenRaw, ...params] = part.trim().toLowerCase().split(";");
    const token = tokenRaw?.trim();
    if (token !== "br" && token !== "gzip") continue;
    let q = 1;
    let valid = true;
    let seenQ = false;
    for (const rawParam of params) {
      const p = rawParam.trim();
      if (!p) continue;
      if (/^q(?:\s*=|$)/.test(p)) {
        if (seenQ) { valid = false; break; }
        const m = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(p);
        if (!m) { valid = false; break; }
        seenQ = true;
        q = Number(m[1]);
      }
    }
    if (!valid) continue;
    if (token === "br") brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  return brQ > 0 && brQ >= gzipQ ? "br" : gzipQ > 0 ? "gzip" : null;
}

const brotliOpts = (sizeHint: number): zlib.BrotliOptions => ({
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: sizeHint },
});
const compressSync = (raw: Buffer, enc: ResponseEncoding): Buffer =>
  enc === "br" ? zlib.brotliCompressSync(raw, brotliOpts(raw.byteLength)) : zlib.gzipSync(raw, { level: 6 });

export function sendJson(res: http.ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return void (!res.writableEnded && !res.destroyed && res.end());
  const serialized = JSON.stringify(payload);
  const raw = serialized === undefined ? Buffer.alloc(0) : Buffer.from(serialized, "utf8");
  const headers: http.OutgoingHttpHeaders = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SEC_HEADERS, ...extraHeaders };
  let body: Buffer = raw;
  if (!(res.req?.url?.startsWith("/api/cluster/sync/") ?? false) && raw.byteLength > COMPRESS_THRESHOLD) {
    headers.vary = "Accept-Encoding";
    const enc = selectContentEncoding(res.req?.headers["accept-encoding"]);
    const compressed = enc ? compressSync(raw, enc) : undefined;
    if (enc && compressed && compressed.byteLength < raw.byteLength) {
      body = compressed;
      headers["content-encoding"] = enc;
    }
  }
  res.writeHead(status, { ...headers, "content-length": body.byteLength });
  res.end(body);
}

export function webUiContentSecurityPolicy(html: string, mcpAppSandboxOrigin?: string): string {
  const hashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((m) => !/\bsrc\s*=/.test(m[1]!) && m[2]!.trim())
    .map((m) => `'sha256-${createHash("sha256").update(m[2]!).digest("base64")}'`);
  return [
    "default-src 'self'", `script-src 'self' 'wasm-unsafe-eval'${hashes.length ? ` ${hashes.join(" ")}` : ""}`,
    "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
    "img-src 'self' data: blob: https: http:", "media-src 'self' data: blob: https: http:",
    "connect-src 'self' ws: wss:", "worker-src 'self' blob:",
    `frame-src 'self' about:${mcpAppSandboxOrigin ? ` ${mcpAppSandboxOrigin}` : ""}`,
    "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  ].join("; ");
}

function pipeFile(filePath: string, res: http.ServerResponse, headers: http.OutgoingHttpHeaders, compress?: { enc: ResponseEncoding; size: number }): void {
  const stream = fs.createReadStream(filePath);
  const comp = compress ? (compress.enc === "br" ? zlib.createBrotliCompress(brotliOpts(compress.size)) : zlib.createGzip({ level: 6 })) : undefined;
  const destroy = () => {
    stream.destroy();
    comp?.destroy();
  };
  const fail = () => {
    destroy();
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SEC_HEADERS });
      res.end("Internal Server Error");
    } else if (!res.destroyed) res.destroy();
  };
  res.on("close", destroy);
  stream.once("open", () => {
    if (!res.headersSent) res.writeHead(200, compress ? { ...headers, "content-encoding": compress.enc } : headers);
    (comp ? stream.pipe(comp) : stream).pipe(res);
  }).once("error", fail);
  comp?.once("error", fail);
}

export const streamStaticFile = (filePath: string, res: http.ServerResponse, headers: http.OutgoingHttpHeaders): void => pipeFile(filePath, res, headers);
const sameStat = (a: StatStamp, b: StatStamp) => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
const inside = (root: string, target: string) => !path.relative(root, target).startsWith("..") && !path.isAbsolute(path.relative(root, target));
const safeRealpath = (p: string): string | null => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};
const putBounded = <K, V>(map: Map<K, V>, max: number, k: K, v: V) => {
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(k, v);
};

export function createStaticAssetHandler(options: { webDistDir: string; getMcpAppSandboxOrigin: () => string | undefined }) {
  let cachedRoot: string | null = null;
  const assetCache = new Map<string, AssetMeta>();
  const htmlCache = new Map<string, HtmlEntry>();
  const reset = () => {
    cachedRoot = null;
    assetCache.clear();
    htmlCache.clear();
  };
  const resolveAsset = (pathname: string, root: string, indexHtml: string): AssetMeta | null => {
    const cached = assetCache.get(pathname);
    if (cached) {
      const st = fs.lstatSync(cached.canonicalFile, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile() && sameStat(st, cached)) return cached;
      assetCache.delete(pathname);
      if (cached.canonicalFile === indexHtml && !st) {
        reset();
        return null;
      }
    }
    const rel = pathname === "/" ? "index.html"
      : pathname === "/favicon.ico" && !fs.existsSync(path.join(root, "favicon.ico")) ? "favicon-32.png"
        : pathname.replace(/^\/+/, "");
    const candidate = path.resolve(root, rel);
    if (!inside(root, candidate)) return null;
    const target = fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() ? candidate : path.extname(pathname) ? null : indexHtml;
    const canonicalFile = target ? safeRealpath(target) : null;
    const st = canonicalFile && inside(root, canonicalFile) ? fs.lstatSync(canonicalFile, { throwIfNoEntry: false }) : undefined;
    if (!canonicalFile || !st || st.isSymbolicLink() || !st.isFile()) return null;
    const ext = path.extname(canonicalFile).toLowerCase();
    const meta: AssetMeta = {
      canonicalFile, ext, mime: MIME_BY_EXT[ext] ?? "application/octet-stream",
      ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
    };
    putBounded(assetCache, 512, pathname, meta);
    return meta;
  };
  const resolveHtml = (meta: AssetMeta): HtmlEntry | null => {
    const sandboxOrigin = options.getMcpAppSandboxOrigin() ?? "";
    let html = htmlCache.get(meta.canonicalFile);
    if (html && sameStat(html, meta) && html.sandboxOrigin === sandboxOrigin) return html;
    let raw: Buffer;
    try {
      raw = fs.readFileSync(meta.canonicalFile);
    } catch {
      reset();
      return null;
    }
    const csp = webUiContentSecurityPolicy(raw.toString("utf8"), sandboxOrigin || undefined);
    const etag = `"${createHash("sha256").update(raw).update("\0").update(sandboxOrigin).digest("hex").slice(0, 16)}"`;
    html = { ino: meta.ino, size: meta.size, mtimeMs: meta.mtimeMs, sandboxOrigin, csp, etag, raw };
    putBounded(htmlCache, 16, meta.canonicalFile, html);
    return html;
  };

  return (pathname: string, req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    if (!cachedRoot) {
      const real = safeRealpath(options.webDistDir);
      if (!real || !fs.lstatSync(path.join(real, "index.html"), { throwIfNoEntry: false })) return false;
      cachedRoot = real;
    }
    const meta = resolveAsset(pathname, cachedRoot, path.join(cachedRoot, "index.html"));
    if (!meta) return false;
    const html = meta.ext === ".html" ? resolveHtml(meta) : undefined;
    if (html === null) return false;
    const etag = html ? html.etag : meta.etag;
    const compressible = html ? html.raw.byteLength > COMPRESS_THRESHOLD : COMPRESSIBLE.has(meta.ext) && meta.size > COMPRESS_THRESHOLD;
    const base: http.OutgoingHttpHeaders = {
      "cache-control": html ? "no-cache" : "public, max-age=31536000, immutable", etag, ...SEC_HEADERS,
      ...(html ? { "content-security-policy": html.csp } : {}), ...(compressible ? { vary: "Accept-Encoding" } : {}),
    };
    if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
      res.writeHead(304, base);
      res.end();
      return true;
    }
    const headers: http.OutgoingHttpHeaders = { "content-type": meta.mime, ...base };
    const enc = compressible ? selectContentEncoding(req.headers["accept-encoding"]) : null;
    if (html) {
      const compressed = enc ? (html[enc] ??= compressSync(html.raw, enc)) : undefined;
      const useComp = Boolean(enc && compressed && compressed.byteLength < html.raw.byteLength);
      const body = useComp ? compressed! : html.raw;
      res.writeHead(200, { ...headers, ...(useComp ? { "content-encoding": enc! } : {}), "content-length": body.byteLength });
      res.end(body);
    } else if (enc) pipeFile(meta.canonicalFile, res, headers, { enc, size: meta.size });
    else pipeFile(meta.canonicalFile, res, { ...headers, "content-length": meta.size });
    return true;
  };
}
