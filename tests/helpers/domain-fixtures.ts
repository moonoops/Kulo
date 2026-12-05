import { randomUUID } from "node:crypto";
import type { StoredAssistantEvent } from "@kulo/hub";
import type {
  AppleHealthSyncBatch, AppleHealthSyncBatchV2, ConnectionSaveRequest,
  ConnectorEventBatch, DevicePeerConfig, EnvNodeDescriptor, RawConnectorEvent, RolePreset,
} from "@kulo/protocol";

let seq = 0;
const nextSeq = () => ++seq;

export function makeEnvDescriptor(overrides: Partial<EnvNodeDescriptor> = {}): EnvNodeDescriptor {
  return {
    id: "local", name: "Local Device", kind: "local", executionKind: "pi-env", online: true,
    platform: process.platform, arch: process.arch, rootDir: "/tmp/kulo-env",
    capabilities: ["worker-isolation", "external-agents"], connectedAt: 1, lastSeenAt: 1,
    ...overrides,
  };
}

export function makeRolePreset(overrides: Partial<RolePreset> = {}): RolePreset {
  return {
    id: "coder", label: "Coder", whenToUse: "Implement and verify changes",
    prompt: "Complete the assigned task accurately.",
    enabled: true, readOnly: false, allowSubagents: false,
    ...overrides,
  };
}

export function makeConnection(overrides: Partial<ConnectionSaveRequest> = {}): ConnectionSaveRequest {
  return {
    name: "Test API", kind: "api-key", url: "https://api.example.test/v1",
    secrets: { apiKey: "synthetic-test-api-secret" },
    ...overrides,
  };
}

export function makeHealthBatch(overrides: Partial<AppleHealthSyncBatch> = {}): AppleHealthSyncBatch {
  return {
    batchId: randomUUID(), contentHash: randomUUID(), clearEpoch: 0,
    sourceKind: "ios", deviceName: "Test iPhone", timezone: "UTC", syncedAt: Date.now(),
    ...overrides,
  };
}

export function makeHealthBatchV2(overrides: Partial<AppleHealthSyncBatchV2> = {}): AppleHealthSyncBatchV2 {
  return { ...makeHealthBatch(), protocolVersion: 2, ...overrides };
}

export function makeConnectorEvent(overrides: Partial<RawConnectorEvent> = {}): RawConnectorEvent {
  return {
    nativeEventId: `evt-${nextSeq()}`, eventVersion: "v1",
    appId: "com.electron.lark", appLabel: "飞书",
    sender: "Alice", title: "Alice", body: "Please check the update",
    occurredAt: Date.now(), fidelity: "notification",
    ...overrides,
  };
}

export function makeConnectorBatch(overrides: Partial<ConnectorEventBatch> = {}): ConnectorEventBatch {
  const n = nextSeq();
  return {
    batchId: `batch-${n}`, driverId: "macos-notifications",
    streamId: "hub-1:local:macos-notifications", sourceEpoch: "epoch-1",
    cursorAfter: String(n), events: overrides.events ?? [makeConnectorEvent()],
    ...overrides,
  };
}

export function makeAssistantEvent(overrides: Partial<StoredAssistantEvent> = {}): StoredAssistantEvent {
  const n = nextSeq();
  const now = Date.now();
  return {
    id: `ast-${n}`, envId: "local", driverId: "macos-notifications",
    streamId: "hub-1:local:macos-notifications", sourceEpoch: "epoch-1",
    nativeEventId: `evt-${n}`, eventVersion: "v1",
    appId: "com.electron.lark", appLabel: "飞书",
    sender: "Alice", title: "Alice", body: "Please check the update",
    occurredAt: now, receivedAt: now,
    ...overrides,
  };
}

export function makePeerConfig(overrides: Partial<DevicePeerConfig> = {}): DevicePeerConfig {
  const deviceId = overrides.deviceId ?? `peer-${nextSeq()}`;
  return {
    version: 1, deviceId, name: `Peer ${deviceId}`, hubUrl: "http://127.0.0.1:8787",
    envToken: `env-token-${deviceId}`, clientToken: `client-token-${deviceId}`,
    rootDir: `/tmp/kulo-${deviceId}`, localPort: 0,
    ...overrides,
  };
}
