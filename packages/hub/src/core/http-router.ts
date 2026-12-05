import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { KuloHttpError, toHttpErrorResponse } from "./errors.js";
import { isRecord, parseWithSchema, type ParseSchemaOptions, type SafeParseSchema } from "./validation.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
export type RoutePathPattern = string | RegExp;

const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
const JSON_RESPONSE_TAG = Symbol("kulo.http.jsonResponse");
const SECURITY_HEADERS: OutgoingHttpHeaders = { "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };

export interface JsonResponseEnvelope {
  readonly [JSON_RESPONSE_TAG]: true; readonly status: number; readonly body: unknown; readonly headers?: Record<string, string>;
}
export const jsonResponse = (status: number, body: unknown, headers?: Record<string, string>): JsonResponseEnvelope =>
  ({ [JSON_RESPONSE_TAG]: true, status, body, headers });

export function sendJsonResponse(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  if (res.headersSent || res.writableEnded || res.destroyed) { if (!res.writableEnded && !res.destroyed) res.end(); return; }
  const serialized = JSON.stringify(payload);
  const body = serialized === undefined ? Buffer.alloc(0) : Buffer.from(serialized, "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    ...SECURITY_HEADERS, ...extraHeaders, "content-length": body.byteLength,
  });
  res.end(body);
}

export async function readRawBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) throw new KuloHttpError(413, "payload_too_large", "请求体超过大小限制。");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((total += buf.byteLength) > maxBytes) throw new KuloHttpError(413, "payload_too_large", "请求体超过大小限制。");
    chunks.push(buf);
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

export async function readJsonBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<unknown> {
  const buf = await readRawBody(req, maxBytes);
  if (buf.byteLength === 0) return {};
  try { return JSON.parse(buf.toString("utf8")); }
  catch (cause) { throw new KuloHttpError(400, "invalid_request", "请求 JSON 格式无效。", { cause }); }
}

export async function readJsonObject(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const value = await readJsonBody(req, maxBytes);
  if (!isRecord(value)) throw new KuloHttpError(400, "invalid_request", "请求参数必须是对象。");
  return value;
}

export function assertSameOrigin(req: IncomingMessage, requestOrigin: (req: IncomingMessage) => string, err: { code?: string; message?: string } = {}): void {
  if (req.headers["sec-fetch-site"] === "cross-site" || (req.headers.origin && req.headers.origin !== requestOrigin(req))) {
    throw new KuloHttpError(403, err.code ?? "forbidden_origin", err.message ?? "禁止跨站访问此接口。");
  }
}

export async function withRequestAbortSignal<T>(req: IncomingMessage, res: ServerResponse, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once("aborted", abort); res.once("close", abort);
  try { return await run(controller.signal); }
  finally { req.off("aborted", abort); res.off("close", abort); }
}

export interface HttpBaseContext {
  req: IncomingMessage; res: ServerResponse; parsedUrl: URL; pathname: string; requestOrigin?: (req: IncomingMessage) => string;
}
export type RouteContext<TBase extends HttpBaseContext, TBody = unknown> = TBase & {
  params: Record<string, string>; match?: RegExpExecArray; body: TBody; signal: AbortSignal;
  sendJson: (status: number, payload: unknown, headers?: Record<string, string>) => void;
};
export type RouteMiddleware<TBase extends HttpBaseContext, TBody = unknown> = (
  ctx: RouteContext<TBase, TBody>, next: () => Promise<unknown>,
) => unknown | Promise<unknown>;

export interface RouteSpec<TBase extends HttpBaseContext, TBody = unknown> {
  method: HttpMethod | readonly HttpMethod[]; path: RoutePathPattern;
  sameOrigin?: boolean | { code: string; message: string }; maxBytes?: number;
  bodyMode?: "none" | "raw" | "json" | "json-object"; bodySchema?: SafeParseSchema<TBody>;
  bodyError?: ParseSchemaOptions; afterBody?: (ctx: RouteContext<TBase, TBody>) => void | Promise<void>;
  cacheControl?: string; middleware?: readonly RouteMiddleware<TBase, TBody>[];
  handler: (ctx: RouteContext<TBase, TBody>) => unknown | Promise<unknown>;
}
export interface HttpRouterOptions {
  redact?: (text: string) => string;
  sendJson?: (res: ServerResponse, status: number, payload: unknown, headers?: Record<string, string>) => void;
  onError?: (error: unknown, req: IncomingMessage, res: ServerResponse) => void;
}
interface CompiledRoute<TBase extends HttpBaseContext> {
  methods: ReadonlySet<HttpMethod>; regex: RegExp; paramNames: readonly string[]; isRegex: boolean; spec: RouteSpec<TBase, unknown>;
}
type RouteOpts<TBase extends HttpBaseContext, TBody> = Omit<RouteSpec<TBase, TBody>, "method" | "path" | "handler">;

function compilePattern(pattern: RoutePathPattern) {
  if (pattern instanceof RegExp) return { regex: pattern, paramNames: [] as string[], isRegex: true };
  const paramNames: string[] = [];
  const source = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => { paramNames.push(name); return "([^/]+)"; });
  return { regex: new RegExp(`^${source}$`), paramNames, isRegex: false };
}

function decodeParams(exec: RegExpExecArray, names: readonly string[]): Record<string, string> {
  const params: Record<string, string> = {};
  const decode = (raw: string) => {
    try { return decodeURIComponent(raw); } catch { throw new KuloHttpError(400, "invalid_request", "请求路径参数编码无效。"); }
  };
  for (let i = 0; i < names.length; i++) params[names[i]!] = decode(exec[i + 1] ?? "");
  if (exec.groups) for (const [k, v] of Object.entries(exec.groups)) if (v !== undefined) params[k] = decode(v);
  return params;
}

export class HttpRouter<TBase extends HttpBaseContext = HttpBaseContext> {
  readonly #routes: CompiledRoute<TBase>[] = [];
  readonly #middleware: RouteMiddleware<TBase, unknown>[] = [];
  readonly #options: HttpRouterOptions;
  constructor(options: HttpRouterOptions = {}) { this.#options = options; }

  use(mw: RouteMiddleware<TBase, unknown>): this { this.#middleware.push(mw); return this; }
  route<TBody = unknown>(spec: RouteSpec<TBase, TBody>): this {
    const list = Array.isArray(spec.method) ? spec.method : [spec.method];
    this.#routes.push({ methods: new Set(list), ...compilePattern(spec.path), spec: spec as RouteSpec<TBase, unknown> });
    return this;
  }
  #add<TBody>(method: HttpMethod, path: RoutePathPattern, a: RouteOpts<TBase, TBody> | RouteSpec<TBase, TBody>["handler"], b?: RouteSpec<TBase, TBody>["handler"]): this {
    return typeof a === "function" ? this.route({ method, path, handler: a }) : this.route({ method, path, ...a, handler: b! });
  }
  get<TBody = undefined>(path: RoutePathPattern, a: RouteOpts<TBase, TBody> | RouteSpec<TBase, TBody>["handler"], b?: RouteSpec<TBase, TBody>["handler"]): this { return this.#add("GET", path, a, b); }
  post<TBody = unknown>(path: RoutePathPattern, a: RouteOpts<TBase, TBody> | RouteSpec<TBase, TBody>["handler"], b?: RouteSpec<TBase, TBody>["handler"]): this { return this.#add("POST", path, a, b); }
  put<TBody = unknown>(path: RoutePathPattern, a: RouteOpts<TBase, TBody> | RouteSpec<TBase, TBody>["handler"], b?: RouteSpec<TBase, TBody>["handler"]): this { return this.#add("PUT", path, a, b); }
  patch<TBody = unknown>(path: RoutePathPattern, a: RouteOpts<TBase, TBody> | RouteSpec<TBase, TBody>["handler"], b?: RouteSpec<TBase, TBody>["handler"]): this { return this.#add("PATCH", path, a, b); }
  delete<TBody = unknown>(path: RoutePathPattern, a: RouteOpts<TBase, TBody> | RouteSpec<TBase, TBody>["handler"], b?: RouteSpec<TBase, TBody>["handler"]): this { return this.#add("DELETE", path, a, b); }

  async handle(base: TBase): Promise<boolean> {
    const method = (base.req.method ?? "GET").toUpperCase() as HttpMethod;
    const allowed = new Set<HttpMethod>();
    let matched: { route: CompiledRoute<TBase>; exec: RegExpExecArray } | undefined;
    for (const route of this.#routes) {
      const exec = route.regex.exec(base.pathname);
      if (!exec) continue;
      for (const m of route.methods) allowed.add(m);
      if (!matched && route.methods.has(method)) matched = { route, exec };
    }
    if (allowed.size === 0) return false;
    const send = this.#options.sendJson ?? sendJsonResponse;
    if (!matched) { send(base.res, 405, { code: "method_not_allowed", error: "不支持此请求方法。" }, { allow: [...allowed].join(", ") }); return true; }
    const { route, exec } = matched;
    const { spec } = route;
    try {
      await withRequestAbortSignal(base.req, base.res, async (signal) => {
        if (spec.cacheControl) base.res.setHeader("cache-control", spec.cacheControl);
        const ctx: RouteContext<TBase, unknown> = {
          ...base, params: decodeParams(exec, route.paramNames), match: route.isRegex ? exec : undefined,
          body: undefined, signal, sendJson: (s, p, h) => send(base.res, s, p, h),
        };
        const runCore = async (): Promise<unknown> => {
          if (spec.sameOrigin) assertSameOrigin(base.req, base.requestOrigin ?? ((r) => `http://${r.headers.host ?? "localhost"}`), spec.sameOrigin === true ? undefined : spec.sameOrigin);
          const mode = spec.bodyMode ?? (spec.bodySchema ? "json-object" : "none");
          if (mode === "raw") ctx.body = await readRawBody(base.req, spec.maxBytes);
          else if (mode === "json") ctx.body = await readJsonBody(base.req, spec.maxBytes);
          else if (mode === "json-object") ctx.body = await readJsonObject(base.req, spec.maxBytes);
          if (spec.afterBody) await spec.afterBody(ctx);
          if (spec.bodySchema) ctx.body = parseWithSchema(spec.bodySchema, ctx.body, spec.bodyError);
          return spec.handler(ctx);
        };
        const chain = [...this.#middleware, ...(spec.middleware ?? [])];
        const dispatch = (i: number): Promise<unknown> => chain[i] ? Promise.resolve(chain[i]!(ctx, () => dispatch(i + 1))) : runCore();
        const result = await dispatch(0);
        if (result !== undefined && !base.res.headersSent) {
          if (Boolean(result) && typeof result === "object" && JSON_RESPONSE_TAG in (result as object)) {
            const env = result as JsonResponseEnvelope; send(base.res, env.status, env.body, env.headers);
          } else send(base.res, 200, result);
        }
      });
    } catch (error) {
      if (this.#options.onError) this.#options.onError(error, base.req, base.res);
      else { const e = toHttpErrorResponse(error, { redact: this.#options.redact }); send(base.res, e.status, e.body, e.headers); }
    }
    return true;
  }
}
