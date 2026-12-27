import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AuthProvider, McpFetch } from "@earendil-works/pi-mcp";
import {
  McpOAuthAuthorizationRequiredError, McpOAuthProvider, McpRefreshLockBusyError, MemoryOAuthStateStore,
  authorizeMcp, listenForLoopbackSignIn, parseWwwAuthenticate, responseFromRedirectUrl, stepUpScope,
  type McpLoopbackCallback, type McpOAuthServerStore, type McpOAuthState, type McpOAuthStateStore,
  type OAuthCallback, type OAuthCallbackPage, type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import type { ConnectionRecordView, ExecutionTrustMode, McpOAuthSessionView } from "@kulo/protocol";
import { raiseHttp } from "./capability-helpers.js";
import type { ConnectionVault } from "./connections.js";
import { compact, isRecord } from "./core/validation.js";
import { createMcpFetch, validateMcpTargetUrl } from "./mcp-fetch.js";
import { isNonPublicMcpUrl } from "./mcp-presets.js";

const OAUTH_FORMAT = "mcp-oauth-v1", REFRESH_SKEW_MS = 30_000, OAUTH_TIMEOUT_MS = 15_000, SESSION_TTL_MS = 5 * 60_000, STALE_LOCK_MS = 60_000;
function fail(status: number, code: string, msg: string): never {
  return raiseHttp(status, code, msg);
}
export const mcpOAuthVaultRef = (connectionId: string): string => `mcp-oauth:${connectionId}`;

export function extractMcpOAuthSecrets(state: McpOAuthState | undefined): string[] {
  if (!state) return [];
  const ci = state.clientInformation;
  return [state.tokens?.access_token, state.tokens?.refresh_token, state.tokens?.id_token, ci?.client_secret, ci && "registration_access_token" in ci ? ci.registration_access_token : undefined]
    .filter((v): v is string => typeof v === "string" && v.length > 0);
}
export function parseMcpOAuthVaultEntry(fields: Record<string, string> | undefined, expectedBinding?: string): McpOAuthState | undefined {
  if (!fields || fields.format !== OAUTH_FORMAT || typeof fields.state !== "string") return undefined;
  if (expectedBinding !== undefined && fields.__binding !== expectedBinding) return undefined;
  try {
    const p = JSON.parse(fields.state) as unknown;
    return isRecord(p) && typeof p.serverUrl === "string" ? (p as unknown as McpOAuthState) : undefined;
  } catch {
    return undefined;
  }
}
export const serializeMcpOAuthVaultEntry = (binding: string, state: McpOAuthState): Record<string, string> =>
  ({ __binding: binding, format: OAUTH_FORMAT, state: JSON.stringify(state) });

/** Per-connection refresh mutex (in-process queue + independent lock file under `.secure/mcp-oauth-locks/`). */
export class McpOAuthRefreshLockManager {
  readonly #lockRoot: string;
  readonly #inProcess = new Map<string, Promise<void>>();
  constructor(stateDir: string) {
    this.#lockRoot = path.join(stateDir, ".secure", "mcp-oauth-locks");
  }
  async withLock<T>(connectionId: string, fn: () => Promise<T>, timeoutMs = OAUTH_TIMEOUT_MS): Promise<T> {
    const prev = this.#inProcess.get(connectionId) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const gate = new Promise<void>((r) => {
      releaseQueue = r;
    });
    const tail = prev.then(() => gate);
    this.#inProcess.set(connectionId, tail);
    void tail.then(() => {
      if (this.#inProcess.get(connectionId) === tail) this.#inProcess.delete(connectionId);
    });
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ownedLockPath: string | undefined;
    try {
      await Promise.race([
        prev,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new McpRefreshLockBusyError()), timeoutMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      timer = undefined;
      fs.mkdirSync(this.#lockRoot, { recursive: true, mode: 0o700 });
      const candidatePath = path.join(this.#lockRoot, `${connectionId.replace(/[^A-Za-z0-9._-]/g, "_")}.lock`);
      for (;;) {
        try {
          const fd = fs.openSync(candidatePath, "wx", 0o600);
          try {
            fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
          } finally {
            fs.closeSync(fd);
          }
          ownedLockPath = candidatePath;
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
          let stale = false;
          try {
            stale = Date.now() - fs.statSync(candidatePath).mtimeMs > STALE_LOCK_MS;
            if (stale) fs.rmSync(candidatePath, { force: true });
          } catch {
            stale = true;
          }
          if (stale) continue;
          if (Date.now() >= deadline) throw new McpRefreshLockBusyError();
          await new Promise<void>((r) => setTimeout(r, 40).unref());
        }
      }
      return await fn();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (ownedLockPath) fs.rmSync(ownedLockPath, { force: true });
      releaseQueue();
    }
  }
}

export interface VaultMcpOAuthStoreOptions {
  connectionId: string; serverUrl: string; expectedBinding: string; vault: ConnectionVault;
  locks: McpOAuthRefreshLockManager; getCurrentBinding: () => string | undefined;
  onSecrets: (values: readonly string[]) => void; onAuthorizedChange: (authorized: boolean) => void;
}
export function createVaultMcpOAuthStore(options: VaultMcpOAuthStoreOptions): McpOAuthServerStore {
  const ref = mcpOAuthVaultRef(options.connectionId);
  return {
    async load() {
      if (options.getCurrentBinding() !== options.expectedBinding) return undefined;
      const parsed = parseMcpOAuthVaultEntry(await options.vault.get(ref), options.expectedBinding);
      if (parsed) options.onSecrets(extractMcpOAuthSecrets(parsed));
      return parsed;
    },
    async save(state) {
      if (options.getCurrentBinding() !== options.expectedBinding) return;
      const secrets = extractMcpOAuthSecrets(state);
      if (secrets.length) options.onSecrets(secrets);
      await options.vault.set(ref, serializeMcpOAuthVaultEntry(options.expectedBinding, state));
      options.onAuthorizedChange(Boolean(state.tokens?.access_token));
    },
    withRefreshLock: (fn) => options.locks.withLock(options.connectionId, fn),
  };
}

export interface KuloMcpAuthProvider extends AuthProvider { settled(): Promise<void> }
export interface CreateKuloMcpAuthProviderOptions {
  serverUrl: string; store: McpOAuthServerStore; clientName?: string; clientId?: string;
  clientSecret?: string; redirectUrl?: string; fetch: McpFetch; onChallenge?: (challenge: OAuthChallenge) => void;
}
const buildProvider = (o: {
  serverUrl: string; redirectUrl: string; store: McpOAuthStateStore;
  clientName?: string; clientId?: string; clientSecret?: string; onRedirect?: (url: URL) => void;
}): McpOAuthProvider => new McpOAuthProvider({
  serverUrl: o.serverUrl, redirectUrl: o.redirectUrl, store: o.store,
  clientMetadata: { client_name: o.clientName || "Kulo", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: o.clientSecret ? "client_secret_basic" : "none" },
  ...(o.clientId ? { clientId: o.clientId } : {}), ...(o.clientSecret ? { clientSecret: o.clientSecret } : {}),
  onRedirect: (url) => o.onRedirect?.(url),
});
const pickRefreshRedirectUrl = (state: McpOAuthState | undefined, fallback?: string): string =>
  (state?.clientInformation && "redirect_uris" in state.clientInformation ? state.clientInformation.redirect_uris?.[0] : undefined) || fallback || "http://127.0.0.1/callback";

export function createKuloMcpAuthProvider(options: CreateKuloMcpAuthProviderOptions): KuloMcpAuthProvider {
  let refreshing: Promise<void> | undefined;
  const refresh = (staleToken: string | undefined, challenge?: OAuthChallenge): Promise<void> =>
    (refreshing ??= options.store.withRefreshLock(async () => {
      const state = await options.store.load();
      if (state?.tokens?.access_token !== staleToken) return;
      if (!state?.tokens?.refresh_token) throw new McpOAuthAuthorizationRequiredError();
      const provider = buildProvider({
        serverUrl: options.serverUrl, redirectUrl: pickRefreshRedirectUrl(state, options.redirectUrl),
        store: options.store, clientName: options.clientName, clientId: options.clientId, clientSecret: options.clientSecret,
      });
      if ((await authorizeMcp(provider, { serverUrl: options.serverUrl, resourceMetadataUrl: challenge?.resourceMetadataUrl, fetch: options.fetch, refreshOnly: true })) === "REDIRECT") {
        throw new McpOAuthAuthorizationRequiredError();
      }
    }).finally(() => {
      refreshing = undefined;
    }));

  return {
    token: async () => {
      await refreshing?.catch(() => undefined);
      const state = await options.store.load(), token = state?.tokens?.access_token;
      if (!(state?.tokensExpireAt !== undefined && state.tokensExpireAt - REFRESH_SKEW_MS <= Date.now()) || !state?.tokens?.refresh_token) return token;
      await refresh(token).catch(() => undefined);
      return (await options.store.load())?.tokens?.access_token;
    },
    onUnauthorized: async (ctx) => {
      const challenge = parseWwwAuthenticate(ctx.response.headers.get("www-authenticate"));
      options.onChallenge?.(challenge);
      if (challenge.error === "insufficient_scope") throw new McpOAuthAuthorizationRequiredError();
      await refresh(ctx.token, challenge);
    },
    settled: async () => {
      await refreshing?.catch(() => undefined);
    },
  };
}

const escHtml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const renderCallbackPage = (page: OAuthCallbackPage): string => {
  const title = page.ok ? "授权已完成" : "授权未完成";
  const body = page.ok ? "已成功完成授权，可以关闭此标签页并返回 Kulo。" : `${escHtml(page.message)}${page.details ? `<p style="color:#666;font-size:13px">${escHtml(page.details)}</p>` : ""}`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:18vh auto;padding:24px;text-align:center;color:#111;line-height:1.6}</style></head><body><h2>${title}</h2><p>${body}</p></body></html>`;
};

export interface McpOAuthSessionOwner { clientId?: string; principalId?: string }
export interface McpOAuthSessionHost {
  getRecord(connectionId: string): ConnectionRecordView | undefined;
  getBinding(connectionId: string): string | undefined;
  getClientSecret(connectionId: string): Promise<string | undefined>;
  getChallenge(connectionId: string): OAuthChallenge | undefined;
  clearChallenge(connectionId: string): void;
  vault: ConnectionVault; locks: McpOAuthRefreshLockManager;
  onSecrets(values: readonly string[]): void; onAuthorizedChange(connectionId: string, authorized: boolean): void;
  onCompletedProbe(connectionId: string, expectedRevision: number, signal?: AbortSignal): Promise<ConnectionRecordView | undefined>;
  redact(text: string): string; getExecutionTrustMode?: () => ExecutionTrustMode; baseFetch?: typeof fetch;
}
interface ActiveOAuthSession {
  sessionId: string; connectionId: string; owner: McpOAuthSessionOwner; expectedRevision: number;
  expectedBinding: string; serverUrl: string; allowPrivateNetwork: boolean; allowPrivateHttp: boolean;
  clientId?: string; clientSecret?: string; scope?: string; redirectUrl: string;
  authorizationUrl?: string; oauthState?: string; requestedScope?: string; challenge?: OAuthChallenge;
  staging: MemoryOAuthStateStore; callback?: McpLoopbackCallback; abort: AbortController;
  timer?: ReturnType<typeof setTimeout>; status: McpOAuthSessionView["status"];
  expiresAt: number; error?: string; connection?: ConnectionRecordView; exchanging?: Promise<void>;
}

/** Manages interactive OAuth 2.1 sign-in sessions in an isolated staging store so cancels never wipe Vault tokens. */
export class McpOAuthSessionManager {
  readonly #host: McpOAuthSessionHost;
  readonly #sessions = new Map<string, ActiveOAuthSession>();
  #closed = false;
  constructor(host: McpOAuthSessionHost) {
    this.#host = host;
  }

  #view = (s: ActiveOAuthSession): McpOAuthSessionView => compact({
    sessionId: s.sessionId, connectionId: s.connectionId, status: s.status,
    authorizationUrl: s.authorizationUrl || undefined, redirectUrl: s.redirectUrl || undefined,
    expiresAt: s.expiresAt, error: s.error ? this.#host.redact(s.error) : undefined, connection: s.connection,
  });
  #requireSession(sessionId: string, owner: McpOAuthSessionOwner): ActiveOAuthSession {
    const s = this.#sessions.get(sessionId) ?? fail(404, "connection_oauth_not_found", "授权会话不存在或已过期。");
    if (s.owner.clientId && owner.clientId !== s.owner.clientId) fail(403, "connection_oauth_forbidden", "请在发起授权的原窗口继续操作。");
    if (s.owner.principalId && owner.principalId !== s.owner.principalId) fail(403, "connection_oauth_forbidden", "无权访问此授权会话。");
    return s;
  }
  #cleanupCallback(s: ActiveOAuthSession): Promise<void> {
    if (s.timer) clearTimeout(s.timer);
    s.timer = undefined;
    const cb = s.callback;
    s.callback = undefined;
    return cb ? cb.callback.close().catch(() => undefined) : Promise.resolve();
  }
  #oauthFetch = (allowPrivateNetwork: boolean, allowPrivateHttp: boolean): McpFetch =>
    createMcpFetch({ allowPrivateNetwork, allowPrivateHttp, timeoutMs: OAUTH_TIMEOUT_MS, baseFetch: this.#host.baseFetch });
  #markFailed(s: ActiveOAuthSession, err: unknown, fallback: string): void {
    s.status = "failed";
    s.error = this.#host.redact(err instanceof Error ? err.message : fallback);
  }
  async #cancelSession(s: ActiveOAuthSession, remove = false): Promise<McpOAuthSessionView> {
    if (s.status === "pending") s.status = "cancelled";
    if (s.status === "cancelled" || remove) s.abort.abort();
    await this.#cleanupCallback(s);
    if (remove) this.#sessions.delete(s.sessionId);
    return this.#view(s);
  }

  async #commitStaging(s: ActiveOAuthSession): Promise<ConnectionRecordView | undefined> {
    const nextState = s.staging.load();
    if (!nextState?.tokens?.access_token) fail(502, "connection_oauth_failed", "授权服务器未返回有效访问令牌。");
    const secrets = extractMcpOAuthSecrets(nextState);
    if (secrets.length) this.#host.onSecrets(secrets);
    await this.#host.locks.withLock(s.connectionId, async () => {
      if (this.#host.getBinding(s.connectionId) !== s.expectedBinding) fail(409, "connection_conflict", "连接配置已在授权期间发生变化，请重新发起授权。");
      await this.#host.vault.set(mcpOAuthVaultRef(s.connectionId), serializeMcpOAuthVaultEntry(s.expectedBinding, nextState));
      this.#host.onAuthorizedChange(s.connectionId, true);
      this.#host.clearChallenge(s.connectionId);
    });
    return this.#host.onCompletedProbe(s.connectionId, s.expectedRevision, s.abort.signal);
  }

  async #finishWithCallback(s: ActiveOAuthSession, response: OAuthCallback): Promise<void> {
    if (s.status !== "pending") return;
    s.exchanging ??= (async () => {
      try {
        if (response.state !== s.oauthState) throw new Error("授权回调 state 不匹配，请重新发起授权。");
        const provider = buildProvider({ serverUrl: s.serverUrl, redirectUrl: s.redirectUrl, store: s.staging, clientId: s.clientId, clientSecret: s.clientSecret });
        await authorizeMcp(provider, {
          serverUrl: s.serverUrl, resourceMetadataUrl: s.challenge?.resourceMetadataUrl, scope: s.requestedScope,
          authorizationRedirectUrl: s.redirectUrl, authorizationCode: response.code, iss: response.iss,
          fetch: this.#oauthFetch(s.allowPrivateNetwork, s.allowPrivateHttp), signal: s.abort.signal,
        });
        s.connection = await this.#commitStaging(s);
        s.status = "completed";
        s.error = undefined;
      } catch (err) {
        if (s.status === "cancelled") return;
        this.#markFailed(s, err, "OAuth 授权失败。");
      } finally {
        await this.#cleanupCallback(s);
      }
    })();
    await s.exchanging;
  }

  async start(input: { connectionId: string; owner: McpOAuthSessionOwner; forceReauth?: boolean }): Promise<McpOAuthSessionView> {
    if (this.#closed) fail(503, "connection_manager_closed", "授权服务已关闭。");
    const rec = this.#host.getRecord(input.connectionId) ?? fail(404, "connection_not_found", "连接不存在。");
    if (rec.kind !== "mcp" || rec.mcpTransport !== "http" || rec.mcpAuthMode !== "oauth" || !rec.url) fail(400, "connection_oauth_unsupported", "此连接不支持 OAuth 授权。");
    const expectedBinding = this.#host.getBinding(rec.id) ?? fail(404, "connection_not_found", "连接不存在。");
    await this.cancelForConnection(rec.id);

    const allowPrivateHttp = this.#host.getExecutionTrustMode?.() === "trusted";
    const allowPrivateNetwork = allowPrivateHttp || isNonPublicMcpUrl(rec.url);
    validateMcpTargetUrl(rec.url, { allowPrivateNetwork, allowPrivateHttp });
    const clientSecret = await this.#host.getClientSecret(rec.id);
    const existingState = parseMcpOAuthVaultEntry(await this.#host.vault.get(mcpOAuthVaultRef(rec.id)), expectedBinding);
    const staging = new MemoryOAuthStateStore();
    if (existingState) staging.save(structuredClone(existingState));

    const challenge = this.#host.getChallenge(rec.id), stepUp = challenge?.error === "insufficient_scope", oauthFetch = this.#oauthFetch(allowPrivateNetwork, allowPrivateHttp);
    const base = {
      sessionId: `mcp-oauth-session-${randomUUID()}`, connectionId: rec.id, owner: input.owner, expectedRevision: rec.revision,
      expectedBinding, serverUrl: rec.url, allowPrivateNetwork, allowPrivateHttp,
      clientId: rec.mcpOAuthClientId, clientSecret, staging, abort: new AbortController(), expiresAt: Date.now() + SESSION_TTL_MS,
    };
    if (!input.forceReauth && !stepUp && existingState?.tokens?.refresh_token) {
      try {
        const redirectUrl = pickRefreshRedirectUrl(existingState);
        const provider = buildProvider({ serverUrl: rec.url, redirectUrl, store: staging, clientId: rec.mcpOAuthClientId, clientSecret });
        if ((await authorizeMcp(provider, { serverUrl: rec.url, resourceMetadataUrl: challenge?.resourceMetadataUrl, fetch: oauthFetch, refreshOnly: true, signal: base.abort.signal })) === "AUTHORIZED") {
          const temp: ActiveOAuthSession = { ...base, redirectUrl, status: "authorized" };
          temp.connection = await this.#commitStaging(temp);
          return this.#view(temp);
        }
      } catch { /* fall through */ }
    }

    const loopback = await listenForLoopbackSignIn({ serverUrl: rec.url, store: staging, renderPage: renderCallbackPage, settings: compact({ callbackPort: rec.mcpOAuthCallbackPort, clientId: rec.mcpOAuthClientId }) });
    try {
      const staged = staging.load();
      if (staged) {
        const next: McpOAuthState = { ...staged };
        delete next.oauthState;
        const reg = next.clientInformation && "redirect_uris" in next.clientInformation ? next.clientInformation.redirect_uris : undefined;
        if (!rec.mcpOAuthClientId && !reg?.includes(loopback.redirectUrl)) {
          delete next.clientInformation;
          delete next.tokens;
          delete next.tokensExpireAt;
        }
        staging.save(next);
      }
      let authorizationUrl: URL | undefined;
      const provider = buildProvider({
        serverUrl: rec.url, redirectUrl: loopback.redirectUrl, store: staging, clientId: rec.mcpOAuthClientId, clientSecret,
        onRedirect: (u) => {
          authorizationUrl = u;
        },
      });
      const extraScope = stepUp ? stepUpScope(existingState?.tokens?.scope, challenge?.scope) : challenge?.scope;
      const merged = [rec.mcpOAuthScope, extraScope].flatMap((s) => s?.split(/\s+/).filter(Boolean) ?? []);
      const scope = merged.length ? [...new Set(merged)].join(" ") : undefined;
      await authorizeMcp(provider, { serverUrl: rec.url, resourceMetadataUrl: challenge?.resourceMetadataUrl, scope, skipRefresh: true, fetch: oauthFetch, signal: base.abort.signal });
      if (!authorizationUrl) fail(502, "connection_oauth_failed", "授权服务器未返回登录地址。");
      validateMcpTargetUrl(authorizationUrl, { allowPrivateNetwork, allowPrivateHttp });
      const oauthState = await provider.state(), requestedScope = authorizationUrl.searchParams.get("scope") ?? scope;
      const session: ActiveOAuthSession = { ...base, scope, redirectUrl: loopback.redirectUrl, authorizationUrl: authorizationUrl.href, oauthState, requestedScope, challenge, callback: loopback, status: "pending" };
      session.timer = setTimeout(() => {
        if (session.status !== "pending") return;
        session.status = "failed";
        session.error = "授权已超时，请重新发起登录。";
        session.abort.abort();
        void this.#cleanupCallback(session);
      }, SESSION_TTL_MS);
      session.timer.unref();
      this.#sessions.set(session.sessionId, session);
      void loopback.callback.waitForCallback(oauthState)
        .then((res) => this.#finishWithCallback(session, res))
        .catch((err: unknown) => {
          if (session.status !== "pending") return;
          this.#markFailed(session, err, "OAuth 回调失败。");
          void this.#cleanupCallback(session);
        });
      return this.#view(session);
    } catch (err) {
      await loopback.callback.close().catch(() => undefined);
      throw err;
    }
  }

  get = (sessionId: string, owner: McpOAuthSessionOwner): McpOAuthSessionView => this.#view(this.#requireSession(sessionId, owner));
  async complete(sessionId: string, owner: McpOAuthSessionOwner, pastedRedirectUrl: string): Promise<McpOAuthSessionView> {
    const s = this.#requireSession(sessionId, owner);
    if (s.status === "completed" || s.status === "authorized") return this.#view(s);
    if (s.status !== "pending" || !s.oauthState) fail(409, "connection_oauth_ended", "此授权会话已结束，请重新发起。");
    await this.#finishWithCallback(s, responseFromRedirectUrl(pastedRedirectUrl, { state: s.oauthState, redirectUrl: s.redirectUrl }));
    return this.#view(s);
  }
  cancel = (sessionId: string, owner: McpOAuthSessionOwner): Promise<McpOAuthSessionView> =>
    this.#cancelSession(this.#requireSession(sessionId, owner), false);
  async cancelForConnection(connectionId: string): Promise<void> {
    for (const s of [...this.#sessions.values()]) if (s.connectionId === connectionId) await this.#cancelSession(s, true);
  }
  async close(): Promise<void> {
    this.#closed = true;
    const all = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(all.map((s) => this.#cancelSession(s, true)));
  }
}
