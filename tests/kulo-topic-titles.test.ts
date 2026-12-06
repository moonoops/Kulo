import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import { InboxDoc, ToolResultEntry, type ConversationId, type SubmissionId } from "@earendil-works/pi-durable";
import type { HubToClientMessage, ProjectRecord, TicketRecord, TopicSummary } from "@kulo/protocol";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloSettingsDoc, applySettingsBlockUpdate, hydrateSettingsFromConfig, rollbackSettingsToSnapshot, toPublicSettingsView } from "../packages/hub/src/settings.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { KuloStateDoc, applyTopicPreview, summarizeTopicPreview, type KuloDurableState, type TopicTitleJob } from "../packages/hub/src/state.js";
import { createTopicTitleJob, parseTopicTitle, retryFailedTopicTitle } from "../packages/hub/src/topic-titles.js";
import { withHubTestAuth } from "./helpers/hub-auth.js";
import { createHubFixture, textTurn, toolTurn, type HubFixtureOptions, type ScriptedFn } from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer, type WsTestClient } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const DAY = 86_400_000;
const TITLE_SYS = "Generate a concise noun-phrase title for this Kulo conversation";
const isTitle = (r: TranscriptContext) => r.messages.some((m) => m.role === "system" && JSON.stringify(m).includes(TITLE_SYS));
const gate = () => Promise.withResolvers<void>();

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
    prefix: "kulo-top-", provider: "title-test", modelId: "test",
    enableLocalEnv: true, ...rest,
    config: { ...(stateDir ? { stateDir } : {}), ...rest.config },
  });
  const topic = async (id: string) => (await f.hub.listTopics()).find((t) => t.id === id);
  const title = async (id: string) => (await topic(id))?.title;
  const job = async (id: string) => (await f.hub.harness.snapshot(KuloStateDoc))?.topicTitles?.[id];
  const commit = (fn: (st: KuloDurableState) => void) =>
    f.hub.harness.commit(async (tx) => fn(await tx.doc(KuloStateDoc)), ctx);
  const send = async (topicId: string, text: string) => (await f.hub.sendUserMessage(text, { topicId })).wait(ctx);
  return { ...f, topic, title, job, commit, send };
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
    const t = await f.hub.createTopic();
    f.hub.subscribe({
      onTopics: (ts) => {
        const x = ts.find((i) => i.id === t.id)?.title;
        if (x) updates.push(x);
      },
    });
    await f.send(t.id, "请帮我排查本机设备连接不上Hub的问题");
    await waitFor(async () => (await f.title(t.id)) === "本机设备连接排查");
    expect(updates).toContain("本机设备连接排查");
    expect(prompt).toContain("请帮我排查本机设备连接不上Hub的问题");
    expect(prompt).toContain("先检查设备连接状态");
    expect((await f.hub.harness.snapshot(KuloStateDoc))?.slots.holders).toEqual([]);
    expect((await f.hub.getTopicView(t.id)).messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    await f.hub.sendUserMessage("接下来检查网络", { topicId: t.id });
    await waitFor(async () => !(await f.hub.getTopicView(t.id)).live.busy);
    expect(calls).toBe(1);

    const draft = await f.hub.createTopic("帮我设计定时任务巡检方案", ctx, undefined, { draft: true });
    expect(draft).toMatchObject({ title: "帮我设计定时任务巡检方案", draft: true });
    await f.send(draft.id, "帮我设计定时任务巡检方案");
    await waitFor(async () => (await f.title(draft.id)) === "定时任务巡检方案");
    expect((await f.topic(draft.id))?.draft).toBeUndefined();

    await f.close();
    const re = await hubFx({ stateDir: f.stateDir, respond: () => textTurn("unused") });
    expect(await re.title(t.id)).toBe("本机设备连接排查");
    expect(calls).toBe(2);
  });

  it("preserves manual rename while in flight, cancels late/failed titles on delete/restore, and boots with missing project", async () => {
    const g1 = gate();
    const g2 = gate();
    let inFlight = 0;
    let failCalls = 0;
    const f = await hubFx({
      respond: async (r) => {
        if (!isTitle(r)) return textTurn("先检查连接。");
        const raw = JSON.stringify(r.messages);
        if (raw.includes("手动场景")) {
          inFlight += 1;
          await g1.promise;
          return textTurn('{"title":"不能覆盖手动标题"}');
        }
        if (raw.includes("迟到场景")) {
          inFlight += 1;
          await g2.promise;
          return textTurn('{"title":"迟到的标题"}');
        }
        failCalls += 1;
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider unavailable" });
      },
    });
    const [m1, m2, late, fail, orphan] = await Promise.all(Array.from({ length: 5 }, () => f.hub.createTopic()));
    try {
      await f.hub.sendUserMessage("请帮我排查连接 手动场景A", { topicId: m1.id });
      await f.hub.sendUserMessage("请帮我排查连接 手动场景B", { topicId: m2.id });
      await f.hub.sendUserMessage("排查设备连接 迟到场景", { topicId: late.id });
      await waitFor(() => inFlight === 3);
      const fb2 = (await f.title(m2.id))!;
      const lateFb = (await f.title(late.id))!;
      await f.hub.patchTopic(m1.id, { title: "自定义会话名称" });
      await f.hub.patchTopic(m2.id, { title: fb2 });
      await f.hub.deleteTopic(late.id);
      await f.hub.projects.restoreTopic(late.id);
      g1.resolve();
      g2.resolve();
      await waitFor(async () => !(await f.hub.harness.inspect(ctx)).submissions.length);
      for (const [id, exp] of [[m1.id, "自定义会话名称"], [m2.id, fb2], [late.id, lateFb]] as const) {
        await waitFor(async () => (await f.job(id))?.status === "cancelled");
        expect(await f.title(id)).toBe(exp);
      }
    } finally {
      g1.resolve();
      g2.resolve();
    }

    await f.hub.sendUserMessage("排查连接 失败场景", { topicId: fail.id });
    await waitFor(async () => (await f.job(fail.id))?.status === "failed");
    const failFb = (await f.title(fail.id))!;
    await f.hub.deleteTopic(fail.id);
    expect((await f.job(fail.id))?.status).toBe("cancelled");
    await f.hub.projects.restoreTopic(fail.id);
    await f.commit((st) => {
      st.topics![orphan.id]!.projectId = "missing-project";
      st.topicTitles![orphan.id] = { status: "pending", fallbackTitle: orphan.title, userText: "排查", attachmentNames: [] };
    });
    await f.close();
    const re = await hubFx({ stateDir: f.stateDir, respond: () => textTurn("unused") });
    expect((await re.job(fail.id))?.status).toBe("cancelled");
    expect(await re.title(fail.id)).toBe(failFb);
    expect(failCalls).toBe(1);
    expect(await re.topic(orphan.id)).toBeDefined();
    expect((await re.job(orphan.id))?.status).toBe("pending");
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
      const t = await f.hub.createTopic();
      await f.hub.sendUserMessage(text, { topicId: t.id });
      await waitFor(async () => (await f.job(t.id))?.status !== "pending");
      expect(await f.title(t.id)).toBe(text);
    }
    const beforeSkip = tCalls;
    for (const [name, text] of [[undefined, "222"], [undefined, "你好"], ["手动名称", "帮我排查设备连接"]] as const) {
      const t = await f.hub.createTopic(name);
      await f.hub.sendUserMessage(text, { topicId: t.id });
      await waitFor(async () => !(await f.hub.getTopicView(t.id)).live.busy);
      expect(await f.title(t.id)).toBe(name ?? text);
    }
    expect(tCalls).toBe(beforeSkip);

    const rec = await f.hub.createTopic();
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
    await waitFor(async () => (await re.title(rec.id)) === "恢复设备连接");
    expect(re.scripted!.calls).toHaveLength(0);

    let mainCalls = 0;
    let bgCalls = 0;
    const mainP = fauxProvider({ provider: "main-cloud", models: [{ id: "gemini-main" }] });
    mainP.setResponses(Array.from({ length: 8 }, () => (r: TranscriptContext) => {
      if (isTitle(r)) {
        mainCalls += 1;
        return textTurn('{"title":"不该走主模型"}');
      }
      return textTurn("这就排查。");
    }));
    const localP = fauxProvider({ provider: "local-bg", models: [{ id: "qwen-local", baseUrl: "http://127.0.0.1:18741/v1" }] });
    localP.setResponses(Array.from({ length: 8 }, () => () => {
      bgCalls += 1;
      return textTurn('{"title":"本地模型生成的标题"}');
    }));
    const models = createModels();
    models.setProvider(mainP.provider);
    models.setProvider(localP.provider);
    const bg = await hubFx({
      provider: "main-cloud", modelId: "gemini-main", enableLocalEnv: false, models,
      config: {
        model: {
          defaultProvider: "main-cloud", defaultModel: "gemini-main", thinkingLevel: "off",
          customProviders: [{ id: "local-bg", name: "Local", api: "openai-completions", baseUrl: "http://127.0.0.1:18741/v1", models: [{ id: "qwen-local" }] }],
        },
      },
    });
    await bg.hub.configureAssistantBackgroundModel({ mode: "kulo-provider", providerId: "local-bg", modelId: "qwen-local" });
    const bt = await bg.hub.createTopic();
    await bg.send(bt.id, "请帮我排查家里路由器的网络配置问题");
    await waitFor(async () => (await bg.title(bt.id)) === "本地模型生成的标题");
    expect(bgCalls).toBe(1);
    expect(mainCalls).toBe(0);

    const legacy: TopicTitleJob = { status: "failed", fallbackTitle: "设备连接", userText: "设备连接", attachmentNames: [], conversationId: 42 };
    retryFailedTopicTitle(legacy);
    expect(legacy).toMatchObject({ status: "pending", retryCount: 1 });
    expect(legacy.conversationId).toBeUndefined();
    legacy.status = "failed";
    legacy.conversationId = 43;
    retryFailedTopicTitle(legacy);
    expect(legacy).toMatchObject({ status: "failed", retryCount: 1, conversationId: 43 });
    const inv: TopicTitleJob = { ...legacy, retryCount: 0, failure: { code: "invalid_response", message: "Invalid" } };
    retryFailedTopicTitle(inv);
    expect(inv.status).toBe("failed");
    expect(parseTopicTitle('```json\n{"title":"设备连接排查"}\n```')).toBe("设备连接排查");
    for (const bad of ["直接输出标题", '{"title":true}', '{"title":"一行\\n两行"}', JSON.stringify({ title: "长".repeat(49) })]) {
      expect(() => parseTopicTitle(bad)).toThrow();
    }
    expect(createTopicTitleJob("123...", [], "123...")).toBeUndefined();
    expect(createTopicTitleJob("", ["shot.png"], "shot.png")).toBeDefined();
    expect(createTopicTitleJob("排查网络问题", [], "排查网络问题", { localOnly: true })).toMatchObject({ status: "pending", localOnly: true });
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
      get hub() {
        return hub;
      },
      reqs,
      setReject: (fn: (b: string) => boolean) => { reject = fn; },
      reopen: async () => {
        await hub.close();
        hub = await openTestHub(init);
      },
    };
  }

  it("uses resolved thinking level for topic & settings titles", async () => {
    const f = await nativeFx();
    const t = await f.hub.createTopic();
    await f.hub.sendUserMessage("请排查本机连接问题", { topicId: t.id });
    await f.hub.settingsAssistant.send("请排查本机连接问题", sCtx, "native-s");
    await waitFor(async () => (await f.hub.listTopics()).find((i) => i.id === t.id)?.title === "本机连接排查");
    await waitFor(async () => (await f.hub.settingsAssistant.getSnapshot()).conversations[0]?.title === "本机连接排查");
    expect(f.reqs.filter((r) => r.title)).toHaveLength(2);
    for (const r of f.reqs) {
      expect(r.thinking).toMatchObject({ thinkingLevel: "LOW" });
      expect(r.thinking).not.toHaveProperty("thinkingBudget");
    }
  });

  it("diagnoses errors without leaking secrets, retries once on restart, and stops after failed retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await nativeFx();
    f.setReject(() => true);
    const t1 = await f.hub.createTopic();
    const t2 = await f.hub.createTopic();
    await f.hub.sendUserMessage("请排查本机连接问题", { topicId: t1.id });
    await f.hub.sendUserMessage("二次重试仍失败的问题", { topicId: t2.id });
    await f.hub.settingsAssistant.send("请排查本机连接问题", sCtx, "native-s");
    const sId = (await f.hub.settingsAssistant.getSnapshot()).topicId!.slice("settings-".length);
    const tJob = (id: string) => f.hub.harness.snapshot(KuloStateDoc).then((s) => s?.topicTitles?.[id]);
    const sJob = () => f.hub.harness.snapshot(SettingsAssistantDoc).then((s) => s?.titleJobs?.[sId]);
    await waitFor(async () => (await tJob(t1.id))?.status === "failed" && (await tJob(t2.id))?.status === "failed" && (await sJob())?.status === "failed");
    const f1 = (await tJob(t1.id))!;
    const sf = (await sJob())!;
    expect(f1.failure?.code).toBe("thinking_configuration");
    expect(sf.failure?.code).toBe("thinking_configuration");
    expect(JSON.stringify([f1.failure, sf.failure, warn.mock.calls])).not.toContain(secret);

    f.setReject((b) => b.includes("二次重试仍失败的问题"));
    await f.reopen();
    await waitFor(async () => (await tJob(t1.id))?.status === "done" && (await sJob())?.status === "done" && (await tJob(t2.id))?.retryCount === 1 && (await tJob(t2.id))?.status === "failed");
    expect((await tJob(t1.id))?.conversationId).not.toBe(f1.conversationId);
    expect((await tJob(t1.id))?.retryCount).toBe(1);
    expect((await sJob())?.conversationId).not.toBe(sf.conversationId);
    expect((await sJob())?.retryCount).toBe(1);
    expect(f.reqs.filter((r) => r.title)).toHaveLength(6);

    f.setReject(() => false);
    await f.reopen();
    expect((await tJob(t2.id))?.status).toBe("failed");
    expect(f.reqs.filter((r) => r.title)).toHaveLength(6);
  });
});

describe("rename tool, WS activity, auto-archive, and preview", () => {
  const renameSeq = (args: Record<string, unknown>, reply: string) => [
    toolTurn("tool_search", { query: "kulo_conversation_rename", limit: 3 }),
    toolTurn("kulo_conversation_rename", args),
    textTurn(reply),
  ];

  it("renames root/topic with broadcast & persistence, cancels auto-titles, rejects empty, and ignores topic_id", async () => {
    const f = await hubFx({ enableLocalEnv: false });
    const other = await f.hub.createTopic("其他会话");
    const subT = await f.hub.createTopic("原会话");
    const updates: string[] = [];
    f.hub.subscribe({ onTopics: (ts) => updates.push(...ts.map((x) => `${x.id}:${x.title}`)) });
    for (const [id, title] of [["root", "  主会话新名  "], [subT.id, "  局域网设备统计  "]] as const) {
      f.scripted!.setHandlers({ orchestrator: renameSeq({ title }, "已修改。") });
      await f.send(id, "改名");
      expect(await f.title(id)).toBe(title.trim());
      expect(updates).toContain(`${id}:${title.trim()}`);
    }
    expect(await f.title(other.id)).toBe("其他会话");
    await f.close();

    const re = await hubFx({ stateDir: f.stateDir, enableLocalEnv: false });
    expect(await re.title("root")).toBe("主会话新名");
    expect(await re.title(subT.id)).toBe("局域网设备统计");

    for (const status of ["pending", "failed"] as const) {
      const t = await re.hub.createTopic("局域网设备统计");
      await re.commit((st) => {
        st.topicTitles ??= {};
        st.topicTitles[t.id] = { status, fallbackTitle: t.title, userText: "统计", attachmentNames: [] };
      });
      re.scripted!.setHandlers({ orchestrator: renameSeq({ title: t.title }, "保留。") });
      await re.send(t.id, "保留");
      expect((await re.job(t.id))?.status).toBe("cancelled");
      expect(await re.title(t.id)).toBe(t.title);
    }
    const empty = await re.hub.createTopic("保留标题");
    re.scripted!.setHandlers({ orchestrator: renameSeq({ title: "   " }, "请提供。") });
    await re.send(empty.id, "改名");
    expect(await re.title(empty.id)).toBe("保留标题");
    const conv = (await re.hub.harness.conversation(empty.conversationId as ConversationId, ctx))!;
    expect(JSON.stringify((await conv.entries({}, 50, undefined, ctx)).items.filter(ToolResultEntry.is))).toContain("会话名称无效");

    const cur = await re.hub.createTopic("当前会话");
    re.scripted!.setHandlers({ orchestrator: renameSeq({ title: "新标题", topic_id: other.id }, "done") });
    await re.send(cur.id, "重命名");
    expect(await re.title(other.id)).toBe("其他会话");
  });

  it("broadcasts scoped topic activity over WS and restores unfinished watches after restart", async () => {
    const waitAct = (ws: WsTestClient<HubToClientMessage>, tid: string, busy: boolean) =>
      ws.waitForJson((m) => m.type === "hub.topic_activity" && m.topicId === tid && m.activity.busy === busy && (busy || m.activity.lastAssistantMessageId !== undefined));
    const g = gate();
    const f = await hubFx({
      http: true,
      respond: async () => {
        await g.promise;
        return textTurn("Private completed reply");
      },
    });
    try {
      const t = await f.hub.createTopic("Other");
      const rootWs = await connectWsClient<HubToClientMessage>(withHubTestAuth(f.server!.clientWsUrl));
      await rootWs.waitForJson((m) => m.type === "hub.snapshot");
      await f.hub.sendUserMessage("Private question", { topicId: t.id });
      await waitAct(rootWs, t.id, true);
      g.resolve();
      const done = await waitAct(rootWs, t.id, false);
      expect(JSON.stringify(done)).not.toContain("Private");
      expect(rootWs.messages.filter((m) => (m.type === "hub.messages" || m.type === "hub.live") && m.topicId === t.id)).toEqual([]);
      const reconn = await connectWsClient<HubToClientMessage>(withHubTestAuth(f.server!.clientWsUrl));
      const snap = await reconn.waitForJson((m) => m.type === "hub.snapshot");
      expect(snap.type === "hub.snapshot" && snap.topicActivities?.[t.id]).toMatchObject({ busy: false, lastAssistantMessageId: expect.any(Number) });
      const curWs = await connectWsClient<HubToClientMessage>(withHubTestAuth(`${f.server!.clientWsUrl}?topic=${encodeURIComponent(t.id)}`));
      const curSnap = await curWs.waitForJson((m) => m.type === "hub.snapshot");
      expect(curSnap.type === "hub.snapshot" && curSnap.messages.some((m) => m.text === "Private completed reply")).toBe(true);
    } finally {
      g.resolve();
    }

    const [s1, s2, fin] = [gate(), gate(), gate()];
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
    try {
      const [idle, active] = await Promise.all([f2.hub.createTopic("Idle"), f2.hub.createTopic("Active")]);
      await f2.hub.sendUserMessage("Continue", { topicId: active.id });
      await s1.promise;
      await f2.close();
      const re = await hubFx({
        http: true,
        stateDir: f2.stateDir,
        respond: async () => {
          s2.resolve();
          await fin.promise;
          return textTurn("Restored reply");
        },
      });
      await s2.promise;
      const snap = await re.hub.getFullClientSnapshot("root");
      expect(snap.topicActivities[active.id]?.busy).toBe(true);
      expect(snap.topicActivities[idle.id]).toBeUndefined();
      const ws = await connectWsClient<HubToClientMessage>(withHubTestAuth(re.server!.clientWsUrl));
      await ws.waitForJson((m) => m.type === "hub.snapshot");
      fin.resolve();
      await waitAct(ws, active.id, false);
      expect((await re.hub.getTopicView(active.id, ctx)).messages.some((m) => m.text === "Restored reply")).toBe(true);
    } finally {
      fin.resolve();
    }
  });

  it("validates auto-archive settings, sweeps inactive topics safely, and summarizes previews", async () => {
    const mkDoc = () => {
      const d = KuloSettingsDoc.definition.initial();
      hydrateSettingsFromConfig(d, resolveHubConfig({ enableLocalEnv: false }));
      return d;
    };
    const doc = mkDoc();
    expect(doc.executor).toMatchObject({ autoArchiveEnabled: true, autoArchiveDays: 7 });
    delete doc.executor.autoArchiveEnabled;
    delete doc.executor.autoArchiveDays;
    expect(toPublicSettingsView(doc, "/tmp/id").blocks.executor.value).toMatchObject({ autoArchiveEnabled: true, autoArchiveDays: 7 });
    hydrateSettingsFromConfig(doc, resolveHubConfig({ enableLocalEnv: false }));
    expect(doc.executor).toMatchObject({ autoArchiveEnabled: true, autoArchiveDays: 7 });
    applySettingsBlockUpdate(doc, "executor", doc.revisions.executor, { ...doc.executor, autoArchiveEnabled: false, autoArchiveDays: 30 });
    const { autoArchiveEnabled: _e, autoArchiveDays: _d, ...legacy } = doc.executor;
    applySettingsBlockUpdate(doc, "executor", doc.revisions.executor, { ...legacy, maxConcurrentWorkers: 4 });
    expect(doc.executor).toMatchObject({ autoArchiveEnabled: false, autoArchiveDays: 30 });
    expect(() => applySettingsBlockUpdate(doc, "executor", 1, { ...doc.executor, autoArchiveDays: 2 })).toThrow("已被其他操作更新");
    rollbackSettingsToSnapshot(doc, doc.snapshots[0]!.revision, doc.globalRevision);
    expect(doc.executor).toMatchObject({ autoArchiveEnabled: true, autoArchiveDays: 7 });
    const bads: Array<[string, unknown[], string]> = [
      ["autoArchiveDays", [0, -1, 1.5, 3651, Infinity, NaN, "7", null, true, {}], "自动归档天数"],
      ["autoArchiveEnabled", [0, "false", null, {}], "自动归档开关"],
    ];
    for (const [key, vals, msg] of bads) {
      for (const v of vals) {
        const d = mkDoc();
        const before = structuredClone(d);
        expect(() => applySettingsBlockUpdate(d, "executor", d.revisions.executor, { ...d.executor, [key]: v })).toThrow(msg);
        expect(d).toEqual(before);
      }
    }

    const intervals = vi.spyOn(globalThis, "setInterval");
    const [started, fin] = [gate(), gate()];
    const f = await hubFx({
      enableLocalEnv: false,
      respond: async () => {
        started.resolve();
        await fin.promise;
        return textTurn("完成");
      },
    });
    const age = (ts: TopicSummary[], days = 8) => f.commit((st) => {
      for (const t of ts) st.topics![t.id]!.updatedAt = Date.now() - days * DAY;
    });
    const cfg = (patch: { autoArchiveEnabled?: boolean; autoArchiveDays?: number }) => {
      const ex = f.hub.getSettingsView().blocks.executor;
      return f.hub.updateSettingsBlock("executor", ex.revision, { ...ex.value, ...patch });
    };

    const [ord, proj, mast, rec, del] = await Promise.all(["普通", "项目", "主标记", "最近", "已删"].map((n) => f.hub.createTopic(n)));
    const now = Date.now();
    await age([ord, proj, mast, del]);
    await f.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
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
    }, ctx);
    const changes: TopicSummary[][] = [];
    const unsub = f.hub.subscribe({ onTopics: (ts) => changes.push(ts) });
    const archived = await f.hub.archiveInactiveTopics();
    unsub();
    expect(archived.map((t) => t.id).sort()).toEqual([ord.id, proj.id].sort());
    expect(changes).toHaveLength(1);
    expect(changes[0]!.filter((t) => t.archived).map((t) => t.id).sort()).toEqual([ord.id, proj.id].sort());
    const list = await f.hub.listTopics();
    for (const id of ["root", mast.id, rec.id]) expect(list.find((t) => t.id === id)?.archived).not.toBe(true);
    expect(list.find((t) => t.id === ord.id)?.lastMessagePreview).toBe("保留消息");
    expect((await f.hub.getTopicView(ord.id)).messages.some((m) => m.text === "保留消息")).toBe(true);
    await expect(f.hub.patchTopic("root", { archived: true })).rejects.toThrow("主对话不可归档");
    await expect(f.hub.deleteTopic("root")).rejects.toThrow("主对话不可删除");

    const statuses = ["queued", "running", "pausing", "waiting", "blocked"] as const;
    const unf = await Promise.all(statuses.map((s) => f.hub.createTopic(s)));
    const [queued, recMsg, recTask, idle, liveT, periodic] = await Promise.all(
      ["排队", "自动", "近任务", "可归档", "长回复", "定时"].map((n) => f.hub.createTopic(n)),
    );
    await age([...unf, queued, recMsg, recTask, idle]);
    await f.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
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
    }, ctx);
    expect((await f.hub.archiveInactiveTopics()).map((t) => t.id)).toEqual([idle.id]);
    await f.hub.harness.commit(async (tx) => {
      (await tx.doc(InboxDoc, queued.conversationId as ConversationId)).items = [];
      (await tx.doc(KuloStateDoc)).topics![queued.id]!.updatedAt = Date.now();
    }, ctx);

    try {
      const sub = await f.hub.sendUserMessage("处理请求", { topicId: liveT.id });
      await started.promise;
      expect((await f.topic(liveT.id))?.lastMessagePreview).toBe("处理请求");
      await age([liveT]);
      expect(await f.hub.archiveInactiveTopics()).toEqual([]);
      fin.resolve();
      await sub.wait(ctx);
      await waitFor(async () => {
        const u = await f.topic(liveT.id);
        return u && u.updatedAt > Date.now() - DAY && u.lastMessagePreview === "完成" ? u : null;
      });
      expect(await f.hub.archiveInactiveTopics()).toEqual([]);
    } finally {
      fin.resolve();
    }

    await age([periodic]);
    const tick = intervals.mock.calls.findLast((c) => c[1] === 60_000)?.[0];
    expect(typeof tick).toBe("function");
    (tick as () => void)();
    await waitFor(async () => (await f.topic(periodic.id))?.archived === true);

    await cfg({ autoArchiveEnabled: false, autoArchiveDays: 10 });
    const rest = await f.hub.createTopic("等待恢复");
    await age([rest]);
    expect(await f.hub.archiveInactiveTopics()).toEqual([]);
    await cfg({ autoArchiveEnabled: true });
    expect((await f.topic(rest.id))?.archived).not.toBe(true);
    await cfg({ autoArchiveDays: 3 });
    expect((await f.topic(rest.id))?.archived).toBe(true);
    await f.hub.patchTopic(rest.id, { archived: false });
    expect(await f.hub.archiveInactiveTopics()).toEqual([]);
    expect(await f.topic(rest.id)).toMatchObject({ archived: false, title: "等待恢复" });

    await cfg({ autoArchiveEnabled: false, autoArchiveDays: 2 });
    const startup = await f.hub.createTopic("重启检查");
    await age([startup]);
    await f.close();
    const r1 = await hubFx({ enableLocalEnv: false, stateDir: f.stateDir });
    expect(r1.hub.getSettingsView().blocks.executor.value).toMatchObject({ autoArchiveEnabled: false, autoArchiveDays: 2 });
    expect((await r1.topic(startup.id))?.archived).not.toBe(true);
    await r1.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloSettingsDoc)).executor.autoArchiveEnabled = true;
    }, ctx);
    await r1.close();
    const r2 = await hubFx({ enableLocalEnv: false, stateDir: f.stateDir });
    expect((await r2.topic(startup.id))?.archived).toBe(true);
    expect((await r2.topic("root"))?.archived).not.toBe(true);

    expect(summarizeTopicPreview([
      { role: "user", text: "Hello", createdAt: 1000 },
      { role: "system_note", text: "ignored", createdAt: 1500 },
      { role: "assistant", text: "### Morning Briefing\n- Build **passed** with `0` warnings.", createdAt: 2000 },
    ])).toEqual({ preview: "Morning Briefing - Build passed with 0 warnings.", at: 2000 });
    const trunc = summarizeTopicPreview([{ role: "assistant", text: "```ts\nconst x = 1;\n```\n" + "A".repeat(200), createdAt: 3000 }], 40);
    expect(trunc?.preview.startsWith("[code] A") && trunc?.preview.endsWith("…") && trunc.preview.length <= 40).toBe(true);
    expect(trunc?.at).toBe(3000);
    for (const empty of [[{ role: "system_note", text: "n" }], [{ role: "dispatch", text: "t" }], []]) {
      expect(summarizeTopicPreview(empty as never)).toBeUndefined();
    }
    const tp: TopicSummary = { id: "t1", conversationId: 1, title: "D", createdAt: 100, updatedAt: 100 };
    expect(applyTopicPreview(tp, undefined, 200)).toBe(false);
    expect(applyTopicPreview(tp, { preview: "Hello", at: 150 }, 200)).toBe(true);
    expect(tp).toMatchObject({ updatedAt: 100, lastMessagePreview: "Hello", lastMessageAt: 150 });
    expect(applyTopicPreview(tp, { preview: "Hello", at: 150 }, 200)).toBe(false);
    expect(applyTopicPreview(tp, { preview: "Reply", at: 140 }, 200)).toBe(true);
    expect(tp).toMatchObject({ updatedAt: 100, lastMessagePreview: "Reply", lastMessageAt: 150 });
  });
});
