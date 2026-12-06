import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall,
  type FauxResponseFactory, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { defineEntry, type ConversationId } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloHub, KuloStateDoc, startKuloHubServer } from "@kulo/hub";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { HUB_TEST_ADMIN_TOKEN, withHubTestAuth } from "./helpers/hub-auth.js";
import { collectContextTools, contentText } from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const ctx: P.SettingsAssistantContext = {
  module: "workers", hasUnsavedChanges: false, appearance: "light", clientId: "flow-test-client",
};
const initApp = P.validateAppearanceCustomization({ name: "原字体", fonts: { ui: "Arial" } });
const appCtx: P.SettingsAssistantContext = {
  module: "appearance", appearance: "dark", appearanceCustomization: initApp,
  hasUnsavedChanges: false, clientId: "appearance-owner",
};
const appCfg = { name: "阅读方案", fonts: { chat: "Georgia", code: "Menlo" } };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=", "base64");
const txt = (s: string) => fauxAssistantMessage([fauxText(s)]);
const call = (n: string, a: Record<string, unknown>) => fauxAssistantMessage([fauxToolCall(n, a)], { stopReason: "toolUse" });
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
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
const until = (check: () => boolean | Promise<boolean>) =>
  vi.waitFor(async () => expect(await check()).toBe(true), { timeout: 8_000, interval: 20 });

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
