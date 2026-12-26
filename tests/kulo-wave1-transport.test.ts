import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, createProvider, type Provider } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { expect, it, vi } from "vitest";
import { createOpenAIModelEntry } from "../packages/hub/src/models.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { prefixTtlMs, TurnContextDoc } from "../packages/hub/src/turn-context.js";
import { createHubFixture, sendAndWait } from "./helpers/hub-harness.js";
import { comparePrefix, type CapturedRequest } from "./helpers/prefix-comparator.js";
import { TINY_PNG, TINY_PNG_B64, useTempDir, writeTree } from "./helpers/temp-env.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function respond(id: number, tool?: string, reasoning?: object) {
  const text = "Done " + id;
  const item = tool
    ? { type: "function_call", id: "fc_" + id, call_id: "call_" + id, name: tool,
        arguments: JSON.stringify(tool === "web_search" ? { query: "fixture" } : {}) }
    : { type: "message", id: "msg_" + id, role: "assistant", content: [{ type: "output_text", text }] };
  const response = { id: "resp_" + id, status: "completed", output: reasoning ? [reasoning, item] : [item],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
  const events = [
    { type: "response.created", response: { id: response.id } },
    ...response.output.flatMap((part, output_index) => [
      { type: "response.output_item.added", output_index, item: part },
      ...(part === item && !tool ? [{ type: "response.output_text.delta", output_index, delta: text }] : []),
      { type: "response.output_item.done", output_index, item: part },
    ]),
    { type: "response.completed", response },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

async function transportFixture(
  reply: (index: number) => Response,
  beforePayload?: (payload: unknown) => Promise<void>,
) {
  const model = createOpenAIModelEntry("fixture", "https://fixture.invalid/v1", "openai-responses", "api-fixture");
  const models = createModels();
  const provider: Provider = createProvider({
    id: model.provider, models: [model], api: openAIResponsesApi(),
    auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "fixture" } }) } },
  });
  const captures: CapturedRequest[] = [];
  const transport: typeof fetch = async (_url, init) => {
    const requestJson = String(init?.body);
    captures.push({ providerId: model.provider, apiId: model.api, requestJson });
    return reply(captures.length);
  };
  models.setProvider({
    ...provider,
    streamSimple(m, c, opts) {
      return provider.streamSimple(m, c, {
        ...opts, fetch: transport,
        onPayload: async (payload, selected) => {
          await beforePayload?.(payload);
          return opts?.onPayload?.(payload, selected);
        },
      });
    },
  });
  const options = { models, modelId: model.id, provider: model.provider };
  const { hub, close, stateDir, identityDir, localEnvRoot } = await createHubFixture(options);
  const reopen = async () => {
    await close();
    return (await createHubFixture({ ...options, config: { stateDir, identityDir, localEnvRoot } })).hub;
  };
  return { hub, model, captures, reopen };
}

it("preserves the serialized provider prefix for 30 Hub turns with tool calls, preferences, summaries and an outage", async () => {
  const { hub, captures } = await transportFixture(index => {
    const turn = Math.ceil(index / 2);
    const tool = turn === 16 || turn === 19 ? "web_search" : "kulo_status";
    return respond(index, index % 2 ? tool : undefined);
  });
  const search = vi.spyOn(hub.search, "search").mockResolvedValue({
    query: "fixture", planId: "fixture", planName: "reconnected-service", sources: [], attempts: [],
  });
  const summary = hub._rt.capAssembly!.livingSummary;
  const memory = hub.memoryRuntime.builtinMemory;
  if (!memory.isEffectiveActive()) await memory.setEnabled(true, (await memory.getStateView()).revision);
  const preference = "导出格式用白纸版";
  for (let turn = 1; turn <= 30; turn++) {
    if (turn === 1 || turn === 16 || turn === 19) {
      hub._rt.webSearchAvailable = turn !== 16;
      await hub._reconfigureOrchestratorConversations(BG);
    }
    if (turn === 12 || turn === 22) {
      const marker = "Milestone-" + turn;
      await summary.updateFromTurn({ userText: marker, assistantText: "Noted" });
      expect(await summary.readGlobal()).toContain(marker);
    }
    await sendAndWait(hub, turn === 6 ? "记住" + preference : "Check " + turn);
    expect(captures.length, "turn " + turn).toBe(turn * 2);
    if (turn === 6) {
      // The input settles before the generation's afterRun hooks finish.
      await hub.rootConversation.waitForIdle(BG);
      const doc = await hub.harness.snapshot(BuiltinMemoryDoc, BG);
      expect(doc?.preferences?.entries.map(e => e.text)).toContain(preference);
    }
  }
  const comparisons = captures.map((current, i) => comparePrefix(captures[i - 1], current));
  expect(comparisons.flatMap((c, i) => c.relation === (i ? "APPEND_ONLY" : "EPOCH_START") ? []
    : [{ i, relation: c.relation, path: c.firstDifferencePointer }])).toEqual([]);
  const body = (turn: number) => JSON.parse(captures[2 * turn - 1]!.requestJson!);
  expect(body(1).tools).toContainEqual(expect.objectContaining({ name: "web_search" }));
  const prefs = (turn: number) => body(turn).input.filter((m: { role: string }) =>
    m.role === "user" && JSON.stringify(m).includes("当前已确认的偏好"));
  expect(prefs(7)).toHaveLength(1);
  expect(JSON.stringify(prefs(7))).toContain(preference);
  expect(prefs(30)).toEqual(prefs(7));
  expect(body(30).input.filter((x: { type: string }) => x.type === "function_call_output")).toHaveLength(30);
  const offline = body(16).input.at(-1);
  expect(offline.type).toBe("function_call_output");
  expect(offline.output).toBe(JSON.stringify({ ok: false, code: "tool_temporarily_unavailable" }));
  expect(body(19).input.at(-1)).toMatchObject({ type: "function_call_output", output: expect.stringContaining("reconnected-service") });
  expect(search).toHaveBeenCalledTimes(1);
  const lease = (await hub.harness.snapshot(TurnContextDoc, hub.rootConversation.id, BG))?.lease;
  expect(lease?.messageDigests).toEqual(body(30).input.map(digest));
  expect(lease?.toolsHash).toBe(digest(body(30).tools));
}, 60_000);

it("blocks a stale request after projection and before fetch, then sends a fresh prompt without the forgotten marker", async () => {
  const marker = "MercurySentinel";
  let shouldRevoke = false;
  let revoked = false;
  const { hub, captures } = await transportFixture(index => respond(index), async payload => {
    if (!shouldRevoke || !JSON.stringify(payload).includes(marker)) return;
    shouldRevoke = false;
    revoked = (await hub.personality.addForgottenTerm(marker)).added;
  });
  await hub.personality.saveRelationship({
    expected: (await hub.identityFiles.read("relationship.md")).version,
    content: "- Project nickname " + marker, summary: "Fixture",
  });
  await sendAndWait(hub, "First request");
  expect(captures).toHaveLength(1);
  expect(captures[0]!.requestJson).toContain(marker);
  const snapshot = () => hub.harness.snapshot(TurnContextDoc, hub.rootConversation.id, BG);
  const lease = (await snapshot())?.lease;
  expect(Object.keys(lease ?? {}).sort()).toEqual([
    "headEntryId", "routeFingerprint", "authorityEpoch", "clearEpoch", "systemHash", "toolsHash",
    "projectionVersion", "messageDigests", "lastSuccessfulAt",
  ].sort());
  expect(lease!.messageDigests.length).toBeGreaterThan(0);
  expect(JSON.stringify(lease)).not.toMatch(/MercurySentinel|First request/);
  shouldRevoke = true;
  const blocked = await sendAndWait(hub, "Second request");
  expect(revoked).toBe(true);
  expect(captures).toHaveLength(1);
  expect(blocked.status).toBe("unanswered");
  expect((await snapshot())?.lease).toBeUndefined();
  expect(JSON.stringify((await snapshot()) ?? {})).not.toContain(marker);
  await sendAndWait(hub, "Third request");
  expect(captures).toHaveLength(2);
  expect(captures[1]!.requestJson).toContain("Third request");
  expect(captures[1]!.requestJson).not.toContain(marker);
  const nextLease = (await snapshot())?.lease;
  expect(nextLease).toBeDefined();
  expect(nextLease?.authorityEpoch).not.toBe(lease?.authorityEpoch);
  await sendAndWait(hub, "Fourth request");
  expect(captures).toHaveLength(3);
  expect(captures[2]!.requestJson).not.toContain(marker);
  expect(comparePrefix(captures[1], captures[2]!)).toMatchObject({ relation: "APPEND_ONLY" });
});

it("uses the request's provider and cache policy for the expiry window", () => {
  const anthropic = { provider: "custom", api: "anthropic-messages" };
  expect(prefixTtlMs(anthropic)).toBe(5 * 60_000);
  expect(prefixTtlMs(anthropic, "long")).toBe(60 * 60_000);
  expect(prefixTtlMs(anthropic, "none")).toBe(0);
  expect(prefixTtlMs({ provider: "custom", api: "openai-completions" })).toBe(30 * 60_000);
});

it("replays the image and signed reasoning chain byte-for-byte until revocation retires both", async () => {
  const reasoning = { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "OpaqueReasoningFixture" };
  const { hub, captures } = await transportFixture(index =>
    index === 1 ? respond(index, "kulo_status", reasoning) : respond(index));
  const image = hub.uploads.saveUpload({ name: "scene.png", mimeType: "image/png", bytes: TINY_PNG, ownerId: "local" });
  const marker = "OrchidScene";
  expect((await sendAndWait(hub, marker, { attachments: [image] })).status).toBe("done");
  expect(captures).toHaveLength(2);
  const input = (i: number) => JSON.parse(captures[i]!.requestJson!).input;
  const initial = input(0);
  expect(initial.at(-1).content).toContainEqual(expect.objectContaining({
    type: "input_image", image_url: "data:image/png;base64," + TINY_PNG_B64,
  }));
  const chain = input(1);
  expect(comparePrefix(captures[0], captures[1]!).relation).toBe("APPEND_ONLY");
  expect(chain.slice(initial.length)).toEqual([
    reasoning,
    expect.objectContaining({ type: "function_call", name: "kulo_status" }),
    expect.objectContaining({ type: "function_call_output" }),
  ]);
  await hub.rootConversation.waitForIdle(BG);
  await hub.harness.commit(async tx => {
    (await tx.doc(TurnContextDoc, hub.rootConversation.id)).lease!.lastSuccessfulAt = Date.now() - 31 * 60_000;
  }, BG);
  const file = "identity-agreement.md";
  await hub.identityFiles.save({
    file, expected: (await hub.identityFiles.read(file)).version,
    content: "# Updated identity fixture", summary: "Update", dualSignConfirmed: true,
  });
  await sendAndWait(hub, "Continue");
  expect(comparePrefix(captures[1], captures[2]!).relation).toBe("APPEND_ONLY");
  expect(captures[2]!.requestJson).toContain("Updated identity fixture");
  await hub.personality.addForgottenTerm(marker);
  for (const text of ["After revocation", "Continue safely"]) {
    expect((await sendAndWait(hub, text)).status).toBe("done");
    const final = captures.at(-1)!.requestJson!;
    expect(final).toContain(text);
    for (const stale of [reasoning.encrypted_content, reasoning.id, TINY_PNG_B64, marker]) expect(final).not.toContain(stale);
  }
});

it("keeps the last successful lease when a later foreground request fails", async () => {
  const { hub, captures } = await transportFixture(index => index === 2
    ? Response.json({ error: { message: "Synthetic failure", type: "invalid_request_error" } }, { status: 400 })
    : respond(index));
  const lease = async () => (await hub.harness.snapshot(TurnContextDoc, hub.rootConversation.id, BG))?.lease;
  expect((await sendAndWait(hub, "Accepted")).status).toBe("done");
  const first = await lease();
  expect(first).toBeDefined();
  expect((await sendAndWait(hub, "Rejected")).status).toBe("unanswered");
  expect(captures).toHaveLength(2);
  expect(await lease()).toEqual(first);
  expect((await sendAndWait(hub, "Recovered")).status).toBe("done");
  expect((await lease())?.messageDigests).toEqual(JSON.parse(captures[2]!.requestJson!).input.map(digest));
});

it("preserves a hot catalog across restart, then refreshes on the first natural turn after expiry", async () => {
  const { hub, model, captures, reopen } = await transportFixture(index => respond(index));
  const send = async (target: typeof hub, text: string) => {
    expect((await sendAndWait(target, text)).status).toBe("done");
    await target.rootConversation.waitForIdle(BG);
  };
  const age = (target: typeof hub, millis: number) => target.harness.commit(async tx => {
    const doc = await tx.doc(TurnContextDoc, target.rootConversation.id);
    doc.lease!.lastSuccessfulAt = Date.now() - millis;
    return doc.lease!.lastSuccessfulAt;
  }, BG);
  const request = (i: number) => JSON.parse(captures[i]!.requestJson!);
  await send(hub, "Before import");
  const source = useTempDir();
  const name = "sample-wave-skill";
  writeTree(source, { "SKILL.md": `---\nname: ${name}\ndescription: Imported catalog marker\n---\nInstructions\n` });
  const added = await hub.skills.manage({ action: "import", source, audiences: ["chat"], commandId: "fixture-add" });
  const skillId = added.skills.find(s => s.name === name)!.id;
  await age(hub, 46_000);
  await send(hub, "After import");
  expect(comparePrefix(captures[0], captures[1]!).relation).toBe("APPEND_ONLY");
  expect(captures[1]!.requestJson).toContain(skillId);
  expect(captures[1]!.requestJson).not.toContain("Imported catalog marker");

  const restored = await reopen();
  await send(restored, "After restart");
  expect(comparePrefix(captures[1], captures[2]!).relation).toBe("APPEND_ONLY");
  const lastSuccessfulAt = await age(restored, 31 * 60_000);
  await restored._rt.models.completeSimple(model, { messages: [{ role: "user", content: "Unrelated call", timestamp: 1 }] });
  expect((await restored.harness.snapshot(TurnContextDoc, restored.rootConversation.id, BG))?.lease?.lastSuccessfulAt)
    .toBe(lastSuccessfulAt);
  await send(restored, "After expiry");
  expect(captures).toHaveLength(5);
  expect(request(3).input.at(-1).role).toBe("user");
  expect(JSON.stringify(request(4).input[0])).toContain("Imported catalog marker");
  await send(restored, "Second warm turn");
  expect(comparePrefix(captures[4], captures[5]!).relation).toBe("APPEND_ONLY");
});

it("reinjects a once-only block when an installed compaction head folds its last contribution", async () => {
  const { hub, captures } = await transportFixture(index => respond(index));
  const root = hub.rootConversation;
  const marker = "OnceCatalogMarker";
  await hub.personality.saveRelationship({
    expected: (await hub.identityFiles.read("relationship.md")).version,
    content: "- Project nickname " + marker, summary: "Fixture",
  });
  for (let i = 0; i < 4; i++) await sendAndWait(hub, `Entry ${i} ${"context ".repeat(100)}`);
  await root.waitForIdle(BG);
  const snapshot = () => hub.harness.snapshot(TurnContextDoc, root.id, BG);
  const before = await snapshot();
  const previous = Object.values(before!.turns).find(t => t.blocks.some(b => b.text.includes(marker)))!;
  expect(captures.at(-1)!.requestJson!.split(marker).length).toBe(2);
  const model = (await root.agent(BG)).model!;
  await root.configure({ compaction: { modelOverrides: {
    [model.provider + "/" + model.modelId]: { keepRecentTokens: 128 },
  } } }, BG);
  const { outcome } = (await hub.harness.waitForTask(await root.compact(undefined, BG), BG)).state;
  if (outcome.status !== "completed" || !outcome.result.submissionId) throw new Error("No summary submitted");
  expect((await (await hub.harness.submission(outcome.result.submissionId, BG))!.wait(BG)).status).toBe("done");
  const view = await root.context(BG);
  expect(view.head?.kind).toBe("pi.compaction");
  expect(view.entries.some(e => +e.id === previous.inputEntryId)).toBe(false);
  expect((await snapshot())?.lease).toEqual(before?.lease);
  const turn = await sendAndWait(hub, "After installation");
  const after = await snapshot();
  expect(after?.lease?.headEntryId).toBe(view.head!.id);
  expect(after?.turns[previous.inputEntryId]).toBeUndefined();
  expect(after?.turns[Number(turn.entry)]?.blocks.some(b => b.text.includes(marker))).toBe(true);
  expect(captures.at(-1)!.requestJson!.split(marker).length).toBe(2);
});
