/** Typed REST client, auth/media helpers, and provider catalog cache for KuloHub. */
import { isEffectiveQuietHours, normalizeKuloLanguage } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { getLanguage, translate as t, type KuloLanguage } from "./kulo-i18n";
import { ProviderCatalogCache } from "./features/settings/provider-catalog";
import { uniqueTopicSummaries } from "./features/topics/topic-tree";

export type AssistantWorkspaceView = P.AssistantWorkspaceSnapshot;
export interface ChatHistoryPage extends P.ThreadProjectionFields { conversationId?: number; messages: P.ChatDisplayItem[]; beforeEntryId?: number; hasMore: boolean }
export interface MediaSession {
  expiresAt: number;
  offline?: boolean;
  limits: {
    imageBytes: number; audioBytes: number; videoBytes: number;
    fileBytes: number; messageBytes: number; maxAttachments: number;
  };
}
export interface TicketDeliverable { id: string; name: string; mimeType: string; size: number; url: string; previewable: boolean }
export interface ApiRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown; signal?: AbortSignal; transitionId?: string; redirect?: RequestRedirect; cache?: RequestCache;
}
export class KuloApiError extends Error {
  constructor(
    readonly status: number, message: string, readonly code?: string,
    readonly card?: P.UiCardSnapshot, readonly failure?: P.SearchFailure,
    readonly attempts?: P.SearchAttempt[], readonly body?: unknown,
  ) {
    super(message);
    this.name = "KuloApiError";
  }
}

const TOKEN_KEY = "kulo.session.authToken";
let memToken: string | null = null;
const tryRun = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};
const abortErr = () => new DOMException(t("上传已取消", "Upload cancelled"), "AbortError");

export function getAuthTokenFromUrl(): string | null {
  return tryRun(() => {
    const p = new URLSearchParams(window.location.search);
    const v = p.get("token");
    if (!v) return (memToken = tryRun(() => window.sessionStorage.getItem(TOKEN_KEY)) || memToken);
    memToken = v;
    tryRun(() => window.sessionStorage.setItem(TOKEN_KEY, v));
    p.delete("token");
    const q = p.toString();
    tryRun(() => window.history.replaceState(window.history.state, "", `${window.location.pathname}${q ? `?${q}` : ""}${window.location.hash}`));
    return v;
  }) ?? memToken;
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

let mediaSession: MediaSession | undefined;
let mediaReq: Promise<MediaSession> | undefined;
let mediaCtrl: AbortController | undefined;
export const resetMediaSession = (): void => void (mediaSession = undefined);

export function ensureMediaSession(force = false): Promise<MediaSession> {
  if (!force && mediaSession && mediaSession.expiresAt > Date.now() + 60_000) return Promise.resolve(mediaSession);
  if (force) {
    mediaReq = undefined;
    mediaCtrl?.abort();
  }
  if (!mediaReq) {
    const ctrl = (mediaCtrl = new AbortController());
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, 10_000);
    const req = apiRequest<MediaSession>("/api/media/session", { method: "POST", signal: ctrl.signal })
      .then((s) => (mediaSession = s))
      .catch((e: unknown) => {
        if (timedOut) throw new KuloApiError(408, t("连接中枢超时，待发内容已保留", "The Hub connection timed out. Pending content has been kept"));
        if (e instanceof KuloApiError && e.status === 404) throw new KuloApiError(404, t("请重启中枢加载新版聊天功能", "Restart the Hub to load the updated chat features"), "media_session_unavailable");
        throw e;
      })
      .finally(() => {
        clearTimeout(timer);
        if (mediaReq === req) {
          mediaReq = undefined;
          mediaCtrl = undefined;
        }
      });
    mediaReq = req;
  }
  return mediaReq;
}

export async function apiRequest<T>(path: string, opts: ApiRequestOptions = {}): Promise<T> {
  const { method = "GET", body, signal, transitionId, redirect } = opts;
  const token = getAuthTokenFromUrl();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (transitionId) headers["X-Kulo-Transition-Id"] = transitionId;
  const res = await fetch(path, {
    method, headers, ...(redirect ? { redirect } : {}), ...(signal ? { signal } : {}),
    ...(opts.cache ? { cache: opts.cache } : {}),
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
type McpOAuth = { session: P.McpOAuthSessionView };
type ProvOAuth = { session: P.OAuthSessionView };
type SetV = P.KuloSettingsView;
type SetRes = { settings: SetV; summary: string };
type CapRes = { capability: P.CapabilityRecord; input?: P.SetupInputRequest };
type Ast = AssistantWorkspaceView;
type AstConf = { requiresConfirmation?: boolean; snapshot: Ast; localHost?: boolean; canManageHub?: boolean };
type SecretIn = { clientId: string; secret?: string; cancel?: boolean };
type CapS = P.CapabilitiesWorkspaceSnapshot;
type SrchS = P.SearchSnapshot;
type SklS = P.SkillSnapshot;
type IdS = P.IdentitySaved;
type SoulChange<T> = T & { file: "SOUL.md"; commandId: string };
type PrjV = P.ProjectView;
type TopS = P.TopicSummary;

const enc = encodeURIComponent;
const qs = (p: Record<string, string | number | undefined>) => {
  const pairs = Object.entries(p).filter((e): e is [string, string | number] => e[1] !== undefined);
  return pairs.length ? `?${new URLSearchParams(pairs.map(([k, v]) => [k, String(v)]))}` : "";
};
const lang = (v?: KuloLanguage) => enc(normalizeKuloLanguage(v) ?? getLanguage());
const mReq = (method: ApiRequestOptions["method"]) =>
  <T>(path: string, body?: unknown, opts?: RestOpts) => apiRequest<T>(path, { method, body, ...opts });

export const rest = {
  get: <T>(path: string, opts?: RestOpts) => apiRequest<T>(path, opts),
  post: mReq("POST"), put: mReq("PUT"), patch: mReq("PATCH"), del: mReq("DELETE"),
};

const g = <T>(p: string) => (signal?: AbortSignal) => rest.get<T>(p, signal ? { signal } : undefined);
const pB = <B, T>(p: string, m: "post" | "put" = "post") => (body: B) => rest[m]<T>(p, body);
const idR = <T>(b: string, tail = "", m: "get" | "post" | "del" = "post") => (id: string) => rest[m]<T>(`${b}/${enc(id)}${tail}`);
const idB = <B, T>(b: string, tail = "", m: "post" | "patch" | "del" = "post") => (id: string, body: B) => rest[m]<T>(`${b}/${enc(id)}${tail}`, body);
const idOpt = <B, T>(b: string, tail = "") => (id: string, body: B = {} as B) => rest.post<T>(`${b}/${enc(id)}${tail}`, body);
const qCli = <T>(b: string) => (clientId: string, signal?: AbortSignal) => rest.get<T>(`${b}${qs({ clientId })}`, { signal });
const idCli = <T>(b: string, tail: string) => (id: string, clientId: string) => rest.post<T>(`${b}/${enc(id)}${tail}`, { clientId });
const delStop = <T>(b: string) => (id: string, stopTasks = false) => rest.del<T>(`${b}/${enc(id)}`, { stopTasks });
const syncProv = <T extends { provider: P.ProviderCatalogItem | null }>(req: Promise<T>, id?: string) =>
  req.then((r) => (providerCatalog.updateProvider(r.provider, id), r));
const syncSet = (req: Promise<SetRes>) => req.then((r) => (void providerCatalog.configure(r.settings), r));
const sideQ = <T extends { sideQuestion: P.SideQuestionView | null }>(req: Promise<T>): Promise<T["sideQuestion"]> => req.then((r) => r.sideQuestion);

async function uploadFile(
  file: File,
  overrideName?: string,
  opts: {
    signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void;
    presentation?: "voice"; recordedDuration?: number; idempotencyKey?: string;
    checkTarget?: () => void | { projectId: string; topicId?: string };
  } = {},
): Promise<P.ChatAttachment> {
  const { signal, onProgress, presentation, recordedDuration, idempotencyKey } = opts;
  await ensureMediaSession();
  if (signal?.aborted) throw abortErr();
  const target = opts.checkTarget?.();
  const name = (overrideName || file.name || "attachment").trim() || "attachment";
  return new Promise<P.ChatAttachment>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/uploads${qs({ name, presentation, recordedDuration, projectId: target?.projectId, topicId: target?.topicId })}`);
    const tok = getAuthTokenFromUrl();
    const hdrs: [string, string | undefined][] = [
      ["Accept", "application/json"], ["Content-Type", file.type || "application/octet-stream"],
      ["X-File-Name", enc(name)], ["X-Upload-Id", idempotencyKey], ["Authorization", tok ? `Bearer ${tok}` : undefined],
    ];
    for (const [k, v] of hdrs) if (v) xhr.setRequestHeader(k, v);
    const onAbort = () => xhr.abort();
    const done = () => signal?.removeEventListener("abort", onAbort);
    const fail = (err: Error) => {
      done();
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    xhr.upload.onprogress = (ev) => onProgress?.(ev.loaded, ev.lengthComputable ? ev.total : file.size);
    xhr.onerror = () => fail(new KuloApiError(0, t("上传连接中断，请重试", "The upload connection was interrupted. Try again")));
    xhr.onabort = () => fail(abortErr());
    xhr.onload = () => {
      const bad = t("服务器未返回有效的附件信息", "The server returned invalid attachment information");
      const d = tryRun(() => JSON.parse(xhr.responseText) as { attachment?: P.ChatAttachment; error?: string; code?: string });
      if (!d) return fail(new KuloApiError(xhr.status, bad));
      if (xhr.status < 200 || xhr.status >= 300) {
        return fail(new KuloApiError(xhr.status, d.error || t(`上传失败 (HTTP ${xhr.status})`, `Upload failed (HTTP ${xhr.status})`), d.code, undefined, undefined, undefined, d));
      }
      if (!d.attachment?.id) return fail(new KuloApiError(500, bad));
      done();
      onProgress?.(file.size, file.size);
      resolve(d.attachment);
    };
    xhr.send(file);
  });
}

const API = {
  c: "/api/connections", ast: "/api/assistant", cap: "/api/capabilities", img: "/api/capabilities/image",
  prov: "/api/providers", ec: "/api/external-clients", per: "/api/personality",
  id: "/api/identity", soul: "/api/soul", top: "/api/topics", prj: "/api/projects", tkt: "/api/tickets", srch: "/api/search",
  sk: "/api/skills", sd: "/api/side-questions", set: "/api/settings", sh: "/api/scheduled-tasks",
};

export interface AvatarCatalogFetchResult {
  notModified: boolean;
  etag?: string;
  catalog?: P.KuloAvatarCatalogResponse;
}

export async function getAvatarCatalog(etag?: string, signal?: AbortSignal): Promise<AvatarCatalogFetchResult> {
  const token = getAuthTokenFromUrl();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (etag) headers["If-None-Match"] = etag;
  const res = await fetch("/api/avatars/catalog", { method: "GET", headers, ...(signal ? { signal } : {}) });
  if (res.status === 304) return { notModified: true, etag: res.headers.get("etag") ?? etag };
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = (data ?? {}) as { error?: string; code?: string };
    throw new KuloApiError(res.status, e.error || t(`请求失败 (HTTP ${res.status})`, `Request failed (HTTP ${res.status})`), e.code, undefined, undefined, undefined, data);
  }
  return { notModified: false, etag: res.headers.get("etag") ?? undefined, catalog: data as P.KuloAvatarCatalogResponse };
}

export const QUIET_HOURS_CHANGED = "kulo:quiet-hours-changed";

function quietHours(value: unknown) {
  if (!isEffectiveQuietHours(value)) throw new KuloApiError(502, t("免打扰设置无效，请重新加载", "Invalid quiet hours. Reload and try again."));
  return value;
}

export const kuloRest = {
  ensureMediaSession, uploadFile, getAvatarCatalog,
  getQuietHours: async (signal?: AbortSignal) => quietHours(await rest.get("/api/quiet-hours", { signal, cache: "no-store", redirect: "error" })),
  claimQuietNotification: (eventId: string, topicId: string, signal: AbortSignal) =>
    rest.post<{ allowed: boolean; revision: number; expiresAt: number }>("/api/quiet-hours/claim",
      { eventId, topicId }, { signal, cache: "no-store", redirect: "error" }),
  saveQuietHours: async (draft: P.EffectiveQuietHours, signal?: AbortSignal) => {
    const { enabled, start, end, mode, timezone, revision: expectedRevision } = quietHours(draft);
    const response = await rest.post<P.EffectiveQuietHours & { affectedSchedules?: number }>("/api/quiet-hours",
      { enabled, start, end, mode, timezone, expectedRevision }, { signal, redirect: "error" });
    const saved = quietHours(response);
    signal?.throwIfAborted();
    window.dispatchEvent(new CustomEvent(QUIET_HOURS_CHANGED, { detail: saved }));
    return response;
  },
  getConnectionsWorkspace: qCli<P.ConnectionWorkspaceSnapshot>(API.c),
  listSshConfigHosts: (envId?: string, signal?: AbortSignal) =>
    rest.get<P.DeviceSshConfigHostsResponse>(`${API.c}/ssh-hosts${qs({ envId: envId || undefined })}`, { signal }),
  discoverConnections: g<{ candidates: P.ConnectionCandidate[] }>(`${API.c}/discover`),
  bindConnection: pB<P.ConnectionBindRequest, ConnRes>(`${API.c}/bind`),
  updateConnectionAccess: idB<P.ConnectionAccessUpdate, ConnRes>(API.c, "", "patch"),
  saveConnection: pB<P.ConnectionSaveRequest, ConnRes>(API.c),
  prepareConnection: pB<P.ConnectionPrepareRequest, P.ConnectionSetupInput>(`${API.c}/prepare`),
  submitConnectionInput: idB<P.ConnectionSaveRequest & { clientId: string }, ConnRes>(`${API.c}/inputs`, "/submit"),
  cancelConnectionInput: idCli<void>(`${API.c}/inputs`, "/cancel"),
  deleteConnection: (id: string, expectedRevision?: number) => rest.del<void>(`${API.c}/${enc(id)}${qs({ expectedRevision })}`),
  testConnection: (id: string, body?: { rescan?: boolean }) =>
    rest.post<P.ConnectionTestResult>(`${API.c}/${enc(id)}/test`, body),
  trustConnection: (id: string, fingerprint: string) =>
    rest.post<ConnRes>(`${API.c}/${enc(id)}/trust`, { fingerprint }),
  startConnectionOAuth: idOpt<{ clientId?: string; forceReauth?: boolean }, McpOAuth>(API.c, "/oauth/start"),
  getConnectionOAuth: (id: string, clientId?: string) =>
    rest.get<McpOAuth>(`${API.c}/oauth/${enc(id)}${qs({ clientId: clientId || undefined })}`),
  completeConnectionOAuth: idB<{ clientId?: string; redirectUrl: string }, McpOAuth>(`${API.c}/oauth`, "/complete"),
  cancelConnectionOAuth: (id: string, clientId?: string) =>
    rest.post<McpOAuth>(`${API.c}/oauth/${enc(id)}/cancel`, clientId ? { clientId } : {}),
  openConnectionPermissionSettings: (kind: P.NativeAppPermissionKind) =>
    rest.post<{ ok: true }>(`${API.c}/permission-settings`, { kind }),
  getAssistantWorkspace: g<Ast>(API.ast),
  configureAssistantNotifications: pB<{ enabled?: boolean; muteApp?: string; unmuteApp?: string }, Ast>(`${API.ast}/configure`),
  configureAssistantBackgroundModel: pB<{
    mode: P.AssistantBackgroundModelStatus["mode"]; engine?: P.AmbientLocalEngine;
    modelId?: string; providerId?: string; confirmed?: boolean;
  }, AstConf & { proposal?: Record<string, unknown> }>(`${API.ast}/background-model`),
  configureAssistantSpark: pB<{ enabled: boolean }, Ast>(`${API.ast}/spark`),
  configureAssistantHomeAssistant: pB<{ enabled?: boolean; baseUrl?: string; token?: string; clearToken?: boolean }, Ast>(`${API.ast}/home-assistant`),
  getHomeAssistantMigration: g<P.HomeAssistantMigrationAdvice>(`${API.ast}/home-assistant/migration`),
  deployLocalHomeAssistant: (body: { confirmed: boolean; installXiaomiHome?: boolean }) =>
    rest.post<AstConf & { advice: P.HomeAssistantMigrationAdvice; started?: boolean; xiaomiHomeInstalled?: boolean; url?: string }>(
      `${API.ast}/home-assistant`, { deployLocal: true, ...body },
    ),
  configureAssistantLark: pB<{ enabled?: boolean; selectedProfiles?: string[]; syncNow?: boolean }, Ast>(`${API.ast}/lark`),
  getCapabilitiesWorkspace: qCli<CapS>(API.cap),
  updateComputerUse: pB<P.ComputerUseConfigurationInput, { computerUse: P.ComputerUseSettings; revision: number }>(
    `${API.cap}/computer-use`, "put",
  ),
  updateImageDraft: pB<{ clientId: string; config: Omit<P.CapabilityConfigurationInput, "commandId">; expectedRevision?: number }, P.ImageCapabilityDraft>(`${API.img}/draft`),
  deleteImageDraft: (clientId: string, expectedRevision?: number) =>
    rest.del<void>(`${API.img}/draft`, { clientId, expectedRevision }),
  saveImageDraft: pB<{ clientId: string } & RevCmd, CapRes>(`${API.img}/draft/save`),
  discoverImageModels: (clientId: string, providerIds?: string[]) =>
    rest.post<P.ImageModelDiscovery>(`${API.img}/discover`, { clientId, providerIds }),
  importImageModels: pB<
    { clientId: string; discoveryId: string; candidateIds: string[]; commandId: string; allowTaskGeneration?: boolean },
    { added: P.CapabilityRecord[]; errors: Array<{ candidateId: string; error: string }> }
  >(`${API.img}/import`),
  saveImageRouting: (settings: P.ImageRoutingSettings, expectedRevision: number, commandId: string) =>
    rest.put<P.ImageRoutingSettings>(`${API.img}/routing`, { settings, expectedRevision, commandId }),
  checkImageCapability: idR<P.CapabilityRecord>(API.img, "/check"),
  testImageCapability: idB<{ clientId: string; commandId: string; prompt?: string }, P.MediaJob>(API.img, "/test"),
  patchImageCapability: idB<{ enabled?: boolean; isDefault?: boolean; allowTaskGeneration?: boolean } & RevCmd, P.CapabilityRecord>(API.img, "", "patch"),
  deleteImageCapability: (id: string, expectedRevision: number, commandId: string) =>
    rest.del<{ removed: true }>(`${API.img}/${enc(id)}`, { expectedRevision, commandId }),
  getSkills: g<SklS>(API.sk),
  importSkill: pB<{ source: string; audiences?: P.SkillAudience[] } & RevCmd, SklS>(`${API.sk}/import`),
  updateSkill: idB<{ enabled: boolean; audiences?: P.SkillAudience[] } & RevCmd, SklS>(API.sk, "", "patch"),
  deleteSkill: idB<RevCmd, SklS>(API.sk, "", "del"),
  getSearch: g<SrchS>(API.srch),
  saveSearchPlan: pB<P.SearchPlanInput, SrchS>(`${API.srch}/plans`),
  reorderSearchPlans: (ids: string[], expectedRevision: number) => rest.patch<SrchS>(`${API.srch}/order`, { ids, expectedRevision }),
  deleteSearchPlan: (id: string, expectedRevision: number) => rest.del<SrchS>(`${API.srch}/plans/${enc(id)}${qs({ expectedRevision })}`),
  testSearchPlan: (id: string, expectedRevision: number) => rest.post<{ snapshot: SrchS; result: P.WebSearchResult }>(`${API.srch}/plans/${enc(id)}/test`, { expectedRevision }),
  submitCapabilityInput: idB<SecretIn, void>(`${API.cap}/inputs`),
  getAsset: idR<{ attachment: P.ChatAttachment }>("/api/uploads", "/meta", "get"),
  getTicketDeliverables: (id: string, signal?: AbortSignal) =>
    rest.get<{ files: TicketDeliverable[]; missing?: string[] }>(`${API.tkt}/${enc(id)}/deliverables`, { signal }),
  getUiCard: idR<{ card: P.UiCardSnapshot }>("/api/ui/cards", "", "get"),
  submitUiAction: (input: P.UiActionInput) => rest.post<P.UiActionReceipt>(`/api/ui/cards/${enc(input.cardId)}/actions`, input),
  getTopicHistory: (id: string, before: number) => rest.get<ChatHistoryPage>(`${API.top}/${enc(id)}/messages?before=${before}`),
  searchConversations: (i: P.ConversationSearchInput, signal?: AbortSignal) =>
    rest.get<P.ConversationSearchPage>(`/api/conversations/search${qs({
      q: i.query, topicId: i.topicId || undefined, cursor: i.cursor || undefined, limit: i.limit,
      view: i.view, scope: i.scope, sender: i.sender, after: i.after, before: i.before,
    })}`, { signal }),
  getTopicMessageWindow: (id: string, messageId: number, signal?: AbortSignal) =>
    rest.get<P.ConversationMessageWindow>(`${API.top}/${enc(id)}/messages/${messageId}`, { signal }),
  listTopicFiles: (id: string, i: { cursor?: string; limit?: number } = {}, signal?: AbortSignal) =>
    rest.get<P.ConversationFilesPage>(`${API.top}/${enc(id)}/files${qs({ cursor: i.cursor || undefined, limit: i.limit })}`, { signal }),
  listTopics: async (signal?: AbortSignal) => {
    const result = await rest.get<{ items: TopS[] }>(API.top, signal ? { signal } : undefined);
    return { ...result, items: uniqueTopicSummaries(result.items) };
  },
  listProjects: g<{ projects: PrjV[] }>(API.prj),
  createProject: pB<P.CreateProjectInput, { project: PrjV }>(API.prj),
  reauthorizeProject: idB<Pick<PrjV, "revision" | "deviceId" | "workspaceDir">, { projects: PrjV[] }>(API.prj, "/reauthorize"),
  listProjectDirectories: (deviceId: string, path?: string, signal?: AbortSignal) =>
    rest.get<P.ProjectDirectoryListing>(`${API.prj}/directories${qs({ deviceId, path: path || undefined })}`, { signal }),
  createTopic: (title?: string, projectId?: string, opts?: { draft?: boolean }) =>
    rest.post<TopS>(API.top, { ...(title ? { title } : {}), ...(projectId ? { projectId } : {}), ...(opts?.draft !== undefined ? { draft: opts.draft } : {}) }),
  patchTopic: idB<{ title?: string; pinned?: boolean; archived?: boolean; targetDeviceId?: string | null } | P.TopicAssistantChange, TopS>(API.top, "", "patch"),
  deleteTopic: delStop<{ deleted: string; topics: TopS[] }>(API.top),
  retryTopic: idR<{ retried: boolean }>(API.top, "/retry"),
  compactTopic: idR<P.TopicCompactResult>(API.top, "/compact"),
  archiveMainConversation: (expectedConversationId: number) => rest.post<P.ArchiveMainConversationResult>(`${API.top}/root/archive`, { expectedConversationId }),
  createSideQuestion: (id: string, body: P.SideQuestionCreateRequest = {}) =>
    sideQ(rest.post<P.SideQuestionCreateResponse>(`${API.top}/${enc(id)}/side-questions`, body)),
  getActiveSideQuestion: (id: string, signal?: AbortSignal) =>
    sideQ(rest.get<P.SideQuestionActiveResponse>(`${API.top}/${enc(id)}/side-questions/active`, { signal })),
  sendSideQuestionMessage: (id: string, body: P.SideQuestionMessageRequest) =>
    sideQ(rest.post<P.SideQuestionMessageResponse>(`${API.sd}/${enc(id)}/messages`, body)),
  closeSideQuestion: idR<P.SideQuestionCloseResponse>(API.sd, "", "del"),
  getUsage: (range: "today" | "7" | "30") => rest.get<P.UsageStatsView>(`/api/usage?range=${range}`),
  getExternalClientQuotas: (opts?: SigOpt) => rest.get<P.ExternalClientQuotasView>(`${API.ec}/quotas`, opts),
  refreshExternalClientQuotas: (body: { clientId?: string; force?: boolean } = {}, opts?: SigOpt) =>
    rest.post<P.ExternalClientQuotasView>(`${API.ec}/quotas/refresh`, body, opts),
  retryTicket: idR<{ ticket: P.TicketCardView }>(API.tkt, "/retry"),
  resumeTicketOverride: idOpt<P.TicketResumeOverrideRequest, P.TicketResumeOverrideResponse>(API.tkt, "/resume-override"),
  stopScheduledTask: idR<{ task: P.TicketCardView }>(API.sh, "/stop"),
  deleteScheduledTask: idR<{ ok: true }>(API.sh, "", "del"),
  getSettings: g<SetV>(API.set),
  scanExternalAgents: (body: { envId?: string; kinds?: P.ExternalAgentKind[] } = {}, opts?: SigOpt) =>
    rest.post<P.ExternalAgentScanResult>(`${API.ec}/scan`, body, opts),
  getAcpRegistryTemplates: (opts?: { refresh?: boolean; signal?: AbortSignal }) =>
    rest.get<{ templates: P.AcpRegistryTemplate[]; fetchedAt: number }>(`${API.ec}/acp-registry${opts?.refresh ? "?refresh=1" : ""}`, opts),
  connectExternalAgent: (body: P.ExternalAgentQuickConnectRequest & { clientId: string }, opts?: SigOpt) =>
    rest.post<P.ExternalAgentQuickConnectResult>(`${API.ec}/connect`, body, opts),
  refreshExternalClient: idR<{ settings: SetV; client: P.ExternalClientConnection }>(API.ec, "/refresh"),
  verifyExternalClient: idOpt<{ commandId?: string; expectedRevision?: number }, P.ExternalAgentVerifyClientResult>(API.ec, "/verify"),
  renameExternalClient: (id: string, body: { label: string; expectedRevision?: number }) =>
    rest.patch<{ settings: SetV; client: P.ExternalClientConnection }>(`${API.ec}/${enc(id)}`, body),
  removeExternalClient: (id: string, expectedRevision?: number) => rest.del<{ settings: SetV }>(`${API.ec}/${enc(id)}${qs({ expectedRevision })}`),
  saveSettingsBlock: (block: P.SettingsBlockName, expectedRevision: number, value: unknown, opts?: SigOpt) =>
    syncSet(rest.post<SetRes>(`${API.set}/${block}`, { expectedRevision, value }, opts).then((r) => {
      if (block === "model" && value !== null && typeof value === "object" && ("apiKey" in value || "clearApiKey" in value)) providerCatalog.invalidate();
      return r;
    })),
  rollbackSettings: (toRevision: number, expectedGlobalRevision: number) =>
    syncSet(rest.post<SetRes>(`${API.set}/rollback`, { toRevision, expectedGlobalRevision })),
  listIdentityFiles: g<P.IdentityList>(`${API.id}/files`),
  getPersonality: g<P.PersonalitySnapshot>(API.per),
  completeComputerUserRequest: (surfaceId: string, topicId: string) =>
    rest.post<{ ok: boolean }>(`/api/computer-surfaces/${enc(surfaceId)}/complete-user-request`, { topicId }),
  closeComputerSurface: (surfaceId: string, topicId: string) =>
    rest.post<{ ok: boolean }>(`/api/computer-surfaces/${enc(surfaceId)}/close`, { topicId }),
  savePersonalitySettings: pB<P.PersonalitySettingsRequest, P.PersonalitySnapshot>(`${API.per}/settings`),
  readSoul: () => rest.get<P.IdentityRead>(`${API.soul}?lang=${lang()}`),
  readSoulPreset: (l?: KuloLanguage) => rest.get<{ content: string }>(`${API.soul}/preset?lang=${lang(l)}`),
  dismissSoulProposal: (id: string) => rest.post<P.PersonalitySnapshot>(`${API.soul}/dismiss`, { id }),
  readSoulBackup: (backupId: string) =>
    rest.get<P.IdentityBackup & { content: string }>(`${API.soul}/backup?file=SOUL.md&backupId=${enc(backupId)}`),
  saveSoul: pB<SoulChange<P.IdentityWriteRequest>, IdS>(`${API.soul}/save`),
  rollbackSoul: pB<SoulChange<P.IdentityRollbackRequest>, IdS>(`${API.soul}/rollback`),
  getRecentWork: (topicId?: string, signal?: AbortSignal) =>
    rest.get<P.RecentWorkSnapshot>(`${API.per}/recent-work${qs({ topicId: topicId || undefined })}`, { signal }),
  refreshRecentWork: (topicId?: string, signal?: AbortSignal) =>
    rest.post<P.RecentWorkSnapshot>(`${API.per}/recent-work/refresh`, { topicId }, { signal }),
  readIdentityFile: (file: "proactive-preferences.md", l?: KuloLanguage) => rest.get<P.IdentityRead>(`${API.id}/file?file=${enc(file)}&lang=${lang(l)}`),
  readIdentityBackup: (file: "proactive-preferences.md", backupId: string) =>
    rest.get<P.IdentityBackup & { content: string }>(`${API.id}/backup?file=${enc(file)}&backupId=${enc(backupId)}`),
  saveIdentityFile: pB<P.IdentityWriteRequest & { file: "proactive-preferences.md" }, IdS>(`${API.id}/save`),
  rollbackIdentityFile: pB<P.IdentityRollbackRequest & { file: "proactive-preferences.md" }, IdS>(`${API.id}/rollback`),
  probeModel: (body?: P.ModelProbeRequest) => rest.post<P.ModelProbeResult>("/api/model/probe", body ?? {}),
  listProviders: g<{ providers: P.ProviderCatalogItem[]; presets?: Array<{ id: string; name: string; api: P.CustomProviderApi; baseUrl: string }> }>(API.prov),
  setProviderApiKey: (id: string, apiKey: string) =>
    syncProv(rest.post<{ provider: P.ProviderCatalogItem }>(`${API.prov}/${enc(id)}/api-key`, { apiKey })),
  logoutProvider: (id: string) =>
    syncProv(rest.del<{ ok: boolean; provider: P.ProviderCatalogItem | null }>(`${API.prov}/${enc(id)}/auth`), id),
  renameProvider: (id: string, name: string) =>
    syncProv(rest.post<{ ok: true; provider: P.ProviderCatalogItem }>(`${API.prov}/${enc(id)}/rename`, { name })),
  refreshProviderModels: (id: string, opts?: SigOpt) =>
    syncProv(rest.post<{ provider: P.ProviderCatalogItem }>(`${API.prov}/${enc(id)}/refresh`, undefined, opts)),
  discoverProviderModels: (body: P.DiscoverModelsRequest, opts?: SigOpt) =>
    rest.post<P.DiscoverModelsResponse>(`${API.prov}/discover-models`, body, opts),
  resolveModelMetadata: (body: P.ResolveModelMetadataRequest, opts?: SigOpt) =>
    rest.post<P.ResolveModelMetadataResponse>(`${API.prov}/resolve-model`, body, opts),
  startProviderOAuth: idOpt<P.ProviderOAuthOptions, ProvOAuth>(API.prov, "/oauth/start"),
  getProviderOAuth: idR<ProvOAuth>(`${API.prov}/oauth`, "", "get"),
  respondProviderOAuth: (id: string, promptId: string | undefined, value: string) =>
    rest.post<ProvOAuth>(`${API.prov}/oauth/${enc(id)}/respond`, { promptId, value }),
  cancelProviderOAuth: idR<ProvOAuth>(`${API.prov}/oauth`, "/cancel"),
  getPersonalBots: g<P.PersonalBotsWorkspaceSnapshot>("/api/remote-agents/bots"),
  configurePersonalBridgeIngress: pB<P.RemoteBridgeIngressConfig, P.RemoteBridgeIngressStatus>("/api/remote-agents/bridge/ingress", "put"),
  connectPersonalBot: pB<{
    agentKind: P.PersonalExternalAgentKind; accountId?: string; displayName?: string; bio?: string; avatarUrl?: string;
    enableOfficialRelay?: boolean; transport?: P.PersonalBridgeTransport; localCdpUrl?: string; localBotId?: string;
  }, { bot: P.PersonalBridgeAccountView; guide: P.PersonalBotConnectGuide; ingress: P.RemoteBridgeIngressStatus }>("/api/remote-agents/bots/connect"),
  updatePersonalBot: (accountId: string, patch: {
    displayName?: string; bio?: string; avatarUrl?: string; enabled?: boolean; transport?: P.PersonalBridgeTransport;
    localCdpUrl?: string; localBotId?: string; webhookUrl?: string; webhookSecret?: string; clearWebhook?: boolean;
    musePairingJson?: string; museSdkToken?: string; museSessionId?: string; clearMuseSdk?: boolean;
  }) => rest.patch<P.PersonalBridgeAccountView>(`/api/remote-agents/bots/${enc(accountId)}`, patch),
  deletePersonalBot: (accountId: string) => rest.del<{ ok: boolean; accountId: string }>(`/api/remote-agents/bots/${enc(accountId)}`),
  listPersonalBotMessages: (accountId: string) =>
    rest.get<{ bot: P.PersonalBridgeAccountView; messages: P.PersonalBotMessageRecord[] }>(`/api/remote-agents/bots/${enc(accountId)}/messages`),
  sendPersonalBotMessage: (accountId: string, text: string, attachmentIds?: readonly string[]) =>
    rest.post<{ message: P.PersonalBotMessageRecord }>(
      `/api/remote-agents/bots/${enc(accountId)}/messages?markRead=false`,
      attachmentIds?.length ? { text, attachmentIds } : { text },
    ),
  retryPersonalBotMessage: (accountId: string, messageId: string) =>
    rest.post<{ message: P.PersonalBotMessageRecord }>(
      `/api/remote-agents/bots/${enc(accountId)}/messages/${enc(messageId)}/retry`,
    ),
  markPersonalBotRead: (accountId: string, throughMessageId: string) =>
    rest.post<{ ok: boolean; accountId: string; unreadCount?: number; lastMessageAt?: number }>(
      `/api/remote-agents/bots/${enc(accountId)}/read`, { throughMessageId }),
  getMuseBlePairing: (accountId: string) =>
    rest.get<P.MuseBlePairingStatus>(`/api/remote-agents/bots/${enc(accountId)}/muse-ble-pair`),
  startMuseBlePairing: (accountId: string, body: { sdkToken?: string; advertisementMode?: P.MuseBleAdvertisementMode }) =>
    rest.post<P.MuseBlePairingStatus>(`/api/remote-agents/bots/${enc(accountId)}/muse-ble-pair`, body),
  stopMuseBlePairing: (accountId: string) =>
    rest.del<P.MuseBlePairingStatus>(`/api/remote-agents/bots/${enc(accountId)}/muse-ble-pair`),
};

export const providerCatalog = new ProviderCatalogCache(() => kuloRest.listProviders());
