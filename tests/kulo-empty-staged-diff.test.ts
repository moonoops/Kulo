import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ExternalAgentRun, TicketRecord } from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { workerRelayKey } from "../packages/hub/src/scheduler-relay.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { cloneDurable, sha256Hex } from "../packages/hub/src/ticket-card-view.js";
import { createCodexHubFixture } from "./helpers/acp-harness.js";
import { waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const empty = {
  digest: sha256Hex(""), hasChanges: false, added: [], modified: [], deleted: [], conflictFiles: [],
  unifiedPreview: "", truncated: false,
};

async function completedStagedTask(discardFails = false) {
  let staged = "";
  const { fx: { hub, localEnvRoot }, project, service, member } = await createCodexHubFixture({
    useFxRoot: true,
    roleId: "empty-stage", projName: "Empty stage", files: { "note.txt": "unchanged\n" },
    onReq: async (req, next) => {
      if (discardFails && req.operation === "close" && req.discardStaged) throw new Error("Cleanup interrupted");
      return next();
    },
    onCodexTurn: (_params, pipe, { acp }) => {
      staged = pipe.options.cwd;
      pipe.emit({ method: "item/agentMessage/delta", params: { threadId: acp.latestThreadId, delta: "No edits." } });
      acp.completeCodexTurn("completed");
    },
  });
  const topic = await hub.createTopic("Staged review", ctx, project.id);
  const { id } = await hub.dispatchTicket({
    commandId: "empty-stage-1", title: "Review", goal: "Inspect note.txt", scope: "note.txt", memberId: member.id,
    originConversationId: topic.conversationId, projectId: project.id, workspaceMode: "staged",
  });
  const ticket = await waitFor(async () => {
    const t = (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];
    return t?.status === "ready" && !t.cleanupPending && t.finalRelay?.state === "submitted" && t;
  }, { timeoutMs: 10_000, diagnose: async () => {
    const t = (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];
    return { status: t?.status, pending: t?.cleanupPending, relay: t?.finalRelay?.state, reason: t?.waiting?.reason,
      ran: Boolean(staged), report: t?.latestReport?.summary };
  } });
  expect(ticket.memberExecution?.memberId).toBe(member.id);
  expect(staged).toBe(path.join(localEnvRoot, "scratch", id, "staged"));
  expect(fs.existsSync(staged)).toBe(discardFails);
  expect(ticket.externalExecution?.stagedCwd).toBeUndefined();
  expect(ticket.externalExecution?.stagedDiff).toEqual(empty);
  const replace = (change: (t: TicketRecord) => void) => hub.harness.commit(async tx => {
    const live = cloneDurable(ticket);
    change(live);
    // Keep the report internally consistent so the tests also exercise diff-specific guards.
    if (live.finalRelay) live.finalRelay.key = workerRelayKey(live);
    (await tx.doc(KuloStateDoc)).tickets[id] = live;
  }, ctx);
  return { hub, id, ticket, service, staged, replace };
}

it("returns the verified empty result after automatic cleanup of a staged external run", async () => {
  const { hub, id, service, replace } = await completedStagedTask();
  await expect(service.request({ operation: "diff", taskId: id })).rejects.toThrow("Staged workspace unavailable");
  await expect(hub.inspectStagedDiff(id)).resolves.toEqual({ ...empty, diff: "" });
  // Relay callbacks can inspect the committed result before the scheduler clears its legacy flag.
  await replace(t => { t.finalRelayPending = true; });
  await expect(hub.inspectStagedDiff(id)).resolves.toEqual({ ...empty, diff: "" });
  await replace(t => { t.finalRelay!.state = "inline"; t.deliveryClaim = "claimed_inline"; t.finalRelayPending = true; });
  await expect(hub.inspectStagedDiff(id)).resolves.toEqual({ ...empty, diff: "" });
});

it("reads the live diff when cleanup failed even though the scheduler cleared stagedCwd", async () => {
  const { hub, id, staged } = await completedStagedTask(true);
  fs.writeFileSync(path.join(staged, "note.txt"), "late change\n");
  expect(await hub.inspectStagedDiff(id)).toMatchObject({ hasChanges: true, modified: ["note.txt"] });
});

it("never synthesizes a path diff or hides unrelated Env failures", async () => {
  const { hub, id, service } = await completedStagedTask();
  await expect(hub.inspectStagedDiff(id, "note.txt")).rejects.toThrow("Staged workspace unavailable");
  const req = vi.spyOn(service, "request");
  req.mockRejectedValueOnce(new Error("Staged workspace unavailable: access denied"));
  await expect(hub.inspectStagedDiff(id)).rejects.toThrow("access denied");
  req.mockRejectedValueOnce(new Error("No staged workspace"));
  await expect(hub.inspectStagedDiff(id)).rejects.toThrow("No staged workspace");
  expect(req).toHaveBeenCalledTimes(2);
});

it("retains offline, pending relay and already applied checks before reading the workspace", async () => {
  const { hub, id, service, replace } = await completedStagedTask();
  const req = vi.spyOn(service, "request");
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockReturnValueOnce(undefined);
  await expect(hub.inspectStagedDiff(id)).rejects.toMatchObject({ code: "device_offline" });
  await replace(t => { t.finalRelay!.state = "pending"; });
  await expect(hub.inspectStagedDiff(id)).rejects.toMatchObject({ code: "ticket_scope_denied" });
  await replace(t => { t.externalExecution!.stagedAppliedAt = 1; });
  await expect(hub.inspectStagedDiff(id)).rejects.toMatchObject({ code: "staged_already_applied" });
  expect(req).not.toHaveBeenCalled();
});

it("requires a settled, current, empty staged receipt before consulting the run", async () => {
  const { hub, id, service, replace, staged } = await completedStagedTask();
  const req = vi.spyOn(service, "request");
  const cases: Array<(t: TicketRecord) => void> = [
    t => { t.externalExecution!.stagedCwd = staged; },
    t => { delete t.externalExecution!.stagedDiff; },
    t => { delete t.externalExecution!.stagedDiff!.digest; },
    t => { t.externalExecution!.stagedDiff!.digest = "a".repeat(64); },
    t => { t.externalExecution!.stagedDiff!.hasChanges = true; },
    t => { t.externalExecution!.stagedDiff!.modeChanged = ["note.txt"]; },
    t => { t.externalExecution!.stagedDiff!.emptyDirsAdded = ["empty"]; },
    t => { t.externalExecution!.stagedDiff!.conflictFiles = ["note.txt"]; },
    t => { t.externalExecution!.stagedDiff!.unifiedPreview = "changed"; },
    t => { t.externalExecution!.stagedDiff!.truncated = true; },
    t => { t.externalExecution!.uncertainReason = "timeout"; },
    t => { t.cleanupPending = true; },
    t => { t.status = "failed"; },
    t => { t.runEpoch++; t.finalRelay!.runEpoch++; },
    t => { delete t.finalRelay; },
  ];
  for (const change of cases) {
    await replace(change);
    await expect(hub.inspectStagedDiff(id)).rejects.toThrow("Staged workspace unavailable");
  }
  expect(req.mock.calls.every(([q]) => q.operation === "diff")).toBe(true);
});

it("checks the actual Env receipt, including epoch and quiescence, before accepting a cleared workspace", async () => {
  const { hub, id, service } = await completedStagedTask();
  const request = service.request.bind(service);
  let change: (r: ExternalAgentRun) => void;
  vi.spyOn(service, "request").mockImplementation(async req => {
    const result = await request(req);
    if (req.operation === "inspect" && result.type === "run") change(result.run);
    return result;
  });
  const cases: Array<(r: ExternalAgentRun) => void> = [
    r => { r.taskId = "other"; }, r => { r.id = "other"; }, r => { r.runEpoch--; },
    r => { r.kind = "antigravity"; }, r => { r.state = "failed"; }, r => { r.quiescent = false; },
    r => { r.sessionId = "different"; }, r => { delete r.stagedCwd; }, r => { r.uncertainReason = "disconnect"; },
    r => { delete r.stagedDiff; }, r => { r.stagedDiff!.added.push("other.txt"); },
    r => { r.stagedDiff!.hasChanges = true; }, r => { r.error = "verification failed"; },
  ];
  for (change of cases) await expect(hub.inspectStagedDiff(id)).rejects.toThrow();
});

it.each(["diff", "inspect"])("detects a changed grant during %s before any subsequent reads", async operation => {
  const { hub, id, service, replace } = await completedStagedTask();
  const request = service.request.bind(service);
  const spy = vi.spyOn(service, "request").mockImplementation(async req => {
    if (req.operation === operation) await replace(t => { t.grantRevision!++; });
    return request(req);
  });
  await expect(hub.inspectStagedDiff(id)).rejects.toMatchObject({ code: "ticket_scope_denied" });
  expect(spy.mock.calls.map(([req]) => req.operation)).toEqual(operation === "diff" ? ["diff"] : ["diff", "inspect"]);
  spy.mockClear();
  await expect(hub.inspectStagedDiff(id)).rejects.toMatchObject({ code: "ticket_scope_denied" });
  expect(spy).not.toHaveBeenCalled();
});

it("checks the latest cleanup status again before returning an empty diff", async () => {
  const { hub, id, service, replace } = await completedStagedTask();
  const request = service.request.bind(service);
  vi.spyOn(service, "request").mockImplementation(async req => {
    const result = await request(req);
    if (req.operation === "inspect") await replace(t => { t.cleanupPending = true; });
    return result;
  });
  await expect(hub.inspectStagedDiff(id)).rejects.toThrow("Staged workspace unavailable");
});
