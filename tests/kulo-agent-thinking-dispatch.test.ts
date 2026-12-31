import { SpecialistModels } from "../packages/hub/src/specialist-models.js";
import { expect, it } from "vitest";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { sendAndWait, waitForTicketStatus, waitForTopicSettled } from "./helpers/hub-harness.js";
import { legacyPlanTopic } from "./helpers/legacy-plan-topic.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

const defaultModel = "shared-chat", defaultProvider = "api-shared";
const assistant = (thinkingLevel: string) => ({ defaultProvider, defaultModel, thinkingLevel });
const thinkingLevels = ["off", "low", "medium", "high", "xhigh"].map(value => ({
  id: value === "xhigh" ? "deep" : value, label: value, value,
}));

// Capture the final HTTP payload after provider-specific level mapping, not the Hub's model selection.
async function setup() {
  const requests: { model: string; effort: string; worker: boolean }[] = [];
  const server = await createMockHttpServer(req => {
    if (!req.pathname.endsWith("/chat/completions")) return { data: [{ id: defaultModel }] };
    const data = req.json<{
      model: string; reasoning_effort: string; messages: { role: string }[]; tools?: { function: { name: string } }[];
    }>();
    const worker = !!data.tools?.some(t => t.function.name === "kulo_report");
    requests.push({ model: data.model, effort: data.reasoning_effort, worker });
    const chunk = (delta: unknown, finish_reason: string | null) => "data: " + JSON.stringify({
      id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: defaultModel,
      choices: [{ index: 0, delta, finish_reason }],
    });
    const report = worker && !data.messages.some(message => message.role === "tool");
    const reply = report ? { role: "assistant", tool_calls: [{ index: 0, id: "call_report", type: "function",
      function: { name: "kulo_report", arguments: JSON.stringify({ state: "ready", summary: "核对完成" }) },
    }] } : { role: "assistant", content: "OK" };
    const body = [chunk(reply, null), chunk({}, report ? "tool_calls" : "stop"), "data: [DONE]", ""].join("\n\n");
    return { status: 200, headers: { "Content-Type": "text/event-stream" }, body };
  });
  const baseUrl = server.origin + "/v1";
  const hub = await openTestHub({ config: {
    stateDir: useTempDir("kulo-member-thinking-"), enableLocalEnv: true, watchdogMinutes: 0,
    memory: { ...resolveHubConfig().memory, enabled: false },
    model: {
      ...assistant("off"), gatewayDisabled: true, baseUrl, apiMode: "openai-completions",
      customProviders: [{ id: defaultProvider, name: "Shared", api: "openai-completions", baseUrl,
        models: [{ id: defaultModel, reasoning: true, thinkingLevels }] }],
    },
  } });
  registerCleanup(() => hub.close());
  await hub.setProviderApiKey(defaultProvider, "fixture");
  return { hub, requests };
}

it("sends independent effort levels on the same model in direct and group chats, including effort-only edits", async () => {
  const { hub, requests } = await setup();
  const ws = hub.collaboration;
  const root = await ws.saveAgent({ ...(await ws.listAgents())[0], assistant: assistant("high") });
  const [, planner, reviewer] = await ws.listAgents();
  const orchestrator = await ws.saveAgent({ ...planner, assistant: assistant("low") });
  const evolver = await ws.saveAgent({ ...reviewer, enabled: true, assistant: assistant("deep") });
  const coder = await ws.saveAgent({ name: "Coder", instructions: "", memory: "", assistant: assistant("medium") });
  const members = [root, evolver, coder];
  const group = await legacyPlanTopic(hub, "Team", [root, orchestrator, evolver, coder].map(m => m.id));

  const check = async (topicId: string, ...levels: string[]) => {
    const start = requests.length;
    const text = topicId === group.id ? "@Kulo @Evolver @Coder 每人说一句" : "你好";
    await sendAndWait(hub, text, { topicId, ...topicId === group.id && picked(text, ...members) });
    const view = await waitForTopicSettled(hub, topicId, () => requests.length >= start + levels.length);
    expect(view.live.runFailure).toBeUndefined();
    if (topicId === group.id) {
      const replies = view.messages.filter(m => m.role === "assistant").slice(-levels.length);
      expect(replies.map(m => m.author?.id)).toEqual(members.map(m => m.id));
    }
    expect(requests.slice(start)).toEqual(levels.map(effort => ({ model: defaultModel, effort, worker: false })));
  };
  await check(root.topicId, "high");
  await check(orchestrator.topicId, "low");
  await check(evolver.topicId, "xhigh");
  await check(coder.topicId, "medium");
  await check(group.id, "high", "xhigh", "medium");
  await ws.saveAgent({ ...root, assistant: assistant("low") });
  await ws.saveAgent({ ...orchestrator, assistant: assistant("high") });
  await ws.saveAgent({ ...evolver, assistant: assistant("off") });
  await ws.saveAgent({ ...coder, assistant: assistant("deep") });
  await check(root.topicId, "low");
  await check(orchestrator.topicId, "high");
  await check(evolver.topicId, "none");
  await check(coder.topicId, "xhigh");
  await check(group.id, "low", "none", "xhigh");
});

it("uses the assigned member's effort for delegated execution and Kulo's effort for the final relay", async () => {
  const { hub, requests } = await setup();
  const ws = hub.collaboration;
  await ws.saveAgent({ ...(await ws.listAgents())[0], assistant: assistant("low") });
  const coder = await ws.saveAgent({ name: "Coder", instructions: "", memory: "", assistant: assistant("deep") });
  const ticket = await hub.dispatchTicket({
    title: "核对", goal: "核对两版流程", scope: "只读", commandId: "member-effort", memberId: coder.id,
  });
  await waitForTicketStatus(hub, ticket.id);
  await waitForTopicSettled(hub, "root");
  expect(requests.filter(r => r.worker)).toEqual([{ model: defaultModel, effort: "xhigh", worker: true }]);
  expect(requests.at(-1)).toEqual({ model: defaultModel, effort: "low", worker: false });
});

it("sends three role-specific efforts for review and uses the configured subconscious effort on live background calls", async () => {
  const { hub, requests } = await setup();
  const ws = hub.collaboration;
  const initial = (await ws.listAgents())[0]!;
  await ws.saveAgent({ ...initial, assistant: assistant("medium") });
  const [, planner, reviewer] = await ws.listAgents();
  const orchestrator = await ws.saveAgent({ ...planner, assistant: assistant("low"),
    allowBackgroundInference: true, expectedModelRevision: hub.getSettingsView().blocks.model.revision });
  const evolver = await ws.saveAgent({ ...reviewer, enabled: true, assistant: assistant("deep") });
  const review = new SpecialistModels(hub.harness, hub.ambientModel);
  const input = { systemPrompt: "Review", userContent: "Example", signal: AbortSignal.timeout(10000), maxTokens: 400 };
  const run = async () => {
    const models = await review.resolveModels();
    for (const role of ["evolver", "orchestrator", "kulo"] as const) {
      await review.complete({ ...input, role, model: models[role], bindingKey: models.bindingKey });
    }
    await hub.ambientModel.completeZeroToolJson(input);
    return requests.splice(0).map(r => r.effort);
  };
  expect(await run()).toEqual(["xhigh", "low", "medium", "low"]);
  await ws.saveAgent({ ...orchestrator, assistant: assistant("high") });
  await ws.saveAgent({ ...evolver, assistant: null, thinkingLevelOverride: "low" });
  expect(await run()).toEqual(["low", "high", "medium", "high"]);
});
