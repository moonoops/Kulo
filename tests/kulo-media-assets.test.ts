import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG, withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { FileError, type BinaryReader, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import { inspectAssetContent } from "../packages/hub/src/asset-publication.js";
import { publishExecutionAsset, type ExecutionAssetOptions } from "../packages/hub/src/content-assets.js";
import { createMediaHttpHandler, parseMediaRange, type MediaHttpOptions } from "../packages/hub/src/http/media-routes.js";
import { inspectMediaPrefix, probeMediaFile } from "../packages/hub/src/uploads.js";
import {
  isValidWebp, isValidWebpHeader, MediaThumbnailCache, THUMBNAIL_VERSION as TV,
} from "../packages/hub/src/media-thumbnails.js";
import {
  KuloUploadStore, MAX_AUDIO_UPLOAD_BYTES, MAX_MESSAGE_UPLOAD_BYTES, MAX_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES, MEDIA_UPLOAD_LIMITS, UploadError, parseUserEntryContent, uploadByteLimit,
} from "../packages/hub/src/uploads.js";
import { CAT_APPEARANCES, CAT_SHEET_URLS, getCatAppearanceCrop } from "../packages/web/src/components/cat-catalog";
import { listenServer } from "./helpers/net-ws-harness.js";
import {
  createDeferred, makeExecutable, readJson, registerCleanup, stubEnv,
  TINY_PNG as PNG, TINY_PNG_B64 as PNG64, useTempDir, waitFor, writeFile, writeJson,
} from "./helpers/temp-env.js";

const FFMPEG = path.join(
  path.dirname(createRequire(import.meta.url).resolve("../packages/hub/node_modules/ffmpeg-static/package.json")),
  process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
);
const U = "/api/uploads";
const SESS = "/api/media/session";
const CT = "content-type";
const CL = "content-length";
const CC = "cache-control";
const CD = "content-disposition";
const INM = "if-none-match";
const IPNG = "image/png";
const IWEBP = "image/webp";
const AWAV = "audio/wav";
const AJSON = "application/json";
const RPT = "report.txt";
const MP4 = Buffer.from("000000186674797069736F6D0000020069736F6D6D703432", "hex");
const OWN = { authorization: "Bearer synthetic-media-owner" };
const PEER = { authorization: "Bearer synthetic-media-peer" };
const WAV_HDR = Buffer.from(
  "RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data",
  "binary",
);

afterEach(() => vi.restoreAllMocks());

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const rejSt = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });
const errSt = (fn: () => unknown, status: number) =>
  expect(fn).toThrowError(expect.objectContaining({ status }));
const hdrs = (r: Response, ...ks: string[]) => ks.map((k) => r.headers.get(k));
const mkStore = () => new KuloUploadStore(useTempDir("kulo-media-"));
type SaveEx = Omit<Parameters<KuloUploadStore["saveUpload"]>[0], "bytes">;
const save = (s: KuloUploadStore, bytes: Buffer | string, ex: string | SaveEx = {}) =>
  s.saveUpload({
    bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
    ...(typeof ex === "string" ? { name: ex } : ex),
  });
function wav(sec = 1): Buffer {
  const n = 16_000 * sec;
  const b = Buffer.alloc(44 + n);
  WAV_HDR.copy(b);
  b.writeUInt32LE(b.length - 8, 4);
  b.writeUInt32LE(n, 40);
  return b;
}
async function* pieces(bytes: Buffer, sz = 127) {
  for (let o = 0; o < bytes.length; o += sz) yield bytes.subarray(o, o + sz);
}
function lavfi(src: string, outName: string, extra: string[] = ["-frames:v", "1"]): Buffer {
  const out = path.join(useTempDir("kulo-img-"), outName);
  execFileSync(
    FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", src, ...extra, out],
    { stdio: "pipe" },
  );
  return fs.readFileSync(out);
}
const vp8lAt = (b: Buffer, off: number) => {
  const bits = b.readUInt32LE(off);
  return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1, a: Boolean(bits & (1 << 28)) };
};
function checkWebp(b: Buffer) {
  eq([isValidWebp(b), b.readUInt32LE(4)], [true, b.length - 8]);
  execFileSync(
    FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "webp_pipe", "-i", "pipe:0", "-f", "null", "-"],
    { input: b, stdio: "pipe" },
  );
  const f = b.toString("ascii", 12, 16);
  if (f === "VP8 ") return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff, a: false };
  if (f === "VP8L") return vp8lAt(b, 21);
  return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1, a: Boolean(b[20]! & 0x10) };
}

async function mediaSrv(opts: Partial<MediaHttpOptions> & { thumbs?: boolean } = {}) {
  const root = useTempDir("kulo-mhttp-");
  const uploadsDir = path.join(root, "uploads");
  const store = new KuloUploadStore(uploadsDir);
  const thumbsDir = opts.thumbs ? path.join(root, "cache", "thumbnails") : opts.thumbnailsDir;
  const auth = (req: http.IncomingMessage, url: URL) => {
    const t = req.headers.authorization?.replace(/^Bearer /, "") ?? url.searchParams.get("token");
    return t === "synthetic-media-owner" ? "owner" : t === "synthetic-media-peer" ? "peer" : undefined;
  };
  const handler = createMediaHttpHandler({
    uploads: store, authenticate: auth, sessionTtlMs: 1000,
    ...(opts.resolveScopeChecker ? {} : { canReadScope: (p, s) => p === "owner" || s === "shared" }),
    ...opts, ...(thumbsDir ? { thumbnailsDir: thumbsDir } : {}),
  });
  registerCleanup(() => handler.close());
  const errors: unknown[] = [];
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    try {
      if (await handler(req, res, url)) return;
      res.writeHead(auth(req, url) ? 200 : 401);
      res.end();
    } catch (e) {
      errors.push(e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  const origin = `http://127.0.0.1:${await listenServer(srv)}`;
  const req = (p: string, init?: RequestInit) => fetch(`${origin}${p}`, init);
  const get = (p: string, headers: Record<string, string> = OWN) => req(p, { headers });
  const post = (p: string, headers: Record<string, string>, body?: BodyInit) =>
    req(p, { method: "POST", headers, body });
  const st = async (p: string, headers: Record<string, string> = OWN, method = "GET") =>
    (await req(p, { method, headers })).status;
  const session = async () => {
    const res = await post(SESS, { ...OWN, origin });
    expect(res.status).toBe(200);
    return { res, cookie: res.headers.get("set-cookie")!.split(";")[0]! };
  };
  const own = (name: string, bytes: Buffer | string, ex?: SaveEx) =>
    save(store, bytes, { name, ownerId: "owner", ...ex });
  return { root, uploadsDir, thumbsDir, store, handler, origin, errors, req, get, post, st, session, own };
}

describe("media signature, upload storage, and HTTP auth/ranges/caching", () => {
  it("sniffs headers, stores streams atomically, protects voice metadata, and enforces limits", async () => {
    for (const [b, m, l, want] of [
      [PNG, "video/mp4", undefined, { kind: "image", mimeType: IPNG, width: 1, height: 1, metadataStatus: "ready" }],
      [wav(2), "application/octet-stream", wav(2).length, { kind: "audio", mimeType: AWAV, duration: 2, metadataStatus: "ready" }],
      [MP4, IPNG, undefined, { kind: "video", mimeType: "video/mp4", metadataStatus: "unavailable" }],
      [Buffer.from("<svg onload='alert(1)'></svg>"), IPNG, undefined, { kind: "file", mimeType: "image/svg+xml" }],
      [Buffer.from("<!doctype html><html></html>"), IPNG, undefined, { kind: "file", mimeType: "text/html" }],
      [Buffer.from("plain"), "audio/mpeg", undefined, { kind: "file", mimeType: "application/octet-stream" }],
      [Buffer.from("GIF89a\0\0\0\0", "binary"), undefined, undefined, { kind: "image", metadataStatus: "unavailable" }],
    ] as const) mo(inspectMediaPrefix(b, m, l), want);
    const s = mkStore();
    const aud = await s.saveUploadStream({ name: "../../录音.wav", stream: pieces(wav(2)), ownerId: "owner" });
    mo(aud, { name: "录音.wav", kind: "audio", duration: 2, metadataStatus: "ready" });
    const lAud = s.getUpload(aud.id)!;
    expect(s.readUploadBytes(lAud).equals(wav(2))).toBe(true);
    expect(lAud.record.sha256).toMatch(/^[a-f0-9]{64}$/);
    const badV = save(s, MP4, "inc.mp4");
    const vMeta = await probeMediaFile(s.getUpload(badV.id)!.filePath, inspectMediaPrefix(MP4));
    eq([vMeta.kind, vMeta.metadataStatus, vMeta.duration, vMeta.width], ["video", "unavailable", undefined, undefined]);
    const voice = await s.saveUploadStream({
      name: "r.wav", stream: pieces(wav(2)), ownerId: "owner",
      presentation: "voice", recordedDuration: 2.7, idempotencyKey: "v:1",
    });
    mo(voice, { presentation: "voice", recordedDuration: 2.7, duration: 2, metadataStatus: "ready" });
    const fb = save(s, "ID3x", { name: "r.mp3", presentation: "voice", recordedDuration: 3.4 });
    eq([fb.presentation, fb.recordedDuration, fb.metadataStatus, fb.duration], ["voice", 3.4, "unavailable", undefined]);
    const re = new KuloUploadStore(s.dir);
    eq([
      re.toChatAttachment(re.getUpload(voice.id)!.record),
      parseUserEntryContent(re.buildMultimodalContent("", [voice]).content).attachments,
      save(re, wav(), { presentation: "voice", recordedDuration: 0 }).recordedDuration,
      await re.saveUploadStream({
        stream: pieces(wav(2)), presentation: "voice", recordedDuration: 99, ownerId: "owner", idempotencyKey: "v:1",
      }),
    ], [voice, [voice], 0, voice]);
    await rejSt(re.saveUploadStream({
      stream: pieces(wav()), presentation: "voice", recordedDuration: 1, ownerId: "peer", idempotencyKey: "v:1",
    }), 409);
    expect(() => save(re, wav(), { ownerId: "peer", idempotencyKey: "v:1" })).toThrowError(/归属不匹配/);
    const plain = save(s, wav(), { name: "语音.wav", mimeType: AWAV });
    eq([
      plain.presentation,
      s.buildMultimodalContent("", [{ ...plain, presentation: "voice", recordedDuration: 999 }]).attachments,
      s.buildMultimodalContent("", [{ ...voice, recordedDuration: 999 }]).attachments,
    ], [undefined, [plain], [voice]]);
    const sErr = mkStore();
    for (const bad of [
      { presentation: "other", recordedDuration: 1 }, { presentation: "voice", recordedDuration: NaN },
      { presentation: "voice", recordedDuration: Infinity }, { presentation: "voice", recordedDuration: -1 },
      { presentation: "voice", recordedDuration: 86400.001 }, { presentation: "voice", recordedDuration: "1" },
      { recordedDuration: 1 },
    ]) expect(() => save(sErr, wav(), bad as never)).toThrow(UploadError);
    await rejSt(sErr.saveUploadStream({ stream: pieces(wav()), presentation: "voice", recordedDuration: -1 }), 400);
    for (const b of [PNG, MP4, Buffer.from("no")]) {
      const vOpts = { mimeType: AWAV, presentation: "voice" as const, recordedDuration: 1 };
      expect(() => save(sErr, b, vOpts)).toThrowError(/必须上传音频/);
      await rejSt(sErr.saveUploadStream({ stream: pieces(b), ...vOpts }), 400);
    }
    const ac = new AbortController();
    async function* hookS(fn: () => void) {
      yield Buffer.from("p");
      fn();
      yield Buffer.from("q");
    }
    await rejSt(sErr.saveUploadStream({ stream: hookS(() => ac.abort()), signal: ac.signal }), 499);
    await expect(sErr.saveUploadStream({ stream: hookS(() => { throw new Error("boom"); }) })).rejects.toThrow("boom");
    await rejSt(sErr.saveUploadStream({ stream: pieces(Buffer.alloc(0)) }), 400);
    const ren = fs.renameSync.bind(fs);
    vi.spyOn(fs, "renameSync").mockImplementation((a, b) => {
      if (String(b).endsWith(".meta.json")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      ren(a, b);
    });
    expect(() => save(sErr, PNG)).toThrow("ENOSPC");
    vi.restoreAllMocks();
    const mb = Buffer.alloc(1 << 20);
    for (const [kind, hdr, limit] of [
      ["file", Buffer.from("a"), MAX_UPLOAD_BYTES], ["image", PNG, MAX_UPLOAD_BYTES],
      ["audio", Buffer.from("ID3"), MAX_AUDIO_UPLOAD_BYTES], ["video", MP4, MAX_VIDEO_UPLOAD_BYTES],
    ] as const) {
      async function* over() {
        yield hdr;
        for (let i = 0; i <= limit / mb.length; i++) yield mb;
      }
      await rejSt(sErr.saveUploadStream({ stream: over() }), 413);
      expect(uploadByteLimit(kind)).toBe(limit);
    }
    eq(fs.readdirSync(sErr.dir), []);
    const sId = mkStore();
    const gate = createDeferred();
    let used = false;
    async function* origS() {
      yield Buffer.from("ok");
      await gate.promise;
    }
    async function* retS() {
      used = true;
      yield Buffer.from("x");
    }
    const p1 = sId.saveUploadStream({ name: "r.txt", stream: origS(), ownerId: "owner", idempotencyKey: "k1" });
    const p2 = sId.saveUploadStream({ stream: retS(), ownerId: "owner", idempotencyKey: "k1" });
    await rejSt(sId.saveUploadStream({ stream: retS(), ownerId: "peer", idempotencyKey: "k1" }), 409);
    gate.resolve();
    const [a1, a2] = await Promise.all([p1, p2]);
    const a3 = await new KuloUploadStore(sId.dir).saveUploadStream({
      stream: retS(), ownerId: "owner", idempotencyKey: "k1",
    });
    eq([a2, a3, used], [a1, a1, false]);
    const sOwn = mkStore();
    const own = save(sOwn, PNG, { ownerId: "owner" });
    eq([sOwn.canReadUpload(own.id, "owner", () => false), sOwn.canReadUpload(own.id, "peer", () => true)], [true, false]);
    expect(() => sOwn.bindAttachments([own], "shared", "peer")).toThrow(UploadError);
    sOwn.bindAttachments([own], "shared", "owner");
    sOwn.bindAttachments([own], "shared", "owner");
    eq([
      sOwn.getUpload(own.id)!.record.referenceScopes,
      sOwn.canReadUpload(own.id, "peer", (sc) => sc === "shared"),
    ], [["shared"], true]);
    const dr = save(sOwn, "d", { ownerId: "owner" });
    eq([sOwn.cleanupDrafts(Date.now() + 1), sOwn.getUpload(dr.id)], [1, null]);
    const leg = save(sOwn, "<html>x</html>", { name: "l.png", mimeType: IPNG });
    const { version: _v, metadataStatus: _m, referenceScopes: _r, ...old } = sOwn.getUpload(leg.id)!.record;
    writeJson(path.join(sOwn.dir, `${leg.id}.meta.json`), { ...old, kind: "image", mimeType: IPNG });
    const mig = sOwn.getUpload(leg.id)!;
    mo(mig.record, { kind: "file", mimeType: "text/html", version: 2 });
    eq([
      sOwn.canReadUpload(leg.id, "peer", () => false),
      sOwn.canReadUpload(leg.id, "", () => false),
      sOwn.isUploadOwner(mig.record, ""),
    ], [true, false, false]);
    sOwn.bindAttachments([leg.id], "historic");
    expect(sOwn.cleanupDrafts(Date.now() + 1)).toBe(0);
    const sBnd = mkStore();
    const [va, vb] = [save(sBnd, MP4, "a.mp4"), save(sBnd, MP4, "b.mp4")];
    for (const [id, size] of [
      [va.id, MAX_MESSAGE_UPLOAD_BYTES / 2], [vb.id, MAX_MESSAGE_UPLOAD_BYTES / 2 + 1],
    ] as const) {
      const l = sBnd.getUpload(id)!;
      fs.truncateSync(l.filePath, size);
      writeJson(path.join(sBnd.dir, `${id}.meta.json`), { ...l.record, size });
    }
    expect(() => sBnd.resolveAttachments([va, vb])).toThrowError(/300 MiB/);
    expect(() => sBnd.resolveAttachments(Array.from({ length: 17 }, () => va))).toThrowError(/16/);
    expect(sBnd.resolveAttachments([va, va])).toHaveLength(1);
    const [note, vAud] = [save(sBnd, "# text", "n.md"), save(sBnd, wav(2), "v.wav")];
    const oRd = sBnd.readUploadBytes.bind(sBnd);
    let rds = 0;
    sBnd.readUploadBytes = (l) => (rds++, oRd(l));
    const mm = sBnd.buildMultimodalContent("读", [note, vAud]);
    eq([rds, JSON.stringify(mm.content).includes("不代表模型已读取媒体内容")], [1, true]);
    const out = path.join(mkStore().dir, "out.txt");
    writeFile(out, "out");
    for (const [fp, err] of [
      [sBnd.getUpload(note.id)!.filePath, /资源文件不可用/],
      [path.join(sBnd.dir, `${note.id}.meta.json`), /资源索引不可用/],
    ] as const) {
      fs.rmSync(fp);
      fs.symlinkSync(out, fp);
      expect(() => sBnd.getUpload(note.id)).toThrowError(err);
    }
    const [stale, fresh] = [
      path.join(sOwn.dir, ".att_stale123.partial"),
      path.join(sOwn.dir, ".att_recent12.partial"),
    ];
    writeFile(stale, "x");
    writeFile(fresh, "x");
    fs.utimesSync(stale, new Date(0), new Date(0));
    eq([sOwn.cleanupIncompleteUploads(Date.now() - 1000), fs.existsSync(stale), fs.existsSync(fresh)], [1, false, true]);
  });

  it("enforces HTTP uploads, HttpOnly cookies, HTTPS origins, sessions, ranges, 304, 413 & cut", async () => {
    let [time, active] = [1000, true];
    const scopeSnap = vi.fn(async () => (sc: string) => sc === "shared");
    const f = await mediaSrv({
      now: () => time, isPrincipalActive: () => active, resolveScopeChecker: scopeSnap,
      isMobileConnector: (r) => r.headers["x-kulo-connector"] === "conn",
    });
    const postV = async (dur: number, h = OWN) => {
      const r = await f.post(
        `${U}?name=v.wav&presentation=voice&recordedDuration=${dur}`,
        { ...h, [CT]: AWAV, "x-upload-id": "v_01" }, wav(),
      );
      expect(r.status).toBe(201);
      return (await r.json()).attachment;
    };
    const v1 = await postV(1.25);
    mo(v1, { presentation: "voice", recordedDuration: 1.25, duration: 1 });
    eq([await postV(99), (await postV(2, PEER)).id !== v1.id, await f.st(`${U}/${v1.id}/meta`, PEER)], [v1, true, 403]);
    const ordH = { ...OWN, [CT]: AWAV, "x-upload-id": "ord" };
    const ord = (await (await f.post(`${U}?name=a.wav`, ordH, wav())).json()).attachment;
    const ord2 = (await (await f.post(`${U}?name=a.wav&presentation=voice&recordedDuration=1`, ordH, wav())).json()).attachment;
    eq(ord2, ord);
    const b64Body = JSON.stringify({ name: "p.png", dataBase64: `data:image/png;base64,${PNG64}` });
    expect((await f.post(U, { ...OWN, [CT]: AJSON }, b64Body)).status).toBe(201);
    const jFile = await f.post(`${U}?name=d.json`, { ...OWN, [CT]: AJSON, "x-file-name": "d.json" }, '{"a":1}');
    mo((await jFile.json()).attachment, { kind: "file", mimeType: AJSON });
    const metaTxt = await (await f.get(`${U}/${v1.id}/meta`)).text();
    for (const sec of ["ownerId", "filePath", "fileName", "sha256", "referenceScopes", f.store.dir]) {
      expect(metaTxt).not.toContain(sec);
    }
    const sBad = await mediaSrv();
    const wavH = { ...OWN, [CT]: AWAV };
    const jsH = { ...OWN, [CT]: AJSON };
    for (const [p, h, body] of [
      [`${U}?presentation=voice&recordedDuration=NaN`, wavH, wav()],
      [`${U}?presentation=other&recordedDuration=1`, wavH, wav()],
      [`${U}?presentation=voice&recordedDuration=1`, wavH, PNG],
      [`${U}?name=v.wav`, { ...OWN, "x-upload-id": "unsafe/id" }, wav()],
      [`${U}?name=v.wav`, { ...OWN, "x-upload-id": "a".repeat(161) }, wav()],
      [U, jsH, "{"], [U, jsH, JSON.stringify({ dataBase64: "bad!" })], [U, { ...OWN, "x-file-name": "%bad" }, "x"],
    ] as const) expect((await sBad.post(p, h, body)).status).toBe(400);
    eq(fs.readdirSync(sBad.store.dir), []);
    const { res: sr, cookie } = await f.session();
    expect(sr.headers.get("set-cookie")!.split(";").slice(1).map((x) => x.trim()))
      .toEqual(expect.arrayContaining(["Path=/api/uploads/", "HttpOnly", "SameSite=Strict", "Max-Age=1"]));
    mo(await sr.json(), { limits: MEDIA_UPLOAD_LIMITS });
    const ck = { cookie };
    for (const [p, m, h, code] of [
      [`${U}/${v1.id}`, "GET", {}, 401], [`${U}/${v1.id}`, "GET", ck, 200], [`${U}/${v1.id}/meta`, "GET", ck, 200],
      [`${U}/${v1.id}`, "HEAD", ck, 200], [U, "POST", ck, 401], ["/api/projects", "GET", ck, 401],
      ["/ws/client", "GET", ck, 401], [SESS, "POST", ck, 401], [`${SESS}?token=synthetic-media-owner`, "POST", {}, 401],
    ] as const) expect(await f.st(p, h, m), `${m} ${p}`).toBe(code);
    const httpsO = f.origin.replace("http:", "https:");
    const httpsH = { ...OWN, origin: httpsO, "x-forwarded-proto": "https" };
    for (const h of [{ ...OWN, origin: "https://e.invalid" }, { ...OWN, origin: httpsO }, { ...OWN, origin: "null" }, httpsH]) {
      expect(await f.st(SESS, h, "POST")).toBe(403);
    }
    expect((await f.post(SESS, { ...httpsH, "x-kulo-connector": "conn" })).headers.get("set-cookie")).toContain("Secure");
    const tu = `${U}/${f.own("十字节.txt", "0123456789").id}`;
    const full = await f.get(tu);
    eq(hdrs(full, "accept-ranges", CC, "x-content-type-options"), ["bytes", "private, no-store", "nosniff"]);
    expect(full.headers.get(CD)).toMatch(/^attachment;.*filename\*=UTF-8''/);
    const etag = full.headers.get("etag")!;
    for (const [range, body, cr] of [
      ["bytes=2-5", "2345", "bytes 2-5/10"], ["bytes=6-", "6789", "bytes 6-9/10"],
      ["bytes=-3", "789", "bytes 7-9/10"], ["bytes=8-999", "89", "bytes 8-9/10"],
    ] as const) {
      const r = await f.get(tu, { ...OWN, range });
      eq([r.status, r.headers.get("content-range"), await r.text()], [206, cr, body]);
    }
    for (const range of ["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=0-1,3-4", "bytes=NaN-1"]) {
      const r = await f.get(tu, { ...OWN, range });
      eq([r.status, r.headers.get("content-range")], [416, "bytes */10"]);
    }
    const hd = await f.req(tu, { method: "HEAD", headers: { ...OWN, range: "bytes=2-5" } });
    eq([hd.status, hd.headers.get(CL), await hd.text()], [200, "10", ""]);
    const nm = await f.get(tu, { ...OWN, [INM]: `"o", W/${etag}` });
    eq([
      nm.status, ...hdrs(nm, CL, CT),
      await f.st(tu, { ...OWN, range: "bytes=2-5", "if-range": '"old"' }),
    ], [304, null, null, 200]);
    const img = f.own("p.png", PNG);
    f.store.bindAttachments([img], "private", "owner");
    f.store.bindAttachments([img], "shared", "owner");
    const iRes = await f.get(`${U}/${img.id}`);
    eq([...hdrs(iRes, CC, "vary"), scopeSnap.mock.calls.length], ["private, no-cache", null, 0]);
    const dl = await f.get(`${U}/${img.id}?download=1`);
    eq(hdrs(dl, CC, "vary"), ["private, no-store", "Authorization, Cookie"]);
    expect(dl.headers.get(CD)).toMatch(/^attachment;/);
    const p304 = await f.get(`${U}/${img.id}`, { ...PEER, [INM]: iRes.headers.get("etag")! });
    eq([p304.status, ...hdrs(p304, CL, CT), scopeSnap.mock.calls.length], [304, null, null, 1]);
    const priv = f.own("s.png", PNG);
    f.store.bindAttachments([priv], "private", "owner");
    const pTag = (await f.get(`${U}/${priv.id}`)).headers.get("etag")!;
    eq([
      await f.st(`${U}/${priv.id}`, { ...PEER, [INM]: pTag }),
      await f.st(`${U}/${img.id}`, { ...PEER, range: "bytes=0-3" }),
    ], [403, 206]);
    const html = save(f.store, "<html><script>x</script></html>", { name: "sp.png", mimeType: IPNG });
    const svg = save(f.store, "<svg></svg>", "v.svg");
    expect(save(f.store, PNG, "bad\uD800.png").name).toBe("bad\uFFFD.png");
    for (const a of [html, svg]) {
      const r = await f.get(`${U}/${a.id}`);
      expect(r.headers.get(CD)).toMatch(/^attachment;/);
      expect(r.headers.get("content-security-policy")).toContain("sandbox");
    }
    time = 2000;
    expect(await f.st(`${U}/${v1.id}`, ck)).toBe(401);
    for (const inv of [() => f.handler.revoke("owner"), () => (active = false), () => f.handler.close()]) {
      active = true;
      const { cookie: c } = await f.session();
      inv();
      expect(await f.st(`${U}/${v1.id}`, { cookie: c })).toBe(401);
    }
    eq(parseMediaRange("bytes=-999", 10), { start: 0, end: 9 });
    for (const [v, sz] of [
      ["bytes=9007199254740992-", 10], ["bytes=0-9007199254740992", 10], ["items=0-1", 10],
      ["bytes=-", 10], [`bytes=${"1".repeat(130)}-`, 10], ["bytes=0-1", 0],
    ] as const) expect(parseMediaRange(v, sz)).toBeNull();
    const s413 = await mediaSrv();
    const res413 = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const rq = http.request(
        `${s413.origin}${U}?name=l.txt`,
        { method: "POST", headers: { ...OWN, [CT]: "text/plain" } },
        (inc) => {
          const cs: Buffer[] = [];
          inc.on("data", (c) => cs.push(c));
          inc.on("end", () => resolve({ status: inc.statusCode!, body: Buffer.concat(cs).toString() }));
        },
      );
      rq.on("error", reject);
      const blk = Buffer.alloc(1 << 20, 65);
      for (let i = 0; i < 26; i++) rq.write(blk);
      rq.end();
    });
    eq([res413.status, JSON.parse(res413.body).error.includes("25 MiB")], [413, true]);
    const ab = http.request(`${s413.origin}${U}?name=cut.txt`, { method: "POST", headers: OWN });
    ab.on("error", () => {});
    ab.write(Buffer.from("unfinished"));
    await waitFor(() => fs.readdirSync(s413.store.dir).some((n) => n.endsWith(".partial")), 2000);
    ab.destroy();
    await waitFor(() => fs.readdirSync(s413.store.dir).length === 0, 2000);
    eq(f.errors, []);
  });
});

describe("media thumbnails, execution publication, inspection, and cat artwork", () => {
  it("handles WebP thumbnails, bypasses, env isolation, single-flight, pruning, and RIFF heal", async () => {
    const f = await mediaSrv({ thumbs: true });
    const th = (id: string, h: Record<string, string> = OWN) => f.get(`${U}/${id}?variant=thumb`, h);
    const thBuf = async (id: string) => Buffer.from(await (await th(id)).arrayBuffer());
    const alphaPng = lavfi(
      "testsrc2=s=1400x1050:d=1", "a.png",
      ["-vf", "format=rgba,geq=r=r(X\\,Y):g=g(X\\,Y):b=b(X\\,Y):a=128", "-frames:v", "1"],
    );
    const alpha = f.own("d.png", alphaPng);
    const r1 = await th(alpha.id);
    eq([r1.status, ...hdrs(r1, CT, CC, "vary")], [200, IWEBP, "private, no-cache", null]);
    const tag = r1.headers.get("etag")!;
    expect(tag).toMatch(new RegExp(`^"thumb-v${TV}-[a-f0-9]{64}"$`));
    const tBytes = Buffer.from(await r1.arrayBuffer());
    expect(tBytes.length).toBeLessThan(alphaPng.length * 0.5);
    eq([checkWebp(tBytes), fs.readdirSync(f.uploadsDir).some((n) => n.endsWith(".webp"))], [{ w: 960, h: 720, a: true }, false]);
    for (const fn of fs.readdirSync(f.thumbsDir!)) fs.rmSync(path.join(f.thumbsDir!, fn));
    const r304 = await th(alpha.id, { ...OWN, [INM]: tag });
    eq([r304.status, ...hdrs(r304, CL, CT), fs.readdirSync(f.thumbsDir!)], [304, null, null, []]);
    const hd = await f.req(`${U}/${alpha.id}?variant=thumb`, { method: "HEAD", headers: OWN });
    const rng = await th(alpha.id, { ...OWN, range: "bytes=0-15" });
    const dl = await f.get(`${U}/${alpha.id}?variant=thumb&download=1`);
    eq([
      hd.status, Number(hd.headers.get(CL)), rng.status, rng.headers.get("content-range"),
      Buffer.from(await rng.arrayBuffer()).equals(tBytes.subarray(0, 16)), ...hdrs(dl, CT, CC),
    ], [200, tBytes.length, 206, `bytes 0-15/${tBytes.length}`, true, IPNG, "private, no-store"]);
    const oInfo = checkWebp(await thBuf(f.own("photo %02d.txt", lavfi("testsrc2=s=1200x675:d=1", "o.png")).id));
    eq([oInfo.w, oInfo.h <= 540], [960, true]);
    const jpg = lavfi("testsrc2=s=1200x600:d=1", "j.jpg", ["-frames:v", "1", "-q:v", "2"]);
    const exif = Buffer.from("ffe100224578696600004d4d002a00000008000101120003000000010006000000000000", "hex");
    mo(checkWebp(await thBuf(f.own("p.jpg", Buffer.concat([jpg.subarray(0, 2), exif, jpg.subarray(2)])).id)), { w: 480, h: 960 });
    const bigPng = lavfi("testsrc2=s=1100x800:d=1", "b.png");
    const animW = lavfi("testsrc=s=1000x600:d=0.4:r=5", "a.webp", ["-c:v", "libwebp_anim", "-method", "0", "-quality", "50"]);
    const exifW = Buffer.from(animW);
    exifW[20] = (exifW[20]! & ~0x02) | 0x08;
    const chunk = (t: string, d: Buffer) => {
      const l = Buffer.alloc(4);
      l.writeUInt32BE(d.length, 0);
      return Buffer.concat([l, Buffer.from(t, "ascii"), d, Buffer.alloc(4)]);
    };
    const apng = Buffer.concat([
      bigPng.subarray(0, 33), chunk("tEXt", Buffer.alloc(72 << 10, 65)),
      chunk("acTL", Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])), bigPng.subarray(33),
    ]);
    const bomb = Buffer.from(bigPng);
    bomb.writeUInt32BE(20_000, 16);
    bomb.writeUInt32BE(20_000, 20);
    for (const [name, bytes, mime, exact] of [
      ["s.png", lavfi("color=c=blue:s=320x240:d=1", "s.png"), IPNG, false],
      ["a.gif", lavfi("testsrc=s=1000x600:d=0.4:r=5", "a.gif", []), "image/gif", false],
      ["a.webp", animW, IWEBP, true], ["e.webp", exifW, IWEBP, true],
      ["ap.png", apng, IPNG, false], ["bm.png", bomb, IPNG, false],
      ["bd.png", Buffer.concat([bigPng.subarray(0, 33), Buffer.alloc(160 << 10, 0xff)]), IPNG, false],
    ] as const) {
      const r = await th(f.own(name, bytes).id);
      expect(r.headers.get(CT)).toBe(mime);
      if (exact) expect(Buffer.from(await r.arrayBuffer()).equals(bytes)).toBe(true);
    }
    const dis = await mediaSrv({ thumbnailsDir: "" });
    eq([
      (await dis.get(`${U}/${dis.own("b.png", bigPng).id}?variant=thumb`)).headers.get(CT),
      fs.existsSync(path.join(dis.root, "cache")),
    ], [IPNG, false]);
    const secDir = useTempDir("kulo-tsec-");
    const upDir = path.join(secDir, "uploads");
    const st = new KuloUploadStore(upDir);
    const [aA, aB, aC] = [
      save(st, bigPng, { name: "a.png", ownerId: "owner" }),
      save(st, Buffer.concat([bigPng, Buffer.from("b")]), { name: "b.png", ownerId: "owner" }),
      save(st, Buffer.concat([bigPng, Buffer.from("c")]), { name: "c.png", ownerId: "owner" }),
    ];
    const [log, started, gate] = ["c.jsonl", "st", "gt"].map((n) => path.join(secDir, n)) as [string, string, string];
    const mkBin = (code: string) => makeExecutable(useTempDir("kulo-bin-"), "ff.mjs", `#!${process.execPath}\n${code}\n`);
    const mkCache = (sub: string, extra: Partial<ConstructorParameters<typeof MediaThumbnailCache>[0]>) => {
      const c = new MediaThumbnailCache({ dir: path.join(secDir, sub), uploadsDir: upDir, ...extra });
      registerCleanup(() => c.close());
      return c;
    };
    const wrap = mkBin([
      'import fs from "node:fs";import {spawnSync} from "node:child_process";',
      `fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(Object.keys(process.env))+"\\n");`,
      `const cs=[];for await(const c of process.stdin)cs.push(c);`,
      `if(fs.existsSync(${JSON.stringify(gate)})){fs.writeFileSync(${JSON.stringify(started)},"1");`
        + `while(fs.existsSync(${JSON.stringify(gate)}))await new Promise(r=>setTimeout(r,15));}`,
      `const r=spawnSync(${JSON.stringify(FFMPEG)},process.argv.slice(2),{input:Buffer.concat(cs),maxBuffer:8<<20});`,
      `if(r.stdout?.length)process.stdout.write(r.stdout);process.exit(r.status??1);`,
    ].join("\n"));
    stubEnv({ OPENAI_API_KEY: "sk-no", KULO_AUTH_TOKEN: "tok-no" });
    writeFile(gate, "1");
    const cache = mkCache("t", { ffmpegPath: wrap, maxConcurrency: 1, maxQueued: 0 });
    const [lA, lB] = [st.getUpload(aA.id)!, st.getUpload(aB.id)!];
    const gA = Promise.all([cache.getOrCreate(lA), cache.getOrCreate(lA), cache.getOrCreate(lA), cache.getOrCreate(lA)]);
    await waitFor(() => fs.existsSync(started), 4000);
    expect(await cache.getOrCreate(lB)).toBeNull();
    fs.rmSync(gate, { force: true });
    const resA = await gA;
    eq([resA[0]?.mimeType, new Set(resA.map((r) => r?.filePath)).size, (await cache.getOrCreate(lB))?.mimeType], [IWEBP, 1, IWEBP]);
    const envCalls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    expect(envCalls).toHaveLength(2);
    for (const ks of envCalls) expect(ks).not.toEqual(expect.arrayContaining(["OPENAI_API_KEY", "KULO_AUTH_TOKEN"]));
    const slowC = mkCache("to", { ffmpegPath: mkBin("setTimeout(() => process.exit(0), 5000);"), timeoutMs: 250 });
    const missC = mkCache("ms", { ffmpegPath: path.join(secDir, "nope") });
    eq([
      await slowC.getOrCreate(lA), slowC.isDeterministicBypass(lA.record),
      await missC.getOrCreate(lA), await missC.getOrCreate(lB),
    ], [null, false, null, null]);
    const [pDir, now] = [path.join(secDir, "pr"), 1_700_000_000_000];
    const files = ([
      [".att_x.a.tmp", 64, 600_000], [".att_y.b.tmp", 64, 10_000],
      [`att_missing01-0123456789abcdef.v${TV}.webp`, 2048, 120_000],
      [`${aA.id}-0123456789abcdef.v1.webp`, 2048, 120_000],
      [`${aA.id}-aaaaaaaaaaaaaaaa.v${TV}.webp`, 4000, 300_000],
      [`${aB.id}-bbbbbbbbbbbbbbbb.v${TV}.webp`, 4000, 200_000],
      [`${aC.id}-cccccccccccccccc.v${TV}.webp`, 4000, 10_000],
    ] as const).map(([n, sz, age]) => {
      const p = path.join(pDir, n);
      writeFile(p, Buffer.alloc(sz, 0x57));
      fs.utimesSync(p, (now - age) / 1000, (now - age) / 1000);
      return p;
    });
    await mkCache("pr", { maxCacheBytes: 9000, targetCacheBytes: 6000, now: () => now }).prune();
    eq(files.map((p) => fs.existsSync(p)), [false, true, false, false, false, false, true]);
    const mkRiff = (len: number, riffSz: number, four: string, cLen: number, extra?: string) => {
      const b = Buffer.alloc(len);
      b.write("RIFF", 0);
      b.writeUInt32LE(riffSz, 4);
      b.write(`WEBP${four}`, 8);
      b.writeUInt32LE(cLen, 16);
      if (extra) b.write(extra, 30);
      return b;
    };
    const [oddV, zeroR, noPx] = [
      mkRiff(268, 260, "VP8L", 247), mkRiff(268, 0, "VP8L", 247), mkRiff(38, 30, "VP8X", 10, "EXIF"),
    ];
    eq([
      isValidWebpHeader(oddV.subarray(0, 20), oddV.length), isValidWebp(oddV),
      isValidWebpHeader(zeroR.subarray(0, 20), zeroR.length), isValidWebp(zeroR), isValidWebp(noPx),
    ], [true, true, false, false, false]);
    const rgb = f.own("rgb.png", lavfi(
      "nullsrc=s=1400x1050:d=1", "r.png",
      ["-vf", "geq=r='random(1)*255':g='random(2)*255':b='random(3)*255'", "-frames:v", "1"],
    ));
    const rgba = f.own("rgba.png", lavfi(
      "nullsrc=s=1200x900:d=1", "ra.png",
      ["-vf", "format=rgba,geq=r='random(1)*255':g='random(2)*255':b='random(3)*255':a='if(lt(X,600),128,255)'", "-frames:v", "1"],
    ));
    const sha = f.store.getUpload(rgb.id)!.record.sha256!;
    writeFile(path.join(f.thumbsDir!, `${rgb.id}-${sha.slice(0, 16)}.v1.webp`), zeroR);
    const up = await th(rgb.id, { ...OWN, [INM]: `"thumb-v1-${sha}"` });
    eq([up.status, up.headers.get("etag")], [200, `"thumb-v${TV}-${sha}"`]);
    const rgbB = Buffer.from(await up.arrayBuffer());
    expect(rgbB.length).toBeGreaterThan(64 << 10);
    checkWebp(rgbB);
    eq([
      await f.st(`${U}/${rgb.id}?variant=thumb`, { ...OWN, [INM]: up.headers.get("etag")! }),
      checkWebp(await thBuf(rgba.id)),
    ], [304, { w: 960, h: 720, a: true }]);
    writeFile(path.join(f.thumbsDir!, `${rgb.id}-${sha.slice(0, 16)}.v${TV}.webp`), zeroR);
    const healed = await thBuf(rgb.id);
    expect(healed.length).toBeGreaterThan(64 << 10);
    checkWebp(healed);
  });

  it("publishes execution-node assets safely and blocks traversal/symlink/protected/abort/mut", async () => {
    const ok = <T>(value: T) => ({ ok: true as const, value });
    function exFix(bytes = Buffer.from("remote")) {
      const dir = useTempDir("kulo-ex-");
      const root = path.join(dir, "ws");
      const target = path.join(root, RPT);
      writeFile(target, "hub-local");
      const uploads = new KuloUploadStore(path.join(dir, "up"));
      const kinds = new Map<string, FileInfo["kind"]>([[root, "directory"], [target, "file"]]);
      const links = new Map<string, string>();
      const cErr = new Map<string, FileError>();
      const metaR: string[] = [];
      const reads: Array<{ offset: number; length: number }> = [];
      const closes: Context[] = [];
      const opens: Array<{ target: string; noFollow?: boolean }> = [];
      const st = { failAt: -1, mtimeMs: 10, onRead: undefined as (() => void) | undefined };
      const abs = (v: string) => path.posix.resolve(root, v);
      const canon = (v: string) => {
        let r = abs(v);
        for (const [k, to] of links) if (r === k || r.startsWith(`${k}/`)) r = `${to}${r.slice(k.length)}`;
        return r;
      };
      const info = (v: string): FileInfo => ({
        name: path.posix.basename(v), path: v, kind: kinds.get(v) ?? "file",
        size: bytes.length, mtimeMs: st.mtimeMs,
      });
      const reader = {
        info: async () => ok(info(target)),
        read: async (offset: number, length: number) => {
          reads.push({ offset, length });
          if (reads.length === st.failAt) return { ok: false as const, error: new FileError("unknown", "read fail") };
          st.onRead?.();
          return ok(bytes.subarray(offset, offset + length));
        },
        close: async (c: Context) => { closes.push(c); },
      } as BinaryReader;
      const env = {
        id: "remote:1", cwd: root,
        absolutePath: async (v: string) => ok(abs(v)),
        joinPath: async (ps: string[]) => ok(path.posix.join(...ps)),
        canonicalPath: async (v: string) =>
          (cErr.has(abs(v)) ? { ok: false as const, error: cErr.get(abs(v))! } : ok(canon(v))),
        fileInfo: async (v: string) => (metaR.push(v), ok(info(v))),
        openBinaryReader: async (v: string, o?: { noFollow?: boolean }) =>
          (opens.push({ target: v, noFollow: o?.noFollow }), ok(reader)),
      } as unknown as ExecutionEnv;
      const api = { env, conversationId: 12, callId: "pub-1" } as Pick<ToolExecutionApi, "env" | "conversationId" | "callId">;
      const options: ExecutionAssetOptions = {
        allowedRoot: root, protectedPaths: [], trustedSandbox: true, ownerId: "local", scopeId: "conversation:12",
      };
      const pub = (v = RPT, ctx = BG) => publishExecutionAsset({ path: v }, api, ctx, uploads, options);
      const deny = (v = RPT, ex: Record<string, unknown> = {}) =>
        expect(pub(v)).rejects.toMatchObject({ code: "asset_publication_denied", ...ex });
      return { dir, root, target, uploads, api, options, kinds, links, cErr, metaR, reads, opens, closes, st, pub, deny };
    }
    const f1 = exFix(Buffer.from("actual remote"));
    const a1 = await f1.pub();
    expect(fs.readFileSync(f1.uploads.getUpload(a1.id)!.filePath, "utf8")).toBe("actual remote");
    mo(f1.uploads.getUpload(a1.id)!.record, { referenceScopes: ["conversation:12"], ownerId: "local" });
    eq(f1.opens, [{ target: f1.target, noFollow: true }]);
    eq([(await f1.pub()).id, f1.reads.length, f1.closes.length], [a1.id, 1, 2]);
    const f2 = exFix(Buffer.alloc(700_000, "a"));
    await f2.pub();
    eq(f2.reads, [
      { offset: 0, length: 262_144 }, { offset: 262_144, length: 262_144 }, { offset: 524_288, length: 175_712 },
    ]);
    const fd = exFix();
    for (const p of [
      "../x", ".env", ".config/t", "credentials.json", "auth.json",
      "secrets.txt", "id_ed25519", "private.key", path.join(fd.dir, "out.txt"),
    ]) await fd.deny(p);
    fd.options.trustedSandbox = false;
    await fd.deny(RPT, { status: 403 });
    fd.options.trustedSandbox = true;
    await expect(publishExecutionAsset({ path: RPT }, { ...fd.api, env: undefined }, BG, fd.uploads, fd.options))
      .rejects.toMatchObject({ code: "asset_publication_denied" });
    const lnk = path.join(fd.root, "lnk");
    for (const [mut, p] of [
      [() => fd.kinds.set(fd.target, "directory"), RPT],
      [() => (fd.kinds.set(fd.target, "symlink"), fd.links.set(fd.target, path.join(fd.root, "o.txt"))), RPT],
      [() => (fd.kinds.set(fd.target, "file"), fd.links.set(fd.target, path.join(fd.dir, "priv.txt"))), RPT],
      [() => (fd.links.delete(fd.target), fd.kinds.set(lnk, "symlink"), fd.links.set(lnk, fd.root)), "lnk/report.txt"],
      [() => (fd.options.protectedPaths = [fd.target]), RPT],
    ] as const) {
      mut();
      await fd.deny(p);
    }
    expect(fd.opens).toHaveLength(0);
    const fP = exFix();
    const [idIn, idOut] = [path.join(fP.root, "identity"), path.join(fP.dir, "identity")];
    fP.options.protectedPaths = [idIn];
    fP.cErr.set(idIn, new FileError("permission_denied", "prot", idIn));
    await fP.deny("identity/a.md", { status: 403 });
    eq(fP.metaR, []);
    fP.options.protectedPaths = [idOut];
    fP.cErr.set(idOut, new FileError("permission_denied", "prot", idOut));
    expect((await fP.pub()).name).toBe(RPT);
    fP.cErr.set(idOut, new FileError("unknown", "node lost"));
    await expect(fP.pub()).rejects.toThrow("node lost");
    fP.cErr.delete(idOut);
    fP.cErr.set(fP.target, new FileError("permission_denied", "cand denied"));
    await expect(fP.pub()).rejects.toThrow("cand denied");
    const ac1 = new AbortController();
    ac1.abort();
    await expect(exFix().pub(RPT, withAbortSignal(ac1.signal, BG))).rejects.toMatchObject({ code: "asset_publication_aborted" });
    const fMid = exFix(Buffer.alloc(700_000, "a"));
    const ac2 = new AbortController();
    fMid.st.onRead = () => ac2.abort();
    await rejSt(fMid.pub(RPT, withAbortSignal(ac2.signal, BG)), 499);
    eq([fs.readdirSync(fMid.uploads.dir), fMid.closes[0]!.abortSignal], [[], undefined]);
    const fRd = exFix(Buffer.alloc(700_000, "a"));
    fRd.st.failAt = 2;
    await expect(fRd.pub()).rejects.toThrow("read fail");
    const fMut = exFix();
    fMut.st.onRead = () => { fMut.st.mtimeMs += 1; };
    await expect(fMut.pub()).rejects.toMatchObject({ code: "asset_changed", status: 409 });
    eq([fs.readdirSync(fRd.uploads.dir), fs.readdirSync(fMut.uploads.dir)], [[], []]);
  });

  it("inspects managed assets (image/HTML/text/transcript/OOXML/errors) and cat manifest", () => {
    const dir = useTempDir("kulo-insp-");
    const up = new KuloUploadStore(path.join(dir, "up"));
    const insp = (assetId: string, o: { offset?: number; limit?: number } = {}) =>
      inspectAssetContent({ assetId, ...o }, up);
    const img = save(up, PNG, { name: "r.png", mimeType: IPNG, ownerId: "agent:7" });
    const iRes = insp(img.id);
    mo(iRes.details, { asset: img, inspection: "image", contentProvided: true });
    eq(iRes.output?.[1], { type: "image", mimeType: IPNG, data: PNG64 });
    expect(JSON.stringify(iRes)).not.toMatch(new RegExp(`${dir}|agent:7`));
    errSt(() => insp(img.id, { offset: 1 }), 400);
    errSt(() => insp(img.id, { limit: 4 }), 400);
    const html = `<!DOCTYPE html><body>${"待审核的正文".repeat(9000)}</body>`;
    const hA = save(up, html, { name: "i.html", mimeType: "text/html" });
    let [off, joined, pages] = [0, "", 0];
    while (true) {
      const d = insp(hA.id, { offset: off }).details as { text: string; nextOffset: number | null; truncated: boolean };
      expect(d.text.length).toBeLessThanOrEqual(12_000);
      joined += d.text;
      pages += 1;
      if (d.nextOffset === null) {
        expect(d.truncated).toBe(false);
        break;
      }
      off = d.nextOffset;
    }
    eq([pages > 1, joined === html], [true, true]);
    const js = save(up, "const answer = 42;", { name: "c.js", mimeType: "application/javascript" });
    mo(insp(js.id, { offset: 6, limit: 6 }).details, { text: "answer", nextOffset: 12, truncated: true });
    mo(insp(js.id, { offset: 18 }).details, { text: "", nextOffset: null, truncated: false });
    errSt(() => insp(js.id, { offset: 19 }), 416);
    const pk = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3]);
    for (const [name, mime] of [
      ["a.zip", "application/zip"],
      ["a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["a.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["a.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ] as const) {
      const a = save(up, pk, { name, mimeType: name.endsWith(".zip") ? mime : "application/octet-stream" });
      mo(a, { kind: "file", mimeType: mime });
      const r = insp(a.id);
      mo(r.details, { inspection: "metadata", contentProvided: false });
      expect(JSON.stringify(r)).toContain("未解码");
    }
    const sp = save(up, wav(), { name: "s.wav", mimeType: AWAV });
    const bigTr = "转写内容".repeat(10_000);
    up.saveTranscript(sp.id, { text: bigTr, status: "ready" });
    const tr = insp(sp.id, { offset: 0, limit: 4 });
    mo(tr.details, { inspection: "transcript", contentProvided: false, transcriptProvided: true, text: "转写内容", nextOffset: 4 });
    eq([
      (tr.details as { asset: Record<string, unknown> }).asset.transcript,
      JSON.stringify(tr).includes("音视频内容未解码"),
      JSON.stringify(tr).includes(bigTr),
    ], [undefined, true, false]);
    const rdSpy = vi.spyOn(up, "readUploadBytes");
    for (const bad of [
      { offset: -1 }, { offset: 0.5 }, { offset: NaN }, { offset: Number.MAX_SAFE_INTEGER + 1 },
      { limit: 0 }, { limit: -1 }, { limit: 0.5 }, { limit: 24_001 }, { limit: Infinity },
    ]) errSt(() => insp("att_miss", bad), 400);
    expect(rdSpy).not.toHaveBeenCalled();
    const del = save(up, "x", "d.txt");
    fs.unlinkSync(up.getUpload(del.id)!.filePath);
    const mut = save(up, "expected", "m.txt");
    fs.writeFileSync(up.getUpload(mut.id)!.filePath, Buffer.alloc(mut.size, "x"));
    const badU = save(up, Buffer.from([0xc3, 0x28]), { name: "b.txt", mimeType: "text/plain" });
    for (const [id, code] of [["att_miss", 404], [del.id, 404], [mut.id, 409], [badU.id, 422]] as const) {
      errSt(() => insp(id), code);
    }
    const nt = save(up, "hi", "n.txt");
    rdSpy.mockImplementationOnce(() => { throw Object.assign(new Error(`EACCES: ${dir}/p`), { code: "EACCES" }); });
    let err: unknown;
    try {
      insp(nt.id);
    } catch (e) {
      err = e;
    }
    mo(err, { status: 403 });
    expect(String(err)).not.toContain(dir);
    const boom = new Error("unexpected");
    rdSpy.mockImplementationOnce(() => { throw boom; });
    expect(() => insp(nt.id)).toThrow(boom);
    const catDir = fileURLToPath(new URL("../packages/web/public/mascots/cat/", import.meta.url));
    const man = readJson<{
      displaySize: number; runtimeImageBytes: number; paper: { file: string };
      appearanceCrops: Array<{ id: string; crop: number[]; pixelRatio: number }>;
      sheets: Array<{ file: string; width: number; height: number; sha256: string; cellSize: number }>;
    }>(catDir, "manifest.json");
    const cssSz = (rel: string, sel: string) => {
      const b = fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8")
        .match(new RegExp(`\\.${sel}\\s*\\{([^}]+)\\}`))![1]!;
      const w = Number(b.match(/\bwidth:\s*(\d+)px/)![1]);
      expect(w).toBe(Number(b.match(/\bheight:\s*(\d+)px/)![1]));
      return w;
    };
    const vp8l = (b: Buffer) => {
      for (let o = 12; o + 8 <= b.length;) {
        const [t, sz] = [b.toString("ascii", o, o + 4), b.readUInt32LE(o + 4)];
        if (t === "VP8L") {
          const { w, h } = vp8lAt(b, o + 9);
          return { width: w, height: h };
        }
        expect(t).not.toBe("VP8 ");
        o += 8 + sz + (sz & 1);
      }
      throw new Error("Missing VP8L");
    };
    eq([
      CAT_APPEARANCES.length, new Set(CAT_APPEARANCES.map((a) => a.id)).size,
      new Set(CAT_APPEARANCES.map((a) => `${a.sheet}:${a.row}`)).size, CAT_SHEET_URLS.length,
      man.displaySize,
      cssSz("../packages/web/src/features/topics/agent-terminal.css", "kulo-agent-profile-avatar"),
      cssSz("../packages/web/src/components/cat-picker.css", "kulo-cat-picker-thumbnail"),
      Math.min(...CAT_APPEARANCES.map(({ id }) => getCatAppearanceCrop(id)[2])),
    ], [24, 24, 24, 6, 64, 64, 64, 276]);
    for (const [i, a] of CAT_APPEARANCES.entries()) {
      const crop = getCatAppearanceCrop(a.id);
      eq(man.appearanceCrops[i], { id: a.id, crop, pixelRatio: crop[2] / 64 });
      expect(crop[2]).toBeGreaterThanOrEqual(256);
      if (a.sheet === 5) eq(crop, [0, 0, man.sheets[5]!.cellSize]);
    }
    let total = 0;
    for (const [i, sh] of man.sheets.entries()) {
      expect(CAT_SHEET_URLS[i]).toBe(`/mascots/cat/${sh.file}`);
      const bytes = fs.readFileSync(path.join(catDir, sh.file));
      eq([vp8l(bytes), createHash("sha256").update(bytes).digest("hex")], [{ width: sh.width, height: sh.height }, sh.sha256]);
      total += bytes.length;
    }
    const paper = fs.readFileSync(path.join(catDir, man.paper.file));
    eq([vp8l(paper), total + paper.length, total + paper.length < (6 << 20)], [{ width: 192, height: 192 }, man.runtimeImageBytes, true]);
  });
});
