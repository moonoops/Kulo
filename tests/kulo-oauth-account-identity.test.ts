import type { Credential } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeJwtPayload,
  extractOAuthAccountLabelFromCredential,
  fetchOAuthAccountLabel,
  sanitizeOAuthAccountLabel,
} from "../packages/hub/src/oauth-account-identity.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { makeOAuthCred } from "./helpers/domain-fixtures.js";
import { autoCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

function encodeBase64UrlJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig-part_with-chars`;
}

function stubLogin(manager: KuloProviderManager, nextCred: () => Credential) {
  const login = manager.models.login.bind(manager.models);
  vi.spyOn(manager.models, "login").mockImplementation(async (id, ...args) => {
    const oauth = manager.models.getProvider(id)!.auth.oauth!;
    const spy = vi.spyOn(oauth, "login").mockResolvedValue(nextCred());
    try { return await login(id, ...args); }
    finally { spy.mockRestore(); }
  });
}

const upstream = vi.fn<(request: Request) => Response | Promise<Response>>();

beforeEach(() => {
  const env = ["OPENAI_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];
  stubEnv(Object.fromEntries(env.flatMap((k) => [[k, ""], [k.toLowerCase(), ""]])));
  upstream.mockReset();
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request && !init ? input : new Request(input, init);
    return upstream(request);
  });
  autoCleanup(() => { fetchSpy.mockRestore(); });
});

describe("oauth account identity helpers", () => {
  it("decodes base64url unpadded JWT payloads including '-' and '_'", () => {
    const payload = {
      sub: "user_123",
      note: ">>>???___---",
      "https://api.openai.com/profile": { email: "alice@example.com" },
    };
    const token = encodeBase64UrlJwt(payload);
    expect(token.split(".")[1]).toMatch(/[-_]/);
    expect(token.split(".")[1]).not.toContain("=");
    expect(decodeJwtPayload(token)).toEqual(payload);
    expect(decodeJwtPayload("not-a-jwt")).toBeUndefined();
    expect(decodeJwtPayload("a..c")).toBeUndefined();
    expect(decodeJwtPayload(123)).toBeUndefined();
  });

  it("extracts profile labels in priority order and ignores chatgpt_account_id", () => {
    const openaiJwt = encodeBase64UrlJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_secret_id", chatgpt_user_id: "u_999" },
      "https://api.openai.com/profile": { email: "codex-user@example.com", name: "Codex Name" },
      email: "fallback@example.com",
    });
    expect(extractOAuthAccountLabelFromCredential(makeOAuthCred(openaiJwt, "r", Date.now() + 60_000)))
      .toBe("codex-user@example.com");

    const accountIdOnly = encodeBase64UrlJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_only_no_email", chatgpt_user_id: "user_id_only" },
    });
    expect(extractOAuthAccountLabelFromCredential(makeOAuthCred(accountIdOnly, "r", Date.now() + 60_000)))
      .toBeUndefined();

    const oidcJwt = encodeBase64UrlJwt({ preferred_username: "octocat", name: "Octo Cat" });
    expect(extractOAuthAccountLabelFromCredential(makeOAuthCred(oidcJwt, "r", Date.now() + 60_000)))
      .toBe("octocat");

    const nameOnlyJwt = encodeBase64UrlJwt({ name: "Jane Doe" });
    expect(extractOAuthAccountLabelFromCredential(makeOAuthCred(nameOnlyJwt, "r", Date.now() + 60_000)))
      .toBe("Jane Doe");

    // Meta stores the OIDC identity token in credential.refresh.
    const metaRefreshJwt = encodeBase64UrlJwt({ email: "meta-user@example.com" });
    expect(extractOAuthAccountLabelFromCredential(makeOAuthCred("opaque-minted-key", metaRefreshJwt, Date.now() + 60_000)))
      .toBe("meta-user@example.com");
  });

  it("rejects control chars, bearer strings, raw JWTs, secrets, and oversized values", () => {
    expect(sanitizeOAuthAccountLabel("  alice@example.com  ")).toBe("alice@example.com");
    expect(sanitizeOAuthAccountLabel("")).toBeUndefined();
    expect(sanitizeOAuthAccountLabel("bad\nname")).toBeUndefined();
    expect(sanitizeOAuthAccountLabel("Bearer abc.def.ghi")).toBeUndefined();
    expect(sanitizeOAuthAccountLabel("sk-proj-1234567890abcdefghijklmnop")).toBeUndefined();
    expect(sanitizeOAuthAccountLabel("gho_1234567890abcdefghijklmnop")).toBeUndefined();
    expect(sanitizeOAuthAccountLabel(encodeBase64UrlJwt({ email: "x@y.z" }))).toBeUndefined();
    expect(sanitizeOAuthAccountLabel("a".repeat(129))).toBeUndefined();
  });
});

describe("fetchOAuthAccountLabel endpoints", () => {
  it("fetches OpenAI userinfo with redirect:error and falls back to ChatGPT /me for openai-codex", async () => {
    const cred = makeOAuthCred("opaque-openai-access", "refresh", Date.now() + 60_000, { accountId: "acct-1" });
    upstream.mockImplementationOnce(async (req) => {
      expect(req.url).toBe("https://auth.openai.com/api/accounts/oauth/userinfo");
      expect(req.redirect).toBe("error");
      expect(req.headers.get("authorization")).toBe("Bearer opaque-openai-access");
      return Response.json({ email: "openai-ui@example.com" });
    });
    expect(await fetchOAuthAccountLabel("openai", cred)).toBe("openai-ui@example.com");

    upstream
      .mockImplementationOnce(async (req) => {
        expect(req.url).toBe("https://auth.openai.com/api/accounts/oauth/userinfo");
        return new Response("nope", { status: 403 });
      })
      .mockImplementationOnce(async (req) => {
        expect(req.url).toBe("https://chatgpt.com/backend-api/me");
        expect(req.redirect).toBe("error");
        expect(req.headers.get("authorization")).toBe("Bearer opaque-openai-access");
        expect(req.headers.get("ChatGPT-Account-Id")).toBe("acct-1");
        expect(req.headers.get("originator")).toBe("pi");
        return Response.json({ email: "codex-me@example.com" });
      });
    expect(await fetchOAuthAccountLabel("openai-codex", cred)).toBe("codex-me@example.com");
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("fetches Anthropic, GitHub Copilot (including enterprise validation), and xAI profiles", async () => {
    const anth = makeOAuthCred("anth-access", "anth-refresh", Date.now() + 60_000);
    upstream.mockImplementationOnce(async (req) => {
      expect(req.url).toBe("https://api.anthropic.com/api/oauth/profile");
      expect(req.redirect).toBe("error");
      expect(req.headers.get("authorization")).toBe("Bearer anth-access");
      expect(req.headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
      return Response.json({ account: { email: "claude@example.com" } });
    });
    expect(await fetchOAuthAccountLabel("anthropic", anth)).toBe("claude@example.com");

    // GitHub Copilot must send credential.refresh (GitHub OAuth token), not credential.access.
    const gh = makeOAuthCred("copilot-proxy-token", "github-oauth-token", Date.now() + 60_000);
    upstream.mockImplementationOnce(async (req) => {
      expect(req.url).toBe("https://api.github.com/user");
      expect(req.redirect).toBe("error");
      expect(req.headers.get("authorization")).toBe("Bearer github-oauth-token");
      expect(req.headers.get("accept")).toBe("application/vnd.github+json");
      expect(req.headers.get("user-agent")).toBe("GitHubCopilotChat/0.35.0");
      return Response.json({ login: "octo-dev", name: "Octo Developer" });
    });
    expect(await fetchOAuthAccountLabel("github-copilot", gh)).toBe("octo-dev");

    const ghEnt = makeOAuthCred("copilot-proxy-token", "github-ent-token", Date.now() + 60_000, { enterpriseUrl: "https://ghe.example.com" });
    upstream.mockImplementationOnce(async (req) => {
      expect(req.url).toBe("https://api.ghe.example.com/user");
      return Response.json({ login: "ent-user" });
    });
    expect(await fetchOAuthAccountLabel("github-copilot", ghEnt)).toBe("ent-user");

    const badEnt = makeOAuthCred("copilot-proxy-token", "github-ent-token", Date.now() + 60_000, { enterpriseUrl: "https://evil.example.com/path" });
    expect(await fetchOAuthAccountLabel("github-copilot", badEnt)).toBeUndefined();

    const xai = makeOAuthCred("xai-access", "xai-refresh", Date.now() + 60_000);
    upstream.mockImplementationOnce(async (req) => {
      expect(req.url).toBe("https://auth.x.ai/oauth2/userinfo");
      expect(req.redirect).toBe("error");
      expect(req.headers.get("authorization")).toBe("Bearer xai-access");
      return Response.json({ email: "grok@example.com" });
    });
    expect(await fetchOAuthAccountLabel("xai", xai)).toBe("grok@example.com");
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  it("handles redirects, HTTP errors, oversized responses, and invalid JSON gracefully", async () => {
    const cred = makeOAuthCred("opaque-xai", "r", Date.now() + 60_000);
    upstream
      .mockRejectedValueOnce(new TypeError("unexpected redirect"))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(new Response("x".repeat(70 * 1024), { status: 200 }))
      .mockResolvedValueOnce(new Response("{not-json", { status: 200 }));
    for (let i = 0; i < 4; i++) {
      expect(await fetchOAuthAccountLabel("xai", cred)).toBeUndefined();
    }
  });
});

describe("KuloProviderManager OAuth account identity lifecycle", () => {
  it("persists kuloAccountLabel across token rotation and offline restart without network calls", async () => {
    const stateDir = useTempDir("kulo-oauth-id-persist-");
    const pm = new KuloProviderManager({ stateDir });
    const jwt = encodeBase64UrlJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-a" },
      "https://api.openai.com/profile": { email: "persist@example.com" },
    });
    stubLogin(pm, () => makeOAuthCred(jwt, "ref-1", Date.now() + 3_600_000, { accountId: "acct-a" }));
    upstream.mockImplementation(async (req) => {
      if (req.url.includes("chatgpt.com/backend-api/codex/models")) {
        return Response.json({ models: [{ slug: "gpt-5.6", visibility: "list" }] });
      }
      throw new Error(`Unexpected request: ${req.url}`);
    });
    const session = await pm.startOAuthLogin("openai-codex", "Kulo", { create: true, name: "Main" });
    expect(session.status).toBe("completed");
    expect((await pm.getProviderCatalogItem(session.providerId)).oauthAccountLabel).toBe("persist@example.com");
    expect(upstream).toHaveBeenCalledTimes(1);

    // Refresh returns an opaque rotated token without profile claims — label must persist.
    const oauth = pm.models.getProvider(session.providerId)!.auth.oauth!;
    await pm.credentials.modify(session.providerId, async (cur) => ({ ...cur!, expires: 1 }));
    vi.spyOn(oauth, "refresh").mockResolvedValue(
      makeOAuthCred("opaque-rotated", "ref-2", Date.now() + 3_600_000, { accountId: "acct-a" }),
    );
    expect((await pm.models.getAuth(session.providerId))?.auth.apiKey).toBe("opaque-rotated");

    upstream.mockReset();
    const restarted = new KuloProviderManager({ stateDir });
    await restarted.restoreOfflineCache();
    expect(upstream).not.toHaveBeenCalled();
    expect((await restarted.getProviderCatalogItem(session.providerId)).oauthAccountLabel).toBe("persist@example.com");
  });

  it("overwrites label on reauthorization and clears stale label when new lookup fails", async () => {
    const stateDir = useTempDir("kulo-oauth-id-reauth-");
    const pm = new KuloProviderManager({ stateDir });
    let next = makeOAuthCred("anth-1", "r1", Date.now() + 3_600_000);
    stubLogin(pm, () => next);
    upstream
      .mockResolvedValueOnce(Response.json({ account: { email: "first@example.com" } }))
      .mockResolvedValueOnce(Response.json({ account: { email: "second@example.com" } }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));

    expect((await pm.startOAuthLogin("anthropic")).status).toBe("completed");
    expect((await pm.getProviderCatalogItem("anthropic")).oauthAccountLabel).toBe("first@example.com");

    next = makeOAuthCred("anth-2", "r2", Date.now() + 3_600_000);
    expect((await pm.startOAuthLogin("anthropic")).status).toBe("completed");
    expect((await pm.getProviderCatalogItem("anthropic")).oauthAccountLabel).toBe("second@example.com");

    next = makeOAuthCred("anth-3", "r3", Date.now() + 3_600_000);
    expect((await pm.startOAuthLogin("anthropic")).status).toBe("completed");
    expect((await pm.getProviderCatalogItem("anthropic")).oauthAccountLabel).toBeUndefined();
  });

  it("backfills upgraded OAuth credentials once on listCatalog and retries on explicit refreshProvider", async () => {
    const stateDir = useTempDir("kulo-oauth-id-backfill-");
    const pm = new KuloProviderManager({ stateDir });
    await pm.credentials.modify("openai", async () =>
      makeOAuthCred("opaque-upgraded", "ref-up", Date.now() + 3_600_000),
    );
    await pm.restoreOfflineCache();
    expect(upstream).not.toHaveBeenCalled();

    let profileCalls = 0;
    upstream.mockImplementation(async (req) => {
      if (req.url === "https://auth.openai.com/api/accounts/oauth/userinfo") {
        profileCalls++;
        return profileCalls === 1
          ? new Response("temp-err", { status: 503 })
          : Response.json({ email: "backfilled@example.com" });
      }
      if (req.url === "https://api.openai.com/v1/models") {
        return Response.json({ models: [{ slug: "gpt-5.6", visibility: "list" }] });
      }
      throw new Error(`Unexpected request: ${req.url}`);
    });

    const first = await pm.listCatalog();
    expect(first.find((p) => p.id === "openai")?.oauthAccountLabel).toBeUndefined();
    expect(profileCalls).toBe(1);

    // Second listCatalog must not storm the failed profile endpoint.
    await pm.listCatalog();
    expect(profileCalls).toBe(1);

    // Explicit refresh retries missing label and persists it.
    const refreshed = await pm.refreshProvider("openai");
    expect(refreshed.oauthAccountLabel).toBe("backfilled@example.com");
    expect(profileCalls).toBe(2);
  });
});
