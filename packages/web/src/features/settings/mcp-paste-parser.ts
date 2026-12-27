import { isBlockedMcpEnvKey, isValidMcpEnvKey } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

export interface ParsedMcpEnvField { key: string; value: string; placeholderDetected?: boolean }
export interface ParsedMcpServer {
  name: string; mcpTransport: "http" | "stdio";
  url?: string; mcpAuthMode?: "oauth" | "bearer" | "header" | "none";
  headerName?: string; apiKey?: string; apiKeyPlaceholder?: boolean;
  mcpCommand?: string; mcpArgs?: string[]; mcpCwd?: string;
  envFields?: ParsedMcpEnvField[]; warnings: string[];
}
export type ParseMcpPasteResult = { ok: true; servers: ParsedMcpServer[] } | { ok: false; error: string };
type SingleResult = { ok: true; server: ParsedMcpServer } | { ok: false; error: string };

const toSet = (s: string) => new Set(s.split(" "));
const BLOCKED = toSet("sh bash zsh fish dash ksh csh tcsh cmd cmd.exe powershell powershell.exe pwsh curl wget eval exec osascript wscript cscript");
const DIRECT = toSet("npx uvx pnpx bunx pnpm yarn node deno bun python python3 uv docker podman");
const DOCKER_BOOL = toSet("-i -t -it -ti -d --rm --init --interactive --tty --detach --read-only --privileged --pull --sig-proxy");
const DOCKER_VAL = toSet("-p --publish -v --volume -w --workdir -u --user --name --network --net --platform --entrypoint --mount --add-host --env-file --label -l --memory -m --cpus");
const URL_SKIP = toSet("www mcp api app remote com io ai dev org net co sh to tech");
const PLACEHOLDERS = [
  /^\$\{?(?:env:|input:)?[A-Za-z_][A-Za-z0-9_.:-]*\}?$/, /^<[^>\s]{1,64}>$/, /^\[[^\]\s]{1,64}\]$/,
  /^(?:your[_-]|replace[_-]|insert[_-]|paste[_-]|enter[_-]|todo|changeme|example[_-]|dummy[_-]|test[_-]?token|xxx+|\*{3,}|\.{3,})/i,
  /^(?:sk|pk|ak|ghp|xox[baprs])[-_](?:your|xxx+|\.{3,}|placeholder)/i, /\$\{(?:env:|input:)?[A-Za-z_][A-Za-z0-9_.:-]*\}/,
];

const fail = (zh: string, en: string) => ({ ok: false as const, error: t(zh, en) });
const wrap = (r: SingleResult): ParseMcpPasteResult => r.ok ? { ok: true, servers: [r.server] } : r;
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isPlaceholder = (v: string) => Boolean(v.trim()) && PLACEHOLDERS.some((re) => re.test(v.trim()));
const cmdBase = (cmd: string) => cmd.split(/[\\/]/).pop()?.toLowerCase() ?? cmd.toLowerCase();
const isAbs = (cmd: string) => cmd.startsWith("/") || /^[A-Za-z]:\\/.test(cmd);
const bareHost = (h: string) => h.trim().toLowerCase().replace(/^\[(.+)\]$/, "$1").replace(/\.+$/, "");

export const isLoopbackHostname = (host: string): boolean => {
  const b = bareHost(host);
  return Boolean(b && (b === "localhost" || b.endsWith(".localhost") || b === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(b)));
};

function isNonPublicHost(host: string): boolean {
  const b = bareHost(host);
  if (!b || isLoopbackHostname(b) || /\.(?:local|internal|lan)$/.test(b) || !b.includes(".")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(b);
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])];
    return x === 0 || x === 10 || x === 127 || x >= 224 || (x === 169 && y === 254)
      || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127);
  }
  if (!b.includes(":")) return false;
  const first = parseInt(b.split(":")[0] || "0", 16);
  return b === "::" || (!Number.isNaN(first) && ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80));
}

function titleCase(raw: string): string {
  const cleaned = raw.replace(/^@[^/]+\//, "").replace(/^(?:mcp|server|modelcontextprotocol)[-_./]*/i, "")
    .replace(/[-_./]*(?:mcp|server)$/i, "").replace(/[^A-Za-z0-9\u4e00-\u9fff]+/g, " ").trim();
  return cleaned ? cleaned.split(/\s+/).slice(0, 4).map((w) => (/^[a-z]/.test(w) ? w[0]!.toUpperCase() + w.slice(1) : w)).join(" ").slice(0, 120) : "MCP";
}

function deriveCmdName(cmd: string, args: readonly string[]): string {
  const base = cmdBase(cmd);
  if (base === "docker" || base === "podman") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if ((i === 0 && a === "run") || DOCKER_BOOL.has(a)) continue;
      if (a === "-e" || a === "--env" || DOCKER_VAL.has(a)) { i++; continue; }
      if (!a.startsWith("-")) return titleCase(a.split(":")[0]!.split("/").pop() ?? a);
    }
  }
  return titleCase(args.find((a) => !["dlx", "run", "-y", "--yes"].includes(a) && !a.startsWith("-")) ?? base);
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inStr) {
      out += ch;
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") { inStr = true; out += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < raw.length && /\s/.test(raw[j]!)) j++;
      if (raw[j] === "}" || raw[j] === "]") continue;
    }
    out += ch;
  }
  const s = out.trim(), cand = s.startsWith("{") ? s : /^"[^"]+"\s*:\s*\{[\s\S]*\}$/.test(s) ? `{${s}}` : null;
  if (!cand) return null;
  try { const parsed: unknown = JSON.parse(cand); return isRec(parsed) ? parsed : null; } catch { return null; }
}

function tokenize(raw: string): { ok: true; tokens: string[] } | { ok: false; error: string } {
  const s = raw.replace(/[\u201C\u201D]/g, "\"").replace(/[\u2018\u2019]/g, "'")
    .replace(/(^|[\s])[\u2014\u2013]([a-zA-Z])/g, "$1--$2").replace(/^\s*[$>]\s+/, "").replace(/(?:\\|\^|`)\r?\n\s*/g, " ").trim();
  const tokens: string[] = [];
  let cur = "", has = false, q: "'" | "\"" | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!, next = s[i + 1];
    if (q === "'") { if (ch === "'") q = null; else cur += ch; continue; }
    if (q === "\"") {
      if (ch === "\\" && next && "\"\\$`".includes(next)) { cur += next; i++; continue; }
      if (ch === "`" || (ch === "$" && next === "(")) return fail("不支持命令替换。", "Shell substitution not allowed.");
      if (ch === "\"") q = null; else cur += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") { q = ch; has = true; continue; }
    if (ch === "\\" && next !== undefined) { cur += next; has = true; i++; continue; }
    if ("|;&`><".includes(ch) || (ch === "$" && next === "(")) return fail("不支持管道或重定向。", "Shell pipes/redirects not allowed.");
    if (/\s/.test(ch)) { if (has) { tokens.push(cur); cur = ""; has = false; } continue; }
    cur += ch; has = true;
  }
  if (q) return fail("引号未闭合。", "Unclosed quote.");
  if (has) tokens.push(cur);
  return { ok: true, tokens };
}

function parseHeaders(headers: Record<string, string>, warnings: string[]) {
  const entries = Object.entries(headers).filter(([k]) => k.trim());
  if (!entries.length) return { mcpAuthMode: "oauth" as const };
  const [rawKey, rawVal] = entries.find(([k]) => k.toLowerCase() === "authorization") ?? entries[0]!;
  if (entries.length > 1) warnings.push(t(`已提取请求头「${rawKey}」。`, `Imported header "${rawKey}".`));
  const val = rawVal.trim(), isBearer = rawKey.toLowerCase() === "authorization" && /^bearer\s+/i.test(val);
  const secret = isBearer ? val.replace(/^bearer\s+/i, "").trim() : val, miss = !secret || isPlaceholder(secret);
  if (miss) warnings.push(isBearer ? t("请填入真实 Token。", "Enter real token.") : t(`请填入「${rawKey}」值。`, `Enter "${rawKey}" value.`));
  return {
    mcpAuthMode: (isBearer ? "bearer" : "header") as "bearer" | "header",
    ...(isBearer ? {} : { headerName: rawKey.trim() }), apiKey: miss ? "" : secret, ...(miss ? { apiKeyPlaceholder: true } : {}),
  };
}

function normalizeEnv(rawEnv: ReadonlyArray<[string, string | null]>, warnings: string[]): ParsedMcpEnvField[] {
  const seen = new Set<string>(), fields: ParsedMcpEnvField[] = [];
  for (const [rawKey, rawVal] of rawEnv) {
    const key = rawKey.trim();
    if (!key || seen.has(key)) continue;
    if (isBlockedMcpEnvKey(key)) { warnings.push(t(`跳过受保护变量「${key}」。`, `Skipped protected "${key}".`)); continue; }
    if (!isValidMcpEnvKey(key)) { warnings.push(t(`跳过无效变量「${key}」。`, `Skipped invalid "${key}".`)); continue; }
    seen.add(key);
    const miss = !rawVal || isPlaceholder(rawVal);
    if (miss) warnings.push(t(`请填写「${key}」。`, `Enter "${key}".`));
    fields.push(miss ? { key, value: "", placeholderDetected: true } : { key, value: rawVal });
  }
  return fields;
}

function rewriteDocker(cmd: string, args: readonly string[], env: Array<[string, string | null]>, warnings: string[]): string[] {
  const base = cmdBase(cmd);
  if ((base !== "docker" && base !== "podman") || args[0] !== "run") return [...args];
  const out = ["run"];
  let inImage = false;
  const pushEnv = (spec: string) => {
    const eq = spec.indexOf("="), key = (eq > 0 ? spec.slice(0, eq) : spec).trim();
    if (isValidMcpEnvKey(key)) { out.push("-e", key); env.push([key, eq > 0 ? spec.slice(eq + 1) : null]); }
    else warnings.push(t(`忽略变量「${key}」。`, `Ignored "${key}".`));
  };
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (inImage || DOCKER_BOOL.has(a)) { out.push(a); continue; }
    if ((a === "-e" || a === "--env") && args[i + 1] !== undefined) { pushEnv(args[++i]!); continue; }
    if (a.startsWith("--env=") || a.startsWith("-e=")) { pushEnv(a.slice(a.indexOf("=") + 1)); continue; }
    if (DOCKER_VAL.has(a)) { out.push(a); if (i + 1 < args.length) out.push(args[++i]!); continue; }
    if (!a.startsWith("-")) inImage = true;
    out.push(a);
  }
  return out;
}

function buildStdio(name: string, cmd: string, args: readonly string[], rawEnv: ReadonlyArray<[string, string | null]>, cwd: string | undefined, localHost: boolean): SingleResult {
  if (!localHost) return fail("本机 MCP 仅可在主脑配置。", "Local MCP requires local host.");
  const trimmed = cmd.trim();
  if (!trimmed) return fail("缺少启动命令。", "Missing command.");
  if (/^(?:\.\.?|~)\//.test(trimmed) || trimmed.includes("..")) return fail("不能使用相对路径。", "Relative paths not allowed.");
  if (/^[A-Za-z]:\\/.test(trimmed) && typeof navigator !== "undefined" && !/win/i.test(navigator.platform ?? "")) return fail("Windows 路径无效。", "Use a valid path for this OS.");
  if (BLOCKED.has(cmdBase(trimmed))) return fail("不支持 Shell 或下载命令。", "Shell/downloader commands blocked.");
  if (!isAbs(trimmed) && !/^[A-Za-z0-9._-]+$/.test(trimmed)) return fail("命令含非法字符。", "Invalid command characters.");
  const warnings: string[] = [], env: Array<[string, string | null]> = [...rawEnv];
  const safeArgs = rewriteDocker(trimmed, args, env, warnings);
  if (safeArgs.length > 64) return fail("参数超过 64 项。", "Max 64 arguments.");
  return {
    ok: true,
    server: {
      name: name.trim().slice(0, 120) || deriveCmdName(trimmed, safeArgs), mcpTransport: "stdio", mcpCommand: trimmed, mcpArgs: safeArgs,
      ...(cwd ? { mcpCwd: cwd.trim() } : {}), envFields: normalizeEnv(env, warnings), warnings,
    },
  };
}

function buildHttp(name: string, rawUrl: string, headers: Record<string, string>, sse: boolean, localHost: boolean): SingleResult {
  const u = URL.parse(rawUrl.trim());
  if (!u) return fail("无效的 MCP 地址。", "Invalid MCP URL.");
  if (u.username || u.password || u.search || u.hash) return fail("地址不能含凭证或参数。", "URL cannot include credentials or queries.");
  if (u.protocol === "http:" ? !isLoopbackHostname(u.hostname) : u.protocol !== "https:") return fail("远程 MCP 须使用 HTTPS。", "Remote MCP must use HTTPS.");
  if (!localHost && isNonPublicHost(u.hostname)) return fail("内网 MCP 仅可在主脑配置。", "Private MCP requires local host.");
  const warnings = sse ? [t("已按 Streamable HTTP 导入。", "Imported as Streamable HTTP.")] : [];
  const parts = u.hostname.split(".").filter(Boolean);
  const derived = titleCase(parts.find((p) => !URL_SKIP.has(p.toLowerCase())) ?? parts[0] ?? "MCP");
  return { ok: true, server: { name: name.trim().slice(0, 120) || derived, mcpTransport: "http", url: u.href, ...parseHeaders(headers, warnings), warnings } };
}

function parseJsonEntry(name: string, spec: Record<string, unknown>, localHost: boolean): SingleResult {
  const rawUrl = [spec.url, spec.serverUrl, spec.httpUrl].find((v): v is string => typeof v === "string");
  if (rawUrl) {
    const headers = isRec(spec.headers) ? Object.fromEntries(Object.entries(spec.headers).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
    return buildHttp(name, rawUrl, headers, spec.type === "sse" || spec.transport === "sse", localHost);
  }
  if (typeof spec.command === "string") {
    const args = Array.isArray(spec.args) ? spec.args.filter((v): v is string => typeof v === "string") : [];
    const env: Array<[string, string | null]> = isRec(spec.env) ? Object.entries(spec.env).map(([k, v]) => [k, typeof v === "string" ? v : v === null ? null : String(v)]) : [];
    return buildStdio(name, spec.command, args, env, typeof spec.cwd === "string" ? spec.cwd : undefined, localHost);
  }
  return fail("缺少 url 或 command。", "Missing url or command.");
}

function parseJsonConfig(obj: Record<string, unknown>, localHost: boolean): ParseMcpPasteResult {
  const nested = (isRec(obj.mcpServers) ? obj.mcpServers : null) ?? (isRec(obj.servers) ? obj.servers : null) ?? (isRec(obj.mcp) && isRec(obj.mcp.servers) ? obj.mcp.servers : null);
  const isEntry = (v: Record<string, unknown>) => typeof v.url === "string" || typeof v.serverUrl === "string" || typeof v.httpUrl === "string" || typeof v.command === "string";
  const entries = nested ? Object.entries(nested).filter(([, v]) => isRec(v))
    : isEntry(obj) ? [[typeof obj.name === "string" ? obj.name : "", obj] as [string, unknown]]
      : Object.entries(obj).filter(([, v]) => isRec(v) && isEntry(v));
  if (!entries.length) return fail("未识别到 MCP 配置。", "No MCP entries found.");
  const servers: ParsedMcpServer[] = [];
  let firstErr: string | null = null;
  for (const [name, spec] of entries) {
    if (!isRec(spec)) continue;
    const res = parseJsonEntry(name, spec, localHost);
    if (res.ok) servers.push(res.server); else if (!firstErr) firstErr = res.error;
  }
  return servers.length ? { ok: true, servers } : { ok: false, error: firstErr ?? t("解析失败。", "Failed to parse JSON.") };
}

function parseClaudeAdd(tokens: readonly string[], localHost: boolean): ParseMcpPasteResult {
  const sub = tokens[2];
  if (sub === "add-json") {
    const pos: string[] = [];
    for (let i = 3; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "-s" || tok === "--scope") i++; else if (!tok.startsWith("--scope=")) pos.push(tok);
    }
    const obj = pos[1] ? tryParseJson(pos[1]) : null;
    if (pos.length < 2 || !obj) return fail("add-json 参数或 JSON 无效。", "Invalid add-json args or JSON.");
    return wrap(parseJsonEntry(pos[0]!, obj, localHost));
  }
  if (sub !== "add") return fail("仅支持 claude mcp add / add-json。", "Only claude mcp add / add-json supported.");
  let transport: string | undefined, rawTail = false;
  const headers: Record<string, string> = {}, env: Array<[string, string | null]> = [], pos: string[] = [];
  const readFlag = (i: number, s: string, l: string): [string | undefined, number] => {
    const tok = tokens[i]!;
    if (tok === s || tok === l) return [tokens[i + 1] ?? "", i + 1];
    return tok.startsWith(`${l}=`) ? [tok.slice(l.length + 1), i] : [undefined, i];
  };
  for (let i = 3; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (rawTail) { pos.push(tok); continue; }
    if (tok === "--") { rawTail = true; continue; }
    let v: string | undefined;
    if (([v, i] = readFlag(i, "-t", "--transport")), v !== undefined) { transport = v.toLowerCase(); continue; }
    if (([v, i] = readFlag(i, "-s", "--scope")), v !== undefined) continue;
    if (([v, i] = readFlag(i, "-H", "--header")), v !== undefined) { const c = v.indexOf(":"); if (c > 0) headers[v.slice(0, c).trim()] = v.slice(c + 1).trim(); continue; }
    if (([v, i] = readFlag(i, "-e", "--env")), v !== undefined) { const eq = v.indexOf("="); if (eq > 0) env.push([v.slice(0, eq), v.slice(eq + 1)]); else if (v) env.push([v, null]); continue; }
    if (!tok.startsWith("-") || pos.length) pos.push(tok);
  }
  if (pos.length < 2) return fail("缺少名称或地址/命令。", "Requires name and URL or command.");
  return wrap(transport === "http" || transport === "sse" || /^https?:\/\//i.test(pos[1]!)
    ? buildHttp(pos[0]!, pos[1]!, headers, transport === "sse", localHost)
    : buildStdio(pos[0]!, pos[1]!, pos.slice(2), env, undefined, localHost));
}

export function parseMcpPaste(raw: string, options: { localHost: boolean }): ParseMcpPasteResult {
  const trimmed = raw.trim(), fenced = /^```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(trimmed);
  const cleaned = fenced ? fenced[1]!.trim() : trimmed;
  if (!cleaned) return fail("请粘贴 MCP 配置。", "Paste an MCP URL, command, or JSON.");
  if (cleaned.length > 64 * 1024) return fail("内容超过 64 KiB。", "Content exceeds 64 KiB.");
  if (/^https?:\/\/\S+$/i.test(cleaned)) return wrap(buildHttp("", cleaned, {}, false, options.localHost));
  const jsonObj = tryParseJson(cleaned);
  if (jsonObj) return parseJsonConfig(jsonObj, options.localHost);
  const tokenized = tokenize(cleaned);
  if (!tokenized.ok) return tokenized;
  const { tokens } = tokenized;
  if (!tokens.length) return fail("无法识别 MCP 配置。", "Unrecognized MCP config.");
  if (tokens[0] === "claude" && tokens[1] === "mcp") return parseClaudeAdd(tokens, options.localHost);
  const cmd = tokens[0]!, base = cmdBase(cmd);
  if (BLOCKED.has(base)) return fail("不支持 Shell 或下载命令。", "Shell/downloader commands blocked.");
  if (DIRECT.has(base) || isAbs(cmd)) {
    if ((base === "pnpm" || base === "yarn") && tokens[1] !== "dlx") return fail("请粘贴完整命令。", "Paste a complete MCP command.");
    return wrap(buildStdio("", cmd, tokens.slice(1), [], undefined, options.localHost));
  }
  return fail("不支持此格式。", "Unrecognized MCP format.");
}
