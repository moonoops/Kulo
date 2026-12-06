import type { IncomingMessage } from "node:http";
import * as P from "@kulo/protocol";
import type { ApnsPushRuntime } from "../apns-runtime.js";
import { ApnsStoreError } from "../apns-store.js";
import type { CloudP2pCoordinator } from "../cloud-p2p-coordinator.js";
import { CloudP2pStoreError } from "../cloud-p2p-store.js";
import { DeviceConnectionError } from "../device-helpers.js";
import type { PushChannelsRuntime } from "../push-channels-runtime.js";
import { PushChannelStoreError } from "../push-channels-store.js";
import {
  createHubRouter, decodeUriParam, isJsonSyntaxError, jsonResponse, parseSchema,
  runHubRouter, type HubHttpRouteContext, type HubRouterBase, type HubRouterHandle,
} from "./context.js";

type BasePushCtx = Pick<HubHttpRouteContext, "req" | "res" | "authority" | "pathname" | "parsedUrl" | "readJsonObject" | "sendJson">;
export type CloudP2pRouteContext = BasePushCtx;
export type PushChannelRouteContext = BasePushCtx;
export interface ApnsRouteDeps {
  runtime: Pick<ApnsPushRuntime, "store" | "ready" | "reloadFromDisk" | "isDeviceOnline" | "isDeviceActivelyForeground" | "sendTestPush"> &
    Partial<Pick<ApnsPushRuntime, "getDeviceRouteLabel" | "onPushRegistrationRemoved">>;
  requireMobileConnector(req: IncomingMessage): void;
  mobileTestRequests: Map<string, number>;
  onConfigUpdated?(): void | Promise<void>;
}
export interface CloudP2pRouteDeps {
  coordinator: Pick<CloudP2pCoordinator, "store" | "ready" | "reloadFromDisk" | "getView" | "setEnabled" | "issueVoucher" | "saveMobileGrant">;
  requireMobileConnector(req: IncomingMessage): void;
}
export interface PushChannelRouteDeps {
  runtime: Pick<PushChannelsRuntime, "store" | "ready" | "reloadFromDisk" | "sendTest" | "sendTestPreview" | "onChannelDeleted">;
  assertOwnerAccess(ctx: PushChannelRouteContext): void;
  canManagePushCredentials(ctx: PushChannelRouteContext): boolean;
}

const MAX_BYTES = 16 * 1024;
const PUBLIC_CHANNELS = P.PushChannelViewSchema.array();
const devErr = (msg: string, status: number, code: string) => new DeviceConnectionError(msg, status, code);

export function assertDesktopOrHostOwner({ authority: a, parsedUrl }: BasePushCtx): void {
  if (!a.hasOwnerHubControl || a.isSshPrincipal || a.isMobilePrincipal || a.authSource !== "bearer" || parsedUrl.searchParams.has("token")) {
    throw devErr("请使用受信任的桌面端或主机管理推送。", 403, "device_owner_control_required");
  }
}

function assertTrustedMobile(ctx: BasePushCtx, requireMobile: (req: IncomingMessage) => void): void {
  requireMobile(ctx.req);
  const { authority: a, parsedUrl } = ctx;
  if (!a.isVerifiedMobileConnector || !a.isTrustedMobilePeer || a.authSource !== "bearer" || a.isSshPrincipal || parsedUrl.searchParams.has("token")) {
    throw devErr("请通过已配对移动设备的安全连接访问。", 403, "mobile_tls_required");
  }
}

function decodePushId(raw: string, ok: (id: string) => boolean, code: string, msg: string): string {
  const id = decodeUriParam(raw, () => devErr(msg, 400, code));
  if (!ok(id)) throw devErr(msg, 400, code);
  return id;
}

function reserveMobileTest(requests: Map<string, number>, deviceId: string): void {
  const now = Date.now();
  if ((requests.get(deviceId) ?? 0) > now) throw devErr("请在十秒后再发送测试推送。", 429, "push_test_rate_limited");
  const expiry = now + 10_000;
  requests.set(deviceId, expiry);
  setTimeout(() => {
    if (requests.get(deviceId) === expiry) requests.delete(deviceId);
  }, 10_000).unref();
}

async function runPushGroup<T extends BasePushCtx & HubRouterBase>(
  ctx: BasePushCtx, re: RegExp, router: HubRouterHandle<T>,
  Err: new (...a: never[]) => { status: number; code: string; message: string }, makeCtx: (id: string) => T,
): Promise<boolean> {
  if (!re.test(ctx.pathname)) return false;
  if (typeof ctx.res.setHeader === "function") ctx.res.setHeader("cache-control", "no-store");
  if (!ctx.authority.principalId) throw devErr("请使用有效的认证凭据。", 401, "unauthorized");
  try {
    return await runHubRouter(router, makeCtx(ctx.authority.principalId));
  } catch (error) {
    if (!(error instanceof Err)) throw error;
    ctx.sendJson(ctx.res, error.status, { code: error.code, error: error.message });
    return true;
  }
}

async function prepPush(
  ctx: BasePushCtx,
  opts: {
    owner: boolean; requireMobile?: (req: IncomingMessage) => void; ready: Promise<unknown>;
    secureMsg: string; largeCode: string; largeMsg: string; skipGetBody?: boolean;
    assertOwner?: () => void; canManage?: () => boolean; requireManage?: boolean;
    emptyBody?: boolean; badBody?: () => Error;
  },
) {
  if (opts.assertOwner) opts.assertOwner();
  else if (opts.owner) assertDesktopOrHostOwner(ctx);
  else assertTrustedMobile(ctx, opts.requireMobile!);
  const canManage = opts.canManage ? opts.canManage() : (opts.owner && ctx.authority.hasSecureOwnerTransport);
  if ((opts.requireManage ?? (opts.owner && ctx.req.method !== "GET")) && !canManage) {
    throw devErr(opts.secureMsg, 403, "apns_secure_transport_required");
  }
  const large = () => devErr(opts.largeMsg, 413, opts.largeCode);
  if (Number(ctx.req.headers["content-length"]) > MAX_BYTES) throw large();
  let body: Record<string, unknown> = {};
  if (!opts.skipGetBody || ctx.req.method !== "GET") {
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
  if (opts.emptyBody && Object.keys(body).length) throw opts.badBody!();
  await opts.ready;
  return { canManage, body };
}

type ApnsCtx = BasePushCtx & { deps: ApnsRouteDeps; deviceId: string };
const apnsBad = () => devErr("推送请求参数无效。", 400, "invalid_apns_request");
const apnsView = (rt: ApnsRouteDeps["runtime"], canManage: boolean) => P.ApnsPushConfigViewSchema.parse(
  rt.store.getConfigView(canManage, (id) => ({ online: rt.isDeviceOnline(id), foreground: rt.isDeviceActivelyForeground(id) }), rt.getDeviceRouteLabel?.bind(rt)),
);
const pushRoute = (rt: ApnsRouteDeps["runtime"], id: string) => rt.getDeviceRouteLabel?.(id) === "pushRelay" ? ("pushRelay" as const) : ("none" as const);
const prepApns = async (ctx: ApnsCtx, owner: boolean) => ({
  ...(await prepPush(ctx, {
    owner, requireMobile: ctx.deps.requireMobileConnector, ready: ctx.deps.runtime.ready,
    secureMsg: "请在主机上或通过加密连接管理推送密钥。", largeCode: "apns_request_too_large", largeMsg: "推送请求超过大小限制。",
  })),
  rt: ctx.deps.runtime,
});

const apnsRouter = createHubRouter<ApnsCtx>([
  ["GET", "/api/mobile/push/config", async (ctx) => {
    const { canManage, rt } = await prepApns(ctx, true);
    if (!rt.store.getConfigView(canManage).vaultAvailable) await rt.reloadFromDisk();
    return apnsView(rt, canManage);
  }],
  ["PUT", "/api/mobile/push/config", async (ctx) => {
    const { canManage, body, rt } = await prepApns(ctx, true);
    await rt.store.saveConfig(parseSchema(P.ApnsPushConfigV2UpdateRequestSchema, body, apnsBad));
    await ctx.deps.onConfigUpdated?.();
    return apnsView(rt, canManage);
  }],
  ["DELETE", /^\/api\/mobile\/push\/devices\/([^/]*)$/, async (ctx) => {
    const { canManage, rt } = await prepApns(ctx, true);
    const id = decodePushId(ctx.match![1]!, (v) => P.ApnsRouteIdSchema.safeParse(v).success, "invalid_apns_request", "设备编号无效。");
    await rt.store.removeDevice(id);
    rt.onPushRegistrationRemoved?.(id);
    return apnsView(rt, canManage);
  }],
  ["POST", "/api/mobile/push/register", async (ctx) => {
    const { body, rt } = await prepApns(ctx, false);
    const v2 = ctx.req.headers["x-kulo-push-protocol"] === "2" || ["pushRelay", "e2ee", "resetE2ee"].some((k) => Object.hasOwn(body, k));
    const input = parseSchema(v2 ? P.MobilePushRegisterV2WireRequestSchema : P.MobilePushRegisterWireRequestSchema, body, apnsBad);
    return P.MobilePushRegisterResponseSchema.parse(await rt.store.registerDevice(ctx.deviceId, input, { protocolVersion: v2 ? 2 : 1 }, v2 ? () => pushRoute(rt, ctx.deviceId) : undefined));
  }],
  ["DELETE", "/api/mobile/push/register", async (ctx) => {
    const { rt } = await prepApns(ctx, false);
    await rt.store.removeDevice(ctx.deviceId);
    rt.onPushRegistrationRemoved?.(ctx.deviceId);
    return { ok: true };
  }],
  ["GET", "/api/mobile/push/status", async (ctx) => {
    const { rt } = await prepApns(ctx, false);
    const v2 = ctx.req.headers["x-kulo-push-protocol"] === "2";
    return P.MobilePushStatusViewSchema.parse(rt.store.getStatus(ctx.deviceId, { protocolVersion: v2 ? 2 : 1, activeRoute: v2 ? pushRoute(rt, ctx.deviceId) : undefined }));
  }],
  ["POST", "/api/mobile/push/test", async (ctx) => {
    const owner = !ctx.authority.isMobilePrincipal;
    const { body, rt } = await prepApns(ctx, owner);
    const input = parseSchema(P.ApnsTestPushRequestSchema, body, apnsBad);
    if (!owner) {
      input.deviceId = ctx.deviceId;
      reserveMobileTest(ctx.deps.mobileTestRequests, ctx.deviceId);
    }
    return P.ApnsTestPushResponseSchema.parse(await rt.sendTestPush(input));
  }],
  ["POST", "/api/mobile/push/live-activity", async (ctx) => {
    const { body, rt } = await prepApns(ctx, false);
    await rt.store.registerLiveActivity(ctx.deviceId, parseSchema(P.MobileLiveActivityRegisterRequestSchema, body, apnsBad));
    return { ok: true };
  }],
  ["DELETE", /^\/api\/mobile\/push\/live-activity\/([^/]+)$/, async (ctx) => {
    const { rt } = await prepApns(ctx, false);
    await rt.store.removeLiveActivity(ctx.deviceId, decodePushId(ctx.match![1]!, (v) => P.ApnsRouteIdSchema.safeParse(v).success, "invalid_apns_request", "任务编号无效。"));
    return { ok: true };
  }],
], { allow405: true });

export const handleApnsRoutes = (ctx: BasePushCtx, deps: ApnsRouteDeps): Promise<boolean> =>
  runPushGroup(ctx, /^\/api\/mobile\/push\/(?:config|register|status|test|live-activity(?:\/[^/]+)?|devices\/[^/]*)$/, apnsRouter, ApnsStoreError, (deviceId) => ({ ...ctx, deps, deviceId }));

type CloudP2pCtx = BasePushCtx & { deps: CloudP2pRouteDeps; deviceId: string };
const p2pBad = (msg: string) => () => devErr(msg, 400, "invalid_cloud_p2p_request");
const prepP2p = async (ctx: CloudP2pCtx, owner: boolean) => ({
  ...(await prepPush(ctx, {
    owner, requireMobile: ctx.deps.requireMobileConnector, ready: ctx.deps.coordinator.ready,
    secureMsg: "请在主机上或通过加密连接管理官方服务配置。", largeCode: "cloud_p2p_request_too_large", largeMsg: "请求超过大小限制。", skipGetBody: true,
  })),
  coord: ctx.deps.coordinator,
});

const cloudP2pRouter = createHubRouter<CloudP2pCtx>([
  ["GET", "/api/mobile/cloud/p2p/config", async (ctx) => {
    const { coord } = await prepP2p(ctx, true);
    if (!coord.store.vaultAvailable) await coord.reloadFromDisk();
    return P.CloudP2pViewSchema.parse(coord.getView(ctx.authority.hasSecureOwnerTransport));
  }],
  ["PUT", "/api/mobile/cloud/p2p/config", async (ctx) => {
    const { body, coord } = await prepP2p(ctx, true);
    return P.CloudP2pViewSchema.parse(await coord.setEnabled(parseSchema(P.CloudP2pConfigUpdateRequestSchema, body, p2pBad("P2P 远程直连配置无效。")).enabled));
  }],
  ["POST", "/api/mobile/cloud/p2p/voucher", async (ctx) => P.MobileCloudP2pVoucherResponseSchema.parse(await (await prepP2p(ctx, false)).coord.issueVoucher(ctx.deviceId))],
  ["POST", "/api/mobile/cloud/p2p/grant", async (ctx) => {
    const { body, coord } = await prepP2p(ctx, false);
    return P.MobileCloudP2pGrantResponseSchema.parse(await coord.saveMobileGrant(ctx.deviceId, parseSchema(P.MobileCloudP2pGrantRequestSchema, body, p2pBad("P2P 凭证参数无效。"))));
  }],
], { allow405: true });

export const handleCloudP2pRoutes = (ctx: CloudP2pRouteContext, deps: CloudP2pRouteDeps): Promise<boolean> =>
  runPushGroup(ctx, /^\/api\/mobile\/cloud\/p2p\/(?:config|voucher|grant)$/, cloudP2pRouter, CloudP2pStoreError, (deviceId) => ({ ...ctx, deps, deviceId }));

type ChannelCtx = PushChannelRouteContext & { deps: PushChannelRouteDeps };
const chBad = () => new PushChannelStoreError(400, "invalid_push_channel", "推送通道参数无效。");
const chRespBad = () => devErr("推送通道返回的数据无效。", 500, "invalid_push_channel_response");

async function prepChannel(ctx: ChannelCtx, write: boolean, emptyBody: boolean, rawId?: string) {
  ctx.deps.assertOwnerAccess(ctx);
  const canManage = ctx.deps.canManagePushCredentials(ctx);
  if (write && !canManage) throw devErr("请在主机上或通过加密连接管理推送通道。", 403, "apns_secure_transport_required");
  const id = rawId === undefined ? undefined : decodePushId(rawId, (v) => /^[A-Za-z0-9_-]{1,128}$/.test(v), "invalid_push_channel_id", "推送通道编号无效。");
  const { body } = await prepPush(ctx, {
    owner: true, ready: ctx.deps.runtime.ready, assertOwner: () => {}, canManage: () => canManage,
    requireManage: false, secureMsg: "", largeCode: "push_channel_request_too_large",
    largeMsg: "推送通道请求超过大小限制。", emptyBody, badBody: chBad,
  });
  return { canManage, id, body, rt: ctx.deps.runtime };
}

function channelWithSecret(result: { channel: P.PushChannelView; signingSecret?: string }, rotating = false) {
  const channel = parseSchema(P.PushChannelViewSchema, result.channel, chRespBad);
  if (channel.type !== "webhook" && !rotating) return { channel };
  if (channel.type !== "webhook" || typeof result.signingSecret !== "string" || !result.signingSecret) throw chRespBad();
  return { channel, signingSecret: result.signingSecret };
}

const channelRouter = createHubRouter<ChannelCtx>([
  ["GET", "/api/push/channels", async (ctx) => {
    const { canManage, rt } = await prepChannel(ctx, false, true);
    if (!rt.store.vaultAvailable) await rt.reloadFromDisk();
    return { canManagePushCredentials: canManage, vaultAvailable: rt.store.vaultAvailable, channels: parseSchema(PUBLIC_CHANNELS, rt.store.listViews(), chRespBad) };
  }],
  ["POST", "/api/push/channels", async (ctx) => {
    const { body, rt } = await prepChannel(ctx, true, false);
    return jsonResponse(201, channelWithSecret(await rt.store.createChannel(parseSchema(P.PushChannelCreateRequestSchema, body, chBad))));
  }],
  ["POST", "/api/push/channels/test-preview", async (ctx) => {
    const { body, rt } = await prepChannel(ctx, true, false);
    return parseSchema(P.PushChannelTestResponseSchema, await rt.sendTestPreview(parseSchema(P.PushChannelCreateRequestSchema, body, chBad)), chRespBad);
  }],
  ["PATCH", /^\/api\/push\/channels\/(?!test-preview$)([^/]*)$/, async (ctx) => {
    const { id, body, rt } = await prepChannel(ctx, true, false, ctx.match![1]!);
    return { channel: parseSchema(P.PushChannelViewSchema, await rt.store.updateChannel(id!, parseSchema(P.PushChannelUpdateRequestSchema, body, chBad)), chRespBad) };
  }],
  ["DELETE", /^\/api\/push\/channels\/(?!test-preview$)([^/]*)$/, async (ctx) => {
    const { id, rt } = await prepChannel(ctx, true, true, ctx.match![1]!);
    await rt.store.deleteChannel(id!);
    rt.onChannelDeleted(id!);
    return { ok: true };
  }],
  ["POST", /^\/api\/push\/channels\/([^/]*)\/(test|rotate-secret)$/, async (ctx) => {
    const { id, rt } = await prepChannel(ctx, true, true, ctx.match![1]!);
    return ctx.match![2] === "test"
      ? parseSchema(P.PushChannelTestResponseSchema, await rt.sendTest(id!), chRespBad)
      : channelWithSecret(await rt.store.rotateWebhookSecret(id!), true);
  }],
], { allow405: true });

export const handlePushChannelRoutes = (ctx: PushChannelRouteContext, deps: PushChannelRouteDeps): Promise<boolean> =>
  runPushGroup(ctx, /^\/api\/push\/channels(?:\/[^/]*(?:\/(?:test|rotate-secret))?)?$/, channelRouter, PushChannelStoreError, () => ({ ...ctx, deps }));
