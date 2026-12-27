import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { compact, isRecord } from "../core/validation.js";

const ACCESS_TTL_MS = 24 * 60 * 60_000;
const REFRESH_TTL_MS = 90 * 24 * 60 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_CLIENTS = 128;
const MAX_TOKENS = 128;
const MAX_CODES = 64;
const MAX_PENDING = 64;
const DEFAULT_SCOPE = "kulo:bridge";

const TRUSTED_STATIC_REDIRECT_HOSTS = new Set([
  "vertexaisearch.cloud.google.com",
  "oauth-redirect.googleusercontent.com",
  "gemini.google.com",
  "chatgpt.com",
  "chat.openai.com",
  "platform.openai.com",
  "muse.ai",
  "meta.ai",
  "www.meta.ai",
  "grok.com",
  "x.ai",
  "127.0.0.1",
  "localhost",
]);

interface StoredOAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  clientSecretSha256?: string;
  createdAt: number;
}

interface StoredPendingAuth {
  nonce: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scope: string;
  accountId?: string;
  createdAt: number;
  expiresAt: number;
}

interface StoredAuthCode {
  codeSha256: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  accountId: string;
  scope: string;
  expiresAt: number;
}

interface StoredOAuthToken {
  id: string;
  accessSha256: string;
  refreshSha256: string;
  accountId: string;
  clientId: string;
  clientName?: string;
  scope: string;
  expiresAt: number;
  refreshExpiresAt: number;
  createdAt: number;
  lastUsedAt?: number;
}

interface PersonalBridgeOAuthState {
  clients: Record<string, StoredOAuthClient>;
  pendingAuths: Record<string, StoredPendingAuth>;
  codes: Record<string, StoredAuthCode>;
  tokens: Record<string, StoredOAuthToken>;
}

export const PersonalBridgeOAuthDoc = defineDoc<PersonalBridgeOAuthState & JsonObject>({
  kind: "kulo.personal-bridge-oauth",
  version: 1,
  scope: "session",
  initial: () => ({ clients: {}, pendingAuths: {}, codes: {}, tokens: {} }) as PersonalBridgeOAuthState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

export interface PersonalBridgeOAuthResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface PersonalBridgeOAuthAccountOption {
  accountId: string;
  agentKind: P.PersonalExternalAgentKind;
  label: string;
  enabled: boolean;
}

export interface PersonalBridgeOAuthOptions {
  harness: Harness;
  listAccounts: (ctx: Context) => Promise<PersonalBridgeOAuthAccountOption[]>;
  onAuthorized?: (info: { accountId: string; clientName: string; at: number }) => Promise<void> | void;
  now?: () => number;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const sha256B64Url = (value: string): string => createHash("sha256").update(value, "utf8").digest("base64url");
const safeEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
};
const escHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function jsonRes(status: number, payload: unknown, extraHeaders?: Record<string, string>): PersonalBridgeOAuthResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
    body: Buffer.from(JSON.stringify(payload), "utf8"),
  };
}

function htmlRes(status: number, html: string): PersonalBridgeOAuthResponse {
  return {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; base-uri 'none'",
    },
    body: Buffer.from(html, "utf8"),
  };
}

function redirectRes(location: string): PersonalBridgeOAuthResponse {
  return {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
    body: Buffer.alloc(0),
  };
}

function isValidRedirectUri(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.hash || u.username || u.password) return null;
    if (u.protocol === "https:") return u;
    if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]")) {
      return u;
    }
    return null;
  } catch {
    return null;
  }
}

function pruneMapByTime<T>(map: Record<string, T>, maxSize: number, getTime: (v: T) => number): void {
  const entries = Object.entries(map);
  if (entries.length <= maxSize) return;
  entries.sort((a, b) => getTime(a[1]) - getTime(b[1]));
  for (const [k] of entries.slice(0, entries.length - maxSize)) delete map[k];
}

const ownValue = <T>(rec: Readonly<Record<string, T>> | undefined, key: string | undefined): T | undefined =>
  rec && key && Object.hasOwn(rec, key) ? rec[key] : undefined;

function parseFormOrJson(body: Buffer, contentType?: string): Record<string, string> {
  const raw = body.toString("utf8").trim();
  const out = Object.create(null) as Record<string, string>;
  if (!raw) return out;
  if (contentType?.toLowerCase().includes("application/json") || raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (isRecord(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") out[k] = v;
        }
        return out;
      }
    } catch { /* fall through to form parser */ }
  }
  const params = new URLSearchParams(raw);
  params.forEach((v, k) => { out[k] = v; });
  return out;
}

function parseBasicClientAuth(authHeader?: string): { clientId?: string; clientSecret?: string } {
  if (!authHeader || !/^basic\s+/i.test(authHeader)) return {};
  try {
    const decoded = Buffer.from(authHeader.replace(/^basic\s+/i, "").trim(), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx <= 0) return {};
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return {};
  }
}

function renderConsentHtml(opts: {
  actionPath: string;
  nonce: string;
  clientName: string;
  accounts: PersonalBridgeOAuthAccountOption[];
  selectedAccountId?: string;
}): string {
  const selected = opts.selectedAccountId
    ? opts.accounts.find((a) => a.accountId === opts.selectedAccountId)
    : opts.accounts[0];
  const botSelector = opts.accounts.length <= 1
    ? `<input type="hidden" name="account_id" value="${escHtml(selected?.accountId ?? "")}" />
       <div class="target">
         <span class="label">连接到 Kulo 助理</span>
         <strong>${escHtml(selected?.label ?? "Kulo Personal Bot")}</strong>
       </div>`
    : `<fieldset class="choices"><legend>选择要绑定的个人助理</legend>${opts.accounts.map((a) => `
       <label class="choice">
         <input type="radio" name="account_id" value="${escHtml(a.accountId)}"${a.accountId === selected?.accountId ? " checked" : ""} />
         <span>${escHtml(a.label)}</span>
       </label>`).join("")}</fieldset>`;

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
<title>授权连接到 Kulo</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f6f7; --card: #ffffff; --fg: #141416; --muted: #666870; --bd: rgba(0,0,0,.1); --btn: #141416; --btn-fg: #ffffff; }
  @media (prefers-color-scheme: dark) { :root { --bg: #111214; --card: #191b1f; --fg: #f3f4f6; --muted: #9ca3af; --bd: rgba(255,255,255,.12); --btn: #f3f4f6; --btn-fg: #111214; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .card { width: 100%; max-width: 400px; background: var(--card); border: 1px solid var(--bd); border-radius: 16px; padding: 24px; }
  h1 { margin: 0 0 8px; font-size: 18px; line-height: 1.4; font-weight: 600; }
  p { margin: 0 0 16px; color: var(--muted); }
  .target { padding: 12px 14px; border: 1px solid var(--bd); border-radius: 12px; margin-bottom: 16px; display: flex; flex-direction: column; gap: 2px; }
  .label { font-size: 12px; color: var(--muted); }
  .choices { border: 1px solid var(--bd); border-radius: 12px; padding: 10px 12px; margin: 0 0 16px; }
  .choices legend { font-size: 12px; color: var(--muted); padding: 0 4px; }
  .choice { display: flex; align-items: center; gap: 8px; padding: 6px 2px; cursor: pointer; }
  .actions { display: flex; gap: 10px; }
  button { flex: 1; height: 38px; border-radius: 10px; font: 500 14px/1 inherit; cursor: pointer; border: 1px solid var(--bd); background: transparent; color: var(--fg); }
  button.primary { background: var(--btn); color: var(--btn-fg); border-color: transparent; }
</style></head><body>
  <main class="card">
    <h1>授权连接到 Kulo</h1>
    <p><strong>${escHtml(opts.clientName)}</strong> 请求通过 Personal Bridge 与你的 Kulo 交换消息和任务。</p>
    <form method="POST" action="${escHtml(opts.actionPath)}">
      <input type="hidden" name="nonce" value="${escHtml(opts.nonce)}" />
      ${botSelector}
      <div class="actions">
        <button type="submit" name="decision" value="deny">取消</button>
        <button type="submit" name="decision" value="allow" class="primary">允许连接</button>
      </div>
    </form>
  </main>
</body></html>`;
}

function renderErrorHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f6f7; --card: #ffffff; --fg: #141416; --muted: #666870; --bd: rgba(0,0,0,.1); }
  @media (prefers-color-scheme: dark) { :root { --bg: #111214; --card: #191b1f; --fg: #f3f4f6; --muted: #9ca3af; --bd: rgba(255,255,255,.12); } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; }
  .card { width: 100%; max-width: 400px; background: var(--card); border: 1px solid var(--bd); border-radius: 16px; padding: 24px; }
  h1 { margin: 0 0 8px; font-size: 18px; } p { margin: 0; color: var(--muted); }
</style></head><body><main class="card"><h1>${escHtml(title)}</h1><p>${escHtml(message)}</p></main></body></html>`;
}

export class PersonalBridgeOAuthManager {
  readonly #o: PersonalBridgeOAuthOptions;

  constructor(options: PersonalBridgeOAuthOptions) {
    this.#o = options;
  }

  #now(): number { return this.#o.now ? this.#o.now() : Date.now(); }

  scopeBase(publicBaseUrl: string, accountId?: string): string {
    const clean = publicBaseUrl.replace(/\/+$/, "");
    return accountId ? `${clean}/a/${encodeURIComponent(accountId)}` : clean;
  }

  wwwAuthenticateHeader(publicBaseUrl: string, accountId?: string): string {
    const base = this.scopeBase(publicBaseUrl, accountId);
    return `Bearer realm="Kulo Personal Bridge", resource_metadata="${base}/.well-known/oauth-protected-resource"`;
  }

  protectedResourceMetadata(publicBaseUrl: string, accountId?: string): PersonalBridgeOAuthResponse {
    const base = this.scopeBase(publicBaseUrl, accountId);
    return jsonRes(200, {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
      scopes_supported: [DEFAULT_SCOPE],
      resource_name: "Kulo Personal Bridge",
    });
  }

  authorizationServerMetadata(publicBaseUrl: string, accountId?: string): PersonalBridgeOAuthResponse {
    const base = this.scopeBase(publicBaseUrl, accountId);
    return jsonRes(200, {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: [DEFAULT_SCOPE],
    });
  }

  async handleRegister(body: Buffer, ctx: Context = BG): Promise<PersonalBridgeOAuthResponse> {
    let parsed: unknown;
    try { parsed = JSON.parse(body.toString("utf8") || "{}"); }
    catch { return jsonRes(400, { error: "invalid_client_metadata", error_description: "Invalid JSON body." }); }
    if (!isRecord(parsed)) return jsonRes(400, { error: "invalid_client_metadata", error_description: "Expected JSON object." });
    const rawUris = Array.isArray(parsed.redirect_uris) ? parsed.redirect_uris : [];
    const redirectUris: string[] = [];
    for (const item of rawUris.slice(0, 16)) {
      if (typeof item !== "string") continue;
      const u = isValidRedirectUri(item.trim());
      if (u) redirectUris.push(u.href);
    }
    if (!redirectUris.length) {
      return jsonRes(400, { error: "invalid_redirect_uri", error_description: "At least one valid HTTPS redirect_uri is required." });
    }
    const clientName = typeof parsed.client_name === "string" && parsed.client_name.trim()
      ? parsed.client_name.trim().slice(0, 120)
      : "Personal Bot Client";
    const rawAuthMethod = typeof parsed.token_endpoint_auth_method === "string" ? parsed.token_endpoint_auth_method.trim() : "none";
    const tokenEndpointAuthMethod: StoredOAuthClient["tokenEndpointAuthMethod"] =
      rawAuthMethod === "client_secret_post" || rawAuthMethod === "client_secret_basic" ? rawAuthMethod : "none";
    const clientId = `kulo_pbc_${randomBytes(16).toString("base64url")}`;
    const rawSecret = tokenEndpointAuthMethod === "none" ? undefined : `kulo_pbs_${randomBytes(24).toString("base64url")}`;
    const now = this.#now();

    const stored: StoredOAuthClient = compact({
      clientId,
      clientName,
      redirectUris,
      tokenEndpointAuthMethod,
      clientSecretSha256: rawSecret ? sha256Hex(rawSecret) : undefined,
      createdAt: now,
    });
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(PersonalBridgeOAuthDoc);
      doc.clients[clientId] = stored;
      pruneMapByTime(doc.clients, MAX_CLIENTS, (c) => c.createdAt);
    }, ctx);

    return jsonRes(201, compact({
      client_id: clientId,
      client_secret: rawSecret,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      client_id_issued_at: Math.floor(now / 1000),
    }));
  }

  async handleAuthorizeGet(
    query: URLSearchParams,
    publicBaseUrl: string,
    accountId: string | undefined,
    ctx: Context = BG,
  ): Promise<PersonalBridgeOAuthResponse> {
    const responseType = query.get("response_type")?.trim();
    const clientId = query.get("client_id")?.trim() ?? "";
    const redirectRaw = query.get("redirect_uri")?.trim() ?? "";
    const codeChallenge = query.get("code_challenge")?.trim() ?? "";
    const challengeMethod = (query.get("code_challenge_method")?.trim() || "S256").toUpperCase();
    const state = query.get("state")?.trim() || undefined;
    const scope = query.get("scope")?.trim() || DEFAULT_SCOPE;

    if (responseType !== "code") return htmlRes(400, renderErrorHtml("授权参数无效", "仅支持 response_type=code。"));
    if (!clientId || clientId.length > 256 || clientId === "__proto__") {
      return htmlRes(400, renderErrorHtml("授权参数无效", "缺少有效的 client_id。"));
    }
    const redirectUrl = isValidRedirectUri(redirectRaw);
    if (!redirectUrl) return htmlRes(400, renderErrorHtml("回调地址无效", "redirect_uri 必须是受信任的 HTTPS 地址。"));
    if (!codeChallenge || codeChallenge.length < 32 || codeChallenge.length > 256 || challengeMethod !== "S256") {
      return htmlRes(400, renderErrorHtml("安全校验失败", "必须提供 PKCE S256 code_challenge。"));
    }

    const doc = await this.#o.harness.snapshot(PersonalBridgeOAuthDoc, ctx);
    const client = ownValue(doc?.clients, clientId);
    if (client) {
      if (!client.redirectUris.includes(redirectUrl.href)) {
        return htmlRes(400, renderErrorHtml("回调地址不匹配", "redirect_uri 未在该客户端注册列表中。"));
      }
    } else if (!TRUSTED_STATIC_REDIRECT_HOSTS.has(redirectUrl.hostname.toLowerCase())) {
      return htmlRes(400, renderErrorHtml("未注册的客户端", "请先通过动态注册（DCR）注册 OAuth 客户端。"));
    }

    const allAccounts = (await this.#o.listAccounts(ctx)).filter((a) => a.enabled);
    const accounts = accountId ? allAccounts.filter((a) => a.accountId === accountId) : allAccounts;
    if (!accounts.length) {
      return htmlRes(404, renderErrorHtml("未找到个人助理", "请先在 Kulo 设置的「个人助理」中创建对应助理后再连接。"));
    }

    const now = this.#now();
    const nonce = randomBytes(24).toString("base64url");
    const clientName = client?.clientName ?? redirectUrl.hostname;
    const pending: StoredPendingAuth = compact({
      nonce,
      clientId,
      clientName,
      redirectUri: redirectUrl.href,
      codeChallenge,
      state,
      scope,
      accountId,
      createdAt: now,
      expiresAt: now + PENDING_TTL_MS,
    });
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBridgeOAuthDoc);
      for (const [k, v] of Object.entries(d.pendingAuths)) if (v.expiresAt <= now) delete d.pendingAuths[k];
      d.pendingAuths[nonce] = pending;
      pruneMapByTime(d.pendingAuths, MAX_PENDING, (p) => p.createdAt);
    }, ctx);

    const actionPath = `${this.scopeBase(publicBaseUrl, accountId)}/oauth/authorize`;
    return htmlRes(200, renderConsentHtml({ actionPath, nonce, clientName, accounts, selectedAccountId: accountId }));
  }

  async handleAuthorizePost(
    body: Buffer,
    contentType: string | undefined,
    expectedAccountId: string | undefined,
    ctx: Context = BG,
  ): Promise<PersonalBridgeOAuthResponse> {
    const form = parseFormOrJson(body, contentType);
    const nonce = form.nonce?.trim() ?? "";
    const decision = form.decision?.trim() ?? "deny";
    const chosenAccountId = (expectedAccountId ?? form.account_id?.trim()) || "";
    if (!nonce) return htmlRes(400, renderErrorHtml("授权已失效", "缺少授权会话校验码，请从原应用重新发起连接。"));

    const now = this.#now();
    let pending: StoredPendingAuth | undefined;
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBridgeOAuthDoc);
      const hit = ownValue(d.pendingAuths, nonce);
      if (hit) delete d.pendingAuths[nonce];
      if (hit && hit.expiresAt > now) pending = { ...hit };
    }, ctx);

    if (!pending) return htmlRes(400, renderErrorHtml("授权已过期", "该授权请求已过期或已被使用，请重新发起连接。"));
    const approved = pending;
    if (expectedAccountId && approved.accountId && approved.accountId !== expectedAccountId) {
      return htmlRes(403, renderErrorHtml("账号不匹配", "授权路径与目标助理不一致。"));
    }

    const cb = new URL(approved.redirectUri);
    if (decision !== "allow") {
      cb.searchParams.set("error", "access_denied");
      if (approved.state) cb.searchParams.set("state", approved.state);
      return redirectRes(cb.href);
    }

    const enabledAccounts = (await this.#o.listAccounts(ctx)).filter((a) => a.enabled);
    const account = enabledAccounts.find((a) => a.accountId === chosenAccountId)
      ?? (approved.accountId ? enabledAccounts.find((a) => a.accountId === approved.accountId) : enabledAccounts[0]);
    if (!account) {
      return htmlRes(404, renderErrorHtml("助理不可用", "目标个人助理已停用或被删除。"));
    }

    const rawCode = `kulo_pbcode_${randomBytes(24).toString("base64url")}`;
    const codeSha256 = sha256Hex(rawCode);
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBridgeOAuthDoc);
      for (const [k, v] of Object.entries(d.codes)) if (v.expiresAt <= now) delete d.codes[k];
      d.codes[codeSha256] = {
        codeSha256,
        clientId: approved.clientId,
        clientName: approved.clientName,
        redirectUri: approved.redirectUri,
        codeChallenge: approved.codeChallenge,
        accountId: account.accountId,
        scope: approved.scope,
        expiresAt: now + CODE_TTL_MS,
      };
      pruneMapByTime(d.codes, MAX_CODES, (c) => c.expiresAt);
    }, ctx);

    cb.searchParams.set("code", rawCode);
    if (approved.state) cb.searchParams.set("state", approved.state);
    return redirectRes(cb.href);
  }

  async handleToken(
    body: Buffer,
    headers: Record<string, string | undefined>,
    expectedAccountId: string | undefined,
    ctx: Context = BG,
  ): Promise<PersonalBridgeOAuthResponse> {
    const form = parseFormOrJson(body, headers["content-type"]);
    const basic = parseBasicClientAuth(headers.authorization);
    const formClientId = form.client_id?.trim() || "";
    const basicClientId = basic.clientId?.trim() || "";
    if (formClientId && basicClientId && formClientId !== basicClientId) {
      return jsonRes(401, { error: "invalid_client", error_description: "Client authentication failed." });
    }
    const grantType = form.grant_type?.trim() ?? "";
    const clientId = formClientId || basicClientId;
    const clientSecret = form.client_secret?.trim() || basic.clientSecret;
    const now = this.#now();

    const verifyBoundClientAuth = (
      clients: Readonly<Record<string, StoredOAuthClient>> | undefined,
      boundClientId: string,
    ): "ok" | "invalid_client" | "mismatch" => {
      const bound = ownValue(clients, boundClientId);
      if (bound?.clientSecretSha256) {
        if (!clientId || clientId !== bound.clientId || !clientSecret || !safeEqual(sha256Hex(clientSecret), bound.clientSecretSha256)) {
          return "invalid_client";
        }
        return "ok";
      }
      if (clientId && clientId !== boundClientId) return "mismatch";
      return "ok";
    };

    const snap = await this.#o.harness.snapshot(PersonalBridgeOAuthDoc, ctx);
    const registeredClient = ownValue(snap?.clients, clientId);
    if (registeredClient?.clientSecretSha256) {
      if (!clientSecret || !safeEqual(sha256Hex(clientSecret), registeredClient.clientSecretSha256)) {
        return jsonRes(401, { error: "invalid_client", error_description: "Client authentication failed." });
      }
    }

    if (grantType === "authorization_code") {
      const rawCode = form.code?.trim() ?? "";
      const codeVerifier = form.code_verifier?.trim() ?? "";
      const redirectUri = form.redirect_uri?.trim() ?? "";
      if (!rawCode || !codeVerifier) {
        return jsonRes(400, { error: "invalid_request", error_description: "Missing code or code_verifier." });
      }
      const codeHash = sha256Hex(rawCode);
      const { consumed, authOutcome } = await this.#o.harness.commit(async (tx) => {
        const d = await tx.doc(PersonalBridgeOAuthDoc);
        const rec = ownValue(d.codes, codeHash);
        if (!rec) return { consumed: undefined, authOutcome: "ok" as const };
        if (rec.expiresAt <= now) {
          delete d.codes[codeHash];
          return { consumed: undefined, authOutcome: "ok" as const };
        }
        const outcome = verifyBoundClientAuth(d.clients, rec.clientId);
        if (outcome === "invalid_client") return { consumed: undefined, authOutcome: outcome };
        delete d.codes[codeHash];
        return { consumed: { ...rec }, authOutcome: outcome };
      }, ctx);

      if (authOutcome === "invalid_client") {
        return jsonRes(401, { error: "invalid_client", error_description: "Client authentication failed." });
      }
      if (!consumed) return jsonRes(400, { error: "invalid_grant", error_description: "Authorization code invalid or expired." });
      if (authOutcome === "mismatch" || (clientId && consumed.clientId !== clientId)) {
        return jsonRes(400, { error: "invalid_grant", error_description: "client_id mismatch." });
      }
      if (redirectUri && consumed.redirectUri !== redirectUri) return jsonRes(400, { error: "invalid_grant", error_description: "redirect_uri mismatch." });
      if (expectedAccountId && consumed.accountId !== expectedAccountId) return jsonRes(400, { error: "invalid_grant", error_description: "account mismatch." });
      if (!safeEqual(sha256B64Url(codeVerifier), consumed.codeChallenge)) {
        return jsonRes(400, { error: "invalid_grant", error_description: "PKCE verification failed." });
      }

      const issued = await this.#issueTokenPair({
        accountId: consumed.accountId,
        clientId: consumed.clientId,
        clientName: consumed.clientName,
        scope: consumed.scope,
        now,
      }, ctx);
      await this.#o.onAuthorized?.({ accountId: consumed.accountId, clientName: consumed.clientName, at: now });
      return jsonRes(200, issued);
    }

    if (grantType === "refresh_token") {
      const rawRefresh = form.refresh_token?.trim() ?? "";
      if (!rawRefresh) return jsonRes(400, { error: "invalid_request", error_description: "Missing refresh_token." });
      const refreshHash = sha256Hex(rawRefresh);
      const { prev, authOutcome } = await this.#o.harness.commit(async (tx) => {
        const d = await tx.doc(PersonalBridgeOAuthDoc);
        const found = Object.values(d.tokens).find((t) => safeEqual(t.refreshSha256, refreshHash));
        if (!found) return { prev: undefined, authOutcome: "ok" as const };
        if (found.refreshExpiresAt <= now) {
          delete d.tokens[found.id];
          return { prev: undefined, authOutcome: "ok" as const };
        }
        const outcome = verifyBoundClientAuth(d.clients, found.clientId);
        if (outcome === "invalid_client") return { prev: undefined, authOutcome: outcome };
        delete d.tokens[found.id];
        return { prev: { ...found }, authOutcome: outcome };
      }, ctx);

      if (authOutcome === "invalid_client") {
        return jsonRes(401, { error: "invalid_client", error_description: "Client authentication failed." });
      }
      if (!prev) return jsonRes(400, { error: "invalid_grant", error_description: "Refresh token invalid or expired." });
      if (authOutcome === "mismatch" || (clientId && prev.clientId !== clientId)) {
        return jsonRes(400, { error: "invalid_grant", error_description: "client_id mismatch." });
      }
      if (expectedAccountId && prev.accountId !== expectedAccountId) return jsonRes(400, { error: "invalid_grant", error_description: "account mismatch." });

      const issued = await this.#issueTokenPair({
        accountId: prev.accountId,
        clientId: prev.clientId,
        clientName: prev.clientName,
        scope: prev.scope,
        now,
      }, ctx);
      return jsonRes(200, issued);
    }

    return jsonRes(400, { error: "unsupported_grant_type", error_description: "Supported grants: authorization_code, refresh_token." });
  }

  async #issueTokenPair(
    input: { accountId: string; clientId: string; clientName?: string; scope: string; now: number },
    ctx: Context,
  ): Promise<Record<string, unknown>> {
    const tokenId = `pbt_${randomBytes(12).toString("base64url")}`;
    const accessToken = `kulo_pbo_${randomBytes(32).toString("base64url")}`;
    const refreshToken = `kulo_pbr_${randomBytes(32).toString("base64url")}`;
    const record: StoredOAuthToken = compact({
      id: tokenId,
      accessSha256: sha256Hex(accessToken),
      refreshSha256: sha256Hex(refreshToken),
      accountId: input.accountId,
      clientId: input.clientId,
      clientName: input.clientName,
      scope: input.scope,
      expiresAt: input.now + ACCESS_TTL_MS,
      refreshExpiresAt: input.now + REFRESH_TTL_MS,
      createdAt: input.now,
    });
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBridgeOAuthDoc);
      for (const [k, v] of Object.entries(d.tokens)) if (v.refreshExpiresAt <= input.now) delete d.tokens[k];
      d.tokens[tokenId] = record;
      pruneMapByTime(d.tokens, MAX_TOKENS, (t) => t.createdAt);
    }, ctx);

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope: input.scope,
    };
  }

  async authenticateBearer(
    authHeader: string | undefined,
    expectedAccountId?: string,
    ctx: Context = BG,
  ): Promise<{ accountId: string; clientName?: string } | undefined> {
    if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) return undefined;
    const raw = authHeader.slice(7).trim();
    if (!raw.startsWith("kulo_pbo_")) return undefined;
    const digest = sha256Hex(raw);
    const now = this.#now();
    const doc = await this.#o.harness.snapshot(PersonalBridgeOAuthDoc, ctx);
    for (const tok of Object.values(doc?.tokens ?? {})) {
      if (tok.expiresAt > now && safeEqual(tok.accessSha256, digest)) {
        if (expectedAccountId && tok.accountId !== expectedAccountId) return undefined;
        return { accountId: tok.accountId, clientName: tok.clientName };
      }
    }
    return undefined;
  }

  async revokeAccountTokens(accountId: string, ctx: Context = BG): Promise<void> {
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBridgeOAuthDoc);
      for (const [k, v] of Object.entries(d.tokens)) if (v.accountId === accountId) delete d.tokens[k];
      for (const [k, v] of Object.entries(d.codes)) if (v.accountId === accountId) delete d.codes[k];
      for (const [k, v] of Object.entries(d.pendingAuths)) if (v.accountId === accountId) delete d.pendingAuths[k];
    }, ctx);
  }
}
