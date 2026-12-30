import type { IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { DeviceTransport, NativeAppPermissionKind } from "@kulo/protocol";
import { ClusterSyncHttpError } from "../cluster-sync.js";
import { ConversationQueryError } from "../conversation-history.js";
import { KuloHttpError, toHttpErrorResponse } from "../core/errors.js";
import {
  HttpRouter, assertSameOrigin, jsonResponse, readJsonBody, readJsonObject, type HttpBaseContext,
  type HttpMethod, type HttpRouterOptions, type RouteContext, type RoutePathPattern,
} from "../core/http-router.js";
import { compact, isRecord, type SafeParseSchema } from "../core/validation.js";
import type { KuloHub } from "../hub.js";
import { McpAppError } from "../mcp-app-bridge.js";
import { SearchError } from "../search.js";
import { SettingsUpdateError } from "../settings.js";
import { SideQuestionError } from "../side-questions.js";
import { UiCardError } from "../ui-cards.js";
import type { HubRequestAuthority } from "./authority.js";
import { sendJson } from "./static-assets.js";

export { HttpRouter, jsonResponse, type RouteContext, type SafeParseSchema as SafeSchema };
export const SSE_HEADERS: OutgoingHttpHeaders = {
  "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-store, must-revalidate",
  "x-accel-buffering": "no", connection: "keep-alive",
};
export interface HubHttpRouteContext {
  hub: KuloHub; req: IncomingMessage; res: ServerResponse; parsedUrl: URL; pathname: string;
  authority: HubRequestAuthority;
  readJsonObject: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  readJsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  requestOrigin: (req: IncomingMessage) => string;
  currentDevice: (req: IncomingMessage, parsedUrl: URL) => string;
  hasLocalDeviceControl?: (req: IncomingMessage, parsedUrl: URL) => boolean;
  requestAuthority?: (req: IncomingMessage, parsedUrl: URL) => HubRequestAuthority;
  transportEvidence?: (req: IncomingMessage) => DeviceTransport;
  hasOwnerHubControl?: (req: IncomingMessage, parsedUrl: URL) => boolean;
  isHubSecret: (candidate: string) => boolean;
  openNativePermissionSettings: (kind: NativeAppPermissionKind) => Promise<void>;
  conversationQueryContext?: <T>(req: IncomingMessage, res: ServerResponse, run: (c: Context) => Promise<T>) => Promise<T>;
}
export type HubRouterBase = HttpBaseContext & {
  readJsonObject?: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  readJsonBody?: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
  sendJson?: (res: ServerResponse, status: number, payload: unknown, headers?: Record<string, string>) => void;
};
export interface HubRouteOpts {
  json?: "obj" | "any"; keys?: readonly string[]; maxBytes?: number;
  err?: () => Error; sameOrigin?: { code: string; message: string };
}
export type HubRouteCtx<TBase extends HubRouterBase> = RouteContext<TBase, Record<string, unknown>> & { err: () => Error };
export type RouteRow<TBase extends HubRouterBase> = readonly [
  HttpMethod | readonly HttpMethod[], RoutePathPattern,
  (ctx: HubRouteCtx<TBase>) => unknown | Promise<unknown>, HubRouteOpts?,
];
export interface HubRouterHandle<TBase extends HubRouterBase> { handle(ctx: TBase): Promise<boolean> }

const senders = new WeakMap<ServerResponse, NonNullable<HubRouterBase["sendJson"]>>();
const noop = () => {};
const defaultErr = () => new KuloHttpError(400, "invalid_request", "请求参数无效。");
const JOIN_CODES = new Set(["device_invitation_invalid", "device_host_unreachable", "device_tls_error", "local_tasks_running", "role_switch_busy"]);
const HTTP_ERRS = [KuloHttpError, SideQuestionError, McpAppError, ClusterSyncHttpError, ConversationQueryError] as const;

function wrapRow<TBase extends HubRouterBase>(fn: (c: HubRouteCtx<TBase>) => unknown, opts?: HubRouteOpts) {
  if (!opts) return fn as (c: RouteContext<TBase, unknown>) => unknown;
  return async (c: RouteContext<TBase, unknown>) => {
    const err = opts.err ?? defaultErr;
    if (opts.sameOrigin && c.requestOrigin) assertSameOrigin(c.req, c.requestOrigin, opts.sameOrigin);
    if (opts.json === "any") c.body = await (c.readJsonBody ?? readJsonBody)(c.req, opts.maxBytes);
    else if (opts.json === "obj" || opts.keys) {
      if (c.readJsonObject) c.body = await c.readJsonObject(c.req, opts.maxBytes);
      else if (c.readJsonBody) {
        const raw = await c.readJsonBody(c.req, opts.maxBytes);
        if (!isRecord(raw)) throw new KuloHttpError(400, "invalid_request", "请求参数必须是对象。");
        c.body = raw;
      } else c.body = await readJsonObject(c.req, opts.maxBytes);
      if (opts.keys) assertAllowedKeys(c.body as Record<string, unknown>, opts.keys, err);
    }
    return fn(Object.assign(c, { err }) as HubRouteCtx<TBase>);
  };
}

export function createHubRouter<TBase extends HubRouterBase = HubHttpRouteContext>(
  rows: readonly RouteRow<TBase>[],
  { allow405 = false, on405, ...rest }: Omit<HttpRouterOptions, "sendJson"> & { allow405?: boolean; on405?: Record<string, string> } = {},
): HubRouterHandle<TBase> {
  const make = () => new HttpRouter<TBase>({
    onError: (e) => { throw e; },
    ...rest,
    sendJson: (res, status, payload, headers) => {
      const out = status === 405 && on405 ? on405 : payload;
      const fn = senders.get(res);
      if (!fn) return sendJson(res, status, out, headers);
      if (headers && typeof res.setHeader === "function") for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      fn(res, status, out, ...(headers ? [headers] : []));
    },
  });
  const byMethod = new Map<HttpMethod | "*", HttpRouter<TBase>>();
  for (const [method, path, handler, opts] of rows) {
    const wrapped = wrapRow(handler, opts);
    for (const key of allow405 ? (["*"] as const) : (Array.isArray(method) ? method : [method])) {
      let r = byMethod.get(key);
      if (!r) byMethod.set(key, (r = make()));
      r.route({ method: key === "*" ? method : key, path, handler: wrapped });
    }
  }
  return allow405
    ? (byMethod.get("*") ?? make())
    : { handle: (c) => byMethod.get((c.req.method ?? "GET").toUpperCase() as HttpMethod)?.handle(c) ?? Promise.resolve(false) };
}

export const sseEventFrame = (event: string, data: string, id?: number): string =>
  `${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${data}\n\n`;
export function writeSseChunk(res: ServerResponse, chunk: string, maxQueued?: number): boolean {
  if (res.destroyed || res.writableEnded || (maxQueued !== undefined && res.writableLength > maxQueued)) {
    !res.destroyed && res.destroy();
    return false;
  }
  try {
    res.write(chunk);
    return true;
  } catch (error) {
    res.destroy(error instanceof Error ? error : undefined);
    return false;
  }
}

export async function runHubRouter<TBase extends HubRouterBase>(router: HubRouterHandle<TBase>, ctx: TBase): Promise<boolean> {
  for (const target of [ctx.req, ctx.res]) {
    if (typeof (target as { once?: unknown }).once !== "function") Object.assign(target, { once: noop, off: noop });
  }
  if (!(ctx.req as { headers?: unknown }).headers) Object.assign(ctx.req, { headers: {} });
  const bind = Boolean(ctx.sendJson && ctx.sendJson !== sendJson);
  if (bind) senders.set(ctx.res, ctx.sendJson!);
  try {
    return await router.handle(ctx);
  } finally {
    if (bind) senders.delete(ctx.res);
  }
}

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const noStore = (res: ServerResponse): void => {
  if (typeof res.setHeader === "function") res.setHeader("cache-control", "no-store");
};
export function writeResponse(res: ServerResponse, status: number, headers: OutgoingHttpHeaders, body?: string | Uint8Array): true {
  res.writeHead(status, headers);
  res.end(body);
  return true;
}
export const assertHttpSameOrigin = (ctx: Pick<HubHttpRouteContext, "req" | "requestOrigin">, err: { code: string; message: string }): void =>
  assertSameOrigin(ctx.req, ctx.requestOrigin, err);
export const isJsonSyntaxError = (e: unknown): boolean =>
  e instanceof SyntaxError || (e instanceof KuloHttpError && e.cause instanceof SyntaxError);
export function decodeUriParam(raw: string, onInvalid: () => Error): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw onInvalid();
  }
}
export function parseSchema<T>(schema: SafeParseSchema<T>, input: unknown, onInvalid: () => Error): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw onInvalid();
  return parsed.data;
}
export function assertAllowedKeys(body: Record<string, unknown>, allowed: readonly string[], onInvalid: () => Error): void {
  if (Object.keys(body).some((k) => !allowed.includes(k))) throw onInvalid();
}
export async function readCheckedObj(
  ctx: Pick<HubHttpRouteContext, "req" | "readJsonObject">, allowed: readonly string[], onInvalid: () => Error, maxBytes?: number,
) {
  const body = await ctx.readJsonObject(ctx.req, maxBytes);
  assertAllowedKeys(body, allowed, onInvalid);
  return body;
}
export function reqStr(v: unknown, err: () => Error, max?: number): string {
  if (typeof v !== "string" || (max !== undefined && (!v.trim() || v.length > max))) throw err();
  return v;
}
export const optStr = (v: unknown, err: () => Error): string | undefined => (v === undefined ? undefined : reqStr(v, err));
export function reqBool(v: unknown, err: () => Error): boolean {
  if (typeof v !== "boolean") throw err();
  return v;
}
export const optBool = (v: unknown, err: () => Error): boolean | undefined => (v === undefined ? undefined : reqBool(v, err));
export function reqInt(v: unknown, err: () => Error, min = 0): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) throw err();
  return v;
}
export function parseOptionalStr(raw: unknown, maxLength: number, allowNewlines: boolean, onInvalid: () => Error): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = reqStr(raw, onInvalid).trim();
  const re = allowNewlines ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength || re.test(trimmed)) throw onInvalid();
  return trimmed;
}
export const parseOptionalPosInt = (raw: unknown, onInvalid: () => Error): number | undefined =>
  raw === undefined || raw === null ? undefined : reqInt(raw, onInvalid, 1);
export const qStr = (c: Pick<HubHttpRouteContext, "parsedUrl">, k: string): string | undefined => c.parsedUrl.searchParams.get(k) ?? undefined;
export const qNum = (c: Pick<HubHttpRouteContext, "parsedUrl">, k: string): number | undefined =>
  c.parsedUrl.searchParams.has(k) ? Number(c.parsedUrl.searchParams.get(k)) : undefined;
export const encodeDispositionFilename = (name: string): string =>
  encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
export const queryContextFromSignal = (signal: AbortSignal): Context => withAbortSignal(signal, BACKGROUND_CONTEXT);
export function onResponseClosed(res: ServerResponse, fn: () => void): () => void {
  let ran = false;
  const run = () => {
    if (ran) return;
    ran = true;
    res.off("finish", run).off("close", run);
    fn();
  };
  res.shouldKeepAlive = false;
  res.setHeader("Connection", "close");
  res.once("finish", run).once("close", run);
  return run;
}
export async function closeHttpServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
export function sendHubHttpError(res: ServerResponse, pathname: string, err: unknown, redact: (text: string) => string): void {
  if (err instanceof SearchError) return sendJson(res, err.status, compact({ error: err.message, code: err.code, failure: err.failure, attempts: err.attempts }));
  if (err instanceof UiCardError) return sendJson(res, err.status, compact({ error: err.message, code: err.code, card: err.card }));
  if (err instanceof SettingsUpdateError) return sendJson(res, err.status, { error: err.message });
  if (HTTP_ERRS.some((C) => err instanceof C) || (err instanceof Error && err.name === "SessionFailed")) {
    const resp = toHttpErrorResponse(err, { redact });
    return sendJson(res, resp.status, resp.body, resp.headers);
  }
  const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 500;
  const rawCode = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
  const isConn = pathname === "/api/connections" || pathname.startsWith("/api/connections/");
  const code = isConn && rawCode && /^connection_[a-z0-9_]+$/.test(rawCode) ? rawCode
    : pathname === "/api/devices/join" && rawCode && JOIN_CODES.has(rawCode) ? rawCode : undefined;
  sendJson(res, status, compact({ error: redact(errMsg(err)), code }));
}
