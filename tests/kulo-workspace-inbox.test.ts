import { randomUUID } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { AmbientModelService } from "../packages/hub/src/ambient-model-service.js";
import { WorkspaceReceived } from "../packages/hub/src/chat-submissions.js";
import { groupLink } from "../packages/hub/src/conversation-links.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { groupContext } from "../packages/hub/src/workspace-publication.js";
import { configureFauxBackground, createHubFixture, lastUserText } from "./helpers/hub-harness.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

async function group() {
  const fixture = await createHubFixture({ fallback: "ok" });
  const { hub } = fixture;
  const agent = await hub.collaboration.saveAgent({ name: "Neon", avatar: "game", instructions: "help", memory: "" });
  const topic = await hub.collaboration.saveTopic({ title: "Test", members: ["kulo", agent.id] });
  const message = (content: string, target?: typeof mainMember) => ({
    type: "chat.send" as const, topicId: topic.id, content, requestId: randomUUID(), ...(target && picked(content, target)),
  });
  const view = () => hub.getTopicView(topic.id, BG);
  const router = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson");
  return { ...fixture, topic, agent, message, view, router };
}

describe("durable group inbox", () => {
  it("routes typed @Neon normally and preserves only the explicitly picked @Neon on replay and in history", async () => {
    const { hub, topic, agent, message, view, router } = await group();
    const text = "@Neon 请说";
    const typed = message(text), selected = message(text, agent);
    router.mockResolvedValue('{"id":"kulo"}');
    const ack = await hub.deliverClientMessage(typed);
    await waitFor(async () => (await view()).messages[1]?.author?.id === "kulo");
    await expect(hub.deliverClientMessage({ ...selected, requestId: typed.requestId }))
      .rejects.toMatchObject({ code: "request_intent_conflict" });
    expect(await hub.deliverClientMessage(typed)).toMatchObject({ ...ack, deduplicated: true });
    const next = await hub.deliverClientMessage(selected);
    expect(await hub.deliverClientMessage(selected)).toMatchObject({ ...next, deduplicated: true });
    const last = await waitFor(async () => (await view()).messages[3]);
    expect(router).toHaveBeenCalledOnce();
    expect(JSON.parse(router.mock.calls[0]![0].userContent).message).toBe(text);
    const history = await hub.getTopicHistory(topic.id, last.id + 1);
    expect(history.messages).toMatchObject([
      { text, requestId: typed.requestId }, { author: { id: "kulo" } },
      { text, requestId: selected.requestId, workspaceMentions: selected.workspaceMentions }, { author: { id: agent.id } },
    ]);
    expect(history.messages[0]?.workspaceMentions).toBeUndefined();
  });

  it("routes an unmentioned group check to both members once, linked to the same visible message", async () => {
    const { hub, agent, message, view, router, scripted, topic } = await group();
    const m = message("我改好了，看看大家能听到不");
    router.mockResolvedValue('{"all":true}');
    scripted!.setHandlers({ orchestrator: ["我收到了", "我这边也能看到"] });
    const ack = await hub.deliverClientMessage(m);
    expect(ack.delivery).toBe("accepted");
    expect(await hub.deliverClientMessage(m)).toMatchObject({ ...ack, deduplicated: true });
    const rows = await waitFor(async () => {
      const v = await view();
      return !v.live.busy && v.messages.length > 1 && v.messages;
    });
    expect(rows).toMatchObject([
      { role: "user", text: m.content, requestId: m.requestId },
      { role: "assistant", author: { id: "kulo" }, text: "我收到了", workspaceSourceMessageId: rows[0]!.id },
      { role: "assistant", author: { id: agent.id }, text: "我这边也能看到", workspaceSourceMessageId: rows[0]!.id },
    ]);
    expect(rows[0]?.workspaceMentions).toBeUndefined();
    const calls = scripted!.calls.filter(c => c.role === "orchestrator");
    expect(calls).toHaveLength(2);
    for (const { ctx } of calls) expect(lastUserText(ctx)).toContain(m.content);
    expect(router).toHaveBeenCalledOnce();
    expect(JSON.parse(router.mock.calls[0]![0].userContent).message).toBe(m.content.normalize("NFKC"));
    const st = await hub.harness.snapshot(KuloStateDoc, BG);
    expect(st?.workspaceReplies?.[topic.conversationId]).toMatchObject({ cursor: 1, remaining: [] });
    expect(Object.keys(st!.tickets)).toHaveLength(0);
    const context = await hub.harness.commit(async tx =>
      groupContext(tx, await tx.doc(KuloStateDoc), topic.conversationId, "kulo", null, s => s), BG);
    expect(context.match(/"in_reply_to":\d+/g)).toEqual(Array(2).fill('"in_reply_to":' + rows[0]!.id));
  });

  it("accepts and echoes before inference, replays one receipt, and admits a later mention while routing", async () => {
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
      const selected = message("@Kulo 接下来请你说", mainMember);
      await hub.deliverClientMessage(selected);
      const v = await waitFor(async () => {
        const current = await view();
        return current.messages.length === 3 && current;
      }, 4000);
      expect(v.live.busy).toBe(true);
      expect(v.messages.map(x => x.text)).toEqual([m.content, "@Kulo 接下来请你说", "ok"]);
      expect(v.messages[2]).toMatchObject({ author: { id: "kulo" }, workspaceSourceMessageId: v.messages[1]!.id });
      expect(v.messages[0]).toMatchObject({ requestId: m.requestId, role: "user" });
      expect(v.messages[1]?.workspaceMentions).toEqual(selected.workspaceMentions);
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
    expect(rows.filter(m => m.role === "assistant").map(m => m.author?.id)).toEqual(["kulo", agent.id]);
    expect(rows.at(-1)?.workspaceSourceMessageId).toBe(rows[0]!.id);
    expect(router).toHaveBeenCalledOnce();
  });

  it("admits C during selection and the selected B before A has produced a token", async () => {
    const { hub, topic, agent, message, view, router, scripted } = await group();
    const third = await hub.collaboration.saveAgent({ name: "Ivy", instructions: "third", memory: "" });
    await hub.collaboration.saveTopic({ id: topic.id, revision: topic.collaboration!.revision, members: ["kulo", agent.id, third.id] });
    const releaseA = createGate(), decide = createGate();
    scripted!.setHandlers({ orchestrator: [async () => { await releaseA.promise; return "A done"; }, "C done", "B done"] });
    router.mockImplementation(async () => { await decide.promise; return JSON.stringify({ id: agent.id }); });
    try {
      await hub.deliverClientMessage(message("@Kulo 核对参会名单", mainMember));
      await waitFor(() => scripted!.calls.some(c => c.role === "orchestrator"));
      const b = message("Neon，写一段欢迎词");
      const ack = await hub.deliverClientMessage(b);
      await waitFor(() => router.mock.calls.length > 0, 4000);
      await hub.deliverClientMessage(message("@Ivy 查询会场位置", third));
      await waitFor(async () => (await view()).messages.some(m => m.text === "C done"), 4000);
      decide.resolve();
      const rows = await waitFor(async () => {
        const current = await view();
        return current.messages.some(m => m.text === "B done") && current.messages;
      }, 4000);
      expect(rows.slice(-2)).toMatchObject([
        { author: { id: third.id }, workspaceSourceMessageId: rows[2]!.id },
        { author: { id: agent.id }, workspaceSourceMessageId: rows[1]!.id },
      ]);
      expect((await view()).live.author?.id).toBe("kulo");
      expect(lastUserText(scripted!.calls.filter(c => c.role === "orchestrator")[2]!.ctx)).not.toContain("C done");
      expect(await hub.deliverClientMessage(b)).toMatchObject({ ...ack, deduplicated: true });
    } finally { releaseA.resolve(); decide.resolve(); }
    await waitFor(async () => (await view()).messages.some(m => m.text === "A done"));
    expect(router).toHaveBeenCalledOnce();
  });

  it("lets an unrelated member through without overtaking an earlier decision for two busy recipients", async () => {
    const { hub, topic, agent, message, view, router, scripted } = await group();
    const third = await hub.collaboration.saveAgent({ name: "Ivy", instructions: "third", memory: "" });
    await hub.collaboration.saveTopic({ id: topic.id, revision: topic.collaboration!.revision, members: ["kulo", agent.id, third.id] });
    const release = createGate();
    scripted!.setHandlers({ orchestrator: [async () => { await release.promise; return "first"; }, "unrelated", "one", "two", "later"] });
    router.mockResolvedValue(JSON.stringify({ ids: ["kulo", agent.id] }));
    const pair = message("请两位先后核对人数"), later = message("@Neon 再安排订餐", agent);
    try {
      await hub.deliverClientMessage(message("@Kulo 核对报名表", mainMember));
      await waitFor(() => scripted!.calls.some(c => c.role === "orchestrator"));
      await hub.deliverClientMessage(pair);
      await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, BG))?.workspaceInbox?.[topic.conversationId]
        ?.some(r => r.requestId === pair.requestId && r.selected.length === 2), 4000);
      await hub.deliverClientMessage(later);
      await hub.deliverClientMessage(message("@Ivy 核对会场位置", third));
      const response = await waitFor(async () => (await view()).messages.find(m => m.role === "assistant"), 4000);
      expect(response).toMatchObject({ author: { id: third.id }, text: "unrelated" });
      expect(router).toHaveBeenCalledOnce();
    } finally { release.resolve(); }
    const rows = await waitFor(async () => {
      const v = await view();
      return v.messages.some(m => m.text === "later") && v.messages;
    }, 5000);
    const pairId = rows.find(m => m.requestId === pair.requestId)!.id;
    expect(rows.slice(-3)).toMatchObject([
      { author: { id: "kulo" }, workspaceSourceMessageId: pairId },
      { author: { id: agent.id }, workspaceSourceMessageId: pairId },
      { author: { id: agent.id }, workspaceSourceMessageId: rows.find(m => m.requestId === later.requestId)!.id },
    ]);
    expect(router).toHaveBeenCalledOnce();
  });

  it.each([false, true])("pins public passage references for a busy member, rechecks grants and keeps later input in order (revoked: %s)", async revoked => {
    const { hub, topic, message, view, router, scripted } = await group();
    const release = createGate(), marker = "蓝莓箱在东门";
    scripted!.setHandlers({ orchestrator: [marker, async () => { await release.promise; return "first"; }, "second", "third"] });
    await hub.deliverClientMessage(message("@Kulo 物资放在哪", mainMember));
    const prior = await waitFor(async () => (await view()).messages[1]);
    await hub.harness.commit(async tx => {
      for (let i = 0; i < 14; ++i) await tx.appendEntry(WorkspaceReceived, topic.conversationId as ConversationId, {
        data: { kuloContentVersion: 1, text: "其他消息" + i, attachments: [], projectScope: null, createdAt: Date.now() },
      });
    }, BG);
    router.mockResolvedValueOnce('{"outcome":"needs_evidence","requests":[{"op":"search","query":"蓝莓箱"},{"op":"search","query":"private-query"}]}')
      .mockResolvedValue('{"id":"kulo"}');
    const next = message("请之前负责的人确认物资位置");
    const later = message("@Kulo 再告诉我联系人", mainMember);
    try {
      await hub.deliverClientMessage(message("@Kulo 核对名单", mainMember));
      await waitFor(() => scripted!.calls.filter(c => c.role === "orchestrator").length === 2);
      await hub.deliverClientMessage(next);
      const row = await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, BG))
        ?.workspaceInbox?.[topic.conversationId]?.find(r => r.requestId === next.requestId && r.routingAuthority), 4000);
      expect(row.selected).toEqual(["kulo"]);
      expect(row.passages).toContainEqual({ id: prior.id, offset: 0, length: marker.length });
      expect(JSON.stringify(row)).not.toMatch(/蓝莓箱|private-query|needs_evidence/);
      if (revoked) await hub.harness.commit(async tx => {
        const doc = await tx.doc(BuiltinMemoryDoc);
        doc.preferences = { entries: [], proposals: [], revision: 1, dismissed: {},
          revokedSources: { [topic.conversationId + ":" + prior.id]: true } };
      }, BG);
      await hub.deliverClientMessage(later);
      expect(scripted!.calls.filter(c => c.role === "orchestrator")).toHaveLength(2);
    } finally { release.resolve(); }
    const rows = await waitFor(async () => {
      const v = await view();
      return v.messages.some(m => m.text === (revoked ? "second" : "third")) && v.messages;
    }, 5000);
    const source = (requestId: string) => rows.find(m => m.requestId === requestId)!.id;
    const turns = scripted!.calls.filter(c => c.role === "orchestrator");
    expect(turns).toHaveLength(revoked ? 3 : 4);
    if (revoked) {
      expect(rows.some(m => m.role === "system_note" && m.text?.includes("变更"))).toBe(true);
      expect(rows.some(m => m.workspaceSourceMessageId === source(next.requestId))).toBe(false);
    } else {
      expect(rows.find(m => m.text === "second")?.workspaceSourceMessageId).toBe(source(next.requestId));
      expect(lastUserText(turns[2]!.ctx)).toContain(marker);
      expect(lastUserText(turns[2]!.ctx)).not.toMatch(/private-query|needs_evidence|再告诉我联系人/);
    }
    expect(rows.at(-1)?.workspaceSourceMessageId).toBe(source(later.requestId));
    expect(router).toHaveBeenCalledTimes(2);
  });

  it("cancels selection, fences stale stops and ignores late results without losing later messages", async () => {
    const { hub, topic, agent, message, view, router, scripted } = await group();
    const release = createGate(), member = createGate();
    scripted!.setHandlers({ orchestrator: async () => { await member.promise; return "ok"; } });
    router.mockImplementation(async () => { await release.promise; return '{"id":"kulo"}'; });
    try {
      await hub.deliverClientMessage(message("交给谁处理"));
      const signal = await waitFor(() => router.mock.calls[0]?.[0].signal);
      const turn = (await view()).live.workspaceTurnId;
      expect(turn).toBeTruthy();
      const stop = { type: "chat.abort" as const, topicId: topic.id, requestId: randomUUID(), expectedWorkspaceTurnId: turn };
      await expect(hub.deliverClientMessage({ ...stop, expectedWorkspaceTurnId: "obsolete" })).rejects.toMatchObject({ code: "workspace_turn_changed" });
      expect(signal.aborted).toBe(false);
      await hub.deliverClientMessage(message("@Neon 请说", agent));
      await waitFor(async () => (await view()).live.author?.id === agent.id, 4000);
      await hub.deliverClientMessage(stop);
      expect(signal.aborted).toBe(true);
      expect((await view()).live.author?.id).toBe(agent.id);
      expect(await hub.deliverClientMessage(stop)).toMatchObject({ deduplicated: true });
    } finally { release.resolve(); member.resolve(); }
    await waitFor(async () => (await view()).messages.at(-1)?.role === "assistant");
    const rows = (await view()).messages;
    expect(rows.filter(m => m.role === "assistant").map(m => m.author?.name)).toEqual(["Neon"]);
    expect(rows.filter(m => m.role === "system_note")).toMatchObject([{ text: expect.stringContaining("已停止") }]);
  });

  it("reports routing failures and budget limits separately, never echoing a raw error", async () => {
    const { hub, message, view, router } = await group();
    router.mockResolvedValueOnce('{"ids":null}').mockResolvedValueOnce('{"ids":["kulo","unknown"]}')
      .mockResolvedValueOnce('{"all":true,"ids":["unknown"]}').mockResolvedValueOnce('{"ids":[]}')
      .mockRejectedValueOnce(Object.assign(new Error("private-provider-error"), { code: "idle_timeout" }))
      .mockRejectedValueOnce(Object.assign(new Error("private-provider-error"), { code: "assistant_model_input_length" }))
      .mockRejectedValueOnce(Object.assign(new Error("private-provider-error"), { code: "assistant_model_output_length" }));
    const patterns = [/无法判断/, /无效的成员/, /无效的成员/, /无效的成员/, /分拣超时/, /潜意识模型的输入上限/, /选人结果被截断/];
    for (const [index, pattern] of patterns.entries()) {
      const m = message("帮忙看看" + index);
      const ack = await hub.deliverClientMessage(m);
      expect(ack.delivery).toBe("accepted");
      const note = await waitFor(async () => (await view()).messages.filter(m => m.role === "system_note")[index]);
      expect(note.text).toMatch(pattern);
      expect(await hub.deliverClientMessage(m)).toMatchObject({ ...ack, deduplicated: true });
    }
    const rows = (await view()).messages;
    expect(rows.map(m => m.role)).toEqual(patterns.flatMap(() => ["user", "system_note"]));
    expect(JSON.stringify(rows)).not.toContain("private-provider-error");
    expect(router).toHaveBeenCalledTimes(patterns.length);
  });

  it("does not turn a provider busy error into an automatic second routing decision", async () => {
    const { hub, message, view, router } = await group();
    router.mockRejectedValueOnce(Object.assign(new Error("private-provider-error"), { code: "workspace_busy" }))
      .mockResolvedValue('{"id":"kulo"}');
    const input = message("谁能处理这件事");
    const ack = await hub.deliverClientMessage(input);
    const result = await waitFor(async () => (await view()).messages[1], 4000);
    expect(result.role).toBe("system_note");
    expect(result.text).not.toContain("private-provider-error");
    expect(await hub.deliverClientMessage(input)).toMatchObject({ ...ack, deduplicated: true });
    expect(router).toHaveBeenCalledOnce();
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
    const source = (await hub.getTopicView(topic.id, BG)).messages[0]!.id;
    const routing = await hub.harness.commit(async tx => ({ ...(await groupLink(tx, topic.conversationId, source)).routing }), BG);
    expect(routing).toMatchObject({ result: "ok", dispatched: true });
  });

  it("binds uploads on acceptance, rejects unauthorized references, and expires a changed grant before execution", async () => {
    const { hub, topic, agent, message, view, router } = await group();
    const release = createGate();
    router.mockImplementation(async () => { await release.promise; return '{"all":true}'; });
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

  it.each([1, 2])("recovers a pending receipt after restart and admits each of %i selected members once", async count => {
    const { hub, topic, agent, message, router, close, stateDir, identityDir, localEnvRoot } = await group();
    const m = message("手打 @Neon 和 @所有人，重启时仍在分拣");
    const selected = message("@Neon 帮我看看 @Kulo 这个名字", agent);
    const release = createGate();
    router.mockImplementation(async () => { await release.promise; return '{"id":"kulo"}'; });
    const ack = await hub.deliverClientMessage(m);
    const signal = await waitFor(() => router.mock.calls[0]?.[0].signal);
    const queued = await hub.deliverClientMessage(selected);
    await close();
    release.resolve();
    expect(signal.aborted).toBe(true);
    const recipients = count === 1 ? ["kulo"] : [agent.id, "kulo"];
    const decision = count === 1 ? { id: "kulo" } : { ids: [...recipients, agent.id] };
    const routeAfterRestart = createGate();
    const recovered = vi.spyOn(AmbientModelService.prototype, "completeDedicatedBackgroundJson").mockImplementation(async () => {
      await routeAfterRestart.promise;
      return JSON.stringify(decision);
    });
    try {
      const next = await createHubFixture({ fallback: "ok", config: { stateDir, identityDir, localEnvRoot } });
      const view = () => next.hub.getTopicView(topic.id, BG);
      await waitFor(async () => (await view()).messages[2]?.author?.id === agent.id, 4000);
      routeAfterRestart.resolve();
      await waitFor(async () => (await view()).messages.length === count + 3, 4000);
      expect(await next.hub.deliverClientMessage(m)).toMatchObject({ ...ack, deduplicated: true });
      expect(await next.hub.deliverClientMessage(selected)).toMatchObject({ ...queued, deduplicated: true });
      const rows = (await view()).messages;
      expect(rows.map(m => m.author?.id)).toEqual([undefined, undefined, agent.id, ...recipients]);
      expect(rows[0]?.workspaceMentions).toBeUndefined();
      expect(rows[1]?.workspaceMentions).toEqual(selected.workspaceMentions);
      expect(rows[2]?.workspaceSourceMessageId).toEqual(rows[1]?.id);
      expect(rows.slice(3).map(m => m.workspaceSourceMessageId)).toEqual(recipients.map(() => rows[0]?.id));
      expect(recovered.mock.calls.filter(([p]) => p.diagnosticPurpose === "group_routing")).toHaveLength(1);
      expect((await next.hub.harness.snapshot(KuloStateDoc, BG))?.workspaceInbox?.[String(topic.conversationId)]).toBeUndefined();
    } finally { routeAfterRestart.resolve(); recovered.mockRestore(); }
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
    await hub.deliverClientMessage(message("@Kulo 说一句", mainMember));
    await waitFor(async () => (await view()).messages.at(-1)?.role === "assistant");
    const turn = (await view()).live.workspaceTurnId;
    expect(turn).toBeTruthy();
    await hub.deliverClientMessage(message("谁来接着说"));
    await waitFor(async () => (await view()).messages.at(-1)?.role === "system_note");
    const result = await view();
    expect(result.messages.at(-1)?.text).toContain("潜意识模型已关闭");
    expect(result.live.workspaceTurnId).toBeUndefined();
    const events = readFileSync(join(stateDir, "background-inference.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(e => e.purpose === "group_routing");
    expect(events.map(e => e.result)).toEqual(["started", "disabled"]);
    expect(events[1].dispatchedAt).toBeUndefined();
    const source = result.messages.at(-2)!.id;
    const routing = await hub.harness.commit(async tx => ({ ...(await groupLink(tx, topic.conversationId, source)).routing }), BG);
    expect(routing).toEqual({ result: "disabled", dispatched: false });
    await expect(hub.deliverClientMessage({ type: "chat.retry", topicId: topic.id, requestId: randomUUID(), expectedWorkspaceTurnId: turn }))
      .rejects.toMatchObject({ code: "workspace_turn_changed" });
  });
});

it("keeps a late qualification in the automatic routing request and delivers the chosen member's reply", async () => {
  const { hub, message, router, view } = await group();
  const content = "请大家读这段日程材料。".repeat(80) + "末段更正：只请第一位回答，不让第二位回答。";
  router.mockResolvedValue(JSON.stringify({ ids: ["kulo"] }));
  await hub.deliverClientMessage(message(content));
  const last = await waitFor(async () => (await view()).messages[1]);
  expect(last).toMatchObject({ role: "assistant", text: "ok" });
  expect(JSON.parse(router.mock.calls[0]![0].userContent).message).toBe(content.normalize("NFKC"));
});
