import { createHash } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

export type ResponseEncoding = "br" | "gzip";

const COMPRESS_THRESHOLD = 1024;
const MAX_CACHED_ASSETS = 512;
const MAX_CACHED_HTML = 16;
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".woff2": "font/woff2", ".ico": "image/x-icon",
};
const COMPRESSIBLE_EXTS: ReadonlySet<string> = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg"]);
const SECURITY_HEADERS: http.OutgoingHttpHeaders = { "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };

interface CachedAssetMeta {
  canonicalFile: string; ext: string; mime: string; ino: number; size: number; mtimeMs: number; etag: string;
}
interface CachedHtmlEntry {
  canonicalFile: string; ino: number; size: number; mtimeMs: number; sandboxOrigin: string;
  csp: string; etag: string; raw: Buffer; br?: Buffer; gzip?: Buffer;
}

export function selectContentEncoding(acceptEncoding: string | string[] | undefined): ResponseEncoding | null {
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding;
  if (!raw) return null;
  let brQ = 0, gzipQ = 0;
  for (const part of raw.split(",")) {
    const [tokenRaw, ...params] = part.trim().toLowerCase().split(";");
    const token = tokenRaw?.trim();
    if (token !== "br" && token !== "gzip") continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*(\d(?:\.\d+)?)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (token === "br") brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  return brQ > 0 && brQ >= gzipQ ? "br" : gzipQ > 0 ? "gzip" : null;
}

function brotliOpts(sizeHint: number): zlib.BrotliOptions {
  return {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: sizeHint,
    },
  };
}

function compressBufferSync(raw: Buffer, encoding: ResponseEncoding): Buffer {
  return encoding === "br" ? zlib.brotliCompressSync(raw, brotliOpts(raw.byteLength)) : zlib.gzipSync(raw, { level: 6 });
}

function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (!raw) return false;
  const normalized = etag.replace(/^W\//, "");
  return raw.split(",").some((part) => {
    const token = part.trim();
    return token === "*" || token === etag || token.replace(/^W\//, "") === normalized;
  });
}

export function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded || res.destroyed) { if (!res.writableEnded && !res.destroyed) res.end(); return; }
  const serialized = JSON.stringify(payload);
  const raw = serialized === undefined ? Buffer.alloc(0) : Buffer.from(serialized, "utf8");
  const headers: http.OutgoingHttpHeaders = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS };
  let body: Buffer = raw;
  const skipCompress = res.req?.url?.startsWith("/api/cluster/sync/") ?? false;
  if (!skipCompress && raw.byteLength > COMPRESS_THRESHOLD) {
    headers.vary = "Accept-Encoding";
    const encoding = selectContentEncoding(res.req?.headers["accept-encoding"]);
    if (encoding) {
      const compressed = compressBufferSync(raw, encoding);
      if (compressed.byteLength < raw.byteLength) { body = compressed; headers["content-encoding"] = encoding; }
    }
  }
  res.writeHead(status, { ...headers, "content-length": body.byteLength });
  res.end(body);
}

export function webUiContentSecurityPolicy(html: string, mcpAppSandboxOrigin?: string): string {
  const inlineHashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => !/\bsrc\s*=/.test(match[1]!) && match[2]!.trim())
    .map((match) => `'sha256-${createHash("sha256").update(match[2]!).digest("base64")}'`);
  const frameSrc = mcpAppSandboxOrigin ? `frame-src 'self' about: ${mcpAppSandboxOrigin}` : "frame-src 'self' about:";
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval'${inlineHashes.length ? ` ${inlineHashes.join(" ")}` : ""}`,
    "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
    "img-src 'self' data: blob: https: http:", "media-src 'self' data: blob: https: http:",
    "connect-src 'self' ws: wss:", "worker-src 'self' blob:", frameSrc,
    "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  ].join("; ");
}

function sendStreamError(res: http.ServerResponse): void {
  if (!res.headersSent) {
    res.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
    res.end("Internal Server Error");
  } else if (!res.destroyed) res.destroy();
}

export function streamStaticFile(filePath: string, res: http.ServerResponse, headers: http.OutgoingHttpHeaders): void {
  const stream = fs.createReadStream(filePath);
  res.on("close", () => stream.destroy());
  stream.once("open", () => { if (!res.headersSent) res.writeHead(200, headers); stream.pipe(res); });
  stream.once("error", () => sendStreamError(res));
}

function streamCompressedStaticFile(
  filePath: string, size: number, encoding: ResponseEncoding, res: http.ServerResponse, headers: http.OutgoingHttpHeaders,
): void {
  const stream = fs.createReadStream(filePath);
  const compressor = encoding === "br" ? zlib.createBrotliCompress(brotliOpts(size)) : zlib.createGzip({ level: 6 });
  const fail = () => { stream.destroy(); compressor.destroy(); sendStreamError(res); };
  res.on("close", () => { stream.destroy(); compressor.destroy(); });
  stream.once("open", () => {
    if (!res.headersSent) res.writeHead(200, { ...headers, "content-encoding": encoding });
    stream.pipe(compressor).pipe(res);
  });
  stream.once("error", fail);
  compressor.once("error", fail);
}

export function createStaticAssetHandler(options: {
  webDistDir: string;
  getMcpAppSandboxOrigin: () => string | undefined;
}): (pathname: string, req: http.IncomingMessage, res: http.ServerResponse) => boolean {
  let cachedRoot: string | null = null;
  const assetCache = new Map<string, CachedAssetMeta>();
  const htmlCache = new Map<string, CachedHtmlEntry>();
  const resetRoot = () => { cachedRoot = null; assetCache.clear(); htmlCache.clear(); };

  const resolveRoot = (): { canonicalRoot: string; indexHtmlPath: string } | null => {
    if (!cachedRoot) {
      let realRoot: string;
      try { realRoot = fs.realpathSync(options.webDistDir); } catch { return null; }
      if (!fs.lstatSync(path.join(realRoot, "index.html"), { throwIfNoEntry: false })) return null;
      cachedRoot = realRoot;
    }
    return { canonicalRoot: cachedRoot, indexHtmlPath: path.join(cachedRoot, "index.html") };
  };

  const resolveAsset = (pathname: string, canonicalRoot: string, indexHtmlPath: string): CachedAssetMeta | null => {
    const cached = assetCache.get(pathname);
    if (cached) {
      const st = fs.lstatSync(cached.canonicalFile, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile() && st.ino === cached.ino && st.size === cached.size && st.mtimeMs === cached.mtimeMs) {
        return cached;
      }
      assetCache.delete(pathname);
      if (cached.canonicalFile === indexHtmlPath && !st) { resetRoot(); return null; }
    }
    const relativeReq = pathname === "/"
      ? "index.html"
      : pathname === "/favicon.ico" && !fs.existsSync(path.join(canonicalRoot, "favicon.ico"))
        ? "favicon-32.png"
        : pathname.replace(/^\/+/, "");
    const candidate = path.resolve(canonicalRoot, relativeReq);
    const rel = path.relative(canonicalRoot, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;

    let fileToServe = candidate;
    if (!fs.statSync(fileToServe, { throwIfNoEntry: false })?.isFile()) {
      if (!path.extname(pathname)) fileToServe = indexHtmlPath;
      else return null;
    }
    let canonicalFile: string;
    try { canonicalFile = fs.realpathSync(fileToServe); } catch { return null; }
    const canonicalRel = path.relative(canonicalRoot, canonicalFile);
    if (canonicalRel.startsWith("..") || path.isAbsolute(canonicalRel)) return null;
    const st = fs.lstatSync(canonicalFile, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;

    const ext = path.extname(canonicalFile).toLowerCase();
    const meta: CachedAssetMeta = {
      canonicalFile, ext, mime: MIME_BY_EXT[ext] ?? "application/octet-stream",
      ino: st.ino, size: st.size, mtimeMs: st.mtimeMs,
      etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
    };
    if (assetCache.size >= MAX_CACHED_ASSETS) assetCache.delete(assetCache.keys().next().value!);
    assetCache.set(pathname, meta);
    return meta;
  };

  return (pathname, req, res) => {
    const root = resolveRoot();
    if (!root) return false;
    const meta = resolveAsset(pathname, root.canonicalRoot, root.indexHtmlPath);
    if (!meta) return false;

    if (meta.ext === ".html") {
      const sandboxOrigin = options.getMcpAppSandboxOrigin() ?? "";
      let entry = htmlCache.get(meta.canonicalFile);
      if (!entry || entry.ino !== meta.ino || entry.size !== meta.size || entry.mtimeMs !== meta.mtimeMs || entry.sandboxOrigin !== sandboxOrigin) {
        let raw: Buffer;
        try { raw = fs.readFileSync(meta.canonicalFile); } catch { resetRoot(); return false; }
        const csp = webUiContentSecurityPolicy(raw.toString("utf8"), sandboxOrigin || undefined);
        const etag = `"${createHash("sha256").update(raw).update("\0").update(sandboxOrigin).digest("hex").slice(0, 16)}"`;
        entry = { canonicalFile: meta.canonicalFile, ino: meta.ino, size: meta.size, mtimeMs: meta.mtimeMs, sandboxOrigin, csp, etag, raw };
        if (htmlCache.size >= MAX_CACHED_HTML) htmlCache.delete(htmlCache.keys().next().value!);
        htmlCache.set(meta.canonicalFile, entry);
      }
      const compressible = entry.raw.byteLength > COMPRESS_THRESHOLD;
      const base: http.OutgoingHttpHeaders = {
        "cache-control": "no-cache", etag: entry.etag, "content-security-policy": entry.csp, ...SECURITY_HEADERS,
        ...(compressible ? { vary: "Accept-Encoding" } : {}),
      };
      if (ifNoneMatchMatches(req.headers["if-none-match"], entry.etag)) { res.writeHead(304, base); res.end(); return true; }
      let body = entry.raw;
      const headers: http.OutgoingHttpHeaders = { "content-type": meta.mime, ...base };
      const encoding = compressible ? selectContentEncoding(req.headers["accept-encoding"]) : null;
      if (encoding) {
        const compressed = encoding === "br" ? (entry.br ??= compressBufferSync(entry.raw, "br")) : (entry.gzip ??= compressBufferSync(entry.raw, "gzip"));
        if (compressed.byteLength < entry.raw.byteLength) { body = compressed; headers["content-encoding"] = encoding; }
      }
      res.writeHead(200, { ...headers, "content-length": body.byteLength });
      res.end(body);
      return true;
    }

    const compressible = COMPRESSIBLE_EXTS.has(meta.ext) && meta.size > COMPRESS_THRESHOLD;
    const base: http.OutgoingHttpHeaders = {
      "cache-control": "public, max-age=31536000, immutable", etag: meta.etag, ...SECURITY_HEADERS,
      ...(compressible ? { vary: "Accept-Encoding" } : {}),
    };
    if (ifNoneMatchMatches(req.headers["if-none-match"], meta.etag)) { res.writeHead(304, base); res.end(); return true; }
    const headers: http.OutgoingHttpHeaders = { "content-type": meta.mime, ...base };
    const encoding = compressible ? selectContentEncoding(req.headers["accept-encoding"]) : null;
    if (encoding) streamCompressedStaticFile(meta.canonicalFile, meta.size, encoding, res, headers);
    else streamStaticFile(meta.canonicalFile, res, { ...headers, "content-length": meta.size });
    return true;
  };
}
