import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import type { SparkCallRequest, ConnectorCallRequest, ConnectorCallResult } from "@kulo/protocol";
import { augmentedNativePath } from "../external-agent-drivers.js";
import { isExecutableFile, tryJson } from "../platform-fs.js";

const MAX_OUTPUT_BYTES = 512 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9._:@/+=-]{1,200}$/;
const SAFE_ISO_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?$/;

export type SparkExecResult = { ok: boolean; stdout: string; stderr: string; code?: string };
export type SparkExecRunner = (exe: string, args: string[], timeoutMs: number) => Promise<SparkExecResult>;
export interface SparkMailConnectorOptions { executablePath?: string; runner?: SparkExecRunner; timeoutMs?: number }

export function findSparkExecutable(explicit?: string): string | undefined {
  if (explicit) return isExecutableFile(explicit) ? explicit : undefined;
  return [
    "/Applications/Spark Desktop.app/Contents/Resources/spark",
    ...augmentedNativePath(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, "spark")),
  ].find(isExecutableFile);
}

function defaultExecRunner(exe: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<SparkExecResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { PATH: augmentedNativePath(process.env.PATH ?? ""), HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: "en_US.UTF-8" };
    execFile(exe, args, { env, signal, cwd: os.tmpdir(), timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true }, (error, stdout, stderr) => {
      const out = String(stdout ?? "").slice(0, MAX_OUTPUT_BYTES);
      const errText = String(stderr ?? error?.message ?? "").slice(0, 2_000);
      if (!error) return resolve({ ok: true, stdout: out, stderr: errText });
      const errCode = (error as NodeJS.ErrnoException).code;
      resolve({ ok: false, stdout: out, stderr: errText, code: typeof errCode === "string" ? errCode : error.killed ? "timeout" : "exec_failed" });
    });
  });
}

export const normalizeSparkDraftBody = (v: unknown): string =>
  typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "").trim().slice(0, 8_000) : "";

export const normalizeSparkHeaderLine = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/gu, "").trim().slice(0, max) : "";

const safeLine = (v: unknown, max: number) => typeof v === "string" ? v.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "").trim().slice(0, max) : "";
const noFlag = (v: string, label: string) => {
  if (v.startsWith("-")) throw new Error(`${label} 不能以 '-' 开头`);
  return v;
};
const validLimit = (raw: unknown) => (Number.isInteger(Number(raw)) && Number(raw) >= 1 && Number(raw) <= 50 ? Number(raw) : undefined);
const checkSafeId = (v: string, msg: string) => {
  if (!SAFE_ID_RE.test(v) || v.startsWith("-")) throw new Error(msg);
  return v;
};

export function extractSparkAccountIds(parsed: unknown): string[] {
  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  const list = Array.isArray(obj?.accounts) ? obj.accounts : Array.isArray(parsed) ? parsed : [];
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      ids.push(item.trim().toLowerCase());
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    for (const key of ["email", "address", "accountId", "account_id", "id", "username"] as const) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        ids.push(val.trim().toLowerCase());
        break;
      }
    }
  }
  return [...new Set(ids)];
}

function countSparkRawAccounts(parsed: unknown, fallbackCount: number): number {
  if (Array.isArray(parsed)) return Math.max(parsed.length, fallbackCount);
  const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  const listLen = Array.isArray(obj?.accounts) ? obj.accounts.length : 0;
  const explicitCount = typeof obj?.accountCount === "number" && Number.isFinite(obj.accountCount) ? obj.accountCount : 0;
  return Math.max(listLen, explicitCount, fallbackCount);
}

function collectAddressTokens(value: unknown, out: string[]): void {
  if (typeof value === "string" && value.trim()) {
    out.push(value.trim().toLowerCase());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAddressTokens(item, out);
    return;
  }
  if (!value || typeof value !== "object") return;
  const rec = value as Record<string, unknown>;
  for (const k of ["email", "address", "accountId", "account_id", "id", "username"] as const) {
    if (typeof rec[k] === "string" && rec[k].trim()) out.push(rec[k].trim().toLowerCase());
  }
}

function matchesExpectedAccountToken(token: string, expectedAccount: string): boolean {
  if (token === expectedAccount || token.includes(`<${expectedAccount}>`)) return true;
  const parts = token.split(/[\s,;<>()"']+/).filter(Boolean);
  return parts.includes(expectedAccount);
}

const EMAIL_MESSAGE_SIGNAL_KEYS = [
  "messageId", "message_id", "subject", "from", "body", "text", "html", "snippet", "preview", "date", "sentAt", "sent_at", "receivedAt", "received_at",
] as const;

function isSparkNonSuccessStatus(status: unknown, allowMailReadStates = false): boolean {
  if (status === undefined) return false;
  if (typeof status !== "string") return true;
  const s = status.trim().toLowerCase();
  if (!s) return true;
  if (s === "ok" || s === "success" || s === "succeeded" || s === "ready" || s === "complete" || s === "completed") return false;
  if (allowMailReadStates && (s === "read" || s === "unread" || s === "seen" || s === "unseen" || s === "sent" || s === "received")) return false;
  return true;
}

function hasSparkRecordError(rec: Record<string, unknown>, allowMailReadStates = false): boolean {
  if (rec.error !== undefined || rec.ok === false || rec.success === false || isSparkNonSuccessStatus(rec.status, allowMailReadStates)) {
    return true;
  }
  for (const mk of ["meta", "metadata"] as const) {
    const meta = rec[mk];
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      const m = meta as Record<string, unknown>;
      if (m.error !== undefined || m.ok === false || m.success === false || isSparkNonSuccessStatus(m.status, false)) return true;
    }
  }
  return false;
}

function isValidSparkEmailRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (hasSparkRecordError(rec, true)) return false;
  return EMAIL_MESSAGE_SIGNAL_KEYS.some((k) => {
    const v = rec[k];
    return (typeof v === "string" && v.trim().length > 0) || (typeof v === "number" && Number.isFinite(v)) || (Boolean(v) && typeof v === "object");
  });
}

export function verifySparkThreadOwnership(
  parsed: unknown,
  expectedThreadId: string,
  expectedAccount: string,
): { ok: true } | { ok: false; code: string; error: string } {
  const cleanThreadId = expectedThreadId.trim();
  const cleanAccount = expectedAccount.trim().toLowerCase();
  if (!cleanThreadId) {
    return { ok: false, code: "invalid_params", error: "缺少待回复的邮件线索 ID，已拒绝创建草稿。" };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, code: "thread_not_found", error: "无法解析目标邮件线索，已拒绝创建草稿。" };
  }
  const obj = !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  if (obj && hasSparkRecordError(obj, false)) {
    return { ok: false, code: "thread_not_found", error: "Spark 返回异常邮件线索结果，已拒绝创建草稿。" };
  }
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(obj?.messages)
      ? obj.messages
      : Array.isArray(obj?.emails)
        ? obj.emails
        : Array.isArray(obj?.items)
          ? obj.items
          : undefined;
  if (rawList !== undefined && rawList.length === 0) {
    return { ok: false, code: "thread_not_found", error: "待回复的邮件线索不包含任何有效邮件，已拒绝创建草稿。" };
  }
  if (rawList?.some((item) => Boolean(item && typeof item === "object" && !Array.isArray(item) && hasSparkRecordError(item as Record<string, unknown>, true)))) {
    return { ok: false, code: "thread_not_found", error: "Spark 邮件线索包含异常状态记录，已拒绝创建草稿。" };
  }
  const validMsgs = rawList
    ? rawList.filter(isValidSparkEmailRecord)
    : obj && isValidSparkEmailRecord(obj)
      ? [obj]
      : [];
  if (validMsgs.length === 0) {
    return { ok: false, code: "thread_not_found", error: "目标设备返回的邮件线索缺少有效邮件正文/元数据，已拒绝创建草稿。" };
  }

  let matchedThreadId = false;
  for (const key of ["threadId", "thread_id", "id"] as const) {
    const val = obj?.[key];
    if (typeof val === "string" && val.trim()) {
      if (val.trim() !== cleanThreadId) {
        return { ok: false, code: "thread_binding_mismatch", error: "待回复的邮件线索 ID 与确认卡绑定不一致，已拒绝创建草稿。" };
      }
      matchedThreadId = true;
    }
  }
  for (const rec of validMsgs) {
    for (const key of ["threadId", "thread_id"] as const) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        if (val.trim() !== cleanThreadId) {
          return { ok: false, code: "thread_binding_mismatch", error: "邮件线索中的消息归属与确认卡不一致，已拒绝创建草稿。" };
        }
        matchedThreadId = true;
      }
    }
  }
  if (!matchedThreadId) {
    return { ok: false, code: "thread_binding_mismatch", error: "无法核验待回复邮件线索的 threadId 归属，已拒绝创建草稿。" };
  }
  if (!cleanAccount) {
    return { ok: false, code: "account_binding_unverified", error: "缺少已核验的 Spark 账号信息，无法证明邮件线索归属。" };
  }

  const records = [...(obj ? [obj] : []), ...validMsgs];
  const explicitAccounts: string[] = [];
  for (const rec of records) {
    for (const key of ["account", "accountId", "account_id", "accountEmail", "account_email", "mailboxAccount", "mailbox_account"] as const) {
      collectAddressTokens(rec[key], explicitAccounts);
    }
  }
  if (explicitAccounts.length === 0) {
    return { ok: false, code: "thread_account_unverified", error: "邮件线索缺少明确的账号归属字段，无法核验发件账号，已拒绝创建草稿。" };
  }
  const allMatch = explicitAccounts.every((tok) => matchesExpectedAccountToken(tok, cleanAccount));
  return allMatch
    ? { ok: true }
    : { ok: false, code: "thread_binding_mismatch", error: `待回复邮件线索不属于已确认的 Spark 账号（${cleanAccount}），已拒绝创建草稿。` };
}

export function buildSparkCliArgs(request: SparkCallRequest): string[] {
  const p = request.params ?? {};
  switch (request.action) {
    case "status": return ["accounts", "--json"];
    case "list_emails": {
      const folder = safeLine(p.folder, 80);
      return ["emails", "--json", "--limit", String(validLimit(p.limit) ?? 20), ...(folder ? ["--folder", noFlag(folder, "folder")] : []), ...(p.unread === true ? ["--unread"] : [])];
    }
    case "search": {
      const query = safeLine(p.query, 300);
      if (!query) throw new Error("search 需要提供 query 参数");
      const limit = validLimit(p.limit);
      return ["search", "--json", ...(limit ? ["--limit", String(limit)] : []), noFlag(query, "query")];
    }
    case "read_thread": return ["thread", "--json", checkSafeId(safeLine(p.threadId, 200), "read_thread 需要合法的 threadId")];
    case "list_events": {
      const from = safeLine(p.from, 40);
      const to = safeLine(p.to, 40);
      return ["events", "--json", ...(from && SAFE_ISO_RE.test(from) ? ["--from", from] : []), ...(to && SAFE_ISO_RE.test(to) ? ["--to", to] : [])];
    }
    case "create_draft": {
      const body = normalizeSparkDraftBody(p.body);
      if (!body) throw new Error("create_draft 需要提供正文 body");
      const replyTo = normalizeSparkHeaderLine(p.replyToThreadId, 200);
      const to = normalizeSparkHeaderLine(p.to, 320);
      const subject = normalizeSparkHeaderLine(p.subject, 240);
      return [
        "draft", "create", "--json",
        ...(replyTo ? ["--reply-to", checkSafeId(replyTo, "replyToThreadId 格式无效")] : []),
        ...(to ? ["--to", noFlag(to, "to")] : []), ...(subject ? ["--subject", noFlag(subject, "subject")] : []),
        "--body", body,
      ];
    }
  }
}

const SPARK_ACCESS_FIELDS = [
  "accessTier", "access_tier", "access", "tier", "permission", "permissions", "scope", "scopes", "capability", "capabilities",
] as const;
const SPARK_TIER_ORDER = ["unknown", "off", "read", "triage", "send"] as const;

function rankSparkAccessToken(raw: string): number {
  const tok = raw.trim().toLowerCase();
  if (!tok) return 0;
  if (tok === "send" || tok === "send_access" || tok === "send_mail" || tok === "can_send" || tok === "cansend" || tok.endsWith(":send")) return 4;
  if (tok === "triage" || tok === "triage_access" || tok === "draft" || tok === "drafts" || tok === "draft_access"
    || tok === "create_draft" || tok === "can_draft" || tok === "candraft" || tok.endsWith(":triage") || tok.endsWith(":draft")) return 3;
  if (tok === "read" || tok === "read_only" || tok === "readonly" || tok === "read_access" || tok === "can_read" || tok === "canread" || tok.endsWith(":read")) return 2;
  if (tok === "off" || tok === "none" || tok === "disabled" || tok === "denied" || tok === "revoked" || tok === "no_access") return 1;
  return 0;
}

function rankSparkAccessValue(val: unknown): number {
  if (typeof val === "string") {
    let best = rankSparkAccessToken(val);
    for (const part of val.split(/[\s,|;]+/)) best = Math.max(best, rankSparkAccessToken(part));
    return best;
  }
  if (Array.isArray(val)) {
    let best = 0;
    for (const item of val) if (typeof item === "string") best = Math.max(best, rankSparkAccessValue(item));
    return best;
  }
  if (val && typeof val === "object") {
    let best = 0;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v === true) best = Math.max(best, rankSparkAccessToken(k));
    }
    return best;
  }
  return 0;
}

export function inferSparkAccessTier(parsed: unknown): "off" | "read" | "triage" | "send" | "unknown" {
  if (!parsed || typeof parsed !== "object") return "unknown";
  const obj = !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  const nested = obj?.data && typeof obj.data === "object" && !Array.isArray(obj.data) ? (obj.data as Record<string, unknown>) : undefined;
  const accounts = Array.isArray(parsed) ? parsed : Array.isArray(obj?.accounts) ? obj.accounts : Array.isArray(nested?.accounts) ? nested.accounts : [];
  let best = 0;
  for (const rec of [obj, nested, ...accounts]) {
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    const r = rec as Record<string, unknown>;
    for (const field of SPARK_ACCESS_FIELDS) {
      if (Object.hasOwn(r, field)) best = Math.max(best, rankSparkAccessValue(r[field]));
    }
  }
  if (best > 0) return SPARK_TIER_ORDER[best]!;
  return extractSparkAccountIds(parsed).length > 0 || (nested ? extractSparkAccountIds(nested).length > 0 : false) ? "read" : "unknown";
}

export class SparkMailConnector {
  readonly #options: SparkMailConnectorOptions;
  readonly #timeoutMs: number;
  constructor(options: SparkMailConnectorOptions = {}) {
    this.#options = options;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async invoke(request: ConnectorCallRequest, signal?: AbortSignal): Promise<ConnectorCallResult> {
    if (request.driverId !== "spark-mail") return { ok: false, code: "unsupported_driver", error: "Unsupported connector driver" };
    const exe = this.#options.runner ? (this.#options.executablePath ?? "spark") : findSparkExecutable(this.#options.executablePath);
    if (!exe) return { ok: false, code: "spark_cli_not_installed", error: "未检测到 Spark CLI，请在 Spark Desktop「设置 → AI Agents → Setup CLI」中启用。" };
    const runner: SparkExecRunner = (file, args, timeout) => {
      signal?.throwIfAborted();
      return this.#options.runner ? this.#options.runner(file, args, timeout) : defaultExecRunner(file, args, timeout, signal);
    };
    if (request.action === "create_draft") {
      const p = request.params ?? {};
      if (typeof p.expectedBody === "string" && normalizeSparkDraftBody(p.body) !== normalizeSparkDraftBody(p.expectedBody)) {
        return { ok: false, code: "binding_mismatch", error: "邮件草稿正文与已确认全文不一致，已拒绝执行。" };
      }
      const expectedAccount = typeof p.expectedAccountId === "string" ? p.expectedAccountId.trim().toLowerCase() : "";
      const expectedFp = typeof p.expectedAccountFingerprint === "string" ? p.expectedAccountFingerprint.trim() : "";
      if (expectedAccount || p.requireAccountBinding === true) {
        const acctRes = await runner(exe, ["accounts", "--json"], this.#timeoutMs);
        if (!acctRes.ok) {
          return { ok: false, code: "account_binding_unverified", error: "无法核验当前设备的 Spark 账号状态，已拒绝创建草稿。" };
        }
        const rawAcct = acctRes.stdout.trim();
        const acctData = rawAcct.startsWith("{") || rawAcct.startsWith("[") ? tryJson(rawAcct) : undefined;
        const liveAccounts = extractSparkAccountIds(acctData);
        const rawAcctCount = countSparkRawAccounts(acctData, liveAccounts.length);
        if (rawAcctCount > 1 || liveAccounts.length > 1) {
          return { ok: false, code: "spark_multi_account_ambiguous", error: "当前设备登录了多个 Spark 账号，Spark CLI 无法锁定唯一发件人，已拒绝创建草稿。" };
        }
        if (rawAcctCount !== 1 || liveAccounts.length !== 1 || !expectedAccount) {
          return { ok: false, code: "account_binding_unverified", error: "无法证明当前设备唯一活跃的 Spark 登录账号绑定，已拒绝创建草稿。" };
        }
        const liveFp = createHash("sha256").update(JSON.stringify(liveAccounts)).digest("hex");
        if (liveAccounts[0] !== expectedAccount || (expectedFp && liveFp !== expectedFp)) {
          return { ok: false, code: "binding_mismatch", error: `当前设备的 Spark 账号已变更（当前 ${liveAccounts[0]} ≠ 已确认 ${expectedAccount}），已拒绝创建草稿。` };
        }
      }
      const replyTo = normalizeSparkHeaderLine(p.replyToThreadId, 200);
      if (replyTo) {
        let safeReplyTo: string;
        try {
          safeReplyTo = checkSafeId(replyTo, "replyToThreadId 格式无效");
        } catch (err) {
          return { ok: false, code: "invalid_params", error: err instanceof Error ? err.message : "replyToThreadId 格式无效" };
        }
        const threadRes = await runner(exe, ["thread", "--json", safeReplyTo], this.#timeoutMs);
        if (!threadRes.ok) {
          return { ok: false, code: "thread_not_found", error: "无法在目标设备核验待回复的邮件线索，已拒绝创建草稿。" };
        }
        const rawThread = threadRes.stdout.trim();
        const threadData = rawThread.startsWith("{") || rawThread.startsWith("[") ? tryJson(rawThread) : undefined;
        const threadCheck = verifySparkThreadOwnership(threadData, safeReplyTo, expectedAccount);
        if (!threadCheck.ok) return threadCheck;
      }
    }
    let args: string[];
    try {
      args = buildSparkCliArgs(request);
    } catch (err) {
      return { ok: false, code: "invalid_params", error: err instanceof Error ? err.message : "Spark 请求参数无效" };
    }
    const expected = request.action !== "status" && request.action !== "create_draft" && request.params?.expectedAccountFingerprint;
    const sameAccount = async () => {
      const status = await runner(exe, ["accounts", "--json"], this.#timeoutMs);
      const data = status.ok && tryJson(status.stdout);
      const ids = extractSparkAccountIds(data);
      return ids.length && ids.length === countSparkRawAccounts(data, ids.length) &&
        createHash("sha256").update(JSON.stringify(ids)).digest("hex") === expected;
    };
    const mismatch = { ok: false, code: "binding_mismatch", error: "Spark Mail 登录账号已变更，请重新连接。" };
    if (expected && !await sameAccount()) return mismatch;
    const res = await runner(exe, args, request.action === "status" ? Math.min(4_500, this.#timeoutMs) : this.#timeoutMs);
    if (expected && !await sameAccount()) return mismatch;
    if (!res.ok) {
      return { ok: false, code: res.code ?? "spark_cli_error", error: "Spark CLI 调用失败，请确认 Spark Desktop 正在运行且已授权访问。" };
    }
    const raw = res.stdout.trim();
    const data: unknown = raw.startsWith("{") || raw.startsWith("[") ? (tryJson(raw) ?? raw) : raw;
    if (request.action === "status") {
      const accountIds = extractSparkAccountIds(data);
      const accountCount = countSparkRawAccounts(data, accountIds.length);
      return {
        ok: true,
        data: {
          available: true,
          accessTier: inferSparkAccessTier(data),
          accountCount,
          ...(accountIds.length ? { accountIds } : {}),
          ...(accountCount === 1 && accountIds.length === 1 ? { primaryAccountId: accountIds[0] } : {}),
        },
      };
    }
    return { ok: true, data };
  }
}
