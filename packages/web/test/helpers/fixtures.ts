import { expect, vi } from "vitest";
import type {
  CapabilityRecord, ConnectionRecordView, ConnectionWorkspaceSnapshot,
  DeviceInterconnectionView, EnvNodeDescriptor, InterconnectedDevice,
  KuloSettingsView, LiveStreamState, ProviderCatalogItem, ProviderModelItem,
  RolePreset, SkillRecord, TicketCardView, TopicSummary,
} from "@kulo/protocol";
import type { SettingsAssistantControls } from "../../src/features/settings/use-settings-assistant";
import type { PersonalityControls } from "../../src/features/settings/personality-controls";

type B = KuloSettingsView["blocks"];
export interface MakeSettingsOverrides {
  globalRevision?: number;
  externalClients?: KuloSettingsView["externalClients"];
  history?: KuloSettingsView["history"];
  blocks?: { [K in keyof B]?: Partial<B[K]> };
}

export function makeSettings(o: MakeSettingsOverrides = {}): KuloSettingsView {
  const rev = o.globalRevision ?? 1;
  const b = o.blocks ?? {};
  return {
    globalRevision: rev,
    ...(o.externalClients ? { externalClients: o.externalClients } : {}),
    blocks: {
      presentation: {
        revision: b.presentation?.revision ?? rev,
        value: { agentName: "Kulo", workbenchName: "Kulo", language: "zh-CN", ...b.presentation?.value },
      },
      executor: {
        revision: b.executor?.revision ?? rev,
        value: {
          maxConcurrentWorkers: 3, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 5,
          completedTaskDisplayHours: 3, autoArchiveEnabled: true, autoArchiveDays: 7, ...b.executor?.value,
        },
      },
      roles: { revision: b.roles?.revision ?? rev, value: b.roles?.value ?? {} },
      model: {
        revision: b.model?.revision ?? rev, hasApiKey: b.model?.hasApiKey ?? false,
        value: {
          baseUrl: "https://api.openai.com/v1", apiMode: "openai-responses",
          defaultProvider: "kulo-gateway", defaultModel: "gpt-4.1", thinkingLevel: "medium",
          gatewayDisabled: false, gatewayModels: [], customProviders: [], ...b.model?.value,
        },
      },
      identity: {
        revision: b.identity?.revision ?? rev, value: b.identity?.value ?? { directory: "" },
        effectiveDirectory: b.identity?.effectiveDirectory ?? "/tmp/kulo-identity",
        directoryRevision: b.identity?.directoryRevision ?? rev,
      },
      memory: {
        revision: b.memory?.revision ?? rev, hasRouterApiKey: b.memory?.hasRouterApiKey ?? false,
        hasWorkerApiKey: b.memory?.hasWorkerApiKey ?? false,
        ...(b.memory?.hasSharedReadApiKey !== undefined ? { hasSharedReadApiKey: b.memory.hasSharedReadApiKey } : {}),
        value: {
          enabled: false, endpoint: "http://127.0.0.1:8888", endpoints: ["http://127.0.0.1:8888"],
          caCertPem: "", routerApiKeyEnv: "", workerApiKeyEnv: "", authFile: "",
          autoAttachTopLevelRouters: true, banks: { private: "kulo-private", shared: "kulo-shared" },
          ...b.memory?.value,
        },
      },
    },
    history: o.history ?? [],
  };
}

export const makeTicket = (o: Partial<TicketCardView> = {}): TicketCardView => ({
  id: "ticket-1", title: "Test task", role: "coder", roleLabel: "Coder", status: "running",
  envId: "local", workspaceDir: "/workspace", createdAt: 1_700_000_000_000, updatedAt: 1_700_000_001_000, ...o,
});
export const makeTopic = (o: Partial<TopicSummary> = {}): TopicSummary => ({
  id: "topic-1", conversationId: 1, title: "Test topic",
  createdAt: 1_700_000_000_000, updatedAt: 1_700_000_001_000, ...o,
});
export const makeConnection = (o: Partial<ConnectionRecordView> = {}): ConnectionRecordView => ({
  id: "connection-0123456789abcdef", name: "Test Connection", kind: "api-key", revision: 1, status: "saved",
  hasCredential: true, secretFields: ["apiKey"], createdAt: 1_700_000_000_000, updatedAt: 1_700_000_001_000, ...o,
});
export const makeConnectionWorkspace = (o: Partial<ConnectionWorkspaceSnapshot> = {}): ConnectionWorkspaceSnapshot => ({
  connections: [], inputs: [], requests: [], vault: { available: true },
  localHost: true, canManageHub: true, sshSupported: true, ...o,
});
export const makeDevice = (o: Partial<InterconnectedDevice> = {}): InterconnectedDevice => ({
  id: "device-local", name: "Local Host", kind: "local", deviceKind: "computer",
  status: "online", rootDir: "/workspace", ...o,
});
export const makeEnvNode = (o: Partial<EnvNodeDescriptor> = {}): EnvNodeDescriptor => ({
  id: "local", name: "Local Mac", kind: "reverse-ws", online: true, platform: "darwin",
  arch: "arm64", rootDir: "/workspace", capabilities: ["fs", "bash"], connectedAt: 1, lastSeenAt: 1, ...o,
});
export function makeDeviceView(
  devices: InterconnectedDevice[] = [makeDevice()],
  o: Partial<DeviceInterconnectionView> = {},
): DeviceInterconnectionView {
  const first = devices[0] ?? makeDevice();
  return {
    enabled: true, role: "hub", hubId: "hub-1", hubName: first.name, currentDeviceId: first.id,
    canManageHub: true, canManageStandby: true, canManagePublicAccess: true,
    hubUrls: ["http://127.0.0.1:7788"], devices, ...o,
  };
}
export const makeProviderModel = (o: Partial<ProviderModelItem> = {}): ProviderModelItem => ({
  id: "gpt-4.1", name: "GPT-4.1", reasoning: true, vision: true, modalities: ["text", "image"],
  contextWindow: 128_000, maxTokens: 16_384, supportedThinkingLevels: ["off", "low", "medium", "high"], ...o,
});
export const makeProvider = (o: Partial<ProviderCatalogItem> = {}): ProviderCatalogItem => ({
  id: "openai", name: "OpenAI", builtin: true, supportsApiKey: true, supportsOAuth: true,
  authenticated: true, authType: "api_key", models: [makeProviderModel()], ...o,
});
export const makeRole = (id: string, label = id, o: Partial<RolePreset> = {}): RolePreset =>
  ({ id, label, whenToUse: "负责任务", prompt: "执行任务。", enabled: true, ...o });
export const makeSkill = (o: Partial<SkillRecord> = {}): SkillRecord => ({
  id: "skill-1", name: "skill-1", description: "Skill", source: "builtin", version: "v1",
  enabled: true, audiences: ["chat", "worker"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1, ...o,
});
export const makeCapability = (o: Partial<CapabilityRecord> = {}): CapabilityRecord => ({
  id: "image-a", name: "产品图片", connectionId: "connection-a", kind: "image",
  modelId: "gpt-image-2.6-flare", formats: ["png", "gif"], supportsEdit: true, enabled: true,
  isDefault: true, allowTaskGeneration: true, maxOutputs: 2, revision: 1, status: "unverified",
  createdAt: 1, updatedAt: 1, ...o,
});
export const makeLiveState = (o: Partial<LiveStreamState> = {}): LiveStreamState =>
  ({ busy: false, activeTools: [], queuedCount: 0, ...o });

export const makeAssistantControls = (o: Partial<SettingsAssistantControls> = {}): SettingsAssistantControls => ({
  draft: "保留对话草稿", setDraft: vi.fn(), clientId: "tab-a", appearance: "dark", attachments: [],
  enqueueFiles: vi.fn(), removeAttachment: vi.fn(), retryAttachment: vi.fn(), cancelAttachment: vi.fn(),
  restoreInput: vi.fn(), sending: false, switchingConversation: false, pendingActionId: null,
  unconfirmedSend: false, localAppearance: null, send: vi.fn(asyncNoop), retrySend: vi.fn(asyncNoop),
  subscribe: asyncNoop, abort: asyncNoop, createConversation: vi.fn(async () => true),
  selectConversation: vi.fn(async () => true), deleteConversation: vi.fn(async () => true),
  decide: vi.fn(async () => true), navigate: asyncNoop,
  changeAppearance: vi.fn(), undoLocalAppearance: vi.fn(), ...o,
});

export function stubStorage(kind: "localStorage" | "sessionStorage" = "localStorage", init?: Iterable<[string, string]>) {
  const data = new Map<string, string>(init);
  const getItem = vi.fn((k: string) => data.get(k) ?? null);
  const setItem = vi.fn((k: string, v: string) => { data.set(k, v); });
  const removeItem = vi.fn((k: string) => { data.delete(k); });
  vi.stubGlobal(kind, { getItem, setItem, removeItem });
  return { data, getItem, setItem, removeItem };
}

export function mockFetchRoutes(
  routes: Record<string, unknown | ((body?: unknown, init?: RequestInit) => unknown | Promise<unknown>)>,
) {
  const calls: Array<{ key: string; method: string; path: string; body?: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method ?? "GET").toUpperCase();
    const key = `${method} ${path}`;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    calls.push({ key, method, path, body });
    const h = Object.hasOwn(routes, key) ? routes[key] : Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (h === undefined) throw new Error(`Unexpected fetch: ${key}`);
    const reply = typeof h === "function" ? await (h as (b?: unknown, i?: RequestInit) => unknown)(body, init) : h;
    return reply instanceof Response ? reply : Response.json(reply ?? {});
  }));
  return calls;
}

export const makePersonalityControls = (o: Partial<PersonalityControls> = {}): PersonalityControls => {
  const ok = async () => true;
  return {
    snapshot: {
      revision: 2, settings: { relationshipUpdate: { enabled: true, intervalDays: 1 }, recentWorkEnabled: true },
      relationshipStatus: { lastCheckedAt: 1, lastUpdatedAt: 1, nextRunAt: 2, lastResult: "unchanged" },
      identityProposal: null,
    },
    schedule: { enabled: true, intervalDays: 1 }, setSchedule: noop, loading: false, error: undefined,
    conflict: false, saving: false, savingField: null, dirty: false, recent: null, recentLoading: false,
    recentError: undefined, refresh: asyncNoop, loadRecent: asyncNoop, saveSchedule: ok,
    setRelationshipEnabled: ok, setRecentEnabled: ok, retryRelationship: ok, retryRecent: ok,
    dismissProposal: asyncNoop, discard: noop, reload: asyncNoop, ...o,
  };
};

export const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
export const is = (a: unknown, b: unknown) => expect(a).toBe(b);
export const len = (a: { length: number } | string, n: number) => expect(a).toHaveLength(n);
export const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
export const thr = (fn: () => unknown, m?: string | RegExp) => expect(fn).toThrow(m);
export const rej = (p: Promise<unknown>, m?: string | RegExp) => expect(p).rejects.toThrow(m);
export const noop = () => {};
export const asyncNoop = async () => {};

export function mockI18nModule<T extends Record<string, unknown>>(actual: T, lang: "zh" | "en" = "zh"): T {
  const t = lang === "en" ? (_zh: string, en: string) => en : (zh: string) => zh;
  return { ...actual, translate: t, useI18n: () => ({ t, language: lang, locale: lang }) };
}

export function fakeKeyEvent(overrides: Record<string, unknown> = {}) {
  const { isComposing = false, ...rest } = overrides;
  return {
    key: "Enter", keyCode: 13, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
    nativeEvent: { isComposing }, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...rest,
  };
}

export function fakeDocumentCapture() {
  const listeners = new Set<(e: KeyboardEvent) => void>();
  return {
    addEventListener: (t: string, f: (e: KeyboardEvent) => void, cap?: boolean) => { if (t === "keydown" && cap) listeners.add(f); },
    removeEventListener: (t: string, f: (e: KeyboardEvent) => void, cap?: boolean) => { if (t === "keydown" && cap) listeners.delete(f); },
    dispatch(key: string, overrides: Record<string, unknown> = {}) {
      const ev = fakeKeyEvent({ key, keyCode: key === "Escape" ? 27 : 13, ...overrides });
      for (const fn of [...listeners]) fn(ev as unknown as KeyboardEvent);
      return ev;
    },
  };
}
