import fs from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, DEFAULT_INHERITED_ENV_VARS } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { KULO_VERSION, type SearchFailure, type SearchPlanView } from "@kulo/protocol";
import { writeJsonFileAtomic } from "./core/json-store.js";
import { isRecord } from "./core/validation.js";
import { isIdent, mkdirPrivate, parseUrlNoAuth, PROTO_KEYS, rmSafe, SAFE_ENV_KEYS, vals } from "./capability-helpers.js";
import { proxyFetch } from "./http-transport.js";

export interface SearchMcpOptions {
  plan: SearchPlanView; apiKey?: string; signal?: AbortSignal; fetch?: typeof fetch; stateDir?: string;
}
export type SearchMcpResult = Pick<CallToolResult, "content" | "structuredContent" | "isError">;
export interface SearchMcpSession { tools: Tool[]; call(name: string, args: Record<string, unknown>): Promise<SearchMcpResult> }

const MESSAGES: Record<SearchFailure["kind"], string> = {
  auth: "搜索服务凭证无效或没有访问权限。", quota: "搜索服务额度不足。", rate_limit: "搜索服务请求过于频繁，请稍后重试。",
  unsupported_tool: "此搜索连接没有提供所需的 MCP 工具。", invalid_request: "搜索请求参数不受此服务支持。",
  network: "无法连接搜索服务，请检查网络与代理。", timeout: "搜索服务响应超时。", no_results: "未检索到可引用的网页来源。",
  ungrounded: "搜索服务没有返回可验证的网页来源。", upstream: "搜索服务返回了无效或不完整的结果。", unknown: "搜索服务暂不可用。",
};
const RETRYABLE = new Set<SearchFailure["kind"]>(["rate_limit", "network", "timeout", "upstream", "unknown"]);
const DUCK_CFG = {
  allowBrowserCookies: false, ssrf: { trustEnvProxy: false, allowRanges: [] }, provider: "duckduckgo",
  webSearch: { enabled: true, allowedProviders: ["duckduckgo"] }, searchRouting: { providers: ["duckduckgo"] },
  maxInlineContentChars: 100_000, tools: { sourceCheck: { enabled: false } },
  fetch: { defaultMode: "readable", allowedModes: ["readable", "raw"] },
  fetchRouting: { providers: ["http"], allowRemoteHostedProviders: false },
  githubClone: { enabled: false }, githubPrIssue: { enabled: false }, geminiWeb: { enabled: false }, image: { enabled: false },
};
const require = createRequire(import.meta.url);

export class SearchAdapterError extends Error {
  readonly failure: SearchFailure;
  constructor(failure: SearchFailure) { super(failure.message); this.name = "SearchAdapterError"; this.failure = failure; }
}
export const searchAdapterFailure = (kind: SearchFailure["kind"], extra: Partial<Omit<SearchFailure, "kind" | "message">> = {}) =>
  new SearchAdapterError({ kind, message: MESSAGES[kind], retryable: RETRYABLE.has(kind), ...extra });

function errorText(v: unknown, depth = 0): string {
  if (depth > 4) return "";
  if (v instanceof Error) return `${v.name}: ${v.message} ${errorText(v.cause, depth + 1)}`.slice(0, 5000);
  if (isRecord(v)) {
    const inner = isRecord(v.error) ? v.error : undefined;
    return [v.message, v.code, inner?.message, inner?.code].filter((x) => typeof x === "string").join(" ").slice(0, 5000);
  }
  return typeof v === "string" ? v.slice(0, 5000) : "";
}

export function classifySearchMcpError(error: unknown): SearchAdapterError {
  if (error instanceof SearchAdapterError) return error;
  const obj = isRecord(error) ? error : undefined, text = errorText(error), num = obj?.status ?? obj?.statusCode ?? obj?.code;
  const status = typeof num === "number" && num >= 400 && num <= 599 ? num
    : Number(/\b(?:HTTP\s*)?(400|401|402|403|404|408|409|429|5\d\d)\b/.exec(text)?.[1]) || undefined;
  const kind: SearchFailure["kind"] =
    (/quota|credit|insufficient|billing|payment required/i.test(text) || status === 402) ? "quota"
    : (status === 401 || status === 403 || /unauthoriz|authentication|invalid.api.key|access.denied/i.test(text)) ? "auth"
    : (status === 429 || /rate.limit|too.many.requests|bot.check|captcha/i.test(text)) ? "rate_limit"
    : (obj?.code === -32601 || /unknown tool|tool.*not.found|not.support.*tool|method.not.found/i.test(text)) ? "unsupported_tool"
    : (obj?.code === -32602 || status === 400 || /invalid.argument|invalid.param|validation/i.test(text)) ? "invalid_request"
    : (obj?.code === -32001 || status === 408 || /timeout|timed.out|TimeoutError/i.test(text)) ? "timeout"
    : /no (?:web )?results|no matching results|empty results/i.test(text) ? "no_results"
    : /ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|connection.*(?:closed|error)|socket/i.test(text) ? "network"
    : (status || error instanceof SyntaxError || /invalid.response|truncat|incomplete/i.test(text)) ? "upstream" : "unknown";
  const extra: Partial<SearchFailure> = status ? { upstreamStatus: status } : {};
  const knownCode = /\b(invalid_api_key|insufficient_quota|rate_limit_exceeded|unauthorized|invalid_request|unsupported_parameter|quota_exceeded)\b/.exec(text)?.[1];
  if (knownCode) extra.upstreamCode = knownCode;
  const reqId = obj?.requestId ?? obj?.request_id;
  if (typeof reqId === "string" && /^(?:req_[A-Za-z0-9_-]{8,100}|[a-f\d]{16,64}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/i.test(reqId)) {
    extra.requestId = reqId;
  }
  return searchAdapterFailure(kind, extra);
}

function packageBin(name: string): string {
  const mfPath = require.resolve(`${name}/package.json`);
  const mf = JSON.parse(readFileSync(mfPath, "utf8")) as { bin?: string | Record<string, string> };
  const bin = typeof mf.bin === "string" ? mf.bin : vals(mf.bin)[0];
  if (!bin) throw searchAdapterFailure("unsupported_tool");
  const root = path.dirname(mfPath), entry = path.resolve(root, bin);
  if (path.relative(root, entry).startsWith("..") || !existsSync(entry)) throw searchAdapterFailure("unsupported_tool");
  return entry;
}

async function duckConfig(opts: SearchMcpOptions) {
  if (!isIdent(opts.plan.id) || PROTO_KEYS.has(opts.plan.id)) throw searchAdapterFailure("invalid_request");
  const temporary = !opts.stateDir;
  const directory = opts.stateDir
    ? path.join(opts.stateDir, "search-mcp", "duckduckgo", opts.plan.id)
    : await fs.mkdtemp(path.join(os.tmpdir(), "kulo-search-duck-"));
  await mkdirPrivate(directory);
  writeJsonFileAtomic(path.join(directory, "web-search.json"), DUCK_CFG, { fsync: false });
  return { directory, temporary };
}

export function searchMcpStdioEnvironment(opts: SearchMcpOptions, directory?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of DEFAULT_INHERITED_ENV_VARS) env[k] = "";
  for (const k of SAFE_ENV_KEYS) { const v = process.env[k]; if (v && !v.startsWith("()")) env[k] = v; }
  if (directory) env.PI_CODING_AGENT_DIR = directory;
  if (opts.plan.adapter === "brave") {
    Object.assign(env, {
      BRAVE_API_KEY: opts.apiKey ?? "", BRAVE_MCP_TRANSPORT: "stdio",
      BRAVE_MCP_ENABLED_TOOLS: "brave_llm_context brave_web_search", BRAVE_MCP_LOG_LEVEL: "error",
    });
  }
  return env;
}

export const duckProxyForTarget = (url: string): string => {
  try { return resolveHttpProxyUrlForTarget(url)?.href ?? ""; } catch { throw searchAdapterFailure("network"); }
};

export async function withSearchMcp<T>(opts: SearchMcpOptions, run: (session: SearchMcpSession) => Promise<T>): Promise<T> {
  opts.signal?.throwIfAborted();
  const abortCtrl = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, abortCtrl.signal]) : abortCtrl.signal;
  let bodyFailure: SearchAdapterError | undefined, remote: StreamableHTTPClientTransport | undefined;
  let config: { directory: string; temporary: boolean } | undefined, closing = false, cleanupSignal: AbortSignal | undefined;
  const failBody = () => { bodyFailure = searchAdapterFailure("upstream"); abortCtrl.abort(bodyFailure); return bodyFailure; };
  if ((opts.plan.adapter === "tavily" || opts.plan.adapter === "brave") && !opts.apiKey) throw searchAdapterFailure("auth");
  const client = new Client({ name: "kulo-search", version: KULO_VERSION }, { capabilities: {} });
  try {
    let transport;
    if (opts.plan.adapter === "exa" || opts.plan.adapter === "tavily") {
      const defUrl = opts.plan.adapter === "exa" ? "https://mcp.exa.ai/mcp" : "https://mcp.tavily.com/mcp";
      const endpoint = parseUrlNoAuth(opts.plan.baseUrl ?? defUrl, () => { throw searchAdapterFailure("invalid_request"); });
      const http: typeof fetch = async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).origin !== endpoint.origin) throw searchAdapterFailure("auth");
        const res = await (opts.fetch ?? proxyFetch)(req, {
          signal: AbortSignal.any(closing ? [cleanupSignal!] : [req.signal, signal]), redirect: "error",
        });
        if (!res.ok && !(res.status === 405 && (closing || req.method === "GET"))) {
          let message = "";
          if (res.body) {
            const reader = res.body.getReader(), chunks: Uint8Array[] = [];
            try {
              for (let total = 0; total < 4096;) {
                const next = await reader.read();
                if (next.done) break;
                const sl = next.value.slice(0, 4096 - total);
                chunks.push(sl); total += sl.length;
              }
            } finally { await reader.cancel(); reader.releaseLock(); }
            message = Buffer.concat(chunks).toString("utf8");
          }
          throw classifySearchMcpError({
            status: res.status, message, requestId: res.headers.get("x-request-id") ?? res.headers.get("request-id"),
          });
        }
        if (!res.body) return res;
        const max = 2 * 1024 * 1024;
        if (Number(res.headers.get("content-length")) > max) { await res.body.cancel(); throw failBody(); }
        let len = 0;
        const body = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, ctrl) { if ((len += chunk.byteLength) > max) throw failBody(); ctrl.enqueue(chunk); },
        }));
        return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
      };
      const headers: Record<string, string> = opts.apiKey
        ? (opts.plan.adapter === "exa" ? { "x-api-key": opts.apiKey } : { Authorization: `Bearer ${opts.apiKey}` }) : {};
      transport = remote = new StreamableHTTPClientTransport(endpoint, {
        fetch: http, requestInit: { headers, redirect: "error" },
        reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
      });
    } else {
      if (opts.plan.adapter === "duckduckgo") config = await duckConfig(opts);
      const bin = packageBin(opts.plan.adapter === "brave" ? "@brave/brave-search-mcp-server" : "pi-web-access");
      const boot = fileURLToPath(new URL("./search-mcp-stdio.js", import.meta.url));
      const args = existsSync(boot) ? [boot, bin] : ["--import", require.resolve("tsx"), boot.replace(/\.js$/, ".ts"), bin];
      const stdio = new StdioClientTransport({
        command: process.execPath, args, env: searchMcpStdioEnvironment(opts, config?.directory),
        cwd: path.dirname(bin), stderr: "pipe", maxBufferSize: 2 * 1024 * 1024,
      });
      stdio.stderr?.on("data", () => {});
      transport = stdio;
    }
    await client.connect(transport, { signal, timeout: 15_000 });
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const res = await client.listTools(cursor ? { cursor } : {}, { signal, timeout: 15_000 });
      tools.push(...res.tools);
      if (!(cursor = res.nextCursor)) break;
    }
    if (cursor) throw searchAdapterFailure("upstream");
    return await run({
      tools,
      async call(name, args) {
        signal.throwIfAborted();
        const res = await client.callTool(
          { name, arguments: args }, undefined, { signal, timeout: 30_000, maxTotalTimeout: 30_000 },
        ) as SearchMcpResult;
        if (res.isError) throw classifySearchMcpError(res.content.filter((p) => p.type === "text").map((p) => p.text).join("\n"));
        return res;
      },
    });
  } catch (e) {
    opts.signal?.throwIfAborted();
    throw bodyFailure ?? classifySearchMcpError(e);
  } finally {
    closing = true; cleanupSignal = AbortSignal.timeout(1500);
    if (remote?.sessionId) {
      try { await remote.terminateSession(); }
      catch (e) { console.warn("[KuloSearchMCP] Session cleanup failed", opts.plan.id, classifySearchMcpError(e).failure.kind); }
    }
    try { await client.close(); } finally { if (config?.temporary) await rmSafe(config.directory); }
  }
}
