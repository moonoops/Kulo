import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { redactSensitiveText } from "@kulo/protocol";
import { readBoundedResponseText } from "./core/http-client.js";
import { isRecord } from "./core/validation.js";

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const BEARER_RE = /^bearer\s+/i;
const JWT_LIKE_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const PROFILE_TIMEOUT_MS = 5_000;
const PROFILE_MAX_BYTES = 64 * 1024;
const LOOKUP_VENDORS = new Set([
  "openai-codex",
  "openai",
  "anthropic",
  "github-copilot",
  "xai",
  "google-ai-ultra",
]);

function firstLabel(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const label = sanitizeOAuthAccountLabel(obj[key]);
    if (label) return label;
  }
  return undefined;
}

export function sanitizeOAuthAccountLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || CONTROL_CHARS_RE.test(trimmed)) return undefined;
  if (BEARER_RE.test(trimmed)) return undefined;
  if (trimmed.length > 40 && JWT_LIKE_RE.test(trimmed)) return undefined;
  if (redactSensitiveText(trimmed, [], { definiteOnly: true }) !== trimmed) return undefined;
  return trimmed;
}

export function persistedOAuthAccountLabel(credential?: Credential): string | undefined {
  return credential?.type === "oauth" ? sanitizeOAuthAccountLabel(credential.kuloAccountLabel) : undefined;
}

export function decodeJwtPayload(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return undefined;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function extractOAuthAccountLabelFromClaims(
  claims: Record<string, unknown>,
  opts?: { preferLogin?: boolean },
): string | undefined {
  if (opts?.preferLogin) {
    return firstLabel(claims, ["login", "username", "preferred_username", "email", "display_name", "name"]);
  }
  const openaiProfile = claims["https://api.openai.com/profile"];
  if (isRecord(openaiProfile)) {
    const label = firstLabel(openaiProfile, ["email", "preferred_username", "name"]);
    if (label) return label;
  }
  const openaiAuth = claims["https://api.openai.com/auth"];
  if (isRecord(openaiAuth)) {
    const label = firstLabel(openaiAuth, ["email", "user_email"]);
    if (label) return label;
  }
  if (isRecord(claims.account)) {
    const label = firstLabel(claims.account, ["email", "username", "display_name", "full_name", "name"]);
    if (label) return label;
  }
  if (isRecord(claims.user)) {
    const label = firstLabel(claims.user, ["email", "login", "username", "display_name", "name"]);
    if (label) return label;
  }
  return firstLabel(claims, [
    "email",
    "preferred_username",
    "login",
    "username",
    "nickname",
    "display_name",
    "displayName",
    "name",
  ]);
}

export function extractOAuthAccountLabelFromCredential(
  credential?: Credential,
  opts?: { includePersisted?: boolean },
): string | undefined {
  if (credential?.type !== "oauth") return undefined;
  if (opts?.includePersisted !== false) {
    const saved = persistedOAuthAccountLabel(credential);
    if (saved) return saved;
  }
  const direct = firstLabel(credential as Record<string, unknown>, ["email", "username", "login"]);
  if (direct) return direct;
  const accessPayload = decodeJwtPayload(credential.access);
  if (accessPayload) {
    const label = extractOAuthAccountLabelFromClaims(accessPayload);
    if (label) return label;
  }
  const refreshPayload = decodeJwtPayload(credential.refresh);
  if (refreshPayload) {
    const label = extractOAuthAccountLabelFromClaims(refreshPayload);
    if (label) return label;
  }
  return undefined;
}

export function supportsOAuthAccountLookup(vendor: string): boolean {
  return LOOKUP_VENDORS.has(vendor);
}

function normalizeGitHubEnterpriseHost(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let host: string;
  if (trimmed.includes("://")) {
    let url: URL;
    try { url = new URL(trimmed); } catch { return null; }
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || url.pathname !== "/") {
      return null;
    }
    host = url.hostname;
  } else {
    host = trimmed;
  }
  return HOSTNAME_RE.test(host) ? host.toLowerCase() : null;
}

async function fetchProfileJson(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  try {
    const timeout = AbortSignal.timeout(PROFILE_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      redirect: "error",
      signal: combined,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const text = await readBoundedResponseText(response, PROFILE_MAX_BYTES);
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function fetchOAuthAccountLabel(
  vendor: string,
  credential: Credential,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (credential.type !== "oauth") return undefined;
  const offline = extractOAuthAccountLabelFromCredential(credential, { includePersisted: false });
  if (offline) return offline;
  if (!supportsOAuthAccountLookup(vendor)) return undefined;

  if (vendor === "openai" || vendor === "openai-codex") {
    if (!credential.access.trim()) return undefined;
    const authHeaders = { Authorization: `Bearer ${credential.access}` };
    const userinfo = await fetchProfileJson("https://auth.openai.com/api/accounts/oauth/userinfo", authHeaders, signal);
    const fromUserinfo = userinfo ? extractOAuthAccountLabelFromClaims(userinfo) : undefined;
    if (fromUserinfo) return fromUserinfo;
    if (vendor === "openai-codex" && typeof credential.accountId === "string" && credential.accountId.trim()) {
      const me = await fetchProfileJson(
        "https://chatgpt.com/backend-api/me",
        { ...authHeaders, "ChatGPT-Account-Id": credential.accountId, originator: "pi" },
        signal,
      );
      return me ? extractOAuthAccountLabelFromClaims(me) : undefined;
    }
    return undefined;
  }

  if (vendor === "anthropic") {
    if (!credential.access.trim()) return undefined;
    const profile = await fetchProfileJson(
      "https://api.anthropic.com/api/oauth/profile",
      { Authorization: `Bearer ${credential.access}`, "anthropic-beta": "oauth-2025-04-20" },
      signal,
    );
    return profile ? extractOAuthAccountLabelFromClaims(profile) : undefined;
  }

  if (vendor === "github-copilot") {
    if (!credential.refresh.trim()) return undefined;
    const enterpriseHost = normalizeGitHubEnterpriseHost(credential.enterpriseUrl);
    if (enterpriseHost === null) return undefined;
    const host = enterpriseHost ?? "github.com";
    const user = await fetchProfileJson(
      `https://api.${host}/user`,
      {
        Authorization: `Bearer ${credential.refresh}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "GitHubCopilotChat/0.35.0",
      },
      signal,
    );
    return user ? extractOAuthAccountLabelFromClaims(user, { preferLogin: true }) : undefined;
  }

  if (vendor === "xai") {
    if (!credential.access.trim()) return undefined;
    const userinfo = await fetchProfileJson(
      "https://auth.x.ai/oauth2/userinfo",
      { Authorization: `Bearer ${credential.access}` },
      signal,
    );
    return userinfo ? extractOAuthAccountLabelFromClaims(userinfo) : undefined;
  }

  if (vendor === "google-ai-ultra") {
    if (!credential.access.trim()) return undefined;
    const userinfo = await fetchProfileJson(
      "https://openidconnect.googleapis.com/v1/userinfo",
      { Authorization: `Bearer ${credential.access}` },
      signal,
    );
    return userinfo ? extractOAuthAccountLabelFromClaims(userinfo) : undefined;
  }

  return undefined;
}

export class OAuthAccountIdentityTracker {
  readonly #attempted = new Set<string>();
  readonly #inFlight = new Map<string, Promise<void>>();

  reset(providerId: string): void {
    this.#attempted.delete(providerId);
  }

  async syncAfterLogin(
    providerId: string,
    vendor: string,
    credentials: CredentialStore,
    signal?: AbortSignal,
  ): Promise<void> {
    this.#attempted.delete(providerId);
    const cred = await credentials.read(providerId);
    if (cred?.type !== "oauth") return;
    const label = await fetchOAuthAccountLabel(vendor, cred, signal);
    await credentials.modify(providerId, async (cur) => {
      if (cur?.type !== "oauth" || cur.access !== cred.access) return cur;
      if (label) return { ...cur, kuloAccountLabel: label };
      const { kuloAccountLabel: _drop, ...rest } = cur;
      return rest;
    });
    if (!signal?.aborted) this.#attempted.add(providerId);
  }

  #backfillOne(
    providerId: string,
    vendorOf: (id: string) => string,
    credentials: CredentialStore,
    signal?: AbortSignal,
  ): Promise<void> {
    const existing = this.#inFlight.get(providerId);
    if (existing) return existing;
    const task = (async () => {
      if (this.#attempted.has(providerId)) return;
      const cred = await credentials.read(providerId);
      if (cred?.type !== "oauth") return;
      const offline = extractOAuthAccountLabelFromCredential(cred);
      if (offline) {
        if (!persistedOAuthAccountLabel(cred)) {
          await credentials.modify(providerId, async (cur) =>
            cur?.type === "oauth" && cur.access === cred.access ? { ...cur, kuloAccountLabel: offline } : cur,
          );
        }
        this.#attempted.add(providerId);
        return;
      }
      const vendor = vendorOf(providerId);
      if (!supportsOAuthAccountLookup(vendor)) {
        this.#attempted.add(providerId);
        return;
      }
      if (vendor !== "github-copilot" && cred.expires <= Date.now()) return;
      this.#attempted.add(providerId);
      const label = await fetchOAuthAccountLabel(vendor, cred, signal);
      if (label) {
        await credentials.modify(providerId, async (cur) =>
          cur?.type === "oauth" && cur.access === cred.access ? { ...cur, kuloAccountLabel: label } : cur,
        );
      }
    })().finally(() => {
      if (this.#inFlight.get(providerId) === task) this.#inFlight.delete(providerId);
    });
    this.#inFlight.set(providerId, task);
    return task;
  }

  async backfillMissing(
    credentials: CredentialStore,
    vendorOf: (id: string) => string,
    signal?: AbortSignal,
  ): Promise<void> {
    const entries = await credentials.list();
    const oauthIds = entries.filter((e) => e.type === "oauth").map((e) => e.providerId);
    if (!oauthIds.length) return;
    await Promise.all(oauthIds.map((id) => this.#backfillOne(id, vendorOf, credentials, signal)));
  }

  async refreshIfMissing(
    providerId: string,
    vendor: string,
    credentials: CredentialStore,
    signal?: AbortSignal,
  ): Promise<void> {
    const cred = await credentials.read(providerId);
    if (cred?.type !== "oauth" || persistedOAuthAccountLabel(cred)) return;
    this.reset(providerId);
    await this.#backfillOne(providerId, () => vendor, credentials, signal);
  }
}
