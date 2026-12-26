import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { DeviceConnection } from "@kulo/protocol";
import {
  disconnectAssistantDeviceConnection, readAssistantDeviceConnection, syncAssistantDeviceConnections,
} from "../packages/hub/src/assistant-device-connections.js";
import { HomeAssistantService, type HomeAssistantPersistedConfig } from "../packages/hub/src/connectors/home-assistant.js";
import { buildBoundPendingAction } from "../packages/hub/src/tools-assistant.js";
import { executeAssistantPendingAction } from "../packages/hub/src/core/hub-confirmations.js";
import { createTestVault } from "./helpers/domain-fixtures.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { registerCleanup, writeJson } from "./helpers/temp-env.js";

const ownerPhone = "iphone-fixture-one", otherPhone = "iphone-fixture-two";
const haUrl = "http://127.0.0.1:8123", otherUrl = "http://127.0.0.1:8124";
const batch = () => ({ batchId: randomUUID(), contentHash: randomUUID(), clearEpoch: 0, sourceKind: "ios" as const,
  syncedAt: Date.now(), deviceName: "Do not copy a health source label" });

describe("dedicated assistant connections", () => {
  it("only projects configured sources, preserves independent sharing and never changes AI consent", async () => {
    const { hub } = await createHubFixture({ prefix: "assistant-device-source-" });
    const cm = hub.connectionManager, health = hub.appleHealth;
    const sources = () => cm.listDeviceConnections().filter(c => c.driverId === "apple-health");
    await syncAssistantDeviceConnections(hub);
    expect(cm.listDeviceConnections()).toEqual([]);
    await health.updateConfig({ enabled: true });
    const pending = sources()[0]!;
    expect(pending).toMatchObject({ profile: "pending", allAgentsAvailable: false });
    expect(cm.getConnectionRecord(pending.id)?.deviceStatus).toBe("needs_auth");
    await cm.updateAccess(pending.id, { expectedRevision: pending.revision, allAgentsAvailable: true });
    const state = health.getSyncStateV2(ownerPhone);
    await health.activateSource(ownerPhone, { protocolVersion: 2, deviceName: "Private device name", enableAiByDefault: false,
      idempotencyKey: randomUUID(), activationNonce: state.activationNonce!, consentRevision: state.consentRevision, clearEpoch: state.clearEpoch });
    expect(cm.getConnectionRecord(pending.id)).toBeUndefined();
    expect(sources()).toHaveLength(1);
    const one = sources()[0]!;
    expect(one).toMatchObject({ deviceId: ownerPhone, profile: "ios", allAgentsAvailable: false });
    await cm.updateAccess(one.id, { expectedRevision: one.revision, remark: "Work iPhone", allAgentsAvailable: true });
    expect(health.getConfig().aiAccessEnabled).toBe(false);
    await health.ingest(ownerPhone, batch());
    await health.ingest(otherPhone, batch());
    await Promise.all([syncAssistantDeviceConnections(hub), syncAssistantDeviceConnections(hub)]);
    expect(sources()).toHaveLength(2);
    expect(sources().find(c => c.deviceId === otherPhone)).toMatchObject({ allAgentsAvailable: false });
    const current = sources().find(c => c.deviceId === ownerPhone)!;
    expect(current).toMatchObject({ id: one.id, revision: one.revision + 1, remark: "Work iPhone", allAgentsAvailable: true });
    expect(JSON.stringify(sources())).not.toContain("Do not copy");
    await expect(readAssistantDeviceConnection(hub, one, "status")).rejects.toMatchObject({ code: "connection_changed" });
    await expect(readAssistantDeviceConnection(hub, current, "summary")).rejects.toMatchObject({ code: "connection_action_unsupported" });
    await expect(readAssistantDeviceConnection(hub, current, "status", { sourceDeviceId: otherPhone })).rejects.toMatchObject({ code: "connection_action_unsupported" });
    expect(JSON.parse((await readAssistantDeviceConnection(hub, current, "status")).output)).toEqual({ status: "connected" });
    await expect(disconnectAssistantDeviceConnection(hub, current)).rejects.toMatchObject({ code: "connection_dedicated_settings_required" });
    await health.updateConfig({ enabled: false });
    expect(health.getStatus().sources).toHaveLength(2);
    expect(cm.getConnectionRecord(current.id)).toMatchObject({ deviceStatus: "paused", remark: "Work iPhone" });
    await health.deleteSource(otherPhone);
    expect(sources().map(c => c.id)).toEqual([one.id]);
    await health.updateConfig({ enabled: true });
    expect(cm.getConnectionRecord(current.id)?.deviceStatus).toBeUndefined();
    expect(health.getConfig().aiAccessEnabled).toBe(false);
    await health.clearAll();
    expect(cm.getConnectionRecord(current.id)).toBeUndefined();
    expect(sources()).toMatchObject([{ profile: "pending", allAgentsAvailable: false }]);
  });

  it("scopes HA by Hub and credential generation, without sharing a replacement", async () => {
    const { hub } = await createHubFixture({ prefix: "assistant-device-ha-" });
    const cm = hub.connectionManager;
    const sources = () => cm.listDeviceConnections().filter(c => c.driverId === "home-assistant");
    await hub.configureAssistantHomeAssistant({ enabled: true });
    expect(sources()).toEqual([]);
    const token = randomUUID();
    await hub.configureAssistantHomeAssistant({ enabled: false, baseUrl: haUrl, token });
    const first = sources()[0]!;
    expect(first).toMatchObject({ deviceId: hub.envManager.localEnvId, allAgentsAvailable: false });
    expect(JSON.stringify(first).includes(token)).toBe(false);
    expect(cm.getConnectionRecord(first.id)?.deviceStatus).toBe("paused");
    const asStatus = async (row: DeviceConnection) => JSON.parse((await readAssistantDeviceConnection(hub, row, "status")).output);
    expect(await asStatus(first)).toEqual({ status: "paused" });
    await cm.updateAccess(first.id, { expectedRevision: first.revision, allAgentsAvailable: true });
    const shared = sources()[0]!;
    await hub.configureAssistantHomeAssistant({ token: randomUUID() });
    await expect(asStatus(shared)).rejects.toMatchObject({ code: "connection_changed" });
    expect(sources()).toHaveLength(1);
    expect(sources()[0]!.id).not.toBe(first.id);
    expect(sources()[0]!.allAgentsAvailable).toBe(false);
    await hub.configureAssistantHomeAssistant({ enabled: false, baseUrl: "", clearToken: true });
    expect(sources()).toEqual([]);
  });

  it("resolves a legacy loopback owner before any startup request and keeps health metadata through restart", async () => {
    const first = await createHubFixture({ prefix: "assistant-device-legacy-" });
    const { hub, stateDir, identityDir, localEnvRoot } = first;
    await hub.appleHealth.updateConfig({ enabled: true });
    await hub.appleHealth.ingest(ownerPhone, batch());
    const mobile = hub.connectionManager.listDeviceConnections().find(c => c.deviceId === ownerPhone)!;
    await hub.connectionManager.updateAccess(mobile.id, { expectedRevision: mobile.revision, allAgentsAvailable: true, remark: "Personal" });
    await hub.configureAssistantHomeAssistant({ baseUrl: haUrl, enabled: false, token: randomUUID() });
    await hub.harness.commit(async tx => {
      const doc = await tx.doc(AssistantDoc);
      doc.homeAssistant!.enabled = true;
    }, BACKGROUND_CONTEXT);
    await first.close();
    writeJson(path.join(stateDir, "devices.json"), { version: 1, hubId: "cluster", enabled: true, localNodeId: "standby", legacyLocalNodeId: "primary", devices: [] });
    const sync = vi.spyOn(HomeAssistantService.prototype, "syncNow").mockRejectedValue(new Error("Unexpected HA attempt"));
    try {
      const { hub: next } = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot } });
      expect((await next.homeAssistant.status()).enabled).toBe(false);
      expect(sync).not.toHaveBeenCalled();
      const cm = next.connectionManager;
      expect(cm.getConnectionRecord(mobile.id)).toMatchObject({ deviceId: ownerPhone, allAgentsAvailable: true, remark: "Personal" });
      const ha = cm.listDeviceConnections().find(c => c.driverId === "home-assistant")!;
      expect(cm.getConnectionRecord(ha.id)).toMatchObject({ deviceId: "primary", deviceStatus: "paused" });
      await expect(next.configureAssistantHomeAssistant({ enabled: true })).rejects.toMatchObject({ code: "ha_token_required" });
      expect(sync).not.toHaveBeenCalled();
    } finally { sync.mockRestore(); }
  });

  it("refreshes status after configuration and only sends the intended credential to each local mock service", async () => {
    const original = await createMockHttpServer({ "/api/states": { body: [] }, "/api/mcp": { status: 404 } });
    const other = await createMockHttpServer({ "/api/states": { status: 401 } });
    const { hub } = await createHubFixture({ prefix: "assistant-device-ha-http-" });
    const cm = hub.connectionManager, get = () => cm.listDeviceConnections().find(c => c.driverId === "home-assistant")!;
    const token = randomUUID(), next = randomUUID();
    await hub.configureAssistantHomeAssistant({ enabled: true, baseUrl: original.origin });
    expect(cm.getConnectionRecord(get().id)?.deviceStatus).toBe("needs_auth");
    await hub.configureAssistantHomeAssistant({ token });
    expect(cm.getConnectionRecord(get().id)?.deviceStatus).toBeUndefined();
    expect(original.requests.some(r => r.headers.authorization === "Bearer " + token)).toBe(true);
    await expect(hub.configureAssistantHomeAssistant({ baseUrl: other.origin })).rejects.toMatchObject({ code: "ha_token_required" });
    expect(other.requests).toHaveLength(0);
    await hub.configureAssistantHomeAssistant({ baseUrl: other.origin, token: next });
    expect(cm.getConnectionRecord(get().id)?.deviceStatus).toBe("needs_auth");
    expect(other.requests.some(r => r.headers.authorization === "Bearer " + next)).toBe(true);
    expect(other.requests.some(r => r.headers.authorization === "Bearer " + token)).toBe(false);
    await hub.configureAssistantHomeAssistant({ enabled: false });
    expect(cm.getConnectionRecord(get().id)?.deviceStatus).toBe("paused");
  });

  it("binds confirmations to the current device, credential generation and consent epoch", async () => {
    const service = await createMockHttpServer({ "/api/states": { body: [] }, "/api/mcp": { status: 404 },
      "POST /api/services/light/turn_on": { body: [] } });
    const { hub } = await createHubFixture({ prefix: "assistant-device-ha-confirm-" });
    const sent = () => service.requests.filter(r => r.method === "POST");
    await hub.configureAssistantHomeAssistant({ enabled: true, baseUrl: service.origin, token: randomUUID() });
    const make = async () => buildBoundPendingAction({ pfx: "ha", kind: "ha_call_service", label: "执行", targetLabel: "light",
      fullBody: "turn on", operation: "light.turn_on", driverId: "home-assistant", binding: await hub.homeAssistant.actionBinding(),
      params: { domain: "light", service: "turn_on", entityId: "light.living" } });
    const stale = await make();
    expect(stale.binding?.connectionId).toBe(hub.connectionManager.listDeviceConnections().find(c => c.driverId === "home-assistant")?.id);
    await hub.configureAssistantHomeAssistant({ enabled: false });
    await hub.configureAssistantHomeAssistant({ enabled: true });
    expect(await executeAssistantPendingAction(hub, stale)).toMatchObject({ ok: false, preDispatch: true });
    const rotated = await make();
    await hub.configureAssistantHomeAssistant({ token: randomUUID() });
    expect(await executeAssistantPendingAction(hub, rotated)).toMatchObject({ ok: false, preDispatch: true });
    expect(sent()).toHaveLength(0);
    expect(await executeAssistantPendingAction(hub, await make())).toMatchObject({ ok: true });
    expect(sent()).toHaveLength(1);
  });

  it("does not carry an old or newly supplied HA token across origins or failed saves", async () => {
    const { vault } = createTestVault();
    const key = "kulo-home-assistant-token";
    const legacy = randomUUID();
    await vault.set(key, { token: legacy });
    let cfg: HomeAssistantPersistedConfig = { enabled: false, baseUrl: haUrl };
    let fail = false;
    const service = new HomeAssistantService({ vault, redact: s => s, persistedConfig: async () => cfg,
      saveConfig: async next => { if (fail) throw new Error("fixture persistence failure"); cfg = next; } });
    registerCleanup(() => service.close());
    expect((await service.status()).hasToken).toBe(true);
    await expect(service.configure({ baseUrl: otherUrl })).rejects.toMatchObject({ code: "ha_token_required" });
    expect(cfg.baseUrl).toBe(haUrl);
    fail = true;
    await expect(service.configure({ baseUrl: otherUrl, token: randomUUID() })).rejects.toThrow("fixture persistence failure");
    expect((await vault.get(key))?.token === legacy).toBe(true);
    fail = false;
    await service.configure({ baseUrl: otherUrl, token: randomUUID() });
    expect((await service.status()).hasToken).toBe(true);
    expect((await vault.get(key))?.origin).toBe(otherUrl);
    cfg = { ...cfg, baseUrl: haUrl };
    expect((await service.status()).hasToken).toBe(false);
    const del = vi.spyOn(vault, "delete").mockRejectedValueOnce(new Error("fixture vault failure"));
    try { await expect(service.configure({ clearToken: true })).rejects.toThrow("fixture vault failure"); }
    finally { del.mockRestore(); }
  });
});
