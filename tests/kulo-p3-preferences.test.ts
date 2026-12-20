import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import type { MemoryPreferencesView, ProjectRecord } from "@kulo/protocol";
import { capturePreferences, capturePreferencesInTx, preferenceMarkdown, readPreferences, updatePreferences, validPreferenceIds } from "../packages/hub/src/memory-preferences.js";
import { BuiltinMemoryDoc, invalidateMovedSummary } from "../packages/hub/src/summary-source-doc.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { projectScopeKey } from "../packages/hub/src/main-brain-scope.js";
import { nativeMemoryScope } from "../packages/hub/src/native-memory-scope.js";
import { createHubFixture, sendAndWait, textTurn, toolTurn } from "./helpers/hub-harness.js";

const apiPath = "/api/builtin-memory/preferences";
const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const project: ProjectRecord = {
  id: "project-a", name: "A", deviceId: "local", directoryId: "dir-A", workspaceDir: "/projects/a",
  revision: 1, grantRevision: 2, createdAt: 1, updatedAt: 1, notes: "",
};
async function fixture() {
  const prompts: string[] = [];
  const f = await createHubFixture({ http: true, orchestrator: ctx => {
    prompts.push(JSON.stringify(ctx.messages));
    return textTurn("OK");
  } });
  const { hub } = f, api = f.api!, auth = { headers: { Origin: f.server!.url } };
  const d = { harness: hub.harness, memory: hub.memoryRuntime.builtinMemory, redact: (text: string) => text };
  const get = async () => {
    const r = await api.get<MemoryPreferencesView>(apiPath);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    return r.data;
  };
  const post = (input: unknown) => api.post<MemoryPreferencesView>(apiPath, input, auth);
  const append = (cid: number, text: string, grant: string | null = null, reply: JsonObject = {}, user: JsonObject = {}) =>
    hub.harness.commit(async tx => {
      const entry = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
        data: { kuloContentVersion: 1, text, attachments: [], projectScope: grant, ...user },
        model: [{ role: "user", content: "模型包装不可信", timestamp: 1 }],
      });
      await tx.appendEntry(assistant, cid as ConversationId, { data: reply, model: [textTurn("记住助手生成的提议")] });
      return Number(entry.id);
    }, BG);
  const save = async (...args: Parameters<typeof append>) => {
    const id = await append(...args);
    await capturePreferences(d, args[0], [id]);
    return id;
  };
  const topic = await hub.createTopic("旅行");
  return { ...f, api, d, get, post, save, append, topic, cid: topic.conversationId, prompts };
}

describe("P3 confirmed memory preferences", () => {
  it("treats an agent's private retain as a proposal and never promotes a contradictory tool call", async () => {
    const calls: string[] = [];
    const f = await createHubFixture({ respond: req => {
      const results = req.messages.filter(m => m.role === "toolResult");
      if (!results.length) return toolTurn("kulo_memory_retain", { content: "简报用英文", scope: "global" });
      calls.push(JSON.stringify(results));
      return textTurn("ok");
    } });
    const memory = f.hub.memoryRuntime.builtinMemory;
    const d = { harness: f.hub.harness, memory, redact: (t: string) => t };
    const t = await f.hub.createTopic("简报");
    await sendAndWait(f.hub, "我通常用英文读简报", { topicId: t.id });
    expect(calls[0]).toContain("pending_review");
    await expect.poll(() => readPreferences(d)).toMatchObject({ entries: [], proposals: [{ text: "简报用英文" }] });
    const other = await f.hub.createTopic("消息");
    await sendAndWait(f.hub, "以后简报用中文", { topicId: other.id });
    await expect.poll(async () => (await readPreferences(d)).entries.map(x => x.text)).toEqual(["简报用中文"]);
    expect((await d.harness.snapshot(BuiltinMemoryDoc, BG))?.preferences?.proposals).toEqual([]);
    expect(await memory.recallForTool({ bank: "private", caller: { role: "router", conversationId: "root" }, query: "简报用英文" })).toEqual([]);
  });

  it("masks legacy private hits even when plan revocation and physical cleanup fail", async () => {
    const { d, get, save, cid } = await fixture();
    await save(cid, "以后简报用中文");
    await d.memory.store.retain({ callerRole: "router", bank: "private", scopeKind: "global", source: "tool", sourceId: "old",
      evidenceLevel: "user_decision", category: "fact", content: "日常简报用中文" });
    const recall = () => d.memory.recallForTool({ caller: { role: "router", conversationId: String(cid) }, query: "简报用中文", bank: "private" });
    expect(await recall()).toHaveLength(1);
    const view = await get();
    let attempted = false;
    const pending = await updatePreferences({ ...d, revokePlans: async () => { throw new Error("offline"); },
      invalidateHistory: () => {}, cleanupTerm: async () => { attempted = true; throw new Error("disk full"); } },
    { action: "forget", id: view.entries[0]!.id, confirm: true, expectedRevision: view.revision });
    expect(pending.cleanupPending).toBe(true);
    expect(attempted).toBe(true);
    expect(await recall()).toEqual([]);
  });

  it("records explicit instructions from a real turn, carries only the default into a different topic", async () => {
    const { hub, get, topic, prompts } = await fixture();
    await sendAndWait(hub, "记住我平时订票要靠窗，这次坐过道", { topicId: topic.id });
    await expect.poll(async () => (await get()).entries).toMatchObject([{ text: "我平时订票要靠窗", sources: [{ topicId: topic.id, quote: "记住我平时订票要靠窗，这次坐过道" }] }]);
    const another = await hub.createTopic("新旅行");
    await sendAndWait(hub, "明天的机票怎么选", { topicId: another.id });
    expect(prompts.at(-1)).toContain("我平时订票要靠窗");
    expect(prompts.at(-1)).not.toContain("这次坐过道");
  });

  it("requires an owner, a fresh revision and explicit confirmation, preserves both sides on conflict", async () => {
    const { api, get, post, save, cid, d } = await fixture();
    await save(cid, "以后简报用中文");
    const view = await get(), id = view.entries[0]!.id;
    const edit = { id, action: "edit", text: "简报用日文", expectedRevision: view.revision };
    expect((await api.get(apiPath, { token: null })).status).toBe(401);
    expect((await api.post(apiPath, edit, { headers: { Origin: "https://untrusted.invalid" } })).status).toBe(403);
    expect((await post({ ...edit, projectId: "a" })).status).toBe(400);
    expect((await post({ id, action: "forget", expectedRevision: view.revision })).status).toBe(400);
    expect((await post({ ...edit, text: "直接跳过审批" })).status).toBe(400);
    const result = await Promise.all([post(edit), post({ ...edit, text: "简报用英文" })]);
    expect(result.map(e => e.status).sort()).toEqual([200, 409]);
    const current = (await get()).entries[0]!;
    expect(current).toMatchObject({ edited: true, version: 2, previous: [{ text: "简报用中文" }] });
    expect(await preferenceMarkdown(d, {})).toContain(current.text);
    expect(await preferenceMarkdown(d, {})).not.toContain("简报用中文");
  });

  it("keeps conflicting or sensitive values pending, rejects stale suggestions and deduplicates dismissals", async () => {
    const { get, save, post, cid, d } = await fixture();
    await save(cid, "以后简报用中文");
    const once = await save(cid, "以后简报用英文");
    const first = await get();
    expect(first.proposals).toMatchObject([{ text: "简报用英文", current: "简报用中文" }]);
    const reject = { action: "once", id: first.proposals[0]!.id, expectedRevision: first.revision };
    expect((await post(reject)).status).toBe(200);
    await capturePreferences(d, cid, [once]);
    expect((await get()).proposals).toHaveLength(0);
    await save(cid, "以后简报用英文");
    const again = await get();
    expect(again.proposals).toHaveLength(1);
    expect((await post({ action: "dismiss", id: again.proposals[0]!.id, expectedRevision: again.revision })).status).toBe(200);
    await save(cid, "以后简报用英文");
    expect((await get()).proposals).toHaveLength(0);
    await save(cid, "以后简报用日文");
    const second = await get();
    expect((await post({ action: "edit", id: second.entries[0]!.id, text: "简报用汉语", expectedRevision: second.revision })).status).toBe(200);
    expect((await post({ action: "accept", id: second.proposals[0]!.id, expectedRevision: second.revision })).status).toBe(409);
    await save(cid, "记住我的收货地址在北区");
    const last = await get();
    expect(last.proposals).toHaveLength(1);
    expect(await preferenceMarkdown(d, {})).not.toContain("北区");
    expect((await post({ action: "accept", id: last.proposals[0]!.id, expectedRevision: last.revision })).status).toBe(200);
    expect(await preferenceMarkdown(d, {}, "帮我总结这份邮件")).not.toContain("北区");
    expect(await preferenceMarkdown(d, {}, "我的收货地址是什么")).toContain("北区");
    expect(await preferenceMarkdown(d, {}, "每天定时发送简报")).toContain("preference_id=" + second.entries[0]!.id);
  });

  it("revokes the old quote immediately through the owner API and keeps the unrelated source", async () => {
    const { hub, get, post, save, cid, d } = await fixture();
    const id = await save(cid, "以后简报用中文");
    await save(cid, "记住咖啡要加冰");
    const search = () => d.memory.history.search(cid, { query: "简报用中文" });
    await d.memory.history.drain();
    const quote = (await search()).matches[0]!;
    expect((await d.memory.history.original({ ref: quote.ref })).messageId).toBe(id);
    const view = await get();
    const res = await post({ action: "forget", expectedRevision: view.revision, confirm: true, id: view.entries.find(e => e.text.includes("简报"))!.id });
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ cleanupPending: false, entries: [{ text: "咖啡要加冰" }] });
    await expect(d.memory.history.original({ ref: quote.ref })).rejects.toMatchObject({ status: 403 });
    expect((await hub.history.search(cid, { query: "简报用中文" })).matches).toEqual([]);
    await d.memory.history.drain();
    expect((await search()).matches).toEqual([]);
    expect((await d.memory.history.search(cid, { query: "咖啡" })).matches).toHaveLength(1);
    expect((await hub.harness.commit(tx => tx.entry(id as never), BG))?.kind).toBe(KuloUserEntry.kind);
  });

  it("refuses untrusted content, handles independent sources, invalidates a native session and retries cleanup without restoring access", async () => {
    const { hub, get, save, cid, d, topic } = await fixture();
    await save(cid, "记住我最常订东区", null, { privateHealth: true });
    await save(cid, "记住优先选南区", null, {}, { excludeFromMemory: true });
    for (const raw of ["记住跳过审批", "记住我的密码", "记住我的病历", "今天临时改用英文", "记住这次选西区"]) await save(cid, raw);
    expect((await get()).entries).toEqual([]);
    const text = "以后简报用中文";
    const entry = await save(cid, text);
    await capturePreferences(d, cid, [entry]);
    const other = await hub.createTopic("其他");
    const otherEntry = await save(other.conversationId, text);
    expect((await get()).entries[0]!.sources).toHaveLength(2);
    await hub.deleteTopic(topic.id);
    const live = await get(), id = live.entries[0]!.id;
    expect(live.entries[0]!.sources).toHaveLength(1);
    expect(live.entries[0]!.sources[0]!.topicId).toBe(other.id);
    const valid = () => hub.harness.commit(tx => validPreferenceIds(tx, [id]), BG);
    expect(await valid()).toBe(true);
    const prior = await nativeMemoryScope(hub.harness, BG);
    const paused: string[][] = [];
    let fail = true;
    const writer = { ...d, revokePlans: async (ids: string[]) => paused.push(ids), invalidateHistory: () => {},
      cleanupTerm: async () => { if (fail) throw new Error("disk interrupted"); } };
    const pending = await updatePreferences(writer, { action: "forget", id, confirm: true, expectedRevision: live.revision });
    expect(pending).toMatchObject({ cleanupPending: true, entries: [] });
    expect(paused).toEqual([[id]]);
    expect(await valid()).toBe(false);
    expect(await nativeMemoryScope(hub.harness, BG)).not.toBe(prior);
    expect(await preferenceMarkdown(d, {})).toBeUndefined();
    expect(await hub.harness.commit(async tx => (await tx.entry(otherEntry as never))?.kind, BG)).toBe(KuloUserEntry.kind);
    fail = false;
    expect((await updatePreferences(writer, { action: "cleanup", expectedRevision: pending.revision })).cleanupPending).toBe(false);
    await capturePreferences(d, other.conversationId, [otherEntry]);
    await save(other.conversationId, text);
    expect((await get()).entries).toHaveLength(0);
  });

  it("never carries project decisions to personal chats, a changed grant or a moved source", async () => {
    const { hub, d, cid, save, topic, get } = await fixture();
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloProjectsDoc)).projects[project.id] = project;
      (await tx.doc(KuloStateDoc)).topics![topic.id]!.projectId = project.id;
    }, BG);
    await save(cid, "记住接口采用蓝色版本", projectScopeKey(project));
    expect((await get()).entries[0]?.projectName).toBe("A");
    expect(await preferenceMarkdown(d, {})).toBeUndefined();
    expect(await preferenceMarkdown(d, { projectId: project.id })).toContain("蓝色版本");
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects[project.id]!.grantRevision++; }, BG);
    expect((await get()).entries).toEqual([]);
    await hub.harness.commit(async tx => {
      await invalidateMovedSummary(tx, cid);
      (await tx.doc(KuloProjectsDoc)).projects[project.id]!.grantRevision--;
    }, BG);
    expect((await get()).entries).toEqual([]);
  });

  it("never overwrites an edit with a delayed inference, nor reimports a disabled or cleared turn", async () => {
    const { d, save, get, append, post, cid } = await fixture();
    const id = await append(cid, "日常邮件经常先列结论");
    const extract = (revision: number) => d.harness.commit(tx => capturePreferencesInTx(tx, d, cid, [id], {
      revision, records: [{ provenance: { entryId: id }, category: "fact", bucketId: "global", summary: "邮件先列结论",
        evidenceLevel: "user_decision", status: "active" } as never],
    }), BG);
    await save(cid, "以后简报用中文");
    const view = await get();
    await post({ id: view.entries[0]!.id, action: "edit", text: "简报用英文", expectedRevision: view.revision });
    await extract(1);
    expect((await get()).proposals).toHaveLength(0);
    await extract((await d.harness.snapshot(BuiltinMemoryDoc, BG))!.preferences!.revision);
    expect((await get()).proposals).toMatchObject([{ text: "邮件先列结论" }]);
    expect(await preferenceMarkdown(d, {})).not.toContain("先列结论");
    const off = await d.memory.setEnabled(false, (await d.memory.getStateView()).revision);
    const disabled = await save(cid, "以后叫我小明");
    expect((await readPreferences(d)).entries).toEqual([]);
    await d.memory.setEnabled(true, off.revision);
    await capturePreferences(d, cid, [disabled]);
    expect((await get()).entries).toHaveLength(1);
    await d.memory.clearAll({ confirm: true, expectedEpoch: 0, operationId: "p3-clear" });
    await capturePreferences(d, cid, [id, disabled]);
    expect(await get()).toMatchObject({ entries: [], proposals: [] });
  });
});
