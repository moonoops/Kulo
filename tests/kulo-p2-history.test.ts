import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import type { MemoryHistoryOptions, MemoryHistoryPage, MemoryHistoryResult, ProjectRecord } from "@kulo/protocol";
import { isProtectedAcpPath } from "../packages/env/src/external-agent-drivers.js";
import { fitToolReply } from "../packages/env/src/mcp-result.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import { createMainBrainMemoryBridge } from "../packages/hub/src/main-brain-memory-bridge.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { nativeMemoryScope } from "../packages/hub/src/native-memory-scope.js";
import { projectScopeKey } from "../packages/hub/src/main-brain-scope.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";

const endpoint = "/api/builtin-memory/history";
const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const project = (id: string): ProjectRecord => ({
  id, name: "同名项目", deviceId: "local", directoryId: "dir-" + id, workspaceDir: "/projects/" + id,
  revision: 1, grantRevision: 2, createdAt: 1, updatedAt: 1, notes: "",
});

async function fixture() {
  const fx = await createHubFixture({ http: true });
  const { hub } = fx, api = fx.api!, auth = { headers: { Origin: fx.server!.url } };
  const memory = hub.memoryRuntime.builtinMemory, history = memory.history;
  const root = Number(hub.rootConversation.id);
  let timestamp = Date.UTC(2026, 3, 10);
  const append = (cid: number, text: string, options: { scope?: string | null; reply?: string; secret?: boolean; data?: JsonObject } = {}) =>
    hub.harness.commit(async tx => {
      const createdAt = ++timestamp;
      const e = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
        data: { kuloContentVersion: 1, text, attachments: [], createdAt, projectScope: options.scope ?? null, ...options.data },
        model: [{ role: "user", content: "InjectedMemoryBlock", timestamp: createdAt }],
      });
      await tx.appendEntry(assistant, cid as ConversationId, {
        data: options.secret ? { privateHealth: true } : {}, model: [textTurn(options.reply ?? "收到")],
      });
      return Number(e.id);
    }, BG);
  const upgrade = async () => {
    await hub.harness.commit(async tx => { delete (await tx.doc(BuiltinMemoryDoc)).historyConsent; }, BG);
    await memory.start();
    await history.drain();
  };
  const search = (query: string) => history.search(root, { query, scope: "personal" });
  const select = async (...ids: string[]) => history.select({ revision: (await history.options()).revision, topicIds: ids, action: "select" });
  const state = async () => (await hub.harness.snapshot(BuiltinMemoryDoc, BG))!;
  return { fx, hub, memory, history, root, append, upgrade, search, select, state, api, auth };
}

describe("P2 authorized verbatim history", () => {
  it("honors the memory switch for same-chat search and legacy numeric reads without deleting the transcript", async () => {
    const f = await fixture();
    const id = await f.append(f.root, "旧约定在书房");
    const find = () => f.hub.history.search(f.root, { query: "旧约定", scope: "conversation" });
    const read = () => f.hub.history.read(f.root, { entryId: id });
    expect((await find()).matches).toHaveLength(1);
    const off = await f.memory.setEnabled(false, (await f.memory.getStateView()).revision);
    await expect(find()).rejects.toMatchObject({ status: 403 });
    await expect(read()).rejects.toMatchObject({ status: 403 });
    expect((await f.hub.getTopicView("root", BG)).messages.some(m => m.text === "旧约定在书房")).toBe(true);
    const gapId = await f.append(f.root, "暂停时的新约定");
    await f.memory.setEnabled(true, off.revision);
    expect((await read()).text).toBe("旧约定在书房");
    await expect(f.hub.history.read(f.root, { entryId: gapId })).rejects.toMatchObject({ status: 404 });
  });

  it("keeps both derived history databases and sidecars out of ACP file access", () => {
    for (const mode of ["sandboxed", "trusted"] as const) for (const write of [true, false]) {
      for (const name of ["authorized-history", "conversation-history"]) for (const suffix of ["", "-wal", "-shm"]) {
        expect(isProtectedAcpPath("/state/" + name + ".sqlite" + suffix, write, "codex", mode)).toBe(true);
      }
    }
  });

  function mcpMemory(f: Awaited<ReturnType<typeof fixture>>, id: number) {
    const bridge = createMainBrainMemoryBridge({
      harness: f.hub.harness, getEffectiveConfig: () => f.hub.config.memory, builtinMemory: f.memory, history: f.hub.history,
      authorizedHistory: f.history, getForgottenTerms: async () => [],
    });
    const turn = { conversationId: f.root, topicId: "root", inputEntryIds: [id], envId: "local", markPrivateHealth: () => {} };
    const dispatch = createMainBrainMcpDispatcher({
      authorizeToolCall: s => s.turnToken === "active" ? turn : undefined,
      dispatchTicketForModel: async () => { throw new Error("unexpected"); }, stopTicket: async () => { throw new Error("unexpected"); },
      listTickets: async () => ({ tickets: [] }), ...bridge, redact: s => s,
    });
    return (args: Record<string, unknown>, turnToken = "active", inlineTextBytes?: number) => dispatch({
      scopeKind: "main", allowSubagents: false, envId: "local", runId: "run", taskId: "chat", runEpoch: 1, cwd: "/tmp",
      conversationId: f.root, turnToken, name: "kulo_memory", args, inlineTextBytes,
    });
  }

  it("binds external MCP search, keyword mode and original reads to the active turn", async () => {
    const f = await fixture(), t = await f.hub.createTopic("老计划");
    const id = await f.append(t.conversationId, "行程选择高铁。");
    await f.history.drain();
    const call = mcpMemory(f, id);
    const input = { action: "history_search", query: "行程 高铁", scope: "personal", mode: "keywords", after: "2026-04-10", before: "2026-04-10" };
    const result = await call(input) as MemoryHistoryResult;
    expect(result.matches).toHaveLength(1);
    const hit = result.matches[0]!;
    expect(hit.date).toBe("2026-04-10");
    const request = { action: "history_read", ref: hit.ref, offset: 2, max_chars: 4 };
    expect(await call(request)).toMatchObject({ text: "选择高铁", citation: hit.citation });
    await expect(call(request, "stale")).rejects.toMatchObject({ code: "main_brain_scope_invalid" });
    await expect(call({ ...request, query: "forged" })).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    await expect(call({ ...request, conversationId: t.conversationId })).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    await expect(call({ ...input, mode: "bad" })).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    await f.hub.deleteTopic(t.id);
    await expect(call(request)).rejects.toMatchObject({ status: 403 });
  });

  it("budgets only the authorized history page, retaining the cursor and rechecking the reference", async () => {
    const f = await fixture(), t = await f.hub.createTopic("地点");
    const body = "青岛候鸟观察 " + '海风🌊 "seagull"\n'.repeat(3900) + "尾部";
    const id = await f.append(t.conversationId, body);
    await f.history.drain();
    const call = mcpMemory(f, id);
    const { matches } = await call({ action: "history_search", query: "青岛候鸟观察", scope: "personal", mode: "phrase" }) as MemoryHistoryResult;
    expect(matches[0]!.excerpt.length).toBeLessThanOrEqual(1200);
    const { ref } = matches[0]!;
    const read = (inlineTextBytes: number, offset = 0, max_chars?: number) =>
      call({ action: "history_read", ref, offset, max_chars }, "active", inlineTextBytes) as Promise<MemoryHistoryPage>;
    const max = 128 * 1024;
    const first = await read(48 * 1024);
    expect(first.nextOffset).toBe(first.text.length);
    expect(first.text.length).toBeGreaterThan(16_000);
    expect(first.text).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(48 * 1024);
    expect(first).not.toHaveProperty("topicId");
    const sent = fitToolReply({ content: [
      { type: "text", text: JSON.stringify(first) }, { type: "text", text: "请留意剩余上下文。".repeat(16) },
    ] }, 48 * 1024);
    const shorter = JSON.parse(sent.content[0]!.text!) as MemoryHistoryPage;
    expect(shorter).toMatchObject({ ref, offset: 0, nextOffset: expect.any(Number) });
    expect(shorter.nextOffset).toBeLessThan(first.nextOffset!);
    expect(shorter.text + (await read(max, shorter.nextOffset)).text).toBe(body);
    const second = await read(max, first.nextOffset, max);
    expect(first.text + second.text).toBe(body);
    expect(second.nextOffset).toBeUndefined();
    expect((await read(max)).text).toBe(body);
    expect(await read(max, 0, 2)).toMatchObject({ text: "青岛", nextOffset: 2 });
    await expect(read(max, 0, max + 1)).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    expect((await f.history.read(f.root, { ref, offset: 0 })).nextOffset).toBe(3000);
    const tail = await call({ action: "history_search", query: "尾部", scope: "personal", mode: "phrase" }) as MemoryHistoryResult;
    const anchor = tail.matches[0]!;
    expect(anchor.offset).toBeGreaterThan(0);
    const request = { action: "history_read", ref: anchor.ref };
    const whole = await call(request, "active", max) as MemoryHistoryPage;
    expect(whole.offset).toBe(0);
    expect(whole.text).toBe(body);
    expect(await call(request, "active", 8192)).toMatchObject({ offset: anchor.offset });
    expect(await call({ ...request, max_chars: 10 }, "active", max)).toMatchObject({ offset: anchor.offset });
    expect((await f.history.read(f.root, { ref: anchor.ref })).offset).toBe(anchor.offset);
    await f.hub.deleteTopic(t.id);
    await expect(read(max, first.nextOffset)).rejects.toMatchObject({ status: 403 });
  });

  it("segments an upgraded enabled chat by message position, honors skip and excludes disabled windows", async () => {
    const f = await fixture();
    const t = await f.hub.createTopic("旅行");
    await f.append(t.conversationId, "边界旧约定");
    await f.upgrade();
    const old = await f.history.options();
    expect(old.prompt).toBe(true);
    expect(old.topics).toMatchObject([{ topicId: t.id, included: false }]);
    expect((await f.search("边界")).matches).toHaveLength(0);
    await f.history.select({ revision: old.revision, action: "skip", topicIds: [] });
    expect((await f.history.options()).prompt).toBe(false);
    await f.append(t.conversationId, "边界新约定");
    await f.history.drain();
    expect((await f.search("边界")).matches.map(m => m.excerpt)).toEqual(["边界新约定"]);
    let view = await f.memory.getStateView();
    view = await f.memory.setEnabled(false, view.revision);
    await f.append(t.conversationId, "边界关闭时");
    await expect(f.search("边界")).rejects.toMatchObject({ status: 403 });
    await f.memory.setEnabled(true, view.revision);
    await f.append(t.conversationId, "边界再启用");
    await f.select(t.id);
    await f.history.drain();
    expect((await f.search("边界")).matches.map(m => m.excerpt)).toEqual(["边界再启用", "边界新约定", "边界旧约定"]);
    expect((await f.state()).historyConsent?.grants[t.conversationId]?.gaps).toHaveLength(1);
  });

  it("persists a pause of just the search feature, including proposals and chats created during the pause", async () => {
    const f = await fixture();
    const t = await f.hub.createTopic("旅行");
    await f.append(t.conversationId, "目的地旧记录");
    await f.upgrade();
    await f.select(t.id);
    await f.history.drain();
    const ref = (await f.search("目的地旧记录")).matches[0]!.ref;
    const off = await f.history.setEnabled(false, (await f.history.options()).revision);
    expect(off.enabled).toBe(false);
    expect(off.topics[0]?.included).toBe(true);
    await expect(f.history.original({ ref })).rejects.toMatchObject({ status: 403 });
    const eid = await f.append(t.conversationId, "目的地关闭期间");
    const created = await f.hub.createTopic("新增话题");
    await f.append(created.conversationId, "目的地新增关闭期间");
    await f.hub.harness.commit(async tx => {
      (await tx.doc(BuiltinMemoryDoc)).preferences = { revision: 1, dismissed: {}, entries: [], proposals: [
        { id: "p", key: "x", text: "目的地偏好", source: { cid: t.conversationId, entry: eid, grant: null, at: 1 }, baseVersion: 0 },
      ] };
    }, BG);
    await f.memory.start();
    const on = await f.history.setEnabled(true, off.revision);
    expect(on.topics[0]?.included).toBe(true);
    await f.append(t.conversationId, "目的地新记录");
    await f.history.drain();
    expect((await f.search("目的地")).matches.map(m => m.excerpt)).toEqual(["目的地新记录", "目的地旧记录"]);
    await expect(f.history.original({ ref })).rejects.toMatchObject({ status: 403 });
    await f.history.select({ action: "select", revision: on.revision, topicIds: [] });
    await f.history.drain();
    expect((await f.search("目的地")).matches.map(m => m.excerpt)).toEqual(["目的地新记录"]);
  });

  it("matches distant terms only in the same message and full-length phrases across fragment boundaries", async () => {
    const f = await fixture();
    const phrase = "甲".repeat(127) + "边界" + "乙".repeat(127);
    await f.append(f.root, "首个标记" + "。".repeat(762) + phrase + "隔".repeat(3050) + "末尾编号-X_456");
    await f.append(f.root, "首个标记独立", { reply: "末尾编号-X_456" });
    await f.history.drain();
    const multi = await f.history.search(f.root, { query: "末尾编号-X_456 首个标记", mode: "keywords" });
    expect(multi.matches).toHaveLength(1);
    expect(multi.matches[0]?.totalLength).toBeGreaterThan(4000);
    expect((await f.search(phrase)).matches).toHaveLength(1);
    expect((await f.search("尾编")).matches).toHaveLength(2);
  });

  it("returns opaque citations near long-message hits with stable pages, then immediately rejects revoked links and cursors", async () => {
    const f = await fixture();
    const a = await f.hub.createTopic("旧旅行"), b = await f.hub.createTopic("独立来源");
    await f.append(b.conversationId, "购票-ALPHA_77 决定走直达");
    const long = "旅行备忘。".repeat(202) + "购票-ALPHA_77 三月十日改走高铁。" + "后续。".repeat(1111);
    const eid = await f.append(a.conversationId, long);
    await f.upgrade();
    const options = await f.history.options();
    await f.select(a.id, b.id);
    await expect(f.history.select({ action: "select", topicIds: [], revision: options.revision })).rejects.toMatchObject({ status: 409 });
    await f.history.drain();
    await f.history.drain();
    const query = { query: "购票-ALPHA_77", scope: "personal" as const, limit: 1 };
    const first = await f.history.search(f.root, query);
    expect(first.matches).toHaveLength(1);
    const hit = first.matches[0]!;
    expect(hit.offset).toBeGreaterThan(780);
    expect(hit.excerpt).toContain("改走高铁");
    expect(hit.citation).toContain("#kulo-source-" + hit.ref);
    expect(hit).not.toHaveProperty("topicId");
    expect(hit).not.toHaveProperty("entryId");
    const page = await f.history.read(f.root, { ref: hit.ref, limit: 200 });
    expect(page.text).toContain("购票-ALPHA_77");
    expect(page.nextOffset).toBe(hit.offset + 200);
    expect(page).not.toHaveProperty("topicTitle");
    const opened = await f.api.post(endpoint + "/read", { ref: hit.ref, topicId: "root" }, f.auth);
    expect((await f.api.post(endpoint + "/read", { ref: hit.ref, topicId: b.id }, f.auth)).status).toBe(403);
    expect(opened.data).toMatchObject({ topicId: a.id, messageId: eid, topicTitle: a.title });
    expect((await f.api.post(endpoint + "/read", { ref: hit.ref, conversationId: a.conversationId }, f.auth)).status).toBe(400);
    await expect(f.history.read(b.conversationId, { ref: hit.ref })).rejects.toMatchObject({ status: 403 });
    const cursor = first.nextCursor!;
    const second = await f.history.search(f.root, { ...query, cursor });
    expect(second.matches[0]?.excerpt).toContain("直达");
    expect(second.nextCursor).toBeUndefined();
    await expect(f.history.search(f.root, { ...query, query: "购票", cursor })).rejects.toMatchObject({ status: 409 });
    const oldNative = await nativeMemoryScope(f.hub.harness, BG);
    await f.select(b.id);
    expect(await nativeMemoryScope(f.hub.harness, BG)).not.toBe(oldNative);
    await expect(f.history.search(f.root, { ...query, cursor })).rejects.toMatchObject({ status: 409 });
    await expect(f.history.read(f.root, { ref: hit.ref })).rejects.toMatchObject({ status: 403 });
    const blocked = await f.api.post(endpoint + "/read", { ref: hit.ref, topicId: "root" }, f.auth);
    expect(blocked.status).toBe(403);
    expect(blocked.text).not.toContain(a.title);
    expect((await f.search("购票")).matches.map(m => m.excerpt)).toEqual(["购票-ALPHA_77 决定走直达"]);
    await f.history.drain();
    expect((await f.history.options()).cleaning).toBe(false);
  });

  it("excludes personal data from projects, enforces grant versions, and denies workers and private turns", async () => {
    const f = await fixture(), pa = project("A"), pb = project("B");
    await f.hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects = { A: pa, B: pb }; }, BG);
    const a = await f.hub.createTopic("甲", BG, "A"), b = await f.hub.createTopic("乙", BG, "B");
    await f.append(f.root, "记录个人");
    await f.append(a.conversationId, "记录甲", { scope: projectScopeKey(pa), reply: "记录甲最终答复" });
    await f.append(b.conversationId, "记录乙", { scope: projectScopeKey(pb) });
    await f.append(b.conversationId, "记录未授权");
    await f.append(f.root, "记录私密", { secret: true });
    await f.append(f.root, "记录排除", { data: { excludeFromMemory: true } });
    await f.append(f.root, "记录内部", { data: { requestId: "kulo:internal" } });
    await f.append(f.root, "记录血压 120 mmHg");
    await f.append(f.root, "记录私密字段 sk-" + "7".repeat(25));
    await f.history.drain();
    expect((await f.search("记录")).matches.map(m => m.excerpt)).toEqual(["记录个人"]);
    expect((await f.search("InjectedMemoryBlock")).matches).toHaveLength(0);
    const query = { query: "记录", scope: "project" as const };
    const foo = await f.history.search(a.conversationId, query);
    expect(foo.matches.map(m => m.excerpt).sort()).toEqual(["记录甲", "记录甲最终答复"]);
    expect((await f.history.search(b.conversationId, query)).matches.map(m => m.excerpt)).toEqual(["记录乙"]);
    await expect(f.history.search(a.conversationId, { ...query, scope: "personal" })).rejects.toMatchObject({ status: 403 });
    await expect(f.history.search(9999, { ...query, scope: "personal" })).rejects.toMatchObject({ status: 403 });
    const ref = foo.matches[0]!.ref;
    await f.hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects.A!.grantRevision!++; }, BG);
    await expect(f.history.read(a.conversationId, { ref })).rejects.toMatchObject({ status: 403 });
    await f.history.drain();
    expect((await f.history.search(a.conversationId, query)).matches).toHaveLength(0);
  });

  it("persists selection and deletion across reopen, refuses stale original references on failover, cleanup can retry", async () => {
    const f = await fixture(), t = await f.hub.createTopic("归档");
    await f.append(t.conversationId, "归档锚点");
    await f.hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).topics![t.id]!.archived = true; }, BG);
    await f.upgrade();
    expect((await f.history.options()).topics[0]?.archived).toBe(true);
    await f.select(t.id);
    await f.history.drain();
    const ref = (await f.search("归档锚点")).matches[0]!.ref;
    expect((await f.history.original({ ref })).archived).toBe(true);
    f.memory.setFailoverPaused(true);
    await expect(f.history.original({ ref })).rejects.toMatchObject({ status: 403 });
    f.memory.setFailoverPaused(false);
    const { stateDir, identityDir, localEnvRoot } = f.fx;
    await f.fx.close();
    const { hub } = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot } });
    const memory = hub.memoryRuntime.builtinMemory;
    await memory.start();
    await memory.history.drain();
    expect((await memory.history.original({ ref })).topicId).toBe(t.id);
    vi.spyOn(memory.store, "purgeScope").mockRejectedValueOnce(new Error("simulated disk error"));
    await hub.deleteTopic(t.id);
    expect((await memory.history.options()).cleaning).toBe(true);
    await expect(memory.history.original({ ref })).rejects.toMatchObject({ status: 403 });
    await memory.retryCleanup();
    expect((await memory.history.options()).cleaning).toBe(false);
    expect(fs.readFileSync(path.join(stateDir, "authorized-history.sqlite")).includes(Buffer.from("归档锚点"))).toBe(false);
  });

  it("persists a failed clear cleanup and never replays completed side effects for a duplicate clear", async () => {
    const f = await fixture();
    const purge = vi.spyOn(f.hub.history, "purge").mockRejectedValueOnce(new Error("simulated disk error"));
    const op = { confirm: true as const, expectedEpoch: 0, operationId: "clear-once" };
    await f.memory.clearAll(op);
    await f.history.drain();
    expect((await f.history.options()).cleaning).toBe(true);
    const retry = await f.api.post<MemoryHistoryOptions>(endpoint + "/retry", {}, f.auth);
    expect(retry.data.cleaning).toBe(false);
    await f.memory.clearAll(op);
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it("blocks unauthorized and stale HTTP requests and immediately excludes forgotten terms and cleared history", async () => {
    const f = await fixture();
    await f.append(f.root, "乌龙茶原话");
    await f.append(f.root, "保留原话");
    await f.history.drain();
    const ref = (await f.search("乌龙茶")).matches[0]!.ref;
    const status = await f.api.get<MemoryHistoryOptions>(endpoint);
    expect(status.headers.get("cache-control")).toBe("no-store");
    expect((await f.api.get(endpoint, { token: null })).status).toBe(401);
    expect((await f.api.post(endpoint, { action: "skip", revision: status.data.revision, topicIds: [] },
      { headers: { Origin: "https://other.invalid" } })).status).toBe(403);
    expect((await f.api.post(endpoint, { action: "select", revision: status.data.revision, topicIds: ["unknown"] }, f.auth)).status).toBe(409);
    await f.hub.personality.addForgottenTerm("乌龙茶");
    await expect(f.history.original({ ref })).rejects.toMatchObject({ status: 403 });
    await f.memory.forgetPrivateTerm("乌龙茶");
    await f.history.drain();
    expect((await f.search("原话")).matches.map(m => m.excerpt)).toEqual(["保留原话"]);
    const kept = (await f.search("保留")).matches[0]!.ref;
    await f.memory.clearAll({ confirm: true, expectedEpoch: 0, operationId: "clear" });
    await expect(f.history.original({ ref: kept })).rejects.toMatchObject({ status: 403 });
    await f.history.drain();
    expect((await f.search("原话")).matches).toHaveLength(0);
    expect((await f.history.options()).topics).toEqual([]);
    await f.append(f.root, "新的原话");
    await f.history.drain();
    expect((await f.search("原话")).matches.map(m => m.excerpt)).toEqual(["新的原话"]);
  });
});
