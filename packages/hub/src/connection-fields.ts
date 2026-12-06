import fs from "node:fs";
import net from "node:net";
import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import {
  inspectSensitiveText, redactDeviceInvitationText, redactSensitiveText,
  SENSITIVE_TEXT_REDACTION,
  type ConnectionAccessRequest as AccessReq, type ConnectionCategory,
  type ConnectionCredentialField as CredField, type ConnectionFields as CF,
  type ConnectionKind as Kind, type ConnectionPrepareRequest, type ConnectionRecordView,
  type ConnectionSaveRequest as SaveReq, type ConnectionSecrets as CS,
  type ConnectionSetupInput as SetupInp, type ConnectionUseOperation,
  type McpAuthMode, type McpTransportKind,
} from "@kulo/protocol";
import { COMPOSIO_PRESET_ID } from "./composio-bridge.js";
import { getConnectionApplication } from "./connection-applications.js";
import { normalizeSshPrivateKey } from "./connection-ssh-auth.js";
import { KuloHttpError } from "./core/errors.js";
import { cloneJson } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { extractMcpOAuthSecrets, parseMcpOAuthVaultEntry } from "./mcp-oauth.js";
import {
  allowedMcpSecretKey, getMcpPreset, instructionsField, isLocalBoundMcp, isMcpHttpOAuth,
  isSafeAuthHeader, mcpBinding, normalizeMcpConnectionFields, prepareMcpSaveDraft, textField,
} from "./mcp-presets.js";
import { isCloudMetadataHostOrIp, isPrivateOrLoopbackHost } from "./net-policy.js";

export { isLocalBoundMcp, isMcpHttpOAuth, isSafeAuthHeader, textField };
const SECRET_FIELDS = ["password", "privateKey", "passphrase", "apiKey"] as const;
const SECRET_SET = new Set<string>(SECRET_FIELDS);
const KNOWN_KINDS: Kind[] = ["ssh", "account", "api-key", "custom", "app", "mcp"];
const MAX_CREDENTIAL_FIELDS = 32;
export const MAX_CONNECTION_RECORDS = 256;

export interface StoredConnection extends ConnectionRecordView {
  credentialRef?: string; trustedHostFingerprint?: string; boundNodeId?: string;
}
export interface ConnectionDocument {
  version: 1; connections: ConnMap; inputs: Record<string, SetupInp>;
  imports: Record<string, string[]>; requests: Record<string, AccessReq>;
}

type Dict = Record<string, string>;
type SC = StoredConnection;
type ConnMap = Record<string, SC>;
type RedactFn = (t: string) => string;

const { keys, entries, values: vals } = Object;
const j = JSON.stringify;
const RESERVED_KEYS = new Set(
  "__binding __proto__ constructor prototype toString valueOf hasOwnProperty isPrototypeOf propertyIsEnumerable toLocaleString".split(" "),
);
const FIELD_LABELS: Dict = { password: "密码", privateKey: "私钥", passphrase: "私钥口令", apiKey: "API Key", clientSecret: "Client Secret" };
const NAMED_CRED_RE = /密码|口令|私钥|密钥|令牌|凭据|账号|帐号|验证码|Cookie|Token|API[ _-]?Key|Client[ _-]?Secret|Password|Passphrase|Secret|Access[ _-]?Key/iu;
const VAULT_SECRET_RE = new RegExp(
  "^(?:password|passwd|passphrase|(?:private|api)[_-]?key|key|secret|access|refresh|"
  + "(?:access|refresh)[_-]?token|(?:client|signing)[_-]?secret|authorization|"
  + "(?:token|(?:push|device|bark[_-]?encrypt)[_-]?key|basic[_-]?password|auth[_-]?header)(?:[_-]?secret)?)$",
  "i",
);
const META_KEYS = [
  "name", "username", "host", "url", "headerName", "typeLabel", "instructions",
  "mcpCommand", "mcpCwd", "mcpOAuthClientId", "mcpOAuthScope", "mcpComposioUserId", "mcpComposioSessionId",
] as const;
const APP_INPUT_ERR_RE = /(?:invalid_input|invalid_parameters|action_unsupported|resource_unavailable|target_unavailable|mailbox_unavailable|send_rejected|rate_limited)$/;
const CHAT_PREFIX: Dict = { ssh: "SSH", "api-key": "API", custom: "自定义", account: "账号" };
const INFO_RE = /^(?:(?:请|帮我|替我|麻烦你|请帮我)[\t ]*)?(?:记住|记一下|记录一下|记录下来)[\t ]*我的[\t ]*([^\r\n:：是为，,]{1,60})[\t ]*(?:[:：]|是|为|，|,)[\t ]*([\s\S]+)$/u;
const INFO_BAD_NAME = /密码|口令|私钥|密钥|令牌|凭据|账号|帐号|验证码|证书|Cookie|Token|API|SSH|连接串|数据库|文件|代码|脚本|配置|设置|任务|要求|需求|命令|方案|程序/iu;
const INFO_BAD_VAL = /(?:保存|写入|生成|修改|删除|创建|执行|运行|部署)[^\r\n。]{0,40}(?:文件|代码|脚本|配置|设置|项目|程序)|(?:文件|代码|脚本|配置|设置)[^\r\n。]{0,24}(?:保存|写入|修改|生成)/u;
const DECLINE_RE = /(?:不要|别|无需|不必|不需要|不想|不能)(?:.{0,8})(?:保存|记住|存|记录)|\b(?:do\s+not|don't|never|without)\s+(?:save|store|remember)\b/iu;
const PEM_KEY = "(?:OPENSSH |RSA |EC |ENCRYPTED )?PRIVATE KEY";
const PEM_RE = new RegExp(`^-----BEGIN ${PEM_KEY}-----[\\s\\S]+-----END ${PEM_KEY}-----\\n$`);
const MSG_MAC = "此应用需要在 Mac 上连接。";
const MSG_HTTPS = "站点地址必须使用 HTTPS，且不能包含账号、密码或查询参数。";

function fail(msg: string, code = "invalid_connection", status = 400): never {
  throw new KuloHttpError(status, code, msg);
}
function check(cond: unknown, msg: string, code = "invalid_connection", status = 400): asserts cond {
  if (!cond) fail(msg, code, status);
}
function checkC(cond: unknown, msg: string, suffix: string, status = 400): asserts cond {
  if (!cond) fail(msg, `connection_${suffix}`, status);
}
function assertCat(cat: unknown, kind: Kind): asserts cat is ConnectionCategory {
  check((cat === "credential" || cat === "information") && (cat !== "information" || kind === "custom"), "此连接类型不支持该分类。");
}

export const isInfoCard = (r: Pick<CF, "kind" | "category">): boolean => r.kind === "custom" && r.category === "information";
export const isAppInputError = (code: string | undefined): boolean => Boolean(code && APP_INPUT_ERR_RE.test(code));
export const identifier = (v: unknown): string =>
  typeof v === "string" && /^connection-[a-f0-9-]{16,64}$/.test(v) ? v : fail("连接标识无效。");
export const credentialKey = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v) && !RESERVED_KEYS.has(v);
const fieldLabel = (key: string) => FIELD_LABELS[key] ?? key;

export function vaultSecretValues(fields: Dict, actualOnly = false): string[] {
  const out = entries(fields).flatMap(([k, v]) => (!k.startsWith("__") && v ? [v] : []));
  return actualOnly ? out.flatMap((v) => inspectSensitiveText(v).secrets.map((s) => s.value)) : out;
}

export function validateConnectionUrl(
  rawUrl: string, opts: { allowPrivateHttp?: boolean; blockedCode?: string; restrictedCode?: string; strictMsg?: string; sandboxMsg?: string },
): URL {
  const url = URL.parse(rawUrl);
  check(url, "请输入完整的 HTTPS 地址。");
  const strict = opts.strictMsg ?? MSG_HTTPS;
  check(!url.username && !url.password && !url.search && !url.hash, opts.strictMsg ?? "站点地址不能包含账号、密码、查询参数或片段。");
  check(!isCloudMetadataHostOrIp(url.hostname), "站点地址受安全策略阻止。", opts.blockedCode ?? "invalid_connection");
  if (url.protocol === "http:") {
    const priv = isPrivateOrLoopbackHost(url.hostname);
    const msg = !opts.allowPrivateHttp && priv && opts.sandboxMsg ? opts.sandboxMsg : strict;
    check(opts.allowPrivateHttp && priv, msg, opts.restrictedCode ?? "invalid_connection");
  } else {
    check(url.protocol === "https:", strict);
  }
  return url;
}

function allowedSecretKeyFor(kind: Kind, key: string, t?: McpTransportKind, auth?: McpAuthMode) {
  if (!credentialKey(key)) return false;
  if (kind === "custom") return true;
  return kind === "mcp" ? allowedMcpSecretKey(key, t, auth) : SECRET_SET.has(key);
}

function credentialSchema(v: unknown): CredField[] | undefined {
  if (v === undefined) return undefined;
  check(Array.isArray(v) && v.length <= MAX_CREDENTIAL_FIELDS, "凭据字段定义无效（最多 32 项）。");
  const seen = new Set<string>();
  return v.map((f: unknown) => {
    check(
      isRecord(f) && !keys(f).some((k) => k !== "key" && k !== "label") && credentialKey(f.key) && !seen.has(f.key) && "label" in f,
      "凭据字段定义无效。",
    );
    const label = textField(f.label, "凭据字段名称", 120);
    check(label, "请填写凭据字段名称。");
    seen.add(f.key);
    return { key: f.key, label };
  });
}
const schemaOf = (r?: SC): CredField[] => credentialSchema(r?.credentialFields) ?? (r?.secretFields ?? []).map((k) => ({ key: k, label: fieldLabel(k) }));

function normalizedSecrets(v: unknown, kind: Kind, t?: McpTransportKind, auth?: McpAuthMode): Dict {
  if (v === undefined) return {};
  check(
    isRecord(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v))
      && keys(v).length <= MAX_CREDENTIAL_FIELDS && !keys(v).some((k) => !allowedSecretKeyFor(kind, k, t, auth)),
    "凭据字段无效。",
  );
  const out: Dict = {};
  for (const [k, raw] of entries(v)) {
    if (raw === undefined) continue;
    const max = kind === "custom" ? 256 * 1024 : k === "privateKey" ? 65_536 : 16_384;
    const len = typeof raw === "string" ? (kind === "custom" ? Buffer.byteLength(raw, "utf8") : raw.length) : max + 1;
    check(typeof raw === "string" && !raw.includes("\0") && len <= max, "凭据值无效或内容过长。");
    let val = raw;
    if (kind !== "custom" && val) {
      if (k !== "privateKey") {
        check(!/[\r\n]/.test(val), "凭据不能包含换行。");
      } else {
        val = normalizeSshPrivateKey(val);
        check(PEM_RE.test(val), "SSH 私钥格式无效。");
        if (!val.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")) {
          try {
            createPrivateKey({ key: val, passphrase: (v as CS).passphrase });
          } catch { fail("SSH 私钥或私钥口令无效。"); }
        }
      }
    }
    out[k] = val;
  }
  check(Buffer.byteLength(j(out), "utf8") <= 768 * 1024, "凭据内容过长，请分条保存。");
  return out;
}

function informationRequest(text: string): { name: string; value: string } | undefined {
  const m = INFO_RE.exec(text.trim());
  if (!m) return undefined;
  const name = m[1]!.trim();
  const value = m[2]!.trim();
  return !name || !value || INFO_BAD_NAME.test(name) || INFO_BAD_VAL.test(value) ? undefined : { name, value };
}
const requiresCustomSecretFallback = (s: CS) =>
  entries(s).some(([k, v]) => k !== "privateKey" && typeof v === "string" && (/[\r\n]/.test(v) || v.length > 16_384));
const hasNamedCredentialLabel = (f: CF) =>
  [f.name, f.typeLabel ?? "", ...(f.credentialFields?.map((x) => x.label) ?? [])].some((l) => NAMED_CRED_RE.test(l));

function assertMetadataHasNoSecrets(f: CF, hasSec: (v: string) => boolean, textMsg: string, argMsg: string): void {
  for (const k of META_KEYS) check(!f[k] || !hasSec(f[k]!), textMsg);
  for (const a of [...(f.mcpArgs ?? []), ...(f.mcpAllowedToolkits ?? [])]) check(!a || !hasSec(a), argMsg);
  for (const c of f.credentialFields ?? []) check(!hasSec(c.key) && !hasSec(c.label), "字段名称中包含凭据，请使用普通名称。");
}
const hasInList = (text: string, list: readonly string[]) => {
  const f = list.filter((v) => v.length >= 4 || text === v);
  return f.length > 0 && redactSensitiveText(text, f) !== text;
};
export const textHasSecret = (text: string, known: readonly string[], extra?: readonly string[]): boolean =>
  inspectSensitiveText(text).secrets.length > 0 || hasInList(text, known) || Boolean(extra && hasInList(text, extra));

export function rememberVaultEntry(
  ref: string, fields: Dict, conns: ConnMap,
  cb: { remember: (v: readonly string[]) => void; markReadable: (id: string) => void; markOAuth: (id: string) => void },
): void {
  if (ref.startsWith("connection:")) {
    const rec = vals(conns).find((i) => i.credentialRef === ref);
    const ok = Boolean(rec && isInfoCard(rec) && fields.__informationReadable === "1");
    if (ok) cb.markReadable(rec!.id);
    cb.remember(vaultSecretValues(fields, ok));
  } else if (ref.startsWith("mcp-oauth:")) {
    const cid = ref.slice(10);
    const rec = conns[cid];
    const p = parseMcpOAuthVaultEntry(fields);
    if (p) {
      cb.remember(extractMcpOAuthSecrets(p));
      if (rec?.kind === "mcp" && fields.__binding === binding(rec) && p.tokens?.access_token) cb.markOAuth(cid);
    }
  } else if (ref.startsWith("durable-secret:")) {
    if (fields.value) cb.remember([fields.value]);
  } else if (!ref.startsWith("provider:") && !ref.startsWith("legacy-provider-backup:")) {
    const sens = (u: URL | null) => u && (u.username || u.password || u.search || (u.pathname && u.pathname !== "/"));
    cb.remember(entries(fields).flatMap(([k, v]) =>
      v && (VAULT_SECRET_RE.test(k) || (/^endpoint[_-]?url[_-]?secret$/i.test(k) && sens(URL.parse(v)))) ? [v] : [],
    ));
  }
}

export function normalizeFields(inp: CF, stateDir?: string, opts?: { allowPrivateHttp?: boolean }): CF {
  check(isRecord(inp) && KNOWN_KINDS.includes(inp.kind), "请选择连接类型。");
  if (inp.kind === "app") {
    const app = getConnectionApplication(inp.appId);
    const appFixed = (inp.category === undefined || inp.category === "app")
      && (["host", "port", "url", "authType", "headerName"] as const).every((k) => inp[k] === undefined);
    check(appFixed, "应用连接类型或地址不能修改。");
    check(!credentialSchema(inp.credentialFields)?.some((f) => app.authentication !== "token" || f.key !== "apiKey"), "此应用不支持该凭据字段。");
    return compact({
      name: app.name, kind: "app" as const, category: "app" as const, appId: app.id,
      username: inp.username ? textField(inp.username, "应用账号", 256) : undefined,
      instructions: app.instructions.join("\n"),
      credentialFields: app.authentication === "token" ? [{ key: "apiKey", label: "访问令牌" }] : [],
    });
  }
  if (inp.kind === "mcp") {
    return normalizeMcpConnectionFields(inp, { stateDir, allowPrivateHttp: opts?.allowPrivateHttp, credentialSchema, allowedSecretKeyFor });
  }
  check(inp.appId === undefined && inp.category !== "app", "请从预置应用入口连接应用。");
  const category = inp.category ?? "credential";
  assertCat(category, inp.kind);
  const name = textField(inp.name, "连接名称", 120);
  check(name, "请填写连接名称。");
  const username = textField(inp.username, "用户名", 256);
  const schema = credentialSchema(inp.credentialFields);
  check(inp.kind === "custom" || !schema?.some((f) => !SECRET_SET.has(f.key)), "此连接类型不支持该凭据字段。");
  const out: CF = compact({
    name, kind: inp.kind, category, username, typeLabel: textField(inp.typeLabel, "连接类型名称", 120),
    instructions: instructionsField(inp.instructions), credentialFields: schema,
  });
  if (inp.kind === "ssh") {
    const raw = textField(inp.host, "主机地址", 253);
    const host = raw?.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
    check(!host || net.isIP(host) || /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(host), "主机地址无效。");
    check(!username || /^[a-zA-Z0-9_][a-zA-Z0-9_.@\\-]{0,127}$/.test(username), "SSH 用户名无效。");
    const port = inp.port ?? 22;
    check(Number.isInteger(port) && port >= 1 && port <= 65_535, "SSH 端口必须在 1 到 65535 之间。");
    if (host) out.host = host;
    out.port = port;
    return out;
  }
  const rawUrl = textField(inp.url, "站点地址", 2_048);
  if (rawUrl) out.url = validateConnectionUrl(rawUrl, { allowPrivateHttp: opts?.allowPrivateHttp }).href;
  if (inp.kind === "custom") return out;
  const auth = inp.authType ?? (inp.kind === "account" ? "basic" : "bearer");
  check(["bearer", "basic", "header"].includes(auth), "认证类型无效。");
  out.authType = auth;
  if (auth === "header") {
    const hdr = textField(inp.headerName, "认证请求头", 80) ?? "X-API-Key";
    check(isSafeAuthHeader(hdr), "认证请求头无效。");
    out.headerName = hdr;
  }
  return out;
}

export function binding(f: CF): string {
  if (f.kind === "app") return j(["app", f.appId, "app"]);
  if (f.kind === "mcp") return mcpBinding(f);
  const origin = f.url ? new URL(f.url).origin : "";
  if (f.kind === "custom") return j(["custom", origin, f.username ?? ""]);
  return j(f.kind === "ssh"
    ? [f.kind, f.host ?? "", f.port ?? 22, f.username ?? ""]
    : [f.kind, origin, f.username ?? "", f.authType ?? "", f.headerName?.toLowerCase() ?? ""]);
}

function completesIdentity(a: CF, b: CF): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "app") return a.appId === b.appId && a.category === b.category;
  if (a.kind === "mcp") return binding(a) === binding(b);
  if (a.kind === "ssh") {
    return (!a.host || a.host === b.host) && (!a.username || a.username === b.username)
      && (!a.host || (a.port ?? 22) === (b.port ?? 22));
  }
  return (!a.url || (Boolean(b.url) && new URL(a.url).origin === new URL(b.url!).origin))
    && (!a.username || a.username === b.username) && a.authType === b.authType && a.headerName === b.headerName;
}

function usable(r: CF, f: CS, oauthOk = false): boolean {
  if (r.kind === "app") return getConnectionApplication(r.appId).authentication === "macos" || Boolean(f.apiKey);
  if (r.kind === "mcp") {
    if (r.mcpDisabled) return false;
    if (r.mcpTransport === "stdio") return Boolean(r.mcpCommand);
    const m = r.mcpAuthMode ?? "oauth";
    return Boolean(r.url && (m === "none" || (m === "oauth" ? oauthOk : f.apiKey)));
  }
  if (r.kind === "custom") return vals(f).some((v) => typeof v === "string" && v.length > 0);
  if (r.kind === "ssh") return Boolean(r.host && r.username && (f.password || f.privateKey));
  return r.kind === "account" || r.authType === "basic"
    ? Boolean(r.url && r.username && f.password) : Boolean(r.url && f.apiKey);
}

export function loadConnectionsDocument(file: string, stateDir: string): ConnectionDocument {
  if (!fs.existsSync(file)) return { version: 1, connections: {}, inputs: {}, imports: {}, requests: {} };
  checkC(!fs.lstatSync(file).isSymbolicLink() && fs.statSync(file).isFile(), "连接记录路径无效。", "storage_corrupt", 500);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch { fail("连接记录损坏，请恢复有效的本地记录。", "connection_storage_corrupt", 500); }
  const doc = raw as Partial<ConnectionDocument>;
  const bad = "连接记录格式无效。";
  checkC(doc?.version === 1 && doc.connections && doc.inputs && doc.imports && keys(doc.connections).length <= MAX_CONNECTION_RECORDS, bad, "storage_corrupt", 500);
  for (const [id, r] of entries(doc.connections)) {
    checkC(
      identifier(id) === r.id && Number.isSafeInteger(r.revision) && r.revision >= 1 && Array.isArray(r.secretFields)
        && r.secretFields.length <= MAX_CREDENTIAL_FIELDS && new Set(r.secretFields).size === r.secretFields.length
        && !r.secretFields.some((k) => !allowedSecretKeyFor(r.kind, k, r.mcpTransport, r.mcpAuthMode)),
      bad, "storage_corrupt", 500,
    );
    normalizeFields(r, stateDir, { allowPrivateHttp: true });
  }
  return { version: 1, connections: doc.connections, inputs: doc.inputs, imports: doc.imports, requests: doc.requests ?? {} };
}

export function prepareSaveDraft(req: SaveReq, prev: SC | undefined, allowDirect: boolean) {
  checkC(!prev || req.expectedRevision === prev.revision, "连接已被修改，请刷新后重试。", "conflict", 409);
  checkC(
    !prev || (prev.kind !== "app" && req.kind !== "app") || (prev.kind === req.kind && prev.appId === req.appId),
    "应用连接不能更换应用，请使用对应应用入口。", "application_identity_changed", 409,
  );
  const draft = { ...req };
  const mcp = req.kind === "mcp" ? prepareMcpSaveDraft(req, draft, prev, allowDirect) : undefined;
  const supplied = normalizedSecrets(req.secrets, req.kind, mcp?.mcpT, mcp?.mcpA);
  if (req.kind === "custom") {
    draft.category ??= prev?.category ?? "credential";
    draft.typeLabel ??= prev?.typeLabel;
    draft.instructions ??= prev?.instructions;
    if (draft.credentialFields === undefined) {
      const s = schemaOf(prev);
      const seen = new Set(s.map((f) => f.key));
      draft.credentialFields = [...s, ...keys(supplied).filter((k) => !seen.has(k)).map((k) => ({ key: k, label: fieldLabel(k) }))];
    }
  } else if (req.kind !== "mcp" && draft.credentialFields === undefined && prev?.credentialFields) {
    draft.credentialFields = prev.credentialFields;
  }
  return { draft, supplied };
}

export function checkPreSaveConstraints(f: CF, supplied: Dict, conns: ConnMap, prev: SC | undefined, plat: NodeJS.Platform): void {
  if (f.kind === "app") {
    const app = getConnectionApplication(f.appId);
    checkC(app.authentication !== "macos" || plat === "darwin", MSG_MAC, "application_unavailable", 503);
    check(!keys(supplied).some((k) => app.authentication !== "token" || k !== "apiKey"), "此应用不支持该凭据字段。");
    const dup = vals(conns).some((i) => i.kind === "app" && i.appId === f.appId && i.id !== prev?.id);
    checkC(!dup, "此应用已有连接，请编辑现有连接。", "application_exists", 409);
  }
  check(prev || keys(conns).length < MAX_CONNECTION_RECORDS, "连接数量已达到上限。");
}

export function buildPreparedInput(
  req: ConnectionPrepareRequest, conns: ConnMap, existing: SC | undefined,
  stateDir: string, allowPrivateHttp: boolean, known: readonly string[],
): SetupInp {
  check(isRecord(req), "连接输入请求无效。");
  const clientId = textField(req.clientId, "窗口标识", 160);
  check(clientId && !/\s/.test(clientId), "窗口标识无效。");
  const appId = req.appId ?? existing?.appId;
  check(
    !appId || ((req.kind === undefined || req.kind === "app")
      && (req.category === undefined || req.category === "app") && (!existing || existing.appId === appId)),
    "请使用对应的预置应用入口。",
  );
  const target = existing ?? (appId ? vals(conns).find((r) => r.kind === "app" && r.appId === appId) : undefined);
  const app = appId ? getConnectionApplication(appId) : undefined;
  const pid = req.mcpPresetId ?? target?.mcpPresetId;
  const preset = !app && (req.kind === "mcp" || target?.kind === "mcp" || req.mcpPresetId) && pid ? getMcpPreset(pid) : undefined;
  checkC(
    preset?.id !== COMPOSIO_PRESET_ID && target?.mcpPresetId !== COMPOSIO_PRESET_ID,
    "Composio 连接请通过左侧「添加应用 → Composio」或该行的「编辑 / 管理应用」配置。", "composio_route_required",
  );
  const kind: Kind = app ? "app" : preset ? "mcp" : req.kind ?? target?.kind ?? "ssh";
  const pick = <K extends keyof CF>(k: K) => req[k] ?? target?.[k] ?? (preset as Partial<CF> | undefined)?.[k];
  const fields = normalizeFields(compact({
    ...target, ...req, name: app?.name ?? pick("name") ?? "新连接", kind,
    ...(app ? { appId: app.id, category: "app" as const } : {}),
    ...(kind === "mcp" ? {
      category: "app" as const, mcpTransport: req.mcpTransport ?? target?.mcpTransport ?? preset?.transport ?? "http",
      url: pick("url"), mcpAuthMode: req.mcpAuthMode ?? target?.mcpAuthMode ?? preset?.authMode, headerName: pick("headerName"),
    } : {}),
  }), stateDir, { allowPrivateHttp });
  assertMetadataHasNoSecrets(fields, (v) => textHasSecret(v, known), "请通过保密输入框填写凭据。", "启动参数不能包含凭据。");
  return compact({ ...fields, id: `connection-input-${randomUUID()}`, clientId, connectionId: target?.id, expectedRevision: target?.revision, status: "pending" as const, createdAt: Date.now() });
}

export function validateSubmitInput(inp: SetupInp | undefined, cid: string, req: SaveReq, maxAge: number): SetupInp {
  checkC(inp && Date.now() - inp.createdAt < maxAge, "连接输入已过期，请重新添加。", "input_expired", 409);
  checkC(inp.clientId === cid, "请在原窗口完成连接输入。", "input_forbidden", 403);
  checkC(inp.status !== "cancelled", "此连接输入已取消。", "input_cancelled", 409);
  if (inp.status === "pending") {
    check(req.id === undefined || req.id === inp.connectionId, "连接输入目标不匹配。");
    const appOk = inp.kind === "app"
      ? req.kind === "app" && req.appId === inp.appId && (req.category === undefined || req.category === "app")
      : req.kind !== "app";
    check(appOk, "应用授权目标不匹配。");
  }
  return inp;
}
export function validateCancelInput(inp: SetupInp | undefined, cid: string): SetupInp {
  checkC(inp, "连接输入不存在。", "input_not_found", 404);
  checkC(inp.clientId === cid, "请在原窗口取消连接输入。", "input_forbidden", 403);
  checkC(inp.status !== "completed", "此连接已保存，请从卡片取消授权。", "input_completed", 409);
  return inp;
}

export function validateUsePreflight(
  r: SC, op: ConnectionUseOperation, o: { readOnly?: boolean; platform: NodeJS.Platform; appConnected: boolean; mcpOAuthAuthorized: boolean },
): { infoRead: boolean } {
  const { readOnly, platform, appConnected, mcpOAuthAuthorized } = o;
  const infoRead = op.kind === "information" && op.action === "read" && isInfoCard(r);
  checkC(op.kind !== "information" || infoRead, "此记录不能作为普通信息读取。", "information_protected", 403);
  checkC(r.kind !== "custom" || infoRead, "此凭据已安全保存，当前未接入对应的执行工具。", "adapter_unavailable", 409);
  if (r.kind === "app") {
    checkC(op.kind === "app", "预置应用不能使用通用 SSH 或 HTTP 操作。", "application_action_invalid");
    const def = getConnectionApplication(r.appId);
    const act = def.actions.find((a) => a.id === op.action);
    checkC(def.authentication !== "macos" || platform === "darwin", MSG_MAC, "application_unavailable", 503);
    checkC(act, "此应用不支持该操作。", "application_action_invalid");
    checkC(r.status === "verified" && appConnected, "请先连接并完成此应用的授权。", "application_not_ready", 409);
    checkC(!readOnly || act.readOnly, "只读任务不能执行此应用的写入操作。", "read_only", 403);
  } else if (r.kind === "mcp") {
    checkC(op.kind === "mcp", "MCP 连接请使用 operation='mcp' 执行 list_tools 或 call_tool。", "mcp_operation_invalid");
    checkC(!isMcpHttpOAuth(r) || mcpOAuthAuthorized, "请先在「授权凭据」中完成此 MCP 应用的 OAuth 授权登录。", "mcp_auth_required", 401);
  } else {
    checkC(op.kind !== "app" && op.kind !== "mcp", "此连接不支持该应用操作。", "application_action_invalid");
    const roBlk = readOnly && (op.kind === "ssh" || (op.kind === "http" && !["GET", "HEAD"].includes(op.method ?? "GET")));
    checkC(!roBlk, "只读任务不能执行此连接操作。", "read_only", 403);
  }
  checkC(r.kind !== "ssh" || r.trustedHostFingerprint, "请先在「授权凭据」中确认服务器指纹。", "host_untrusted", 409);
  return { infoRead };
}

export function outwardActionLabel(r: CF, op: ConnectionUseOperation): string | undefined {
  if (op.kind === "ssh") return `ssh:${r.name}`;
  if (op.kind === "http") {
    const m = (op.method ?? "GET").toUpperCase();
    return ["GET", "HEAD", "OPTIONS"].includes(m) ? undefined : `http:${m} ${r.name}${op.path}`;
  }
  if (op.kind === "app") {
    const a = getConnectionApplication(r.appId).actions.find((i) => i.id === op.action);
    return a && !a.readOnly ? `app:${r.appId ?? r.name}:${op.action}` : undefined;
  }
  return undefined;
}

const valsOf = (arr?: ReadonlyArray<{ value: string }>) => (arr ?? []).map((x) => x.value);

export function parseChatIngress(
  raw: string, opts: { replyText?: string }, known: readonly string[], remember: (v: readonly string[]) => void, redact: RedactFn,
) {
  check(typeof raw === "string" && raw.length <= 1_000_000, "消息内容无效。");
  let text = redactDeviceInvitationText(raw, remember);
  if (opts.replyText) {
    redactDeviceInvitationText(opts.replyText, (vs) => {
      remember(vs);
      for (const v of vs) text = text.replaceAll(v, SENSITIVE_TEXT_REDACTION);
    });
  }
  const insp = inspectSensitiveText(text);
  const note = informationRequest(text);
  const info = note && !textHasSecret(note.value, known) ? note : undefined;
  if (!insp.saveRequested && !note && !DECLINE_RE.test(text)) {
    const def = inspectSensitiveText(text, { definiteOnly: true });
    remember(valsOf(def.secrets));
    return { save: false as const, safeText: redact(def.text) };
  }
  const custom = info
    ? { name: info.name, typeLabel: "其他信息", fields: [{ key: "content", label: "内容", value: info.value }] }
    : insp.customCredential ?? (note || (insp.saveRequested && !insp.secrets.length && insp.text !== text)
      ? { fields: [{ key: "credential", label: "凭据内容", value: text }] } : undefined);
  if (!info) remember([...valsOf(insp.secrets), ...valsOf(insp.customCredential?.fields), ...valsOf(custom?.fields)]);
  const safeText = redact(insp.text);
  if ((!insp.saveRequested && !info) || (!insp.secrets.length && !custom?.fields.length)) return { save: false as const, safeText };
  return { save: true as const, safeText, inspection: insp, information: info, custom };
}

const inferKind = (s: CS, hint?: Kind, hasHost?: boolean): Kind =>
  requiresCustomSecretFallback(s) ? "custom" : hint ?? (s.privateKey || hasHost ? "ssh" : s.apiKey ? "api-key" : "account");
const customMeta = (s: CS) => ({ category: "credential" as const, credentialFields: keys(s).map((k) => ({ key: k, label: fieldLabel(k) })) });

export function buildChatSaveRequests(
  parsed: Extract<ReturnType<typeof parseChatIngress>, { save: true }>, existing: ReadonlyArray<SC>, stateDir: string, redact: RedactFn,
): Array<{ req: SaveReq; trustedInformation: boolean }> {
  if (parsed.custom?.fields.length) {
    const c = parsed.custom;
    return [{
      req: compact({
        name: redact(c.name ?? "自定义凭据"), kind: "custom" as const,
        category: parsed.information ? ("information" as const) : ("credential" as const),
        typeLabel: c.typeLabel ? redact(c.typeLabel) : undefined,
        credentialFields: c.fields.map(({ key, label }) => ({ key, label })),
        secrets: Object.fromEntries(c.fields.map(({ key, value }) => [key, value])),
      }),
      trustedInformation: Boolean(parsed.information),
    }];
  }
  const secrets: CS = {};
  const extras: CS[] = [];
  for (const it of parsed.inspection.secrets) {
    const key = it.kind === "token" ? "apiKey" : it.kind;
    if (!SECRET_SET.has(key)) continue;
    const k = key as keyof CS;
    if (!secrets[k]) secrets[k] = it.value;
    else if (secrets[k] !== it.value && !extras.some((e) => e[k] === it.value)) extras.push({ [k]: it.value });
  }
  const m = parsed.inspection.metadata;
  const fb = requiresCustomSecretFallback(secrets);
  const kind = inferKind(secrets, m.kind, Boolean(m.host));
  const fallback = kind === "ssh" ? m.host || "SSH 连接"
    : m.url ? new URL(m.url).hostname : kind === "custom" ? "自定义凭据" : `${CHAT_PREFIX[kind]} 连接`;
  const name = m.name || fallback;
  const fields: CF = fb ? { name: redact(name), kind: "custom", ...customMeta(secrets) }
    : compact({ name: redact(name), kind, host: m.host, port: m.port, username: m.username, url: m.url });
  const cand = !fb && (fields.host || fields.url)
    ? existing.find((r) => binding(r) === binding(normalizeFields(fields, stateDir, { allowPrivateHttp: true }))) : undefined;
  return [
    { req: { ...fields, ...(cand ? { id: cand.id, expectedRevision: cand.revision } : {}), secrets }, trustedInformation: false },
    ...extras.map((ex, i) => {
      const ek = inferKind(ex);
      const extraMeta = ek === "custom" ? customMeta(ex) : {};
      return { req: { name: `${CHAT_PREFIX[ek]}凭据 ${i + 2}`, kind: ek, ...extraMeta, secrets: ex }, trustedInformation: false };
    }),
  ];
}

export function formatChatSaveReceipt(ids: string[], conns: ConnMap, safeText: string) {
  const receipt = ids.map((id) => {
    const c = conns[id]!;
    return `${c.name}（${id}）${c.status === "incomplete" ? "，待补全连接信息" : ""}`;
  }).join("；");
  const kind = ids.length > 0 && ids.every((id) => conns[id]?.category === "information") ? "信息" : "连接";
  return { text: `${safeText}\n[${kind}已安全保存：${receipt}。可在连接授权中管理。]`, connectionIds: ids, saved: true };
}

export function resolveSaveSecrets(
  f: CF, supplied: Dict, prev: SC | undefined, stored: Dict | undefined, sameId: boolean, priorRead: boolean, changed: boolean,
  opts: { trustedInformation?: boolean; humanInformation?: boolean; getKnownList: () => readonly string[]; remember: (d: Dict) => void },
): { secrets: Dict; secretFields: string[]; infoReadable: boolean } {
  const { trustedInformation: ti, humanInformation: hi, getKnownList: known, remember } = opts;
  const sKeys = new Set(f.credentialFields?.map((x) => x.key));
  const cm = f.kind === "custom" || f.kind === "mcp";
  check(!cm || !keys(supplied).some((k) => !sKeys.has(k)), "凭据字段与卡片定义不匹配。");
  let secrets: Dict = {};
  if (prev?.credentialRef && (sameId || (prev.status === "incomplete" && completesIdentity(prev, f)))) {
    secrets = Object.fromEntries(entries(stored ?? {}).filter(([k, v]) => credentialKey(k) && v && (cm ? sKeys.has(k) : SECRET_SET.has(k))));
  }
  for (const [k, v] of entries(supplied)) {
    if (v) secrets[k] = v;
    else delete secrets[k];
  }
  if (f.kind === "ssh") {
    if (supplied.password && !supplied.privateKey) {
      delete secrets.privateKey;
      delete secrets.passphrase;
    } else if (supplied.privateKey && !supplied.password) delete secrets.password;
  }
  const pKeys = new Set(prev?.credentialFields?.map((x) => x.key) ?? prev?.secretFields ?? []);
  const sameKeys = sKeys.size === pKeys.size && [...sKeys].every((k) => pKeys.has(k));
  const infoCat = isInfoCard(f);
  const allRep = prev?.secretFields.every((k) => Object.hasOwn(supplied, k) && Boolean(supplied[k])) ?? true;
  const safeInfo = !hasNamedCredentialLabel(f) && vals(secrets).every((v) => !textHasSecret(v, known()));
  const trusted = infoCat && (ti === true || (hi === true && (priorRead || !prev || allRep) && safeInfo));
  checkC(!ti || safeInfo, "信息中包含凭据，请通过登录凭据保存。", "information_sensitive", 409);
  if (!trusted && !(priorRead && !changed)) remember(supplied);
  const infoReadable = infoCat && (trusted || (priorRead && !changed && sameKeys));
  if (!infoReadable) remember(secrets);
  assertMetadataHasNoSecrets(
    f, (v) => textHasSecret(v, known(), infoReadable ? vals(secrets) : undefined),
    "连接资料中包含凭据，请把秘密值放入专用输入框。", "MCP 参数中包含凭据，请通过专用凭据字段安全录入。",
  );
  const secretFields = (cm ? [...sKeys] : [...SECRET_FIELDS]).filter((k) => Boolean(secrets[k]));
  checkC(
    !(f.kind === "ssh" && prev?.kind === "ssh" && prev.hasCredential && !sameId && !secretFields.length),
    "修改 SSH 服务器地址、端口或用户名时，请重新输入密码或私钥。", "ssh_secret_required_on_target_change",
  );
  return { secrets, secretFields, infoReadable };
}

export function validateDescribeInput(req: Record<string, unknown>, prev: SC) {
  const allow = ["id", "expectedRevision", "category", "name", "typeLabel", "instructions", "credentialFields"];
  check(isRecord(req) && !keys(req).some((k) => !allow.includes(k)), "连接描述只能修改分类、名称、类型说明和已有字段标签。");
  checkC(req.expectedRevision === prev.revision, "连接已被修改，请刷新后重试。", "conflict", 409);
  checkC(prev.kind !== "app", "预置应用请通过对应应用入口管理。", "application_identity_changed", 409);
  if (prev.kind === "mcp") {
    check(req.category === undefined || req.category === "app", "MCP 连接不能修改分类。");
    check(req.credentialFields === undefined || prev.mcpTransport !== "http", "远程 MCP 连接不能修改凭据字段定义。");
  } else if (req.category !== undefined) assertCat(req.category, prev.kind);
  const schema = req.credentialFields !== undefined ? credentialSchema(req.credentialFields)! : undefined;
  const exist = new Set(schemaOf(prev).map((f) => f.key));
  check(!schema || (schema.length === exist.size && !schema.some((f) => !exist.has(f.key))), "整理卡片时不能增加、删除或更换凭据字段。");
  return schema;
}

const mcpMeta = (r?: SC, on = false) =>
  on && r ? { mcpTools: r.mcpTools, mcpToolsUpdatedAt: r.mcpToolsUpdatedAt, mcpServerName: r.mcpServerName } : {};

export function buildConnectionView(
  r: SC, stateDir: string, o: { redact: RedactFn; readableInfo: ReadonlySet<string>; mcpOAuthAuthorized: ReadonlySet<string> },
): ConnectionRecordView {
  return cloneJson(compact({
    ...normalizeFields(r, stateDir, { allowPrivateHttp: true }),
    id: r.id, revision: r.revision, status: r.status, hasCredential: r.hasCredential, secretFields: r.secretFields,
    createdAt: r.createdAt, updatedAt: r.updatedAt, error: r.error ? o.redact(r.error) : undefined,
    hostFingerprint: r.hostFingerprint, source: r.source,
    canReadInformation: isInfoCard(r) ? o.readableInfo.has(r.id) : undefined,
    ...mcpMeta(r, r.kind === "mcp"),
    mcpOAuthAuthorized: isMcpHttpOAuth(r) ? o.mcpOAuthAuthorized.has(r.id) : undefined,
  }));
}

export function buildSavedConnection(a: {
  id: string; fields: CF; secrets: Dict; secretFields: string[]; ref: string;
  prev: SC | undefined; sameId: boolean; valueChanged: boolean; source: "form" | "chat";
  mcpOAuthAuthorized: boolean; localNodeId?: string;
}): SC {
  const { id, fields: f, secrets, secretFields: sf, ref, prev, sameId, valueChanged: chg, source, mcpOAuthAuthorized: oa, localNodeId: node } = a;
  const now = Date.now();
  const keepMcp = f.kind === "mcp" && sameId && prev?.kind === "mcp";
  const keepSsh = f.kind === "ssh" && sameId && !chg && prev?.status === "verified" && Boolean(prev.trustedHostFingerprint);
  const boundNodeId = isLocalBoundMcp(f) ? (node && node !== "local" ? node : prev?.boundNodeId) : undefined;
  const ok = usable(f, secrets, f.kind === "mcp" && sameId && oa);
  const status = f.kind === "app" ? ("verified" as const)
    : ok ? ((keepMcp || keepSsh) && prev?.status === "verified" ? ("verified" as const) : ("saved" as const)) : ("incomplete" as const);
  return compact({
    ...f, id, revision: (prev?.revision ?? 0) + 1, status, hasCredential: sf.length > 0, secretFields: sf,
    createdAt: prev?.createdAt ?? now, updatedAt: now, source: prev?.source ?? source, boundNodeId,
    credentialRef: sf.length ? ref : undefined, ...mcpMeta(prev, keepMcp),
    trustedHostFingerprint: sameId ? prev?.trustedHostFingerprint : undefined,
    hostFingerprint: sameId && prev?.trustedHostFingerprint ? prev.hostFingerprint : undefined,
  });
}

/** Tracks in-memory per-ticket grants and persisted access requests for KuloConnections. */
export class ConnectionAccessBook {
  readonly #gr = new Map<string, { epoch: number; revs: Map<string, number> }>();
  readonly #reqs = new Map<string, AccessReq>();

  load(reqs: Record<string, AccessReq>): void { for (const r of vals(reqs)) this.#reqs.set(r.id, r); }
  snapshotRequests(): AccessReq[] { return [...this.#reqs.values()].map(cloneJson); }
  toRecord(): Record<string, AccessReq> { return Object.fromEntries(this.#reqs); }
  getRequest(id: string): AccessReq | undefined { return this.#reqs.has(id) ? cloneJson(this.#reqs.get(id)!) : undefined; }
  hasPending(cid: number, tids?: ReadonlySet<string>): boolean {
    return [...this.#reqs.values()].some((r) => r.status === "pending" && (r.conversationId === cid || Boolean(tids?.has(r.ticketId))));
  }
  clear(): void {
    this.#gr.clear();
    this.#reqs.clear();
  }
  revokeTicket(tid: string): void { this.#gr.delete(tid); }
  #revoke(pred: (r: AccessReq) => boolean) {
    for (const r of this.#reqs.values()) {
      if (!pred(r)) continue;
      r.status = "revoked";
      r.updatedAt = Date.now();
    }
  }
  grant(
    tid: string, epoch: number, ids: string[], expected: Record<string, number> | undefined,
    updating: ReadonlySet<string>, revOf: (id: string) => number, onRevoke: (tid: string) => void,
  ): void {
    check(tid && Number.isSafeInteger(epoch) && epoch >= 0 && Array.isArray(ids) && ids.length <= MAX_CONNECTION_RECORDS, "任务连接授权无效。");
    const vers = new Map<string, number>();
    for (const id of ids) {
      checkC(!updating.has(id), "连接正在更新，请稍后重试。", "updating", 409);
      const rev = revOf(id);
      checkC(!expected || expected[id] === rev, "连接已被修改，请由主模型重新授权。", "grant_stale", 403);
      vers.set(id, rev);
    }
    const prev = this.#gr.get(tid);
    if (prev && prev.epoch !== epoch) onRevoke(tid);
    const entry = this.#gr.get(tid) ?? { epoch, revs: new Map<string, number>() };
    for (const [id, rev] of vers) entry.revs.set(id, rev);
    this.#gr.set(tid, entry);
  }
  hasGrant(tid: string, epoch: number, cid: string, liveRev: number | undefined, updating: ReadonlySet<string>): boolean {
    const g = this.#gr.get(tid);
    return Boolean(!updating.has(cid) && liveRev !== undefined && g && g.epoch === epoch && g.revs.get(cid) === liveRev);
  }
  cancelTicketRequests(tid: string): void { this.#revoke((r) => r.ticketId === tid && r.status === "pending"); }
  revokeConnection(cid: string): void {
    for (const g of this.#gr.values()) g.revs.delete(cid);
    this.#revoke((r) => r.connectionId === cid && (r.status === "pending" || r.status === "approved"));
  }
  requestAccess(
    inp: { ticketId: string; conversationId: number; runEpoch: number; connectionId: string; reason: string; requestId: string },
    granted: boolean, redact: RedactFn,
  ): { request: AccessReq; created: boolean } {
    const { ticketId: tid, conversationId: cid, runEpoch: ep, connectionId: connId, reason, requestId: reqId } = inp;
    check(
      tid && reqId && reqId.length <= 256 && Number.isSafeInteger(cid)
        && Number.isSafeInteger(ep) && reason.trim() && reason.length <= 2_000,
      "连接权限申请无效。",
    );
    const id = `connection-access-${createHash("sha256").update(j([tid, ep, cid, reqId])).digest("hex").slice(0, 32)}`;
    const old = this.#reqs.get(id);
    if (old) {
      checkC(old.connectionId === connId, "同一申请不能用于不同连接。", "request_conflict", 409);
      return { request: cloneJson(old), created: false };
    }
    if (this.#reqs.size >= 4_096) {
      for (const [k, r] of this.#reqs) {
        if (r.status !== "pending") this.#reqs.delete(k);
        if (this.#reqs.size < 4_096) break;
      }
      checkC(this.#reqs.size < 4_096, "待处理的连接申请已达到上限。", "request_limit", 409);
    }
    const now = Date.now();
    const req: AccessReq = { ...inp, id, reason: redact(reason), status: granted ? "approved" : "pending", createdAt: now, updatedAt: now };
    this.#reqs.set(id, req);
    return { request: cloneJson(req), created: true };
  }
  decide(id: string, approve: boolean, onApprove: (r: AccessReq) => void): { request: AccessReq; changed: boolean } {
    const req = this.#reqs.get(id);
    checkC(req, "连接申请已失效。", "request_not_found", 404);
    const target = approve ? "approved" : "rejected";
    if (req.status !== "pending") {
      checkC(req.status === target, "连接申请已处理或撤销。", "request_settled", 409);
      return { request: cloneJson(req), changed: false };
    }
    if (approve) onApprove(req);
    req.status = target;
    req.updatedAt = Date.now();
    return { request: cloneJson(req), changed: true };
  }
}
