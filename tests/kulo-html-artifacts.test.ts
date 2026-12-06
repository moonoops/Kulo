import { lookup } from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { connect, type Socket } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { HTML_ARTIFACT_BROWSER_CSP, HTML_ARTIFACT_CSP, htmlArtifactDocument } from "@kulo/protocol";
import { publishExecutionAsset } from "../packages/hub/src/content-assets.js";
import { bundleHtmlArtifact } from "../packages/hub/src/html-bundle.js";
import { extractDisplayMessages } from "../packages/hub/src/hub.js";
import { createMediaHttpHandler } from "../packages/hub/src/media-http.js";
import { WorkerRecoveryEntry, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import {
  extractReadablePage, fetchWebPage, normalizeWebSourceUrl, readWebResponseText,
  safeWebRequest, sanitizeSearchSuggestions, searchApiFetch,
} from "../packages/hub/src/web-content.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

vi.mock("node:dns/promises", async (orig) => {
  const actual = await orig<typeof import("node:dns/promises")>();
  return { ...actual, lookup: vi.fn(actual.lookup) };
});

const { parseHTML } = createRequire(new URL("../packages/hub/package.json", import.meta.url))("linkedom");
const dec = (u: string) => Buffer.from(u.slice(u.indexOf(",") + 1).split("#", 1)[0]!, "base64").toString("utf8");
const EX = "https://example.com";
const TAVILY = { baseUrl: "https://api.tavily.com", apiKey: "fixture" };
const OWN = { authorization: "Bearer owner" };
const PEER = { authorization: "Bearer peer" };
const seqFetch = (...res: Response[]) => {
  const fn = vi.fn();
  for (const r of res) fn.mockResolvedValueOnce(r);
  return fn;
};

afterEach(() => vi.restoreAllMocks());

function htmlFix() {
  const root = useTempDir("kulo-html-");
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws);
  const uploads = new KuloUploadStore(path.join(root, "uploads"));
  const env = new NodeExecutionEnv({ cwd: ws });
  const options = {
    allowedRoot: ws, protectedPaths: [] as string[], trustedSandbox: true,
    ownerId: "owner", scopeId: "conversation:one",
  };
  const api = { env: env as ExecutionEnv, conversationId: 12, callId: "html-1" };
  const w = (name: string, data: string) => fs.writeFileSync(path.join(ws, name), data);
  const publish = (ctx = BACKGROUND_CONTEXT) =>
    publishExecutionAsset({ path: "index.html" }, api as Parameters<typeof publishExecutionAsset>[1], ctx, uploads, options);
  return { root, ws, env, uploads, options, w, publish };
}

async function previewSrv() {
  const uploads = new KuloUploadStore(useTempDir("kulo-prev-"));
  const active = { owner: true };
  const handler = createMediaHttpHandler({
    uploads,
    authenticate: (r) =>
      r.headers.authorization === "Bearer owner" ? "owner"
        : r.headers.authorization === "Bearer peer" ? "peer" : undefined,
    canReadScope: (p, s) => p === "owner" && s === "conversation:one",
    isPrincipalActive: (p) => p !== "owner" || active.owner,
  });
  const srv = http.createServer(async (req, res) => {
    if (!(await handler(req, res, new URL(req.url!, `http://${req.headers.host}`)))) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  registerCleanup(async () => {
    handler.close();
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const req = (p: string, init?: RequestInit) => fetch(`${origin}${p}`, init);
  return { uploads, origin, active, req };
}

describe("portable HTML artifact delivery", () => {
  it("keeps portable HTML exact, bundles local assets, and blocks external/module/cycle/env faults", async () => {
    const noRead = vi.fn();
    const bnd = (
      s: string | Buffer,
      r: Parameters<typeof bundleHtmlArtifact>[2] = noRead,
    ) => bundleHtmlArtifact(typeof s === "string" ? Buffer.from(s) : s, "/w/index.html", r);

    for (const raw of [
      '<!doctype html><style>body{background:url(data:image/png;base64,AAAA)}</style>' +
        '<script type="module">document.body.dataset.ready="yes";</script>',
      '<html><a href="https://example.com">x</a><img src="data:image/png;base64,AAAA">' +
        '<svg><image href="#local"/></svg><script src="data:text/javascript;base64,Y29uc3QgeD0xOw=="></script></html>',
      '<html><style>/* @import "https://e.test/a.css"; url(https://e.test/a.png) */' +
        'p:after{content:"url(https://e.test/b.png)"}</style></html>',
      '<script type="module">const p=/import(\\w+)/; export const v=p.test("imported");</script>',
    ]) {
      const buf = Buffer.from(raw);
      expect(await bnd(buf)).toBe(buf);
    }
    expect(noRead).not.toHaveBeenCalled();

    const files = new Map<string, Buffer>([
      ["/w/s/c.js", Buffer.from('document.querySelector("output").value="42";')],
      ["/w/c/m.css", Buffer.from('@import "n.css" screen;@font-face{src:url("../f/r.woff2")}body{background:url(../i/bg.png)}')],
      ["/w/c/n.css", Buffer.from("h1{color:green}")],
      ["/w/f/r.woff2", Buffer.from("font")],
      ["/w/i/bg.png", Buffer.from("bg")],
      ["/w/i/c.png", Buffer.from("chart")],
      ["/w/i/c2.png", Buffer.from("chart2")],
    ]);
    const load = vi.fn(async (p: string) => files.get(p)!);
    const src =
      '<!doctype html><link rel="stylesheet" href="c/m.css">' +
      '<img src="i/c.png" srcset="i/c.png 1x, i/c2.png 2x"><video poster="i/c.png"></video><script src="s/c.js"></script>';
    const { document } = parseHTML((await bnd(src, load)).toString());
    expect(dec(document.querySelector("script")!.getAttribute("src")!)).toContain('value="42"');
    const css = dec(document.querySelector("link")!.getAttribute("href")!);
    expect(css).toMatch(/font\/woff2;base64[\s\S]*image\/png;base64/);
    expect(dec(/@import url\("([^"]+)"\)/.exec(css)![1]!)).toBe("h1{color:green}");
    expect(document.querySelector("img")!.getAttribute("srcset"))
      .toMatch(/^data:image\/png;base64,\S+ 1x, data:image\/png;base64,\S+ 2x$/);
    expect([dec(document.querySelector("video")!.getAttribute("poster")!), load.mock.calls.length])
      .toEqual(["chart", files.size]);

    const safeJs = 'const l="import data";/* import("./c.js") */\n// import x from "./c.js"\nconst a={import(v){return v}};';
    const rJs = await bnd('<html><script src="m.js"></script></html>', async () => Buffer.from(safeJs));
    expect(dec(parseHTML(rJs.toString()).document.querySelector("script")!.getAttribute("src")!)).toBe(safeJs);
    const inl = Buffer.from(`<script type="module">${safeJs}</script>`);
    expect(await bnd(inl)).toBe(inl);

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const s of [
      '<script src="https://cdn.e/a.js"></script>', '<script src="//cdn.e/a.js"></script>',
      '<link rel="stylesheet" href="https://cdn.e/a.css">', '<style>@import "https://cdn.e/a.css";</style>',
      '<style>@import url(//cdn.e/a.css);</style>', '<style>@font-face{src:url(https://cdn.e/f.woff2)}</style>',
      '<img src="https://cdn.e/a.png">', '<img srcset="data:image/png;base64,AA 1x, https://cdn.e/a.png 2x">',
      '<video src="https://cdn.e/v.mp4"></video>', '<video poster="https://cdn.e/a.png"></video>',
      '<audio src="//cdn.e/a.wav"></audio>', '<img src="blob:https://k.e/tmp">',
    ]) {
      await expect(bnd(s)).rejects.toMatchObject({
        message: "HTML 依赖外部或临时资源，请将脚本、样式和媒体嵌入后重新生成。",
      });
    }
    expect([noRead.mock.calls.length, fetchSpy.mock.calls.length]).toEqual([0, 0]);

    for (const js of [
      'import("./c.js")', 'export { x } from "./x.js";', 'export * from "./x.js";',
      'export * as v from "./x.js";', 'const f=()=>import /*d*/ ("./x.js");', 'const n="./x.js";`${import(n)}`;',
    ]) await expect(bnd(`<script type="module">${js}</script>`)).rejects.toThrow("包含导入");
    await expect(bnd('<script type="module" src="m.js"></script>', async () => Buffer.from('import { c } from "./c.js";')))
      .rejects.toThrow("包含导入");
    await expect(bnd('<link rel="stylesheet" href="m.css">', async () => Buffer.from('@import "m.css";')))
      .rejects.toThrow("依赖循环");
    const many = Array.from({ length: 65 }, (_, i) => `<img src="i-${i}.png">`).join("");
    await expect(bnd(many, async () => Buffer.from("p"))).rejects.toThrow("64 个本地依赖");

    const f = htmlFix();
    f.w("index.html", '<!doctype html><script src="m.js"></script><img src="c.png">');
    f.w("m.js", "hub");
    f.w("c.png", "hub");
    const orig = f.env.openBinaryReader.bind(f.env);
    const reads: string[] = [];
    vi.spyOn(f.env, "openBinaryReader").mockImplementation(async (val, opts, ctx) => {
      reads.push(val);
      if (val.endsWith("index.html")) return orig(val, opts, ctx);
      const b = Buffer.from(val.endsWith("m.js") ? 'ready="remote"' : "remote img");
      return {
        ok: true as const,
        value: {
          info: async () => ({
            ok: true as const,
            value: { kind: "file", path: val, name: path.basename(val), size: b.length, mtimeMs: 10 },
          }),
          read: async (o: number, l: number) => ({ ok: true as const, value: b.subarray(o, o + l) }),
          close: async () => {},
        } as never,
      };
    });
    const asset = await f.publish();
    const doc2 = parseHTML(f.uploads.readUploadBytes(f.uploads.getUpload(asset.id)!).toString()).document;
    expect([
      dec(doc2.querySelector("script")!.getAttribute("src")!),
      dec(doc2.querySelector("img")!.getAttribute("src")!), reads.length,
    ]).toEqual(['ready="remote"', "remote img", 3]);
    f.w("index.html", "changed");
    expect([(await f.publish()).id, reads.length]).toEqual([asset.id, 4]);

    const fb = htmlFix();
    fs.writeFileSync(path.join(fb.root, "p.png"), "p");
    for (const n of [".env", "credentials.json", "private.key"]) fb.w(n, "p");
    fs.symlinkSync(path.join(fb.root, "p.png"), path.join(fb.ws, "linked.png"));
    fs.mkdirSync(path.join(fb.ws, "prot"));
    fb.w("prot/c.png", "p");
    fb.options.protectedPaths = [path.join(fb.ws, "prot")];
    for (const ref of [
      "../p.png", "%2e%2e/p.png", ".env", "credentials.json",
      "private.key", "linked.png", "prot/c.png", "missing.png",
    ]) {
      fb.w("index.html", `<html><img src="${ref}"></html>`);
      await expect(fb.publish()).rejects.toBeDefined();
    }
    expect(fs.readdirSync(fb.uploads.dir)).toEqual([]);

    const fc = htmlFix();
    fc.w("index.html", '<html><img src="c.png"></html>');
    fc.w("c.png", "px");
    const ac = new AbortController();
    const closed = vi.fn();
    const open2 = fc.env.openBinaryReader.bind(fc.env);
    vi.spyOn(fc.env, "openBinaryReader").mockImplementation(async (val, opts, ctx) => {
      const r = await open2(val, opts, ctx);
      if (!r.ok || !val.endsWith("c.png")) return r;
      const rd = r.value;
      return {
        ok: true as const,
        value: {
          ...rd, info: rd.info.bind(rd),
          read: async (o: number, l: number, c: typeof ctx) => {
            const v = await rd.read(o, l, c);
            ac.abort();
            return v;
          },
          close: async (c: typeof ctx) => {
            closed();
            await rd.close(c);
          },
        },
      };
    });
    await expect(fc.publish(withAbortSignal(ac.signal, BACKGROUND_CONTEXT))).rejects.toMatchObject({ status: 499 });
    expect([closed.mock.calls.length, fs.readdirSync(fc.uploads.dir)]).toEqual([1, []]);

    const fBig = htmlFix();
    fBig.w("index.html", '<html><img src="big.png"></html>');
    fs.closeSync(fs.openSync(path.join(fBig.ws, "big.png"), "w"));
    fs.truncateSync(path.join(fBig.ws, "big.png"), 25 << 20);
    const openSpy = vi.spyOn(fBig.env, "openBinaryReader");
    await expect(fBig.publish()).rejects.toMatchObject({ status: 413 });
    expect([fs.readdirSync(fBig.uploads.dir), openSpy.mock.calls.length]).toEqual([[], 2]);
  });
});

describe("isolated HTML preview HTTP, review display boundary, and public web extraction", () => {
  it("enforces /preview & /view CSP, sandbox, auth/cookie revocation, 415, and review boundary", async () => {
    const f = await previewSrv();
    const sess = await f.req("/api/media/session", { method: "POST", headers: { ...OWN, origin: f.origin } });
    const cookie = sess.headers.get("set-cookie")!.split(";")[0]!;
    const checkIso = async (p: string, csp: string) => {
      expect([(await f.req(p)).status, (await f.req(p, { headers: PEER })).status]).toEqual([401, 403]);
      const r = await f.req(p, { headers: OWN });
      expect([r.status, r.headers.get("content-security-policy"), r.headers.get("referrer-policy")])
        .toEqual([200, csp, "no-referrer"]);
      expect(r.headers.get("content-disposition")).toMatch(/^inline;/);
      const body = await r.text();
      const hd = await f.req(p, { method: "HEAD", headers: OWN });
      expect([hd.status, Number(hd.headers.get("content-length")), (await f.req(p, { headers: { cookie } })).status])
        .toEqual([200, Buffer.byteLength(body), 200]);
      return { r, body };
    };

    const calcSrc =
      '<!doctype html><button onclick="this.textContent=42">计算</button>' +
      '<script>document.body.dataset.ready="yes";</script>';
    const calc = f.uploads.saveUpload({ name: "计算器.html", bytes: Buffer.from(calcSrc), ownerId: "owner" });
    f.uploads.bindAttachments([calc], "conversation:one", "owner");
    const { r: pr, body: pHtml } = await checkIso(`${calc.url}/preview`, HTML_ARTIFACT_CSP);
    expect(HTML_ARTIFACT_CSP).toMatch(/sandbox allow-scripts allow-forms[\s\S]*connect-src 'none'/);
    expect(HTML_ARTIFACT_CSP).not.toContain("allow-same-origin");
    expect(pr.headers.get("cache-control")).toContain("no-store");
    expect(pHtml).toMatch(/onclick="this\.textContent=42"[\s\S]*data-kulo-artifact|data-kulo-artifact[\s\S]*onclick="this\.textContent=42"/);
    const raw = await f.req(calc.url, { headers: OWN });
    expect([raw.headers.get("content-disposition")?.startsWith("attachment;"), await raw.text()]).toEqual([true, calcSrc]);

    const viewSrc = '<!doctype html><script>window.location="https://e.test/"</script><p title="&quot;>&">内容</p>';
    const page = f.uploads.saveUpload({ name: "页面.html", bytes: Buffer.from(viewSrc), ownerId: "owner" });
    f.uploads.bindAttachments([page], "conversation:one", "owner");
    const { body: vHtml } = await checkIso(`${page.url}/view`, HTML_ARTIFACT_BROWSER_CSP);
    expect([HTML_ARTIFACT_BROWSER_CSP.includes("frame-src about:"), HTML_ARTIFACT_BROWSER_CSP.includes("allow-same-origin")])
      .toEqual([true, false]);
    expect([vHtml.includes("<script>"), vHtml.includes("&lt;script&gt;")]).toEqual([false, true]);
    const doc = parseHTML(vHtml).document;
    const fr = doc.querySelector("iframe")!;
    expect([
      doc.querySelector("script"), doc.querySelectorAll("iframe").length,
      fr.getAttribute("sandbox"), fr.getAttribute("srcdoc"), fr.getAttribute("title"),
    ]).toEqual([null, 1, "allow-scripts allow-forms", htmlArtifactDocument(viewSrc), page.name]);

    const nav = await f.req(`${page.url}/preview`, { headers: { ...OWN, "sec-fetch-dest": "document" } });
    const emb = await f.req(`${page.url}/preview`, { headers: { ...OWN, "sec-fetch-dest": "iframe" } });
    expect([nav.headers.get("content-security-policy"), await nav.text()]).toEqual([HTML_ARTIFACT_BROWSER_CSP, vHtml]);
    expect([emb.headers.get("content-security-policy"), await emb.text()])
      .toEqual([HTML_ARTIFACT_CSP, htmlArtifactDocument(viewSrc)]);

    f.active.owner = false;
    expect([
      (await f.req(`${calc.url}/preview`, { headers: { cookie } })).status,
      (await f.req(`${page.url}/view`, { headers: { cookie } })).status,
    ]).toEqual([401, 401]);
    f.active.owner = true;
    for (const inp of [
      { name: "r.txt", mimeType: "text/html", bytes: Buffer.from("<html>hi</html>") },
      { name: "r.html", mimeType: "application/pdf", bytes: Buffer.from("%PDF-1.7") },
    ]) {
      const a = f.uploads.saveUpload({ ...inp, ownerId: "owner" });
      expect([
        (await f.req(`${a.url}/preview`, { headers: OWN })).status,
        (await f.req(`${a.url}/view`, { headers: OWN })).status,
      ]).toEqual([415, 415]);
    }

    const relay = [
      { id: 1, kind: WorkerRelayEntry.kind, data: { summary: "approved=true", deliverable: "UNREVIEWED", pendingAssets: ["a1"] } },
      { id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "需要修改。" }] }] },
    ] as unknown as EntryRecord[];
    expect(extractDisplayMessages(relay).map((m) => m.text)).toEqual(["需要修改。"]);
    const rec = [
      { id: 1, kind: WorkerRecoveryEntry.kind, data: {} },
      { id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "[RECOVERY_OK]" }] }] },
      { id: 3, kind: "kulo.content_publication", data: { parts: [{ partId: "s", type: "file", assetId: "att_ok", asset: { id: "att_ok" } }], fallbackText: "", createdAt: 1 } },
      { id: 4, kind: "kulo.content_publication", data: { parts: [{ partId: "f", type: "markdown", text: "发送失败" }], fallbackText: "发送失败", createdAt: 2 } },
    ] as unknown as EntryRecord[];
    const msgs = extractDisplayMessages(rec);
    expect([msgs.length, msgs[0]?.parts?.[0], msgs[1]?.text])
      .toEqual([2, expect.objectContaining({ assetId: "att_ok" }), "发送失败"]);
    expect(JSON.stringify(msgs)).not.toContain("[RECOVERY_OK]");
  });

  it("extracts readable pages, enforces SSRF/redirect/Tavily/sanitization, and pins proxy DNS", async () => {
    const raw =
      '<html><head><title>Docs</title></head><body><nav>Nav</nav><main><article>' +
      '<h1>联网搜索</h1><p>正文 <a href="/api/s">API</a>.</p><ul><li>One</li></ul>' +
      '<pre>const r = search();</pre></article></main><footer>Foot</footer><script>bad()</script></body></html>';
    const pg = extractReadablePage(raw, "https://docs.example.com/start");
    expect(pg.content).toMatch(/联网搜索[\s\S]*\[API\]\(https:\/\/docs\.example\.com\/api\/s\)[\s\S]*- One[\s\S]*```\nconst r = search\(\);/);
    expect(pg.content).not.toMatch(/Nav|Foot|bad/);
    const md = extractReadablePage(`# MD\n\n${"evidence ".repeat(9000)}`, `${EX}/m`, "text/markdown");
    expect([md.title, md.truncated, md.content.length]).toEqual(["MD", true, 48_000]);
    expect(extractReadablePage("a", `${EX}/p#s`, "text/plain").sources[0]?.id)
      .toBe(extractReadablePage("b", `${EX}/p#s`, "text/plain").sources[0]?.id);

    for (const u of [
      "file:///etc/passwd", "ftp://e.com/a", "http://localhost/a", "http://127.1/a",
      "http://2130706433/a", "http://10.2.3.4/a", "http://172.20.0.1/a", "http://192.168.0.1/a",
      "http://169.254.169.254/latest", "http://100.100.100.200/a", "http://[::1]/a",
      "http://[::ffff:127.0.0.1]/a", "http://[fc00::1]/a", "http://metadata.google.internal/a",
      "https://user:secret@example.com/a", "https://example.com\\@localhost/a",
    ]) {
      expect(normalizeWebSourceUrl(u)).toBeUndefined();
      expect(() => extractReadablePage("t", u, "text/plain")).toThrow("公开");
    }

    const s1 = sanitizeSearchSuggestions(
      '<style>.c{color:red}</style><a href="https://www.google.com/search?q=t" onclick="x()">G</a>' +
      '<a href="javascript:x()">B</a><script>s()</script><iframe src="https://e.test"></iframe>' +
      '<base href="https://e.test"><form action="https://e.test"></form><img src="http://127.0.0.1/i" onerror="x()">',
    );
    expect(s1).toMatch(/<style>\.c\{color:red\}<\/style>[\s\S]*rel="noopener noreferrer"[\s\S]*target="_blank"/);
    expect(s1).not.toMatch(/script|iframe|<base|<form|onclick|onerror|javascript:|127\.0\.0\.1/);
    expect(sanitizeSearchSuggestions("a".repeat(24_001))).toBe("");
    const s2 = sanitizeSearchSuggestions(
      '<style>@import "https://127.0.0.1/a";</style>' +
      '<style>.a{background:u/**/rl(https://192.168.1.1/p)}</style>' +
      '<div style="background:image-set(\'https://10.0.0.1/p\' 1x)">GS</div>' +
      '<style>.e{background:u\\72l(https://int.e/p)}</style><svg><image href="https://127.0.0.1/p"/></svg>' +
      '<img src="https://g.com/l" srcset="https://127.0.0.1/p 2x"><a href="https://www.google.com/search?q=t">S</a>',
    );
    expect(s2).toContain("GS");
    expect(s2).not.toMatch(/@import|background|<svg|<image|srcset|\bsrc=|127\.0\.0\.1|192\.168|10\.0\.0\.1/);

    const privR = seqFetch(new Response(null, { status: 302, headers: { location: "http://127.0.0.1/a" } }));
    await expect(fetchWebPage({ url: `${EX}/p`, fetch: privR, tavily: TAVILY })).rejects.toThrow("公开");
    expect(privR).toHaveBeenCalledTimes(1);
    const pubR = seqFetch(
      new Response(null, { status: 302, headers: { location: "/docs/p" } }),
      new Response('<html><article><a href="./next">n</a></article></html>', { headers: { "Content-Type": "text/html" } }),
    );
    const rd = await fetchWebPage({ url: `${EX}/s`, fetch: pubR });
    expect([rd.url, rd.content.includes(`${EX}/docs/next`), pubR.mock.calls[1]?.[1]])
      .toEqual([`${EX}/docs/p`, true, expect.objectContaining({ redirect: "manual" })]);

    const tavOk = seqFetch(
      new Response("403", { status: 403 }),
      new Response(JSON.stringify({ results: [{ url: `${EX}/a`, raw_content: "# T\n\nOK." }], failed_results: [] })),
    );
    expect((await fetchWebPage({ url: `${EX}/a`, fetch: tavOk, tavily: { ...TAVILY, apiKey: "k-ex" } })).content)
      .toContain("OK.");
    expect(tavOk.mock.calls[1]?.[1]).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer k-ex" } });
    for (const pay of [
      { results: [], failed_results: [{ url: `${EX}/a`, error: "e" }] },
      { results: [{ url: `${EX}/other`, raw_content: "Wrong" }] },
    ]) {
      const fBad = seqFetch(new Response("403", { status: 403 }), new Response(JSON.stringify(pay)));
      await expect(fetchWebPage({ url: `${EX}/a`, fetch: fBad, tavily: TAVILY })).rejects.toThrow("未能读取");
    }
    const ac = new AbortController();
    const ab = vi.fn(async () => {
      ac.abort();
      throw ac.signal.reason;
    });
    await expect(fetchWebPage({ url: `${EX}/a`, fetch: ab, signal: ac.signal, tavily: TAVILY }))
      .rejects.toMatchObject({ name: "AbortError" });
    await expect(readWebResponseText(new Response("long"), 3)).rejects.toThrow("大小限制");
    await expect(readWebResponseText(new Response("x", { headers: { "content-length": "9999999" } })))
      .rejects.toThrow("大小限制");
    const pdfF = seqFetch(new Response("b", { headers: { "Content-Type": "application/pdf" } }));
    await expect(fetchWebPage({ url: `${EX}/f.pdf`, fetch: pdfF })).rejects.toThrow("文本网页");
    const loop = vi.fn(async () => new Response(null, { status: 302, headers: { location: "/n" } }));
    await expect(safeWebRequest(`${EX}/s`, { fetch: loop })).rejects.toThrow("重定向次数过多");
    expect([ab.mock.calls.length, loop.mock.calls.length]).toEqual([1, 6]);

    vi.mocked(lookup).mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }] as never);
    await expect(safeWebRequest("https://rebinding.example.com/p")).rejects.toThrow("受限地址");
    const origFetch = globalThis.fetch;
    registerCleanup(() => {
      globalThis.fetch = origFetch;
    });
    vi.mocked(lookup).mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }] as never);
    const spyF = vi.fn();
    globalThis.fetch = spyF;
    await expect(fetchWebPage({ url: "https://rebinding.example.com/p", tavily: TAVILY })).rejects.toThrow("受限地址");
    expect(spyF).not.toHaveBeenCalled();
    vi.mocked(lookup).mockResolvedValueOnce([{ address: "198.18.1.2", family: 4 }] as never);
    stubEnv({ HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "" });
    globalThis.fetch = seqFetch(
      new Response(JSON.stringify({ results: [{ url: `${EX}/p`, raw_content: "# R\n\nPublic" }] })),
    );
    expect((await fetchWebPage({ url: `${EX}/p`, tavily: TAVILY })).content).toContain("Public");
    globalThis.fetch = origFetch;

    const socks = new Set<Socket>();
    let target = "";
    let host = "";
    let pAuth: string | undefined;
    const orig = await createMockHttpServer((req) => {
      host = req.headers.host ?? "";
      pAuth = req.headers["proxy-authorization"] as string | undefined;
      return { status: 200, headers: { "content-type": "text/plain" }, body: "Public article" };
    });
    const proxy = http.createServer();
    proxy.on("connect", (req, client, head) => {
      target = req.url ?? "";
      const up = connect(orig.port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        client.pipe(up);
        up.pipe(client);
      });
      socks.add(client);
      socks.add(up);
      up.on("error", () => client.destroy());
      client.on("error", () => up.destroy());
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    registerCleanup(async () => {
      for (const s of socks) s.destroy();
      proxy.closeAllConnections();
      await new Promise<void>((r) => proxy.close(() => r()));
    });
    const pPort = (proxy.address() as { port: number }).port;
    stubEnv({ HTTP_PROXY: `http://u:p@127.0.0.1:${pPort}`, http_proxy: "", NO_PROXY: "", no_proxy: "" });
    vi.mocked(lookup).mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }] as never);
    const r1 = await safeWebRequest("http://rebinding.example.com/article");
    expect([await r1.response.text(), target, host, pAuth])
      .toEqual(["Public article", "93.184.216.34:80", "rebinding.example.com", undefined]);
    const r2 = await searchApiFetch("http://service.invalid/search", {
      method: "POST", headers: { Authorization: "Bearer k" }, body: "{}",
    });
    expect([await r2.text(), target, pAuth]).toEqual(["Public article", "service.invalid:80", undefined]);
  });
});
