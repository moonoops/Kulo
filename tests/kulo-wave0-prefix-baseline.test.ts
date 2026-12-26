import { createHash } from "node:crypto";
import { createModels, createProvider, type Context } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { createOpenAIModelEntry } from "../packages/hub/src/models.js";
import { comparePrefix, type CapturedRequest } from "./helpers/prefix-comparator.js";

const marker = { type: "ephemeral", ttl: "5m" };
const user = (text: string, breakpoint = false) => ({
  role: "user", content: [{ type: "text", text, ...(breakpoint && { cache_control: marker }) }],
});
const tool = { name: "lookup", description: "Read a sample", input_schema: { type: "object" } };
const base = { model: "fixture", tools: [tool], system: "规则", messages: [user("sample", true)] };
const capture = (body: object, apiId = "anthropic-messages"): CapturedRequest =>
  ({ apiId, providerId: "synthetic", requestJson: JSON.stringify(body) });
const initial = capture(base);
const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

describe("Wave 0 outbound context prefix", () => {
  it("captures the serialized Responses body at the transport across three synthetic turns", async () => {
    const model = createOpenAIModelEntry("fixture", "https://fixture.invalid/v1", "openai-responses", "api-fixture");
    const models = createModels();
    models.setProvider(createProvider({
      id: model.provider, models: [model], api: openAIResponsesApi(),
      auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "fixture" } }) } },
    }));
    const captures: CapturedRequest[] = [];
    const transport: typeof fetch = async (_url, init) => {
      captures.push({ providerId: model.provider, apiId: model.api, requestJson: String(init?.body) });
      const response = { id: "sample", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } };
      const body = [{ type: "response.created", response: { id: response.id } }, { type: "response.completed", response }]
        .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    };
    const context: Context = {
      systemPrompt: "Synthetic instructions",
      tools: [{ name: "lookup", description: "Read a sample", parameters: obj({ key: str() }) }],
      messages: [],
    };
    for (let i = 1; i <= 3; i++) {
      context.messages.push({ role: "user", content: `sample-${i}`, timestamp: i });
      const reply = await models.completeSimple(model, context, { fetch: transport });
      expect(reply.stopReason).toBe("stop");
      context.messages.push(reply);
    }
    const report = captures.map((request, i) => comparePrefix(captures[i - 1], request));
    expect(report.map(r => r.relation)).toEqual(["EPOCH_START", "APPEND_ONLY", "APPEND_ONLY"]);
    expect(new Set(report.map(r => r.toolsSha256)).size).toBe(1);
    expect(new Set(report.map(r => r.systemPromptSha256)).size).toBe(1);
    expect(captures[0]!.requestJson).toContain("Synthetic instructions");
    expect(captures[0]!.requestJson).toContain("lookup");
    expect(report[1]!.historyPrefixSha256).toBe(report[0]!.historyPrefixSha256);
    expect(report[2]!.historyPrefixSha256).not.toBe(report[0]!.historyPrefixSha256);
  });

  it("keeps moving breakpoints out of all three content digests across 30 synthetic tool turns", () => {
    const messages: object[] = [user("sample")];
    let previous = initial;
    const hashes = {
      systemPromptSha256: digest(base.system), toolsSha256: digest(base.tools), historyPrefixSha256: digest(messages),
    };
    expect(comparePrefix(undefined, initial)).toEqual({ relation: "EPOCH_START", ...hashes });
    expect(comparePrefix(initial, initial)).toEqual({ relation: "IDENTICAL", ...hashes });
    for (let turn = 0; turn < 30; turn++) {
      const id = "call-" + turn;
      const result = { type: "tool_result", tool_use_id: id, content: "sample-" + turn };
      const call = { role: "assistant", content: [{ type: "tool_use", id, name: "lookup", input: {} }] };
      const current = capture({ ...base, messages: [...messages, call, { role: "user", content: [{ ...result, cache_control: marker }] }] });
      expect(comparePrefix(previous, current)).toEqual({ relation: "APPEND_ONLY", ...hashes, historyPrefixSha256: digest(messages) });
      messages.push(call, { role: "user", content: [result] });
      previous = current;
    }
  });

  it("compares marker multisets per section, retaining counts and TTL but ignoring order", () => {
    const a = user("A", true);
    const b = user("B", true);
    const long = { ttl: "1h", type: "ephemeral" };
    const before = capture({ ...base, messages: [a, { ...b, cache_control: long }] });
    const after = capture({ ...base, messages: [{ ...a, cache_control: { type: "ephemeral", ttl: "1h" } }, b] });
    expect(comparePrefix(before, after).relation).toBe("IDENTICAL");
    for (const changed of [
      { messages: [a, b] },
      { messages: [a, { ...b, cache_control: marker }] },
      { messages: [a, b], tools: [{ ...tool, cache_control: long }] },
    ]) expect(comparePrefix(before, capture({ ...base, ...changed })).relation).toBe("EPOCH_START");
  });

  it("starts a fresh epoch on provider, API, model, capture or retention changes", () => {
    for (const current of [
      { ...initial, providerId: "other" }, { ...initial, captureEpoch: 2 },
      capture(base, "openai-completions"), capture({ ...base, model: "other" }),
      capture({ ...base, prompt_cache_key: "new" }), capture({ ...base, prompt_cache_retention: "24h" }),
    ]) expect(comparePrefix(initial, current).relation).toBe("EPOCH_START");
  });

  it("locates edits, deletion, truncation and signed block changes in the original wire shape", () => {
    const changed = comparePrefix(initial, capture({ ...base, system: "规则!" }));
    expect(changed).toMatchObject({
      relation: "DIVERGED", firstDifferencePointer: "/system",
      firstDifferenceByte: Buffer.byteLength(`[${JSON.stringify(base.tools)},"规则`),
    });
    expect(changed.systemPromptSha256).not.toBe(digest(base.system));
    expect(comparePrefix(initial, capture({ ...base, messages: [user("edit", true)] })).firstDifferencePointer)
      .toBe("/messages/0/content/0/text");
    const signed = (signature: string) => capture({ ...base, messages: [...base.messages,
      { role: "assistant", content: [{ type: "thinking", thinking: "synthetic", signature }] }] });
    expect(comparePrefix(signed("A"), signed("B")).firstDifferencePointer).toBe("/messages/1/content/0/signature");
    expect(comparePrefix(signed("A"), initial).firstDifferencePointer).toBe("/messages/1");
    const responses = (text: string) => capture({ model: "fixture", instructions: "rules", input: [{ role: "user", content: text }] }, "openai-responses");
    expect(comparePrefix(responses("a"), responses("b")).firstDifferencePointer).toBe("/input/0/content");
    const chat = (content: string) => capture({ model: "fixture", messages: [{ role: "developer", content }] }, "openai-completions");
    expect(comparePrefix(chat("a"), chat("b"))).toMatchObject({
      firstDifferencePointer: "/messages/0/content", systemPromptSha256: digest([{ role: "developer", content: "b" }]),
    });
  });

  it("escapes RFC 6901 tokens and detects tool changes before message changes", () => {
    const schema = (type: string) => ({ ...tool, input_schema: { properties: { "x~/y": { cache_control: { type } } } } });
    const before = capture({ ...base, tools: [schema("string")] });
    const after = capture({ ...base, tools: [schema("number")], messages: [user("edited", true)] });
    expect(comparePrefix(before, after)).toMatchObject({
      relation: "DIVERGED", firstDifferencePointer: "/tools/0/input_schema/properties/x~0~1y/cache_control/type",
      toolsSha256: digest([schema("number")]),
    });
    expect(comparePrefix(initial, capture({ ...base, tools: [] })).firstDifferencePointer).toBe("/tools/0");
    const reordered = { description: tool.description, name: tool.name, input_schema: tool.input_schema };
    expect(comparePrefix(initial, capture({ ...base, tools: [reordered] })).firstDifferencePointer).toBe("/tools/0");
  });

  it("does not infer a cache hit or return digests for unsupported, missing or broken captures", () => {
    for (const bad of [
      capture(base, "unknown"), { ...initial, requestJson: undefined }, { ...initial, requestJson: "{" },
      capture({}), capture({ ...base, messages: "truncated" }), capture({ ...base, messages: [null] }),
    ]) {
      expect(comparePrefix(initial, bad)).toEqual({ relation: "NOT_COMPARABLE" });
      expect(comparePrefix(bad, initial)).toEqual({ relation: "NOT_COMPARABLE" });
    }
  });
});
