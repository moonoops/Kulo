import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type * as P from "@kulo/protocol";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

const kind = "antigravity";
const provider = "acp:antigravity";
const modelId = "neon";
const selected = "project-device";
const setupPath = "/api/external-clients/connect";
const request = (envId: string) => ({ kind, envId, clientId: "first-run", runTest: true, commandId: randomUUID() });
const selection = (clientId: string) => ({ provider, clientId, modelId, thinkingLevel: "medium" });

async function firstRun() {
  let gatewayCalls = 0;
  const authToken = randomUUID();
  const fx = await createHubFixture({
    authToken, enableLocalEnv: false, config: { model: { defaultModel: "", apiKey: "" } },
    respond: () => { gatewayCalls++; return textTurn("unexpected"); },
  });
  const { hub } = fx;
  const { api, server } = await fx.startHttpServer();
  const envs = [makeEnvDescriptor({ rootDir: fx.localEnvRoot }),
    makeEnvDescriptor({ id: selected, kind: "reverse-ws", name: "Project device", rootDir: fx.localEnvRoot })];
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => envs.map(e => ({ ...e })));
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => envs.find(e => e.id === id));
  const calls: { op: string; envId: string; kind?: string }[] = [];
  const runs = new Map<string, P.ExternalAgentRun>();
  const controls = { waiting: false, login: true, version: "synthetic-1" };
  const run = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (envId, req): Promise<P.ExternalAgentResponse> => {
    const app = req.operation === "detect" ? req.kind : "binding" in req ? req.binding.kind : undefined;
    calls.push({ op: req.operation, envId, kind: app });
    if (app && (req.operation === "detect" || req.operation === "probe" || req.operation === "prewarm")) {
      const installed = app === kind || app === "codex";
      return { type: "detection", detection: {
        kind: app, version: controls.version, installed, authenticated: installed ? controls.login : null,
        models: req.operation === "detect" ? [] : [{ id: modelId, name: "Neon", isDefault: true, efforts: ["medium"] }],
        capabilities: { cancel: true, collaboration: true, models: true, permissions: true, resume: true, terminalEvidence: "native" },
      } };
    }
    if (req.operation === "run") {
      const setup = !req.mainBrain;
      const result: P.ExternalAgentRun = {
        id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind, sessionId: "test-session",
        state: controls.waiting ? "running" : "completed", quiescent: !controls.waiting, events: [], permissions: [], nextSequence: 1,
        text: setup ? req.prompt.match(/KULO_AGENT_VERIFY_[a-f0-9]+/)?.[0] ?? "" : "synthetic-chat-answer",
      };
      runs.set(result.id, result);
      return { type: "run", run: result };
    }
    if ("runId" in req && runs.has(req.runId)) return { type: "run", run: runs.get(req.runId)! };
    throw new Error("Unexpected external operation " + req.operation);
  });
  const choose = async (clientId: string) => {
    const b = hub.getSettingsView().blocks.model;
    return api.post<{ settings: P.KuloSettingsView }>("/api/settings/model", {
      expectedRevision: b.revision, value: { mainBrain: selection(clientId) },
    });
  };
  const connect = async (envId: string) => {
    const reply = await api.post<P.ExternalAgentQuickConnectResult>(setupPath, request(envId));
    expect(reply.status).toBe(200);
    return reply.data;
  };
  return { hub, server, authToken, api, envs, controls, calls, run, connect, choose, gatewayCalls: () => gatewayCalls };
}

describe("first conversation on a single selected app", () => {
  it("updates an already open native conversation once when a preference changes in another topic", async () => {
    const f = await firstRun();
    const chosen = await f.connect(selected);
    expect((await f.choose(chosen.clientId)).status).toBe(200);
    const say = async (topicId: string, text: string, count: number) => {
      await f.hub.sendUserMessage(text, { topicId, requestId: randomUUID() }, BG);
      await waitFor(async () => {
        const view = await f.hub.getTopicView(topicId, BG);
        return !view.live.busy && view.messages.filter(m => m.text === "synthetic-chat-answer").length === count;
      }, 5000);
      const run = f.run.mock.calls.map(([, req]) => req).findLast(r => r.operation === "run" && r.mainBrain);
      if (run?.operation !== "run" || !run.mainBrain) throw new Error("Missing native turn");
      return run;
    };
    await say("root", "一起看看资料", 1);
    const other = await f.hub.createTopic("简报");
    await say(other.id, "以后简报用中文", 1);
    await expect.poll(async () => (await f.api.get<P.MemoryPreferencesView>("/api/builtin-memory/preferences")).data.entries)
      .toMatchObject([{ text: "简报用中文" }]);
    const next = await say("root", "整理简报", 2);
    expect(next.sessionId).toBe("test-session");
    expect(next.mainBrain?.contextDelta).toContain("简报用中文");
    const last = await say("root", "继续整理", 3);
    expect(last.sessionId).toBe("test-session");
    expect(JSON.stringify(last)).not.toContain("简报用中文");
    expect(f.gatewayCalls()).toBe(0);
  });

  it("scans without a trial, verifies only the selected app, waits for submit and pins the target even with two apps", async () => {
    const f = await firstRun();
    const { hub, calls, api } = f;
    const scan = await api.post<P.ExternalAgentScanResult>("/api/external-clients/scan", {});
    expect(scan.data.candidates.some(c => c.kind === "codex" && c.installed)).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(c => c.op === "detect")).toBe(true);
    calls.length = 0;
    const chosen = await f.connect(selected);
    expect(calls.filter(c => c.op === "run" || c.op === "probe")).toEqual([
      { op: "probe", envId: selected, kind }, { op: "run", envId: selected, kind },
    ]);
    expect(chosen.agentId).toBeUndefined();
    const saved = await f.choose(chosen.clientId);
    expect(saved.status).toBe(200);
    expect(saved.data.settings.blocks.model.value).toMatchObject({ mainBrain: selection(chosen.clientId), defaultModel: "" });
    expect(calls.filter(c => c.op === "run")).toHaveLength(1);
    await f.connect("local");
    calls.length = 0;
    await hub.sendUserMessage("first explicit message", { requestId: randomUUID() }, BG);
    await waitFor(async () => (await hub.getTopicView("root", BG)).messages.some(m => m.text === "synthetic-chat-answer"), 5000);
    expect(calls.filter(c => c.op === "run").map(c => c.envId)).toEqual([selected]);
    f.envs[1]!.online = false;
    await hub.sendUserMessage("second message", { requestId: randomUUID() }, BG);
    await waitFor(async () => (await hub.getTopicView("root", BG)).live.runFailure?.detail?.includes("所选 AI"), 5000);
    expect(calls.filter(c => c.op === "run")).toHaveLength(1);
    expect(f.gatewayCalls()).toBe(0);
    await hub.removeExternalClient(chosen.clientId);
    expect(hub.getSettingsView().blocks.model.value.mainBrain).toBeUndefined();
    expect(hub.getSettingsView().blocks.model.value.defaultModel).toBe("");
  });

  it("cannot reuse a successful verification after an upgrade or sign-out", async () => {
    const f = await firstRun();
    const prior = await f.connect(selected);
    const scan = async () => (await f.api.post<P.ExternalAgentScanResult>("/api/external-clients/scan", {
      envId: selected, kinds: [kind],
    })).data.candidates[0];
    f.calls.length = 0;
    expect(await scan()).toMatchObject({ connectedVerified: true, connectedClientId: prior.clientId });
    f.controls.version = "synthetic-2";
    expect(await scan()).toMatchObject({ alreadyConnected: true, connectedVerified: false });
    f.controls.version = "synthetic-1";
    f.controls.login = false;
    expect(await scan()).toMatchObject({ alreadyConnected: true, connectedVerified: false });
    expect(f.calls.map(c => c.op)).toEqual(["detect", "detect", "detect"]);
  });

  it("rejects an unverified selection, a missing client, an incompatible model and a failed login", async () => {
    const f = await firstRun();
    const unverified = await f.api.post<P.ExternalAgentQuickConnectResult>(setupPath, { ...request(selected), runTest: false });
    expect(unverified.data.verificationLevel).toBe("protocol");
    await f.connect("local");
    for (const id of [unverified.data.clientId, "antigravity:unknown", "", "bad id"]) {
      expect((await f.choose(id)).status).toBe(400);
    }
    const model = f.hub.getSettingsView().blocks.model;
    const wrong = await f.api.post("/api/settings/model", {
      expectedRevision: model.revision, value: { mainBrain: { ...selection("antigravity:local"), modelId: "other" } },
    });
    expect(wrong.status).toBe(400);
    f.controls.login = false;
    f.calls.length = 0;
    expect((await f.api.post(setupPath, request(selected))).status).toBe(409);
    expect(f.calls.some(c => c.op === "run")).toBe(false);
    expect(f.hub.getSettingsView().blocks.model.value.mainBrain).toBeUndefined();
  });

  it("closes a running test and does not save a connection after the user cancels", async () => {
    const f = await firstRun();
    f.controls.waiting = true;
    const ctrl = new AbortController();
    const result = fetch(f.server.url + setupPath, {
      method: "POST", signal: ctrl.signal, headers: { authorization: "Bearer " + f.authToken, "content-type": "application/json" },
      body: JSON.stringify(request(selected)),
    }).then(r => r.status, () => "cancelled");
    await waitFor(() => f.calls.some(c => c.op === "run"), 3000);
    ctrl.abort();
    expect(await result).toBe("cancelled");
    await waitFor(() => f.calls.some(c => c.op === "close"), 3000);
    expect(f.hub.getSettingsView().externalClients?.["antigravity:" + selected]).toBeUndefined();
    expect(f.gatewayCalls()).toBe(0);
  });
});
