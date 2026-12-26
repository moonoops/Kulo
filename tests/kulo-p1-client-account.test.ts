import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { sha256Json } from "../packages/hub/src/provider-connections.js";
import { AgentConfigurationDoc } from "../packages/hub/src/agent-configuration.js";
import { KuloSettingsDoc, bindingFromExternalClient } from "../packages/hub/src/settings.js";
import { buildMainBrainEnvironmentView, buildMainBrainSessionSeed } from "../packages/hub/src/prompts/main-brain-acp.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";

const A = "a".repeat(64), B = "b".repeat(64);
const base = { kind: "codex" as const, envId: "mac", clientId: "win" };
const cid = P.externalClientConnectionId(base);
const url = "/api/external-clients/" + encodeURIComponent(cid);
function assertPublic(value: unknown) {
  const data = JSON.stringify(value);
  expect(data).not.toContain("accountRef");
  expect(data).not.toContain(A);
  expect(data).not.toContain(B);
}

async function fixture(noRoles = false) {
  const fx = await createHubFixture({ http: true, enableLocalEnv: false, ...(noRoles ? { config: { roles: {} } } : {}) });
  const { hub } = fx;
  const env = makeEnvDescriptor({ id: base.envId, name: "Mac", rootDir: fx.dir, kind: "reverse-ws", capabilities: ["external-agents"] });
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => id === env.id ? env : undefined);
  vi.spyOn(hub.envManager, "listEnvs").mockReturnValue([env]);
  const agent = hub.agentConfiguration;
  const state: {
    accountRef?: string; authenticated: boolean | null; version: string;
    onRun?: () => void; onProbe?: () => Promise<void>;
  } = { accountRef: A, authenticated: true, version: "v1" };
  const runs = new Map<string, P.ExternalAgentRun>();
  const requests = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req): Promise<P.ExternalAgentResponse> => {
    assertPublic(req);
    if (req.operation === "detect" || req.operation === "probe") {
      const kind = req.operation === "probe" ? req.binding.kind : req.kind;
      const detection: P.ExternalAgentDetection = {
        kind, installed: true, executable: "/opt/" + kind, version: state.version, authenticated: state.authenticated,
        accountRef: state.accountRef, models: [{ id: "astra", name: "Astra", isDefault: true }],
        capabilities: { resume: true, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" },
      };
      if (req.operation === "probe") await state.onProbe?.();
      return { type: "detection", detection };
    }
    if (req.operation === "run") {
      const nonce = /KULO_AGENT_VERIFY_[a-f0-9]+/.exec(req.prompt)?.[0];
      if (!nonce) throw new Error("Unexpected model invocation");
      state.onRun?.();
      const run: P.ExternalAgentRun = {
        id: req.requestId, kind: req.binding.kind, taskId: req.taskId, runEpoch: req.runEpoch,
        state: "completed", text: nonce, permissions: [], events: [], nextSequence: 1, sessionId: "fake",
      };
      runs.set(req.requestId, run);
      return { type: "run", run };
    }
    if (req.operation === "close") return { type: "run", run: runs.get(req.runId)! };
    throw new Error("Unexpected device request");
  });
  const connect = (commandId: string, runTest = true) => agent.quickConnect({ ...base, commandId, runTest });
  const snapshot = async () => (await hub.harness.snapshot(KuloSettingsDoc, BG))!;
  const client = async () => (await snapshot()).externalClients?.[cid];
  return { fx, hub, agent, api: fx.api!, state, requests, connect, client, snapshot };
}

describe("Codex device account attestation", () => {
  it("connects, verifies, renames and removes a client without any old Worker presets", async () => {
    const { hub, connect, client, snapshot } = await fixture(true);
    expect((await snapshot()).roles).toEqual({});
    await connect("clean");
    await hub.refreshExternalClientModels(cid);
    expect((await hub.verifyExternalClient(cid)).enabledRoleIds).toEqual([]);
    const { revisions } = await snapshot();
    await hub.renameExternalClient(cid, "本机", revisions.roles);
    expect(await client()).toMatchObject({ label: "本机", accountRef: A, verifiedAt: expect.any(Number) });
    await expect(hub.removeExternalClient(cid, revisions.roles)).rejects.toMatchObject({ status: 409 });
    await hub.removeExternalClient(cid);
    expect(await client()).toBeUndefined();
    expect((await snapshot()).roles).toEqual({});
  });

  it("keeps evidence in durable and live settings across restart, out of public settings, receipts, scans and model context", async () => {
    const { fx, hub, agent, api, connect, client, snapshot } = await fixture();
    const legacy: P.AgentConfigurationDraft = {
      clientId: base.clientId, id: "archived", revision: 2, settingsRevision: 1, binding: { kind: base.kind, envId: base.envId },
      label: "Codex", whenToUse: "legacy", prompt: "original instructions", readOnly: true, allowSubagents: false, updatedAt: 2,
      detection: {
        kind: "codex", installed: true, authenticated: true, accountRef: A, models: [],
        capabilities: { resume: true, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" },
      },
    };
    await hub.harness.commit(async tx => { (await tx.doc(AgentConfigurationDoc)).drafts[base.clientId] = legacy; }, BG);
    const connected = await connect("first");
    expect(connected.enabled).toBe(true);
    const before = await client();
    expect(before).toMatchObject({ accountRef: A, verifiedAt: expect.any(Number), version: "v1" });
    assertPublic(connected);
    assertPublic(await agent.scan({ envId: base.envId, kinds: ["codex"] }));
    assertPublic((await api.get("/api/settings")).data);
    assertPublic(await hub.refreshExternalClientModels(cid));
    assertPublic(await hub.verifyExternalClient(cid, { commandId: "again" }));
    const { roles, externalClients } = await snapshot();
    const ctx = { roles, externalClients };
    assertPublic(buildMainBrainSessionSeed(ctx));
    assertPublic(buildMainBrainEnvironmentView(ctx));
    assertPublic((await hub.harness.snapshot(AgentConfigurationDoc, BG))!.receipts);
    const latest = await client();
    expect(latest?.accountRef).toBe(A);
    const { stateDir, identityDir, localEnvRoot } = fx;
    await fx.close();
    const restarted = await createHubFixture({ enableLocalEnv: false, config: { stateDir, identityDir, localEnvRoot } });
    expect((await restarted.hub.harness.snapshot(KuloSettingsDoc, BG))?.externalClients?.[cid]).toEqual(latest);
    expect(restarted.hub._rt.settingsStore.get().externalClients?.[cid]).toEqual(latest);
    assertPublic(restarted.hub.getSettingsView());
    const archived = (await restarted.hub.harness.snapshot(AgentConfigurationDoc, BG))!.drafts[base.clientId];
    expect(archived).toEqual(legacy);
    const view = await restarted.hub.agentConfiguration.workspace(base.clientId);
    assertPublic(view);
    expect(view.draft?.prompt).toBe(legacy.prompt);
  });

  it("refuses a changed account before the first connection save and never resends an ambiguous verification", async () => {
    const { hub, state, connect, client, requests } = await fixture();
    state.onRun = () => { state.accountRef = B; };
    await expect(connect("drift")).rejects.toMatchObject({ code: "agent_roundtrip_failed" });
    await expect(connect("drift")).rejects.toMatchObject({ code: "agent_test_unconfirmed" });
    expect(requests.mock.calls.filter(([, req]) => req.operation === "run")).toHaveLength(1);
    expect(await client()).toBeUndefined();
    assertPublic((await hub.harness.snapshot(AgentConfigurationDoc, BG))!.receipts);
  });

  it("recovers a committed connection if the live update was interrupted, without testing or saving twice", async () => {
    const { hub, connect, requests, client, snapshot } = await fixture(true);
    // Older v1 documents predate the external-client ledger.
    await hub.harness.commit(async tx => { delete (await tx.doc(AgentConfigurationDoc)).clientCommits; }, BG);
    const before = (await snapshot()).revisions.roles;
    const apply = vi.spyOn(hub, "_applyAndEmitSettings").mockRejectedValueOnce(new Error("interrupted"));
    await expect(connect("interrupted")).rejects.toThrow("interrupted");
    apply.mockRestore();
    expect(await client()).toMatchObject({ accountRef: A, verifiedAt: expect.any(Number) });
    expect(Object.keys((await hub.harness.snapshot(AgentConfigurationDoc, BG))!.clientCommits ?? {})).toHaveLength(1);
    expect(hub.getSettingsView().blocks.roles.revision).toBe(before);
    const sent = requests.mock.calls.length;
    const confirmed = await connect("interrupted");
    expect(confirmed).toMatchObject({ enabled: true, verificationLevel: "roundtrip" });
    assertPublic(confirmed);
    expect(await connect("interrupted")).toEqual(confirmed);
    expect((await snapshot()).revisions.roles).toBe(before + 1);
    expect(hub.getSettingsView().blocks.roles.revision).toBe(before + 1);
    expect(requests.mock.calls.length).toBe(sent);
  });

  it("never revives a revoked connection from a pending receipt", async () => {
    const { hub, connect, requests, client } = await fixture(true);
    const apply = vi.spyOn(hub, "_applyAndEmitSettings").mockRejectedValueOnce(new Error("interrupted"));
    await expect(connect("revoked")).rejects.toThrow("interrupted");
    apply.mockRestore();
    await hub.refreshLiveSettings();
    await hub.removeExternalClient(cid);
    const sent = requests.mock.calls.length;
    await expect(connect("revoked")).rejects.toMatchObject({ code: "agent_settings_changed" });
    expect(await client()).toBeUndefined();
    expect(requests.mock.calls.length).toBe(sent);
  });

  it.each([false, true])("recovers a committed connection on a new command without another request (runTest %s)", async runTest => {
    const { hub, connect, requests, snapshot, client } = await fixture(true);
    const before = (await snapshot()).revisions.roles;
    const apply = vi.spyOn(hub, "_applyAndEmitSettings").mockRejectedValueOnce(new Error("interrupted"));
    await expect(connect("first", runTest)).rejects.toThrow("interrupted");
    apply.mockRestore();
    expect(hub.getSettingsView().blocks.roles.revision).toBe(before);
    expect((await snapshot()).revisions.roles).toBe(before + 1);
    const sent = requests.mock.calls.length;
    const restored = await connect("new", runTest);
    expect(restored).toMatchObject({ enabled: runTest, clientId: cid, modelsCount: 1 });
    assertPublic(restored);
    expect(await connect("new", runTest)).toEqual(restored);
    expect(await connect("first", runTest)).toEqual(restored);
    expect((await snapshot()).revisions.roles).toBe(before + 1);
    expect(hub.getSettingsView().blocks.roles.revision).toBe(before + 1);
    expect(requests.mock.calls.length).toBe(sent);
    const doc = (await hub.harness.snapshot(AgentConfigurationDoc, BG))!;
    expect(Object.values(doc.receipts).every(r => r.state === "complete")).toBe(true);
    expect(doc.pendingClient).toBeUndefined();
    expect(Object.keys(doc.clientCommits!)).toHaveLength(2);
    expect(await client()).toMatchObject({ accountRef: A });
    // A subsequent explicit operation is independent, even with the same arguments.
    await connect("independent", runTest);
    expect(requests.mock.calls.length).toBeGreaterThan(sent);
    expect((await snapshot()).revisions.roles).toBe(before + 2);
  });

  it("recovers the same auto-numbered instance while isolating windows and subsequent operations", async () => {
    const { hub, agent, connect, requests, snapshot } = await fixture(true);
    await connect("main");
    const req = { ...base, createInstance: true, runTest: true, commandId: "create" };
    const apply = vi.spyOn(hub, "_applyAndEmitSettings").mockRejectedValueOnce(new Error("interrupted"));
    await expect(agent.quickConnect(req)).rejects.toThrow("interrupted");
    apply.mockRestore();
    const sent = requests.mock.calls.length;
    await expect(agent.quickConnect({ ...req, clientId: "different" })).rejects.toMatchObject({ code: "agent_settings_changed" });
    const saved = await agent.quickConnect({ ...req, commandId: "recovered" });
    expect(saved.clientId).toBe(cid + ":2");
    expect(requests.mock.calls.length).toBe(sent);
    const next = await agent.quickConnect({ ...req, commandId: "next" });
    expect(next.clientId).toBe(cid + ":3");
    expect(Object.keys((await snapshot()).externalClients!)).toHaveLength(3);
    expect(requests.mock.calls.length).toBeGreaterThan(sent);
  });

  it("rejects different input over an interrupted update and requires a refreshed view before testing again", async () => {
    const { hub, agent, requests, connect, snapshot } = await fixture(true);
    const apply = vi.spyOn(hub, "_applyAndEmitSettings").mockRejectedValueOnce(new Error("interrupted"));
    await expect(connect("first")).rejects.toThrow("interrupted");
    apply.mockRestore();
    const sent = requests.mock.calls.length;
    const changed = { ...base, label: "New label", runTest: true, commandId: "second" };
    await expect(agent.quickConnect(changed)).rejects.toMatchObject({ code: "agent_settings_changed" });
    expect(requests.mock.calls.length).toBe(sent);
    expect(hub.getSettingsView().blocks.roles.revision).toBe((await snapshot()).revisions.roles);
    await expect(agent.quickConnect({ ...changed, commandId: "first" })).rejects.toMatchObject({ code: "agent_configuration_command_conflict" });
    const restored = await connect("retry");
    expect(restored.label).not.toBe(changed.label);
    expect(requests.mock.calls.length).toBe(sent);
  });

  it.each([false, true])("does not replay a revoked client from a completed receipt (runTest %s)", async runTest => {
    const { hub, connect, requests, client } = await fixture(true);
    await connect("completed", runTest);
    await hub.removeExternalClient(cid);
    const sent = requests.mock.calls.length;
    await expect(connect("completed", runTest)).rejects.toMatchObject({ code: "agent_settings_changed" });
    expect(requests.mock.calls.length).toBe(sent);
    expect(await client()).toBeUndefined();
  });

  it("checks durable revocation even when the live removal notification failed", async () => {
    const { hub, connect, requests, client } = await fixture(true);
    await connect("stale");
    const apply = vi.spyOn(hub, "_applyLiveSettings").mockRejectedValueOnce(new Error("interrupted"));
    await expect(hub.removeExternalClient(cid)).rejects.toThrow("interrupted");
    apply.mockRestore();
    const sent = requests.mock.calls.length;
    await expect(connect("stale")).rejects.toMatchObject({ code: "agent_settings_changed" });
    expect(await client()).toBeUndefined();
    expect(hub.getSettingsView().externalClients?.[cid]).toBeUndefined();
    expect(requests.mock.calls.length).toBe(sent);
  });

  it("keeps only the deduplication proof after repeated connections and removal", async () => {
    const { hub, connect, requests, client } = await fixture(true);
    for (const id of ["one", "two", "three"]) assertPublic(await connect(id));
    await hub.removeExternalClient(cid);
    expect(await client()).toBeUndefined();
    const ledger = (await hub.harness.snapshot(AgentConfigurationDoc, BG))!;
    expect(Object.keys(ledger.clientCommits!)).toHaveLength(3);
    assertPublic(ledger.clientCommits);
    expect(JSON.stringify(ledger.clientCommits)).not.toContain("astra");
    expect(JSON.stringify(ledger.receipts)).not.toContain("astra");
    await hub.harness.commit(async tx => { (await tx.doc(AgentConfigurationDoc)).receipts = {}; }, BG);
    const sent = requests.mock.calls.length;
    await expect(connect("one")).rejects.toMatchObject({ code: "agent_settings_changed" });
    expect(requests.mock.calls.length).toBe(sent);
  });

  it("replays across restart and minimizes a full v1 commit without restoring an old profile", async () => {
    const { fx, hub, connect, client } = await fixture(true);
    const applied = await connect("done");
    const original = (await client())!;
    const key = "quickConnect:" + sha256Json([base.clientId, "done"]);
    const other = "quickConnect:" + sha256Json([base.clientId, "pending"]);
    await hub.harness.commit(async tx => {
      const doc = await tx.doc(AgentConfigurationDoc);
      const old = doc.clientCommits![key]!;
      const fp = sha256Json({ ...base, runTest: true, commandId: "pending" });
      doc.clientCommits![other] = { ...old, fingerprint: fp, client: original };
      doc.receipts[other] = { state: "pending", fingerprint: fp };
      doc.clientCommits![key] = { ...old, client: original };
      doc.receipts[key]!.result = applied;
    }, BG);
    const { stateDir, identityDir, localEnvRoot } = fx;
    await fx.close();
    const restarted = await createHubFixture({ enableLocalEnv: false, config: { stateDir, identityDir, localEnvRoot } });
    const current = restarted.hub;
    const doc = (await current.harness.snapshot(AgentConfigurationDoc, BG))!;
    assertPublic(doc.clientCommits);
    expect(JSON.stringify(doc.clientCommits)).not.toContain("astra");
    const sent = vi.spyOn(current.envManager, "requestExternalAgent");
    for (const commandId of ["done", "pending"]) {
      const result = await current.agentConfiguration.quickConnect({ ...base, commandId, runTest: true });
      expect(result).toMatchObject({ enabled: true, clientId: cid, modelsCount: 1 });
      assertPublic(result);
    }
    expect(sent).not.toHaveBeenCalled();
    expect((await current.harness.snapshot(KuloSettingsDoc, BG))!.externalClients?.[cid]).toEqual(original);
  });

  it("recovers an interrupted save on another command after a restart without another device request", async () => {
    const { fx, hub, connect, snapshot } = await fixture(true);
    const apply = vi.spyOn(hub, "_applyAndEmitSettings").mockRejectedValueOnce(new Error("interrupted"));
    await expect(connect("before-restart")).rejects.toThrow("interrupted");
    apply.mockRestore();
    const revision = (await snapshot()).revisions.roles;
    const { stateDir, identityDir, localEnvRoot } = fx;
    await fx.close();
    const restarted = await createHubFixture({ enableLocalEnv: false, config: { stateDir, identityDir, localEnvRoot } });
    const current = restarted.hub;
    const sent = vi.spyOn(current.envManager, "requestExternalAgent");
    const restored = await current.agentConfiguration.quickConnect({ ...base, commandId: "after-restart", runTest: true });
    expect(restored).toMatchObject({ enabled: true, clientId: cid });
    expect(restored.settings.blocks.roles.revision).toBe(revision);
    expect(sent).not.toHaveBeenCalled();
  });

  it("honors conflicting legacy commits without receipts, retired writes and asynchronous rejection", async () => {
    const { hub, requests, agent } = await fixture(true);
    const save = { clientId: base.clientId, commandId: "save", expectedRevision: 1 };
    const remove = { ...save, commandId: "remove", agentId: "legacy" };
    await hub.harness.commit(async tx => {
      const doc = await tx.doc(AgentConfigurationDoc);
      doc.commits["save:" + sha256Json([base.clientId, save.commandId])] = {
        clientId: base.clientId, fingerprint: sha256Json(save), expectedRevision: 1, draftId: "d", draftRevision: 1,
        role: { id: "legacy", label: "legacy", prompt: "existing", whenToUse: "legacy" },
      };
      doc.removals["remove:" + sha256Json([base.clientId, remove.commandId])] = {
        clientId: base.clientId, fingerprint: sha256Json(remove), expectedRevision: 1, agentId: remove.agentId,
      };
    }, BG);
    const before = await hub.harness.snapshot(AgentConfigurationDoc, BG);
    const conflict = { code: "agent_configuration_command_conflict" };
    await expect(agent.save({ ...save, expectedRevision: 2 })).rejects.toMatchObject(conflict);
    await expect(agent.remove({ ...remove, agentId: "different" })).rejects.toMatchObject(conflict);
    const retired = { code: "agent_preset_retired" };
    await expect(agent.save(save)).rejects.toMatchObject(retired);
    await expect(agent.remove(remove)).rejects.toMatchObject(retired);
    await expect(agent.prepare(null as never)).rejects.toMatchObject({ status: 400 });
    await expect(agent.updateDraft(undefined as never)).rejects.toMatchObject({ status: 400 });
    expect(requests).not.toHaveBeenCalled();
    expect(await hub.harness.snapshot(AgentConfigurationDoc, BG)).toEqual(before);
  });

  it("keeps historical outcomes but projects current settings for disabled preset saves and removals", async () => {
    const { hub, agent, requests, connect } = await fixture(true);
    const { settings } = await connect("source", false);
    const save = { clientId: base.clientId, expectedRevision: 1, commandId: "historical-save" };
    const remove = { ...save, agentId: "legacy", commandId: "historical-remove" };
    await hub.harness.commit(async tx => {
      const doc = await tx.doc(AgentConfigurationDoc);
      doc.receipts["save:" + sha256Json([base.clientId, save.commandId])] = {
        fingerprint: sha256Json(save), state: "complete", result: { agentId: remove.agentId, enabled: false, settings },
      };
      doc.receipts["remove:" + sha256Json([base.clientId, remove.commandId])] = {
        fingerprint: sha256Json(remove), state: "complete", result: { agentId: remove.agentId, removed: true, settings },
      };
    }, BG);
    await hub.removeExternalClient(cid);
    const before = await hub.harness.snapshot(AgentConfigurationDoc, BG);
    const sent = requests.mock.calls.length;
    const saved = await agent.save(save), removed = await agent.remove(remove);
    expect(saved.enabled).toBe(false);
    expect(removed.removed).toBe(true);
    for (const result of [saved, removed]) {
      expect(result.agentId).toBe(remove.agentId);
      expect(result.settings.externalClients?.[cid]).toBeUndefined();
      expect(result.settings.blocks.roles.revision).toBe(hub.getSettingsView().blocks.roles.revision);
    }
    expect(await hub.harness.snapshot(AgentConfigurationDoc, BG)).toEqual(before);
    expect(requests.mock.calls.length).toBe(sent);
  });

  it("invalidates every bound role and stale receipt on refresh, and rollback cannot resurrect proof", async () => {
    const { hub, agent, state, client, snapshot } = await fixture();
    await expect(agent.save({ clientId: base.clientId, expectedRevision: 1, commandId: "save-draft" })).rejects.toMatchObject({ code: "agent_preset_retired" });
    expect(await client()).toBeUndefined();
    assertPublic(await agent.quickConnect({ ...base, commandId: "connect", runTest: true }));
    expect(await client()).toMatchObject({ accountRef: A, verifiedAt: expect.any(Number) });
    // Seed pre-cutover aliases. No current operation may create or re-enable one.
    await hub.harness.commit(async tx => {
      const doc = await tx.doc(KuloSettingsDoc);
      const role = { ...P.defaultRolePresets().coder!, externalClientId: cid, external: bindingFromExternalClient(doc.externalClients![cid]!) };
      doc.roles = { [role.id]: role, alias: { ...role, id: "alias" } };
    }, BG);
    expect((await client())?.accountRef).toBe(A);
    await hub.verifyExternalClient(cid, { commandId: "same" });
    state.accountRef = B;
    const changedAccount = await hub.refreshExternalClientModels(cid);
    assertPublic(changedAccount);
    expect((await client())?.accountRef).toBe(B);
    expect((await client())?.verifiedAt).toBeUndefined();
    for (const r of Object.values((await snapshot()).roles)) {
      expect(r.enabled).toBe(false);
      expect(r.external?.verifiedAt).toBeUndefined();
    }
    await expect(hub.verifyExternalClient(cid, { commandId: "same" })).rejects.toThrow(/失效/);
    const rev = changedAccount.settings.globalRevision;
    const rolled = await hub.rollbackSettings(rev, rev);
    assertPublic(rolled);
    expect((await client())?.accountRef).toBeUndefined();
    expect((await client())?.verifiedAt).toBeUndefined();
    for (const r of Object.values((await snapshot()).roles)) expect(r.enabled).toBe(false);
    const fresh = await hub.verifyExternalClient(cid, { commandId: "new" });
    expect(fresh.enabledRoleIds).toEqual([]);
    const archived = Object.values((await snapshot()).roles);
    expect(archived).toHaveLength(2);
    expect(archived.every(r => r.enabled === false)).toBe(true);
    expect(await client()).toMatchObject({ accountRef: B, verifiedAt: expect.any(Number) });
  });

  it("rejects client-supplied references before contacting the device", async () => {
    const { api, requests, agent, hub } = await fixture();
    expect((await api.post("/api/external-clients/connect", { ...base, commandId: "spoof", accountRef: A })).status).toBe(400);
    for (const action of ["refresh", "verify"]) expect((await api.post(url + "/" + action, { accountRef: A })).status).toBe(400);
    await expect(agent.quickConnect({ ...base, commandId: "spoof", accountRef: A } as never)).rejects.toMatchObject({ status: 400 });
    const { value, revision } = hub.getSettingsView().blocks.roles;
    const r = Object.values(value)[0]!;
    await expect(hub.updateSettingsBlock("roles", revision, { ...value, [r.id]: { ...r, external: { ...base, accountRef: A } } })).rejects.toThrow(/账号/);
    expect(requests).not.toHaveBeenCalled();
  });

  it("does not upgrade a legacy verification on a refresh or trust non-Codex, malformed or anonymous probes", async () => {
    const { hub, agent, state, connect, client, snapshot } = await fixture();
    state.accountRef = undefined;
    expect((await connect("legacy")).enabled).toBe(true);
    state.accountRef = A;
    await hub.refreshExternalClientModels(cid);
    expect((await client())?.verifiedAt).toBeTypeOf("number");
    expect((await client())?.accountRef).toBeUndefined();
    await hub.verifyExternalClient(cid, { commandId: "attest" });
    expect((await client())?.accountRef).toBe(A);
    state.accountRef = A.toUpperCase();
    await hub.refreshExternalClientModels(cid);
    expect((await client())?.verifiedAt).toBeUndefined();
    expect((await client())?.accountRef).toBeUndefined();
    state.accountRef = B;
    state.authenticated = null;
    await connect("no-auth");
    expect((await client())?.accountRef).toBeUndefined();
    state.authenticated = true;
    const other = await agent.quickConnect({ ...base, kind: "antigravity", commandId: "other", runTest: true });
    expect((await snapshot()).externalClients?.[other.clientId]?.accountRef).toBeUndefined();
  });

  it("revokes a changed version or logout, including changes during a roundtrip", async () => {
    const { hub, state, connect, client } = await fixture();
    await connect("first");
    state.version = "v2";
    await hub.refreshExternalClientModels(cid);
    expect((await client())?.verifiedAt).toBeUndefined();
    await expect(connect("first")).rejects.toMatchObject({ code: "agent_settings_changed" });
    await hub.verifyExternalClient(cid, { commandId: "v2" });
    expect(await client()).toMatchObject({ accountRef: A, verifiedAt: expect.any(Number), version: "v2" });
    state.authenticated = false;
    await expect(hub.refreshExternalClientModels(cid)).rejects.toThrow(/失效/);
    expect((await client())?.verifiedAt).toBeUndefined();
    state.authenticated = true;
    await connect("restore");
    state.onRun = () => { state.accountRef = B; };
    await expect(hub.verifyExternalClient(cid, { commandId: "drift" })).rejects.toThrow(/期间账号/);
    expect((await client())?.verifiedAt).toBeUndefined();
  });

  it("rejects an old probe result that finishes after a new connection has committed", async () => {
    const { hub, state, connect, client } = await fixture();
    await connect("first");
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    state.onProbe = async () => {
      state.onProbe = undefined;
      started.resolve();
      await resume.promise;
    };
    const refresh = hub.refreshExternalClientModels(cid);
    await started.promise;
    state.accountRef = B;
    try { await connect("reconnect"); }
    finally { resume.resolve(); }
    await expect(refresh).rejects.toThrow(/变动/);
    expect(await client()).toMatchObject({ accountRef: B, verifiedAt: expect.any(Number) });
  });
});
