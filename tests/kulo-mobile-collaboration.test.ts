import { ServerResponse, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { MemoryPreferencesView, TopicSummary } from "@kulo/protocol";
import type { HubHttpRouteContext } from "../packages/hub/src/http/context.js";
import { handleDataRoutes } from "../packages/hub/src/http/data-routes.js";
import { registerCleanup } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { sendAndWait, waitForTopicSettled } from "./helpers/hub-harness.js";

const base = "/api/collaboration";
const members = base + "/members";
const topics = base + "/topics";
const edit = (topic: TopicSummary) => ({ id: topic.id, revision: topic.collaboration!.revision });
const hostActions = ["status", "backup", "restore/verify", "restore/commit", "restore/cancel", "key/start", "key/confirm", "key/cancel"];

it.each([
  { kind: "phone or watch", isMobilePrincipal: true, hasSecureOwnerTransport: false },
  { kind: "SSH node", isSshPrincipal: true, hasSecureOwnerTransport: false },
  { kind: "insecure connection", hasSecureOwnerTransport: false },
])("denies every data protection operation for a $kind", async (access) => {
  const req = new IncomingMessage(new Socket());
  try {
    for (const action of hostActions) {
      const pathname = "/api/data/" + action;
      req.method = action === "status" ? "GET" : "POST";
      const ctx = {
        req, res: new ServerResponse(req), pathname, parsedUrl: new URL(pathname, "https://desktop.invalid/"),
        authority: { principalId: "peer", isHubLocalDisplay: false, ...access },
      } as HubHttpRouteContext;
      await expect(handleDataRoutes(ctx)).rejects.toMatchObject({ status: 403, code: "data_forbidden" });
    }
  } finally { req.socket.destroy(); }
});

describe.skipIf(!hasWatchTestConnector)("paired phone collaboration", () => {
  it("keeps literal @ text separate from a chosen addressee across iOS and Android sends, retries and snapshots", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const a = await f.hub.collaboration.saveAgent({ name: "Astra", instructions: "", memory: "" });
    const group = await f.hub.collaboration.saveTopic({ title: "Review", members: ["kulo", a.id] });
    const router = vi.spyOn(f.hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue(JSON.stringify({ ids: ["kulo"] }));
    const content = "📩 后面没有再@你了。@Astra 和 @Astra";
    const selected = [{ id: a.id, name: a.name, start: content.lastIndexOf("@"), end: content.length }];
    const android = await f.pairAndroid();
    const command = (body: object, token: string) => f.request("/api/client/commands", "POST", body, token);
    for (const [sourceDeviceKind, origin, peer] of [["ios", f.phone, android], ["android", android, f.phone]] as const) {
      for (const kind of ["private", "typed", "picked"] as const) {
        const topicId = kind === "private" ? "root" : group.id;
        const requestId = sourceDeviceKind + "-" + kind;
        const message = { type: "chat.send", topicId, requestId, content,
          expectedWorkspaceRevision: topicId === group.id ? group.collaboration!.revision : undefined,
          workspaceMentions: kind === "picked" ? selected : undefined };
        const submitted = await command(message, origin.clientToken);
        expect(submitted.status, JSON.parse(submitted.data).code).toBe(200);
        const replay = await command(message, origin.clientToken);
        expect(JSON.parse(replay.data).ack).toMatchObject({ deduplicated: true });
        if (kind === "typed") {
          const changed = await command({ ...message, workspaceMentions: selected }, origin.clientToken);
          expect(JSON.parse(changed.data).code).toBe("request_intent_conflict");
        }
        await waitForTopicSettled(f.hub, topicId, v => v.messages.at(-2)?.requestId === requestId && v.messages.at(-1)?.role === "assistant");
        const sync = await command({ type: "topic.select", topicId, requestId: "sync-" + requestId }, peer.clientToken);
        const rows = JSON.parse(sync.data).snapshot.messages;
        expect(rows.at(-2)).toMatchObject({ role: "user", requestId, sourceDeviceKind, text: content });
        expect(rows.at(-2).workspaceMentions).toEqual(message.workspaceMentions);
        if (topicId === group.id) expect(rows.at(-1).author.id).toBe(kind === "picked" ? a.id : "kulo");
      }
    }
    expect(router.mock.calls.filter(([q]) => q.diagnosticPurpose === "group_routing")).toHaveLength(2);
  }, 20_000);

  it("honors a phone's forget request on the second reader, the next model request and pending shares", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const { hub } = f, phone = f.phone.clientToken, android = (await f.pairAndroid()).clientToken;
    const value = "导出格式用白纸版";
    const prefs = "/api/builtin-memory/preferences";
    const settings = async (token: string): Promise<MemoryPreferencesView> => {
      const read = await f.request(prefs, "GET", undefined, token);
      expect(read.status).toBe(200);
      return JSON.parse(read.data);
    };
    const source = await hub.createTopic("手册"), recipient = await hub.createTopic("下周的文稿");
    await sendAndWait(hub, "记住" + value, { topicId: source.id });
    await waitForTopicSettled(hub, source.id);
    const current = await settings(phone);
    expect(current.entries).toMatchObject([{ text: value }]);
    expect((await settings(android)).entries).toEqual(current.entries);
    const prompts: string[] = [];
    const ask = async () => {
      f.provider.setResponses([ctx => {
        prompts.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage([fauxText("还需确认。")]);
      }]);
      await sendAndWait(hub, "以后用哪种格式？", { topicId: recipient.id });
      await waitForTopicSettled(hub, recipient.id);
    };
    await ask();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("白纸版");
    const history = hub.memoryRuntime.builtinMemory.history;
    await history.drain();
    const search = () => history.search(recipient.conversationId, { query: value, scope: "personal" });
    const ref = (await search()).matches[0]!.ref;
    const quote = (token: string) => f.request("/api/builtin-memory/history/read", "POST", { ref, topicId: recipient.id }, token);
    for (const reader of [phone, android]) {
      const result = await quote(reader);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.data).text).toContain(value);
    }
    const svc = hub.collaboration.discussions;
    const evolver = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    const topicId = (await hub.collaboration.saveAgent({ ...evolver, enabled: true })).topicId;
    const excerpt = "可以对比两种排版，先试试" + value + "。";
    f.provider.setResponses([() => fauxAssistantMessage([fauxText(excerpt)])]);
    await sendAndWait(hub, "先提出建议", { topicId });
    const proposal = await waitForTopicSettled(hub, topicId, v => v.messages.some(m => m.text === excerpt));
    const messageId = proposal.messages.find(m => m.text === excerpt)!.id;
    const input = { topicId, messageId, excerpt, newTitle: "排版讨论" };
    const pending = await svc.preview("owner", input);
    const forget = await f.request(prefs, "POST", { action: "forget", id: current.entries[0]!.id, confirm: true,
      expectedRevision: current.revision }, phone);
    expect(forget.status).toBe(200);
    for (const reader of [android, phone]) {
      const denied = await quote(reader);
      expect(denied.status).toBe(403);
      expect(denied.data).not.toContain(value);
      expect((await settings(reader)).entries).toEqual([]);
    }
    await expect(svc.publish("owner", pending.id)).rejects.toMatchObject({ status: 403 });
    await expect(svc.preview("owner", input)).rejects.toMatchObject({ status: 403 });
    await ask();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).not.toContain("白纸版");
    await history.drain();
    expect((await search()).matches).toEqual([]);
    expect((await settings(android)).entries).toEqual([]);
    expect((await hub.listTopics()).some(t => t.title === input.newTitle)).toBe(false);
  }, 15_000);

  it("continues an earlier question once across paired iOS and Android sockets and a replay", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const resumed = vi.fn(() => fauxAssistantMessage([fauxText("Original answer")]));
    f.provider.setResponses([
      () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "private test failure" }),
      () => fauxAssistantMessage([fauxText("Later answer")]), resumed, resumed,
    ]);
    const connect = (p: typeof f.phone) => connectHubWs(f.origin + "/ws/client", p.clientToken, p.spkiSHA256);
    const clients = await Promise.all([connect(f.phone), connect(await f.pairAndroid())] as const);
    const [ios, android] = clients;
    const [first] = await Promise.all(clients.map(c => c.waitType("hub.snapshot")));
    const turn = { topicId: "root", expectedConversationId: first!.activeConversationId };
    ios.send({ ...turn, type: "chat.send", requestId: "first", content: "Original question" });
    await waitForTopicSettled(f.hub, "root", v => !!v.live.runFailure);
    android.send({ ...turn, type: "chat.send", requestId: "next", content: "Later question" });
    await waitForTopicSettled(f.hub, "root", v => v.messages.some(m => m.text === "Later answer"));
    const commands = await Promise.all(clients.map(async (client, i) => {
      client.send({ type: "state.sync" });
      const snap = await client.waitType("hub.snapshot", s => s.messages.some(m => m.text === "Later answer") && !s.live.busy, 4000);
      expect(snap.capabilities).toContain("targeted-retry-v1");
      const note = snap.messages.find(m => m.meta?.retryable);
      expect(note?.meta?.sourceMessageId).toEqual(snap.messages.find(m => m.text === "Original question")?.id);
      return { ...turn, type: "chat.retry" as const, requestId: "resume-" + i,
        retryOf: { sourceMessageId: Number(note!.meta!.sourceMessageId), failureTaskId: Number(note!.meta!.failureTaskId) } };
    }));
    expect(commands[0]!.retryOf).toEqual(commands[1]!.retryOf);
    clients.forEach((client, i) => client.send(commands[i]!));
    await Promise.all(clients.map((client, i) => client.waitType("hub.ack", a => a.requestId === commands[i]!.requestId, 4000)));
    // Reconnect with the original pending request as if its receipt never arrived.
    await ios.close();
    const reconnected = await connect(f.phone);
    await reconnected.waitType("hub.snapshot");
    reconnected.send(commands[0]!);
    expect((await reconnected.waitType("hub.ack", a => a.requestId === commands[0]!.requestId)).deduplicated).toBe(true);
    await waitForTopicSettled(f.hub, "root", v => v.messages.some(m => m.text === "Original answer"));
    for (const client of [reconnected, android]) {
      client.send({ type: "state.sync" });
      const final = await client.waitType("hub.snapshot", s => !s.live.busy && s.messages.some(m => m.text === "Original answer"), 4000);
      expect(final.messages.filter(m => m.role === "assistant").map(m => m.text)).toEqual(["Later answer", "Original answer"]);
      expect(final.messages.find(m => m.text === "Original answer")?.replyTo?.messageId).toBe(commands[0]!.retryOf.sourceMessageId);
      expect(final.messages.some(m => m.meta?.retryable)).toBe(false);
    }
    expect(resumed).toHaveBeenCalledOnce();
  });

  it("refreshes the subconscious projection on both phone platforms without granting desktop rights", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const phone = f.phone.clientToken, android = (await f.pairAndroid()).clientToken;
    const path = "/api/assistant/background-model";
    const read = async (token: string) => {
      const response = await f.request("/api/assistant", "GET", undefined, token);
      expect(response.status).toBe(200);
      const view = JSON.parse(response.data);
      expect(view.canManageHub).toBe(false);
      expect(view).not.toHaveProperty("subconsciousModel");
      return view.backgroundModel;
    };
    const before = await read(phone);
    expect(before).toMatchObject({ selection: "follow", legacyEditable: false });
    expect(await read(android)).toEqual(before);
    vi.spyOn(f.hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    const { primaryRevision, managed, consent, ...model } = (await f.hub.collaboration.backgroundSettings(await f.hub.ambientModel.status())).subconsciousModel!;
    const change = { id: "kulo", revision: primaryRevision, subconsciousModel: { ...model, consent: "grant",
      assistant: { defaultProvider: "openai", defaultModel: "watch-test", thinkingLevel: "off" } } };
    for (const token of [phone, android]) {
      expect((await f.request("/api/collaboration/agents", "POST", change, token)).status).toBe(403);
      expect((await f.request(path, "GET", undefined, token)).status).toBe(403);
    }
    expect((await f.admin("/api/collaboration/agents", "POST", change)).status).toBe(200);
    for (const token of [android, phone]) {
      const next = await read(token);
      expect(next).toMatchObject({ selection: "fixed", selectedModelId: "watch-test", thinkingLevel: "off", running: true });
      expect(next.revision).toBeGreaterThan(before.revision);
      expect((await f.request(path, "POST", { mode: "off", expectedRevision: next.revision }, token)).status).toBe(403);
      expect((await read(token)).revision).toBe(next.revision);
    }
  });

  it("lets paired phones resume tasks and update display and archive preferences without changing host trust", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const executor = () => f.hub.getSettingsView().blocks.executor;
    const seed = { ...executor().value, paused: true, maxConcurrentWorkers: 7, watchdogMinutes: 11, executionTrustMode: "sandboxed" as const };
    await f.hub.updateSettingsBlock("executor", executor().revision, seed);
    const save = async (token: string, patch: Partial<typeof seed> | { executionTrustMode: "trusted" }) => {
      const { revision, value } = executor();
      return (await f.request("/api/settings/executor", "POST", { expectedRevision: revision, value: { ...value, ...patch } }, token)).status;
    };
    const phone = f.phone.clientToken, tablet = (await f.pairAndroid()).clientToken;
    expect(await save(phone, { completedTaskDisplayHours: null })).toBe(200);
    expect(executor().value.paused).toBe(true);
    expect(await save(tablet, { autoArchiveDays: 12 })).toBe(200);
    expect(await save(phone, { paused: false })).toBe(200);
    for (const token of [phone, tablet]) expect(await save(token, { executionTrustMode: "trusted" })).toBe(403);
    expect(executor().value).toMatchObject({ ...seed, completedTaskDisplayHours: null, autoArchiveDays: 12, paused: false });
  });

  it("lets a Watch talk to a direct Agent and an existing group without picking a model or managing members", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const a = await f.hub.collaboration.saveAgent({ name: "Coder", instructions: "", memory: "", assistant: null });
    const group = await f.hub.collaboration.saveTopic({ title: "Review", members: ["kulo", a.id] });
    vi.spyOn(f.hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue(JSON.stringify({ ids: [a.id] }));
    const command = async (body: object) => {
      const response = await f.request("/api/client/commands", "POST", body);
      expect(response.status, JSON.parse(response.data).code).toBe(200);
      return JSON.parse(response.data);
    };
    for (const topicId of [a.topicId, group.id]) {
      const { snapshot } = await command({ type: "topic.select", topicId, requestId: "select-" + topicId });
      expect(snapshot.activeTopicId).toBe(topicId);
      const requestId = "watch-" + topicId;
      await command({ type: "chat.send", topicId, requestId, content: "@Kulo check the layout",
        expectedConversationId: snapshot.activeConversationId });
      await vi.waitFor(async () => {
        const view = await f.hub.getTopicView(topicId);
        expect(view.messages).toContainEqual(expect.objectContaining({ role: "user", sourceDeviceKind: "watchos", requestId }));
        expect(view.messages.find(m => m.requestId === requestId)?.workspaceMentions).toBeUndefined();
        expect(view.messages).toContainEqual(expect.objectContaining({
          role: "assistant", author: expect.objectContaining({ id: a.id, name: "Coder" }),
        }));
      }, { timeout: 8_000 });
    }
    expect((await f.request(topics, "POST", { ...edit(group), members: ["kulo"] })).status).toBe(403);
  });

  it("shares only public identities, supports group and item edits, and rejects stale or excessive edits", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const phone = f.phone.clientToken;
    const tablet = (await f.pairAndroid()).clientToken;
    for (const token of [phone, tablet, f.watch.clientToken]) {
      for (const action of hostActions) {
        const method = action === "status" ? "GET" : "POST";
        const response = await f.request("/api/data/" + action, method, undefined, token);
        expect(response.status, action).toBe(403);
      }
    }
    const a = await f.hub.collaboration.saveAgent({
      name: "Coder", avatar: "gameboy-bot", instructions: "private identity", memory: "private memory", assistant: null,
    });
    const post = async (body: object, token = phone) => {
      const r = await f.request(topics, "POST", body, token);
      expect(r.status).toBe(200);
      return JSON.parse(r.data) as TopicSummary;
    };
    const initialEvolver = (await f.hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    expect(initialEvolver).toMatchObject({ enabled: false, avatar: "programmer" });
    expect(JSON.parse((await f.request(members, "GET", undefined, phone)).data).map((m: { id: string }) => m.id))
      .toEqual(["kulo", "orchestrator", a.id]);
    expect((await f.request(topics, "POST", { title: "Disabled", members: [initialEvolver.id] }, phone)).status).toBe(409);
    const evolver = await f.hub.collaboration.saveAgent({ ...initialEvolver, enabled: true });
    for (const token of [phone, tablet]) {
      const roster = await f.request(members, "GET", undefined, token);
      expect(roster.status).toBe(200);
      expect(JSON.parse(roster.data)).toEqual([
        expect.objectContaining({ id: "kulo", systemRole: "kulo" }),
        { id: "orchestrator", name: "Orchestrator", avatar: "owl", systemRole: "orchestrator" },
        { id: "evolver", name: "Evolver", avatar: "programmer", systemRole: "evolver" },
        { id: a.id, name: "Coder", avatar: "gameboy-bot" },
      ]);
      expect(roster.data).not.toMatch(/instructions|memory|assistant|private|revision|topicId/);
      for (const path of ["/agents", "/preferences"]) {
        expect((await f.request(base + path, "GET", undefined, token)).status).toBe(403);
        expect((await f.request(base + path, "POST", {}, token)).status).toBe(403);
      }
      const direct = JSON.parse((await f.request("/api/topics", "GET", undefined, token)).data).items
        .find((t: TopicSummary) => t.id === a.topicId);
      expect(direct.collaboration).toMatchObject({ kind: "direct", avatar: "gameboy-bot", members: [a.id] });
    }
    await f.hub.collaboration.saveAgent({ ...evolver, enabled: false });
    const hidden = await f.request(members, "GET", undefined, phone);
    expect(JSON.parse(hidden.data).map((a: { id: string }) => a.id)).toEqual(["kulo", "orchestrator", a.id]);
    expect((await f.request(topics, "POST", { title: "Bypass", members: [evolver.id] }, phone)).status).toBe(409);
    const group = await post({ title: "Kulo", members: ["kulo", a.id] });
    expect(group.collaboration).toMatchObject({ kind: "topic", members: ["kulo", a.id] });
    const item = await post({ title: "Mobile", parentId: group.id }, tablet);
    expect(item.collaboration).toMatchObject({ kind: "item", done: false, parentId: group.id, members: ["kulo", a.id] });
    const complete = await post({ ...edit(item), done: true });
    expect(complete.collaboration?.done).toBe(true);
    expect((await f.request(topics, "POST", { ...edit(item), done: false }, tablet)).status).toBe(409);
    expect((await post({ ...edit(complete), done: false }, tablet)).collaboration?.done).toBe(false);
    const fewer = await post({ ...edit(group), members: [a.id] }, tablet);
    expect(fewer.collaboration?.members).toEqual([a.id]);
    expect((await f.hub.listTopics()).find(t => t.id === item.id)?.collaboration?.members).toEqual([a.id]);
    for (const bad of [
      { ...edit(fewer), title: "rename" }, { ...edit(fewer), members: [], adminId: null },
      { ...edit(fewer), members: ["kulo"], directories: [] }, { ...edit(fewer), members: [a.id], note: "ignore" },
      { ...edit(fewer), done: true }, { ...edit(fewer), members: [] }, { ...edit(fewer), members: ["missing"] },
      { parentId: group.id, title: "wrong scope", members: ["kulo"] }, { id: a.topicId, revision: 1, members: ["kulo"] },
    ]) expect((await f.request(topics, "POST", bad, phone)).status).toBe(400);
    expect((await f.request(members)).status).toBe(403);
    expect((await f.request(topics, "POST", { ...edit(fewer), members: ["kulo"] })).status).toBe(403);
    expect((await f.hub.listTopics()).find(t => t.id === group.id)?.collaboration).toEqual(fewer.collaboration);
  });
});
