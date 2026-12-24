import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { saveClientMember } from "./helpers/fixture-member.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { mockChatClient, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { waitFor } from "./helpers/temp-env.js";

async function quotaWorker(resume: boolean, firstRun: "partial" | "preflight" | "active" = "partial") {
  const client = mockChatClient("acp");
  client.models.push({ id: "alternative", name: "Alternative" });
  client.capabilities!.resume = resume;
  const { hub } = await createHubFixture({ enableLocalEnv: true, config: { roles: {} }, fallback: "ok" });
  const member = await saveClientMember(hub, "Coder", client);
  const sessions: (string | undefined)[] = [];
  const worker = installMockExternalWorker(hub, {
    confirmSelectedModel: true,
    onRun: ({ req, run, emitText, finish }) => {
      sessions.push(req.sessionId);
      if (run.runEpoch === 1) {
        if (firstRun === "active") return;
        if (firstRun === "preflight") delete run.sessionId;
        else emitText("Partial result");
        return finish("failed", "429 insufficient_quota");
      }
      emitText("Finished");
      finish();
    },
  });
  const { id } = await hub.dispatchTicket({
    commandId: "dispatch", memberId: member.id, title: "Inspect", goal: "Inspect code", scope: "Read README only", acceptance: "Report evidence",
  });
  const ticket = async () => (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[id]!;
  const initial = await waitFor(async () => {
    const t = await ticket();
    if (firstRun === "active") return t.status === "running" && t.externalExecution?.sessionId ? t : undefined;
    return t.status === "waiting" && t.waiting?.reason === "quota" && !t.activeTaskId ? t : undefined;
  });
  expect(initial.memberExecution).toMatchObject({ memberId: member.id, mode: "delegated" });
  return { id, hub, ticket, initial, sessions, worker };
}

it("does not silently replay a quota-paused job in a fresh session", async () => {
  const { id, hub, ticket, initial, sessions } = await quotaWorker(false);
  expect(initial.externalExecution?.sessionId).toBeTruthy();
  await expect(hub.resumeTicketWithOverride(id, { commandId: "retry" }, ctx))
    .rejects.toMatchObject({ status: 409, code: "worker_session_resume_unsupported" });
  await expect(hub.resumeTicketWithOverride(id, { commandId: "switch", modelId: "alternative" }, ctx))
    .rejects.toMatchObject({ status: 409, code: "member_binding_conflict" });
  await expect(hub.steerTicket({ ticketId: id, commandId: "follow-up", text: "Continue" }))
    .rejects.toMatchObject({ status: 409, code: "worker_session_resume_unsupported" });
  const after = await ticket();
  expect(after).toMatchObject({ runEpoch: 1, status: "waiting", quotaPause: initial.quotaPause });
  expect(after.externalExecution?.modelId).toBe(initial.externalExecution?.modelId);
  expect((await hub.inspectTicketDetail(id)).ticket.handoff?.actions).not.toContain("answer");
  expect(sessions).toEqual([undefined]);
});

it.each(["partial", "preflight"] as const)("allows a safe quota retry after %s", async first => {
  const { id, hub, ticket, initial, sessions } = await quotaWorker(first === "partial", first);
  expect(Boolean(initial.externalExecution?.sessionId)).toBe(first === "partial");
  expect((await hub.resumeTicketWithOverride(id, { commandId: "retry" }, ctx)).resumed).toBe(true);
  await waitFor(async () => (await ticket()).status === "ready");
  expect(sessions).toEqual([undefined, initial.externalExecution?.sessionId]);
});

it("rejects an unsupported override before interrupting a running worker", async () => {
  const { id, hub, ticket, initial, sessions, worker } = await quotaWorker(false, "active");
  await hub.harness.commit(async tx => {
    const live = (await tx.doc(KuloStateDoc)).tickets[id]!;
    live.runHealthStuck = { kind: "doom_loop", reason: "stuck", at: Date.now() };
  }, ctx);
  await expect(hub.resumeTicketWithOverride(id, { commandId: "switch", modelId: "alternative" }, ctx))
    .rejects.toMatchObject({ status: 409, code: "member_binding_conflict" });
  await expect(hub.resumeTicketWithOverride(id, { commandId: "retry" }, ctx))
    .rejects.toMatchObject({ status: 409, code: "worker_session_resume_unsupported" });
  expect(await ticket()).toMatchObject({ runEpoch: 1, status: "running", activeTaskId: initial.activeTaskId });
  expect(worker.runs.get(initial.externalExecution!.runId!)?.state).toBe("running");
  expect(sessions).toEqual([undefined]);
});
