import { randomUUID } from "node:crypto";
import type http from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import {
  COMPOSIO_PRESET_ID, createComposioConnectLink, createComposioSession, disconnectComposioAccount,
  generateComposioUserId, isComposioSessionMissingError, listComposioAccounts, normalizeComposioAllowedToolkits,
} from "../composio-bridge.js";
import type { KuloConnections } from "../connections.js";
import { KuloHttpError } from "../core/errors.js";
import { compact, isRecord, readNonEmptyString } from "../core/validation.js";
import { isNonPublicMcpUrl, textField } from "../mcp-presets.js";
import { assertMediaTarget } from "../upload-access.js";
import { KuloStateDoc } from "../state.js";
import { voiceCallTargets } from "../workspace-system-agents.js";
import { VoiceError } from "../voice-service.js";
import { readStaticLiveVoicePreview } from "../voice-call-preview.js";
import {
  assertHttpSameOrigin, createHubRouter, decodeUriParam, jsonResponse, optBool, optStr, qStr,
  readCheckedObj, reqBool, reqStr, runHubRouter, writeResponse,
  type HubHttpRouteContext, type HubRouteCtx, type RouteRow,
} from "./context.js";
import { isDesktopOwnerAuth } from "./authority.js";
import { handleHealthRoutes } from "./health-routes.js";
import { deleteAssistantEvents } from "./assistant-event-delete.js";
import { assertTurnVoiceCallCreateAllowed } from "./turn-media-policy.js";

export interface ComposioRouteContext {
  req: http.IncomingMessage; res: http.ServerResponse; pathname: string; parsedUrl?: URL; connections: KuloConnections;
  authority: Pick<HubHttpRouteContext["authority"], "hasOwnerHubControl" | "isSshPrincipal"> &
    Partial<Pick<HubHttpRouteContext["authority"], "isMobilePrincipal" | "principalId">>;
  requestAuthority?: HubHttpRouteContext["requestAuthority"];
  assertSameOrigin: () => void;
  readJsonObject: (req: http.IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  sendJson: (res: http.ServerResponse, status: number, payload: unknown) => void;
}
type ComposioCtx = ComposioRouteContext & { parsedUrl: URL };
const httpErr = (status: number, code: string, msg: string) => new KuloHttpError(status, code, msg);
const badConnId = () => httpErr(400, "invalid_connection", "连接标识无效。");
const composioOpts = (c: KuloConnections) => ({ baseFetch: c.mcpBaseFetch, redact: (t: string) => c.redact(t) });
const cm = (c: HubHttpRouteContext) => c.hub.connectionManager;

function assertComposioOwner(c: ComposioCtx): void {
  c.assertSameOrigin();
  const live = c.requestAuthority?.(c.req, c.parsedUrl) ?? c.authority;
  if (!live.hasOwnerHubControl || live.principalId !== c.authority.principalId || live.isSshPrincipal || live.isMobilePrincipal) {
    throw httpErr(403, "connection_owner_required", "请在受信任的电脑上管理连接。");
  }
}

const composioRouter = createHubRouter<ComposioCtx>([
  ["POST", "/api/connections/composio/connect-session", async (c) => {
    assertComposioOwner(c);
    const { connections, body: b } = c;
    const invalid = () => httpErr(400, "invalid_connection", "共享设置或备注无效。");
    const allAgentsAvailable = optBool(b.allAgentsAvailable, invalid);
    const remark = optStr(b.remark, invalid);
    if (remark !== undefined) textField(remark, "备注", 120);
    const id = readNonEmptyString(b.id);
    const expectedRevision = typeof b.expectedRevision === "number" ? b.expectedRevision : undefined;
    const suppliedKey = readNonEmptyString(b.apiKey);
    if (suppliedKey) connections.rememberSecrets([suppliedKey]);
    const existing = id ? await connections.getComposioContext(id) : undefined;
    if (existing && expectedRevision !== existing.record.revision) throw httpErr(409, "connection_conflict", "连接已被修改，请刷新后重试。");
    const effectiveKey = suppliedKey ?? existing?.apiKey;
    if (!effectiveKey) throw httpErr(400, "connection_credential_missing", "请填写 Composio Project API Key（ak_…）。");
    const allowedToolkits = b.allowedToolkits !== undefined ? normalizeComposioAllowedToolkits(b.allowedToolkits) : existing?.record.mcpAllowedToolkits;
    const userId = existing?.record.mcpComposioUserId ?? generateComposioUserId();
    const session = await createComposioSession(effectiveKey, { userId, allowedToolkits, ...composioOpts(connections) });
    assertComposioOwner(c);
    const saved = await connections.saveComposioSession(compact({
      id, expectedRevision: id ? expectedRevision : undefined, name: readNonEmptyString(b.name) ?? existing?.record.name ?? "Composio",
      kind: "mcp" as const, category: "app" as const, mcpTransport: "http" as const, mcpPresetId: COMPOSIO_PRESET_ID,
      url: session.mcpUrl, mcpAuthMode: "header" as const, headerName: "x-api-key",
      mcpComposioUserId: session.userId, mcpComposioSessionId: session.sessionId, mcpAllowedToolkits: allowedToolkits ?? [],
      allAgentsAvailable, remark, secrets: suppliedKey ? { apiKey: suppliedKey } : undefined,
    }));
    const latest = await connections.test(saved.id).then((r) => r.connection, () => saved);
    return jsonResponse(id ? 200 : 201, { connection: latest });
  }, { json: "obj", maxBytes: 64 * 1024 }],
  ["GET", "/api/connections/:id/composio/accounts", async (c) => {
    assertComposioOwner(c);
    const { record, apiKey } = await c.connections.getComposioContext(c.params.id!);
    return { accounts: await listComposioAccounts(apiKey, record.mcpComposioUserId!, composioOpts(c.connections)), allowedToolkits: record.mcpAllowedToolkits ?? [] };
  }],
  ["DELETE", "/api/connections/:id/composio/accounts/:accountId", async (c) => {
    assertComposioOwner(c);
    const { record, apiKey } = await c.connections.getComposioContext(c.params.id!);
    await disconnectComposioAccount(apiKey, record.mcpComposioUserId!, c.params.accountId!, composioOpts(c.connections));
    return { ok: true };
  }],
  ["POST", "/api/connections/:id/composio/link", async (c) => {
    assertComposioOwner(c);
    const toolkit = typeof c.body.toolkit === "string" ? c.body.toolkit : "";
    const { record, apiKey, binding } = await c.connections.getComposioContext(c.params.id!);
    let sessionId = record.mcpComposioSessionId!;
    const opts = { allowedToolkits: record.mcpAllowedToolkits, ...composioOpts(c.connections) };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return { redirectUrl: await createComposioConnectLink(apiKey, sessionId, toolkit, opts) };
      } catch (error) {
        if (attempt === 0 && isComposioSessionMissingError(error)) {
          const refreshed = await c.connections.refreshComposioSession(c.params.id!, binding, undefined, sessionId);
          if (refreshed?.mcpComposioSessionId) {
            sessionId = refreshed.mcpComposioSessionId;
            continue;
          }
        }
        throw error;
      }
    }
  }, { json: "obj", maxBytes: 4 * 1024 }],
]);

export const handleComposioRoutes = (ctx: ComposioRouteContext): Promise<boolean> =>
  runHubRouter(composioRouter, { ...ctx, parsedUrl: ctx.parsedUrl ?? new URL(ctx.pathname, "http://localhost") });

const hostFlags = (c: HubHttpRouteContext) => ({ localHost: c.authority.isHubLocalDisplay, canManageHub: c.authority.hasOwnerHubControl });
const CONN_ORIGIN = { code: "connection_origin_required", message: "请在 Kulo 中执行此连接管理操作。" };
const oauthOwner = (c: HubHttpRouteContext, clientId?: string) => ({ clientId, principalId: c.currentDevice(c.req, c.parsedUrl) });

function assertAsst(c: HubHttpRouteContext, item: boolean, originMsg: string, forbiddenMsg: string, withCode = true): void {
  assertHttpSameOrigin(c, { code: "assistant_origin_required", message: originMsg });
  if (c.authority.isSshPrincipal || (!c.authority.hasOwnerHubControl && !(item && c.authority.isTrustedMobilePeer === true))) {
    throw httpErr(403, withCode ? "assistant_forbidden" : "", forbiddenMsg);
  }
}

const asstCfg = (
  sub: string, label: string, maxBytes: number,
  run: (c: HubRouteCtx<HubHttpRouteContext>) => Promise<Record<string, unknown> | void>,
): RouteRow<HubHttpRouteContext> => [
  "POST", `/api/assistant/${sub}`,
  async (c) => {
    assertAsst(c, false, `请在 Kulo 中修改${label}。`, `请通过受信任的 Kulo 客户端修改${label}。`);
    const custom = await run(c);
    return custom ? { ...custom, ...hostFlags(c) } : { ...(await c.hub.getAssistantWorkspace()), ...hostFlags(c) };
  },
  { json: "obj", maxBytes },
];

function assertConnectionOwner(c: HubHttpRouteContext) {
  assertHttpSameOrigin(c, CONN_ORIGIN);
  const live = c.requestAuthority?.(c.req, c.parsedUrl) ?? c.authority;
  if (!live.hasOwnerHubControl || live.principalId !== c.authority.principalId || live.isSshPrincipal || live.isMobilePrincipal) {
    throw httpErr(403, "connection_owner_required", "请在受信任的电脑上管理连接。");
  }
}
function assertLocalMcp(c: HubHttpRouteContext, payload: Record<string, unknown>, existing?: { kind?: unknown; mcpTransport?: unknown; url?: unknown }): void {
  const restricted = (k: unknown) => k !== undefined && !["ssh", "account", "api-key"].includes(String(k));
  if (payload.kind === "mcp" || existing?.kind === "mcp") {
    const transport = payload.mcpTransport ?? (payload.mcpCommand !== undefined ? "stdio" : existing?.mcpTransport ?? "http");
    const url = typeof payload.url === "string" ? payload.url : undefined;
    if (transport === "stdio" || existing?.mcpTransport === "stdio" || (url && isNonPublicMcpUrl(url)) ||
        (typeof existing?.url === "string" && isNonPublicMcpUrl(existing.url))) {
      assertHttpSameOrigin(c, CONN_ORIGIN);
      if (!c.authority.hasOwnerHubControl || c.authority.isSshPrincipal) throw httpErr(403, "connection_mcp_local_host_required", "本机命令（Stdio）或内网/环回地址的 MCP 连接请通过受信任的 Kulo 客户端配置。");
    }
  }
  if ("allAgentsAvailable" in payload || "remark" in payload || "sshDeviceId" in payload || "sshConfigHost" in payload ||
      existing?.kind === "connector" || P.isDeviceConfigSsh(existing as P.ConnectionFields | undefined) ||
      (c.authority.isMobilePrincipal && (restricted(existing?.kind) || restricted(payload.kind)))) assertConnectionOwner(c);
}

const router = createHubRouter<HubHttpRouteContext>([
  ["GET", "/api/voice", async (c) => {
    const snap = await c.hub.voice.snapshot();
    if (snap.asr.enabled && snap.asr.status === "unprepared") {
      void c.hub.voice.prepareAsr().catch((e: unknown) => console.warn("[KuloVoice]", cm(c).redact(e instanceof Error ? e.message : String(e))));
    }
    return snap;
  }],
  ["PUT", "/api/voice", (c) => {
    for (const s of [c.body.tts, c.body.call]) {
      const key = isRecord(s) ? s.apiKey : undefined;
      if (typeof key === "string" && c.isHubSecret(key)) throw new VoiceError(400, "invalid_voice_credential", "语音服务需要独立的 API Key。");
    }
    const turn = isRecord(c.body.call) && isRecord(c.body.call.turn) ? c.body.call.turn : undefined;
    if (turn) {
      for (const secret of [turn.sharedSecret, turn.credential]) {
        if (typeof secret === "string" && c.isHubSecret(secret)) throw new VoiceError(400, "invalid_voice_turn", "TURN 凭据不能使用主脑访问密钥。");
      }
    }
    return c.hub.voice.configure(c.body as never);
  }, { json: "obj" }],
  ["POST", "/api/voice/asr/prepare", async (c) => {
    await c.hub.voice.prepareAsr();
    return c.hub.voice.snapshot();
  }],
  ["POST", "/api/voice/call/probe", (c) => c.hub.voice.probeCall()],
  ["GET", "/api/voice/previews/:pack/:lang/:voice", (c) => {
    const clip = readStaticLiveVoicePreview(c.params.pack ?? "", c.params.lang ?? "", c.params.voice ?? "");
    if (!clip) throw new VoiceError(404, "voice_preview_not_found", "未找到对应的预置试听音频。");
    if (!c.res.destroyed) {
      writeResponse(c.res, 200, {
        "content-type": clip.mimeType, "content-length": clip.bytes.length,
        "x-content-type-options": "nosniff", "cache-control": "public, max-age=31536000, immutable",
      }, clip.bytes);
    }
  }],
  ["POST", "/api/voice/call/preview", async (c) => {
    const provider = optStr(c.body.provider, c.err) as P.VoiceLiveProvider | undefined;
    const providerId = optStr(c.body.providerId, c.err);
    const modelId = reqStr(c.body.modelId, c.err);
    const voice = reqStr(c.body.voice, c.err);
    const rawLang = optStr(c.body.lang, c.err);
    const lang = rawLang === "en" ? "en" : "zh";
    const encoding = optStr(c.body.encoding, c.err);
    const audio = await c.hub.voice.previewCallVoice({ provider, providerId, modelId, voice, lang }, c.signal);
    if (encoding === "base64") {
      return { mimeType: audio.mimeType, audioBase64: audio.bytes.toString("base64"), cached: audio.cached, source: audio.source };
    }
    if (!c.res.destroyed) {
      writeResponse(c.res, 200, {
        "content-type": audio.mimeType, "content-length": audio.bytes.length,
        "x-content-type-options": "nosniff",
        "cache-control": audio.source === "static" ? "public, max-age=31536000, immutable" : "private, max-age=86400",
      }, audio.bytes);
    }
  }, { keys: ["provider", "providerId", "modelId", "voice", "lang", "encoding"], err: () => new VoiceError(400, "invalid_voice_preview", "音色试听请求无效。") }],
  ["POST", "/api/voice/transcribe", async (c) => ({
    transcript: (await c.hub.transcribeVoiceAsset(reqStr(c.body.assetId, c.err), {
      topicId: optStr(c.body.topicId, c.err), projectId: optStr(c.body.projectId, c.err), principalId: c.currentDevice(c.req, c.parsedUrl),
    })).transcript,
  }), { keys: ["assetId", "topicId", "projectId", "clientId"], err: () => new VoiceError(400, "invalid_voice_transcription", "语音转文字请求无效。") }],
  ["POST", "/api/voice/synthesize", async (c) => {
    const preview = optBool(c.body.preview, c.err) === true;
    const audio = await c.hub.voice.synthesize(reqStr(c.body.text, c.err), c.signal, { preview, cleanMarkdown: !preview });
    if (!c.res.destroyed) {
      writeResponse(c.res, 200, { "content-type": audio.mimeType, "content-length": audio.bytes.length, "x-content-type-options": "nosniff", "cache-control": "no-store" }, audio.bytes);
    }
  }, { keys: ["text", "clientId", "preview"], err: () => new VoiceError(400, "invalid_voice_synthesis", "语音合成请求无效。") }],
  ["GET", "/api/voice/targets", async (c) => {
    const topicId = reqStr(qStr(c, "topicId"), c.err);
    await assertMediaTarget(c.hub.harness, { topicId }, BACKGROUND_CONTEXT);
    const st = await c.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    return voiceCallTargets(st, st?.topics?.[topicId], c.hub.getSettingsView().blocks.presentation.value);
  }],
  ["POST", "/api/voice/calls", async (c) => {
    const { disallowVideo } = assertTurnVoiceCallCreateAllowed(c.transportEvidence?.(c.req));
    const topicId = reqStr(c.body.topicId, c.err), projectId = optStr(c.body.projectId, c.err);
    const rawCodecs = c.body.audioCodecs;
    const audioCodecs = rawCodecs === undefined ? undefined : P.normalizeVoiceAudioCodecs(rawCodecs);
    if (rawCodecs !== undefined && !audioCodecs) throw c.err();
    const revision = c.body.expectedWorkspaceRevision;
    if (revision !== undefined && (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0)) throw c.err();
    await assertMediaTarget(c.hub.harness, { topicId, projectId }, BACKGROUND_CONTEXT);
    return jsonResponse(201, await c.hub.voiceCalls.create(compact({
      topicId, clientId: reqStr(c.body.clientId, c.err), webrtc: optBool(c.body.webrtc, c.err), video: optBool(c.body.video, c.err),
      disallowVideo: disallowVideo || undefined,
      commandId: reqStr(c.body.commandId, c.err), principalId: c.currentDevice(c.req, c.parsedUrl),
      resumeCallId: optStr(c.body.resumeCallId, c.err), callGroupId: optStr(c.body.callGroupId, c.err),
      targetAgentId: optStr(c.body.targetAgentId, c.err), expectedWorkspaceRevision: revision,
      audioCodecs,
    })));
  }, { keys: ["topicId", "projectId", "clientId", "commandId", "webrtc", "video", "resumeCallId", "callGroupId", "audioCodecs",
    "targetAgentId", "expectedWorkspaceRevision"], err: () => new VoiceError(400, "invalid_voice_call", "通话请求无效。") }],
  ["GET", "/api/voice/calls/:callId/transcript", async (c) => ({ callId: c.params.callId!, turns: await c.hub.getVoiceCallTranscript(qStr(c, "topicId")?.trim() || "root", c.params.callId!) })],
  ["DELETE", "/api/voice/calls/:callId", async (c) => {
    await c.hub.voiceCalls.end(c.params.callId!, c.currentDevice(c.req, c.parsedUrl));
    return { ok: true };
  }],
  ["GET", "/api/ongoing-tasks", async (c) => {
    if (c.authority.isSshPrincipal || (!c.authority.hasOwnerHubControl && !c.authority.isTrustedMobilePeer)) {
      throw httpErr(403, "assistant_forbidden", "请通过受信任的 Kulo 客户端查看持续任务。");
    }
    return c.hub.ongoingTasks.list();
  }],
  ["POST", "/api/ongoing-tasks/action", async (c) => {
    assertAsst(c, true, "请在 Kulo 中修改持续任务。", "请通过受信任的 Kulo 客户端修改持续任务。");
    return c.hub.ongoingTasks.act(c.body);
  }, { json: "obj", maxBytes: 4096 }],
  ["GET", "/api/assistant", async (c) => ({ ...(await c.hub.getAssistantWorkspace()), ...hostFlags(c) })],
  asstCfg("configure", "助手通知配置", 64 * 1024, async (c) =>
    await c.hub.configureAssistantNotifications(compact({
      enabled: typeof c.body.enabled === "boolean" ? c.body.enabled : undefined,
      muteApp: typeof c.body.muteApp === "string" ? c.body.muteApp : undefined,
      unmuteApp: typeof c.body.unmuteApp === "string" ? c.body.unmuteApp : undefined,
    })) as unknown as Record<string, unknown>),
  ["GET", "/api/assistant/background-model", async (c) => {
    if (!c.authority.hasOwnerHubControl || c.authority.isSshPrincipal) throw httpErr(403, "", "请通过受信任的 Kulo 客户端查看潜意识模型。");
    const { backgroundModel, subconsciousModel } = await c.hub.collaboration.backgroundSettings(await c.hub.ambientModel.status());
    if (!subconsciousModel) throw httpErr(409, "workspace_agent_unavailable", backgroundModel.error!);
    return compact({ backgroundModel, subconsciousModel: isDesktopOwnerAuth(c.authority, c.parsedUrl) ? subconsciousModel : undefined,
      advice: qStr(c, "includeAdvice") === "1" ? c.hub.ambientModel.advise() : undefined, ...hostFlags(c) });
  }],
  ["POST", "/api/assistant/background-model", async (c) => {
    assertAsst(c, false, "请在 Kulo 中修改潜意识模型。", "请通过受信任的 Kulo 客户端修改潜意识模型。", false);
    const b = c.body;
    const mode = b.mode;
    const expectedRevision = b.expectedRevision;
    if (expectedRevision !== undefined && (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
      throw httpErr(400, "", "推理设置版本无效。");
    }
    const withWs = qStr(c, "includeWorkspace") === "1";
    const wrap = async (extra: Record<string, unknown>) => compact({ ...extra, snapshot: withWs ? await c.hub.getAssistantWorkspace() : undefined, ...hostFlags(c) });
    // Older clients used a revision-checked off request to cancel an installation.
    // Never translate it into disabling an existing model, even if deployment just finished.
    const onlyIfProviderId = readNonEmptyString(b.onlyIfProviderId);
    if (b.onlyIfProviderId !== undefined && (!onlyIfProviderId || mode !== "off")) throw httpErr(400, "", "潜意识模型连接无效。");
    if (mode === "auto" || (mode === "off" && !onlyIfProviderId && (expectedRevision === undefined || !c.hub.ambientModel.deploying))) {
      throw httpErr(409, "background_model_required", "请在 Agent 设置中选择可用的潜意识模型。");
    }
    if (mode !== "off" && mode !== "cancel-deployment" && mode !== "local-managed" && mode !== "kulo-provider") throw httpErr(400, "", "潜意识模型模式无效。");
    if (mode === "local-managed") {
      const adv = c.hub.ambientModel.advise();
      const engine = b.engine === "omlx" || b.engine === "ollama" ? b.engine : (adv.recommendedEngine ?? "omlx");
      const modelId = readNonEmptyString(b.modelId) ?? adv.recommendedModelId ?? "mlx-community/Qwen3-4B-Instruct-2507-4bit";
      if (b.confirmed !== true) {
        return wrap({
          requiresConfirmation: true,
          proposal: { host: adv.hostName, engine, modelId, estimatedRamGb: adv.estimatedRamGb, reason: adv.reason },
          backgroundModel: await c.hub.ambientModel.status(),
        });
      }
      const pinned = await c.hub.collaboration.legacyBackgroundRevision(expectedRevision);
      return wrap({ backgroundModel: await c.hub.ambientModel.deployLocalManaged({ engine, modelId, expectedRevision: pinned }) });
    }
    if (mode === "kulo-provider" && (!readNonEmptyString(b.providerId) || !readNonEmptyString(b.modelId))) throw httpErr(400, "", "请选择有效的供应商与对话模型。");
    return wrap({
      backgroundModel: await c.hub.ambientModel.configure({
        mode: mode === "off" && !onlyIfProviderId ? "cancel-deployment" : mode, onlyIfProviderId,
        expectedRevision: await c.hub.collaboration.legacyBackgroundRevision(expectedRevision, onlyIfProviderId),
        providerId: typeof b.providerId === "string" ? b.providerId : undefined,
        modelId: typeof b.modelId === "string" ? b.modelId : undefined,
      }),
    });
  }, { json: "obj", maxBytes: 64 * 1024 }],
  asstCfg("spark", "Spark Mail 配置", 32 * 1024, async (c) => {
    await c.hub.configureAssistantSpark({ enabled: reqBool(c.body.enabled, () => httpErr(400, "", "缺少 Spark Mail 开关参数。")) });
  }),
  asstCfg("home-assistant", "Home Assistant 配置", 64 * 1024, async (c) => {
    const b = c.body;
    if (b.deployLocal === true) {
      return {
        ...(await c.hub.homeAssistant.deployLocalContainer({ confirmed: b.confirmed === true, installXiaomiHome: b.installXiaomiHome !== false })),
        snapshot: await c.hub.getAssistantWorkspace(),
      };
    }
    await c.hub.configureAssistantHomeAssistant(compact({
      enabled: typeof b.enabled === "boolean" ? b.enabled : undefined, baseUrl: typeof b.baseUrl === "string" ? b.baseUrl : undefined,
      token: typeof b.token === "string" ? b.token : undefined, clearToken: b.clearToken === true ? true : undefined,
      sentinel: isRecord(b.sentinel) ? (b.sentinel as Partial<P.HomeAssistantSentinelConfig>) : undefined,
      announce: isRecord(b.announce) ? (b.announce as Partial<P.HomeAssistantAnnounceConfig>) : undefined,
    }));
  }),
  ["GET", "/api/assistant/home-assistant/migration", (c) => c.hub.homeAssistant.adviseMigration()],
  ["GET", "/api/assistant/home-assistant/entities", (c) => c.hub.homeAssistant.listEntities(compact({
    domain: qStr(c, "domain"), area: qStr(c, "area"), query: qStr(c, "q"), includeAttributes: qStr(c, "attributes") !== "0",
  }))],
  asstCfg("lark", "飞书连接配置", 32 * 1024, async (c) => {
    if (c.body.syncNow === true) return { sync: await c.hub.larkConnector.syncNow(), snapshot: await c.hub.getAssistantWorkspace() };
    await c.hub.configureAssistantLark(compact({
      enabled: typeof c.body.enabled === "boolean" ? c.body.enabled : undefined,
      selectedProfiles: Array.isArray(c.body.selectedProfiles) ? c.body.selectedProfiles.filter((x): x is string => typeof x === "string") : undefined,
    }));
  }),
  deleteAssistantEvents,
  ["GET", "/api/assistant/items", (c) => c.hub.getAssistantItemsSnapshot()],
  ["POST", "/api/assistant/items/dismiss", (c) => {
    assertAsst(c, true, "请在 Kulo 中执行此提醒操作。", "请通过受信任的 Kulo 客户端管理提醒事项。");
    const { items } = c.body;
    if (!Array.isArray(items) || !items.length || items.length > 64 || !items.every(P.isAssistantDismissTarget)) throw httpErr(400, "invalid_assistant_dismiss", "批量已读参数无效。");
    return c.hub.assistantCoordinator.dismissItems(items as P.AssistantDismissTarget[]);
  }, { json: "obj", maxBytes: 64 * 1024 }],
  ["POST", "/api/assistant/items/:itemId/action", (c) => {
    assertAsst(c, true, "请在 Kulo 中执行此提醒操作。", "请通过受信任的 Kulo 客户端管理提醒事项。");
    if (!P.isAssistantItemAction(c.body.action) || typeof c.body.expectedRevision !== "number" || !Number.isSafeInteger(c.body.expectedRevision)) throw httpErr(400, "", "提醒动作参数无效。");
    return c.hub.deliverClientMessage({
      type: "assistant.item_action", itemId: c.params.itemId!, expectedRevision: c.body.expectedRevision,
      expected: c.body.expected as { actionRevision: number; payloadHash: string } | undefined,
      action: c.body.action, commandId: readNonEmptyString(c.body.commandId) ?? `http:${randomUUID()}`,
    }, c.currentDevice(c.req, c.parsedUrl));
  }, { json: "obj", maxBytes: 32 * 1024 }],
  ["GET", "/api/connections", async (c) => {
    const clientId = qStr(c, "clientId");
    if (clientId && (clientId.length > 160 || /[\x00-\x20\x7f]/.test(clientId))) throw httpErr(400, "", "窗口标识无效。");
    return { ...(await cm(c).snapshot(clientId)), ...hostFlags(c) };
  }],
  ["GET", "/api/connections/ssh-hosts", async (c) => {
    assertConnectionOwner(c);
    const envId = qStr(c, "envId")?.trim();
    if (envId && (envId.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(envId))) throw httpErr(400, "invalid_connection", "设备标识无效。");
    return c.hub.deviceConnections.discoverSshHosts(envId || undefined, c.signal);
  }],
  ["GET", "/api/connections/discover", async (c) => {
    assertConnectionOwner(c);
    const controller = new AbortController(), cancel = () => controller.abort();
    c.res.once("close", cancel);
    try {
      const candidates = await c.hub.deviceConnections.discover(c.currentDevice(c.req, c.parsedUrl), controller.signal);
      assertConnectionOwner(c);
      return { candidates };
    } finally { c.res.off("close", cancel); }
  }],
  ["POST", "/api/connections/bind", async (c) => {
    assertConnectionOwner(c);
    if (typeof c.body.candidateId !== "string") throw httpErr(400, "invalid_connection", "请选择连接账号。");
    const connection = await c.hub.deviceConnections.bind(c.currentDevice(c.req, c.parsedUrl), c.body as unknown as P.ConnectionBindRequest, () => assertConnectionOwner(c));
    return jsonResponse(201, { connection });
  }, { keys: ["candidateId", "remark", "allAgentsAvailable"], maxBytes: 4096 }],
  ["PATCH", "/api/connections/:id", async (c) => {
    assertConnectionOwner(c);
    return { connection: await c.hub.deviceConnections.update(c.params.id!, c.body as unknown as P.ConnectionAccessUpdate) };
  }, { keys: ["expectedRevision", "remark", "allAgentsAvailable"], maxBytes: 4096 }],
  ["POST", "/api/connections", async (c) => {
    assertLocalMcp(c, c.body, typeof c.body.id === "string" ? cm(c).getConnectionRecord(c.body.id) : undefined);
    return jsonResponse(201, { connection: await cm(c).save(c.body as never) });
  }, { json: "obj", maxBytes: 5 * 1024 * 1024 }],
  ["POST", "/api/connections/prepare", async (c) => {
    assertLocalMcp(c, c.body, typeof c.body.connectionId === "string" ? cm(c).getConnectionRecord(c.body.connectionId) : undefined);
    return jsonResponse(201, await cm(c).prepare(c.body as never));
  }, { json: "obj" }],
  [["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"], "/api/connections/permission-settings", async (c) => {
    if (c.req.method !== "POST") return jsonResponse(405, { error: "此系统权限接口不支持该操作。", code: "connection_permission_settings_method_not_allowed" });
    assertHttpSameOrigin(c, { code: "connection_permission_settings_origin_required", message: "请在 Kulo 中打开系统权限设置。" });
    if (!c.authority.isHubLocalDisplay) throw httpErr(403, "connection_permission_settings_remote", "请在主脑 Mac 上打开系统设置完成授权。");
    const bad = () => httpErr(400, "connection_app_invalid_parameters", "系统权限类型无效。");
    const body = await readCheckedObj(c, ["kind"], bad, 1024);
    if (!P.isNativeAppPermissionKind(body.kind)) throw bad();
    await c.openNativePermissionSettings(body.kind);
    return { ok: true };
  }],
  ["GET", "/api/connections/oauth/:sessionId", (c) => ({ session: cm(c).mcpOAuth.get(c.params.sessionId!, oauthOwner(c, qStr(c, "clientId"))) }), { sameOrigin: CONN_ORIGIN }],
  ["POST", "/api/connections/oauth/:sessionId/complete", async (c) => {
    const redirectUrl = readNonEmptyString(c.body.redirectUrl);
    if (!redirectUrl) throw httpErr(400, "connection_oauth_invalid_redirect", "请粘贴浏览器跳转后的回调地址。");
    return { session: await cm(c).mcpOAuth.complete(c.params.sessionId!, oauthOwner(c, typeof c.body.clientId === "string" ? c.body.clientId : undefined), redirectUrl) };
  }, { json: "obj", maxBytes: 16_384, sameOrigin: CONN_ORIGIN }],
  ["POST", "/api/connections/oauth/:sessionId/cancel", async (c) => ({
    session: await cm(c).mcpOAuth.cancel(c.params.sessionId!, oauthOwner(c, typeof c.body.clientId === "string" ? c.body.clientId : undefined)),
  }), { json: "obj", maxBytes: 4_096, sameOrigin: CONN_ORIGIN }],
  ["POST", "/api/connections/:id/oauth/start", async (c) => {
    const cid = typeof c.body.clientId === "string" && c.body.clientId.length <= 160 ? c.body.clientId : undefined;
    return { session: await cm(c).mcpOAuth.start({ connectionId: c.params.id!, owner: oauthOwner(c, cid), forceReauth: c.body.forceReauth === true }) };
  }, { json: "obj", maxBytes: 4_096, sameOrigin: CONN_ORIGIN }],
  ["POST", "/api/connections/inputs/:id/:action", async (c) => {
    if (c.params.action !== "submit" && c.params.action !== "cancel") return jsonResponse(404, { error: "连接操作不存在。" });
    const clientId = reqStr(c.body.clientId, () => httpErr(400, "", "窗口标识无效。"), 160);
    if (c.params.action === "submit") {
      const pending = cm(c).getPendingInput(c.params.id!);
      const existing = pending?.connectionId ? cm(c).getConnectionRecord(pending.connectionId) : undefined;
      assertLocalMcp(c, c.body, existing ?? pending);
      return { connection: await cm(c).submitInput(c.params.id!, clientId, c.body as never) };
    }
    await cm(c).cancelInput(c.params.id!, clientId);
    return { ok: true };
  }, { json: "obj", maxBytes: 5 * 1024 * 1024 }],
  ["DELETE", /^\/api\/connections\/(?!prepare$|permission-settings$|composio$|oauth$|inputs$)([^/]+)$/, async (c) => {
    const id = decodeUriParam(c.match![1]!, badConnId);
    const existing = cm(c).getConnectionRecord(id);
    assertLocalMcp(c, {}, existing);
    const value = qStr(c, "expectedRevision"), revision = value === undefined ? undefined : Number(value);
    if ((revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) || (existing?.kind === "connector" && !revision)) {
      throw httpErr(409, "connection_conflict", "请刷新后再断开此连接。");
    }
    if (existing?.kind === "connector") await c.hub.deviceConnections.remove(id, revision!);
    else await c.hub.removeConnection(id, revision);
    return { ok: true };
  }],
  ["POST", /^\/api\/connections\/(?!oauth$|inputs$)([^/]+)\/test$/, (c) => {
    const id = decodeUriParam(c.match![1]!, badConnId);
    assertLocalMcp(c, {}, cm(c).getConnectionRecord(id));
    return cm(c).test(id, optBool(c.body.rescan, c.err) ? { rescan: true } : undefined);
  }, { keys: ["rescan"], maxBytes: 1024, err: () => httpErr(400, "invalid_connection", "连接测试参数无效。") }],
  ["POST", /^\/api\/connections\/(?!oauth$|inputs$)([^/]+)\/trust$/, async (c) => ({
    connection: await cm(c).trust(decodeUriParam(c.match![1]!, badConnId), reqStr(c.body.fingerprint, () => httpErr(400, "", "服务器指纹无效。"))),
  }), { json: "obj" }],
]);

const FALLBACK_404: ReadonlyArray<readonly [string, string]> = [
  ["/api/voice", "语音接口不存在"], ["/api/assistant", "Not found"], ["/api/connections", "连接操作不存在。"],
];

export async function handleVoiceAssistantConnectionsRoutes(ctx: HubHttpRouteContext): Promise<boolean> {
  const { pathname: p } = ctx;
  if (p === "/api/assistant/health" || p.startsWith("/api/assistant/health/")) return handleHealthRoutes(ctx);
  if (p.startsWith("/api/connections/") && await handleComposioRoutes({
    req: ctx.req, res: ctx.res, pathname: p, parsedUrl: ctx.parsedUrl, connections: ctx.hub.connectionManager,
    authority: ctx.authority, requestAuthority: ctx.requestAuthority,
    assertSameOrigin: () => assertHttpSameOrigin(ctx, CONN_ORIGIN), readJsonObject: ctx.readJsonObject, sendJson: ctx.sendJson,
  })) return true;
  if (await runHubRouter(router, ctx)) return true;
  for (const [prefix, error] of FALLBACK_404) {
    if (p === prefix || p.startsWith(`${prefix}/`)) {
      ctx.sendJson(ctx.res, 404, { error });
      return true;
    }
  }
  return false;
}
