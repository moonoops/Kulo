import type { IncomingMessage, ServerResponse } from "node:http";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { readRawBody } from "../core/http-router.js";
import { compact, isRecord } from "../core/validation.js";
import type { KuloHub } from "../hub.js";
import { checkGrokCdpUrl } from "../provider-connections.js";
import type { SyntheticBridgeRequest, SyntheticBridgeResponse } from "../remote-agents/ingress-client.js";
import type { PersonalBridgeManager } from "../remote-agents/personal-bridge.js";
import type { PersonalBridgeOAuthManager } from "../remote-agents/personal-bridge-oauth.js";
import { hasPersonalAccess } from "./authority.js";
import {
  assertHttpSameOrigin,
  createHubRouter,
  decodeUriParam,
  encodeDispositionFilename,
  optBool,
  optStr,
  qStr,
  reqStr,
  runHubRouter,
  writeResponse,
  type HubHttpRouteContext,
} from "./context.js";
import { sendJson } from "./static-assets.js";

const BRIDGE_PREFIX = P.PERSONAL_BRIDGE_BASE_PATH;
const MAX_BRIDGE_BODY_BYTES = 1024 * 1024;
const VAULT_REF_RE = /^(?:remote-agent|remote-bridge):[A-Za-z0-9:._-]{1,180}$/;

export interface PersonalBridgeHttpDeps {
  bridge: PersonalBridgeManager;
  oauth?: PersonalBridgeOAuthManager;
  publicBaseUrl?: () => string | undefined;
  redact: (text: string) => string;
  isClosing?: () => boolean;
}

const ACCOUNT_PREFIX_RE = /^\/a\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})(\/.*)$/;

function stripAccountPrefix(pathname: string): { accountId?: string; innerPath: string } {
  const m = ACCOUNT_PREFIX_RE.exec(pathname);
  if (!m) return { innerPath: pathname };
  return { accountId: decodeURIComponent(m[1]!), innerPath: m[2]! };
}

function normalizeHeaders(raw: IncomingMessage["headers"]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function jsonBuf(status: number, payload: unknown): SyntheticBridgeResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
    body: Buffer.from(JSON.stringify(payload), "utf8"),
  };
}

/**
 * Isolated Personal Bridge dispatcher shared by direct HTTP (`/_bridge/personal/*`)
 * and outbound `@kulo/bridge-relay` WSS tunnel frames. Never exposes `/api/*` or management endpoints.
 */
export async function dispatchPersonalBridgeSyntheticRequest(
  req: SyntheticBridgeRequest,
  deps: PersonalBridgeHttpDeps,
): Promise<SyntheticBridgeResponse> {
  if (deps.isClosing?.()) return jsonBuf(503, { error: "Bridge closing" });
  const parsed = URL.parse(req.subpath, "http://bridge.local");
  if (!parsed) return jsonBuf(400, { error: "Invalid bridge path" });
  const subpath = parsed.pathname;
  const method = req.method.toUpperCase();
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;

  const { accountId: scopedAccountId, innerPath } = stripAccountPrefix(subpath);
  const publicBase = deps.publicBaseUrl?.()?.replace(/\/+$/, "") || `https://bridge.local${BRIDGE_PREFIX}`;

  try {
    if (deps.oauth) {
      if ((innerPath === "/.well-known/oauth-protected-resource" || innerPath === "/.well-known/oauth-protected-resource/mcp") && method === "GET") {
        return deps.oauth.protectedResourceMetadata(publicBase, scopedAccountId);
      }
      if (innerPath === "/.well-known/oauth-authorization-server" && method === "GET") {
        return deps.oauth.authorizationServerMetadata(publicBase, scopedAccountId);
      }
      if (innerPath === "/oauth/register") {
        if (method !== "POST") return jsonBuf(405, { error: "Method Not Allowed" });
        return await deps.oauth.handleRegister(req.body);
      }
      if (innerPath === "/oauth/authorize") {
        if (method === "GET") return await deps.oauth.handleAuthorizeGet(parsed.searchParams, publicBase, scopedAccountId);
        if (method === "POST") return await deps.oauth.handleAuthorizePost(req.body, headers["content-type"], scopedAccountId);
        return jsonBuf(405, { error: "Method Not Allowed" });
      }
      if (innerPath === "/oauth/token") {
        if (method !== "POST") return jsonBuf(405, { error: "Method Not Allowed" });
        return await deps.oauth.handleToken(req.body, headers, scopedAccountId);
      }
    }

    if (innerPath === "/mcp") {
      const authAccount = async () => {
        if (deps.oauth) {
          const hit = await deps.oauth.authenticateBearer(headers.authorization, scopedAccountId);
          if (hit) {
            const acc = await deps.bridge.getStoredAccount(hit.accountId);
            if (acc) return acc;
          }
        }
        const acc = await deps.bridge.authenticateBearer(headers.authorization);
        if (scopedAccountId && acc.accountId !== scopedAccountId) {
          throw new KuloHttpError(403, "bridge_account_mismatch", "令牌不属于当前助理端点。");
        }
        return acc;
      };
      if (method === "OPTIONS") {
        return {
          status: 204,
          headers: { "cache-control": "no-store", allow: "GET, POST, DELETE, OPTIONS" },
          body: Buffer.alloc(0),
        };
      }
      if (method === "GET") {
        await authAccount();
        if ((headers.accept ?? "").toLowerCase().includes("text/event-stream")) {
          return {
            status: 405,
            headers: {
              "cache-control": "no-store",
              allow: "POST, DELETE, OPTIONS",
              "referrer-policy": "no-referrer",
              "x-content-type-options": "nosniff",
            },
            body: Buffer.alloc(0),
          };
        }
        return jsonBuf(200, { ok: true, protocol: "mcp-streamable-http", events: true });
      }
      if (method === "DELETE") {
        await authAccount();
        return jsonBuf(200, { ok: true });
      }
      if (method !== "POST") return jsonBuf(405, { error: "Method Not Allowed" });
      const account = await authAccount();
      let body: unknown;
      try {
        body = JSON.parse(req.body.toString("utf8") || "{}");
      } catch {
        return jsonBuf(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      const reply = await deps.bridge.handleMcpJsonRpc(account, body);
      if (reply === null) {
        return {
          status: 202,
          headers: {
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
          },
          body: Buffer.alloc(0),
        };
      }
      return jsonBuf(200, reply);
    }

    const whMatch = /^\/webhook\/([a-z0-9_-]{1,64})$/i.exec(subpath);
    if (whMatch) {
      if (method !== "POST") return jsonBuf(405, { error: "Method Not Allowed" });
      const result = await deps.bridge.handleProviderWebhook(whMatch[1]!, req.body.toString("utf8"), headers);
      return jsonBuf(200, result);
    }

    const artMatch = /^\/artifacts\/([A-Za-z0-9_-]{8,1024}\.[A-Za-z0-9_-]{16,128})$/.exec(subpath);
    if (artMatch) {
      if (method !== "GET" && method !== "HEAD") return jsonBuf(405, { error: "Method Not Allowed" });
      const file = await deps.bridge.resolveSignedArtifact(artMatch[1]!);
      return {
        status: 200,
        headers: {
          "content-type": file.mimeType || "application/octet-stream",
          "content-disposition": `attachment; filename*=UTF-8''${encodeDispositionFilename(file.name)}`,
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        },
        body: method === "HEAD" ? Buffer.alloc(0) : file.bytes,
      };
    }

    return jsonBuf(404, { error: "Bridge route not found" });
  } catch (err) {
    const status = err instanceof KuloHttpError ? err.status : 500;
    const code = err instanceof KuloHttpError ? err.code : "bridge_error";
    const msg = deps.redact(err instanceof Error ? err.message : "Personal bridge error");
    const base = jsonBuf(status, { error: msg, code });
    if (status === 401 && innerPath === "/mcp" && deps.oauth) {
      base.headers["www-authenticate"] = deps.oauth.wwwAuthenticateHeader(publicBase, scopedAccountId);
    }
    return base;
  }
}

/**
 * Pre-auth HTTP route handler for `/_bridge/personal/*`.
 * Mounted strictly outside `/api/*` so cloud personal bots never touch Hub management auth.
 */
const DIRECT_ROOT_WK_RE = /^\/\.well-known\/(oauth-protected-resource|oauth-authorization-server)\/_bridge\/personal(\/a\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})?(?:\/mcp)?$/;

export async function handlePersonalBridgeRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl: URL,
  pathname: string,
  deps: PersonalBridgeHttpDeps,
): Promise<boolean> {
  let subpath: string | undefined;
  const wk = DIRECT_ROOT_WK_RE.exec(pathname);
  if (wk) {
    subpath = `${wk[2] ?? ""}/.well-known/${wk[1]}${parsedUrl.search}`;
  } else if (pathname === BRIDGE_PREFIX || pathname.startsWith(`${BRIDGE_PREFIX}/`)) {
    subpath = `${pathname.slice(BRIDGE_PREFIX.length) || "/"}${parsedUrl.search}`;
  } else {
    return false;
  }
  const method = (req.method ?? "GET").toUpperCase();
  let body: Buffer = Buffer.alloc(0);
  if (method !== "GET" && method !== "HEAD") {
    try {
      body = await readRawBody(req, MAX_BRIDGE_BODY_BYTES);
    } catch (err) {
      const status = err instanceof KuloHttpError ? err.status : 400;
      sendJson(res, status, { error: deps.redact(err instanceof Error ? err.message : "Invalid body") });
      return true;
    }
  }
  const normalized = normalizeHeaders(req.headers);
  const strHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(normalized)) if (v !== undefined) strHeaders[k] = v;
  const resp = await dispatchPersonalBridgeSyntheticRequest({ method, subpath, headers: strHeaders, body }, deps);
  writeResponse(res, resp.status, { ...resp.headers, "content-length": resp.body.byteLength }, resp.body);
  return true;
}

// --- Owner & Personal-Access Management API under `/api/remote-agents/*` ---

function assertOwnerControl(ctx: HubHttpRouteContext, mutation: boolean): void {
  if (mutation) assertHttpSameOrigin(ctx, { code: "remote_agent_origin_required", message: "请在 Kulo 中管理云端智能体配置。" });
  if (!ctx.authority.hasOwnerHubControl || ctx.authority.isSshPrincipal) {
    throw new KuloHttpError(403, "remote_agent_owner_required", "仅主人设备控制台可管理云端智能体与中继配置。");
  }
}

function assertPersonalBotAccess(ctx: HubHttpRouteContext, mutation: boolean): void {
  if (mutation) assertHttpSameOrigin(ctx, { code: "remote_agent_origin_required", message: "请在 Kulo 中管理个人助理配置。" });
  if (!hasPersonalAccess(ctx.authority) || ctx.authority.isSshPrincipal) {
    throw new KuloHttpError(403, "remote_agent_owner_required", "仅受信任的 Kulo 客户端可管理个人助理与中继配置。");
  }
}

const badReq = (msg: string) => () => new KuloHttpError(400, "invalid_remote_agent_request", msg);

function validateLocalCdpUrl(raw: string | undefined, kind: P.PersonalExternalAgentKind): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return checkGrokCdpUrl(trimmed, kind, (code, msg) => {
    throw new KuloHttpError(400, code, msg);
  });
}

const apiRouter = createHubRouter<HubHttpRouteContext>([
  ["GET", "/api/remote-agents/bridge", (c) => {
    assertOwnerControl(c, false);
    return c.hub.remoteAgents.getBridgeSnapshot();
  }],
  ["PUT", "/api/remote-agents/bridge/ingress", (c) => {
    assertPersonalBotAccess(c, true);
    if (c.body.relayUrl !== undefined || c.body.routeId !== undefined) {
      assertOwnerControl(c, true);
    }
    const mode = reqStr(c.body.mode, badReq("公网入口模式无效。"), 64);
    if (!P.isRemoteBridgeIngressMode(mode)) throw badReq("不支持的公网入口模式。")();
    return c.hub.remoteAgents.configureIngress(compact({
      mode,
      publicBaseUrl: optStr(c.body.publicBaseUrl, badReq("公网地址无效。")),
      relayUrl: optStr(c.body.relayUrl, badReq("中继地址无效。")),
      officialRelayOptIn: optBool(c.body.officialRelayOptIn, badReq("官方中继确认标志无效。")),
      routeId: optStr(c.body.routeId, badReq("路由标识无效。")),
    }));
  }, { keys: ["mode", "publicBaseUrl", "relayUrl", "officialRelayOptIn", "routeId"], err: badReq("公网入口参数无效。") }],
  ["POST", "/api/remote-agents/bridge/accounts", (c) => {
    assertOwnerControl(c, true);
    const accountId = reqStr(c.body.accountId, badReq("账号标识无效。"), 128);
    const agentKind = reqStr(c.body.agentKind, badReq("智能体类型无效。"), 64);
    if (!P.isPersonalExternalAgentKind(agentKind)) throw badReq("仅支持 GPT Dots / Grok Bot / Meta Muse / Gemini Agent 账号。")();
    const rawTier = optStr(c.body.privacyTier, badReq("隐私级别无效。"));
    if (rawTier && rawTier !== "public_safe" && rawTier !== "enterprise_safe") throw badReq("隐私级别无效。")();
    return c.hub.remoteAgents.upsertBridgeAccount(compact({
      accountId,
      agentKind,
      label: optStr(c.body.label, badReq("账号名称无效。")),
      enabled: optBool(c.body.enabled, badReq("启用开关无效。")),
      privacyTier: rawTier as P.RemoteAgentPrivacyTier | undefined,
      webhookUrl: optStr(c.body.webhookUrl, badReq("Webhook 地址无效。")),
      webhookSecret: optStr(c.body.webhookSecret, badReq("Webhook 密钥无效。")),
      rotateToken: optBool(c.body.rotateToken, badReq("轮换标志无效。")),
    }));
  }, {
    keys: ["accountId", "agentKind", "label", "enabled", "privacyTier", "webhookUrl", "webhookSecret", "rotateToken"],
    err: badReq("Personal Bridge 账号参数无效。"),
  }],
  ["DELETE", "/api/remote-agents/bridge/accounts/:accountId", async (c) => {
    assertOwnerControl(c, true);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    await c.hub.remoteAgents.deleteBridgeAccount(id);
    return { ok: true, accountId: id };
  }],
  ["POST", "/api/remote-agents/credentials", async (c) => {
    assertOwnerControl(c, true);
    const ref = reqStr(c.body.ref, badReq("凭据引用无效。"), 200).trim();
    if (!VAULT_REF_RE.test(ref)) throw badReq("凭据引用必须以 remote-agent: 或 remote-bridge: 开头。")();
    if (!isRecord(c.body.fields)) throw badReq("凭据字段必须是对象。")();
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.body.fields)) {
      if (typeof v !== "string" || !v.trim() || v.length > 8_192) throw badReq(`凭据字段 ${k} 无效。`)();
      fields[k] = v.trim();
    }
    if (!Object.keys(fields).length) throw badReq("至少需要提供一个凭据字段。")();
    await c.hub.remoteAgents.saveVaultCredential(ref, fields);
    return { ok: true, ref };
  }, { keys: ["ref", "fields"], err: badReq("云端凭据参数无效。") }],
  ["DELETE", "/api/remote-agents/credentials/:ref", async (c) => {
    assertOwnerControl(c, true);
    const ref = decodeUriParam(c.params.ref!, badReq("凭据引用无效。")).trim();
    if (!VAULT_REF_RE.test(ref)) throw badReq("凭据引用格式无效。")();
    await c.hub.remoteAgents.deleteVaultCredential(ref);
    return { ok: true, ref };
  }],
  ["POST", "/api/remote-agents/probe", (c) => {
    assertOwnerControl(c, true);
    if (!isRecord(c.body.binding)) throw badReq("缺少有效的智能体绑定配置。")();
    const modelId = optStr(c.body.modelId, badReq("模型标识无效。"));
    return c.hub.remoteAgents.probeBinding(c.body.binding as unknown as P.ExternalAgentBinding, modelId);
  }, { keys: ["binding", "modelId"], err: badReq("远端智能体探测参数无效。") }],
  ["GET", "/api/remote-agents/drivers", (c) => {
    assertOwnerControl(c, false);
    return { drivers: c.hub.remoteAgents.listRegisteredKinds() };
  }],
  ["GET", "/api/remote-agents/bots", (c) => {
    assertPersonalBotAccess(c, false);
    return c.hub.remoteAgents.getPersonalBotsSnapshot();
  }],
  ["POST", "/api/remote-agents/bots/connect", (c) => {
    assertPersonalBotAccess(c, true);
    const agentKind = reqStr(c.body.agentKind, badReq("请选择有效的个人助理类型。"), 64);
    if (!P.isPersonalExternalAgentKind(agentKind)) throw badReq("仅支持 GPT Dots / Grok Bot / Meta Muse / Gemini Agent。")();
    const rawTransport = optStr(c.body.transport, badReq("连接方式无效。"));
    if (rawTransport && rawTransport !== "remote_bridge" && rawTransport !== "local_cdp") throw badReq("连接方式无效。")();
    if (rawTransport === "local_cdp" || c.body.localCdpUrl !== undefined || c.body.localBotId !== undefined) {
      assertOwnerControl(c, true);
    }
    const localCdpUrl = validateLocalCdpUrl(optStr(c.body.localCdpUrl, badReq("本机调试地址无效。")), agentKind);
    return c.hub.remoteAgents.connectPersonalBot(compact({
      agentKind,
      accountId: optStr(c.body.accountId, badReq("账号标识无效。")),
      displayName: optStr(c.body.displayName, badReq("助理名称无效。")),
      bio: optStr(c.body.bio, badReq("助理简介无效。")),
      avatarUrl: optStr(c.body.avatarUrl, badReq("头像地址无效。")),
      enableOfficialRelay: optBool(c.body.enableOfficialRelay, badReq("中继开关无效。")),
      transport: rawTransport as P.PersonalBridgeTransport | undefined,
      localCdpUrl,
      localBotId: optStr(c.body.localBotId, badReq("本机 Bot 标识无效。")),
      ownerId: c.authority.principalId,
    }));
  }, {
    keys: ["agentKind", "accountId", "displayName", "bio", "avatarUrl", "enableOfficialRelay", "transport", "localCdpUrl", "localBotId"],
    err: badReq("添加个人助理参数无效。"),
  }],
  ["PATCH", "/api/remote-agents/bots/:accountId", (c) => {
    assertPersonalBotAccess(c, true);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    const rawTransport = optStr(c.body.transport, badReq("连接方式无效。"));
    if (rawTransport && rawTransport !== "remote_bridge" && rawTransport !== "local_cdp") throw badReq("连接方式无效。")();
    if (rawTransport === "local_cdp" || c.body.localCdpUrl !== undefined || c.body.localBotId !== undefined) {
      assertOwnerControl(c, true);
    }
    const localCdpUrl = validateLocalCdpUrl(optStr(c.body.localCdpUrl, badReq("本机调试地址无效。")), "grok-bot");
    const musePairingJson = optStr(c.body.musePairingJson, badReq("Muse pairing.json 无效。"));
    if (musePairingJson && musePairingJson.length > 16_384) throw badReq("Muse pairing.json 长度超出上限。")();
    const museSdkToken = optStr(c.body.museSdkToken, badReq("Muse SDK Token 无效。"));
    if (museSdkToken && museSdkToken.length > 256) throw badReq("Muse SDK Token 长度超出上限。")();
    const museSessionId = optStr(c.body.museSessionId, badReq("Muse 会话标识无效。"));
    if (museSessionId && museSessionId.length > 128) throw badReq("Muse 会话标识长度超出上限。")();
    return c.hub.remoteAgents.updatePersonalBot(id, compact({
      displayName: optStr(c.body.displayName, badReq("助理名称无效。")),
      bio: optStr(c.body.bio, badReq("助理简介无效。")),
      avatarUrl: optStr(c.body.avatarUrl, badReq("头像地址无效。")),
      enabled: optBool(c.body.enabled, badReq("启用开关无效。")),
      transport: rawTransport as P.PersonalBridgeTransport | undefined,
      localCdpUrl,
      localBotId: optStr(c.body.localBotId, badReq("本机 Bot 标识无效。")),
      webhookUrl: optStr(c.body.webhookUrl, badReq("Webhook 地址无效。")),
      webhookSecret: optStr(c.body.webhookSecret, badReq("Webhook 密钥无效。")),
      clearWebhook: optBool(c.body.clearWebhook, badReq("清除 Webhook 标志无效。")),
      musePairingJson,
      museSdkToken,
      museSessionId,
      clearMuseSdk: optBool(c.body.clearMuseSdk, badReq("清除 Muse SDK 标志无效。")),
      ownerId: c.authority.principalId,
    }));
  }, {
    keys: [
      "displayName", "bio", "avatarUrl", "enabled", "transport", "localCdpUrl", "localBotId",
      "webhookUrl", "webhookSecret", "clearWebhook",
      "musePairingJson", "museSdkToken", "museSessionId", "clearMuseSdk",
    ],
    err: badReq("更新个人助理参数无效。"),
  }],
  ["DELETE", "/api/remote-agents/bots/:accountId", async (c) => {
    assertPersonalBotAccess(c, true);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    await c.hub.remoteAgents.deleteBridgeAccount(id);
    return { ok: true, accountId: id };
  }],
  ["GET", "/api/remote-agents/bots/:accountId/muse-ble-pair", (c) => {
    assertPersonalBotAccess(c, false);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    return c.hub.remoteAgents.getMuseBlePairingStatus(id);
  }],
  ["POST", "/api/remote-agents/bots/:accountId/muse-ble-pair", (c) => {
    assertPersonalBotAccess(c, true);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    const sdkToken = optStr(c.body.sdkToken, badReq("Muse SDK Token 无效。"));
    if (sdkToken && sdkToken.length > 256) throw badReq("Muse SDK Token 长度超出上限。")();
    const rawMode = optStr(c.body.advertisementMode, badReq("蓝牙广播模式无效。"));
    if (rawMode && rawMode !== "name-only" && rawMode !== "name-and-service") throw badReq("蓝牙广播模式无效。")();
    return c.hub.remoteAgents.startMuseBlePairing(id, compact({
      sdkToken,
      advertisementMode: rawMode as P.MuseBleAdvertisementMode | undefined,
    }));
  }, { keys: ["sdkToken", "advertisementMode"], err: badReq("启动 Muse 蓝牙配对参数无效。") }],
  ["DELETE", "/api/remote-agents/bots/:accountId/muse-ble-pair", (c) => {
    assertPersonalBotAccess(c, true);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    return c.hub.remoteAgents.stopMuseBlePairing(id);
  }],
  ["GET", "/api/remote-agents/bots/:accountId/messages", async (c) => {
    assertPersonalBotAccess(c, false);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    const snap = await c.hub.remoteAgents.getPersonalBotsSnapshot();
    const bot = snap.bots.find((b) => b.accountId === id);
    if (!bot) throw new KuloHttpError(404, "bridge_account_not_found", "未找到该个人助理。");
    const messages = await c.hub.remoteAgents.chat.listMessages(id);
    return { bot, messages };
  }],
  ["POST", "/api/remote-agents/bots/:accountId/messages", async (c) => {
    assertPersonalBotAccess(c, true);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    const rawText = optStr(c.body.text, badReq("消息内容无效。")) ?? "";
    if (rawText.length > 12_000) throw badReq("消息内容超出长度上限。")();
    let attachmentIds: string[] | undefined;
    if (c.body.attachmentIds !== undefined) {
      if (!Array.isArray(c.body.attachmentIds) || c.body.attachmentIds.length > P.MUSE_SDK_MAX_IMAGES_PER_MESSAGE) {
        throw badReq(`附件数量无效（最多 ${P.MUSE_SDK_MAX_IMAGES_PER_MESSAGE} 张图片）。`)();
      }
      attachmentIds = c.body.attachmentIds.map((raw) => reqStr(raw, badReq("附件标识无效。"), 128).trim());
    }
    if (!rawText.trim() && (!attachmentIds || attachmentIds.length === 0)) {
      throw badReq("请输入要发送的消息内容。")();
    }
    // New clients send an independent read receipt. Older clients read on send.
    const markRead = qStr(c, "markRead");
    if (markRead !== undefined && markRead !== "true" && markRead !== "false") throw badReq("已读选项无效。")();
    const message = await c.hub.remoteAgents.sendPersonalBotMessage(
      id,
      rawText,
      markRead !== "false",
      undefined,
      { attachmentIds, ownerId: c.authority.principalId },
    );
    return { message };
  }, { keys: ["text", "attachmentIds"], err: badReq("消息参数无效。") }],
  ["POST", "/api/remote-agents/bots/:accountId/messages/:messageId/retry", async (c) => {
    assertPersonalBotAccess(c, true);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    const messageId = decodeUriParam(c.params.messageId!, badReq("消息标识无效。"));
    const message = await c.hub.remoteAgents.retryPersonalBotMessage(
      id,
      messageId,
      undefined,
      { ownerId: c.authority.principalId },
    );
    return { message };
  }],
  ["POST", "/api/remote-agents/bots/:accountId/read", async (c) => {
    assertPersonalBotAccess(c, true);
    const id = decodeUriParam(c.params.accountId!, badReq("账号标识无效。"));
    const through = c.body.throughMessageId === undefined ? undefined :
      reqStr(c.body.throughMessageId, badReq("已读消息标识无效。"), 128);
    const state = await c.hub.remoteAgents.chat.markRead(id, through);
    return { ok: true, accountId: id, ...(through === undefined ? {} : state) };
  }, { keys: ["throughMessageId"], err: badReq("已读参数无效。") }],
]);

export async function handleRemoteAgentApiRoutes(ctx: HubHttpRouteContext): Promise<boolean> {
  if (!ctx.pathname.startsWith("/api/remote-agents/")) return false;
  return runHubRouter(apiRouter, ctx);
}

export type RemoteAgentApiHubRef = Pick<KuloHub, "remoteAgents">;
