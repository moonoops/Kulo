import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { CapabilityError } from "../capabilities.js";
import { decodeConversationTopicId } from "../conversation-query.js";
import type { HttpMethod } from "../core/http-router.js";
import { compact } from "../core/validation.js";
import { DeviceConnectionError } from "../devices.js";
import type { KuloHub } from "../hub.js";
import { imageSetupIdentifier } from "../image-configuration.js";
import { McpAppError } from "../mcp-app-bridge.js";
import { ModelConfigurationError } from "../model-configuration.js";
import { ProjectError } from "../projects.js";
import { SideQuestionError } from "../side-questions.js";
import { SkillError } from "../skills.js";
import { UiCardError } from "../ui-cards.js";
import {
  assertAllowedKeys, assertHttpSameOrigin, createHubRouter, decodeUriParam,
  encodeDispositionFilename, jsonResponse, optBool, optStr, parseOptionalPosInt,
  parseOptionalStr, qNum, qStr, queryContextFromSignal, readCheckedObj, reqBool,
  reqInt, reqStr, runHubRouter, writeResponse, type HubHttpRouteContext, type HubRouteCtx, type RouteRow,
} from "./context.js";

const capErr = (code: string, msg: string, status = 400) => new CapabilityError(status, code, msg);
const projErr = (code: string, msg: string, status = 400) => new ProjectError(status, code, msg);
const devErr = (msg: string, status: number, code: string) => new DeviceConnectionError(msg, status, code);
const skillErr = (msg: string) => () => new SkillError(400, "invalid_skill_request", msg);
const mcpBad = (m: string) => () => new McpAppError(400, "mcp_app_invalid_request", m);
const imgBad = () => capErr("invalid_image_setup_request", "图像配置请求包含无效字段。");
const modelBad = () => new ModelConfigurationError(400, "invalid_model_configuration_request", "模型配置请求包含无效字段。");
const sideErr = (f: string) => () => new SideQuestionError(400, "invalid_side_question_request", `参数 ${f} 无效。`);
const resumeErr = (f: string) => () => projErr("invalid_resume_request", `参数 ${f} 无效。`);
const IMG_ID = /^\/api\/capabilities\/image\/(?!draft$|discover$|import$|routing$)([^/]+)$/;
const IMG_SUB = /^\/api\/capabilities\/image\/(?!draft$|discover$|import$|routing$)([^/]+)\/(check|test)$/;
const MC = "/api/settings/model-configuration";
const MCP_ORIGIN = { code: "mcp_app_origin_required", message: "请在 Kulo 宿主页中访问 MCP App 接口。" };
const SYS_ORIGIN = { code: "system_permissions_origin_required", message: "请在 Kulo 中检查和授权系统权限。" };
const checkRev = (v: unknown) => reqInt(v, () => capErr("invalid_image_setup_revision", "图像配置版本无效。"));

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

function assertMcpHost(c: HubHttpRouteContext): string {
  assertHttpSameOrigin(c, MCP_ORIGIN);
  if (c.authority.authSource !== "bearer" || !c.authority.principalId) throw new McpAppError(401, "mcp_app_bearer_required", "MCP App 接口仅支持 Bearer 鉴权，禁止 URL 令牌。");
  const origin = c.requestOrigin(c.req);
  if (origin) c.hub.mcpApps.allowHostOrigin(origin);
  return c.authority.principalId;
}

async function handleSystemPermissions(c: HubRouteCtx<HubHttpRouteContext>, guide: boolean) {
  assertHttpSameOrigin(c, SYS_ORIGIN);
  const badId = () => devErr("设备标识无效。", 400, "system_permissions_invalid_device");
  const envId = decodeUriParam(c.match![1]!, badId);
  if (!envId || envId.length > 256 || /[\x00-\x1f\x7f]/.test(envId)) throw badId();
  let kind: "accessibility" | "screen" | undefined;
  if (guide) {
    const bad = () => devErr("请选择需要授权的桌面权限。", 400, "system_permissions_invalid_request");
    const b = await readCheckedObj(c, ["kind"], bad, 1024);
    if (b.kind !== "accessibility" && b.kind !== "screen") throw bad();
    kind = b.kind;
  }
  const desc = c.hub.envManager.getEnvDescriptor(envId);
  if (!desc) throw devErr("未找到此设备，请刷新设备列表。", 404, "system_permissions_device_not_found");
  if (!desc.online) throw devErr("设备已离线，请连接后重新检查。", 503, "system_permissions_device_offline");
  if (desc.platform !== "darwin") {
    if (guide) throw devErr("此设备不支持 macOS 系统权限引导。", 409, "system_permissions_unsupported");
    return { platform: desc.platform, permissions: [{ kind: "accessibility", state: "unsupported" }, { kind: "screen", state: "unsupported" }] } satisfies P.DesktopSystemPermissions;
  }
  if (!desc.capabilities.includes("agent-desktop")) throw devErr("请在目标设备启用桌面操作后重新检查。", 409, "system_permissions_desktop_disabled");
  const req = guide ? { tool: "desktop" as const, action: "permission-guide" as const, kind } : { tool: "desktop" as const, action: "permissions" as const };
  const result = await c.hub.envManager.requestComputerUse(envId, req, c.signal).catch(() => {
    throw devErr("设备未能确认权限状态，请检查连接后重试；旧版本设备需要先更新。", 503, "system_permissions_device_unavailable");
  });
  if (!result.ok) {
    const old = ["INVALID_INPUT", "CLI_INVALID_OUTPUT", "INVALID_TOOL_OUTPUT"].includes(result.error?.code ?? "");
    throw devErr(
      old ? "目标设备尚不支持此权限操作，请更新设备后重试。" : guide ? "未能开启系统权限引导，请在目标设备检查系统设置后重试。" : "未能检查系统权限，请检查目标设备的桌面工具后重试。",
      502, old ? "system_permissions_update_required" : "system_permissions_check_failed",
    );
  }
  if (!P.isDesktopSystemPermissions(result.data) || result.data.platform !== desc.platform || (guide ? result.data.guide === undefined : result.data.guide !== undefined)) {
    throw devErr("目标设备返回的权限状态无效，请更新设备后重新检查。", 502, "system_permissions_invalid_response");
  }
  if (!c.res.destroyed) return result.data;
}

const mc = (
  method: HttpMethod, sub: string, keys: readonly string[],
  run: (m: KuloHub["modelConfiguration"], b: Record<string, unknown>, c: HubRouteCtx<HubHttpRouteContext>) => unknown,
): RouteRow<HubHttpRouteContext> => [method, `${MC}${sub}`, (c) => run(c.hub.modelConfiguration, c.body, c), { keys, err: modelBad }];

const router = createHubRouter<HubHttpRouteContext>([
  ["GET", "/api/capabilities", (c) => c.hub.getCapabilitiesSnapshot(qStr(c, "clientId"))],
  ["PUT", "/api/capabilities/computer-use", (c) => c.hub.configureComputerUse({
    browserEnabled: reqBool(c.body.browserEnabled, c.err), desktopEnabled: reqBool(c.body.desktopEnabled, c.err),
    expectedRevision: reqInt(c.body.expectedRevision, c.err), commandId: reqStr(c.body.commandId, c.err),
  }), { keys: ["browserEnabled", "desktopEnabled", "expectedRevision", "commandId"], err: () => capErr("invalid_computer_use", "电脑操控开关参数无效。") }],
  ["POST", "/api/capabilities/image/draft", (c) => c.hub.imageConfiguration.updateDraft(c.body as never), { keys: ["clientId", "config", "expectedRevision"], err: imgBad }],
  ["DELETE", "/api/capabilities/image/draft", async (c) => {
    const rev = c.body.expectedRevision === undefined ? undefined : checkRev(c.body.expectedRevision);
    await c.hub.imageConfiguration.discardDraft(imageSetupIdentifier(c.body.clientId, "窗口标识"), rev);
    return { removed: true };
  }, { keys: ["clientId", "expectedRevision"], err: imgBad }],
  ["POST", "/api/capabilities/image/draft/save", (c) => c.hub.imageConfiguration.saveDraft({
    clientId: imageSetupIdentifier(c.body.clientId, "窗口标识"), expectedRevision: checkRev(c.body.expectedRevision), commandId: imageSetupIdentifier(c.body.commandId, "操作标识"),
  }), { keys: ["clientId", "expectedRevision", "commandId"], err: imgBad }],
  [["GET", "POST"], "/api/capabilities/image/discover", async (c) => {
    const b = c.req.method === "POST" ? await c.readJsonObject(c.req) : { clientId: c.parsedUrl.searchParams.get("clientId") };
    assertAllowedKeys(b, ["clientId", "providerIds"], imgBad);
    return c.hub.imageConfiguration.discover(imageSetupIdentifier(b.clientId, "窗口标识"), b.providerIds as string[] | undefined);
  }],
  ["POST", "/api/capabilities/image/import", (c) => c.hub.imageConfiguration.importModels(c.body as never),
    { keys: ["clientId", "discoveryId", "candidateIds", "commandId", "allowTaskGeneration"], err: imgBad }],
  ["PUT", "/api/capabilities/image/routing", async (c) => (await c.hub.capabilities.configureRouting(c.body as never)).settings, { keys: ["settings", "expectedRevision", "commandId"], err: imgBad }],
  ["POST", IMG_SUB, async (c) => {
    const { id } = await resolveImageCap(c.hub, c.match![1]!);
    if (c.match![2] === "check") {
      await readCheckedObj(c, [], imgBad);
      return c.hub.capabilities.check(id);
    }
    const b = await readCheckedObj(c, ["clientId", "commandId", "prompt"], imgBad);
    if (b.prompt !== undefined && (typeof b.prompt !== "string" || !b.prompt.trim() || b.prompt.length > 32_000)) throw capErr("invalid_image_test_prompt", "测试提示词无效。");
    return c.hub.testImageCapability(id, { clientId: imageSetupIdentifier(b.clientId, "窗口标识"), commandId: imageSetupIdentifier(b.commandId, "操作标识"), prompt: b.prompt as string | undefined });
  }],
  ["DELETE", IMG_ID, async (c) => {
    const { id } = await resolveImageCap(c.hub, c.match![1]!);
    await c.hub.capabilities.remove(id, checkRev(c.body.expectedRevision), imageSetupIdentifier(c.body.commandId, "操作标识"));
    return { removed: true };
  }, { keys: ["expectedRevision", "commandId"], err: imgBad }],
  ["PATCH", IMG_ID, async (c) => {
    const { id, snapshot, capability } = await resolveImageCap(c.hub, c.match![1]!);
    const b = c.body;
    const flags = [b.enabled, b.isDefault, b.allowTaskGeneration];
    if (!flags.some((v) => typeof v === "boolean") || flags.some((v) => v !== undefined && typeof v !== "boolean")) throw capErr("invalid_image_preferences", "图像能力偏好无效。");
    const conn = snapshot.connections.find((item) => item.id === capability.connectionId)!;
    return c.hub.capabilities.configure({
      commandId: imageSetupIdentifier(b.commandId, "操作标识"), id, expectedRevision: checkRev(b.expectedRevision),
      name: capability.name, adapter: conn.adapter, modelId: capability.modelId, baseUrl: conn.baseUrl,
      credentialProviderId: conn.credentialProviderId, imageProfile: capability.imageProfile, defaults: capability.defaults,
      routing: capability.routing, customAdapter: conn.customAdapter, maxOutputs: capability.maxOutputs,
      enabled: (b.enabled as boolean | undefined) ?? capability.enabled,
      isDefault: (b.isDefault as boolean | undefined) ?? capability.isDefault,
      allowTaskGeneration: (b.allowTaskGeneration as boolean | undefined) ?? capability.allowTaskGeneration,
    });
  }, { keys: ["enabled", "isDefault", "allowTaskGeneration", "expectedRevision", "commandId"], err: imgBad }],
  ["GET", MC, (c) => c.hub.modelConfiguration.workspace(c.parsedUrl.searchParams.get("clientId") as string)],
  mc("POST", "/prepare", ["clientId", "providerId", "name", "api", "baseUrl", "preset"], (m, b) => m.prepare(b as never)),
  mc("PUT", "/draft", ["clientId", "draftId", "expectedRevision", "provider", "selectedModelIds", "defaultModelId"], (m, b) => m.updateDraft(b as never)),
  mc("DELETE", "/draft", ["clientId", "draftId", "expectedRevision"], async (m, b) => {
    await m.discard(b.clientId as string, b.expectedRevision as number, b.draftId as string | undefined);
    return { removed: true };
  }),
  mc("POST", "/credential", ["clientId", "draftId", "expectedRevision", "apiKey"], (m, b) => m.supplyCredential(b as never)),
  mc("POST", "/discover", ["clientId", "draftId", "expectedRevision"], (m, b) => m.discover(b.clientId as string, b.expectedRevision as number, b.draftId as string | undefined)),
  mc("POST", "/test", ["clientId", "draftId", "expectedRevision", "modelId", "commandId"], (m, b, c) => m.test(b as never, c.signal)),
  mc("POST", "/save", ["clientId", "draftId", "expectedRevision", "commandId"], (m, b) => m.save(b as never)),
  ["GET", "/api/skills", (c) => c.hub.skills.snapshot()],
  ["POST", "/api/skills/import", (c) => c.hub.skills.manage(compact({
    action: "import" as const, source: reqStr(c.body.source, c.err, 4096),
    expectedRevision: reqInt(c.body.expectedRevision, c.err), commandId: reqStr(c.body.commandId, c.err), audiences: c.body.audiences as never,
  })), { keys: ["source", "expectedRevision", "commandId", "audiences"], err: skillErr("导入技能参数无效。") }],
  [["PATCH", "DELETE"], /^\/api\/skills\/(?!import$)([^/]+)$/, async (c) => {
    const editing = c.req.method === "PATCH";
    const bad = skillErr("技能操作参数无效。");
    const b = await readCheckedObj(c, editing ? ["enabled", "audiences", "expectedRevision", "commandId"] : ["expectedRevision", "commandId"], bad);
    const idErr = skillErr("技能标识无效。");
    const id = decodeUriParam(c.match![1]!, idErr);
    if (!id || id.length > 256 || /[\x00-\x1f\x7f/\\]/.test(id)) throw idErr();
    return c.hub.skills.manage(compact({
      id, action: editing ? (reqBool(b.enabled, bad) ? ("enable" as const) : ("disable" as const)) : ("remove" as const),
      expectedRevision: reqInt(b.expectedRevision, bad), commandId: reqStr(b.commandId, bad), audiences: editing ? (b.audiences as never) : undefined,
    }));
  }],
  ["GET", "/api/extensions", (c) => c.hub.extensions.snapshot(qStr(c, "clientId"))],
  ["POST", "/api/extensions/:id/operations", (c) => {
    if (Object.keys(c.body).some((k) => !["operation", "expectedRevision", "commandId", "clientId"].includes(k))) return jsonResponse(400, { error: "扩展操作参数无效。" });
    return c.hub.extensions.request({ ...c.body, id: c.params.id } as unknown as P.ExtensionOperationRequest);
  }, { json: "obj" }],
  ["GET", "/api/search", (c) => c.hub.search.snapshot()],
  ["POST", "/api/search/plans", async (c) => {
    if (typeof c.body.apiKey === "string" && c.isHubSecret(c.body.apiKey)) throw projErr("invalid_search_credential", "搜索服务需要独立的 API Key。");
    await c.hub.search.configure(c.body as never);
    return c.hub.search.snapshot();
  }, { json: "obj" }],
  ["PATCH", "/api/search/order", (c) => {
    if (!Array.isArray(c.body.ids) || c.body.ids.some((id) => typeof id !== "string")) throw c.err();
    return c.hub.search.reorder(c.body.ids as string[], c.body.expectedRevision as number);
  }, { keys: ["ids", "expectedRevision"], err: () => projErr("invalid_search_order", "搜索方案排序无效。") }],
  ["DELETE", "/api/search/plans/:id", async (c) => {
    await c.hub.search.remove(c.params.id!, Number(qStr(c, "expectedRevision")));
    return c.hub.search.snapshot();
  }],
  ["POST", "/api/search/plans/:id/test", async (c) => {
    const result = await c.hub.search.test(c.params.id!, c.body.expectedRevision as number, c.signal);
    if (!c.res.destroyed) return { snapshot: await c.hub.search.snapshot(), result };
  }, { keys: ["expectedRevision"], err: () => projErr("invalid_search_test", "搜索测试参数无效。") }],
  ["POST", "/api/capabilities/flow", async (c) => {
    const clientId = reqStr(c.body.clientId, c.err, 120);
    const envId = reqStr(c.body.envId, c.err, 180);
    const commandId = reqStr(c.body.commandId, c.err, 180);
    const name = optStr(c.body.name, c.err);
    const ws = await c.hub.capabilities.snapshot();
    const conn = ws.connections.find((x) => x.adapter === "flow-browser" && x.browserEnvId === envId);
    const cap = conn ? ws.capabilities.find((x) => x.connectionId === conn.id && x.kind === "video") : undefined;
    const saved = await c.hub.capabilities.configure(compact({
      commandId, id: cap?.id, expectedRevision: cap?.revision, name: cap?.name ?? (name?.trim() || "Google Flow"),
      adapter: "flow-browser" as const, modelId: "auto", browserEnvId: envId, enabled: true, allowTaskGeneration: true,
    }));
    const input = saved.status !== "ready" ? await c.hub.capabilities.requestInput(saved.id, "browser", clientId) : undefined;
    return compact({ capability: saved, input, snapshot: await c.hub.getCapabilitiesSnapshot(clientId) });
  }, { keys: ["clientId", "envId", "commandId", "name"], err: () => capErr("invalid_capability_flow", "Google Flow 连接参数无效。") }],
  ["POST", /^\/api\/capabilities\/inputs\/([^/]+)(\/browser)?$/, async (c) => {
    const clientId = reqStr(c.body.clientId, c.err, 120);
    const secret = optStr(c.body.secret, c.err);
    const cancel = optBool(c.body.cancel, c.err);
    if (c.match![2] && secret !== undefined) throw projErr("invalid_capability_input", "浏览器登录不接受密钥。");
    await c.hub.capabilities.submitInput(decodeURIComponent(c.match![1]!), clientId, compact({ secret, cancel }));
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
    return c.hub.submitUiAction(body, { approverPrincipalId: c.authority.principalId });
  }, { json: "any", maxBytes: 128 * 1024 }],
  ["GET", "/api/mcp-apps/config", (c) => {
    assertMcpHost(c);
    return c.hub.mcpApps.getConfig();
  }],
  ["POST", "/api/mcp-apps/views", (c) => {
    const principal = assertMcpHost(c);
    if (c.body.expectedRevision !== undefined) reqInt(c.body.expectedRevision, mcpBad("expectedRevision 必须为正整数。"), 1);
    return jsonResponse(201, { view: c.hub.mcpApps.createView(principal, c.body as never) });
  }, { keys: ["connectionId", "resourceUri", "toolName", "title", "resultRef", "expectedRevision"], maxBytes: 32 * 1024, err: mcpBad("创建视图请求包含未定义参数。") }],
  ["DELETE", "/api/mcp-apps/views/:viewId", (c) => c.hub.mcpApps.closeView(assertMcpHost(c), c.params.viewId!)],
  [["GET", "POST"], "/api/mcp-apps/resource", async (c) => {
    const principal = assertMcpHost(c);
    const payload = c.req.method === "GET"
      ? compact({ viewId: qStr(c, "viewId") ?? "", uri: qStr(c, "uri") })
      : await readCheckedObj(c, ["viewId", "uri"], mcpBad("资源请求包含未定义参数。"), 16 * 1024);
    return { resource: await c.hub.mcpApps.readResource(principal, payload as never, c.signal) };
  }],
  ["POST", "/api/mcp-apps/call", async (c) => ({ call: await c.hub.mcpApps.callTool(assertMcpHost(c), c.body as never, c.signal) }),
    { keys: ["viewId", "toolName", "arguments"], maxBytes: 96 * 1024, err: mcpBad("工具调用请求包含未定义参数。") }],
  ["POST", "/api/topics/:topicId/side-questions", async (c) => ({
    sideQuestion: await c.hub.sideQuestions.createSideQuestion(c.params.topicId!, compact({
      question: parseOptionalStr(c.body.question, P.SIDE_QUESTION_QUESTION_MAX_CHARS, true, sideErr("question")),
      quoteSnippet: parseOptionalStr(c.body.quoteSnippet, P.SIDE_QUESTION_QUOTE_MAX_CHARS * 4, true, sideErr("quoteSnippet")),
      title: parseOptionalStr(c.body.title, P.SIDE_QUESTION_TITLE_MAX_CHARS * 2, false, sideErr("title")),
      sourceMessageId: parseOptionalPosInt(c.body.sourceMessageId, sideErr("sourceMessageId")),
      expectedParentConversationId: parseOptionalPosInt(c.body.expectedParentConversationId, sideErr("expectedParentConversationId")),
      requestId: parseOptionalStr(c.body.requestId, 256, false, sideErr("requestId")),
    }), BACKGROUND_CONTEXT),
  }), { json: "obj", maxBytes: 64 * 1024, sameOrigin: { code: "side_question_origin_required", message: "请在 Kulo 中发起支线提问。" } }],
  ["GET", "/api/topics/:topicId/side-questions/active", async (c) => ({ sideQuestion: await c.hub.sideQuestions.getActiveSideQuestion(c.params.topicId!, BACKGROUND_CONTEXT) })],
  ["GET", "/api/side-questions/:id", async (c) => ({ sideQuestion: await c.hub.sideQuestions.getSideQuestion(c.params.id!, BACKGROUND_CONTEXT) })],
  ["DELETE", "/api/side-questions/:id", (c) => c.hub.sideQuestions.closeSideQuestion(c.params.id!, BACKGROUND_CONTEXT),
    { sameOrigin: { code: "side_question_origin_required", message: "请在 Kulo 中关闭支线提问。" } }],
  ["POST", "/api/side-questions/:id/messages", async (c) => {
    const question = parseOptionalStr(c.body.question ?? c.body.content, P.SIDE_QUESTION_QUESTION_MAX_CHARS, true, sideErr("question"));
    if (!question) throw new SideQuestionError(400, "empty_question", "请输入支线提问内容。");
    const requestId = parseOptionalStr(c.body.requestId, 256, false, sideErr("requestId"));
    return { sideQuestion: await c.hub.sideQuestions.sendMessage(c.params.id!, compact({ question, requestId }), BACKGROUND_CONTEXT) };
  }, { json: "obj", maxBytes: 64 * 1024, sameOrigin: { code: "side_question_origin_required", message: "请在 Kulo 中发送支线消息。" } }],
  ["GET", "/api/projects/directories", (c) => {
    const deviceId = qStr(c, "deviceId")?.trim();
    if (!deviceId) throw projErr("invalid_device", "请选择设备。");
    return c.hub.envManager.listProjectDirectories(deviceId, qStr(c, "path"));
  }],
  ["GET", "/api/projects", async (c) => ({ projects: await c.hub.projects.list() })],
  ["POST", "/api/projects", async (c) => {
    const bad = () => projErr("invalid_project", "项目名称、设备和目录无效。");
    return jsonResponse(201, {
      project: await c.hub.projects.create({
        name: reqStr(c.body.name, bad), deviceId: reqStr(c.body.deviceId, bad), workspaceDir: reqStr(c.body.workspaceDir, bad),
        commandId: optStr(c.body.commandId, bad) ?? randomUUID(), createDirectory: optBool(c.body.createDirectory, bad),
      }),
    });
  }, { json: "obj" }],
  ["PATCH", "/api/projects/:id", async (c) => {
    if (c.body.deviceId !== undefined || c.body.workspaceDir !== undefined) throw projErr("project_binding_tool_required", "请通过 Kulo 重新关联项目目录。");
    const bad = () => projErr("invalid_project", "项目修改参数无效。");
    return {
      project: await c.hub.projects.patch(c.params.id!, {
        name: optStr(c.body.name, bad), notes: optStr(c.body.notes, bad),
        expectedRevision: c.body.expectedRevision === undefined ? undefined : reqInt(c.body.expectedRevision, bad, 1),
      }),
    };
  }, { json: "obj" }],
  ["DELETE", "/api/projects/:id", (c) => c.hub.projects.remove(c.params.id!, {
    stopTasks: optBool(c.body.stopTasks, () => projErr("invalid_project", "删除参数无效。")),
  }), { json: "obj" }],
  ["POST", "/api/tickets/:id/resume-override", (c) => c.hub.resumeTicketWithOverride(c.params.id!, compact({
    commandId: parseOptionalStr(c.body.commandId, 256, false, resumeErr("commandId")),
    provider: parseOptionalStr(c.body.provider, 200, false, resumeErr("provider")),
    modelId: parseOptionalStr(c.body.modelId, 300, false, resumeErr("modelId")),
    thinkingLevel: parseOptionalStr(c.body.thinkingLevel, 64, false, resumeErr("thinkingLevel")) as P.RoleThinkingEffort | undefined,
    note: parseOptionalStr(c.body.note, 2000, true, resumeErr("note")),
  }), BACKGROUND_CONTEXT, c.authority.principalId), { json: "obj", maxBytes: 32 * 1024, sameOrigin: { code: "ticket_resume_origin_required", message: "请在 Kulo 中恢复任务。" } }],
  ["GET", "/api/tickets/:id/deliverables", (c) => c.hub.listTicketDeliverables(c.params.id!, queryContextFromSignal(c.signal))],
  ["GET", "/api/tickets/:id/deliverables/:fileId", async (c) => {
    const { file, bytes } = await c.hub.readTicketDeliverable(c.params.id!, c.params.fileId!, queryContextFromSignal(c.signal));
    writeResponse(c.res, 200, {
      "content-type": file.mimeType, "content-length": bytes.byteLength, "cache-control": "no-store",
      "content-disposition": `attachment; filename*=UTF-8''${encodeDispositionFilename(file.name)}`,
      "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
    }, bytes);
  }],
  ["POST", "/api/tickets/:id/computer-handoff", (c) => {
    const action = c.body.action === "done" || c.body.action === "cancel" ? c.body.action : undefined;
    if (!action) return jsonResponse(400, { error: "无效的人工接管操作。" });
    return c.hub.resolveComputerHandoff(c.params.id!, action, typeof c.body.note === "string" ? c.body.note.slice(0, 1000) : undefined);
  }, { json: "obj" }],
  ["POST", "/api/tickets/:id/retry", async (c) => ({ ticket: await c.hub.retryTicket(c.params.id!) })],
  ["GET", "/api/conversations/search", (c) => c.hub.searchConversations(
    compact({ query: qStr(c, "q") ?? "", topicId: qStr(c, "topicId"), cursor: qStr(c, "cursor"), limit: qNum(c, "limit") }),
    queryContextFromSignal(c.signal),
  )],
  ["GET", /^\/api\/topics\/([^/]+)\/messages\/([^/]+)$/, (c) => c.hub.getTopicMessageWindow(decodeConversationTopicId(c.match![1]!), Number(c.match![2]), queryContextFromSignal(c.signal))],
  ["GET", /^\/api\/topics\/([^/]+)\/files$/, (c) => c.hub.listTopicFiles(
    decodeConversationTopicId(c.match![1]!), compact({ cursor: qStr(c, "cursor"), limit: qNum(c, "limit") }), queryContextFromSignal(c.signal),
  )],
  ["GET", "/api/topics/:topicId/messages", (c) => c.hub.getTopicHistory(c.params.topicId!, Number(qStr(c, "before")))],
  ["GET", "/api/topics", async (c) => ({ items: await c.hub.listTopics() })],
  ["POST", "/api/topics", (c) => {
    const title = optStr(c.body.title, () => projErr("invalid_topic", "会话名称无效。"));
    const projectId = c.body.projectId === null ? null : optStr(c.body.projectId, () => projErr("invalid_project", "项目无效。"));
    const draft = optBool(c.body.draft, () => projErr("invalid_topic", "会话参数无效。"));
    return c.hub.createTopic(title, undefined, projectId, draft !== undefined ? { draft } : undefined);
  }, { json: "obj" }],
  ["POST", "/api/topics/root/archive", (c) => {
    if (!((c.authority.hasOwnerHubControl && !c.authority.isSshPrincipal) || c.authority.isTrustedMobilePeer === true)) {
      throw projErr("main_archive_owner_required", "需要主脑管理权限才能归档主对话。", 403);
    }
    return c.hub.archiveMainConversation({ expectedConversationId: reqInt(c.body.expectedConversationId, c.err, 1) });
  }, { keys: ["expectedConversationId"], err: () => projErr("invalid_archive_request", "请提供有效的主对话会话 ID。"), sameOrigin: { code: "main_archive_origin_required", message: "请在 Kulo 中归档主对话。" } }],
  ["POST", "/api/topics/:topicId/retry", (c) => c.hub.retryTurn(
    c.params.topicId!, `retry:${Date.now()}`, undefined, undefined,
    parseOptionalPosInt(c.body.expectedConversationId, () => projErr("invalid_request", "会话代次无效。")),
  ), { json: "obj" }],
  ["POST", "/api/topics/:topicId/compact", async (c) => {
    const out = await c.hub.compactTopic(c.params.topicId!);
    return jsonResponse(out.compacted ? 202 : 200, out);
  }],
  ["PATCH", "/api/topics/:id", (c) => {
    const td = c.body.targetDeviceId;
    if (td !== undefined && td !== null && (typeof td !== "string" || td.length > 256 || /[\u0000-\u001f]/.test(td))) throw projErr("invalid_target_device", "目标设备标识无效。");
    return c.hub.patchTopic(c.params.id!, c.body as never);
  }, { json: "obj" }],
  ["DELETE", "/api/topics/:id", (c) => c.hub.deleteTopic(c.params.id!, undefined, {
    stopTasks: optBool(c.body.stopTasks, () => projErr("invalid_project", "删除参数无效。")),
  }), { json: "obj" }],
  ["GET", "/api/usage", (c) => {
    const raw = qStr(c, "range");
    return c.hub.computeUsageStats(raw === "7" || raw === "30" ? raw : "today");
  }],
  ["GET", "/api/scheduled-tasks", async (c) => ({ tasks: await c.hub.listScheduledTasks() })],
  ["POST", "/api/scheduled-tasks/:id/stop", async (c) => ({ task: await c.hub.stopScheduledTask(c.params.id!) })],
  ["DELETE", "/api/scheduled-tasks/:id", async (c) => {
    await c.hub.deleteScheduledTask(c.params.id!);
    return { ok: true };
  }],
]);

export async function handleAppRoutes(ctx: HubHttpRouteContext): Promise<boolean> {
  if (await runHubRouter(router, ctx)) return true;
  if (ctx.pathname.startsWith("/api/capabilities/image/")) {
    ctx.sendJson(ctx.res, 404, { error: "图像配置操作不存在。" });
    return true;
  }
  if (ctx.pathname === MC || ctx.pathname.startsWith(`${MC}/`)) {
    ctx.sendJson(ctx.res, 404, { error: "模型配置操作不存在。" });
    return true;
  }
  if (ctx.pathname === "/api/mcp-apps" || ctx.pathname.startsWith("/api/mcp-apps/")) {
    assertMcpHost(ctx);
    ctx.sendJson(ctx.res, 404, { error: "MCP App 接口不存在。", code: "mcp_app_route_not_found" });
    return true;
  }
  return false;
}
