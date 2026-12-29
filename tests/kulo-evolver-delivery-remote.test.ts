import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { HUB_REMOTE_ENV_ID } from "@kulo/protocol";
import { expect, it, vi } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture } from "./helpers/hub-harness.js";

it("only stages the active run's external attachment, even if a previous result arrives last", async () => {
  const fixture = await createHubFixture({ enableLocalEnv: false });
  const { hub } = fixture;
  const binding = { kind: "a2a", envId: HUB_REMOTE_ENV_ID, executionPlane: "hub" } as const;
  try {
    const taskId = "T-0001";
    await hub.harness.commit(async tx => {
      const state = await tx.doc(KuloStateDoc);
      const worker = await tx.createConversation({ ownership: { kind: "ownerless" } });
      state.tickets[taskId] = {
        id: taskId, title: "reports", commandId: "reports", goal: "reports", scope: "reports", role: "reporter",
        envId: binding.envId, workspaceDir: "", status: "running", runEpoch: 2,
        createdAt: 1, updatedAt: 2, workerConversationId: +worker.id, originTopicId: "root",
        originConversationId: +hub.rootConversation.id, externalExecution: { binding, runId: "current" },
      };
    }, BG);
    hub.remoteAgents.registerDriver({
      kind: "a2a", plane: "hub", probe: async () => { throw new Error("unexpected probe"); },
      poll: async () => { throw new Error("unexpected poll"); },
      start: async ({ runId }) => ({
        externalTaskId: runId, state: "completed", artifacts: [{ name: runId + ".txt", text: runId }],
      }),
    });
    const bind = vi.spyOn(hub.uploads, "bindAttachments");
    const send = (requestId: string, runEpoch: number) => hub.remoteAgents.request({
      operation: "run", binding, taskId, runEpoch, requestId, prompt: "report", cwd: "/remote",
      readOnly: true, allowSubagents: false, timeoutMs: 5_000,
    });
    await send("current", 2);
    expect(bind).toHaveBeenCalled();
    bind.mockClear();
    await send("earlier", 1);
    await send("other", 2);
    const state = await hub.harness.snapshot(KuloStateDoc, BG);
    expect(state?.workerArtifacts?.[taskId]?.map(a => a.name)).toEqual(["current.txt"]);
    expect(bind).not.toHaveBeenCalled();
  } finally { await fixture.close(); }
});
