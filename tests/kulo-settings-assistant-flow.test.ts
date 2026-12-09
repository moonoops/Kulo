import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxToolCall,
  type AssistantMessage, type FauxResponseFactory, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AssistantEntry, Harness, MemoryStorage, createRegistry, defineEntry, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import * as P from "@kulo/protocol";
import { KuloHub, startKuloHubServer } from "@kulo/hub";
import { KuloIdentityFiles } from "../packages/hub/src/identity-files.js";
import { KuloPersonality, PersonalityDoc, nextRelationshipRun } from "../packages/hub/src/personality.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { HUB_TEST_ADMIN_TOKEN, withHubTestAuth } from "./helpers/hub-auth.js";
import {
  collectContextTools, contentText, createHubFixture, reportTurn, seedKuloTicket, sendAndWait,
  textTurn as txt, toolTurn as call,
} from "./helpers/hub-harness.js";
import { defaultMockExternalRole, defaultMockRolesAndClients, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import {
  autoCleanup, createDeferred as deferred, createGate, registerCleanup, stubEnv,
  TINY_PNG as PNG, useTempDir, waitFor, writeFile,
} from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
const j = path.join;
const js = JSON.stringify;
const [eq, is, mo, has, no] = [
  (a: unknown, b: unknown) => expect(a).toEqual(b),
  (a: unknown, b: unknown) => expect(a).toBe(b),
  (a: unknown, b: unknown) => expect(a).toMatchObject(b as object),
  (a: unknown, b: string) => expect(a).toContain(b),
  (a: unknown, b: string) => expect(a).not.toContain(b),
];
const len = (a: unknown, n: number) => expect(a).toHaveLength(n);
const rej = (p: Promise<unknown>, e?: string | RegExp | Rec) =>
  typeof e === "string" || e instanceof RegExp ? expect(p).rejects.toThrow(e) : e ? expect(p).rejects.toMatchObject(e) : expect(p).rejects.toThrow();
const rejS = (p: Promise<unknown>, status: number) => rej(p, { status });
const runSeq = async <T>(xs: readonly T[], fn: (x: T) => Promise<unknown>) => {
  for (const x of xs) {
    await fn(x);
  }
};
const ctx: P.SettingsAssistantContext = { module: "workers", hasUnsavedChanges: false, appearance: "light", clientId: "flow-test-client" };
const initApp = P.validateAppearanceCustomization({ name: "原字体", fonts: { ui: "Arial" } });
const appCtx: P.SettingsAssistantContext = {
  module: "appearance", appearance: "dark", appearanceCustomization: initApp, hasUnsavedChanges: false, clientId: "appearance-owner",
};
const appCfg = { name: "阅读方案", fonts: { chat: "Georgia", code: "Menlo" } };
const multi = (list: Array<[string, Rec]>) => fauxAssistantMessage(list.map(([n, a]) => fauxToolCall(n, a)), { stopReason: "toolUse" });
const toolNames = (c: TranscriptContext) => Array.from(collectContextTools(c));
const lastUser = (c: TranscriptContext) => [...c.messages].reverse().find((m) => m.role === "user")?.content;
const resJson = (c: TranscriptContext) => js(c.messages.filter((m) => m.role === "toolResult"));
const updW = (n: number, title = `w${n}`) => call("kulo_settings_update", { block: "executor", changes: js({ maxConcurrentWorkers: n }), title });
const exVal = (h: KuloHub) => h.getSettingsView().blocks.executor.value;
const modBlk = (h: KuloHub) => h.getSettingsView().blocks.model;
const snap = (h: KuloHub) => h.settingsAssistant.getSnapshot();
const setBlk = async (h: KuloHub, blk: "model" | "executor", patch: Rec) => {
  const b = h.getSettingsView().blocks[blk];
  await h.updateSettingsBlock(blk, b.revision, { ...b.value, ...patch });
};

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function makeFixture(opts: {
  providerId?: string; models?: Array<{ id: string; input?: Array<"text" | "image"> }>; enableLocalEnv?: boolean;
  defaultProvider?: string; defaultModel?: string; customProviders?: unknown[]; respondTitle?: FauxResponseFactory;
} = {}) {
  const stateDir = fs.realpathSync(useTempDir("kulo-settings-"));
  const pid = opts.providerId ?? "openai";
  const mDefs = opts.models ?? [{ id: "settings-model", input: ["text", "image"] }, { id: "second-model" }];
  const provider = fauxProvider({ provider: pid, models: mDefs });
  const titleReqs: TranscriptContext[] = [];
  const models = createModels();
  const titleHandler = opts.respondTitle
    ? (c: TranscriptContext, o: unknown, s: unknown, m: unknown) =>
        (titleReqs.push(c), (opts.respondTitle as (...a: unknown[]) => unknown)(c, o, s, m) as ReturnType<FauxResponseFactory>)
    : undefined;
  models.setProvider(routeSettingsTitleRequests(provider, titleHandler));
  const init: Parameters<typeof openTestHub>[0] = {
    models, ...(opts.providerId ? { providerId: opts.providerId } : {}),
    config: {
      authToken: HUB_TEST_ADMIN_TOKEN, stateDir, identityDir: j(stateDir, "identity"),
      localEnvRoot: j(stateDir, "workspace"), enableLocalEnv: opts.enableLocalEnv ?? true,
      maxConcurrentWorkers: 2, watchdogMinutes: 0, memory: { enabled: false },
      model: {
        defaultProvider: opts.defaultProvider ?? pid, defaultModel: opts.defaultModel ?? mDefs[0]!.id,
        thinkingLevel: "off" as const, apiKey: "", ...(opts.customProviders ? { customProviders: opts.customProviders as never } : {}),
      },
    },
  };
  return { provider, models, init, titleReqs };
}

async function openHub(init: Parameters<typeof openTestHub>[0]) {
  const hub = await openTestHub(init);
  registerCleanup(() => hub.close());
  return hub;
}

async function openClient(hub: KuloHub) {
  const srv = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
  registerCleanup(() => srv.close());
  const ws = await connectWsClient<P.HubToClientMessage, P.ClientToHubMessage>(withHubTestAuth(srv.clientWsUrl));
  const wait = async <T extends P.HubToClientMessage["type"]>(
    type: T, pred: (m: Extract<P.HubToClientMessage, { type: T }>) => boolean = () => true,
  ) => ws.waitForJson<Extract<P.HubToClientMessage, { type: T }>>((m) => m.type === type && pred(m as never), 8_000);
  await wait("hub.snapshot");
  const ack = async (msg: P.ClientToHubMessage & { requestId: string }) => (ws.send(msg), wait("hub.ack", (m) => m.requestId === msg.requestId));
  const sa = (op: string, body: Rec & { requestId: string }) => ack({ type: `settings.assistant.${op}`, ...body } as never);
  return { received: ws.messages, wait, send: ws.send, ack, sa, mark: ws.mark };
}

async function settled(hub: KuloHub, pred: (s: P.SettingsAssistantSnapshot) => boolean = () => true) {
  let s!: P.SettingsAssistantSnapshot;
  await vi.waitFor(async () => {
    s = await snap(hub);
    eq([s.live.busy, pred(s)], [false, true]);
  }, { timeout: 10_000, interval: 25 });
  return s;
}

const settledText = (hub: KuloHub, sub: string) => settled(hub, (s) => s.messages.some((m) => m.text.includes(sub)));
const until = (check: () => boolean | Promise<boolean>) => waitFor(check, { timeoutMs: 8_000, intervalMs: 20 });

describe("settings assistant protocol flow, attachments, sessions, dispatch, and multi-device routing", () => {
  it("handles attachments, audio references, retries, and malformed/unauthorized rejections", async () => {
    const { provider, init } = makeFixture();
    const got: unknown[] = [];
    provider.setResponses([
      (c) => (got.push(lastUser(c)), txt("ok1")),
      (c) => (got.push(lastUser(c)), txt("ok2")),
    ]);
    const hub = await openHub(init);
    const img = hub.uploads.saveUpload({ name: "s.png", bytes: PNG, ownerId: "local" });
    const file = hub.uploads.saveUpload({ name: "s.json", mimeType: "application/json", bytes: Buffer.from('{"maxConcurrentWorkers":3}'), ownerId: "local" });
    const atts = [img, file];
    const cl = await openClient(hub);
    const req = {
      type: "settings.assistant.send" as const, content: "ref", context: ctx, requestId: "req-att",
      attachments: atts.map((a) => ({ ...a, name: "forged.txt", url: "https://invalid.example/x" })),
    };
    await cl.ack(req);
    const s1 = await settledText(hub, "ok1");
    mo(s1.messages.find((m) => m.role === "user"), { text: "ref", attachments: atts });
    eq(got[0], expect.arrayContaining([{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }]));
    eq([js(got[0]).includes("maxConcurrentWorkers"), js(got[0]).includes("forged.txt")], [true, false]);
    atts.forEach((a) => has(hub.uploads.getUpload(a.id)?.record.referenceScopes, `conversation:${s1.topicId!.slice(9)}`));
    is(hub.uploads.cleanupDrafts(Date.now() + 1), 0);
    cl.send(req);
    await vi.waitFor(() => len(cl.received.filter((m) => m.type === "hub.ack" && m.requestId === "req-att"), 2));
    eq([got.length, (await hub.getTopicView("root")).messages.length], [1, 0]);

    const priv = hub.uploads.saveUpload({ name: "p.txt", bytes: Buffer.from("priv"), ownerId: ctx.clientId });
    await runSeq([
      ["empty", " ", [], undefined], ["malformed", "x", {}, undefined],
      ["missing", "x", [{ ...priv, id: "att_missing_asset" }], "attachment_not_found"],
      ["foreign", "x", [priv], "attachment_forbidden"], ["null-att", "x", [null], "attachment_not_found"],
    ] as const, async ([id, content, bad, code]) => {
      cl.send({ type: "settings.assistant.send", content, context: ctx, attachments: bad as unknown as P.ChatAttachment[], requestId: id });
      const err = await cl.wait("hub.error", (m) => m.requestId === id);
      if (code) {
        is(err.code, code);
      }
    });
    eq([got.length, hub.uploads.getUpload(priv.id)?.record.referenceScopes], [1, []]);

    const transcribe = vi.spyOn(hub, "transcribeVoiceAsset");
    const audio = hub.uploads.saveUpload({ name: "ref.mp3", mimeType: "audio/mpeg", bytes: Buffer.from("ID3"), ownerId: "local" });
    const note = hub.uploads.saveUpload({ name: "n.txt", bytes: Buffer.from("note-body"), ownerId: "local" });
    await cl.sa("send", { content: "", attachments: [note, audio], context: ctx, requestId: "att-only" });
    const s2 = await settledText(hub, "ok2");
    mo(s2.messages.filter((m) => m.role === "user").at(-1), { text: "", attachments: [note, audio] });
    eq([js(got[1]).includes("note-body"), js(got[1]).includes("ref.mp3")], [true, true]);
    expect(transcribe).not.toHaveBeenCalled();

    await hub.close();
    const reopened = await openHub(init);
    eq((await snap(reopened)).messages, s2.messages);
    atts.forEach((a) => expect(reopened.uploads.getUpload(a.id)).not.toBeNull());
  });

  it("manages multi-session history, broadcast, isolation, tombstones, credential titles, and legacy recovery", async () => {
    const { provider, init } = makeFixture();
    const nextCtx: string[] = [];
    provider.setResponses([
      () => updW(3, "w3"), () => txt("old"),
      (c) => (nextCtx.push(js(c.messages)), txt("fresh")),
      () => txt("saved"), () => updW(3, "histW"), () => txt("histDone"),
    ]);
    let hub = await openHub(init);
    const ord = await hub.createTopic("main");
    const proj = await hub.projects.create({ commandId: "iso-proj", name: "proj", deviceId: "local", workspaceDir: fs.realpathSync(useTempDir("kulo-sp-")) });
    const pTopic = await hub.createTopic("pt", BG, proj.id);
    const origTopics = (await hub.listTopics()).map((t) => t.id);

    const [c1, c2] = [await openClient(hub), await openClient(hub)];
    await c1.sa("subscribe", { context: ctx, requestId: "sub1" });
    await c2.sa("subscribe", { context: { ...ctx, clientId: "other-client" }, requestId: "sub2" });
    await c1.sa("send", { content: "settings-old-request-marker", context: ctx, expectedTopicId: null, requestId: "old-send" });
    const orig = await settledText(hub, "old");
    is(exVal(hub).maxConcurrentWorkers, 3);

    const marks = [c1.mark(), c2.mark()];
    await c1.sa("new", { expectedTopicId: orig.topicId, requestId: "new-s" });
    const sa = hub.settingsAssistant;
    const empty = await snap(hub);
    mo(empty, { messages: [], actions: [], live: { busy: false }, topicId: expect.stringMatching(/^settings-\d+$/) });
    eq([empty.topicId !== orig.topicId, empty.conversations.length], [true, 2]);
    const origTitle = empty.conversations.find((i) => i.topicId === orig.topicId)!.title;
    eq([origTitle.length <= 24, "settings-old-request-marker".startsWith(origTitle)], [true, true]);
    await vi.waitFor(() => [c1, c2].forEach((cl, i) =>
      is(cl.received.slice(marks[i]).some((m) => m.type === "hub.settings_assistant" && m.snapshot.topicId === empty.topicId && m.snapshot.conversations.length === 2), true),
    ));

    await rej(sa.send("stale", ctx, "stale", [], "local", orig.topicId), "设置对话已更新");
    await rej(sa.decide(orig.actions[0]!.id, "undo", ctx.clientId, undefined, orig.topicId), "设置对话已更新");
    await sa.send("settings-old-request-marker", ctx, "old-send", [], "local", orig.topicId);
    eq((await snap(hub)).messages, []);

    await c1.sa("send", { content: "restart", context: { ...ctx, module: "machines" }, expectedTopicId: empty.topicId, requestId: "fresh-s" });
    const fresh = await settledText(hub, "fresh");
    no(nextCtx[0], "settings-old-request-marker");
    mo(fresh.conversations.find((i) => i.topicId === fresh.topicId), { title: "restart", module: "machines" });

    eq((await hub.listTopics()).map((t) => t.id), origTopics);
    await runSeq([orig.topicId!, fresh.topicId!], async (t) => {
      await rej(hub.getTopicView(t), { code: "topic_not_found" });
      await rej(hub.getTopicHistory(t, 1_000_000), { code: "topic_not_found" });
    });
    const ordCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![ord.id]!.conversationId;
    await runSeq(["root", ord.id, pTopic.id, `settings-${Number(hub.rootConversation.id)}`, `settings-${ordCid}`], (bad) =>
      rej(sa.selectConversation(bad, fresh.topicId)),
    );

    await c1.sa("select", { topicId: orig.topicId!, expectedTopicId: fresh.topicId, requestId: "load-o" });
    eq((await snap(hub)).messages, orig.messages);
    await sa.newConversation(orig.topicId, "new-s");
    is((await snap(hub)).topicId, orig.topicId);
    await sa.decide(orig.actions[0]!.id, "undo", ctx.clientId, undefined, orig.topicId);
    is(exVal(hub).maxConcurrentWorkers, 2);

    const beforeDel = hub.getSettingsView();
    await c1.sa("delete", { topicId: fresh.topicId!, expectedTopicId: orig.topicId, requestId: "del-i" });
    await rej(sa.selectConversation(fresh.topicId!, orig.topicId), "设置历史对话不存在");
    await rej(sa.deleteConversation("root", orig.topicId), "无效的设置对话标识");
    await rej(sa.deleteConversation(`settings-${Number(hub.rootConversation.id)}`, orig.topicId), "设置历史对话不存在");
    await sa.deleteConversation(orig.topicId!, orig.topicId, "del-a");
    mo(await snap(hub), { topicId: null, conversations: [] });
    eq(hub.getSettingsView(), beforeDel);

    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(SettingsAssistantDoc);
      st.archivedConversationIds = [Number(orig.topicId!.slice(9)), Number(fresh.topicId!.slice(9))];
      delete st.conversations;
    }, BG);
    await hub.close();
    hub = await openHub(init);
    let sa2 = hub.settingsAssistant;
    mo(await snap(hub), { topicId: null, conversations: [] });
    eq(await sa2.conversationIds(), expect.arrayContaining([Number(orig.topicId!.slice(9)), Number(fresh.topicId!.slice(9))]));

    const pw = "settings-title-dummy-password-93025";
    await sa2.send(`请记住账号：demo@example.test，密码：${pw}，网站 https://example.test/login`, { ...ctx, module: "connections" }, "cred-t");
    const cSnap = await settledText(hub, "saved");
    const cTitle = cSnap.conversations.find((i) => i.topicId === cSnap.topicId)!.title;
    eq([cTitle.includes("demo@example.test"), cTitle.includes("已安全保存"), js(cSnap).includes(pw)], [true, false, false]);
    await sa2.newConversation(cSnap.topicId, "after-cred");
    await sa2.send("legacy", ctx, "legacy-send");
    const legSnap = await settledText(hub, "histDone");

    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(SettingsAssistantDoc);
      Object.assign(st, { archivedConversationIds: [st.conversationId!], conversationId: null, actions: [], turnContext: null, observedRevisions: {} });
      delete st.conversations;
    }, BG);
    await hub.close();
    hub = await openHub(init);
    sa2 = hub.settingsAssistant;
    is((await snap(hub)).conversations[0]?.topicId, legSnap.topicId);
    await sa2.selectConversation(legSnap.topicId!, null);
    const rec = await snap(hub);
    expect(rec.actions).toContainEqual(expect.objectContaining({ title: "histW", historical: true, requiresConfirmation: false, canUndo: false }));
    await rej(sa2.decide(rec.actions[0]!.id, "undo", ctx.clientId), "历史回执仅供查看");

    await setBlk(hub, "model", { defaultProvider: "", defaultModel: "" });
    await sa2.newConversation(legSnap.topicId, "new-nomod");
    await rej(sa2.newConversation(undefined as unknown as null), "无效的设置对话标识");
  });

  it("enforces protocol correlation, tool boundaries, partial undo, confirm, draft race, and busy-before-ack", async () => {
    const f1 = makeFixture({
      defaultProvider: "", defaultModel: "",
      customProviders: [{ id: "api-rem", name: "conn", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "u" }] }],
    });
    let calls = 0;
    const seenTools: string[][] = [];
    const race = deferred();
    let enteredRace = false;
    f1.provider.setResponses([
      (c) => (calls += 1, seenTools.push(toolNames(c)), updW(3)),
      (c) => (seenTools.push(toolNames(c)), txt("set3")),
      () => txt("chat-ok"),
      () => call("kulo_settings_remove_connection", { provider_id: "api-rem" }),
      () => txt("confirm"),
      async () => ((enteredRace = true), await race.promise, updW(3)),
      () => txt("unsaved"),
      (c) => (calls += 1, seenTools.push(toolNames(c)), txt("reopened")),
    ]);
    let hub = await openHub(f1.init);
    const cl = await openClient(hub);
    cl.send({ type: "settings.assistant.subscribe", context: ctx, requestId: "sub-c" });
    is((await cl.wait("hub.settings_assistant", (m) => m.requestId === "sub-c")).snapshot.topicId, null);
    await cl.wait("hub.ack", (m) => m.requestId === "sub-c");

    await runSeq(["settings.assistant.unknown", "unknown.future-action"], async (act) => {
      cl.send({ type: act, requestId: `bad-${act}` } as unknown as P.ClientToHubMessage);
      mo(await cl.wait("hub.error", (m) => m.requestId === `bad-${act}`), { code: "unsupported_action", action: act });
    });
    await cl.sa("context", { context: { ...ctx, module: "appearance" }, requestId: "pg" });
    is(calls, 0);
    cl.send({ type: "settings.assistant.send", content: "w", context: ctx, requestId: "d1" });
    mo(await cl.wait("hub.error", (m) => m.requestId === "d1"), { code: "model_not_selected" });

    await setBlk(hub, "model", { defaultProvider: "openai", defaultModel: "settings-model", thinkingLevel: "off" });
    await cl.sa("send", { content: "w", context: ctx, requestId: "d1" });
    const s1 = await settled(hub, (s) => s.actions.some((a) => a.status === "applied"));
    const act = s1.actions.find((a) => a.status === "applied")!;
    eq([act.requiresConfirmation, act.canUndo, exVal(hub).maxConcurrentWorkers], [false, true, 3]);

    seenTools.forEach((names) => {
      eq(names, expect.arrayContaining(["kulo_settings_update", "tool_search"]));
      is(names.some((n) => /kulo_report|kulo_subagent|^bash$|^write$|^edit$/.test(n)), false);
    });
    const sd = await hub.harness.snapshot(SettingsAssistantDoc, BG);
    const sAg = await (await hub.harness.conversation(sd!.conversationId as never, BG))!.agent(BG);
    eq(sAg.deferred.map((t) => t.name), expect.arrayContaining(["kulo_dispatch", "read"]));
    is(sAg.callable.some((t) => /kulo_report|kulo_subagent|^bash$|^write$|^edit$/.test(t.name)), false);

    await setBlk(hub, "executor", { watchdogMinutes: 7 });
    await cl.sa("action", { actionId: act.id, decision: "undo", clientId: ctx.clientId, requestId: "u1" });
    mo(exVal(hub), { maxConcurrentWorkers: 2, watchdogMinutes: 7 });

    cl.send({ type: "chat.send", topicId: "root", content: "main-chat", requestId: "mc" });
    await cl.wait("hub.messages", (m) => m.messages.some((i) => i.text.includes("chat-ok")));
    is((await snap(hub)).messages.some((m) => m.text.includes("main-chat")), false);

    cl.send({ type: "settings.assistant.send", content: "del", context: { ...ctx, module: "models" }, requestId: "dc" });
    const pend = await settled(hub, (s) => s.actions.some((a) => a.status === "pending" && a.requiresConfirmation));
    const remAct = pend.actions.find((a) => a.status === "pending")!;
    len(modBlk(hub).value.customProviders, 1);
    await cl.sa("action", { actionId: remAct.id, decision: "confirm", clientId: ctx.clientId, requestId: "c1" });
    const rev = hub.getSettingsView().globalRevision;
    await cl.sa("action", { actionId: remAct.id, decision: "confirm", clientId: ctx.clientId, requestId: "c2" });
    eq([modBlk(hub).value.customProviders.length, hub.getSettingsView().globalRevision], [0, rev]);

    const m2 = cl.mark();
    await cl.sa("send", { content: "race-w", context: ctx, requestId: "dr" });
    const frames = cl.received.slice(m2);
    const busySnap = frames.slice(0, frames.findIndex((m) => m.type === "hub.ack" && m.requestId === "dr"))
      .filter((m): m is Extract<P.HubToClientMessage, { type: "hub.settings_assistant" }> => m.type === "hub.settings_assistant")
      .at(-1)?.snapshot;
    eq([busySnap?.live.busy, busySnap?.messages.some((m) => m.text === "race-w")], [true, true]);

    await vi.waitFor(() => is(enteredRace, true));
    await cl.sa("context", { context: { ...ctx, hasUnsavedChanges: true }, requestId: "dn" });
    race.resolve();
    await settledText(hub, "unsaved");
    is(exVal(hub).maxConcurrentWorkers, 2);

    await hub.close();
    hub = await openHub(f1.init);
    is(calls, 1);
    await hub.settingsAssistant.send("cont", { ...ctx, module: "models" }, "r2");
    await settledText(hub, "reopened");
    is(calls, 2);
  });

  it("dispatches workers, routes dual-window main-chat actions, seals join_ref pairing, and isolates peer SSH/host_action", async () => {
    const fd = makeFixture();
    const scoutExt = defaultMockRolesAndClients({ roleId: "scout" });
    fd.init.config = {
      ...fd.init.config,
      roles: { scout: { ...scoutExt.roles.scout!, readOnly: true, allowSubagents: false, dispatchPolicy: undefined } },
      externalClients: scoutExt.externalClients,
    };
    fd.provider.setResponses([
      () => call("tool_search", { query: "kulo_dispatch", limit: 3 }),
      () => call("kulo_dispatch", { command_id: "cmd-env", title: "env", goal: "env", scope: "ro", role: "scout" }),
      () => txt("disp"), () => txt("passed"),
      () => multi([["tool_search", { query: "打开设置添加 API 密钥", limit: 3 }], ["tool_search", { query: "切换深色模式夜间主题", limit: 3 }]]),
      () => multi([["kulo_settings_navigate", { module: "models", intent: "add-api" }], ["kulo_settings_appearance", { mode: "dark" }]]),
      () => txt("switched"),
    ]);
    const hD = await openHub(fd.init);
    installMockExternalWorker(hD, {
      onRun: async (h) => {
        await h.callHubTool(hD, "kulo_task_report", { state: "ready", summary: "ok" });
        h.emitText("ok");
        h.finish("completed");
      },
    });
    const saD = hD.settingsAssistant;
    await saD.send("env", ctx, "disp-s");
    const sD = await settledText(hD, "passed");
    eq([sD.messages.some((m) => m.role === "dispatch"), (await hD.getTopicView("root")).messages.length], [true, 0]);
    is((await hD.getBoardSnapshot()).tickets[0]?.originTopicId, sD.topicId);

    ["win-mm", "win-mb"].forEach((clientId) =>
      saD.updateContext({ clientId, module: "models", active: false, hasUnsavedChanges: false, appearance: "light" }),
    );
    saD.noteTopicClient("root", "win-mb");
    await (await hD.sendUserMessage("open")).wait(BG);
    const nSnap = await snap(hD);
    const navAct = nSnap.actions.find((a) => a.kind === "navigate")!;
    mo(navAct, { clientId: "win-mb", fromMainChat: true, module: "models", intent: "add-api", status: "pending" });
    mo(nSnap.actions.find((a) => a.kind === "appearance"), { clientId: "win-mb", appearance: "dark", status: "pending" });
    await saD.decide(navAct.id, "client-applied", "win-mb", undefined, sD.topicId);
    is((await snap(hD)).actions.some((a) => a.id === navAct.id), false);
    [ctx.clientId, "win-mb", "win-mm"].forEach((cid) => saD.forgetContext(cid));
    mo(await saD.clientAction("navigate", { module: "models", intent: "add-api" }, "no-win", 1), { status: "unavailable" });

    const fp = makeFixture();
    const tok = "unit-fixture-device-invitation-0000000000001";
    const [texts, sets, prompts]: [string[], string[][], string[]] = [[], [], []];
    const resList: Array<{ name: string; isError: boolean; text: string }> = [];
    const getPrompt = (c: TranscriptContext) =>
      c.messages.filter((m): m is Extract<typeof m, { role: "system" }> => m.role === "system")
        .map((m) => m.sections?.kulo_settings).filter((v): v is string => typeof v === "string").at(-1) ?? c.systemPrompt ?? "";
    const collectRes = (c: TranscriptContext, only?: string) => c.messages.forEach((m) => {
      if (m.role === "toolResult" && (!only || m.toolName === only)) {
        resList.push({ name: m.toolName, isError: Boolean(m.isError), text: contentText(m.content) });
      }
    });
    fp.provider.setResponses([
      (c) => {
        sets.push(toolNames(c));
        const t = contentText(lastUser(c));
        texts.push(t);
        const m = /join_ref=(join_[a-f0-9]+)/.exec(t);
        expect(m).not.toBeNull();
        return call("kulo_devices_join", { join_ref: m![1]! });
      },
      () => txt("join-ok"),
      (c) => (prompts.push(getPrompt(c)), multi([
        ["kulo_settings_read", { section: "current" }], ["kulo_devices_manage", { action: "enable" }],
        ["kulo_devices_manage", { action: "disable" }], ["kulo_devices_ssh_add", { connection_id: "conn-ls", name: "LocalStation" }],
      ])),
      (c) => (collectRes(c), txt("ssh-ok")),
      (c) => (prompts.push(getPrompt(c)), call("tool_search", { query: "kulo_host_action", limit: 3 })),
      () => multi([
        ["kulo_host_action", { action: "inspect", scope: "summary", filter: String(process.pid), limit: 5 }],
        ["kulo_host_action", { action: "run", summary: "bad", commands: ["echo nope"] }],
      ]),
      (c) => (collectRes(c, "kulo_host_action"), txt("diag-ok")),
    ]);
    const hP = await openHub(fp.init);
    const saP = hP.settingsAssistant;
    let joined: { hubUrl: string; inviteToken: string } | undefined;
    const srvJ = await startKuloHubServer(hP, { host: "127.0.0.1", port: 0, onJoinPeer: () => {} });
    registerCleanup(() => srvJ.close());
    let peerView = false;
    const unused = async () => {
      throw new Error("unused");
    };
    const rootDir = fp.init.config!.localEnvRoot!;
    hP.bindDeviceController({
      view: (cid) => (peerView
        ? {
            enabled: true, role: cid === "win-mb" ? "joined" : "hub", hubId: "hub-mm", hubName: "MacMini",
            primaryNodeId: "local", currentDeviceId: cid === "win-mb" ? "mb-peer" : "local", currentDeviceKnown: true,
            canSwitchRole: true, canManageHub: true, canManageStandby: true, hubUrls: ["http://192.0.2.2:7788"],
            devices: [{ id: "local", name: "MacMini", kind: "local", status: "online", rootDir }, { id: "mb-peer", name: "Macbook", kind: "peer", status: "online", rootDir: "/Users/demo/Kulo" }],
          }
        : {
            enabled: false, role: "hub", hubId: "local-hub", hubName: "LocalHost", currentDeviceId: "local",
            canSwitchRole: true, hubUrls: [], devices: [{ id: "local", name: "LocalHost", kind: "local", status: "online", rootDir }],
          }),
      setEnabled: unused, rename: unused, createInvitation: unused, addSsh: async () => undefined,
      removeDevice: async () => {}, canSwitchRole: () => true,
      joinPeer: async (inp, _f, id) => ({ receipt: { id, targetRole: "joined", status: "switching" }, start: async () => { joined = inp; }, cancel: () => {} }),
      inspectSshCredential: (id) => (id === "conn-ls"
        ? { eligible: true, connection: { id, name: "LocalStation", kind: "ssh", category: "server", status: "verified", hasCredential: true, host: "192.0.2.50", port: 22, username: "demo", hostFingerprint: "SHA256:t", createdAt: 1, updatedAt: 1 } }
        : { eligible: false, reason: "not found" }),
    });
    const mCtx = { ...ctx, module: "machines" as const };
    await saP.send(`curl -fsSL 'http://host.example.test:7788/connect/install.sh' | sh -s -- 'http://host.example.test:7788' '${tok}'`, mCtx, "join-s");
    const pJ = await settled(hP, (s) => s.actions.some((a) => a.status === "pending" && a.requiresConfirmation));
    eq(sets[0], expect.arrayContaining(["kulo_settings_read", "kulo_devices_manage", "kulo_devices_join", "kulo_devices_leave"]));
    eq([texts[0]!.includes(tok), js(pJ).includes(tok)], [false, false]);
    await saP.decide(pJ.actions[0]!.id, "confirm", mCtx.clientId, undefined, pJ.topicId);
    await vi.waitFor(() => eq(joined, { hubUrl: "http://host.example.test:7788", inviteToken: tok }));
    is((await snap(hP)).actions[0]?.status, "submitted");

    peerView = true;
    await saP.send("ssh", { ...mCtx, appearance: "dark", clientId: "win-mb" }, "p-ssh", [], "mb-peer");
    const afterP = await settledText(hP, "ssh-ok");
    mo(afterP.actions.find((a) => a.title.includes("LocalStation")), {
      status: "pending", title: expect.stringContaining("通过主机 MacMini"), changes: expect.arrayContaining(["执行主机：MacMini"]),
    });
    has(resList.find((r) => r.name === "kulo_settings_read")?.text, '"role":"joined"');
    has(resList.find((r) => r.name === "kulo_devices_manage" && !r.isError)?.text, "设备互联已开启");
    has(resList.find((r) => r.name === "kulo_devices_manage" && r.isError)?.text, "kulo_devices_leave");
    eq([prompts[0]!.includes('"clientDevice":{"id":"mb-peer","name":"Macbook"'), prompts[0]!.includes('"hubHost":{"id":"local","name":"MacMini"}')], [true, true]);

    await saP.send("proc", { ...mCtx, clientId: "win-mm" }, "h-insp", [], "local");
    await settledText(hP, "diag-ok");
    has(prompts[1], '"clientDevice":{"id":"local","name":"MacMini"');
    const haR = resList.filter((r) => r.name === "kulo_host_action");
    eq([haR.some((r) => !r.isError && r.text.includes('"ok":true')), haR.some((r) => r.isError && r.text.includes("只读诊断"))], [true, true]);
    const pDoc = await hP.harness.snapshot(SettingsAssistantDoc, BG);
    const pEnts = (await (await hP.harness.conversation(pDoc!.conversationId as never, BG))!.entries({}, 50, undefined, BG)).items.filter((e) => e.kind === "kulo.user");
    mo(pEnts.find((e) => (e.data as { requestId?: string })?.requestId === "p-ssh")?.data, { source: { deviceId: "mb-peer", name: "Macbook", kind: "computer" } });
    mo(pEnts.find((e) => (e.data as { requestId?: string })?.requestId === "h-insp")?.data, { source: { deviceId: "local", name: "MacMini", kind: "computer" } });
  });
});

describe("settings assistant safety boundaries", () => {
  it("enforces field validation, stale revision, undo conflict, dirty context, scopes, browser binding, and cross-window confirm", async () => {
    const f = makeFixture({ enableLocalEnv: false });
    f.provider.setResponses(Array.from({ length: 12 }, () => () => txt("ok")));
    const hub = await openHub(f.init);
    const sa = hub.settingsAssistant;
    const archived = await hub.createTopic("arch");
    await hub.patchTopic(archived.id, { archived: true });
    await hub.createTopic("live");

    await sa.send("check", ctx, "initial");
    await settled(hub, (s) => s.messages.some((m) => m.role === "assistant"));
    const memBefore = hub.getSettingsView().blocks.memory;
    await rej(sa.update("memory", '{"enabled":true}', "m", "mem-sw"), "专用操作");
    eq(hub.getSettingsView().blocks.memory, memBefore);

    await sa.read("workers");
    const dispAct = await sa.update("executor", '{"completedTaskDisplayHours":null}', "always", "dn");
    eq([dispAct.changes.includes("已完成任务显示时长：3 小时 → 一直显示"), exVal(hub).completedTaskDisplayHours], [true, null]);
    await sa.decide(dispAct.id, "undo", ctx.clientId);
    is(exVal(hub).completedTaskDisplayHours, 3);
    await sa.read("workers");
    await rej(sa.update("executor", '{"completedTaskDisplayHours":2}', "x", "db"), "已完成任务显示时长");
    await rej(sa.update("executor", '{"completedTaskDisplayHours":"3"}', "x", "dt"), "类型无效");

    const archAct = await sa.update("executor", '{"autoArchiveEnabled":false,"autoArchiveDays":14}', "arch", "ap");
    eq(archAct.changes, expect.arrayContaining(["自动归档：开启 → 关闭", "未活动天数：7 天 → 14 天"]));
    await sa.decide(archAct.id, "undo", ctx.clientId);
    mo(exVal(hub), { autoArchiveEnabled: true, autoArchiveDays: 7 });
    await sa.read("workers");
    await rej(sa.update("executor", '{"autoArchiveEnabled":"false"}', "x", "at"), "类型无效");
    await rej(sa.update("executor", '{"autoArchiveDays":0}', "x", "ad"));

    await setBlk(hub, "executor", { maxConcurrentWorkers: 4 });
    await rej(sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "st"), "已被其他操作更新");
    await sa.read("workers");
    const set3 = await sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "s3");
    const r3 = hub.getSettingsView().globalRevision;
    sa.updateContext({ ...ctx, hasUnsavedChanges: true });
    eq(await sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "s3"), set3);
    sa.forgetContext(ctx.clientId);
    eq([await sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "s3"), hub.getSettingsView().globalRevision], [set3, r3]);
    sa.updateContext(ctx);

    await setBlk(hub, "executor", { maxConcurrentWorkers: 5 });
    await rej(sa.decide("s3", "undo", ctx.clientId), "相关设置已被修改");
    await setBlk(hub, "executor", { maxConcurrentWorkers: 3 });
    await sa.decide("s3", "undo", ctx.clientId);
    const rU = hub.getSettingsView().globalRevision;
    await sa.decide("s3", "undo", ctx.clientId);
    eq([exVal(hub).maxConcurrentWorkers, hub.getSettingsView().globalRevision], [4, rU]);

    const roleId = Object.keys(hub.getSettingsView().blocks.roles.value)[0]!;
    await runSeq([
      ["model", '{"apiKey":"synthetic-test-value"}', "sec", "专用操作"],
      ["executor", '{"paused":"false"}', "bb", "类型无效"],
      ["model", '{"defaultModel":"invented-model"}', "bm", "有效模型"],
      ["model", '{"thinkingLevel":"invented-level"}', "bt", "不支持"],
      ["roles", js({ [`${roleId}.provider`]: "invented-p" }), "brp", "有效模型"],
      ["roles", js({ [`${roleId}.modelId`]: "invented-m" }), "brm", "有效模型"],
      ["roles", js({ [`${roleId}.thinkingLevel`]: "invented-l" }), "brt", "不支持"],
    ] as const, ([blk, body, id, pat]) => rej(sa.update(blk, body, id, id), pat));
    no(js(await snap(hub)), "synthetic-test-value");

    sa.updateContext({ ...ctx, hasUnsavedChanges: true });
    await sa.send("check", ctx, "initial");
    await rej(sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "dr"), "尚未保存");
    sa.updateContext({ ...ctx, module: "identity", hasUnsavedChanges: true });
    await rej(sa.update("presentation", '{"agentName":"other"}', "n", "di"), "尚未保存");
    sa.updateContext(ctx);

    await sa.send("arch-r", { ...ctx, module: "archives" }, "ac");
    await settledText(hub, "arch-r");
    mo(await sa.read(), { conversations: [{ id: archived.id, title: archived.title }] });

    const nativeSpy = vi.spyOn(hub.envManager, "requestComputerUse");
    await sa.send("perm-r", { ...ctx, module: "permissions" }, "pc");
    await settledText(hub, "perm-r");
    const note = ((await sa.read()) as { note: string }).note;
    eq([note.includes("confirmed directly by the user"), note.includes("cannot request")], [true, true]);
    mo(await sa.clientAction("navigate", { module: "permissions" }, "op"), { kind: "navigate", module: "permissions", status: "pending" });
    expect(nativeSpy).not.toHaveBeenCalled();

    await rej(sa.clientAction("navigate", { module: "appearance", intent: "add-api" }, "bn"), "不匹配");
    const dark = await sa.clientAction("appearance", { appearance: "dark" }, "dm");
    mo(dark, { kind: "appearance", status: "pending", previousAppearance: "light", clientId: ctx.clientId });
    await rej(sa.decide(dark.id, "client-applied", "other-browser"), "另一台浏览器");
    await sa.decide(dark.id, "client-applied", ctx.clientId);
    mo((await snap(hub)).actions.find((a) => a.id === dark.id), { status: "applied", canUndo: true });
    await sa.decide(dark.id, "undo", ctx.clientId);
    mo((await snap(hub)).actions.find((a) => a.id === dark.id), { status: "undone", canUndo: false });
    await sa.clientAction("navigate", { module: "models", intent: "add-api" }, "open-api");
    const bReconn = await snap(hub);
    sa.forgetContext(ctx.clientId);
    sa.updateContext({ ...ctx, module: "models" });
    eq(await snap(hub), bReconn);
    await sa.newConversation(bReconn.topicId, "lp");
    await sa.selectConversation(bReconn.topicId!, (await snap(hub)).topicId);
    mo((await snap(hub)).actions.find((a) => a.id === "open-api"), { status: "failed", canUndo: false });

    await setBlk(hub, "model", {
      customProviders: [{ id: "api-del", name: "del", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "u" }] }],
    });
    const delAct = await sa.removeConnection("api-del", "rc");
    sa.forgetContext(ctx.clientId);
    const other = { ...ctx, clientId: "new-win", module: "models" as const };
    sa.updateContext({ ...other, hasUnsavedChanges: true });
    await rej(sa.decide(delAct.id, "confirm", other.clientId), "尚未保存");
    sa.updateContext(other);
    const logout = vi.spyOn(f.models, "logout").mockResolvedValue(undefined);
    await sa.decide(delAct.id, "confirm", other.clientId);
    await sa.decide(delAct.id, "confirm", other.clientId);
    expect(logout).toHaveBeenCalledExactlyOnceWith("api-del");
    eq(modBlk(hub).value.customProviders, []);

    await setBlk(hub, "model", { defaultModel: "" });
    await expect(sa.send("check", ctx, "initial")).resolves.toBeUndefined();
    await rej(sa.send("new", ctx, "nm"), { code: "model_not_selected" });
  });

  it("handles busy/abort isolation, workspace I/O, stale watch suppression, and next-turn model switch", async () => {
    const f = makeFixture({ enableLocalEnv: false });
    const g1 = deferred();
    let req1 = false;
    const reqModels: string[] = [];
    f.provider.setResponses([
      async () => ((req1 = true), await g1.promise, updW(3, "cancel")),
      () => txt("cont"),
      (_c, _o, _s, m) => (reqModels.push(m.id), call("kulo_settings_update", { block: "model", changes: '{"defaultModel":"second-model"}', title: "sw" })),
      (_c, _o, _s, m) => (reqModels.push(m.id), txt("switched")),
      (_c, _o, _s, m) => (reqModels.push(m.id), txt("next-m")),
    ]);
    const hub = await openHub(f.init);
    const sa = hub.settingsAssistant;
    await sa.newConversation(null, "o-s");
    const oldId = (await snap(hub)).topicId!;
    await sa.newConversation(oldId, "a-s");
    const actId = (await snap(hub)).topicId!;
    await sa.send("stop-mid", ctx, "in-f", [], "local", actId);
    await vi.waitFor(() => is(req1, true));
    await rej(sa.abort(oldId), "设置对话已更新");
    await runSeq([sa.newConversation(actId), sa.deleteConversation(actId, actId), sa.selectConversation(actId, actId)], (p) => rej(p, "请先停止当前请求"));
    await rej(sa.send("second", { ...ctx, module: "models" }, "sb"));
    is((await hub.harness.snapshot(SettingsAssistantDoc, BG))!.turnContext!.module, "workers");
    await sa.deleteConversation(oldId, actId, "di-b");
    const stopping = sa.abort(actId);
    g1.resolve();
    await stopping;
    const aStop = await snap(hub);
    eq([exVal(hub).maxConcurrentWorkers, aStop.topicId, aStop.actions.length, aStop.messages.some((m) => m.text === "stop-mid")], [2, actId, 0, true]);

    const capCtx = { ...ctx, module: "capabilities" as const };
    sa.updateContext(capCtx);
    await sa.send("cap", capCtx, "ws-io", [], "local", actId);
    await settledText(hub, "cont");
    const ioG = deferred();
    let startedIo = false;
    const runIo = sa.workspaceAction("gated-io", "cap", [], async () => ((startedIo = true), await ioG.promise, { checked: true }));
    try {
      await vi.waitFor(() => is(startedIo, true));
      is((await Promise.all([snap(hub), sa.abort(actId)]))[0].topicId, actId);
    } finally {
      ioG.resolve();
      await runIo;
    }

    const emitted: Array<string | null> = [];
    registerCleanup(hub.subscribe({ onSettingsAssistant: (s) => emitted.push(s.topicId) }));
    const origSnap = hub.harness.snapshot.bind(hub.harness);
    const wG = deferred();
    let [captured, resumed] = [false, false];
    const spy = vi.spyOn(hub.harness, "snapshot").mockImplementation(async (...args) => {
      const val = await origSnap(...args);
      if (args[0] === SettingsAssistantDoc && !captured) {
        captured = true;
        await wG.promise;
        resumed = true;
      }
      return val;
    });
    try {
      const tick = defineEntry("test.settings-history-tick");
      await hub.harness.commit(async (tx) => tx.appendEntry(tick, Number(actId.slice(9)) as ConversationId, {}), BG);
      await vi.waitFor(() => is(captured, true));
      await sa.newConversation(actId, "nw");
      const freshId = (await snap(hub)).topicId;
      const mark = emitted.length;
      wG.resolve();
      await vi.waitFor(() => is(resumed, true));
      await new Promise((r) => setTimeout(r, 0));
      eq([emitted.slice(mark).includes(actId), emitted.at(-1)], [false, freshId]);
    } finally {
      wG.resolve();
      spy.mockRestore();
    }

    await sa.send("sw", { ...ctx, module: "models" }, "cm");
    await settledText(hub, "switched");
    eq(reqModels, ["settings-model", "settings-model"]);
    await sa.send("next", ctx, "nt");
    await vi.waitFor(() => eq(reqModels, ["settings-model", "settings-model", "second-model"]));
    await sa.abort();
  });
});

describe("settings session titles & appearance customization", () => {
  async function titleFix(respondTitle: FauxResponseFactory) {
    const f = makeFixture({ providerId: "settings-title-test", models: [{ id: "test" }], enableLocalEnv: false, respondTitle });
    f.provider.setResponses(Array.from({ length: 30 }, () => () => fauxAssistantMessage("check")));
    let hub = await openHub(f.init);
    return {
      get hub() { return hub; },
      get sa() { return hub.settingsAssistant; },
      ...f,
      reopen: async () => ((await hub.close()), (hub = await openHub(f.init))),
      sendFirst: async (text = "hub-err", reqId = "ft") => {
        await hub.settingsAssistant.send(text, { ...ctx, module: "machines", appearance: "dark", clientId: "tc" }, reqId);
        await settled(hub, (s) => s.messages.some((m) => m.role === "assistant"));
        return (await snap(hub)).topicId!;
      },
      seedConv: async (content: string, reqId?: string, instructions?: string) => {
        const c = await hub.harness.createConversation({
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "settings-title-test", modelId: "test" }, extensions: [], tools: [], maxTurns: 1, ...(instructions ? { instructions } : {}) },
        }, BG);
        await (await c.submit({ type: "input", ...(reqId ? { requestId: reqId } : {}), content }, BG)).wait(BG);
        return Number(c.id);
      },
      convRec: (id: number, title: string) => ({ view: { topicId: `settings-${id}`, title, createdAt: 1, updatedAt: 1 }, actions: [], turnContext: null, observedRevisions: {} }),
      titleOf: async (tid: string) => (await snap(hub)).conversations.find((i) => i.topicId === tid)?.title,
      jobOf: async (tid: string) => (await hub.harness.snapshot(SettingsAssistantDoc, BG))?.titleJobs?.[tid.slice(9)],
    };
  }

  it("generates once without blocking/reordering, redacts secrets, falls back, fences late deletes, and recovers jobs on restart", async () => {
    const [g1, gDel] = [deferred(), deferred()];
    const secret = "settings-title-dummy-secret-45218";
    const replies: Array<() => Promise<ReturnType<typeof fauxAssistantMessage>> | ReturnType<typeof fauxAssistantMessage>> = [
      async () => (await g1.promise, fauxAssistantMessage('{"title":"设备排查"}')),
      () => fauxAssistantMessage("not-json"),
      () => fauxAssistantMessage(js({ title: `conn ${secret}` })),
      async () => (await gDel.promise, fauxAssistantMessage('{"title":"late"}')),
    ];
    const f = await titleFix(() => replies.shift()!());
    try {
      const first = await f.sendFirst("hub-err", "ft1");
      await until(() => f.titleReqs.length === 1);
      await f.sa.newConversation(first, "s2");
      const sec = (await snap(f.hub)).topicId!;
      await f.sa.selectConversation(first, sec);
      await f.sa.send("turn2-no-title", ctx, "t2");
      await settled(f.hub);
      const order = (await snap(f.hub)).conversations.map(({ topicId, updatedAt }) => ({ topicId, updatedAt }));
      no(js(f.titleReqs[0]!.messages), "turn2-no-title");
      g1.resolve();
      await until(async () => (await f.titleOf(first)) === "设备排查");
      const after = await snap(f.hub);
      eq(after.conversations.map(({ topicId, updatedAt }) => ({ topicId, updatedAt })), order);
      eq((await f.hub.harness.snapshot(KuloStateDoc, BG))?.slots.holders, []);
      const job1 = (await f.jobOf(first))!;
      eq([job1.status, after.conversations.some((i) => i.topicId === `settings-${job1.conversationId}`)], ["done", false]);

      await f.sa.selectConversation(sec, first);
      const fbId = await f.sendFirst("bad-json-fallback", "ft2");
      await until(async () => (await f.jobOf(fbId))?.status !== "pending");
      const fb = (await f.titleOf(fbId))!;
      expect(Array.from(fb).length).toBeLessThanOrEqual(24);
      await f.sa.send("cont", ctx, "fb2");
      await settled(f.hub);
      is(await f.titleOf(fbId), fb);

      await f.sa.newConversation(fbId, "s3");
      const rid = await f.sendFirst(`保存账号：demo，密码：${secret}，网站 https://example.test/login`, "ft3");
      await until(async () => (await f.jobOf(rid))?.status === "done");
      eq([js(f.titleReqs).includes(secret), js(await snap(f.hub)).includes(secret), (await f.titleOf(rid))!.includes("[已隐藏]")], [false, false, true]);

      await f.sa.newConversation(rid, "s4");
      const delId = await f.sendFirst("to-del", "ft4");
      await until(() => f.titleReqs.length === 4);
      await f.sa.deleteConversation(delId, delId, "dp");
      gDel.resolve();
      await until(async () => !(await f.hub.harness.inspect(BG)).submissions.length);
      is((await f.jobOf(delId))?.status, "cancelled");
      await f.reopen();
      eq([await f.titleOf(first), (await snap(f.hub)).conversations.some((i) => i.topicId === delId)], ["设备排查", false]);
    } finally {
      g1.resolve();
      gDel.resolve();
    }

    const recReplies = ['{"title":"rec1"}', '{"title":"rec2"}', '{"title":"rec3"}'];
    const f2 = await titleFix(() => fauxAssistantMessage(recReplies.shift() ?? '{"title":"fb"}'));
    const [id1, id2] = [await f2.seedConv("c1"), await f2.seedConv("c2")];
    const tId1 = await f2.seedConv("task", `kulo:settings-title:${id1}`, "This is a Settings Assistant session title");
    const longMsg = "Please diagnose this device connection issue and explain available machines";
    const id3 = await f2.seedConv(longMsg);
    await f2.hub.harness.commit(async (tx) => {
      const st = await tx.doc(SettingsAssistantDoc);
      Object.assign(st, {
        conversationId: id1, archivedConversationIds: [id2, id3],
        conversations: { [String(id1)]: f2.convRec(id1, "tmp"), [String(id2)]: f2.convRec(id2, "old"), [String(id3)]: f2.convRec(id3, longMsg) },
        titleJobs: {
          [String(id1)]: { status: "pending", fallbackTitle: "tmp", userText: "c1", attachmentNames: [], assistantText: "net", conversationId: tId1 },
          [String(id2)]: { status: "pending", fallbackTitle: "old", userText: "c2", attachmentNames: [] },
        },
      });
    }, BG);
    await f2.reopen();
    await until(async () => (await f2.titleOf(`settings-${id1}`)) === "rec1" && (await f2.titleOf(`settings-${id2}`)) === "rec2");
    eq([await f2.titleOf(`settings-${id3}`), (await f2.hub.harness.snapshot(SettingsAssistantDoc, BG))?.conversations?.[String(id2)]?.view.updatedAt], [longMsg, 1]);

    const pub: string[] = [];
    registerCleanup(f2.hub.subscribe({
      onSettingsAssistant: (s) => {
        const t = s.conversations.find((i) => i.topicId === `settings-${id3}`)?.title;
        if (t) {
          pub.push(t);
        }
      },
    }));
    await f2.sa.selectConversation(`settings-${id3}`, `settings-${id1}`);
    await until(async () => (await f2.jobOf(`settings-${id3}`))?.status === "done");
    eq([await f2.titleOf(`settings-${id3}`), pub.includes("rec3")], ["rec3", true]);
  });

  it("proposes, applies/undoes, rejects after reopen, enforces page/dirty guards, and recovers historical appearance cards", async () => {
    const f = makeFixture({ enableLocalEnv: false });
    const [trace, namesOut]: [TranscriptContext[], string[][]] = [[], []];
    const pushT = (fn: () => ReturnType<typeof txt>) => (c: TranscriptContext) => (trace.push(c), fn());
    const propSeq = () => [
      pushT(() => call("kulo_settings_read", { section: "appearance" })),
      pushT(() => call("kulo_appearance_propose", { config: js(appCfg) })),
      pushT(() => txt("ready")),
    ];
    f.provider.setResponses([(c) => (namesOut.push(toolNames(c)), txt("workers")), ...propSeq(), ...propSeq(), ...propSeq()]);
    let hub = await openHub(f.init);
    let sa = hub.settingsAssistant;
    const before = hub.getSettingsView();

    await sa.send("page", { ...appCtx, module: "workers" }, "wo");
    await settledText(hub, "workers");
    eq([namesOut[0]!.includes("kulo_appearance_read"), namesOut[0]!.includes("kulo_appearance_propose")], [false, false]);
    await rej(sa.readAppearanceCustomization(), "回到发起配置");
    await rej(sa.proposeAppearanceCustomization(P.validateAppearanceCustomization(appCfg), "xp"), "回到发起配置");

    sa.updateContext({ ...appCtx, hasUnsavedChanges: true });
    await sa.send("dirty", { ...appCtx, hasUnsavedChanges: true }, "dp");
    eq((await settledText(hub, "ready")).actions, []);
    has(resJson(trace[2]!), "未保存修改");
    await rej(sa.configurationContext("appearance"), "未保存修改");
    sa.updateContext({ ...appCtx, module: "models" });
    await rej(sa.configurationContext("appearance"), "回到发起配置");

    sa.updateContext(appCtx);
    await sa.newConversation((await snap(hub)).topicId, "n1");
    await sa.send("prop", appCtx, "ap");
    const s1 = await settledText(hub, "ready");
    eq(toolNames(trace[3]!), expect.arrayContaining(["kulo_settings_read", "kulo_appearance_propose"]));
    has(resJson(trace[4]!), "原字体");
    const act = s1.actions[0]!;
    mo(act, {
      kind: "appearance-customization", clientId: appCtx.clientId, status: "pending", requiresConfirmation: true, canUndo: false,
      customization: { name: appCfg.name, useDefaultColors: true, fonts: { ui: "Arial", chat: "Georgia", code: "Menlo" } }, previousCustomization: initApp,
    });
    eq(hub.getSettingsView(), before);
    await rej(sa.decide(act.id, "client-applied", "other"), "另一台浏览器");
    await sa.decide(act.id, "confirm", appCtx.clientId);
    is((await snap(hub)).actions[0]?.status, "pending");
    await sa.decide(act.id, "client-applied", appCtx.clientId);
    mo((await snap(hub)).actions[0], { status: "applied", canUndo: true });
    await sa.decide(act.id, "undo", appCtx.clientId);
    mo((await snap(hub)).actions[0], { status: "undone", canUndo: false });

    await sa.newConversation(s1.topicId, "n2");
    await sa.send("prop2", appCtx, "rp");
    const s2 = await settledText(hub, "ready");
    const act2 = s2.actions[0]!;
    await hub.close();
    hub = await openHub(f.init);
    sa = hub.settingsAssistant;
    eq((await snap(hub)).actions[0], act2);
    await rej(sa.decide(act2.id, "client-applied", appCtx.clientId), "原窗口尚未连接");
    sa.updateContext(appCtx);
    await sa.decide(act2.id, "reject", appCtx.clientId);
    mo((await snap(hub)).actions[0], { status: "rejected", canUndo: false });

    await sa.newConversation(s2.topicId, "lp");
    const cur2 = await snap(hub);
    await hub.harness.commit(async (tx) => {
      delete (await tx.doc(SettingsAssistantDoc)).conversations![s2.topicId!.slice(9)];
    }, BG);
    await hub.close();
    hub = await openHub(f.init);
    sa = hub.settingsAssistant;
    await sa.selectConversation(s2.topicId!, cur2.topicId, "rh");
    const rec2 = await snap(hub);
    mo(rec2.actions[0], { kind: "appearance-customization", customization: act2.customization, historical: true, requiresConfirmation: false, canUndo: false });
    await rej(sa.decide(rec2.actions[0]!.id, "client-applied", appCtx.clientId), "历史回执仅供查看");
  });
});

const [DAY, RETRY] = [86_400_000, 15 * 60_000];
const [ID_F, REL_F, REL_H, PROP_TOOL] = ["identity-agreement.md", "relationship.md", "# 协作关系\n", "kulo_identity_propose"] as const;
const REL_API = `/api/identity/file?file=${REL_F}`;
const rs = (s: P.PersonalitySnapshot) => s.relationshipStatus;
const writeAsst = async (hub: KuloHub, msg: AssistantMessage) =>
  (await hub.rootConversation.submit({ type: "write", entry: { kind: AssistantEntry.kind, model: [msg] } }, BG)).wait(BG);

type ReviewResult = { content: string | null; summary?: string; defer?: boolean };

async function unitFx(opts: {
  dir?: string; dbPath?: string; now?: number; content?: string; due?: boolean; noCollect?: boolean;
  canReview?: () => Promise<boolean>; review?: (i: { current: string; updates: string; signal: AbortSignal }) => Promise<ReviewResult>;
} = {}) {
  const dir = opts.dir ?? useTempDir("kulo-pers-");
  const storage = opts.dbPath ? await openNodeSqliteStorage(opts.dbPath) : new MemoryStorage();
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, BG);
  const closeHarness = autoCleanup(() => harness.close(BG));
  const files = new KuloIdentityFiles(() => ({ directory: dir, directoryRevision: 1 }));
  let [now, input, reviews] = [opts.now ?? Date.parse("2026-11-16T00:00:00Z"), opts.content ?? "用户明确说明：希望称呼为阿卡。", 0];
  const cursors: number[] = [];
  const make = () => {
    const p = new KuloPersonality({
      harness, identityFiles: files, now: () => now, canReviewRelationship: opts.canReview,
      collectRelationshipInput: async (since) => {
        if (opts.noCollect) {
          throw new Error("no collect");
        }
        cursors.push(since);
        return { cursor: now, content: input };
      },
      reviewRelationship: async (req) => (++reviews, opts.review?.(req) ?? { content: `${REL_H}称呼：阿卡。`, summary: "更新" }),
    });
    registerCleanup(() => p.close());
    return p;
  };
  const p = make();
  const enable = async (over?: Partial<P.PersonalitySettings["relationshipUpdate"]>) => {
    const s = await p.snapshot();
    return p.updateSettings(s.revision, { ...s.settings, relationshipUpdate: { ...s.settings.relationshipUpdate, enabled: true, ...over } });
  };
  const [doc, rel] = [() => harness.snapshot(PersonalityDoc, BG), () => files.read(REL_F)];
  const chk = async () => rs(await p.checkRelationship());
  const saveId = (expected: string, content: string, summary = "s") =>
    files.save({ file: ID_F, expected, content, summary, dualSignConfirmed: true });
  const patchDoc = (fn: (st: PersonalityDoc) => void) => harness.commit(async (tx) => fn(await tx.doc(PersonalityDoc)), BG);
  const setPending = async (id: string, rev: number, content = `${REL_H}恢复。`, bump = false) => {
    const expected = (await rel()).version;
    await patchDoc((st) => {
      if (bump) {
        st.revision++;
      }
      st.pendingUpdate = { id, expected, content, summary: "恢复", cursor: now, checkedAt: now, settingsRevision: rev };
    });
    return expected;
  };
  let enabled: P.PersonalitySnapshot | undefined;
  if (opts.due) {
    enabled = await enable();
    now = rs(enabled).nextRunAt!;
  }
  return {
    p, files, harness, dir, enable, make, cursors, doc, rel, chk, saveId, patchDoc, setPending, enabled, closeHarness,
    reviews: () => reviews, now: () => now, setNow: (v: number) => (now = v), setInput: (v: string) => (input = v),
  };
}

async function httpFx(opts: {
  localEnv?: boolean; reply?: (ctx: TranscriptContext) => ReturnType<typeof txt> | Promise<ReturnType<typeof txt>>;
  config?: Parameters<typeof createHubFixture>[0]["config"];
} = {}) {
  const reqs: TranscriptContext[] = [];
  const f = await createHubFixture({
    http: true, prefix: "kulo-ph-", modelId: "pers-main", enableLocalEnv: opts.localEnv !== false,
    config: opts.config,
    respond: async (ctx) => (reqs.push(JSON.parse(js(ctx)) as TranscriptContext), (await opts.reply?.(ctx)) ?? txt("已收到。")),
  });
  return { ...f, api: f.api!, reqs };
}

describe("KuloPersonality unit & durability", () => {
  it("validates files, presets, backups, concurrent proposal race & corrupt/oversized files", async () => {
    const f = await unitFx();
    await f.chk();
    is(f.reviews(), 0);
    await runSeq([1.5, 366], (d) => rejS(f.enable({ intervalDays: d }), 400));
    eq((await f.files.list()).files.map((e) => e.file), [ID_F, REL_F]);
    await runSeq(["identity.md", "principles.md", "focus.md"], (rm) => rejS(f.files.read(rm), 400));
    const id0 = await f.p.readIdentity();
    eq([id0.file, id0.exists, id0.content.includes("Identity Agreement")], [ID_F, false, true]);
    const s1 = await f.saveId(id0.version, "新身份。");
    is((await f.p.context()).identityAgreement, "新身份。");
    const s2 = await f.saveId(s1.version, "第二版。", "s2");
    is((await f.files.readBackup(ID_F, s2.backupId)).content, "新身份。");
    await f.files.rollback({ file: ID_F, expected: s2.version, backupId: s2.backupId, summary: "r", dualSignConfirmed: true });
    is((await f.p.context()).identityAgreement, "新身份。");

    const p1 = await f.p.proposeIdentity("# P1", "m1");
    await rejS(f.p.dismissIdentityProposal("stale"), 409);
    await f.saveId(p1.expected, p1.content, p1.summary);
    eq([(await f.p.snapshot()).identityProposal, (await f.doc())?.identityProposal], [null, null]);

    const acc = await f.p.proposeIdentity("# P2", "m2");
    await f.saveId(acc.expected, acc.content, acc.summary);
    const origRead = f.files.read.bind(f.files);
    const [paused, resume] = [deferred(), deferred()];
    let once = true;
    f.files.read = async (file) => {
      const v = await origRead(file);
      if (file === ID_F && once) {
        once = false;
        paused.resolve();
        await resume.promise;
      }
      return v;
    };
    const refreshing = f.p.snapshot();
    await paused.promise;
    const newer = await f.p.proposeIdentity("# P3", "m3");
    resume.resolve();
    eq((await refreshing).identityProposal, newer);

    const bDir = useTempDir("kulo-id-bad-");
    const bFiles = new KuloIdentityFiles(() => ({ directory: bDir, directoryRevision: 1 }));
    writeFile(j(bDir, ID_F), Buffer.from([0xff]));
    await rejS(bFiles.read(ID_F), 503);
    writeFile(j(bDir, ID_F), "a".repeat(65_537));
    await rejS(bFiles.read(ID_F), 413);
    await rejS(f.files.saveRelationship({ content: "x".repeat(65_537), expected: (await f.rel()).version, summary: "big" }), 413);
  });

  it("handles missed schedule, close/readiness/mid-review races, defer, empty/unchanged & errors", async () => {
    const m = await unitFx({ due: true });
    m.setNow(m.now() + 5 * DAY);
    const res = await m.chk();
    eq([res.lastResult, res.nextRunAt! > m.now(), (await m.rel()).content.includes("阿卡")], ["updated", true, true]);
    const m2 = m.make();
    eq(rs(await m2.snapshot()), res);
    await m2.checkRelationship();
    is(m.reviews(), 1);

    const [cStart, cGate] = [deferred(), deferred<boolean>()];
    const cl = await unitFx({ due: true, canReview: async () => (cStart.resolve(), cGate.promise) });
    const clJob = cl.chk();
    await cStart.promise;
    const closing = cl.p.close();
    cGate.resolve(true);
    await closing;
    const clSt = await clJob;
    eq([clSt.lastCheckedAt, clSt.nextRunAt, cl.reviews()], [null, cl.now(), 0]);

    let tries = 0;
    const df = await unitFx({
      due: true,
      review: async () => (++tries === 1 ? { defer: true, content: null, summary: "稍后" } : { content: `${REL_H}完成。`, summary: "ok" }),
    });
    const post = await df.chk();
    const due = df.now();
    eq([post.nextRunAt, (await df.doc())?.sourceCursor, (await df.rel()).exists], [due + RETRY, 0, false]);
    df.setNow(due + 14 * 60_000);
    await df.chk();
    is(df.reviews(), 1);
    df.setNow(post.nextRunAt!);
    eq([(await df.chk()).lastResult, df.cursors, (await df.doc())?.sourceCursor], ["updated", [0, 0], df.now()]);

    await runSeq(["busy", "user-edit", "disable"] as const, async (kind) => {
      let ready = true;
      const [st, done] = [deferred(), deferred<ReviewResult>()];
      const f = await unitFx({ due: true, canReview: async () => ready, review: async () => (st.resolve(), done.promise) });
      const job = f.chk();
      await st.promise;
      if (kind === "busy") {
        ready = false;
      } else if (kind === "user-edit") {
        await f.p.saveRelationship({ expected: (await f.rel()).version, content: "称呼小李。", summary: "u" });
      } else {
        const cur = f.enabled!;
        await f.p.updateSettings(cur.revision, { ...cur.settings, relationshipUpdate: { ...cur.settings.relationshipUpdate, enabled: false } });
      }
      done.resolve({ content: "旧结论", summary: "s" });
      const out = await job;
      if (kind === "busy") {
        eq([out.nextRunAt, (await f.rel()).exists, (await f.doc())?.pendingUpdate], [f.now() + RETRY, false, null]);
      } else if (kind === "user-edit") {
        eq([out.lastResult, out.lastError?.includes("用户已修改"), (await f.rel()).content.includes("小李"), (await f.doc())?.sourceCursor], ["skipped", true, true, 0]);
      } else {
        eq([(await f.rel()).exists, rs(await f.p.snapshot()).nextRunAt], [false, null]);
      }
    });

    let rcReady = true;
    const rc = await unitFx({ due: true, canReview: async () => rcReady });
    const rcOrig = rc.files.read.bind(rc.files);
    let reads = 0;
    rc.files.read = async (file) => {
      const cur = await rcOrig(file);
      if (file === REL_F && ++reads === 2) {
        rcReady = false;
      }
      return cur;
    };
    eq([(await rc.chk()).nextRunAt, (await rcOrig(REL_F)).exists, rc.reviews()], [rc.now() + RETRY, false, 1]);

    const eu = await unitFx({ due: true, content: "", review: async () => ({ content: null }) });
    const euVer = (await eu.rel()).version;
    const emp = await eu.chk();
    eq([emp.lastResult, eu.reviews()], ["skipped", 0]);
    eu.setInput("无变化。");
    eu.setNow(emp.nextRunAt!);
    const unc = await eu.chk();
    eq([unc.lastResult, unc.lastUpdatedAt, eu.reviews(), (await eu.rel()).version], ["unchanged", null, 1, euVer]);

    const er = await unitFx({ due: true, review: () => Promise.reject(new Error("当前主模型不可用。")) });
    mo(await er.chk(), { lastResult: "error", lastError: "当前主模型不可用。", nextRunAt: er.now() + DAY });
    eq([(await er.rel()).exists, (await er.doc())?.sourceCursor], [false, 0]);
  });

  it("recovers pending decisions across SQLite reopen & migrates legacy fixed-clock schedules", async () => {
    let ready = false;
    const pr = await unitFx({ canReview: async () => ready });
    await pr.setPending("fut", (await pr.enable()).revision);
    const pr2 = pr.make();
    await pr2.checkRelationship();
    is((await pr.rel()).exists, false);
    ready = true;
    eq([rs(await pr2.checkRelationship()).lastResult, pr.reviews()], ["updated", 0]);

    const pendFx = async (id: string, content?: string, bump = false) => {
      const f = await unitFx({ due: true });
      const ver = await f.setPending(id, f.enabled!.revision, content, bump);
      return { f, ver };
    };
    const { f: tg } = await pendFx("tog");
    const ch = await tg.p.updateSettings(tg.enabled!.revision, { ...tg.enabled!.settings, recentWorkEnabled: false });
    eq([(await tg.doc())?.pendingUpdate, rs(ch).nextRunAt, rs(await tg.make().checkRelationship()).lastResult], [null, tg.now(), "updated"]);

    const { f: sr } = await pendFx("stale", "过期", true);
    await sr.chk();
    eq([(await sr.doc())?.pendingUpdate, (await sr.chk()).lastResult], [null, "updated"]);

    const { f: fc, ver } = await pendFx("pre", `${REL_H}已完成。`);
    await fc.files.saveRelationship({ content: `${REL_H}已完成。`, expected: ver, summary: "w" });
    const bVer = (await fc.rel()).version;
    eq([(await fc.chk()).lastResult, fc.reviews(), (await fc.doc())?.pendingUpdate, (await fc.rel()).version], ["updated", 0, null, bVer]);

    const sqlDir = useTempDir("kulo-psql-");
    const [dbPath, idDir] = [j(sqlDir, "state.sqlite"), j(sqlDir, "id")];
    fs.mkdirSync(idDir);
    const f1 = await unitFx({ dir: idDir, dbPath, due: true });
    await f1.setPending("sql", f1.enabled!.revision, `${REL_H}已完成主模型回顾。`);
    const dueNow = f1.now();
    await f1.p.close();
    await f1.closeHarness();
    const f2 = await unitFx({ dir: idDir, dbPath, now: dueNow, noCollect: true, review: () => Promise.reject(new Error("no review")) });
    eq([(await f2.chk()).lastResult, (await f2.rel()).content.includes("已完成主模型回顾"), (await f2.doc())?.sourceCursor], ["updated", true, dueNow]);

    const t0 = Date.parse("2026-03-07T12:34:56Z");
    eq([nextRelationshipRun(t0, { enabled: true, intervalDays: 1 }), nextRelationshipRun(t0, { enabled: true, intervalDays: 3 })], [t0 + DAY, t0 + 3 * DAY]);

    const lg = await unitFx();
    const lgEn = await lg.enable();
    const setLegacy = (nextRunAt: number, lastCheckedAt: number | null = null, time = "03:00") =>
      lg.patchDoc((st) => {
        Object.assign(st.settings.relationshipUpdate, { time, timeZone: "Asia/Shanghai" });
        Object.assign(st.relationshipStatus, { lastCheckedAt, nextRunAt });
      });
    const chk = lg.now() - 4 * 3_600_000;
    await setLegacy(lg.now() + 23 * 3_600_000, chk);
    const mig = await lg.p.snapshot();
    const ruDoc = (await lg.doc())!.settings.relationshipUpdate;
    eq([mig.revision, rs(mig).nextRunAt, Object.hasOwn(ruDoc, "time"), Object.hasOwn(ruDoc, "timeZone")], [lgEn.revision + 1, chk + DAY, false, false]);
    is((await lg.p.snapshot()).revision, mig.revision);
    await runSeq([[lg.now() - 60_000, "bad", lg.now() - 60_000], [lg.now() + 60_000, "03:00", lg.now() + DAY]] as const, async ([nr, time, exp]) => {
      await setLegacy(nr, null, time);
      is(rs(await lg.p.snapshot()).nextRunAt, exp);
    });
  });
});

describe("personality HTTP, main-model review, tool boundary & usage", () => {
  it("exposes settings CAS, proposals, relationship routes, recent-work & usage stats", async () => {
    const proposed = "# 身份约定\n自然直接。";
    const f = await httpFx({
      reply: (ctx) => ctx.messages.some((m) => m.role === "toolResult" && m.toolName === PROP_TOOL)
        ? txt("请审阅。")
        : !collectContextTools(ctx).has(PROP_TOOL)
          ? call("tool_search", { query: PROP_TOOL, limit: 3 })
          : call(PROP_TOOL, { content: proposed, summary: "调整表达" }),
    });
    const get = <T>(p: string, tok?: string | null) => f.api.get<T>(`/api/personality${p}`, tok === undefined ? {} : { token: tok });
    const post = <T>(p: string, body?: unknown) => f.api.post<T>(`/api/personality${p}`, body);
    const pSnap = async () => (await get<P.PersonalitySnapshot>("")).data;
    const setReq = (s: P.PersonalitySnapshot, x: Rec = {}) => post<P.PersonalitySnapshot>("/settings", { expectedRevision: s.revision, ...s.settings, ...x });

    await runSeq([
      { provider: "provider-a", input: 10, cacheRead: 60, cacheWrite: 30, output: 5 },
      { provider: "provider-b", input: 20, cacheRead: 10, cacheWrite: 70, output: 2 },
    ], (u) => writeAsst(f.hub, {
      ...txt("样本"), provider: u.provider, model: "same-model-name", timestamp: Date.now(),
      usage: { ...u, totalTokens: u.input + u.cacheRead + u.cacheWrite + u.output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }));
    const usage = (await f.api.get<P.UsageStatsView>("/api/usage?range=today")).data;
    mo(usage, { totalTokens: 207, turns: 2 });
    expect(usage.cacheHitRate).toBeCloseTo(0.35);
    mo(usage.models.find((m) => m.provider === "provider-a"), { inputTokens: 100, cacheHitRate: 0.6, totalTokens: 105 });
    mo(usage.models.find((m) => m.provider === "provider-b"), { inputTokens: 100, cacheHitRate: 0.1, totalTokens: 102 });

    is((await get("", null)).status, 401);
    const init = await pSnap();
    mo(init.settings, { relationshipUpdate: { enabled: false, intervalDays: 1 }, recentWorkEnabled: true });
    is((await setReq(init, { relationshipUpdate: { enabled: true, intervalDays: 0 } })).status, 400);
    const ch = await setReq(init, { relationshipUpdate: { enabled: true, intervalDays: 1 } });
    eq([ch.status, typeof rs(ch.data).nextRunAt, (await setReq(init)).status], [200, "number", 409]);

    const id0 = (await get<P.IdentityRead>("/identity")).data;
    await sendAndWait(f.hub, "提出身份调整建议。");
    const pend = (await pSnap()).identityProposal!;
    mo(pend, { content: proposed, summary: "调整表达", expected: id0.version });
    is(fs.existsSync(j(f.identityDir, ID_F)), false);
    const pay = { file: ID_F, content: pend.content, expected: pend.expected, summary: pend.summary };
    const idSave = (body: object) => f.api.post<P.IdentitySaved>("/api/identity/save", body);
    is((await idSave(pay)).status, 400);
    const saved = await idSave({ ...pay, dualSignConfirmed: true });
    eq([saved.status, Boolean(saved.data.backupId), (await get<P.IdentityRead>("/identity")).data.content], [200, true, proposed]);
    eq([
      (await idSave({ ...pay, content: "过期", dualSignConfirmed: true })).status,
      (await post("/identity/dismiss", { id: pend.id })).status,
      (await pSnap()).identityProposal,
    ], [409, 200, null]);

    const rel0 = (await f.api.get<P.IdentityRead>(REL_API)).data;
    const postRel = (p: string, body: object) => post<P.IdentitySaved>(`/relationship${p}`, body);
    is((await postRel("", { file: ID_F, expected: id0.version, content: "bad", summary: "s" })).status, 400);
    const r1 = (await postRel("", { expected: rel0.version, content: "称呼：小李。", summary: "s1" })).data;
    const r2 = (await postRel("", { expected: r1.version, content: "称呼：阿李。", summary: "s2" })).data;
    eq([
      (await postRel("/rollback", { file: ID_F, expected: r2.version, backupId: r2.backupId, summary: "b" })).status,
      (await postRel("/rollback", { expected: r2.version, backupId: r2.backupId, summary: "ok" })).status,
      (await f.api.get<P.IdentityRead>(REL_API)).data.content,
      (await postRel("", { expected: rel0.version, content: "旧", summary: "s" })).status,
    ], [400, 200, "称呼：小李。", 409]);

    const rw0 = (await get<P.RecentWorkSnapshot>("/recent-work")).data;
    const histSpy = vi.spyOn(f.hub.harness, "conversation");
    eq((await post<P.RecentWorkSnapshot>("/recent-work/refresh", {})).data, rw0);
    await seedKuloTicket(f.hub, "local", "t1", {
      commandId: "t1", title: "页", goal: "g", scope: "s", status: "waiting", role: "checker",
      workspaceDir: "/p", workerConversationId: 200, waiting: { reason: "user", since: 1, detail: "请确认页面内容" },
    });
    const rw1 = (await get<P.RecentWorkSnapshot>("/recent-work")).data;
    eq([rw1.revision !== rw0.revision, rw1.content.includes("请确认页面内容"), rw1.content.length <= 1200, histSpy.mock.calls.length], [true, true, true, 0]);
    histSpy.mockRestore();

    await setReq(await pSnap(), { recentWorkEnabled: false });
    mo((await get<P.RecentWorkSnapshot>("/recent-work")).data, { enabled: false, content: "" });
  });

  it("isolates personality tools from Workers and drives tool-free/deferred/late reviews", async () => {
    const ext = defaultMockRolesAndClients();
    const f = await httpFx({
      localEnv: true,
      config: { roles: { coder: { ...ext.roles.coder!, dispatchPolicy: undefined } }, externalClients: ext.externalClients },
      reply: (ctx) => collectContextTools(ctx).has("kulo_dispatch")
        ? (ctx.messages.some((m) => m.role === "toolResult") ? txt("已安排。") : call("kulo_dispatch", { command_id: "p-wc", title: "边界", goal: "汇报", scope: "只读", role: "coder" }))
        : reportTurn("完成"),
    });
    const extReqs: P.ExternalAgentRequest[] = [];
    const toolRejects: string[] = [];
    const pTools = [PROP_TOOL, "kulo_relationship_update", "kulo_identity_read"];
    installMockExternalWorker(f.hub, {
      onRun: async (h) => {
        extReqs.push(h.req);
        for (const t of pTools) {
          await h.callHubTool(f.hub, t, {}).catch((e: { code?: string }) => toolRejects.push(String(e?.code ?? e)));
        }
        await h.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "完成" });
        h.emitText("完成");
        h.finish("completed");
      },
    });
    await f.hub.sendUserMessage("检查 Worker 边界。");
    await waitFor(async () => (await f.hub.getBoardSnapshot()).tickets[0]?.status === "ready");
    eq((await f.hub.rootConversation.agent(BG)).deferred.map((t) => t.name), expect.arrayContaining(pTools.slice(0, 2)));
    const extReq = extReqs.find((r): r is Extract<P.ExternalAgentRequest, { operation: "run" }> => r.operation === "run")!;
    eq(toolRejects, pTools.map(() => "external_task_tool_unknown"));
    pTools.forEach((n) => eq([
      (P.EXTERNAL_AGENT_MCP_TOOL_NAMES as readonly string[]).includes(n),
      (extReq.enabledMcpTools ?? []).includes(n),
    ], [false, false]));
    no(js(extReq), "kulo_relationship");

    const gate = createGate();
    const reviews: TranscriptContext[] = [];
    let holdChat = true;
    let mode: "defer" | "update" | "unchanged" = "defer";
    const replies = {
      defer: { defer: true, content: null, summary: "稍后" },
      update: { content: `${REL_H}用户要求称呼小陈。`, summary: "称呼" },
      unchanged: { content: null, summary: "无变化" },
    };
    const r = await httpFx({
      reply: async (ctx) => {
        if (js(ctx.messages).includes("You maintain Kulo's Working Relationship file")) {
          reviews.push(JSON.parse(js(ctx)) as TranscriptContext);
          return txt(js(replies[mode]));
        }
        if (holdChat) {
          await gate.promise;
        }
        return txt("明白。");
      },
    });
    const chk = async () => rs(await r.hub.personality.checkRelationship({ force: true }));
    const empty = await chk();
    eq([empty.lastResult, r.reqs.length], ["skipped", 0]);
    await r.hub.sendUserMessage("以后请称呼我小陈 EVIDENCE_FOR_LATER。");
    await waitFor(() => r.reqs.length === 1);
    eq([(await chk()).lastCheckedAt, reviews.length], [empty.lastCheckedAt, 0]);
    holdChat = false;
    gate.resolve();
    await r.hub.rootConversation.waitForIdle(BG);

    await chk();
    eq([reviews.length, [...collectContextTools(reviews[0]!)]], [1, []]);
    const uPrompt = js(reviews[0]!.messages.find((m) => m.role === "user"));
    ["currentActivity", "foregroundBusy", "No active or recent tickets in scope"].forEach((tok) => has(uPrompt, tok));

    mode = "update";
    const upd = await chk();
    eq([upd.lastResult, js(reviews[1]).includes("EVIDENCE_FOR_LATER"), (await r.api.get<P.IdentityRead>(REL_API)).data.content.includes("小陈"), (await chk()).lastResult], ["updated", true, true, "skipped"]);

    mode = "unchanged";
    await writeAsst(r.hub, { ...txt("LATE_ASSISTANT_EVIDENCE"), timestamp: upd.lastCheckedAt! - 60_000 });
    eq([(await chk()).lastResult, js(reviews[2]).includes("LATE_ASSISTANT_EVIDENCE"), (await chk()).lastResult], ["unchanged", true, "skipped"]);
  });
});
