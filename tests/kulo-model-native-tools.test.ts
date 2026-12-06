import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels, createProvider, type Api, type AssistantMessage, type Model,
  type Models, type ModelsSimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  AssistantEntry, createRegistry, defineExtension, defineTool, Harness,
  MemoryStorage, type ConversationId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { redactSensitiveText, type CustomModelConfig, type ThinkingLevelOption } from "@kulo/protocol";
import { KuloProviderManager, KuloSettingsDoc, resolveHubConfig, type KuloModelConfig } from "@kulo/hub";
import {
  createCredentialRedactionExtension, redactCredentialData,
  scrubStoredConversationSecrets, wrapRedactedStorage,
} from "../packages/hub/src/credential-redaction.js";
import { MAX_NATIVE_CONTENT_BYTES, nativeContentHash } from "../packages/hub/src/model-native-replay.js";
import {
  addNativeWebSearch, supportsNativeWebSearch, withNativeToolsModels, type NativeSearchMessage,
} from "../packages/hub/src/model-native-tools.js";
import { resolveModelThinkingSelection, withThinkingLevelModels } from "../packages/hub/src/models.js";
import { toProviderModelItem } from "../packages/hub/src/providers.js";
import { applySettingsBlockUpdate } from "../packages/hub/src/settings.js";
import { migrateGoogleXhighOnHydrate } from "../packages/hub/src/settings-role-migration.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { collectContextTools, createHubFixture, reportTurn, textTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const SRC = "https://example.com/primary";
const SSE_HDR = { "Content-Type": "text/event-stream" };
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
type RawBlock = Record<string, unknown>;
type MsgRow = { role: string, content: unknown };
const LVL = (vs: string[]) => vs.map((v) => ({ id: v, label: v, value: v }));
const uMsg = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const sseText = (ev: Array<{ type: string }>, tail = "") =>
  ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + tail;

const mkModel = (api: Api = "openai-responses", over: Partial<Model<Api>> = {}): Model<Api> => ({
  id: "native-m", name: "Native", api, provider: "native-p",
  baseUrl: "https://models.example.com/v1", reasoning: false, input: ["text"],
  contextWindow: 32_000, maxTokens: 4096, cost: ZERO_COST, ...over,
});

const mkAns = (over: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: "assistant", api: "openai-responses", provider: "native-p", model: "native-m",
  content: [{ type: "text", text: "Current facts." }], stopReason: "stop", timestamp: Date.now(),
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...ZERO_COST, total: 0 } },
  ...over,
});

function blockEvents(blocks: RawBlock[], startIdx = 0) {
  const ev: Array<{ type: string, [k: string]: unknown }> = [];
  blocks.forEach((b, offset) => {
    const index = startIdx + offset;
    const init = { ...b };
    const deltas: unknown[] = [];
    if (b.type === "text") {
      init.text = "";
      delete init.citations;
      deltas.push({ type: "text_delta", text: b.text });
      for (const c of (b.citations ?? []) as unknown[]) deltas.push({ type: "citations_delta", citation: c });
    } else if (b.type === "thinking") {
      init.thinking = "";
      init.signature = "";
      const sig = String(b.signature);
      deltas.push(
        { type: "thinking_delta", thinking: b.thinking },
        { type: "signature_delta", signature: sig.slice(0, 3) },
        { type: "signature_delta", signature: sig.slice(3) },
      );
    } else if (b.type === "tool_use" || b.type === "server_tool_use") {
      init.input = {};
      deltas.push({ type: "input_json_delta", partial_json: JSON.stringify(b.input ?? {}) });
    }
    ev.push({ type: "content_block_start", index, content_block: init });
    for (const delta of deltas) ev.push({ type: "content_block_delta", index, delta });
    ev.push({ type: "content_block_stop", index });
  });
  return ev;
}

function claudeSse(blocks: RawBlock[], id: string, stop = "end_turn"): Response {
  const ev: Array<{ type: string, [k: string]: unknown }> = [
    {
      type: "message_start",
      message: {
        id, type: "message", role: "assistant", model: "native-m", content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 },
      },
    },
    ...blockEvents(blocks),
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ];
  return new Response(sseText(ev), { headers: SSE_HDR });
}

function responsesSse(text: string, opts: { annotations?: unknown[], citations?: string[], id?: string } = {}): Response {
  const id = opts.id ?? "r1";
  const part = { type: "output_text", text, ...(opts.annotations ? { annotations: opts.annotations } : {}) };
  const msg = { type: "message", id: `m-${id}`, role: "assistant", content: [part] };
  const ev = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: msg },
    { type: "response.output_text.delta", output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: msg },
    {
      type: "response.completed",
      response: {
        id, status: "completed", output: [msg], ...(opts.citations ? { citations: opts.citations } : {}),
        usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
      },
    },
  ];
  return new Response(sseText(ev, "data: [DONE]\n\n"), { headers: SSE_HDR });
}

function searchedBlocks(sfx: string, url = SRC): RawBlock[] {
  return [
    { type: "server_tool_use", id: `s-${sfx}`, name: "web_search", input: { query: "facts" } },
    {
      type: "web_search_tool_result", tool_use_id: `s-${sfx}`,
      content: [{ type: "web_search_result", url, title: "Primary", encrypted_content: `op-src-${sfx}` }],
    },
    {
      type: "text", text: "Identical answer.",
      citations: [{
        type: "web_search_result_location", url, title: "Primary", cited_text: "Facts", encrypted_index: `op-idx-${sfx}`,
      }],
    },
  ];
}

function mkApiEnv(
  api: "anthropic-messages" | "openai-responses",
  respond: (req: Record<string, unknown>, idx: number) => Response,
  over: Partial<Model<Api>> = {},
) {
  const model = mkModel(api, over);
  const target = createModels();
  const impl = api === "anthropic-messages" ? anthropicMessagesApi() : openAIResponsesApi();
  target.setProvider(createProvider({
    id: model.provider, baseUrl: model.baseUrl, models: [model], api: impl,
    auth: { apiKey: { name: "K", resolve: async () => ({ auth: { apiKey: "syn-ant-key" } }) } },
  }));
  const reqs: Record<string, unknown>[] = [];
  let on = true;
  const http = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as Record<string, unknown>;
    reqs.push(req);
    if (api === "anthropic-messages") expect(JSON.stringify(req)).not.toContain("kulo-native");
    return respond(req, reqs.length - 1);
  });
  const models = withNativeToolsModels(target, { getNativeTools: () => ({ webSearch: on }), fetch: http });
  return {
    model, models, reqs, http,
    disable: () => {
      on = false;
    },
  };
}

const claudeEnv = (respond: (req: Record<string, unknown>, idx: number) => Response, over: Partial<Model<Api>> = {}) =>
  mkApiEnv("anthropic-messages", respond, over);

const realResp = (over: Partial<Model<Api>> = {}, resFn?: () => Response) =>
  mkApiEnv(
    "openai-responses",
    () => (resFn ? resFn() : responsesSse("Current facts.", {
      annotations: [{ type: "url_citation", url: SRC, title: "Primary" }],
    })),
    over,
  );

function stubStream(events: unknown[], result = mkAns(), api: Api = "openai-responses") {
  const model = mkModel(api);
  const payloads: unknown[] = [];
  const fnTools = [{ type: "function", name: "web_search" }, { type: "function", name: "kulo_dispatch" }];
  const streamSimple = vi.fn((_m, _c, opts?: ModelsSimpleStreamOptions) => {
    const s = new AssistantMessageEventStream();
    void (async () => {
      payloads.push(await opts?.onPayload?.({ tools: fnTools }, model));
      for (const e of events) await opts?.onProviderStreamEvent?.(e, model);
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        s.push({ type: "error", reason: result.stopReason, error: result });
      } else {
        s.push({ type: "done", reason: result.stopReason as "stop", message: result });
      }
      s.end(result);
    })();
    return s;
  });
  const target = {
    streamSimple, stream: streamSimple,
    completeSimple: vi.fn(async () => result), complete: vi.fn(async () => result),
  } as unknown as Models;
  return { model, payloads, target, models: withNativeToolsModels(target, { getNativeTools: () => ({ webSearch: true }) }) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Claude native content replay & redaction safety", () => {
  it("preserves opaque blocks across redaction, scrubbing, SQLite restart, and tool rounds", async () => {
    const dir = useTempDir("kulo-nr-");
    const known = "syn-ant-key";
    const redact = (v: string) => redactSensitiveText(v, [known]);
    const rOpts = { isKnownSecret: (v: string) => v.includes(known) };
    const b0 = searchedBlocks("0");
    ((b0[1]!.content as RawBlock[])[0]!).encrypted_content = "sk-opaque_cipher_0123456789";
    ((b0[2]!.citations as RawBlock[])[0]!).encrypted_index = "Bearer opaque_idx_0123456789";
    b0.unshift(
      { type: "thinking", thinking: "Plan", signature: "Bearer opaque_sig_0123456789" },
      { type: "redacted_thinking", data: "sk-opaque_red_0123456789" },
    );
    expect(redact("sk-opaque_cipher_0123456789")).not.toBe("sk-opaque_cipher_0123456789");
    const b1 = searchedBlocks("1");

    const f = claudeEnv((_r, i) => {
      if (i === 0) return claudeSse(b0, "m0");
      if (i === 1) return claudeSse(b1, "m1");
      if (i === 2) return claudeSse([{ type: "tool_use", id: "read-1", name: "web_fetch", input: { url: SRC } }], "m2", "tool_use");
      return claudeSse([{ type: "text", text: "Done." }], "m3");
    });
    const redExt = createCredentialRedactionExtension(redact, rOpts);
    const toolExt = defineExtension({
      name: "nr-tool",
      tools: [defineTool({
        name: "web_fetch", description: "Read", replay: "safe",
        parameters: obj({ url: str() }), execute: async () => ({ output: [{ type: "text", text: "Body." }] }),
      })],
    });
    const reg = createRegistry();
    reg.install(redExt);
    reg.install(toolExt);
    const db = path.join(dir, "kulo.sqlite");
    const openH = async () => Harness.open(
      wrapRedactedStorage(await openNodeSqliteStorage(db), redact, rOpts),
      { models: f.models, registry: reg }, BACKGROUND_CONTEXT,
    );

    let h = await openH();
    registerCleanup(() => h.close(BACKGROUND_CONTEXT));
    const root = await h.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: f.model.provider, modelId: f.model.id }, extensions: [redExt, toolExt] },
    });
    const sendIn = (conv: typeof root, content: string) =>
      conv.submit({ type: "input", content }, BACKGROUND_CONTEXT).then((t) => t.wait(BACKGROUND_CONTEXT));

    const first = await sendIn(root, `Hide ${known}`);
    if (first.status !== "done" || first.type !== "input") throw new Error("not settled");
    const entry = await root.commit((tx) => tx.entry(AssistantEntry, first.answer), BACKGROUND_CONTEXT);
    expect((entry?.model?.[0] as NativeSearchMessage).kuloNativeContent?.blocks).toEqual(b0);
    expect((await sendIn(root, "Again")).status).toBe("done");
    await h.close(BACKGROUND_CONTEXT);
    expect(fs.readFileSync(db).includes(Buffer.from(known))).toBe(false);
    await scrubStoredConversationSecrets(dir, redact, rOpts);

    h = await openH();
    const reopened = await h.root(BACKGROUND_CONTEXT);
    expect((await sendIn(reopened, "Read")).status).toBe("done");
    expect(f.reqs).toHaveLength(4);
    for (const i of [2, 3]) {
      const assts = (f.reqs[i]!.messages as MsgRow[]).filter((m) => m.role === "assistant");
      expect(assts[0]?.content).toEqual(b0);
      expect(assts[1]?.content).toEqual(b1);
      expect(JSON.stringify(f.reqs[i])).not.toContain(known);
    }
    expect(JSON.stringify(f.reqs[3])).toContain("read-1");
    expect(JSON.stringify(f.reqs[3])).toContain("tool_result");

    const one = (sfx: string) => claudeEnv(() => claudeSse(searchedBlocks(sfx), `m-${sfx}`))
      .models.completeSimple(f.model, { messages: [] }) as Promise<NativeSearchMessage>;
    const forged = structuredClone(await one("f"));
    ((forged.kuloNativeContent!.blocks[1]!.content as RawBlock[])[0]!).encrypted_content = known;
    const uRec = {
      kind: "pi.user", model: [{ role: "user", content: "u" }],
      data: { kind: "pi.assistant", model: [forged], signature: known },
    };
    expect(JSON.stringify(redactCredentialData(uRec, redact, { ...rOpts, nativeContent: "records" }))).not.toContain(known);
    const hooks = redExt.hooks![1]!.handlers as { afterTool: (c: unknown, r: unknown) => unknown };
    const tOut = hooks.afterTool({}, { details: { kind: "pi.assistant", model: [forged] }, output: [{ type: "text", text: known }] });
    expect(JSON.stringify(tOut)).not.toContain(known);
    expect(() => redactCredentialData([forged], redact, { ...rOpts, nativeContent: "messages" })).toThrow("凭据不能写入普通状态");

    const plain = await one("p");
    plain.content = [{ type: "text", text: `Plain ${known}` }];
    plain.kuloNativeContent!.blocks[0]!.input = { query: known, signature: known };
    plain.kuloNativeContent!.blocks[2]!.text = `Plain ${known}`;
    plain.kuloNativeContent!.contentHash = nativeContentHash(plain.content);
    expect(JSON.stringify(redactCredentialData([plain], redact, { ...rOpts, nativeContent: "messages" }))).not.toContain(known);
  });

  it("handles toggle-off, provider/model binding, tamper rejection, and large/overflow limits", async () => {
    const fOff = claudeEnv((_r, i) =>
      (i === 0 ? claudeSse(searchedBlocks("off"), "m1") : claudeSse([{ type: "text", text: "Ok." }], "m2")),
    );
    const mOff = await fOff.models.completeSimple(fOff.model, { messages: [] }) as NativeSearchMessage;
    fOff.disable();
    await fOff.models.completeSimple(fOff.model, { messages: [mOff, uMsg("Next")] });
    expect((fOff.reqs[1]!.tools as unknown[] | undefined) ?? []).not.toContainEqual(expect.objectContaining({ name: "web_search" }));
    expect((fOff.reqs[1]!.messages as MsgRow[]).find((m) => m.role === "assistant")?.content).toEqual(searchedBlocks("off"));

    const other = claudeEnv(() => claudeSse([{ type: "text", text: "Other." }], "mo"), { id: "other-m", provider: "other-p" });
    await other.models.completeSimple(other.model, { messages: [mOff, uMsg("Go")] });
    expect(JSON.stringify(other.reqs[0])).not.toContain("op-src-off");
    expect(JSON.stringify(other.reqs[0])).not.toContain("op-idx-off");

    const fT = claudeEnv(() => claudeSse(searchedBlocks("t"), "mt"));
    const mT = await fT.models.completeSimple(fT.model, { messages: [] }) as NativeSearchMessage;
    const bad1 = await fT.models.completeSimple(fT.model, { messages: [{ ...mT, content: [{ type: "text", text: "Edited." }] }] });
    const bad2 = await fT.models.completeSimple(fT.model, { messages: [mT] }, {
      onPayload: (v) => {
        const b = v as { messages: Array<{ content: Array<{ text?: string }> }> };
        for (const m of b.messages) for (const blk of m.content) if (blk.text === "Identical answer.") blk.text = "Hooked.";
        return v;
      },
    });
    expect(bad1.stopReason === "error" && bad1.errorMessage?.includes("无法完整重放")).toBe(true);
    expect(bad2.stopReason === "error" && bad2.errorMessage?.includes("无法完整重放")).toBe(true);
    expect(fT.reqs).toHaveLength(1);

    const bigB = searchedBlocks("big");
    const bigV = `opaque-${"x".repeat(70_000)}`;
    ((bigB[1]!.content as RawBlock[])[0]!).encrypted_content = bigV;
    const fBig = claudeEnv(() => claudeSse(bigB, "mb"));
    const rBig = await fBig.models.completeSimple(fBig.model, { messages: [] }) as NativeSearchMessage;
    expect(((rBig.kuloNativeContent?.blocks[1]?.content as RawBlock[])[0]!).encrypted_content).toBe(bigV);
    ((bigB[1]!.content as RawBlock[])[0]!).encrypted_content = "x".repeat(MAX_NATIVE_CONTENT_BYTES + 1);
    const rOver = await fBig.models.completeSimple(fBig.model, { messages: [] });
    expect(rOver.stopReason === "error" && rOver.errorMessage?.includes("超过保存上限")).toBe(true);
  });
});

describe("Model-native search tools & real Pi runtime", () => {
  it("transforms payloads, strips tracking params, handles errors/aborts, and continues pause_turn", async () => {
    const p = {
      tools: [
        { type: "function", name: "web_search" }, { type: "function", name: "kulo_dispatch" }, { type: "function", name: "web_fetch" },
      ],
      include: ["reasoning.encrypted_content"], tool_choice: "auto",
    };
    const next = addNativeWebSearch(p, mkModel()) as typeof p;
    expect(next.tools).toEqual([
      { type: "function", name: "kulo_dispatch" }, { type: "function", name: "web_fetch" }, { type: "web_search" },
    ]);
    expect(next.include).toEqual(["reasoning.encrypted_content", "web_search_call.action.sources"]);
    expect(p.tools[0]!.name).toBe("web_search");
    expect(addNativeWebSearch(next, mkModel())).toEqual(next);
    expect(toProviderModelItem(mkModel(), { id: "native-m", nativeTools: { webSearch: true } }))
      .toMatchObject({ nativeTools: { webSearch: true } });
    expect(toProviderModelItem(mkModel())).not.toHaveProperty("nativeTools");
    expect(supportsNativeWebSearch("openai-completions")).toBe(false);
    expect(() => addNativeWebSearch({}, mkModel("openai-completions"))).toThrow("当前模型接口");
    expect(addNativeWebSearch({}, mkModel("openai-responses", { baseUrl: "https://openrouter.ai/api/v1" })))
      .toMatchObject({ tools: [{ type: "openrouter:web_search" }] });

    const gCfg = (names: string[]) => ({
      config: {
        tools: [{ functionDeclarations: names.map((name) => ({ name })) }],
        toolConfig: { functionCallingConfig: { mode: "ANY" } },
      },
    });
    for (const api of ["google-generative-ai", "google-vertex"] as const) {
      expect(() => addNativeWebSearch(gCfg(["web_search", "kulo_dispatch"]), mkModel(api)))
        .toThrow("不支持将联网搜索与智能体函数工具同时使用");
      const g = addNativeWebSearch(gCfg(["web_search"]), mkModel(api));
      expect(g).toEqual({ config: { tools: [{ googleSearch: {} }] } });
      expect(addNativeWebSearch(g, mkModel(api))).toEqual(g);
    }

    const trk = `${SRC}?utm_source=openai&msockid=track123`;
    const compEv = {
      type: "response.completed",
      response: {
        output: [
          { type: "web_search_call", action: { sources: [{ url: trk, title: "F" }, { url: "https://example.com/u", title: "U" }] } },
          {
            type: "message",
            content: [{
              type: "output_text",
              annotations: [
                { type: "url_citation", url: trk, title: "Primary" },
                { type: "url_citation", url: "http://169.254.169.254/latest", title: "No" },
              ],
            }],
          },
        ],
      },
    };
    const f1 = stubStream([compEv], mkAns({ content: [{ type: "text", text: `Fact ([ex](${trk})) and \`${trk}\`.` }] }));
    const onP = vi.fn((v) => ({ ...v, fromDurable: true }));
    const onE = vi.fn();
    const r1 = await f1.models.completeSimple(
      f1.model, { messages: [] }, { onPayload: onP, onProviderStreamEvent: onE },
    ) as NativeSearchMessage;
    expect(f1.payloads[0]).toMatchObject({ fromDurable: true, tools: [{ name: "kulo_dispatch" }, { type: "web_search" }] });
    expect(onP).toHaveBeenCalledOnce();
    expect(onE).toHaveBeenCalledOnce();
    expect(r1.content).toEqual([{ type: "text", text: `Fact ([ex](${SRC})) and \`${trk}\`.` }]);
    expect(r1.kuloSearchSources).toEqual([expect.objectContaining({ url: SRC, title: "Primary" })]);

    const cTrk = searchedBlocks("trk", trk);
    cTrk[2]!.text = `Signed ([ex](${trk})).`;
    const cf = claudeEnv((_r, i) => (i === 0 ? claudeSse(cTrk, "m1") : claudeSse([{ type: "text", text: "Ok." }], "m2")));
    const c1 = await cf.models.completeSimple(cf.model, { messages: [] }) as NativeSearchMessage;
    expect(c1.content).toEqual([{ type: "text", text: `Signed ([ex](${trk})).` }]);
    expect(c1.kuloSearchSources).toMatchObject([{ url: SRC, title: "Primary" }]);
    expect((await cf.models.completeSimple(cf.model, { messages: [c1, uMsg("Next")] })).stopReason).toBe("stop");

    const fDis = stubStream([]);
    await withNativeToolsModels(fDis.target, { getNativeTools: () => ({ webSearch: false }) })
      .completeSimple(fDis.model, { messages: [] });
    expect(fDis.target.completeSimple).toHaveBeenCalledOnce();
    expect(fDis.target.streamSimple).not.toHaveBeenCalled();

    for (const api of ["openai-completions", "google-generative-ai", "google-vertex"] as const) {
      const fx = stubStream([], mkAns({ api }), api);
      const ctx = {
        messages: [],
        tools: [
          { name: "web_search", description: "S", parameters: obj({}) },
          { name: "web_fetch", description: "F", parameters: obj({}) },
        ],
      };
      expect((await fx.models.completeSimple(fx.model, ctx)).stopReason).toBe("stop");
      expect(fx.target.completeSimple).toHaveBeenCalledWith(fx.model, ctx, undefined);
      expect(ctx.tools.map((t) => t.name)).toEqual(["web_search", "web_fetch"]);
    }

    const runS = (evs: unknown[], ans?: AssistantMessage, opts?: ModelsSimpleStreamOptions) =>
      stubStream(evs, ans).models.completeSimple(mkModel(), { messages: [] }, opts) as Promise<NativeSearchMessage>;
    expect((await runS([], mkAns({ content: [{ type: "text", text: `[L](${SRC})` }] }))).kuloSearchSources).toBeUndefined();
    for (const stopReason of ["length", "error", "aborted"] as const) {
      const r = await runS([{ type: "url_citation", url: SRC, title: "P" }], mkAns({ stopReason, errorMessage: "401: auth" }));
      expect(r.stopReason === stopReason && r.errorMessage === "401: auth" && !r.kuloSearchSources).toBe(true);
    }
    const gFx = stubStream([], mkAns({ api: "google-generative-ai" }), "google-generative-ai");
    await withNativeToolsModels(gFx.target, { getNativeTools: () => ({ webSearch: true }), fetch: vi.fn() })
      .completeSimple(gFx.model, { messages: [] });
    expect(vi.mocked(gFx.target.streamSimple).mock.calls[0]?.[2]?.fetch).toBeUndefined();

    const eA = await runS([
      { type: "web_search_result_location", url: SRC, title: "P" },
      { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
    ]);
    expect(eA.stopReason === "error" && eA.errorMessage?.includes("max_uses_exceeded") && !eA.kuloSearchSources).toBe(true);
    const eO = await runS([{ type: "web_search_call", status: "failed" }, { type: "url_citation", url: SRC, title: "P" }]);
    expect(eO.stopReason === "error" && eO.errorMessage?.includes("原生搜索调用失败") && !eO.kuloSearchSources).toBe(true);
    const ac = new AbortController();
    const ab = await runS([{ type: "url_citation", url: SRC, title: "P" }], undefined, {
      signal: ac.signal, onProviderStreamEvent: () => ac.abort(),
    });
    expect(ab.stopReason === "aborted" && !ab.kuloSearchSources).toBe(true);

    const pM = mkModel("anthropic-messages");
    const pPay: unknown[] = [];
    const pStream = vi.fn((_m, _c, opts?: ModelsSimpleStreamOptions) => {
      const s = new AssistantMessageEventStream();
      void (async () => {
        const base = { messages: [{ role: "user", content: "Find" }], tools: [{ name: "kulo_dispatch" }] };
        pPay.push(await opts?.onPayload?.(base, pM));
        const first = pPay.length === 1;
        const evs = first
          ? blockEvents([
              { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "ev" } },
              { type: "text", text: "Looking. " },
            ])
          : blockEvents([{
              type: "text", text: "Facts.",
              citations: [{
                type: "web_search_result_location", url: SRC, title: "Ev", cited_text: "Supported", encrypted_index: "ci",
              }],
            }], 1);
        for (const e of evs) await opts?.onProviderStreamEvent?.(e, pM);
        const r = mkAns({
          api: pM.api, content: [{ type: "text", text: first ? "Looking. " : "Facts." }],
          ...(first ? { rawStopReason: "pause_turn" } : {}),
        });
        s.push({ type: "done", reason: "stop", message: r });
        s.end(r);
      })();
      return s;
    });
    const pWrapped = withNativeToolsModels({ streamSimple: pStream } as unknown as Models, {
      getNativeTools: () => ({ webSearch: true }),
    });
    const pRes = await pWrapped.completeSimple(pM, { messages: [] }) as NativeSearchMessage;
    expect(pPay[1]).toMatchObject({
      messages: [
        { role: "user" },
        { role: "assistant", content: [{ type: "server_tool_use", input: { query: "ev" } }, { type: "text", text: "Looking. " }] },
      ],
      tools: [{ name: "kulo_dispatch" }, { type: "web_search_20250305" }],
    });
    expect(pRes.content).toHaveLength(2);
    expect(pRes.usage.totalTokens).toBe(4);
    expect(pRes.kuloSearchSources?.[0]).toMatchObject({ url: SRC, snippet: "Supported" });
  });

  it("runs OpenAI/xAI SDK SSE, honors disableNativeTools, persists citations, and guards origins", async () => {
    const applyNt = (nt: unknown) => {
      const d = KuloSettingsDoc.definition.initial();
      applySettingsBlockUpdate(d, "model", d.revisions.model, {
        customProviders: [{
          id: "api-ns", name: "NS", api: "openai-responses", baseUrl: "https://m.example/v1",
          models: [{ id: "en", nativeTools: nt }, { id: "dis", nativeTools: { webSearch: false } }],
        }],
      });
      return d.model.customProviders?.[0]?.models;
    };
    expect(applyNt({ webSearch: true }))
      .toMatchObject([{ id: "en", nativeTools: { webSearch: true } }, { id: "dis", nativeTools: { webSearch: false } }]);
    for (const bad of [{ webSearch: "yes" }, { executeCode: true }, []]) {
      expect(() => applyNt(bad)).toThrow("原生工具设置无效");
    }

    const r = realResp();
    const out = await r.models.completeSimple(r.model, { messages: [uMsg("S")] }) as NativeSearchMessage;
    expect(out.stopReason).toBe("stop");
    expect(out.kuloSearchSources?.[0]).toMatchObject({ url: SRC, title: "Primary" });
    expect(r.reqs[0]?.tools).toContainEqual({ type: "web_search" });

    const rNo = realResp();
    const up = vi.fn<typeof fetch>(async () => responsesSse('{"ok":true}', { id: "p" }));
    vi.stubGlobal("fetch", up);
    const plain = await rNo.models.completeSimple(
      rNo.model, { messages: [uMsg("C")] },
      { disableNativeTools: true } as Parameters<Models["completeSimple"]>[2],
    );
    expect(plain.stopReason === "stop" && rNo.http.mock.calls.length === 0).toBe(true);
    const sent = JSON.parse(String(up.mock.calls[0]?.[1]?.body)) as { tools?: unknown, plugins?: unknown };
    expect(sent.tools ?? sent.plugins).toBeUndefined();
    vi.unstubAllGlobals();

    const hDur = await Harness.open(new MemoryStorage(), { models: r.models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    registerCleanup(() => hDur.close(BACKGROUND_CONTEXT));
    const root = await hDur.root(BACKGROUND_CONTEXT, { agent: { model: { provider: r.model.provider, modelId: r.model.id } } });
    const done = await (await root.submit({ type: "input", content: "S" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    if (done.status !== "done" || done.type !== "input") throw new Error("not settled");
    const entry = await root.commit((tx) => tx.entry(AssistantEntry, done.answer), BACKGROUND_CONTEXT);
    expect(entry?.model?.[0]).toMatchObject({ kuloSearchSources: [{ url: SRC, title: "Primary" }] });

    const errJson = { error: { message: "bad", code: "unsupported_parameter", param: "tools" } };
    const rErr = realResp({}, () => new Response(JSON.stringify(errJson), { status: 400 }));
    const fail = await rErr.models.completeSimple(rErr.model, { messages: [] }, { maxRetries: 0 });
    expect(fail.stopReason === "error" && /400.*unsupported_parameter.*tools/s.test(fail.errorMessage ?? "")).toBe(true);

    const xUrls = ["https://x.com/i/status/12345", "https://docs.x.ai/docs/guides/live-search"];
    const grok = realResp(
      { id: "grok-4.20", provider: "xai", baseUrl: "https://api.x.ai/v1" },
      () => responsesSse("Grok.", { id: "g", citations: xUrls }),
    );
    const gOut = await grok.models.completeSimple(grok.model, { messages: [uMsg("X")] }) as NativeSearchMessage;
    expect(grok.reqs[0]?.tools).toEqual(expect.arrayContaining([{ type: "web_search" }, { type: "x_search" }]));
    expect(grok.reqs[0]?.include).toBeUndefined();
    expect(gOut.kuloSearchSources?.map((s) => s.url)).toEqual(xUrls);

    const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-nsg-") });
    const cp = (id: string, api: KuloModelConfig["apiMode"], baseUrl: string, preset?: string) =>
      ({ id, name: id, ...(preset ? { preset } : {}), api, baseUrl, models: [{ id: "m" }] });
    pm.syncProviders({
      ...resolveHubConfig().model,
      customProviders: [
        cp("api-openai", "openai-responses", "https://api.openai.com/v1", "openai"),
        cp("api-xai", "openai-responses", "https://api.x.ai/v1", "xai"),
        cp("api-openrouter", "openai-completions", "https://openrouter.ai/api/v1", "openrouter"),
        cp("api-google", "google-generative-ai", "https://generativelanguage.googleapis.com/v1beta", "google"),
        cp("api-hijacked", "openai-responses", "https://newapi.example.com/v1", "openai"),
        cp("custom-newapi", "openai-responses", "https://newapi.example.com/v1"),
      ],
    }, {});
    for (const id of ["api-openai", "api-xai", "api-openrouter", "openai-codex", "xai", "anthropic"]) {
      expect(pm.isOfficialNativeSearchAllowed(id), id).toBe(true);
    }
    for (const id of ["api-google", "api-hijacked", "custom-newapi", "kulo-gateway"]) {
      expect(pm.isOfficialNativeSearchAllowed(id), id).toBe(false);
    }
  });
});

describe("Custom thinking strength levels & response format policy", () => {
  const pid = "api-thinking";
  const mid = "local-think";
  const levels: ThinkingLevelOption[] = [
    { id: "off", label: "关闭", value: "off" },
    { id: "custom-balanced", label: "平衡", value: "low" },
    { id: "custom-deep", label: "深入推理", value: "xhigh" },
  ];
  const tCfg = (
    baseUrl: string, api: KuloModelConfig["apiMode"] = "openai-completions",
    mDef?: CustomModelConfig, extra?: Record<string, unknown>,
  ): KuloModelConfig => ({
    ...resolveHubConfig().model, baseUrl, apiMode: "openai-completions", defaultProvider: pid,
    defaultModel: String(mDef?.id ?? mid), thinkingLevel: "custom-deep", contextWindow: 256_000, gatewayDisabled: true,
    customProviders: [{
      id: pid, name: "T", api, baseUrl, ...extra, models: [mDef ?? { id: mid, reasoning: true, thinkingLevels: levels }],
    }],
  });

  async function mockCap(stream = false) {
    const reqs: Record<string, unknown>[] = [];
    const srv = await createMockHttpServer((req) => {
      if (stream && !req.pathname.endsWith("/chat/completions")) return { data: [{ id: mid }] };
      if (req.text) reqs.push(req.json<Record<string, unknown>>());
      if (!stream) {
        return {
          status: 400,
          body: { error: { message: "cap", code: 400, status: "INVALID_ARGUMENT", type: "invalid_request_error" } },
        };
      }
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null, usage?: unknown) =>
        `data: ${JSON.stringify({
          id: "t", object: "chat.completion.chunk", created: 0, model: mid,
          choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}),
        })}`;
      const c1 = chunk({ role: "assistant", content: "ok" }, null);
      const c2 = chunk({}, "stop", { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
      return { status: 200, headers: SSE_HDR, body: [c1, c2, "data: [DONE]", ""].join("\n\n") };
    });
    return { baseUrl: stream ? `${srv.origin}/v1` : srv.origin, reqs };
  }

  async function setupThink(cfg: KuloModelConfig) {
    const mgr = new KuloProviderManager({ stateDir: useTempDir("kulo-th-") });
    mgr.syncProviders(cfg, {});
    await mgr.setApiKey(pid, "tk");
    const models = withThinkingLevelModels(mgr.models);
    const send = (modelId: string, lv: string, passR = true) => {
      const sel = resolveModelThinkingSelection(models, pid, modelId, lv, cfg);
      const clone = models.getModel(pid, sel.model.modelId)!;
      const run = models.completeSimple(
        clone, { messages: [uMsg("t")] },
        { ...(passR ? { reasoning: sel.thinkingLevel as never } : {}), maxRetries: 0, signal: AbortSignal.timeout(3_000) },
      );
      return { sel, clone, run };
    };
    return { mgr, models, send };
  }

  it("sends native off, budgets, Google XHIGH, concurrent levels, legacy map, and xhigh migration", async () => {
    const offApis = [
      ["openai-responses", "gpt-5"], ["google-generative-ai", "gemini-2.5-flash"], ["anthropic-messages", "claude-sonnet-4"],
    ] as const;
    for (const [api, nid] of offApis) {
      const cap = await mockCap();
      const cfg = tCfg(cap.baseUrl, api, {
        id: nid, reasoning: true, thinkingEnabled: true, thinkingLevelMap: { off: "low" }, thinkingLevels: levels,
      });
      const { mgr, send } = await setupThink(cfg);
      for (const dis of [false, true]) {
        cfg.customProviders[0]!.models[0]!.thinkingEnabled = !dis;
        mgr.syncProviders(cfg, {});
        const { sel, clone, run } = send(nid, dis ? "custom-deep" : "off", false);
        expect(sel.thinkingLevel === "off" && clone.reasoning).toBe(true);
        await run;
      }
      expect(cap.reqs).toHaveLength(2);
      for (const r of cap.reqs) {
        if (api === "openai-responses") expect(r.reasoning).toMatchObject({ effort: "none" });
        else if (api === "google-generative-ai") expect(r.generationConfig).toMatchObject({ thinkingConfig: { thinkingBudget: 0 } });
        else expect(r.thinking).toEqual({ type: "disabled" });
      }
      expect(mgr.models.getModel(pid, nid)!.thinkingLevelMap?.off).toBe("low");
    }

    const capA = await mockCap();
    const { send: sA } = await setupThink(tCfg(capA.baseUrl, "anthropic-messages", {
      id: "claude-sonnet-4", reasoning: true, thinkingEnabled: true,
      thinkingLevels: [{ id: "cl", label: "轻", value: "low" }, { id: "ch", label: "深", value: "high" }],
    }));
    for (const lv of ["cl", "ch"]) await sA("claude-sonnet-4", lv).run;
    const tLow = capA.reqs[0]!.thinking as { type: string, budget_tokens: number };
    const tHigh = capA.reqs[1]!.thinking as { type: string, budget_tokens: number };
    expect(tLow.type === "enabled" && tHigh.type === "enabled" && tHigh.budget_tokens > tLow.budget_tokens).toBe(true);

    for (const api of ["google-generative-ai", "google-vertex"] as const) {
      const capG = await mockCap();
      const vx = api === "google-vertex" ? { vertexProject: "test-proj", vertexLocation: "global" } : {};
      const cfgG = tCfg(capG.baseUrl, api, {
        id: "gemini-4-neon", reasoning: true, thinkingEnabled: true,
        thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
        thinkingLevels: LVL(["low", "medium", "high", "xhigh"]),
      }, vx);
      const { send: sG } = await setupThink(cfgG);
      const { sel, run } = sG("gemini-4-neon", "xhigh");
      expect(sel.thinkingLevel).toBe("xhigh");
      await run;
      expect(capG.reqs[0]!.generationConfig)
        .toMatchObject({ thinkingConfig: { includeThoughts: true, thinkingLevel: "XHIGH" } });
    }

    const st = await mockCap(true);
    const cfgS = tCfg(st.baseUrl);
    const { mgr, models, send } = await setupThink(cfgS);
    const origM = mgr.models.getModel(pid, mid)!;
    const outs = await Promise.all(["custom-balanced", "custom-deep", "off"].map((l) => send(mid, l).run));
    expect(st.reqs.map((r) => r.reasoning_effort).sort()).toEqual(["low", "none", "xhigh"]);
    expect(st.reqs.every((r) => r.model === mid) && outs.every((o) => o.model === mid && o.stopReason === "stop")).toBe(true);
    expect(mgr.models.getModel(pid, mid) === origM && origM.thinkingLevelMap === undefined).toBe(true);
    expect(models.getModels(pid).map((m) => m.id)).toEqual([mid]);

    cfgS.customProviders[0]!.models[0]!.reasoning = false;
    mgr.syncProviders(cfgS, {});
    const offRes = send(mid, "custom-deep");
    expect(offRes.sel.thinkingLevel).toBe("off");
    await offRes.run;
    expect(st.reqs.at(-1)!.reasoning_effort).toBeUndefined();

    cfgS.customProviders[0]!.models = [{ id: mid, reasoning: true, thinkingLevelMap: { medium: "high" } }];
    mgr.syncProviders(cfgS, {});
    const legRes = send(mid, "medium");
    expect(legRes.sel.model.modelId).toBe(mid);
    await legRes.run;
    expect(st.reqs.at(-1)!.reasoning_effort).toBe("high");

    const lv3 = ["low", "medium", "high"];
    const mkG = (id: string) => ({
      id, reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
      thinkingLevels: LVL(lv3),
    });
    const mDoc = {
      model: {
        ...resolveHubConfig().model,
        customProviders: [{
          id: "api-g", name: "G", api: "google-generative-ai" as const,
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          models: [mkG("gemini-4-neon"), mkG("gemini-4-carbon")],
        }],
      },
      externalClients: {
        "antigravity:local": {
          id: "antigravity:local", kind: "antigravity" as const, envId: "local", updatedAt: 1,
          models: ["gemini-4-neon", "gemini-4-carbon"].map((id) => ({
            id, name: id, efforts: [...lv3], effortCapability: "supported" as const,
          })),
        },
      },
    };
    migrateGoogleXhighOnHydrate(mDoc);
    const [neon, carbon] = mDoc.model.customProviders[0]!.models;
    expect(neon!.thinkingLevelMap?.xhigh).toBe("xhigh");
    expect(neon!.thinkingLevels?.map((l) => l.id)).toEqual([...lv3, "xhigh"]);
    expect(carbon!.thinkingLevels?.map((l) => l.id)).toEqual(lv3);
    const [extN, extC] = mDoc.externalClients["antigravity:local"]!.models;
    expect(extN!.efforts).toEqual([...lv3, "xhigh"]);
    expect(extC!.efforts).toEqual(lv3);
  });

  it("validates, normalizes roles/defaults, persists across restart, and runs a Hub turn", async () => {
    const api = await mockCap(true);
    const dir = useTempDir("kulo-th-hub-");
    const hub = await openTestHub({
      config: {
        stateDir: dir, enableLocalEnv: true, watchdogMinutes: 0,
        memory: { ...resolveHubConfig().memory, enabled: false }, model: tCfg(api.baseUrl),
      },
    });
    registerCleanup(() => hub.close());

    await hub.setProviderApiKey(pid, "tk");
    await hub.sendUserMessage("用一句话回复");
    await expect.poll(async () => (await hub.getTopicView()).live.busy, { timeout: 5_000 }).toBe(false);
    const view = await hub.getTopicView();
    expect(view.live.runFailure).toBeUndefined();
    expect(api.reqs[0]!.reasoning_effort).toBe("xhigh");
    expect(JSON.stringify(view)).not.toContain("kulo-thinking:");
    expect((await hub.computeUsageStats("today")).models.map((m) => m.model)).toEqual([mid]);

    const b0 = hub.getSettingsView();
    const arch = { ...b0.blocks.roles.value.architect!, provider: pid, modelId: mid, thinkingLevel: "custom-deep" };
    await hub.updateSettingsBlock("roles", b0.blocks.roles.revision, { ...b0.blocks.roles.value, architect: arch });
    const orig = hub.getSettingsView();
    const setC = (patch: Record<string, unknown>, mPatch: Record<string, unknown> = {}) => {
      const m = hub.getSettingsView().blocks.model;
      return hub.updateSettingsBlock("model", m.revision, {
        ...m.value, ...mPatch, customProviders: [{ ...m.value.customProviders![0]!, ...patch }],
      });
    };

    const badLvs = [
      [{ id: "cx", label: "", value: "high" }], [{ id: "cx", label: "A", value: "" }],
      [{ id: "s", label: "A", value: "high" }, { id: "s", label: "B", value: "low" }],
      [{ id: "a", label: "A", value: "high" }, { id: "b", label: "A", value: "low" }],
    ];
    for (const inv of badLvs) {
      await expect(setC({ models: [{ id: mid, thinkingLevels: inv }] })).rejects.toMatchObject({ status: 400 });
    }
    const apiErrs: Array<[Record<string, unknown>, string]> = [
      [{ api: "google-generative-ai", models: [{ id: mid, thinkingLevels: [{ id: "max", label: "极", value: "max" }] }] }, "Google API 不支持"],
      [{ api: "anthropic-messages", models: [{ id: mid, thinkingLevels: [{ id: "u", label: "极", value: "ultra" }] }] }, "此 API 不支持"],
      [{
        models: [{
          id: mid, reasoning: true, thinkingEnabled: false,
          thinkingLevelMap: { off: null }, thinkingLevels: levels.filter((l) => l.value !== "off"),
        }],
      }, "不支持关闭思考"],
    ];
    for (const [patch, err] of apiErrs) await expect(setC(patch)).rejects.toThrow(err);

    const norm = await setC({ models: [{ id: mid, reasoning: true, thinkingLevels: levels.filter((l) => l.id !== "custom-deep") }] });
    expect(norm.settings.blocks.model.value.thinkingLevel).toBe("off");
    expect(norm.settings.blocks.roles.value.architect!.thinkingLevel).toBe("auto");
    expect(norm.settings.blocks.roles.revision).toBe(orig.blocks.roles.revision + 1);
    await expect(hub.updateSettingsBlock("roles", orig.blocks.roles.revision, orig.blocks.roles.value))
      .rejects.toMatchObject({ status: 409 });

    const noOff = await setC({ models: [{ id: mid, reasoning: true, thinkingLevels: [levels[1]!] }] }, { thinkingLevel: "custom-deep" });
    expect(noOff.settings.blocks.model.value.thinkingLevel).toBe("custom-balanced");
    const dis = await setC({ models: [{ id: mid, reasoning: true, thinkingEnabled: false, thinkingLevels: levels }] });
    expect(dis.settings.blocks.model.value.thinkingLevel).toBe("off");
    expect((await hub.listProviders()).find((p) => p.id === pid)!.models[0])
      .toMatchObject({ reasoning: true, thinkingEnabled: false, supportedThinkingLevels: ["off"] });
    const legNon = await setC({ models: [{ id: mid, reasoning: false, thinkingEnabled: false, thinkingLevelMap: { off: null } }] });
    expect(legNon.settings.blocks.model.value.thinkingLevel).toBe("off");

    const changed = [...levels, { id: "custom-verification", label: "交叉验证", value: "high" }];
    await setC({ models: [{ id: mid, reasoning: true, thinkingLevels: changed }] }, { thinkingLevel: "custom-verification" });
    await hub.close();

    const reopened = await openTestHub({
      config: { stateDir: dir, enableLocalEnv: false, memory: { ...resolveHubConfig().memory, enabled: false } },
    });
    registerCleanup(() => reopened.close());
    expect(reopened.getSettingsView().blocks.model.value.thinkingLevel).toBe("custom-verification");
    expect((await reopened.listProviders()).find((p) => p.id === pid)!.models[0])
      .toMatchObject({ thinkingLevels: changed, supportedThinkingLevels: changed.map((l) => l.id) });
  });

  it("keeps format guidance & tools in root/topic and prunes Orchestrator tools on Worker", async () => {
    const ex = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
    const reqs: TranscriptContext[] = [];
    const sec = (r: TranscriptContext): Record<string, string> =>
      Object.assign({}, ...r.messages.flatMap((m) => (m.role === "system" ? [m.sections ?? {}] : [])));
    const fx = await createHubFixture({
      prefix: "kulo-fmt-", provider: "fmt-test", modelId: "test", enableLocalEnv: true,
      respond: (ctx) => {
        reqs.push(JSON.parse(JSON.stringify(ctx)) as TranscriptContext);
        return sec(ctx).kulo_orchestrator ? textTurn("文字回答。") : reportTurn("已整理。");
      },
    });
    const check = (r: TranscriptContext) => {
      const p = sec(r);
      expect(p.kulo_orchestrator).toMatch(/Respect any user-requested format/);
      expect(p.kulo_content).toBeUndefined();
      expect(p.kulo_skills).toContain("genui-cards");
      expect(p.kulo_skills).toContain("diagram-design");
      const tools = [...collectContextTools(r)];
      expect(tools).toEqual(expect.arrayContaining(["kulo_ui_show", "tool_search", "kulo_skill_read"]));
      expect(tools).not.toContain("kulo_ui_diagram");
    };

    const topic = await fx.hub.createTopic("回答形式回归");
    for (const t of [{ id: "root", conversationId: Number(fx.hub.rootConversation.id) }, topic]) {
      await (await fx.hub.sendUserMessage("简单解释", { topicId: t.id })).wait(BACKGROUND_CONTEXT);
      check(reqs.filter((r) => sec(r).kulo_orchestrator).at(-1)!);
      const conv = (await fx.hub.harness.conversation(t.conversationId as ConversationId, BACKGROUND_CONTEXT))!;
      expect((await conv.agent(BACKGROUND_CONTEXT)).deferred.map((x) => x.name)).toEqual(
        expect.arrayContaining(["kulo_ui_update", "kulo_media_capabilities", "kulo_generate_image", "kulo_generate_video"]),
      );
      const s = fx.hub.getSettingsView().blocks.presentation;
      await fx.hub.updateSettingsBlock("presentation", s.revision, { ...s.value, agentName: "小墨" });
      await (await fx.hub.sendUserMessage("简单解释", { topicId: t.id })).wait(BACKGROUND_CONTEXT);
      const re = reqs.filter((r) => sec(r).kulo_orchestrator).at(-1)!;
      check(re);
      expect(sec(re).kulo_orchestrator).toContain("You are 小墨");
      expect(await fx.hub.uiCards.snapshot(t.conversationId)).toEqual([]);
      expect(await fx.hub.mediaJobs.list()).toEqual([]);
    }

    const ticket = await fx.hub.dispatchTicket({ commandId: "fmt-w", title: "说明", goal: "整理", scope: "仅文字" });
    await vi.waitFor(() => expect(reqs.some((r) => collectContextTools(r).has("kulo_report"))).toBe(true));
    const worker = reqs.find((r) => collectContextTools(r).has("kulo_report"))!;
    expect(sec(worker).kulo_orchestrator ?? sec(worker).kulo_content).toBeUndefined();
    expect(sec(worker).kulo_worker_mandate).toContain("Your output goes to the coordinating assistant for review");
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))!;
    const wConv = (await fx.hub.harness.conversation(st.tickets[ticket.id]!.workerConversationId as ConversationId, BACKGROUND_CONTEXT))!;
    const wAgent = await wConv.agent(BACKGROUND_CONTEXT);
    expect(wAgent.deferred.map((t) => t.name)).toContain("kulo_generate_image");
    for (const ban of ["kulo_ui_show", "kulo_ui_update", "kulo_inspect_asset"]) {
      expect(collectContextTools(worker).has(ban) || wAgent.callable.map((t) => t.name).includes(ban)).toBe(false);
    }
    await vi.waitFor(async () => {
      const snap = await fx.hub.getBoardSnapshot(BACKGROUND_CONTEXT);
      expect(snap.tickets.find((x) => x.id === ticket.id)?.status).toBe("ready");
    });
    expect(await fx.hub.mediaJobs.list()).toEqual([]);
  });
});
