import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ExternalAgentRun, ExternalClientConnection, TopicAssistant } from "@kulo/protocol";
import type { KuloHub } from "../../packages/hub/src/hub.js";
import { KuloSettingsDoc } from "../../packages/hub/src/settings.js";
import { digest, models } from "./contracts.js";
import type { Recorder } from "./recordings.js";

/** Replace the Env transport only. The Hub still checks membership, admits the run, validates the report and relays it. */
export async function recordedExternal(hub: KuloHub, recorder: Recorder, root: string): Promise<TopicAssistant> {
  const client: ExternalClientConnection = {
    id: "opencode:local", label: "Replay", kind: "opencode", envId: hub.envManager.localEnvId,
    executable: path.join(root, "disabled-client"), verifiedAt: Date.now(), updatedAt: Date.now(), version: "1.0.0",
    models: [{ id: models.external, name: "Recorded", isDefault: true, effortCapability: "supported", efforts: ["high"] }],
    capabilities: { mainBrain: true, resume: true, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" },
  };
  const runs = new Map<string, ExternalAgentRun>();
  hub.envManager.requestExternalAgent = async (envId, req) => {
    if (req.operation === "quota") return { type: "quota", quota: { kind: client.kind, status: "unavailable", source: "live", fetchedAt: Date.now(), windows: [] } };
    if (req.operation === "inspect" || req.operation === "close" || req.operation === "cancel") {
      const run = runs.get(req.runId);
      if (!run) throw new Error("Unknown replay run");
      return { type: "run", run: structuredClone(run) };
    }
    if (req.operation !== "run" || req.binding.kind !== client.kind || req.mainBrain || envId !== client.envId) {
      throw new Error("Unexpected external operation");
    }
    const prior = runs.get(req.requestId);
    if (prior) return { type: "run", run: structuredClone(prior) };
    const run: ExternalAgentRun = {
      id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
      confirmedModelId: recorder.task.fault === "wrong-model" ? "unrequested" : req.modelId,
      state: "running", text: "", permissions: [], events: [], nextSequence: 1, quiescent: false,
    };
    runs.set(run.id, run);
    recorder.call("worker", "acp:" + run.kind + "/" + run.confirmedModelId, req.prompt);
    const reply = recorder.workerReply(req.prompt);
    const input = recorder.task.input;
    if (input.kind !== "delivery") throw new Error("Unexpected external case");
    const files = [];
    if (reply.body !== undefined && recorder.task.fault !== "missing-file") {
      const workspace = fs.realpathSync(root) + path.sep;
      if (!path.resolve(req.cwd).startsWith(workspace)) throw new Error("Workspace escaped isolation");
      fs.mkdirSync(req.cwd, { recursive: true, mode: 0o700 });
      const cwd = fs.realpathSync(req.cwd);
      if (!cwd.startsWith(fs.realpathSync(root) + path.sep)) throw new Error("Workspace escaped isolation");
      fs.writeFileSync(path.join(cwd, input.file), reply.body, { flag: "wx", mode: 0o600 });
      files.push({ path: input.file });
    }
    const name = "kulo_task_report";
    const report = hub._rt.externalRuntime.createToolHandler();
    void report({ envId, runId: run.id, taskId: run.taskId, runEpoch: run.runEpoch, name,
      args: { state: "ready", summary: reply.summary, files } }).then(result => {
      recorder.evidence.tools.push({ name, ok: true, resultHash: digest(JSON.stringify(result) ?? "") });
      run.text = reply.summary;
      run.state = "completed";
      run.quiescent = true;
    }, () => {
      recorder.evidence.tools.push({ name, ok: false, resultHash: digest("denied") });
      run.state = "failed";
      run.quiescent = true;
      run.error = "External report rejected";
    });
    return { type: "run", run: structuredClone(run) };
  };
  await hub.harness.commit(async tx => {
    const settings = await tx.doc(KuloSettingsDoc);
    settings.externalClients = { ...settings.externalClients, [client.id]: client };
    settings.globalRevision++;
  }, BG);
  await hub.refreshLiveSettings(BG);
  return { defaultModel: "", thinkingLevel: "high",
    mainBrain: { provider: "acp:opencode", clientId: client.id, modelId: models.external, thinkingLevel: "high" } };
}
