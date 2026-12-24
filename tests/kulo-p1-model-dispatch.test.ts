import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { evaluateTicketAgentBlock, resolveAgentDispatch } from "../packages/hub/src/agent-routing.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { mockChatClient, defaultMockExternalRole } from "./helpers/mock-external-worker.js";
import { waitFor } from "./helpers/temp-env.js";
import { toTicketCardView } from "../packages/hub/src/ticket-card-view.js";

const exact = "astra-2", version = "1.2.3", accountRef = "f".repeat(64), capability = P.EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY;
const modelRequirement = { modelId: exact, version, accountRef };
const args = { commandId: "dispatch", title: "Inspect", goal: "Inspect", scope: "*", modelId: exact, role: "worker" };
type Request = Extract<P.ExternalAgentRequest, { operation: "run" }>;
afterEach(() => vi.restoreAllMocks());

function directory() {
  const client = mockChatClient();
  client.version = version;
  client.accountRef = accountRef;
  client.models.push({ id: exact, name: "Astra", efforts: ["medium"], effortCapability: "supported" });
  const role = defaultMockExternalRole({ id: "worker", readOnly: true });
  role.external!.version = version;
  delete role.modelId;
  return { client, role, roles: { [role.id]: role }, externalClients: { [client.id]: client } };
}

async function fixture(opts: { fixed?: string; direct?: boolean; old?: boolean; ambiguous?: boolean } = {}) {
  const { client, role, roles, externalClients } = directory();
  if (opts.fixed) role.modelId = opts.fixed;
  if (opts.direct) delete roles.worker;
  if (opts.ambiguous) roles.other = { ...role, id: "other", readOnly: false };
  const { hub } = await createHubFixture({ enableLocalEnv: true, config: { roles }, fallback: "ok" });
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(KuloSettingsDoc);
    doc.roles = roles;
    doc.externalClients = externalClients;
  }, ctx);
  await hub.refreshLiveSettings(ctx);
  const envs = hub.envManager;
  const withCap = (e: P.EnvNodeDescriptor) => ({ ...e, capabilities: [
    ...e.capabilities.filter((c) => c !== capability), ...(opts.old ? [] : [capability]),
  ] });
  const list = envs.listEnvs.bind(envs), descriptor = envs.getEnvDescriptor.bind(envs);
  vi.spyOn(envs, "listEnvs").mockImplementation(() => list().map(withCap));
  vi.spyOn(envs, "getEnvDescriptor").mockImplementation((id) => { const e = descriptor(id); return e && withCap(e); });
  const requests: Request[] = [];
  const run = (req: Request, state: P.ExternalAgentRun["state"]): P.ExternalAgentRun => ({
    id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind, state, permissions: [], events: [],
    text: state === "completed" ? "checked" : "", nextSequence: 1, ...(state === "completed" && { confirmedModelId: exact, quiescent: true }),
  });
  const request = vi.spyOn(envs, "requestExternalAgent").mockImplementation(async (_, r) => {
    if (r.operation === "run") {
      requests.push(r);
      return { type: "run", run: run(r, "starting") };
    }
    if (r.operation === "inspect" || r.operation === "cancel") return { type: "run", run: run(requests.at(-1)!, "completed") };
    throw new Error("unexpected request");
  });
  const ticket = async (id: string) => (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[id]!;
  const member = await hub.collaboration.saveAgent({ name: "Worker", instructions: "Review only.", memory: "",
    assistant: { defaultModel: "", thinkingLevel: "medium", mainBrain: {
      provider: "acp:codex", clientId: client.id, modelId: exact, thinkingLevel: "medium",
    } },
  });
  const job = { commandId: args.commandId, title: args.title, goal: args.goal, scope: args.scope, memberId: member.id, workspaceMode: "read_only" as const };
  return { hub, request, ticket, requests, role, client, run, job };
}

it("records the exact request, resolved model and native confirmation separately, without leaking the account", async () => {
  const f = await fixture();
  const card = await f.hub.dispatchTicket(f.job);
  await waitFor(async () => (await f.ticket(card.id)).status === "ready");
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({ modelId: exact, modelRequirement, readOnly: true });
  expect((await f.ticket(card.id)).externalExecution).toMatchObject({ modelId: exact, modelRequirement, confirmedModelId: exact, configuredModelId: exact });
  expect(card.role).toBe(f.job.memberId);
  expect(card.requestedModelId).toBe(exact);
  expect(card.externalModelId).toBeUndefined();
  expect(toTicketCardView(await f.ticket(card.id), {})).toMatchObject({ requestedModelId: exact, externalModelId: exact });
  const detail = await f.hub.inspectTicketDetail(card.id);
  expect(detail.ticket.externalExecution).toMatchObject({ requestedModelId: exact, modelId: exact, confirmedModelId: exact });
  expect(detail.ticket.externalExecution?.modelRequirement).toBeUndefined();
  expect(JSON.stringify(detail)).not.toContain(accountRef);
  expect(JSON.stringify(f.hub.getCurrentTicketBoard())).not.toContain(accountRef);
});

it("refuses ambiguous, unknown, noncanonical, conflicting or unaddressed models before creating a ticket", async () => {
  const f = await fixture();
  for (const p of [{ role: undefined }, { modelId: "" }, { modelId: "Astra" }, { modelId: exact.toUpperCase() }, { modelId: " " + exact }, { modelOverride: exact }]) {
    await expect(f.hub.dispatchTicket({ ...args, ...p })).rejects.toThrow();
  }
  expect(f.hub.getCurrentTicketBoard().tickets).toHaveLength(0);
  expect(f.request).not.toHaveBeenCalled();
});

it.each([{ old: true }, { fixed: "mock-model-default" }, { ambiguous: true }])("never bypasses the client or its configured role via a direct alias %o", async (opts) => {
  const f = await fixture(opts);
  for (const role of [P.directExternalClientRoleId(f.client.id), f.client.id]) {
    await expect(f.hub.dispatchTicket({ ...args, role })).rejects.toThrow();
  }
  expect(f.request).not.toHaveBeenCalled();
});

it("refuses a node that cannot confirm the chosen member model without falling back to a legacy default", async () => {
  const f = await fixture({ old: true });
  await expect(f.hub.dispatchTicket(f.job)).rejects.toMatchObject({ code: "external_model_upgrade_required" });
  expect(f.request).not.toHaveBeenCalled();
  expect(f.hub.getCurrentTicketBoard().tickets).toHaveLength(0);
});

it("does not switch isolated main-brain clients behind an explicit binding", () => {
  const { client, externalClients } = directory();
  expect(() => resolveAgentDispatch({
    roles: {}, externalClients, mainBrain: { provider: P.mainBrainProviderId(client.kind), clientId: "removed", posture: "isolated_brain" },
    onlineEnvIds: new Set([client.envId]),
  })).toThrow();
});

it("supports a verified direct client without roles and rejects changing the model on replay", async () => {
  const f = await fixture({ direct: true });
  const role = P.directExternalClientRoleId(f.client.id);
  const card = await f.hub.dispatchTicket(f.job);
  await waitFor(async () => (await f.ticket(card.id)).status === "ready");
  expect(f.requests[0]).toMatchObject({ modelRequirement, modelId: exact });
  await expect(f.hub.dispatchTicket({ ...f.job, role, modelId: "mock-model-default" })).rejects.toMatchObject({ code: "dispatch_command_conflict" });
  await expect(f.hub.dispatchTicket({ ...args, role, modelId: undefined })).rejects.toMatchObject({ code: "dispatch_command_conflict" });
  expect(f.requests).toHaveLength(1);
});

it.each(["missing proof", "wrong proof", "stale account", "new version", "old node"])(
  "discards untrusted results and cancels without redispatch on %s", async (reason) => {
    const f = await fixture();
    const marker = "PRIVATE_WRONG_MODEL_BODY";
    const cancels: string[] = [];
    f.request.mockImplementation(async (_, req) => {
      if (req.operation === "run") {
        f.requests.push(req);
        return { type: "run", run: f.run(req, "starting") };
      }
      const run = f.run(f.requests[0]!, "completed");
      if (req.operation === "cancel") { cancels.push(req.runId); return { type: "run", run }; }
      if (req.operation === "close") return { type: "run", run };
      if (req.operation !== "inspect") throw new Error("unexpected");
      if (reason === "missing proof") delete run.confirmedModelId;
      if (reason === "wrong proof") run.confirmedModelId = "another";
      if (reason === "stale account" || reason === "new version") await f.hub.harness.commit(async (tx) => {
        const c = (await tx.doc(KuloSettingsDoc)).externalClients![f.client.id]!;
        if (reason === "new version") c.version = "2.0";
        else c.accountRef = "a".repeat(64);
      }, ctx);
      if (reason === "old node") {
        const d = f.hub.envManager.getEnvDescriptor("local")!;
        vi.mocked(f.hub.envManager.getEnvDescriptor).mockReturnValue({ ...d, capabilities: [] });
      }
      run.text = marker;
      run.events.push({ sequence: 1, at: Date.now(), type: "message", text: marker });
      return { type: "run", run };
    });
    const card = await f.hub.dispatchTicket(f.job);
    await waitFor(async () => (await f.ticket(card.id)).latestReport?.state === "blocked" && cancels.length > 0);
    expect(f.requests).toHaveLength(1);
    expect(cancels).toEqual([f.requests[0]!.requestId]);
    const t = await f.ticket(card.id);
    expect(t.externalExecution?.confirmedModelId).toBeUndefined();
    expect(toTicketCardView(t, {}).externalModelId).toBeUndefined();
    expect(JSON.stringify(t)).not.toContain(marker);
    expect(JSON.stringify(await f.hub.inspectTicketDetail(card.id))).not.toContain(marker);
  },
);

it("ignores role changes and rejects account and verification drift on recovery", async () => {
  const f = await fixture();
  const card = await f.hub.dispatchTicket(f.job);
  await waitFor(async () => (await f.ticket(card.id)).status === "ready");
  const ticket = await f.ticket(card.id);
  const current = (c: Partial<P.ExternalClientConnection>, r: Partial<P.RolePreset> = {}) => evaluateTicketAgentBlock(
    ticket, { worker: { ...f.role, ...r } }, { [f.client.id]: { ...f.client, ...c } },
  );
  expect(current({})).toBeUndefined();
  for (const change of [{ accountRef: "c".repeat(64) }, { accountRef: undefined }, { verifiedAt: undefined }, { envId: "other" },
    { version: "other" }, { executable: "/wrong" }, { agentRef: "other" }, { models: [] }]) expect(current(change)).toBeTruthy();
  expect(current({}, { modelId: "different" })).toBeUndefined();
  await f.hub.harness.commit(async (tx) => {
    (await tx.doc(KuloSettingsDoc)).externalClients![f.client.id]!.accountRef = "d".repeat(64);
  }, ctx);
  await expect(f.hub.steerTicket({ ticketId: card.id, commandId: "steer", text: "next" })).rejects.toMatchObject({ code: "member_binding_changed" });
  expect(f.requests).toHaveLength(1);
});

it("rejects an override of the exact model while paused for quota", async () => {
  const f = await fixture();
  const card = await f.hub.dispatchTicket(f.job);
  await waitFor(async () => (await f.ticket(card.id)).finalRelay?.state === "submitted");
  await f.hub.harness.commit(async (tx) => {
    const t = (await tx.doc(KuloStateDoc)).tickets[card.id]!;
    t.status = "waiting";
    t.waiting = { reason: "quota", detail: "quota", since: Date.now() };
  }, ctx);
  await expect(f.hub.resumeTicketWithOverride(card.id, { modelId: "mock-model-default" })).rejects.toMatchObject({ code: "member_binding_conflict" });
  expect(f.requests).toHaveLength(1);
});
