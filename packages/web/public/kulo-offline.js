/* Cache only the static application shell; API responses and authentication stay on the network. */
const SHELL_PREFIX = "kulo-offline-shell-v1-";
const ROOT_URL = new URL("/", self.location.origin).href;
const READY_URL = new URL("/.kulo-offline-ready", self.location.origin).href;
const KEEP_SHELLS = 2;
const ASSET_RE = /^\/assets\/[A-Za-z0-9._-]+\.(?:js|css|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|mp3|wav|m4a|mp4|webm)$/i;
const STRIP_HEADERS = ["set-cookie", "set-cookie2", "authorization", "proxy-authorization", "www-authenticate", "proxy-authenticate", "authentication-info"];
const pendingShells = new Set();
const preparations = new Map();
class InvalidShellError extends Error {}
let latestCommit = 0;

const warn = (msg, err) => console.warn(`[KuloOffline] ${msg}`, err);
const isHtml = (res) => Boolean(res.headers.get("content-type")?.includes("text/html"));
const assetUrl = (value) => {
  const url = new URL(value, ROOT_URL);
  return url.origin === self.location.origin && !url.search && !url.hash && ASSET_RE.test(url.pathname) ? url.href : undefined;
};

async function publicFetch(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try { return await fetch(new Request(url, { credentials: "omit", redirect: "error", cache: "no-cache", signal: ctrl.signal })); }
  finally { clearTimeout(timer); }
}

async function completeShells() {
  const names = (await caches.keys()).filter((n) => n.startsWith(SHELL_PREFIX));
  const shells = await Promise.all(names.map(async (name) => {
    const marker = await caches.match(READY_URL, { cacheName: name });
    if (!marker) return undefined;
    const { committedAt } = await marker.json();
    if (typeof committedAt !== "number") throw new Error("Invalid offline shell marker");
    return { name, committedAt };
  }));
  return shells.filter(Boolean).sort((a, b) => b.committedAt - a.committedAt);
}

async function cachedInShells(url, shells) {
  for (const s of shells ?? (await completeShells())) {
    const res = await caches.match(url, { cacheName: s.name });
    if (res) return res;
  }
  return undefined;
}

async function pruneShells() {
  const keep = new Set((await completeShells()).slice(0, KEEP_SHELLS).map((s) => s.name));
  for (const name of await caches.keys()) {
    if (name.startsWith(SHELL_PREFIX) && !keep.has(name) && !pendingShells.has(name)) await caches.delete(name);
  }
}

function entryAssets(html) {
  if (!/<div\b[^>]*\bid=["']root["']/i.test(html)) throw new InvalidShellError("Response is not the Kulo application shell");
  const urls = new Set();
  for (const m of html.matchAll(/<(script|link)\b([^>]*)>/gi)) {
    const attrs = m[2];
    if (m[1].toLowerCase() === "link" && !/\brel=["'](?:stylesheet|modulepreload)["']/i.test(attrs)) continue;
    const src = attrs.match(/\b(?:src|href)=["']([^"']+)["']/i)?.[1];
    if (!src) continue;
    const url = assetUrl(src);
    if (!url || !/\.(?:js|css)$/.test(new URL(url).pathname)) throw new InvalidShellError("Application entry is not a public build asset");
    urls.add(url);
  }
  if (![...urls].some((u) => u.endsWith(".js"))) throw new InvalidShellError("Application shell has no JavaScript entry");
  return [...urls];
}

async function prepareShell(response) {
  if (!response.ok || !isHtml(response)) throw new InvalidShellError("Application shell is unavailable");
  const html = await response.text();
  const entries = entryAssets(html);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html));
  const name = SHELL_PREFIX + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (preparations.has(name)) return preparations.get(name);
  const work = (async () => {
    pendingShells.add(name);
    const wasComplete = Boolean(await caches.match(READY_URL, { cacheName: name }));
    try {
      const cache = await caches.open(name);
      await Promise.all(entries.map(async (url) => {
        if (await cache.match(url)) return;
        const asset = await publicFetch(url);
        if (!asset.ok || isHtml(asset)) throw new Error("Application entry asset is unavailable");
        await cache.put(url, asset);
      }));
      const headers = new Headers(response.headers);
      for (const h of STRIP_HEADERS) headers.delete(h);
      await cache.put(ROOT_URL, new Response(html, { headers }));
      latestCommit = Math.max(Date.now(), latestCommit + 1);
      await cache.put(READY_URL, new Response(JSON.stringify({ committedAt: latestCommit }), { headers: { "Content-Type": "application/json" } }));
      await pruneShells();
    } catch (err) {
      if (!wasComplete) await caches.delete(name);
      throw err;
    } finally { pendingShells.delete(name); }
  })();
  preparations.set(name, work);
  try { await work; } finally { preparations.delete(name); }
}

async function rootNavigation() {
  let res;
  try { res = await publicFetch(ROOT_URL); } catch (err) { return (await cachedInShells(ROOT_URL)) ?? Promise.reject(err); }
  if (res.status >= 500) return (await cachedInShells(ROOT_URL)) ?? res;
  if (res.ok) {
    try { await prepareShell(res.clone()); } catch (err) {
      warn("Unable to update the offline shell; keeping the previous complete version", err);
      if (err instanceof InvalidShellError) return res;
      return (await cachedInShells(ROOT_URL)) ?? res;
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

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    try { await prepareShell(await publicFetch(ROOT_URL)); } catch (err) {
      warn("Unable to prepare the offline shell", err);
      throw err;
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    try { await pruneShells(); } catch (err) { warn("Unable to prune old offline shells", err); }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === "navigate" && (url.pathname === "/" || url.pathname === "/index.html")) event.respondWith(rootNavigation());
  else if (assetUrl(url.href)) event.respondWith(buildAsset(url.href));
});
