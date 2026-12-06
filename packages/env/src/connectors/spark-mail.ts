import os from "node:os";
import path from "node:path";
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
      const body = safeLine(p.body, 8_000);
      if (!body) throw new Error("create_draft 需要提供正文 body");
      const replyTo = safeLine(p.replyToThreadId, 200);
      const to = safeLine(p.to, 320);
      const subject = safeLine(p.subject, 240);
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
    let args: string[];
    try {
      args = buildSparkCliArgs(request);
    } catch (err) {
      return { ok: false, code: "invalid_params", error: err instanceof Error ? err.message : "Spark 请求参数无效" };
    }
    const res = await (this.#options.runner ?? defaultExecRunner)(exe, args, this.#timeoutMs);
    if (!res.ok) {
      return { ok: false, code: res.code ?? "spark_cli_error", error: (res.stderr || res.stdout || "Spark CLI 调用失败，请确认 Spark Desktop 正在运行且已授权访问。").trim().slice(0, 500) };
    }
    const raw = res.stdout.trim();
    const data: unknown = raw.startsWith("{") || raw.startsWith("[") ? (tryJson(raw) ?? raw) : raw;
    if (request.action === "status") {
      const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const accounts = Array.isArray(obj.accounts) ? obj.accounts : Array.isArray(data) ? data : [];
      return { ok: true, data: { available: true, accessTier: inferSparkAccessTier(data), accountCount: accounts.length, accounts } };
    }
    return { ok: true, data };
  }
}
