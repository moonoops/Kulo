import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { KULO_VERSION, type SearchAdapterId, type SearchFailure, type SearchPlanView } from "@kulo/protocol";
import { readBoundedResponseText } from "./core/http-client.js";
import { writeJsonFileAtomic } from "./core/json-store.js";
import { asRecord, isRecord } from "./core/validation.js";
import { PROTO_KEYS, SAFE_ENV_KEYS, createTempDir, isIdent, mkdirPrivate, parseUrlNoAuth, rmSafe, vals } from "./capability-helpers.js";
import { proxyFetch } from "./http-transport.js";

export interface SearchMcpOptions {
  plan: SearchPlanView; apiKey?: string; signal?: AbortSignal; fetch?: typeof fetch; stateDir?: string;
}
export type SearchMcpResult = Pick<CallToolResult, "content" | "structuredContent" | "isError">;
export interface SearchMcpSession { tools: Tool[]; call(name: string, args: Record<string, unknown>): Promise<SearchMcpResult> }

export const SEARCH_DEFAULT_URLS: Record<SearchAdapterId, string> = {
  exa: "https://mcp.exa.ai/mcp", tavily: "https://mcp.tavily.com/mcp",
  brave: "https://api.search.brave.com", duckduckgo: "https://duckduckgo.com",
};
export const SEARCH_RETRYABLE = new Set<SearchFailure["kind"]>(["rate_limit", "network", "timeout", "upstream", "unknown"]);
export const SEARCH_FAIL_MESSAGES: Record<SearchFailure["kind"], string> = {
  auth: "搜索服务凭证无效或没有访问权限。", quota: "搜索服务额度不足。",
  rate_limit: "搜索服务请求过于频繁，请稍后重试。", unsupported_tool: "此搜索连接没有提供所需的 MCP 工具。",
  invalid_request: "搜索请求参数不受此服务支持。", network: "无法连接搜索服务，请检查网络与代理。",
  timeout: "搜索服务响应超时。", no_results: "未检索到可引用的网页来源。",
  ungrounded: "搜索服务没有返回可验证的网页来源。", upstream: "搜索服务返回了无效或不完整的结果。",
  unknown: "搜索服务暂不可用。",
};
const DUCK_CFG = {
  allowBrowserCookies: false, ssrf: { trustEnvProxy: false, allowRanges: [] }, provider: "duckduckgo",
  webSearch: { enabled: true, allowedProviders: ["duckduckgo"] }, searchRouting: { providers: ["duckduckgo"] },
  maxInlineContentChars: 100_000, tools: { sourceCheck: { enabled: false } },
  fetch: { defaultMode: "readable", allowedModes: ["readable", "raw"] },
  fetchRouting: { providers: ["http"], allowRemoteHostedProviders: false },
  githubClone: { enabled: false }, githubPrIssue: { enabled: false }, geminiWeb: { enabled: false }, image: { enabled: false },
};
const reqMod = createRequire(import.meta.url);
const MAX_BODY = 2 * 1024 * 1024;
const REQ_ID_RE = /^(?:req_[A-Za-z0-9_-]{8,100}|[a-f\d]{16,64}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/i;
const KNOWN_CODE_RE = /\b(invalid_api_key|insufficient_quota|rate_limit_exceeded|unauthorized|invalid_request|unsupported_parameter|quota_exceeded)\b/;

export class SearchAdapterError extends Error {
  readonly failure: SearchFailure;
  constructor(failure: SearchFailure) {
    super(failure.message);
    this.name = "SearchAdapterError";
    this.failure = failure;
  }
}
export const searchAdapterFailure = (
  kind: SearchFailure["kind"], extra: Partial<Omit<SearchFailure, "kind" | "message">> = {},
) => new SearchAdapterError({ kind, message: SEARCH_FAIL_MESSAGES[kind], retryable: SEARCH_RETRYABLE.has(kind), ...extra });
const fail = searchAdapterFailure;

function errorText(v: unknown, depth = 0): string {
  if (depth > 4) return "";
  if (v instanceof Error) return `${v.name}: ${v.message} ${errorText(v.cause, depth + 1)}`.slice(0, 5000);
  if (isRecord(v)) {
    const inner = asRecord(v.error);
    return [v.message, v.code, inner?.message, inner?.code].filter((x) => typeof x === "string").join(" ").slice(0, 5000);
  }
  return typeof v === "string" ? v.slice(0, 5000) : "";
}

export function classifySearchMcpError(error: unknown): SearchAdapterError {
  if (error instanceof SearchAdapterError) return error;
  const obj = asRecord(error), text = errorText(error), num = obj?.status ?? obj?.statusCode ?? obj?.code;
  const status = typeof num === "number" && num >= 400 && num <= 599
    ? num : Number(/\b(?:HTTP\s*)?(400|401|402|403|404|408|409|429|5\d\d)\b/.exec(text)?.[1]) || undefined;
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
  const known = KNOWN_CODE_RE.exec(text)?.[1];
  if (known) extra.upstreamCode = known;
  const reqId = obj?.requestId ?? obj?.request_id;
  if (typeof reqId === "string" && REQ_ID_RE.test(reqId)) extra.requestId = reqId;
  return fail(kind, extra);
}

function packageBin(name: string): string {
  const mfPath = reqMod.resolve(`${name}/package.json`);
  const mf = JSON.parse(readFileSync(mfPath, "utf8")) as { bin?: string | Record<string, string> };
  const bin = typeof mf.bin === "string" ? mf.bin : vals(mf.bin)[0];
  const root = path.dirname(mfPath);
  const entry = bin ? path.resolve(root, bin) : "";
  if (!bin || path.relative(root, entry).startsWith("..") || !existsSync(entry)) throw fail("unsupported_tool");
  return entry;
}

async function duckConfig(opts: SearchMcpOptions) {
  if (!isIdent(opts.plan.id) || PROTO_KEYS.has(opts.plan.id)) throw fail("invalid_request");
  const directory = opts.stateDir
    ? path.join(opts.stateDir, "search-mcp", "duckduckgo", opts.plan.id)
    : await createTempDir(os.tmpdir(), "kulo-search-duck-");
  if (opts.stateDir) await mkdirPrivate(directory);
  writeJsonFileAtomic(path.join(directory, "web-search.json"), DUCK_CFG, { fsync: false });
  return { directory, temporary: !opts.stateDir };
}

export function searchMcpStdioEnvironment(opts: SearchMcpOptions, directory?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of DEFAULT_INHERITED_ENV_VARS) {
    env[k] = "";
  }
  for (const k of SAFE_ENV_KEYS) {
    const v = process.env[k];
    if (v && !v.startsWith("()")) env[k] = v;
  }
  if (directory) env.PI_CODING_AGENT_DIR = directory;
  if (opts.plan.adapter === "brave") {
    Object.assign(env, {
      BRAVE_API_KEY: opts.apiKey ?? "", BRAVE_MCP_TRANSPORT: "stdio",
      BRAVE_MCP_ENABLED_TOOLS: "brave_llm_context brave_web_search", BRAVE_MCP_LOG_LEVEL: "error",
    });
  }
  return env;
}

export function duckProxyForTarget(url: string): string {
  try {
    return resolveHttpProxyUrlForTarget(url)?.href ?? "";
  } catch {
    throw fail("network");
  }
}

export async function withSearchMcp<T>(opts: SearchMcpOptions, run: (session: SearchMcpSession) => Promise<T>): Promise<T> {
  opts.signal?.throwIfAborted();
  const abortCtrl = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, abortCtrl.signal]) : abortCtrl.signal;
  let bodyFailure: SearchAdapterError | undefined, remote: StreamableHTTPClientTransport | undefined;
  let config: { directory: string; temporary: boolean } | undefined, closing = false, cleanupSignal: AbortSignal | undefined;
  const failBody = () => {
    bodyFailure = fail("upstream");
    abortCtrl.abort(bodyFailure);
    return bodyFailure;
  };
  if ((opts.plan.adapter === "tavily" || opts.plan.adapter === "brave") && !opts.apiKey) throw fail("auth");
  const client = new Client({ name: "kulo-search", version: KULO_VERSION }, { capabilities: {} });
  try {
    let transport;
    if (opts.plan.adapter === "exa" || opts.plan.adapter === "tavily") {
      const endpoint = parseUrlNoAuth(opts.plan.baseUrl ?? SEARCH_DEFAULT_URLS[opts.plan.adapter], () => {
        throw fail("invalid_request");
      });
      const http: typeof fetch = async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).origin !== endpoint.origin) throw fail("auth");
        const active = AbortSignal.any(closing ? [cleanupSignal!] : [req.signal, signal]);
        const res = await (opts.fetch ?? proxyFetch)(req, { signal: active, redirect: "error" });
        if (!res.ok && !(res.status === 405 && (closing || req.method === "GET"))) {
          const message = res.body ? await readBoundedResponseText(res, 4096).catch(() => "") : "";
          throw classifySearchMcpError({ status: res.status, message, requestId: res.headers.get("x-request-id") ?? res.headers.get("request-id") });
        }
        if (!res.body) return res;
        if (Number(res.headers.get("content-length")) > MAX_BODY) {
          await res.body.cancel();
          throw failBody();
        }
        let len = 0;
        const limited = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, ctrl) {
            len += chunk.byteLength;
            if (len > MAX_BODY) throw failBody();
            ctrl.enqueue(chunk);
          },
        }));
        return new Response(limited, { status: res.status, statusText: res.statusText, headers: res.headers });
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
      const args = existsSync(boot) ? [boot, bin] : ["--import", reqMod.resolve("tsx"), boot.replace(/\.js$/, ".ts"), bin];
      const stdio = new StdioClientTransport({
        command: process.execPath, args, env: searchMcpStdioEnvironment(opts, config?.directory),
        cwd: path.dirname(bin), stderr: "pipe", maxBufferSize: MAX_BODY,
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
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    if (cursor) throw fail("upstream");
    return await run({
      tools,
      async call(name, args) {
        signal.throwIfAborted();
        const res = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 30_000, maxTotalTimeout: 30_000 }) as SearchMcpResult;
        if (res.isError) throw classifySearchMcpError(res.content.filter((p) => p.type === "text").map((p) => p.text).join("\n"));
        return res;
      },
    });
  } catch (e) {
    opts.signal?.throwIfAborted();
    throw bodyFailure ?? classifySearchMcpError(e);
  } finally {
    closing = true;
    cleanupSignal = AbortSignal.timeout(1500);
    if (remote?.sessionId) {
      try {
        await remote.terminateSession();
      } catch (e) {
        console.warn("[KuloSearchMCP] Session cleanup failed", opts.plan.id, classifySearchMcpError(e).failure.kind);
      }
    }
    try {
      await client.close();
    } finally {
      if (config?.temporary) await rmSafe(config.directory);
    }
  }
}
