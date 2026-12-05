/** Typed REST client, auth/media helpers, and provider catalog cache for KuloHub. */
import { normalizeKuloLanguage } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { getLanguage, translate as t, type KuloLanguage } from "./kulo-i18n";
import { ProviderCatalogCache } from "./features/settings/provider-catalog";

export type AssistantWorkspaceView = P.AssistantWorkspaceSnapshot;

export class KuloApiError extends Error {
  constructor(
    readonly status: number, message: string, readonly code?: string, readonly card?: P.UiCardSnapshot,
    readonly failure?: P.SearchFailure, readonly attempts?: P.SearchAttempt[], readonly body?: unknown,
  ) { super(message); this.name = "KuloApiError"; }
}

const SESSION_AUTH_TOKEN_KEY = "kulo.session.authToken";
let memoryAuthToken: string | null = null;
const tryRun = <T>(fn: () => T): T | undefined => { try { return fn(); } catch { return undefined; } };

export function getAuthTokenFromUrl(): string | null {
  return tryRun(() => {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get("token");
    if (!fromUrl) return (memoryAuthToken = tryRun(() => window.sessionStorage.getItem(SESSION_AUTH_TOKEN_KEY)) || memoryAuthToken);
    memoryAuthToken = fromUrl;
    tryRun(() => window.sessionStorage.setItem(SESSION_AUTH_TOKEN_KEY, fromUrl));
    params.delete("token");
    const q = params.toString();
    tryRun(() => window.history.replaceState(window.history.state, "", `${window.location.pathname}${q ? `?${q}` : ""}${window.location.hash}`));
    return fromUrl;
  }) ?? memoryAuthToken;
}

export function resolveAssetUrl(url: string): string {
  return tryRun(() => {
    if (typeof window === "undefined") return /^(https?:\/\/|\/(?!\/)|blob:)/.test(url) ? url : "";
    const u = new URL(url, window.location.origin);
    if (!["http:", "https:", "blob:"].includes(u.protocol)) return "";
    if (u.protocol === "blob:" || u.origin !== window.location.origin) return u.href;
    u.searchParams.delete("token");
    return `${u.pathname}${u.search}${u.hash}`;
  }) ?? "";
}

export interface ChatHistoryPage { conversationId?: number; messages: P.ChatDisplayItem[]; beforeEntryId?: number; hasMore: boolean }
export interface MediaSession { expiresAt: number; limits: { imageBytes: number; audioBytes: number; videoBytes: number; fileBytes: number; messageBytes: number; maxAttachments: number } }
export interface TicketDeliverable { id: string; name: string; mimeType: string; size: number; url: string; previewable: boolean }
export interface ApiRequestOptions { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown; signal?: AbortSignal; transitionId?: string; redirect?: RequestRedirect }

let mediaSession: MediaSession | undefined;
let mediaSessionRequest: Promise<MediaSession> | undefined;
let mediaSessionCtrl: AbortController | undefined;
export function resetMediaSession(): void { mediaSession = undefined; }

export function ensureMediaSession(force = false): Promise<MediaSession> {
  if (!force && mediaSession && mediaSession.expiresAt > Date.now() + 60_000) return Promise.resolve(mediaSession);
  if (force) { mediaSessionRequest = undefined; mediaSessionCtrl?.abort(); }
  if (!mediaSessionRequest) {
    const ctrl = (mediaSessionCtrl = new AbortController());
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; ctrl.abort(); }, 10_000);
    const req = apiRequest<MediaSession>("/api/media/session", { method: "POST", signal: ctrl.signal })
      .then((s) => (mediaSession = s))
      .catch((error: unknown) => {
        if (timedOut) throw new KuloApiError(408, t("连接中枢超时，待发内容已保留", "The Hub connection timed out. Pending content has been kept"));
        if (error instanceof KuloApiError && error.status === 404) throw new KuloApiError(404, t("请重启中枢加载新版聊天功能", "Restart the Hub to load the updated chat features"), "media_session_unavailable");
        throw error;
      })
      .finally(() => { clearTimeout(timeout); if (mediaSessionRequest === req) { mediaSessionRequest = undefined; mediaSessionCtrl = undefined; } });
    mediaSessionRequest = req;
  }
  return mediaSessionRequest;
}

export async function apiRequest<T>(path: string, { method = "GET", body, signal, transitionId, redirect }: ApiRequestOptions = {}): Promise<T> {
  const token = getAuthTokenFromUrl();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (transitionId) headers["X-Kulo-Transition-Id"] = transitionId;
  const res = await fetch(path, {
    method, headers, ...(redirect ? { redirect } : {}), ...(signal ? { signal } : {}),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = (data ?? {}) as { error?: string; code?: string; card?: P.UiCardSnapshot; failure?: P.SearchFailure; attempts?: P.SearchAttempt[] };
    throw new KuloApiError(res.status, e.error || t(`请求失败 (HTTP ${res.status})`, `Request failed (HTTP ${res.status})`), e.code, e.card, e.failure, e.attempts, data);
  }
  return data as T;
}

type RestOpts = Omit<ApiRequestOptions, "method" | "body">;
type SigOpt = { signal?: AbortSignal };
type RevCmd = { expectedRevision: number; commandId: string };
type ConnRes = { connection: P.ConnectionRecordView };
type McpOAuthRes = { session: P.McpOAuthSessionView };
type ProvOAuthRes = { session: P.OAuthSessionView };
type ProvRes = { provider: P.ProviderCatalogItem };
type SettingsRes = { settings: P.KuloSettingsView; summary: string };
type CapSetupRes = { capability: P.CapabilityRecord; input?: P.SetupInputRequest };
type AstConfirmRes = { requiresConfirmation?: boolean; snapshot: AssistantWorkspaceView; localHost?: boolean; canManageHub?: boolean };
const enc = encodeURIComponent;
const qs = (p: Record<string, string | number | undefined>) => {
  const pairs = Object.entries(p).filter((e): e is [string, string | number] => e[1] !== undefined).map(([k, v]) => [k, String(v)]);
  return pairs.length ? `?${new URLSearchParams(pairs)}` : "";
};
const lang = (v?: KuloLanguage) => enc(normalizeKuloLanguage(v) ?? getLanguage());
const methodReq = (method: ApiRequestOptions["method"]) => <T>(path: string, body?: unknown, opts?: RestOpts) => apiRequest<T>(path, { method, body, ...opts });
export const rest = {
  get: <T>(path: string, opts?: RestOpts) => apiRequest<T>(path, opts),
  post: methodReq("POST"), put: methodReq("PUT"), patch: methodReq("PATCH"), del: methodReq("DELETE"),
};
const get = <T>(p: string) => (signal?: AbortSignal) => rest.get<T>(p, signal ? { signal } : undefined);
const bodyReq = <B, T>(p: string, m: "post" | "put" = "post") => (body: B) => rest[m]<T>(p, body);
const byId = <T>(base: string, tail = "", m: "get" | "post" | "del" = "post") => (id: string) => rest[m]<T>(`${base}/${enc(id)}${tail}`);
const byIdB = <B, T>(base: string, tail = "", m: "post" | "patch" | "del" = "post") => (id: string, body: B) => rest[m]<T>(`${base}/${enc(id)}${tail}`, body);
const syncProv = <T extends { provider: P.ProviderCatalogItem | null }>(req: Promise<T>, id?: string) => req.then((r) => (providerCatalog.updateProvider(r.provider, id), r));
const syncSet = (req: Promise<SettingsRes>) => req.then((r) => (void providerCatalog.configure(r.settings), r));
const C = "/api/connections", AST = "/api/assistant", CAP = "/api/capabilities", IMG = "/api/capabilities/image";
const MEM = "/api/memory/service", PROV = "/api/providers", EC = "/api/external-clients", PER = "/api/personality";
const ID = "/api/identity", TOP = "/api/topics", PRJ = "/api/projects", TKT = "/api/tickets", SRCH = "/api/search";

async function uploadFile(
  file: File, overrideName?: string,
  { signal, onProgress, presentation, recordedDuration, idempotencyKey }: { signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void; presentation?: "voice"; recordedDuration?: number; idempotencyKey?: string } = {},
): Promise<P.ChatAttachment> {
  await ensureMediaSession();
  if (signal?.aborted) throw new DOMException(t("上传已取消", "Upload cancelled"), "AbortError");
  const name = (overrideName || file.name || "attachment").trim() || "attachment";
  return new Promise<P.ChatAttachment>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/uploads${qs({ name, presentation, recordedDuration })}`);
    const token = getAuthTokenFromUrl();
    for (const [k, v] of [["Accept", "application/json"], ["Content-Type", file.type || "application/octet-stream"], ["X-File-Name", enc(name)], ["X-Upload-Id", idempotencyKey], ["Authorization", token ? `Bearer ${token}` : null]] as const) if (v) xhr.setRequestHeader(k, v);
    const abort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const fail = (err: Error) => { cleanup(); reject(err); };
    signal?.addEventListener("abort", abort, { once: true });
    xhr.upload.onprogress = (ev) => onProgress?.(ev.loaded, ev.lengthComputable ? ev.total : file.size);
    xhr.onerror = () => fail(new KuloApiError(0, t("上传连接中断，请重试", "The upload connection was interrupted. Try again")));
    xhr.onabort = () => fail(new DOMException(t("上传已取消", "Upload cancelled"), "AbortError"));
    xhr.onload = () => {
      const bad = t("服务器未返回有效的附件信息", "The server returned invalid attachment information");
      const data = tryRun(() => JSON.parse(xhr.responseText) as { attachment?: P.ChatAttachment; error?: string; code?: string });
      if (!data) return fail(new KuloApiError(xhr.status, bad));
      if (xhr.status < 200 || xhr.status >= 300) return fail(new KuloApiError(xhr.status, data.error || t(`上传失败 (HTTP ${xhr.status})`, `Upload failed (HTTP ${xhr.status})`), data.code, undefined, undefined, undefined, data));
      if (!data.attachment?.id) return fail(new KuloApiError(500, bad));
      cleanup(); onProgress?.(file.size, file.size); resolve(data.attachment);
    };
    xhr.send(file);
  });
}

export const kuloRest = {
  ensureMediaSession, uploadFile,
  getConnectionsWorkspace: (clientId: string, signal?: AbortSignal) => rest.get<P.ConnectionWorkspaceSnapshot>(`${C}${qs({ clientId })}`, { signal }),
  saveConnection: bodyReq<P.ConnectionSaveRequest, ConnRes>(C),
  prepareConnection: bodyReq<P.ConnectionPrepareRequest, P.ConnectionSetupInput>(`${C}/prepare`),
  submitConnectionInput: byIdB<P.ConnectionSaveRequest & { clientId: string }, ConnRes>(`${C}/inputs`, "/submit"),
  cancelConnectionInput: (id: string, clientId: string) => rest.post<void>(`${C}/inputs/${enc(id)}/cancel`, { clientId }),
  deleteConnection: byId<void>(C, "", "del"),
  testConnection: (id: string, body?: { rescan?: boolean }) => rest.post<P.ConnectionTestResult>(`${C}/${enc(id)}/test`, body),
  trustConnection: (id: string, fingerprint: string) => rest.post<ConnRes>(`${C}/${enc(id)}/trust`, { fingerprint }),
  startConnectionOAuth: (id: string, body: { clientId?: string; forceReauth?: boolean } = {}) => rest.post<McpOAuthRes>(`${C}/${enc(id)}/oauth/start`, body),
  getConnectionOAuth: (id: string, clientId?: string) => rest.get<McpOAuthRes>(`${C}/oauth/${enc(id)}${qs({ clientId: clientId || undefined })}`),
  completeConnectionOAuth: byIdB<{ clientId?: string; redirectUrl: string }, McpOAuthRes>(`${C}/oauth`, "/complete"),
  cancelConnectionOAuth: (id: string, clientId?: string) => rest.post<McpOAuthRes>(`${C}/oauth/${enc(id)}/cancel`, clientId ? { clientId } : {}),
  openConnectionPermissionSettings: (kind: P.NativeAppPermissionKind) => rest.post<{ ok: true }>(`${C}/permission-settings`, { kind }),
  getAssistantWorkspace: get<AssistantWorkspaceView>(AST),
  configureAssistantNotifications: bodyReq<{ enabled?: boolean; muteApp?: string; unmuteApp?: string }, AssistantWorkspaceView>(`${AST}/configure`),
  configureAssistantBackgroundModel: bodyReq<{ mode: "auto" | "local-managed" | "kulo-provider"; engine?: P.AmbientLocalEngine; modelId?: string; providerId?: string; confirmed?: boolean }, AstConfirmRes & { proposal?: Record<string, unknown> }>(`${AST}/background-model`),
  configureAssistantSpark: bodyReq<{ enabled: boolean }, AssistantWorkspaceView>(`${AST}/spark`),
  configureAssistantHomeAssistant: bodyReq<{ enabled?: boolean; baseUrl?: string; token?: string; clearToken?: boolean }, AssistantWorkspaceView>(`${AST}/home-assistant`),
  getHomeAssistantMigration: get<P.HomeAssistantMigrationAdvice>(`${AST}/home-assistant/migration`),
  deployLocalHomeAssistant: (body: { confirmed: boolean; installXiaomiHome?: boolean }) => rest.post<AstConfirmRes & { advice: P.HomeAssistantMigrationAdvice; started?: boolean; xiaomiHomeInstalled?: boolean; url?: string }>(`${AST}/home-assistant`, { deployLocal: true, ...body }),
  configureAssistantLark: bodyReq<{ enabled?: boolean; selectedProfiles?: string[]; syncNow?: boolean }, AssistantWorkspaceView>(`${AST}/lark`),
  getCapabilitiesWorkspace: (clientId: string, signal?: AbortSignal) => rest.get<P.CapabilitiesWorkspaceSnapshot>(`${CAP}${qs({ clientId })}`, { signal }),
  updateComputerUse: bodyReq<P.ComputerUseConfigurationInput, { computerUse: P.ComputerUseSettings; revision: number }>(`${CAP}/computer-use`, "put"),
  updateImageDraft: bodyReq<{ clientId: string; config: Omit<P.CapabilityConfigurationInput, "commandId">; expectedRevision?: number }, P.ImageCapabilityDraft>(`${IMG}/draft`),
  deleteImageDraft: (clientId: string, expectedRevision?: number) => rest.del<void>(`${IMG}/draft`, { clientId, expectedRevision }),
  saveImageDraft: bodyReq<{ clientId: string } & RevCmd, CapSetupRes>(`${IMG}/draft/save`),
  discoverImageModels: (clientId: string, providerIds?: string[]) => rest.post<P.ImageModelDiscovery>(`${IMG}/discover`, { clientId, providerIds }),
  importImageModels: bodyReq<{ clientId: string; discoveryId: string; candidateIds: string[]; commandId: string; allowTaskGeneration?: boolean }, { added: P.CapabilityRecord[]; errors: Array<{ candidateId: string; error: string }> }>(`${IMG}/import`),
  saveImageRouting: (settings: P.ImageRoutingSettings, expectedRevision: number, commandId: string) => rest.put<P.ImageRoutingSettings>(`${IMG}/routing`, { settings, expectedRevision, commandId }),
  checkImageCapability: byId<P.CapabilityRecord>(IMG, "/check"),
  testImageCapability: byIdB<{ clientId: string; commandId: string; prompt?: string }, P.MediaJob>(IMG, "/test"),
  patchImageCapability: byIdB<{ enabled?: boolean; isDefault?: boolean; allowTaskGeneration?: boolean } & RevCmd, P.CapabilityRecord>(IMG, "", "patch"),
  deleteImageCapability: (id: string, expectedRevision: number, commandId: string) => rest.del<{ removed: true }>(`${IMG}/${enc(id)}`, { expectedRevision, commandId }),
  getSkills: get<P.SkillSnapshot>("/api/skills"),
  importSkill: bodyReq<{ source: string; audiences?: P.SkillAudience[] } & RevCmd, P.SkillSnapshot>("/api/skills/import"),
  updateSkill: byIdB<{ enabled: boolean; audiences?: P.SkillAudience[] } & RevCmd, P.SkillSnapshot>("/api/skills", "", "patch"),
  deleteSkill: byIdB<RevCmd, P.SkillSnapshot>("/api/skills", "", "del"),
  getExtensions: get<P.ExtensionWorkspaceSnapshot>("/api/extensions"),
  manageExtension: byIdB<{ operation: "install" | "enable" | "stop" | "remove" } & RevCmd, P.ExtensionWorkspaceSnapshot>("/api/extensions", "/operations"),
  connectGoogleFlow: bodyReq<{ clientId: string; envId: string; commandId: string; name?: string }, CapSetupRes & { snapshot: P.CapabilitiesWorkspaceSnapshot }>(`${CAP}/flow`),
  getSearch: get<P.SearchSnapshot>(SRCH),
  saveSearchPlan: bodyReq<P.SearchPlanInput, P.SearchSnapshot>(`${SRCH}/plans`),
  reorderSearchPlans: (ids: string[], expectedRevision: number) => rest.patch<P.SearchSnapshot>(`${SRCH}/order`, { ids, expectedRevision }),
  deleteSearchPlan: (id: string, expectedRevision: number) => rest.del<P.SearchSnapshot>(`${SRCH}/plans/${enc(id)}${qs({ expectedRevision })}`),
  testSearchPlan: (id: string, expectedRevision: number) => rest.post<{ snapshot: P.SearchSnapshot; result: P.WebSearchResult }>(`${SRCH}/plans/${enc(id)}/test`, { expectedRevision }),
  submitCapabilityInput: byIdB<{ clientId: string; secret?: string; cancel?: boolean }, void>(`${CAP}/inputs`),
  completeCapabilityBrowserInput: (id: string, clientId: string) => rest.post<void>(`${CAP}/inputs/${enc(id)}/browser`, { clientId }),
  getAsset: byId<{ attachment: P.ChatAttachment }>("/api/uploads", "/meta", "get"),
  getTicketDeliverables: (id: string, signal?: AbortSignal) => rest.get<{ files: TicketDeliverable[]; missing?: string[] }>(`${TKT}/${enc(id)}/deliverables`, { signal }),
  getUiCard: byId<{ card: P.UiCardSnapshot }>("/api/ui/cards", "", "get"),
  submitUiAction: (input: P.UiActionInput) => rest.post<P.UiActionReceipt>(`/api/ui/cards/${enc(input.cardId)}/actions`, input),
  getTopicHistory: (id: string, before: number) => rest.get<ChatHistoryPage>(`${TOP}/${enc(id)}/messages?before=${before}`),
  searchConversations: (i: P.ConversationSearchInput, signal?: AbortSignal) => rest.get<P.ConversationSearchPage>(`/api/conversations/search${qs({ q: i.query, topicId: i.topicId || undefined, cursor: i.cursor || undefined, limit: i.limit })}`, { signal }),
  getTopicMessageWindow: (id: string, messageId: number, signal?: AbortSignal) => rest.get<P.ConversationMessageWindow>(`${TOP}/${enc(id)}/messages/${messageId}`, { signal }),
  listTopicFiles: (id: string, i: { cursor?: string; limit?: number } = {}, signal?: AbortSignal) => rest.get<P.ConversationFilesPage>(`${TOP}/${enc(id)}/files${qs({ cursor: i.cursor || undefined, limit: i.limit })}`, { signal }),
  listTopics: get<{ items: P.TopicSummary[] }>(TOP),
  listProjects: get<{ projects: P.ProjectView[] }>(PRJ),
  createProject: bodyReq<P.CreateProjectInput, { project: P.ProjectView }>(PRJ),
  patchProject: byIdB<{ name?: string; notes?: string; expectedRevision?: number }, { project: P.ProjectView }>(PRJ, "", "patch"),
  deleteProject: (id: string, stopTasks = false) => rest.del<{ deleted: string; projects: P.ProjectView[]; topics: P.TopicSummary[] }>(`${PRJ}/${enc(id)}`, { stopTasks }),
  listProjectDirectories: (deviceId: string, path?: string, signal?: AbortSignal) => rest.get<P.ProjectDirectoryListing>(`${PRJ}/directories${qs({ deviceId, path: path || undefined })}`, { signal }),
  createTopic: (title?: string, projectId?: string, opts?: { draft?: boolean }) => rest.post<P.TopicSummary>(TOP, { ...(title ? { title } : {}), ...(projectId ? { projectId } : {}), ...(opts?.draft !== undefined ? { draft: opts.draft } : {}) }),
  patchTopic: byIdB<{ title?: string; pinned?: boolean; archived?: boolean; targetDeviceId?: string | null }, P.TopicSummary>(TOP, "", "patch"),
  deleteTopic: (id: string, stopTasks = false) => rest.del<{ deleted: string; topics: P.TopicSummary[] }>(`${TOP}/${enc(id)}`, { stopTasks }),
  retryTopic: byId<{ retried: boolean }>(TOP, "/retry"),
  compactTopic: byId<P.TopicCompactResult>(TOP, "/compact"),
  archiveMainConversation: (expectedConversationId: number) => rest.post<P.ArchiveMainConversationResult>(`${TOP}/root/archive`, { expectedConversationId }),
  createSideQuestion: (id: string, body: P.SideQuestionCreateRequest = {}) => rest.post<P.SideQuestionCreateResponse>(`${TOP}/${enc(id)}/side-questions`, body).then((r) => r.sideQuestion),
  getActiveSideQuestion: (id: string, signal?: AbortSignal) => rest.get<P.SideQuestionActiveResponse>(`${TOP}/${enc(id)}/side-questions/active`, { signal }).then((r) => r.sideQuestion),
  sendSideQuestionMessage: (id: string, body: P.SideQuestionMessageRequest) => rest.post<P.SideQuestionMessageResponse>(`/api/side-questions/${enc(id)}/messages`, body).then((r) => r.sideQuestion),
  closeSideQuestion: byId<P.SideQuestionCloseResponse>("/api/side-questions", "", "del"),
  getUsage: (range: "today" | "7" | "30") => rest.get<P.UsageStatsView>(`/api/usage?range=${range}`),
  getExternalClientQuotas: (opts?: SigOpt) => rest.get<P.ExternalClientQuotasView>(`${EC}/quotas`, opts),
  refreshExternalClientQuotas: (body: { clientId?: string; force?: boolean } = {}, opts?: SigOpt) => rest.post<P.ExternalClientQuotasView>(`${EC}/quotas/refresh`, body, opts),
  retryTicket: byId<{ ticket: P.TicketCardView }>(TKT, "/retry"),
  resumeTicketOverride: (id: string, body: P.TicketResumeOverrideRequest = {}) => rest.post<P.TicketResumeOverrideResponse>(`${TKT}/${enc(id)}/resume-override`, body),
  stopScheduledTask: byId<{ task: P.TicketCardView }>("/api/scheduled-tasks", "/stop"),
  deleteScheduledTask: byId<{ ok: true }>("/api/scheduled-tasks", "", "del"),
  getSettings: get<P.KuloSettingsView>("/api/settings"),
  scanExternalAgents: (body: { envId?: string; kinds?: P.ExternalAgentKind[] } = {}, opts?: SigOpt) => rest.post<P.ExternalAgentScanResult>(`${EC}/scan`, body, opts),
  getAcpRegistryTemplates: (opts?: { refresh?: boolean; signal?: AbortSignal }) => rest.get<{ templates: P.AcpRegistryTemplate[]; fetchedAt: number }>(`${EC}/acp-registry${opts?.refresh ? "?refresh=1" : ""}`, opts),
  connectExternalAgent: bodyReq<P.ExternalAgentQuickConnectRequest & { clientId: string }, P.ExternalAgentQuickConnectResult>(`${EC}/connect`),
  refreshExternalClient: byId<{ settings: P.KuloSettingsView; client: P.ExternalClientConnection }>(EC, "/refresh"),
  verifyExternalClient: (id: string, body: { commandId?: string; expectedRevision?: number } = {}) => rest.post<P.ExternalAgentVerifyClientResult>(`${EC}/${enc(id)}/verify`, body),
  removeExternalClient: (id: string, expectedRevision?: number) => rest.del<{ settings: P.KuloSettingsView }>(`${EC}/${enc(id)}${qs({ expectedRevision })}`),
  saveSettingsBlock: (block: P.SettingsBlockName, expectedRevision: number, value: unknown) => syncSet(rest.post<SettingsRes>(`/api/settings/${block}`, { expectedRevision, value }).then((r) => {
    if (block === "model" && value && typeof value === "object" && ("apiKey" in value || "clearApiKey" in value)) providerCatalog.invalidate();
    return r;
  })),
  rollbackSettings: (toRevision: number, expectedGlobalRevision: number) => syncSet(rest.post<SettingsRes>("/api/settings/rollback", { toRevision, expectedGlobalRevision })),
  listIdentityFiles: get<P.IdentityList>(`${ID}/files`),
  getPersonality: get<P.PersonalitySnapshot>(PER),
  getUsageCaps: get<P.UsageCapsSnapshot>("/api/usage-caps"),
  saveUsageCaps: bodyReq<P.UsageCapsUpdateInput, P.UsageCapsSnapshot>("/api/usage-caps", "put"),
  resolveComputerHandoff: (id: string, action: "done" | "cancel", note?: string) => rest.post<{ ok: boolean; status: string }>(`${TKT}/${enc(id)}/computer-handoff`, { action, ...(note ? { note } : {}) }),
  savePersonalitySettings: bodyReq<P.PersonalitySettingsRequest, P.PersonalitySnapshot>(`${PER}/settings`),
  readIdentityAgreement: () => rest.get<P.IdentityRead>(`${PER}/identity?lang=${lang()}`),
  readIdentityPreset: (l?: KuloLanguage) => rest.get<{ content: string }>(`${PER}/identity/preset?lang=${lang(l)}`),
  dismissIdentityProposal: (id: string) => rest.post<P.PersonalitySnapshot>(`${PER}/identity/dismiss`, { id }),
  saveRelationship: bodyReq<P.RelationshipWriteRequest, P.IdentitySaved>(`${PER}/relationship`),
  rollbackRelationship: bodyReq<P.RelationshipRollbackRequest, P.IdentitySaved>(`${PER}/relationship/rollback`),
  getRecentWork: (topicId?: string, signal?: AbortSignal) => rest.get<P.RecentWorkSnapshot>(`${PER}/recent-work${qs({ topicId: topicId || undefined })}`, { signal }),
  refreshRecentWork: (topicId?: string, signal?: AbortSignal) => rest.post<P.RecentWorkSnapshot>(`${PER}/recent-work/refresh`, { topicId }, { signal }),
  readIdentityFile: (file: P.IdentityFile, l?: KuloLanguage) => rest.get<P.IdentityRead>(`${ID}/file?file=${enc(file)}&lang=${lang(l)}`),
  readIdentityBackup: (file: P.IdentityFile, backupId: string) => rest.get<P.IdentityBackup & { content: string }>(`${ID}/backup?file=${enc(file)}&backupId=${enc(backupId)}`),
  saveIdentityFile: bodyReq<P.IdentityWriteRequest, P.IdentitySaved>(`${ID}/save`),
  rollbackIdentityFile: bodyReq<P.IdentityRollbackRequest, P.IdentitySaved>(`${ID}/rollback`),
  probeMemory: () => rest.post<P.HindsightProbeResult>("/api/memory/probe"),
  getMemoryService: (clientId?: string) => rest.get<P.MemoryServiceSnapshot>(`${MEM}${qs({ clientId: clientId || undefined })}`),
  prepareMemoryService: bodyReq<P.MemoryServicePrepareRequest, P.MemoryServiceSnapshot>(`${MEM}/prepare`),
  saveMemoryConnection: bodyReq<P.MemoryConnectionUpdateRequest, P.MemoryConnectionUpdateResult>(`${MEM}/connection`),
  probeMemoryConnection: bodyReq<P.MemoryConnectionUpdateRequest, P.MemoryConnectionUpdateResult>(`${MEM}/connection/probe`),
  submitMemoryServiceInput: byIdB<{ clientId: string; secret?: string; cancel?: boolean }, P.MemoryServiceSnapshot>(`${MEM}/inputs`),
  decideMemoryService: byIdB<{ clientId: string; decision: "confirm" | "reject" }, P.MemoryServiceSnapshot>(`${MEM}/jobs`, "/decision"),
  setMemoryEnabled: bodyReq<{ enabled: boolean; expectedRevision: number }, P.MemoryServiceSnapshot>(`${MEM}/enabled`),
  setMemoryKnowledgeGuidance: bodyReq<{ enabled: boolean; expectedRevision: number }, P.MemoryServiceSnapshot>(`${MEM}/knowledge-guidance`),
  probeModel: (body?: P.ModelProbeRequest) => rest.post<P.ModelProbeResult>("/api/model/probe", body ?? {}),
  listProviders: get<{ providers: P.ProviderCatalogItem[]; presets?: Array<{ id: string; name: string; api: P.CustomProviderApi; baseUrl: string }> }>(PROV),
  setProviderApiKey: (id: string, apiKey: string) => syncProv(rest.post<ProvRes>(`${PROV}/${enc(id)}/api-key`, { apiKey })),
  logoutProvider: (id: string) => syncProv(rest.del<{ ok: boolean; provider: P.ProviderCatalogItem | null }>(`${PROV}/${enc(id)}/auth`), id),
  refreshProviderModels: (id: string, opts?: SigOpt) => syncProv(rest.post<ProvRes>(`${PROV}/${enc(id)}/refresh`, undefined, opts)),
  discoverProviderModels: (body: P.DiscoverModelsRequest, opts?: SigOpt) => rest.post<P.DiscoverModelsResponse>(`${PROV}/discover-models`, body, opts),
  resolveModelMetadata: (body: P.ResolveModelMetadataRequest, opts?: SigOpt) => rest.post<P.ResolveModelMetadataResponse>(`${PROV}/resolve-model`, body, opts),
  startProviderOAuth: byId<ProvOAuthRes>(PROV, "/oauth/start"),
  getProviderOAuth: byId<ProvOAuthRes>(`${PROV}/oauth`, "", "get"),
  respondProviderOAuth: (id: string, promptId: string | undefined, value: string) => rest.post<ProvOAuthRes>(`${PROV}/oauth/${enc(id)}/respond`, { promptId, value }),
  cancelProviderOAuth: byId<ProvOAuthRes>(`${PROV}/oauth`, "/cancel"),
};

export const providerCatalog = new ProviderCatalogCache(() => kuloRest.listProviders());
