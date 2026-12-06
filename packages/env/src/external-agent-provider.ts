import http from "node:http";
import { randomBytes } from "node:crypto";
import { readBoundedBody, safeTokenEqual } from "./loopback-mcp-server.js";

export interface ExternalProviderProxy { port: number; env: Record<string, string>; close(): Promise<void>; }
interface ProviderOptions { kind: "dsh" | "antigravity"; timeoutMs: number; upstream?: string; key?: string; }

const GEMINI_RE = /^\/(?:v1|v1beta)\/models(?:\/[a-zA-Z0-9._-]+(?::(?:generateContent|streamGenerateContent|countTokens))?)?$/;
const DSH_FILE_RE = /^\/v1\/files\/([a-zA-Z0-9_-]+)(?:\/content)?$/;

/** Provider credential stays in Env; native tools inherit only an expiring task capability. */
export async function startExternalProviderProxy(o: ProviderOptions): Promise<ExternalProviderProxy> {
  const { EnvHttpProxyAgent, fetch: proxyFetch } = await import("undici");
  const gemini = o.kind === "antigravity";
  const key = o.key ?? process.env[gemini ? "GEMINI_API_KEY" : "DEEPSEEK_API_KEY"];
  if (!key) throw new Error(`${gemini ? "GEMINI_API_KEY" : "DEEPSEEK_API_KEY"} required`);
  const upstream = new URL(o.upstream ?? (gemini ? "https://generativelanguage.googleapis.com" : "https://api.deepseek.com/anthropic"));
  const transport = new EnvHttpProxyAgent(), token = randomBytes(32).toString("hex");
  const ctls = new Set<AbortController>(), files = new Set<string>();
  let closed = false, reqs = 0, active = 0;

  const server = http.createServer(async (req, res) => {
    const deny = (s: number, message: string) => {
      res.writeHead(s, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message } }));
    };
    const host = `127.0.0.1:${(server.address() as { port: number })?.port}`;
    if (closed || req.headers.host !== host || req.headers.origin) return deny(403, "Forbidden");
    const url = new URL(req.url ?? "/", "http://127.0.0.1"), auth = req.headers.authorization;
    const supplied = typeof auth === "string" && auth.startsWith("Bearer ")
      ? auth.slice(7) : (req.headers[gemini ? "x-goog-api-key" : "x-api-key"] ?? url.searchParams.get("key"));
    if (!safeTokenEqual(supplied, token)) return deny(401, "Unauthorized");
    const p = url.pathname, m = req.method ?? "", fm = DSH_FILE_RE.exec(p);
    const okPath = gemini ? GEMINI_RE.test(p)
      : (p === "/v1/messages" || p === "/v1/messages/count_tokens" || (p === "/v1/files" && m === "POST") || Boolean(fm && files.has(fm[1]!)));
    if (!okPath || !["GET", "POST", "DELETE"].includes(m) || ++reqs > 256 || active >= 4) return deny(403, "Disallowed");
    if ((gemini && m === "DELETE") || (!gemini && p.startsWith("/v1/messages") && m !== "POST")) return deny(403, "Method disallowed");
    if ([...url.searchParams.keys()].some((k) => !gemini || (k !== "alt" && k !== "key"))) return deny(400, "Bad query");

    active++;
    const ctl = new AbortController(), abort = () => ctl.abort();
    ctls.add(ctl); req.once("aborted", abort); res.once("close", abort);
    try {
      const bodyBuf = await readBoundedBody(req, 16 * 1024 * 1024);
      const target = new URL(upstream.href.replace(/\/$/, "") + p);
      url.searchParams.delete("key"); target.search = url.search;
      const headers: Record<string, string> = { "content-type": String(req.headers["content-type"] ?? "application/json") };
      if (gemini) headers["x-goog-api-key"] = key;
      else {
        headers["x-api-key"] = key; headers.authorization = `Bearer ${key}`;
        for (const h of ["anthropic-version", "anthropic-beta"]) {
          const hv = req.headers[h];
          if (typeof hv === "string" && hv.length < 2000) headers[h] = hv;
        }
      }
      const r = await proxyFetch(target, {
        method: m, headers, body: m === "GET" ? undefined : bodyBuf, signal: ctl.signal, redirect: "manual", dispatcher: transport,
      });
      if (!r.ok) { await r.body?.cancel(); return deny(r.status >= 300 && r.status < 400 ? 502 : r.status, "Upstream failed"); }
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json", "cache-control": "no-store" });
      if (!gemini && p === "/v1/files" && m === "POST") {
        const body = await r.text();
        if (body.length > 128_000) throw new Error("Receipt too large");
        const id = (JSON.parse(body) as { id?: unknown }).id;
        if (typeof id === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(id)) files.add(id);
        res.end(body);
      } else if (r.body) {
        for await (const part of r.body) if (!res.write(part)) await new Promise<void>((ok) => res.once("drain", ok));
        res.end();
      } else res.end();
    } catch { if (!res.headersSent) deny(502, "Transport failed"); else res.destroy(); }
    finally { active--; ctls.delete(ctl); req.off("aborted", abort); res.off("close", abort); }
  });

  server.requestTimeout = Math.min(o.timeoutMs, 120_000); server.headersTimeout = 10_000; server.maxHeadersCount = 32;
  await new Promise<void>((ok, rej) => { server.once("error", rej); server.listen(0, "127.0.0.1", ok); });
  const port = (server.address() as { port: number }).port;
  const timer = setTimeout(() => { void close(); }, o.timeoutMs); timer.unref();
  async function close(): Promise<void> {
    if (closed) return; closed = true; clearTimeout(timer);
    for (const c of ctls) c.abort();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await transport.close();
  }
  const base = `http://127.0.0.1:${port}`;
  return {
    port,
    env: gemini ? { GEMINI_API_KEY: token, GOOGLE_GEMINI_BASE_URL: base } : { DEEPSEEK_API_KEY: token, DEEPSEEK_BASE_URL: base },
    close,
  };
}
