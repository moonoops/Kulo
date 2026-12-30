import type { IncomingMessage } from "node:http";
import * as P from "@kulo/protocol";
import type { ApnsPushRuntime } from "../apns-runtime.js";
import { ApnsStoreError } from "../apns-store.js";
import type { CloudP2pCoordinator } from "../cloud-p2p-coordinator.js";
import { CloudP2pStoreError } from "../cloud-p2p-coordinator.js";
import type { HttpMethod } from "../core/http-router.js";
import { DeviceConnectionError } from "../device-helpers.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import type { PushPrivacyPort } from "../push-privacy.js";
import { consumeApprovalRef } from "../push-ticket-authorization.js";
import type { PushChannelsRuntime } from "../push-channels-runtime.js";
import { PushChannelStoreError } from "../push-channels-runtime.js";
import { isDesktopOwnerAuth } from "./authority.js";
import {
  createHubRouter, decodeUriParam, isJsonSyntaxError, jsonResponse, noStore,
  parseSchema, runHubRouter, type HubHttpRouteContext, type HubRouteCtx, type HubRouterBase, type HubRouterHandle, type RouteRow,
} from "./context.js";

type BasePushCtx = Pick<HubHttpRouteContext, "req" | "res" | "authority" | "pathname" | "parsedUrl" | "readJsonObject" | "sendJson">;
export type CloudP2pRouteContext = BasePushCtx;
export type PushChannelRouteContext = BasePushCtx;
export interface ApnsRouteDeps {
  runtime: Pick<ApnsPushRuntime, "store" | "ready" | "reloadFromDisk" | "isDeviceOnline" | "isDeviceActivelyForeground" | "sendTestPush"> &
    Partial<Pick<ApnsPushRuntime, "getDeviceRouteLabel" | "onPushRegistrationRemoved" | "setWorkspaceReplySupport" | "setReadPositionSupport">>;
  requireMobileConnector(req: IncomingMessage): void;
  mobileTestRequests: Map<string, number>;
  onConfigUpdated?(): void | Promise<void>;
}
export interface CloudP2pRouteDeps {
  coordinator: Pick<CloudP2pCoordinator, "store" | "ready" | "reloadFromDisk" | "getView" | "setEnabled" | "issueVoucher" | "saveMobileGrant">;
  requireMobileConnector(req: IncomingMessage): void;
}
export interface PushChannelRouteDeps {
  runtime: Pick<PushChannelsRuntime, "store" | "ready" | "reloadFromDisk" | "sendTest" | "sendTestPreview" | "onChannelDeleted" | "beginTelegram" | "confirmTelegram">;
  assertOwnerAccess(ctx: PushChannelRouteContext): void;
  canManagePushCredentials(ctx: PushChannelRouteContext): boolean;
}

const MAX_BYTES = 16 * 1024;
const PUBLIC_CHANNELS = P.PushChannelViewSchema.array();
const devErr = (msg: string, status: number, code: string) => new DeviceConnectionError(msg, status, code);

export async function handleLiveApproval(ctx: HubHttpRouteContext, devices: DeviceInterconnectionManager, privacy: PushPrivacyPort) {
  if (ctx.pathname !== "/api/live/approval" || ctx.req.method !== "POST") return false;
  noStore(ctx.res);
  const body = await ctx.readJsonObject(ctx.req, 1024);
  const a = ctx.requestAuthority?.(ctx.req, ctx.parsedUrl);
  if (!a?.isTrustedMobilePeer || !a.isVerifiedMobileConnector || a.authSource !== "bearer" || ctx.parsedUrl.search ||
      !a.principalId || a.principalId !== ctx.authority.principalId || !devices.androidApprovalGeneration(a.principalId)) {
    throw devErr("请通过已配对的 Android 设备确认。", 403, "mobile_tls_required");
  }
  const { approvalRef, decision } = body;
  if (Object.keys(body).length !== 2 || typeof approvalRef !== "string" || !/^[0-9a-f-]{36}$/.test(approvalRef)
      || (decision !== "allow_once" && decision !== "reject_once")) throw devErr("确认参数无效。", 400, "invalid_approval");
  const receipt = await consumeApprovalRef(ctx.hub, devices, a.principalId, approvalRef, decision, privacy);
  ctx.sendJson(ctx.res, 200, receipt);
  return true;
}

export function assertDesktopOrHostOwner({ authority: a, parsedUrl }: BasePushCtx): void {
  if (!isDesktopOwnerAuth(a, parsedUrl)) throw devErr("请使用受信任的桌面端或主机管理推送。", 403, "device_owner_control_required");
}

const pushGuard = (ctx: BasePushCtx, owner: boolean, requireMobile?: (req: IncomingMessage) => void, secureMsg?: string): boolean => {
  if (owner) assertDesktopOrHostOwner(ctx);
  else {
    requireMobile!(ctx.req);
    const { authority: a, parsedUrl } = ctx;
    if (!a.isVerifiedMobileConnector || !a.isTrustedMobilePeer || a.authSource !== "bearer" || a.isSshPrincipal || parsedUrl.searchParams.has("token")) {
      throw devErr("请通过已配对移动设备的安全连接访问。", 403, "mobile_tls_required");
    }
  }
  const canManage = owner && ctx.authority.hasSecureOwnerTransport;
  if (owner && ctx.req.method !== "GET" && secureMsg && !canManage) throw devErr(secureMsg, 403, "apns_secure_transport_required");
  return canManage;
};

async function runGroup<T extends BasePushCtx & HubRouterBase>(
  ctx: BasePushCtx, re: RegExp, router: HubRouterHandle<T>,
  Err: new (...a: never[]) => { status: number; code: string; message: string }, makeCtx: (id: string) => T,
): Promise<boolean> {
  if (!re.test(ctx.pathname)) return false;
  noStore(ctx.res);
  if (!ctx.authority.principalId) throw devErr("请使用有效的认证凭据。", 401, "unauthorized");
  try {
    return await runHubRouter(router, makeCtx(ctx.authority.principalId));
  } catch (error) {
    if (!(error instanceof Err)) throw error;
    ctx.sendJson(ctx.res, error.status, { code: error.code, error: error.message });
    return true;
  }
}

function decodePushId(raw: string, ok: (id: string) => boolean, code: string, msg: string): string {
  const id = decodeUriParam(raw, () => devErr(msg, 400, code));
  if (!ok(id)) throw devErr(msg, 400, code);
  return id;
}

async function readPushBody(
  ctx: BasePushCtx, ready: Promise<unknown>, largeCode: string, largeMsg: string,
  opts: { skipGet?: boolean; empty?: boolean; badBody?: () => Error } = {},
) {
  const large = () => devErr(largeMsg, 413, largeCode);
  if (Number(ctx.req.headers["content-length"]) > MAX_BYTES) throw large();
  let body: Record<string, unknown> = {};
  if (!opts.skipGet || ctx.req.method !== "GET") {
    try {
      body = await ctx.readJsonObject(ctx.req, MAX_BYTES);
    } catch (error) {
      if (!opts.badBody) throw error;
      const st = error && typeof error === "object" && "status" in error ? error.status : undefined;
      if (st === 413) throw large();
      if (st === 400 || isJsonSyntaxError(error)) throw opts.badBody();
      throw error;
    }
  }
  if (opts.empty && Object.keys(body).length) throw opts.badBody!();
  await ready;
  return body;
}

type ApnsCtx = BasePushCtx & { deps: ApnsRouteDeps; deviceId: string };
const apnsBad = () => devErr("推送请求参数无效。", 400, "invalid_apns_request");
const apnsView = (rt: ApnsRouteDeps["runtime"], canManage: boolean) => P.ApnsPushConfigViewSchema.parse(
  rt.store.getConfigView(canManage, (id) => ({ online: rt.isDeviceOnline(id), foreground: rt.isDeviceActivelyForeground(id) }), rt.getDeviceRouteLabel?.bind(rt)),
);
const pushRoute = (rt: ApnsRouteDeps["runtime"], id: string) => rt.getDeviceRouteLabel?.(id) === "pushRelay" ? ("pushRelay" as const) : ("none" as const);
const apns = (
  method: HttpMethod, p: string | RegExp, ownerOpt: boolean | ((c: ApnsCtx) => boolean),
  run: (c: HubRouteCtx<ApnsCtx>, s: { rt: ApnsRouteDeps["runtime"]; body: Record<string, unknown>; canManage: boolean; owner: boolean }) => unknown,
): RouteRow<ApnsCtx> => [method, p, async (c) => {
  const owner = typeof ownerOpt === "function" ? ownerOpt(c) : ownerOpt;
  const canManage = pushGuard(c, owner, c.deps.requireMobileConnector, "请在主机上或通过加密连接管理推送密钥。");
  const body = await readPushBody(c, c.deps.runtime.ready, "apns_request_too_large", "推送请求超过大小限制。");
  return run(c, { rt: c.deps.runtime, body, canManage, owner });
}];

const MP = "/api/mobile/push", P2P = "/api/mobile/cloud/p2p", CH = "/api/push/channels";
const apnsRouter = createHubRouter<ApnsCtx>([
  apns("GET", `${MP}/config`, true, async (_c, { rt, canManage }) => {
    if (!rt.store.getConfigView(canManage).vaultAvailable) await rt.reloadFromDisk();
    return apnsView(rt, canManage);
  }),
  apns("PUT", `${MP}/config`, true, async (c, { rt, body, canManage }) => {
    await rt.store.saveConfig(parseSchema(P.ApnsPushConfigV2UpdateRequestSchema, body, apnsBad));
    await c.deps.onConfigUpdated?.();
    return apnsView(rt, canManage);
  }),
  apns("DELETE", /^\/api\/mobile\/push\/devices\/([^/]*)$/, true, async (c, { rt, canManage }) => {
    const id = decodePushId(c.match![1]!, (v) => P.ApnsRouteIdSchema.safeParse(v).success, "invalid_apns_request", "设备编号无效。");
    await rt.store.removeDevice(id);
    rt.onPushRegistrationRemoved?.(id);
    return apnsView(rt, canManage);
  }),
  apns("POST", `${MP}/register`, false, async (c, { rt, body }) => {
    const v2 = c.req.headers["x-kulo-push-protocol"] === "2" || ["pushRelay", "e2ee", "resetE2ee"].some((k) => Object.hasOwn(body, k));
    const input = parseSchema(v2 ? P.MobilePushRegisterV2WireRequestSchema : P.MobilePushRegisterWireRequestSchema, body, apnsBad);
    const result = P.MobilePushRegisterResponseSchema.parse(await rt.store.registerDevice(c.deviceId, input, { protocolVersion: v2 ? 2 : 1 }, v2 ? () => pushRoute(rt, c.deviceId) : undefined));
    rt.setWorkspaceReplySupport?.(c.deviceId, v2 && c.parsedUrl.searchParams.get("workspaceReplies") === "1");
    rt.setReadPositionSupport?.(c.deviceId, v2 && c.parsedUrl.searchParams.get("readPositions") === "1");
    return result;
  }),
  apns("DELETE", `${MP}/register`, false, async (c, { rt }) => {
    await rt.store.removeDevice(c.deviceId);
    rt.onPushRegistrationRemoved?.(c.deviceId);
    return { ok: true };
  }),
  apns("GET", `${MP}/status`, false, (c, { rt }) => {
    const v2 = c.req.headers["x-kulo-push-protocol"] === "2";
    const status = P.MobilePushStatusViewSchema.parse(rt.store.getStatus(c.deviceId, { protocolVersion: v2 ? 2 : 1, activeRoute: v2 ? pushRoute(rt, c.deviceId) : undefined }));
    rt.setWorkspaceReplySupport?.(c.deviceId, v2 && c.parsedUrl.searchParams.get("workspaceReplies") === "1");
    rt.setReadPositionSupport?.(c.deviceId, v2 && c.parsedUrl.searchParams.get("readPositions") === "1");
    return status;
  }),
  apns("POST", `${MP}/test`, (c) => !c.authority.isMobilePrincipal, async (c, { rt, body, owner }) => {
    const input = parseSchema(P.ApnsTestPushRequestSchema, body, apnsBad);
    if (!owner) {
      input.deviceId = c.deviceId;
      const reqs = c.deps.mobileTestRequests;
      const now = Date.now();
      if ((reqs.get(c.deviceId) ?? 0) > now) throw devErr("请在十秒后再发送测试推送。", 429, "push_test_rate_limited");
      const expiry = now + 10_000;
      reqs.set(c.deviceId, expiry);
      setTimeout(() => { if (reqs.get(c.deviceId) === expiry) reqs.delete(c.deviceId); }, 10_000).unref();
    }
    return P.ApnsTestPushResponseSchema.parse(await rt.sendTestPush(input));
  }),
  apns("POST", `${MP}/live-activity`, false, async (c, { rt, body }) => {
    await rt.store.registerLiveActivity(c.deviceId, parseSchema(P.MobileLiveActivityRegisterRequestSchema, body, apnsBad));
    return { ok: true };
  }),
  apns("DELETE", /^\/api\/mobile\/push\/live-activity\/([^/]+)$/, false, async (c, { rt }) => {
    await rt.store.removeLiveActivity(c.deviceId, decodePushId(c.match![1]!, (v) => P.ApnsRouteIdSchema.safeParse(v).success, "invalid_apns_request", "任务编号无效。"));
    return { ok: true };
  }),
], { allow405: true });

export const handleApnsRoutes = (ctx: BasePushCtx, deps: ApnsRouteDeps): Promise<boolean> =>
  runGroup(ctx, /^\/api\/mobile\/push\/(?:config|register|status|test|live-activity(?:\/[^/]+)?|devices\/[^/]*)$/, apnsRouter, ApnsStoreError, (deviceId) => ({ ...ctx, deps, deviceId }));

type CloudP2pCtx = BasePushCtx & { deps: CloudP2pRouteDeps; deviceId: string };
const p2pBad = (msg: string) => () => devErr(msg, 400, "invalid_cloud_p2p_request");
const p2p = (
  method: HttpMethod, p: string, owner: boolean,
  run: (c: HubRouteCtx<CloudP2pCtx>, coord: CloudP2pRouteDeps["coordinator"], body: Record<string, unknown>) => unknown,
): RouteRow<CloudP2pCtx> => [method, p, async (c) => {
  pushGuard(c, owner, c.deps.requireMobileConnector, "请在主机上或通过加密连接管理官方服务配置。");
  return run(c, c.deps.coordinator, await readPushBody(c, c.deps.coordinator.ready, "cloud_p2p_request_too_large", "请求超过大小限制。", { skipGet: true }));
}];

const cloudP2pRouter = createHubRouter<CloudP2pCtx>([
  p2p("GET", `${P2P}/config`, true, async (c, coord) => {
    if (!coord.store.vaultAvailable) await coord.reloadFromDisk();
    return P.CloudP2pViewSchema.parse(coord.getView(c.authority.hasSecureOwnerTransport));
  }),
  p2p("PUT", `${P2P}/config`, true, async (_c, coord, body) =>
    P.CloudP2pViewSchema.parse(await coord.setEnabled(parseSchema(P.CloudP2pConfigUpdateRequestSchema, body, p2pBad("P2P 远程直连配置无效。")).enabled))),
  p2p("POST", `${P2P}/voucher`, false, async (c, coord) => P.MobileCloudP2pVoucherResponseSchema.parse(await coord.issueVoucher(c.deviceId))),
  p2p("POST", `${P2P}/grant`, false, async (c, coord, body) =>
    P.MobileCloudP2pGrantResponseSchema.parse(await coord.saveMobileGrant(c.deviceId, parseSchema(P.MobileCloudP2pGrantRequestSchema, body, p2pBad("P2P 凭证参数无效。"))))),
], { allow405: true });

export const handleCloudP2pRoutes = (ctx: CloudP2pRouteContext, deps: CloudP2pRouteDeps): Promise<boolean> =>
  runGroup(ctx, /^\/api\/mobile\/cloud\/p2p\/(?:config|voucher|grant)$/, cloudP2pRouter, CloudP2pStoreError, (deviceId) => ({ ...ctx, deps, deviceId }));

type ChannelCtx = PushChannelRouteContext & { deps: PushChannelRouteDeps };
const chBad = () => new PushChannelStoreError(400, "invalid_push_channel", "推送通道参数无效。");
const chRespBad = () => devErr("推送通道返回的数据无效。", 500, "invalid_push_channel_response");

function channelWithSecret(result: { channel: P.PushChannelView; signingSecret?: string }, rotating = false) {
  const channel = parseSchema(P.PushChannelViewSchema, result.channel, chRespBad);
  if (channel.type !== "webhook" && !rotating) return { channel };
  if (channel.type !== "webhook" || typeof result.signingSecret !== "string" || !result.signingSecret) throw chRespBad();
  return { channel, signingSecret: result.signingSecret };
}

const ch = (
  method: HttpMethod, p: string | RegExp, write: boolean, empty: boolean,
  run: (c: HubRouteCtx<ChannelCtx>, s: { rt: PushChannelRouteDeps["runtime"]; body: Record<string, unknown>; canManage: boolean; id?: string }) => unknown,
): RouteRow<ChannelCtx> => [method, p, async (c) => {
  c.deps.assertOwnerAccess(c);
  const canManage = c.deps.canManagePushCredentials(c);
  if (write && !canManage) throw devErr("请在主机上或通过加密连接管理推送通道。", 403, "apns_secure_transport_required");
  const rawId = c.match?.[1];
  const id = rawId === undefined ? undefined : decodePushId(rawId, (v) => /^[A-Za-z0-9_-]{1,128}$/.test(v), "invalid_push_channel_id", "推送通道编号无效。");
  const body = await readPushBody(c, c.deps.runtime.ready, "push_channel_request_too_large", "推送通道请求超过大小限制。", { empty, badBody: chBad });
  return run(c, { rt: c.deps.runtime, body, canManage, id });
}];

const channelRouter = createHubRouter<ChannelCtx>([
  ch("GET", CH, false, true, async (_c, { rt, canManage }) => {
    if (!rt.store.vaultAvailable) await rt.reloadFromDisk();
    return { canManagePushCredentials: canManage, vaultAvailable: rt.store.vaultAvailable, channels: parseSchema(PUBLIC_CHANNELS, rt.store.listViews().filter(c => c.type !== "telegram"), chRespBad) };
  }),
  ch("GET", CH + "/telegram", false, true, async (_c, { rt, canManage }) => {
    if (!rt.store.vaultAvailable) await rt.reloadFromDisk();
    const channels = rt.store.listViews().filter(c => c.type === "telegram");
    return { canManagePushCredentials: canManage, vaultAvailable: rt.store.vaultAvailable,
      channels: parseSchema(P.TelegramChannelViewSchema.array(), channels, chRespBad) };
  }),
  ch("POST", CH + "/telegram/begin", true, false, async (c, { rt, body }) =>
    parseSchema(P.TelegramChallengeSchema, await rt.beginTelegram(c.authority.principalId!, parseSchema(P.TelegramBeginSchema, body, chBad)), chRespBad)),
  ch("POST", CH + "/telegram/confirm", true, false, async (c, { rt, body }) => ({
    channel: parseSchema(P.TelegramChannelViewSchema, await rt.confirmTelegram(c.authority.principalId!, parseSchema(P.TelegramConfirmSchema, body, chBad)), chRespBad),
  })),
  ch("PATCH", CH + "/telegram", true, false, async (_c, { rt, body }) => ({
    channel: parseSchema(P.TelegramChannelViewSchema, await rt.store.updateTelegram(parseSchema(P.TelegramPolicySchema, body, chBad)), chRespBad),
  })),
  ch("POST", CH + "/telegram/test", true, false, async (_c, { rt, body }) => {
    const { id, updatedAt } = parseSchema(P.TelegramBindingSchema, body, chBad);
    return parseSchema(P.PushChannelTestResponseSchema, await rt.sendTest(id, updatedAt), chRespBad);
  }),
  ch("DELETE", CH + "/telegram", true, false, async (_c, { rt, body }) => {
    const { id, updatedAt } = parseSchema(P.TelegramBindingSchema, body, chBad);
    await rt.store.deleteChannel(id, updatedAt);
    rt.onChannelDeleted(id);
    return { ok: true };
  }),
  ch("POST", CH, true, false, async (_c, { rt, body }) =>
    jsonResponse(201, channelWithSecret(await rt.store.createChannel(parseSchema(P.PushChannelCreateRequestSchema, body, chBad))))),
  ch("POST", `${CH}/test-preview`, true, false, async (_c, { rt, body }) =>
    parseSchema(P.PushChannelTestResponseSchema, await rt.sendTestPreview(parseSchema(P.PushChannelCreateRequestSchema, body, chBad)), chRespBad)),
  ch("PATCH", /^\/api\/push\/channels\/(?!test-preview$)([^/]*)$/, true, false, async (_c, { rt, body, id }) => ({
    channel: parseSchema(P.PushChannelViewSchema, await rt.store.updateChannel(id!, parseSchema(P.PushChannelUpdateRequestSchema, body, chBad)), chRespBad),
  })),
  ch("DELETE", /^\/api\/push\/channels\/(?!test-preview$)([^/]*)$/, true, true, async (_c, { rt, id }) => {
    await rt.store.deleteChannel(id!);
    rt.onChannelDeleted(id!);
    return { ok: true };
  }),
  ch("POST", /^\/api\/push\/channels\/([^/]*)\/(test|rotate-secret)$/, true, true, async (c, { rt, id }) =>
    c.match![2] === "test"
      ? parseSchema(P.PushChannelTestResponseSchema, await rt.sendTest(id!), chRespBad)
      : channelWithSecret(await rt.store.rotateWebhookSecret(id!), true)),
], { allow405: true });

export const handlePushChannelRoutes = (ctx: PushChannelRouteContext, deps: PushChannelRouteDeps): Promise<boolean> =>
  runGroup(ctx, /^\/api\/push\/channels(?:\/[^/]*(?:\/(?:test|rotate-secret|begin|confirm))?)?$/, channelRouter, PushChannelStoreError, () => ({ ...ctx, deps }));
