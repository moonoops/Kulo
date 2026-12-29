import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { CapabilityError } from "../capabilities.js";
import { decodeConversationTopicId } from "../conversation-history.js";
import type { HttpMethod, RoutePathPattern } from "../core/http-router.js";
import { compact } from "../core/validation.js";
import { DeviceConnectionError } from "../devices.js";
import type { KuloHub } from "../hub.js";
import { imageSetupIdentifier } from "../image-configuration.js";
import { McpAppError } from "../mcp-app-bridge.js";
import { ModelConfigurationError } from "../model-configuration.js";
import { assertProjectDataPolicy, ProjectError } from "../projects.js";
import { SideQuestionError } from "../side-questions.js";
import { SkillError } from "../skills.js";
import { assertTicketOperationInTx } from "../ticket-review.js";
import { UiCardError } from "../ui-cards.js";
import { hasPersonalAccess, isDesktopOwnerAuth } from "./authority.js";
import { parseCheckpointCommand, workspaceCheckpoints } from "../workspace-checkpoints.js";
import { stagedReviewRoutes } from "./staged-review.js";
import {
  assertAllowedKeys, assertHttpSameOrigin, createHubRouter, decodeUriParam,
  encodeDispositionFilename, jsonResponse, optBool, optStr, parseOptionalPosInt,
  parseOptionalStr, qNum, qStr, queryContextFromSignal, readCheckedObj, reqBool,
  reqInt, reqStr, runHubRouter, writeResponse,
  type HubHttpRouteContext, type HubRouteCtx, type HubRouteOpts, type RouteRow,
} from "./context.js";

type Ctx = HubHttpRouteContext;
type RCtx = HubRouteCtx<Ctx>;
const capErr = (code: string, msg: string, status = 400) => new CapabilityError(status, code, msg);
const projErr = (code: string, msg: string, status = 400) => new ProjectError(status, code, msg);
const spErr = (sub: string, msg: string, status = 400) => new DeviceConnectionError(msg, status, `system_permissions_${sub}`);
const skillErr = (msg: string) => () => new SkillError(400, "invalid_skill_request", msg);
const mcpBad = (m: string) => () => new McpAppError(400, "mcp_app_invalid_request", m);
const imgBad = () => capErr("invalid_image_setup_request", "图像配置请求包含无效字段。");
const modelBad = () => new ModelConfigurationError(400, "invalid_model_configuration_request", "模型配置请求包含无效字段。");
const sideErr = (f: string) => () => new SideQuestionError(400, "invalid_side_question_request", `参数 ${f} 无效。`);
const resumeErr = (f: string) => () => projErr("invalid_resume_request", `参数 ${f} 无效。`);

const IMG = "/api/capabilities/image";
const IMG_ID = /^\/api\/capabilities\/image\/(?!draft$|discover$|import$|routing$)([^/]+)$/;
const IMG_SUB = /^\/api\/capabilities\/image\/(?!draft$|discover$|import$|routing$)([^/]+)\/(check|test)$/;
const MC = "/api/settings/model-configuration";
const MCP = "/api/mcp-apps";
const REV_CMD = ["expectedRevision", "commandId"] as const;
const MC_KEYS = ["clientId", "draftId", "expectedRevision"] as const;
const MCP_ORIGIN = { code: "mcp_app_origin_required", message: "请在 Kulo 宿主页中访问 MCP App 接口。" };
const SYS_ORIGIN = { code: "system_permissions_origin_required", message: "请在 Kulo 中检查和授权系统权限。" };
const sideOrigin = (v: string) => ({ code: "side_question_origin_required", message: `请在 Kulo 中${v}支线提问。` });
const winId = (v: unknown) => imageSetupIdentifier(v, "窗口标识");
const cmdId = (v: unknown) => imageSetupIdentifier(v, "操作标识");
const imgRev = (v: unknown) => reqInt(v, () => capErr("invalid_image_setup_revision", "图像配置版本无效。"));
const mcArgs = (b: Record<string, unknown>) => [b.clientId as string, b.expectedRevision as number, b.draftId as string | undefined] as const;
const pid = (c: RCtx) => c.params.id!;
const qCtx = (c: RCtx) => queryContextFromSignal(c.signal);
const ic = (c: RCtx) => c.hub.imageConfiguration;
const caps = (c: RCtx) => c.hub.capabilities;
const srch = (c: RCtx) => c.hub.search;
const prj = (c: RCtx) => c.hub.projects;
const sq = (c: RCtx) => c.hub.sideQuestions;

async function resolveImageCap(hub: KuloHub, rawId: string) {
  let id: string;
  try {
    id = imageSetupIdentifier(decodeURIComponent(rawId), "图像能力标识");
  } catch {
    throw capErr("invalid_image_capability_id", "图像能力标识无效。");
  }
  const snapshot = await hub.capabilities.snapshot();
  const capability = snapshot.capabilities.find((i) => i.id === id && i.kind === "image");
  if (!capability) throw capErr("image_capability_not_found", "图像能力不存在。", 404);
  return { id, snapshot, capability };
}

function assertMcpHost(c: Ctx): string {
  assertHttpSameOrigin(c, MCP_ORIGIN);
  if (c.authority.authSource !== "bearer" || !c.authority.principalId) {
    throw new McpAppError(401, "mcp_app_bearer_required", "MCP App 接口仅支持 Bearer 鉴权，禁止 URL 令牌。");
  }
  const origin = c.requestOrigin(c.req);
  if (origin) c.hub.mcpApps.allowHostOrigin(origin);
  return c.authority.principalId;
}

async function handleSystemPermissions(c: RCtx, guide: boolean) {
  assertHttpSameOrigin(c, SYS_ORIGIN);
  const badId = () => spErr("invalid_device", "设备标识无效。");
  const envId = decodeUriParam(c.match![1]!, badId);
  if (!envId || envId.length > 256 || /[\x00-\x1f\x7f]/.test(envId)) throw badId();
  let kind: P.DesktopPermissionKind | undefined;
  if (guide) {
    if (!isDesktopOwnerAuth(c.authority, c.parsedUrl)) throw spErr("owner_required", "请在已配对的电脑上发起授权。", 403);
    const bad = () => spErr("invalid_request", "请选择需要授权的桌面权限。");
    const b = await readCheckedObj(c, ["kind"], bad, 1024);
    if (!P.isDesktopPermissionKind(b.kind)) throw bad();
    kind = b.kind;
  }
  const desc = c.hub.envManager.getEnvDescriptor(envId);
  if (!desc) throw spErr("device_not_found", "未找到此设备，请刷新设备列表。", 404);
  if (!desc.online) throw spErr("device_offline", "设备已离线，请连接后重新检查。", 503);
  if (guide && desc.platform !== "darwin") throw spErr("unsupported", "此设备不支持 macOS 系统权限引导。", 409);
  if (kind && kind !== "accessibility" && kind !== "screen" &&
      !(desc.kind === "local" ? c.authority.isHubLocalDisplay : c.authority.isTrustedPairedPeer && c.authority.principalId === envId)) {
    throw spErr("local_required", "请在目标电脑的 Kulo 中发起此授权。", 403);
  }
  if (desc.platform !== "darwin" && (!["linux", "win32"].includes(desc.platform) || !desc.capabilities.includes("agent-desktop"))) {
    return {
      platform: desc.platform,
      permissions: [{ kind: "accessibility", state: "unsupported" }, { kind: "screen", state: "unsupported" }],
    } satisfies P.DesktopSystemPermissions;
  }
  if (!desc.capabilities.includes("agent-desktop")) throw spErr("desktop_disabled", "请在目标设备启用桌面操作后重新检查。", 409);
  const req = guide ? { tool: "desktop" as const, action: "permission-guide" as const, kind } : { tool: "desktop" as const, action: "permissions" as const };
  const result = await c.hub.envManager.requestComputerUse(envId, req, c.signal).catch(() => {
    throw spErr("device_unavailable", "设备未能确认权限状态，请检查连接后重试；旧版本设备需要先更新。", 503);
  });
  if (!result.ok) {
    if (result.error?.code === "LOCAL_NETWORK_UNAVAILABLE") throw spErr("network_unavailable", "请先让目标电脑接入本地网络，再重新申请。", 409);
    const old = ["INVALID_INPUT", "CLI_INVALID_OUTPUT", "INVALID_TOOL_OUTPUT"].includes(result.error?.code ?? "");
    const msg = old ? "目标设备尚不支持此权限操作，请更新设备后重试。"
      : guide ? "未能开启系统权限引导，请在目标设备检查系统设置后重试。" : "未能检查系统权限，请检查目标设备的桌面工具后重试。";
    throw spErr(old ? "update_required" : "check_failed", msg, 502);
  }
  if (!P.isDesktopSystemPermissions(result.data) || result.platform !== desc.platform || result.data.platform !== desc.platform ||
      (kind && !result.data.permissions.some((p) => p.kind === kind)) ||
      (guide ? result.data.guide === undefined : result.data.guide !== undefined)) {
    throw spErr("invalid_response", "目标设备返回的权限状态无效，请更新设备后重新检查。", 502);
  }
  if (!c.res.destroyed) return result.data;
}

const mc = (method: HttpMethod, sub: string, keys: readonly string[], run: (m: KuloHub["modelConfiguration"], b: Record<string, unknown>, c: RCtx) => unknown): RouteRow<Ctx> =>
  [method, `${MC}${sub}`, (c) => run(c.hub.modelConfiguration, c.body, c), { keys, err: modelBad }];
const imgRow = (method: HttpMethod, p: RoutePathPattern, keys: readonly string[], run: (c: RCtx) => unknown): RouteRow<Ctx> =>
  [method, p, run, { keys, err: imgBad }];
const mcpRow = (method: HttpMethod | readonly HttpMethod[], sub: string, run: (p: string, c: RCtx) => unknown, opts?: HubRouteOpts): RouteRow<Ctx> =>
  [method, `${MCP}${sub}`, (c) => run(assertMcpHost(c), c), opts];

function parseOptFields(b: Record<string, unknown>, specs: ReadonlyArray<readonly [string, number, boolean?]>, mkErr: (f: string) => () => Error) {
  const out: Record<string, unknown> = {};
  for (const [k, max, nl = false] of specs) {
    const v = parseOptionalStr(b[k], max, nl, mkErr(k));
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const router = createHubRouter<Ctx>([
  ...stagedReviewRoutes,
  ["GET", "/api/capabilities", (c) => c.hub.getCapabilitiesSnapshot(qStr(c, "clientId"))],
  ["PUT", "/api/capabilities/computer-use", (c) => c.hub.configureComputerUse({
    browserEnabled: reqBool(c.body.browserEnabled, c.err), desktopEnabled: reqBool(c.body.desktopEnabled, c.err),
    expectedRevision: reqInt(c.body.expectedRevision, c.err), commandId: reqStr(c.body.commandId, c.err),
  }), { keys: ["browserEnabled", "desktopEnabled", ...REV_CMD], err: () => capErr("invalid_computer_use", "电脑操控开关参数无效。") }],
  imgRow("POST", `${IMG}/draft`, ["clientId", "config", "expectedRevision"], (c) => ic(c).updateDraft(c.body as never)),
  imgRow("DELETE", `${IMG}/draft`, ["clientId", "expectedRevision"], async (c) => {
    const rev = c.body.expectedRevision === undefined ? undefined : imgRev(c.body.expectedRevision);
    await ic(c).discardDraft(winId(c.body.clientId), rev);
    return { removed: true };
  }),
  imgRow("POST", `${IMG}/draft/save`, ["clientId", ...REV_CMD], (c) => ic(c).saveDraft({
    clientId: winId(c.body.clientId), expectedRevision: imgRev(c.body.expectedRevision), commandId: cmdId(c.body.commandId),
  })),
  [["GET", "POST"], `${IMG}/discover`, async (c) => {
    const b = c.req.method === "POST" ? await c.readJsonObject(c.req) : { clientId: qStr(c, "clientId") ?? null };
    assertAllowedKeys(b, ["clientId", "providerIds"], imgBad);
    return ic(c).discover(winId(b.clientId), b.providerIds as string[] | undefined);
  }],
  imgRow("POST", `${IMG}/import`, ["clientId", "discoveryId", "candidateIds", "commandId", "allowTaskGeneration"], (c) => ic(c).importModels(c.body as never)),
  imgRow("PUT", `${IMG}/routing`, ["settings", ...REV_CMD], async (c) => (await caps(c).configureRouting(c.body as never)).settings),
  ["POST", IMG_SUB, async (c) => {
    const { id } = await resolveImageCap(c.hub, c.match![1]!);
    if (c.match![2] === "check") {
      await readCheckedObj(c, [], imgBad);
      return caps(c).check(id);
    }
    const b = await readCheckedObj(c, ["clientId", "commandId", "prompt"], imgBad);
    if (b.prompt !== undefined && (typeof b.prompt !== "string" || !b.prompt.trim() || b.prompt.length > 32_000)) throw capErr("invalid_image_test_prompt", "测试提示词无效。");
    return c.hub.testImageCapability(id, { clientId: winId(b.clientId), commandId: cmdId(b.commandId), prompt: b.prompt as string | undefined });
  }],
  imgRow("DELETE", IMG_ID, REV_CMD, async (c) => {
    const { id } = await resolveImageCap(c.hub, c.match![1]!);
    await caps(c).remove(id, imgRev(c.body.expectedRevision), cmdId(c.body.commandId));
    return { removed: true };
  }),
  imgRow("PATCH", IMG_ID, ["enabled", "isDefault", "allowTaskGeneration", ...REV_CMD], async (c) => {
    const { id, snapshot, capability: cap } = await resolveImageCap(c.hub, c.match![1]!);
    const b = c.body;
    const flags = [b.enabled, b.isDefault, b.allowTaskGeneration];
    if (!flags.some((v) => typeof v === "boolean") || flags.some((v) => v !== undefined && typeof v !== "boolean")) throw capErr("invalid_image_preferences", "图像能力偏好无效。");
    const { name, modelId, imageProfile, defaults, routing, maxOutputs } = cap;
    const { adapter, baseUrl, credentialProviderId, customAdapter } = snapshot.connections.find((x) => x.id === cap.connectionId)!;
    return caps(c).configure({
      commandId: cmdId(b.commandId), id, expectedRevision: imgRev(b.expectedRevision),
      name, adapter, modelId, baseUrl, credentialProviderId, imageProfile, defaults, routing, customAdapter, maxOutputs,
      enabled: (b.enabled as boolean | undefined) ?? cap.enabled,
      isDefault: (b.isDefault as boolean | undefined) ?? cap.isDefault,
      allowTaskGeneration: (b.allowTaskGeneration as boolean | undefined) ?? cap.allowTaskGeneration,
    });
  }),
  ["GET", MC, (c) => c.hub.modelConfiguration.workspace(c.parsedUrl.searchParams.get("clientId") as string)],
  mc("POST", "/prepare", ["clientId", "providerId", "name", "api", "baseUrl", "preset"], (m, b) => m.prepare(b as never)),
  mc("PUT", "/draft", [...MC_KEYS, "provider", "selectedModelIds", "defaultModelId"], (m, b) => m.updateDraft(b as never)),
  mc("DELETE", "/draft", MC_KEYS, async (m, b) => {
    await m.discard(...mcArgs(b));
    return { removed: true };
  }),
  mc("POST", "/credential", [...MC_KEYS, "apiKey"], (m, b) => m.supplyCredential(b as never)),
  mc("POST", "/discover", MC_KEYS, (m, b) => m.discover(...mcArgs(b))),
  mc("POST", "/test", [...MC_KEYS, "modelId", "commandId"], (m, b, c) => m.test(b as never, c.signal)),
  mc("POST", "/save", [...MC_KEYS, "commandId"], (m, b) => m.save(b as never)),
  ["GET", "/api/skills", (c) => c.hub.skills.snapshot()],
  ["POST", "/api/skills/import", (c) => {
    assertHttpSameOrigin(c, { code: "skill_origin_required", message: "请在 Kulo 中导入技能。" });
    if (!c.authority.hasOwnerHubControl || c.authority.isSshPrincipal) {
      throw new SkillError(403, "skill_owner_required", "仅主人设备控制台可导入技能。");
    }
    return c.hub.skills.manage(compact({
      action: "import" as const, source: reqStr(c.body.source, c.err, 4096),
      expectedRevision: reqInt(c.body.expectedRevision, c.err), commandId: reqStr(c.body.commandId, c.err), audiences: c.body.audiences as never,
    }));
  }, { keys: ["source", ...REV_CMD, "audiences"], err: skillErr("导入技能参数无效。") }],
  [["PATCH", "DELETE"], /^\/api\/skills\/(?!import$)([^/]+)$/, async (c) => {
    const editing = c.req.method === "PATCH";
    const bad = skillErr("技能操作参数无效。");
    const b = await readCheckedObj(c, editing ? ["enabled", "audiences", ...REV_CMD] : REV_CMD, bad);
    const idErr = skillErr("技能标识无效。");
    const id = decodeUriParam(c.match![1]!, idErr);
    if (!id || id.length > 256 || /[\x00-\x1f\x7f/\\]/.test(id)) throw idErr();
    const action: "enable" | "disable" | "remove" = editing ? (reqBool(b.enabled, bad) ? "enable" : "disable") : "remove";
    return c.hub.skills.manage(compact({ id, action, expectedRevision: reqInt(b.expectedRevision, bad), commandId: reqStr(b.commandId, bad), audiences: editing ? (b.audiences as never) : undefined }));
  }],
  ["GET", "/api/search", (c) => srch(c).snapshot()],
  ["POST", "/api/search/plans", async (c) => {
    if (typeof c.body.apiKey === "string" && c.isHubSecret(c.body.apiKey)) throw projErr("invalid_search_credential", "搜索服务需要独立的 API Key。");
    await srch(c).configure(c.body as never);
    return srch(c).snapshot();
  }, { json: "obj" }],
  ["PATCH", "/api/search/order", (c) => {
    if (!Array.isArray(c.body.ids) || c.body.ids.some((id) => typeof id !== "string")) throw c.err();
    return srch(c).reorder(c.body.ids as string[], c.body.expectedRevision as number);
  }, { keys: ["ids", "expectedRevision"], err: () => projErr("invalid_search_order", "搜索方案排序无效。") }],
  ["DELETE", "/api/search/plans/:id", async (c) => {
    await srch(c).remove(pid(c), Number(qStr(c, "expectedRevision")));
    return srch(c).snapshot();
  }],
  ["POST", "/api/search/plans/:id/test", async (c) => {
    const result = await srch(c).test(pid(c), c.body.expectedRevision as number, c.signal);
    if (!c.res.destroyed) return { snapshot: await srch(c).snapshot(), result };
  }, { keys: ["expectedRevision"], err: () => projErr("invalid_search_test", "搜索测试参数无效。") }],
  ["POST", /^\/api\/capabilities\/inputs\/([^/]+)$/, async (c) => {
    const id = decodeUriParam(c.match![1]!, () => projErr("invalid_capability_input", "配置输入标识无效。"));
    const clientId = reqStr(c.body.clientId, c.err, 120);
    const secret = optStr(c.body.secret, c.err);
    const cancel = optBool(c.body.cancel, c.err);
    await caps(c).submitInput(id, clientId, compact({ secret, cancel }));
    return c.hub.getCapabilitiesSnapshot(clientId);
  }, { keys: ["clientId", "secret", "cancel"], err: () => projErr("invalid_capability_input", "配置输入无效。") }],
  ["GET", /^\/api\/envs\/([^/]+)\/system-permissions$/, (c) => handleSystemPermissions(c, false)],
  ["POST", /^\/api\/envs\/([^/]+)\/system-permissions\/guide$/, (c) => handleSystemPermissions(c, true)],
  ["GET", "/api/ui/cards/:cardId", async (c) => {
    const card = await c.hub.uiCards.get(c.params.cardId!);
    if (!card) throw new UiCardError("ui_card_not_found", "卡片不存在。", 404);
    return { card };
  }],
  ["POST", "/api/ui/cards/:cardId/actions", (c) => {
    const body = c.body as unknown as P.UiActionInput;
    if (!body || body.cardId !== c.params.cardId) throw new UiCardError("invalid_ui_action", "卡片操作格式无效。");
    if (body.cardId.startsWith("uic_service_") && (!c.authority.hasOwnerHubControl || c.authority.isSshPrincipal) && !c.authority.isTrustedMobilePeer) {
      throw new UiCardError("content_scope_denied", "请在受信任的 Kulo 客户端确认。", 403);
    }
    return c.hub.submitUiAction(body, { approverPrincipalId: c.authority.principalId });
  }, { json: "any", maxBytes: 128 * 1024 }],
  mcpRow("GET", "/config", (_p, c) => c.hub.mcpApps.getConfig()),
  mcpRow("POST", "/views", (p, c) => {
    if (c.body.expectedRevision !== undefined) reqInt(c.body.expectedRevision, mcpBad("expectedRevision 必须为正整数。"), 1);
    return jsonResponse(201, { view: c.hub.mcpApps.createView(p, c.body as never) });
  }, { keys: ["connectionId", "resourceUri", "toolName", "title", "resultRef", "expectedRevision"], maxBytes: 32 * 1024, err: mcpBad("创建视图请求包含未定义参数。") }),
  mcpRow("DELETE", "/views/:viewId", (p, c) => c.hub.mcpApps.closeView(p, c.params.viewId!)),
  mcpRow(["GET", "POST"], "/resource", async (p, c) => {
    const payload = c.req.method === "GET"
      ? compact({ viewId: qStr(c, "viewId") ?? "", uri: qStr(c, "uri") })
      : await readCheckedObj(c, ["viewId", "uri"], mcpBad("资源请求包含未定义参数。"), 16 * 1024);
    return { resource: await c.hub.mcpApps.readResource(p, payload as never, c.signal) };
  }),
  mcpRow("POST", "/call", async (p, c) => ({ call: await c.hub.mcpApps.callTool(p, c.body as never, c.signal) }),
    { keys: ["viewId", "toolName", "arguments"], maxBytes: 96 * 1024, err: mcpBad("工具调用请求包含未定义参数。") }),
  ["POST", "/api/topics/:topicId/side-questions", async (c) => ({
    sideQuestion: await sq(c).createSideQuestion(c.params.topicId!, compact({
      ...parseOptFields(c.body, [
        ["question", P.SIDE_QUESTION_QUESTION_MAX_CHARS, true], ["quoteSnippet", P.SIDE_QUESTION_QUOTE_MAX_CHARS * 4, true],
        ["title", P.SIDE_QUESTION_TITLE_MAX_CHARS * 2], ["requestId", 256],
      ], sideErr),
      sourceMessageId: parseOptionalPosInt(c.body.sourceMessageId, sideErr("sourceMessageId")),
      expectedParentConversationId: parseOptionalPosInt(c.body.expectedParentConversationId, sideErr("expectedParentConversationId")),
    }), BG),
  }), { json: "obj", maxBytes: 64 * 1024, sameOrigin: sideOrigin("发起") }],
  ["GET", "/api/topics/:topicId/side-questions/active", async (c) => ({ sideQuestion: await sq(c).getActiveSideQuestion(c.params.topicId!, BG) })],
  ["GET", "/api/side-questions/:id", async (c) => ({ sideQuestion: await sq(c).getSideQuestion(pid(c), BG) })],
  ["DELETE", "/api/side-questions/:id", (c) => sq(c).closeSideQuestion(pid(c), BG), { sameOrigin: sideOrigin("关闭") }],
  ["POST", "/api/side-questions/:id/messages", async (c) => {
    const question = parseOptionalStr(c.body.question ?? c.body.content, P.SIDE_QUESTION_QUESTION_MAX_CHARS, true, sideErr("question"));
    if (!question) throw new SideQuestionError(400, "empty_question", "请输入支线提问内容。");
    const requestId = parseOptionalStr(c.body.requestId, 256, false, sideErr("requestId"));
    return { sideQuestion: await sq(c).sendMessage(pid(c), compact({ question, requestId }), BG) };
  }, { json: "obj", maxBytes: 64 * 1024, sameOrigin: { code: "side_question_origin_required", message: "请在 Kulo 中发送支线消息。" } }],
  ["GET", "/api/projects/directories", (c) => {
    assertProjectDataPolicy(qStr(c, "dataPolicy") ?? qStr(c, "data_policy"));
    const deviceId = qStr(c, "deviceId")?.trim();
    if (!deviceId) throw projErr("invalid_device", "请选择设备。");
    return c.hub.envManager.listProjectDirectories(deviceId, qStr(c, "path"));
  }],
  ["GET", "/api/projects", async (c) => ({ projects: await prj(c).list() })],
  ["POST", "/api/projects", async (c) => {
    assertProjectDataPolicy(c.body.dataPolicy);
    assertProjectDataPolicy(c.body.data_policy);
    const bad = () => projErr("invalid_project", "目录名称、设备和目录无效。");
    return jsonResponse(201, {
      project: await prj(c).create({
        name: reqStr(c.body.name, bad), deviceId: reqStr(c.body.deviceId, bad), workspaceDir: reqStr(c.body.workspaceDir, bad),
        commandId: optStr(c.body.commandId, bad) ?? randomUUID(), createDirectory: optBool(c.body.createDirectory, bad),
      }),
    });
  }, { json: "obj" }],
  ["POST", "/api/projects/:id/checkpoints", async (c) => {
    if (!isDesktopOwnerAuth(c.authority, c.parsedUrl)) throw projErr("project_owner_required", "请在授权电脑上管理检查点。", 403);
    return workspaceCheckpoints(c.hub, pid(c), parseCheckpointCommand(c.body));
  }, { json: "obj", sameOrigin: { code: "project_owner_required", message: "请在 Kulo 中管理检查点。" } }],
  ["POST", "/api/projects/:id/reauthorize", async (c) => {
    if (!isDesktopOwnerAuth(c.authority, c.parsedUrl)) throw projErr("project_owner_required", "请在授权电脑上重新授权目录。", 403);
    const bad = () => projErr("invalid_project", "请确认要重新授权的设备和目录。");
    const id = pid(c);
    await prj(c).ensureAuthorized(id, BG, {
      revision: reqInt(c.body.revision, bad, 1), deviceId: reqStr(c.body.deviceId, bad), workspaceDir: reqStr(c.body.workspaceDir, bad),
    });
    return { projects: await prj(c).list() };
  }, { json: "obj", sameOrigin: { code: "project_owner_required", message: "请在 Kulo 中授权目录。" } }],
  ["PATCH", "/api/projects/:id", async (c) => {
    assertProjectDataPolicy(c.body.dataPolicy);
    assertProjectDataPolicy(c.body.data_policy);
    if (c.body.deviceId !== undefined || c.body.workspaceDir !== undefined) throw projErr("project_binding_tool_required", "请通过 Kulo 重新关联目录。");
    const bad = () => projErr("invalid_project", "目录修改参数无效。");
    return {
      project: await prj(c).patch(pid(c), {
        name: optStr(c.body.name, bad), notes: optStr(c.body.notes, bad),
        expectedRevision: c.body.expectedRevision === undefined ? undefined : reqInt(c.body.expectedRevision, bad, 1),
      }),
    };
  }, { json: "obj" }],
  ["DELETE", "/api/projects/:id", (c) => prj(c).remove(pid(c), { stopTasks: optBool(c.body.stopTasks, () => projErr("invalid_project", "删除参数无效。")) }), { json: "obj" }],
  ["POST", "/api/tickets/:id/resume-override", (c) => c.hub.resumeTicketWithOverride(
    pid(c),
    parseOptFields(c.body, [["commandId", 256], ["provider", 200], ["modelId", 300], ["thinkingLevel", 64], ["note", 2000, true]], resumeErr) as never,
    BG, c.authority.principalId,
  ), { json: "obj", maxBytes: 32 * 1024, sameOrigin: { code: "ticket_resume_origin_required", message: "请在 Kulo 中恢复任务。" } }],
  ["GET", "/api/tickets/:id/deliverables", (c) => c.hub.listTicketDeliverables(pid(c), qCtx(c), hasPersonalAccess(c.authority))],
  ["GET", "/api/tickets/:id/deliverables/:fileId", async (c) => {
    const { file, bytes } = await c.hub.readTicketDeliverable(pid(c), c.params.fileId!, qCtx(c), hasPersonalAccess(c.authority));
    writeResponse(c.res, 200, {
      "content-type": file.mimeType, "content-length": bytes.byteLength, "cache-control": "no-store",
      "content-disposition": `attachment; filename*=UTF-8''${encodeDispositionFilename(file.name)}`,
      "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
    }, bytes);
  }],
  ["POST", "/api/tickets/:id/computer-handoff", async (c) => {
    const action = c.body.action === "done" || c.body.action === "cancel" ? c.body.action : undefined;
    if (!action) return jsonResponse(400, { error: "无效的人工接管操作。" });
    await c.hub.harness.commit((tx) => assertTicketOperationInTx(tx, pid(c)), BG);
    return c.hub.resolveComputerHandoff(pid(c), action, typeof c.body.note === "string" ? c.body.note.slice(0, 1000) : undefined);
  }, { json: "obj" }],
  ["POST", "/api/tickets/:id/retry", async (c) => ({ ticket: await c.hub.retryTicket(pid(c)) })],
  ["GET", "/api/conversations/search", (c) => c.hub.searchConversations(
    compact({
      query: qStr(c, "q") ?? "", topicId: qStr(c, "topicId"), cursor: qStr(c, "cursor"), limit: qNum(c, "limit"),
      view: qStr(c, "view") as P.ConversationSearchInput["view"], scope: qStr(c, "scope") as P.ConversationSearchInput["scope"],
      sender: qStr(c, "sender"), after: qNum(c, "after"), before: qNum(c, "before"),
    }), qCtx(c),
  )],
  ["GET", /^\/api\/topics\/([^/]+)\/messages\/([^/]+)$/, (c) => c.hub.getTopicMessageWindow(decodeConversationTopicId(c.match![1]!), Number(c.match![2]), qCtx(c))],
  ["GET", /^\/api\/topics\/([^/]+)\/files$/, (c) => c.hub.listTopicFiles(decodeConversationTopicId(c.match![1]!), compact({ cursor: qStr(c, "cursor"), limit: qNum(c, "limit") }), qCtx(c))],
  ["GET", "/api/topics/:topicId/messages", (c) => c.hub.getTopicHistory(c.params.topicId!, Number(qStr(c, "before")))],
  ["GET", "/api/topics", async (c) => ({ items: await c.hub.listTopics() })],
  ["POST", "/api/topics", (c) => {
    const title = optStr(c.body.title, () => projErr("invalid_topic", "会话名称无效。"));
    const projectId = c.body.projectId === null ? null : optStr(c.body.projectId, () => projErr("invalid_project", "目录授权无效。"));
    const draft = optBool(c.body.draft, () => projErr("invalid_topic", "会话参数无效。"));
    return c.hub.createTopic(title, undefined, projectId, draft !== undefined ? { draft } : undefined);
  }, { json: "obj" }],
  ["POST", "/api/topics/root/archive", (c) => {
    if (!((c.authority.hasOwnerHubControl && !c.authority.isSshPrincipal) || c.authority.isTrustedMobilePeer === true)) {
      throw projErr("main_archive_owner_required", "需要主脑管理权限才能归档主对话。", 403);
    }
    return c.hub.archiveMainConversation({ expectedConversationId: reqInt(c.body.expectedConversationId, c.err, 1) });
  }, {
    keys: ["expectedConversationId"], err: () => projErr("invalid_archive_request", "请提供有效的主对话会话 ID。"),
    sameOrigin: { code: "main_archive_origin_required", message: "请在 Kulo 中归档主对话。" },
  }],
  ["POST", "/api/topics/:topicId/retry", (c) => {
    const topicId = c.params.topicId!, expectedConversationId = parseOptionalPosInt(c.body.expectedConversationId, () => projErr("invalid_request", "会话代次无效。"));
    if (c.body.retryOf !== undefined) return c.hub.deliverClientMessage({
      type: "chat.retry", topicId, expectedConversationId, requestId: c.body.requestId as string,
      retryOf: c.body.retryOf as Extract<P.ClientToHubMessage, { type: "chat.retry" }>["retryOf"],
    }, c.authority.principalId);
    return c.hub.retryTurn(topicId, `retry:${Date.now()}`, undefined, undefined, expectedConversationId);
  }, { json: "obj" }],
  ["POST", "/api/topics/:topicId/compact", async (c) => {
    const out = await c.hub.compactTopic(c.params.topicId!);
    return jsonResponse(out.compacted ? 202 : 200, out);
  }],
  ["PATCH", "/api/topics/:id", (c) => {
    const td = c.body.targetDeviceId;
    if (td !== undefined && td !== null && (typeof td !== "string" || td.length > 256 || /[\u0000-\u001f]/.test(td))) throw projErr("invalid_target_device", "目标设备标识无效。");
    return c.hub.patchTopic(pid(c), c.body as never);
  }, { json: "obj" }],
  ["DELETE", "/api/topics/:id", (c) => c.hub.deleteTopic(pid(c), undefined, { stopTasks: optBool(c.body.stopTasks, () => projErr("invalid_project", "删除参数无效。")) }), { json: "obj" }],
  ["GET", "/api/usage", (c) => c.hub.computeUsageStats((qStr(c, "range") === "7" || qStr(c, "range") === "30" ? qStr(c, "range") : "today") as "today" | "7" | "30")],
  ["GET", "/api/scheduled-tasks", async (c) => ({ tasks: await c.hub.listScheduledTasks() })],
  ["POST", "/api/scheduled-tasks/:id/stop", async (c) => ({ task: await c.hub.stopScheduledTask(pid(c)) })],
  ["DELETE", "/api/scheduled-tasks/:id", async (c) => {
    await c.hub.deleteScheduledTask(pid(c));
    return { ok: true };
  }],
]);

export async function handleAppRoutes(ctx: Ctx): Promise<boolean> {
  if (await runHubRouter(router, ctx)) return true;
  const { pathname: p } = ctx;
  const send404 = (body: Record<string, string>): true => {
    ctx.sendJson(ctx.res, 404, body);
    return true;
  };
  if (p.startsWith(`${IMG}/`)) return send404({ error: "图像配置操作不存在。" });
  if (p === MC || p.startsWith(`${MC}/`)) return send404({ error: "模型配置操作不存在。" });
  if (p === MCP || p.startsWith(`${MCP}/`)) {
    assertMcpHost(ctx);
    return send404({ error: "MCP App 接口不存在。", code: "mcp_app_route_not_found" });
  }
  return false;
}
