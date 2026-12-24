import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { KuloHub } from "@kulo/hub";
import type { ExternalClientConnection } from "@kulo/protocol";
import { KuloSettingsDoc } from "../../packages/hub/src/settings.js";
import { KuloStateDoc } from "../../packages/hub/src/state.js";
import { mockChatClient } from "./mock-external-worker.js";

/** Match the task-specific directory returned by Env's ACP workspace preparation. */
export async function fixtureStagedDir(hub: KuloHub, taskId: string) {
  const task = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[taskId];
  if (!task?.scratchDir || !task.projectId || task.externalExecution?.workspaceMode !== "staged") {
    throw new Error("A staged fixture requires an authorized project and its own scratch directory.");
  }
  const dir = join(task.scratchDir, "staged");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Real collaboration member backed by a synthetic ACP connection. Install a mock before dispatch. */
export async function saveFixtureMember(hub: KuloHub, name = "Coder", kind: Parameters<typeof mockChatClient>[0] = "opencode", envId = "local") {
  const client = mockChatClient(kind, envId);
  return saveClientMember(hub, name, client);
}

export async function saveClientMember(hub: KuloHub, name: string, client: ExternalClientConnection, modelId = client.models[0]!.id) {
  await hub.harness.commit(async tx => {
    const cfg = await tx.doc(KuloSettingsDoc);
    cfg.externalClients ??= {};
    cfg.externalClients[client.id] = client;
  }, BG);
  await hub._applyLiveSettings((await hub.harness.snapshot(KuloSettingsDoc, BG))!, BG);
  return hub.collaboration.saveAgent({
    name, instructions: "Review the assigned files and verify changes.", memory: "",
    assistant: { defaultModel: "", thinkingLevel: "high", mainBrain: {
      provider: `acp:${client.kind}`, clientId: client.id, modelId, thinkingLevel: "high",
    } },
  });
}
