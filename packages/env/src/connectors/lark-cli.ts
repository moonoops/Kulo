import type { ConnectorCallResult, DeviceConnectorCall, DeviceConnectorCandidate } from "@kulo/protocol";
import { tryJson } from "../platform-fs.js";
import { changed, failed, fingerprint, object, text, type CliResult, type CliRunner } from "./cli-runner.js";

const profileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const authArgs = ["auth", "status", "--json"];
const chat = /^oc_[A-Za-z0-9_-]{1,120}$/;
const message = /^om_[A-Za-z0-9._-]{1,140}$/;
const thread = /^om(?:t)?_[A-Za-z0-9._-]{1,140}$/;
const count = /^(?:[1-9]|[1-4][0-9]|50)$/;
const date = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/;
const query = /^--query=[^\x00-\x1f\x7f]{0,120}$/;
const token = /^[A-Za-z0-9_+/=.-]{1,2048}$/;
const xml = /^(?:<p>(?:[^<>&\x00-\x1f]|&(?:amp|lt|gt);|\t)*<\/p>)+$/;
const reply = /^(?!\s*$)[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]{1,4000}$/;

/** Accept only the exact command shapes emitted by LarkConnectorService. In
 * particular, the peer cannot receive a profile override or arbitrary flags. */
export function validLarkArgs(args: readonly string[]): boolean {
  let index = 0;
  const take = (...values: (RegExp | string)[]) => values.every((value) => {
    const arg = args[index++];
    return typeof arg === "string" && (typeof value === "string" ? arg === value : value.test(arg));
  });
  const optional = (flag: string, ...rest: (RegExp | string)[]) => args[index] !== flag || take(flag, ...rest);
  const range = () => optional("--start", date, "--end", date);
  const page = () => optional("--page-token", token);
  const end = (...values: (RegExp | string)[]) => take(...values) && index === args.length;
  const json = () => end("--format", "json");
  const im = () => take("--no-reactions") && json();
  if (args[0] === "auth") return end(...authArgs);
  if (args[0] === "calendar") return take("calendar", "+agenda", "--as", "user") && json();
  const cmd = args[1];
  if (args[0] === "docs") {
    if (!take("docs", /^\+(fetch|update)$/, "--as", "user", "--doc", /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, "--doc-format", "xml")) return false;
    return cmd === "+fetch" ? end("--detail", "simple") : end("--command", "append", "--revision-id", /^[1-9]\d{0,15}$/, "--content", xml);
  }
  if (!take("im", /^\+/, "--as", "user")) return false;
  switch (cmd) {
    case "+chat-list": return take("--types", "p2p,group", "--sort", "active_time", "--page-size", "50") && optional("--exclude-muted") && json();
    case "+chat-search": return take(query, "--page-size", count) && json();
    case "+messages-search": return take(query, "--start", date, "--end", date, "--page-size", count) && optional("--chat-id", chat) && page() && im();
    case "+chat-messages-list": return take("--chat-id", chat) && range() && take("--order", /^(asc|desc)$/, "--page-size", count) &&
      (args.indexOf("--start") < index || range()) && page() && im();
    case "+threads-messages-list": return take("--thread", thread, "--order", /^(asc|desc)$/, "--page-size", count) && page() && im();
    case "+messages-mget": {
      const ids = args[index + 1]?.split(",");
      return Boolean(ids && ids.length <= 50 && ids.every((id) => message.test(id))) && take("--message-ids", /./) && im();
    }
    case "+messages-send": return take("--chat-id", chat, "--text", reply) && json();
    case "+messages-reply": return take("--message-id", message, "--text", reply) && optional("--reply-in-thread") && json();
    default: return false;
  }
}

async function auth(run: CliRunner, profile: string) {
  const result = await run(["--profile", profile, ...authArgs], 4_000);
  const root = object(result.ok ? tryJson(result.stdout) : undefined);
  const data = root.ok === true ? object(root.data) : root, user = object(object(data.identities).user);
  const appId = text(data.appId), openId = text(user.openId), userName = text(user.userName);
  const tokenStatus = text(user.tokenStatus), dpopKeyStatus = text(data.dpopKeyStatus);
  if (!/^[A-Za-z0-9_-]+$/.test(appId) || !/^[A-Za-z0-9_-]+$/.test(openId) || user.available !== true ||
      /^(expired|invalid|missing|revoked|error|unavailable)$/i.test(tokenStatus) || /^(unavailable|locked|error|missing)$/i.test(dpopKeyStatus)) return;
  const info = { appId, brand: text(data.brand), dpopKeyStatus, identities: { user: {
    available: true, openId, userName, tokenStatus, scope: text(user.scope, 48_000), grantedAt: text(user.grantedAt),
  } } };
  return { accountLabel: userName || undefined, accountFingerprint: fingerprint([appId, openId]), info };
}

export async function discoverLark(run: CliRunner): Promise<DeviceConnectorCandidate[]> {
  const result = await run(["profile", "list"], 3_000);
  if (!result.ok) return [{ driverId: "lark-cli", ready: false }];
  const list = tryJson(result.stdout), raw = Array.isArray(list) ? list : object(list).profiles;
  const items = Array.isArray(raw) ? raw.map((item) => text(typeof item === "string" ? item : object(item).name))
    : result.stdout.split(/\r?\n/).map((line) => line.replace(/^[*•\s]+/, "").split(/\s+/)[0] ?? "").filter((s) => !/^(name|profiles?)$/i.test(s));
  const profiles = [...new Set(items.filter((name) => profileName.test(name)))].slice(0, 8);
  if (!profiles.length) return [{ driverId: "lark-cli", ready: false }];
  return Promise.all(profiles.map(async (profile) => {
    const id = await auth(run, profile);
    return { driverId: "lark-cli" as const, profile, ready: Boolean(id), accountLabel: id?.accountLabel, accountFingerprint: id?.accountFingerprint };
  }));
}

// No raw stderr, CLI traces, hints or auth envelopes leave the executing machine.
function safeResult(output: CliResult): CliResult {
  const data = tryJson(output.stdout);
  if (output.ok && object(data).ok !== false && data !== undefined) return { ok: true, stdout: output.stdout, stderr: "" };
  const error = object(object(tryJson(output.stderr) ?? data).error);
  const missing = Array.isArray(error.missing_scopes) ? error.missing_scopes.filter((s) => typeof s === "string" && /^[\w:.-]{1,160}$/.test(s)) : [];
  const code = Number.isSafeInteger(error.code) ? error.code : undefined;
  return { ok: false, code: output.code, exitCode: output.exitCode, stdout: "", stderr: JSON.stringify({ error: {
    code, missing_scopes: missing, message: missing.length ? "缺少飞书权限" : "飞书调用未完成，请检查授权和网络。",
  } }) };
}

export async function invokeLark(run: CliRunner, request: Extract<DeviceConnectorCall, { driverId: "lark-cli" }>): Promise<ConnectorCallResult> {
  const { profile, args, timeoutMs } = request;
  if (!profileName.test(profile) || !validLarkArgs(args)) return failed("invalid_request", "飞书请求无效。");
  const id = await auth(run, profile);
  if (!id) return failed("auth_required", "请检查飞书 CLI 登录状态。");
  if (id.accountFingerprint !== request.accountFingerprint) return changed();
  if (args[0] === "auth") return { ok: true, data: { ok: true, stdout: JSON.stringify(id.info), stderr: "" } };
  // Both flags expand @file. Supply the exact reviewed body on stdin so a
  // literal mention or file-looking reply never reads the device filesystem.
  const payload = args.findIndex((s) => s === "--text" || s === "--content");
  const safeArgs = [...args];
  const input = payload < 0 ? undefined : safeArgs.splice(payload + 1, 1, "-")[0];
  const result = await run(["--profile", profile, ...safeArgs], timeoutMs, input);
  if ((await auth(run, profile))?.accountFingerprint !== request.accountFingerprint) {
    return failed("result_unverified", "操作期间账号已变更，结果未确认。");
  }
  return { ok: true, data: safeResult(result) };
}
