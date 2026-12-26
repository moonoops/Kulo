import { ServerResponse, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import type { TopicSummary } from "@kulo/protocol";
import type { HubHttpRouteContext } from "../packages/hub/src/http/context.js";
import { handleDataRoutes } from "../packages/hub/src/http/data-routes.js";
import { registerCleanup } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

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
    const command = async (body: object) => {
      const response = await f.request("/api/client/commands", "POST", body);
      expect(response.status, JSON.parse(response.data).code).toBe(200);
      return JSON.parse(response.data);
    };
    for (const topicId of [a.topicId, group.id]) {
      const { snapshot } = await command({ type: "topic.select", topicId, requestId: "select-" + topicId });
      expect(snapshot.activeTopicId).toBe(topicId);
      const requestId = "watch-" + topicId;
      await command({ type: "chat.send", topicId, requestId, content: "@Coder check the layout",
        expectedConversationId: snapshot.activeConversationId });
      await vi.waitFor(async () => {
        const view = await f.hub.getTopicView(topicId);
        expect(view.messages).toContainEqual(expect.objectContaining({ role: "user", sourceDeviceKind: "watchos", requestId }));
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
    for (const token of [phone, tablet]) {
      const roster = await f.request(members, "GET", undefined, token);
      expect(roster.status).toBe(200);
      expect(JSON.parse(roster.data)).toEqual([
        expect.objectContaining({ id: "kulo", systemRole: "kulo" }),
        { id: "orchestrator", name: "Orchestrator", avatar: "owl", systemRole: "orchestrator" },
        { id: "evolver", name: "Evolver", avatar: "mini-astro", systemRole: "evolver" },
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
    const evolver = (await f.hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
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
