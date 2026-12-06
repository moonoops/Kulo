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
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import {
  autoCleanup, createDeferred as deferred, createGate, registerCleanup, stubEnv,
  TINY_PNG as PNG, useTempDir, waitFor, writeFile,
} from "./helpers/temp-env.js";

const ctx: P.SettingsAssistantContext = {
  module: "workers", hasUnsavedChanges: false, appearance: "light", clientId: "flow-test-client",
};
const initApp = P.validateAppearanceCustomization({ name: "原字体", fonts: { ui: "Arial" } });
const appCtx: P.SettingsAssistantContext = {
  module: "appearance", appearance: "dark", appearanceCustomization: initApp,
  hasUnsavedChanges: false, clientId: "appearance-owner",
};
const appCfg = { name: "阅读方案", fonts: { chat: "Georgia", code: "Menlo" } };
const multi = (list: Array<[string, Record<string, unknown>]>) =>
  fauxAssistantMessage(list.map(([n, a]) => fauxToolCall(n, a)), { stopReason: "toolUse" });
const toolNames = (c: TranscriptContext) => Array.from(collectContextTools(c));
const lastUser = (c: TranscriptContext) => [...c.messages].reverse().find((m) => m.role === "user")?.content;
const resJson = (c: TranscriptContext) => JSON.stringify(c.messages.filter((m) => m.role === "toolResult"));
const updW = (n: number, title = `w${n}`) =>
  call("kulo_settings_update", { block: "executor", changes: JSON.stringify({ maxConcurrentWorkers: n }), title });
const exVal = (h: KuloHub) => h.getSettingsView().blocks.executor.value;
const modBlk = (h: KuloHub) => h.getSettingsView().blocks.model;
const snap = (h: KuloHub) => h.settingsAssistant.getSnapshot();
const setBlk = async (h: KuloHub, blk: "model" | "executor", patch: Record<string, unknown>) => {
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
  providerId?: string;
  models?: Array<{ id: string; input?: Array<"text" | "image"> }>;
  enableLocalEnv?: boolean;
  defaultProvider?: string;
  defaultModel?: string;
  customProviders?: unknown[];
  respondTitle?: FauxResponseFactory;
} = {}) {
  const stateDir = fs.realpathSync(useTempDir("kulo-settings-"));
  const pid = opts.providerId ?? "openai";
  const mDefs = opts.models ?? [{ id: "settings-model", input: ["text", "image"] }, { id: "second-model" }];
  const provider = fauxProvider({ provider: pid, models: mDefs });
  const titleReqs: TranscriptContext[] = [];
  const models = createModels();
  const titleHandler = opts.respondTitle
    ? (c: TranscriptContext, o: unknown, s: unknown, m: unknown) => {
        titleReqs.push(c);
        return (opts.respondTitle as (...a: unknown[]) => unknown)(c, o, s, m) as ReturnType<FauxResponseFactory>;
      }
    : undefined;
  models.setProvider(routeSettingsTitleRequests(provider, titleHandler));
  const init: Parameters<typeof openTestHub>[0] = {
    models, ...(opts.providerId ? { providerId: opts.providerId } : {}),
    config: {
      authToken: HUB_TEST_ADMIN_TOKEN, stateDir, identityDir: path.join(stateDir, "identity"),
      localEnvRoot: path.join(stateDir, "workspace"), enableLocalEnv: opts.enableLocalEnv ?? true,
      maxConcurrentWorkers: 2, watchdogMinutes: 0, memory: { enabled: false },
      model: {
        defaultProvider: opts.defaultProvider ?? pid, defaultModel: opts.defaultModel ?? mDefs[0]!.id,
        thinkingLevel: "off" as const, apiKey: "",
        ...(opts.customProviders ? { customProviders: opts.customProviders as never } : {}),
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
  const ack = async (msg: P.ClientToHubMessage & { requestId: string }) => {
    ws.send(msg);
    return wait("hub.ack", (m) => m.requestId === msg.requestId);
  };
  const sa = (op: string, body: Record<string, unknown> & { requestId: string }) =>
    ack({ type: `settings.assistant.${op}`, ...body } as never);
  return { received: ws.messages, wait, send: ws.send, ack, sa, mark: ws.mark };
}

async function settled(hub: KuloHub, pred: (s: P.SettingsAssistantSnapshot) => boolean = () => true) {
  let s!: P.SettingsAssistantSnapshot;
  await vi.waitFor(async () => {
    s = await snap(hub);
    expect([s.live.busy, pred(s)]).toEqual([false, true]);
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
      (c) => {
        got.push(lastUser(c));
        return txt("ok1");
      },
      (c) => {
        got.push(lastUser(c));
        return txt("ok2");
      },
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
    expect(s1.messages.find((m) => m.role === "user")).toMatchObject({ text: "ref", attachments: atts });
    expect(got[0]).toEqual(expect.arrayContaining([{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }]));
    expect([JSON.stringify(got[0]).includes("maxConcurrentWorkers"), JSON.stringify(got[0]).includes("forged.txt")]).toEqual([true, false]);
    for (const a of atts) expect(hub.uploads.getUpload(a.id)?.record.referenceScopes).toContain(`conversation:${s1.topicId!.slice(9)}`);
    expect(hub.uploads.cleanupDrafts(Date.now() + 1)).toBe(0);
    cl.send(req);
    await vi.waitFor(() => expect(cl.received.filter((m) => m.type === "hub.ack" && m.requestId === "req-att")).toHaveLength(2));
    expect([got.length, (await hub.getTopicView("root")).messages.length]).toEqual([1, 0]);

    const priv = hub.uploads.saveUpload({ name: "p.txt", bytes: Buffer.from("priv"), ownerId: ctx.clientId });
    for (const [id, content, bad, code] of [
      ["empty", " ", [], undefined], ["malformed", "x", {}, undefined],
      ["missing", "x", [{ ...priv, id: "att_missing_asset" }], "attachment_not_found"],
      ["foreign", "x", [priv], "attachment_forbidden"], ["null-att", "x", [null], "attachment_not_found"],
    ] as const) {
      cl.send({ type: "settings.assistant.send", content, context: ctx, attachments: bad as unknown as P.ChatAttachment[], requestId: id });
      const err = await cl.wait("hub.error", (m) => m.requestId === id);
      if (code) expect(err.code).toBe(code);
    }
    expect([got.length, hub.uploads.getUpload(priv.id)?.record.referenceScopes]).toEqual([1, []]);

    const transcribe = vi.spyOn(hub, "transcribeVoiceAsset");
    const audio = hub.uploads.saveUpload({ name: "ref.mp3", mimeType: "audio/mpeg", bytes: Buffer.from("ID3"), ownerId: "local" });
    const note = hub.uploads.saveUpload({ name: "n.txt", bytes: Buffer.from("note-body"), ownerId: "local" });
    await cl.sa("send", { content: "", attachments: [note, audio], context: ctx, requestId: "att-only" });
    const s2 = await settledText(hub, "ok2");
    expect(s2.messages.filter((m) => m.role === "user").at(-1)).toMatchObject({ text: "", attachments: [note, audio] });
    expect([JSON.stringify(got[1]).includes("note-body"), JSON.stringify(got[1]).includes("ref.mp3")]).toEqual([true, true]);
    expect(transcribe).not.toHaveBeenCalled();

    await hub.close();
    const reopened = await openHub(init);
    expect((await snap(reopened)).messages).toEqual(s2.messages);
    for (const a of atts) expect(reopened.uploads.getUpload(a.id)).not.toBeNull();
  });

  it("manages multi-session history, broadcast, isolation, tombstones, credential titles, and legacy recovery", async () => {
    const { provider, init } = makeFixture();
    const nextCtx: string[] = [];
    provider.setResponses([
      () => updW(3, "w3"), () => txt("old"),
      (c) => {
        nextCtx.push(JSON.stringify(c.messages));
        return txt("fresh");
      },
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
    expect(exVal(hub).maxConcurrentWorkers).toBe(3);

    const marks = [c1.mark(), c2.mark()];
    await c1.sa("new", { expectedTopicId: orig.topicId, requestId: "new-s" });
    const sa = hub.settingsAssistant;
    const empty = await snap(hub);
    expect(empty).toMatchObject({ messages: [], actions: [], live: { busy: false }, topicId: expect.stringMatching(/^settings-\d+$/) });
    expect([empty.topicId !== orig.topicId, empty.conversations.length]).toEqual([true, 2]);
    const origTitle = empty.conversations.find((i) => i.topicId === orig.topicId)!.title;
    expect([origTitle.length <= 24, "settings-old-request-marker".startsWith(origTitle)]).toEqual([true, true]);
    await vi.waitFor(() => {
      for (const [i, cl] of [c1, c2].entries()) {
        expect(cl.received.slice(marks[i]).some((m) => m.type === "hub.settings_assistant" && m.snapshot.topicId === empty.topicId && m.snapshot.conversations.length === 2)).toBe(true);
      }
    });

    await expect(sa.send("stale", ctx, "stale", [], "local", orig.topicId)).rejects.toThrow("设置对话已更新");
    await expect(sa.decide(orig.actions[0]!.id, "undo", ctx.clientId, undefined, orig.topicId)).rejects.toThrow("设置对话已更新");
    await sa.send("settings-old-request-marker", ctx, "old-send", [], "local", orig.topicId);
    expect((await snap(hub)).messages).toEqual([]);

    await c1.sa("send", { content: "restart", context: { ...ctx, module: "machines" }, expectedTopicId: empty.topicId, requestId: "fresh-s" });
    const fresh = await settledText(hub, "fresh");
    expect(nextCtx[0]).not.toContain("settings-old-request-marker");
    expect(fresh.conversations.find((i) => i.topicId === fresh.topicId)).toMatchObject({ title: "restart", module: "machines" });

    expect((await hub.listTopics()).map((t) => t.id)).toEqual(origTopics);
    for (const t of [orig.topicId!, fresh.topicId!]) {
      await expect(hub.getTopicView(t)).rejects.toMatchObject({ code: "topic_not_found" });
      await expect(hub.getTopicHistory(t, 1_000_000)).rejects.toMatchObject({ code: "topic_not_found" });
    }
    const ordCid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![ord.id]!.conversationId;
    for (const bad of ["root", ord.id, pTopic.id, `settings-${Number(hub.rootConversation.id)}`, `settings-${ordCid}`]) {
      await expect(sa.selectConversation(bad, fresh.topicId)).rejects.toThrow();
    }

    await c1.sa("select", { topicId: orig.topicId!, expectedTopicId: fresh.topicId, requestId: "load-o" });
    expect((await snap(hub)).messages).toEqual(orig.messages);
    await sa.newConversation(orig.topicId, "new-s");
    expect((await snap(hub)).topicId).toBe(orig.topicId);
    await sa.decide(orig.actions[0]!.id, "undo", ctx.clientId, undefined, orig.topicId);
    expect(exVal(hub).maxConcurrentWorkers).toBe(2);

    const beforeDel = hub.getSettingsView();
    await c1.sa("delete", { topicId: fresh.topicId!, expectedTopicId: orig.topicId, requestId: "del-i" });
    await expect(sa.selectConversation(fresh.topicId!, orig.topicId)).rejects.toThrow("设置历史对话不存在");
    await expect(sa.deleteConversation("root", orig.topicId)).rejects.toThrow("无效的设置对话标识");
    await expect(sa.deleteConversation(`settings-${Number(hub.rootConversation.id)}`, orig.topicId)).rejects.toThrow("设置历史对话不存在");
    await sa.deleteConversation(orig.topicId!, orig.topicId, "del-a");
    expect(await snap(hub)).toMatchObject({ topicId: null, conversations: [] });
    expect(hub.getSettingsView()).toEqual(beforeDel);

    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(SettingsAssistantDoc);
      st.archivedConversationIds = [Number(orig.topicId!.slice(9)), Number(fresh.topicId!.slice(9))];
      delete st.conversations;
    }, BG);
    await hub.close();
    hub = await openHub(init);
    let sa2 = hub.settingsAssistant;
    expect(await snap(hub)).toMatchObject({ topicId: null, conversations: [] });
    expect(await sa2.conversationIds()).toEqual(expect.arrayContaining([Number(orig.topicId!.slice(9)), Number(fresh.topicId!.slice(9))]));

    const pw = "settings-title-dummy-password-93025";
    await sa2.send(`请记住账号：demo@example.test，密码：${pw}，网站 https://example.test/login`, { ...ctx, module: "connections" }, "cred-t");
    const cSnap = await settledText(hub, "saved");
    const cTitle = cSnap.conversations.find((i) => i.topicId === cSnap.topicId)!.title;
    expect([cTitle.includes("demo@example.test"), cTitle.includes("已安全保存"), JSON.stringify(cSnap).includes(pw)]).toEqual([true, false, false]);
    await sa2.newConversation(cSnap.topicId, "after-cred");
    await sa2.send("legacy", ctx, "legacy-send");
    const legSnap = await settledText(hub, "histDone");

    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(SettingsAssistantDoc);
      st.archivedConversationIds = [st.conversationId!];
      st.conversationId = null;
      st.actions = [];
      st.turnContext = null;
      st.observedRevisions = {};
      delete st.conversations;
    }, BG);
    await hub.close();
    hub = await openHub(init);
    sa2 = hub.settingsAssistant;
    expect((await snap(hub)).conversations[0]?.topicId).toBe(legSnap.topicId);
    await sa2.selectConversation(legSnap.topicId!, null);
    const rec = await snap(hub);
    expect(rec.actions).toContainEqual(expect.objectContaining({ title: "histW", historical: true, requiresConfirmation: false, canUndo: false }));
    await expect(sa2.decide(rec.actions[0]!.id, "undo", ctx.clientId)).rejects.toThrow("历史回执仅供查看");

    await setBlk(hub, "model", { defaultProvider: "", defaultModel: "" });
    await sa2.newConversation(legSnap.topicId, "new-nomod");
    await expect(sa2.newConversation(undefined as unknown as null)).rejects.toThrow("无效的设置对话标识");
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
      (c) => {
        calls += 1;
        seenTools.push(toolNames(c));
        return updW(3);
      },
      (c) => {
        seenTools.push(toolNames(c));
        return txt("set3");
      },
      () => txt("chat-ok"),
      () => call("kulo_settings_remove_connection", { provider_id: "api-rem" }),
      () => txt("confirm"),
      async () => {
        enteredRace = true;
        await race.promise;
        return updW(3);
      },
      () => txt("unsaved"),
      (c) => {
        calls += 1;
        seenTools.push(toolNames(c));
        return txt("reopened");
      },
    ]);
    let hub = await openHub(f1.init);
    const cl = await openClient(hub);
    cl.send({ type: "settings.assistant.subscribe", context: ctx, requestId: "sub-c" });
    expect((await cl.wait("hub.settings_assistant", (m) => m.requestId === "sub-c")).snapshot.topicId).toBeNull();
    await cl.wait("hub.ack", (m) => m.requestId === "sub-c");

    for (const act of ["settings.assistant.unknown", "unknown.future-action"]) {
      cl.send({ type: act, requestId: `bad-${act}` } as unknown as P.ClientToHubMessage);
      expect(await cl.wait("hub.error", (m) => m.requestId === `bad-${act}`)).toMatchObject({ code: "unsupported_action", action: act });
    }
    await cl.sa("context", { context: { ...ctx, module: "appearance" }, requestId: "pg" });
    expect(calls).toBe(0);
    cl.send({ type: "settings.assistant.send", content: "w", context: ctx, requestId: "d1" });
    expect(await cl.wait("hub.error", (m) => m.requestId === "d1")).toMatchObject({ code: "model_not_selected" });

    await setBlk(hub, "model", { defaultProvider: "openai", defaultModel: "settings-model", thinkingLevel: "off" });
    await cl.sa("send", { content: "w", context: ctx, requestId: "d1" });
    const s1 = await settled(hub, (s) => s.actions.some((a) => a.status === "applied"));
    const act = s1.actions.find((a) => a.status === "applied")!;
    expect([act.requiresConfirmation, act.canUndo, exVal(hub).maxConcurrentWorkers]).toEqual([false, true, 3]);

    for (const names of seenTools) {
      expect(names).toEqual(expect.arrayContaining(["kulo_settings_update", "tool_search"]));
      expect(names.some((n) => /kulo_report|kulo_subagent|^bash$|^write$|^edit$/.test(n))).toBe(false);
    }
    const sd = await hub.harness.snapshot(SettingsAssistantDoc, BG);
    const sAg = await (await hub.harness.conversation(sd!.conversationId as never, BG))!.agent(BG);
    expect(sAg.deferred.map((t) => t.name)).toEqual(expect.arrayContaining(["kulo_dispatch", "read"]));
    expect(sAg.callable.some((t) => /kulo_report|kulo_subagent|^bash$|^write$|^edit$/.test(t.name))).toBe(false);

    await setBlk(hub, "executor", { watchdogMinutes: 7 });
    await cl.sa("action", { actionId: act.id, decision: "undo", clientId: ctx.clientId, requestId: "u1" });
    expect(exVal(hub)).toMatchObject({ maxConcurrentWorkers: 2, watchdogMinutes: 7 });

    cl.send({ type: "chat.send", topicId: "root", content: "main-chat", requestId: "mc" });
    await cl.wait("hub.messages", (m) => m.messages.some((i) => i.text.includes("chat-ok")));
    expect((await snap(hub)).messages.some((m) => m.text.includes("main-chat"))).toBe(false);

    cl.send({ type: "settings.assistant.send", content: "del", context: { ...ctx, module: "models" }, requestId: "dc" });
    const pend = await settled(hub, (s) => s.actions.some((a) => a.status === "pending" && a.requiresConfirmation));
    const remAct = pend.actions.find((a) => a.status === "pending")!;
    expect(modBlk(hub).value.customProviders).toHaveLength(1);
    await cl.sa("action", { actionId: remAct.id, decision: "confirm", clientId: ctx.clientId, requestId: "c1" });
    const rev = hub.getSettingsView().globalRevision;
    await cl.sa("action", { actionId: remAct.id, decision: "confirm", clientId: ctx.clientId, requestId: "c2" });
    expect([modBlk(hub).value.customProviders.length, hub.getSettingsView().globalRevision]).toEqual([0, rev]);

    const m2 = cl.mark();
    await cl.sa("send", { content: "race-w", context: ctx, requestId: "dr" });
    const frames = cl.received.slice(m2);
    const ackIdx = frames.findIndex((m) => m.type === "hub.ack" && m.requestId === "dr");
    const busySnap = frames.slice(0, ackIdx)
      .filter((m): m is Extract<P.HubToClientMessage, { type: "hub.settings_assistant" }> => m.type === "hub.settings_assistant")
      .at(-1)?.snapshot;
    expect([busySnap?.live.busy, busySnap?.messages.some((m) => m.text === "race-w")]).toEqual([true, true]);

    await vi.waitFor(() => expect(enteredRace).toBe(true));
    await cl.sa("context", { context: { ...ctx, hasUnsavedChanges: true }, requestId: "dn" });
    race.resolve();
    await settledText(hub, "unsaved");
    expect(exVal(hub).maxConcurrentWorkers).toBe(2);

    await hub.close();
    hub = await openHub(f1.init);
    expect(calls).toBe(1);
    await hub.settingsAssistant.send("cont", { ...ctx, module: "models" }, "r2");
    await settledText(hub, "reopened");
    expect(calls).toBe(2);
  });

  it("dispatches workers, routes dual-window main-chat actions, seals join_ref pairing, and isolates peer SSH/host_action", async () => {
    const fd = makeFixture();
    fd.provider.setResponses([
      () => call("tool_search", { query: "kulo_dispatch", limit: 3 }),
      () => call("kulo_dispatch", { command_id: "cmd-env", title: "env", goal: "env", scope: "ro", role: "scout" }),
      () => txt("disp"),
      () => call("kulo_report", { state: "ready", summary: "ok" }),
      () => txt("passed"),
      () => multi([["tool_search", { query: "打开设置添加 API 密钥", limit: 3 }], ["tool_search", { query: "切换深色模式夜间主题", limit: 3 }]]),
      () => multi([["kulo_settings_navigate", { module: "models", intent: "add-api" }], ["kulo_settings_appearance", { mode: "dark" }]]),
      () => txt("switched"),
    ]);
    const hD = await openHub(fd.init);
    const saD = hD.settingsAssistant;
    await saD.send("env", ctx, "disp-s");
    const sD = await settledText(hD, "passed");
    expect([sD.messages.some((m) => m.role === "dispatch"), (await hD.getTopicView("root")).messages.length]).toEqual([true, 0]);
    expect((await hD.getBoardSnapshot()).tickets[0]?.originTopicId).toBe(sD.topicId);

    for (const cid of ["win-mm", "win-mb"]) {
      saD.updateContext({ clientId: cid, module: "models", active: false, hasUnsavedChanges: false, appearance: "light" });
    }
    saD.noteTopicClient("root", "win-mb");
    await (await hD.sendUserMessage("open")).wait(BG);
    const nSnap = await snap(hD);
    const navAct = nSnap.actions.find((a) => a.kind === "navigate")!;
    expect(navAct).toMatchObject({ clientId: "win-mb", fromMainChat: true, module: "models", intent: "add-api", status: "pending" });
    expect(nSnap.actions.find((a) => a.kind === "appearance")).toMatchObject({ clientId: "win-mb", appearance: "dark", status: "pending" });
    await saD.decide(navAct.id, "client-applied", "win-mb", undefined, sD.topicId);
    expect((await snap(hD)).actions.some((a) => a.id === navAct.id)).toBe(false);
    for (const cid of [ctx.clientId, "win-mb", "win-mm"]) saD.forgetContext(cid);
    expect(await saD.clientAction("navigate", { module: "models", intent: "add-api" }, "no-win", 1)).toMatchObject({ status: "unavailable" });

    const fp = makeFixture();
    const tok = "unit-fixture-device-invitation-0000000000001";
    const texts: string[] = [];
    const sets: string[][] = [];
    const prompts: string[] = [];
    const resList: Array<{ name: string; isError: boolean; text: string }> = [];
    const getPrompt = (c: TranscriptContext) =>
      c.messages.filter((m): m is Extract<typeof m, { role: "system" }> => m.role === "system")
        .map((m) => m.sections?.kulo_settings).filter((v): v is string => typeof v === "string").at(-1) ?? c.systemPrompt ?? "";
    const collectRes = (c: TranscriptContext, only?: string) => {
      for (const m of c.messages) {
        if (m.role === "toolResult" && (!only || m.toolName === only)) {
          resList.push({ name: m.toolName, isError: Boolean(m.isError), text: contentText(m.content) });
        }
      }
    };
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
      (c) => {
        prompts.push(getPrompt(c));
        return multi([
          ["kulo_settings_read", { section: "current" }], ["kulo_devices_manage", { action: "enable" }],
          ["kulo_devices_manage", { action: "disable" }], ["kulo_devices_ssh_add", { connection_id: "conn-ls", name: "LocalStation" }],
        ]);
      },
      (c) => {
        collectRes(c);
        return txt("ssh-ok");
      },
      (c) => {
        prompts.push(getPrompt(c));
        return call("tool_search", { query: "kulo_host_action", limit: 3 });
      },
      () => multi([
        ["kulo_host_action", { action: "inspect", scope: "summary", filter: String(process.pid), limit: 5 }],
        ["kulo_host_action", { action: "run", summary: "bad", commands: ["echo nope"] }],
      ]),
      (c) => {
        collectRes(c, "kulo_host_action");
        return txt("diag-ok");
      },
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
      joinPeer: async (inp, _f, id) => ({
        receipt: { id, targetRole: "joined", status: "switching" },
        start: async () => {
          joined = inp;
        },
        cancel: () => {},
      }),
      inspectSshCredential: (id) => (id === "conn-ls"
        ? { eligible: true, connection: { id, name: "LocalStation", kind: "ssh", category: "server", status: "verified", hasCredential: true, host: "192.0.2.50", port: 22, username: "demo", hostFingerprint: "SHA256:t", createdAt: 1, updatedAt: 1 } }
        : { eligible: false, reason: "not found" }),
    });
    const mCtx = { ...ctx, module: "machines" as const };
    await saP.send(`curl -fsSL 'http://host.example.test:7788/connect/install.sh' | sh -s -- 'http://host.example.test:7788' '${tok}'`, mCtx, "join-s");
    const pJ = await settled(hP, (s) => s.actions.some((a) => a.status === "pending" && a.requiresConfirmation));
    expect(sets[0]).toEqual(expect.arrayContaining(["kulo_settings_read", "kulo_devices_manage", "kulo_devices_join", "kulo_devices_leave"]));
    expect([texts[0]!.includes(tok), JSON.stringify(pJ).includes(tok)]).toEqual([false, false]);
    await saP.decide(pJ.actions[0]!.id, "confirm", mCtx.clientId, undefined, pJ.topicId);
    await vi.waitFor(() => expect(joined).toEqual({ hubUrl: "http://host.example.test:7788", inviteToken: tok }));
    expect((await snap(hP)).actions[0]?.status).toBe("submitted");

    peerView = true;
    await saP.send("ssh", { ...mCtx, appearance: "dark", clientId: "win-mb" }, "p-ssh", [], "mb-peer");
    const afterP = await settledText(hP, "ssh-ok");
    expect(afterP.actions.find((a) => a.title.includes("LocalStation")))
      .toMatchObject({ status: "pending", title: expect.stringContaining("通过主机 MacMini"), changes: expect.arrayContaining(["执行主机：MacMini"]) });
    expect(resList.find((r) => r.name === "kulo_settings_read")?.text).toContain('"role":"joined"');
    expect(resList.find((r) => r.name === "kulo_devices_manage" && !r.isError)?.text).toContain("设备互联已开启");
    expect(resList.find((r) => r.name === "kulo_devices_manage" && r.isError)?.text).toContain("kulo_devices_leave");
    expect([prompts[0]!.includes('"clientDevice":{"id":"mb-peer","name":"Macbook"'), prompts[0]!.includes('"hubHost":{"id":"local","name":"MacMini"}')]).toEqual([true, true]);

    await saP.send("proc", { ...mCtx, clientId: "win-mm" }, "h-insp", [], "local");
    await settledText(hP, "diag-ok");
    expect(prompts[1]).toContain('"clientDevice":{"id":"local","name":"MacMini"');
    const haR = resList.filter((r) => r.name === "kulo_host_action");
    expect([haR.some((r) => !r.isError && r.text.includes('"ok":true')), haR.some((r) => r.isError && r.text.includes("只读诊断"))]).toEqual([true, true]);
    const pDoc = await hP.harness.snapshot(SettingsAssistantDoc, BG);
    const pEnts = (await (await hP.harness.conversation(pDoc!.conversationId as never, BG))!.entries({}, 50, undefined, BG)).items.filter((e) => e.kind === "kulo.user");
    expect(pEnts.find((e) => (e.data as { requestId?: string })?.requestId === "p-ssh")?.data).toMatchObject({ source: { deviceId: "mb-peer", name: "Macbook", kind: "computer" } });
    expect(pEnts.find((e) => (e.data as { requestId?: string })?.requestId === "h-insp")?.data).toMatchObject({ source: { deviceId: "local", name: "MacMini", kind: "computer" } });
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
    await expect(sa.update("memory", '{"enabled":true}', "m", "mem-sw")).rejects.toThrow("专用操作");
    expect(hub.getSettingsView().blocks.memory).toEqual(memBefore);

    await sa.read("workers");
    const dispAct = await sa.update("executor", '{"completedTaskDisplayHours":null}', "always", "dn");
    expect([dispAct.changes.includes("已完成任务显示时长：3 小时 → 一直显示"), exVal(hub).completedTaskDisplayHours]).toEqual([true, null]);
    await sa.decide(dispAct.id, "undo", ctx.clientId);
    expect(exVal(hub).completedTaskDisplayHours).toBe(3);
    await sa.read("workers");
    await expect(sa.update("executor", '{"completedTaskDisplayHours":2}', "x", "db")).rejects.toThrow("已完成任务显示时长");
    await expect(sa.update("executor", '{"completedTaskDisplayHours":"3"}', "x", "dt")).rejects.toThrow("类型无效");

    const archAct = await sa.update("executor", '{"autoArchiveEnabled":false,"autoArchiveDays":14}', "arch", "ap");
    expect(archAct.changes).toEqual(expect.arrayContaining(["自动归档：开启 → 关闭", "未活动天数：7 天 → 14 天"]));
    await sa.decide(archAct.id, "undo", ctx.clientId);
    expect(exVal(hub)).toMatchObject({ autoArchiveEnabled: true, autoArchiveDays: 7 });
    await sa.read("workers");
    await expect(sa.update("executor", '{"autoArchiveEnabled":"false"}', "x", "at")).rejects.toThrow("类型无效");
    await expect(sa.update("executor", '{"autoArchiveDays":0}', "x", "ad")).rejects.toThrow();

    await setBlk(hub, "executor", { maxConcurrentWorkers: 4 });
    await expect(sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "st")).rejects.toThrow("已被其他操作更新");
    await sa.read("workers");
    const set3 = await sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "s3");
    const r3 = hub.getSettingsView().globalRevision;
    sa.updateContext({ ...ctx, hasUnsavedChanges: true });
    expect(await sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "s3")).toEqual(set3);
    sa.forgetContext(ctx.clientId);
    expect([await sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "s3"), hub.getSettingsView().globalRevision]).toEqual([set3, r3]);
    sa.updateContext(ctx);

    await setBlk(hub, "executor", { maxConcurrentWorkers: 5 });
    await expect(sa.decide("s3", "undo", ctx.clientId)).rejects.toThrow("相关设置已被修改");
    await setBlk(hub, "executor", { maxConcurrentWorkers: 3 });
    await sa.decide("s3", "undo", ctx.clientId);
    const rU = hub.getSettingsView().globalRevision;
    await sa.decide("s3", "undo", ctx.clientId);
    expect([exVal(hub).maxConcurrentWorkers, hub.getSettingsView().globalRevision]).toEqual([4, rU]);

    const roleId = Object.keys(hub.getSettingsView().blocks.roles.value)[0]!;
    for (const [blk, body, id, pat] of [
      ["model", '{"apiKey":"synthetic-test-value"}', "sec", "专用操作"],
      ["executor", '{"paused":"false"}', "bb", "类型无效"],
      ["model", '{"defaultModel":"invented-model"}', "bm", "有效模型"],
      ["model", '{"thinkingLevel":"invented-level"}', "bt", "不支持"],
      ["roles", JSON.stringify({ [`${roleId}.provider`]: "invented-p" }), "brp", "有效模型"],
      ["roles", JSON.stringify({ [`${roleId}.modelId`]: "invented-m" }), "brm", "有效模型"],
      ["roles", JSON.stringify({ [`${roleId}.thinkingLevel`]: "invented-l" }), "brt", "不支持"],
    ] as const) {
      await expect(sa.update(blk, body, id, id)).rejects.toThrow(pat);
    }
    expect(JSON.stringify(await snap(hub))).not.toContain("synthetic-test-value");

    sa.updateContext({ ...ctx, hasUnsavedChanges: true });
    await sa.send("check", ctx, "initial");
    await expect(sa.update("executor", '{"maxConcurrentWorkers":3}', "3", "dr")).rejects.toThrow("尚未保存");
    sa.updateContext({ ...ctx, module: "identity", hasUnsavedChanges: true });
    await expect(sa.update("presentation", '{"agentName":"other"}', "n", "di")).rejects.toThrow("尚未保存");
    sa.updateContext(ctx);

    await sa.send("arch-r", { ...ctx, module: "archives" }, "ac");
    await settledText(hub, "arch-r");
    expect(await sa.read()).toMatchObject({ conversations: [{ id: archived.id, title: archived.title }] });

    const nativeSpy = vi.spyOn(hub.envManager, "requestComputerUse");
    await sa.send("perm-r", { ...ctx, module: "permissions" }, "pc");
    await settledText(hub, "perm-r");
    const note = ((await sa.read()) as { note: string }).note;
    expect([note.includes("confirmed directly by the user"), note.includes("cannot request")]).toEqual([true, true]);
    expect(await sa.clientAction("navigate", { module: "permissions" }, "op")).toMatchObject({ kind: "navigate", module: "permissions", status: "pending" });
    expect(nativeSpy).not.toHaveBeenCalled();

    await expect(sa.clientAction("navigate", { module: "appearance", intent: "add-api" }, "bn")).rejects.toThrow("不匹配");
    const dark = await sa.clientAction("appearance", { appearance: "dark" }, "dm");
    expect(dark).toMatchObject({ kind: "appearance", status: "pending", previousAppearance: "light", clientId: ctx.clientId });
    await expect(sa.decide(dark.id, "client-applied", "other-browser")).rejects.toThrow("另一台浏览器");
    await sa.decide(dark.id, "client-applied", ctx.clientId);
    expect((await snap(hub)).actions.find((a) => a.id === dark.id)).toMatchObject({ status: "applied", canUndo: true });
    await sa.decide(dark.id, "undo", ctx.clientId);
    expect((await snap(hub)).actions.find((a) => a.id === dark.id)).toMatchObject({ status: "undone", canUndo: false });
    await sa.clientAction("navigate", { module: "models", intent: "add-api" }, "open-api");
    const bReconn = await snap(hub);
    sa.forgetContext(ctx.clientId);
    sa.updateContext({ ...ctx, module: "models" });
    expect(await snap(hub)).toEqual(bReconn);
    await sa.newConversation(bReconn.topicId, "lp");
    await sa.selectConversation(bReconn.topicId!, (await snap(hub)).topicId);
    expect((await snap(hub)).actions.find((a) => a.id === "open-api")).toMatchObject({ status: "failed", canUndo: false });

    await setBlk(hub, "model", {
      customProviders: [{ id: "api-del", name: "del", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "u" }] }],
    });
    const delAct = await sa.removeConnection("api-del", "rc");
    sa.forgetContext(ctx.clientId);
    const other = { ...ctx, clientId: "new-win", module: "models" as const };
    sa.updateContext({ ...other, hasUnsavedChanges: true });
    await expect(sa.decide(delAct.id, "confirm", other.clientId)).rejects.toThrow("尚未保存");
    sa.updateContext(other);
    const logout = vi.spyOn(f.models, "logout").mockResolvedValue(undefined);
    await sa.decide(delAct.id, "confirm", other.clientId);
    await sa.decide(delAct.id, "confirm", other.clientId);
    expect(logout).toHaveBeenCalledExactlyOnceWith("api-del");
    expect(modBlk(hub).value.customProviders).toEqual([]);

    await setBlk(hub, "model", { defaultModel: "" });
    await expect(sa.send("check", ctx, "initial")).resolves.toBeUndefined();
    await expect(sa.send("new", ctx, "nm")).rejects.toMatchObject({ code: "model_not_selected" });
  });

  it("handles busy/abort isolation, workspace I/O, stale watch suppression, and next-turn model switch", async () => {
    const f = makeFixture({ enableLocalEnv: false });
    const g1 = deferred();
    let req1 = false;
    const reqModels: string[] = [];
    f.provider.setResponses([
      async () => {
        req1 = true;
        await g1.promise;
        return updW(3, "cancel");
      },
      () => txt("cont"),
      (_c, _o, _s, m) => {
        reqModels.push(m.id);
        return call("kulo_settings_update", { block: "model", changes: '{"defaultModel":"second-model"}', title: "sw" });
      },
      (_c, _o, _s, m) => {
        reqModels.push(m.id);
        return txt("switched");
      },
      (_c, _o, _s, m) => {
        reqModels.push(m.id);
        return txt("next-m");
      },
    ]);
    const hub = await openHub(f.init);
    const sa = hub.settingsAssistant;
    await sa.newConversation(null, "o-s");
    const oldId = (await snap(hub)).topicId!;
    await sa.newConversation(oldId, "a-s");
    const actId = (await snap(hub)).topicId!;
    await sa.send("stop-mid", ctx, "in-f", [], "local", actId);
    await vi.waitFor(() => expect(req1).toBe(true));
    await expect(sa.abort(oldId)).rejects.toThrow("设置对话已更新");
    for (const p of [sa.newConversation(actId), sa.deleteConversation(actId, actId), sa.selectConversation(actId, actId)]) {
      await expect(p).rejects.toThrow("请先停止当前请求");
    }
    await expect(sa.send("second", { ...ctx, module: "models" }, "sb")).rejects.toThrow();
    expect((await hub.harness.snapshot(SettingsAssistantDoc, BG))!.turnContext!.module).toBe("workers");
    await sa.deleteConversation(oldId, actId, "di-b");
    const stopping = sa.abort(actId);
    g1.resolve();
    await stopping;
    const aStop = await snap(hub);
    expect([exVal(hub).maxConcurrentWorkers, aStop.topicId, aStop.actions.length, aStop.messages.some((m) => m.text === "stop-mid")])
      .toEqual([2, actId, 0, true]);

    const capCtx = { ...ctx, module: "capabilities" as const };
    sa.updateContext(capCtx);
    await sa.send("cap", capCtx, "ws-io", [], "local", actId);
    await settledText(hub, "cont");
    const ioG = deferred();
    let startedIo = false;
    const runIo = sa.workspaceAction("gated-io", "cap", [], async () => {
      startedIo = true;
      await ioG.promise;
      return { checked: true };
    });
    try {
      await vi.waitFor(() => expect(startedIo).toBe(true));
      expect((await Promise.all([snap(hub), sa.abort(actId)]))[0].topicId).toBe(actId);
    } finally {
      ioG.resolve();
      await runIo;
    }

    const emitted: Array<string | null> = [];
    registerCleanup(hub.subscribe({ onSettingsAssistant: (s) => emitted.push(s.topicId) }));
    const origSnap = hub.harness.snapshot.bind(hub.harness);
    const wG = deferred();
    let captured = false;
    let resumed = false;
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
      await vi.waitFor(() => expect(captured).toBe(true));
      await sa.newConversation(actId, "nw");
      const freshId = (await snap(hub)).topicId;
      const mark = emitted.length;
      wG.resolve();
      await vi.waitFor(() => expect(resumed).toBe(true));
      await new Promise((r) => setTimeout(r, 0));
      expect([emitted.slice(mark).includes(actId), emitted.at(-1)]).toEqual([false, freshId]);
    } finally {
      wG.resolve();
      spy.mockRestore();
    }

    await sa.send("sw", { ...ctx, module: "models" }, "cm");
    await settledText(hub, "switched");
    expect(reqModels).toEqual(["settings-model", "settings-model"]);
    await sa.send("next", ctx, "nt");
    await vi.waitFor(() => expect(reqModels).toEqual(["settings-model", "settings-model", "second-model"]));
    await sa.abort();
  });
});

describe("settings session titles & appearance customization", () => {
  async function titleFix(respondTitle: FauxResponseFactory) {
    const f = makeFixture({ providerId: "settings-title-test", models: [{ id: "test" }], enableLocalEnv: false, respondTitle });
    f.provider.setResponses(Array.from({ length: 30 }, () => () => fauxAssistantMessage("check")));
    let hub = await openHub(f.init);
    const reopen = async () => {
      await hub.close();
      hub = await openHub(f.init);
      return hub;
    };
    const sendFirst = async (text = "hub-err", reqId = "ft") => {
      await hub.settingsAssistant.send(text, { ...ctx, module: "machines", appearance: "dark", clientId: "tc" }, reqId);
      await settled(hub, (s) => s.messages.some((m) => m.role === "assistant"));
      return (await snap(hub)).topicId!;
    };
    const seedConv = async (content: string, reqId?: string, instructions?: string) => {
      const c = await hub.harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: { model: { provider: "settings-title-test", modelId: "test" }, extensions: [], tools: [], maxTurns: 1, ...(instructions ? { instructions } : {}) },
      }, BG);
      await (await c.submit({ type: "input", ...(reqId ? { requestId: reqId } : {}), content }, BG)).wait(BG);
      return Number(c.id);
    };
    const convRec = (id: number, title: string) => ({ view: { topicId: `settings-${id}`, title, createdAt: 1, updatedAt: 1 }, actions: [], turnContext: null, observedRevisions: {} });
    const titleOf = async (tid: string) => (await snap(hub)).conversations.find((i) => i.topicId === tid)?.title;
    const jobOf = async (tid: string) => (await hub.harness.snapshot(SettingsAssistantDoc, BG))?.titleJobs?.[tid.slice(9)];
    return {
      get hub() {
        return hub;
      },
      get sa() {
        return hub.settingsAssistant;
      },
      ...f, reopen, sendFirst, seedConv, convRec, titleOf, jobOf,
    };
  }

  it("generates once without blocking/reordering, redacts secrets, falls back, fences late deletes, and recovers jobs on restart", async () => {
    const g1 = deferred();
    const gDel = deferred();
    const secret = "settings-title-dummy-secret-45218";
    const replies: Array<() => Promise<ReturnType<typeof fauxAssistantMessage>> | ReturnType<typeof fauxAssistantMessage>> = [
      async () => {
        await g1.promise;
        return fauxAssistantMessage('{"title":"设备排查"}');
      },
      () => fauxAssistantMessage("not-json"),
      () => fauxAssistantMessage(JSON.stringify({ title: `conn ${secret}` })),
      async () => {
        await gDel.promise;
        return fauxAssistantMessage('{"title":"late"}');
      },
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
      expect(JSON.stringify(f.titleReqs[0]!.messages)).not.toContain("turn2-no-title");
      g1.resolve();
      await until(async () => (await f.titleOf(first)) === "设备排查");
      const after = await snap(f.hub);
      expect(after.conversations.map(({ topicId, updatedAt }) => ({ topicId, updatedAt }))).toEqual(order);
      expect((await f.hub.harness.snapshot(KuloStateDoc, BG))?.slots.holders).toEqual([]);
      const job1 = (await f.jobOf(first))!;
      expect([job1.status, after.conversations.some((i) => i.topicId === `settings-${job1.conversationId}`)]).toEqual(["done", false]);

      await f.sa.selectConversation(sec, first);
      const fbId = await f.sendFirst("bad-json-fallback", "ft2");
      await until(async () => (await f.jobOf(fbId))?.status !== "pending");
      const fb = (await f.titleOf(fbId))!;
      expect(Array.from(fb).length).toBeLessThanOrEqual(24);
      await f.sa.send("cont", ctx, "fb2");
      await settled(f.hub);
      expect(await f.titleOf(fbId)).toBe(fb);

      await f.sa.newConversation(fbId, "s3");
      const rid = await f.sendFirst(`保存账号：demo，密码：${secret}，网站 https://example.test/login`, "ft3");
      await until(async () => (await f.jobOf(rid))?.status === "done");
      expect([JSON.stringify(f.titleReqs).includes(secret), JSON.stringify(await snap(f.hub)).includes(secret), (await f.titleOf(rid))!.includes("[已隐藏]")]).toEqual([false, false, true]);

      await f.sa.newConversation(rid, "s4");
      const delId = await f.sendFirst("to-del", "ft4");
      await until(() => f.titleReqs.length === 4);
      await f.sa.deleteConversation(delId, delId, "dp");
      gDel.resolve();
      await until(async () => !(await f.hub.harness.inspect(BG)).submissions.length);
      expect((await f.jobOf(delId))?.status).toBe("cancelled");
      await f.reopen();
      expect([await f.titleOf(first), (await snap(f.hub)).conversations.some((i) => i.topicId === delId)]).toEqual(["设备排查", false]);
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
      st.conversationId = id1;
      st.archivedConversationIds = [id2, id3];
      st.conversations = { [String(id1)]: f2.convRec(id1, "tmp"), [String(id2)]: f2.convRec(id2, "old"), [String(id3)]: f2.convRec(id3, longMsg) };
      st.titleJobs = {
        [String(id1)]: { status: "pending", fallbackTitle: "tmp", userText: "c1", attachmentNames: [], assistantText: "net", conversationId: tId1 },
        [String(id2)]: { status: "pending", fallbackTitle: "old", userText: "c2", attachmentNames: [] },
      };
    }, BG);
    await f2.reopen();
    await until(async () => (await f2.titleOf(`settings-${id1}`)) === "rec1" && (await f2.titleOf(`settings-${id2}`)) === "rec2");
    expect([await f2.titleOf(`settings-${id3}`), (await f2.hub.harness.snapshot(SettingsAssistantDoc, BG))?.conversations?.[String(id2)]?.view.updatedAt]).toEqual([longMsg, 1]);

    const pub: string[] = [];
    registerCleanup(f2.hub.subscribe({
      onSettingsAssistant: (s) => {
        const t = s.conversations.find((i) => i.topicId === `settings-${id3}`)?.title;
        if (t) pub.push(t);
      },
    }));
    await f2.sa.selectConversation(`settings-${id3}`, `settings-${id1}`);
    await until(async () => (await f2.jobOf(`settings-${id3}`))?.status === "done");
    expect([await f2.titleOf(`settings-${id3}`), pub.includes("rec3")]).toEqual(["rec3", true]);
  });

  it("proposes, applies/undoes, rejects after reopen, enforces page/dirty guards, and recovers historical appearance cards", async () => {
    const f = makeFixture({ enableLocalEnv: false });
    const trace: TranscriptContext[] = [];
    const namesOut: string[][] = [];
    const pushT = (fn: () => ReturnType<typeof txt>) => (c: TranscriptContext) => {
      trace.push(c);
      return fn();
    };
    const propSeq = () => [
      pushT(() => call("kulo_settings_read", { section: "appearance" })),
      pushT(() => call("kulo_appearance_propose", { config: JSON.stringify(appCfg) })),
      pushT(() => txt("ready")),
    ];
    f.provider.setResponses([
      (c) => {
        namesOut.push(toolNames(c));
        return txt("workers");
      },
      ...propSeq(), ...propSeq(), ...propSeq(),
    ]);
    let hub = await openHub(f.init);
    let sa = hub.settingsAssistant;
    const before = hub.getSettingsView();

    await sa.send("page", { ...appCtx, module: "workers" }, "wo");
    await settledText(hub, "workers");
    expect([namesOut[0]!.includes("kulo_appearance_read"), namesOut[0]!.includes("kulo_appearance_propose")]).toEqual([false, false]);
    await expect(sa.readAppearanceCustomization()).rejects.toThrow("回到发起配置");
    await expect(sa.proposeAppearanceCustomization(P.validateAppearanceCustomization(appCfg), "xp")).rejects.toThrow("回到发起配置");

    sa.updateContext({ ...appCtx, hasUnsavedChanges: true });
    await sa.send("dirty", { ...appCtx, hasUnsavedChanges: true }, "dp");
    expect((await settledText(hub, "ready")).actions).toEqual([]);
    expect(resJson(trace[2]!)).toContain("未保存修改");
    await expect(sa.configurationContext("appearance")).rejects.toThrow("未保存修改");
    sa.updateContext({ ...appCtx, module: "models" });
    await expect(sa.configurationContext("appearance")).rejects.toThrow("回到发起配置");

    sa.updateContext(appCtx);
    await sa.newConversation((await snap(hub)).topicId, "n1");
    await sa.send("prop", appCtx, "ap");
    const s1 = await settledText(hub, "ready");
    expect(toolNames(trace[3]!)).toEqual(expect.arrayContaining(["kulo_settings_read", "kulo_appearance_propose"]));
    expect(resJson(trace[4]!)).toContain("原字体");
    const act = s1.actions[0]!;
    expect(act).toMatchObject({
      kind: "appearance-customization", clientId: appCtx.clientId, status: "pending", requiresConfirmation: true, canUndo: false,
      customization: { name: appCfg.name, useDefaultColors: true, fonts: { ui: "Arial", chat: "Georgia", code: "Menlo" } }, previousCustomization: initApp,
    });
    expect(hub.getSettingsView()).toEqual(before);
    await expect(sa.decide(act.id, "client-applied", "other")).rejects.toThrow("另一台浏览器");
    await sa.decide(act.id, "confirm", appCtx.clientId);
    expect((await snap(hub)).actions[0]?.status).toBe("pending");
    await sa.decide(act.id, "client-applied", appCtx.clientId);
    expect((await snap(hub)).actions[0]).toMatchObject({ status: "applied", canUndo: true });
    await sa.decide(act.id, "undo", appCtx.clientId);
    expect((await snap(hub)).actions[0]).toMatchObject({ status: "undone", canUndo: false });

    await sa.newConversation(s1.topicId, "n2");
    await sa.send("prop2", appCtx, "rp");
    const s2 = await settledText(hub, "ready");
    const act2 = s2.actions[0]!;
    await hub.close();
    hub = await openHub(f.init);
    sa = hub.settingsAssistant;
    expect((await snap(hub)).actions[0]).toEqual(act2);
    await expect(sa.decide(act2.id, "client-applied", appCtx.clientId)).rejects.toThrow("原窗口尚未连接");
    sa.updateContext(appCtx);
    await sa.decide(act2.id, "reject", appCtx.clientId);
    expect((await snap(hub)).actions[0]).toMatchObject({ status: "rejected", canUndo: false });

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
    expect(rec2.actions[0]).toMatchObject({
      kind: "appearance-customization", customization: act2.customization, historical: true, requiresConfirmation: false, canUndo: false,
    });
    await expect(sa.decide(rec2.actions[0]!.id, "client-applied", appCtx.clientId)).rejects.toThrow("历史回执仅供查看");
  });
});

const DAY = 86_400_000;
const RETRY = 15 * 60_000;
const [ID_F, REL_F, REL_H, PROP_TOOL] = ["identity-agreement.md", "relationship.md", "# 协作关系\n", "kulo_identity_propose"] as const;
const REL_API = `/api/identity/file?file=${REL_F}`;
const str = (v: unknown) => JSON.stringify(v);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const rejS = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });
const rs = (s: P.PersonalitySnapshot) => s.relationshipStatus;
const writeAsst = async (hub: KuloHub, msg: AssistantMessage) =>
  (await hub.rootConversation.submit({ type: "write", entry: { kind: AssistantEntry.kind, model: [msg] } }, BG)).wait(BG);

type ReviewResult = { content: string | null; summary?: string; defer?: boolean };

async function unitFx(opts: {
  dir?: string; dbPath?: string; now?: number; content?: string; due?: boolean; noCollect?: boolean;
  canReview?: () => Promise<boolean>;
  review?: (i: { current: string; updates: string; signal: AbortSignal }) => Promise<ReviewResult>;
} = {}) {
  const dir = opts.dir ?? useTempDir("kulo-pers-");
  const storage = opts.dbPath ? await openNodeSqliteStorage(opts.dbPath) : new MemoryStorage();
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, BG);
  const closeHarness = autoCleanup(() => harness.close(BG));
  const files = new KuloIdentityFiles(() => ({ directory: dir, directoryRevision: 1 }));
  let now = opts.now ?? Date.parse("2026-11-16T00:00:00Z");
  let input = opts.content ?? "用户明确说明：希望称呼为阿卡。";
  let reviews = 0;
  const cursors: number[] = [];
  const make = () => {
    const p = new KuloPersonality({
      harness, identityFiles: files, now: () => now, canReviewRelationship: opts.canReview,
      collectRelationshipInput: async (since) => {
        if (opts.noCollect) throw new Error("no collect");
        cursors.push(since);
        return { cursor: now, content: input };
      },
      reviewRelationship: async (req) => {
        reviews++;
        return opts.review?.(req) ?? { content: `${REL_H}称呼：阿卡。`, summary: "更新" };
      },
    });
    registerCleanup(() => p.close());
    return p;
  };
  const p = make();
  const enable = async (over?: Partial<P.PersonalitySettings["relationshipUpdate"]>) => {
    const s = await p.snapshot();
    return p.updateSettings(s.revision, { ...s.settings, relationshipUpdate: { ...s.settings.relationshipUpdate, enabled: true, ...over } });
  };
  const doc = () => harness.snapshot(PersonalityDoc, BG);
  const rel = () => files.read(REL_F);
  const chk = async () => rs(await p.checkRelationship());
  const saveId = (expected: string, content: string, summary = "s") =>
    files.save({ file: ID_F, expected, content, summary, dualSignConfirmed: true });
  const patchDoc = (fn: (st: PersonalityDoc) => void) => harness.commit(async (tx) => fn(await tx.doc(PersonalityDoc)), BG);
  const setPending = async (id: string, rev: number, content = `${REL_H}恢复。`, bump = false) => {
    const expected = (await rel()).version;
    await patchDoc((st) => {
      if (bump) st.revision++;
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
  localEnv?: boolean;
  reply?: (ctx: TranscriptContext) => ReturnType<typeof txt> | Promise<ReturnType<typeof txt>>;
} = {}) {
  const reqs: TranscriptContext[] = [];
  const f = await createHubFixture({
    http: true, prefix: "kulo-ph-", modelId: "pers-main", enableLocalEnv: opts.localEnv !== false,
    respond: async (ctx) => {
      reqs.push(JSON.parse(str(ctx)) as TranscriptContext);
      return (await opts.reply?.(ctx)) ?? txt("已收到。");
    },
  });
  return { ...f, api: f.api!, reqs };
}

describe("KuloPersonality unit & durability", () => {
  it("validates files, presets, backups, concurrent proposal race & corrupt/oversized files", async () => {
    const f = await unitFx();
    await f.chk();
    expect(f.reviews()).toBe(0);
    for (const d of [1.5, 366]) await rejS(f.enable({ intervalDays: d }), 400);

    eq((await f.files.list()).files.map((e) => e.file), [ID_F, REL_F]);
    for (const rm of ["identity.md", "principles.md", "focus.md"]) await rejS(f.files.read(rm), 400);
    const id0 = await f.p.readIdentity();
    eq([id0.file, id0.exists, id0.content.includes("Identity Agreement")], [ID_F, false, true]);
    const s1 = await f.saveId(id0.version, "新身份。");
    expect((await f.p.context()).identityAgreement).toBe("新身份。");
    const s2 = await f.saveId(s1.version, "第二版。", "s2");
    expect((await f.files.readBackup(ID_F, s2.backupId)).content).toBe("新身份。");
    await f.files.rollback({ file: ID_F, expected: s2.version, backupId: s2.backupId, summary: "r", dualSignConfirmed: true });
    expect((await f.p.context()).identityAgreement).toBe("新身份。");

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
    writeFile(path.join(bDir, ID_F), Buffer.from([0xff]));
    await rejS(bFiles.read(ID_F), 503);
    writeFile(path.join(bDir, ID_F), "a".repeat(65_537));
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
    expect(m.reviews()).toBe(1);

    const cStart = deferred();
    const cGate = deferred<boolean>();
    const cl = await unitFx({
      due: true,
      canReview: async () => {
        cStart.resolve();
        return cGate.promise;
      },
    });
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
    expect(df.reviews()).toBe(1);
    df.setNow(post.nextRunAt!);
    eq([(await df.chk()).lastResult, df.cursors, (await df.doc())?.sourceCursor], ["updated", [0, 0], df.now()]);

    for (const kind of ["busy", "user-edit", "disable"] as const) {
      let ready = true;
      const st = deferred();
      const done = deferred<ReviewResult>();
      const f = await unitFx({
        due: true, canReview: async () => ready,
        review: async () => {
          st.resolve();
          return done.promise;
        },
      });
      const job = f.chk();
      await st.promise;
      if (kind === "busy") ready = false;
      else if (kind === "user-edit") await f.p.saveRelationship({ expected: (await f.rel()).version, content: "称呼小李。", summary: "u" });
      else {
        const cur = f.enabled!;
        await f.p.updateSettings(cur.revision, { ...cur.settings, relationshipUpdate: { ...cur.settings.relationshipUpdate, enabled: false } });
      }
      done.resolve({ content: "旧结论", summary: "s" });
      const out = await job;
      if (kind === "busy") eq([out.nextRunAt, (await f.rel()).exists, (await f.doc())?.pendingUpdate], [f.now() + RETRY, false, null]);
      else if (kind === "user-edit") {
        eq([out.lastResult, out.lastError?.includes("用户已修改"), (await f.rel()).content.includes("小李"), (await f.doc())?.sourceCursor], ["skipped", true, true, 0]);
      } else eq([(await f.rel()).exists, rs(await f.p.snapshot()).nextRunAt], [false, null]);
    }

    let rcReady = true;
    const rc = await unitFx({ due: true, canReview: async () => rcReady });
    const rcOrig = rc.files.read.bind(rc.files);
    let reads = 0;
    rc.files.read = async (file) => {
      const cur = await rcOrig(file);
      if (file === REL_F && ++reads === 2) rcReady = false;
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

    const er = await unitFx({ due: true, review: async () => { throw new Error("当前主模型不可用。"); } });
    mo(await er.chk(), { lastResult: "error", lastError: "当前主模型不可用。", nextRunAt: er.now() + DAY });
    eq([(await er.rel()).exists, (await er.doc())?.sourceCursor], [false, 0]);
  });

  it("recovers pending decisions across SQLite reopen & migrates legacy fixed-clock schedules", async () => {
    let ready = false;
    const pr = await unitFx({ canReview: async () => ready });
    await pr.setPending("fut", (await pr.enable()).revision);
    const pr2 = pr.make();
    await pr2.checkRelationship();
    expect((await pr.rel()).exists).toBe(false);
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
    const dbPath = path.join(sqlDir, "state.sqlite");
    const idDir = path.join(sqlDir, "id");
    fs.mkdirSync(idDir);
    const f1 = await unitFx({ dir: idDir, dbPath, due: true });
    await f1.setPending("sql", f1.enabled!.revision, `${REL_H}已完成主模型回顾。`);
    const dueNow = f1.now();
    await f1.p.close();
    await f1.closeHarness();
    const f2 = await unitFx({ dir: idDir, dbPath, now: dueNow, noCollect: true, review: async () => { throw new Error("no review"); } });
    eq([(await f2.chk()).lastResult, (await f2.rel()).content.includes("已完成主模型回顾"), (await f2.doc())?.sourceCursor], ["updated", true, dueNow]);

    const t0 = Date.parse("2026-03-07T12:34:56Z");
    eq([nextRelationshipRun(t0, { enabled: true, intervalDays: 1 }), nextRelationshipRun(t0, { enabled: true, intervalDays: 3 })], [t0 + DAY, t0 + 3 * DAY]);

    const lg = await unitFx();
    const lgEn = await lg.enable();
    const setLegacy = (nextRunAt: number, lastCheckedAt: number | null = null, time = "03:00") =>
      lg.patchDoc((st) => {
        Object.assign(st.settings.relationshipUpdate, { time, timeZone: "Asia/Shanghai" });
        st.relationshipStatus.lastCheckedAt = lastCheckedAt;
        st.relationshipStatus.nextRunAt = nextRunAt;
      });
    const chk = lg.now() - 4 * 3_600_000;
    await setLegacy(lg.now() + 23 * 3_600_000, chk);
    const mig = await lg.p.snapshot();
    const ruDoc = (await lg.doc())!.settings.relationshipUpdate;
    eq([mig.revision, rs(mig).nextRunAt, Object.hasOwn(ruDoc, "time"), Object.hasOwn(ruDoc, "timeZone")], [lgEn.revision + 1, chk + DAY, false, false]);
    expect((await lg.p.snapshot()).revision).toBe(mig.revision);
    for (const [nr, time, exp] of [[lg.now() - 60_000, "bad", lg.now() - 60_000], [lg.now() + 60_000, "03:00", lg.now() + DAY]] as const) {
      await setLegacy(nr, null, time);
      expect(rs(await lg.p.snapshot()).nextRunAt).toBe(exp);
    }
  });
});

describe("personality HTTP, main-model review, tool boundary & usage", () => {
  it("exposes settings CAS, proposals, relationship routes, recent-work & usage stats", async () => {
    const proposed = "# 身份约定\n自然直接。";
    const f = await httpFx({
      reply: (ctx) => {
        if (ctx.messages.some((m) => m.role === "toolResult" && m.toolName === PROP_TOOL)) return txt("请审阅。");
        if (!collectContextTools(ctx).has(PROP_TOOL)) return call("tool_search", { query: PROP_TOOL, limit: 3 });
        return call(PROP_TOOL, { content: proposed, summary: "调整表达" });
      },
    });
    const get = <T>(p: string, tok?: string | null) => f.api.get<T>(`/api/personality${p}`, tok === undefined ? {} : { token: tok });
    const post = <T>(p: string, body?: unknown) => f.api.post<T>(`/api/personality${p}`, body);
    const pSnap = async () => (await get<P.PersonalitySnapshot>("")).data;
    const setReq = (s: P.PersonalitySnapshot, x: Record<string, unknown> = {}) =>
      post<P.PersonalitySnapshot>("/settings", { expectedRevision: s.revision, ...s.settings, ...x });

    for (const u of [
      { provider: "provider-a", input: 10, cacheRead: 60, cacheWrite: 30, output: 5 },
      { provider: "provider-b", input: 20, cacheRead: 10, cacheWrite: 70, output: 2 },
    ]) {
      const total = u.input + u.cacheRead + u.cacheWrite + u.output;
      await writeAsst(f.hub, {
        ...txt("样本"), provider: u.provider, model: "same-model-name", timestamp: Date.now(),
        usage: { ...u, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
    }
    const usage = (await f.api.get<P.UsageStatsView>("/api/usage?range=today")).data;
    mo(usage, { totalTokens: 207, turns: 2 });
    expect(usage.cacheHitRate).toBeCloseTo(0.35);
    mo(usage.models.find((m) => m.provider === "provider-a"), { inputTokens: 100, cacheHitRate: 0.6, totalTokens: 105 });
    mo(usage.models.find((m) => m.provider === "provider-b"), { inputTokens: 100, cacheHitRate: 0.1, totalTokens: 102 });

    expect((await get("", null)).status).toBe(401);
    const init = await pSnap();
    mo(init.settings, { relationshipUpdate: { enabled: false, intervalDays: 1 }, recentWorkEnabled: true });
    expect((await setReq(init, { relationshipUpdate: { enabled: true, intervalDays: 0 } })).status).toBe(400);
    const ch = await setReq(init, { relationshipUpdate: { enabled: true, intervalDays: 1 } });
    eq([ch.status, typeof rs(ch.data).nextRunAt, (await setReq(init)).status], [200, "number", 409]);

    const id0 = (await get<P.IdentityRead>("/identity")).data;
    await sendAndWait(f.hub, "提出身份调整建议。");
    const pend = (await pSnap()).identityProposal!;
    mo(pend, { content: proposed, summary: "调整表达", expected: id0.version });
    expect(fs.existsSync(path.join(f.identityDir, ID_F))).toBe(false);
    const pay = { file: ID_F, content: pend.content, expected: pend.expected, summary: pend.summary };
    const idSave = (body: object) => f.api.post<P.IdentitySaved>("/api/identity/save", body);
    expect((await idSave(pay)).status).toBe(400);
    const saved = await idSave({ ...pay, dualSignConfirmed: true });
    eq([saved.status, Boolean(saved.data.backupId), (await get<P.IdentityRead>("/identity")).data.content], [200, true, proposed]);
    eq([
      (await idSave({ ...pay, content: "过期", dualSignConfirmed: true })).status,
      (await post("/identity/dismiss", { id: pend.id })).status,
      (await pSnap()).identityProposal,
    ], [409, 200, null]);

    const rel0 = (await f.api.get<P.IdentityRead>(REL_API)).data;
    const postRel = (p: string, body: object) => post<P.IdentitySaved>(`/relationship${p}`, body);
    expect((await postRel("", { file: ID_F, expected: id0.version, content: "bad", summary: "s" })).status).toBe(400);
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
    const f = await httpFx({
      localEnv: true,
      reply: (ctx) => {
        if (collectContextTools(ctx).has("kulo_dispatch")) {
          return ctx.messages.some((m) => m.role === "toolResult")
            ? txt("已安排。")
            : call("kulo_dispatch", { command_id: "p-wc", title: "边界", goal: "汇报", scope: "只读" });
        }
        return reportTurn("完成");
      },
    });
    await f.hub.sendUserMessage("检查 Worker 边界。");
    await waitFor(async () => (await f.hub.getBoardSnapshot()).tickets[0]?.status === "ready");
    const wrkReq = f.reqs.find((r) => collectContextTools(r).has("kulo_report"))!;
    const pTools = [PROP_TOOL, "kulo_relationship_update", "kulo_identity_read"];
    eq((await f.hub.rootConversation.agent(BG)).deferred.map((t) => t.name), expect.arrayContaining(pTools.slice(0, 2)));
    const st = (await f.hub.harness.snapshot(KuloStateDoc, BG))!;
    const wConv = (await f.hub.harness.conversation(Object.values(st.tickets)[0]!.workerConversationId as never, BG))!;
    const wCall = (await wConv.agent(BG)).callable.map((t) => t.name);
    for (const n of pTools) eq([collectContextTools(wrkReq).has(n), wCall.includes(n)], [false, false]);
    expect(str(wrkReq)).not.toContain("kulo_relationship");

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
        if (str(ctx.messages).includes("You maintain Kulo's Working Relationship file")) {
          reviews.push(JSON.parse(str(ctx)) as TranscriptContext);
          return txt(str(replies[mode]));
        }
        if (holdChat) await gate.promise;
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
    const uPrompt = str(reviews[0]!.messages.find((m) => m.role === "user"));
    for (const tok of ["currentActivity", "foregroundBusy", "No active or recent tickets in scope"]) expect(uPrompt).toContain(tok);

    mode = "update";
    const upd = await chk();
    eq([upd.lastResult, str(reviews[1]).includes("EVIDENCE_FOR_LATER"), (await r.api.get<P.IdentityRead>(REL_API)).data.content.includes("小陈"), (await chk()).lastResult], ["updated", true, true, "skipped"]);

    mode = "unchanged";
    await writeAsst(r.hub, { ...txt("LATE_ASSISTANT_EVIDENCE"), timestamp: upd.lastCheckedAt! - 60_000 });
    eq([(await chk()).lastResult, str(reviews[2]).includes("LATE_ASSISTANT_EVIDENCE"), (await chk()).lastResult], ["unchanged", true, "skipped"]);
  });
});
