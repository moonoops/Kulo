import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import type { StoredAssistantEvent } from "../../packages/hub/src/assistant-ledger.js";
import type {
  AppleHealthSyncBatch, AppleHealthSyncBatchV2, ConnectionSaveRequest,
  ConnectorEventBatch, DevicePeerConfig, EnvNodeDescriptor, HindsightMemoryConfig,
  RawConnectorEvent, RolePreset, TicketCardView, TopicSummary, UiCardInput,
} from "@kulo/protocol";
import {
  ConnectionVaultError, LocalConnectionVault, type ConnectionVaultKeyStore,
} from "../../packages/hub/src/connection-vault.js";
import { useTempDir, writeJson } from "./temp-env.js";

let seq = 0;
const nextSeq = () => ++seq;

export class MemoryKeyStore implements ConnectionVaultKeyStore {
  readonly keys = new Map<string, Buffer>();
  calls = 0;
  locked = false;
  errorCode: ConnectionVaultError["code"] | undefined;
  constructor(private readonly seed?: string) {}

  async checkAvailability(): Promise<void> {
    if (this.errorCode) throw new ConnectionVaultError(this.errorCode);
    if (this.locked) throw new ConnectionVaultError("connection_vault_locked");
  }

  async getOrCreateKey(namespace: string, create = true): Promise<Buffer> {
    this.calls += 1;
    await this.checkAvailability();
    if (this.seed) {
      return createHash("sha256").update(this.seed).update(namespace).digest();
    }
    if (create && !this.keys.has(namespace)) {
      this.keys.set(namespace, randomBytes(32));
    }
    const key = this.keys.get(namespace);
    if (!key) throw new ConnectionVaultError("connection_vault_key_missing");
    return Buffer.from(key);
  }
}

export function createTestVault(opts: {
  stateDir?: string;
  prefix?: string;
  seed?: string;
  locked?: boolean;
} = {}) {
  const stateDir = opts.stateDir ?? useTempDir(opts.prefix ?? "kulo-vault-");
  const keyStore = new MemoryKeyStore(opts.seed);
  keyStore.locked = opts.locked === true;
  const reopen = () => new LocalConnectionVault({ stateDir, keyStore });
  const vault = reopen();
  let current = vault;
  const liveVault = {
    ready: () => current.ready(),
    entries: () => current.entries(),
    storedRefs: () => current.storedRefs(),
    get: (ref: string) => current.get(ref),
    set: (ref: string, fields: Record<string, string>) => current.set(ref, fields),
    delete: (ref: string) => current.delete(ref),
  };
  const lock = () => {
    keyStore.locked = true;
    current = reopen();
  };
  const unlock = () => {
    keyStore.locked = false;
  };
  return { stateDir, keyStore, vault, liveVault, reopen, lock, unlock };
}

export function makePairedPeer(
  id: string,
  platform: "ios" | "watchos" | "android" | "desktop" | "ssh",
  overrides: Record<string, unknown> = {},
) {
  const isMobile = platform === "ios" || platform === "watchos" || platform === "android";
  return {
    id,
    name: id,
    kind: platform === "ssh" ? "ssh" : "reverse-ws",
    rootDir: "",
    pairedAt: Date.now(),
    clientToken: randomUUID(),
    envToken: randomUUID(),
    info: {
      platform,
      hostname: id,
      arch: "arm64",
      release: "26",
      cpu: "",
      memoryBytes: 0,
      ips: [],
    },
    ...(isMobile ? { mobile: { invitationId: randomUUID(), installationHash: "c".repeat(64) } } : {}),
    ...overrides,
  };
}

export function writeDevicesJson(
  stateDir: string,
  devices: readonly unknown[],
  revokedIds: readonly string[] = [],
  hubId = randomUUID(),
): string {
  const file = path.join(stateDir, "devices.json");
  writeJson(file, { version: 1, enabled: true, hubId, devices, revokedIds }, 0o600);
  return file;
}

export function makeApiKeyCred(key: string, env?: Record<string, string>) {
  return { type: "api_key" as const, key, ...(env ? { env } : {}) };
}

export function makeOAuthCred(
  access: string,
  refresh: string,
  expires = 0,
  extra: Record<string, unknown> = {},
) {
  return { type: "oauth" as const, access, refresh, expires, ...extra };
}

export function makeTicketCard(
  id: string,
  status: TicketCardView["status"],
  overrides: Partial<TicketCardView> = {},
): TicketCardView {
  const now = overrides.createdAt ?? 1_796_112_000_000;
  return {
    id,
    title: id,
    role: "worker",
    roleLabel: "Worker",
    status,
    envId: "local",
    workspaceDir: "/work",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makeTopicSummary(
  id: string,
  overrides: Partial<TopicSummary> = {},
): TopicSummary {
  const now = overrides.createdAt ?? 1_796_112_000_000;
  return {
    id,
    conversationId: 1,
    title: "Design review",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makeHindsightConfig(
  endpoint: string,
  overrides: Partial<HindsightMemoryConfig> = {},
): HindsightMemoryConfig {
  return {
    enabled: true,
    endpoint,
    endpoints: [],
    caCertPem: "",
    routerApiKey: "r".repeat(36),
    workerApiKey: "w".repeat(36),
    routerApiKeyEnv: "",
    workerApiKeyEnv: "",
    authFile: "",
    autoAttachTopLevelRouters: false,
    banks: { private: "private-bank", shared: "shared-bank" },
    ...overrides,
  };
}

export function makeUiFormCard(title = "Action"): UiCardInput {
  return {
    title,
    actions: [{ id: "submit", label: "Submit", kind: "submit" }],
    spec: {
      root: "card",
      elements: {
        card: { type: "Card", props: {}, children: ["name", "submit"] },
        name: { type: "TextField", props: { field: "name", label: "Name", required: true, maxLength: 30 } },
        submit: { type: "Button", props: { actionId: "submit", label: "Submit" } },
      },
    },
  };
}

export function makeEnvDescriptor(overrides: Partial<EnvNodeDescriptor> = {}): EnvNodeDescriptor {
  return {
    id: "local",
    name: "Local Device",
    kind: "local",
    executionKind: "pi-env",
    online: true,
    platform: process.platform,
    arch: process.arch,
    rootDir: "/tmp/kulo-env",
    capabilities: ["worker-isolation", "external-agents"],
    connectedAt: 1,
    lastSeenAt: 1,
    ...overrides,
  };
}

export function makeRolePreset(overrides: Partial<RolePreset> = {}): RolePreset {
  return {
    id: "coder",
    label: "Coder",
    whenToUse: "Implement and verify changes",
    prompt: "Complete the assigned task accurately.",
    enabled: true,
    readOnly: false,
    allowSubagents: false,
    ...overrides,
  };
}

export function makeConnection(overrides: Partial<ConnectionSaveRequest> = {}): ConnectionSaveRequest {
  return {
    name: "Test API",
    kind: "api-key",
    url: "https://api.example.test/v1",
    secrets: { apiKey: "synthetic-test-api-secret" },
    ...overrides,
  };
}

export function makeHealthBatch(overrides: Partial<AppleHealthSyncBatch> = {}): AppleHealthSyncBatch {
  return {
    batchId: randomUUID(),
    contentHash: randomUUID(),
    clearEpoch: 0,
    sourceKind: "ios",
    deviceName: "Test iPhone",
    timezone: "UTC",
    syncedAt: Date.now(),
    ...overrides,
  };
}

export function makeHealthBatchV2(overrides: Partial<AppleHealthSyncBatchV2> = {}): AppleHealthSyncBatchV2 {
  return { ...makeHealthBatch(), protocolVersion: 2, ...overrides };
}

export function makeConnectorEvent(overrides: Partial<RawConnectorEvent> = {}): RawConnectorEvent {
  return {
    nativeEventId: `evt-${nextSeq()}`,
    eventVersion: "v1",
    appId: "com.electron.lark",
    appLabel: "飞书",
    sender: "Alice",
    title: "Alice",
    body: "Please check the update",
    occurredAt: Date.now(),
    fidelity: "notification",
    ...overrides,
  };
}

export function makeConnectorBatch(overrides: Partial<ConnectorEventBatch> = {}): ConnectorEventBatch {
  const n = nextSeq();
  return {
    batchId: `batch-${n}`,
    driverId: "macos-notifications",
    streamId: "hub-1:local:macos-notifications",
    sourceEpoch: "epoch-1",
    cursorAfter: String(n),
    events: overrides.events ?? [makeConnectorEvent()],
    ...overrides,
  };
}

export function makeAssistantEvent(overrides: Partial<StoredAssistantEvent> = {}): StoredAssistantEvent {
  const n = nextSeq();
  const now = Date.now();
  return {
    id: `ast-${n}`,
    envId: "local",
    driverId: "macos-notifications",
    streamId: "hub-1:local:macos-notifications",
    sourceEpoch: "epoch-1",
    nativeEventId: `evt-${n}`,
    eventVersion: "v1",
    appId: "com.electron.lark",
    appLabel: "飞书",
    sender: "Alice",
    title: "Alice",
    body: "Please check the update",
    occurredAt: now,
    receivedAt: now,
    ...overrides,
  };
}

export function makePeerConfig(overrides: Partial<DevicePeerConfig> = {}): DevicePeerConfig {
  const deviceId = overrides.deviceId ?? `peer-${nextSeq()}`;
  return {
    version: 1,
    deviceId,
    name: `Peer ${deviceId}`,
    hubUrl: "http://127.0.0.1:8787",
    envToken: `env-token-${deviceId}`,
    clientToken: `client-token-${deviceId}`,
    rootDir: `/tmp/kulo-${deviceId}`,
    localPort: 0,
    ...overrides,
  };
}
