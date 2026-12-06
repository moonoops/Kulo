import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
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
import { resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import {
  createCredentialRedactionExtension, redactCredentialData,
  scrubStoredConversationSecrets, wrapRedactedStorage,
} from "../packages/hub/src/credential-redaction.js";
import { MAX_NATIVE_CONTENT_BYTES, nativeContentHash } from "../packages/hub/src/model-native-tools.js";
import {
  addNativeWebSearch, supportsNativeWebSearch, withNativeToolsModels, type NativeSearchMessage,
} from "../packages/hub/src/model-native-tools.js";
import { resolveModelThinkingSelection, withThinkingLevelModels } from "../packages/hub/src/models.js";
import { toProviderModelItem } from "../packages/hub/src/providers.js";
import { applySettingsBlockUpdate } from "../packages/hub/src/settings.js";
import { migrateGoogleXhighOnHydrate } from "../packages/hub/src/settings-roles.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  collectContextTools, createHubFixture, extractSkillCatalog, reportTurn,
  sendAndWait, textTurn, waitForTicketStatus, waitForTopicSettled,
} from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const OAI = "openai-completions" as const;
const RESP = "openai-responses" as const;
const ANT = "anthropic-messages" as const;
const GEM = "google-generative-ai" as const;
const VTX = "google-vertex" as const;
const M = "native-m";
const P = "native-p";
const K = "syn-ant-key";
const SRC = "https://ex.test/p";
const SSE_HDR = { "Content-Type": "text/event-stream" };
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const LV3 = ["low", "medium", "high"];
type RawBlock = Record<string, unknown>;
type MsgRow = { role: string, content: unknown };
const js = JSON.stringify;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const match = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const oc = (o: Record<string, unknown>) => expect.objectContaining(o);
const ac = (a: unknown[]) => expect.arrayContaining(a);
const noStr = (v: unknown, s: string) => expect(js(v)).not.toContain(s);
const LVL = (vs: string[]) => vs.map((v) => ({ id: v, label: v, value: v }));
const txt = (text: string, ex: RawBlock = {}): RawBlock => ({ type: "text", text, ...ex });
const fnT = (name: string) => ({ type: "function", name });
const uMsg = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const enc0 = (blocks: RawBlock[]) => (blocks[1]!.content as RawBlock[])[0]!;
const sseText = (ev: Array<{ type: string }>, tail = "") =>
  ev.map((e) => `event: ${e.type}\ndata: ${js(e)}\n\n`).join("") + tail;

const mkModel = (api: Api = RESP, over: Partial<Model<Api>> = {}): Model<Api> => ({
  id: M, name: "N", api, provider: P, baseUrl: "https://m.test/v1", reasoning: false,
  input: ["text"], contextWindow: 32_000, maxTokens: 4096, cost: ZERO, ...over,
});
const mkAns = (over: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: "assistant", api: RESP, provider: P, model: M, content: [txt("Facts.") as never],
  stopReason: "stop", timestamp: Date.now(),
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...ZERO, total: 0 } },
  ...over,
});
const okStopErr = (r: NativeSearchMessage, sub?: string, reason: "error" | "aborted" = "error") =>
  expect(r.stopReason === reason && (!sub || Boolean(r.errorMessage?.includes(sub))) && !r.kuloSearchSources).toBe(true);

function blockEvents(blocks: RawBlock[], startIdx = 0) {
  const ev: Array<{ type: string, [k: string]: unknown }> = [];
  blocks.forEach((b, off) => {
    const index = startIdx + off;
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
      deltas.push({ type: "input_json_delta", partial_json: js(b.input ?? {}) });
    }
    ev.push({ type: "content_block_start", index, content_block: init });
    for (const delta of deltas) ev.push({ type: "content_block_delta", index, delta });
    ev.push({ type: "content_block_stop", index });
  });
  return ev;
}

const claudeSse = (blocks: RawBlock[], id: string, stop = "end_turn") => new Response(sseText([
  { type: "message_start", message: { id, type: "message", role: "assistant", model: M, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } },
  ...blockEvents(blocks),
  { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 8 } },
  { type: "message_stop" },
]), { headers: SSE_HDR });

function responsesSse(text: string, opts: { annotations?: unknown[], citations?: string[], id?: string } = {}) {
  const id = opts.id ?? "r1";
  const part = { type: "output_text", text, ...(opts.annotations ? { annotations: opts.annotations } : {}) };
  const msg = { type: "message", id: `m-${id}`, role: "assistant", content: [part] };
  const completed = {
    id, status: "completed", output: [msg], ...(opts.citations ? { citations: opts.citations } : {}),
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  };
  return new Response(sseText([
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: msg },
    { type: "response.output_text.delta", output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: msg },
    { type: "response.completed", response: completed },
  ], "data: [DONE]\n\n"), { headers: SSE_HDR });
}

const searchedBlocks = (sfx: string, url = SRC): RawBlock[] => [
  { type: "server_tool_use", id: `s-${sfx}`, name: "web_search", input: { query: "q" } },
  { type: "web_search_tool_result", tool_use_id: `s-${sfx}`, content: [{ type: "web_search_result", url, title: "P", encrypted_content: `op-src-${sfx}` }] },
  txt("Same.", { citations: [{ type: "web_search_result_location", url, title: "P", cited_text: "F", encrypted_index: `op-idx-${sfx}` }] }),
];

function mkApiEnv(api: typeof ANT | typeof RESP, respond: (req: Record<string, unknown>, idx: number) => Response, over: Partial<Model<Api>> = {}) {
  const model = mkModel(api, over);
  const target = createModels();
  target.setProvider(createProvider({
    id: model.provider, baseUrl: model.baseUrl, models: [model],
    api: api === ANT ? anthropicMessagesApi() : openAIResponsesApi(),
    auth: { apiKey: { name: "K", resolve: async () => ({ auth: { apiKey: K } }) } },
  }));
  const reqs: Record<string, unknown>[] = [];
  let on = true;
  const http = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as Record<string, unknown>;
    reqs.push(req);
    if (api === ANT) noStr(req, "kulo-native");
    return respond(req, reqs.length - 1);
  });
  const models = withNativeToolsModels(target, { getNativeTools: () => ({ webSearch: on }), fetch: http });
  const run = (messages: unknown[] = [], opts?: ModelsSimpleStreamOptions) =>
    models.completeSimple(model, { messages } as never, opts) as Promise<NativeSearchMessage>;
  return {
    model, models, reqs, http, run,
    disable: () => {
      on = false;
    },
  };
}

const claudeEnv = (
  turns: Array<RawBlock[] | [RawBlock[], string]>,
  over: Partial<Model<Api>> = {},
) => mkApiEnv(ANT, (_r, i) => {
  const t = turns[Math.min(i, turns.length - 1)]!;
  return Array.isArray(t[0]) ? claudeSse(t[0], `m${i}`, t[1] as string) : claudeSse(t as RawBlock[], `m${i}`);
}, over);

const realResp = (over: Partial<Model<Api>> = {}, resFn?: () => Response) =>
  mkApiEnv(RESP, () => (resFn ? resFn() : responsesSse("Facts.", { annotations: [{ type: "url_citation", url: SRC, title: "P" }] })), over);

function stubStream(events: unknown[], result = mkAns(), api: Api = RESP) {
  const model = mkModel(api);
  const payloads: unknown[] = [];
  const streamSimple = vi.fn((_m, _c, opts?: ModelsSimpleStreamOptions) => {
    const s = new AssistantMessageEventStream();
    void (async () => {
      payloads.push(await opts?.onPayload?.({ tools: [fnT("web_search"), fnT("kulo_dispatch")] }, model));
      for (const e of events) await opts?.onProviderStreamEvent?.(e, model);
      const err = result.stopReason === "error" || result.stopReason === "aborted";
      s.push(err ? { type: "error", reason: result.stopReason as "error", error: result } : { type: "done", reason: result.stopReason as "stop", message: result });
      s.end(result);
    })();
    return s;
  });
  const target = {
    streamSimple, stream: streamSimple,
    completeSimple: vi.fn(async () => result), complete: vi.fn(async () => result),
  } as unknown as Models;
  const models = withNativeToolsModels(target, { getNativeTools: () => ({ webSearch: true }) });
  const run = (opts?: ModelsSimpleStreamOptions) =>
    models.completeSimple(model, { messages: [] }, opts) as Promise<NativeSearchMessage>;
  return { model, payloads, target, models, run };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Claude native content replay & redaction safety", () => {
  it("preserves opaque blocks across redaction, scrubbing, SQLite restart, and tool rounds", async () => {
    const dir = useTempDir("kulo-nr-");
    const redact = (v: string) => redactSensitiveText(v, [K]);
    const rOpts = { isKnownSecret: (v: string) => v.includes(K) };
    const b0 = searchedBlocks("0");
    enc0(b0).encrypted_content = "sk-opaque_cipher_0123456789";
    ((b0[2]!.citations as RawBlock[])[0]!).encrypted_index = "Bearer opaque_idx_0123456789";
    b0.unshift(
      { type: "thinking", thinking: "Plan", signature: "Bearer opaque_sig_0123456789" },
      { type: "redacted_thinking", data: "sk-opaque_red_0123456789" },
    );
    expect(redact("sk-opaque_cipher_0123456789")).not.toBe("sk-opaque_cipher_0123456789");
    const b1 = searchedBlocks("1");
    const f = claudeEnv([b0, b1, [[{ type: "tool_use", id: "read-1", name: "web_fetch", input: { url: SRC } }], "tool_use"], [txt("Done.")]]);
    const redExt = createCredentialRedactionExtension(redact, rOpts);
    const toolExt = defineExtension({
      name: "nr-tool",
      tools: [defineTool({
        name: "web_fetch", description: "R", replay: "safe", parameters: obj({ url: str() }),
        execute: async () => ({ output: [{ type: "text", text: "Body." }] }),
      })],
    });
    const reg = createRegistry();
    reg.install(redExt);
    reg.install(toolExt);
    const db = path.join(dir, "kulo.sqlite");
    const openH = async () => Harness.open(
      wrapRedactedStorage(await openNodeSqliteStorage(db), redact, rOpts), { models: f.models, registry: reg }, BG,
    );

    let h = await openH();
    registerCleanup(() => h.close(BG));
    const root = await h.root(BG, { agent: { model: { provider: P, modelId: M }, extensions: [redExt, toolExt] } });
    const sendIn = (conv: typeof root, content: string) =>
      conv.submit({ type: "input", content }, BG).then((t) => t.wait(BG));

    const first = await sendIn(root, `Hide ${K}`);
    if (first.status !== "done" || first.type !== "input") throw new Error("not settled");
    const entry = await root.commit((tx) => tx.entry(AssistantEntry, first.answer), BG);
    eq((entry?.model?.[0] as NativeSearchMessage).kuloNativeContent?.blocks, b0);
    eq((await sendIn(root, "Again")).status, "done");
    await h.close(BG);
    expect(fs.readFileSync(db).includes(Buffer.from(K))).toBe(false);
    await scrubStoredConversationSecrets(dir, redact, rOpts);

    h = await openH();
    eq((await sendIn(await h.root(BG), "Read")).status, "done");
    expect(f.reqs).toHaveLength(4);
    for (const i of [2, 3]) {
      const assts = (f.reqs[i]!.messages as MsgRow[]).filter((m) => m.role === "assistant");
      eq([assts[0]?.content, assts[1]?.content], [b0, b1]);
      noStr(f.reqs[i], K);
    }
    expect(js(f.reqs[3])).toContain("read-1");
    expect(js(f.reqs[3])).toContain("tool_result");

    const one = (sfx: string) => claudeEnv([searchedBlocks(sfx)]).run();
    const forged = structuredClone(await one("f"));
    enc0(forged.kuloNativeContent!.blocks).encrypted_content = K;
    const uRec = { kind: "pi.user", model: [{ role: "user", content: "u" }], data: { kind: "pi.assistant", model: [forged], signature: K } };
    noStr(redactCredentialData(uRec, redact, { ...rOpts, nativeContent: "records" }), K);
    const hooks = redExt.hooks![1]!.handlers as { afterTool: (c: unknown, r: unknown) => unknown };
    noStr(hooks.afterTool({}, { details: { kind: "pi.assistant", model: [forged] }, output: [txt(K)] }), K);
    expect(() => redactCredentialData([forged], redact, { ...rOpts, nativeContent: "messages" })).toThrow("凭据不能写入普通状态");

    const plain = await one("p");
    plain.content = [txt(`P ${K}`) as never];
    plain.kuloNativeContent!.blocks[0]!.input = { query: K, signature: K };
    plain.kuloNativeContent!.blocks[2]!.text = `P ${K}`;
    plain.kuloNativeContent!.contentHash = nativeContentHash(plain.content);
    noStr(redactCredentialData([plain], redact, { ...rOpts, nativeContent: "messages" }), K);
  });

  it("handles toggle-off, provider/model binding, tamper rejection, and large/overflow limits", async () => {
    const fOff = claudeEnv([searchedBlocks("off"), [txt("Ok.")]]);
    const mOff = await fOff.run();
    fOff.disable();
    await fOff.run([mOff, uMsg("Next")]);
    expect((fOff.reqs[1]!.tools as unknown[] | undefined) ?? []).not.toContainEqual(oc({ name: "web_search" }));
    eq((fOff.reqs[1]!.messages as MsgRow[]).find((m) => m.role === "assistant")?.content, searchedBlocks("off"));

    const other = claudeEnv([[txt("O.")]], { id: "m2", provider: "p2" });
    await other.run([mOff, uMsg("Go")]);
    expect(js(other.reqs[0])).not.toMatch(/op-(src|idx)-off/);

    const fT = claudeEnv([searchedBlocks("t")]);
    const mT = await fT.run();
    okStopErr(await fT.run([{ ...mT, content: [txt("Edited.") as never] }]), "无法完整重放");
    okStopErr(await fT.run([mT], {
      onPayload: (v) => {
        for (const m of (v as { messages: Array<{ content: Array<{ text?: string }> }> }).messages) {
          for (const blk of m.content) if (blk.text === "Same.") blk.text = "Hooked.";
        }
        return v;
      },
    }), "无法完整重放");
    expect(fT.reqs).toHaveLength(1);

    const bigB = searchedBlocks("big");
    const bigV = `opaque-${"x".repeat(70_000)}`;
    enc0(bigB).encrypted_content = bigV;
    const fBig = claudeEnv([bigB]);
    eq(enc0((await fBig.run()).kuloNativeContent!.blocks).encrypted_content, bigV);
    enc0(bigB).encrypted_content = "x".repeat(MAX_NATIVE_CONTENT_BYTES + 1);
    okStopErr(await fBig.run(), "超过保存上限");
  });
});

describe("Model-native search tools & real Pi runtime", () => {
  it("transforms payloads, strips tracking params, handles errors/aborts, and continues pause_turn", async () => {
    const p = {
      tools: [fnT("web_search"), fnT("kulo_dispatch"), fnT("web_fetch")],
      include: ["reasoning.encrypted_content"], tool_choice: "auto",
    };
    const next = addNativeWebSearch(p, mkModel()) as typeof p;
    eq(next.tools, [fnT("kulo_dispatch"), fnT("web_fetch"), { type: "web_search" }]);
    eq(next.include, ["reasoning.encrypted_content", "web_search_call.action.sources"]);
    eq([p.tools[0]!.name, addNativeWebSearch(next, mkModel())], ["web_search", next]);
    match(toProviderModelItem(mkModel(), { id: M, nativeTools: { webSearch: true } }), { nativeTools: { webSearch: true } });
    expect(toProviderModelItem(mkModel())).not.toHaveProperty("nativeTools");
    expect(supportsNativeWebSearch(OAI)).toBe(false);
    expect(() => addNativeWebSearch({}, mkModel(OAI))).toThrow("当前模型接口");
    match(addNativeWebSearch({}, mkModel(RESP, { baseUrl: "https://openrouter.ai/api/v1" })), { tools: [{ type: "openrouter:web_search" }] });

    const gCfg = (names: string[]) => ({
      config: { tools: [{ functionDeclarations: names.map((name) => ({ name })) }], toolConfig: { functionCallingConfig: { mode: "ANY" } } },
    });
    for (const api of [GEM, VTX] as const) {
      expect(() => addNativeWebSearch(gCfg(["web_search", "kulo_dispatch"]), mkModel(api))).toThrow("不支持将联网搜索与智能体函数工具同时使用");
      const g = addNativeWebSearch(gCfg(["web_search"]), mkModel(api));
      eq([g, addNativeWebSearch(g, mkModel(api))], [{ config: { tools: [{ googleSearch: {} }] } }, g]);
    }

    const trk = `${SRC}?utm_source=openai&msockid=track123`;
    const compEv = {
      type: "response.completed",
      response: {
        output: [
          { type: "web_search_call", action: { sources: [{ url: trk, title: "F" }, { url: "https://ex.test/u", title: "U" }] } },
          { type: "message", content: [{ type: "output_text", annotations: [{ type: "url_citation", url: trk, title: "P" }, { type: "url_citation", url: "http://169.254.169.254/latest", title: "No" }] }] },
        ],
      },
    };
    const f1 = stubStream([compEv], mkAns({ content: [txt(`F ([ex](${trk})) \`${trk}\`.`) as never] }));
    const onP = vi.fn((v) => ({ ...v, fromDurable: true }));
    const onE = vi.fn();
    const r1 = await f1.run({ onPayload: onP, onProviderStreamEvent: onE });
    match(f1.payloads[0], { fromDurable: true, tools: [{ name: "kulo_dispatch" }, { type: "web_search" }] });
    eq([onP.mock.calls.length, onE.mock.calls.length], [1, 1]);
    eq([r1.content, r1.kuloSearchSources], [[txt(`F ([ex](${SRC})) \`${trk}\`.`)], [oc({ url: SRC, title: "P" })]]);

    const cTrk = searchedBlocks("trk", trk);
    cTrk[2]!.text = `S ([ex](${trk})).`;
    const cf = claudeEnv([cTrk, [txt("Ok.")]]);
    const c1 = await cf.run();
    eq(c1.content, [txt(`S ([ex](${trk})).`)]);
    match(c1.kuloSearchSources, [{ url: SRC, title: "P" }]);
    eq((await cf.run([c1, uMsg("Next")])).stopReason, "stop");

    const fDis = stubStream([]);
    await withNativeToolsModels(fDis.target, { getNativeTools: () => ({ webSearch: false }) }).completeSimple(fDis.model, { messages: [] });
    expect(fDis.target.completeSimple).toHaveBeenCalledOnce();
    expect(fDis.target.streamSimple).not.toHaveBeenCalled();

    for (const api of [OAI, GEM, VTX] as const) {
      const fx = stubStream([], mkAns({ api }), api);
      const ctx = { messages: [], tools: [{ name: "web_search", description: "S", parameters: obj({}) }, { name: "web_fetch", description: "F", parameters: obj({}) }] };
      eq((await fx.models.completeSimple(fx.model, ctx)).stopReason, "stop");
      expect(fx.target.completeSimple).toHaveBeenCalledWith(fx.model, ctx, undefined);
      eq(ctx.tools.map((t) => t.name), ["web_search", "web_fetch"]);
    }

    const runS = (evs: unknown[], ans?: AssistantMessage, opts?: ModelsSimpleStreamOptions) => stubStream(evs, ans).run(opts);
    const cit = { type: "url_citation", url: SRC, title: "P" };
    expect((await runS([], mkAns({ content: [txt(`[L](${SRC})`) as never] }))).kuloSearchSources).toBeUndefined();
    for (const stopReason of ["length", "error", "aborted"] as const) {
      const r = await runS([cit], mkAns({ stopReason, errorMessage: "401: auth" }));
      eq([r.stopReason, r.errorMessage, r.kuloSearchSources], [stopReason, "401: auth", undefined]);
    }
    const gFx = stubStream([], mkAns({ api: GEM }), GEM);
    await withNativeToolsModels(gFx.target, { getNativeTools: () => ({ webSearch: true }), fetch: vi.fn() }).completeSimple(gFx.model, { messages: [] });
    expect(vi.mocked(gFx.target.streamSimple).mock.calls[0]?.[2]?.fetch).toBeUndefined();

    okStopErr(await runS([{ type: "web_search_result_location", url: SRC, title: "P" }, { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" }]), "max_uses_exceeded");
    okStopErr(await runS([{ type: "web_search_call", status: "failed" }, cit]), "原生搜索调用失败");
    const ac0 = new AbortController();
    okStopErr(await runS([cit], undefined, { signal: ac0.signal, onProviderStreamEvent: () => ac0.abort() }), undefined, "aborted");

    const pM = mkModel(ANT);
    const pPay: unknown[] = [];
    const pStream = vi.fn((_m, _c, opts?: ModelsSimpleStreamOptions) => {
      const s = new AssistantMessageEventStream();
      void (async () => {
        pPay.push(await opts?.onPayload?.({ messages: [{ role: "user", content: "Find" }], tools: [{ name: "kulo_dispatch" }] }, pM));
        const first = pPay.length === 1;
        const evs = first
          ? blockEvents([{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "ev" } }, txt("Look. ")])
          : blockEvents([txt("Facts.", { citations: [{ type: "web_search_result_location", url: SRC, title: "Ev", cited_text: "Sup", encrypted_index: "ci" }] })], 1);
        for (const e of evs) await opts?.onProviderStreamEvent?.(e, pM);
        const r = mkAns({ api: ANT, content: [txt(first ? "Look. " : "Facts.") as never], ...(first ? { rawStopReason: "pause_turn" } : {}) });
        s.push({ type: "done", reason: "stop", message: r });
        s.end(r);
      })();
      return s;
    });
    const pRes = await withNativeToolsModels({ streamSimple: pStream } as unknown as Models, { getNativeTools: () => ({ webSearch: true }) })
      .completeSimple(pM, { messages: [] }) as NativeSearchMessage;
    match(pPay[1], {
      messages: [{ role: "user" }, { role: "assistant", content: [{ type: "server_tool_use", input: { query: "ev" } }, txt("Look. ")] }],
      tools: [{ name: "kulo_dispatch" }, { type: "web_search_20250305" }],
    });
    eq([pRes.content.length, pRes.usage.totalTokens], [2, 4]);
    match(pRes.kuloSearchSources?.[0], { url: SRC, snippet: "Sup" });
  });

  it("runs OpenAI/xAI SDK SSE, honors disableNativeTools, persists citations, and guards origins", async () => {
    const applyNt = (nt: unknown) => {
      const d = KuloSettingsDoc.definition.initial();
      applySettingsBlockUpdate(d, "model", d.revisions.model, {
        customProviders: [{ id: "api-ns", name: "NS", api: RESP, baseUrl: "https://m.test/v1", models: [{ id: "en", nativeTools: nt }, { id: "dis", nativeTools: { webSearch: false } }] }],
      });
      return d.model.customProviders?.[0]?.models;
    };
    match(applyNt({ webSearch: true }), [{ id: "en", nativeTools: { webSearch: true } }, { id: "dis", nativeTools: { webSearch: false } }]);
    for (const bad of [{ webSearch: "yes" }, { executeCode: true }, []]) expect(() => applyNt(bad)).toThrow("原生工具设置无效");

    const r = realResp();
    const out = await r.run([uMsg("S")]);
    eq(out.stopReason, "stop");
    match(out.kuloSearchSources?.[0], { url: SRC, title: "P" });
    expect(r.reqs[0]?.tools).toContainEqual({ type: "web_search" });

    const rNo = realResp();
    const up = vi.fn<typeof fetch>(async () => responsesSse('{"ok":true}', { id: "p" }));
    vi.stubGlobal("fetch", up);
    const plain = await rNo.run([uMsg("C")], { disableNativeTools: true } as ModelsSimpleStreamOptions);
    const sent = JSON.parse(String(up.mock.calls[0]?.[1]?.body)) as { tools?: unknown, plugins?: unknown };
    eq([plain.stopReason, rNo.http.mock.calls.length, sent.tools ?? sent.plugins], ["stop", 0, undefined]);
    vi.unstubAllGlobals();

    const hDur = await Harness.open(new MemoryStorage(), { models: r.models, registry: createRegistry() }, BG);
    registerCleanup(() => hDur.close(BG));
    const root = await hDur.root(BG, { agent: { model: { provider: P, modelId: M } } });
    const done = await (await root.submit({ type: "input", content: "S" }, BG)).wait(BG);
    if (done.status !== "done" || done.type !== "input") throw new Error("not settled");
    match((await root.commit((tx) => tx.entry(AssistantEntry, done.answer), BG))?.model?.[0], { kuloSearchSources: [{ url: SRC, title: "P" }] });

    const rErr = realResp({}, () => new Response(js({ error: { message: "bad", code: "unsupported_parameter", param: "tools" } }), { status: 400 }));
    const fail = await rErr.run([], { maxRetries: 0 });
    expect(fail.stopReason === "error" && /400.*unsupported_parameter.*tools/s.test(fail.errorMessage ?? "")).toBe(true);

    const xUrls = ["https://x.com/i/status/12345", "https://docs.x.ai/docs/guides/live-search"];
    const grok = realResp({ id: "grok-4.20", provider: "xai", baseUrl: "https://api.x.ai/v1" }, () => responsesSse("G.", { id: "g", citations: xUrls }));
    const gOut = await grok.run([uMsg("X")]);
    eq(grok.reqs[0]?.tools, ac([{ type: "web_search" }, { type: "x_search" }]));
    eq([grok.reqs[0]?.include, gOut.kuloSearchSources?.map((s) => s.url)], [undefined, xUrls]);

    const pm = new KuloProviderManager({ stateDir: useTempDir("kulo-nsg-") });
    const cp = (id: string, api: KuloModelConfig["apiMode"], baseUrl: string, preset?: string) =>
      ({ id, name: id, ...(preset ? { preset } : {}), api, baseUrl, models: [{ id: "m" }] });
    pm.syncProviders({
      ...resolveHubConfig().model,
      customProviders: [
        cp("api-openai", RESP, "https://api.openai.com/v1", "openai"),
        cp("api-xai", RESP, "https://api.x.ai/v1", "xai"),
        cp("api-openrouter", OAI, "https://openrouter.ai/api/v1", "openrouter"),
        cp("api-google", GEM, "https://generativelanguage.googleapis.com/v1beta", "google"),
        cp("api-hijacked", RESP, "https://newapi.example.com/v1", "openai"),
        cp("custom-newapi", RESP, "https://newapi.example.com/v1"),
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
  const pid = "api-t";
  const mid = "m1";
  const levels: ThinkingLevelOption[] = [
    { id: "off", label: "关", value: "off" },
    { id: "cb", label: "平", value: "low" },
    { id: "cd", label: "深", value: "xhigh" },
  ];
  const tCfg = (baseUrl: string, api: KuloModelConfig["apiMode"] = OAI, mDef?: CustomModelConfig, extra?: Record<string, unknown>): KuloModelConfig => ({
    ...resolveHubConfig().model, baseUrl, apiMode: OAI, defaultProvider: pid, defaultModel: String(mDef?.id ?? mid),
    thinkingLevel: "cd", contextWindow: 256_000, gatewayDisabled: true,
    customProviders: [{ id: pid, name: "T", api, baseUrl, ...extra, models: [mDef ?? { id: mid, reasoning: true, thinkingLevels: levels }] }],
  });

  async function mockCap(stream = false) {
    const reqs: Record<string, unknown>[] = [];
    const srv = await createMockHttpServer((req) => {
      if (stream && !req.pathname.endsWith("/chat/completions")) return { data: [{ id: mid }] };
      if (req.text) reqs.push(req.json<Record<string, unknown>>());
      if (!stream) return { status: 400, body: { error: { message: "cap", code: 400, status: "INVALID_ARGUMENT", type: "invalid_request_error" } } };
      const ch = (delta: Record<string, unknown>, finish_reason: string | null, usage?: unknown) =>
        `data: ${js({ id: "t", object: "chat.completion.chunk", created: 0, model: mid, choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}`;
      const body = [ch({ role: "assistant", content: "ok" }, null), ch({}, "stop", { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }), "data: [DONE]", ""].join("\n\n");
      return { status: 200, headers: SSE_HDR, body };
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
      const opts = { ...(passR ? { reasoning: sel.thinkingLevel as never } : {}), maxRetries: 0, signal: AbortSignal.timeout(3_000) };
      return { sel, clone, run: models.completeSimple(clone, { messages: [uMsg("t")] }, opts) };
    };
    return { mgr, models, send };
  }

  it("sends native off, budgets, Google XHIGH, concurrent levels, legacy map, and xhigh migration", async () => {
    const offApis = [
      [RESP, "gpt-5", (r: Record<string, unknown>) => match(r.reasoning, { effort: "none" })],
      [GEM, "gemini-2.5-flash", (r: Record<string, unknown>) => match(r.generationConfig, { thinkingConfig: { thinkingBudget: 0 } })],
      [ANT, "claude-sonnet-4", (r: Record<string, unknown>) => eq(r.thinking, { type: "disabled" })],
    ] as const;
    for (const [api, nid, check] of offApis) {
      const cap = await mockCap();
      const cfg = tCfg(cap.baseUrl, api, { id: nid, reasoning: true, thinkingEnabled: true, thinkingLevelMap: { off: "low" }, thinkingLevels: levels });
      const { mgr, send } = await setupThink(cfg);
      for (const dis of [false, true]) {
        cfg.customProviders[0]!.models[0]!.thinkingEnabled = !dis;
        mgr.syncProviders(cfg, {});
        const { sel, clone, run } = send(nid, dis ? "cd" : "off", false);
        eq([sel.thinkingLevel, clone.reasoning], ["off", true]);
        await run;
      }
      expect(cap.reqs).toHaveLength(2);
      for (const r of cap.reqs) check(r);
      eq(mgr.models.getModel(pid, nid)!.thinkingLevelMap?.off, "low");
    }

    const capA = await mockCap();
    const { send: sA } = await setupThink(tCfg(capA.baseUrl, ANT, {
      id: "claude-sonnet-4", reasoning: true, thinkingEnabled: true,
      thinkingLevels: [{ id: "cl", label: "轻", value: "low" }, { id: "ch", label: "深", value: "high" }],
    }));
    for (const lv of ["cl", "ch"]) await sA("claude-sonnet-4", lv).run;
    const [tLow, tHigh] = capA.reqs.map((r) => r.thinking as { type: string, budget_tokens: number });
    eq([tLow!.type, tHigh!.type, tHigh!.budget_tokens > tLow!.budget_tokens], ["enabled", "enabled", true]);

    for (const api of [GEM, VTX] as const) {
      const capG = await mockCap();
      const cfgG = tCfg(capG.baseUrl, api, {
        id: "gemini-4-neon", reasoning: true, thinkingEnabled: true,
        thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
        thinkingLevels: LVL([...LV3, "xhigh"]),
      }, api === VTX ? { vertexProject: "test-proj", vertexLocation: "global" } : {});
      const { sel, run } = (await setupThink(cfgG)).send("gemini-4-neon", "xhigh");
      eq(sel.thinkingLevel, "xhigh");
      await run;
      match(capG.reqs[0]!.generationConfig, { thinkingConfig: { includeThoughts: true, thinkingLevel: "XHIGH" } });
    }

    const st = await mockCap(true);
    const cfgS = tCfg(st.baseUrl);
    const { mgr, models, send } = await setupThink(cfgS);
    const origM = mgr.models.getModel(pid, mid)!;
    const outs = await Promise.all(["cb", "cd", "off"].map((l) => send(mid, l).run));
    eq(st.reqs.map((r) => r.reasoning_effort).sort(), ["low", "none", "xhigh"]);
    eq([st.reqs.every((r) => r.model === mid), outs.every((o) => o.model === mid && o.stopReason === "stop")], [true, true]);
    eq([mgr.models.getModel(pid, mid) === origM, origM.thinkingLevelMap, models.getModels(pid).map((m) => m.id)], [true, undefined, [mid]]);

    cfgS.customProviders[0]!.models[0]!.reasoning = false;
    mgr.syncProviders(cfgS, {});
    const offRes = send(mid, "cd");
    await offRes.run;
    eq([offRes.sel.thinkingLevel, st.reqs.at(-1)!.reasoning_effort], ["off", undefined]);

    cfgS.customProviders[0]!.models = [{ id: mid, reasoning: true, thinkingLevelMap: { medium: "high" } }];
    mgr.syncProviders(cfgS, {});
    const legRes = send(mid, "medium");
    await legRes.run;
    eq([legRes.sel.model.modelId, st.reqs.at(-1)!.reasoning_effort], [mid, "high"]);

    const mkG = (id: string) => ({
      id, reasoning: true, thinkingLevels: LVL(LV3),
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    });
    const mDoc = {
      model: { ...resolveHubConfig().model, customProviders: [{ id: "api-g", name: "G", api: GEM, baseUrl: "https://generativelanguage.googleapis.com/v1beta", models: [mkG("gemini-4-neon"), mkG("gemini-4-carbon")] }] },
      externalClients: {
        "antigravity:local": {
          id: "antigravity:local", kind: "antigravity" as const, envId: "local", updatedAt: 1,
          models: ["gemini-4-neon", "gemini-4-carbon"].map((id) => ({ id, name: id, efforts: [...LV3], effortCapability: "supported" as const })),
        },
      },
    };
    migrateGoogleXhighOnHydrate(mDoc);
    const [neon, carbon] = mDoc.model.customProviders[0]!.models;
    const [extN, extC] = mDoc.externalClients["antigravity:local"]!.models;
    eq([neon!.thinkingLevelMap?.xhigh, neon!.thinkingLevels?.map((l) => l.id), carbon!.thinkingLevels?.map((l) => l.id)], ["xhigh", [...LV3, "xhigh"], LV3]);
    eq([extN!.efforts, extC!.efforts], [[...LV3, "xhigh"], LV3]);
  });

  it("validates, normalizes roles/defaults, persists across restart, and runs a Hub turn", async () => {
    const api = await mockCap(true);
    const dir = useTempDir("kulo-th-hub-");
    const openReal = async (enableLocalEnv: boolean, model?: KuloModelConfig) => {
      const h = await openTestHub({
        config: { stateDir: dir, enableLocalEnv, watchdogMinutes: 0, memory: { ...resolveHubConfig().memory, enabled: false }, ...(model ? { model } : {}) },
      });
      registerCleanup(() => h.close());
      return h;
    };
    const hub = await openReal(true, tCfg(api.baseUrl));
    await hub.setProviderApiKey(pid, "tk");
    await sendAndWait(hub, "hi");
    const view = await waitForTopicSettled(hub, "root", () => true, 5_000);
    eq([view.live.runFailure, api.reqs[0]!.reasoning_effort, (await hub.computeUsageStats("today")).models.map((m) => m.model)], [undefined, "xhigh", [mid]]);
    noStr(view, "kulo-thinking:");

    const b0 = hub.getSettingsView();
    const arch = { ...b0.blocks.roles.value.architect!, provider: pid, modelId: mid, thinkingLevel: "cd" };
    await hub.updateSettingsBlock("roles", b0.blocks.roles.revision, { ...b0.blocks.roles.value, architect: arch });
    const orig = hub.getSettingsView();
    const setC = (patch: Record<string, unknown>, mPatch: Record<string, unknown> = {}) => {
      const m = hub.getSettingsView().blocks.model;
      return hub.updateSettingsBlock("model", m.revision, { ...m.value, ...mPatch, customProviders: [{ ...m.value.customProviders![0]!, ...patch }] });
    };

    const badLvs = [
      [{ id: "cx", label: "", value: "high" }], [{ id: "cx", label: "A", value: "" }],
      [{ id: "s", label: "A", value: "high" }, { id: "s", label: "B", value: "low" }],
      [{ id: "a", label: "A", value: "high" }, { id: "b", label: "A", value: "low" }],
    ];
    for (const inv of badLvs) await expect(setC({ models: [{ id: mid, thinkingLevels: inv }] })).rejects.toMatchObject({ status: 400 });
    const apiErrs: Array<[Record<string, unknown>, string]> = [
      [{ api: GEM, models: [{ id: mid, thinkingLevels: [{ id: "max", label: "极", value: "max" }] }] }, "Google API 不支持"],
      [{ api: ANT, models: [{ id: mid, thinkingLevels: [{ id: "u", label: "极", value: "ultra" }] }] }, "此 API 不支持"],
      [{ models: [{ id: mid, reasoning: true, thinkingEnabled: false, thinkingLevelMap: { off: null }, thinkingLevels: levels.filter((l) => l.value !== "off") }] }, "不支持关闭思考"],
    ];
    for (const [patch, err] of apiErrs) await expect(setC(patch)).rejects.toThrow(err);

    const norm = await setC({ models: [{ id: mid, reasoning: true, thinkingLevels: levels.filter((l) => l.id !== "cd") }] });
    eq([norm.settings.blocks.model.value.thinkingLevel, norm.settings.blocks.roles.value.architect!.thinkingLevel, norm.settings.blocks.roles.revision], ["off", "auto", orig.blocks.roles.revision + 1]);
    await expect(hub.updateSettingsBlock("roles", orig.blocks.roles.revision, orig.blocks.roles.value)).rejects.toMatchObject({ status: 409 });

    eq((await setC({ models: [{ id: mid, reasoning: true, thinkingLevels: [levels[1]!] }] }, { thinkingLevel: "cd" })).settings.blocks.model.value.thinkingLevel, "cb");
    eq((await setC({ models: [{ id: mid, reasoning: true, thinkingEnabled: false, thinkingLevels: levels }] })).settings.blocks.model.value.thinkingLevel, "off");
    match((await hub.listProviders()).find((p) => p.id === pid)!.models[0], { reasoning: true, thinkingEnabled: false, supportedThinkingLevels: ["off"] });
    eq((await setC({ models: [{ id: mid, reasoning: false, thinkingEnabled: false, thinkingLevelMap: { off: null } }] })).settings.blocks.model.value.thinkingLevel, "off");

    const changed = [...levels, { id: "cv", label: "验", value: "high" }];
    await setC({ models: [{ id: mid, reasoning: true, thinkingLevels: changed }] }, { thinkingLevel: "cv" });
    await hub.close();

    const reopened = await openReal(false);
    eq(reopened.getSettingsView().blocks.model.value.thinkingLevel, "cv");
    match((await reopened.listProviders()).find((p) => p.id === pid)!.models[0], { thinkingLevels: changed, supportedThinkingLevels: changed.map((l) => l.id) });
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
        reqs.push(JSON.parse(js(ctx)) as TranscriptContext);
        return sec(ctx).kulo_orchestrator ? textTurn("txt") : reportTurn("ok");
      },
    });
    const check = (r: TranscriptContext) => {
      const p = sec(r);
      expect(p.kulo_orchestrator).toMatch(/Respect any user-requested format/);
      expect(p.kulo_content).toBeUndefined();
      const skills = extractSkillCatalog(r);
      expect(skills).toContain("genui-cards");
      expect(skills).toContain("diagram-design");
      const tools = [...collectContextTools(r)];
      eq(tools, ac(["kulo_ui_show", "tool_search", "kulo_skill_read"]));
      expect(tools).not.toContain("kulo_ui_diagram");
    };

    const topic = await fx.hub.createTopic("fmt");
    for (const t of [{ id: "root", conversationId: Number(fx.hub.rootConversation.id) }, topic]) {
      await sendAndWait(fx.hub, "q", { topicId: t.id });
      check(reqs.filter((r) => sec(r).kulo_orchestrator).at(-1)!);
      const conv = (await fx.hub.harness.conversation(t.conversationId as ConversationId, BG))!;
      eq((await conv.agent(BG)).deferred.map((x) => x.name), ac(["kulo_ui_update", "kulo_media_capabilities", "kulo_generate_image", "kulo_generate_video"]));
      const s = fx.hub.getSettingsView().blocks.presentation;
      await fx.hub.updateSettingsBlock("presentation", s.revision, { ...s.value, agentName: "小墨" });
      await sendAndWait(fx.hub, "q", { topicId: t.id });
      const re = reqs.filter((r) => sec(r).kulo_orchestrator).at(-1)!;
      check(re);
      expect(sec(re).kulo_orchestrator).toContain("You are 小墨");
      eq([await fx.hub.uiCards.snapshot(t.conversationId), await fx.hub.mediaJobs.list()], [[], []]);
    }

    const ticket = await fx.hub.dispatchTicket({ commandId: "fmt-w", title: "t", goal: "g", scope: "s" });
    await vi.waitFor(() => expect(reqs.some((r) => collectContextTools(r).has("kulo_report"))).toBe(true));
    const worker = reqs.find((r) => collectContextTools(r).has("kulo_report"))!;
    expect(sec(worker).kulo_orchestrator ?? sec(worker).kulo_content).toBeUndefined();
    expect(sec(worker).kulo_worker_mandate).toContain("Your output goes to the coordinating assistant for review");
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    const wAgent = await (await fx.hub.harness.conversation(st.tickets[ticket.id]!.workerConversationId as ConversationId, BG))!.agent(BG);
    expect(wAgent.deferred.map((t) => t.name)).toContain("kulo_generate_image");
    for (const ban of ["kulo_ui_show", "kulo_ui_update", "kulo_inspect_asset"]) {
      expect(collectContextTools(worker).has(ban) || wAgent.callable.map((t) => t.name).includes(ban)).toBe(false);
    }
    await waitForTicketStatus(fx.hub, ticket.id, "ready");
    eq(await fx.hub.mediaJobs.list(), []);
  });
});
