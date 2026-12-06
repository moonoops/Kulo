import fs from "node:fs";
import net from "node:net";
import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import {
  inspectSensitiveText, isValidMcpEnvKey, redactDeviceInvitationText, redactSensitiveText, SENSITIVE_TEXT_REDACTION,
  type ConnectionAccessRequest, type ConnectionCategory, type ConnectionCredentialField, type ConnectionFields,
  type ConnectionKind, type ConnectionPrepareRequest, type ConnectionRecordView, type ConnectionSaveRequest,
  type ConnectionSecrets, type ConnectionSetupInput, type ConnectionUseOperation, type McpAuthMode, type McpTransportKind,
} from "@kulo/protocol";
import { COMPOSIO_PRESET_ID, composioBinding } from "./composio-bridge.js";
import { getConnectionApplication } from "./connection-applications.js";
import { normalizeSshPrivateKey } from "./connection-ssh-auth.js";
import { KuloHttpError } from "./core/errors.js";
import { cloneJson } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { extractMcpOAuthSecrets, parseMcpOAuthVaultEntry } from "./mcp-oauth.js";
import { getMcpPreset, isLoopbackHost, normalizeMcpConnectionFields } from "./mcp-presets.js";
import { isCloudMetadataHostOrIp, isPrivateOrLoopbackHost } from "./net-policy.js";

export const SECRET_FIELDS = ["password", "privateKey", "passphrase", "apiKey"] as const;
const SECRET_SET = new Set<string>(SECRET_FIELDS);
export const KNOWN_KINDS: ConnectionKind[] = ["ssh", "account", "api-key", "custom", "app", "mcp"];
export const MAX_CREDENTIAL_FIELDS = 32;
export const MAX_CONNECTION_RECORDS = 256;

export interface StoredConnection extends ConnectionRecordView { credentialRef?: string; trustedHostFingerprint?: string; boundNodeId?: string }
export interface ConnectionDocument {
  version: 1; connections: Record<string, StoredConnection>; inputs: Record<string, ConnectionSetupInput>;
  imports: Record<string, string[]>; requests: Record<string, ConnectionAccessRequest>;
}

const RESERVED_KEYS = new Set([
  "__binding", "__proto__", "constructor", "prototype", "toString",
  "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString",
]);
const FIELD_LABELS: Record<string, string> = { password: "密码", privateKey: "私钥", passphrase: "私钥口令", apiKey: "API Key", clientSecret: "Client Secret" };
const NAMED_CREDENTIAL_RE = /密码|口令|私钥|密钥|令牌|凭据|账号|帐号|验证码|Cookie|Token|API[ _-]?Key|Client[ _-]?Secret|Password|Passphrase|Secret|Access[ _-]?Key/iu;
const VAULT_SECRET_FIELD_RE = /^(?:password|passwd|passphrase|(?:private|api)[_-]?key|key|secret|access|refresh|(?:access|refresh)[_-]?token|(?:client|signing)[_-]?secret|authorization|(?:token|(?:push|device|bark[_-]?encrypt)[_-]?key|basic[_-]?password|auth[_-]?header)(?:[_-]?secret)?)$/i;
const METADATA_TEXT_KEYS = [
  "name", "username", "host", "url", "headerName", "typeLabel", "instructions",
  "mcpCommand", "mcpCwd", "mcpOAuthClientId", "mcpOAuthScope", "mcpComposioUserId", "mcpComposioSessionId",
] as const;
const AUTH_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,80}$/;
const BLOCKED_AUTH_HEADER_RE = /^(host|cookie|set-cookie|proxy-authorization|connection|content-length|transfer-encoding)$/i;
const APP_INPUT_ERR_RE = /(?:invalid_input|invalid_parameters|action_unsupported|resource_unavailable|target_unavailable|mailbox_unavailable|send_rejected|rate_limited)$/;
const CHAT_KIND_PREFIX: Record<string, string> = { ssh: "SSH", "api-key": "API", custom: "自定义", account: "账号" };
const MSG_CONFLICT = "连接已被修改，请刷新后重试。";
const MSG_MAC_APP = "此应用需要在 Mac 上连接。";
const MSG_HTTPS = "站点地址必须使用 HTTPS，且不能包含账号、密码或查询参数。";
const E_CORRUPT = "connection_storage_corrupt";
const E_APP_ACT = "connection_application_action_invalid";
const E_RO = "connection_read_only";
const E_FORBID = "connection_input_forbidden";

function fail(message: string, code = "invalid_connection", status = 400): never { throw new KuloHttpError(status, code, message); }
function check(cond: unknown, message: string, code = "invalid_connection", status = 400): asserts cond { if (!cond) fail(message, code, status); }
function assertCategory(category: unknown, kind: ConnectionKind): asserts category is ConnectionCategory {
  check((category === "credential" || category === "information") && (category !== "information" || kind === "custom"), "此连接类型不支持该分类。");
}

export const isInfoCard = (r: Pick<ConnectionFields, "kind" | "category">): boolean => r.kind === "custom" && r.category === "information";
export const isMcpHttpOAuth = (r: Pick<ConnectionFields, "kind" | "mcpTransport" | "mcpAuthMode">): boolean =>
  r.kind === "mcp" && r.mcpTransport === "http" && (r.mcpAuthMode ?? "oauth") === "oauth";
export const isAppInputError = (code: string | undefined): boolean => Boolean(code && APP_INPUT_ERR_RE.test(code));
export const identifier = (v: unknown): string => typeof v === "string" && /^connection-[a-f0-9-]{16,64}$/.test(v) ? v : fail("连接标识无效。");
export function textField(v: unknown, label: string, max: number): string | undefined {
  if (v === undefined || v === "") return undefined;
  check(typeof v === "string" && v.length <= max && !/[\x00-\x1f\x7f]/.test(v), `${label}无效。`);
  return v.trim() || undefined;
}
export const credentialKey = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v) && !RESERVED_KEYS.has(v);
export const fieldLabel = (key: string): string => FIELD_LABELS[key] ?? key;
export const isSafeAuthHeader = (name: string): boolean => AUTH_HEADER_NAME_RE.test(name) && !BLOCKED_AUTH_HEADER_RE.test(name);
export function vaultSecretValues(fields: Record<string, string>, actualOnly = false): string[] {
  const vals = Object.entries(fields).flatMap(([k, v]) => (!k.startsWith("__") && v ? [v] : []));
  return actualOnly ? vals.flatMap((v) => inspectSensitiveText(v).secrets.map((s) => s.value)) : vals;
}

export function validateConnectionUrl(
  rawUrl: string,
  opts: { allowPrivateHttp?: boolean; blockedCode?: string; restrictedCode?: string; strictMsg?: string; sandboxMsg?: string },
): URL {
  let url: URL;
  try { url = new URL(rawUrl); } catch { fail("请输入完整的 HTTPS 地址。"); }
  const strict = opts.strictMsg ?? MSG_HTTPS;
  check(!url.username && !url.password && !url.search && !url.hash, opts.strictMsg ?? "站点地址不能包含账号、密码、查询参数或片段。");
  check(!isCloudMetadataHostOrIp(url.hostname), "站点地址受安全策略阻止。", opts.blockedCode ?? "invalid_connection");
  if (url.protocol === "http:") {
    const priv = isPrivateOrLoopbackHost(url.hostname);
    check(opts.allowPrivateHttp && priv, !opts.allowPrivateHttp && priv && opts.sandboxMsg ? opts.sandboxMsg : strict, opts.restrictedCode ?? "invalid_connection");
  } else check(url.protocol === "https:", strict);
  return url;
}

export function allowedSecretKeyFor(kind: ConnectionKind, key: string, mcpTransport?: McpTransportKind, mcpAuthMode?: McpAuthMode): boolean {
  if (!credentialKey(key)) return false;
  if (kind === "custom") return true;
  if (kind === "mcp") {
    if (mcpTransport === "stdio") return isValidMcpEnvKey(key);
    const mode = mcpAuthMode ?? "oauth";
    return mode === "oauth" ? key === "clientSecret" : (mode === "bearer" || mode === "header") && key === "apiKey";
  }
  return SECRET_SET.has(key);
}

export function credentialSchema(v: unknown): ConnectionCredentialField[] | undefined {
  if (v === undefined) return undefined;
  check(Array.isArray(v) && v.length <= MAX_CREDENTIAL_FIELDS, "凭据字段定义无效（最多 32 项）。");
  const seen = new Set<string>();
  return v.map((field: unknown) => {
    check(isRecord(field) && !Object.keys(field).some((k) => k !== "key" && k !== "label") && credentialKey(field.key) && !seen.has(field.key) && "label" in field, "凭据字段定义无效。");
    const label = textField(field.label, "凭据字段名称", 120);
    check(label, "请填写凭据字段名称。");
    seen.add(field.key);
    return { key: field.key, label };
  });
}
const schemaOf = (rec?: StoredConnection): ConnectionCredentialField[] =>
  credentialSchema(rec?.credentialFields) ?? (rec?.secretFields ?? []).map((k) => ({ key: k, label: fieldLabel(k) }));

export function instructionsField(v: unknown): string | undefined {
  if (v === undefined || v === "") return undefined;
  check(typeof v === "string" && v.length <= 8_000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v), "使用说明无效（最多 8000 字）。");
  return v.trim() || undefined;
}

export function normalizedSecrets(v: unknown, kind: ConnectionKind, mcpTransport?: McpTransportKind, mcpAuthMode?: McpAuthMode): Record<string, string> {
  if (v === undefined) return {};
  check(isRecord(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)) && Object.keys(v).length <= MAX_CREDENTIAL_FIELDS
    && !Object.keys(v).some((k) => !allowedSecretKeyFor(kind, k, mcpTransport, mcpAuthMode)), "凭据字段无效。");
  const out: Record<string, string> = {};
  for (const key of Object.keys(v)) {
    let field = (v as ConnectionSecrets)[key];
    if (field === undefined) continue;
    const maxLen = kind === "custom" ? 256 * 1024 : key === "privateKey" ? 65_536 : 16_384;
    check(typeof field === "string" && !field.includes("\0") && (kind === "custom" ? Buffer.byteLength(field, "utf8") : field.length) <= maxLen, "凭据值无效或内容过长。");
    if (kind !== "custom" && field) {
      if (key !== "privateKey") check(!/[\r\n]/.test(field), "凭据不能包含换行。");
      else {
        field = normalizeSshPrivateKey(field);
        check(/^-----BEGIN (?:OPENSSH |RSA |EC |ENCRYPTED )?PRIVATE KEY-----[\s\S]+-----END (?:OPENSSH |RSA |EC |ENCRYPTED )?PRIVATE KEY-----\n$/.test(field), "SSH 私钥格式无效。");
        if (!field.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")) {
          try { createPrivateKey({ key: field, passphrase: (v as ConnectionSecrets).passphrase }); } catch { fail("SSH 私钥或私钥口令无效。"); }
        }
      }
    }
    out[key] = field;
  }
  check(Buffer.byteLength(JSON.stringify(out), "utf8") <= 768 * 1024, "凭据内容过长，请分条保存。");
  return out;
}

export function informationRequest(text: string): { name: string; value: string } | undefined {
  const m = /^(?:(?:请|帮我|替我|麻烦你|请帮我)[\t ]*)?(?:记住|记一下|记录一下|记录下来)[\t ]*我的[\t ]*([^\r\n:：是为，,]{1,60})[\t ]*(?:[:：]|是|为|，|,)[\t ]*([\s\S]+)$/u.exec(text.trim());
  if (!m) return undefined;
  const name = m[1]!.trim(), value = m[2]!.trim();
  if (!name || !value
    || /密码|口令|私钥|密钥|令牌|凭据|账号|帐号|验证码|证书|Cookie|Token|API|SSH|连接串|数据库|文件|代码|脚本|配置|设置|任务|要求|需求|命令|方案|程序/iu.test(name)
    || /(?:保存|写入|生成|修改|删除|创建|执行|运行|部署)[^\r\n。]{0,40}(?:文件|代码|脚本|配置|设置|项目|程序)|(?:文件|代码|脚本|配置|设置)[^\r\n。]{0,24}(?:保存|写入|修改|生成)/u.test(value)) return undefined;
  return { name, value };
}
export const requiresCustomSecretFallback = (secrets: ConnectionSecrets): boolean =>
  Object.entries(secrets).some(([k, v]) => k !== "privateKey" && typeof v === "string" && (/[\r\n]/.test(v) || v.length > 16_384));
export function isLocalBoundMcp(fields: Pick<ConnectionFields, "kind" | "mcpTransport" | "url">): boolean {
  if (fields.kind !== "mcp") return false;
  if (fields.mcpTransport === "stdio") return true;
  try { return Boolean(fields.url && isLoopbackHost(new URL(fields.url).hostname)); } catch { return false; }
}
export const hasNamedCredentialLabel = (fields: ConnectionFields): boolean =>
  [fields.name, fields.typeLabel ?? "", ...(fields.credentialFields?.map((f) => f.label) ?? [])].some((l) => NAMED_CREDENTIAL_RE.test(l));

export function assertMetadataHasNoSecrets(fields: ConnectionFields, hasSecret: (v: string) => boolean, msg: { text: string; arg: string; field: string }): void {
  for (const k of METADATA_TEXT_KEYS) check(!fields[k] || !hasSecret(fields[k]!), msg.text);
  for (const a of [...(fields.mcpArgs ?? []), ...(fields.mcpAllowedToolkits ?? [])]) check(!a || !hasSecret(a), msg.arg);
  for (const f of fields.credentialFields ?? []) check(!hasSecret(f.key) && !hasSecret(f.label), msg.field);
}
export function textHasSecret(text: string, knownList: readonly string[], extra?: readonly string[]): boolean {
  if (inspectSensitiveText(text).secrets.length > 0) return true;
  const hit = (list: readonly string[]) => { const f = list.filter((v) => v.length >= 4 || text === v); return f.length > 0 && redactSensitiveText(text, f) !== text; };
  return hit(knownList) || Boolean(extra && hit(extra));
}

export function rememberVaultEntry(
  ref: string, fields: Record<string, string>, connections: Record<string, StoredConnection>,
  cb: { remember: (v: readonly string[]) => void; markReadable: (id: string) => void; markOAuth: (id: string) => void },
): void {
  if (ref.startsWith("connection:")) {
    const rec = Object.values(connections).find((i) => i.credentialRef === ref);
    const readable = Boolean(rec && isInfoCard(rec) && fields.__informationReadable === "1");
    if (readable) cb.markReadable(rec!.id);
    cb.remember(vaultSecretValues(fields, readable));
  } else if (ref.startsWith("mcp-oauth:")) {
    const cid = ref.slice("mcp-oauth:".length), rec = connections[cid], parsed = parseMcpOAuthVaultEntry(fields);
    if (parsed) {
      cb.remember(extractMcpOAuthSecrets(parsed));
      if (rec?.kind === "mcp" && fields.__binding === binding(rec) && parsed.tokens?.access_token) cb.markOAuth(cid);
    }
  } else if (ref.startsWith("durable-secret:")) { if (fields.value) cb.remember([fields.value]); }
  else if (!ref.startsWith("provider:") && !ref.startsWith("legacy-provider-backup:")) {
    const isSensUrl = (u: URL | null) => u && (u.username || u.password || u.search || (u.pathname && u.pathname !== "/"));
    cb.remember(Object.entries(fields).flatMap(([k, v]) =>
      v && (VAULT_SECRET_FIELD_RE.test(k) || (/^endpoint[_-]?url[_-]?secret$/i.test(k) && isSensUrl(URL.parse(v)))) ? [v] : []));
  }
}

export function normalizeFields(input: ConnectionFields, stateDir?: string, options?: { allowPrivateHttp?: boolean }): ConnectionFields {
  check(isRecord(input) && KNOWN_KINDS.includes(input.kind), "请选择连接类型。");
  if (input.kind === "app") {
    const app = getConnectionApplication(input.appId);
    check((input.category === undefined || input.category === "app") && input.host === undefined && input.port === undefined
      && input.url === undefined && input.authType === undefined && input.headerName === undefined, "应用连接类型或地址不能修改。");
    check(!credentialSchema(input.credentialFields)?.some((f) => app.authentication !== "token" || f.key !== "apiKey"), "此应用不支持该凭据字段。");
    return compact({
      name: app.name, kind: "app" as const, category: "app" as const, appId: app.id,
      username: input.username ? textField(input.username, "应用账号", 256) : undefined,
      instructions: app.instructions.join("\n"), credentialFields: app.authentication === "token" ? [{ key: "apiKey", label: "访问令牌" }] : [],
    });
  }
  if (input.kind === "mcp") {
    return normalizeMcpConnectionFields(input, { stateDir, allowPrivateHttp: options?.allowPrivateHttp, textField, instructionsField, credentialSchema, allowedSecretKeyFor });
  }
  check(input.appId === undefined && input.category !== "app", "请从预置应用入口连接应用。");
  const category = input.category ?? "credential";
  assertCategory(category, input.kind);
  const name = textField(input.name, "连接名称", 120);
  check(name, "请填写连接名称。");
  const username = textField(input.username, "用户名", 256), schema = credentialSchema(input.credentialFields);
  check(input.kind === "custom" || !schema?.some((f) => !SECRET_SET.has(f.key)), "此连接类型不支持该凭据字段。");
  const fields: ConnectionFields = compact({
    name, kind: input.kind, category, username, typeLabel: textField(input.typeLabel, "连接类型名称", 120),
    instructions: instructionsField(input.instructions), credentialFields: schema,
  });
  if (input.kind === "ssh") {
    const rawHost = textField(input.host, "主机地址", 253);
    const host = rawHost?.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    check(!host || net.isIP(host) || /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(host), "主机地址无效。");
    check(!username || /^[a-zA-Z0-9_][a-zA-Z0-9_.@\\-]{0,127}$/.test(username), "SSH 用户名无效。");
    const port = input.port ?? 22;
    check(Number.isInteger(port) && port >= 1 && port <= 65_535, "SSH 端口必须在 1 到 65535 之间。");
    if (host) fields.host = host;
    fields.port = port;
    return fields;
  }
  const rawUrl = textField(input.url, "站点地址", 2_048);
  if (rawUrl) fields.url = validateConnectionUrl(rawUrl, { allowPrivateHttp: options?.allowPrivateHttp }).href;
  if (input.kind === "custom") return fields;
  const authType = input.authType ?? (input.kind === "account" ? "basic" : "bearer");
  check(["bearer", "basic", "header"].includes(authType), "认证类型无效。");
  fields.authType = authType;
  if (authType === "header") {
    const header = textField(input.headerName, "认证请求头", 80) ?? "X-API-Key";
    check(isSafeAuthHeader(header), "认证请求头无效。");
    fields.headerName = header;
  }
  return fields;
}

export function binding(fields: ConnectionFields): string {
  if (fields.kind === "app") return JSON.stringify(["app", fields.appId, "app"]);
  if (fields.kind === "mcp") {
    if (fields.mcpTransport === "stdio") return JSON.stringify(["mcp", "stdio", fields.mcpCommand ?? "", fields.mcpArgs ?? [], fields.mcpCwd ?? ""]);
    if (fields.mcpPresetId === COMPOSIO_PRESET_ID) return composioBinding(fields);
    const u = fields.url ? new URL(fields.url) : undefined;
    const qs = u?.search ? `?${[...u.searchParams.entries()].sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}` : "";
    return JSON.stringify(["mcp", "http", u ? `${u.origin}${u.pathname}${qs}` : "", fields.mcpAuthMode ?? "oauth", fields.headerName?.toLowerCase() ?? "", fields.mcpOAuthClientId ?? ""]);
  }
  const origin = fields.url ? new URL(fields.url).origin : "";
  if (fields.kind === "custom") return JSON.stringify(["custom", origin, fields.username ?? ""]);
  return JSON.stringify(fields.kind === "ssh"
    ? [fields.kind, fields.host ?? "", fields.port ?? 22, fields.username ?? ""]
    : [fields.kind, origin, fields.username ?? "", fields.authType ?? "", fields.headerName?.toLowerCase() ?? ""]);
}

export function completesIdentity(prev: ConnectionFields, next: ConnectionFields): boolean {
  if (prev.kind !== next.kind) return false;
  if (prev.kind === "app") return prev.appId === next.appId && prev.category === next.category;
  if (prev.kind === "mcp") return binding(prev) === binding(next);
  if (prev.kind === "ssh") return (!prev.host || prev.host === next.host) && (!prev.username || prev.username === next.username) && (!prev.host || (prev.port ?? 22) === (next.port ?? 22));
  return (!prev.url || (Boolean(next.url) && new URL(prev.url).origin === new URL(next.url!).origin)) && (!prev.username || prev.username === next.username) && prev.authType === next.authType && prev.headerName === next.headerName;
}

export function usable(record: ConnectionFields, fields: ConnectionSecrets, mcpOAuthAuthorized = false): boolean {
  if (record.kind === "app") return getConnectionApplication(record.appId).authentication === "macos" || Boolean(fields.apiKey);
  if (record.kind === "mcp") {
    if (record.mcpDisabled) return false;
    if (record.mcpTransport === "stdio") return Boolean(record.mcpCommand);
    const mode = record.mcpAuthMode ?? "oauth";
    return Boolean(record.url && (mode === "none" || (mode === "oauth" ? mcpOAuthAuthorized : fields.apiKey)));
  }
  if (record.kind === "custom") return Object.values(fields).some((v) => typeof v === "string" && v.length > 0);
  if (record.kind === "ssh") return Boolean(record.host && record.username && (fields.password || fields.privateKey));
  return record.kind === "account" || record.authType === "basic" ? Boolean(record.url && record.username && fields.password) : Boolean(record.url && fields.apiKey);
}

export function loadConnectionsDocument(file: string, stateDir: string): ConnectionDocument {
  if (!fs.existsSync(file)) return { version: 1, connections: {}, inputs: {}, imports: {}, requests: {} };
  check(!fs.lstatSync(file).isSymbolicLink() && fs.statSync(file).isFile(), "连接记录路径无效。", E_CORRUPT, 500);
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { fail("连接记录损坏，请恢复有效的本地记录。", E_CORRUPT, 500); }
  const doc = parsed as Partial<ConnectionDocument>;
  check(
    doc?.version === 1 && doc.connections && doc.inputs && doc.imports && Object.keys(doc.connections).length <= MAX_CONNECTION_RECORDS,
    "连接记录格式无效。", E_CORRUPT, 500,
  );
  for (const [id, rec] of Object.entries(doc.connections)) {
    check(
      identifier(id) === rec.id && Number.isSafeInteger(rec.revision) && rec.revision >= 1
        && Array.isArray(rec.secretFields) && rec.secretFields.length <= MAX_CREDENTIAL_FIELDS
        && new Set(rec.secretFields).size === rec.secretFields.length
        && !rec.secretFields.some((k) => !allowedSecretKeyFor(rec.kind, k, rec.mcpTransport, rec.mcpAuthMode)),
      "连接记录格式无效。", E_CORRUPT, 500,
    );
    normalizeFields(rec, stateDir, { allowPrivateHttp: true });
  }
  return { version: 1, connections: doc.connections, inputs: doc.inputs, imports: doc.imports, requests: doc.requests ?? {} };
}

export function prepareSaveDraft(request: ConnectionSaveRequest, prev: StoredConnection | undefined, allowComposioDirect: boolean) {
  check(!prev || request.expectedRevision === prev.revision, MSG_CONFLICT, "connection_conflict", 409);
  check(!prev || (prev.kind !== "app" && request.kind !== "app") || (prev.kind === request.kind && prev.appId === request.appId), "应用连接不能更换应用，请使用对应应用入口。", "connection_application_identity_changed", 409);
  const draft = { ...request };
  if (request.kind === "mcp") {
    draft.category ??= "app";
    if (prev?.kind === "mcp") {
      draft.mcpTransport ??= prev.mcpTransport;
      if (draft.mcpTransport === "http") draft.mcpAuthMode ??= prev.mcpAuthMode;
      if (draft.mcpTransport === "stdio") draft.credentialFields ??= prev.credentialFields;
    }
    const prevComp = prev?.kind === "mcp" && prev.mcpPresetId === COMPOSIO_PRESET_ID;
    if (draft.mcpPresetId === undefined && prev?.kind === "mcp" && draft.mcpTransport === "http" && (draft.url === prev.url || prevComp)) draft.mcpPresetId = prev.mcpPresetId;
    if (prevComp) {
      draft.mcpComposioUserId ??= prev.mcpComposioUserId;
      draft.mcpComposioSessionId ??= prev.mcpComposioSessionId;
      if (!allowComposioDirect && draft.mcpAllowedToolkits === undefined && prev.mcpAllowedToolkits) draft.mcpAllowedToolkits = prev.mcpAllowedToolkits;
    }
    if (!allowComposioDirect && (draft.mcpPresetId === COMPOSIO_PRESET_ID || prevComp)) {
      const mutates = !prev || Boolean(request.secrets?.apiKey) || draft.url !== prev.url || draft.mcpComposioUserId !== prev.mcpComposioUserId
        || draft.mcpComposioSessionId !== prev.mcpComposioSessionId || JSON.stringify(draft.mcpAllowedToolkits ?? []) !== JSON.stringify(prev.mcpAllowedToolkits ?? []);
      check(!mutates, "请通过 Composio 专用配置弹窗创建或修改 Composio 连接。", "connection_composio_route_required");
    }
  }
  const mcpT = request.kind === "mcp" ? (draft.mcpTransport ?? (draft.mcpCommand ? "stdio" : "http")) : undefined;
  const mcpA = request.kind === "mcp" && mcpT === "http" ? (draft.mcpAuthMode ?? (draft.mcpPresetId ? getMcpPreset(draft.mcpPresetId).authMode : "oauth")) : undefined;
  const supplied = normalizedSecrets(request.secrets, request.kind, mcpT, mcpA);
  if (request.kind === "custom") {
    draft.category ??= prev?.category ?? "credential";
    draft.typeLabel ??= prev?.typeLabel;
    draft.instructions ??= prev?.instructions;
    if (draft.credentialFields === undefined) {
      const schema = schemaOf(prev), seen = new Set(schema.map((f) => f.key));
      draft.credentialFields = [...schema, ...Object.keys(supplied).filter((k) => !seen.has(k)).map((k) => ({ key: k, label: fieldLabel(k) }))];
    }
  } else if (request.kind !== "mcp" && draft.credentialFields === undefined && prev?.credentialFields) draft.credentialFields = prev.credentialFields;
  return { draft, supplied };
}

export function checkPreSaveConstraints(
  fields: ConnectionFields, supplied: Record<string, string>, connections: Record<string, StoredConnection>,
  prev: StoredConnection | undefined, platform: NodeJS.Platform,
): void {
  if (fields.kind === "app") {
    const app = getConnectionApplication(fields.appId);
    check(app.authentication !== "macos" || platform === "darwin", MSG_MAC_APP, "connection_application_unavailable", 503);
    check(!Object.keys(supplied).some((k) => app.authentication !== "token" || k !== "apiKey"), "此应用不支持该凭据字段。");
    check(!Object.values(connections).some((i) => i.kind === "app" && i.appId === fields.appId && i.id !== prev?.id), "此应用已有连接，请编辑现有连接。", "connection_application_exists", 409);
  }
  check(prev || Object.keys(connections).length < MAX_CONNECTION_RECORDS, "连接数量已达到上限。");
}

export function buildPreparedInput(
  request: ConnectionPrepareRequest, connections: Record<string, StoredConnection>,
  existing: StoredConnection | undefined, stateDir: string, allowPrivateHttp: boolean, knownList: readonly string[],
): ConnectionSetupInput {
  check(isRecord(request), "连接输入请求无效。");
  const clientId = textField(request.clientId, "窗口标识", 160);
  check(clientId && !/\s/.test(clientId), "窗口标识无效。");
  const appId = request.appId ?? existing?.appId;
  check(!appId || ((request.kind === undefined || request.kind === "app") && (request.category === undefined || request.category === "app") && (!existing || existing.appId === appId)), "请使用对应的预置应用入口。");
  const target = existing ?? (appId ? Object.values(connections).find((r) => r.kind === "app" && r.appId === appId) : undefined);
  const app = appId ? getConnectionApplication(appId) : undefined;
  const presetId = request.mcpPresetId ?? target?.mcpPresetId;
  const preset = !app && (request.kind === "mcp" || target?.kind === "mcp" || request.mcpPresetId) && presetId ? getMcpPreset(presetId) : undefined;
  check(preset?.id !== COMPOSIO_PRESET_ID && target?.mcpPresetId !== COMPOSIO_PRESET_ID, "Composio 连接请通过左侧「添加应用 → Composio」或该行的「编辑 / 管理应用」配置。", "connection_composio_route_required");
  const kind: ConnectionKind = app ? "app" : preset ? "mcp" : request.kind ?? target?.kind ?? "ssh";
  const fields = normalizeFields(compact({
    ...target, ...request, name: app?.name ?? request.name ?? target?.name ?? preset?.name ?? "新连接", kind,
    ...(app ? { appId: app.id, category: "app" as const } : {}),
    ...(kind === "mcp" ? {
      category: "app" as const, mcpTransport: request.mcpTransport ?? target?.mcpTransport ?? preset?.transport ?? "http",
      url: request.url ?? target?.url ?? preset?.url, mcpAuthMode: request.mcpAuthMode ?? target?.mcpAuthMode ?? preset?.authMode, headerName: request.headerName ?? target?.headerName ?? preset?.headerName,
    } : {}),
  }), stateDir, { allowPrivateHttp });
  assertMetadataHasNoSecrets(fields, (v) => textHasSecret(v, knownList), { text: "请通过保密输入框填写凭据。", arg: "启动参数不能包含凭据。", field: "字段名称中包含凭据，请使用普通名称。" });
  return compact({ ...fields, id: `connection-input-${randomUUID()}`, clientId, connectionId: target?.id, expectedRevision: target?.revision, status: "pending" as const, createdAt: Date.now() });
}

export function validateSubmitInput(input: ConnectionSetupInput | undefined, clientId: string, request: ConnectionSaveRequest, maxAge: number): ConnectionSetupInput {
  check(input && Date.now() - input.createdAt < maxAge, "连接输入已过期，请重新添加。", "connection_input_expired", 409);
  check(input.clientId === clientId, "请在原窗口完成连接输入。", E_FORBID, 403);
  check(input.status !== "cancelled", "此连接输入已取消。", "connection_input_cancelled", 409);
  if (input.status === "pending") {
    check(request.id === undefined || request.id === input.connectionId, "连接输入目标不匹配。");
    check(
      input.kind === "app"
        ? request.kind === "app" && request.appId === input.appId && (request.category === undefined || request.category === "app")
        : request.kind !== "app",
      "应用授权目标不匹配。",
    );
  }
  return input;
}
export function validateCancelInput(input: ConnectionSetupInput | undefined, clientId: string): ConnectionSetupInput {
  check(input, "连接输入不存在。", "connection_input_not_found", 404);
  check(input.clientId === clientId, "请在原窗口取消连接输入。", E_FORBID, 403);
  check(input.status !== "completed", "此连接已保存，请从卡片取消授权。", "connection_input_completed", 409);
  return input;
}

export function validateUsePreflight(
  record: StoredConnection, operation: ConnectionUseOperation,
  opts: { readOnly?: boolean; platform: NodeJS.Platform; appConnected: boolean; mcpOAuthAuthorized: boolean },
): { infoRead: boolean } {
  const infoRead = operation.kind === "information" && operation.action === "read" && isInfoCard(record);
  check(operation.kind !== "information" || infoRead, "此记录不能作为普通信息读取。", "connection_information_protected", 403);
  check(record.kind !== "custom" || infoRead, "此凭据已安全保存，当前未接入对应的执行工具。", "connection_adapter_unavailable", 409);
  if (record.kind === "app") {
    check(operation.kind === "app", "预置应用不能使用通用 SSH 或 HTTP 操作。", E_APP_ACT);
    const def = getConnectionApplication(record.appId), action = def.actions.find((a) => a.id === operation.action);
    check(def.authentication !== "macos" || opts.platform === "darwin", MSG_MAC_APP, "connection_application_unavailable", 503);
    check(action, "此应用不支持该操作。", E_APP_ACT);
    check(record.status === "verified" && opts.appConnected, "请先连接并完成此应用的授权。", "connection_application_not_ready", 409);
    check(!opts.readOnly || action.readOnly, "只读任务不能执行此应用的写入操作。", E_RO, 403);
  } else if (record.kind === "mcp") {
    check(operation.kind === "mcp", "MCP 连接请使用 operation='mcp' 执行 list_tools 或 call_tool。", "connection_mcp_operation_invalid");
    check(!isMcpHttpOAuth(record) || opts.mcpOAuthAuthorized, "请先在「授权凭据」中完成此 MCP 应用的 OAuth 授权登录。", "connection_mcp_auth_required", 401);
  } else {
    check(operation.kind !== "app" && operation.kind !== "mcp", "此连接不支持该应用操作。", E_APP_ACT);
    check(!(opts.readOnly && (operation.kind === "ssh" || (operation.kind === "http" && !["GET", "HEAD"].includes(operation.method ?? "GET")))), "只读任务不能执行此连接操作。", E_RO, 403);
  }
  check(record.kind !== "ssh" || record.trustedHostFingerprint, "请先在「授权凭据」中确认服务器指纹。", "connection_host_untrusted", 409);
  return { infoRead };
}

export function outwardActionLabel(record: ConnectionFields, operation: ConnectionUseOperation): string | undefined {
  if (operation.kind === "ssh") return `ssh:${record.name}`;
  if (operation.kind === "http") {
    const m = (operation.method ?? "GET").toUpperCase();
    return ["GET", "HEAD", "OPTIONS"].includes(m) ? undefined : `http:${m} ${record.name}${operation.path}`;
  }
  if (operation.kind === "app") {
    const a = getConnectionApplication(record.appId).actions.find((i) => i.id === operation.action);
    return a && !a.readOnly ? `app:${record.appId ?? record.name}:${operation.action}` : undefined;
  }
  return undefined;
}

export function parseChatIngress(
  rawText: string, options: { replyText?: string }, knownList: readonly string[],
  rememberSecrets: (v: readonly string[]) => void, redact: (t: string) => string,
) {
  check(typeof rawText === "string" && rawText.length <= 1_000_000, "消息内容无效。");
  let text = redactDeviceInvitationText(rawText, rememberSecrets);
  if (options.replyText) {
    redactDeviceInvitationText(options.replyText, (vals) => {
      rememberSecrets(vals);
      for (const v of vals) text = text.replaceAll(v, SENSITIVE_TEXT_REDACTION);
    });
  }
  const inspection = inspectSensitiveText(text), note = informationRequest(text);
  const information = note && !textHasSecret(note.value, knownList) ? note : undefined;
  const declined = /(?:不要|别|无需|不必|不需要|不想|不能)(?:.{0,8})(?:保存|记住|存|记录)|\b(?:do\s+not|don't|never|without)\s+(?:save|store|remember)\b/iu.test(text);
  if (!inspection.saveRequested && !note && !declined) {
    const definite = inspectSensitiveText(text, { definiteOnly: true });
    rememberSecrets(definite.secrets.map((s) => s.value));
    return { save: false as const, safeText: redact(definite.text) };
  }
  if (!information) {
    rememberSecrets(inspection.secrets.map((s) => s.value));
    rememberSecrets((inspection.customCredential?.fields ?? []).map((f) => f.value));
  }
  const safeText = redact(inspection.text);
  const custom = information
    ? { name: information.name, typeLabel: "其他信息", fields: [{ key: "content", label: "内容", value: information.value }] }
    : inspection.customCredential ?? (note || (inspection.saveRequested && !inspection.secrets.length && inspection.text !== text)
      ? { fields: [{ key: "credential", label: "凭据内容", value: text }] } : undefined);
  if (custom && !information) rememberSecrets(custom.fields.map((f) => f.value));
  if ((!inspection.saveRequested && !information) || (!inspection.secrets.length && !custom?.fields.length)) return { save: false as const, safeText };
  return { save: true as const, safeText, inspection, information, custom };
}

const inferChatKind = (s: ConnectionSecrets, hint?: ConnectionKind, hasHost?: boolean): ConnectionKind =>
  requiresCustomSecretFallback(s) ? "custom" : hint ?? (s.privateKey || hasHost ? "ssh" : s.apiKey ? "api-key" : "account");
const customSchemaFor = (s: ConnectionSecrets) => Object.keys(s).map((k) => ({ key: k, label: fieldLabel(k) }));

export function buildChatSaveRequests(
  parsed: Extract<ReturnType<typeof parseChatIngress>, { save: true }>,
  existing: ReadonlyArray<StoredConnection>, stateDir: string, redact: (text: string) => string,
): Array<{ req: ConnectionSaveRequest; trustedInformation: boolean }> {
  if (parsed.custom?.fields.length) {
    return [{
      req: compact({
        name: redact(parsed.custom.name ?? "自定义凭据"), kind: "custom" as const,
        category: parsed.information ? ("information" as const) : ("credential" as const),
        typeLabel: parsed.custom.typeLabel ? redact(parsed.custom.typeLabel) : undefined,
        credentialFields: parsed.custom.fields.map(({ key, label }) => ({ key, label })),
        secrets: Object.fromEntries(parsed.custom.fields.map(({ key, value }) => [key, value])),
      }),
      trustedInformation: Boolean(parsed.information),
    }];
  }
  const secrets: ConnectionSecrets = {}, extras: ConnectionSecrets[] = [];
  for (const item of parsed.inspection.secrets) {
    const key = item.kind === "token" ? "apiKey" : item.kind;
    if (!SECRET_SET.has(key)) continue;
    const k = key as keyof ConnectionSecrets;
    if (!secrets[k]) secrets[k] = item.value;
    else if (secrets[k] !== item.value && !extras.some((e) => e[k] === item.value)) extras.push({ [k]: item.value });
  }
  const meta = parsed.inspection.metadata, fb = requiresCustomSecretFallback(secrets), kind = inferChatKind(secrets, meta.kind, Boolean(meta.host));
  const name = meta.name || (kind === "ssh" ? meta.host || "SSH 连接" : meta.url ? new URL(meta.url).hostname : kind === "custom" ? "自定义凭据" : `${CHAT_KIND_PREFIX[kind]} 连接`);
  const fields: ConnectionFields = fb
    ? { name: redact(name), kind: "custom", category: "credential", credentialFields: customSchemaFor(secrets) }
    : compact({ name: redact(name), kind, host: meta.host, port: meta.port, username: meta.username, url: meta.url });
  const candidate = !fb && (fields.host || fields.url) ? existing.find((r) => binding(r) === binding(normalizeFields(fields, stateDir, { allowPrivateHttp: true }))) : undefined;
  return [
    { req: { ...fields, ...(candidate ? { id: candidate.id, expectedRevision: candidate.revision } : {}), secrets }, trustedInformation: false },
    ...extras.map((extra, idx) => {
      const eKind = inferChatKind(extra);
      return { req: { name: `${CHAT_KIND_PREFIX[eKind]}凭据 ${idx + 2}`, kind: eKind, ...(eKind === "custom" ? { category: "credential" as const, credentialFields: customSchemaFor(extra) } : {}), secrets: extra }, trustedInformation: false };
    }),
  ];
}

export function formatChatSaveReceipt(ids: string[], connections: Record<string, StoredConnection>, safeText: string) {
  const receipt = ids.map((id) => { const c = connections[id]!; return `${c.name}（${id}）${c.status === "incomplete" ? "，待补全连接信息" : ""}`; }).join("；");
  const kind = ids.length > 0 && ids.every((id) => connections[id]?.category === "information") ? "信息" : "连接";
  return { text: `${safeText}\n[${kind}已安全保存：${receipt}。可在连接授权中管理。]`, connectionIds: ids, saved: true };
}

export function resolveSaveSecrets(
  fields: ConnectionFields, supplied: Record<string, string>, prev: StoredConnection | undefined,
  stored: Record<string, string> | undefined, sameId: boolean, priorReadable: boolean, valueChanged: boolean,
  opts: { trustedInformation?: boolean; humanInformation?: boolean; getKnownList: () => readonly string[]; remember: (f: Record<string, string>) => void },
): { secrets: Record<string, string>; secretFields: string[]; infoReadable: boolean } {
  const schemaKeys = new Set(fields.credentialFields?.map((f) => f.key)), customOrMcp = fields.kind === "custom" || fields.kind === "mcp";
  check(!customOrMcp || !Object.keys(supplied).some((k) => !schemaKeys.has(k)), "凭据字段与卡片定义不匹配。");
  let secrets: Record<string, string> = {};
  if (prev?.credentialRef && (sameId || (prev.status === "incomplete" && completesIdentity(prev, fields)))) {
    secrets = Object.fromEntries(Object.entries(stored ?? {}).filter(([k, v]) => credentialKey(k) && v && (customOrMcp ? schemaKeys.has(k) : SECRET_SET.has(k))));
  }
  for (const [k, v] of Object.entries(supplied)) { if (v) secrets[k] = v; else delete secrets[k]; }
  if (fields.kind === "ssh") {
    if (supplied.password && !supplied.privateKey) { delete secrets.privateKey; delete secrets.passphrase; }
    else if (supplied.privateKey && !supplied.password) delete secrets.password;
  }
  const priorKeys = new Set(prev?.credentialFields?.map((f) => f.key) ?? prev?.secretFields ?? []);
  const sameKeys = schemaKeys.size === priorKeys.size && [...schemaKeys].every((k) => priorKeys.has(k));
  const infoCat = isInfoCard(fields);
  const allReplaced = prev?.secretFields.every((k) => Object.hasOwn(supplied, k) && Boolean(supplied[k])) ?? true;
  const safeInfo = !hasNamedCredentialLabel(fields) && Object.values(secrets).every((v) => !textHasSecret(v, opts.getKnownList()));
  const trustedInfo = infoCat && (opts.trustedInformation === true || (opts.humanInformation === true && (priorReadable || !prev || allReplaced) && safeInfo));
  check(!opts.trustedInformation || safeInfo, "信息中包含凭据，请通过登录凭据保存。", "connection_information_sensitive", 409);
  if (!trustedInfo && !(priorReadable && !valueChanged)) opts.remember(supplied);
  const infoReadable = infoCat && (trustedInfo || (priorReadable && !valueChanged && sameKeys));
  if (!infoReadable) opts.remember(secrets);
  assertMetadataHasNoSecrets(fields, (v) => textHasSecret(v, opts.getKnownList(), infoReadable ? Object.values(secrets) : undefined), {
    text: "连接资料中包含凭据，请把秘密值放入专用输入框。", arg: "MCP 参数中包含凭据，请通过专用凭据字段安全录入。", field: "字段名称中包含凭据，请使用普通名称。",
  });
  const secretFields = (customOrMcp ? [...schemaKeys] : [...SECRET_FIELDS]).filter((k) => Boolean(secrets[k]));
  check(!(fields.kind === "ssh" && prev?.kind === "ssh" && prev.hasCredential && !sameId && !secretFields.length), "修改 SSH 服务器地址、端口或用户名时，请重新输入密码或私钥。", "connection_ssh_secret_required_on_target_change");
  return { secrets, secretFields, infoReadable };
}

export function validateDescribeInput(request: Record<string, unknown>, prev: StoredConnection) {
  const allowed = ["id", "expectedRevision", "category", "name", "typeLabel", "instructions", "credentialFields"];
  check(isRecord(request) && !Object.keys(request).some((k) => !allowed.includes(k)), "连接描述只能修改分类、名称、类型说明和已有字段标签。");
  check(request.expectedRevision === prev.revision, MSG_CONFLICT, "connection_conflict", 409);
  check(prev.kind !== "app", "预置应用请通过对应应用入口管理。", "connection_application_identity_changed", 409);
  if (prev.kind === "mcp") {
    check(request.category === undefined || request.category === "app", "MCP 连接不能修改分类。");
    check(request.credentialFields === undefined || prev.mcpTransport !== "http", "远程 MCP 连接不能修改凭据字段定义。");
  } else if (request.category !== undefined) assertCategory(request.category, prev.kind);
  const schema = request.credentialFields !== undefined ? credentialSchema(request.credentialFields)! : undefined;
  const existingKeys = new Set(schemaOf(prev).map((f) => f.key));
  check(!schema || (schema.length === existingKeys.size && !schema.some((f) => !existingKeys.has(f.key))), "整理卡片时不能增加、删除或更换凭据字段。");
  return schema;
}

export function buildConnectionView(
  record: StoredConnection, stateDir: string,
  opts: { redact: (t: string) => string; readableInfo: ReadonlySet<string>; mcpOAuthAuthorized: ReadonlySet<string> },
): ConnectionRecordView {
  const fields = normalizeFields(record, stateDir, { allowPrivateHttp: true });
  return cloneJson(compact({
    ...fields, id: record.id, revision: record.revision, status: record.status, hasCredential: record.hasCredential,
    secretFields: record.secretFields, createdAt: record.createdAt, updatedAt: record.updatedAt,
    error: record.error ? opts.redact(record.error) : undefined, hostFingerprint: record.hostFingerprint, source: record.source,
    canReadInformation: isInfoCard(record) ? opts.readableInfo.has(record.id) : undefined,
    mcpTools: record.kind === "mcp" ? record.mcpTools : undefined, mcpToolsUpdatedAt: record.kind === "mcp" ? record.mcpToolsUpdatedAt : undefined,
    mcpServerName: record.kind === "mcp" ? record.mcpServerName : undefined,
    mcpOAuthAuthorized: isMcpHttpOAuth(record) ? opts.mcpOAuthAuthorized.has(record.id) : undefined,
  }));
}

export function buildSavedConnection(args: {
  id: string; fields: ConnectionFields; secrets: Record<string, string>; secretFields: string[]; ref: string;
  prev: StoredConnection | undefined; sameId: boolean; valueChanged: boolean; source: "form" | "chat";
  mcpOAuthAuthorized: boolean; localNodeId?: string;
}): StoredConnection {
  const { id, fields, secrets, secretFields, ref, prev, sameId, valueChanged, source, mcpOAuthAuthorized, localNodeId } = args;
  const now = Date.now(), keepMcp = fields.kind === "mcp" && sameId && prev?.kind === "mcp";
  const keepSsh = fields.kind === "ssh" && sameId && !valueChanged && prev?.status === "verified" && Boolean(prev.trustedHostFingerprint);
  const boundNodeId = isLocalBoundMcp(fields) ? (localNodeId && localNodeId !== "local" ? localNodeId : prev?.boundNodeId) : undefined;
  const status = fields.kind === "app" ? ("verified" as const)
    : usable(fields, secrets, fields.kind === "mcp" && sameId && mcpOAuthAuthorized)
      ? ((keepMcp || keepSsh) && prev?.status === "verified" ? ("verified" as const) : ("saved" as const)) : ("incomplete" as const);
  return compact({
    ...fields, id, revision: (prev?.revision ?? 0) + 1, status, hasCredential: secretFields.length > 0, secretFields,
    createdAt: prev?.createdAt ?? now, updatedAt: now, source: prev?.source ?? source, boundNodeId,
    credentialRef: secretFields.length ? ref : undefined,
    mcpTools: keepMcp ? prev.mcpTools : undefined, mcpToolsUpdatedAt: keepMcp ? prev.mcpToolsUpdatedAt : undefined, mcpServerName: keepMcp ? prev.mcpServerName : undefined,
    trustedHostFingerprint: sameId ? prev?.trustedHostFingerprint : undefined, hostFingerprint: sameId && prev?.trustedHostFingerprint ? prev.hostFingerprint : undefined,
  });
}

/** Tracks in-memory per-ticket grants and persisted access requests for KuloConnections. */
export class ConnectionAccessBook {
  readonly #grants = new Map<string, { runEpoch: number; ids: Set<string>; revisions: Map<string, number> }>();
  readonly #requests = new Map<string, ConnectionAccessRequest>();

  load(requests: Record<string, ConnectionAccessRequest>): void { for (const r of Object.values(requests)) this.#requests.set(r.id, r); }
  snapshotRequests(): ConnectionAccessRequest[] { return [...this.#requests.values()].map(cloneJson); }
  toRecord(): Record<string, ConnectionAccessRequest> { return Object.fromEntries(this.#requests); }
  getRequest(id: string): ConnectionAccessRequest | undefined { const r = this.#requests.get(id); return r ? cloneJson(r) : undefined; }
  hasPending(conversationId: number, ticketIds?: ReadonlySet<string>): boolean {
    return [...this.#requests.values()].some((r) => r.status === "pending" && (r.conversationId === conversationId || Boolean(ticketIds?.has(r.ticketId))));
  }
  clear(): void { this.#grants.clear(); this.#requests.clear(); }
  revokeTicket(ticketId: string): void { this.#grants.delete(ticketId); }
  #revokeRequests(pred: (r: ConnectionAccessRequest) => boolean): void {
    for (const r of this.#requests.values()) if (pred(r)) { r.status = "revoked"; r.updatedAt = Date.now(); }
  }

  grant(
    ticketId: string, runEpoch: number, ids: string[], expectedRevisions: Record<string, number> | undefined,
    updating: ReadonlySet<string>, lookupRev: (id: string) => number, onRevoke: (tid: string) => void,
  ): void {
    check(ticketId && Number.isSafeInteger(runEpoch) && runEpoch >= 0 && Array.isArray(ids) && ids.length <= MAX_CONNECTION_RECORDS, "任务连接授权无效。");
    const versions = new Map<string, number>();
    for (const id of ids) {
      check(!updating.has(id), "连接正在更新，请稍后重试。", "connection_updating", 409);
      const rev = lookupRev(id);
      check(!expectedRevisions || expectedRevisions[id] === rev, "连接已被修改，请由主模型重新授权。", "connection_grant_stale", 403);
      versions.set(id, rev);
    }
    const prev = this.#grants.get(ticketId);
    if (prev && prev.runEpoch !== runEpoch) onRevoke(ticketId);
    const entry = this.#grants.get(ticketId) ?? { runEpoch, ids: new Set<string>(), revisions: new Map<string, number>() };
    for (const id of ids) { entry.ids.add(id); entry.revisions.set(id, versions.get(id)!); }
    this.#grants.set(ticketId, entry);
  }

  hasGrant(ticketId: string, runEpoch: number, connectionId: string, liveRev: number | undefined, updating: ReadonlySet<string>): boolean {
    const g = this.#grants.get(ticketId);
    return Boolean(!updating.has(connectionId) && g && g.runEpoch === runEpoch && g.ids.has(connectionId) && g.revisions.get(connectionId) === liveRev);
  }
  cancelTicketRequests(ticketId: string): void { this.#revokeRequests((r) => r.ticketId === ticketId && r.status === "pending"); }
  revokeConnection(connectionId: string): void {
    for (const g of this.#grants.values()) { g.ids.delete(connectionId); g.revisions.delete(connectionId); }
    this.#revokeRequests((r) => r.connectionId === connectionId && (r.status === "pending" || r.status === "approved"));
  }

  requestAccess(
    input: { ticketId: string; conversationId: number; runEpoch: number; connectionId: string; reason: string; requestId: string },
    alreadyGranted: boolean, redact: (t: string) => string,
  ): { request: ConnectionAccessRequest; created: boolean } {
    check(input.ticketId && input.requestId && input.requestId.length <= 256 && Number.isSafeInteger(input.conversationId) && Number.isSafeInteger(input.runEpoch) && input.reason.trim() && input.reason.length <= 2_000, "连接权限申请无效。");
    const id = `connection-access-${createHash("sha256").update(JSON.stringify([input.ticketId, input.runEpoch, input.conversationId, input.requestId])).digest("hex").slice(0, 32)}`;
    const old = this.#requests.get(id);
    if (old) {
      check(old.connectionId === input.connectionId, "同一申请不能用于不同连接。", "connection_request_conflict", 409);
      return { request: cloneJson(old), created: false };
    }
    if (this.#requests.size >= 4_096) {
      for (const [oldId, req] of this.#requests) { if (req.status !== "pending") this.#requests.delete(oldId); if (this.#requests.size < 4_096) break; }
      check(this.#requests.size < 4_096, "待处理的连接申请已达到上限。", "connection_request_limit", 409);
    }
    const now = Date.now();
    const req: ConnectionAccessRequest = {
      id, ticketId: input.ticketId, conversationId: input.conversationId, runEpoch: input.runEpoch,
      connectionId: input.connectionId, reason: redact(input.reason), status: alreadyGranted ? "approved" : "pending", createdAt: now, updatedAt: now,
    };
    this.#requests.set(id, req);
    return { request: cloneJson(req), created: true };
  }

  decide(id: string, approve: boolean, onApprove: (r: ConnectionAccessRequest) => void): { request: ConnectionAccessRequest; changed: boolean } {
    const req = this.#requests.get(id);
    check(req, "连接申请已失效。", "connection_request_not_found", 404);
    const target = approve ? "approved" : "rejected";
    if (req.status !== "pending") {
      check(req.status === target, "连接申请已处理或撤销。", "connection_request_settled", 409);
      return { request: cloneJson(req), changed: false };
    }
    if (approve) onApprove(req);
    req.status = target;
    req.updatedAt = Date.now();
    return { request: cloneJson(req), changed: true };
  }
}
