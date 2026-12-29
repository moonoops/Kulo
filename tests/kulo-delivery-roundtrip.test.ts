import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, createProvider, type Provider } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { expect, it } from "vitest";
import { historyAccess, historyView } from "../packages/hub/src/authorized-history-access.js";
import { publicationWindow } from "../packages/hub/src/authorized-history-facts.js";
import { sha256 } from "../packages/hub/src/capability-helpers.js";
import { createOpenAIModelEntry } from "../packages/hub/src/models.js";
import { overflow } from "./helpers/evolver-delivery-reports.js";
import { createHubFixture, respond, sendAndWait } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { waitFor } from "./helpers/temp-env.js";

type Payload = { model: string; instructions?: string; input: unknown[]; tools: unknown[] };
const digest = ({ model, instructions, input, tools }: Payload) => sha256(JSON.stringify([model, instructions, input, tools]));

it("matches the member and reviewer callbacks to a loopback Responses receiver without disclosing the raw requests", async () => {
  let member = "", mainCalls = 0, writerAttempts = 0;
  const received: string[] = [];
  const prepared = new Set<string>(), delivered = new Set<string>();
  const endpoint = await createMockHttpServer(async req => {
    const body = req.json<Payload>(), { model } = body;
    delivered.add(digest(body));
    received.push(model);
    const i = received.length;
    if (model === "writer-alias" && ++writerAttempts === 1) {
      return { status: 429, headers: { "retry-after-ms": "10" }, body: { error: { message: "fixture throttle" } } };
    }
    const reply = model === "writer-alias"
      ? respond(i, "kulo_report", undefined, { state: "ready", summary: overflow.summary, deliverable: overflow.internal })
      : ++mainCalls === 1
        ? respond(i, "kulo_dispatch", undefined, { command_id: "notes", member_id: member, title: "检查",
          goal: "完成内部记录", scope: "只作记录", acceptance: "提供检查摘要", inline_wait_ms: 0 })
        : respond(i);
    return { headers: { "content-type": "text/event-stream", "x-fixture": "header-private" }, body: await reply.text() };
  });
  const models = createModels(), providerId = "api-fixture";
  const entries = ["reviewer", "writer"].map(id =>
    createOpenAIModelEntry(id, endpoint.url + "/v1", "openai-responses", providerId));
  const provider: Provider = createProvider({
    id: providerId, models: entries, api: openAIResponsesApi(),
    auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "fixture" } }) } },
  });
  models.setProvider({ ...provider, streamSimple(model, context, options) {
    return provider.streamSimple(model, context, {
      ...options, maxRetries: 1,
      onPayload: async (body, chosen) => {
        // Simulate the adapter translating a deployment name. The client can
        // still report the original model and one generation can yield two HTTP responses.
        const mapped = model.id === "writer" ? { ...(body as object), model: "writer-alias" } : body;
        const outgoing = await options?.onPayload?.(mapped, chosen) ?? mapped;
        prepared.add(digest(outgoing as Payload));
        return outgoing;
      },
      fetch: async (url, init) => {
        if (new URL(url instanceof Request ? url.url : url).origin !== endpoint.origin) throw new Error("Off-fixture request");
        return fetch(url, { ...init, redirect: "error" });
      },
    });
  } });
  const { hub, close, stateDir, identityDir, localEnvRoot } = await createHubFixture({
    enableLocalEnv: true, models, modelId: "reviewer", provider: providerId,
    config: { roles: {}, model: { customProviders: [{
      id: providerId, name: "fixture", baseUrl: endpoint.url + "/v1", api: "openai-responses",
      authMode: "none", models: entries.map(({ id }) => ({ id })),
    }] } },
  });
  try {
    member = (await hub.collaboration.saveAgent({ name: "Coder", instructions: "检查报告", memory: "",
      assistant: { defaultProvider: providerId, defaultModel: "writer", thinkingLevel: "off" } })).id;
    await sendAndWait(hub, "请让 Coder 完成内部记录。");
    const read = (active: typeof hub) => active.harness.commit(async tx => {
      const access = await historyAccess(tx, { active: () => true, shared: () => true, redact: s => s });
      const source = historyView(access, +active.rootConversation.id, "conversation", "search").here;
      const view = await publicationWindow(tx, access, source, Number.MAX_SAFE_INTEGER, 16);
      const file = view.conversation_facts[0]?.deliveries?.[0];
      return file?.decision === "reply" && file;
    }, BG);
    const fact = await waitFor(() => read(hub), { timeoutMs: 8_000, diagnose: () => ({ received }) });
    expect(received.filter(m => m === "writer-alias")).toHaveLength(2);
    expect(received.filter(m => m === "reviewer").length).toBeGreaterThanOrEqual(2);
    expect(delivered).toEqual(prepared);
    expect(endpoint.requests.every(r => {
      const body = JSON.parse(r.text) as Payload;
      return body.input?.length > 0 && body.tools?.length > 0;
    })).toBe(true);
    const transport = { observedCalls: 1, payloads: 1, modelMatched: 1, modelDifferent: 0, httpResponses: 1, http2xx: 1, clientMatched: 1 };
    expect(fact).toMatchObject({ adapterInput: "matched", transport, tokens: 3, member: { reportedCalls: 1, tokens: 3,
      transport: { ...transport, modelMatched: 0, modelDifferent: 1, httpResponses: 2 } } });
    expect(JSON.stringify(fact)).not.toMatch(/writer|reviewer|header-private|fixture|internal\. |127\.0\.0\.1/);
    // Reopen without the provider or its capture hooks. No model call may fill a gap.
    await close();
    const fresh = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot }, orchestrator: ["unused"] });
    try {
      expect(await read(fresh.hub)).toEqual(fact);
      expect(fresh.scripted!.calls).toHaveLength(0);
    } finally {
      await fresh.close();
    }
  } finally {
    await close();
    await endpoint.close();
  }
}, 20_000);
