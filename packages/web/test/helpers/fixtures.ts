import { vi } from "vitest";
import type {
  ConnectionRecordView,
  ConnectionWorkspaceSnapshot,
  DeviceInterconnectionView,
  InterconnectedDevice,
  KuloSettingsView,
  ProviderCatalogItem,
  ProviderModelItem,
  TicketCardView,
  TopicSummary,
} from "@kulo/protocol";

export interface MakeSettingsOverrides {
  globalRevision?: number;
  externalClients?: KuloSettingsView["externalClients"];
  history?: KuloSettingsView["history"];
  blocks?: {
    presentation?: Partial<KuloSettingsView["blocks"]["presentation"]>;
    executor?: Partial<KuloSettingsView["blocks"]["executor"]>;
    roles?: Partial<KuloSettingsView["blocks"]["roles"]>;
    model?: Partial<KuloSettingsView["blocks"]["model"]>;
    identity?: Partial<KuloSettingsView["blocks"]["identity"]>;
    memory?: Partial<KuloSettingsView["blocks"]["memory"]>;
  };
}

export function makeSettings(overrides: MakeSettingsOverrides = {}): KuloSettingsView {
  const rev = overrides.globalRevision ?? 1;
  const b = overrides.blocks ?? {};
  return {
    globalRevision: rev,
    ...(overrides.externalClients ? { externalClients: overrides.externalClients } : {}),
    blocks: {
      presentation: {
        revision: b.presentation?.revision ?? rev,
        value: { agentName: "Kulo", workbenchName: "Kulo", language: "zh-CN", ...b.presentation?.value },
      },
      executor: {
        revision: b.executor?.revision ?? rev,
        value: {
          maxConcurrentWorkers: 3, maxSubagentsPerTicket: 4, paused: false, watchdogMinutes: 5,
          completedTaskDisplayHours: 3, autoArchiveEnabled: true, autoArchiveDays: 7,
          ...b.executor?.value,
        },
      },
      roles: {
        revision: b.roles?.revision ?? rev,
        value: b.roles?.value ?? {},
      },
      model: {
        revision: b.model?.revision ?? rev,
        hasApiKey: b.model?.hasApiKey ?? false,
        value: {
          baseUrl: "https://api.openai.com/v1", apiMode: "openai-responses",
          defaultProvider: "kulo-gateway", defaultModel: "gpt-4.1", thinkingLevel: "medium",
          gatewayDisabled: false, gatewayModels: [], customProviders: [],
          ...b.model?.value,
        },
      },
      identity: {
        revision: b.identity?.revision ?? rev,
        value: b.identity?.value ?? { directory: "" },
        effectiveDirectory: b.identity?.effectiveDirectory ?? "/tmp/kulo-identity",
        directoryRevision: b.identity?.directoryRevision ?? rev,
      },
      memory: {
        revision: b.memory?.revision ?? rev,
        hasRouterApiKey: b.memory?.hasRouterApiKey ?? false,
        hasWorkerApiKey: b.memory?.hasWorkerApiKey ?? false,
        ...(b.memory?.hasSharedReadApiKey !== undefined ? { hasSharedReadApiKey: b.memory.hasSharedReadApiKey } : {}),
        value: {
          enabled: false,
          endpoint: "http://127.0.0.1:8888",
          endpoints: ["http://127.0.0.1:8888"],
          caCertPem: "",
          routerApiKeyEnv: "",
          workerApiKeyEnv: "",
          authFile: "",
          autoAttachTopLevelRouters: true,
          banks: { private: "kulo-private", shared: "kulo-shared" },
          ...b.memory?.value,
        },
      },
    },
    history: overrides.history ?? [],
  };
}

export function makeTicket(overrides: Partial<TicketCardView> = {}): TicketCardView {
  return {
    id: "ticket-1",
    title: "Test task",
    role: "coder",
    roleLabel: "Coder",
    status: "running",
    envId: "local",
    workspaceDir: "/workspace",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

export function makeTopic(overrides: Partial<TopicSummary> = {}): TopicSummary {
  return {
    id: "topic-1",
    conversationId: 1,
    title: "Test topic",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

export function makeConnection(overrides: Partial<ConnectionRecordView> = {}): ConnectionRecordView {
  return {
    id: "connection-0123456789abcdef",
    name: "Test Connection",
    kind: "api-key",
    revision: 1,
    status: "saved",
    hasCredential: true,
    secretFields: ["apiKey"],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

export function makeConnectionWorkspace(overrides: Partial<ConnectionWorkspaceSnapshot> = {}): ConnectionWorkspaceSnapshot {
  return {
    connections: [],
    inputs: [],
    requests: [],
    vault: { available: true },
    localHost: true,
    canManageHub: true,
    sshSupported: true,
    ...overrides,
  };
}

export function makeDevice(overrides: Partial<InterconnectedDevice> = {}): InterconnectedDevice {
  return {
    id: "device-local",
    name: "Local Host",
    kind: "local",
    deviceKind: "computer",
    status: "online",
    rootDir: "/workspace",
    ...overrides,
  };
}

export function makeDeviceView(
  devices: InterconnectedDevice[] = [makeDevice()],
  overrides: Partial<DeviceInterconnectionView> = {},
): DeviceInterconnectionView {
  const first = devices[0] ?? makeDevice();
  return {
    enabled: true,
    role: "hub",
    hubId: "hub-1",
    hubName: first.name,
    currentDeviceId: first.id,
    canManageHub: true,
    canManageStandby: true,
    canManagePublicAccess: true,
    hubUrls: ["http://127.0.0.1:7788"],
    devices,
    ...overrides,
  };
}

export function makeProviderModel(overrides: Partial<ProviderModelItem> = {}): ProviderModelItem {
  return {
    id: "gpt-4.1",
    name: "GPT-4.1",
    reasoning: true,
    vision: true,
    modalities: ["text", "image"],
    contextWindow: 128_000,
    maxTokens: 16_384,
    supportedThinkingLevels: ["off", "low", "medium", "high"],
    ...overrides,
  };
}

export function makeProvider(overrides: Partial<ProviderCatalogItem> = {}): ProviderCatalogItem {
  return {
    id: "openai",
    name: "OpenAI",
    builtin: true,
    supportsApiKey: true,
    supportsOAuth: true,
    authenticated: true,
    authType: "api_key",
    models: [makeProviderModel()],
    ...overrides,
  };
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
    const handler = Object.hasOwn(routes, key) ? routes[key] : Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (handler === undefined) throw new Error(`Unexpected fetch: ${key}`);
    const reply = typeof handler === "function" ? await (handler as (b?: unknown, i?: RequestInit) => unknown)(body, init) : handler;
    return reply instanceof Response ? reply : Response.json(reply ?? {});
  }));
  return calls;
}
