import fs from "node:fs";
import path from "node:path";
import type {
  ConnectionRecordView, ConnectionSecrets, ConnectionTestResult,
  ConnectionUseOperation, ConnectionUseResult, ExecutionTrustMode,
} from "@kulo/protocol";
import { combineAbortSignal, raiseHttp } from "./capability-helpers.js";
import { LocalConnectionApplications, type ConnectionApplicationBackend } from "./connection-applications.js";
import { isSafeAuthHeader, validateConnectionUrl, type StoredConnection } from "./connection-fields.js";
import {
  MAX_SSH_CAPTURE_OUTPUT, SSH_KEYSCAN_LINE, captureSshProcess, classifySshExecutionFailure,
  classifySshScanFailure, computeSshKnownHostsFingerprint, formatSshHostFingerprints,
  prepareSshAuthSession, sshConnectionAlias, type SshCaptureResult,
} from "./connection-ssh-auth.js";
import { isKuloHttpError, KuloHttpError } from "./core/errors.js";
import { readBoundedResponseBuffer } from "./core/http-client.js";
import { writeFileAtomic } from "./core/json-store.js";
import { MAX_SAFE_HTTP_REDIRECTS, SAFE_HTTP_REDIRECT_STATUSES, isPrivateOrLoopbackHost, prepareSafeHttpRedirect } from "./net-policy.js";

const MAX_OUTPUT = MAX_SSH_CAPTURE_OUTPUT, MAX_KNOWN_HOSTS_BYTES = 64 * 1024;
const HTTP_RESPONSE_TOO_LARGE = "connection_http_response_too_large";
const FORBIDDEN_CUSTOM_HEADERS = new Set([
  "authorization", "proxy-authorization", "cookie", "set-cookie", "host", "connection",
  "content-length", "transfer-encoding", "upgrade", "te", "trailer", "keep-alive", "proxy-connection",
]);

export interface ConnectionHostScan { fingerprint: string; lines: string[] }
export interface ConnectionSshProbeResult { exitCode: number; stderr: string; output: string }
export interface ConnectionExecutionBackend {
  scan(connection: ConnectionRecordView, signal?: AbortSignal): Promise<ConnectionHostScan>;
  trust(connection: ConnectionRecordView, scan: ConnectionHostScan): Promise<void>;
  hasTrustedHost?(connection: ConnectionRecordView, expectedFingerprint?: string): boolean;
  trustedHostPath?(connection: ConnectionRecordView, expectedFingerprint?: string): string | undefined;
  clearTrustedHost?(connection: ConnectionRecordView): void;
  probeSsh?(connection: ConnectionRecordView, secrets: ConnectionSecrets, signal?: AbortSignal): Promise<ConnectionSshProbeResult>;
  execute(connection: ConnectionRecordView, secrets: ConnectionSecrets, operation: ConnectionUseOperation, signal?: AbortSignal): Promise<ConnectionUseResult>;
}
export type SshOrHttpTestOutcome =
  | { kind: "passthrough" }
  | { kind: "scan-ok"; scan: ConnectionHostScan }
  | { kind: "scan-err"; message: string; errorCode: NonNullable<ConnectionTestResult["errorCode"]> }
  | { kind: "probe-ok" }
  | { kind: "probe-err"; message: string; errorCode: NonNullable<ConnectionTestResult["errorCode"]>; hostMismatch?: boolean };

function fail(msg: string, code = "connection_execution_failed", status = 400): never {
  return raiseHttp(status, code, msg);
}
function check(cond: unknown, msg: string, code = "connection_execution_failed", status = 400): asserts cond {
  if (!cond) fail(msg, code, status);
}
const alias = (c: ConnectionRecordView): string => sshConnectionAlias(c.host ?? "", c.port ?? 22);

/** Resolves and validates a stored SSH credential for device onboarding/execution. */
export async function resolveSshDeviceCredential(
  rec: StoredConnection, view: ConnectionRecordView, executor: ConnectionExecutionBackend,
  getSecrets: () => Promise<ConnectionSecrets>, requireVerified: boolean,
): Promise<{ connection: ConnectionRecordView; secrets: ConnectionSecrets; knownHostsPath: string; revision: number }> {
  check(rec.kind === "ssh", "所选凭据不是 SSH 服务器。", "invalid_connection");
  check(rec.hasCredential && rec.host && rec.username, "此 SSH 凭据信息不完整，请先在「连接与凭据」补全。", "connection_credential_missing", 409);
  check(!requireVerified || rec.status === "verified", "请先在「连接与凭据」中测试并验证此 SSH 凭据。", "connection_ssh_unverified", 409);
  const knownHostsPath = rec.trustedHostFingerprint ? executor.trustedHostPath?.(view, rec.trustedHostFingerprint) : undefined;
  check(rec.trustedHostFingerprint && knownHostsPath, "此 SSH 凭据的主机指纹尚未信任或已失效，请在「连接与凭据」重新验证。", "connection_host_untrusted", 409);
  const secrets = await getSecrets();
  check(secrets.password || secrets.privateKey, "此 SSH 凭据缺少登录密码或私钥。", "connection_credential_missing", 409);
  return { connection: view, secrets, knownHostsPath, revision: rec.revision };
}

/** Runs SSH scan or SSH/HTTP connectivity probe and produces a normalized outcome for KuloConnections. */
export async function runSshOrHttpTest(args: {
  record: StoredConnection; view: ConnectionRecordView; executor: ConnectionExecutionBackend;
  platform: NodeJS.Platform; signal: AbortSignal; rescan: boolean;
  getSecrets: () => Promise<ConnectionSecrets>; assertSameRevision: () => void;
}): Promise<SshOrHttpTestOutcome> {
  const { record, view, executor, platform, signal, rescan } = args;
  check(
    record.hasCredential && !(record.status === "incomplete" && ((!record.host && !record.url) || (!record.username && record.kind !== "api-key"))),
    "请先补全连接信息和凭据。", "connection_incomplete", 409,
  );
  if (record.kind === "ssh" && (rescan || !record.trustedHostFingerprint || executor.hasTrustedHost?.(view, record.trustedHostFingerprint) === false)) {
    try {
      return { kind: "scan-ok", scan: await executor.scan(view, signal) };
    } catch (error) {
      if (signal.aborted) throw error;
      const c = classifySshScanFailure({ error, host: record.host, platform });
      return { kind: "scan-err", message: c.message, errorCode: c.code };
    }
  }
  const secrets = await args.getSecrets();
  signal.throwIfAborted();
  args.assertSameRevision();
  if (record.kind === "account") return { kind: "passthrough" };
  let exitCode: number | undefined, stderr: string | undefined, output = "", status: number | undefined, caught: unknown;
  try {
    if (view.kind === "ssh" && executor.probeSsh) ({ exitCode, stderr, output } = await executor.probeSsh(view, secrets, signal));
    else {
      const op: ConnectionUseOperation = view.kind === "ssh" ? { kind: "ssh", command: "exit 0", timeoutMs: 15_000 } : { kind: "http", path: new URL(view.url!).pathname, method: "GET" };
      ({ exitCode, output, status } = await executor.execute(view, secrets, op, signal));
    }
  } catch (error) {
    if (signal.aborted) throw error;
    // The connectivity probe only needs the upstream status, never a partial body.
    const upstreamStatus = view.kind === "api-key" && isKuloHttpError(error) && error.code === HTTP_RESPONSE_TOO_LARGE
      ? error.details?.upstreamStatus : undefined;
    if (typeof upstreamStatus === "number") status = upstreamStatus;
    else caught = error;
  }
  if (!caught && (view.kind === "ssh" ? exitCode === 0 : Boolean(status && status >= 200 && status < 400))) return { kind: "probe-ok" };
  if (view.kind === "ssh") {
    const d = classifySshExecutionFailure({ error: caught, exitCode, stderr, output, host: view.host, authMethod: secrets.privateKey ? "private-key" : "password", platform });
    return { kind: "probe-err", message: d.message, errorCode: d.code, hostMismatch: d.hostMismatch };
  }
  return { kind: "probe-err", message: "连接测试未通过，请检查地址、网络和凭据。", errorCode: "connection_execution_failed" };
}

/** Converts a non-passthrough SSH/HTTP test outcome into the persisted record patch + test result. */
export function applySshOrHttpTestOutcome(
  cur: StoredConnection, outcome: Exclude<SshOrHttpTestOutcome, { kind: "passthrough" }>,
  cb: { onMismatch: () => void; onScan: (scan: ConnectionHostScan) => void; onVerified: () => void },
): { updated: StoredConnection; result: Omit<ConnectionTestResult, "connection"> } {
  const now = Date.now();
  if (outcome.kind === "scan-ok") {
    const mismatch = Boolean(cur.trustedHostFingerprint && outcome.scan.fingerprint !== cur.trustedHostFingerprint);
    if (mismatch) cb.onMismatch();
    cb.onScan(outcome.scan);
    return {
      updated: {
        ...cur, hostFingerprint: outcome.scan.fingerprint, status: mismatch ? "error" : "incomplete",
        error: mismatch ? "服务器指纹已变更，请核对后重新信任。" : "请确认服务器指纹。", updatedAt: now,
      },
      result: {
        fingerprint: outcome.scan.fingerprint, requiresTrust: true,
        ...(mismatch ? { hostMismatch: true, previousFingerprint: cur.trustedHostFingerprint, errorCode: "connection_host_mismatch" as const } : {}),
      },
    };
  }
  if (outcome.kind === "probe-ok") {
    if (cur.kind === "ssh") cb.onVerified();
    return { updated: { ...cur, status: "verified", error: undefined, updatedAt: now }, result: {} };
  }
  const hostMismatch = outcome.kind === "probe-err" && Boolean(outcome.hostMismatch);
  if (hostMismatch) cb.onMismatch();
  return {
    updated: { ...cur, status: "error", error: outcome.message, updatedAt: now },
    result: { errorCode: outcome.errorCode, ...(hostMismatch ? { hostMismatch: true, previousFingerprint: cur.trustedHostFingerprint } : {}) },
  };
}

/** Authentication material travels over pipes into a dedicated native agent or private short-lived socket. */
export class LocalConnectionExecutor implements ConnectionExecutionBackend {
  readonly #directory: string; readonly #fetch: typeof fetch; readonly #applications: ConnectionApplicationBackend;
  readonly #platform: NodeJS.Platform; readonly #getTrustMode?: () => ExecutionTrustMode;

  constructor(options: {
    stateDir: string; fetch?: typeof fetch; applications?: ConnectionApplicationBackend;
    platform?: NodeJS.Platform; getExecutionTrustMode?: () => ExecutionTrustMode;
  }) {
    this.#directory = path.join(options.stateDir, "connection-runtime");
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#platform = options.platform ?? process.platform;
    this.#applications = options.applications ?? new LocalConnectionApplications({ stateDir: options.stateDir, platform: this.#platform });
    this.#getTrustMode = options.getExecutionTrustMode;
  }

  #prepare(): void {
    check(!fs.existsSync(this.#directory) || (!fs.lstatSync(this.#directory).isSymbolicLink() && fs.statSync(this.#directory).isDirectory()), "连接运行目录无效。", "connection_storage_invalid");
    fs.mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.#directory, 0o700);
  }
  #knownHosts(c: ConnectionRecordView): string {
    check(/^connection-[a-f0-9-]{16,64}$/.test(c.id), "连接标识无效。");
    return path.join(this.#directory, `${c.id}.known-hosts`);
  }

  hasTrustedHost(c: ConnectionRecordView, expectedFingerprint?: string): boolean {
    if (c.kind !== "ssh" || !c.host) return false;
    try {
      const filePath = this.#knownHosts(c), stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || !stat.size || stat.size > MAX_KNOWN_HOSTS_BYTES) return false;
      const fp = computeSshKnownHostsFingerprint(fs.readFileSync(filePath, "utf8"), alias(c));
      return Boolean(fp && (!expectedFingerprint || fp === expectedFingerprint));
    } catch {
      return false;
    }
  }
  trustedHostPath = (c: ConnectionRecordView, expectedFingerprint?: string): string | undefined =>
    this.hasTrustedHost(c, expectedFingerprint) ? this.#knownHosts(c) : undefined;
  clearTrustedHost(c: ConnectionRecordView): void {
    if (c.kind === "ssh") fs.rmSync(this.#knownHosts(c), { force: true });
  }

  async scan(c: ConnectionRecordView, signal?: AbortSignal): Promise<ConnectionHostScan> {
    check(c.kind === "ssh" && c.host && !c.host.startsWith("-") && !/[\s\x00-\x1f\x7f]/.test(c.host), "请先填写有效的 SSH 主机地址。");
    const result = await captureSshProcess("ssh-keyscan", ["-T", "5", "-p", String(c.port ?? 22), "--", c.host], { timeoutMs: 10_000, signal });
    const keys = result.stdout.split(/\r?\n/).flatMap((line) => {
      const m = SSH_KEYSCAN_LINE.exec(line);
      return m ? [{ algorithm: m[1]!, data: m[2]! }] : [];
    });
    if (!keys.length) {
      const err = classifySshScanFailure({ host: c.host, platform: this.#platform });
      fail(err.message, err.code);
    }
    const unique = [...new Map(keys.map((k) => [`${k.algorithm} ${k.data}`, k])).values()];
    return { fingerprint: formatSshHostFingerprints(unique), lines: unique.map((k) => `${alias(c)} ${k.algorithm} ${k.data}`) };
  }

  async trust(c: ConnectionRecordView, scan: ConnectionHostScan): Promise<void> {
    this.#prepare();
    check(scan.lines.length && !scan.lines.some((l) => !l.startsWith(`${alias(c)} `) || /[\r\n]/.test(l)), "服务器指纹确认无效。");
    writeFileAtomic(this.#knownHosts(c), `${scan.lines.join("\n")}\n`, { fsync: false });
  }

  async probeSsh(c: ConnectionRecordView, secrets: ConnectionSecrets, signal?: AbortSignal): Promise<ConnectionSshProbeResult> {
    const { exitCode, stderr, output } = await this.#executeSsh(c, secrets, { kind: "ssh", command: "exit 0", timeoutMs: 15_000 }, signal);
    return { exitCode, stderr, output };
  }

  async execute(c: ConnectionRecordView, secrets: ConnectionSecrets, op: ConnectionUseOperation, signal?: AbortSignal): Promise<ConnectionUseResult> {
    signal?.throwIfAborted();
    check(op.kind !== "information", "资料读取需要通过任务的连接授权。", "connection_application_operation_invalid");
    check(op.kind !== "mcp" && c.kind !== "mcp", "MCP 连接须通过受管 MCP 连接池执行。", "connection_mcp_operation_invalid");
    if (c.kind === "app") {
      check(c.appId && op.kind === "app", "请使用该应用提供的操作。", "connection_application_operation_invalid");
      if (c.appId === "messages" || c.appId === "mail") {
        if (["messages.send", "mail.send", "mail.draft"].includes(op.action)) {
          check(c.username, "无法核验本机应用发送账号，请重新连接。", "connection_app_account_unavailable");
        }
        if (c.username) return this.#applications.execute(c.appId, secrets, op, signal, c.username);
      }
      return this.#applications.execute(c.appId, secrets, op, signal);
    }
    check(op.kind !== "app", "此连接不是预置应用。", "connection_application_operation_invalid");
    check(c.kind !== "custom", "此凭据尚未配置对应的执行方式。", "connection_adapter_unavailable");
    if (op.kind === "http") return this.#http(c, secrets, op, signal);
    const res = await this.#executeSsh(c, secrets, op, signal);
    return { kind: "ssh", output: res.output, exitCode: res.exitCode };
  }

  async #executeSsh(c: ConnectionRecordView, secrets: ConnectionSecrets, op: Extract<ConnectionUseOperation, { kind: "ssh" }>, signal?: AbortSignal): Promise<SshCaptureResult> {
    check(c.kind === "ssh" && c.host && c.username && (secrets.password || secrets.privateKey), "SSH 连接资料或凭据不完整。");
    check(this.#platform !== "win32", "此环境暂不支持安全的 SSH 凭据注入。", "connection_ssh_platform_unavailable");
    check(op.command.trim() && op.command.length <= 32_000 && !op.command.includes("\0"), "SSH 命令无效。");
    const timeout = op.timeoutMs ?? 30_000;
    check(Number.isSafeInteger(timeout) && timeout >= 1_000 && timeout <= 600_000, "SSH 超时范围无效。");
    const knownHostsPath = this.#knownHosts(c);
    this.#prepare();
    const session = await prepareSshAuthSession({
      host: c.host, port: c.port ?? 22, username: c.username, secrets, knownHostsPath,
      timeoutMs: timeout, forwardingMode: "none", platform: this.#platform, signal,
    });
    try {
      return await captureSshProcess("ssh", [...session.args, op.command], { signal, timeoutMs: timeout, environment: session.environment });
    } finally {
      await session.cleanup();
    }
  }

  async #http(c: ConnectionRecordView, secrets: ConnectionSecrets, op: Extract<ConnectionUseOperation, { kind: "http" }>, signal?: AbortSignal): Promise<ConnectionUseResult> {
    check(c.kind !== "ssh" && c.url, "此连接未配置 API 或站点地址。");
    const trusted = this.#getTrustMode?.() === "trusted";
    const base = validateConnectionUrl(c.url, {
      allowPrivateHttp: trusted, blockedCode: "connection_http_blocked", restrictedCode: "connection_http_restricted",
      strictMsg: "连接地址必须是无凭据的 HTTPS 地址。", sandboxMsg: "当前处于隔离沙箱模式，不允许执行内网 HTTP 连接；请改用 HTTPS 或切回本机信任模式。",
    });
    check(op.path.startsWith("/") && !op.path.startsWith("//") && !/[\x00-\x20\x7f\\]/.test(op.path) && op.path.length <= 4_096, "请求必须使用连接站点内的相对路径。");
    const target = new URL(op.path, base), method = op.method ?? "GET";
    check(target.origin === base.origin && !target.username && !target.password, "连接凭据不能发送到其他站点。");
    check(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method) && (op.body === undefined || (typeof op.body === "string" && op.body.length <= 64_000)) && !((method === "GET" || method === "HEAD") && op.body !== undefined), "HTTP 请求参数无效。");

    const authHeaderName = c.authType === "header" ? (c.headerName ?? "X-API-Key") : undefined;
    const headers = new Headers({ Accept: "application/json, text/plain;q=0.9" });
    for (const [name, value] of Object.entries(op.headers ?? {})) {
      const lower = name.toLowerCase();
      const ok = trusted ? /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,80}$/.test(name) && !FORBIDDEN_CUSTOM_HEADERS.has(lower) && lower !== authHeaderName?.toLowerCase() : /^(accept|content-type|if-match|if-none-match)$/i.test(name);
      check(ok && typeof value === "string" && value.length <= 1_024 && !/[\r\n]/.test(value), "请求头不在允许范围内。");
      headers.set(name, value);
    }
    if (op.body !== undefined && !headers.has("Content-Type")) {
      let isJson = false;
      try {
        isJson = (JSON.parse(op.body), true);
      } catch { /* text */ }
      headers.set("Content-Type", isJson ? "application/json" : "text/plain; charset=utf-8");
    }
    const authType = c.authType ?? (c.kind === "account" ? "basic" : "bearer");
    if (authType === "basic") {
      check(c.username && secrets.password && !c.username.includes(":"), "账号密码不完整。");
      headers.set("Authorization", `Basic ${Buffer.from(`${c.username}:${secrets.password}`).toString("base64")}`);
    } else if (authType === "header") {
      const name = authHeaderName ?? "X-API-Key";
      check(isSafeAuthHeader(name) && secrets.apiKey && !/[\r\n]/.test(secrets.apiKey), "API 认证信息无效。");
      headers.set(name, secrets.apiKey);
    } else {
      check(secrets.apiKey && !/[\r\n]/.test(secrets.apiKey), "API Key 缺失或无效。");
      headers.set("Authorization", `Bearer ${secrets.apiKey}`);
    }

    const reqSignal = combineAbortSignal(signal, 30_000)!;
    let url = target, curMethod: string = method, curHeaders = headers, curBody: RequestInit["body"] = op.body, response: Response | undefined;
    for (let hop = 0; hop <= (trusted ? MAX_SAFE_HTTP_REDIRECTS : 0); hop++) {
      try {
        response = await this.#fetch(url, { method: curMethod, headers: curHeaders, body: curBody, redirect: trusted ? "manual" : "error", signal: reqSignal });
      } catch {
        fail("连接请求未完成，请检查网络或授权状态。", "connection_http_failed");
      }
      if (!trusted || !SAFE_HTTP_REDIRECT_STATUSES.has(response.status)) break;
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      check(hop < MAX_SAFE_HTTP_REDIRECTS, "HTTP 重定向次数过多。", "connection_redirect_limit");
      const next = prepareSafeHttpRedirect({ status: response.status, location, currentUrl: url, initialOrigin: base.origin, method: curMethod, headers: curHeaders, body: curBody, authHeaderName });
      check(next.url.protocol !== "http:" || isPrivateOrLoopbackHost(next.url.hostname), "重定向目标不允许降级到公网明文 HTTP。", "connection_redirect_blocked");
      check(next.url.protocol === "https:" || next.url.protocol === "http:", "重定向目标协议无效。", "connection_redirect_blocked");
      ({ url, method: curMethod, headers: curHeaders, body: curBody } = next);
      response = undefined;
    }
    check(response, "HTTP 重定向次数过多。", "connection_redirect_limit");
    try {
      // A HEAD response may advertise the resource size without sending a body.
      const output = response.body ? new TextDecoder().decode(await readBoundedResponseBuffer(response, MAX_OUTPUT)) : "";
      return { kind: "http", status: response.status, output };
    } catch (error) {
      if (!isKuloHttpError(error) || error.code !== "upstream_response_too_large") throw error;
      // A redirect to GET does not make it safe to repeat the original write.
      const hint = method === "GET" || method === "HEAD"
        ? "请缩小查询范围或分页读取。" : "请求可能已生效，请先核对结果，切勿重复提交。";
      throw new KuloHttpError(413, HTTP_RESPONSE_TOO_LARGE,
        `已收到 HTTP ${response.status}，响应超过 ${MAX_OUTPUT} 字节，未返回正文。${hint}`,
        { details: { upstreamStatus: response.status } });
    }
  }
}
