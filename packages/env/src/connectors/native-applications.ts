import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ConnectionUseOperation, ConnectionUseResult, ConnectorCallResult, DeviceConnectorCall } from "@kulo/protocol";
import { ensurePrivateDir, isExecutableFile, tryJson } from "../platform-fs.js";
import { omitUndefined as compact } from "../rpc-channel.js";
import { changed, failed, object } from "./cli-runner.js";

type NativeApplicationId = "messages" | "mail";
export interface NativeApplicationRequest {
  appId: NativeApplicationId; action: string; params?: Record<string, unknown>; requestPermission?: boolean; databasePath?: string; expectedUsername?: string;
}
export type NativeApplicationRunner = (request: NativeApplicationRequest, signal?: AbortSignal) => Promise<Record<string, unknown>>;
const kset = (words: string) => new Set(words.split(" "));
export const NATIVE_ERRORS: Record<string, string> = {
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
export const BEFORE_DISPATCH = kset(
  "connection_app_invalid_parameters connection_app_platform_unavailable connection_app_not_running "
  + "connection_app_automation_required connection_app_account_unavailable connection_app_mailbox_unavailable "
  + "connection_app_target_unavailable connection_app_send_rejected connection_app_delivery_unknown",
);
export class NativeApplicationFailure extends Error {
  constructor(readonly code: string) { super(NATIVE_ERRORS[code]); }
}
function failNative(code: string): never { throw new NativeApplicationFailure(code); }
function badNative(): never { return failNative("connection_app_invalid_parameters"); }
export const isNativeWrite = (a: string): boolean => a === "messages.send" || a === "mail.send" || a === "mail.draft";
const EMAIL_RE = /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/;
const NATIVE_KEYS: Record<string, ReadonlySet<string>> = {
  "messages.list": kset("limit"), "messages.read": kset("chatId limit before"), "messages.send": kset("chatId to text service"),
  "mail.list": kset("account mailbox limit unreadOnly"), "mail.read": kset("messageId account mailbox"),
  "mail.draft": kset("to cc bcc subject body sender"), "mail.send": kset("to cc bcc subject body sender"),
};
function nativeText(v: unknown, max: number, required = false, multiline = false): string | undefined {
  if (v === undefined && !required) return;
  const bad = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  if (typeof v !== "string" || Buffer.byteLength(v) > max || bad.test(v) || (required && !v.trim())) badNative();
  return v;
}
function pageLimit(value: unknown = 20): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 50) badNative();
  return value;
}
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

export function parseNativeParams(appId: NativeApplicationId, action: string, raw: unknown): Record<string, unknown> {
  const allowed = NATIVE_KEYS[action];
  if (!action.startsWith(`${appId}.`) || !allowed) badNative();
  if (raw !== undefined && (!raw || typeof raw !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(raw)) ||
      Object.keys(raw).some((k) => !allowed.has(k)))) badNative();
  const input = (raw ?? {}) as Record<string, unknown>;
  if (action === "messages.list") return { limit: pageLimit(input.limit) };
  if (action === "messages.read") {
    return compact({ chatId: nativeText(input.chatId, 1_024, true), limit: pageLimit(input.limit), before: input.before !== undefined ? nativePositiveId(input.before) : undefined });
  }
  if (action === "messages.send") {
    const chatId = nativeText(input.chatId, 1_024), to = nativeText(input.to, 320);
    if (Boolean(chatId) === Boolean(to) || (input.service !== undefined && input.service !== "iMessage" && input.service !== "SMS")) badNative();
    if (to && !/^\+?[0-9][0-9 ()-]{4,30}$/.test(to) && !EMAIL_RE.test(to)) badNative();
    return compact({ chatId, to: chatId ? undefined : to, text: nativeText(input.text, 64_000, true, true), service: input.service });
  }
  if (action === "mail.list" || action === "mail.read") {
    if (input.unreadOnly !== undefined && typeof input.unreadOnly !== "boolean") badNative();
    return compact({
      account: nativeText(input.account, 512), mailbox: nativeText(input.mailbox, 512),
      ...(action === "mail.list" ? { limit: pageLimit(input.limit), unreadOnly: input.unreadOnly ?? false } : { messageId: nativePositiveId(input.messageId, BigInt(Number.MAX_SAFE_INTEGER)) }),
    });
  }
  const to = nativeRecipients(input.to, true), cc = nativeRecipients(input.cc), bcc = nativeRecipients(input.bcc);
  if (to.length + cc.length + bcc.length > 20) badNative();
  return compact({ to, cc, bcc, subject: nativeText(input.subject, 2_000, true), body: nativeText(input.body, 64_000, true, true), sender: input.sender !== undefined ? nativeEmail(input.sender) : undefined });
}

export async function probeNative(appId: NativeApplicationId, run: NativeApplicationRunner, databasePath: string, signal?: AbortSignal, requestPermission = false): Promise<{ username?: string }> {
  const probeDb = async () => {
    if ((await run({ appId, action: "messages.probe_read", databasePath }, signal)).readable !== true) {
      failNative("connection_messages_full_disk_access_required");
    }
  };
  if (appId === "messages" && !requestPermission) await probeDb();
  const result = await run({ appId, action: "probe", requestPermission }, signal);
  if (appId === "messages" && requestPermission) await probeDb();
  if (result.authorized !== true || result.accountReady !== true || (appId === "mail" && result.readable !== true)) failNative("connection_app_account_unavailable");
  return compact({ username: typeof result.username === "string" && result.username.length <= 256 ? result.username : undefined });
}

export async function executeNative(appId: NativeApplicationId, run: NativeApplicationRunner, databasePath: string, operation: Extract<ConnectionUseOperation, { kind: "app" }>, signal?: AbortSignal, expectedUsername?: string): Promise<ConnectionUseResult> {
  if (!operation || operation.kind !== "app" || typeof operation.action !== "string") badNative();
  const result = await run(compact({
    appId, action: operation.action, expectedUsername, params: parseNativeParams(appId, operation.action, operation.params),
    requestPermission: false, databasePath: appId === "messages" && operation.action !== "messages.send" ? databasePath : undefined,
  }), signal);
  const output = JSON.stringify(result);
  if (Buffer.byteLength(output, "utf8") > 128 * 1024) failNative("connection_app_failed");
  return { kind: "app", output };
}

declare const KULO_NATIVE_APPLICATIONS_BINARY: string | undefined;
const embedded = typeof KULO_NATIVE_APPLICATIONS_BINARY === "string" ? KULO_NATIVE_APPLICATIONS_BINARY : undefined;
// Deployed pnpm packages have separate physical directories. The desktop runtime
// supplies the verified application root, including when running a recovery build.
function bundledHelper(): string {
  const root = process.env.KULO_DESKTOP_APP_ROOT;
  const pkg = fileURLToPath(new URL("../../", import.meta.url));
  if (!embedded && process.platform === "darwin" && root && path.isAbsolute(root)) {
    const env = path.join(root, "node_modules/@kulo/env");
    if (pkg.startsWith(path.join(root, "node_modules") + path.sep) && fs.existsSync(env) &&
        fs.realpathSync(env) === fs.realpathSync(pkg)) {
      return path.join(root, "node_modules/@kulo/hub/dist/kulo-native-applications");
    }
  }
  return fileURLToPath(new URL("../../../hub/dist/kulo-native-applications", import.meta.url));
}
const bundled = bundledHelper();
export function nativeApplicationsAvailable() {
  return process.platform === "darwin" && (embedded !== undefined ? Boolean(embedded) : isExecutableFile(bundled));
}

export function nativeHelper(root: string): string {
  if (!nativeApplicationsAvailable()) return failNative("connection_app_unavailable");
  if (!embedded) return bundled;
  const dir = ensurePrivateDir(path.join(root, "native-applications"));
  const bytes = Buffer.from(embedded, "base64"), target = path.join(dir, "kulo-native-applications");
  if (fs.existsSync(target) && fs.lstatSync(target).isFile() && isExecutableFile(target) && fs.readFileSync(target).equals(bytes)) return target;
  const scratch = fs.mkdtempSync(path.join(dir, "build-"));
  try {
    const temp = path.join(scratch, "helper");
    fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o500 });
    fs.renameSync(temp, target);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  return target;
}

function nativeRunner(root: string): NativeApplicationRunner {
  return async (request, signal) => {
    signal?.throwIfAborted();
    const exe = nativeHelper(root);
    return new Promise((resolve, reject) => {
      const child = execFile(exe, [], {
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: os.homedir(), LANG: "en_US.UTF-8" }, cwd: os.tmpdir(),
        signal, timeout: request.requestPermission ? 90_000 : 30_000, maxBuffer: 256 * 1024, killSignal: "SIGKILL", encoding: "utf8",
      }, (err, stdout) => {
        const envelope = object(tryJson(stdout)), result = envelope.result;
        if (!err && envelope.ok === true && result && result === object(result)) return resolve(object(result));
        const c = object(envelope.error).code;
        const code = typeof c === "string" && Object.hasOwn(NATIVE_ERRORS, c) ? c : err?.killed ? "connection_app_timeout" : "connection_app_failed";
        reject(new NativeApplicationFailure(isNativeWrite(request.action) && !BEFORE_DISPATCH.has(code) ? "connection_app_delivery_unknown" : code));
      });
      child.stdin?.on("error", () => { /* The child exit determines whether delivery is known. */ }).end(JSON.stringify(request));
    });
  };
}

export async function invokeNative(
  root: string, request: Extract<DeviceConnectorCall, { driverId: NativeApplicationId }>, signal?: AbortSignal,
  run: NativeApplicationRunner = nativeRunner(root),
): Promise<ConnectorCallResult> {
  const db = path.join(os.homedir(), "Library", "Messages", "chat.db");
  try {
    if (request.action === "execute") parseNativeParams(request.driverId, request.operation.action, request.operation.params);
    const identity = await probeNative(request.driverId, run, db, signal, request.action === "probe" && request.requestPermission === true);
    if (request.action === "probe") return { ok: true, data: identity };
    if (identity.username !== request.expectedUsername || (!identity.username && isNativeWrite(request.operation.action))) return changed();
    const sender = request.operation.params?.sender;
    if (request.driverId === "mail" && typeof sender === "string" && sender.toLowerCase() !== identity.username?.toLowerCase()) return changed();
    const data = await executeNative(request.driverId, run, db, request.operation, signal, identity.username);
    if (!isNativeWrite(request.operation.action) && identity.username !== (await probeNative(request.driverId, run, db, signal)).username) return changed();
    return { ok: true, data };
  } catch (err) {
    if (err instanceof NativeApplicationFailure) return failed(err.code, err.message);
    return failed("connection_app_unavailable", NATIVE_ERRORS.connection_app_unavailable!);
  }
}
