import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import { InboxDoc, ToolResultEntry, type ConversationId, type SubmissionId } from "@earendil-works/pi-durable";
import type { ProjectRecord, TicketRecord, TopicSummary } from "@kulo/protocol";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import {
  applySettingsBlockUpdate, hydrateSettingsFromConfig, rollbackSettingsToSnapshot, toPublicSettingsView,
} from "../packages/hub/src/settings.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { applyTopicPreview, summarizeTopicPreview, type TopicTitleJob } from "../packages/hub/src/state.js";
import { createTopicTitleJob, parseTopicTitle, retryFailedTopicTitle } from "../packages/hub/src/hub-topic-manager.js";
import { makeTopicSummary } from "./helpers/domain-fixtures.js";
import {
  createHubFixture, createScriptedModels, extractSystemText, sendAndWait, textTurn, toolTurn,
  waitForTopicSettled, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { connectHubWs, createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { createGate, registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const DAY = 86_400_000;
const TITLE_SYS = "Generate a concise noun-phrase title for this Kulo conversation";
const isTitle = (r: TranscriptContext) => extractSystemText(r).includes(TITLE_SYS);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "",
    OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "", NO_PROXY: "127.0.0.1,localhost",
  });
});
afterEach(() => vi.restoreAllMocks());

async function hubFx(opts: HubFixtureOptions & { stateDir?: string } = {}) {
  const { stateDir, ...rest } = opts;
  const f = await createHubFixture({
    prefix: "kulo-top-", provider: "title-test", modelId: "test", enableLocalEnv: true, ...rest,
    config: { ...(stateDir ? { stateDir } : {}), ...rest.config },
  });
  const topic = async (id: string) => (await f.hub.listTopics()).find((t) => t.id === id);
  const title = async (id: string) => (await topic(id))?.title;
  const job = async (id: string) => (await f.hub.harness.snapshot(KuloStateDoc))?.topicTitles?.[id];
  const commit = (fn: (st: KuloDurableState, tx: any) => Promise<void> | void) =>
    f.hub.harness.commit(async (tx) => fn(await tx.doc(KuloStateDoc), tx), ctx);
  const send = (topicId: string, text: string) => sendAndWait(f.hub, text, { topicId });
  const sendMsg = (topicId: string, text: string) => f.hub.sendUserMessage(text, { topicId });
  const create = (name?: string, o?: { draft?: boolean }) => f.hub.createTopic(name, ctx, undefined, o);
  const waitTitle = (id: string, exp: string) => waitFor(async () => (await title(id)) === exp);
  const waitJob = (id: string, st: string) => waitFor(async () => (await job(id))?.status === st);
  return { ...f, topic, title, job, commit, send, sendMsg, create, waitTitle, waitJob };
}

describe("first-turn topic titles & boundaries", () => {
  it("generates once without worker slots, upgrades draft:true, and persists across restart", async () => {
    let calls = 0;
    let prompt = "";
    const f = await hubFx({
      respond: (r) => {
        if (!isTitle(r)) return textTurn("先检查设备连接状态。");
        calls += 1;
        prompt = JSON.stringify(r.messages);
        return textTurn(prompt.includes("巡检") ? '{"title":"定时任务巡检方案"}' : '{"title":"本机设备连接排查"}');
      },
    });
    const updates: string[] = [];
    const t = await f.create();
    f.hub.subscribe({
      onTopics: (ts) => {
        const x = ts.find((i) => i.id === t.id)?.title;
        if (x) updates.push(x);
      },
    });
    await f.send(t.id, "请帮我排查本机设备连接不上Hub的问题");
    await f.waitTitle(t.id, "本机设备连接排查");
    expect(updates).toContain("本机设备连接排查");
    expect(prompt).toContain("请帮我排查本机设备连接不上Hub的问题");
    expect(prompt).toContain("先检查设备连接状态");
    eq((await f.hub.harness.snapshot(KuloStateDoc))?.slots.holders, []);
    is((await f.hub.getTopicView(t.id)).messages.filter((m) => m.role === "assistant").length, 1);
    await f.sendMsg(t.id, "接下来检查网络");
    await waitForTopicSettled(f.hub, t.id);
    is(calls, 1);

    const draft = await f.create("帮我设计定时任务巡检方案", { draft: true });
    mo(draft, { title: "帮我设计定时任务巡检方案", draft: true });
    await f.send(draft.id, "帮我设计定时任务巡检方案");
    await f.waitTitle(draft.id, "定时任务巡检方案");
    is((await f.topic(draft.id))?.draft, undefined);

    await f.close();
    const re = await hubFx({ stateDir: f.stateDir, respond: () => textTurn("unused") });
    eq([await re.title(t.id), calls], ["本机设备连接排查", 2]);
  });

  it("preserves manual rename while in flight, cancels late/failed titles on delete/restore, and boots with missing project", async () => {
    const [g1, g2] = [createGate(), createGate()];
    let [inFlight, failCalls] = [0, 0];
    const f = await hubFx({
      respond: async (r) => {
        if (!isTitle(r)) return textTurn("先检查连接。");
        const raw = JSON.stringify(r.messages);
        if (raw.includes("手动场景") || raw.includes("迟到场景")) {
          inFlight += 1;
          await (raw.includes("手动场景") ? g1 : g2).promise;
          return textTurn(raw.includes("手动场景") ? '{"title":"不能覆盖手动标题"}' : '{"title":"迟到的标题"}');
        }
        failCalls += 1;
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider unavailable" });
      },
    });
    const [m1, m2, late, fail, orphan] = await Promise.all(Array.from({ length: 5 }, () => f.create()));
    await f.sendMsg(m1.id, "请帮我排查连接 手动场景A");
    await f.sendMsg(m2.id, "请帮我排查连接 手动场景B");
    await f.sendMsg(late.id, "排查设备连接 迟到场景");
    await waitFor(() => inFlight === 3);
    const [fb2, lateFb] = [(await f.title(m2.id))!, (await f.title(late.id))!];
    await f.hub.patchTopic(m1.id, { title: "自定义会话名称" });
    await f.hub.patchTopic(m2.id, { title: fb2 });
    await f.hub.deleteTopic(late.id);
    await f.hub.projects.restoreTopic(late.id);
    g1.resolve();
    g2.resolve();
    await waitFor(async () => !(await f.hub.harness.inspect(ctx)).submissions.length);
    for (const [id, exp] of [[m1.id, "自定义会话名称"], [m2.id, fb2], [late.id, lateFb]] as const) {
      await f.waitJob(id, "cancelled");
      is(await f.title(id), exp);
    }

    await f.sendMsg(fail.id, "排查连接 失败场景");
    await f.waitJob(fail.id, "failed");
    const failFb = (await f.title(fail.id))!;
    await f.hub.deleteTopic(fail.id);
    is((await f.job(fail.id))?.status, "cancelled");
    await f.hub.projects.restoreTopic(fail.id);
    await f.commit((st) => {
      st.topics![orphan.id]!.projectId = "missing-project";
      st.topicTitles![orphan.id] = { status: "pending", fallbackTitle: orphan.title, userText: "排查", attachmentNames: [] };
    });
    await f.close();
    const re = await hubFx({ stateDir: f.stateDir, respond: () => textTurn("unused") });
    eq([(await re.job(fail.id))?.status, await re.title(fail.id), failCalls], ["cancelled", failFb, 1]);
    expect(await re.topic(orphan.id)).toBeDefined();
    is((await re.job(orphan.id))?.status, "pending");
  });

  it("handles invalid outputs, skips low-info/named topics, recovers completed title, routes to bg model, and checks bounds", async () => {
    let tCalls = 0;
    const f = await hubFx({
      respond: (r) => {
        if (!isTitle(r)) return textTurn("在呢。");
        tCalls += 1;
        return textTurn(JSON.stringify(r.messages).includes("空值") ? '{"title":null}' : "不是JSON");
      },
    });
    for (const text of ["请帮我排查设备连接问题", "请帮我排查设备空值问题"]) {
      const t = await f.create();
      await f.sendMsg(t.id, text);
      await waitFor(async () => (await f.job(t.id))?.status !== "pending");
      is(await f.title(t.id), text);
    }
    const beforeSkip = tCalls;
    for (const [name, text] of [[undefined, "222"], [undefined, "你好"], ["手动名称", "帮我排查设备连接"]] as const) {
      const t = await f.create(name);
      await f.sendMsg(t.id, text);
      await waitForTopicSettled(f.hub, t.id);
      is(await f.title(t.id), name ?? text);
    }
    is(tCalls, beforeSkip);

    const rec = await f.create();
    const tConv = await f.hub.harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "title-test", modelId: "test" }, thinkingLevel: "off", extensions: [], tools: [], maxTurns: 1 },
    }, ctx);
    f.scripted!.setHandlers({ respond: () => textTurn('{"title":"恢复设备连接"}') });
    await (await tConv.submit({ type: "input", requestId: `kulo:topic-title:${rec.id}`, content: "生成" }, ctx)).wait(ctx);
    await f.commit((st) => {
      st.topics![rec.id]!.title = "临时标题";
      delete st.topics![rec.id]!.draft;
      st.topicTitles![rec.id] = {
        status: "pending", fallbackTitle: "临时标题", userText: "排查连接",
        attachmentNames: [], assistantText: "检查网络", conversationId: Number(tConv.id),
      };
    });
    await f.close();
    const re = await hubFx({ stateDir: f.stateDir, respond: () => textTurn("unused") });
    await re.waitTitle(rec.id, "恢复设备连接");
    is(re.scripted!.calls.length, 0);

    let [mainCalls, bgCalls] = [0, 0];
    const mainSc = createScriptedModels({
      provider: "main-cloud", modelId: "gemini-main",
      respond: (r) => (isTitle(r) ? (++mainCalls, textTurn('{"title":"不该走主模型"}')) : textTurn("这就排查。")),
    });
    const localP = fauxProvider({ provider: "local-bg", models: [{ id: "qwen-local", baseUrl: "http://127.0.0.1:18741/v1" }] });
    localP.setResponses([() => (++bgCalls, textTurn('{"title":"本地模型生成的标题"}'))]);
    mainSc.models.setProvider(localP.provider);
    const bg = await hubFx({
      provider: "main-cloud", modelId: "gemini-main", enableLocalEnv: false, models: mainSc.models,
      config: {
        model: {
          defaultProvider: "main-cloud", defaultModel: "gemini-main", thinkingLevel: "off",
          customProviders: [{
            id: "local-bg", name: "Local", api: "openai-completions",
            baseUrl: "http://127.0.0.1:18741/v1", models: [{ id: "qwen-local" }],
          }],
        },
      },
    });
    await bg.hub.configureAssistantBackgroundModel({ mode: "kulo-provider", providerId: "local-bg", modelId: "qwen-local" });
    const bt = await bg.create();
    await bg.send(bt.id, "请帮我排查家里路由器的网络配置问题");
    await bg.waitTitle(bt.id, "本地模型生成的标题");
    eq([bgCalls, mainCalls], [1, 0]);

    const legacy: TopicTitleJob = {
      status: "failed", fallbackTitle: "设备连接", userText: "设备连接", attachmentNames: [], conversationId: 42,
    };
    retryFailedTopicTitle(legacy);
    mo(legacy, { status: "pending", retryCount: 1 });
    is(legacy.conversationId, undefined);
    legacy.status = "failed";
    legacy.conversationId = 43;
    retryFailedTopicTitle(legacy);
    mo(legacy, { status: "failed", retryCount: 1, conversationId: 43 });
    const inv: TopicTitleJob = { ...legacy, retryCount: 0, failure: { code: "invalid_response", message: "Invalid" } };
    retryFailedTopicTitle(inv);
    is(inv.status, "failed");
    is(parseTopicTitle('```json\n{"title":"设备连接排查"}\n```'), "设备连接排查");
    for (const bad of ["直接输出标题", '{"title":true}', '{"title":"一行\\n两行"}', JSON.stringify({ title: "长".repeat(49) })]) {
      expect(() => parseTopicTitle(bad)).toThrow();
    }
    is(createTopicTitleJob("123...", [], "123..."), undefined);
    expect(createTopicTitleJob("", ["shot.png"], "shot.png")).toBeDefined();
    mo(createTopicTitleJob("排查网络问题", [], "排查网络问题", { localOnly: true }), { status: "pending", localOnly: true });
  });
});

describe("native Gemini title thinking & controlled restart retry", () => {
  const sCtx = { module: "machines" as const, hasUnsavedChanges: false, appearance: "dark" as const, clientId: "native-title" };
  const secret = "synthetic-provider-secret-never-log";

  async function nativeFx() {
    const reqs: Array<{ title: boolean; thinking: Record<string, unknown> }> = [];
    let reject: (body: string) => boolean = () => false;
    const srv = await createMockHttpServer((req) => {
      if (req.method === "GET") return { data: [{ id: "gemini-4-hydrogen" }] };
      const p = req.json<{ systemInstruction?: unknown; generationConfig?: { thinkingConfig?: Record<string, unknown> } }>();
      const title = JSON.stringify(p.systemInstruction).includes(TITLE_SYS);
      const thinking = p.generationConfig?.thinkingConfig ?? {};
      reqs.push({ title, thinking });
      if ("thinkingBudget" in thinking || (title && reject(req.text))) {
        return { status: 400, body: { error: { code: 400, status: "INVALID_ARGUMENT", message: `Thinking budget not supported. ${secret}` } } };
      }
      const text = title ? '{"title":"本机连接排查"}' : "先检查本机连接。";
      const body = `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      })}\n\n`;
      return { status: 200, headers: { "content-type": "text/event-stream" }, body };
    });
    const stateDir = useTempDir("kulo-native-title-");
    const prov = "api-native-title";
    const init = {
      config: {
        stateDir, identityDir: path.join(stateDir, "identity"), enableLocalEnv: false, watchdogMinutes: 0, memory: { enabled: false },
        model: {
          defaultProvider: prov, defaultModel: "gemini-4-hydrogen", thinkingLevel: "balanced", gatewayDisabled: true,
          customProviders: [{
            id: prov, name: "Vertex", api: "google-vertex" as const, baseUrl: `${srv.url}/v1`,
            models: [{ id: "gemini-4-hydrogen", reasoning: true, thinkingLevels: [{ id: "balanced", label: "平衡", value: "low" }] }],
          }],
        },
      },
    };
    let hub = await openTestHub(init);
    await hub.setProviderApiKey(prov, "synthetic-local-key");
    registerCleanup(() => hub.close());
    return {
      get hub() { return hub; },
      reqs,
      setReject: (fn: (b: string) => boolean) => { reject = fn; },
      reopen: async () => {
        await hub.close();
        hub = await openTestHub(init);
      },
      tJob: (id: string) => hub.harness.snapshot(KuloStateDoc).then((s) => s?.topicTitles?.[id]),
      sJob: (id: string) => hub.harness.snapshot(SettingsAssistantDoc).then((s) => s?.titleJobs?.[id]),
    };
  }

  it("uses resolved thinking level for topic & settings titles", async () => {
    const f = await nativeFx();
    const t = await f.hub.createTopic();
    await f.hub.sendUserMessage("请排查本机连接问题", { topicId: t.id });
    await f.hub.settingsAssistant.send("请排查本机连接问题", sCtx, "native-s");
    await waitFor(async () => (await f.hub.listTopics()).find((i) => i.id === t.id)?.title === "本机连接排查");
    await waitFor(async () => (await f.hub.settingsAssistant.getSnapshot()).conversations[0]?.title === "本机连接排查");
    is(f.reqs.filter((r) => r.title).length, 2);
    for (const r of f.reqs) {
      mo(r.thinking, { thinkingLevel: "LOW" });
      expect(r.thinking).not.toHaveProperty("thinkingBudget");
    }
  });

  it("diagnoses errors without leaking secrets, retries once on restart, and stops after failed retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await nativeFx();
    f.setReject(() => true);
    const [t1, t2] = await Promise.all([f.hub.createTopic(), f.hub.createTopic()]);
    await f.hub.sendUserMessage("请排查本机连接问题", { topicId: t1.id });
    await f.hub.sendUserMessage("二次重试仍失败的问题", { topicId: t2.id });
    await f.hub.settingsAssistant.send("请排查本机连接问题", sCtx, "native-s");
    const sId = (await f.hub.settingsAssistant.getSnapshot()).topicId!.slice("settings-".length);
    await waitFor(async () =>
      (await f.tJob(t1.id))?.status === "failed" && (await f.tJob(t2.id))?.status === "failed" && (await f.sJob(sId))?.status === "failed",
    );
    const [f1, sf] = [(await f.tJob(t1.id))!, (await f.sJob(sId))!];
    eq([f1.failure?.code, sf.failure?.code], ["thinking_configuration", "thinking_configuration"]);
    expect(JSON.stringify([f1.failure, sf.failure, warn.mock.calls])).not.toContain(secret);

    f.setReject((b) => b.includes("二次重试仍失败的问题"));
    await f.reopen();
    await waitFor(async () =>
      (await f.tJob(t1.id))?.status === "done" && (await f.sJob(sId))?.status === "done"
      && (await f.tJob(t2.id))?.retryCount === 1 && (await f.tJob(t2.id))?.status === "failed",
    );
    const [j1, js] = [(await f.tJob(t1.id))!, (await f.sJob(sId))!];
    expect(j1.conversationId).not.toBe(f1.conversationId);
    expect(js.conversationId).not.toBe(sf.conversationId);
    eq([j1.retryCount, js.retryCount, f.reqs.filter((r) => r.title).length], [1, 1, 6]);

    f.setReject(() => false);
    await f.reopen();
    eq([(await f.tJob(t2.id))?.status, f.reqs.filter((r) => r.title).length], ["failed", 6]);
  });
});

describe("rename tool, WS activity, auto-archive, and preview", () => {
  const rename = async (f: Awaited<ReturnType<typeof hubFx>>, id: string, args: Record<string, unknown>, reply = "ok") => {
    f.scripted!.setHandlers({
      orchestrator: [
        toolTurn("tool_search", { query: "kulo_conversation_rename", limit: 3 }),
        toolTurn("kulo_conversation_rename", args),
        textTurn(reply),
      ],
    });
    await f.send(id, "改名");
  };

  it("renames root/topic with broadcast & persistence, cancels auto-titles, rejects empty, and ignores topic_id", async () => {
    const f = await hubFx({ enableLocalEnv: false });
    const [other, subT] = await Promise.all([f.create("其他会话"), f.create("原会话")]);
    const updates: string[] = [];
    f.hub.subscribe({ onTopics: (ts) => updates.push(...ts.map((x) => `${x.id}:${x.title}`)) });
    for (const [id, title] of [["root", "  主会话新名  "], [subT.id, "  局域网设备统计  "]] as const) {
      await rename(f, id, { title }, "已修改。");
      is(await f.title(id), title.trim());
      expect(updates).toContain(`${id}:${title.trim()}`);
    }
    is(await f.title(other.id), "其他会话");
    await f.close();

    const re = await hubFx({ stateDir: f.stateDir, enableLocalEnv: false });
    eq([await re.title("root"), await re.title(subT.id)], ["主会话新名", "局域网设备统计"]);

    for (const status of ["pending", "failed"] as const) {
      const t = await re.create("局域网设备统计");
      await re.commit((st) => {
        st.topicTitles ??= {};
        st.topicTitles[t.id] = { status, fallbackTitle: t.title, userText: "统计", attachmentNames: [] };
      });
      await rename(re, t.id, { title: t.title }, "保留。");
      eq([(await re.job(t.id))?.status, await re.title(t.id)], ["cancelled", t.title]);
    }
    const empty = await re.create("保留标题");
    await rename(re, empty.id, { title: "   " }, "请提供。");
    is(await re.title(empty.id), "保留标题");
    const conv = (await re.hub.harness.conversation(empty.conversationId as ConversationId, ctx))!;
    expect(JSON.stringify((await conv.entries({}, 50, undefined, ctx)).items.filter(ToolResultEntry.is))).toContain("会话名称无效");

    const cur = await re.create("当前会话");
    await rename(re, cur.id, { title: "新标题", topic_id: other.id });
    is(await re.title(other.id), "其他会话");
  });

  it("broadcasts scoped topic activity over WS and restores unfinished watches after restart", async () => {
    const openWs = async (url: string) => {
      const ws = await connectHubWs(url);
      return { ws, snap: await ws.waitType("hub.snapshot") };
    };
    const waitAct = (ws: Awaited<ReturnType<typeof connectHubWs>>, tid: string, busy: boolean) =>
      ws.waitType("hub.topic_activity", (m) =>
        m.topicId === tid && m.activity.busy === busy && (busy || m.activity.lastAssistantMessageId !== undefined),
      );
    const g = createGate();
    const f = await hubFx({
      http: true,
      respond: async () => {
        await g.promise;
        return textTurn("Private completed reply");
      },
    });
    const t = await f.create("Other");
    const { ws: rootWs } = await openWs(f.server!.clientWsUrl);
    await f.sendMsg(t.id, "Private question");
    await waitAct(rootWs, t.id, true);
    g.resolve();
    const done = await waitAct(rootWs, t.id, false);
    expect(JSON.stringify(done)).not.toContain("Private");
    eq(rootWs.messages.filter((m) => (m.type === "hub.messages" || m.type === "hub.live") && m.topicId === t.id), []);
    mo((await openWs(f.server!.clientWsUrl)).snap.topicActivities?.[t.id], { busy: false, lastAssistantMessageId: expect.any(Number) });
    const cur = await openWs(`${f.server!.clientWsUrl}?topic=${encodeURIComponent(t.id)}`);
    is(cur.snap.messages.some((m) => m.text === "Private completed reply"), true);

    const [s1, s2, fin] = [createGate(), createGate(), createGate()];
    const f2 = await hubFx({
      respond: async (_r, call) => {
        s1.resolve();
        await new Promise<void>((r) => {
          if (call.options?.signal?.aborted) r();
          else call.options?.signal?.addEventListener("abort", () => r(), { once: true });
        });
        call.options?.signal?.throwIfAborted();
        return textTurn("Interrupted");
      },
    });
    const [idle, active] = await Promise.all([f2.create("Idle"), f2.create("Active")]);
    await f2.sendMsg(active.id, "Continue");
    await s1.promise;
    await f2.close();
    const re = await hubFx({
      http: true, stateDir: f2.stateDir,
      respond: async () => {
        s2.resolve();
        await fin.promise;
        return textTurn("Restored reply");
      },
    });
    await s2.promise;
    const snap = await re.hub.getFullClientSnapshot("root");
    eq([snap.topicActivities[active.id]?.busy, snap.topicActivities[idle.id]], [true, undefined]);
    const { ws } = await openWs(re.server!.clientWsUrl);
    fin.resolve();
    await waitAct(ws, active.id, false);
    is((await re.hub.getTopicView(active.id, ctx)).messages.some((m) => m.text === "Restored reply"), true);
  });

  it("validates auto-archive settings, sweeps inactive topics safely, and summarizes previews", async () => {
    const mkDoc = () => {
      const d = KuloSettingsDoc.definition.initial();
      hydrateSettingsFromConfig(d, resolveHubConfig({ enableLocalEnv: false }));
      return d;
    };
    const upd = (d: ReturnType<typeof mkDoc>, rev: number, patch: Record<string, unknown>) =>
      applySettingsBlockUpdate(d, "executor", rev, { ...d.executor, ...patch });
    const doc = mkDoc();
    mo(doc.executor, { autoArchiveEnabled: true, autoArchiveDays: 7 });
    delete doc.executor.autoArchiveEnabled;
    delete doc.executor.autoArchiveDays;
    mo(toPublicSettingsView(doc, "/tmp/id").blocks.executor.value, { autoArchiveEnabled: true, autoArchiveDays: 7 });
    hydrateSettingsFromConfig(doc, resolveHubConfig({ enableLocalEnv: false }));
    mo(doc.executor, { autoArchiveEnabled: true, autoArchiveDays: 7 });
    upd(doc, doc.revisions.executor, { autoArchiveEnabled: false, autoArchiveDays: 30 });
    const { autoArchiveEnabled: _e, autoArchiveDays: _d, ...legacy } = doc.executor;
    applySettingsBlockUpdate(doc, "executor", doc.revisions.executor, { ...legacy, maxConcurrentWorkers: 4 });
    mo(doc.executor, { autoArchiveEnabled: false, autoArchiveDays: 30 });
    expect(() => upd(doc, 1, { autoArchiveDays: 2 })).toThrow("已被其他操作更新");
    rollbackSettingsToSnapshot(doc, doc.snapshots[0]!.revision, doc.globalRevision);
    mo(doc.executor, { autoArchiveEnabled: true, autoArchiveDays: 7 });
    for (const [key, vals, msg] of [
      ["autoArchiveDays", [0, -1, 1.5, 3651, Infinity, NaN, "7", null, true, {}], "自动归档天数"],
      ["autoArchiveEnabled", [0, "false", null, {}], "自动归档开关"],
    ] as const) {
      for (const v of vals) {
        const d = mkDoc();
        const before = structuredClone(d);
        expect(() => upd(d, d.revisions.executor, { [key]: v })).toThrow(msg);
        eq(d, before);
      }
    }

    const intervals = vi.spyOn(globalThis, "setInterval");
    const [started, fin] = [createGate(), createGate()];
    const f = await hubFx({
      enableLocalEnv: false,
      respond: async () => {
        started.resolve();
        await fin.promise;
        return textTurn("完成");
      },
    });
    const sweep = () => f.hub.archiveInactiveTopics();
    const age = (ts: TopicSummary[], days = 8) => f.commit((st) => {
      for (const t of ts) st.topics![t.id]!.updatedAt = Date.now() - days * DAY;
    });
    const cfg = (patch: { autoArchiveEnabled?: boolean; autoArchiveDays?: number }) => {
      const ex = f.hub.getSettingsView().blocks.executor;
      return f.hub.updateSettingsBlock("executor", ex.revision, { ...ex.value, ...patch });
    };

    const [ord, proj, mast, rec, del] = await Promise.all(["普通", "项目", "主标记", "最近", "已删"].map((n) => f.create(n)));
    const now = Date.now();
    await age([ord, proj, mast, del]);
    await f.commit(async (st, tx) => {
      (await tx.doc(KuloProjectsDoc)).projects["proj-arch"] = {
        id: "proj-arch", name: "P", deviceId: "local", workspaceDir: f.localEnvRoot,
        directoryId: "d", grantRevision: 1, revision: 1, createdAt: 1, updatedAt: 1,
      } as ProjectRecord;
      st.topics![proj.id]!.projectId = "proj-arch";
      st.topics![mast.id]!.master = true;
      st.topics![del.id]!.deletedAt = now;
      st.topics!.root!.updatedAt = now - 100 * DAY;
      delete st.topics!.root!.master;
      await tx.appendEntry(ord.conversationId as ConversationId, {
        kind: "kulo.user", data: { kuloContentVersion: 1, text: "保留消息", attachments: [], createdAt: now - 8 * DAY },
        model: [{ role: "user", content: "保留消息", timestamp: now - 8 * DAY }],
      });
    });
    const changes: TopicSummary[][] = [];
    const unsub = f.hub.subscribe({ onTopics: (ts) => changes.push(ts) });
    const archived = await sweep();
    unsub();
    eq(archived.map((t) => t.id).sort(), [ord.id, proj.id].sort());
    is(changes.length, 1);
    eq(changes[0]!.filter((t) => t.archived).map((t) => t.id).sort(), [ord.id, proj.id].sort());
    const list = await f.hub.listTopics();
    for (const id of ["root", mast.id, rec.id]) expect(list.find((t) => t.id === id)?.archived).not.toBe(true);
    is(list.find((t) => t.id === ord.id)?.lastMessagePreview, "保留消息");
    is((await f.hub.getTopicView(ord.id)).messages.some((m) => m.text === "保留消息"), true);
    await expect(f.hub.patchTopic("root", { archived: true })).rejects.toThrow("主对话不可归档");
    await expect(f.hub.deleteTopic("root")).rejects.toThrow("主对话不可删除");

    const statuses = ["queued", "running", "pausing", "waiting", "blocked"] as const;
    const unf = await Promise.all(statuses.map((s) => f.create(s)));
    const [queued, recMsg, recTask, idle, liveT, periodic] = await Promise.all(
      ["排队", "自动", "近任务", "可归档", "长回复", "定时"].map((n) => f.create(n)),
    );
    await age([...unf, queued, recMsg, recTask, idle]);
    await f.commit(async (st, tx) => {
      for (const [i, t] of [...unf, recTask].entries()) {
        const status = statuses[i] ?? "ready";
        st.tickets[`T-${i}`] = {
          id: `T-${i}`, commandId: `T-${i}`, title: t.title, goal: "t", scope: "t", role: "coder", status,
          envId: "offline", workspaceDir: "/tmp/t", workerConversationId: 5000 + i, runEpoch: 1,
          createdAt: now - 8 * DAY, updatedAt: status === "ready" ? Date.now() : now - 8 * DAY,
          originTopicId: t.id, originConversationId: t.conversationId,
        } satisfies TicketRecord;
      }
      (await tx.doc(InboxDoc, queued.conversationId as ConversationId)).items.push({ id: 999 as SubmissionId, mode: "followUp", content: "等待" });
      await tx.appendEntry(recMsg.conversationId as ConversationId, { kind: "kulo.user", data: { text: "新消息", createdAt: Date.now() } });
    });
    eq((await sweep()).map((t) => t.id), [idle.id]);
    await f.commit(async (st, tx) => {
      (await tx.doc(InboxDoc, queued.conversationId as ConversationId)).items = [];
      st.topics![queued.id]!.updatedAt = Date.now();
    });

    const sub = await f.sendMsg(liveT.id, "处理请求");
    await started.promise;
    is((await f.topic(liveT.id))?.lastMessagePreview, "处理请求");
    await age([liveT]);
    eq(await sweep(), []);
    fin.resolve();
    await sub.wait(ctx);
    await waitFor(async () => {
      const u = await f.topic(liveT.id);
      return u && u.updatedAt > Date.now() - DAY && u.lastMessagePreview === "完成" ? u : null;
    });
    eq(await sweep(), []);

    await age([periodic]);
    const tick = intervals.mock.calls.findLast((c) => c[1] === 60_000)?.[0];
    is(typeof tick, "function");
    (tick as () => void)();
    await waitFor(async () => (await f.topic(periodic.id))?.archived === true);

    await cfg({ autoArchiveEnabled: false, autoArchiveDays: 10 });
    const rest = await f.create("等待恢复");
    await age([rest]);
    eq(await sweep(), []);
    await cfg({ autoArchiveEnabled: true });
    expect((await f.topic(rest.id))?.archived).not.toBe(true);
    await cfg({ autoArchiveDays: 3 });
    is((await f.topic(rest.id))?.archived, true);
    await f.hub.patchTopic(rest.id, { archived: false });
    eq(await sweep(), []);
    mo(await f.topic(rest.id), { archived: false, title: "等待恢复" });

    await cfg({ autoArchiveEnabled: false, autoArchiveDays: 2 });
    const startup = await f.create("重启检查");
    await age([startup]);
    await f.close();
    const r1 = await hubFx({ enableLocalEnv: false, stateDir: f.stateDir });
    mo(r1.hub.getSettingsView().blocks.executor.value, { autoArchiveEnabled: false, autoArchiveDays: 2 });
    expect((await r1.topic(startup.id))?.archived).not.toBe(true);
    await r1.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloSettingsDoc)).executor.autoArchiveEnabled = true;
    }, ctx);
    await r1.close();
    const r2 = await hubFx({ enableLocalEnv: false, stateDir: f.stateDir });
    eq([(await r2.topic(startup.id))?.archived, (await r2.topic("root"))?.archived !== true], [true, true]);

    eq(summarizeTopicPreview([
      { role: "user", text: "Hello", createdAt: 1000 },
      { role: "system_note", text: "ignored", createdAt: 1500 },
      { role: "assistant", text: "### Morning Briefing\n- Build **passed** with `0` warnings.", createdAt: 2000 },
    ]), { preview: "Morning Briefing - Build passed with 0 warnings.", at: 2000 });
    const trunc = summarizeTopicPreview([{ role: "assistant", text: "```ts\nconst x = 1;\n```\n" + "A".repeat(200), createdAt: 3000 }], 40);
    eq([trunc?.preview.startsWith("[code] A"), trunc?.preview.endsWith("…"), (trunc?.preview.length ?? 99) <= 40, trunc?.at],
      [true, true, true, 3000]);
    for (const empty of [[{ role: "system_note", text: "n" }], [{ role: "dispatch", text: "t" }], []]) {
      is(summarizeTopicPreview(empty as never), undefined);
    }
    const tp = makeTopicSummary("t1", { title: "D", createdAt: 100, updatedAt: 100 });
    for (const [inp, changed, expected] of [
      [undefined, false, {}],
      [{ preview: "Hello", at: 150 }, true, { updatedAt: 100, lastMessagePreview: "Hello", lastMessageAt: 150 }],
      [{ preview: "Hello", at: 150 }, false, {}],
      [{ preview: "Reply", at: 140 }, true, { updatedAt: 100, lastMessagePreview: "Reply", lastMessageAt: 150 }],
    ] as const) {
      is(applyTopicPreview(tp, inp, 200), changed);
      mo(tp, expected);
    }
  });
});
