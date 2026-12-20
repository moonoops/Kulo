import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { AgentConfigurationDoc } from "../packages/hub/src/agent-configuration.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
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

async function fixture() {
  const fx = await createHubFixture({ http: true, enableLocalEnv: false });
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
  const draft = async () => {
    const start = await agent.prepare(base);
    const checked = await agent.probe(base.clientId, start.revision);
    assertPublic(checked);
    const verified = await agent.verify({ clientId: base.clientId, commandId: "verify-draft", expectedRevision: checked.revision, runTest: true });
    assertPublic(verified);
    return { clientId: base.clientId, expectedRevision: verified.revision, commandId: "save-draft" };
  };
  return { fx, hub, agent, api: fx.api!, state, requests, connect, client, snapshot, draft };
}

describe("Codex device account attestation", () => {
  it("keeps evidence in durable and live settings across restart, out of public settings, receipts, scans and model context", async () => {
    const { fx, hub, agent, api, connect, client, snapshot } = await fixture();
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
  });

  it("rechecks drafts at save and refuses a changed account without writing the old one", async () => {
    const { hub, agent, state, draft, client } = await fixture();
    const save = await draft();
    assertPublic(await agent.workspace(base.clientId));
    assertPublic(await agent.prepare(base));
    expect((await hub.harness.snapshot(AgentConfigurationDoc, BG))?.drafts.win?.detection?.accountRef).toBe(A);
    state.accountRef = B;
    await expect(agent.save(save)).rejects.toMatchObject({ code: "agent_account_changed" });
    expect(await client()).toBeUndefined();
  });

  it("invalidates every bound role and stale receipt on refresh, and rollback cannot resurrect proof", async () => {
    const { hub, agent, state, draft, client, snapshot } = await fixture();
    const saved = await agent.save(await draft());
    assertPublic(saved);
    expect(await client()).toMatchObject({ accountRef: A, verifiedAt: expect.any(Number) });
    const { value, revision } = saved.settings.blocks.roles;
    const role = value[saved.agentId]!;
    const changed = await hub.updateSettingsBlock("roles", revision, { [role.id]: role, alias: { ...role, id: "alias" } });
    assertPublic(changed);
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
    expect(fresh.enabledRoleIds.sort()).toEqual([role.id, "alias"].sort());
    expect(await client()).toMatchObject({ accountRef: B, verifiedAt: expect.any(Number) });
  });

  it("rejects client-supplied references before contacting the device", async () => {
    const { api, requests, agent, hub } = await fixture();
    expect((await api.post("/api/external-clients/connect", { ...base, commandId: "spoof", accountRef: A })).status).toBe(400);
    for (const action of ["refresh", "verify"]) expect((await api.post(url + "/" + action, { accountRef: A })).status).toBe(400);
    const start = await agent.prepare(base);
    await expect(agent.updateDraft({ clientId: base.clientId, expectedRevision: start.revision, patch: { accountRef: A } as never })).rejects.toMatchObject({ status: 400 });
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
