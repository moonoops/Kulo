export type SensitiveSecretKind = "password" | "apiKey" | "privateKey" | "passphrase" | "token";
export interface CustomCredentialInspection { name?: string; typeLabel?: string; fields: Array<{ key: string; label: string; value: string }> }
export interface SensitiveTextInspection {
  text: string;
  secrets: Array<{ kind: SensitiveSecretKind; value: string }>;
  saveRequested: boolean;
  customCredential?: CustomCredentialInspection;
  metadata: { name?: string; host?: string; port?: number; username?: string; url?: string; kind?: "ssh" | "account" | "api-key" };
}
export interface SensitiveTextOptions {
  definiteOnly?: boolean;
  toolArchive?: boolean;
  /** Mask source spans in place for paged text. A blocked scan still
   * returns the normal refusal, never a partial inspection. */
  preserveOffsets?: boolean;
}

interface SecretSpan { start: number; end: number; quotedRedaction?: true }
interface JsonLiteralSpan extends SecretSpan { kind: "number" | "boolean" | "null" }
interface JsonTextRanges { ranges: SecretSpan[]; boundaries: Set<number>; literals: JsonLiteralSpan[]; literalAt: Map<number, JsonLiteralSpan> }
interface ParsedValue extends SecretSpan { value: string; explicit: boolean; assignment: boolean; quoted?: boolean }
interface GenericCredentialField extends SecretSpan { label: string; value: string }
interface GenericCredentialParse { fields: GenericCredentialField[]; name?: string; typeLabel?: string; fallback?: boolean }

export const SENSITIVE_TEXT_REDACTION = "[已隐藏]";
const MAX_TEXT_LENGTH = 1_048_576, MAX_REPLACEMENTS = 50_000, MAX_SECRETS_PER_TEXT = 128, MAX_CUSTOM_FIELDS = 32;
const SECRET_LABEL = /\b(?:[a-z][a-z0-9]*[_-])*(?:api[_ -]?key|access[_ -]?key(?:[_ -]?secret)?|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|secret[_ -]?(?:access[_ -]?)?key|client[_ -]?secret|private[_ -]?key|password|passwd|passphrase|pwd|token|secret)\b|\b[a-z][a-z0-9]*(?:Password|ApiKey|AccessToken|RefreshToken|PrivateKey|ClientSecret)\b|私钥密码|私钥口令|访问令牌|刷新令牌|访问密钥|访问秘钥|客户端密钥|客户端秘钥|API\s*密钥|API\s*秘钥|密码|口令|私钥|密钥|秘钥|令牌/giu;
const ACCOUNT_LABEL = /\b(?:user[_ -]?name|username|account|login|user)\b|登录账号|登录帐号|登录名|用户名|账号|帐号|账户|帐户/giu;
const HOST_LABEL = /\b(?:hostname|host|server|ip)\b|服务器地址|服务器|主机地址|主机|IP地址/giu;
const URL_PATTERN = /\b(?:https?|ssh|sftp|ftp):\/\/[^\s<>"'`，；。]+/giu;
const SAVE_VERB_SOURCE = "(?:记住|保存|存起来|存一下|存下|存好|收好|记录(?:一下|下来|下)?|(?:remember|store|save)\\b)";
const SAVE_REQUEST = new RegExp(SAVE_VERB_SOURCE, "iu");
const SAVE_NEGATION = /(?:不要|别|无需|不必|不需要|不想|不能)(?:.{0,8})(?:保存|记住|存|记录)|\b(?:do\s+not|don't|never|without)\s+(?:save|store|remember)\b/iu;
const ORDINARY_VALUE = /^(?:怎么|如何|怎样|是否|可以|应该|需要|不能|不可|不要|请|帮我|保存|存储|安全|管理|保护|加密|泄露|泄漏|填写|填入|输入|粘贴|放入|设置|修改|重置|忘记|是多少|是什么|不用|为空|留空|未|已|使用|通过|获取|读取|包含|数据库|库|服务|请求|策略|方案|错误|字段|相关|权限|验证|登录|认证|提示|可见|或|和|以及|及|与|等|的|只|后|用于|用来|存放|交给|提供|说明|storage\b|security\b|secure\b|how\b|should\b|can\b|please\b|save\b|store\b|stored\b|remember\b|paste\b|insert\b|management\b|manager\b|encrypted\b|redacted\b|hidden\b|here\b|goes\b|not\b|is\s+(?:safe|stored)\b|and\b|or\b|the\b|an\b|to\b|of\b|for\b|with\b|without\b|from\b|into\b|in\b|on\b|at\b|by\b|as\b|that\b|which\b|when\b|where\b|while\b|if\b|then\b|than\b|but\b|before\b|after\b|both\b|all\b|each\b|any\b|some\b|no\b|its\b|this\b|these\b|those\b|only\b|also\b|file\b|files\b|path\b|paths\b|pair\b|format\b|pem\b|cert\b|certificate\b|certificates\b|permissions?\b|generat(?:e|ed|ing|ion)\b|creat(?:e|ed|ing|ion)\b|verif(?:y|ied|ying|ication)\b|check(?:s|ed|ing)?\b|using\b|use\b|used\b|must\b|will\b|would\b|have\b|has\b|be\b|been\b|are\b|was\b|were\b|does\b|did\b|expired\b|valid\b|invalid\b|missing\b|required\b)/iu;
const BRACKET_TAG_RE = /^(?:\[[A-Za-z0-9_.:-]{1,32}\]|<[A-Za-z0-9_.: -]{1,32}>|\$\{[A-Za-z0-9_.-]{1,64}\})$/u;
const NON_SECRET_PROSE_WORD_RE = /^(?:error|errors|warn|warning|warnings|info|debug|trace|notice|fatal|critical|crit|alert|emerg|emergency|ok|pass|passed|fail|failed|failure|success|none|null|nil|nan|empty|blank|missing|absent|present|undefined|unknown|true|false|yes|no|valid|invalid|expired|active|inactive|revoked|required|optional|enabled|disabled|default|auto|manual|string|number|integer|boolean|object|array|json|yaml|xml|html|text|plain|raw|utf8|ascii|hex|base64|bearer|basic|header|body|query|param|value|field|name|label|type|kind|mode|level|severity|status|state|code|line|word|char|space|comma|tab|newline|eof|start|end|begin|finish|open|close|read|write|get|post|put|delete|head|patch)$/iu;
const REQUESTED_CREDENTIAL_ALIAS = /(?<![\p{L}\p{N}_-])(?:key|credentials?|access[_ -]?code)\b|(?:凭据|凭证)(?!类型)|授权码/giu;
const STRONG_CREDENTIAL_CONTEXT = /\b(?:api|oauth|ssh|credential|password|secret|token|brave|tavily|xai|openai|anthropic|github|cloudflare|gemini|perplexity|huggingface)\b|密码|密钥|秘钥|凭据|凭证|授权码/iu;
const CODE_KEY_CONTEXT = /\b(?:javascript|typescript|json|object|record|map|dictionary|code|property|field)\b|对象|代码|字典|属性|字段|键名|键值|配置项/iu;
const GENERIC_CREDENTIAL_CONTEXT = /凭据|凭证|授权(?:信息|资料|码)|密码|密钥|秘钥|令牌|口令|登录(?:信息|资料)|会话|票据|连接(?:串|信息|资料|授权)|签名(?:种子|密钥)|\b(?:credentials?|secret|password|token|cookie|session|ticket|connection\s*string|authorization\s*(?:data|code))\b/iu;
const GENERIC_SAVE_COMMAND = new RegExp(`^(?:(?:请|帮我|替我|给我|麻烦你|请帮我|请替我|我想|我要|我需要|不要|别|无需|不必)[\\t ]*)?${SAVE_VERB_SOURCE}|^(?:(?:请|帮我|替我|给我)[\\t ]*)?把[^\\r\\n]{1,100}${SAVE_VERB_SOURCE}|^I\\s+(?:want|need)\\s+you\\s+to\\s+(?:save|store|remember)\\b|(?:^|[，,。;；\\s])(?:请|帮我|替我|给我|麻烦你|请帮我|不要|别)${SAVE_VERB_SOURCE}(?:一下|起来)?(?=[\\s:：，,]|$)|(?:请|帮我|替我|给我)(?:帮我)?${SAVE_VERB_SOURCE}(?:这些|这组|一下|它)?[。.!！\\s]*$`, "iu");
const CREDENTIAL_DISCUSSION = /(?:凭据|凭证|密码|密钥|秘钥|令牌|口令|api\s*key|credentials?|password|secret|token)[\t ]*(?:的|如何|怎么|怎样|是怎么|是如何)?[\t ]*(?:安全|存储|保存|管理|使用|storage|saving|security|management)?[\t ]*(?:方案|策略|讨论|原理|机制|规则|说明|文档|建议|plan\b|strategy\b|discussion\b|guide\b|documentation\b)/iu;
const GENERIC_FIELD = /(?:^|(?<=[\s,，;；、:：{\[]))(?:("(?:\\.|[^"\\\r\n]){1,160}")|('(?:\\.|[^'\\\r\n]){1,160}')|([\p{L}\p{N}_][\p{L}\p{N}_ .()（）-]{0,79}?))[\t ]*[:：=][\t ]*/gu;
const DECLARATIVE_SAVE = /^(?:可以保存|可保存|能保存|支持保存|用于保存|资料已保存|已保存|保存回执|保存记录|Kulo可记录)/iu;
const PUBLIC_CREDENTIAL_FIELD = /^(?:name|title|名称|连接名称|连接名|type|typelabel|credentialtype|凭据类型|凭证类型|授权类型|类型|username|user|account|login|用户名|账号|帐号|账户|帐户|登录名|host|hostname|server|服务器|服务器地址|主机|主机地址|port|端口|url|网址|网站|地址)$/iu;
const NEXT_CONNECTION_FIELD = /^(?:(?:and|export|the)\s+)*["']?(?:(?:[a-z][a-z0-9]*[_-])*(?:api[_ -]?key|access[_ -]?key(?:[_ -]?secret)?|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|secret[_ -]?(?:access[_ -]?)?key|client[_ -]?secret|private[_ -]?key|password|passwd|passphrase|pwd|token|secret|user[_ -]?name|username|account|login|user|hostname|host|server|port|url|name)|[a-z][a-z0-9]*(?:Password|ApiKey|AccessToken|RefreshToken|PrivateKey|ClientSecret)|私钥密码|私钥口令|访问令牌|刷新令牌|访问密钥|访问秘钥|客户端密钥|客户端秘钥|API\s*密钥|API\s*秘钥|密码|口令|私钥|密钥|秘钥|令牌|登录账号|登录帐号|登录名|用户名|账号|帐号|账户|帐户|服务器地址|服务器|主机地址|主机|端口|网址|地址|连接名称|连接名|名称)["']?[\t ]*(?:[:：=]|是|为|\bis\b)/iu;
const NEXT_CONNECTION_INSTRUCTION = /^(?:(?:请|帮我|替我|给我)(?:帮我|你)?(?:记住|保存|存起来|记录|使用|登录|连接|部署|不要|别)|记住|保存|存起来|记录下来|不要泄露|不要保存|别保存|然后|接着|这是|用于|用来|(?:网站|网址|website|url)[\t ]+https?:\/\/|(?:please\s+(?:save|store|remember|use|log\s+in|connect))\b|(?:(?:remember|save|store)\s+(?:it|this|the))\b|(?:then|next)\b|this\s+is\b|(?:do\s+not|don't)\s+)/iu;
const REDACTION_TAG_SRC = "\\[(?:已隐藏|凭据已隐藏|自定义凭据已隐藏|REDACTED|HIDDEN)\\]";
const REDACTION_TAG_RE = new RegExp(REDACTION_TAG_SRC, "iu");
const REDACTION_TAG_G_RE = new RegExp(REDACTION_TAG_SRC, "giu");
const QUOTE_ENDINGS: Readonly<Record<string, string>> = { '"': '"', "'": "'", "`": "`", "“": "”", "‘": "’" };
const DEFINITE_TOKEN_PATTERNS: ReadonlyArray<[SensitiveSecretKind, RegExp]> = [
  ["apiKey", /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/gu],
  ["token", /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/gu],
  ["token", /\bxox[baprs]-[A-Za-z0-9-]{10,}/gu],
  ["apiKey", /\bAIza[A-Za-z0-9_-]{20,}/gu],
  ["apiKey", /\b(?:tvly-|xai-|pplx-|hf_|r8_)[A-Za-z0-9_-]{16,}/gu],
  ["apiKey", /\bBSA[A-Za-z0-9_-]{16,}/gu],
  ["apiKey", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/gu],
  ["apiKey", /\bak_[A-Za-z0-9_-]{16,}/gu],
  ["apiKey", /\bxjllm_[A-Za-z0-9_-]{8,}/gu],
  ["token", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu],
  ["token", /\bkpr1\.[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{20,}/gu],
  ["token", /\bkps1\.[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{20,}/gu],
  ["token", /\bkpp1\.[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{20,}/gu],
];

const normalizedLabel = (label: string) => label.toLowerCase().replace(/[_\s-]/gu, "");
const inRanges = (pos: number, ranges: readonly SecretSpan[]) => ranges.some((r) => pos >= r.start && pos < r.end);
const skipSpaces = (s: string, i: number) => { while (i < s.length && /[\t ]/u.test(s[i]!)) i++; return i; };
const matchSecretLabel = (s: string) => { SECRET_LABEL.lastIndex = 0; const m = SECRET_LABEL.exec(s); SECRET_LABEL.lastIndex = 0; return m; };
const stripBrackets = (s: string) => s.replace(/^\[|\]$/gu, "");
const isCredentialPlaceholder = (value: string) => !value || new RegExp(`^(?:${REDACTION_TAG_SRC}|\\*{3,}|•+|\\.{3,}|…+|<[^>]*(?:hidden|redacted|隐藏)[^>]*>)$`, "iu").test(value.trim());
const cleanFieldLabel = (label: string) => label
  .replace(new RegExp(`^(?:(?:请|帮我|替我|给我)[\\t ]*)?${SAVE_VERB_SOURCE}[\\t ]*`, "iu"), "")
  .replace(/^(?:以下|这个|这组|这份|这些|我的|my\s+|the\s+|this\s+)/iu, "").trim().slice(0, 100);
const safeDecode = (value: string, form = false) => { try { return decodeURIComponent(form ? value.replaceAll("+", " ") : value); } catch { return value; } };
const decodeQuoted = (value: string, quote: string) => {
  if (quote === '"') { try { return JSON.parse(`"${value}"`) as string; } catch { /* shell escapes */ } }
  return value.replace(/\\([\\"'`])/g, "$1");
};
const blockedInspection = (text: string): SensitiveTextInspection => ({ text, secrets: [], saveRequested: false, metadata: {} });

function hasExplicitCredentialSaveRequest(text: string): boolean {
  const clauses = text.split(/[\r\n。！？!?；;]/u);
  const polite = new RegExp(`(?:请|帮我|替我|给我|麻烦你|我希望|希望你|我想|我要|please)[^\\r\\n]{0,60}${SAVE_VERB_SOURCE}`, "iu");
  const intro = new RegExp(`^(?:(?:请|帮我|替我|给我|麻烦你|请帮我)[\\t ]*)?${SAVE_VERB_SOURCE}(?:以下|这些|这组|资料|内容|一下)?[\\t :：]*$`, "iu");
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i]!.trim();
    if (!SAVE_REQUEST.test(clause) || (DECLARATIVE_SAVE.test(clause) && !polite.test(clause))) continue;
    if (!GENERIC_SAVE_COMMAND.test(clause) && !polite.test(clause)) continue;
    if (GENERIC_CREDENTIAL_CONTEXT.test(clause)) return true;
    const next = clause.length < 60 && intro.test(clause) ? clauses[i + 1]?.trim() : undefined;
    if (next && next.length < 160 && GENERIC_CREDENTIAL_CONTEXT.test(next) && !CREDENTIAL_DISCUSSION.test(next)) return true;
  }
  return false;
}

function isKnownCredentialField(label: string): boolean {
  if (PUBLIC_CREDENTIAL_FIELD.test(normalizedLabel(label))) return true;
  const m = matchSecretLabel(label);
  return Boolean(m && m.index + m[0].length === label.length) || /(?:^|[\s_-])(?:key|credential|credentials|access code)$/iu.test(label);
}

function credentialHeader(text: string): Pick<GenericCredentialParse, "name" | "typeLabel"> {
  const heading = (text.split(/[\r\n:：=]/u, 1)[0] ?? "").replace(new RegExp(`[，,][\\t ]*(?:请|帮我|替我|给我|麻烦你|请帮我)?${SAVE_VERB_SOURCE}(?:一下|起来)?[\\t ]*$`, "iu"), "");
  const name = heading.match(/[「『“"]([^」』”"\r\n]{1,100})[」』”"]/u)?.[1]
    ?? cleanFieldLabel(heading).replace(/^(?:这些是|这是|是|这组|这份|这个|这些|一组|我的|the|this)[\t ]*/iu, "").replace(/(?:的)?(?:凭据|凭证|连接信息|连接资料|credentials?)[\t ]*$/iu, "").trim();
  return name && name.length <= 100 && !/^[\s]*[\[{]/u.test(name) && !/[:：=]/u.test(name) ? { name } : {};
}

function genericJsonFields(text: string, start: number): { fields: GenericCredentialField[]; end: number } | undefined {
  let pos = start;
  const fields: GenericCredentialField[] = [];
  const ws = () => { while (pos < text.length && /\s/u.test(text[pos]!)) pos++; };
  const readStr = () => {
    if (text[pos] !== '"') throw 0;
    const tokenStart = pos++, valueStart = pos;
    while (pos < text.length) {
      if (text[pos] === "\\") { pos += 2; continue; }
      if (text[pos] === '"') { const end = pos++; return { value: JSON.parse(text.slice(tokenStart, pos)) as string, start: valueStart, end }; }
      pos++;
    }
    throw 0;
  };
  const readContainer = (closeCh: "}" | "]", path: string[], depth: number) => {
    const tokenStart = pos++;
    ws();
    if (text[pos] === closeCh) { pos++; fields.push({ label: path.join(".") || "凭据内容", value: closeCh === "}" ? "{}" : "[]", start: tokenStart, end: pos }); return; }
    for (let idx = 0; pos < text.length;) {
      ws();
      const seg = closeCh === "}" ? readStr().value : `[${idx++}]`;
      if (closeCh === "}") { ws(); if (text[pos++] !== ":") throw 0; }
      readVal([...path, seg], depth + 1);
      ws();
      const delim = text[pos++];
      if (delim === closeCh) return;
      if (delim !== ",") throw 0;
    }
    throw 0;
  };
  const readVal = (path: string[], depth: number): void => {
    if (depth > 16 || fields.length > MAX_SECRETS_PER_TEXT) throw 0;
    ws();
    const ch = text[pos];
    if (ch === "{" || ch === "[") return readContainer(ch === "{" ? "}" : "]", path, depth);
    if (ch === '"') { fields.push({ ...readStr(), label: path.join(".") }); return; }
    const tokenStart = pos;
    while (pos < text.length && !/[\s,}\]]/u.test(text[pos]!)) pos++;
    if (pos === tokenStart) throw 0;
    const p = JSON.parse(text.slice(tokenStart, pos)) as unknown;
    if (p === null || typeof p === "number" || typeof p === "boolean") fields.push({ start: tokenStart, end: pos, label: path.join("."), value: String(p) });
    else throw 0;
  };
  try { readVal([], 0); return { fields, end: pos }; } catch { return undefined; }
}

function parseGenericCredential(text: string, knownSecrets: readonly string[]): GenericCredentialParse | undefined {
  if (/^\s*[\[{]/u.test(text) || !hasExplicitCredentialSaveRequest(text) || text.startsWith("[凭据已隐藏]")) return undefined;
  const firstHeading = text.split(/[\r\n:：=]/u, 1)[0] ?? "";
  if (CREDENTIAL_DISCUSSION.test(firstHeading) || /^(?:怎么|如何|怎样|讨论|\s*how\b)/iu.test(text.trim())) return undefined;
  const header = credentialHeader(text), fields: GenericCredentialField[] = [];
  let jsonRange: SecretSpan | undefined;
  const jsonStart = text.search(/(?:^|[\r\n:：])[\t ]*\{|(?:save|store|remember|保存|记住|凭据|凭证)[\t ]*\{/iu);
  if (jsonStart >= 0) {
    const objectStart = text.indexOf("{", jsonStart);
    const parsed = genericJsonFields(text, objectStart);
    if (!parsed) return { ...header, fields: [], fallback: true };
    fields.push(...parsed.fields);
    jsonRange = { start: objectStart, end: parsed.end };
  }
  const skipSpans: SecretSpan[] = [
    ...(jsonRange ? [jsonRange] : []),
    ...[...text.matchAll(/\[[0-9a-f:]+\](?::\d{1,5})?/giu)].map((m) => ({ start: m.index, end: m.index + m[0].length })),
    ...[...text.matchAll(/\[(?:连接|信息)已安全保存：[^\[\]\r\n=:：]{1,600}（connection-[a-f0-9-]{36}）(?:，待补全连接信息)?(?:；[^\[\]\r\n=:：]{1,100}（connection-[a-f0-9-]{36}）(?:，待补全连接信息)?)*。(?:凭据已隐藏，)?可(?:通过连接授权工具使用|在连接授权中管理)。\]/giu)]
      .map((m) => ({ start: m.index, end: m.index + m[0].length })),
  ];
  const assignments = [...text.matchAll(GENERIC_FIELD)].filter((m) => {
    if (inRanges(m.index, skipSpans)) return false;
    const from = m.index + m[0].length;
    if (text.startsWith("//", from)) return false;
    const label = m[3]?.trim();
    return !(label && /[:：]/u.test(text[m.index - 1] ?? "") && /^[a-z0-9][a-z0-9.-]*$/iu.test(label) && /^\d{1,5}(?=[\s,，;；、]|$)/u.test(text.slice(from)));
  });
  if (assignments.length > MAX_SECRETS_PER_TEXT) return { ...header, fields: [], fallback: true };
  for (let i = 0; i < assignments.length; i++) {
    const a = assignments[i]!;
    const label = cleanFieldLabel(a[1] ? decodeQuoted(a[1].slice(1, -1), '"') : a[2] ? decodeQuoted(a[2].slice(1, -1), "'") : a[3]!);
    const start = a.index + a[0].length;
    if (!label || text.startsWith("//", start) || text.startsWith(SENSITIVE_TEXT_REDACTION, start)) continue;
    let end = assignments[i + 1]?.index ?? text.length;
    while (end > start && /[\s,，;；、]/u.test(text[end - 1]!)) end--;
    if (end <= start || (jsonRange && start <= jsonRange.start && end >= jsonRange.start)) continue;
    const quoted = readValue(text, start, true);
    if (quoted?.quoted) { fields.push({ label, value: quoted.value, start: quoted.start, end: quoted.end }); continue; }
    if (isKnownCredentialField(label) && !PUBLIC_CREDENTIAL_FIELD.test(normalizedLabel(label))) {
      const known = readSecretValue(text, start, true);
      if (known && known.end <= end) { fields.push({ label, value: known.value, start: known.start, end: known.end }); continue; }
    }
    const raw = text.slice(start, end);
    if (isCredentialPlaceholder(raw.trim())) continue;
    if (/^[\t ]*[\[{]/u.test(raw) && !/^\[[0-9a-f:]+\](?::\d{1,5})?$/iu.test(raw.trim())) return { ...header, fields: [], fallback: true };
    const instruction = raw.search(/[\s,，;；、](?=(?:请|帮我|替我|给我)?(?:记住|保存|存起来)|please\s+(?:save|remember|store))/iu);
    if (instruction >= 0) end = start + instruction;
    fields.push({ label, value: text.slice(start, end).trimEnd(), start, end });
  }
  const actual = fields.filter((f) => !isCredentialPlaceholder(f.value));
  const isPublic = (f: GenericCredentialField) => !f.label.includes(".") && PUBLIC_CREDENTIAL_FIELD.test(normalizedLabel(f.label)) && !/^[a-z][a-z0-9+.-]*:\/\/[^/\s]*:[^/\s]*@|[?&](?:password|api[_-]?key|token|secret)=/iu.test(f.value);
  const knownEcho = (f: GenericCredentialField) => /^(?:again|echo|raw echo|decoded|result|再次|回显|重复|原文)$/iu.test(f.label) && knownSecrets.includes(f.value);
  const unknown = actual.filter((f) => !isPublic(f) && !isKnownCredentialField(f.label) && !knownEcho(f));
  const declaredType = actual.find((f) => /^(?:type|typelabel|credentialtype|凭据类型|凭证类型|授权类型|类型)$/iu.test(normalizedLabel(f.label)));
  const declaredName = actual.find((f) => /^(?:name|title|名称|连接名称|连接名)$/iu.test(normalizedLabel(f.label)));
  const secretFields = actual.filter((f) => !isPublic(f));
  const completeCustom = actual.filter((f) => !/^(?:name|title|名称|连接名称|连接名|type|typelabel|credentialtype|凭据类型|凭证类型|授权类型|类型)$/iu.test(normalizedLabel(f.label)));
  const customTypeHeader = /凭据|凭证|credentials?/iu.test(firstHeading) && header.name && !/^(?:ssh(?:服务器)?|服务器|账号|帐号|账户|帐户|api(?:\s*key)?|key|密码|密钥|连接)$/iu.test(header.name);
  if (unknown.length || (declaredType && secretFields.length) || (customTypeHeader && secretFields.length)) {
    if (completeCustom.length > MAX_CUSTOM_FIELDS) return { ...header, fields: [], fallback: true };
    return { ...header, ...(declaredName ? { name: declaredName.value } : {}), ...(declaredType ? { typeLabel: declaredType.value } : {}), fields: completeCustom };
  }
  if (!secretFields.length && actual.length) return undefined;
  if (secretFields.length) return secretFields.some((f) => !knownSecrets.includes(f.value)) ? { ...header, fields: [], fallback: true } : undefined;
  if (fields.length || /\[(?:已隐藏|凭据已隐藏|REDACTED|HIDDEN)\]|\*{3,}/iu.test(text)) return undefined;
  if (!GENERIC_SAVE_COMMAND.test(text.trim()) && !new RegExp(`(?:请|帮我|替我|给我|我希望|我想|要求你|please)[^\\r\\n]{0,60}${SAVE_VERB_SOURCE}`, "iu").test(text)) return undefined;
  const afterNoun = text.match(/(?:凭据|凭证|cookie|session|ticket|credentials?|连接串|会话票据)[\s:：=，,；;]*(.+)$/isu)?.[1]?.trim();
  if (afterNoun && !/^[。.!！?？\s]+$/u.test(afterNoun) && !ORDINARY_VALUE.test(afterNoun) && !/^(?:刚才|上面|之前|已有|先前|那组|这些|这组|这个|这份|当前|只能|只|仅|都|应|能|可|不|需要|支持|允许|避免)/u.test(afterNoun)) {
    return { ...header, fields: [], fallback: true };
  }
  return undefined;
}

function opaqueCredential(text: string, saveRequested: boolean): SensitiveTextInspection {
  return {
    text: "[凭据已隐藏]", secrets: [{ kind: "apiKey", value: text }], saveRequested, metadata: {},
    ...(saveRequested ? { customCredential: { typeLabel: "自定义凭据", fields: [{ key: "credential", label: "凭据内容", value: text }] } } : {}),
  };
}

function sanitizedCustomCredential(parsed: GenericCredentialParse, knownSecrets: readonly string[]): CustomCredentialInspection {
  const unsafe = (v: string) => knownSecrets.some((s) => s && (s.length < 4 ? v === s : v.includes(s) || (v.length >= 8 && s.includes(v))));
  const title = (v: string | undefined) => v && !unsafe(v) && v.length <= 100 && !/[\r\n\x00-\x1f]/u.test(v) ? v : undefined;
  return {
    ...(title(parsed.name) ? { name: title(parsed.name) } : {}),
    ...(title(parsed.typeLabel) ? { typeLabel: title(parsed.typeLabel) } : {}),
    fields: parsed.fields.map((f, i) => ({ key: `field_${i + 1}`, label: title(f.label) ?? `保密字段 ${i + 1}`, value: f.value })),
  };
}

function secretKind(label: string): SensitiveSecretKind {
  if (/private|私钥/iu.test(label)) return /password|passphrase|密码|口令/iu.test(label) ? "passphrase" : "privateKey";
  if (/passphrase/iu.test(label)) return "passphrase";
  if (/password|passwd|pwd|密码|口令/iu.test(label)) return "password";
  return /token|令牌/iu.test(label) ? "token" : "apiKey";
}

function closingQuotes(text: string): ReadonlySet<number> {
  const ends = new Set<number>();
  let closing: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (closing) {
      if (ch === "\\") i++;
      else if (ch === closing) { ends.add(i); closing = undefined; }
    } else closing = QUOTE_ENDINGS[ch];
  }
  return ends;
}

function readValue(text: string, from: number, allowBare: boolean, quotedEnds?: ReadonlySet<number>): ParsedValue | undefined {
  let pos = skipSpaces(text, from);
  if (quotedEnds?.has(pos) && !/^["']\s*[:=]/u.test(text.slice(pos, pos + 20))) return undefined;
  if ((text[pos] === '"' || text[pos] === "'") && /^['"]\s*[:=]/u.test(text.slice(pos, pos + 20))) pos++;
  pos = skipSpaces(text, pos);
  let explicit = false, assignment = false;
  if (text[pos] === ":" || text[pos] === "：" || text[pos] === "=") {
    explicit = assignment = true; pos++;
    if (text[pos] === ">") pos++;
  } else if (text[pos] === "是" || text[pos] === "为") {
    explicit = true; pos++;
    if (text[pos] === ":" || text[pos] === "：") { assignment = true; pos++; }
  } else if (/^is(?:\s|:)/iu.test(text.slice(pos, pos + 5))) {
    explicit = true; pos += 2;
    if (text[pos] === ":") { assignment = true; pos++; }
  }
  pos = skipSpaces(text, pos);
  if ((!explicit && !allowBare) || pos >= text.length || /[\r\n，,；;。}\]]/u.test(text[pos]!) || text.startsWith(SENSITIVE_TEXT_REDACTION, pos)) return undefined;
  const quote = text[pos]!, closing = QUOTE_ENDINGS[quote];
  if (closing) {
    const start = ++pos;
    while (pos < text.length) {
      if (text[pos] === "\\" && pos + 1 < text.length) { pos += 2; continue; }
      if (text[pos] === closing) {
        const raw = text.slice(start, pos);
        return raw ? { start, end: pos, value: decodeQuoted(raw, quote), explicit, assignment, quoted: true } : undefined;
      }
      pos++;
    }
    const raw = text.slice(start);
    return raw ? { start, end: text.length, value: decodeQuoted(raw, quote), explicit, assignment, quoted: true } : undefined;
  }
  const start = pos;
  while (pos < text.length && !/[\s，,；;。<>"'`]/u.test(text[pos]!)) pos++;
  const rawToken = text.slice(start, pos);
  if (!assignment && BRACKET_TAG_RE.test(rawToken)) return undefined;
  let end = pos;
  while (end > start && /[}\]）]/u.test(text[end - 1]!)) end--;
  const value = text.slice(start, end);
  if (!value || value === SENSITIVE_TEXT_REDACTION || /^\*{3,}$|^•+$|^<[^>]*>$|^[?？。.!！]+$/u.test(value) || (!assignment && (ORDINARY_VALUE.test(value) || NON_SECRET_PROSE_WORD_RE.test(value)))) return undefined;
  return { start, end, value, explicit, assignment };
}

function readSecretValue(text: string, from: number, allowBare: boolean, quotedEnds?: ReadonlySet<number>, json?: JsonTextRanges): ParsedValue | undefined {
  const parsed = readValue(text, from, allowBare, quotedEnds);
  if (!parsed || parsed.quoted) return parsed;
  if (json) {
    const lit = json.literalAt.get(parsed.start);
    if (lit) return lit.kind === "number" ? { ...parsed, end: lit.end, value: text.slice(lit.start, lit.end) } : undefined;
    const str = json.ranges.find((r) => parsed.start >= r.start && parsed.start < r.end);
    if (str) {
      let end = str.end;
      for (let p = parsed.start; p < str.end; p++) {
        if (text[p] === "\\" && p + 1 < str.end) {
          if (text[p + 1] === "n" || text[p + 1] === "r") { end = p; break; }
          p++;
        }
      }
      while (end > parsed.start && /[\t ]/u.test(text[end - 1]!)) end--;
      return end > parsed.start ? { ...parsed, end, value: decodeQuoted(text.slice(parsed.start, end), '"') } : undefined;
    }
  }
  let end = text.length;
  for (let p = parsed.start; p < text.length; p++) {
    if (text[p] === "\r" || text[p] === "\n") { end = p; break; }
    if (!/[\t ,，;；。]/u.test(text[p]!)) continue;
    let next = p + 1;
    while (next < text.length && /[\t ,，;；。]/u.test(text[next]!)) next++;
    const afterNl = text[next] === "\r" || text[next] === "\n";
    const rest = (afterNl ? text.slice(next).replace(/^[\r\n\t ]+/u, "") : text.slice(next)).slice(0, 200);
    if (NEXT_CONNECTION_FIELD.test(rest) || NEXT_CONNECTION_INSTRUCTION.test(rest) || /^(?:```|~~~|\{[\t ]*["']|(?:https?|ssh|sftp):\/\/)/iu.test(rest)) { end = p; break; }
    if (afterNl) { end = next; break; }
    p = next - 1;
  }
  while (end > parsed.start && /[\t \r\n]/u.test(text[end - 1]!)) end--;
  return end > parsed.start ? { ...parsed, end, value: text.slice(parsed.start, end) } : undefined;
}

function encodedVariants(value: string): string[] {
  const variants = new Set<string>([value, JSON.stringify(value).slice(1, -1)]);
  try {
    const encoded = encodeURIComponent(value);
    variants.add(encoded).add(encoded.replace(/%[A-F0-9]{2}/g, (p) => p.toLowerCase())).add(encoded.replaceAll("%20", "+"));
  } catch { /* isolated surrogate */ }
  variants.add(value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"));
  return [...variants].filter(Boolean);
}

function jsonStringBoundaries(text: string): JsonTextRanges | undefined {
  try { JSON.parse(text); } catch { return undefined; }
  const ranges: SecretSpan[] = [], boundaries = new Set<number>(), literals: JsonLiteralSpan[] = [], literalAt = new Map<number, JsonLiteralSpan>();
  for (let p = 0; p < text.length; p++) {
    if (text[p] !== '"') {
      const lit = /[-0-9tfn]/u.test(text[p]!) ? text.slice(p).match(/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u)?.[0] : undefined;
      if (lit) {
        const span: JsonLiteralSpan = { start: p, end: p + lit.length, kind: lit === "null" ? "null" : lit === "true" || lit === "false" ? "boolean" : "number" };
        literals.push(span); literalAt.set(p, span); p = span.end - 1;
      }
      continue;
    }
    const start = ++p;
    boundaries.add(start);
    while (p < text.length && text[p] !== '"') { p += text[p] === "\\" ? (text[p + 1] === "u" ? 6 : 2) : 1; boundaries.add(p); }
    ranges.push({ start, end: p });
  }
  return { ranges, boundaries, literals, literalAt };
}

const shortPunctuation = (s: string) => s.length > 0 && s.length < 4 && /^[^\p{L}\p{N}_]+$/u.test(s);
type VariantMap = Map<string, { bounded: boolean; jsonContentOnly: boolean }>;
const frozenKnownCache = new WeakMap<readonly string[], { hasShortPunctuation: boolean; plainVariants: VariantMap }>();

function buildKnownVariants(secrets: readonly string[], json?: JsonTextRanges): VariantMap {
  const variants: VariantMap = new Map();
  for (const s of secrets) {
    if (!s) continue;
    const jsonContentOnly = Boolean(json && shortPunctuation(s));
    const candidates = encodedVariants(s).map((v) => (jsonContentOnly ? JSON.stringify(v).slice(1, -1) : v));
    if (jsonContentOnly && s.length === 1) {
      const u = s.charCodeAt(0).toString(16).padStart(4, "0");
      candidates.push(`\\u${u}`, `\\u${u.toUpperCase()}`);
      if (s === "/") candidates.push("\\/");
    }
    for (const v of candidates) {
      const prev = variants.get(v);
      variants.set(v, { bounded: (prev?.bounded ?? true) && s.length < 4, jsonContentOnly: (prev?.jsonContentOnly ?? true) && jsonContentOnly });
    }
  }
  return variants;
}

function withKnownSpans(text: string, spans: SecretSpan[], secrets: readonly string[]): boolean {
  if (!secrets.length) return true;
  let json: JsonTextRanges | undefined, variants: VariantMap;
  if (Object.isFrozen(secrets)) {
    let cached = frozenKnownCache.get(secrets);
    if (!cached) frozenKnownCache.set(secrets, (cached = { hasShortPunctuation: secrets.some(shortPunctuation), plainVariants: buildKnownVariants(secrets) }));
    json = cached.hasShortPunctuation ? jsonStringBoundaries(text) : undefined;
    variants = json ? buildKnownVariants(secrets, json) : cached.plainVariants;
  } else {
    json = secrets.some(shortPunctuation) ? jsonStringBoundaries(text) : undefined;
    variants = buildKnownVariants(secrets, json);
  }
  const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
  for (const [variant, { bounded, jsonContentOnly }] of variants) {
    for (let from = 0, ri = 0; from < text.length;) {
      const found = text.indexOf(variant, from);
      if (found < 0) break;
      from = found + variant.length;
      if (jsonContentOnly && json) {
        while (json.ranges[ri] && json.ranges[ri]!.end < found) ri++;
        const r = json.ranges[ri];
        if (!r || found < r.start || from > r.end || !json.boundaries.has(found) || !json.boundaries.has(from)) continue;
        const nearStart = Math.max(r.start, found - 40);
        const nearby = text.slice(nearStart, Math.min(r.end, from + 40));
        if ([...nearby.matchAll(REDACTION_TAG_G_RE)].some((m) => nearStart + m.index <= found && nearStart + m.index + m[0].length >= from)) continue;
      }
      if (bounded && !jsonContentOnly && (isWord(text[found - 1]) || isWord(text[from]))) continue;
      spans.push({ start: found, end: from });
      if (spans.length > MAX_REPLACEMENTS) return false;
    }
  }
  return true;
}

function replaceSpans(text: string, spans: SecretSpan[], preserveOffsets = false): string {
  if (!spans.length) return text;
  const sorted = spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const json = /^\s*(?:\{|\[)/u.test(text) ? jsonStringBoundaries(text) : undefined;
  const merged: SecretSpan[] = [];
  for (let li = 0, i = 0; i < sorted.length; i++) {
    let span = sorted[i]!;
    while (json?.literals[li] && json.literals[li]!.end <= span.start) li++;
    const lit = json?.literals[li];
    if (lit && span.start >= lit.start && span.end <= lit.end) {
      if (lit.kind !== "number") continue;
      span = { start: lit.start, end: lit.end, quotedRedaction: true };
    }
    const prev = merged.at(-1);
    if (prev && span.start <= prev.end) {
      if (prev.start !== span.start || prev.end !== span.end) delete prev.quotedRedaction;
      prev.end = Math.max(prev.end, span.end);
    } else merged.push({ ...span });
  }
  let safe = "", from = 0;
  for (const s of merged) {
    const mask = preserveOffsets ? "•".repeat(s.end - s.start)
      : s.quotedRedaction ? JSON.stringify(SENSITIVE_TEXT_REDACTION) : SENSITIVE_TEXT_REDACTION;
    safe += text.slice(from, s.start) + mask;
    from = s.end;
  }
  return safe + text.slice(from);
}

function urlMetadataAndSecrets(
  text: string,
  add: (kind: SensitiveSecretKind, value: string, start: number, end: number) => void,
  metadata?: SensitiveTextInspection["metadata"],
): SecretSpan[] {
  const urls: SecretSpan[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0].replace(/[)\]}]+$/u, ""), start = match.index;
    let url: URL;
    try { url = new URL(raw); } catch { continue; }
    urls.push({ start, end: start + raw.length });
    const authStart = raw.indexOf("://") + 3, authEnd = raw.slice(authStart).search(/[/?#]/u);
    const authority = raw.slice(authStart, authEnd < 0 ? undefined : authStart + authEnd);
    const at = authority.lastIndexOf("@");
    if (at >= 0) {
      const colon = authority.slice(0, at).indexOf(":");
      const pw = colon >= 0 ? authority.slice(colon + 1, at) : "";
      if (pw) add("password", safeDecode(pw), start + authStart + colon + 1, start + authStart + at);
      if (metadata && url.username && !metadata.username) metadata.username = safeDecode(url.username);
    }
    const query = raw.indexOf("?");
    if (query >= 0) {
      const qEnd = raw.indexOf("#", query);
      let offset = query + 1;
      for (const param of raw.slice(query + 1, qEnd < 0 ? undefined : qEnd).split("&")) {
        const eq = param.indexOf("=");
        if (eq >= 0) {
          const label = safeDecode(param.slice(0, eq), true), rawVal = param.slice(eq + 1);
          if (rawVal && /^(?:key|apikey|accesskey|accesskeysecret|accesstoken|refreshtoken|authtoken|auth|authorization|secretkey|clientsecret|password|passwd|pwd|passphrase|token|secret|signature|sig|密码|密钥|秘钥|令牌)$/u.test(normalizedLabel(label))) {
            add(secretKind(label), safeDecode(rawVal, true), start + offset + eq + 1, start + offset + param.length);
          }
        }
        offset += param.length + 1;
      }
    }
    if (metadata) {
      if (url.protocol === "ssh:" || url.protocol === "sftp:") {
        metadata.kind = "ssh"; metadata.host ??= stripBrackets(url.hostname);
        if (url.port) metadata.port ??= Number(url.port);
      } else if ((url.protocol === "http:" || url.protocol === "https:") && !metadata.url) metadata.url = `${url.origin}${url.pathname}`;
    }
  }
  return urls;
}

function firstField(text: string, pattern: RegExp, allowBare: boolean, quotedEnds?: ReadonlySet<number>): string | undefined {
  for (const m of text.matchAll(pattern)) {
    const parsed = readValue(text, m.index + m[0].length, allowBare, quotedEnds);
    if (parsed && !matchSecretLabel(parsed.value)) return parsed.value;
  }
  return undefined;
}

/** Detects supported credential formats before a message is persisted or sent to a model. */
export function inspectSensitiveText(text: string, options: SensitiveTextOptions = {}): SensitiveTextInspection {
  if (text.length > (options.toolArchive ? 8 * MAX_TEXT_LENGTH : MAX_TEXT_LENGTH)) return blockedInspection("[消息过长，敏感内容已隐藏]");
  const definiteOnly = Boolean(options.definiteOnly);
  const spans: SecretSpan[] = [], secrets: SensitiveTextInspection["secrets"] = [], metadata: SensitiveTextInspection["metadata"] = {}, seen = new Set<string>();
  let quotedEndsCache: ReadonlySet<number> | undefined, overloaded = false;
  const getQuotedEnds = () => (quotedEndsCache ??= closingQuotes(text));
  const json = !definiteOnly && /^\s*(?:\{|\[)/u.test(text) ? jsonStringBoundaries(text) : undefined;
  const add = (kind: SensitiveSecretKind, value: string, start: number, end: number) => {
    if (!value || value === SENSITIVE_TEXT_REDACTION || /^\*{3,}$|^•+$/u.test(value)) return;
    spans.push({ start, end });
    if (!seen.has(value)) { seen.add(value); secrets.push({ kind, value }); }
    if (secrets.length > MAX_SECRETS_PER_TEXT || spans.length > MAX_REPLACEMENTS) overloaded = true;
  };
  const scanLabeled = (pattern: RegExp, initialProtected: SecretSpan[], onMatch: (m: RegExpExecArray) => number | undefined): boolean => {
    const prot = [...initialProtected].sort((a, b) => a.start - b.start);
    let idx = 0, handledUntil = -1;
    for (const m of text.matchAll(pattern)) {
      if (overloaded) return false;
      if (m.index < handledUntil) continue;
      while (prot[idx] && prot[idx]!.end <= m.index) idx++;
      if (prot[idx] && m.index >= prot[idx]!.start && m.index < prot[idx]!.end) continue;
      const nextEnd = onMatch(m);
      if (nextEnd !== undefined) handledUntil = nextEnd;
    }
    return true;
  };

  if (text.includes("PRIVATE KEY")) {
    for (const m of text.matchAll(/-----BEGIN ((?:[A-Z0-9]+ )?PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gu)) add("privateKey", m[0], m.index, m.index + m[0].length);
  }
  const urls = text.includes("://") ? urlMetadataAndSecrets(text, add, definiteOnly ? undefined : metadata) : [];
  const explicitSave = !definiteOnly && !/^\s*[\[{]/u.test(text) && SAVE_REQUEST.test(text) && !SAVE_NEGATION.test(text) && !/^(?:怎么|如何|怎样|讨论|\s*how\b)/iu.test(text.trim());
  const requestedCredentialContext = explicitSave && !DECLARATIVE_SAVE.test(text.trim()) && GENERIC_SAVE_COMMAND.test(text.trim()) && (STRONG_CREDENTIAL_CONTEXT.test(text) || !CODE_KEY_CONTEXT.test(text));
  if (!definiteOnly) {
    const qEnds = getQuotedEnds();
    const okPrimary = scanLabeled(SECRET_LABEL, [...spans, ...urls], (m) => {
      let valueFrom = m.index + m[0].length;
      if (m.index >= 2 && text.slice(m.index - 2, m.index) === "**" && text.startsWith("**", valueFrom)) valueFrom += 2;
      const kind = secretKind(m[0]);
      const parsed = readSecretValue(text, valueFrom, /[\u3400-\u9fff]/u.test(m[0]) || explicitSave || /--$/u.test(text.slice(Math.max(0, m.index - 2), m.index)), qEnds, json);
      if (!parsed) return undefined;
      if (!json && BRACKET_TAG_RE.test(parsed.value.trim())) return undefined;
      if (!parsed.quoted && !parsed.assignment && !json && BRACKET_TAG_RE.test(parsed.value.trim().split(/\s+/u)[0] ?? "")) return undefined;
      if (!parsed.assignment && !json && NON_SECRET_PROSE_WORD_RE.test(parsed.value.trim())) return undefined;
      if (kind === "privateKey" && !parsed.quoted && !json && (/\s/u.test(parsed.value) || ORDINARY_VALUE.test(parsed.value) || /^(?:\/|~\/|\.\.?\/)[\w./-]+$/u.test(parsed.value))) return undefined;
      const authPrefix = parsed.value.match(/^(?:Bearer|Basic)\s+/iu)?.[0] ?? "";
      add(kind, parsed.value.slice(authPrefix.length), parsed.start + authPrefix.length, parsed.end);
      return parsed.end;
    });
    if (!okPrimary) return blockedInspection("[敏感内容过多，请通过连接授权分别填写]");
    if (requestedCredentialContext && !scanLabeled(REQUESTED_CREDENTIAL_ALIAS, spans, (m) => {
      const parsed = readSecretValue(text, m.index + m[0].length, true, qEnds, json);
      if (!parsed) return undefined;
      add("apiKey", parsed.value, parsed.start, parsed.end);
      return parsed.end;
    })) return blockedInspection("[敏感内容过多，请通过连接授权分别填写]");
  }
  if (/authorization/iu.test(text)) {
    for (const m of text.matchAll(/\b(?:Authorization|Proxy-Authorization)["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+([A-Za-z0-9._~+/%=-]{4,})/giu)) {
      add("token", m[1]!, m.index + m[0].lastIndexOf(m[1]!), m.index + m[0].length);
    }
  }
  if (text.includes("Bearer")) {
    for (const m of text.matchAll(/\bBearer\s+([A-Za-z0-9._~+/%=-]{8,})/gu)) {
      if (!/^[A-Za-z]{1,19}$/u.test(m[1]!)) add("token", m[1]!, m.index + m[0].lastIndexOf(m[1]!), m.index + m[0].length);
    }
  }
  for (const [kind, pattern] of DEFINITE_TOKEN_PATTERNS) for (const m of text.matchAll(pattern)) add(kind, m[0], m.index, m.index + m[0].length);
  if (text.includes("sshpass")) {
    for (const m of text.matchAll(/\bsshpass\s+-p\s+/gu)) {
      const parsed = readValue(text, m.index + m[0].length, true, getQuotedEnds());
      if (parsed) add("password", parsed.value, parsed.start, parsed.end);
    }
  }
  if (overloaded) return blockedInspection("[敏感内容过多，请通过连接授权分别填写]");
  if (definiteOnly) {
    if (!spans.length) return { text, secrets, saveRequested: false, metadata };
    if (!withKnownSpans(text, spans, [...secrets.map((s) => s.value), ...spans.map((s) => text.slice(s.start, s.end))])) return { text: "[敏感内容已隐藏]", secrets, saveRequested: false, metadata: {} };
    return { text: replaceSpans(text, spans, options.preserveOffsets), secrets, saveRequested: false, metadata };
  }

  const quotedEnds = getQuotedEnds();
  const genericCredential = parseGenericCredential(text, secrets.map((s) => s.value));
  if (genericCredential?.fallback) return opaqueCredential(text, !SAVE_NEGATION.test(text));
  if (genericCredential) for (const f of genericCredential.fields) add("apiKey", f.value, f.start, f.end);
  if (requestedCredentialContext && !genericCredential) {
    const knownRanges = [...spans];
    withKnownSpans(text, knownRanges, [...secrets.map((s) => s.value), ...spans.map((s) => text.slice(s.start, s.end))]);
    const unparsed = [...text.matchAll(SECRET_LABEL), ...text.matchAll(REQUESTED_CREDENTIAL_ALIAS)].some((m) => {
      if (inRanges(m.index, knownRanges) || readSecretValue(text, m.index + m[0].length, true, quotedEnds, json)) return false;
      const rawTail = text.slice(m.index + m[0].length), leading = rawTail.match(/^["'\s:：=，,；;]+/u)?.[0].length ?? 0;
      if (inRanges(m.index + m[0].length + leading, knownRanges)) return false;
      const tail = rawTail.slice(leading).trim().replace(/^(?:是|为|is\b)[\t ]*[:：]?[\t ]*/iu, "");
      if (!tail || /^[。.!！?？\s]+$/u.test(tail) || tail.startsWith(SENSITIVE_TEXT_REDACTION) || ORDINARY_VALUE.test(tail)) return false;
      const alreadyRedacted = REDACTION_TAG_RE.test(tail) && tail.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean).every((line) => {
        if (/^\[(?:连接|信息)已安全保存：[^\[\]\r\n=:：]{1,600}（connection-[a-f0-9-]{36}）[^\[\]\r\n]*\]$/iu.test(line)) return true;
        const sep = line.search(/[:：=]/u);
        return sep > 0 && (isCredentialPlaceholder(line.slice(sep + 1).trim()) || PUBLIC_CREDENTIAL_FIELD.test(normalizedLabel(cleanFieldLabel(line.slice(0, sep)))));
      });
      return !alreadyRedacted;
    });
    if (unparsed) return opaqueCredential(text, true);
  }

  const ssh = text.match(/\bssh\s+(?:-[A-Za-z]\s+[^\s]+\s+)*(?:([A-Za-z0-9_.@\\-]+)@)?(\[[0-9a-f:]+\]|[A-Za-z0-9][A-Za-z0-9_.-]*)/iu);
  if (ssh) {
    metadata.kind = "ssh"; metadata.host ??= stripBrackets(ssh[2]!);
    if (ssh[1]) metadata.username ??= ssh[1];
    const p = text.match(/(?:^|\s)-p\s+(\d{1,5})(?=[^\d]|$)/u);
    if (p) metadata.port ??= Number(p[1]);
  }
  metadata.username ??= firstField(text, ACCOUNT_LABEL, explicitSave || secrets.length > 0, quotedEnds);
  const host = firstField(text, HOST_LABEL, explicitSave || secrets.length > 0, quotedEnds);
  if (host && /^(?:\[[0-9a-f:]+\](?::\d+)?|[A-Za-z0-9][A-Za-z0-9_.:-]*)$/iu.test(host)) {
    const hp = host.match(/^(\[[0-9a-f:]+\]|[^:]+):(\d{1,5})$/iu);
    metadata.host ??= stripBrackets(hp?.[1] ?? host);
    if (hp) metadata.port ??= Number(hp[2]);
  }
  const port = text.match(/(?:\bport\b|端口)[\t ]*(?:[:：=]|是|为)?[\t ]*(\d{1,5})(?=[^\d]|$)/iu);
  if (port) metadata.port ??= Number(port[1]);
  if (metadata.port !== undefined && (metadata.port < 1 || metadata.port > 65_535)) delete metadata.port;
  const name = firstField(text, /\bname\b|连接名称|连接名|名称/giu, false, quotedEnds);
  if (name) metadata.name = name.slice(0, 100);
  if (!metadata.kind && secrets.length) {
    metadata.kind = metadata.host || secrets.some((s) => s.kind === "privateKey") || /\bssh\b/iu.test(text)
      ? "ssh" : secrets.some((s) => s.kind === "apiKey" || s.kind === "token") ? "api-key" : "account";
  }
  const fieldsContext = !options.definiteOnly && !/^\s*[\[{]/u.test(text) && secrets.length > 0 && Boolean(metadata.username || metadata.host) && /[:：=]|账号|帐号|用户名/iu.test(text);
  const saveRequested = !options.definiteOnly && !SAVE_NEGATION.test(text) && (explicitSave || fieldsContext);
  const values = secrets.map((s) => s.value);
  if (!withKnownSpans(text, spans, [...values, ...spans.map((s) => text.slice(s.start, s.end))])) return { text: "[敏感内容已隐藏]", secrets, saveRequested, metadata: {} };
  for (const key of ["name", "host", "username", "url"] as const) {
    const value = metadata[key];
    if (!value) continue;
    const metaSpans: SecretSpan[] = [];
    withKnownSpans(value, metaSpans, values.filter((s) => s.length >= 4 || value === s));
    if (metaSpans.length) delete metadata[key];
  }
  const customCredential = genericCredential ? sanitizedCustomCredential(genericCredential, values) : undefined;
  const safeText = customCredential && !options.preserveOffsets
    ? `[凭据已隐藏]\n${customCredential.fields.map((f) => `${f.label}：${SENSITIVE_TEXT_REDACTION}`).join("\n")}`
    : replaceSpans(text, spans, options.preserveOffsets);
  return { text: safeText, secrets, saveRequested, metadata, ...(saveRequested && customCredential ? { customCredential } : {}) };
}

/** Also hides previously stored secrets echoed without a recognizable credential label. */
export function redactSensitiveText(text: string, knownSecrets: readonly string[] = [], options?: SensitiveTextOptions): string {
  const inspected = inspectSensitiveText(text, options);
  if (!knownSecrets.length || (inspected.text !== text && inspected.text.startsWith("[消息过长"))) return inspected.text;
  const spans: SecretSpan[] = [];
  return withKnownSpans(inspected.text, spans, knownSecrets) ? replaceSpans(inspected.text, spans, options?.preserveOffsets) : "[敏感内容已隐藏]";
}
