/* Cache only the static application shell; API responses and authentication stay on the network. */
const PREFIX = "kulo-offline-shell-v1-";
const ROOT = new URL("/", self.location.origin).href;
const READY = new URL("/.kulo-offline-ready", self.location.origin).href;
const ASSET_RE = /^\/assets\/[A-Za-z0-9._-]+\.(?:js|css|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|mp3|wav|m4a|mp4|webm)$/i;
const STRIP = ["set-cookie", "set-cookie2", "authorization", "proxy-authorization", "www-authenticate", "proxy-authenticate", "authentication-info"];
const pending = new Set();
const preps = new Map();
class InvalidShellError extends Error {}
let latestCommit = 0;
const warn = (m, e) => console.warn(`[KuloOffline] ${m}`, e);
const isHtml = (r) => Boolean(r.headers.get("content-type")?.includes("text/html"));
const assetUrl = (v) => {
  const u = new URL(v, ROOT);
  return u.origin === self.location.origin && !u.search && !u.hash && ASSET_RE.test(u.pathname) ? u.href : undefined;
};
async function publicFetch(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try { return await fetch(new Request(url, { credentials: "omit", redirect: "error", cache: "no-cache", signal: ctrl.signal })); }
  finally { clearTimeout(timer); }
}
async function completeShells() {
  const shells = await Promise.all((await caches.keys()).filter((n) => n.startsWith(PREFIX)).map(async (name) => {
    const marker = await caches.match(READY, { cacheName: name });
    if (!marker) return undefined;
    const { committedAt } = await marker.json();
    if (typeof committedAt !== "number") throw new Error("Invalid offline shell marker");
    return { name, committedAt };
  }));
  return shells.filter(Boolean).sort((a, b) => b.committedAt - a.committedAt);
}
async function cachedInShells(url, shells) {
  for (const s of shells ?? (await completeShells())) {
    const hit = await caches.match(url, { cacheName: s.name });
    if (hit) return hit;
  }
}
async function pruneShells() {
  const keep = new Set((await completeShells()).slice(0, 2).map((s) => s.name));
  for (const n of await caches.keys()) if (n.startsWith(PREFIX) && !keep.has(n) && !pending.has(n)) await caches.delete(n);
}
function entryAssets(html) {
  if (!/<div\b[^>]*\bid=["']root["']/i.test(html)) throw new InvalidShellError("Response is not the Kulo application shell");
  const urls = new Set();
  for (const [, tag, attrs] of html.matchAll(/<(script|link)\b([^>]*)>/gi)) {
    if (tag.toLowerCase() === "link" && !/\brel=["'](?:stylesheet|modulepreload)["']/i.test(attrs)) continue;
    const src = attrs.match(/\b(?:src|href)=["']([^"']+)["']/i)?.[1];
    if (!src) continue;
    const url = assetUrl(src);
    if (!url || !/\.(?:js|css)$/.test(new URL(url).pathname)) throw new InvalidShellError("Application entry is not a public build asset");
    urls.add(url);
  }
  if (![...urls].some((u) => u.endsWith(".js"))) throw new InvalidShellError("Application shell has no JavaScript entry");
  return [...urls];
}
async function prepareShell(res) {
  if (!res.ok || !isHtml(res)) throw new InvalidShellError("Application shell is unavailable");
  const html = await res.text();
  const entries = entryAssets(html);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html)));
  const name = PREFIX + Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
  if (preps.has(name)) return preps.get(name);
  const work = (async () => {
    pending.add(name);
    const wasComplete = Boolean(await caches.match(READY, { cacheName: name }));
    try {
      const cache = await caches.open(name);
      await Promise.all(entries.map(async (url) => {
        if (await cache.match(url)) return;
        const asset = await publicFetch(url);
        if (!asset.ok || isHtml(asset)) throw new Error("Application entry asset is unavailable");
        await cache.put(url, asset);
      }));
      const headers = new Headers(res.headers);
      for (const h of STRIP) headers.delete(h);
      await cache.put(ROOT, new Response(html, { headers }));
      latestCommit = Math.max(Date.now(), latestCommit + 1);
      await cache.put(READY, new Response(JSON.stringify({ committedAt: latestCommit }), { headers: { "Content-Type": "application/json" } }));
      await pruneShells();
    } catch (err) {
      if (!wasComplete) await caches.delete(name);
      throw err;
    } finally { pending.delete(name); }
  })();
  preps.set(name, work);
  try { await work; } finally { preps.delete(name); }
}
async function rootNavigation() {
  let res;
  try { res = await publicFetch(ROOT); } catch (err) { return (await cachedInShells(ROOT)) ?? Promise.reject(err); }
  if (res.status >= 500) return (await cachedInShells(ROOT)) ?? res;
  if (res.ok) {
    try { await prepareShell(res.clone()); } catch (err) {
      warn("Unable to update the offline shell; keeping the previous complete version", err);
      return err instanceof InvalidShellError ? res : (await cachedInShells(ROOT)) ?? res;
    }
  }
  return res;
}
async function buildAsset(url) {
  const shells = await completeShells();
  const cached = await cachedInShells(url, shells);
  if (cached) return cached;
  const res = await publicFetch(url);
  if (res.ok && !isHtml(res) && shells[0]) {
    try { await (await caches.open(shells[0].name)).put(url, res.clone()); } catch (err) { warn("Unable to cache a public build asset", err); }
  }
  return res;
}
self.addEventListener("install", (e) => e.waitUntil(publicFetch(ROOT).then(prepareShell).then(() => self.skipWaiting()).catch((err) => {
  warn("Unable to prepare the offline shell", err);
  throw err;
})));
self.addEventListener("activate", (e) => e.waitUntil(pruneShells().catch((err) => warn("Unable to prune old offline shells", err)).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === "navigate" && (url.pathname === "/" || url.pathname === "/index.html")) e.respondWith(rootNavigation());
  else if (assetUrl(url.href)) e.respondWith(buildAsset(url.href));
});
