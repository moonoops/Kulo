import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { FileError, type BinaryReader, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import { inspectAssetContent } from "../packages/hub/src/asset-inspection.js";
import { publishExecutionAsset, type ExecutionAssetOptions } from "../packages/hub/src/content-assets.js";
import { createMediaHttpHandler, parseMediaRange, type MediaHttpOptions } from "../packages/hub/src/media-http.js";
import { inspectMediaPrefix, probeMediaFile } from "../packages/hub/src/media-probe.js";
import {
  isValidWebp, isValidWebpHeader, MediaThumbnailCache, THUMBNAIL_VERSION,
} from "../packages/hub/src/media-thumbnails.js";
import {
  KuloUploadStore, MAX_AUDIO_UPLOAD_BYTES, MAX_MESSAGE_UPLOAD_BYTES, MAX_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES, MEDIA_UPLOAD_LIMITS, UploadError, parseUserEntryContent, uploadByteLimit,
} from "../packages/hub/src/uploads.js";
import { CAT_APPEARANCES, CAT_SHEET_URLS, getCatAppearanceCrop } from "../packages/web/src/components/cat-catalog";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const FFMPEG = path.join(
  path.dirname(createRequire(import.meta.url).resolve("../packages/hub/node_modules/ffmpeg-static/package.json")),
  process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
);
const U = "/api/uploads";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=",
  "base64",
);
const MP4 = Buffer.from("000000186674797069736F6D0000020069736F6D6D703432", "hex");
const OWN = { authorization: "Bearer synthetic-media-owner" };
const PEER = { authorization: "Bearer synthetic-media-peer" };
const WAV_HDR = Buffer.from(
  "RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data",
  "binary",
);

afterEach(() => vi.restoreAllMocks());

const mkStore = () => new KuloUploadStore(useTempDir("kulo-media-"));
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
function lavfi(src: string, outName: string, extra: string[] = []): Buffer {
  const out = path.join(useTempDir("kulo-img-"), outName);
  execFileSync(
    FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", src, ...extra, out],
    { stdio: "pipe" },
  );
  return fs.readFileSync(out);
}
function checkWebp(b: Buffer) {
  expect(isValidWebp(b)).toBe(true);
  expect(b.readUInt32LE(4)).toBe(b.length - 8);
  execFileSync(
    FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "webp_pipe", "-i", "pipe:0", "-f", "null", "-"],
    { input: b, stdio: "pipe" },
  );
  const f = b.toString("ascii", 12, 16);
  if (f === "VP8 ") return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff, a: false };
  if (f === "VP8L") {
    const bits = b.readUInt32LE(21);
    return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1, a: Boolean(bits & (1 << 28)) };
  }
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
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  registerCleanup(() => new Promise<void>((r) => {
    srv.closeAllConnections();
    srv.close(() => r());
  }));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const req = (p: string, init?: RequestInit) => fetch(`${origin}${p}`, init);
  const get = (p: string, headers: Record<string, string> = OWN) => req(p, { headers });
  const post = (p: string, headers: Record<string, string>, body?: BodyInit) =>
    req(p, { method: "POST", headers, body });
  const st = async (p: string, headers: Record<string, string> = OWN, method = "GET") =>
    (await req(p, { method, headers })).status;
  const session = async () => {
    const r = await post("/api/media/session", { ...OWN, origin });
    expect(r.status).toBe(200);
    return { res: r, cookie: r.headers.get("set-cookie")!.split(";")[0]! };
  };
  return { root, uploadsDir, thumbsDir, store, handler, origin, errors, req, get, post, st, session };
}

describe("media signature, upload storage, and HTTP auth/ranges/caching", () => {
  it("sniffs headers, stores streams atomically, protects voice metadata, and enforces limits", async () => {
    for (const [b, m, l, want] of [
      [PNG, "video/mp4", undefined, { kind: "image", mimeType: "image/png", width: 1, height: 1, metadataStatus: "ready" }],
      [wav(2), "application/octet-stream", wav(2).length, { kind: "audio", mimeType: "audio/wav", duration: 2, metadataStatus: "ready" }],
      [MP4, "image/png", undefined, { kind: "video", mimeType: "video/mp4", metadataStatus: "unavailable" }],
      [Buffer.from("<svg onload='alert(1)'></svg>"), "image/png", undefined, { kind: "file", mimeType: "image/svg+xml" }],
      [Buffer.from("<!doctype html><html></html>"), "image/png", undefined, { kind: "file", mimeType: "text/html" }],
      [Buffer.from("plain"), "audio/mpeg", undefined, { kind: "file", mimeType: "application/octet-stream" }],
      [Buffer.from("GIF89a\0\0\0\0", "binary"), undefined, undefined, { kind: "image", metadataStatus: "unavailable" }],
    ] as const) expect(inspectMediaPrefix(b, m, l)).toMatchObject(want);

    const s = mkStore();
    const aud = await s.saveUploadStream({ name: "../../录音.wav", stream: pieces(wav(2)), ownerId: "owner" });
    expect(aud).toMatchObject({ name: "录音.wav", kind: "audio", duration: 2, metadataStatus: "ready" });
    const lAud = s.getUpload(aud.id)!;
    expect(s.readUploadBytes(lAud).equals(wav(2))).toBe(true);
    expect(lAud.record.sha256).toMatch(/^[a-f0-9]{64}$/);
    const badV = s.saveUpload({ name: "inc.mp4", bytes: MP4 });
    const vMeta = await probeMediaFile(s.getUpload(badV.id)!.filePath, inspectMediaPrefix(MP4));
    expect([vMeta.kind, vMeta.metadataStatus, vMeta.duration, vMeta.width])
      .toEqual(["video", "unavailable", undefined, undefined]);

    const voice = await s.saveUploadStream({
      name: "r.wav", stream: pieces(wav(2)), ownerId: "owner",
      presentation: "voice", recordedDuration: 2.7, idempotencyKey: "v:1",
    });
    expect(voice).toMatchObject({ presentation: "voice", recordedDuration: 2.7, duration: 2, metadataStatus: "ready" });
    const fb = s.saveUpload({ name: "r.mp3", bytes: Buffer.from("ID3x"), presentation: "voice", recordedDuration: 3.4 });
    expect([fb.presentation, fb.recordedDuration, fb.metadataStatus, fb.duration])
      .toEqual(["voice", 3.4, "unavailable", undefined]);
    const re = new KuloUploadStore(s.dir);
    expect(re.toChatAttachment(re.getUpload(voice.id)!.record)).toEqual(voice);
    expect(parseUserEntryContent(re.buildMultimodalContent("", [voice]).content).attachments).toEqual([voice]);
    expect(re.saveUpload({ bytes: wav(), presentation: "voice", recordedDuration: 0 }).recordedDuration).toBe(0);
    expect(await re.saveUploadStream({
      stream: pieces(wav(2)), presentation: "voice", recordedDuration: 99, ownerId: "owner", idempotencyKey: "v:1",
    })).toEqual(voice);
    await expect(re.saveUploadStream({
      stream: pieces(wav()), presentation: "voice", recordedDuration: 1, ownerId: "peer", idempotencyKey: "v:1",
    })).rejects.toMatchObject({ status: 409 });
    expect(() => re.saveUpload({ bytes: wav(), ownerId: "peer", idempotencyKey: "v:1" })).toThrowError(/归属不匹配/);

    const plain = s.saveUpload({ name: "语音.wav", mimeType: "audio/wav", bytes: wav() });
    expect(plain.presentation).toBeUndefined();
    expect(s.buildMultimodalContent("", [{ ...plain, presentation: "voice", recordedDuration: 999 }]).attachments)
      .toEqual([plain]);
    expect(s.buildMultimodalContent("", [{ ...voice, recordedDuration: 999 }]).attachments).toEqual([voice]);

    const sErr = mkStore();
    for (const bad of [
      { presentation: "other", recordedDuration: 1 }, { presentation: "voice", recordedDuration: NaN },
      { presentation: "voice", recordedDuration: Infinity }, { presentation: "voice", recordedDuration: -1 },
      { presentation: "voice", recordedDuration: 86400.001 }, { presentation: "voice", recordedDuration: "1" },
      { recordedDuration: 1 },
    ]) {
      const u = bad as { presentation?: "voice"; recordedDuration?: number };
      expect(() => sErr.saveUpload({ bytes: wav(), ...u })).toThrow(UploadError);
    }
    await expect(sErr.saveUploadStream({
      stream: pieces(wav()), presentation: "voice", recordedDuration: -1,
    })).rejects.toMatchObject({ status: 400 });
    for (const b of [PNG, MP4, Buffer.from("no")]) {
      const vOpts = { mimeType: "audio/wav", presentation: "voice" as const, recordedDuration: 1 };
      expect(() => sErr.saveUpload({ bytes: b, ...vOpts })).toThrowError(/必须上传音频/);
      await expect(sErr.saveUploadStream({ stream: pieces(b), ...vOpts })).rejects.toMatchObject({ status: 400 });
    }
    const ac = new AbortController();
    async function* hookS(fn: () => void) {
      yield Buffer.from("p");
      fn();
      yield Buffer.from("q");
    }
    await expect(sErr.saveUploadStream({ stream: hookS(() => ac.abort()), signal: ac.signal }))
      .rejects.toMatchObject({ status: 499 });
    await expect(sErr.saveUploadStream({ stream: hookS(() => { throw new Error("boom"); }) })).rejects.toThrow("boom");
    await expect(sErr.saveUploadStream({ stream: pieces(Buffer.alloc(0)) })).rejects.toMatchObject({ status: 400 });
    const ren = fs.renameSync.bind(fs);
    vi.spyOn(fs, "renameSync").mockImplementation((a, b) => {
      if (String(b).endsWith(".meta.json")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      ren(a, b);
    });
    expect(() => sErr.saveUpload({ bytes: PNG })).toThrow("ENOSPC");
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
      await expect(sErr.saveUploadStream({ stream: over() })).rejects.toMatchObject({ status: 413 });
      expect(uploadByteLimit(kind)).toBe(limit);
    }
    expect(fs.readdirSync(sErr.dir)).toEqual([]);

    const sId = mkStore();
    let rel!: () => void;
    const gate = new Promise<void>((r) => {
      rel = r;
    });
    let used = false;
    async function* origS() {
      yield Buffer.from("ok");
      await gate;
    }
    async function* retS() {
      used = true;
      yield Buffer.from("x");
    }
    const p1 = sId.saveUploadStream({ name: "r.txt", stream: origS(), ownerId: "owner", idempotencyKey: "k1" });
    const p2 = sId.saveUploadStream({ stream: retS(), ownerId: "owner", idempotencyKey: "k1" });
    await expect(sId.saveUploadStream({ stream: retS(), ownerId: "peer", idempotencyKey: "k1" }))
      .rejects.toMatchObject({ status: 409 });
    rel();
    const [a1, a2] = await Promise.all([p1, p2]);
    expect(a1).toEqual(a2);
    expect(await new KuloUploadStore(sId.dir).saveUploadStream({
      stream: retS(), ownerId: "owner", idempotencyKey: "k1",
    })).toEqual(a1);
    expect(used).toBe(false);

    const sOwn = mkStore();
    const own = sOwn.saveUpload({ bytes: PNG, ownerId: "owner" });
    expect([sOwn.canReadUpload(own.id, "owner", () => false), sOwn.canReadUpload(own.id, "peer", () => true)])
      .toEqual([true, false]);
    expect(() => sOwn.bindAttachments([own], "shared", "peer")).toThrow(UploadError);
    sOwn.bindAttachments([own], "shared", "owner");
    sOwn.bindAttachments([own], "shared", "owner");
    expect(sOwn.getUpload(own.id)!.record.referenceScopes).toEqual(["shared"]);
    expect(sOwn.canReadUpload(own.id, "peer", (sc) => sc === "shared")).toBe(true);
    const dr = sOwn.saveUpload({ bytes: Buffer.from("d"), ownerId: "owner" });
    expect(sOwn.cleanupDrafts(Date.now() + 1)).toBe(1);
    expect(sOwn.getUpload(dr.id)).toBeNull();

    const leg = sOwn.saveUpload({ name: "l.png", bytes: Buffer.from("<html>x</html>"), mimeType: "image/png" });
    const { version: _v, metadataStatus: _m, referenceScopes: _r, ...old } = sOwn.getUpload(leg.id)!.record;
    fs.writeFileSync(path.join(sOwn.dir, `${leg.id}.meta.json`), JSON.stringify({ ...old, kind: "image", mimeType: "image/png" }));
    const mig = sOwn.getUpload(leg.id)!;
    expect(mig.record).toMatchObject({ kind: "file", mimeType: "text/html", version: 2 });
    expect([sOwn.canReadUpload(leg.id, "peer", () => false), sOwn.canReadUpload(leg.id, "", () => false), sOwn.isUploadOwner(mig.record, "")])
      .toEqual([true, false, false]);
    sOwn.bindAttachments([leg.id], "historic");
    expect(sOwn.cleanupDrafts(Date.now() + 1)).toBe(0);

    const sBnd = mkStore();
    const va = sBnd.saveUpload({ name: "a.mp4", bytes: MP4 });
    const vb = sBnd.saveUpload({ name: "b.mp4", bytes: MP4 });
    for (const [id, size] of [[va.id, MAX_MESSAGE_UPLOAD_BYTES / 2], [vb.id, MAX_MESSAGE_UPLOAD_BYTES / 2 + 1]] as const) {
      const l = sBnd.getUpload(id)!;
      fs.truncateSync(l.filePath, size);
      fs.writeFileSync(path.join(sBnd.dir, `${id}.meta.json`), JSON.stringify({ ...l.record, size }));
    }
    expect(() => sBnd.resolveAttachments([va, vb])).toThrowError(/300 MiB/);
    expect(() => sBnd.resolveAttachments(Array.from({ length: 17 }, () => va))).toThrowError(/16/);
    expect(sBnd.resolveAttachments([va, va])).toHaveLength(1);

    const note = sBnd.saveUpload({ name: "n.md", bytes: Buffer.from("# text") });
    const vAud = sBnd.saveUpload({ name: "v.wav", bytes: wav(2) });
    const oRd = sBnd.readUploadBytes.bind(sBnd);
    let rds = 0;
    sBnd.readUploadBytes = (l) => {
      rds += 1;
      return oRd(l);
    };
    const mm = sBnd.buildMultimodalContent("读", [note, vAud]);
    expect(rds).toBe(1);
    expect(JSON.stringify(mm.content)).toContain("不代表模型已读取媒体内容");

    const out = path.join(mkStore().dir, "out.txt");
    fs.writeFileSync(out, "out");
    const lNote = sBnd.getUpload(note.id)!;
    fs.rmSync(lNote.filePath);
    fs.symlinkSync(out, lNote.filePath);
    expect(() => sBnd.getUpload(note.id)).toThrowError(/资源文件不可用/);
    fs.rmSync(path.join(sBnd.dir, `${note.id}.meta.json`));
    fs.symlinkSync(out, path.join(sBnd.dir, `${note.id}.meta.json`));
    expect(() => sBnd.getUpload(note.id)).toThrowError(/资源索引不可用/);

    const stale = path.join(sOwn.dir, ".att_stale123.partial");
    const fresh = path.join(sOwn.dir, ".att_recent12.partial");
    fs.writeFileSync(stale, "x");
    fs.writeFileSync(fresh, "x");
    fs.utimesSync(stale, new Date(0), new Date(0));
    expect(sOwn.cleanupIncompleteUploads(Date.now() - 1000)).toBe(1);
    expect([fs.existsSync(stale), fs.existsSync(fresh)]).toEqual([false, true]);
  });

  it("enforces HTTP uploads, HttpOnly cookies, HTTPS origins, sessions, ranges, 304, 413 & cut", async () => {
    let time = 1000;
    let active = true;
    const scopeSnap = vi.fn(async () => (sc: string) => sc === "shared");
    const f = await mediaSrv({
      now: () => time, isPrincipalActive: () => active, resolveScopeChecker: scopeSnap,
      isMobileConnector: (r) => r.headers["x-kulo-connector"] === "conn",
    });

    const postV = async (dur: number, h = OWN) => {
      const r = await f.post(
        `${U}?name=v.wav&presentation=voice&recordedDuration=${dur}`,
        { ...h, "content-type": "audio/wav", "x-upload-id": "v_01" }, wav(),
      );
      expect(r.status).toBe(201);
      return (await r.json()).attachment;
    };
    const v1 = await postV(1.25);
    expect(v1).toMatchObject({ presentation: "voice", recordedDuration: 1.25, duration: 1 });
    expect(await postV(99)).toEqual(v1);
    expect((await postV(2, PEER)).id).not.toBe(v1.id);
    expect(await f.st(`${U}/${v1.id}/meta`, PEER)).toBe(403);
    const ordH = { ...OWN, "content-type": "audio/wav", "x-upload-id": "ord" };
    const ord = (await (await f.post(`${U}?name=a.wav`, ordH, wav())).json()).attachment;
    const ord2 = (await (await f.post(`${U}?name=a.wav&presentation=voice&recordedDuration=1`, ordH, wav())).json()).attachment;
    expect(ord2).toEqual(ord);

    expect((await f.post(U, { ...OWN, "content-type": "application/json" }, JSON.stringify({
      name: "p.png", dataBase64: `data:image/png;base64,${PNG.toString("base64")}`,
    }))).status).toBe(201);
    const jFile = await f.post(
      `${U}?name=d.json`, { ...OWN, "content-type": "application/json", "x-file-name": "d.json" }, '{"a":1}',
    );
    expect((await jFile.json()).attachment).toMatchObject({ kind: "file", mimeType: "application/json" });
    const metaTxt = await (await f.get(`${U}/${v1.id}/meta`)).text();
    for (const sec of ["ownerId", "filePath", "fileName", "sha256", "referenceScopes", f.store.dir]) {
      expect(metaTxt.includes(sec)).toBe(false);
    }

    const sBad = await mediaSrv();
    for (const [p, h, body] of [
      [`${U}?presentation=voice&recordedDuration=NaN`, { ...OWN, "content-type": "audio/wav" }, wav()],
      [`${U}?presentation=other&recordedDuration=1`, { ...OWN, "content-type": "audio/wav" }, wav()],
      [`${U}?presentation=voice&recordedDuration=1`, { ...OWN, "content-type": "audio/wav" }, PNG],
      [`${U}?name=v.wav`, { ...OWN, "x-upload-id": "unsafe/id" }, wav()],
      [`${U}?name=v.wav`, { ...OWN, "x-upload-id": "a".repeat(161) }, wav()],
      [U, { ...OWN, "content-type": "application/json" }, "{"],
      [U, { ...OWN, "content-type": "application/json" }, JSON.stringify({ dataBase64: "bad!" })],
      [U, { ...OWN, "x-file-name": "%bad" }, "x"],
    ] as const) expect((await sBad.post(p, h, body)).status).toBe(400);
    expect(fs.readdirSync(sBad.store.dir)).toEqual([]);

    const { res: sr, cookie } = await f.session();
    expect(sr.headers.get("set-cookie")!.split(";").slice(1).map((x) => x.trim()))
      .toEqual(expect.arrayContaining(["Path=/api/uploads/", "HttpOnly", "SameSite=Strict", "Max-Age=1"]));
    expect(await sr.json()).toMatchObject({ limits: MEDIA_UPLOAD_LIMITS });
    const ck = { cookie };
    for (const [p, m, h, code] of [
      [`${U}/${v1.id}`, "GET", {}, 401], [`${U}/${v1.id}`, "GET", ck, 200],
      [`${U}/${v1.id}/meta`, "GET", ck, 200], [`${U}/${v1.id}`, "HEAD", ck, 200],
      [U, "POST", ck, 401], ["/api/projects", "GET", ck, 401], ["/ws/client", "GET", ck, 401],
      ["/api/media/session", "POST", ck, 401], ["/api/media/session?token=synthetic-media-owner", "POST", {}, 401],
    ] as const) expect(await f.st(p, h, m), `${m} ${p}`).toBe(code);

    const httpsH = { ...OWN, origin: f.origin.replace("http:", "https:"), "x-forwarded-proto": "https" };
    for (const h of [
      { ...OWN, origin: "https://e.invalid" }, { ...OWN, origin: f.origin.replace("http:", "https:") },
      { ...OWN, origin: "null" }, httpsH,
    ]) expect(await f.st("/api/media/session", h, "POST")).toBe(403);
    const httpsOk = await f.post("/api/media/session", { ...httpsH, "x-kulo-connector": "conn" });
    expect(httpsOk.headers.get("set-cookie")).toContain("Secure");

    const txt = f.store.saveUpload({ name: "十字节.txt", bytes: Buffer.from("0123456789"), ownerId: "owner" });
    const tu = `${U}/${txt.id}`;
    const full = await f.get(tu);
    expect([full.headers.get("accept-ranges"), full.headers.get("cache-control"), full.headers.get("x-content-type-options")])
      .toEqual(["bytes", "private, no-store", "nosniff"]);
    expect(full.headers.get("content-disposition")).toMatch(/^attachment;.*filename\*=UTF-8''/);
    const etag = full.headers.get("etag")!;
    for (const [rng, body, cr] of [
      ["bytes=2-5", "2345", "bytes 2-5/10"], ["bytes=6-", "6789", "bytes 6-9/10"],
      ["bytes=-3", "789", "bytes 7-9/10"], ["bytes=8-999", "89", "bytes 8-9/10"],
    ]) {
      const r = await f.get(tu, { ...OWN, range: rng! });
      expect([r.status, r.headers.get("content-range"), await r.text()]).toEqual([206, cr, body]);
    }
    for (const badR of ["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=0-1,3-4", "bytes=NaN-1"]) {
      const r = await f.get(tu, { ...OWN, range: badR });
      expect([r.status, r.headers.get("content-range")]).toEqual([416, "bytes */10"]);
    }
    const hd = await f.req(tu, { method: "HEAD", headers: { ...OWN, range: "bytes=2-5" } });
    expect([hd.status, hd.headers.get("content-length"), await hd.text()]).toEqual([200, "10", ""]);
    const nm = await f.get(tu, { ...OWN, "if-none-match": `"o", W/${etag}` });
    expect([nm.status, nm.headers.get("content-length"), nm.headers.get("content-type")]).toEqual([304, null, null]);
    expect(await f.st(tu, { ...OWN, range: "bytes=2-5", "if-range": '"old"' })).toBe(200);

    const img = f.store.saveUpload({ name: "p.png", bytes: PNG, ownerId: "owner" });
    f.store.bindAttachments([img], "private", "owner");
    f.store.bindAttachments([img], "shared", "owner");
    const iRes = await f.get(`${U}/${img.id}`);
    expect([iRes.headers.get("cache-control"), iRes.headers.get("vary")]).toEqual(["private, no-cache", null]);
    expect(scopeSnap).toHaveBeenCalledTimes(0);
    const iTag = iRes.headers.get("etag")!;
    const dl = await f.get(`${U}/${img.id}?download=1`);
    expect([dl.headers.get("cache-control"), dl.headers.get("vary")]).toEqual(["private, no-store", "Authorization, Cookie"]);
    expect(dl.headers.get("content-disposition")).toMatch(/^attachment;/);
    const p304 = await f.get(`${U}/${img.id}`, { ...PEER, "if-none-match": iTag });
    expect([p304.status, p304.headers.get("content-length"), p304.headers.get("content-type")]).toEqual([304, null, null]);
    expect(scopeSnap).toHaveBeenCalledTimes(1);
    const priv = f.store.saveUpload({ name: "s.png", bytes: PNG, ownerId: "owner" });
    f.store.bindAttachments([priv], "private", "owner");
    const pTag = (await f.get(`${U}/${priv.id}`)).headers.get("etag")!;
    expect(await f.st(`${U}/${priv.id}`, { ...PEER, "if-none-match": pTag })).toBe(403);
    expect(await f.st(`${U}/${img.id}`, { ...PEER, range: "bytes=0-3" })).toBe(206);

    const html = f.store.saveUpload({ name: "sp.png", mimeType: "image/png", bytes: Buffer.from("<html><script>x</script></html>") });
    const svg = f.store.saveUpload({ name: "v.svg", bytes: Buffer.from("<svg></svg>") });
    expect(f.store.saveUpload({ name: "bad\uD800.png", bytes: PNG }).name).toBe("bad\uFFFD.png");
    for (const a of [html, svg]) {
      const r = await f.get(`${U}/${a.id}`);
      expect(r.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(r.headers.get("content-security-policy")).toContain("sandbox");
    }

    time = 2000;
    expect(await f.st(`${U}/${v1.id}`, ck)).toBe(401);
    const s2 = await f.session();
    f.handler.revoke("owner");
    expect(await f.st(`${U}/${v1.id}`, { cookie: s2.cookie })).toBe(401);
    const s3 = await f.session();
    active = false;
    expect(await f.st(`${U}/${v1.id}`, { cookie: s3.cookie })).toBe(401);
    active = true;
    const s4 = await f.session();
    f.handler.close();
    expect(await f.st(`${U}/${v1.id}`, { cookie: s4.cookie })).toBe(401);

    expect(parseMediaRange("bytes=-999", 10)).toEqual({ start: 0, end: 9 });
    for (const v of [
      "bytes=9007199254740992-", "bytes=0-9007199254740992", "items=0-1", "bytes=-", `bytes=${"1".repeat(130)}-`,
    ]) expect(parseMediaRange(v, 10)).toBeNull();
    expect(parseMediaRange("bytes=0-1", 0)).toBeNull();

    const s413 = await mediaSrv();
    const res413 = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const rq = http.request(
        `${s413.origin}${U}?name=l.txt`, { method: "POST", headers: { ...OWN, "content-type": "text/plain" } },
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
    expect([res413.status, JSON.parse(res413.body).error.includes("25 MiB")]).toEqual([413, true]);
    const ab = http.request(`${s413.origin}${U}?name=cut.txt`, { method: "POST", headers: OWN });
    ab.on("error", () => {});
    ab.write(Buffer.from("unfinished"));
    await waitFor(() => fs.readdirSync(s413.store.dir).some((n) => n.endsWith(".partial")), 2000);
    ab.destroy();
    await waitFor(() => fs.readdirSync(s413.store.dir).length === 0, 2000);
    expect(f.errors).toEqual([]);
  });
});

describe("media thumbnails, execution publication, inspection, and cat artwork", () => {
  it("handles WebP thumbnails, bypasses, env isolation, single-flight, pruning, and RIFF heal", async () => {
    const f = await mediaSrv({ thumbs: true });
    const save = (name: string, bytes: Buffer) => f.store.saveUpload({ name, bytes, ownerId: "owner" });
    const th = (id: string, h: Record<string, string> = OWN) => f.get(`${U}/${id}?variant=thumb`, h);
    const thBuf = async (id: string) => Buffer.from(await (await th(id)).arrayBuffer());

    const alphaPng = lavfi(
      "testsrc2=s=1400x1050:d=1", "a.png",
      ["-vf", "format=rgba,geq=r=r(X\\,Y):g=g(X\\,Y):b=b(X\\,Y):a=128", "-frames:v", "1"],
    );
    const alpha = save("d.png", alphaPng);
    const r1 = await th(alpha.id);
    expect([r1.status, r1.headers.get("content-type"), r1.headers.get("cache-control"), r1.headers.get("vary")])
      .toEqual([200, "image/webp", "private, no-cache", null]);
    const tag = r1.headers.get("etag")!;
    expect(tag).toMatch(new RegExp(`^"thumb-v${THUMBNAIL_VERSION}-[a-f0-9]{64}"$`));
    const tBytes = Buffer.from(await r1.arrayBuffer());
    expect(tBytes.length).toBeLessThan(alphaPng.length * 0.5);
    expect(checkWebp(tBytes)).toEqual({ w: 960, h: 720, a: true });
    expect(fs.readdirSync(f.uploadsDir).some((n) => n.endsWith(".webp"))).toBe(false);

    for (const fn of fs.readdirSync(f.thumbsDir!)) fs.rmSync(path.join(f.thumbsDir!, fn));
    const r304 = await th(alpha.id, { ...OWN, "if-none-match": tag });
    expect([r304.status, r304.headers.get("content-length"), r304.headers.get("content-type")]).toEqual([304, null, null]);
    expect(fs.readdirSync(f.thumbsDir!)).toEqual([]);

    const hd = await f.req(`${U}/${alpha.id}?variant=thumb`, { method: "HEAD", headers: OWN });
    expect([hd.status, Number(hd.headers.get("content-length"))]).toEqual([200, tBytes.length]);
    const rng = await th(alpha.id, { ...OWN, range: "bytes=0-15" });
    expect([rng.status, rng.headers.get("content-range")]).toEqual([206, `bytes 0-15/${tBytes.length}`]);
    expect(Buffer.from(await rng.arrayBuffer()).equals(tBytes.subarray(0, 16))).toBe(true);
    const dl = await f.get(`${U}/${alpha.id}?variant=thumb&download=1`);
    expect([dl.headers.get("content-type"), dl.headers.get("cache-control")]).toEqual(["image/png", "private, no-store"]);

    const odd = save("photo %02d.txt", lavfi("testsrc2=s=1200x675:d=1", "o.png", ["-frames:v", "1"]));
    const oInfo = checkWebp(await thBuf(odd.id));
    expect([oInfo.w, oInfo.h <= 540]).toEqual([960, true]);

    const jpg = lavfi("testsrc2=s=1200x600:d=1", "j.jpg", ["-frames:v", "1", "-q:v", "2"]);
    const exif = Buffer.from(
      "ffe100224578696600004d4d002a00000008000101120003000000010006000000000000", "hex",
    );
    const exA = save("p.jpg", Buffer.concat([jpg.subarray(0, 2), exif, jpg.subarray(2)]));
    expect(checkWebp(await thBuf(exA.id))).toMatchObject({ w: 480, h: 960 });

    const bigPng = lavfi("testsrc2=s=1100x800:d=1", "b.png", ["-frames:v", "1"]);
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
      ["s.png", lavfi("color=c=blue:s=320x240:d=1", "s.png", ["-frames:v", "1"]), "image/png", false],
      ["a.gif", lavfi("testsrc=s=1000x600:d=0.4:r=5", "a.gif"), "image/gif", false],
      ["a.webp", animW, "image/webp", true], ["e.webp", exifW, "image/webp", true],
      ["ap.png", apng, "image/png", false], ["bm.png", bomb, "image/png", false],
      ["bd.png", Buffer.concat([bigPng.subarray(0, 33), Buffer.alloc(160 << 10, 0xff)]), "image/png", false],
    ] as const) {
      const r = await th(save(name, bytes).id);
      expect(r.headers.get("content-type")).toBe(mime);
      if (exact) expect(Buffer.from(await r.arrayBuffer()).equals(bytes)).toBe(true);
    }
    const dis = await mediaSrv({ thumbnailsDir: "" });
    const dA = dis.store.saveUpload({ name: "b.png", bytes: bigPng, ownerId: "owner" });
    expect((await dis.get(`${U}/${dA.id}?variant=thumb`)).headers.get("content-type")).toBe("image/png");
    expect(fs.existsSync(path.join(dis.root, "cache"))).toBe(false);

    const secDir = useTempDir("kulo-tsec-");
    const upDir = path.join(secDir, "uploads");
    const st = new KuloUploadStore(upDir);
    const aA = st.saveUpload({ name: "a.png", bytes: bigPng, ownerId: "owner" });
    const aB = st.saveUpload({ name: "b.png", bytes: Buffer.concat([bigPng, Buffer.from("b")]), ownerId: "owner" });
    const aC = st.saveUpload({ name: "c.png", bytes: Buffer.concat([bigPng, Buffer.from("c")]), ownerId: "owner" });
    const log = path.join(secDir, "c.jsonl");
    const started = path.join(secDir, "st");
    const gate = path.join(secDir, "gt");
    const mkBin = (code: string) => {
      const fp = path.join(useTempDir("kulo-bin-"), "ff.mjs");
      fs.writeFileSync(fp, `#!${process.execPath}\n${code}\n`, { mode: 0o700 });
      return fp;
    };
    const wrap = mkBin(
      `import fs from "node:fs";\nimport { spawnSync } from "node:child_process";\n` +
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(Object.keys(process.env)) + "\\n");\n` +
      `const cs = [];\nfor await (const c of process.stdin) cs.push(c);\n` +
      `if (fs.existsSync(${JSON.stringify(gate)})) {\n  fs.writeFileSync(${JSON.stringify(started)}, "1");\n` +
      `  while (fs.existsSync(${JSON.stringify(gate)})) await new Promise((r) => setTimeout(r, 15));\n}\n` +
      `const r = spawnSync(${JSON.stringify(FFMPEG)}, process.argv.slice(2), { input: Buffer.concat(cs), maxBuffer: 8 << 20 });\n` +
      `if (r.stdout?.length) process.stdout.write(r.stdout);\nprocess.exit(r.status ?? 1);`,
    );
    stubEnv({ OPENAI_API_KEY: "sk-no", KULO_AUTH_TOKEN: "tok-no" });
    fs.writeFileSync(gate, "1");
    const cache = new MediaThumbnailCache({
      dir: path.join(secDir, "t"), uploadsDir: upDir, ffmpegPath: wrap, maxConcurrency: 1, maxQueued: 0,
    });
    registerCleanup(() => cache.close());
    const lA = st.getUpload(aA.id)!;
    const lB = st.getUpload(aB.id)!;
    const gA = Promise.all([cache.getOrCreate(lA), cache.getOrCreate(lA), cache.getOrCreate(lA), cache.getOrCreate(lA)]);
    await waitFor(() => fs.existsSync(started), 4000);
    expect(await cache.getOrCreate(lB)).toBeNull();
    fs.rmSync(gate, { force: true });
    const resA = await gA;
    expect([resA[0]?.mimeType, new Set(resA.map((r) => r?.filePath)).size]).toEqual(["image/webp", 1]);
    expect((await cache.getOrCreate(lB))?.mimeType).toBe("image/webp");
    const envCalls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    expect(envCalls).toHaveLength(2);
    for (const ks of envCalls) expect(ks).not.toEqual(expect.arrayContaining(["OPENAI_API_KEY", "KULO_AUTH_TOKEN"]));

    const slowC = new MediaThumbnailCache({
      dir: path.join(secDir, "to"), uploadsDir: upDir,
      ffmpegPath: mkBin("setTimeout(() => process.exit(0), 5000);"), timeoutMs: 250,
    });
    const missC = new MediaThumbnailCache({
      dir: path.join(secDir, "ms"), uploadsDir: upDir, ffmpegPath: path.join(secDir, "nope"),
    });
    registerCleanup(() => slowC.close());
    registerCleanup(() => missC.close());
    expect([await slowC.getOrCreate(lA), slowC.isDeterministicBypass(lA.record), await missC.getOrCreate(lA), await missC.getOrCreate(lB)])
      .toEqual([null, false, null, null]);

    const pDir = path.join(secDir, "pr");
    fs.mkdirSync(pDir, { recursive: true, mode: 0o700 });
    const now = 1_700_000_000_000;
    const wt = (n: string, sz: number, age: number) => {
      const p = path.join(pDir, n);
      fs.writeFileSync(p, Buffer.alloc(sz, 0x57));
      fs.utimesSync(p, (now - age) / 1000, (now - age) / 1000);
      return p;
    };
    const files = [
      wt(".att_x.a.tmp", 64, 600_000), wt(".att_y.b.tmp", 64, 10_000),
      wt(`att_missing01-0123456789abcdef.v${THUMBNAIL_VERSION}.webp`, 2048, 120_000),
      wt(`${aA.id}-0123456789abcdef.v1.webp`, 2048, 120_000),
      wt(`${aA.id}-aaaaaaaaaaaaaaaa.v${THUMBNAIL_VERSION}.webp`, 4000, 300_000),
      wt(`${aB.id}-bbbbbbbbbbbbbbbb.v${THUMBNAIL_VERSION}.webp`, 4000, 200_000),
      wt(`${aC.id}-cccccccccccccccc.v${THUMBNAIL_VERSION}.webp`, 4000, 10_000),
    ];
    const pC = new MediaThumbnailCache({
      dir: pDir, uploadsDir: upDir, maxCacheBytes: 9000, targetCacheBytes: 6000, now: () => now,
    });
    registerCleanup(() => pC.close());
    await pC.prune();
    expect(files.map((p) => fs.existsSync(p))).toEqual([false, true, false, false, false, false, true]);

    const mkRiff = (len: number, riffSz: number, four: string, cLen: number, extra?: string) => {
      const b = Buffer.alloc(len);
      b.write("RIFF", 0);
      b.writeUInt32LE(riffSz, 4);
      b.write(`WEBP${four}`, 8);
      b.writeUInt32LE(cLen, 16);
      if (extra) b.write(extra, 30);
      return b;
    };
    const oddV = mkRiff(268, 260, "VP8L", 247);
    const zeroR = mkRiff(268, 0, "VP8L", 247);
    const noPx = mkRiff(38, 30, "VP8X", 10, "EXIF");
    expect([
      isValidWebpHeader(oddV.subarray(0, 20), oddV.length), isValidWebp(oddV),
      isValidWebpHeader(zeroR.subarray(0, 20), zeroR.length), isValidWebp(zeroR), isValidWebp(noPx),
    ]).toEqual([true, true, false, false, false]);

    const rgb = save("rgb.png", lavfi(
      "nullsrc=s=1400x1050:d=1", "r.png",
      ["-vf", "geq=r='random(1)*255':g='random(2)*255':b='random(3)*255'", "-frames:v", "1"],
    ));
    const rgba = save("rgba.png", lavfi(
      "nullsrc=s=1200x900:d=1", "ra.png",
      ["-vf", "format=rgba,geq=r='random(1)*255':g='random(2)*255':b='random(3)*255':a='if(lt(X,600),128,255)'", "-frames:v", "1"],
    ));
    const sha = f.store.getUpload(rgb.id)!.record.sha256!;
    fs.mkdirSync(f.thumbsDir!, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(f.thumbsDir!, `${rgb.id}-${sha.slice(0, 16)}.v1.webp`), zeroR);
    const up = await th(rgb.id, { ...OWN, "if-none-match": `"thumb-v1-${sha}"` });
    expect([up.status, up.headers.get("etag")]).toEqual([200, `"thumb-v${THUMBNAIL_VERSION}-${sha}"`]);
    const rgbB = Buffer.from(await up.arrayBuffer());
    expect(rgbB.length).toBeGreaterThan(64 << 10);
    checkWebp(rgbB);
    expect(await f.st(`${U}/${rgb.id}?variant=thumb`, { ...OWN, "if-none-match": up.headers.get("etag")! })).toBe(304);
    expect(checkWebp(await thBuf(rgba.id))).toEqual({ w: 960, h: 720, a: true });
    fs.writeFileSync(path.join(f.thumbsDir!, `${rgb.id}-${sha.slice(0, 16)}.v${THUMBNAIL_VERSION}.webp`), zeroR);
    const healed = await thBuf(rgb.id);
    expect(healed.length).toBeGreaterThan(64 << 10);
    checkWebp(healed);
  });

  it("publishes execution-node assets safely and blocks traversal/symlink/protected/abort/mut", async () => {
    function exFix(bytes = Buffer.from("remote")) {
      const dir = useTempDir("kulo-ex-");
      const root = path.join(dir, "ws");
      fs.mkdirSync(root);
      const target = path.join(root, "report.txt");
      fs.writeFileSync(target, "hub-local");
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
        name: path.posix.basename(v), path: v, kind: kinds.get(v) ?? "file", size: bytes.length, mtimeMs: st.mtimeMs,
      });
      const reader = {
        info: async () => ({ ok: true as const, value: info(target) }),
        read: async (offset: number, length: number) => {
          reads.push({ offset, length });
          if (reads.length === st.failAt) return { ok: false as const, error: new FileError("unknown", "read fail") };
          st.onRead?.();
          return { ok: true as const, value: bytes.subarray(offset, offset + length) };
        },
        close: async (c: Context) => {
          closes.push(c);
        },
      } as BinaryReader;
      const env = {
        id: "remote:1", cwd: root,
        absolutePath: async (v: string) => ({ ok: true as const, value: abs(v) }),
        joinPath: async (ps: string[]) => ({ ok: true as const, value: path.posix.join(...ps) }),
        canonicalPath: async (v: string) =>
          cErr.has(abs(v)) ? { ok: false as const, error: cErr.get(abs(v))! } : { ok: true as const, value: canon(v) },
        fileInfo: async (v: string) => {
          metaR.push(v);
          return { ok: true as const, value: info(v) };
        },
        openBinaryReader: async (v: string, o?: { noFollow?: boolean }) => {
          opens.push({ target: v, noFollow: o?.noFollow });
          return { ok: true as const, value: reader };
        },
      } as unknown as ExecutionEnv;
      const api = { env, conversationId: 12, callId: "pub-1" } as Pick<ToolExecutionApi, "env" | "conversationId" | "callId">;
      const options: ExecutionAssetOptions = {
        allowedRoot: root, protectedPaths: [], trustedSandbox: true, ownerId: "local", scopeId: "conversation:12",
      };
      const pub = (v = "report.txt", ctx = BACKGROUND_CONTEXT) => publishExecutionAsset({ path: v }, api, ctx, uploads, options);
      return { dir, root, target, uploads, api, options, kinds, links, cErr, metaR, reads, opens, closes, st, pub };
    }

    const f1 = exFix(Buffer.from("actual remote"));
    const a1 = await f1.pub();
    expect(fs.readFileSync(f1.uploads.getUpload(a1.id)!.filePath, "utf8")).toBe("actual remote");
    expect(f1.uploads.getUpload(a1.id)!.record).toMatchObject({ referenceScopes: ["conversation:12"], ownerId: "local" });
    expect(f1.opens).toEqual([{ target: f1.target, noFollow: true }]);
    expect([(await f1.pub()).id, f1.reads.length, f1.closes.length]).toEqual([a1.id, 1, 2]);

    const f2 = exFix(Buffer.alloc(700_000, "a"));
    await f2.pub();
    expect(f2.reads).toEqual([
      { offset: 0, length: 262_144 }, { offset: 262_144, length: 262_144 }, { offset: 524_288, length: 175_712 },
    ]);

    const fd = exFix();
    const denied = { code: "asset_publication_denied" };
    for (const p of [
      "../x", ".env", ".config/t", "credentials.json", "auth.json",
      "secrets.txt", "id_ed25519", "private.key", path.join(fd.dir, "out.txt"),
    ]) await expect(fd.pub(p)).rejects.toMatchObject(denied);
    fd.options.trustedSandbox = false;
    await expect(fd.pub()).rejects.toMatchObject({ ...denied, status: 403 });
    fd.options.trustedSandbox = true;
    await expect(publishExecutionAsset(
      { path: "report.txt" }, { ...fd.api, env: undefined }, BACKGROUND_CONTEXT, fd.uploads, fd.options,
    )).rejects.toMatchObject(denied);
    fd.kinds.set(fd.target, "directory");
    await expect(fd.pub()).rejects.toMatchObject(denied);
    fd.kinds.set(fd.target, "symlink");
    fd.links.set(fd.target, path.join(fd.root, "o.txt"));
    await expect(fd.pub()).rejects.toMatchObject(denied);
    fd.kinds.set(fd.target, "file");
    fd.links.set(fd.target, path.join(fd.dir, "priv.txt"));
    await expect(fd.pub()).rejects.toMatchObject(denied);
    fd.links.delete(fd.target);
    fd.kinds.set(path.join(fd.root, "lnk"), "symlink");
    fd.links.set(path.join(fd.root, "lnk"), fd.root);
    await expect(fd.pub("lnk/report.txt")).rejects.toMatchObject(denied);
    fd.options.protectedPaths = [fd.target];
    await expect(fd.pub()).rejects.toMatchObject(denied);
    expect(fd.opens).toHaveLength(0);

    const fP = exFix();
    const idIn = path.join(fP.root, "identity");
    fP.options.protectedPaths = [idIn];
    fP.cErr.set(idIn, new FileError("permission_denied", "prot", idIn));
    await expect(fP.pub("identity/a.md")).rejects.toMatchObject({ ...denied, status: 403 });
    expect(fP.metaR).toEqual([]);
    const idOut = path.join(fP.dir, "identity");
    fP.options.protectedPaths = [idOut];
    fP.cErr.set(idOut, new FileError("permission_denied", "prot", idOut));
    expect((await fP.pub()).name).toBe("report.txt");
    fP.cErr.set(idOut, new FileError("unknown", "node lost"));
    await expect(fP.pub()).rejects.toThrow("node lost");
    fP.cErr.delete(idOut);
    fP.cErr.set(fP.target, new FileError("permission_denied", "cand denied"));
    await expect(fP.pub()).rejects.toThrow("cand denied");

    const ac1 = new AbortController();
    ac1.abort();
    await expect(exFix().pub("report.txt", withAbortSignal(ac1.signal, BACKGROUND_CONTEXT)))
      .rejects.toMatchObject({ code: "asset_publication_aborted" });
    const fMid = exFix(Buffer.alloc(700_000, "a"));
    const ac2 = new AbortController();
    fMid.st.onRead = () => ac2.abort();
    await expect(fMid.pub("report.txt", withAbortSignal(ac2.signal, BACKGROUND_CONTEXT)))
      .rejects.toMatchObject({ status: 499 });
    expect([fs.readdirSync(fMid.uploads.dir), fMid.closes[0]!.abortSignal]).toEqual([[], undefined]);
    const fRd = exFix(Buffer.alloc(700_000, "a"));
    fRd.st.failAt = 2;
    await expect(fRd.pub()).rejects.toThrow("read fail");
    const fMut = exFix();
    fMut.st.onRead = () => {
      fMut.st.mtimeMs += 1;
    };
    await expect(fMut.pub()).rejects.toMatchObject({ code: "asset_changed", status: 409 });
    expect([fs.readdirSync(fRd.uploads.dir), fs.readdirSync(fMut.uploads.dir)]).toEqual([[], []]);
  });

  it("inspects managed assets (image/HTML/text/transcript/OOXML/errors) and cat manifest", () => {
    const dir = useTempDir("kulo-insp-");
    const up = new KuloUploadStore(path.join(dir, "up"));
    const insp = (assetId: string, o: { offset?: number; limit?: number } = {}) =>
      inspectAssetContent({ assetId, ...o }, up);
    const img = up.saveUpload({ name: "r.png", mimeType: "image/png", bytes: PNG, ownerId: "agent:7" });
    const iRes = insp(img.id);
    expect(iRes.details).toMatchObject({ asset: img, inspection: "image", contentProvided: true });
    expect(iRes.output?.[1]).toEqual({ type: "image", mimeType: "image/png", data: PNG.toString("base64") });
    expect(JSON.stringify(iRes)).not.toMatch(new RegExp(`${dir}|agent:7`));
    expect(() => insp(img.id, { offset: 1 })).toThrowError(expect.objectContaining({ status: 400 }));
    expect(() => insp(img.id, { limit: 4 })).toThrowError(expect.objectContaining({ status: 400 }));

    const html = `<!DOCTYPE html><body>${"待审核的正文".repeat(9000)}</body>`;
    const hA = up.saveUpload({ name: "i.html", mimeType: "text/html", bytes: Buffer.from(html) });
    let off = 0;
    let joined = "";
    let pages = 0;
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
    expect([pages > 1, joined === html]).toEqual([true, true]);

    const js = up.saveUpload({ name: "c.js", mimeType: "application/javascript", bytes: Buffer.from("const answer = 42;") });
    expect(insp(js.id, { offset: 6, limit: 6 }).details).toMatchObject({ text: "answer", nextOffset: 12, truncated: true });
    expect(insp(js.id, { offset: 18 }).details).toMatchObject({ text: "", nextOffset: null, truncated: false });
    expect(() => insp(js.id, { offset: 19 })).toThrowError(expect.objectContaining({ status: 416 }));

    const pk = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3]);
    for (const [name, mime] of [
      ["a.zip", "application/zip"],
      ["a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["a.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["a.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ] as const) {
      const a = up.saveUpload({ name, mimeType: name.endsWith(".zip") ? mime : "application/octet-stream", bytes: pk });
      expect(a).toMatchObject({ kind: "file", mimeType: mime });
      const r = insp(a.id);
      expect(r.details).toMatchObject({ inspection: "metadata", contentProvided: false });
      expect(JSON.stringify(r)).toContain("未解码");
    }

    const sp = up.saveUpload({ name: "s.wav", mimeType: "audio/wav", bytes: wav() });
    const bigTr = "转写内容".repeat(10_000);
    up.saveTranscript(sp.id, { text: bigTr, status: "ready" });
    const tr = insp(sp.id, { offset: 0, limit: 4 });
    expect(tr.details).toMatchObject({
      inspection: "transcript", contentProvided: false, transcriptProvided: true, text: "转写内容", nextOffset: 4,
    });
    expect((tr.details as { asset: Record<string, unknown> }).asset.transcript).toBeUndefined();
    expect([JSON.stringify(tr).includes("音视频内容未解码"), JSON.stringify(tr).includes(bigTr)]).toEqual([true, false]);

    const rdSpy = vi.spyOn(up, "readUploadBytes");
    for (const bad of [
      { offset: -1 }, { offset: 0.5 }, { offset: NaN }, { offset: Number.MAX_SAFE_INTEGER + 1 },
      { limit: 0 }, { limit: -1 }, { limit: 0.5 }, { limit: 24_001 }, { limit: Infinity },
    ]) expect(() => insp("att_miss", bad)).toThrowError(expect.objectContaining({ status: 400 }));
    expect(rdSpy).not.toHaveBeenCalled();
    expect(() => insp("att_miss")).toThrowError(expect.objectContaining({ status: 404 }));
    const del = up.saveUpload({ name: "d.txt", bytes: Buffer.from("x") });
    fs.unlinkSync(up.getUpload(del.id)!.filePath);
    expect(() => insp(del.id)).toThrowError(expect.objectContaining({ status: 404 }));
    const mut = up.saveUpload({ name: "m.txt", bytes: Buffer.from("expected") });
    fs.writeFileSync(up.getUpload(mut.id)!.filePath, Buffer.alloc(mut.size, "x"));
    expect(() => insp(mut.id)).toThrowError(expect.objectContaining({ status: 409 }));
    const badU = up.saveUpload({ name: "b.txt", mimeType: "text/plain", bytes: Buffer.from([0xc3, 0x28]) });
    expect(() => insp(badU.id)).toThrowError(expect.objectContaining({ status: 422 }));
    const nt = up.saveUpload({ name: "n.txt", bytes: Buffer.from("hi") });
    rdSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error(`EACCES: ${dir}/p`), { code: "EACCES" });
    });
    let err: unknown;
    try {
      insp(nt.id);
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ status: 403 });
    expect(String(err)).not.toContain(dir);
    const boom = new Error("unexpected");
    rdSpy.mockImplementationOnce(() => {
      throw boom;
    });
    expect(() => insp(nt.id)).toThrow(boom);

    const catDir = fileURLToPath(new URL("../packages/web/public/mascots/cat/", import.meta.url));
    const man = JSON.parse(fs.readFileSync(path.join(catDir, "manifest.json"), "utf8"));
    const cssSz = (rel: string, sel: string) => {
      const txt = fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
      const b = txt.match(new RegExp(`\\.${sel}\\s*\\{([^}]+)\\}`))![1]!;
      const w = Number(b.match(/\bwidth:\s*(\d+)px/)![1]);
      expect(w).toBe(Number(b.match(/\bheight:\s*(\d+)px/)![1]));
      return w;
    };
    const vp8l = (b: Buffer) => {
      for (let o = 12; o + 8 <= b.length;) {
        const t = b.toString("ascii", o, o + 4);
        const sz = b.readUInt32LE(o + 4);
        if (t === "VP8L") {
          const bits = b.readUInt32LE(o + 9);
          return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
        }
        expect(t).not.toBe("VP8 ");
        o += 8 + sz + (sz & 1);
      }
      throw new Error("Missing VP8L");
    };
    expect([
      CAT_APPEARANCES.length, new Set(CAT_APPEARANCES.map((a) => a.id)).size,
      new Set(CAT_APPEARANCES.map((a) => `${a.sheet}:${a.row}`)).size, CAT_SHEET_URLS.length,
    ]).toEqual([24, 24, 24, 6]);
    expect([
      man.displaySize,
      cssSz("../packages/web/src/features/topics/agent-terminal.css", "kulo-agent-profile-avatar"),
      cssSz("../packages/web/src/components/cat-picker.css", "kulo-cat-picker-thumbnail"),
    ]).toEqual([64, 64, 64]);
    for (const [i, a] of CAT_APPEARANCES.entries()) {
      const crop = getCatAppearanceCrop(a.id);
      expect(man.appearanceCrops[i]).toEqual({ id: a.id, crop, pixelRatio: crop[2] / 64 });
      expect(crop[2]).toBeGreaterThanOrEqual(256);
      if (a.sheet === 5) expect(crop).toEqual([0, 0, man.sheets[5].cellSize]);
    }
    expect(Math.min(...CAT_APPEARANCES.map(({ id }) => getCatAppearanceCrop(id)[2]))).toBe(276);
    let total = 0;
    for (const [i, sh] of man.sheets.entries()) {
      expect(CAT_SHEET_URLS[i]).toBe(`/mascots/cat/${sh.file}`);
      const bytes = fs.readFileSync(path.join(catDir, sh.file));
      expect(vp8l(bytes)).toEqual({ width: sh.width, height: sh.height });
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(sh.sha256);
      total += bytes.length;
    }
    const paper = fs.readFileSync(path.join(catDir, man.paper.file));
    expect(vp8l(paper)).toEqual({ width: 192, height: 192 });
    expect([total + paper.length, total + paper.length < (6 << 20)]).toEqual([man.runtimeImageBytes, true]);
  });
});
