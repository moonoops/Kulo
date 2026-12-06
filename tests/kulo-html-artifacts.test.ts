import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { connect, type Socket } from "node:net";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  Harness, MemoryStorage, UserEntry, createRegistry,
  type Conversation, type EntryRecord, type Storage,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  CANONICAL_DIAGRAM_BRIDGE_SCRIPT as BRIDGE, CANONICAL_DIAGRAM_BRIDGE_SCRIPT_SHA256 as BRIDGE_SHA,
  DIAGRAM_DEFAULT_DARK_VARS as DARK_VARS, HTML_ARTIFACT_BROWSER_CSP, HTML_ARTIFACT_CSP,
  HTML_DIAGRAM_BROWSER_CSP, HTML_DIAGRAM_CSP, UiCardSnapshotSchema, diagramDisplayName,
  diagramTitleFromName, extractInlineSvgsFromHtml, htmlArtifactDocument, htmlDiagramBrowserDocument,
  validateAndNormalizeDiagramSvg as validateSvg, validateUiActionValues, validateUiCardInput,
  wrapInlineDiagramDocument, type ChatAttachment, type UiActionInput, type UiCardInput,
} from "@kulo/protocol";
import { buildStandaloneDiagramCheckerSource } from "../packages/hub/scripts/sync-diagram-checker.mjs";
import { inspectAssetContent } from "../packages/hub/src/asset-publication.js";
import { publishExecutionAsset } from "../packages/hub/src/content-assets.js";
import { bundleHtmlArtifact } from "../packages/hub/src/content-assets.js";
import { extractDisplayMessages } from "../packages/hub/src/hub.js";
import { createMediaHttpHandler } from "../packages/hub/src/http/media-routes.js";
import { WorkerRecoveryEntry, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { createContentToolsExtension } from "../packages/hub/src/tools-content.js";
import {
  ContentPublicationEntry, KuloUiCards, KuloUserEntry, UiActionEntry,
  UiCardError, UiCardsDoc, type KuloUiCardsOptions,
} from "../packages/hub/src/ui-cards.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import {
  extractReadablePage as extractPage, fetchWebPage as fp, normalizeWebSourceUrl, readWebResponseText,
  safeWebRequest, sanitizeSearchSuggestions as sanSug, searchApiFetch,
} from "../packages/hub/src/web-content.js";
import { makeUiFormCard as form } from "./helpers/domain-fixtures.js";
import {
  createHubFixture, createScriptedModels, extractSkillCatalog, sendAndWait, textTurn, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { createMockHttpServer, listenServer } from "./helpers/net-ws-harness.js";
import { autoCleanup, registerCleanup, stubEnv, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

vi.mock("node:dns/promises", async (orig) => {
  const actual = await orig<typeof import("node:dns/promises")>();
  return { ...actual, lookup: vi.fn(actual.lookup) };
});

const { parseHTML } = createRequire(new URL("../packages/hub/package.json", import.meta.url))(
  "linkedom",
) as { parseHTML: (h: string) => { document: Document } };
const jp = path.join;
const bf = (s: string) => Buffer.from(s);
const str = (v: unknown) => JSON.stringify(v);
const dec = (u: string) => Buffer.from(u.slice(u.indexOf(",") + 1).split("#", 1)[0]!, "base64").toString("utf8");
const EX = "https://example.com";
const ET = "https://e.test";
const CDN = "https://cdn.e";
const REB = "https://rebinding.example.com/p";
const TAVILY = { baseUrl: "https://api.tavily.com", apiKey: "fixture" };
const OWN = { authorization: "Bearer owner" };
const PEER = { authorization: "Bearer peer" };
const CSP_H = "content-security-policy";
const DIAG = "kulo_ui_diagram";
const F_TTL = "选择处理方式";
const rej = (p: Promise<unknown>, m: object) => expect(p).rejects.toMatchObject(m);
const rejC = (p: Promise<unknown>, code: string) => rej(p, { code });
const rejS = (p: Promise<unknown>, status: number) => rej(p, { status });
const rejT = (p: Promise<unknown>, msg: string) => expect(p).rejects.toThrow(msg);
const resp = (body: string | null, status = 200, headers?: Record<string, string>) =>
  new Response(body, { status, headers });
const seqFetch = (...res: Response[]) => {
  const fn = vi.fn();
  for (const r of res) fn.mockResolvedValueOnce(r);
  return fn;
};

afterEach(() => vi.restoreAllMocks());

function htmlFix() {
  const root = useTempDir("kulo-html-");
  const ws = jp(root, "ws");
  fs.mkdirSync(ws);
  const uploads = new KuloUploadStore(jp(root, "uploads"));
  const env = new NodeExecutionEnv({ cwd: ws });
  const options = {
    allowedRoot: ws, protectedPaths: [] as string[], trustedSandbox: true,
    ownerId: "owner", scopeId: "conversation:one",
  };
  const api = { env: env as ExecutionEnv, conversationId: 12, callId: "html-1" };
  const w = (name: string, data: string) => writeFile(jp(ws, name), data);
  const publish = (ctx = BG) =>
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
  const port = await listenServer(srv);
  registerCleanup(() => handler.close());
  const origin = `http://127.0.0.1:${port}`;
  const req = (p: string, init?: RequestInit) => fetch(`${origin}${p}`, init);
  const save = (name: string, bytes: string, bind = true, mimeType?: string) => {
    const att = uploads.saveUpload({ name, bytes: bf(bytes), ownerId: "owner", ...(mimeType ? { mimeType } : {}) });
    if (bind) uploads.bindAttachments([att], "conversation:one", "owner");
    return att;
  };
  return { uploads, origin, active, req, save };
}

describe("portable HTML artifact delivery", () => {
  it("keeps portable HTML exact, bundles local assets, and blocks external/module/cycle/env faults", async () => {
    const noRead = vi.fn();
    const bnd = (s: string | Buffer, r: Parameters<typeof bundleHtmlArtifact>[2] = noRead) =>
      bundleHtmlArtifact(typeof s === "string" ? bf(s) : s, "/w/index.html", r);

    for (const raw of [
      '<!doctype html><style>body{background:url(data:image/png;base64,AAAA)}</style>'
        + '<script type="module">document.body.dataset.ready="yes";</script>',
      `<html><a href="${EX}">x</a><img src="data:image/png;base64,AAAA"><svg><image href="#local"/></svg>`
        + '<script src="data:text/javascript;base64,Y29uc3QgeD0xOw=="></script></html>',
      `<html><style>/* @import "${ET}/a.css"; url(${ET}/a.png) */p:after{content:"url(${ET}/b.png)"}</style></html>`,
      '<script type="module">const p=/import(\\w+)/; export const v=p.test("imported");</script>',
    ]) {
      const buf = bf(raw);
      expect(await bnd(buf)).toBe(buf);
    }
    expect(noRead).not.toHaveBeenCalled();

    const files = new Map<string, Buffer>([
      ["/w/s/c.js", bf('document.querySelector("output").value="42";')],
      ["/w/c/m.css", bf('@import "n.css" screen;@font-face{src:url("../f/r.woff2")}body{background:url(../i/bg.png)}')],
      ["/w/c/n.css", bf("h1{color:green}")], ["/w/f/r.woff2", bf("font")],
      ["/w/i/bg.png", bf("bg")], ["/w/i/c.png", bf("chart")], ["/w/i/c2.png", bf("chart2")],
    ]);
    const load = vi.fn(async (p: string) => files.get(p)!);
    const src = '<!doctype html><link rel="stylesheet" href="c/m.css">'
      + '<img src="i/c.png" srcset="i/c.png 1x, i/c2.png 2x"><video poster="i/c.png"></video><script src="s/c.js"></script>';
    const { document } = parseHTML((await bnd(src, load)).toString());
    const attr = (d: Document, sel: string, a: string) => d.querySelector(sel)!.getAttribute(a)!;
    expect(dec(attr(document, "script", "src"))).toContain('value="42"');
    const css = dec(attr(document, "link", "href"));
    expect(css).toMatch(/font\/woff2;base64[\s\S]*image\/png;base64/);
    expect(dec(/@import url\("([^"]+)"\)/.exec(css)![1]!)).toBe("h1{color:green}");
    expect(attr(document, "img", "srcset")).toMatch(/^data:image\/png;base64,\S+ 1x, data:image\/png;base64,\S+ 2x$/);
    expect([dec(attr(document, "video", "poster")), load.mock.calls.length]).toEqual(["chart", files.size]);

    const safeJs = 'const l="import data";/* import("./c.js") */\n// import x from "./c.js"\nconst a={import(v){return v}};';
    const rJs = await bnd('<html><script src="m.js"></script></html>', async () => bf(safeJs));
    expect(dec(attr(parseHTML(rJs.toString()).document, "script", "src"))).toBe(safeJs);
    const inl = bf(`<script type="module">${safeJs}</script>`);
    expect(await bnd(inl)).toBe(inl);

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const extMsg = "HTML 依赖外部或临时资源，请将脚本、样式和媒体嵌入后重新生成。";
    for (const s of [
      `<script src="${CDN}/a.js"></script>`, '<script src="//cdn.e/a.js"></script>',
      `<link rel="stylesheet" href="${CDN}/a.css">`, `<style>@import "${CDN}/a.css";</style>`,
      '<style>@import url(//cdn.e/a.css);</style>', `<style>@font-face{src:url(${CDN}/f.woff2)}</style>`,
      `<img src="${CDN}/a.png">`, `<img srcset="data:image/png;base64,AA 1x, ${CDN}/a.png 2x">`,
      `<video src="${CDN}/v.mp4"></video>`, `<video poster="${CDN}/a.png"></video>`,
      '<audio src="//cdn.e/a.wav"></audio>', '<img src="blob:https://k.e/tmp">',
    ]) await rej(bnd(s), { message: extMsg });
    expect([noRead.mock.calls.length, fetchSpy.mock.calls.length]).toEqual([0, 0]);

    for (const js of [
      'import("./c.js")', 'export { x } from "./x.js";', 'export * from "./x.js";',
      'export * as v from "./x.js";', 'const f=()=>import /*d*/ ("./x.js");', 'const n="./x.js";`${import(n)}`;',
    ]) await rejT(bnd(`<script type="module">${js}</script>`), "包含导入");
    await rejT(bnd('<script type="module" src="m.js"></script>', async () => bf('import { c } from "./c.js";')), "包含导入");
    await rejT(bnd('<link rel="stylesheet" href="m.css">', async () => bf('@import "m.css";')), "依赖循环");
    const many = Array.from({ length: 65 }, (_, i) => `<img src="i-${i}.png">`).join("");
    await rejT(bnd(many, async () => bf("p")), "64 个本地依赖");

    const f = htmlFix();
    f.w("index.html", '<!doctype html><script src="m.js"></script><img src="c.png">');
    f.w("m.js", "hub");
    f.w("c.png", "hub");
    const orig = f.env.openBinaryReader.bind(f.env);
    const reads: string[] = [];
    vi.spyOn(f.env, "openBinaryReader").mockImplementation(async (val, opts, ctx) => {
      reads.push(val);
      if (val.endsWith("index.html")) return orig(val, opts, ctx);
      const b = bf(val.endsWith("m.js") ? 'ready="remote"' : "remote img");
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
    expect([dec(attr(doc2, "script", "src")), dec(attr(doc2, "img", "src")), reads.length])
      .toEqual(['ready="remote"', "remote img", 3]);
    f.w("index.html", "changed");
    expect([(await f.publish()).id, reads.length]).toEqual([asset.id, 4]);

    const fb = htmlFix();
    writeFile(jp(fb.root, "p.png"), "p");
    for (const n of [".env", "credentials.json", "private.key", "prot/c.png"]) fb.w(n, "p");
    fs.symlinkSync(jp(fb.root, "p.png"), jp(fb.ws, "linked.png"));
    fb.options.protectedPaths = [jp(fb.ws, "prot")];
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
    await rejS(fc.publish(withAbortSignal(ac.signal, BG)), 499);
    expect([closed.mock.calls.length, fs.readdirSync(fc.uploads.dir)]).toEqual([1, []]);

    const fBig = htmlFix();
    fBig.w("index.html", '<html><img src="big.png"></html>');
    fs.closeSync(fs.openSync(jp(fBig.ws, "big.png"), "w"));
    fs.truncateSync(jp(fBig.ws, "big.png"), 25 << 20);
    const openSpy = vi.spyOn(fBig.env, "openBinaryReader");
    await rejS(fBig.publish(), 413);
    expect([fs.readdirSync(fBig.uploads.dir), openSpy.mock.calls.length]).toEqual([[], 2]);
  });
});

describe("isolated HTML preview HTTP, review display boundary, and public web extraction", () => {
  it("enforces /preview & /view CSP, sandbox, auth/cookie revocation, 415, and review boundary", async () => {
    const f = await previewSrv();
    const sess = await f.req("/api/media/session", { method: "POST", headers: { ...OWN, origin: f.origin } });
    const cookie = sess.headers.get("set-cookie")!.split(";")[0]!;
    const st = async (p: string, headers?: Record<string, string>) =>
      (await f.req(p, headers ? { headers } : undefined)).status;
    const checkIso = async (p: string, csp: string) => {
      expect([await st(p), await st(p, PEER)]).toEqual([401, 403]);
      const r = await f.req(p, { headers: OWN });
      expect([r.status, r.headers.get(CSP_H), r.headers.get("referrer-policy")]).toEqual([200, csp, "no-referrer"]);
      expect(r.headers.get("content-disposition")).toMatch(/^inline;/);
      const body = await r.text();
      const hd = await f.req(p, { method: "HEAD", headers: OWN });
      expect([hd.status, Number(hd.headers.get("content-length")), await st(p, { cookie })])
        .toEqual([200, Buffer.byteLength(body), 200]);
      return { r, body };
    };

    const calcSrc = '<!doctype html><button onclick="this.textContent=42">计算</button>'
      + '<script>document.body.dataset.ready="yes";</script>';
    const calc = f.save("计算器.html", calcSrc);
    const { r: pr, body: pHtml } = await checkIso(`${calc.url}/preview`, HTML_ARTIFACT_CSP);
    expect(HTML_ARTIFACT_CSP).toMatch(/sandbox allow-scripts allow-forms[\s\S]*connect-src 'none'/);
    expect([HTML_ARTIFACT_CSP.includes("allow-same-origin"), pr.headers.get("cache-control")?.includes("no-store")])
      .toEqual([false, true]);
    expect(pHtml).toMatch(/onclick="this\.textContent=42"[\s\S]*data-kulo-artifact|data-kulo-artifact[\s\S]*onclick="this\.textContent=42"/);
    const raw = await f.req(calc.url, { headers: OWN });
    expect([raw.headers.get("content-disposition")?.startsWith("attachment;"), await raw.text()]).toEqual([true, calcSrc]);

    const viewSrc = `<!doctype html><script>window.location="${ET}/"</script><p title="&quot;>&">内容</p>`;
    const page = f.save("页面.html", viewSrc);
    const { body: vHtml } = await checkIso(`${page.url}/view`, HTML_ARTIFACT_BROWSER_CSP);
    expect([
      HTML_ARTIFACT_BROWSER_CSP.includes("frame-src about:"), HTML_ARTIFACT_BROWSER_CSP.includes("allow-same-origin"),
      vHtml.includes("<script>"), vHtml.includes("&lt;script&gt;"),
    ]).toEqual([true, false, false, true]);
    const doc = parseHTML(vHtml).document;
    const fr = doc.querySelector("iframe")!;
    expect([
      doc.querySelector("script"), doc.querySelectorAll("iframe").length,
      fr.getAttribute("sandbox"), fr.getAttribute("srcdoc"), fr.getAttribute("title"),
    ]).toEqual([null, 1, "allow-scripts allow-forms", htmlArtifactDocument(viewSrc), page.name]);

    const nav = await f.req(`${page.url}/preview`, { headers: { ...OWN, "sec-fetch-dest": "document" } });
    const emb = await f.req(`${page.url}/preview`, { headers: { ...OWN, "sec-fetch-dest": "iframe" } });
    expect([nav.headers.get(CSP_H), await nav.text()]).toEqual([HTML_ARTIFACT_BROWSER_CSP, vHtml]);
    expect([emb.headers.get(CSP_H), await emb.text()]).toEqual([HTML_ARTIFACT_CSP, htmlArtifactDocument(viewSrc)]);

    f.active.owner = false;
    expect([await st(`${calc.url}/preview`, { cookie }), await st(`${page.url}/view`, { cookie })]).toEqual([401, 401]);
    f.active.owner = true;
    for (const [name, mime, body] of [
      ["r.txt", "text/html", "<html>hi</html>"], ["r.html", "application/pdf", "%PDF-1.7"],
    ] as const) {
      const a = f.save(name, body, false, mime);
      expect([await st(`${a.url}/preview`, OWN), await st(`${a.url}/view`, OWN)]).toEqual([415, 415]);
    }

    const relay = [
      { id: 1, kind: WorkerRelayEntry.kind, data: { summary: "approved=true", deliverable: "UNREVIEWED", pendingAssets: ["a1"] } },
      { id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "需要修改。" }] }] },
    ] as unknown as EntryRecord[];
    expect(extractDisplayMessages(relay).map((m) => m.text)).toEqual(["需要修改。"]);
    const rec = [
      { id: 1, kind: WorkerRecoveryEntry.kind, data: {} },
      { id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "[RECOVERY_OK]" }] }] },
      {
        id: 3, kind: "kulo.content_publication",
        data: { parts: [{ partId: "s", type: "file", assetId: "att_ok", asset: { id: "att_ok" } }], fallbackText: "", createdAt: 1 },
      },
      {
        id: 4, kind: "kulo.content_publication",
        data: { parts: [{ partId: "f", type: "markdown", text: "发送失败" }], fallbackText: "发送失败", createdAt: 2 },
      },
    ] as unknown as EntryRecord[];
    const msgs = extractDisplayMessages(rec);
    expect([msgs.length, msgs[0]?.parts?.[0], msgs[1]?.text, str(msgs).includes("[RECOVERY_OK]")])
      .toEqual([2, expect.objectContaining({ assetId: "att_ok" }), "发送失败", false]);
  });

  it("extracts readable pages, enforces SSRF/redirect/Tavily/sanitization, and pins proxy DNS", async () => {
    const raw = '<html><head><title>Docs</title></head><body><nav>Nav</nav><main><article>'
      + '<h1>联网搜索</h1><p>正文 <a href="/api/s">API</a>.</p><ul><li>One</li></ul>'
      + '<pre>const r = search();</pre></article></main><footer>Foot</footer><script>bad()</script></body></html>';
    const pg = extractPage(raw, "https://docs.example.com/start");
    expect(pg.content)
      .toMatch(/联网搜索[\s\S]*\[API\]\(https:\/\/docs\.example\.com\/api\/s\)[\s\S]*- One[\s\S]*```\nconst r = search\(\);/);
    expect(pg.content).not.toMatch(/Nav|Foot|bad/);
    const md = extractPage(`# MD\n\n${"evidence ".repeat(9000)}`, `${EX}/m`, "text/markdown");
    expect([md.title, md.truncated, md.content.length, extractPage("a", `${EX}/p#s`, "text/plain").sources[0]?.id])
      .toEqual(["MD", true, 48_000, extractPage("b", `${EX}/p#s`, "text/plain").sources[0]?.id]);

    for (const u of [
      "file:///etc/passwd", "ftp://e.com/a", "http://localhost/a", "http://127.1/a", "http://2130706433/a",
      "http://10.2.3.4/a", "http://172.20.0.1/a", "http://192.168.0.1/a", "http://169.254.169.254/latest",
      "http://100.100.100.200/a", "http://[::1]/a", "http://[::ffff:127.0.0.1]/a", "http://[fc00::1]/a",
      "http://metadata.google.internal/a", "https://user:secret@example.com/a", "https://example.com\\@localhost/a",
    ]) {
      expect(normalizeWebSourceUrl(u)).toBeUndefined();
      expect(() => extractPage("t", u, "text/plain")).toThrow("公开");
    }

    const s1 = sanSug(
      `<style>.c{color:red}</style><a href="https://www.google.com/search?q=t" onclick="x()">G</a>`
      + `<a href="javascript:x()">B</a><script>s()</script><iframe src="${ET}"></iframe>`
      + `<base href="${ET}"><form action="${ET}"></form><img src="http://127.0.0.1/i" onerror="x()">`,
    );
    expect(s1).toMatch(/<style>\.c\{color:red\}<\/style>[\s\S]*rel="noopener noreferrer"[\s\S]*target="_blank"/);
    expect(s1).not.toMatch(/script|iframe|<base|<form|onclick|onerror|javascript:|127\.0\.0\.1/);
    expect(sanSug("a".repeat(24_001))).toBe("");
    const s2 = sanSug(
      '<style>@import "https://127.0.0.1/a";</style><style>.a{background:u/**/rl(https://192.168.1.1/p)}</style>'
      + '<div style="background:image-set(\'https://10.0.0.1/p\' 1x)">GS</div><style>.e{background:u\\72l(https://int.e/p)}</style>'
      + '<svg><image href="https://127.0.0.1/p"/></svg><img src="https://g.com/l" srcset="https://127.0.0.1/p 2x">'
      + '<a href="https://www.google.com/search?q=t">S</a>',
    );
    expect(s2).toContain("GS");
    expect(s2).not.toMatch(/@import|background|<svg|<image|srcset|\bsrc=|127\.0\.0\.1|192\.168|10\.0\.0\.1/);

    const fpT = (url: string, fetch: typeof globalThis.fetch, x = {}) => fp({ url, fetch, tavily: TAVILY, ...x });
    const privR = seqFetch(resp(null, 302, { location: "http://127.0.0.1/a" }));
    await rejT(fpT(`${EX}/p`, privR), "公开");
    expect(privR).toHaveBeenCalledTimes(1);
    const pubR = seqFetch(
      resp(null, 302, { location: "/docs/p" }),
      resp('<html><article><a href="./next">n</a></article></html>', 200, { "Content-Type": "text/html" }),
    );
    const rd = await fp({ url: `${EX}/s`, fetch: pubR });
    expect([rd.url, rd.content.includes(`${EX}/docs/next`), pubR.mock.calls[1]?.[1]])
      .toEqual([`${EX}/docs/p`, true, expect.objectContaining({ redirect: "manual" })]);

    const tavOk = seqFetch(
      resp("403", 403),
      resp(str({ results: [{ url: `${EX}/a`, raw_content: "# T\n\nOK." }], failed_results: [] })),
    );
    expect((await fp({ url: `${EX}/a`, fetch: tavOk, tavily: { ...TAVILY, apiKey: "k-ex" } })).content).toContain("OK.");
    expect(tavOk.mock.calls[1]?.[1]).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer k-ex" } });
    for (const pay of [
      { results: [], failed_results: [{ url: `${EX}/a`, error: "e" }] },
      { results: [{ url: `${EX}/other`, raw_content: "Wrong" }] },
    ]) await rejT(fpT(`${EX}/a`, seqFetch(resp("403", 403), resp(str(pay)))), "未能读取");
    const ac = new AbortController();
    const ab = vi.fn(async () => {
      ac.abort();
      throw ac.signal.reason;
    });
    await rej(fpT(`${EX}/a`, ab, { signal: ac.signal }), { name: "AbortError" });
    await rejT(readWebResponseText(resp("long"), 3), "大小限制");
    await rejT(readWebResponseText(resp("x", 200, { "content-length": "9999999" })), "大小限制");
    const pdfF = seqFetch(resp("b", 200, { "Content-Type": "application/pdf" }));
    await rejT(fp({ url: `${EX}/f.pdf`, fetch: pdfF }), "文本网页");
    const loop = vi.fn(async () => resp(null, 302, { location: "/n" }));
    await rejT(safeWebRequest(`${EX}/s`, { fetch: loop }), "重定向次数过多");
    expect([ab.mock.calls.length, loop.mock.calls.length]).toEqual([1, 6]);

    const mockDns = (address: string) => vi.mocked(lookup).mockResolvedValueOnce([{ address, family: 4 }] as never);
    mockDns("127.0.0.1");
    await rejT(safeWebRequest(REB), "受限地址");
    const origFetch = globalThis.fetch;
    registerCleanup(() => { globalThis.fetch = origFetch; });
    mockDns("10.0.0.1");
    const spyF = vi.fn();
    globalThis.fetch = spyF;
    await rejT(fp({ url: REB, tavily: TAVILY }), "受限地址");
    expect(spyF).not.toHaveBeenCalled();
    mockDns("198.18.1.2");
    stubEnv({ HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "" });
    globalThis.fetch = seqFetch(resp(str({ results: [{ url: `${EX}/p`, raw_content: "# R\n\nPublic" }] })));
    expect((await fp({ url: `${EX}/p`, tavily: TAVILY })).content).toContain("Public");
    globalThis.fetch = origFetch;

    const ups = new Set<Socket>();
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
      ups.add(up);
      up.on("error", () => client.destroy());
      client.on("error", () => up.destroy());
    });
    const pPort = await listenServer(proxy);
    registerCleanup(() => { for (const s of ups) s.destroy(); });
    stubEnv({ HTTP_PROXY: `http://u:p@127.0.0.1:${pPort}`, http_proxy: "", NO_PROXY: "", no_proxy: "" });
    mockDns("93.184.216.34");
    const r1 = await safeWebRequest("http://rebinding.example.com/article");
    expect([await r1.response.text(), target, host, pAuth])
      .toEqual(["Public article", "93.184.216.34:80", "rebinding.example.com", undefined]);
    const r2 = await searchApiFetch("http://service.invalid/search", {
      method: "POST", headers: { Authorization: "Bearer k" }, body: "{}",
    });
    expect([await r2.text(), target, pAuth]).toEqual(["Public article", "service.invalid:80", undefined]);
  });
});

const SVG = [
  '<svg viewBox="0 0 640 240"><defs>',
  '<marker id="a" viewBox="0 0 8 6" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">',
  '<polygon points="0 0,8 3,0 6" fill="var(--d-muted)"/></marker>',
  '<linearGradient id="g" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="var(--d-accent-tint)"/></linearGradient>',
  '<clipPath id="c"><rect x="40" y="80" width="140" height="56" rx="6"/></clipPath></defs>',
  '<path d="M 180 108 L 280 108 Q 288 108 288 116 L 288 140 L 420 140" fill="none" stroke="var(--d-muted)" marker-end="url(#a)"/>',
  '<rect x="200" y="88" width="60" height="16" rx="2" fill="var(--d-paper)"/>',
  '<text x="230" y="100" text-anchor="middle" font-size="11">请求</text>',
  '<g transform="translate(40,80)"><rect x="0" y="0" width="140" height="56" rx="6" fill="url(#g)" stroke="var(--d-accent)"/>',
  '<text x="70" y="24" text-anchor="middle" font-size="13"><tspan x="70" dy="0">订单创建</tspan><tspan x="70" dy="18">Web</tspan></text></g>',
  '<rect x="420" y="112" width="160" height="56" rx="6" fill="var(--d-paper)" stroke="var(--d-ink)"/>',
  '<text x="500" y="144" text-anchor="middle" font-size="13">支付确认</text></svg>',
].join("");

describe("diagram validator, CSP pinning, and standalone script parity", () => {
  it("pins bridge SHA-256 CSP, wraps docs, and normalizes titles", () => {
    const sha = createHash("sha256").update(BRIDGE, "utf8").digest("base64");
    expect([
      BRIDGE_SHA, HTML_DIAGRAM_CSP.includes(`script-src 'sha256-${sha}'`),
      HTML_DIAGRAM_CSP.includes("sandbox allow-scripts"),
      HTML_DIAGRAM_BROWSER_CSP.includes(`script-src 'sha256-${sha}'`),
      HTML_DIAGRAM_BROWSER_CSP.includes("frame-src about:"),
    ]).toEqual([sha, true, true, true, true]);
    expect(HTML_DIAGRAM_CSP).not.toMatch(/allow-forms|allow-same-origin|script-src[^;]*unsafe-inline/);

    const wrapped = wrapInlineDiagramDocument({ title: "订单流程", svg: SVG, motion: "none" });
    const bDoc = htmlDiagramBrowserDocument(wrapped, "订单流程.html");
    expect([
      wrapped.match(/<!doctype html>/gi)?.length, wrapped.includes(`<script>${BRIDGE}</script>`),
      wrapped.includes('<div class="kulo-diagram-controls"'),
      bDoc.includes('sandbox="allow-scripts"'), bDoc.includes("allow-forms"), bDoc.includes("color-scheme:light dark"),
    ]).toEqual([1, true, false, true, false, true]);

    const longD = diagramDisplayName("甲".repeat(200));
    expect([
      diagramDisplayName("订单状态流转图"), diagramDisplayName("系统架构/v2.html"),
      diagramTitleFromName("订单状态流转图.html"), longD.endsWith(".html"), Array.from(longD).length <= 125,
    ]).toEqual(["订单状态流转图.html", "系统架构 v2.html", "订单状态流转图", true, true]);
  });

  it.each([
    `<title><style><!--</style><a href="${ET}">x</a><img src="${ET}/x" onerror="alert(1)">--></style></title>`,
    "<script>alert(1)</script>",
    '<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
    `<a href="${ET}"><rect x="1" y="1" width="8" height="4"/></a>`,
    `<image href="${ET}/a.png" width="5" height="5"/>`,
    '<rect x="1" y="1" width="8" height="4" onload="alert(1)"/>',
    `<style>@\\69mport "${ET}/a.css";</style>`,
    "<style>body { display: none; }</style>",
    `<style>.x { fill: url(${ET}/x); }</style>`,
    '<animate attributeName="x" from="0" to="10" dur="1s"/>',
  ])("blocks L1 SVG XSS/mXSS/unsafe payload (%#)", (inner) => {
    const res = validateSvg(`<svg viewBox="0 0 320 200">${inner}</svg>`, { allowGeometryWarnings: true });
    expect([res.ok, res.errors.some((e) => e.level === "L1")]).toEqual([false, true]);
  });

  it("normalizes SVG tags/xlink and enforces geometry rules", () => {
    const res = validateSvg(
      SVG.replace("</svg>", '<use xlink:href="#c"/></svg>'),
      { title: "架构图", description: "描述" },
    );
    expect(res).toMatchObject({ ok: true, width: 640, height: 240 });
    for (const tok of ["<linearGradient ", "<clipPath ", 'href="#c"', 'role="img"', "<title id=", "<desc id="]) {
      expect(res.svg).toContain(tok);
    }
    expect(res.svg).not.toContain("xlink:href");

    const box = (x: number, y: number, w: number, h: number) =>
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="var(--d-paper)" stroke="var(--d-ink)"/>`;
    const val400 = (body: string, opts?: Parameters<typeof validateSvg>[1]) =>
      validateSvg(`<svg viewBox="0 0 400 200">${body}</svg>`, opts);
    const fixed = val400(box(330, 60, 90, 60), { title: "轻微越界" });
    expect([fixed.ok, fixed.autoFixed.length > 0, fixed.width > 400]).toEqual([true, true, true]);

    const overTxt = `${box(40, 60, 80, 56)}<text x="80" y="92" text-anchor="middle" font-size="14">`
      + "这是一段超级长的节点标题文字肯定溢出</text>";
    const clipMask = '<rect x="110" y="70" width="60" height="16" fill="var(--d-paper)"/>' + box(120, 50, 120, 60);
    for (const [body, code] of [
      [box(420, 60, 120, 60), "viewbox_overflow"],
      [clipMask, "mask_clipped_by_later_node"],
      [overTxt, "text_overflow_node"],
    ] as const) {
      const r = val400(body);
      expect([r.ok, r.errors.some((e) => e.code === code)], code).toEqual([false, true]);
    }
    expect(val400(overTxt, { allowGeometryWarnings: true }).ok).toBe(true);
  });

  it("keeps check-diagram.mjs synced, zero-external-import, and runnable", () => {
    const compiled = fs.readFileSync(path.resolve("packages/protocol/dist/diagram-validator.js"), "utf8");
    const script = path.resolve("packages/hub/skills/diagram-design/scripts/check-diagram.mjs");
    const actual = fs.readFileSync(script, "utf8");
    expect(actual).toBe(buildStandaloneDiagramCheckerSource(compiled));
    expect(actual).not.toMatch(/from\s+["'](?!node:)/);

    const rep = jp(useTempDir("kulo-chk-"), "report.html");
    const html = `<!doctype html><html><body>${SVG}</body></html>`;
    expect(extractInlineSvgsFromHtml(html)).toHaveLength(1);
    writeFile(rep, html);
    const out = execFileSync(process.execPath, [script, "--strict", rep], { encoding: "utf8" });
    expect(JSON.parse(out)).toMatchObject({ ok: true, results: [expect.objectContaining({ svgCount: 1, ok: true })] });
  });

  it("executes bridge step playback, theme sync, and reduced motion", () => {
    const stepSvg = '<svg viewBox="0 0 600 180"><g data-step="1"><rect x="20" y="50" width="140" height="60"/></g>'
      + '<g data-step="2"><rect x="220" y="50" width="140" height="60"/></g>'
      + '<g data-step="3"><rect x="420" y="50" width="140" height="60"/></g></svg>';
    const val = validateSvg(stepSvg, { title: "分步演示", motion: "step" });
    expect([val.ok, val.stats.motionItems, val.svg?.includes('data-motion-item="true"')]).toEqual([true, 3, true]);

    const { document } = parseHTML(wrapInlineDiagramDocument({ title: "分步演示", svg: val.svg!, motion: "step" }));
    const root = document.getElementById("kulo-diagram-root")!;
    root.getBoundingClientRect = () => ({
      height: 240, width: 600, top: 0, left: 0, right: 600, bottom: 240, x: 0, y: 0, toJSON: () => ({}),
    });
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const posted: unknown[] = [];
    const parent = { postMessage: (m: unknown) => posted.push(m) };
    const win = {
      parent, matchMedia: () => ({ matches: false, addEventListener() {} }),
      addEventListener: (t: string, fn: (e: unknown) => void) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
    };
    const ctx = vm.createContext({
      window: win, document, requestAnimationFrame: (fn: () => void) => fn(), setTimeout, clearTimeout,
    });
    vm.runInContext(BRIDGE, ctx);

    const status = root.querySelector("[data-motion-status]")!;
    const ctrls = root.querySelector("[data-motion-controls]") as HTMLElement;
    const items = Array.from(root.querySelectorAll("[data-motion-item]"));
    const vis = () => items.map((e) => e.getAttribute("data-motion-visible"));
    const prev = ctrls.querySelector('[data-motion-action="prev"]') as HTMLButtonElement;
    const next = ctrls.querySelector('[data-motion-action="next"]') as HTMLButtonElement;
    const theme = (t: string, rm: boolean, locale: string) => {
      const data = { type: "kulo:diagram-theme", theme: t, reduceMotion: rm, expanded: false, locale, vars: DARK_VARS };
      for (const fn of listeners.get("message") ?? []) fn({ source: parent, data });
    };

    expect([status.textContent, next.disabled, vis()]).toEqual(["第 3 / 3 步", true, ["true", "true", "true"]]);
    prev.click();
    prev.click();
    expect([status.textContent, vis()]).toEqual(["第 1 / 3 步", ["true", "false", "false"]]);
    next.click();
    expect([status.textContent, vis()]).toEqual(["第 2 / 3 步", ["true", "true", "false"]]);

    theme("dark", false, "en");
    expect([
      document.documentElement.dataset.theme, document.documentElement.style.getPropertyValue("--d-paper"),
      status.textContent, prev.textContent, vis(),
    ]).toEqual(["dark", DARK_VARS["--d-paper"], "Step 2 / 3", "Prev", ["true", "true", "false"]]);
    theme("dark", true, "zh");
    expect([document.documentElement.dataset.reduceMotion, ctrls.hidden, root.classList.contains("motion-ready"), vis()])
      .toEqual(["true", true, false, ["true", "true", "true"]]);
    theme("light", false, "zh");
    expect([
      ctrls.hidden, root.classList.contains("motion-ready"),
      posted.some((m) => (m as { type?: string })?.type === "kulo:diagram-ready"),
    ]).toEqual([false, true, true]);
  });
});

describe("Hub inline diagram publication, CSP, privacy, and isolation", () => {
  beforeEach(() => {
    const ex = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  });
  const diagHub = (respond: ScriptedFn, http = false) =>
    createHubFixture({ prefix: "kulo-diag-", provider: "diagram-test", enableLocalEnv: true, http, respond });
  const isDiag = (p: unknown) => typeof p === "object" && p !== null && "asset" in p
    && (p as { asset?: ChatAttachment }).asset?.presentation === "diagram";

  it("publishes inline diagram, isolates files, serves CSP, and hides from Settings", async () => {
    let step = 0;
    const f = await diagHub(() => {
      step += 1;
      if (step === 1) return toolTurn("kulo_skill_read", { id: "diagram-design" });
      if (step === 2) {
        return fauxAssistantMessage([
          fauxText("先说结论：订单流向支付确认。"),
          fauxToolCall(DIAG, {
            title: "订单状态流转图", svg: SVG, fallback_text: "订单创建 -> 支付确认（两阶段状态机摘要）",
            caption: "主链路状态示意", motion: "none",
          }),
        ], { stopReason: "toolUse" });
      }
      return textTurn("如图所示。");
    }, true);
    const topic = await f.hub.createTopic("架构讨论");
    await sendAndWait(f.hub, "画流转图", { topicId: topic.id });

    const msgs = (await f.hub.getTopicView(topic.id)).messages.filter((m) => m.role === "assistant");
    const dMsg = msgs.find((m) => m.parts?.some(isDiag));
    expect([Boolean(dMsg?.responseId), msgs.filter((m) => m.responseId === dMsg!.responseId).length >= 2])
      .toEqual([true, true]);
    const part = dMsg!.parts!.find(isDiag) as {
      assetId: string; asset: ChatAttachment; fallbackText?: string; caption?: string;
    };
    expect(part.asset).toMatchObject({
      name: "订单状态流转图.html", presentation: "diagram", diagramMotion: "none", width: 640, height: 240,
    });
    expect([
      part.fallbackText, part.caption,
      (await f.hub.listTopicFiles(topic.id)).items.some((i) => i.asset.id === part.assetId),
      (await f.hub.searchConversations({ query: "两阶段状态机摘要", topicId: topic.id })).items.length > 0,
    ]).toEqual(["订单创建 -> 支付确认（两阶段状态机摘要）", "主链路状态示意", false, true]);

    const prev = await f.api!.get(`/api/uploads/${part.assetId}/preview`);
    expect([prev.status, prev.headers.get(CSP_H), prev.text.match(/<!doctype html>/gi)?.length, prev.text.includes("订单创建")])
      .toEqual([200, HTML_DIAGRAM_CSP, 1, true]);
    const view = await f.api!.get(`/api/uploads/${part.assetId}/view`);
    expect([view.status, view.headers.get(CSP_H), view.text.includes('sandbox="allow-scripts"'), view.text.includes("allow-forms")])
      .toEqual([200, HTML_DIAGRAM_BROWSER_CSP, true, false]);
    const spoof = await f.api!.request("POST", "/api/uploads?name=evil.html&presentation=diagram", {
      headers: { "content-type": "text/html" }, binary: bf("<!doctype html><script>alert(1)</script>"),
    });
    expect(spoof.status).toBe(400);

    const before = f.scripted!.calls.length;
    const sCtx = {
      module: "connections" as const, hasUnsavedChanges: false,
      appearance: "light" as const, clientId: "diag-set",
    };
    f.hub.settingsAssistant.updateContext(sCtx);
    await f.hub.settingsAssistant.send("查看设置", sCtx, "diag-set-msg");
    await waitFor(async () =>
      !(await f.hub.settingsAssistant.getSnapshot()).live.busy && f.scripted!.calls.length > before,
    );
    const sReq = f.scripted!.calls.at(-1)!.ctx;
    expect([(sReq.tools ?? []).map((t) => t.name).includes(DIAG), extractSkillCatalog(sReq).includes("diagram-design")])
      .toEqual([false, false]);
  });

  it("redacts secrets, blocks malformed SVG, and adds offset=0 diagramSummary", async () => {
    const secret = "sk-ant-api03-SUPERSECRET1234567890ABCDEF";
    let step = 0;
    const f = await diagHub(() => {
      step += 1;
      if (step === 1) return toolTurn("tool_search", { query: DIAG, limit: 3 });
      if (step === 2) {
        return toolTurn(DIAG, {
          title: "非法", svg: '<svg viewBox="0 0 400 200"><script>alert(1)</script></svg>', fallback_text: "bad",
        });
      }
      if (step === 3) {
        return toolTurn(DIAG, {
          title: "脱敏图", svg: SVG.replace("订单创建", `Key ${secret}`), fallback_text: `密钥 ${secret}`,
        });
      }
      return textTurn("已修正。");
    });
    const topic = await f.hub.createTopic("脱敏检查");
    await sendAndWait(f.hub, "画图", { topicId: topic.id });

    const diagrams = (await f.hub.getTopicView(topic.id)).messages.flatMap((m) => (m.parts ?? []).filter(isDiag));
    expect(diagrams).toHaveLength(1);
    const part = diagrams[0] as { assetId: string; fallbackText?: string };
    const stored = f.hub.uploads.readUploadBytes(f.hub.uploads.getUpload(part.assetId)!).toString("utf8");
    expect([part.fallbackText?.includes(secret), stored.includes(secret)]).toEqual([false, false]);

    const up = new KuloUploadStore(useTempDir("kulo-insp-diag-"));
    const html = `<!doctype html><html><body><h1>报告</h1>${SVG}<p>尾</p></body></html>`;
    const att = up.saveUpload({ name: "report.html", mimeType: "text/html", bytes: bf(html) });
    const d0 = inspectAssetContent({ assetId: att.id, offset: 0, limit: 40 }, up).details as Record<string, unknown>;
    expect(d0).toMatchObject({ text: html.slice(0, 40), nextOffset: 40, diagramSummary: { svgCount: 1, passed: 1 } });
    const d1 = inspectAssetContent({ assetId: att.id, offset: 40, limit: 40 }, up).details as Record<string, unknown>;
    expect([d1.text, d1.diagramSummary]).toEqual([html.slice(40, 80), undefined]);
  });
});

function richForm(): UiCardInput {
  const c = form(F_TTL);
  c.actions.push({ id: "cancel", label: "取消", kind: "cancel" });
  c.spec.elements.card!.children = ["name", "count", "choice", "submit", "cancel"];
  c.spec.elements.count = { type: "NumberField", props: { field: "count", label: "数量", min: 1, max: 5 } };
  c.spec.elements.choice = {
    type: "Choice",
    props: { field: "choice", label: "方式", options: [{ value: "safe", label: "标准" }, { value: "fast", label: "快速" }] },
  };
  c.spec.elements.cancel = { type: "Button", props: { actionId: "cancel" } };
  c.spec.state = { values: { count: 1, choice: "safe" } };
  return c;
}

type CardSnap = Awaited<ReturnType<KuloUiCards["show"]>>;

async function openCards(
  storage: Storage = new MemoryStorage(),
  opts: Pick<KuloUiCardsOptions, "validateAssetReferences"> = {},
) {
  const scripted = createScriptedModels({ modelId: "ui-model", fallback: () => textTurn("已收到。") });
  const registry = createRegistry();
  let cards!: KuloUiCards;
  const ext = createContentToolsExtension({
    get: () => cards,
    scope: (a) => ({ conversationId: Number(a.conversationId), callId: a.callId, topicId: "root" }),
  });
  registry.install(ext);
  const harness = await Harness.open(storage, { models: scripted.models, registry, identity: { attribution: null } }, BG);
  const close = autoCleanup(() => harness.close(BG));
  const conv = await harness.root(BG, {
    agent: { model: { provider: "openai", modelId: "ui-model" }, extensions: [ext], thinkingLevel: "off" },
  });
  cards = new KuloUiCards({ harness, ...opts });
  const src = (callId: string) => ({ conversationId: Number(conv.id), callId, topicId: "root" });
  const show = (id: string, inp = form(F_TTL)) => cards.show(inp, src(id));
  const upd = (inp: UiCardInput & { cardId: string; revision: number }, id: string) => cards.update(inp, src(id));
  const sub = (inp: UiActionInput, id = "d") => cards.submit(inp, src(id));
  const cmd = (c: CardSnap, cid = "c1", extra: Partial<UiActionInput> = {}): UiActionInput => ({
    cardId: c.cardId, revision: c.revision, actionId: c.actions.find((a) => a.kind === "submit")!.id,
    values: { name: "示例" }, commandId: cid, ...extra,
  });
  const entries = async () => (await conv.entries({ order: "ascending" }, 100, undefined, BG)).items;
  const pubs = async () => (await entries()).filter(ContentPublicationEntry.is);
  const doc = () => harness.snapshot(UiCardsDoc, BG);
  return { cards, harness, conv, scripted, src, show, upd, sub, cmd, entries, pubs, doc, close };
}

describe("durable generative UI cards & closed catalog", () => {
  it("handles invitations, show/update CAS, asset validation, Hub isolation, and SQLite reopen", async () => {
    const f = await openCards();
    const inv = f.src("invite");
    await f.cards.showDeviceInvitation("hub-a", "书房", inv);
    await f.cards.showDeviceInvitation("hub-a", "更名", inv);
    await rejC(f.cards.showDeviceInvitation("hub-b", "他", inv), "ui_call_conflict");
    await rejC(f.cards.show(form(), inv), "ui_call_conflict");
    expect((await f.pubs())[0]!.data.parts).toEqual([
      { type: "device-invitation", partId: expect.any(String), hubId: "hub-a", hubName: "书房" },
    ]);

    const c1 = await f.show("s1");
    expect(c1.actions[0]!.id).toMatch(/^uia_/);
    expect([c1.spec.elements.submit!.props.actionId, UiCardSnapshotSchema.safeParse(c1).success, await f.show("s1")])
      .toEqual([c1.actions[0]!.id, true, c1]);
    await rejC(f.show("s1", form("不同")), "ui_call_conflict");
    expect((await f.pubs())[1]!.data.parts[0]).toMatchObject({ type: "ui", cardId: c1.cardId, fallbackText: c1.title });

    const up = { ...form("新方案"), cardId: c1.cardId, revision: c1.revision };
    const c2 = await f.upd(up, "u1");
    expect(c2).toMatchObject({ revision: 2, title: "新方案", sourceEntryId: c1.sourceEntryId });
    expect([await f.upd(up, "u1"), (await f.pubs()).length]).toEqual([c2, 2]);
    await rej(f.upd(up, "stale"), { status: 409, card: c2 });

    const allowed = new Set<string>();
    const val = vi.fn<NonNullable<KuloUiCardsOptions["validateAssetReferences"]>>((spec) => {
      for (const el of Object.values(spec.elements)) {
        if (el.type === "Media" && !allowed.has(String(el.props.assetId))) {
          throw new UiCardError("ui_asset_reference_denied", "不可用", 403);
        }
      }
    });
    const g = await openCards(new MemoryStorage(), { validateAssetReferences: val });
    const inp = form(F_TTL);
    inp.spec.elements.media = { type: "Media", props: { assetId: "draft-1" } };
    inp.spec.elements.card!.children!.push("media");
    await rejS(g.show("sa", inp), 403);
    expect(await g.pubs()).toHaveLength(0);
    allowed.add("draft-1");
    const mc = await g.show("sa", inp);
    expect(val).toHaveBeenLastCalledWith(mc.spec, g.src("sa"));
    const mUp = { ...inp, title: "更新", cardId: mc.cardId, revision: mc.revision };
    const mc2 = await g.upd(mUp, "ua");
    allowed.clear();
    const calls = val.mock.calls.length;
    expect([await g.show("sa", inp), await g.upd(mUp, "ua"), val.mock.calls.length]).toEqual([mc, mc2, calls]);
    await rejS(g.upd({ ...inp, cardId: mc.cardId, revision: mc2.revision }, "u2"), 403);
    expect(await g.cards.get(mc.cardId)).toEqual(mc2);

    const [h1, h2] = [await openCards(), await openCards()];
    const [old, cur] = [await h1.show("call_0"), await h2.show("call_0")];
    expect(old.cardId).not.toBe(cur.cardId);
    expect(old.actions.map((a) => a.id)).not.toEqual(cur.actions.map((a) => a.id));
    await rej(h2.sub(h2.cmd(old), "old"), { code: "ui_card_not_found", status: 404 });

    await h1.harness.commit(async (tx) => void delete (await tx.doc(UiCardsDoc)).namespace, BG);
    expect([await h1.show("call_0"), (await h1.doc())!.namespace]).toEqual([old, undefined]);
    const nxt = await h1.show("call_1");
    expect([(await h1.doc())!.namespace, await h1.show("call_0"), await h1.show("call_1")])
      .toEqual([expect.any(String), old, nxt]);

    const db = jp(useTempDir("kulo-ui-"), "state.sqlite");
    const s1 = await openCards(await openNodeSqliteStorage(db));
    const card = await s1.show("show");
    const ns = (await s1.doc())!.namespace;
    const sInp = s1.cmd(card);
    const rec = await s1.sub(sInp, "dev");
    await s1.conv.waitForIdle(BG);
    await s1.close();
    const s2 = await openCards(await openNodeSqliteStorage(db));
    expect([(await s2.doc())!.namespace, await s2.cards.get(card.cardId), await s2.show("show"), await s2.sub(sInp, "re")])
      .toEqual([ns, rec.card, card, { ...rec, deduplicated: true }]);
    await rejS(s2.sub({ ...sInp, revision: rec.revision, commandId: "after" }, "n"), 409);
  });

  it("handles atomic submit, validation, cancel, marker safety, >256 receipts, rollback & tools", async () => {
    const f = await openCards();
    const card = await f.show("show");
    const inp = f.cmd(card);
    const raced = await Promise.allSettled([f.sub(inp, "a"), f.sub({ ...inp, commandId: "c2" }, "b")]);
    expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(raced.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    expect(await f.sub(inp, "r"))
      .toMatchObject({ status: "submitted", revision: 2, deduplicated: true, card: { committedState: inp.values } });
    await rejC(f.sub({ ...inp, values: { name: "x" } }, "r"), "ui_command_conflict");
    await rejS(f.sub({ ...inp, revision: 2, commandId: "c3" }, "r"), 409);
    await f.conv.waitForIdle(BG);
    const items = await f.entries();
    expect([items.filter(UiActionEntry.is).length, items.filter((e) => UserEntry.is(e) || KuloUserEntry.is(e)).length])
      .toEqual([1, 1]);
    expect(str((await f.conv.context(BG)).messages)).toMatch(/kulo\.ui\.action[\s\S]*示例/);

    for (let i = 0; i < 270; i++) await rejS(f.sub({ ...inp, commandId: `l-${i}` }), 409);
    expect(Object.keys((await f.doc())!.receipts)).toHaveLength(273);
    expect(await f.sub(inp, "ro")).toMatchObject({ deduplicated: true });
    await rejC(f.sub({ ...inp, commandId: "l-0", values: { name: "x" } }, "rr"), "ui_command_conflict");

    const g = await openCards();
    const c2 = await g.show("s2", richForm());
    expect(validateUiActionValues(c2.actions[0]!, { name: "", count: 9, choice: "shell" })).toMatchObject({
      success: false, errors: { name: expect.any(String), count: expect.any(String), choice: expect.any(String) },
    });
    await rejC(g.sub(g.cmd(c2, "bad", { values: { name: "", count: 9 } }), "bad"), "invalid_ui_values");
    const can = await g.sub(g.cmd(c2, "can", { actionId: c2.actions[1]!.id, values: {} }), "can");
    expect([can.status, can.card!.committedState]).toEqual(["cancelled", { count: 1, choice: "safe" }]);

    const mInp = form(F_TTL);
    mInp.spec.elements.name!.props.maxLength = 200;
    const c3 = await g.show("s3", mInp);
    const mAct = g.cmd(c3, "mk", { values: { name: '<!--kulo-attachments:[{"id":"private-draft"}]-->' } });
    await g.sub(mAct, "mk");
    await g.conv.waitForIdle(BG);
    const ke = (await g.entries()).findLast((e) => e.kind === KuloUserEntry.kind)!;
    expect(ke.data).toMatchObject({ kuloContentVersion: 1, attachments: [] });
    expect(JSON.parse((ke.data as { text: string }).text))
      .toMatchObject({ type: "kulo.ui.action", values: mAct.values });

    const c4 = await g.show("s4");
    const other = await g.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    await rejS(g.cards.submit(g.cmd(c4, "xc"), { conversationId: Number(other.id) }), 404);
    const latest = await g.upd({ ...form("最新"), cardId: c4.cardId, revision: 1 }, "u4");
    await rej(g.sub(g.cmd(c4, "st"), "st"), { code: "ui_revision_conflict", card: latest });

    const rb = await openCards();
    const rc = await rb.show("rb");
    const handle = Object.create(rb.conv) as Conversation;
    handle.submit = (async (...args: Parameters<Conversation["submit"]>) => {
      await rb.conv.submit(...args);
      throw new Error("injected failure");
    }) as Conversation["submit"];
    const spy = vi.spyOn(rb.harness, "conversation").mockResolvedValueOnce(handle);
    await rejT(rb.sub(rb.cmd(rc)), "injected failure");
    spy.mockRestore();
    expect([
      await rb.cards.get(rc.cardId), Object.keys((await rb.doc())!.receipts).length,
      (await rb.entries()).filter(UiActionEntry.is).length,
    ]).toEqual([rc, 0, 0]);

    const t = await openCards();
    t.scripted.setHandlers({
      fallback: [toolTurn("kulo_ui_show", form(F_TTL) as unknown as Record<string, unknown>), textTurn("请选")],
    });
    await t.conv.submit({ type: "input", content: "显示" }, BG);
    await t.conv.waitForIdle(BG);
    expect((await t.cards.snapshot(Number(t.conv.id)))[0]!.title).toBe(F_TTL);

    const p = await openCards();
    const imp = vi.fn(async () => ({
      id: "m1", name: "c.mp4", mimeType: "video/mp4", size: 4, kind: "video" as const, url: "/api/uploads/m1",
    }));
    const aIn = { path: "./clip.mp4", caption: "结果" };
    const [a1, a2] = await Promise.all([
      p.cards.publishAsset(aIn, p.src("p1"), imp), p.cards.publishAsset(aIn, p.src("p1"), imp),
    ]);
    expect([a1, imp.mock.calls.length]).toEqual([a2, 1]);
    await p.show("after");
    await p.cards.publishAsset(aIn, p.src("p1"), imp);
    expect(imp).toHaveBeenCalledTimes(1);
    await rejC(p.cards.publishAsset({ path: "other.mp4" }, p.src("p1"), imp), "ui_call_conflict");
    expect((await p.pubs()).map((e) => e.data.parts[0]!.type)).toEqual(["video", "ui"]);
  });

  const set = Object.assign;
  it.each<[string, (e: UiCardInput["spec"]["elements"], i: UiCardInput) => unknown]>([
    ["button URL", (e) => set(e.submit!.props, { url: ET })],
    ["inline event", (e) => set(e.submit!, { on: { press: { action: "sh" } } })],
    ["proto field", (e) => set(e.name!.props, { field: "constructor" })],
    ["slash field", (e) => set(e.name!.props, { field: "user/name" })],
    ["bad type", (e) => set(e.name!, { type: "iframe" })],
    ["action tool", (_e, i) => set(i.actions[0]!, { tool: "bash" })],
    ["cycle", (e) => e.card!.children!.push("card")],
    ["orphan", (e) => set(e, { orphan: { type: "Text", props: { text: "x" } } })],
    ["big table", (e) => set(e, {
      name: { type: "Table", props: { columns: [{ key: "v", label: "v" }], rows: Array.from({ length: 101 }, () => ({ v: "x" })) } },
    })],
    ["deep tree", (e, i) => {
      for (let d = 0; d < 9; d++) e[`d${d}`] = { type: "Stack", props: {}, children: [d === 8 ? "card" : `d${d + 1}`] };
      i.spec.root = "d0";
    }],
  ])("rejects unsafe/malformed catalog (%s)", (_name, mutate) => {
    const input = form();
    mutate(input.spec.elements, input);
    expect(() => validateUiCardInput(input)).toThrow();
  });
});
