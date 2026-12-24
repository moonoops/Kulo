import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import type { ConnectorCallRequest, ConnectorCallResult } from "@kulo/protocol";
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

function defaultExecRunner(exe: string, args: string[], timeoutMs: number): Promise<SparkExecResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { PATH: augmentedNativePath(process.env.PATH ?? ""), HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: "en_US.UTF-8" };
    execFile(exe, args, { env, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true }, (error, stdout, stderr) => {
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

export function buildSparkCliArgs(request: ConnectorCallRequest): string[] {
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

export function inferSparkAccessTier(parsed: unknown): "off" | "read" | "triage" | "send" | "unknown" {
  const text = JSON.stringify(parsed ?? "").toLowerCase();
  if (text.includes('"send"') || text.includes("send_access")) return "send";
  if (text.includes('"triage"') || text.includes("draft")) return "triage";
  return text.includes('"read"') || text.includes("accounts") ? "read" : "unknown";
}

export class SparkMailConnector {
  readonly #options: SparkMailConnectorOptions;
  readonly #timeoutMs: number;
  constructor(options: SparkMailConnectorOptions = {}) {
    this.#options = options;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async invoke(request: ConnectorCallRequest): Promise<ConnectorCallResult> {
    if (request.driverId !== "spark-mail") return { ok: false, code: "unsupported_driver", error: "Unsupported connector driver" };
    const exe = this.#options.runner ? (this.#options.executablePath ?? "spark") : findSparkExecutable(this.#options.executablePath);
    if (!exe) return { ok: false, code: "spark_cli_not_installed", error: "未检测到 Spark CLI，请在 Spark Desktop「设置 → AI Agents → Setup CLI」中启用。" };
    const runner = this.#options.runner ?? defaultExecRunner;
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
        if (!liveAccounts.length || !expectedAccount) {
          return { ok: false, code: "account_binding_unverified", error: "无法证明当前设备的 Spark 登录账号绑定，已拒绝创建草稿。" };
        }
        const liveFp = createHash("sha256").update(JSON.stringify(liveAccounts)).digest("hex");
        if (liveAccounts[0] !== expectedAccount || (expectedFp && liveFp !== expectedFp)) {
          return { ok: false, code: "binding_mismatch", error: `当前设备的 Spark 账号已变更（当前 ${liveAccounts[0]} ≠ 已确认 ${expectedAccount}），已拒绝创建草稿。` };
        }
      }
    }
    let args: string[];
    try {
      args = buildSparkCliArgs(request);
    } catch (err) {
      return { ok: false, code: "invalid_params", error: err instanceof Error ? err.message : "Spark 请求参数无效" };
    }
    const res = await runner(exe, args, this.#timeoutMs);
    if (!res.ok) {
      return { ok: false, code: res.code ?? "spark_cli_error", error: (res.stderr || res.stdout || "Spark CLI 调用失败，请确认 Spark Desktop 正在运行且已授权访问。").trim().slice(0, 500) };
    }
    const raw = res.stdout.trim();
    const data: unknown = raw.startsWith("{") || raw.startsWith("[") ? (tryJson(raw) ?? raw) : raw;
    if (request.action === "status") {
      const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const accounts = Array.isArray(obj.accounts) ? obj.accounts : Array.isArray(data) ? data : [];
      const accountIds = extractSparkAccountIds(data);
      return {
        ok: true,
        data: {
          available: true,
          accessTier: inferSparkAccessTier(data),
          accountCount: accounts.length,
          accounts,
          ...(accountIds.length ? { accountIds, primaryAccountId: accountIds[0] } : {}),
        },
      };
    }
    return { ok: true, data };
  }
}
