import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { URL } from "node:url";
import {
  HTML_ARTIFACT_BROWSER_CSP, HTML_ARTIFACT_CSP, HTML_DIAGRAM_BROWSER_CSP, HTML_DIAGRAM_CSP,
  htmlArtifactBrowserDocument, htmlArtifactDocument, htmlDiagramBrowserDocument, isHtmlArtifact,
  type DeviceTransport,
} from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { readJsonObject, withRequestAbortSignal } from "../core/http-router.js";
import { compact } from "../core/validation.js";
import { MediaThumbnailCache } from "../media-thumbnails.js";
import type { MediaTargetScope } from "../upload-access.js";
import {
  KuloUploadStore, MAX_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_BYTES, MEDIA_UPLOAD_LIMITS,
  UploadError, VISION_IMAGE_MIMES, type LoadedUpload, type UploadPresentationInput,
} from "../uploads.js";
import { hasPersonalAccess, resolveHttpRequestOrigin, type HubRequestAuthority } from "./authority.js";
import { decodeUriParam, encodeDispositionFilename, writeResponse } from "./context.js";
import { matchesIfNoneMatch } from "./static-assets.js";
import { assertTurnDownloadAllowed, assertTurnUploadAllowed, limitAsyncByteStream, turnMediaRestrictionError } from "./turn-media-policy.js";

export { matchesIfNoneMatch };

export interface MediaHttpOptions {
  uploads: KuloUploadStore; thumbnailsDir?: string; thumbnailCache?: MediaThumbnailCache;
  authenticate: (req: IncomingMessage, url: URL) => string | undefined;
  requestAuthority?: (req: IncomingMessage, url: URL) => HubRequestAuthority;
  isMobileConnector?: (req: IncomingMessage) => boolean;
  transportEvidence?: (req: IncomingMessage) => DeviceTransport;
  isPrincipalActive?: (principalId: string) => boolean;
  assertUploadTarget?: (target: MediaTargetScope) => Promise<string | undefined>;
  resolveReadChecker?: (principalId: string, personal: boolean) => Promise<(record: LoadedUpload["record"]) => boolean>;
  canReadScope?: (principalId: string, scopeId: string) => boolean | Promise<boolean>;
  resolveScopeChecker?: (principalId: string) => Promise<(scopeId: string) => boolean>;
  sessionTtlMs?: number; now?: () => number;
}
export interface MediaHttpHandler {
  (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  revoke(principalId?: string): void;
  close(): void;
}
interface MediaTarget {
  filePath: string; expectedSize?: number; mimeType: string; dispositionName: string;
  inline: boolean; etag: string; cacheControl: string; vary?: string;
}

const COOKIE_NAME = "kulo_media";
const COOKIE_RE = new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([a-f0-9]{48})(?:;|$)`);
const SANDBOX = { "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cross-origin-resource-policy": "same-origin" };
const sendMediaJson = (res: ServerResponse, status: number, value: unknown) =>
  writeResponse(res, status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(value));
const writeNotModified = (res: ServerResponse, etag: string, cacheControl: string, vary?: string) =>
  writeResponse(res, 304, compact({ ...SANDBOX, "cache-control": cacheControl, etag, vary }));
function upErr(msg: string, status = 400): never {
  throw new UploadError(msg, status);
}

export function parseMediaRange(value: string, size: number): { start: number; end: number } | null {
  if (value.length > 128 || !Number.isSafeInteger(size) || size <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const suffix = Number(m[2]);
    return !Number.isSafeInteger(suffix) || suffix <= 0 ? null : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : size - 1;
  return !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start
    ? null : { start, end: Math.min(end, size - 1) };
}

async function withUploadFile<T>(filePath: string, expectedSize: number | undefined, fn: (handle: fs.promises.FileHandle, size: number) => Promise<T>): Promise<T> {
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (expectedSize !== undefined ? stat.size !== expectedSize : stat.size <= 0)) upErr("资源文件不可用", 500);
    return await fn(handle, stat.size);
  } finally {
    await handle.close();
  }
}

function originalTarget(loaded: LoadedUpload, download: boolean): MediaTarget {
  const { record } = loaded;
  const cacheImg = !download && record.kind === "image" && VISION_IMAGE_MIMES.has(record.mimeType);
  return {
    filePath: loaded.filePath, expectedSize: record.size, mimeType: record.mimeType, dispositionName: record.name,
    inline: !download && (cacheImg || record.kind === "audio" || record.kind === "video"),
    etag: `"${record.sha256 ?? `${record.id}-${record.size}`}"`,
    cacheControl: cacheImg ? "private, no-cache" : "private, no-store",
    vary: cacheImg ? undefined : "Authorization, Cookie",
  };
}

function serveMediaFile(req: IncomingMessage, res: ServerResponse, target: MediaTarget): Promise<void> {
  return withUploadFile(target.filePath, target.expectedSize, async (handle, size) => {
    if (!req.headers.range && matchesIfNoneMatch(req.headers["if-none-match"], target.etag)) return void writeNotModified(res, target.etag, target.cacheControl, target.vary);
    const headers: Record<string, string> = compact({
      ...SANDBOX, "content-type": target.mimeType, "cache-control": target.cacheControl,
      "content-disposition": `${target.inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeDispositionFilename(target.dispositionName)}`,
      "accept-ranges": "bytes", etag: target.etag, vary: target.vary,
    });
    const useRange = req.method === "GET" && (!req.headers["if-range"] || req.headers["if-range"] === target.etag);
    const range = useRange && req.headers.range !== undefined ? parseMediaRange(req.headers.range, size) : undefined;
    if (range === null) return void writeResponse(res, 416, { ...headers, "content-range": `bytes */${size}`, "content-length": "0" });
    if (range) headers["content-range"] = `bytes ${range.start}-${range.end}/${size}`;
    headers["content-length"] = String(range ? range.end - range.start + 1 : size);
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === "HEAD") return void res.end();
    try {
      await pipeline(fs.createReadStream(target.filePath, { fd: handle.fd, autoClose: false, ...(range ?? {}) }), res);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!req.aborted && code !== "ERR_STREAM_PREMATURE_CLOSE" && code !== "ECONNRESET" && code !== "EPIPE") throw error;
    }
  });
}

function serveHtmlPreview(req: IncomingMessage, res: ServerResponse, loaded: LoadedUpload, browser = false): Promise<void> {
  if (!isHtmlArtifact(loaded.record)) upErr("此文件不支持 HTML 预览", 415);
  if (loaded.record.size > MAX_UPLOAD_BYTES) upErr("HTML 文件最大支持 25 MiB", 413);
  return withUploadFile(loaded.filePath, loaded.record.size, async (handle) => {
    const doc = await handle.readFile("utf8");
    const standalone = browser || req.headers["sec-fetch-dest"] === "document";
    const diagram = loaded.record.presentation === "diagram";
    const bytes = Buffer.from(diagram
      ? (standalone ? htmlDiagramBrowserDocument(doc, loaded.record.name) : doc)
      : (standalone ? htmlArtifactBrowserDocument(doc, loaded.record.name) : htmlArtifactDocument(doc)));
    writeResponse(res, 200, {
      "content-type": "text/html; charset=utf-8", "content-length": bytes.length,
      "content-disposition": `inline; filename*=UTF-8''${encodeDispositionFilename(loaded.record.name)}`,
      "content-security-policy": diagram
        ? (standalone ? HTML_DIAGRAM_BROWSER_CSP : HTML_DIAGRAM_CSP)
        : (standalone ? HTML_ARTIFACT_BROWSER_CSP : HTML_ARTIFACT_CSP),
      "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      "cache-control": "private, no-store", vary: "Authorization, Cookie",
    }, req.method === "HEAD" ? undefined : bytes);
  });
}

export function createMediaHttpHandler(options: MediaHttpOptions): MediaHttpHandler {
  const now = options.now ?? Date.now;
  const ttl = options.sessionTtlMs ?? 30 * 60 * 1000;
  if (!Number.isFinite(ttl) || ttl < 1000 || ttl > 24 * 60 * 60 * 1000) throw new Error("Invalid media session lifetime");
  const sessions = new Map<string, { principalId: string; expiresAt: number; personal: boolean }>();
  const personalAccess = (req: IncomingMessage, url: URL, principal: string) => {
    const auth = options.requestAuthority?.(req, url);
    return !!auth && auth.principalId === principal && hasPersonalAccess(auth);
  };
  const ownsThumbs = !options.thumbnailCache && Boolean(options.thumbnailsDir);
  const thumbs = options.thumbnailCache ??
    (options.thumbnailsDir ? new MediaThumbnailCache({ dir: options.thumbnailsDir, uploadsDir: options.uploads.dir, now }) : undefined);
  const active = (p: string) => options.isPrincipalActive?.(p) ?? true;

  const authorizeRead = async (loaded: LoadedUpload, principal: string): Promise<boolean> => {
    if (options.uploads.isUploadOwner(loaded.record, principal)) return true;
    const scopes = loaded.record.referenceScopes ?? [];
    if (!scopes.length) return false;
    if (options.resolveScopeChecker) return scopes.some(await options.resolveScopeChecker(principal));
    if (options.canReadScope) {
      for (const s of scopes) if (await options.canReadScope(principal, s)) return true;
      return false;
    }
    return true;
  };
  const fromCookie = (req: IncomingMessage) => {
    const raw = req.headers.cookie;
    const id = raw && raw.length <= 8192 ? COOKIE_RE.exec(raw)?.[1] : undefined;
    const s = id ? sessions.get(id) : undefined;
    if (!s || s.expiresAt <= now() || !active(s.principalId)) {
      if (id) sessions.delete(id);
      return;
    }
    return s;
  };
  const reqAuth = (p: string | undefined) => (!p || !active(p) ? upErr("Unauthorized", 401) : p);
  const handleSession = (req: IncomingMessage, res: ServerResponse, url: URL): void => {
    const bearerUrl = new URL(url);
    bearerUrl.searchParams.delete("token");
    const principal = reqAuth(/^Bearer\s+\S+$/i.test(req.headers.authorization ?? "") ? options.authenticate(req, bearerUrl) : undefined);
    const reqOrigin = resolveHttpRequestOrigin(req, options.isMobileConnector?.(req) === true);
    const origin = req.headers.origin;
    if (origin && (origin !== reqOrigin || URL.parse(origin)?.origin !== origin)) upErr("无效的资源会话来源", 403);
    for (const [id, s] of sessions) if (s.expiresAt <= now()) sessions.delete(id);
    if (sessions.size >= 256) sessions.delete(sessions.keys().next().value!);
    const id = crypto.randomBytes(24).toString("hex");
    const expiresAt = now() + ttl;
    sessions.set(id, { principalId: principal, expiresAt, personal: personalAccess(req, bearerUrl, principal) });
    res.setHeader("set-cookie", `${COOKIE_NAME}=${id}; Path=/api/uploads/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ttl / 1000)}${reqOrigin.startsWith("https://") ? "; Secure" : ""}`);
    sendMediaJson(res, 200, { expiresAt, limits: MEDIA_UPLOAD_LIMITS });
  };
  const accessCheck = async (principal: string, personal: boolean) => {
    const check = await options.resolveReadChecker?.(principal, personal);
    return check && ((record: LoadedUpload["record"]) => {
      if (!check(record)) upErr("无权访问此资源", 403);
    });
  };
  const handleUpload = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const principal = reqAuth(options.authenticate(req, url));
    const transport = options.transportEvidence?.(req);
    const turnMaxBytes = assertTurnUploadAllowed(transport);
    const scope: MediaTargetScope = {};
    let sourceProjectId: string | undefined;
    const collectTarget = (fields: Record<string, unknown>) => {
      for (const key of ["projectId", "topicId"] as const) {
        const value = fields[key];
        if (value === undefined) continue;
        if (typeof value !== "string" || !value.trim() || (scope[key] !== undefined && scope[key] !== value)) upErr("无效的附件目标");
        scope[key] = value;
      }
      const hasCamelPolicy = Object.hasOwn(fields, "dataPolicy") && fields.dataPolicy !== undefined;
      const hasSnakePolicy = Object.hasOwn(fields, "data_policy") && fields.data_policy !== undefined;
      if (hasCamelPolicy && hasSnakePolicy) upErr("重复的附件目标");
      if (hasCamelPolicy || hasSnakePolicy) {
        if (Object.hasOwn(scope, "dataPolicy") && scope.dataPolicy !== undefined) upErr("重复的附件目标");
        scope.dataPolicy = hasCamelPolicy ? fields.dataPolicy : fields.data_policy;
      }
    };
    const verifyTarget = async () => {
      if (Object.keys(scope).length) sourceProjectId = await options.assertUploadTarget?.(scope);
    };
    for (const key of ["projectId", "topicId", "dataPolicy", "data_policy"]) {
      if (url.searchParams.getAll(key).length > 1) upErr("重复的附件目标");
    }
    collectTarget(Object.fromEntries(url.searchParams));
    const uploadId = req.headers["x-upload-id"];
    if (uploadId !== undefined && (typeof uploadId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(uploadId))) upErr("无效的上传标识");
    const idempotencyKey = uploadId === undefined ? undefined : `upload:${JSON.stringify([principal, uploadId])}`;
    const presentation = url.searchParams.get("presentation") ?? undefined;
    if (presentation !== undefined && presentation !== "voice") upErr("无效的附件展示类型");
    const rawDur = url.searchParams.get("recordedDuration");
    const voice: UploadPresentationInput = {
      presentation: presentation as "voice" | undefined,
      recordedDuration: rawDur === null ? undefined : rawDur.trim() ? Number(rawDur) : NaN,
    };
    const ct = String(req.headers["content-type"] ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
    if (ct === "application/json" && !url.searchParams.has("name") && req.headers["x-file-name"] === undefined) {
      const body = await readJsonObject(req, Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 64 * 1024).catch((err) => {
        if (err instanceof KuloHttpError && err.status === 413) upErr("Base64 上传过大，请使用文件上传", 413);
        upErr("无效的上传内容");
      });
      collectTarget(body);
      await verifyTarget();
      const checkReuse = idempotencyKey ? await accessCheck(principal, false) : undefined;
      const raw = typeof body.dataBase64 === "string" ? body.dataBase64.trim() : "";
      const dataUrl = /^data:([^;,\s]+)?(?:;[^,]+)?,([\s\S]+)$/i.exec(raw);
      const encoded = (dataUrl ? dataUrl[2] ?? "" : raw).replace(/\s+/g, "");
      if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) upErr("无效的 Base64 文件内容");
      const bytes = Buffer.from(encoded, "base64");
      assertTurnUploadAllowed(transport, bytes.length);
      if (bytes.length > MAX_UPLOAD_BYTES) upErr("Base64 上传最大支持 25 MiB，请使用文件上传", 413);
      return void sendMediaJson(res, 201, {
        attachment: options.uploads.saveUpload({
          name: typeof body.name === "string" ? body.name : undefined,
          mimeType: typeof body.mimeType === "string" ? body.mimeType : dataUrl?.[1],
          bytes, ownerId: principal, sourceProjectId, idempotencyKey, checkReuse, ...voice,
        }),
      });
    }
    await verifyTarget();
    const checkReuse = idempotencyKey ? await accessCheck(principal, false) : undefined;
    const contentLength = Number(req.headers["content-length"]);
    assertTurnUploadAllowed(transport, Number.isFinite(contentLength) ? contentLength : undefined);
    if (contentLength > MAX_VIDEO_UPLOAD_BYTES) upErr("文件最大支持 250 MiB", 413);
    const hdrName = typeof req.headers["x-file-name"] === "string" ? req.headers["x-file-name"] : undefined;
    const name = url.searchParams.get("name") ?? (hdrName ? decodeUriParam(hdrName, () => new UploadError("无效的文件名编码", 400)) : undefined);
    await withRequestAbortSignal(req, res, async (signal) => {
      const rawStream = req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>;
      const boundedStream = turnMaxBytes !== undefined
        ? limitAsyncByteStream(rawStream, turnMaxBytes, () => turnMediaRestrictionError("attachment", transport))
        : rawStream;
      const attachment = await options.uploads.saveUploadStream({
        name, mimeType: url.searchParams.get("mimeType") ?? (ct || undefined),
        stream: boundedStream, ownerId: principal,
        signal: req.aborted ? AbortSignal.abort() : signal, sourceProjectId, idempotencyKey, checkReuse, ...voice,
      });
      if (!req.readableEnded) req.resume();
      sendMediaJson(res, 201, { attachment });
    });
  };
  const handleRead = async (req: IncomingMessage, res: ServerResponse, url: URL, rawId: string, sub?: string): Promise<void> => {
    const authenticated = options.authenticate(req, url), session = authenticated ? undefined : fromCookie(req);
    const principal = reqAuth(authenticated ?? session?.principalId);
    const check = await accessCheck(principal, session?.personal ?? personalAccess(req, url, principal));
    const loaded = options.uploads.getUpload(decodeUriParam(rawId, () => new UploadError("无效的资源标识", 400)), check);
    if (!loaded) upErr("Attachment not found", 404);
    if (loaded.record.internalOnly) upErr("内部资源不可直接访问", 403);
    if (!check && !await authorizeRead(loaded, principal)) upErr("无权访问此资源", 403);
    if (sub === "/meta") {
      if (req.method === "HEAD") writeResponse(res, 200, { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" });
      else sendMediaJson(res, 200, { attachment: options.uploads.toChatAttachment(loaded.record) });
      return;
    }
    const download = url.searchParams.get("download") === "1";
    const wantThumb = !download && url.searchParams.get("variant") === "thumb" && thumbs !== undefined;
    assertTurnDownloadAllowed(options.transportEvidence?.(req), loaded.record.size, wantThumb);
    if (sub === "/preview" || sub === "/view") return serveHtmlPreview(req, res, loaded, sub === "/view");
    const original = originalTarget(loaded, download);
    const inm = req.headers["if-none-match"];
    if (!req.headers.range && inm) {
      if (!wantThumb && matchesIfNoneMatch(inm, original.etag)) return void writeNotModified(res, original.etag, original.cacheControl, original.vary);
      if (wantThumb) {
        const fast = thumbs.fastEtag(loaded.record);
        if (fast && matchesIfNoneMatch(inm, fast)) return void writeNotModified(res, fast, "private, no-cache");
        if (thumbs.isDeterministicBypass(loaded.record) && matchesIfNoneMatch(inm, original.etag)) return void writeNotModified(res, original.etag, original.cacheControl, original.vary);
      }
    }
    if (wantThumb) {
      const hit = await thumbs.getOrCreate(loaded);
      if (req.aborted) return;
      if (hit) {
        try {
          return await serveMediaFile(req, res, {
            filePath: hit.filePath, expectedSize: hit.size, mimeType: hit.mimeType, inline: true,
            dispositionName: `${loaded.record.name.replace(/\.[^.]+$/, "") || "image"}.webp`,
            etag: hit.etag, cacheControl: "private, no-cache",
          });
        } catch (error) {
          if (res.headersSent) throw error;
        }
      }
    }
    await serveMediaFile(req, res, original);
  };

  return Object.assign(
    async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
      const isUpload = req.method === "POST" && url.pathname === "/api/uploads";
      const isSession = req.method === "POST" && url.pathname === "/api/media/session";
      const asset = req.method === "GET" || req.method === "HEAD" ? /^\/api\/uploads\/([^/]+)(\/meta|\/preview|\/view)?$/.exec(url.pathname) : null;
      if (!isUpload && !isSession && !asset) return false;
      try {
        if (isSession) handleSession(req, res, url);
        else if (isUpload) await handleUpload(req, res, url);
        else await handleRead(req, res, url, asset![1]!, asset![2]);
        return true;
      } catch (error) {
        if (req.aborted) return true;
        if (!(error instanceof UploadError || error instanceof KuloHttpError)) throw error;
        if (res.headersSent) res.destroy(error);
        else {
          if (!req.complete && req.method === "POST") {
            res.setHeader("connection", "close");
            req.resume();
          }
          sendMediaJson(res, error.status, { error: error.message, ...(error instanceof KuloHttpError && { code: error.code }) });
        }
        return true;
      }
    },
    {
      revoke(principalId?: string) {
        for (const [id, s] of sessions) if (principalId === undefined || s.principalId === principalId) sessions.delete(id);
      },
      close() {
        sessions.clear();
        if (ownsThumbs) thumbs?.close();
      },
    },
  );
}
