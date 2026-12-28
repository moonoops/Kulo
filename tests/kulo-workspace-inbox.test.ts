import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { AmbientModelService } from "../packages/hub/src/ambient-model-service.js";
import { configureFauxBackground, createHubFixture } from "./helpers/hub-harness.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";

async function group() {
  const fixture = await createHubFixture({ fallback: "ok" });
  const { hub } = fixture;
  const agent = await hub.collaboration.saveAgent({ name: "Neon", avatar: "game", instructions: "help", memory: "" });
  const topic = await hub.collaboration.saveTopic({ title: "Test", members: ["kulo", agent.id] });
  const message = (content: string) => ({ type: "chat.send" as const, topicId: topic.id, content, requestId: randomUUID() });
  const view = () => hub.getTopicView(topic.id, BG);
  const router = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson");
  return { ...fixture, topic, agent, message, view, router };
}

describe("durable group inbox", () => {
  it("accepts and echoes before inference, replays one receipt, and orders later mentions", async () => {
    const { hub, topic, agent, message, view, router } = await group();
    const started = createGate(), release = createGate();
    const previews: string[] = [];
    const unsubscribe = hub.subscribe({ onTopics: topics => {
      const preview = topics.find(t => t.id === topic.id)?.lastMessagePreview;
      if (preview) previews.push(preview);
    } });
    router.mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return JSON.stringify({ id: agent.id });
    });
    const m = message("朋友们好啊");
    const send = hub.deliverClientMessage(m);
    try {
      await Promise.race([started.promise, send.then(() => started.promise)]);
      const ack = await Promise.race([send, new Promise<null>(r => setTimeout(() => r(null), 500))]);
      expect(ack).toMatchObject({ delivery: "accepted" });
      expect(await hub.deliverClientMessage(m)).toMatchObject({ ...ack, deduplicated: true });
      await expect(hub.deliverClientMessage({ ...m, content: "different" })).rejects.toMatchObject({ code: "request_intent_conflict" });
      await hub.deliverClientMessage(message("@Kulo 接下来请你说"));
      const v = await view();
      expect(v.live.busy).toBe(true);
      expect(v.messages.map(x => x.text)).toEqual([m.content, "@Kulo 接下来请你说"]);
      expect(v.messages[0]).toMatchObject({ requestId: m.requestId, role: "user" });
      expect(v.messages[0]!.id).toBeGreaterThan(0);
      expect(router).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await send;
    }
    await waitFor(async () => (await view()).messages.filter(m => m.role === "assistant").length === 2);
    unsubscribe();
    const afterSecond = previews.indexOf("@Kulo 接下来请你说");
    expect(afterSecond).toBeGreaterThanOrEqual(0);
    expect(previews.slice(afterSecond)).not.toContain(m.content);
    const rows = (await view()).messages;
    expect(rows.filter(m => m.role === "user")).toHaveLength(2);
    expect(rows.filter(m => m.role === "assistant").map(m => m.author?.id)).toEqual([agent.id, "kulo"]);
    expect(router).toHaveBeenCalledOnce();
  });

  it("cancels selection, fences stale stops and ignores late results without losing later messages", async () => {
    const { hub, topic, message, view, router } = await group();
    const release = createGate();
    router.mockImplementation(async () => { await release.promise; return '{"id":"kulo"}'; });
    try {
      await hub.deliverClientMessage(message("交给谁处理"));
      const signal = await waitFor(() => router.mock.calls[0]?.[0].signal);
      const turn = (await view()).live.workspaceTurnId;
      expect(turn).toBeTruthy();
      const stop = { type: "chat.abort" as const, topicId: topic.id, requestId: randomUUID(), expectedWorkspaceTurnId: turn };
      await expect(hub.deliverClientMessage({ ...stop, expectedWorkspaceTurnId: "obsolete" })).rejects.toMatchObject({ code: "workspace_turn_changed" });
      expect(signal.aborted).toBe(false);
      await hub.deliverClientMessage(message("@Neon 请说"));
      await hub.deliverClientMessage(stop);
      expect(signal.aborted).toBe(true);
      expect(await hub.deliverClientMessage(stop)).toMatchObject({ deduplicated: true });
    } finally { release.resolve(); }
    await waitFor(async () => (await view()).messages.at(-1)?.role === "assistant");
    const rows = (await view()).messages;
    expect(rows.filter(m => m.role === "assistant").map(m => m.author?.name)).toEqual(["Neon"]);
    expect(rows.filter(m => m.role === "system_note")).toMatchObject([{ text: expect.stringContaining("已停止") }]);
  });

  it("distinguishes an undecided answer, invalid member and stalled inference, never echoing a raw error", async () => {
    const { hub, message, view, router } = await group();
    router.mockResolvedValueOnce('{"id":null}').mockResolvedValueOnce('{"id":"unknown"}')
      .mockRejectedValueOnce(Object.assign(new Error("private-provider-error"), { code: "idle_timeout" }));
    for (const [index, pattern] of [/无法判断/, /无效的成员/, /分拣超时/].entries()) {
      const m = message("帮忙看看" + index);
      const ack = await hub.deliverClientMessage(m);
      expect(ack.delivery).toBe("accepted");
      const note = await waitFor(async () => (await view()).messages.filter(m => m.role === "system_note")[index]);
      expect(note.text).toMatch(pattern);
      expect(await hub.deliverClientMessage(m)).toMatchObject({ ...ack, deduplicated: true });
    }
    const rows = (await view()).messages;
    expect(rows.map(m => m.role)).toEqual(["user", "system_note", "user", "system_note", "user", "system_note"]);
    expect(JSON.stringify(rows)).not.toContain("private-provider-error");
    expect(router).toHaveBeenCalledTimes(3);
  });

  it("logs one real scripted background request after a delay longer than the old 3.5 second cutoff", async () => {
    const { hub, stateDir } = await createHubFixture({
      ambient: async () => {
        await new Promise(r => setTimeout(r, 3700));
        return '{"id":"kulo"}';
      },
      fallback: "reply",
    });
    await configureFauxBackground(hub);
    const agent = await hub.collaboration.saveAgent({ name: "Neon", avatar: "game", instructions: "help", memory: "" });
    const topic = await hub.collaboration.saveTopic({ title: "Test", members: ["kulo", agent.id] });
    const m = { type: "chat.send" as const, topicId: topic.id, requestId: randomUUID(), content: "朋友们好啊" };
    await hub.deliverClientMessage(m);
    const last = await waitFor(async () => (await hub.getTopicView(topic.id, BG)).messages[1], 9000);
    const log = readFileSync(join(stateDir, "background-inference.jsonl"), "utf8");
    expect(log).not.toContain(m.content);
    expect(log).not.toContain(m.requestId);
    const events = log.trim().split("\n").map(line => JSON.parse(line)).filter(e => e.purpose === "group_routing");
    expect(events.map(e => e.result)).toEqual(["started", "ok"]);
    expect(last.role).toBe("assistant");
    expect(events[1].durationMs).toBeGreaterThan(3500);
    expect(events[1].requestFingerprint).toBeTruthy();
    expect(events[1].id).toEqual(events[0].id);
  });

  it("binds uploads on acceptance, rejects unauthorized references, and expires a changed grant before execution", async () => {
    const { hub, topic, agent, message, view, router } = await group();
    const release = createGate();
    router.mockImplementation(async () => { await release.promise; return JSON.stringify({ id: agent.id }); });
    const asset = hub.uploads.saveUpload({ name: "a.txt", ownerId: "owner", bytes: Buffer.from("only the recipient sees this") });
    const m = { ...message("谁来看看附件"), attachments: [asset] };
    await expect(hub.deliverClientMessage(m, "stranger")).rejects.toMatchObject({ code: "attachment_forbidden" });
    expect(router).not.toHaveBeenCalled();
    try {
      await hub.deliverClientMessage(m, "owner");
      await waitFor(() => router.mock.calls.length > 0);
      expect((await view()).messages[0]?.attachments?.[0]?.id).toBe(asset.id);
      expect(hub.uploads.getUpload(asset.id)?.record.referenceScopes).toContain("conversation:" + topic.conversationId);
      expect(JSON.stringify(router.mock.calls)).not.toContain(asset.id);
      await hub.harness.commit(async tx => {
        const st = await tx.doc(KuloStateDoc);
        const member = st.workspaceAgents![agent.id]!;
        member.bindingRevision = (member.bindingRevision ?? 0) + 1;
      }, BG);
    } finally { release.resolve(); }
    await waitFor(async () => (await view()).messages.at(-1)?.role === "system_note");
    expect((await view()).messages.at(-1)?.text).toContain("变更");
    expect((await view()).messages.some(m => m.role === "assistant")).toBe(false);
  });

  it("recovers a pending receipt after restart and admits exactly one model turn", async () => {
    const { hub, topic, message, router, close, stateDir, identityDir, localEnvRoot } = await group();
    const m = message("重启时仍在分拣");
    const release = createGate();
    router.mockImplementation(async () => { await release.promise; return '{"id":"kulo"}'; });
    const ack = await hub.deliverClientMessage(m);
    const signal = await waitFor(() => router.mock.calls[0]?.[0].signal);
    await close();
    release.resolve();
    expect(signal.aborted).toBe(true);
    const recovered = vi.spyOn(AmbientModelService.prototype, "completeDedicatedBackgroundJson").mockResolvedValue('{"id":"kulo"}');
    try {
      const next = await createHubFixture({ fallback: "ok", config: { stateDir, identityDir, localEnvRoot } });
      const view = () => next.hub.getTopicView(topic.id, BG);
      await waitFor(async () => (await view()).messages.at(-1)?.role === "assistant", 4000);
      expect(await next.hub.deliverClientMessage(m)).toMatchObject({ ...ack, deduplicated: true });
      expect((await view()).messages.map(m => m.role)).toEqual(["user", "assistant"]);
      expect(recovered.mock.calls.filter(([p]) => p.diagnosticPurpose === "group_routing")).toHaveLength(1);
      expect((await next.hub.harness.snapshot(KuloStateDoc, BG))?.workspaceInbox?.[String(topic.conversationId)]).toBeUndefined();
    } finally { recovered.mockRestore(); }
  });

  it("acknowledges over WebSocket before selection, survives disconnect and replays the original ack", async () => {
    const { topic, message, router, view, startHttpServer } = await group();
    const { server } = await startHttpServer();
    const url = server.clientWsUrl + "?topic=" + topic.id;
    const client = await connectHubWs(url);
    await client.waitType("hub.snapshot");
    const m = message("慢慢判断谁回复");
    const hold = createGate();
    router.mockImplementation(async () => { await hold.promise; return '{"id":"kulo"}'; });
    try {
      client.send(m);
      const ack = await client.waitType("hub.ack", a => a.requestId === m.requestId, 2500);
      expect(ack.delivery).toBe("accepted");
      await client.close();
      const next = await connectHubWs(url);
      await next.waitType("hub.snapshot");
      next.send(m);
      expect(await next.waitType("hub.ack", a => a.requestId === m.requestId, 2500)).toMatchObject({
        submissionId: ack.submissionId, deduplicated: true,
      });
      await next.close();
    } finally { hold.resolve(); }
    await waitFor(async () => (await view()).messages.at(-1)?.role === "assistant", 3500);
    expect(router).toHaveBeenCalledOnce();
    expect((await view()).messages.map(m => m.role)).toEqual(["user", "assistant"]);
  });

  it("keeps a disabled router separate from a model decision and retires controls for the previous turn", async () => {
    const { hub, topic, message, view, stateDir } = await group();
    await hub.ambientModel.configure({ mode: "off" });
    await hub.deliverClientMessage(message("@Kulo 说一句"));
    await waitFor(async () => (await view()).messages.at(-1)?.role === "assistant");
    const turn = (await view()).live.workspaceTurnId;
    expect(turn).toBeTruthy();
    await hub.deliverClientMessage(message("谁来接着说"));
    await waitFor(async () => (await view()).messages.at(-1)?.role === "system_note");
    const result = await view();
    expect(result.messages.at(-1)?.text).toContain("后台模型已关闭");
    expect(result.live.workspaceTurnId).toBeUndefined();
    const events = readFileSync(join(stateDir, "background-inference.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(e => e.purpose === "group_routing");
    expect(events.map(e => e.result)).toEqual(["started", "disabled"]);
    expect(events[1].dispatchedAt).toBeUndefined();
    await expect(hub.deliverClientMessage({ type: "chat.retry", topicId: topic.id, requestId: randomUUID(), expectedWorkspaceTurnId: turn }))
      .rejects.toMatchObject({ code: "workspace_turn_changed" });
  });
});
