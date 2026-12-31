import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type JsonObject, type ConversationId } from "@earendil-works/pi-durable";
import { afterEach, expect, it, vi } from "vitest";
import { BuiltinMemoryDoc } from "../packages/hub/src/builtin-memory-service.js";
import { applyReplicaForPromotion, createStandbyHostBridge, recoverInterruptedClusterTransition } from "../packages/hub/src/cluster-lifecycle.js";
import { migrateLegacyLocalReferences } from "../packages/hub/src/cluster-migration.js";
import { CLUSTER_SYNC_SQLITE_DBS, sha256File } from "../packages/hub/src/cluster-sync-extras.js";
import { DEFAULT_MEMORY_CONFIG } from "../packages/hub/src/config.js";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import type { KuloHub } from "../packages/hub/src/hub.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { makePairedPeer, makePeerConfig } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { capturePreferences, readPreferences, updatePreferences } from "../packages/hub/src/memory-preferences.js";
import { createScriptedModels, textTurn } from "./helpers/hub-harness.js";
import { createClusterSyncFixture, stubCleanHubEnv } from "./helpers/push-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { autoCleanup, readJson, withSqliteDb, writeJson } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

type Pair = Awaited<ReturnType<typeof createClusterSyncFixture>>;

function seedDevices(c: Pair) {
  writeJson(join(c.primary.hubStateDir, "devices.json"), {
    version: 1, enabled: true, hubId: c.cHubId, localNodeId: "primary", primaryNodeId: "primary",
    preferredPrimaryNodeId: "primary", clusterEpoch: 1, identityPublicKey: c.pKeys.ed25519PublicKey,
    devices: (["primary", "standby"] as const).map((id) => {
      const keys = id === "primary" ? c.pKeys : c.sKeys;
      return makePairedPeer(id, "desktop", {
        pairedAt: 1, standby: true, syncToken: id === "primary" ? randomUUID() : c.syncTok,
        identityPublicKey: keys.ed25519PublicKey, standbyPublicKey: keys.x25519PublicKey,
      });
    }),
  });
}

async function openNode(c: Pair, id: "primary" | "standby") {
  const { hubStateDir: stateDir, dataDir } = c[id];
  const scripted = createScriptedModels();
  const hub = await openTestHub({
    models: scripted.models,
    connectionVault: id === "primary" ? c.pVault : new LocalConnectionVault({ stateDir, keyStore: c.sKs }),
    config: {
      stateDir, identityDir: join(stateDir, "identity"), authToken: HUB_TEST_ADMIN_TOKEN,
      enableLocalEnv: false, localEnvRoot: join(dataDir, "workspace"), envTokens: {}, watchdogMinutes: 0,
      memory: DEFAULT_MEMORY_CONFIG, model: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
    },
  });
  const close = autoCleanup(async () => {
    await hub.close();
    expect(scripted.calls.length).toBe(0);
  });
  return { hub, close };
}

// Build a synthetic v0.2.0 data set. Never start a worker or grant access to a real directory.
async function seedLegacyState(hub: KuloHub, workspaceDir: string) {
  const topic = await hub.createTopic("P0 project");
  const worker = await hub.createTopic("P0 worker");
  const now = Date.now();
  const binding = { kind: "codex", envId: "primary", verifiedAt: now } as const;
  const projectId = "p0-project", directoryId = "p0-dir", grantRevision = 4, ticketId = "T-0001";
  await hub.harness.commit(async (tx) => {
    const st = await tx.doc(KuloStateDoc);
    Object.assign(st.topics![topic.id]!, { projectId, targetDeviceId: "primary" });
    delete st.topics![worker.id];
    delete st.conversationToTopic![String(worker.conversationId)];
    st.tickets[ticketId] = {
      id: ticketId, commandId: "p0-task", title: "P0", goal: "Inspect", scope: "**", status: "closed",
      role: "reader", readOnly: true, runEpoch: 1, createdAt: now, updatedAt: now, completedAt: now,
      originTopicId: topic.id, originConversationId: topic.conversationId, workerConversationId: worker.conversationId,
      envId: "primary", workspaceDir, projectId, projectRevision: 2, directoryId, grantRevision,
      externalExecution: { binding, sessionId: "p0-session", workspaceMode: "read_only", effectiveReadOnly: true },
    };
    st.nextTicketNumber = 2;
    st.commandIndex["p0-task"] = ticketId;
    st.conversationToTicket[String(worker.conversationId)] = ticketId;
    const projects = await tx.doc(KuloProjectsDoc);
    projects.projects[projectId] = {
      id: projectId, name: "P0", deviceId: "primary", workspaceDir, directoryId, revision: 2, grantRevision,
      notes: "", createdAt: now, updatedAt: now,
    };
    projects.projects.revoked = {
      ...projects.projects[projectId], id: "revoked", deviceId: "local", directoryId: "revoked-dir", grantRevision: 6,
      workspaceDir: join(workspaceDir, "revoked"),
    };
    projects.needsAuthorization.revoked = true;
    const settings = await tx.doc(KuloSettingsDoc);
    settings.externalClients = { "codex:primary": { id: "codex:primary", ...binding, models: [], updatedAt: now } };
    settings.roles = {
      reader: {
        id: "reader", label: "Reader", prompt: "Inspect", whenToUse: "Inspect", readOnly: true,
        externalClientId: "codex:primary", external: binding,
      },
    };
    await tx.appendEntry(KuloUserEntry, topic.conversationId as ConversationId, {
      data: { kuloContentVersion: 1, text: "P0 history", attachments: [] },
      model: [{ role: "user", content: "P0 history", timestamp: now }],
    });
  }, BG);
  const checkin = await hub.mainCheckins.create({
    domain: "general", title: "P0", instruction: "Inspect", enabled: false,
    topicId: topic.id, boundConversationId: topic.conversationId, schedule: { kind: "interval", everySeconds: 3600 },
  });
  await hub.mainCheckins.pause(checkin.id);
  const file = "proactive-preferences.md";
  await hub.identityFiles.saveProactivePreferences({
    expected: (await hub.identityFiles.read(file)).version, content: "# P0 preferences", summary: "P0",
  });
  // Exercise the two lazily created side databases in the same generation as the conversation state.
  await hub.assistantLedger.recordDigest({
    createdAt: now, appId: "app.invalid", appLabel: "P0", category: "work", disposition: "archive",
    urgency: "normal", digest: "Fixture", eventIds: ["p0-event"], situationKey: "p0:event",
  }, (s) => s);
  await hub.appleHealth.updateProfile({ expectedSubjectiveVersion: 0, trainingSplit: "P0" });
  return topic.conversationId;
}

// Compare durable identifiers, counts, permissions and revisions. Keep transcript and identity bodies out of failures.
async function inventory(hub: KuloHub, conversationId: number) {
  const [state, settings, projects, memory, checkins, identity] = await Promise.all([
    hub.harness.snapshot(KuloStateDoc, BG), hub.harness.snapshot(KuloSettingsDoc, BG),
    hub.harness.snapshot(KuloProjectsDoc, BG), hub.harness.snapshot(BuiltinMemoryDoc, BG),
    hub.mainCheckins.list(), hub.identityFiles.read("proactive-preferences.md"),
  ]);
  const conversation = await hub.harness.conversation(conversationId as ConversationId, BG);
  if (!state?.topics || !settings || !projects || !memory || !conversation) throw new Error("Incomplete P0 sample");
  const history = await conversation.context(BG);
  const service = hub.memoryRuntime.builtinMemory;
  const topics = Object.values(state.topics);
  return {
    // Check the two legacy topics separately from the new built-in direct
    // conversations. Compare every ID again after promotion and each restart.
    topics: topics.filter(t => t.collaboration?.kind !== "direct").map(({ id, conversationId, projectId, targetDeviceId }) =>
      ({ id, conversationId, projectId, targetDeviceId })),
    direct: topics.filter(t => t.collaboration?.kind === "direct").map(t => {
      const members = t.collaboration!.members;
      const agent = state.workspaceAgents?.[members[0]!];
      return {
        topicId: t.id, conversationId: t.conversationId, members, role: agent?.systemRole, enabled: agent?.enabled,
        linked: agent?.topicId === t.id && state.conversationToTopic?.[String(t.conversationId)] === t.id,
      };
    }),
    userEntries: history.entries.filter(KuloUserEntry.is).map((entry) => entry.id),
    tickets: Object.values(state.tickets).map((t) => ({
      id: t.id, status: t.status, role: t.role, readOnly: t.readOnly, worker: t.workerConversationId,
      topic: t.originTopicId, origin: t.originConversationId, env: t.envId, project: t.projectId,
      directoryId: t.directoryId, grantRevision: t.grantRevision, projectRevision: t.projectRevision,
      session: t.externalExecution?.sessionId, mode: t.externalExecution?.workspaceMode,
      effectiveReadOnly: t.externalExecution?.effectiveReadOnly, binding: t.externalExecution?.binding.kind,
      command: state.commandIndex[t.commandId], index: state.conversationToTicket[String(t.workerConversationId)],
    })),
    roles: Object.values(settings.roles).map(({ id, readOnly, externalClientId, external }) =>
      ({ id, readOnly, externalClientId, kind: external?.kind, env: external?.envId })),
    clients: Object.values(settings.externalClients ?? {}).map(({ id, kind, envId }) => ({ id, kind, envId })),
    projects: Object.values(projects.projects).map(({ id, deviceId, directoryId, revision, grantRevision }) =>
      ({ id, deviceId, directoryId, revision, grantRevision, pending: Boolean(projects.needsAuthorization[id]) })),
    checkins: checkins.map(({ id, topicId, boundConversationId, enabled, pausedReason, schedule, version }) =>
      ({ id, topicId, boundConversationId, enabled, pausedReason, schedule, version })),
    identity: identity.version, backup: identity.lastBackup?.backupId,
    digests: await hub.assistantLedger.countDigestsSince(0),
    healthRevision: hub.appleHealth.getProfile().subjectiveVersion,
    memory: {
      ...service.getClusterMeta(), revision: memory.revision, engineEpoch: memory.engineEpoch,
      enabled: memory.enabled, userDisabled: memory.userExplicitlyDisabled,
      floors: memory.floorCursors, cutoff: service.getFloorCursor(conversationId)?.cutoffEntryId,
      clearedMatches: (await service.store.recall("zephyrold", { callerRole: "router", bank: "private" })).length,
    },
  };
}

it("P0.1 restores a v0.2.0 Hub twice, preserving grants, paused plans and memory revocation across promotion and restart", async () => {
  stubCleanHubEnv();
  let source: KuloHub;
  const c = await createClusterSyncFixture({
    serviceOverrides: {
      backupSqliteDb: (name, dest) => source.backupSyncSqlite(name, dest),
      getBuiltinMemoryMeta: () => source.memoryRuntime.builtinMemory.getClusterMeta(),
      getHealthMeta: () => source.appleHealth.getClusterMeta(),
    },
  });
  seedDevices(c);
  const primary = await openNode(c, "primary");
  source = primary.hub;
  const conversationId = await seedLegacyState(source, join(c.primary.dataDir, "workspace"));
  expect(await migrateLegacyLocalReferences(source.harness, "primary")).toMatchObject({ migrated: true, projectsUpdated: 1 });
  const memory = source.memoryRuntime.builtinMemory;
  await memory.store.retain({
    callerRole: "router", bank: "private", scopeKind: "global", source: "flush", sourceId: "p0:1",
    evidenceLevel: "user_decision", category: "fact", durability: "permanent", content: "Project tag zephyrold",
  });
  expect((await memory.store.recall("zephyrold", { callerRole: "router", bank: "private" })).length).toBe(1);
  const stale = join(c.root, "before-clear.sqlite");
  expect(await source.backupSyncSqlite("memory.sqlite", stale)).toBe(true);
  const clearRequest = { confirm: true, expectedEpoch: 0, operationId: "p0-clear" } as const;
  const cleared = await memory.clearAll(clearRequest);
  await memory.setEnabled(false, cleared.revision);
  source.beginHandoverBarrier(null);
  const before = await inventory(source, conversationId);
  expect(before.topics).toHaveLength(2);
  expect(before.topics).toMatchObject([{ id: "root" }, { conversationId, projectId: "p0-project" }]);
  expect(before.direct).toMatchObject([
    { role: "orchestrator", members: ["orchestrator"], enabled: true, linked: true },
    { role: "evolver", members: ["evolver"], enabled: false, linked: true },
  ]);
  expect(new Set([...before.topics, ...before.direct].map(t => t.conversationId)).size).toBe(4);
  expect(before.userEntries).toHaveLength(1);
  expect(before.identity.sha256).toBeTruthy();
  expect(before.backup).toBeTruthy();
  expect(before).toMatchObject({
    digests: 1, healthRevision: 1,
    tickets: [{ readOnly: true, effectiveReadOnly: true, grantRevision: 4 }],
    roles: [{ readOnly: true, externalClientId: "codex:primary" }],
    projects: [{ grantRevision: 4, pending: false }, { deviceId: "primary", grantRevision: 6, pending: true }],
    checkins: [{ enabled: false, pausedReason: "owner_paused", boundConversationId: conversationId }],
    memory: { enabled: false, userDisabled: true, clearTargetEpoch: 1, appliedClearEpoch: 1,
      cutoff: before.userEntries[0], clearedMatches: 0 },
  });
  const planId = before.checkins[0]!.id;
  await expect(source.mainCheckins.resume(planId)).rejects.toThrow("active primary Hub");
  const manifest = await c.service.flushNow();
  expect(manifest.sqlite.map((db) => db.name)).toEqual(CLUSTER_SYNC_SQLITE_DBS);
  expect(manifest.files.map((f) => f.path)).toEqual(expect.arrayContaining(["devices.json", "identity/proactive-preferences.md"]));
  expect(manifest.builtinMemoryMeta).toEqual(memory.getClusterMeta());
  const replica = await c.peer.syncForHandover(manifest.generation);
  expect(replica).toMatchObject({
    hubId: c.cHubId, primaryNodeId: "primary", epoch: 1, generation: manifest.generation,
    builtinMemoryMeta: manifest.builtinMemoryMeta, uploadsComplete: true,
  });
  await c.peer.stop();
  await c.service.close();
  await primary.close();

  const promote = (targetEpoch = 2) => applyReplicaForPromotion(c.standby, {
    nodeId: "standby", targetEpoch, reason: "handover", keyStore: c.sKs,
    primaryIdentityPublicKey: c.pKeys.ed25519PublicKey,
  });
  // A valid SQLite image predating the clear must never make it through handover with a newer manifest.
  const current = join(c.root, "after-clear.sqlite"), replicaDb = join(c.peer.replicaDir, "memory.sqlite");
  copyFileSync(replicaDb, current);
  copyFileSync(stale, replicaDb);
  await expect(promote()).rejects.toThrow("replica_clear_epoch_behind");
  expect(existsSync(join(c.standby.hubStateDir, "kulo.sqlite"))).toBe(false);
  copyFileSync(current, replicaDb);

  await expect(promote(1)).rejects.toThrow("过期");

  let expected = before;
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(promote()).resolves.toMatchObject({ hubId: c.cHubId, epoch: 2 });
    const devices = readJson<{
      localNodeId: string; primaryNodeId: string; clusterEpoch: number; devices: { id: string; identityPublicKey: string }[];
    }>(c.standby.hubStateDir, "devices.json");
    expect([devices.localNodeId, devices.primaryNodeId, devices.clusterEpoch]).toEqual(["standby", "standby", 2]);
    expect(devices.devices.map((d) => d.id)).toEqual(["primary", "standby"]);
    expect(devices.devices.map((d) => d.identityPublicKey ===
      (d.id === "primary" ? c.pKeys : c.sKeys).ed25519PublicKey)).toEqual([true, true]);
    for (let boot = 0; boot < 2; boot++) {
      const restored = await openNode(c, "standby");
      expect((await migrateLegacyLocalReferences(restored.hub.harness, "primary")).migrated).toBe(false);
      expect(await inventory(restored.hub, conversationId)).toEqual(expected);
      expect(restored.hub.getSettingsView().blocks.roles.value.reader?.readOnly).toBe(true);
      const replay = await restored.hub.memoryRuntime.builtinMemory.clearAll(clearRequest);
      expect([replay.revision, replay.clearTargetEpoch, replay.enabled]).toEqual([before.memory.revision, 1, false]);
      if (attempt === 0 && boot === 1) {
        const resumed = await restored.hub.mainCheckins.resume(planId);
        expect(resumed?.enabled && Boolean(resumed.nextRunAt)).toBe(true);
        expected = await inventory(restored.hub, conversationId);
      }
      await restored.close();
    }
  }
  // A retry at epoch 2 must keep the local edit above. A higher target cannot disguise a stale source.
  const liveDb = join(c.standby.hubStateDir, "kulo.sqlite"), liveHash = sha256File(liveDb).sha256;
  await expect(promote(3)).rejects.toThrow("过期");
  expect(sha256File(liveDb).sha256).toBe(liveHash);
  expect(existsSync(c.standby.clusterTransitionPath)).toBe(false);
}, 30_000);

async function stagedReplica() {
  const c = await createClusterSyncFixture();
  seedDevices(c);
  withSqliteDb(join(c.primary.hubStateDir, "kulo.sqlite"), (db) => db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY)"));
  const { generation } = await c.service.flushNow();
  await c.peer.syncForHandover(generation);
  await c.peer.stop();
  return c;
}

it.each([[2, "primary"], [1, "different"]] as const)(
  "P0.1 blocks a stale on-disk replica after the known source changes to epoch %i, node %s",
  async (epoch, primaryNodeId) => {
    const c = await stagedReplica();
    const bridge = createStandbyHostBridge({ paths: c.standby, keyStore: c.sKs });
    try {
      bridge.configureStandby({
        hubId: c.cHubId, nodeId: "standby", primaryNodeId, syncToken: c.syncTok,
        primaryUrl: "https://primary.invalid", primaryIdentityPublicKey: c.pKeys.ed25519PublicKey, epoch, onStatus() {}, onRevoked() {},
      });
      expect(bridge.canPromote()).toBe(false);
      await expect(bridge.preparePromotion({ targetEpoch: epoch + 1, reason: "failover" })).rejects.toThrow("过期");
      expect(existsSync(join(c.standby.hubStateDir, "kulo.sqlite"))).toBe(false);
    } finally { await bridge.close(); }
  },
);

it("P0.1 finishes a recorded promotion interrupted after devices.json but before clearing peer mode", async () => {
  const c = await stagedReplica();
  const paths = c.standby;
  const devices = readJson<Record<string, unknown>>(c.peer.replicaDir, "devices.json");
  writeJson(paths.peerConfigPath, makePeerConfig({ hubId: c.cHubId, deviceId: "standby" }));
  writeJson(join(paths.hubStateDir, "devices.json"), {
    ...devices, primaryNodeId: "standby", localNodeId: "standby", clusterEpoch: 2,
  });
  const promotion = { nodeId: "standby", targetEpoch: 2, reason: "handover" as const, primaryIdentityPublicKey: c.pKeys.ed25519PublicKey };
  await expect(applyReplicaForPromotion(paths, { ...promotion, keyStore: c.sKs })).rejects.toThrow("过期");
  writeJson(paths.clusterTransitionPath, {
    ...promotion, version: 1, action: "promote", hubId: c.cHubId, stage: "finalizing", startedAt: Date.now(),
  });
  await expect(recoverInterruptedClusterTransition(paths, { keyStore: c.sKs })).resolves.toEqual({ recovered: true });
  expect(existsSync(join(paths.hubStateDir, "kulo.sqlite"))).toBe(true);
  expect(existsSync(paths.clusterTransitionPath) || existsSync(paths.peerConfigPath)).toBe(false);
  expect(readJson(paths.clusterMembershipPath)).toMatchObject({ myRole: "primary", primaryNodeId: "standby", epoch: 2 });
});

it("P4.4 preserves revocation and active preferences across a verified handover, retries and legacy API reads", async () => {
  stubCleanHubEnv();
  let source: KuloHub;
  const c = await createClusterSyncFixture({
    serviceOverrides: {
      backupSqliteDb: (name, dest) => source.backupSyncSqlite(name, dest),
      getBuiltinMemoryMeta: () => source.memoryRuntime.builtinMemory.getClusterMeta(),
      getHealthMeta: () => source.appleHealth.getClusterMeta(),
    },
  });
  seedDevices(c);
  const primary = await openNode(c, "primary");
  source = primary.hub;
  const legacy = await seedLegacyState(source, join(c.primary.dataDir, "workspace"));
  await migrateLegacyLocalReferences(source.harness, "primary");
  const topic = await source.createTopic("行程");
  const cid = topic.conversationId as ConversationId;
  const deps = (hub: KuloHub) => ({
    harness: hub.harness, memory: hub.memoryRuntime.builtinMemory, redact: (s: string) => s,
    revokePlans: (preferenceIds: string[]) => hub.ongoingTasks.revoke({ preferenceIds }),
    cleanupTerm: (term: string) => hub.memoryRuntime.forgetFromBuiltinMemory(term),
    invalidateHistory: () => hub.memoryRuntime.builtinMemory.history.schedule(),
  });
  const mem = deps(source), history = mem.memory.history;
  const append = (text: string) => source.harness.commit(async tx => {
    const entry = await tx.appendEntry(KuloUserEntry, cid, {
      data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: Date.now() },
      model: [{ role: "user", content: text, timestamp: Date.now() }],
    });
    await tx.appendEntry(defineEntry<JsonObject>(AssistantEntry.kind), cid, { data: {}, model: [textTurn("收到")] });
    return Number(entry.id);
  }, BG);
  const first = await append("以后出行选靠窗座位"), second = await append("以后简报用中文");
  await capturePreferences(mem, cid, [first, second]);
  await history.drain();
  const oldRef = (await history.search(cid, { query: "靠窗" })).matches[0]!.ref;
  const before = await readPreferences(mem);
  const forgottenId = before.entries.find(e => e.text.includes("靠窗"))!.id;
  const result = await updatePreferences(mem, { action: "forget", id: forgottenId, expectedRevision: before.revision, confirm: true });
  expect(result).toMatchObject({ cleanupPending: false, entries: [{ text: "简报用中文" }] });
  await history.drain();
  source.beginHandoverBarrier(null);
  const manifest = await c.service.flushNow();
  await c.peer.syncForHandover(manifest.generation);
  await c.peer.stop();
  await c.service.close();
  await primary.close();
  const promote = () => applyReplicaForPromotion(c.standby, {
    nodeId: "standby", targetEpoch: 2, reason: "handover", keyStore: c.sKs,
    primaryIdentityPublicKey: c.pKeys.ed25519PublicKey,
  });
  for (const round of [1, 2]) {
    await promote();
    const restored = await openNode(c, "standby");
    const d = deps(restored.hub);
    await d.memory.history.drain();
    const current = await readPreferences(d);
    expect(current.entries.map(e => e.text)).toEqual([round === 1 ? "简报用中文" : "简报用日文"]);
    expect((await d.memory.history.search(cid, { query: "靠窗" })).matches).toHaveLength(0);
    expect((await d.memory.history.search(cid, { query: "简报" })).matches).toHaveLength(1);
    await expect(d.memory.history.original({ ref: oldRef })).rejects.toMatchObject({ status: 403 });
    // Older clients continue to call the current-topic API. The new Hub must still apply revocation.
    expect((await restored.hub.history.search(cid, { query: "靠窗" })).matches).toEqual([]);
    await expect(restored.hub.history.read(cid, { entryId: first })).rejects.toMatchObject({ status: 404 });
    await expect(updatePreferences(d, { action: "edit", id: forgottenId, text: "出行选过道", expectedRevision: before.revision }))
      .rejects.toMatchObject({ status: 409 });
    const old = await inventory(restored.hub, legacy);
    expect(old.checkins[0]?.enabled).toBe(false);
    expect(old.roles[0]?.readOnly).toBe(true);
    if (round === 1) await updatePreferences(d, {
      action: "edit", id: current.entries[0]!.id, expectedRevision: current.revision, text: "简报用日文",
    });
    await restored.close();
  }
}, 30_000);
