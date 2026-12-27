import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { MemoryPreferencesView, ProjectRecord, SummaryTopicOption } from "@kulo/protocol";
import { MemoryContextEntry } from "../packages/hub/src/builtin-memory-entries.js";
import { preferenceMarkdown, updatePreferences, validPreferenceIds } from "../packages/hub/src/memory-preferences.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { allUserText, createHubFixture, sendAndWait } from "./helpers/hub-harness.js";

const path = "/api/builtin-memory/preferences";
const value = "导出格式用白纸版";
const edited = "导出格式用彩印版";
const project = (id: string): ProjectRecord => ({
  id, name: "同名项目", deviceId: "local", directoryId: "dir-" + id, workspaceDir: "/projects/" + id,
  revision: 1, grantRevision: 1, createdAt: 1, updatedAt: 1, notes: "",
});

async function fixture() {
  let prompt = "";
  const open = (config = {}) => createHubFixture({ http: true, config, orchestrator: ctx => {
    // Include every replayed preference block so a stale snapshot cannot hide
    // behind a fresh one. User-authored questions are outside this assertion.
    const relationships = allUserText(ctx).match(/<kulo_preferences>[\s\S]*?<\/kulo_preferences>/g) ?? [];
    prompt = [getCurrentSystemPrompt(ctx.messages), ...relationships].join("\n");
    return "收到。";
  } });
  let f = await open();
  await f.hub.harness.commit(async tx => {
    Object.assign((await tx.doc(KuloProjectsDoc)).projects, { alpha: project("alpha"), beta: project("beta") });
  }, BG);
  const deps = () => ({ harness: f.hub.harness, memory: f.hub.memoryRuntime.builtinMemory, redact: (s: string) => s });
  const get = async () => (await f.api!.get<MemoryPreferencesView>(path)).data;
  const post = async (body: object) => {
    const res = await f.api!.post<MemoryPreferencesView>(path, { ...body, expectedRevision: (await get()).revision },
      { headers: { Origin: f.server!.url } });
    expect(res.status).toBe(200);
    return res.data;
  };
  const history = () => deps().memory.history;
  const reopen = async () => {
    const { stateDir, identityDir, localEnvRoot } = f;
    await f.close();
    f = await open({ stateDir, identityDir, localEnvRoot });
    await expect.poll(() => deps().memory.isEffectiveActive()).toBe(true);
    await history().drain();
  };
  const record = async (projectId?: string) => {
    const t = await f.hub.createTopic("记录", BG, projectId);
    const next = await f.hub.createTopic("新话题", BG, projectId);
    await sendAndWait(f.hub, "记住" + value, { topicId: t.id });
    const pref = (await get()).entries.find(e => e.sources[0]?.topicId === t.id)!;
    const option = (await f.api!.get<SummaryTopicOption[]>("/api/builtin-memory/summary-sources")).data.find(e => e.topicId === t.id)!;
    expect((await f.api!.post("/api/builtin-memory/summary-rebuild", {
      topicId: t.id, expectedRevision: option.revision, action: "rebuild", confirm: true,
    }, { headers: { Origin: f.server!.url } })).status).toBe(200);
    await history().drain();
    const hits = async () => (await history().search(next.conversationId, { query: value, scope: projectId ? "project" : "personal" })).matches;
    const ref = (await hits())[0]!.ref;
    const id = pref.id;
    const cid = next.conversationId as ConversationId;
    return {
      id, ref, projectId, hits,
      fresh: async () => {
        await sendAndWait(f.hub, "按习惯准备文稿", { topicId: next.id });
        return prompt;
      },
      valid: () => f.hub.harness.commit(tx => validPreferenceIds(tx, [id], projectId), BG),
      markdown: () => preferenceMarkdown(deps(), { conversationId: next.conversationId }),
      summary: () => f.hub._rt.capAssembly!.livingSummary.readForScope({ scope: "main", projectId }),
      quote: () => history().original({ ref }),
      legacy: async () => (await f.hub.history.search(t.conversationId, { query: value })).matches,
      cached: async () => (await (await f.hub.harness.conversation(cid, BG))?.context(BG))?.contributions.flat().some(
        m => m.role === "user" && m.content === value),
      cache: (memoryId: string) => f.hub.harness.commit(tx => tx.appendEntry(MemoryContextEntry, cid, {
        data: { engine: "builtin", sourceId: "old-cache-" + cid, memoryIds: [memoryId], text: value },
        model: [{ role: "user", content: value, timestamp: 1 }],
      }), BG),
      stored: () => deps().memory.store.recall(value, { callerRole: "router", bank: "private", projectId,
        scopeFilter: projectId ? "project" : "global" }),
      defaults: () => deps().memory.recallForTool({
        caller: { role: "router", conversationId: String(next.conversationId), projectId },
        bank: "private", query: "导出格式", includeDefaults: true,
      }),
      recall: (scope: "project" | "global" | "all" = projectId ? "project" : "global") => deps().memory.recallForTool({
        caller: { role: "router", conversationId: String(next.conversationId), projectId },
        bank: "private", scope: scope === "all" ? undefined : scope, query: value,
      }),
    };
  };
  const seedStore = async (projectId?: string) => deps().memory.store.retain({
    callerRole: "router", bank: "private", scopeKind: projectId ? "project" : "global", projectId, source: "tool",
    sourceId: "old-" + (projectId ?? "personal"), content: value, evidenceLevel: "user_decision", category: "fact",
  });
  const seedRelationship = async () => f.hub.identityFiles.saveProactivePreferences({
    expected: (await f.hub.identityFiles.read("proactive-preferences.md")).version,
    content: "- 继续用中文\n- 手写偏好记录 " + value, summary: "手动维护",
  });
  return { get, post, deps, history, reopen, record, seedStore, seedRelationship, global: () => f.hub.personality.addForgottenTerm(value) };
}

describe("preference revocation by scope", () => {
  it("looks up the live default only in the caller's scope, including after an edit or revocation", async () => {
    const f = await fixture();
    const me = await f.record(), a = await f.record("alpha"), b = await f.record("beta");
    await f.post({ action: "edit", id: a.id, text: edited });
    expect(await a.defaults()).toMatchObject([{ id: a.id, content: edited, scopeKind: "project", projectId: "alpha" }]);
    expect(await me.defaults()).toMatchObject([{ id: me.id, content: value, scopeKind: "global" }]);
    await f.post({ action: "forget", id: a.id, confirm: true });
    expect(await a.defaults()).toEqual([]);
    expect(await b.defaults()).toMatchObject([{ id: b.id, content: value, projectId: "beta" }]);
    await f.reopen();
    expect(await a.defaults()).toEqual([]);
    expect(await me.defaults()).toMatchObject([{ id: me.id, content: value }]);
  });

  it("keeps identical personal and sibling-project records, summaries and citations live across restart", async () => {
    const f = await fixture();
    const me = await f.record(), a = await f.record("alpha"), b = await f.record("beta");
    await f.seedRelationship();
    for (const t of [me, a, b]) {
      expect(await t.summary()).toContain(value);
      expect(await t.fresh()).toContain("手写偏好记录 " + value);
      expect(await t.legacy()).toHaveLength(1);
      await f.seedStore(t.projectId);
      expect(await t.recall()).toHaveLength(1);
    }
    await f.post({ action: "edit", id: a.id, text: edited });
    expect(await a.markdown()).toContain(edited);
    const result = await f.post({ action: "forget", id: a.id, confirm: true });
    expect(result.cleanupPending).toBe(false);
    expect(result.entries.map(e => e.id).sort()).toEqual([me.id, b.id].sort());
    await expect(a.quote()).rejects.toMatchObject({ status: 403 });
    for (const t of [me, b]) expect((await t.quote()).text).toContain(value);
    await f.history().drain();
    const verify = async () => {
      expect(await a.hits()).toEqual([]);
      expect(await a.legacy()).toEqual([]);
      expect(await a.stored()).toEqual([]);
      expect(await a.recall()).toEqual([]);
      expect(await a.valid()).toBe(false);
      expect(await a.markdown()).toBeUndefined();
      expect((await a.summary()) ?? "").not.toContain(value);
      expect(await a.fresh()).not.toMatch(/白纸版|彩印版/);
      await expect(a.quote()).rejects.toMatchObject({ status: 403 });
      for (const t of [me, b]) {
        expect(await t.valid()).toBe(true);
        expect(await t.hits()).toHaveLength(1);
        expect(await t.legacy()).toHaveLength(1);
        expect(await t.stored()).toHaveLength(1);
        expect(await t.recall()).toHaveLength(1);
        expect((await t.quote()).text).toContain(value);
        expect(await t.summary()).toContain(value);
        expect(await t.markdown()).toContain(value);
        expect(await t.fresh()).toContain(value);
      }
    };
    await verify();
    await f.reopen();
    await verify();
    const personal = await f.post({ action: "forget", id: me.id, confirm: true });
    expect(personal.entries.map(e => e.id)).toEqual([b.id]);
    await expect(me.quote()).rejects.toMatchObject({ status: 403 });
    expect((await b.quote()).text).toContain(value);
    expect(await b.recall()).toHaveLength(1);
    const prompt = await b.fresh();
    expect(prompt).toContain(value);
    expect(prompt).toContain("继续用中文");
    expect(prompt).not.toContain("手写偏好记录");
    await f.global();
    expect((await f.get()).entries).toEqual([]);
    await expect(b.quote()).rejects.toMatchObject({ status: 403 });
    expect(await b.markdown()).toBeUndefined();
    expect(await b.recall()).toEqual([]);
  });

  it("revokes a cached personal excerpt only where the receiving project forgot it", async () => {
    const f = await fixture();
    const a = await f.record("alpha"), b = await f.record("beta");
    const global = await f.seedStore();
    for (const t of [a, b]) {
      await t.cache(global.id);
      expect(await t.cached()).toBe(true);
    }
    await f.post({ action: "forget", id: a.id, confirm: true });
    expect(await a.cached()).toBe(false);
    expect(await b.cached()).toBe(true);
    expect(await a.recall("global")).toEqual([]);
    expect(await b.recall("global")).toHaveLength(1);
  });

  it("masks before physical cleanup and retries only the affected scopes", async () => {
    const f = await fixture();
    const me = await f.record(), a = await f.record("alpha"), b = await f.record("beta");
    for (const t of [me, a, b]) await f.seedStore(t.projectId);
    const ids: string[][] = [];
    const terms: unknown[] = [];
    let fail = true;
    const writer = { ...f.deps(), invalidateHistory: () => f.history().schedule(),
      revokePlans: async (affected: string[]) => ids.push(affected),
      cleanupTerm: async (...args: unknown[]) => {
        if (fail) throw new Error("simulated disk failure");
        terms.push(args);
      },
    };
    const forget = async (id: string) => updatePreferences(writer, { action: "forget", id, confirm: true, expectedRevision: (await f.get()).revision });
    expect((await forget(a.id)).cleanupPending).toBe(true);
    expect(await a.recall()).toEqual([]);
    expect(await a.recall("global")).toEqual([]);
    expect(await b.recall()).toHaveLength(1);
    expect(await b.recall("global")).toHaveLength(1);
    expect(await me.recall()).toHaveLength(1);
    expect((await forget(me.id)).cleanupPending).toBe(true);
    expect(await me.recall()).toEqual([]);
    expect(await b.recall()).toHaveLength(1);
    expect(await b.recall("global")).toEqual([]);
    expect(await b.recall("all")).toMatchObject([{ projectId: "beta", sourceCount: 1, content: value }]);
    fail = false;
    const result = await updatePreferences(writer, { action: "cleanup", expectedRevision: (await f.get()).revision });
    expect(result.cleanupPending).toBe(false);
    expect(result.entries.map(e => e.id)).toEqual([b.id]);
    expect(ids.at(-1)).toEqual([a.id, me.id]);
    expect(terms).toEqual([[value, "alpha"], [value, null]]);
  });
});
