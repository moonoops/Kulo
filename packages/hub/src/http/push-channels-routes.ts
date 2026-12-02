import {
  PushChannelCreateRequestSchema, PushChannelTestResponseSchema, PushChannelUpdateRequestSchema,
  PushChannelViewSchema, type PushChannelView,
} from "@kulo/protocol";
import { DeviceConnectionError } from "../device-helpers.js";
import type { PushChannelsRuntime } from "../push-channels-runtime.js";
import { PushChannelStoreError } from "../push-channels-store.js";
import type { HubHttpRouteContext } from "./context.js";

export type PushChannelRouteContext = Pick<HubHttpRouteContext,
  "req" | "res" | "authority" | "pathname" | "parsedUrl" | "readJsonObject" | "sendJson">;

export interface PushChannelRouteDeps {
  runtime: Pick<PushChannelsRuntime, "store" | "ready" | "reloadFromDisk" | "sendTest" | "sendTestPreview" | "onChannelDeleted">;
  assertOwnerAccess(ctx: PushChannelRouteContext): void;
  canManagePushCredentials(ctx: PushChannelRouteContext): boolean;
}

const channelPath = /^\/api\/push\/channels(?:\/([^/]*)(?:\/(test|rotate-secret))?)?$/;
const maxBodyBytes = 16 * 1024;
const publicChannels = PushChannelViewSchema.array();
const invalidRequest = () => new PushChannelStoreError(400, "invalid_push_channel", "推送通道参数无效。");
const invalidResponse = () => new DeviceConnectionError("推送通道返回的数据无效。", 500, "invalid_push_channel_response");
const tooLarge = () => new DeviceConnectionError("推送通道请求超过大小限制。", 413, "push_channel_request_too_large");

function checked<T>(result: { success: true; data: T } | { success: false }, error: () => Error): T {
  if (!result.success) throw error();
  return result.data;
}

function decodeChannelId(raw: string): string | null {
  try {
    const id = decodeURIComponent(raw);
    if (/^[A-Za-z0-9_-]{1,128}$/.test(id)) return id;
  } catch { /* Malformed percent encoding is also an invalid ID. */ }
  return null;
}

async function readChannelBody({ req, readJsonObject }: PushChannelRouteContext): Promise<Record<string, unknown>> {
  if (Number(req.headers["content-length"]) > maxBodyBytes) throw tooLarge();
  try {
    return await readJsonObject(req, maxBodyBytes);
  } catch (error) {
    const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
    if (status === 413) throw tooLarge();
    if (status === 400 || error instanceof SyntaxError) throw invalidRequest();
    throw error;
  }
}

function channelWithSecret(result: { channel: PushChannelView; signingSecret?: string }, rotating = false) {
  const channel = checked(PushChannelViewSchema.safeParse(result.channel), invalidResponse);
  if (channel.type !== "webhook" && !rotating) return { channel };
  if (channel.type !== "webhook" || typeof result.signingSecret !== "string" || !result.signingSecret) throw invalidResponse();
  return { channel, signingSecret: result.signingSecret };
}

export async function handlePushChannelRoutes(ctx: PushChannelRouteContext, deps: PushChannelRouteDeps): Promise<boolean> {
  const { req, res, pathname, authority, sendJson } = ctx;
  const match = channelPath.exec(pathname);
  if (!match) return false;

  res.setHeader("cache-control", "no-store");
  if (!authority.principalId) throw new DeviceConnectionError("请使用有效的认证凭据。", 401, "unauthorized");
  const [, rawId, action] = match;
  const id = rawId === undefined ? undefined : decodeChannelId(rawId);
  const preview = id === "test-preview" && action === undefined;
  const methods = id === undefined ? ["GET", "POST"] : preview || action ? ["POST"] : ["PATCH", "DELETE"];
  const method = req.method ?? "";
  if (!methods.includes(method)) {
    res.setHeader("allow", methods.join(", "));
    sendJson(res, 405, { code: "method_not_allowed", error: "不支持此请求方法。" });
    return true;
  }

  deps.assertOwnerAccess(ctx);
  const canManage = deps.canManagePushCredentials(ctx);
  if (method !== "GET" && !canManage) {
    throw new DeviceConnectionError("请在主机上或通过加密连接管理推送通道。", 403, "apns_secure_transport_required");
  }
  if (id === null) throw new DeviceConnectionError("推送通道编号无效。", 400, "invalid_push_channel_id");
  const { runtime } = deps;
  const { store } = runtime;
  try {
    const body = await readChannelBody(ctx);
    const hasCreateBody = method === "POST" && (id === undefined || preview);
    if (!hasCreateBody && method !== "PATCH" && Object.keys(body).length) throw invalidRequest();
    await runtime.ready;
    if (method === "GET") {
      if (!store.vaultAvailable) await runtime.reloadFromDisk();
      const channels = checked(publicChannels.safeParse(store.listViews()), invalidResponse);
      sendJson(res, 200, { canManagePushCredentials: canManage, vaultAvailable: store.vaultAvailable, channels });
    } else if (id === undefined || preview) {
      const input = checked(PushChannelCreateRequestSchema.safeParse(body), invalidRequest);
      if (preview) {
        const result = await runtime.sendTestPreview(input);
        sendJson(res, 200, checked(PushChannelTestResponseSchema.safeParse(result), invalidResponse));
      } else {
        sendJson(res, 201, channelWithSecret(await store.createChannel(input)));
      }
    } else if (method === "PATCH") {
      const patch = checked(PushChannelUpdateRequestSchema.safeParse(body), invalidRequest);
      const channel = checked(PushChannelViewSchema.safeParse(await store.updateChannel(id, patch)), invalidResponse);
      sendJson(res, 200, { channel });
    } else if (method === "DELETE") {
      await store.deleteChannel(id);
      runtime.onChannelDeleted(id);
      sendJson(res, 200, { ok: true });
    } else if (action === "test") {
      const result = await runtime.sendTest(id);
      sendJson(res, 200, checked(PushChannelTestResponseSchema.safeParse(result), invalidResponse));
    } else {
      sendJson(res, 200, channelWithSecret(await store.rotateWebhookSecret(id), true));
    }
  } catch (error) {
    if (!(error instanceof PushChannelStoreError)) throw error;
    sendJson(res, error.status, { code: error.code, error: error.message });
  }
  return true;
}
