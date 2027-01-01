import { realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EnvManager } from "@kulo/env";
import type { ExternalAgentRequest, TopicAssistant } from "@kulo/protocol";
import { expect, it, vi } from "vitest";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { MainBrainAcpRunner } from "../packages/hub/src/main-brain-acp-runner.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { callMcpJsonRpc, createFakeAcpPipe, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { allToolResults, createHubFixture, reportTurn, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { mockChatClient } from "./helpers/mock-external-worker.js";
import { createGate, registerCleanup, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const request = "来，每个人都画一个自行车骑鹈鹕";
const roster = [
  { name: "Kulo", modelId: "gemini-4-neon", thinkingLevel: "xhigh" },
  { name: "Helium", modelId: "gemini-helium", thinkingLevel: "xhigh" },
  { name: "Carbon", modelId: "gemini-4-carbon", thinkingLevel: "medium" },
] as const;
type Run = Extract<ExternalAgentRequest, { operation: "run" }>;
const file = (member: string) => member.toLowerCase() + "-bicycle-riding-pelican.svg";
const drawing = (member: string) => `<svg xmlns="http://www.w3.org/2000/svg"><title>${member}</title><circle r="5"/></svg>`;

async function call(turn: FakeAcpTurnContext, method: string, args: Record<string, unknown>) {
  turn.emitTool(method);
  const { status, body } = await callMcpJsonRpc(turn.mcpUrl!, turn.mcpAuth!, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: method, arguments: args },
  });
  expect(status).toBe(200);
  expect(body.error).toBeUndefined();
  const result = body.result as { content: Array<{ text: string }>; isError?: boolean };
  expect(result.isError, result.content[0]!.text).not.toBe(true);
  return JSON.parse(result.content[0]!.text);
}

it.each(["normal", "legacy_without_fresh_session"])("publishes each contestant’s own SVG to the original request after a Kulo follow-up (%s)", async mode => {
  const main = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  const worker = vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler");
  const release = createGate();
  const { hub, localEnvRoot, scripted } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, maxConcurrentWorkers: 3 },
    orchestrator: [
      toolTurn("kulo_dispatch", { inline_wait_ms: 0 }), "Astra 正在创作",
      async () => {
        const result = (await jobs()).find(t => t.role === astra.id)!;
        return toolTurn("kulo_publish_asset", { asset_id: result.latestReport!.attachments![0]!.id });
      },
      "Astra 已交卷",
    ],
    worker: async ctx => {
      await release.promise;
      return allToolResults(ctx, "write").length
        ? reportTurn("Astra 已完成", { files: [{ path: file("Astra") }] })
        : toolTurn("write", { path: file("Astra"), content: drawing("Astra") });
    },
  });
  const mainBrainToolHandler = main.mock.calls.find(([handler]) => handler)?.[0]!;
  const toolHandler = worker.mock.calls.find(([handler]) => handler)?.[0]!;
  main.mockRestore();
  worker.mockRestore();
  const turns: FakeAcpTurnContext[] = [];
  const runs: Run[] = [];
  const configOptions = [
    { id: "model", category: "model", type: "select", currentValue: roster[0].modelId,
      options: roster.map(({ modelId: value, name }) => ({ value, name })) },
    { id: "thought_level", category: "thought_level", type: "select", currentValue: "xhigh",
      options: ["medium", "xhigh"].map(value => ({ value, name: value })) },
  ];
  const pipe = createFakeAcpPipe({
    configOptions,
    handlers: {
      "session/set_config_option": ({ params }) => ({
        configOptions: configOptions.map(o => o.id === params?.configId ? { ...o, currentValue: params.value } : o),
      }),
    },
    onTurn: turn => { turns.push(turn); },
  });
  const service = new ExternalAgentService({
    envId: "local", rootDir: localEnvRoot, pipeFactory: pipe.pipeFactory, mainBrainToolHandler, toolHandler,
    projectRegistry: new ProjectDirectoryRegistry({
      deviceId: "local", filePath: join(localEnvRoot, ".kulo-env/grants.json"), scratchRoot: join(localEnvRoot, "scratch"),
    }),
  });
  registerCleanup(() => service.close());
  const mock = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_env, req, signal) => {
    if (req.operation === "run") runs.push(req);
    return service.request(req, signal);
  });
  registerCleanup(() => mock.mockRestore());
  const client = mockChatClient("antigravity");
  client.models = roster.map(({ modelId: id, name }, i) => ({
    ...client.models[0]!, id, name, isDefault: !i, efforts: ["medium", "xhigh"],
  }));
  const assistant = ({ modelId, thinkingLevel }: typeof roster[number]): TopicAssistant => ({
    defaultModel: "", thinkingLevel, mainBrain: { provider: "acp:antigravity", clientId: client.id, modelId, thinkingLevel, posture: "isolated_brain" },
  });
  await hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client }; }, BG);
  await hub.refreshLiveSettings();
  const ws = hub.collaboration;
  const astra = await ws.saveAgent({ name: "Astra", instructions: "", memory: "" });
  const [kulo] = await ws.listAgents();
  await ws.saveAgent({ ...kulo, assistant: assistant(roster[0]) });
  const members = ["kulo"];
  for (const model of roster.slice(1)) {
    members.push((await ws.saveAgent({ name: model.name, instructions: "", memory: "", assistant: assistant(model) })).id);
  }
  const topic = await ws.saveTopic({ title: "第一届鹈鹕大赛", members: [...members, astra.id] });
  const topicId = topic.id;
  const router = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue('{"all":true}');
  const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  const rows = async () => (await hub.getTopicView(topicId, BG)).messages;
  const diagnose = async () => ({
    runs: runs.map(r => [r.taskId, r.modelId, r.thinkingLevel]),
    jobs: (await jobs()).map(t => [t.role, t.status, t.latestReport?.summary, t.finalRelay?.state]),
    messages: (await rows()).map(m => [m.author?.name, m.text?.slice(0, 50)]),
    failure: (await hub.getTopicView(topicId, BG)).live.runFailure?.reason,
    calls: scripted!.calls.map(c => c.role),
  });
  const opts = { timeoutMs: 10_000, diagnose };
  let cursor = 0;
  const next = async (model: typeof roster[number], mainBrain: boolean) => {
    const index = cursor++;
    const turn = await waitFor(() => turns[index], { ...opts, label: model.name + " turn " + index });
    const run = runs[index]!;
    expect(run.modelId).toBe(model.modelId);
    expect(run.thinkingLevel).toBe(model.thinkingLevel);
    expect(!!run.mainBrain).toBe(mainBrain);
    return { turn, run };
  };
  try {
    // An existing contest has history for every external participant. Kulo
    // closed the previous round and will also speak first after the upgrade.
    const previous = new Map<string, string>();
    for (const [round, i] of [0, 1, 2, 0].entries()) {
      const model = roster[i]!;
      const text = "@" + model.name + " 上轮比赛结束";
      await hub.sendUserMessage(text, { topicId, requestId: "previous-" + round, ...picked(text, { id: members[i]!, name: model.name }) }, BG);
      const { turn } = await next(model, true);
      previous.set(model.name, turn.sessionId);
      turn.emitText(model.name + " 收到" + round);
      turn.finish();
      await waitForTopicSettled(hub, topicId, v => v.messages.some(m => m.text === model.name + " 收到" + round));
    }
    await hub.harness.commit(async tx => {
      const doc = await tx.doc(MainBrainStateDoc);
      const bindings = Object.values(doc.byAssistant ?? {});
      expect(bindings.map(b => b.sessionId).sort()).toEqual([...previous.values()].sort());
      for (const binding of [...bindings, doc.sessions[topic.conversationId]!]) binding.toolSurfaceVersion = 23;
    }, BG);
    const legacy = mode === "legacy_without_fresh_session";
    const authorize = MainBrainAcpRunner.prototype.authorizeToolCall;
    const old = legacy && vi.spyOn(MainBrainAcpRunner.prototype, "authorizeToolCall").mockImplementation(async function(this: MainBrainAcpRunner, scope) {
      const turn = await authorize.call(this, scope);
      if (turn) delete turn.freshOwnerSession;
      return turn;
    });
    if (old) registerCleanup(() => old.mockRestore());
    await hub.sendUserMessage(request, { topicId, requestId: "pelican" }, BG);
    const workers = [];
    for (const model of roster) {
      const { turn } = await next(model, true);
      expect(turn.sessionId).not.toBe(previous.get(model.name));
      expect(turn.promptText).toContain(request);
      const sent = await call(turn, "kulo_dispatch", { inline_wait_ms: 0 });
      expect(sent.background_running).toBe(true);
      const execution = await next(model, false);
      expect(execution.run.taskId).toBe(sent.task_id);
      workers.push({ ...execution, model, speakerSession: turn.sessionId });
      turn.emitText(model.name + " 正在创作");
      turn.finish();
    }
    if (old) old.mockRestore();
    await waitFor(async () => (await rows()).some(m => m.text === "Astra 正在创作"), opts);
    expect(router).toHaveBeenCalled();
    const origin = (await rows()).find(m => m.requestId === "pelican")!;
    const initial = await jobs();
    expect(initial.map(t => t.memberExecution?.authorId).sort()).toEqual([...members, astra.id].sort());
    expect(initial.every(t => t.executionRoute?.kind === "own" && t.originTopicId === topicId)).toBe(true);
    const question = "@Kulo Astra 在干活吗？";
    await hub.sendUserMessage(question, { topicId, requestId: "follow-up", ...picked(question, mainMember) }, BG);
    const answer = await next(roster[0], true);
    answer.turn.emitText("我查一下进度");
    answer.turn.finish();
    await waitFor(async () => (await rows()).some(m => m.text === "我查一下进度"), opts);
    for (const { turn, run, model, speakerSession } of workers) {
      const name = file(model.name);
      const cwd = realpathSync(run.cwd);
      expect(cwd.startsWith(realpathSync(localEnvRoot) + sep)).toBe(true);
      writeFileSync(join(cwd, name), drawing(model.name));
      const report = await call(turn, "kulo_task_report", { state: "ready", summary: model.name + " 已完成", files: [{ path: name }] });
      expect(report.recorded).toBe(true);
      turn.emitText("已检查图片");
      turn.finish();
      const ticket = await waitFor(async () => {
        const t = (await jobs()).find(t => t.id === run.taskId);
        return t?.finalRelay && t.finalRelay.state !== "pending" && t;
      }, opts);
      expect(ticket.status).toBe("ready");
      if (legacy) {
        const rootCid = Number(hub.rootConversation.id);
        expect(ticket.finalRelay?.state).toBe("submitted");
        expect(ticket.finalRelay?.fallbackConversationId).toBe(rootCid);
        const relay = await next(roster[0], true);
        expect(relay.turn.promptText).toContain("第一届鹈鹕大赛");
        const asset = ticket.latestReport!.attachments![0]!;
        expect(asset.name).toBe(name);
        const published = await call(relay.turn, "kulo_present", { action: "publish_asset", asset_id: asset.id });
        expect(published).toMatchObject({ status: "published", id: asset.id });
        relay.turn.emitText("Kulo 已转达 " + model.name);
        relay.turn.finish();
        await waitFor(async () => (await hub.getTopicView("root", BG)).messages.some(m => m.text === "Kulo 已转达 " + model.name), opts);
        continue;
      }
      expect.soft(ticket.finalRelay?.state, model.name).toBe("submitted");
      if (ticket.finalRelay?.state !== "submitted") continue;
      const relay = await next(model, true);
      expect(relay.turn.sessionId).toBe(speakerSession);
      const asset = ticket.latestReport!.attachments![0]!;
      expect(asset.name).toBe(name);
      const published = await call(relay.turn, "kulo_present", { action: "publish_asset", asset_id: asset.id });
      expect(published).toMatchObject({ status: "published", id: asset.id });
      relay.turn.emitText(model.name + " 已交卷");
      relay.turn.finish();
      const result = await waitFor(async () => (await rows()).find(m => m.text === model.name + " 已交卷"), opts);
      expect(result.author?.name).toBe(model.name);
      expect(result.workspaceSourceMessageId).toBe(origin.id);
    }
    if (!legacy) {
      // The real submissions were minutes apart. Age the three admissions
      // without pausing the test for the per-conversation rate window.
      await hub.harness.commit(async tx => {
        const history = (await tx.doc(KuloStateDoc)).workerRelayAdmissions;
        const prior = history?.[topic.conversationId];
        expect(prior).toHaveLength(3);
        history![topic.conversationId] = prior!.map(at => at - 61_000);
      }, BG);
    }
    release.resolve();
    const messages = await waitFor(async () => {
      const view = await hub.getTopicView(topicId, BG);
      return !view.live.busy && view.messages.some(m => m.text === "Astra 已交卷") && view.messages;
    }, opts);
    const expectedAuthors = legacy ? ["Astra"] : [...roster.map(m => m.name), "Astra"];
    expect(messages.filter(m => m.text?.includes("已交卷"))).toHaveLength(expectedAuthors.length);
    const delivered = messages.flatMap(m => m.parts?.flatMap(p => "assetId" in p
      ? [{ id: p.assetId, name: p.asset?.name, author: m.author?.name, source: m.workspaceSourceMessageId }] : []) ?? []);
    expect(delivered).toHaveLength(expectedAuthors.length);
    for (const author of expectedAuthors) {
      const files = delivered.filter(d => d.author === author);
      expect(files).toMatchObject([{ name: file(author), source: origin.id }]);
      expect(hub.uploads.readUploadBytes(hub.uploads.getUpload(files[0]!.id)!).toString()).toBe(drawing(author));
    }
    const rootMessages = (await hub.getTopicView("root", BG)).messages;
    if (legacy) {
      expect(rootMessages.filter(m => m.text?.startsWith("Kulo 已转达 "))).toHaveLength(roster.length);
    } else {
      expect(rootMessages).toHaveLength(0);
    }
  } finally { release.resolve(); }
}, 30_000);
