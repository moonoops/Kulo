import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "./helpers/react-harness";

const origin = "https://kulo.test";
const rootUrl = `${origin}/`;
const marker = `${origin}/.kulo-offline-ready`;
const source = fs.readFileSync(new URL("../public/kulo-offline.js", import.meta.url), "utf8");
const shell = (v: number) => `<!doctype html><html><head><link rel="stylesheet" href="/assets/index-v${v}.css"></head>`
  + `<body><div id="root"></div><script type="module" src="/assets/index-v${v}.js"></script></body></html>`;
const resp = (body: string, type = "text/html", status = 200) =>
  new Response(body, { status, headers: { "Content-Type": type, "Content-Security-Policy": "default-src 'self'" } });
const keyOf = (r: string | Request) => (typeof r === "string" ? new URL(r, rootUrl).href : r.url);
type Ev = { request?: { url: string; method: string; mode: string }; respondWith?: (v: Promise<Response>) => void; waitUntil?: (v: Promise<unknown>) => void };

function worker() {
  const rows = new Map<string, Map<string, Response>>();
  const caches = { rows, rejectPut: false, keys: async () => [...rows.keys()], delete: async (n: string) => rows.delete(n),
    open: async (n: string) => {
      const m = rows.get(n) ?? rows.set(n, new Map()).get(n)!;
      return { match: async (r: string | Request) => m.get(keyOf(r))?.clone(),
        put: async (r: string | Request, v: Response) => {
          if (caches.rejectPut) throw new Error("full");
          m.set(keyOf(r), v.clone());
        },
      };
    }, match: async (r: string | Request, o?: { cacheName?: string }) => {
      const k = keyOf(r);
      const list = o?.cacheName ? [rows.get(o.cacheName)] : [...rows.values()];
      return list.find((m) => m?.has(k))?.get(k)?.clone();
    },
  };
  let [ver, off] = [1, false];
  const [routes, on] = [new Map<string, () => Response | Promise<Response>>(), new Map<string, (e: Ev) => void>()];
  const [warn, skip, claim] = [vi.fn(), vi.fn(async () => {}), vi.fn(async () => {})];
  const fetch = vi.fn(async (req: Request) => {
    if (off) throw new TypeError("offline");
    if (routes.has(req.url)) return routes.get(req.url)!();
    if (req.url === rootUrl) return resp(shell(ver));
    if (new URL(req.url).pathname.startsWith("/assets/")) return resp("public build", req.url.endsWith(".css") ? "text/css" : "text/javascript");
    throw new Error("unexpected URL");
  });
  vm.runInNewContext(source, {
    self: { location: { origin }, addEventListener: (t: string, fn: (e: Ev) => void) => on.set(t, fn), skipWaiting: skip, clients: { claim } },
    caches, fetch, Request, Response, Headers, URL, AbortController, Uint8Array, TextEncoder,
    crypto: webcrypto, setTimeout, clearTimeout, console: { warn }, });
  const step = async (t: string) => {
    const p: Promise<unknown>[] = [];
    on.get(t)!({ waitUntil: (v) => p.push(v) });
    await Promise.all(p);
  };
  const req = (path: string, o: { mode?: string; method?: string } = {}) => {
    let out: Promise<Response> | undefined;
    on.get("fetch")!({ request: { url: new URL(path, rootUrl).href, method: o.method ?? "GET", mode: o.mode ?? "navigate" },
      respondWith: (v) => {
        out = v;
      },
    });
    return out;
  };
  return { caches, fetch, routes, warn, skip, claim, step, req,
    text: async (p: string, o?: { mode?: string; method?: string }) => (await req(p, o)!).text(),
    done: () => [...rows.keys()].filter((n) => n.startsWith("kulo-offline-shell-v1-") && rows.get(n)?.has(marker)),
    setVer: (v: number) => {
      ver = v;
    }, setOff: (v: boolean) => {
      off = v;
    },
  };
}

describe("offline application shell", () => {
  it("installs public shell with CSP, omits credentials, and strips query tokens", async () => {
    const w = worker();
    await w.step("install");
    await w.step("activate");
    const names = w.done();
    const cached = await w.caches.match(rootUrl, { cacheName: names[0] });
    expect([w.skip.mock.calls.length, w.claim.mock.calls.length, names.length, await cached!.text(), cached!.headers.get("Content-Security-Policy")]).toEqual([1, 1, 1, shell(1), "default-src 'self'"]);
    expect([...w.caches.rows.get(names[0]!)!.keys()].sort()).toEqual([marker, rootUrl, `${origin}/assets/index-v1.css`, `${origin}/assets/index-v1.js`].sort());
    for (const [r] of w.fetch.mock.calls) expect([r.credentials, new URL(r.url).search, r.headers.has("Authorization")]).toEqual(["omit", "", false]);
    w.fetch.mockClear();
    expect([await w.text("/?token=secret&topic=root"), w.fetch.mock.calls[0]![0].url]).toEqual([shell(1), rootUrl]);
    w.setOff(true);
    expect([await w.text("/index.html?token=secret"), [...w.caches.rows.values()].flatMap((m) => [...m.keys()]).every((k) => !new URL(k).search)]).toEqual([shell(1), true]);
  });

  it.each(["/api/voice", "/api/uploads/a", "/api/oauth/callback?code=c", "/ws/client", "/private/r.html", "/assets/p.js?token=t", "https://other.test/assets/i.js"])("ignores private/foreign %s", (path) => {
    const w = worker();
    expect([w.req(path, { mode: path.includes(".js") ? "cors" : "navigate" }), w.req(path, { method: "POST" }), w.fetch.mock.calls.length]).toEqual([undefined, undefined, 0]);
  });

  it("keeps previous shell on failed/in-flight update and retains at most two completed versions", async () => {
    const w = worker();
    await w.caches.open("unrelated");
    await w.step("install");
    w.setVer(2);
    w.routes.set(`${origin}/assets/index-v2.js`, () => resp("missing", "text/html", 404));
    expect([await w.text("/"), w.done().length, w.warn.mock.calls.length > 0]).toEqual([shell(1), 1, true]);
    w.setOff(true);
    expect([await w.text("/"), await w.text("/assets/index-v1.js", { mode: "cors" })]).toEqual([shell(1), "public build"]);
    w.setOff(false);
    const [entered, gate] = [deferred<void>(), deferred<void>()];
    w.routes.set(`${origin}/assets/index-v2.js`, async () => {
      entered.resolve();
      await gate.promise;
      return resp("v2", "text/javascript");
    });
    const updating = w.req("/")!;
    await entered.promise;
    w.setOff(true);
    expect(await w.text("/")).toBe(shell(1));
    w.setOff(false);
    gate.resolve();
    expect(await (await updating).text()).toBe(shell(2));
    w.setVer(3);
    w.routes.clear();
    await w.req("/");
    w.setOff(true);
    expect([w.done().length, w.caches.rows.has("unrelated"), await w.text("/")]).toEqual([2, true, shell(3)]);
  });

  it("handles auth pages, 401 rejections, cache-put failures, and incomplete first install", async () => {
    const w = worker();
    await w.step("install");
    w.routes.set(rootUrl, () => resp("<html><form>Auth required</form></html>"));
    expect(await w.text("/")).toContain("Auth required");
    w.setOff(true);
    expect(await w.text("/")).toBe(shell(1));
    w.setOff(false);
    w.routes.set(rootUrl, () => resp("Access denied", "text/plain", 401));
    const rej = await w.req("/")!;
    expect([rej.status, await rej.text()]).toEqual([401, "Access denied"]);

    const [w2, w3] = [worker(), worker()];
    w2.caches.rejectPut = true;
    expect([await w2.text("/"), w2.done().length, w2.warn.mock.calls.length > 0]).toEqual([shell(1), 0, true]);
    w3.routes.set(`${origin}/assets/index-v1.css`, () => resp("missing", "text/plain", 404));
    await expect(w3.step("install")).rejects.toThrow("entry asset");
    expect([w3.skip.mock.calls.length, w3.done().length]).toEqual([0, 0]);
  });
});
