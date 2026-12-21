import type * as P from "@kulo/protocol";
import { RawRagError } from "../rawrag-service.js";
import {
  assertHttpSameOrigin, createHubRouter, reqBool, runHubRouter, type HubHttpRouteContext,
} from "./context.js";

const rrErr = (code: string, message: string, status = 400) => new RawRagError(status, code, message);
const rr = (c: HubHttpRouteContext) => c.hub.memoryRuntime.builtinMemory.rawRag;

function assertOwner(ctx: HubHttpRouteContext, mutation: boolean): void {
  if (mutation) assertHttpSameOrigin(ctx, { code: "builtin_memory_origin_required", message: "请在 Kulo 中修改内置记忆设置。" });
  if (!((ctx.authority.hasOwnerHubControl && !ctx.authority.isSshPrincipal) || ctx.authority.isTrustedMobilePeer === true)) {
    throw rrErr("builtin_memory_owner_required", "需要主脑管理权限才能访问内置记忆设置。", 403);
  }
}

const rawRagRouter = createHubRouter<HubHttpRouteContext>([
  ["GET", "/api/builtin-memory/rawrag", (c) => {
    assertOwner(c, false);
    return rr(c).getStateView();
  }],
  ["POST", "/api/builtin-memory/rawrag", (c) => {
    assertOwner(c, true);
    if (c.hub.isHandoverBarrierActive) throw rrErr("cluster_handover_in_progress", "主机正在切换，请稍候。", 503);
    const bad = () => rrErr("invalid_rawrag_request", "RawRAG 配置参数无效。");
    if (typeof c.body.expectedRevision !== "number") throw bad();
    const enabled = reqBool(c.body.enabled, bad);
    const req: P.RawRagUpdateRequest = {
      expectedRevision: c.body.expectedRevision,
      enabled,
      ...(Object.hasOwn(c.body, "embedding") ? { embedding: c.body.embedding as P.RawRagModelRef | null } : {}),
      ...(Object.hasOwn(c.body, "rerank") ? { rerank: c.body.rerank as P.RawRagModelRef | null } : {}),
    };
    return rr(c).updateConfig(req);
  }, { keys: ["expectedRevision", "enabled", "embedding", "rerank"], maxBytes: 8192, err: () => rrErr("invalid_rawrag_request", "RawRAG 配置参数无效。") }],
  ["POST", "/api/builtin-memory/rawrag/prepare", (c) => {
    assertOwner(c, true);
    if (c.hub.isHandoverBarrierActive) throw rrErr("cluster_handover_in_progress", "主机正在切换，请稍候。", 503);
    const presetId = typeof c.body.presetId === "string" && c.body.presetId.trim() ? c.body.presetId.trim() : undefined;
    const target = typeof c.body.target === "string" ? c.body.target : (presetId ? undefined : "all");
    if (target !== undefined && !["embedding", "rerank", "all"].includes(target)) {
      throw rrErr("invalid_rawrag_prepare", "准备目标无效。");
    }
    return rr(c).prepare({
      ...(target ? { target: target as P.RawRagPrepareRequest["target"] } : {}),
      ...(presetId ? { presetId } : {}),
    });
  }, { keys: ["target", "presetId"], maxBytes: 1024, err: () => rrErr("invalid_rawrag_prepare", "准备参数无效。") }],
  ["POST", "/api/builtin-memory/rawrag/cancel", (c) => {
    assertOwner(c, true);
    if (c.hub.isHandoverBarrierActive) throw rrErr("cluster_handover_in_progress", "主机正在切换，请稍候。", 503);
    const presetId = typeof c.body.presetId === "string" && c.body.presetId.trim() ? c.body.presetId.trim() : undefined;
    return rr(c).cancelPrepare(presetId ? { presetId } : {});
  }, { keys: ["presetId"], maxBytes: 1024, err: () => rrErr("invalid_rawrag_cancel", "取消参数无效。") }],
  ["POST", "/api/builtin-memory/rawrag/delete", (c) => {
    assertOwner(c, true);
    if (c.hub.isHandoverBarrierActive) throw rrErr("cluster_handover_in_progress", "主机正在切换，请稍候。", 503);
    const allLegacy = c.body.allLegacy === true;
    const presetId = typeof c.body.presetId === "string" ? c.body.presetId.trim() : "";
    if (!allLegacy && (!presetId || presetId.length > 120)) throw rrErr("invalid_rawrag_delete", "请选择要删除的本机模型。");
    return rr(c).deleteLocalModel(allLegacy ? { allLegacy: true } : { presetId });
  }, { keys: ["presetId", "allLegacy"], maxBytes: 1024, err: () => rrErr("invalid_rawrag_delete", "删除参数无效。") }],
  ["POST", "/api/builtin-memory/rawrag/test", (c) => {
    assertOwner(c, true);
    return rr(c).test();
  }, { keys: [], maxBytes: 1024, err: () => rrErr("invalid_rawrag_test", "测试参数无效。") }],
]);

export async function handleRawRagRoutes(ctx: HubHttpRouteContext): Promise<boolean> {
  if (ctx.pathname !== "/api/builtin-memory/rawrag" && !ctx.pathname.startsWith("/api/builtin-memory/rawrag/")) {
    return false;
  }
  if (typeof ctx.res.setHeader === "function") ctx.res.setHeader("cache-control", "no-store");
  try {
    return await runHubRouter(rawRagRouter, ctx);
  } catch (error) {
    if (error instanceof RawRagError) {
      ctx.sendJson(ctx.res, error.status, { error: error.message, code: error.code });
      return true;
    }
    if (error && typeof error === "object" && "status" in error && "code" in error) {
      const status = Number((error as { status: unknown }).status);
      if (status >= 400 && status < 600) {
        ctx.sendJson(ctx.res, status, { error: error instanceof Error ? error.message : "请求被拒绝。", code: String((error as { code: unknown }).code) });
        return true;
      }
    }
    throw error;
  }
}
