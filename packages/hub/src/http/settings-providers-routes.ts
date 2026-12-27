import { KuloHttpError } from "../core/errors.js";
import { QuietPolicyError, validateQuietUpdate } from "../quiet-policy.js";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { fetchAcpRegistryTemplates } from "../external-agent-quotas.js";
import { AgentConfigurationError } from "../agent-configuration.js";
import { BuiltinMemoryError } from "../builtin-memory-service.js";
import { compact, isRecord, readNonEmptyString } from "../core/validation.js";
import { getIdentityTemplate, PROACTIVE_PREFERENCES_FILE } from "../identity-files.js";
import { listSummarySources, updateSummarySource } from "../living-summary-history.js";
import { readPreferences, updatePreferences } from "../memory-preferences.js";
import { ProjectError } from "../projects.js";
import { MAINSTREAM_PROVIDER_PRESETS } from "../providers.js";
import {
  commitProactivePreferencesOperationInTx, computeProactivePreferencesOpDigest, lookupProactivePreferencesCommand,
} from "../work-continuity.js";
import { handleRawRagRoutes } from "./rawrag-routes.js";
import {
  assertHttpSameOrigin, createHubRouter, jsonResponse, optBool, optStr, qStr,
  reqBool, reqStr, runHubRouter, type HubHttpRouteContext,
} from "./context.js";

const VALID_BLOCKS = new Set<string>(["presentation", "executor", "roles", "model", "identity"]);
const isValidApi = (api: unknown): api is P.CustomProviderApi => typeof api === "string" && (P.CUSTOM_PROVIDER_APIS as readonly string[]).includes(api);
const agentBad = (m: string) => () => new AgentConfigurationError(400, "invalid_agent_configuration", m);
const bmErr = (code: string, m: string, status = 400) => new BuiltinMemoryError(status, code, m);
const bm = (c: HubHttpRouteContext) => c.hub.memoryRuntime.builtinMemory;
const summaryDeps = (c: HubHttpRouteContext) => ({
  harness: c.hub.harness, memory: bm(c), redact: (text: string) => c.hub.connectionManager.redact(text),
});
const pers = (c: HubHttpRouteContext) => c.hub.personality;
const idf = (c: HubHttpRouteContext) => {
  const files = c.hub.identityFiles;
  if (!files.hasProactivePreferencesCommandLookup) {
    files.setProactivePreferencesCommandLookup((q) => lookupProactivePreferencesCommand(c.hub.harness, q, BG));
  }
  return files;
};
function documentKey(value: unknown, expected: P.IdentityFile) {
  if (value !== expected) throw new ProjectError(400, "invalid_document", "文档与当前操作不匹配。");
  return expected;
}
function buildWebPrefsLockHooks(c: HubHttpRouteContext & { body?: unknown }, action: "write" | "rollback") {
  const b = c.body;
  if (!isRecord(b) || b.file !== PROACTIVE_PREFERENCES_FILE) throw new ProjectError(400, "invalid_document", "需要主动提醒偏好文档。");
  const rawCmd = readNonEmptyString(b.commandId), idempotencyKey = readNonEmptyString(b.idempotencyKey), operationId = readNonEmptyString(b.operationId);
  const commandId = rawCmd ? (rawCmd.startsWith("webcmd:") || rawCmd.startsWith("cmd:") ? rawCmd : `webcmd:${rawCmd}`) : undefined;
  const opDigest = action === "rollback"
    ? (typeof b.backupId === "string" ? computeProactivePreferencesOpDigest("rollback", { backupId: b.backupId }) : undefined)
    : (typeof b.content === "string" ? computeProactivePreferencesOpDigest("write", { content: b.content }) : undefined);
  return {
    requireDualSign: true, commandId, idempotencyKey, operationId, opDigest,
    commitInLock: (i: Parameters<NonNullable<import("../identity-files.js").ProactivePreferencesLockHooks["commitInLock"]>>[0]) =>
      c.hub.harness.commit(async (tx) => (await commitProactivePreferencesOperationInTx(tx, {
        operationId: i.operationId ?? operationId ?? `ppop-web-${Date.now()}`,
        operation: i.operation,
        commandId: i.commandId ?? commandId,
        idempotencyKey: i.idempotencyKey ?? idempotencyKey ?? commandId ?? `web:${i.operation}:${i.nextVersion.sha256 ?? "null"}:${i.proposedRevision}`,
        opDigest: i.opDigest ?? opDigest,
        opSummary: i.metadata.summary,
        expectedSha256: i.expectedSha256 ?? null,
        targetSha256: i.nextVersion.sha256,
        backupId: i.backupId,
        directoryRevision: i.nextVersion.directoryRevision,
        preferencesRevision: i.proposedRevision,
        savedAt: i.metadata.savedAt,
        restoredMissing: i.metadata.restoredMissing,
        unchanged: i.unchanged,
        content: i.nextContent,
      })).rev, BG),
  };
}

function assertBuiltinMemoryOwner(ctx: HubHttpRouteContext, mutation: boolean): void {
  if (mutation) assertHttpSameOrigin(ctx, { code: "builtin_memory_origin_required", message: "请在 Kulo 中修改内置记忆设置。" });
  if (!((ctx.authority.hasOwnerHubControl && !ctx.authority.isSshPrincipal) || ctx.authority.isTrustedMobilePeer === true)) {
    throw bmErr("builtin_memory_owner_required", "需要主脑管理权限才能访问内置记忆设置。", 403);
  }
}

const builtinMemoryRouter = createHubRouter<HubHttpRouteContext>([
  ["GET", "/api/builtin-memory/history", (c) => {
    assertBuiltinMemoryOwner(c, false);
    return bm(c).history.options();
  }],
  ["POST", "/api/builtin-memory/history", (c) => {
    assertBuiltinMemoryOwner(c, true);
    const bad = () => bmErr("invalid_memory_history", "请选择有效的旧对话。");
    if (c.hub.isHandoverBarrierActive) throw bmErr("cluster_handover_in_progress", "主机正在切换，请稍候。", 409);
    const { action, topicIds } = c.body;
    const revision = reqStr(c.body.revision, bad, 64);
    if (action === "toggle") return bm(c).history.setEnabled(reqBool(c.body.enabled, bad), revision);
    if ((action !== "select" && action !== "skip") || !Array.isArray(topicIds)) throw bad();
    return bm(c).history.select({ revision, action, topicIds });
  }, { keys: ["revision", "action", "topicIds", "enabled"], maxBytes: 1024 * 1024, err: () => bmErr("invalid_memory_history", "原话选择参数无效。") }],
  ["POST", "/api/builtin-memory/history/read", (c) => {
    assertBuiltinMemoryOwner(c, true);
    const bad = () => bmErr("invalid_memory_history", "原话引用无效。");
    const { offset, limit } = c.body;
    if ((offset != null && typeof offset !== "number") || (limit != null && typeof limit !== "number")) throw bad();
    return bm(c).history.original(compact({ ref: reqStr(c.body.ref, bad, 40), offset: offset ?? undefined, limit: limit ?? undefined }), reqStr(c.body.topicId, bad, 128));
  }, { keys: ["ref", "topicId", "offset", "limit"], maxBytes: 2048, err: () => bmErr("invalid_memory_history", "原话引用无效。") }],
  ["POST", "/api/builtin-memory/history/retry", async (c) => {
    assertBuiltinMemoryOwner(c, true);
    if (c.hub.isHandoverBarrierActive) throw bmErr("cluster_handover_in_progress", "主机正在切换，请稍候。", 409);
    await bm(c).retryCleanup();
    return bm(c).history.options();
  }, { keys: [], err: () => bmErr("invalid_memory_history", "请求无效。") }],
  ["GET", "/api/builtin-memory/preferences", (c) => {
    assertBuiltinMemoryOwner(c, false);
    return readPreferences(summaryDeps(c));
  }],
  ["POST", "/api/builtin-memory/preferences", (c) => {
    assertBuiltinMemoryOwner(c, true);
    if (c.hub.isHandoverBarrierActive) throw bmErr("cluster_handover_in_progress", "主机正在切换，请稍候。", 409);
    const bad = () => bmErr("preference_invalid", "请选择偏好并确认修改。");
    const { action, confirm } = c.body;
    const expectedRevision = reqStr(c.body.expectedRevision, bad, 64);
    const id = action === "cleanup" ? "" : reqStr(c.body.id, bad, 64);
    const change: P.MemoryPreferenceChange = action === "cleanup" ? { action, expectedRevision }
      : action === "edit" ? { action, expectedRevision, id, text: reqStr(c.body.text, bad, 480) }
      : action === "forget" && confirm === true ? { action, expectedRevision, id, confirm }
      : action === "accept" || action === "dismiss" || action === "once" ? { action, expectedRevision, id }
      : (() => { throw bad(); })();
    return updatePreferences({
      ...summaryDeps(c),
      revokePlans: preferenceIds => c.hub.ongoingTasks.revoke({ preferenceIds }),
      invalidateHistory: () => bm(c).history.schedule(),
      cleanupTerm: async (term, projectId) => {
        await c.hub.memoryRuntime.forgetFromBuiltinMemory(term, undefined, projectId);
        await c.hub.memoryRuntime.forgetFromWorkingMemory(term, undefined, undefined, projectId);
      },
    }, change);
  }, { keys: ["action", "id", "expectedRevision", "text", "confirm"], maxBytes: 4096, err: () => bmErr("preference_invalid", "偏好参数无效。") }],
  ["GET", "/api/builtin-memory", (c) => {
    assertBuiltinMemoryOwner(c, false);
    return bm(c).getStateView();
  }],
  ["GET", "/api/builtin-memory/summary-sources", (c) => {
    assertBuiltinMemoryOwner(c, false);
    return listSummarySources(summaryDeps(c));
  }],
  ["POST", "/api/builtin-memory/summary-rebuild", (c) => {
    assertBuiltinMemoryOwner(c, true);
    if (c.hub.isHandoverBarrierActive) throw bmErr("cluster_handover_in_progress", "主机正在切换，请稍候。", 409);
    const bad = () => bmErr("invalid_summary_request", "请选择话题并确认。");
    const { action, confirm, topicId, expectedRevision } = c.body;
    if (confirm !== true || (action !== "rebuild" && action !== "remove")) throw bad();
    return updateSummarySource(summaryDeps(c), {
      confirm, action, topicId: reqStr(topicId, bad, 200), expectedRevision: reqStr(expectedRevision, bad, 64),
    });
  }, { keys: ["topicId", "action", "confirm", "expectedRevision"], maxBytes: 4096, err: () => bmErr("invalid_summary_request", "摘要参数无效。") }],
  ["POST", "/api/builtin-memory/enabled", (c) => {
    assertBuiltinMemoryOwner(c, true);
    const bad = () => bmErr("invalid_builtin_memory_request", "内置记忆参数类型无效。");
    if (typeof c.body.expectedRevision !== "number") throw bad();
    return bm(c).setEnabled(reqBool(c.body.enabled, bad), c.body.expectedRevision);
  }, { keys: ["enabled", "expectedRevision"], maxBytes: 4096, err: () => bmErr("invalid_builtin_memory_request", "内置记忆参数无效。") }],
  ["POST", "/api/builtin-memory/clear", (c) => {
    assertBuiltinMemoryOwner(c, true);
    const bad = () => bmErr("invalid_builtin_memory_clear", "清空内置记忆参数类型无效。");
    if (c.body.confirm !== true || typeof c.body.expectedEpoch !== "number") throw bad();
    return bm(c).clearAll({ confirm: true, expectedEpoch: c.body.expectedEpoch, operationId: reqStr(c.body.operationId, bad) });
  }, { keys: ["confirm", "expectedEpoch", "operationId"], maxBytes: 4096, err: () => bmErr("invalid_builtin_memory_clear", "清空内置记忆参数无效。") }],
]);

export async function handleBuiltinMemoryRoutes(ctx: HubHttpRouteContext): Promise<boolean> {
  if (await handleRawRagRoutes(ctx)) return true;
  if (ctx.pathname !== "/api/builtin-memory" && !ctx.pathname.startsWith("/api/builtin-memory/")) return false;
  if (typeof ctx.res.setHeader === "function") ctx.res.setHeader("cache-control", "no-store");
  try {
    return await runHubRouter(builtinMemoryRouter, ctx);
  } catch (error) {
    if (error instanceof BuiltinMemoryError) {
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

async function handleQuietHours(c: HubHttpRouteContext, body?: Record<string, unknown>, claim = false) {
  c.res.setHeader("Cache-Control", "no-store");
  if (body) assertHttpSameOrigin(c, { code: "quiet_origin_required", message: "请在 Kulo 中更改免打扰设置。" });
  const a = c.requestAuthority?.(c.req, c.parsedUrl) ?? c.authority;
  const phone = a.mobilePlatform === "android" || a.mobilePlatform === "ios";
  if (a.principalId !== c.authority.principalId || a.isSshPrincipal ||
      !(a.hasOwnerHubControl || (a.isTrustedMobilePeer && (!body || phone)))) {
    throw new KuloHttpError(403, "quiet_owner_required", "需要本人已配对的设备。");
  }
  try {
    if (claim) {
      const id = body?.eventId, topic = body?.topicId;
      if (!a.principalId || typeof id !== "string" || !/^quiet-urgent:[a-f0-9]{64}$/.test(id) ||
          typeof topic !== "string" || !topic.length || topic.length > 256) {
        throw new KuloHttpError(400, "invalid_quiet_event", "提醒已失效。");
      }
      return await c.hub._rt.quietDelivery.claim(id, topic, a.principalId);
    }
    const service = c.hub.assistantWatchRules;
    if (!body) return (await service.list()).quietHours;
    const { expectedRevision, ...fields } = body;
    return await service.setQuietHours(validateQuietUpdate({ ...fields, revision: expectedRevision }));
  } catch (e) {
    if (e instanceof QuietPolicyError) throw new KuloHttpError(e.status, e.code, e.message);
    throw e;
  }
}

function requirePresentationPeer(c: HubHttpRouteContext, android = false) {
  const a = c.requestAuthority?.(c.req, c.parsedUrl);
  if (!a?.principalId || a.principalId !== c.authority.principalId || a.authSource !== "bearer" ||
      !a.isVerifiedMobileConnector || !a.isTrustedMobilePeer || !a.isMobilePrincipal || a.isSshPrincipal ||
      (android ? a.mobilePlatform !== "android" : a.mobilePlatform !== "ios" && a.mobilePlatform !== "watchos") || c.parsedUrl.search) {
    if (android) throw new KuloHttpError(403, "quiet_android_peer_required", "需要已配对的 Android 设备安全连接。");
    throw new KuloHttpError(403, "quiet_apple_peer_required", "需要已配对的 Apple 移动设备安全连接。");
  }
  return a.principalId;
}

async function reviewAndroidNotification(c: HubHttpRouteContext, body: Record<string, unknown>) {
  c.res.setHeader("Cache-Control", "no-store");
  const device = requirePresentationPeer(c, true);
  const { decisionId, stage } = body;
  if (typeof decisionId !== "string" || !/^notification-[a-f0-9]{64}$/.test(decisionId) ||
      (stage !== "replacement" && stage !== "reminder")) {
    throw new KuloHttpError(400, "invalid_quiet_notification", "通知标识或提醒类型无效。");
  }
  const { androidNotifications, quietDelivery } = c.hub._rt;
  const alert = androidNotifications.reviewAlert(device, decisionId, stage);
  if (!alert) return {};
  const permit = await quietDelivery.prepareDeviceAlert(alert);
  if (!permit?.eventId || !await permit.recheck()) return {};
  requirePresentationPeer(c, true);
  return { eventId: permit.eventId };
}

async function confirmApplePresentation(c: HubHttpRouteContext, body: Record<string, unknown>) {
  c.res.setHeader("Cache-Control", "no-store");
  const principalId = requirePresentationPeer(c);
  const { notificationId, topicId } = body;
  if (typeof notificationId !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(notificationId) ||
      (topicId !== undefined && (typeof topicId !== "string" || !topicId || topicId.trim() !== topicId ||
        topicId.length > 256 || /[\u0000-\u001f]/.test(topicId)))) {
    throw new KuloHttpError(400, "invalid_quiet_presentation", "通知标识或会话无效。");
  }
  const result = await c.hub._rt.quietDelivery.presentation.take(notificationId, topicId, principalId);
  if (result.allowed) requirePresentationPeer(c); // Pairing can change during revalidation.
  return result;
}

const router = createHubRouter<HubHttpRouteContext>([
  ["POST", "/api/quiet-hours/android-review", c => reviewAndroidNotification(c, c.body), {
    keys: ["decisionId", "stage"], maxBytes: 1024,
  }],
  ["POST", "/api/quiet-hours/presentation", c => confirmApplePresentation(c, c.body), {
    keys: ["notificationId", "topicId"], maxBytes: 2048,
  }],
  ["POST", "/api/quiet-hours/claim", c => handleQuietHours(c, c.body, true), { keys: ["eventId", "topicId"] }],
  ["GET", "/api/quiet-hours", c => handleQuietHours(c)],
  ["POST", "/api/quiet-hours", c => handleQuietHours(c, c.body), {
    keys: ["enabled", "start", "end", "timezone", "mode", "expectedRevision"],
    err: () => new KuloHttpError(400, "invalid_quiet_hours", "免打扰设置参数无效。"),
  }],
  ["GET", "/api/settings", (c) => c.hub.getSettingsView()],
  ["GET", "/api/external-clients/quotas", (c) => c.hub.externalClientQuotas.getSnapshot()],
  ["POST", "/api/external-clients/quotas/refresh", async (c) => {
    if (c.req.headers["sec-fetch-site"] === "cross-site" || (c.req.headers.origin && c.req.headers.origin !== c.requestOrigin(c.req))) {
      return jsonResponse(403, { error: "请在 Kulo 中刷新外部客户端额度。", code: "external_quota_origin_required" });
    }
    let clientId: string | undefined;
    if (c.body.clientId !== undefined) {
      const raw = reqStr(c.body.clientId, agentBad("外部客户端标识无效。"), 200);
      if (/[\x00-\x1f\x7f]/.test(raw)) throw agentBad("外部客户端标识无效。")();
      clientId = raw.trim();
    }
    const view = await c.hub.externalClientQuotas.refresh(compact({ clientId, force: optBool(c.body.force, agentBad("刷新标志无效。")) === true, signal: c.signal }));
    if (!c.res.writableEnded && !c.res.destroyed) return view;
  }, { keys: ["clientId", "force"], maxBytes: 4096, err: agentBad("刷新额度参数无效。") }],
  ["POST", "/api/external-clients/scan", (c) => {
    const envId = optStr(c.body.envId, agentBad("设备标识无效。"));
    if (c.body.kinds !== undefined && (!Array.isArray(c.body.kinds) || c.body.kinds.some((x) => typeof x !== "string"))) throw agentBad("客户端类型列表无效。")();
    return c.hub.agentConfiguration.scan(compact({ envId: readNonEmptyString(envId), kinds: Array.isArray(c.body.kinds) ? (c.body.kinds as never) : undefined }));
  }, { keys: ["envId", "kinds"], err: agentBad("扫描参数无效。") }],
  ["GET", "/api/external-clients/acp-registry", (c) => fetchAcpRegistryTemplates({ forceRefresh: qStr(c, "refresh") === "1" })],
  ["POST", "/api/external-clients/connect", (c) => {
    assertHttpSameOrigin(c, { code: "agent_origin_required", message: "请在 Kulo 中配置外部智能体。" });
    if (!c.authority.hasOwnerHubControl || c.authority.isSshPrincipal) {
      throw new AgentConfigurationError(403, "agent_owner_required", "仅主人设备控制台可连接外部智能体。");
    }
    return c.hub.agentConfiguration.quickConnect(c.body as never, async () => {
      if (c.signal.aborted || c.res.destroyed) throw new AgentConfigurationError(499, "agent_connect_cancelled", "已取消连接。");
      const live = c.requestAuthority?.(c.req, c.parsedUrl) ?? c.authority;
      if (!live.hasOwnerHubControl || live.isSshPrincipal || live.principalId !== c.authority.principalId) {
        throw new AgentConfigurationError(403, "agent_owner_required", "连接权限已变更。");
      }
    }, { allowCustomAcpCommand: true });
  }, { json: "obj" }],
  ["POST", "/api/external-clients/:id/refresh", (c) => c.hub.refreshExternalClientModels(c.params.id!), { keys: [], err: agentBad("刷新参数无效。") }],
  ["POST", "/api/external-clients/:id/verify", (c) => {
    const rev = typeof c.body.expectedRevision === "number" && Number.isSafeInteger(c.body.expectedRevision) ? c.body.expectedRevision : undefined;
    return c.hub.verifyExternalClient(c.params.id!, compact({ commandId: readNonEmptyString(c.body.commandId), expectedRevision: rev }));
  }, { keys: ["commandId", "expectedRevision"], err: agentBad("验证参数无效。") }],
  ["PATCH", "/api/external-clients/:id", (c) => {
    assertHttpSameOrigin(c, { code: "agent_origin_required", message: "请在 Kulo 中管理外部智能体。" });
    if (!c.authority.hasOwnerHubControl || c.authority.isSshPrincipal) {
      throw new AgentConfigurationError(403, "agent_owner_required", "仅主人设备控制台可修改外部智能体名称。");
    }
    const label = reqStr(c.body.label, agentBad("请输入有效的客户端名称。"), 120);
    const rev = typeof c.body.expectedRevision === "number" && Number.isSafeInteger(c.body.expectedRevision) ? c.body.expectedRevision : undefined;
    return c.hub.renameExternalClient(c.params.id!, label, rev);
  }, { keys: ["label", "expectedRevision"], err: agentBad("重命名参数无效。") }],
  ["DELETE", "/api/external-clients/:id", (c) => {
    const raw = qStr(c, "expectedRevision");
    const rev = raw ? Number(raw) : undefined;
    return c.hub.removeExternalClient(c.params.id!, Number.isSafeInteger(rev) ? rev : undefined);
  }],
  ["POST", "/api/settings/rollback", (c) => c.hub.rollbackSettings(
    Number(c.body.toRevision), Number(c.body.expectedGlobalRevision), undefined,
    { allowTrustModeChange: c.authority.hasOwnerHubControl && !c.authority.isSshPrincipal },
  ), { json: "obj" }],
  ["POST", "/api/settings/:block", (c) => {
    const block = c.params.block! as P.SettingsBlockName;
    if (!VALID_BLOCKS.has(block)) return jsonResponse(404, { error: `Unknown settings block '${block}'` });
    if (block === "roles") return jsonResponse(409, { code: "legacy_roles_retired", error: "请升级客户端，在 Agent 设置中选择成员与模型。" });
    if (block === "executor" && c.body.value && typeof c.body.value === "object" && Object.hasOwn(c.body.value, "executionTrustMode")) {
      const reqMode = (c.body.value as Record<string, unknown>).executionTrustMode;
      const curMode = c.hub.getSettingsView().blocks.executor.value.executionTrustMode;
      if (reqMode !== undefined && reqMode !== curMode && (!c.authority.hasOwnerHubControl || c.authority.isSshPrincipal)) {
        return jsonResponse(403, { error: "仅主人设备控制台可修改执行权限模式。" });
      }
    }
    return c.hub.updateSettingsBlock(block, Number(c.body.expectedRevision), c.body.value, undefined, { ownerId: c.authority.principalId });
  }, { json: "obj" }],
  ["GET", "/api/personality", (c) => pers(c).snapshot()],
  ["POST", "/api/personality/settings", (c) => pers(c).updateSettings(Number(c.body.expectedRevision), c.body), { json: "obj" }],
  ["GET", "/api/soul", (c) => {
    const lang = P.normalizeKuloLanguage(qStr(c, "lang"));
    return pers(c).readSoul(lang ? { language: lang } : undefined);
  }],
  ["GET", "/api/soul/preset", (c) => ({
    content: getIdentityTemplate("SOUL.md", P.normalizeKuloLanguage(qStr(c, "lang")) ?? c.hub.getSettingsView().blocks.presentation.value.language ?? "en"),
  })],
  ["POST", "/api/soul/dismiss", async (c) => {
    await pers(c).dismissSoulProposal(reqStr(c.body.id, () => new ProjectError(400, "invalid_proposal", "修改建议无效。")));
    return pers(c).snapshot();
  }, { json: "obj" }],
  ["GET", "/api/personality/recent-work", (c) => c.hub.getRecentWork(qStr(c, "topicId"))],
  ["POST", "/api/personality/recent-work/refresh", (c) => c.hub.getRecentWork(optStr(c.body.topicId, () => new ProjectError(400, "invalid_topic", "会话无效。"))), { json: "obj" }],
  ["GET", "/api/identity/files", (c) => idf(c).list()],
  ["GET", "/api/soul/backup", (c) =>
    idf(c).readBackup(documentKey(c.parsedUrl.searchParams.get("file"), "SOUL.md"), c.parsedUrl.searchParams.get("backupId"))],
  ["POST", "/api/soul/save", (c) => {
    documentKey(c.body.file, "SOUL.md");
    return idf(c).save(c.body);
  }, { json: "obj" }],
  ["POST", "/api/soul/rollback", (c) => {
    documentKey(c.body.file, "SOUL.md");
    return idf(c).rollback(c.body);
  }, { json: "obj" }],
  ["GET", "/api/identity/file", (c) => {
    const lang = P.normalizeKuloLanguage(qStr(c, "lang"));
    return idf(c).read(documentKey(c.parsedUrl.searchParams.get("file"), PROACTIVE_PREFERENCES_FILE), lang ? { language: lang } : undefined);
  }],
  ["GET", "/api/identity/backup", (c) =>
    idf(c).readBackup(documentKey(c.parsedUrl.searchParams.get("file"), PROACTIVE_PREFERENCES_FILE), c.parsedUrl.searchParams.get("backupId"))],
  ["POST", "/api/identity/save", (c) => {
    documentKey(c.body.file, PROACTIVE_PREFERENCES_FILE);
    return idf(c).saveProactivePreferences(c.body, buildWebPrefsLockHooks(c, "write"));
  }, { json: "obj" }],
  ["POST", "/api/identity/rollback", (c) => {
    documentKey(c.body.file, PROACTIVE_PREFERENCES_FILE);
    return idf(c).rollbackProactivePreferences(c.body, buildWebPrefsLockHooks(c, "rollback"));
  }, { json: "obj" }],
  ["POST", "/api/model/probe", (c) => c.hub.probeModel(c.body as unknown as P.ModelProbeRequest), { json: "obj" }],
  ["GET", "/api/providers", async (c) => ({
    providers: await c.hub.listProviders(),
    presets: MAINSTREAM_PROVIDER_PRESETS.map(({ id, name, api, baseUrl }) => ({ id, name, api, baseUrl })),
  })],
  ["POST", "/api/providers/discover-models", (c) => {
    const b = c.body as Partial<P.DiscoverModelsRequest>;
    if (!isValidApi(b.api)) return jsonResponse(400, { error: "无效的 API 协议类型" });
    return c.hub.discoverProviderModels(compact({
      providerId: readNonEmptyString(b.providerId), preset: readNonEmptyString(b.preset), api: b.api,
      vertexProject: b.api === "google-vertex" ? b.vertexProject : undefined,
      vertexLocation: b.api === "google-vertex" ? b.vertexLocation : undefined,
      baseUrl: readNonEmptyString(b.baseUrl), apiKey: readNonEmptyString(b.apiKey),
      refreshMetadata: b.refreshMetadata === true ? true : undefined,
    }));
  }, { json: "obj" }],
  ["POST", "/api/providers/resolve-model", (c) => {
    const b = c.body as Partial<P.ResolveModelMetadataRequest>;
    const modelId = readNonEmptyString(b.modelId);
    if (!modelId) return jsonResponse(400, { error: "请填写模型 ID" });
    if (!isValidApi(b.api)) return jsonResponse(400, { error: "无效的 API 协议类型" });
    return c.hub.resolveModelMetadata(compact({
      modelId, api: b.api, providerId: readNonEmptyString(b.providerId), preset: readNonEmptyString(b.preset),
      baseUrl: readNonEmptyString(b.baseUrl), refreshMetadata: b.refreshMetadata === true ? true : undefined,
    }));
  }, { json: "obj" }],
  ["GET", "/api/providers/oauth/:sessionId", (c) => {
    const session = c.hub.getProviderOAuth(c.params.sessionId!);
    return session ? { session } : jsonResponse(404, { error: "OAuth session not found" });
  }],
  ["POST", "/api/providers/oauth/:sessionId/respond", async (c) => ({
    session: await c.hub.respondProviderOAuth(
      c.params.sessionId!, typeof c.body.promptId === "string" ? c.body.promptId : undefined,
      typeof c.body.value === "string" ? c.body.value : String(c.body.value ?? ""),
    ),
  }), { json: "obj" }],
  ["POST", "/api/providers/oauth/:sessionId/cancel", (c) => {
    const session = c.hub.cancelProviderOAuth(c.params.sessionId!);
    return session ? { session } : jsonResponse(404, { error: "OAuth session not found" });
  }],
  ["POST", "/api/providers/:id/api-key", async (c) => ({
    provider: await c.hub.setProviderApiKey(c.params.id!, typeof c.body.apiKey === "string" ? c.body.apiKey : ""),
  }), { json: "obj" }],
  ["DELETE", "/api/providers/:id/auth", async (c) => ({ ok: true, provider: await c.hub.logoutProvider(c.params.id!) })],
  ["POST", "/api/providers/:id/refresh", async (c) => ({ provider: await c.hub.refreshProviderModels(c.params.id!) })],
  ["POST", "/api/providers/:id/rename", async (c) => ({
    ok: true, provider: await c.hub.renameSubscription(c.params.id!, reqStr(c.body.name, c.err, 80).trim()),
  }), { keys: ["name"] }],
  ["POST", "/api/providers/:id/oauth/start", async (c) => ({
    session: await c.hub.startProviderOAuth(c.params.id!, compact({
      create: optBool(c.body.create, c.err), name: optStr(c.body.name, c.err),
    })),
  }), { keys: ["create", "name"] }],
]);

export async function handleSettingsProvidersRoutes(ctx: HubHttpRouteContext): Promise<boolean> {
  return (await handleBuiltinMemoryRoutes(ctx)) || runHubRouter(router, ctx);
}
