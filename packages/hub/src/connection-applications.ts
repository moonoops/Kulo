import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  redactSensitiveText,
  type ConnectionApplicationDefinition, type ConnectionApplicationId, type ConnectionApplicationView,
  type ConnectionRecordView, type ConnectionSecrets, type ConnectionUseOperation,
  type ConnectionUseResult, type NativeAppPermissionKind,
} from "@kulo/protocol";
import { ensureCachedBinary, runManagedCommand } from "./archive-source-installer.js";
import { assertAllowedKeys, boundedText, checkInt, combineAbortSignal, isPlainRecord, kset, raiseHttp } from "./capability-helpers.js";
import { KuloHttpError, isKuloHttpError } from "./core/errors.js";
import { cloneJson } from "./core/json-store.js";
import { compact } from "./core/validation.js";

export type ConnectionApplicationOperation = Extract<ConnectionUseOperation, { kind: "app" }>;
export type WebConnectionApplicationId = "github" | "figma";
type NativeApplicationId = "messages" | "mail";

export interface ConnectionApplicationBackend {
  probe(appId: ConnectionApplicationId, secrets: ConnectionSecrets, signal?: AbortSignal, options?: { requestPermission?: boolean }): Promise<{ username?: string }>;
  execute(appId: ConnectionApplicationId, secrets: ConnectionSecrets, operation: ConnectionApplicationOperation, signal?: AbortSignal): Promise<ConnectionUseResult>;
}
export interface NativeApplicationRequest {
  appId: NativeApplicationId; action: string; params?: Record<string, unknown>; requestPermission?: boolean; databasePath?: string;
}
export type NativeApplicationRunner = (request: NativeApplicationRequest, signal?: AbortSignal) => Promise<Record<string, unknown>>;
export interface NativeConnectionApplicationsOptions {
  stateDir?: string; platform?: NodeJS.Platform; messagesDatabasePath?: string; runner?: NativeApplicationRunner; binaryPath?: string;
}
export interface ApplicationProbeCacheEntry { revision: number; at: number; connected: boolean; error?: string }

const NATIVE_PERMISSION_URLS: Record<NativeAppPermissionKind, string> = {
  "full-disk-access": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
  automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  "local-network": "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
};
const MAIL_SEND_P =
  "to: string[]，必填且非空，元素为邮箱地址；subject: string、body: string，均必填；" +
  "cc?: string[]；bcc?: string[]；sender?: string，须为已配置的发件邮箱；收件人总数最多 20。";

type ActRow = [string, string, boolean, string];
const mkApp = (
  id: ConnectionApplicationId, name: string, description: string, authentication: "macos" | "token",
  helpUrl: string, instructions: string[], actions: ActRow[],
): ConnectionApplicationDefinition => Object.freeze({
  id, name, description, authentication, helpUrl,
  instructions: Object.freeze([...instructions]) as string[],
  actions: Object.freeze(actions.map(([aid, label, readOnly, parameters]) => Object.freeze({ id: aid, label, readOnly, parameters }))) as ConnectionApplicationDefinition["actions"],
});

export const NATIVE_CONNECTION_APPLICATIONS: ConnectionApplicationDefinition[] = [
  mkApp("messages", "信息", "读取本机对话并发送 iMessage 或短信。", "macos", "https://support.apple.com/guide/mac-help/mh32356/mac", [
    "先在本机信息 App 登录账号。",
    "点击授权后允许 Kulo 自动化控制信息。",
    "在「完全磁盘访问权限」允许运行 Kulo 的应用并重启。",
  ], [
    ["messages.list", "列出对话", true, "limit?: integer，1–50，默认 20。"],
    ["messages.read", "读取消息", true, "chatId: string，必填，使用 messages.list 返回的 GUID；limit?: integer，1–50，默认 20；before?: string，正整数 messageId，读取其之前的消息。"],
    ["messages.send", "发送消息", false, 'text: string，必填；chatId?: string（对话 GUID）与 to?: string（手机号或邮箱）必须且只能提供一个；service?: "iMessage" | "SMS"，to 默认 iMessage，chatId 默认所属服务。'],
  ]),
  mkApp("mail", "邮件", "读取本机邮件、保存草稿并发送邮件。", "macos", "https://support.apple.com/guide/mac-help/mchla1b1e1fe/mac", [
    "先在本机邮件 App 添加并启用邮箱。",
    "点击授权后允许 Kulo 自动化控制邮件。",
    "若未弹窗请在系统设置「自动化」中开启。",
  ], [
    ["mail.list", "列出邮件", true, "account?: string；mailbox?: 默认 inbox；limit?: 1..50；unreadOnly?: boolean"],
    ["mail.read", "读取邮件", true, "messageId: 正整数必填；account?；mailbox?: 默认 inbox"],
    ["mail.draft", "保存草稿", false, MAIL_SEND_P],
    ["mail.send", "发送邮件", false, MAIL_SEND_P],
  ]),
];

export const WEB_CONNECTION_APPLICATIONS: ConnectionApplicationDefinition[] = [
  mkApp("github", "GitHub", "读取与管理议题", "token", "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens", [
    "在 GitHub Developer settings 创建 Fine-grained Personal access token。",
    "按需授予目标仓库 Issues Read-only 或 Read and write。",
    "将 Token 填入保密输入框。",
  ], [
    ["list_issues", "查看 Issue 列表", true, "owner、repo 必填；state?: open|closed|all；limit?: 1..100；page?: 1..10"],
    ["read_issue", "读取 Issue", true, "owner、repo、issue_number（正整数）必填"],
    ["create_issue", "创建 Issue", false, "owner、repo、title（单行<=256）必填；body?: <=32000"],
    ["comment_issue", "发表 Issue 评论", false, "owner、repo、issue_number、body（<=32000）必填"],
  ]),
  mkApp("figma", "Figma", "读取文件和节点，查看与发表评论。", "token", "https://developers.figma.com/docs/rest-api/personal-access-tokens/", [
    "在 Figma Settings → Security 生成 Personal access token。",
    "选择 current_user:read、file_content:read、file_comments:read（评论需加 file_comments:write）。",
    "设置有效期并将 Token 填入保密输入框。",
  ], [
    ["read_file", "读取文件", true, "file_key 必填；depth?: 1..10（默认 2）"],
    ["read_nodes", "读取节点", true, "file_key、ids（1..50 个节点 ID）必填；depth?: 1..10"],
    ["list_comments", "查看评论", true, "file_key 必填；limit?: 1..100（默认 30）"],
    ["create_comment", "发表评论", false, "file_key、message（<=32000）必填；comment_id?"],
  ]),
];

export const CONNECTION_APPLICATIONS: readonly ConnectionApplicationDefinition[] = Object.freeze([
  ...NATIVE_CONNECTION_APPLICATIONS, ...WEB_CONNECTION_APPLICATIONS,
]);

export const getConnectionApplication = (appId: unknown): ConnectionApplicationDefinition =>
  CONNECTION_APPLICATIONS.find((item) => item.id === appId) ?? raiseHttp(400, "connection_application_unknown", "此应用暂不支持连接。");

export async function probeAppForSave(
  appId: unknown, secrets: ConnectionSecrets, applications: ConnectionApplicationBackend,
  signal: AbortSignal, requestPermission: boolean, assertReady: () => void, validateUsername: (raw: string) => string | undefined,
): Promise<string | undefined> {
  const app = getConnectionApplication(appId);
  if (app.authentication === "token" && !secrets.apiKey) raiseHttp(409, "connection_credential_missing", "请填写应用访问令牌。");
  const res = await applications.probe(app.id, secrets, signal, { requestPermission });
  assertReady();
  return res.username !== undefined ? validateUsername(res.username) : undefined;
}

/** Probes configured application connections (30s cache) to build snapshot views. */
export function probeApplicationViews<
  T extends Pick<ConnectionRecordView, "id" | "kind" | "appId" | "status" | "revision" | "error">,
>(opts: {
  getRecord: (id: string) => T | undefined; allRecords: () => readonly T[];
  platform: NodeJS.Platform; probes: Map<string, ApplicationProbeCacheEntry>;
  applications: ConnectionApplicationBackend; getSecrets: (rec: T) => Promise<ConnectionSecrets>;
  trackAbort: <R>(tid: string, cid: string, fn: (sig: AbortSignal) => Promise<R>, o: { timeoutMs: number }) => Promise<R>;
}): Promise<ConnectionApplicationView[]> {
  return Promise.all(CONNECTION_APPLICATIONS.map(async (def): Promise<ConnectionApplicationView> => {
    const rec = opts.allRecords().find((i) => i.kind === "app" && i.appId === def.id);
    if (def.authentication === "macos" && opts.platform !== "darwin") {
      return compact({ ...cloneJson(def), status: "unavailable" as const, connectionId: rec?.id, error: "此应用需要在 Mac 上连接。" });
    }
    if (!rec) return { ...cloneJson(def), status: "disconnected" };
    if (rec.status !== "verified") return { ...cloneJson(def), status: "needs_attention", connectionId: rec.id, error: rec.error ?? "请重新连接以完成授权。" };
    let probe = opts.probes.get(rec.id);
    if (!probe || probe.revision !== rec.revision || Date.now() - probe.at > 30_000) {
      probe = await opts.trackAbort(`application-probe:${rec.id}`, rec.id, async (sig) => {
        try {
          const secrets = await opts.getSecrets(rec);
          sig.throwIfAborted();
          await opts.applications.probe(def.id, secrets, sig, { requestPermission: false });
          sig.throwIfAborted();
          return { revision: rec.revision, at: Date.now(), connected: true };
        } catch {
          return { revision: rec.revision, at: Date.now(), connected: false, error: "应用暂不可用，请检查连接或授权。" };
        }
      }, { timeoutMs: 15_000 });
      if (opts.getRecord(rec.id)?.revision === rec.revision) opts.probes.set(rec.id, probe);
    }
    const live = opts.getRecord(rec.id);
    if (!live) return { ...cloneJson(def), status: "disconnected" };
    if (live.revision !== rec.revision) return { ...cloneJson(def), status: "needs_attention", error: "连接已更新，请刷新后重试。" };
    return compact({ ...cloneJson(def), status: probe.connected ? "connected" as const : "needs_attention" as const, connectionId: rec.id, error: probe.error });
  }));
}

// --- Native macOS Applications ---

const NATIVE_ERRORS: Record<string, string> = {
  connection_app_platform_unavailable: "本机应用仅支持 macOS。",
  connection_app_unavailable: "本机应用组件不可用，请更新或重装 Kulo。",
  connection_app_not_running: "请先打开本机信息或邮件 App 再重试。",
  connection_app_automation_required: "请在系统设置允许 Kulo 自动化控制此应用。",
  connection_messages_full_disk_access_required: "无法读取信息数据库，请授予完全磁盘访问权限后重启 Kulo。",
  connection_messages_database_missing: "本机信息数据库不存在，请先登录信息 App。",
  connection_messages_schema_unsupported: "当前信息数据库格式不受支持，请更新 Kulo。",
  connection_app_account_unavailable: "本机应用没有已启用的登录账号。",
  connection_app_mailbox_unavailable: "未找到对应邮箱或邮件。",
  connection_app_target_unavailable: "未找到对应的信息对话或发送账号。",
  connection_app_invalid_parameters: "应用操作参数无效。",
  connection_app_send_rejected: "应用未接受发送请求，请检查账号与收件人。",
  connection_app_delivery_unknown: "发送结果未确认，请先在本机应用中检查，避免重复发送。",
  connection_app_cancelled: "本机应用操作已取消。",
  connection_app_timeout: "本机应用操作超时，请重试。",
  connection_app_failed: "本机应用操作未完成，请检查授权状态。",
};
const BEFORE_DISPATCH = kset(
  "connection_app_invalid_parameters connection_app_platform_unavailable connection_app_not_running "
  + "connection_app_automation_required connection_app_account_unavailable connection_app_mailbox_unavailable "
  + "connection_app_target_unavailable connection_app_send_rejected connection_app_delivery_unknown",
);
const EMAIL_RE = /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/;
const NATIVE_KEYS: Record<string, ReadonlySet<string>> = {
  "messages.list": kset("limit"), "messages.read": kset("chatId limit before"), "messages.send": kset("chatId to text service"),
  "mail.list": kset("account mailbox limit unreadOnly"), "mail.read": kset("messageId account mailbox"),
  "mail.draft": kset("to cc bcc subject body sender"), "mail.send": kset("to cc bcc subject body sender"),
};
function failNative(code: keyof typeof NATIVE_ERRORS): never {
  return raiseHttp(code === "connection_app_invalid_parameters" ? 400 : 409, code, NATIVE_ERRORS[code]!);
}
function badNative(): never {
  return failNative("connection_app_invalid_parameters");
}
const isNativeWrite = (a: string): boolean => a === "messages.send" || a === "mail.send" || a === "mail.draft";
const nativeText = (v: unknown, max: number, required = false, multiline = false): string | undefined =>
  boundedText(v, max, badNative, { optional: !required, multiline, utf8Bytes: true });
function nativePositiveId(v: unknown, maxBig = 9_223_372_036_854_775_807n): string {
  if (typeof v !== "string" || !/^[1-9][0-9]{0,18}$/.test(v) || BigInt(v) > maxBig) badNative();
  return v;
}
const nativeEmail = (v: unknown): string => {
  const addr = nativeText(v, 320, true)!;
  if (!EMAIL_RE.test(addr)) badNative();
  return addr;
};
const nativeRecipients = (v: unknown, required = false): string[] => {
  if (v === undefined && !required) return [];
  if (!Array.isArray(v) || v.length > 20 || (required && !v.length)) badNative();
  return v.map(nativeEmail);
};

function parseNativeParams(appId: NativeApplicationId, action: string, raw: unknown): Record<string, unknown> {
  const allowed = NATIVE_KEYS[action];
  if (!action.startsWith(`${appId}.`) || !allowed) badNative();
  const input = assertAllowedKeys(raw === undefined ? {} : raw, allowed, badNative, true);
  if (action === "messages.list") return { limit: checkInt(input.limit, 1, 50, badNative, 20) };
  if (action === "messages.read") {
    return compact({ chatId: nativeText(input.chatId, 1_024, true), limit: checkInt(input.limit, 1, 50, badNative, 20), before: input.before !== undefined ? nativePositiveId(input.before) : undefined });
  }
  if (action === "messages.send") {
    const chatId = nativeText(input.chatId, 1_024), to = nativeText(input.to, 320);
    if (Boolean(chatId) === Boolean(to) || (input.service !== undefined && !["iMessage", "SMS"].includes(String(input.service)))) badNative();
    if (to && !/^\+?[0-9][0-9 ()-]{4,30}$/.test(to) && !EMAIL_RE.test(to)) badNative();
    return compact({ chatId, to: chatId ? undefined : to, text: nativeText(input.text, 64_000, true, true), service: input.service });
  }
  if (action === "mail.list" || action === "mail.read") {
    if (input.unreadOnly !== undefined && typeof input.unreadOnly !== "boolean") badNative();
    return compact({
      account: nativeText(input.account, 512), mailbox: nativeText(input.mailbox, 512),
      ...(action === "mail.list" ? { limit: checkInt(input.limit, 1, 50, badNative, 20), unreadOnly: input.unreadOnly ?? false } : { messageId: nativePositiveId(input.messageId, BigInt(Number.MAX_SAFE_INTEGER)) }),
    });
  }
  const to = nativeRecipients(input.to, true), cc = nativeRecipients(input.cc), bcc = nativeRecipients(input.bcc);
  if (to.length + cc.length + bcc.length > 20) badNative();
  return compact({ to, cc, bcc, subject: nativeText(input.subject, 2_000, true), body: nativeText(input.body, 64_000, true, true), sender: input.sender !== undefined ? nativeEmail(input.sender) : undefined });
}

export class NativeConnectionApplications {
  readonly #options: NativeConnectionApplicationsOptions;
  readonly #stateDir: string;
  #helperPromise?: Promise<string>;
  constructor(options: NativeConnectionApplicationsOptions = {}) {
    this.#options = options;
    this.#stateDir = path.resolve(options.stateDir ?? process.env.KULO_STATE_DIR ?? path.join(process.cwd(), ".kulo-state"));
  }
  #assertPlatform(appId: string): asserts appId is NativeApplicationId {
    if (appId !== "messages" && appId !== "mail") badNative();
    if ((this.#options.platform ?? process.platform) !== "darwin") failNative("connection_app_platform_unavailable");
  }
  #messagesDbPath = (): string => this.#options.messagesDatabasePath ?? path.join(os.homedir(), "Library", "Messages", "chat.db");

  async #helper(): Promise<string> {
    if (this.#options.binaryPath) return this.#options.binaryPath;
    const nativeDir = fileURLToPath(new URL("../native/", import.meta.url));
    return this.#helperPromise ??= ensureCachedBinary({
      dir: path.join(this.#stateDir, ".secure", "native-applications"), prefix: "kulo-native-applications",
      bundledPath: fileURLToPath(new URL("./kulo-native-applications", import.meta.url)),
      digestParts: [fs.readFileSync(path.join(nativeDir, "kulo-native-applications.m")), fs.readFileSync(path.join(nativeDir, "kulo-native-applications.js"))],
      build: async (outputPath) => {
        const builder = await import(new URL("../scripts/build-native-applications.mjs", import.meta.url).href) as { buildNativeApplications(o: { outputPath: string }): Promise<void> };
        await builder.buildNativeApplications({ outputPath });
      },
      onFail: () => failNative("connection_app_unavailable"),
    }).catch(() => ((this.#helperPromise = undefined), failNative("connection_app_unavailable")));
  }

  async #run(request: NativeApplicationRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    if (this.#options.runner) return this.#options.runner(structuredClone(request), signal);
    const binary = await this.#helper();
    signal?.throwIfAborted();
    const limitCtrl = new AbortController(), runSig = combineAbortSignal(signal) ? AbortSignal.any([signal!, limitCtrl.signal]) : limitCtrl.signal;
    try {
      const res = await runManagedCommand(binary, [], {
        cwd: os.tmpdir(), env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: os.homedir(), LANG: "en_US.UTF-8" },
        stdin: JSON.stringify(request), signal: runSig, timeoutMs: request.requestPermission ? 90_000 : 30_000,
        maxOutputBytes: 256 * 1024, maxTailChars: 256 * 1024, detached: false, ignoreStderr: true, onOutputLimit: () => limitCtrl.abort(),
      }).catch(() => failNative("connection_app_unavailable"));
      if (res.aborted || res.overflow || res.timedOut || res.code !== 0) {
        failNative(isNativeWrite(request.action) ? "connection_app_delivery_unknown" : res.timedOut ? "connection_app_timeout" : res.aborted || res.overflow ? "connection_app_cancelled" : "connection_app_failed");
      }
      const decoded: unknown = JSON.parse(res.stdout);
      if (!isPlainRecord(decoded)) failNative("connection_app_failed");
      if (decoded.ok !== true) {
        const c = isPlainRecord(decoded.error) && typeof decoded.error.code === "string" && Object.hasOwn(NATIVE_ERRORS, decoded.error.code) ? decoded.error.code : "connection_app_failed";
        failNative(c);
      }
      if (!isPlainRecord(decoded.result)) failNative("connection_app_failed");
      return decoded.result;
    } catch (error) {
      const code = isKuloHttpError(error) ? error.code : "";
      if (isNativeWrite(request.action) && !BEFORE_DISPATCH.has(code)) failNative("connection_app_delivery_unknown");
      throw error;
    }
  }

  async probe(appId: string, _secrets: ConnectionSecrets, signal?: AbortSignal, options?: { requestPermission?: boolean }): Promise<{ username?: string }> {
    this.#assertPlatform(appId);
    const requestPermission = options?.requestPermission === true;
    const probeDb = async () => {
      if ((await this.#run({ appId, action: "messages.probe_read", databasePath: this.#messagesDbPath() }, signal)).readable !== true) {
        failNative("connection_messages_full_disk_access_required");
      }
    };
    if (appId === "messages" && !requestPermission) await probeDb();
    const result = await this.#run({ appId, action: "probe", requestPermission }, signal);
    if (appId === "messages" && requestPermission) await probeDb();
    if (result.authorized !== true || result.accountReady !== true || (appId === "mail" && result.readable !== true)) failNative("connection_app_account_unavailable");
    return compact({ username: typeof result.username === "string" && result.username.length <= 256 ? result.username : undefined });
  }

  async execute(appId: string, _secrets: ConnectionSecrets, operation: ConnectionApplicationOperation, signal?: AbortSignal): Promise<ConnectionUseResult> {
    this.#assertPlatform(appId);
    if (!operation || operation.kind !== "app" || typeof operation.action !== "string") badNative();
    const result = await this.#run(compact({
      appId, action: operation.action, params: parseNativeParams(appId, operation.action, operation.params),
      requestPermission: false, databasePath: appId === "messages" && operation.action !== "messages.send" ? this.#messagesDbPath() : undefined,
    }), signal);
    const output = JSON.stringify(result);
    if (Buffer.byteLength(output, "utf8") > 128 * 1024) failNative("connection_app_failed");
    return { kind: "app", output };
  }
}

export async function openNativePermissionSettings(
  kind: unknown, options: { platform?: NodeJS.Platform; launcher?: (url: string) => Promise<void> } = {},
): Promise<void> {
  if (typeof kind !== "string" || !Object.hasOwn(NATIVE_PERMISSION_URLS, kind)) badNative();
  if ((options.platform ?? process.platform) !== "darwin") failNative("connection_app_platform_unavailable");
  const url = NATIVE_PERMISSION_URLS[kind as NativeAppPermissionKind];
  if (options.launcher) return options.launcher(url);
  const openErr = (): never => raiseHttp(502, "connection_permission_settings_failed", "未能打开系统设置，请手动在「隐私与安全性」完成授权。");
  const res = await runManagedCommand("/usr/bin/open", [url], {
    cwd: os.tmpdir(), env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, detached: false, ignoreStdout: true, ignoreStderr: true,
  }).catch(() => openErr());
  if (res.timedOut || res.code !== 0) openErr();
}

// --- Web Applications (GitHub & Figma) ---

const MAX_WEB_RESPONSE_BYTES = 4 * 1024 * 1024, MAX_WEB_OUTPUT_CHARS = 64_000;
const WEB_ORIGINS = { github: "https://api.github.com", figma: "https://api.figma.com" } as const;
const WEB_STATUS_ERR: Record<number, [string, string]> = {
  401: ["connection_app_authorization_failed", "应用授权无效或权限不足，请更新 Token。"],
  403: ["connection_app_authorization_failed", "应用授权无效或权限不足，请更新 Token。"],
  404: ["connection_app_resource_unavailable", "目标资源不存在或当前账号无权访问。"],
  429: ["connection_app_rate_limited", "应用调用频率受限，请稍后再试。"],
};

export class WebConnectionApplicationError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
    this.name = "WebConnectionApplicationError";
  }
}
function failWeb(message: string, code = "connection_app_invalid_input", status = 400): never {
  throw new WebConnectionApplicationError(code, message, status);
}
function checkWeb(cond: unknown, message: string, code = "connection_app_invalid_input", status = 400): asserts cond {
  if (!cond) failWeb(message, code, status);
}
function invalidWebRes(): never {
  return failWeb("平台返回的数据格式无效。", "connection_app_response_invalid", 502);
}
function failUnconfirmed(): never {
  return failWeb("平台操作结果尚未确认，请先检查平台记录后再重试。", "connection_app_write_unconfirmed", 502);
}
function failCancelled(): never {
  return failWeb("应用操作已取消或超时。", "connection_app_cancelled", 409);
}
function webAppId(v: unknown): WebConnectionApplicationId {
  return v === "github" || v === "figma" ? v : failWeb("此应用不支持网页 API 操作。", "connection_app_unsupported");
}
const webText = (v: unknown, label: string, max: number, optional = false): string | undefined =>
  boundedText(v, max, () => failWeb(`${label}无效。`), { optional, multiline: true });
const webSeg = (v: unknown, label: string, re: RegExp, max = 128): string => {
  const s = webText(v, label, max)!;
  if (!re.test(s) || s === "." || s === "..") failWeb(`${label}无效。`);
  return s;
};
const webInt = (v: unknown, label: string, min: number, max: number, fallback?: number) => checkInt(v, min, max, () => failWeb(`${label}无效。`), fallback);

function formatIssue(v: unknown, short = false): Record<string, unknown> {
  if (!isPlainRecord(v) || !Number.isSafeInteger(v.number) || (v.number as number) < 1 || typeof v.title !== "string") invalidWebRes();
  const body = typeof v.body === "string" ? v.body : "", max = short ? 512 : 32_000;
  return {
    number: v.number, title: v.title, state: v.state, body: body.slice(0, max), ...(body.length > max ? { bodyTruncated: true } : {}),
    url: v.html_url, author: isPlainRecord(v.user) ? v.user.login : undefined, comments: v.comments,
    isPullRequest: Boolean(v.pull_request), createdAt: v.created_at, updatedAt: v.updated_at,
  };
}
function formatComment(v: unknown, id: WebConnectionApplicationId): Record<string, unknown> {
  if (!isPlainRecord(v) || (id === "github" ? !Number.isSafeInteger(v.id) || (v.id as number) < 1 : typeof v.id !== "string" || !v.id)) invalidWebRes();
  const msg = id === "github" ? v.body : v.message;
  if (typeof msg !== "string") invalidWebRes();
  return {
    id: v.id, message: msg.slice(0, 32_000), ...(msg.length > 32_000 ? { messageTruncated: true } : {}),
    author: isPlainRecord(v.user) ? (id === "github" ? v.user.login : v.user.handle) : undefined, createdAt: v.created_at,
    ...(id === "figma" ? { parentId: v.parent_id, resolvedAt: v.resolved_at, position: v.client_meta } : { url: v.html_url }),
  };
}

type WebActionTuple = [
  ReadonlySet<string>,
  (i: Record<string, unknown>) => Record<string, unknown>,
  (p: Record<string, unknown>) => [string, ("GET" | "POST")?, unknown?],
  (res: { data: unknown; hasNextPage: boolean }, p: Record<string, unknown>) => unknown,
];
const ghBase = (i: Record<string, unknown>) => ({ owner: webSeg(i.owner, "仓库所有者", /^[A-Za-z0-9][A-Za-z0-9-]*$/, 39), repo: webSeg(i.repo, "仓库名", /^[A-Za-z0-9_.-]+$/, 100) });
const ghRoot = (p: Record<string, unknown>) => `/repos/${encodeURIComponent(p.owner as string)}/${encodeURIComponent(p.repo as string)}/issues`;
const figRoot = (p: Record<string, unknown>) => `/v1/files/${encodeURIComponent(p.file_key as string)}`;
const figKey = (i: Record<string, unknown>) => webSeg(i.file_key, "Figma 文件标识", /^[A-Za-z0-9_-]+$/);
const figTree = (field: "document" | "nodes") => (res: { data: unknown }, p: Record<string, unknown>) => {
  if (!isPlainRecord(res.data) || !isPlainRecord(res.data[field])) invalidWebRes();
  return { name: res.data.name, lastModified: res.data.lastModified, version: res.data.version, depth: p.depth, [field]: res.data[field] };
};

const WEB_ACTIONS: Record<WebConnectionApplicationId, Record<string, WebActionTuple>> = {
  github: {
    list_issues: [
      kset("owner repo state limit page"),
      (i) => {
        const state = i.state ?? "open";
        if (state !== "open" && state !== "closed" && state !== "all") failWeb("Issue 状态无效。");
        return { ...ghBase(i), state, limit: webInt(i.limit, "结果数量", 1, 100, 30), page: webInt(i.page, "页码", 1, 10, 1) };
      },
      (p) => [`${ghRoot(p)}?${new URLSearchParams({ state: p.state as string, per_page: String(p.limit), page: String(p.page) })}`],
      (res, p) => Array.isArray(res.data) ? { issues: res.data.slice(0, p.limit as number).map((x) => formatIssue(x, true)), page: p.page, limit: p.limit, hasMore: res.hasNextPage } : invalidWebRes(),
    ],
    read_issue: [kset("owner repo issue_number"), (i) => ({ ...ghBase(i), issue_number: webInt(i.issue_number, "Issue 编号", 1, Number.MAX_SAFE_INTEGER) }), (p) => [`${ghRoot(p)}/${p.issue_number}`], (res) => formatIssue(res.data)],
    create_issue: [
      kset("owner repo title body"),
      (i) => {
        const title = webText(i.title, "Issue 标题", 256)!;
        if (/[\r\n\t]/.test(title)) failWeb("Issue 标题应为单行。");
        return compact({ ...ghBase(i), title, body: webText(i.body, "Issue 内容", 32_000, true) });
      },
      (p) => [ghRoot(p), "POST", compact({ title: p.title, body: p.body })],
      (res) => formatIssue(res.data),
    ],
    comment_issue: [
      kset("owner repo issue_number body"),
      (i) => ({ ...ghBase(i), issue_number: webInt(i.issue_number, "Issue 编号", 1, Number.MAX_SAFE_INTEGER), body: webText(i.body, "评论内容", 32_000)! }),
      (p) => [`${ghRoot(p)}/${p.issue_number}/comments`, "POST", { body: p.body }],
      (res) => formatComment(res.data, "github"),
    ],
  },
  figma: {
    read_file: [kset("file_key depth"), (i) => ({ file_key: figKey(i), depth: webInt(i.depth, "节点深度", 1, 10, 2) }), (p) => [`${figRoot(p)}?depth=${p.depth}`], figTree("document")],
    read_nodes: [
      kset("file_key ids depth"),
      (i) => {
        if (!Array.isArray(i.ids) || !i.ids.length || i.ids.length > 50) failWeb("请选择 1 到 50 个 Figma 节点。");
        return { file_key: figKey(i), ids: [...new Set(i.ids.map((v) => webSeg(v, "Figma 节点标识", /^[A-Za-z0-9_:;-]+$/)))], depth: webInt(i.depth, "节点深度", 1, 10, 2) };
      },
      (p) => [`${figRoot(p)}/nodes?${new URLSearchParams({ ids: (p.ids as string[]).join(","), depth: String(p.depth) })}`],
      figTree("nodes"),
    ],
    list_comments: [
      kset("file_key limit"),
      (i) => ({ file_key: figKey(i), limit: webInt(i.limit, "结果数量", 1, 100, 30) }),
      (p) => [`${figRoot(p)}/comments?as_md=true`],
      (res, p) => {
        if (!isPlainRecord(res.data) || !Array.isArray(res.data.comments)) invalidWebRes();
        const c = res.data.comments;
        return { comments: c.slice(0, p.limit as number).map((x) => formatComment(x, "figma")), total: c.length, truncated: c.length > (p.limit as number) };
      },
    ],
    create_comment: [
      kset("file_key message comment_id"),
      (i) => compact({ file_key: figKey(i), message: webText(i.message, "评论内容", 32_000)!, comment_id: i.comment_id === undefined ? undefined : webSeg(i.comment_id, "评论标识", /^[A-Za-z0-9_-]+$/) }),
      (p) => [`${figRoot(p)}/comments`, "POST", compact({ message: p.message, comment_id: p.comment_id })],
      (res) => formatComment(res.data, "figma"),
    ],
  },
};

export function isWebApplicationActionReadOnly(id: string, action: string): boolean {
  const found = WEB_CONNECTION_APPLICATIONS.find((item) => item.id === webAppId(id))?.actions.find((a) => a.id === action);
  return found ? found.readOnly : failWeb("此应用不支持该操作。", "connection_app_action_unsupported");
}

export function validateWebApplicationOperation(id: string, operation: ConnectionApplicationOperation): ConnectionApplicationOperation {
  const app = webAppId(id);
  if (!isPlainRecord(operation) || operation.kind !== "app" || typeof operation.action !== "string") failWeb("应用操作格式无效。");
  assertAllowedKeys(operation, kset("kind action params"), () => failWeb("应用操作包含不支持的参数。"));
  isWebApplicationActionReadOnly(app, operation.action);
  const input = assertAllowedKeys(operation.params ?? {}, WEB_ACTIONS[app][operation.action]![0], () => failWeb("应用操作包含不支持的参数。"), true);
  return { kind: "app", action: operation.action, params: WEB_ACTIONS[app][operation.action]![1](input) };
}

async function readBoundedWebJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const len = Number(response.headers.get("content-length"));
  if (Number.isFinite(len) && len > MAX_WEB_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    failWeb("平台响应过大，请缩小读取范围。", "connection_app_response_too_large", 413);
  }
  if (!response.body) invalidWebRes();
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if ((total += value.byteLength) > MAX_WEB_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        failWeb("平台响应过大，请缩小读取范围。", "connection_app_response_too_large", 413);
      }
      chunks.push(value);
    }
    signal.throwIfAborted();
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      return invalidWebRes();
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export class WebConnectionApplications {
  readonly #fetch: typeof globalThis.fetch;
  constructor(options: { fetch?: typeof globalThis.fetch } = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
  }
  #redact = (value: string, secrets: ConnectionSecrets): string =>
    redactSensitiveText(value, Object.values(secrets).filter((v): v is string => typeof v === "string" && Boolean(v)).flatMap((v) => [v, v.trim()]));

  async #request(id: WebConnectionApplicationId, secrets: ConnectionSecrets, reqPath: string, method: "GET" | "POST", body: unknown, signal?: AbortSignal) {
    checkWeb(!signal?.aborted, "应用操作已取消。", "connection_app_cancelled", 409);
    const rawTok = secrets.apiKey;
    checkWeb(typeof rawTok === "string" && rawTok.trim() && rawTok.length <= 16_384 && !/[\x00-\x1f\x7f]/.test(rawTok) && /^[\x21-\x7e]+$/.test(rawTok.trim()), "请填写有效的个人访问 Token。", "connection_app_credential_missing", 409);
    const token = rawTok.trim(), url = new URL(reqPath, WEB_ORIGINS[id]);
    checkWeb(url.origin === WEB_ORIGINS[id] && url.protocol === "https:", "应用 API 地址无效。");
    const headers = new Headers(id === "github" ? { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2026-03-10", "User-Agent": "Kulo" } : { Accept: "application/json", "X-Figma-Token": token });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const reqSignal = combineAbortSignal(signal, 20_000)!;
    let response: Response;
    try {
      response = await this.#fetch(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), redirect: "error", signal: reqSignal });
    } catch {
      if (method === "POST") failUnconfirmed();
      if (reqSignal.aborted) failCancelled();
      failWeb("无法连接应用，请检查网络后重试。", "connection_app_unavailable", 502);
    }
    if (response.redirected || (response.url && new URL(response.url).origin !== WEB_ORIGINS[id]) || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      failWeb("平台返回重定向，未继续发送凭据。", "connection_app_redirect_blocked", 502);
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (method === "POST" && response.status >= 500) failUnconfirmed();
      const mapped = WEB_STATUS_ERR[response.status];
      if (mapped) failWeb(mapped[1], mapped[0], response.status);
      failWeb("应用操作失败，请检查参数和平台状态。", "connection_app_request_failed", response.status >= 400 ? response.status : 502);
    }
    try {
      return { data: await readBoundedWebJson(response, reqSignal), status: response.status, hasNextPage: /;\s*rel="next"/i.test(response.headers.get("link") ?? "") };
    } catch (error) {
      if (method === "POST") failUnconfirmed();
      if (error instanceof WebConnectionApplicationError) throw error;
      if (reqSignal.aborted) failCancelled();
      invalidWebRes();
    }
  }

  async probe(id: string, secrets: ConnectionSecrets, signal?: AbortSignal): Promise<{ username?: string }> {
    const app = webAppId(id);
    const { data } = await this.#request(app, secrets, app === "github" ? "/user" : "/v1/me", "GET", undefined, signal);
    const username = isPlainRecord(data) ? (app === "github" ? data.login : data.handle) : undefined;
    if (typeof username !== "string" || !username.trim() || username.length > 256) invalidWebRes();
    return { username: this.#redact(username, secrets) };
  }

  async execute(id: string, secrets: ConnectionSecrets, operation: ConnectionApplicationOperation, signal?: AbortSignal): Promise<{ kind: "app"; output: string; status?: number }> {
    const app = webAppId(id), { action, params: p = {} } = validateWebApplicationOperation(app, operation);
    const [, , reqFn, fmtFn] = WEB_ACTIONS[app][action]!, [reqPath, method = "GET", body] = reqFn(p);
    const res = await this.#request(app, secrets, reqPath, method, body, signal);
    let out: unknown;
    try {
      out = fmtFn(res, p);
    } catch (error) {
      if (method === "POST") failUnconfirmed();
      throw error;
    }
    const encoded = this.#redact(JSON.stringify(out), secrets);
    return { kind: "app", status: res.status, output: encoded.length <= MAX_WEB_OUTPUT_CHARS ? encoded : JSON.stringify({ truncated: true, content: encoded.slice(0, 28_000) }) };
  }
}

export class LocalConnectionApplications implements ConnectionApplicationBackend {
  readonly #native: ConnectionApplicationBackend;
  readonly #web: ConnectionApplicationBackend;
  readonly #platform: NodeJS.Platform;
  constructor(options: { native?: ConnectionApplicationBackend; web?: ConnectionApplicationBackend; platform?: NodeJS.Platform; stateDir?: string } = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#native = options.native ?? new NativeConnectionApplications({ platform: this.#platform, stateDir: options.stateDir });
    this.#web = options.web ?? new WebConnectionApplications();
  }
  #backend(id: ConnectionApplicationId): ConnectionApplicationBackend {
    if (getConnectionApplication(id).authentication === "macos") {
      if (this.#platform !== "darwin") raiseHttp(503, "connection_application_unavailable", "此应用需要在 Mac 上连接。");
      return this.#native;
    }
    return this.#web;
  }
  async probe(id: ConnectionApplicationId, secrets: ConnectionSecrets, signal?: AbortSignal, options: { requestPermission?: boolean } = {}) {
    signal?.throwIfAborted();
    return this.#backend(id).probe(id, secrets, signal, { requestPermission: options.requestPermission === true });
  }
  async execute(id: ConnectionApplicationId, secrets: ConnectionSecrets, operation: ConnectionApplicationOperation, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!operation || operation.kind !== "app" || !getConnectionApplication(id).actions.some((a) => a.id === operation.action)) {
      raiseHttp(400, "connection_application_action_invalid", "此应用不支持该操作。");
    }
    return this.#backend(id).execute(id, secrets, operation, signal);
  }
}
