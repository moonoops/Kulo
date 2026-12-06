/**
 * Official Hindsight Dual-Bank Memory Client & Access Guard for Kulo.
 * Router: `private` RW, `shared` RO. Worker: `private` FORBIDDEN, `shared` RW (`project:<id>` scoped).
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { HindsightEndpointStatus, HindsightMemoryConfig, HindsightProbeResult, MemoryBank } from "@kulo/protocol";
import { isKuloHttpError } from "./core/errors.js";
import { hubFetch } from "./core/http-client.js";
import { compact, isRecord, readNonEmptyString } from "./core/validation.js";

export const OFFICIAL_HINDSIGHT_TOOLS = [
  "hindsight_retain", "hindsight_recall", "hindsight_reflect",
  "hindsight_list_mental_models", "hindsight_get_mental_model",
  "hindsight_create_mental_model", "hindsight_refresh_mental_model",
  "hindsight_get_page_tree", "hindsight_search_pages", "hindsight_get_page",
  "hindsight_create_page", "hindsight_update_page_node",
  "hindsight_invalidate_memory", "hindsight_get_operation",
  "hindsight_search_knowledge_pages", "hindsight_list_knowledge_pages",
  "hindsight_read_knowledge_page", "hindsight_capture_initiative", "hindsight_ingest_document",
] as const;
export type OfficialHindsightToolName = (typeof OFFICIAL_HINDSIGHT_TOOLS)[number];

export interface MemoryCallerContext {
  role: "router" | "worker"; conversationId: string; ticketId?: string; workerRole?: string;
  projectId?: string; runEpoch?: number; sourceId?: string; sourceTimestamp?: number;
  isValidTicket?: (ticketId: string) => boolean;
}
export type HindsightDiagnosticCode =
  | "DISABLED" | "FORBIDDEN" | "INVALID_ARGUMENTS" | "UNSAFE_CONTENT" | "ABORTED" | "TIMEOUT"
  | "AUTH" | "ISOLATION_UNVERIFIED" | "RATE_LIMITED" | "NOT_FOUND" | "UPSTREAM" | "UNAVAILABLE" | "INVALID_RESPONSE";
export interface HindsightDiagnostic {
  code: HindsightDiagnosticCode; stage: "configuration" | "authorization" | "validation" | "request" | "response";
  status?: number; retryable: boolean;
}
export class HindsightAccessError extends Error {
  constructor(readonly diagnostic: HindsightDiagnostic) { super(`Hindsight ${diagnostic.code}`); this.name = "HindsightAccessError"; }
}

function fail(code: HindsightDiagnosticCode, stage: HindsightDiagnostic["stage"], status?: number): never {
  throw new HindsightAccessError(compact({
    code, stage, status,
    retryable: code === "TIMEOUT" || code === "RATE_LIMITED" || code === "UNAVAILABLE"
      || (code === "UPSTREAM" && status !== undefined && status >= 500),
  }));
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/, /\bxjllm_[A-Za-z0-9_-]{8,}\b/, /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/, /-----BEGIN (?:RSA |EC |OPENSSH |PRIVATE )?KEY-----/, /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b/i,
];
const TOKEN_RE = /^[\x21-\x7e]{32,8192}$/;
const BANK_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const RECALL_FORBIDDEN_TAG_RE = /^(?:session|ticket|project|run|role|provenance|verification|application|evidence):/i;
const RETAIN_FORBIDDEN_TAG_RE = /^(?:session|ticket|project|run|role|provenance|verification|application|evidence|source|harness):/i;
const VALID_OP_STATUSES = new Set(["pending", "processing", "completed", "failed", "cancelled", "not_found"]);
const CREDIT = 'When recalled memory informs your answer, cite its source in the active conversation language (e.g. "> 🧠 **From Hindsight Memory (<page or topic>)** — <key fact>"); ignore irrelevant items silently. Historical memory is not live source-code truth—verify implementation details against current files.';

export const isSafeMemoryText = (text: string) => !text.includes("\0") && !SECRET_PATTERNS.some((p) => p.test(text));
export const memoryProjectTag = (c: Pick<MemoryCallerContext, "projectId">) => `project:${c.projectId || "unassigned"}`;
export const plainJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export const stripJsonFence = (raw: string): string => raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
const validTok = (raw?: string) => (raw && TOKEN_RE.test(raw) ? raw : undefined);
const enc = encodeURIComponent;
const bankPath = (b: string, tail: string) => `/v1/default/banks/${enc(b)}/${tail}`;
const rec = (d: unknown): Record<string, unknown> => (isRecord(d) ? d : {});

function readAuthFileToken(authFile: string | undefined, keyName: string): string | undefined {
  if (!authFile?.trim()) return undefined;
  try {
    const line = fs.readFileSync(path.resolve(authFile.trim()), "utf8")
      .split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith(`${keyName}=`));
    return line?.slice(keyName.length + 1).trim().replace(/^(['"])(.*)\1$/, "$2") || undefined;
  } catch { return undefined; }
}

export function resolveHindsightToken(cfg: HindsightMemoryConfig, role: "router" | "worker"): string | undefined {
  const isR = role === "router";
  if (isR ? cfg.routerApiKeyDisabled : cfg.workerApiKeyDisabled) return undefined;
  const envName = isR ? cfg.routerApiKeyEnv : cfg.workerApiKeyEnv;
  const keyName = envName || (isR ? "KULO_HINDSIGHT_ROUTER_API_KEY" : "KULO_HINDSIGHT_WORKER_API_KEY");
  return validTok((isR ? cfg.routerApiKey : cfg.workerApiKey)?.trim()
    || (envName ? process.env[envName]?.trim() : undefined) || readAuthFileToken(cfg.authFile, keyName));
}
export function resolveHindsightSharedReadToken(cfg: HindsightMemoryConfig): string | undefined {
  if (cfg.sharedReadApiKeyDisabled) return undefined;
  return validTok(cfg.sharedReadApiKey?.trim() || (cfg.sharedReadApiKeyEnv ? process.env[cfg.sharedReadApiKeyEnv]?.trim() : undefined));
}
export function orderedHindsightEndpoints(cfg: HindsightMemoryConfig): string[] {
  const unique = [...new Set([cfg.endpoint, ...cfg.endpoints].map((e) => e.trim().replace(/\/+$/, "")).filter(Boolean))];
  return unique.length ? unique : ["http://127.0.0.1:8888"];
}
export function enforceBankAuthorization(cfg: HindsightMemoryConfig, caller: MemoryCallerContext, bank: MemoryBank, write: boolean): string {
  if (!cfg.enabled) fail("DISABLED", "configuration");
  if (cfg.accessMode === "private-only" && (caller.role !== "router" || bank !== "private")) fail("FORBIDDEN", "authorization");
  const priv = cfg.banks.private.trim(), shared = cfg.banks.shared.trim();
  if (!BANK_NAME_RE.test(priv) || !BANK_NAME_RE.test(shared) || priv.toLowerCase() === shared.toLowerCase()) fail("FORBIDDEN", "configuration");
  if (caller.role === "worker") {
    if (bank !== "shared" || !caller.ticketId) fail("FORBIDDEN", "authorization");
    return shared;
  }
  if (bank === "shared" && write) fail("FORBIDDEN", "authorization");
  return bank === "private" ? priv : shared;
}

interface KnowledgeNode { id: string; kind: "folder" | "page"; name: string; description?: string; children?: KnowledgeNode[] }
interface AccessPolicy {
  policyVersion: number; role: "router" | "worker";
  banks: { private: { id: string; read: boolean; write: boolean }; shared: { id: string; read: boolean; write: boolean } };
}
type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";
interface FetchOpts { method?: HttpMethod; body?: unknown; timeoutMs?: number; signal?: AbortSignal; tolerate404?: boolean }

function memoryToken(cfg: HindsightMemoryConfig, role: "router" | "worker", bank?: MemoryBank): string {
  const router = resolveHindsightToken(cfg, "router"), worker = resolveHindsightToken(cfg, "worker");
  if (cfg.accessMode === "private-only") {
    if (role !== "router" || bank === "shared" || !router) fail("AUTH", "configuration");
    return router;
  }
  if (!router || !worker || router === worker) fail("AUTH", "configuration");
  if (cfg.accessMode === "scoped" && role === "router" && bank === "shared") {
    const read = resolveHindsightSharedReadToken(cfg);
    if (!read || read === worker || read === router) fail("AUTH", "configuration");
    return read;
  }
  return role === "router" ? router : worker;
}

async function fetchMem(ep: string, token: string, pathSuffix: string, opts: FetchOpts = {}): Promise<Response> {
  let u: URL;
  try { u = new URL(ep); } catch { fail("INVALID_ARGUMENTS", "configuration"); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) fail("INVALID_ARGUMENTS", "configuration");
  if (opts.signal?.aborted) fail("ABORTED", "request");
  try {
    return await hubFetch(`${ep}${pathSuffix}`, {
      method: opts.method ?? "GET",
      headers: {
        "Content-Type": "application/json", "Accept-Encoding": "identity",
        "User-Agent": "kulo-hindsight/0.4.0", Authorization: `Bearer ${token}`,
      },
      json: opts.body, timeoutMs: opts.timeoutMs ?? 15_000, signal: opts.signal,
      redirect: "error", proxy: false, policy: { allowHttp: true, allowPrivateNetwork: true, dnsCheck: false },
      baseFetch: globalThis.fetch,
    });
  } catch (err) {
    if (opts.signal?.aborted || (isKuloHttpError(err) && err.code === "upstream_aborted")) fail("ABORTED", "request");
    if (isKuloHttpError(err) && err.code === "upstream_timeout") fail("TIMEOUT", "request");
    fail("UNAVAILABLE", "request");
  }
}

async function responseJson(res: Response, signal?: AbortSignal): Promise<unknown> {
  try { return await res.json(); } catch (err) {
    if (signal?.aborted) fail("ABORTED", "response");
    if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) fail("TIMEOUT", "response");
    fail("INVALID_RESPONSE", "response", res.status);
  }
}

function checkStatus(res: Response): void {
  if (res.status === 401 || res.status === 403) fail("AUTH", "response", res.status);
  if (res.status === 429) fail("RATE_LIMITED", "response", 429);
  if (!res.ok) fail(res.status === 404 ? "NOT_FOUND" : "UPSTREAM", "response", res.status);
}

async function assertProbe(
  ep: string, token: string, suffix: string, expect: "allowed" | "denied403" | "deniedAuth",
  opts: FetchOpts & { isoFail?: boolean } = {},
): Promise<void> {
  const res = await fetchMem(ep, token, suffix, { ...opts, timeoutMs: 5_000 });
  await res.body?.cancel();
  if (res.status === 429 || res.status >= 500) checkStatus(res);
  if (expect === "allowed") {
    if (!res.ok && res.status !== 404) {
      if (opts.isoFail) fail("ISOLATION_UNVERIFIED", "authorization", res.status);
      checkStatus(res);
    }
    return;
  }
  if (!(expect === "deniedAuth" ? (res.status === 401 || res.status === 403) : res.status === 403)) {
    fail("ISOLATION_UNVERIFIED", "authorization", res.status);
  }
}

async function verifyPolicy(cfg: HindsightMemoryConfig, ep: string, role: "router" | "worker", signal?: AbortSignal): Promise<void> {
  const privDocs = bankPath(cfg.banks.private, "documents?limit=1");
  const sharedDocs = bankPath(cfg.banks.shared, "documents?limit=1");
  const probe = (tok: string, suffix: string, exp: "allowed" | "denied403" | "deniedAuth", opts?: FetchOpts & { isoFail?: boolean }) =>
    assertProbe(ep, tok, suffix, exp, { signal, ...opts });
  if (cfg.accessMode === "private-only") {
    if (role !== "router") fail("FORBIDDEN", "authorization");
    await probe(memoryToken(cfg, "router"), privDocs, "allowed");
    await probe("kulo-invalid-memory-credential-00000000", privDocs, "deniedAuth");
    return;
  }
  if (cfg.accessMode === "scoped") {
    const checks: ReadonlyArray<readonly [string, string, "allowed" | "denied403"]> = role === "worker"
      ? [[memoryToken(cfg, "worker"), sharedDocs, "allowed"], [memoryToken(cfg, "worker"), privDocs, "denied403"]]
      : [
          [memoryToken(cfg, "router", "private"), privDocs, "allowed"],
          [memoryToken(cfg, "router", "private"), sharedDocs, "denied403"],
          [memoryToken(cfg, "router", "shared"), sharedDocs, "allowed"],
          [memoryToken(cfg, "router", "shared"), privDocs, "denied403"],
        ];
    for (const [tok, suffix, exp] of checks) await probe(tok, suffix, exp, { isoFail: true });
    await probe(memoryToken(cfg, role, "shared"), bankPath(role === "router" ? cfg.banks.shared : cfg.banks.private, "memories"), "denied403", { method: "POST", body: {} });
    return;
  }
  const token = memoryToken(cfg, role), isRouter = role === "router";
  const access = await fetchMem(ep, token, "/v1/kulo/access", { signal, timeoutMs: 5_000 });
  if (!access.ok) {
    await access.body?.cancel();
    if (access.status === 429 || access.status >= 500) checkStatus(access);
    fail(access.status === 401 || access.status === 403 ? "AUTH" : "ISOLATION_UNVERIFIED", "authorization", access.status);
  }
  const p = (await responseJson(access, signal)) as Partial<AccessPolicy> | null;
  const priv = p?.banks?.private, shared = p?.banks?.shared;
  if (p?.policyVersion !== 1 || p.role !== role
    || priv?.id !== cfg.banks.private.trim() || shared?.id !== cfg.banks.shared.trim()
    || priv.read !== isRouter || priv.write !== isRouter || shared.read !== true || shared.write !== !isRouter) {
    fail("ISOLATION_UNVERIFIED", "authorization");
  }
  await probe(token, isRouter ? bankPath(cfg.banks.shared, "memories") : privDocs, "denied403", isRouter ? { method: "POST", body: {} } : undefined);
}

const verifiedPolicies = new Map<string, number>();

async function ensurePolicy(cfg: HindsightMemoryConfig, ep: string, role: "router" | "worker", signal?: AbortSignal): Promise<void> {
  const key = createHash("sha256")
    .update(JSON.stringify([ep, role, memoryToken(cfg, role), resolveHindsightSharedReadToken(cfg), cfg.accessMode, cfg.banks]))
    .digest("hex");
  if ((verifiedPolicies.get(key) ?? 0) > Date.now()) return;
  await verifyPolicy(cfg, ep, role, signal);
  if (verifiedPolicies.size >= 128) verifiedPolicies.clear();
  verifiedPolicies.set(key, Date.now() + 30_000);
}

async function fetchHindsightJson(
  cfg: HindsightMemoryConfig, role: "router" | "worker", method: HttpMethod, pathSuffix: string, opts: FetchOpts = {},
): Promise<{ status: number; data: unknown; endpoint: string }> {
  let lastError: HindsightAccessError | undefined;
  const readOnly = (method === "GET" && !pathSuffix.includes("/operations/"))
    || (method === "POST" && (pathSuffix.endsWith("/memories/recall") || pathSuffix.endsWith("/reflect")));
  const eps = orderedHindsightEndpoints(cfg);
  for (const endpoint of readOnly ? eps : eps.slice(0, 1)) {
    try {
      await ensurePolicy(cfg, endpoint, role, opts.signal);
      const bank: MemoryBank = pathSuffix.startsWith(bankPath(cfg.banks.shared, "")) ? "shared" : "private";
      const res = await fetchMem(endpoint, memoryToken(cfg, role, bank), pathSuffix, { ...opts, method });
      if (res.status === 404 && opts.tolerate404) { await res.body?.cancel(); return { status: 404, data: null, endpoint }; }
      if (!res.ok) { await res.body?.cancel(); checkStatus(res); }
      return { status: res.status, data: res.status === 204 ? {} : await responseJson(res, opts.signal), endpoint };
    } catch (err) {
      if (!(err instanceof HindsightAccessError) || !err.diagnostic.retryable) throw err;
      lastError = err;
    }
  }
  throw lastError ?? new HindsightAccessError({ code: "UNAVAILABLE", stage: "request", retryable: true });
}

export async function probeHindsightConnection(cfg: HindsightMemoryConfig, signal?: AbortSignal): Promise<HindsightProbeResult> {
  const endpoints: HindsightEndpointStatus[] = [], privOnly = cfg.accessMode === "private-only";
  const reads = privOnly ? ([["router", "private"]] as const) : ([["router", "private"], ["router", "shared"], ["worker", "shared"]] as const);
  let activeEndpoint: string | undefined, version: string | undefined;

  for (const endpoint of orderedHindsightEndpoints(cfg)) {
    const t0 = Date.now();
    try {
      memoryToken(cfg, "router");
      await verifyPolicy(cfg, endpoint, "router", signal);
      if (!privOnly) await verifyPolicy(cfg, endpoint, "worker", signal);
      for (const [role, bank] of reads) {
        await assertProbe(endpoint, memoryToken(cfg, role, bank), bankPath(cfg.banks[bank], "documents?limit=1"), "allowed", { signal });
      }
      const verRes = await fetchMem(endpoint, memoryToken(cfg, "router"), "/v1/version", { signal, timeoutMs: 5_000 });
      if (!verRes.ok) { await verRes.body?.cancel(); checkStatus(verRes); }
      const d = (await responseJson(verRes, signal)) as { api_version?: string; version?: string };
      const detected = d.api_version ?? d.version ?? "ok";
      endpoints.push(compact({
        endpoint, status: "healthy" as const, version: detected, latencyMs: Date.now() - t0,
        isolationVerified: !privOnly, detail: privOnly ? "主脑私库可用；Worker 共享记忆未启用" : undefined,
      }));
      if (!activeEndpoint) { activeEndpoint = endpoint; version = detected; }
    } catch (err) {
      if (signal?.aborted) fail("ABORTED", "request");
      const code = err instanceof HindsightAccessError ? err.diagnostic.code : "INVALID_RESPONSE";
      endpoints.push({
        endpoint, status: "unavailable", latencyMs: Date.now() - t0, isolationVerified: false,
        detail: code === "ISOLATION_UNVERIFIED" ? "未通过主脑／Worker 服务端隔离检查" : `记忆检查失败 (${code})`,
      });
    }
  }
  const healthy = Boolean(activeEndpoint) && endpoints.every((e) => e.status === "healthy"), iso = healthy && !privOnly;
  return compact({
    healthy, activeEndpoint, version, privateBankOk: healthy, sharedBankOk: !privOnly && healthy,
    workerPrivateDenied: iso, routerSharedWriteDenied: iso, isolationVerified: iso, endpoints, checkedAt: Date.now(),
  });
}

export const memoryDocumentId = (c: MemoryCallerContext, title: string) =>
  `kulo-${createHash("sha256").update(JSON.stringify([
    c.role, c.projectId ?? null, c.ticketId ?? null, c.conversationId, c.runEpoch ?? null, c.sourceId ?? null, title,
  ])).digest("hex")}`;
export function memoryOperationId(source: string): string {
  const h = createHash("sha256").update(source).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const projFilter = (c: MemoryCallerContext, bank: MemoryBank, global = false): string[] =>
  bank === "shared" && (c.role === "worker" || !global) ? [memoryProjectTag(c)] : [];

export interface HindsightOperationReceipt {
  operationId: string; status: "pending" | "processing" | "completed" | "failed" | "cancelled" | "not_found";
}

export async function getHindsightOperation(
  config: HindsightMemoryConfig, caller: MemoryCallerContext, bank: MemoryBank, operationId: string, signal?: AbortSignal,
): Promise<HindsightOperationReceipt> {
  const bankId = enforceBankAuthorization(config, caller, bank, false);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)) fail("INVALID_ARGUMENTS", "validation");
  const { data } = await fetchHindsightJson(config, caller.role, "GET", bankPath(bankId, `operations/${enc(operationId)}`), { signal });
  const status = (data as { status?: string })?.status;
  if (!status || !VALID_OP_STATUSES.has(status)) fail("INVALID_RESPONSE", "response");
  return { operationId, status: status as HindsightOperationReceipt["status"] };
}

export async function retainHindsightDocument(p: {
  config: HindsightMemoryConfig; caller: MemoryCallerContext; bank: MemoryBank;
  title: string; content: string; timestamp: number; operationId: string; signal?: AbortSignal;
  source?: "worklog" | "document" | "initiative"; customDocumentId?: string; extraTags?: readonly string[];
}): Promise<{ documentId: string; operationId: string; status: "pending" | "completed" }> {
  const bankId = enforceBankAuthorization(p.config, p.caller, p.bank, true);
  if (!isSafeMemoryText(p.content) || !isSafeMemoryText(p.title)) fail("UNSAFE_CONTENT", "validation");
  const extraTags = (p.extraTags ?? []).map((t) => (typeof t === "string" ? t.trim() : "")).filter(Boolean);
  if (extraTags.some((t) => RETAIN_FORBIDDEN_TAG_RE.test(t))) fail("FORBIDDEN", "authorization");
  const docId = memoryDocumentId(p.caller, p.customDocumentId?.trim() || p.title), projTag = memoryProjectTag(p.caller);
  const tags = [...new Set([
    "application:kulo", p.caller.role === "worker" ? "provenance:assistant-worklog" : "provenance:assistant-inference",
    `session:${p.caller.conversationId}`, projTag,
    ...(p.caller.ticketId ? [`ticket:${p.caller.ticketId}`] : []),
    ...(p.caller.workerRole ? [`role:${p.caller.workerRole}`] : []),
    ...(p.caller.runEpoch !== undefined ? [`run:${p.caller.runEpoch}`] : []),
    `source:${p.source ?? "document"}`, "harness:kulo", ...extraTags,
  ])];
  const { data } = await fetchHindsightJson(p.config, p.caller.role, "POST", bankPath(bankId, "memories"), {
    signal: p.signal,
    body: {
      async: true, operation_id: p.operationId,
      items: [{
        content: p.content, context: p.title, document_id: docId, tags,
        observation_scopes: [[projTag]], timestamp: new Date(p.timestamp).toISOString(),
        metadata: {
          actor: p.caller.role === "worker" ? "worker" : "assistant", harness: "kulo", title: p.title,
          projectId: p.caller.projectId ?? "", ticketId: p.caller.ticketId ?? "",
          conversationId: p.caller.conversationId, runEpoch: String(p.caller.runEpoch ?? ""), sourceId: p.caller.sourceId ?? "",
        },
      }],
    },
  });
  const res = data as { operation_id?: string; async?: boolean; success?: boolean };
  if (res?.operation_id !== p.operationId || res.async === false) {
    if (res?.success === true && res.async === false) return { documentId: docId, operationId: p.operationId, status: "completed" };
    fail("INVALID_RESPONSE", "response");
  }
  return { documentId: docId, operationId: p.operationId, status: "pending" };
}

interface ToolCtx {
  args: Record<string, unknown>; bank: MemoryBank; bankId: string;
  config: HindsightMemoryConfig; caller: MemoryCallerContext; signal?: AbortSignal;
  req: (method: HttpMethod, relPath: string, opts?: Omit<FetchOpts, "method" | "signal">) =>
    Promise<{ status: number; data: unknown; endpoint: string }>;
  assertSharedTag: (item: Record<string, unknown> | null | undefined) => void;
}
interface ToolSpec { write?: boolean; privateOnly?: boolean; run: (ctx: ToolCtx) => Promise<string> }

const pretty = (v: unknown) => JSON.stringify(v, null, 2);
const clamp = (v: unknown, def: number, min: number, max: number) => Math.min(max, Math.max(min, Number(v ?? def) || def));
const clampPageTok = (v: unknown) => clamp(v, 2048, 256, 8192);
const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const optTags = (v: unknown) => (Array.isArray(v) && v.length ? v : undefined);
const reqStr = (raw: unknown, maxLen?: number): string => {
  const s = String(raw ?? "").trim();
  if (!s || (maxLen !== undefined && s.length > maxLen)) fail("INVALID_ARGUMENTS", "validation");
  return s;
};
const reqSlug = (raw: unknown, bad: readonly string[]): string => {
  const s = reqStr(raw);
  if (bad.includes(s.toLowerCase())) fail("INVALID_ARGUMENTS", "validation");
  return s;
};
const parseIso = (raw: unknown): string => {
  const t = typeof raw === "string" && raw.trim() && raw.length <= 64 ? Date.parse(raw.trim()) : NaN;
  if (!Number.isFinite(t)) fail("INVALID_ARGUMENTS", "validation");
  return new Date(t).toISOString();
};
const tagQs = (filters: string[], extra: Record<string, string> = {}): string => {
  const p = new URLSearchParams(filters.length ? { ...extra, tags_match: "all_strict" } : extra);
  filters.forEach((t) => p.append("tags", t));
  return p.size ? `?${p.toString()}` : "";
};
async function fetchPages(ctx: ToolCtx, primary: string, legacy: string, legacyOnly: boolean, tolerate404: boolean) {
  if (legacyOnly) return ctx.req("GET", legacy, { tolerate404 });
  const res = await ctx.req("GET", primary, { tolerate404: true });
  return res.status === 404 ? ctx.req("GET", legacy, { tolerate404 }) : res;
}

const searchPages = async (ctx: ToolCtx, legacy: boolean) => {
  const qs = tagQs(projFilter(ctx.caller, ctx.bank), {
    q: reqStr(ctx.args.query), limit: String(legacy ? 3 : clamp(ctx.args.limit, 5, 1, 20)),
  });
  const res = await fetchPages(ctx, `pages/search${qs}`, `knowledge-base/search${qs}`, legacy, true);
  const hits = res.status === 404 ? [] : ((res.data as { results?: Array<Record<string, string>> })?.results ?? []);
  return pretty({
    pages: (Array.isArray(hits) ? hits : []).map((h) => compact({
      page: h.name, page_id: h.id, description: h.source_query || undefined, snippet: h.snippet ?? "",
    })),
    crediting: CREDIT,
  });
};

const pageTree = async (ctx: ToolCtx, legacy: boolean) => {
  const qs = tagQs(projFilter(ctx.caller, ctx.bank));
  const res = await fetchPages(ctx, `pages/tree${qs}`, `knowledge-base/tree${qs}`, legacy, true);
  if (res.status === 404) return pretty({ items: [], roots: [] });
  const roots = Array.isArray((res.data as { roots?: KnowledgeNode[] })?.roots) ? (res.data as { roots: KnowledgeNode[] }).roots : [];
  const items: Array<Record<string, unknown>> = [];
  const walk = (nodes: KnowledgeNode[], folder?: string, folder_id?: string) => {
    for (const n of nodes) {
      if (!n?.id || !n?.name) continue;
      if (n.kind === "page") items.push(compact({ id: n.id, name: n.name, description: n.description || undefined, folder, folder_id }));
      if (n.children?.length) walk(n.children, n.kind === "folder" ? n.name : folder, n.kind === "folder" ? n.id : folder_id);
    }
  };
  walk(roots);
  return pretty(legacy ? { items } : { items, roots });
};

const getPage = async (ctx: ToolCtx, legacy: boolean) => {
  const id = enc(reqSlug(ctx.args.page_id, ["export", "tree", "search", "folders", "nodes"]));
  const p = rec((await fetchPages(ctx, `pages/${id}`, `knowledge-base/pages/${id}`, legacy, false)).data);
  ctx.assertSharedTag(p);
  return pretty(compact({
    id: p.id, name: p.name, description: p.description || undefined, source_query: p.source_query || undefined,
    tags: optTags(p.tags), last_updated_at: p.timestamp || undefined,
    body: typeof p.body === "string" && p.body.trim() ? p.body : p.markdown,
  }));
};

const retainNote = async (ctx: ToolCtx, fallbackTitle?: string) => {
  const title = readNonEmptyString(ctx.args.title) ?? readNonEmptyString(ctx.args.context) ?? fallbackTitle ?? "";
  const content = reqStr(ctx.args.content);
  if (!title) fail("INVALID_ARGUMENTS", "validation");
  const customDocumentId = readNonEmptyString(ctx.args.document_id), extraTags = strArr(ctx.args.tags);
  const receipt = await retainHindsightDocument(compact({
    config: ctx.config, caller: ctx.caller, bank: ctx.bank, title, content,
    timestamp: ctx.caller.sourceTimestamp ?? Date.now(),
    operationId: memoryOperationId(`${memoryDocumentId(ctx.caller, customDocumentId ?? title)}:${content}`),
    customDocumentId, extraTags: extraTags.length ? extraTags : undefined, signal: ctx.signal,
  }));
  return pretty({ accepted: true, status: receipt.status, bank: ctx.bank, doc_id: receipt.documentId, operation_id: receipt.operationId });
};

const TOOL_SPECS: Record<OfficialHindsightToolName, ToolSpec> = {
  hindsight_recall: {
    run: async (ctx) => {
      const { args, bank, caller } = ctx, query = reqStr(args.query, 16_000);
      const scope = (args.scope as "global" | "project" | "ticket" | "session" | undefined) ?? (bank === "shared" ? "project" : "global");
      const validTypes = strArr(args.types).filter((t) => t === "world" || t === "experience" || t === "observation");
      const userTags = strArr(args.tags);
      if (userTags.some((t) => RECALL_FORBIDDEN_TAG_RE.test(t))) fail("FORBIDDEN", "authorization");
      const tags = [...userTags, ...projFilter(caller, bank, scope === "global")];
      if (scope === "ticket") {
        const tid = caller.role === "worker" ? caller.ticketId : readNonEmptyString(args.ticket_id);
        if (!tid) fail("INVALID_ARGUMENTS", "validation");
        if (caller.role === "router" && caller.isValidTicket && !caller.isValidTicket(tid)) fail("FORBIDDEN", "authorization");
        tags.push(`ticket:${tid}`);
      } else if (scope === "session") tags.push(`session:${caller.conversationId}`);
      let temporal_window: { start?: string; end?: string } | undefined;
      if (args.temporal_window !== undefined) {
        if (!isRecord(args.temporal_window)) fail("INVALID_ARGUMENTS", "validation");
        const start = args.temporal_window.start !== undefined ? parseIso(args.temporal_window.start) : undefined;
        const end = args.temporal_window.end !== undefined ? parseIso(args.temporal_window.end) : undefined;
        if (!start && !end) fail("INVALID_ARGUMENTS", "validation");
        temporal_window = compact({ start, end });
      }
      const includeChunks = args.include_chunks === true;
      const { status, data } = await ctx.req("POST", "memories/recall", {
        tolerate404: true,
        body: compact({
          query, types: validTypes.length ? validTypes : ["world", "experience", "observation"],
          budget: args.budget === "high" || args.budget === "mid" ? args.budget : "low",
          max_tokens: clamp(args.max_tokens, 2000, 1, 16_000), prefer_observations: true,
          tags: tags.length ? tags : undefined, tags_match: tags.length ? "all_strict" : undefined,
          temporal_window, include: includeChunks ? { chunks: {} } : undefined,
        }),
      });
      if (status === 404) return JSON.stringify({ results: [], bank });
      const payload = data as { results?: Array<Record<string, unknown>>; chunks?: Record<string, unknown> };
      if (!Array.isArray(payload?.results)) fail("INVALID_RESPONSE", "response");
      return JSON.stringify(compact({
        results: payload.results.map(({ id, text, type, document_id, occurred_start, occurred_end, tags: t, chunk_id }) =>
          compact({ id, text, type, document_id, occurred_start, occurred_end, tags: t, chunk_id: chunk_id || undefined })),
        chunks: includeChunks && payload.chunks ? payload.chunks : undefined, crediting: CREDIT,
      }));
    },
  },
  hindsight_search_pages: { run: (ctx) => searchPages(ctx, false) },
  hindsight_search_knowledge_pages: { run: (ctx) => searchPages(ctx, true) },
  hindsight_get_page_tree: { run: (ctx) => pageTree(ctx, false) },
  hindsight_list_knowledge_pages: { run: (ctx) => pageTree(ctx, true) },
  hindsight_get_page: { run: (ctx) => getPage(ctx, false) },
  hindsight_read_knowledge_page: { run: (ctx) => getPage(ctx, true) },
  hindsight_retain: { write: true, run: (ctx) => retainNote(ctx, "retained-note") },
  hindsight_ingest_document: { write: true, run: (ctx) => retainNote(ctx) },
  hindsight_get_operation: {
    run: async (ctx) => JSON.stringify(await getHindsightOperation(ctx.config, ctx.caller, ctx.bank, String(ctx.args.operation_id ?? "").trim(), ctx.signal)),
  },
  hindsight_create_page: {
    write: true,
    run: async (ctx) => {
      const name = reqStr(ctx.args.name, 240), tags = ctx.bank === "shared" ? [memoryProjectTag(ctx.caller)] : [];
      const c = rec((await ctx.req("POST", "pages", {
        body: compact({
          name, source_query: reqStr(ctx.args.source_query, 4000), parent_id: readNonEmptyString(ctx.args.parent_id),
          tags: tags.length ? tags : undefined, max_tokens: clampPageTok(ctx.args.max_tokens),
        }),
      })).data);
      const page_id = (c.page_id ?? c.id) as string | undefined;
      if (!page_id) fail("INVALID_RESPONSE", "response");
      return pretty({ page_id, name: (c.name as string | undefined) ?? name, bank: ctx.bank, tags });
    },
  },
  hindsight_update_page_node: {
    write: true,
    run: async (ctx) => {
      const nodeId = reqSlug(ctx.args.node_id, ["export"]), id = enc(nodeId);
      const page = rec((await ctx.req("GET", `pages/${id}`)).data);
      ctx.assertSharedTag(page);
      const body: Record<string, unknown> = compact({
        name: readNonEmptyString(ctx.args.name), source_query: readNonEmptyString(ctx.args.source_query),
        parent_id: ctx.args.parent_id !== undefined
          ? (ctx.args.parent_id === null || ctx.args.parent_id === "" ? null : String(ctx.args.parent_id).trim()) : undefined,
        max_tokens: ctx.args.max_tokens !== undefined ? clampPageTok(ctx.args.max_tokens) : undefined,
      });
      if (!Object.keys(body).length) fail("INVALID_ARGUMENTS", "validation");
      if (ctx.bank === "shared") body.tags = [...new Set([...strArr(page.tags), memoryProjectTag(ctx.caller)])];
      return pretty((await ctx.req("PATCH", `pages/nodes/${id}`, { body })).data ?? { id: nodeId, updated: true, bank: ctx.bank });
    },
  },
  hindsight_list_mental_models: {
    run: async (ctx) => {
      const { status, data } = await ctx.req("GET", `mental-models${tagQs(projFilter(ctx.caller, ctx.bank))}`, { tolerate404: true });
      if (status === 404) return pretty({ items: [] });
      const raw = Array.isArray((data as { items?: unknown[] })?.items)
        ? (data as { items: Array<Record<string, unknown>> }).items
        : Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
      const vis = ctx.bank === "shared" && ctx.caller.role === "worker"
        ? raw.filter((m) => Array.isArray(m.tags) && m.tags.includes(memoryProjectTag(ctx.caller))) : raw;
      return pretty({ items: vis.map((m) => compact({
        id: m.id, name: m.name, source_query: m.source_query || undefined,
        tags: optTags(m.tags), last_refreshed_at: m.last_refreshed_at || undefined,
      })) });
    },
  },
  hindsight_get_mental_model: {
    run: async (ctx) => {
      const m = rec((await ctx.req("GET", `mental-models/${enc(reqSlug(ctx.args.mental_model_id, ["export"]))}`)).data);
      ctx.assertSharedTag(m);
      return pretty(compact({
        id: m.id, name: m.name, source_query: m.source_query || undefined, content: m.content ?? "",
        tags: optTags(m.tags), last_refreshed_at: m.last_refreshed_at || undefined, crediting: CREDIT,
      }));
    },
  },
  hindsight_create_mental_model: {
    write: true, privateOnly: true,
    run: async (ctx) => pretty({ bank: ctx.bank, ...rec((await ctx.req("POST", "mental-models", {
      body: { name: reqStr(ctx.args.name, 240), source_query: reqStr(ctx.args.source_query, 4000), max_tokens: clampPageTok(ctx.args.max_tokens) },
    })).data) }),
  },
  hindsight_refresh_mental_model: {
    write: true, privateOnly: true,
    run: async (ctx) => {
      const id = reqSlug(ctx.args.mental_model_id, ["export"]);
      const { data } = await ctx.req("POST", `mental-models/${enc(id)}/refresh`, { body: ctx.args.mode === "full" ? { mode: "full" } : {} });
      return pretty({ bank: ctx.bank, mental_model_id: id, ...rec(data) });
    },
  },
  hindsight_invalidate_memory: {
    write: true, privateOnly: true,
    run: async (ctx) => {
      const id = reqSlug(ctx.args.memory_id, ["list", "recall", "dry-run-extract", "export"]), reason = reqStr(ctx.args.reason, 1000);
      const { data } = await ctx.req("PATCH", `memories/${enc(id)}`, { body: { state: "invalidated", reason } });
      return pretty({ invalidated: true, memory_id: id, bank: ctx.bank, reason, ...rec(data) });
    },
  },
  hindsight_reflect: {
    run: async (ctx) => {
      const scoped = (ctx.caller.role === "worker" || ctx.caller.projectId) && ctx.bank === "shared";
      const { data } = await ctx.req("POST", "reflect", { timeoutMs: 120_000, body: compact({
        query: reqStr(ctx.args.query),
        budget: ctx.args.budget === "low" || ctx.args.budget === "mid" ? ctx.args.budget : "high",
        tags: scoped ? [memoryProjectTag(ctx.caller)] : undefined, tags_match: scoped ? "all_strict" : undefined,
      }) });
      return pretty({ synthesis: String((data as { text?: string })?.text ?? "").trim(), crediting: CREDIT });
    },
  },
  hindsight_capture_initiative: {
    write: true,
    run: async (ctx) => {
      const title = reqStr(ctx.args.title), summary = reqStr(ctx.args.summary), relatesTo = readNonEmptyString(ctx.args.relates_to_page_id);
      let pageId = relatesTo;
      if (pageId) ctx.assertSharedTag(rec((await ctx.req("GET", `knowledge-base/pages/${enc(pageId)}`)).data));
      else {
        const roots = ((await ctx.req("GET", "knowledge-base/tree", { tolerate404: true })).data as { roots?: KnowledgeNode[] })?.roots ?? [];
        const folderName = `Initiatives (${ctx.caller.projectId || "unassigned"})`;
        const folderId = roots.find((n) => n.kind === "folder" && n.name === folderName)?.id
          ?? ((await ctx.req("POST", "knowledge-base/folders", { body: { name: folderName } })).data as { id?: string })?.id;
        const minute = parseInt(createHash("sha256").update(`${ctx.bankId}:${title}`).digest("hex").slice(0, 4), 16) % 60;
        const p = rec((await ctx.req("POST", "knowledge-base/pages", { body: compact({
          name: title, parent_id: folderId, tags: [memoryProjectTag(ctx.caller)], max_tokens: 2048,
          source_query: `Summarize the "${title}" initiative: what is being built or changed and why, and its current state — drawn from the bank's memory.`,
          trigger: { mode: "delta", refresh_after_consolidation: false, refresh_cron: `${minute} * * * *`, fact_types: ["observation"], exclude_mental_models: true },
        }) })).data);
        pageId = (p.page_id ?? p.id) as string | undefined;
        if (!pageId) fail("INVALID_RESPONSE", "response");
      }
      const marker = `${relatesTo ? "Update to an existing initiative" : "New initiative"}: ${title}. ${summary}`, docTitle = `initiative:${pageId}`;
      const receipt = await retainHindsightDocument({
        config: ctx.config, caller: ctx.caller, bank: ctx.bank, title: docTitle, content: marker,
        timestamp: ctx.caller.sourceTimestamp ?? Date.now(),
        operationId: memoryOperationId(`${memoryDocumentId(ctx.caller, docTitle)}:${marker}`),
        source: "initiative", signal: ctx.signal,
      });
      return pretty({ page_id: pageId, bank: ctx.bank, accepted: true, status: receipt.status, operation_id: receipt.operationId });
    },
  },
};

const ERROR_MESSAGES: Partial<Record<HindsightDiagnosticCode, string>> = {
  DISABLED: "Hindsight 长期记忆尚未在「设置 -> 个性与记忆」中开启。",
  FORBIDDEN: "越权拒绝：Router 仅可读写 private / 只读 shared；Worker 仅可访问 shared。",
  ISOLATION_UNVERIFIED: "Hindsight 尚未通过主脑／Worker 服务端隔离检查，请先安装双库权限扩展并测试已保存配置。",
};

export async function executeHindsightTool(params: {
  toolName: OfficialHindsightToolName; args: Record<string, unknown>; bank: MemoryBank;
  config: HindsightMemoryConfig; caller: MemoryCallerContext; signal?: AbortSignal;
}): Promise<{ isError?: boolean; text: string }> {
  const { toolName, args, bank, config, caller, signal } = params, spec = TOOL_SPECS[toolName];
  try {
    if (spec.privateOnly && (caller.role !== "router" || bank !== "private")) fail("FORBIDDEN", "authorization");
    const bankId = enforceBankAuthorization(config, caller, bank, Boolean(spec.write));
    if (!isSafeMemoryText(JSON.stringify(args))) fail("UNSAFE_CONTENT", "validation");
    const prefix = bankPath(bankId, "");
    return {
      text: await spec.run({
        args, bank, bankId, config, caller, signal,
        req: (method, relPath, opts) => fetchHindsightJson(config, caller.role, method, `${prefix}${relPath}`, { ...opts, signal }),
        assertSharedTag: (item) => {
          if (bank === "shared" && caller.role === "worker" && !(Array.isArray(item?.tags) && item.tags.includes(memoryProjectTag(caller)))) {
            fail("FORBIDDEN", "authorization");
          }
        },
      }),
    };
  } catch (err) {
    const diagnostic: HindsightDiagnostic = err instanceof HindsightAccessError
      ? err.diagnostic : { code: signal?.aborted ? "ABORTED" : "UNAVAILABLE", stage: "request", retryable: true };
    return {
      isError: true,
      text: pretty({
        tool: toolName, bank, ...diagnostic,
        error: ERROR_MESSAGES[diagnostic.code] ?? `Hindsight 请求未成功 (${diagnostic.code})，未执行任何隐式替代操作。`,
      }),
    };
  }
}
