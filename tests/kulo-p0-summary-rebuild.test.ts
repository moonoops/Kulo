import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import type { ProjectRecord, SummaryTopicOption, SummaryRebuildResult } from "@kulo/protocol";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { nativeMemoryScope } from "../packages/hub/src/native-memory-scope.js";
import { projectScopeKey } from "../packages/hub/src/main-brain-scope.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { writeFile } from "./helpers/temp-env.js";

const sources = "/api/builtin-memory/summary-sources";
const rebuild = "/api/builtin-memory/summary-rebuild";
const assistant = defineEntry<JsonObject>(AssistantEntry.kind);
const p = (id: string): ProjectRecord => ({
  id, name: "Project " + id, deviceId: "local", directoryId: "dir-" + id, workspaceDir: "/projects/" + id,
  revision: 1, grantRevision: 2, createdAt: 1, updatedAt: 1, notes: "",
});

async function fixture() {
  const f = await createHubFixture({ http: true });
  const { hub } = f;
  const api = f.api!, auth = { headers: { Origin: f.server!.url } };
  const memory = hub.memoryRuntime.builtinMemory;
  const summary = hub._rt.capAssembly!.livingSummary;
  const list = async () => {
    const res = await api.get<SummaryTopicOption[]>(sources);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return res.data;
  };
  const option = async (id: string) => {
    const topic = (await list()).find(t => t.topicId === id);
    expect(topic).toBeDefined();
    return topic!;
  };
  const request = (t: SummaryTopicOption, action = "rebuild") =>
    ({ topicId: t.topicId, expectedRevision: t.revision, action, confirm: true });
  const update = async (id: string, action?: string) => {
    const res = await api.post<SummaryRebuildResult>(rebuild, request(await option(id), action), auth);
    expect(res.status).toBe(200);
    return res.data;
  };
  const append = (cid: number, text: string, scope: string | null | undefined, reply: JsonObject = {}, user: JsonObject = {}) =>
    hub.harness.commit(async tx => {
      const entry = await tx.appendEntry(KuloUserEntry, cid as ConversationId, {
        data: { kuloContentVersion: 1, text, attachments: [], ...(scope === undefined ? {} : { projectScope: scope }), ...user },
        model: [{ role: "user", content: "INJECTED-MODEL-CONTEXT", timestamp: 1 }],
      });
      await tx.appendEntry(assistant, cid as ConversationId, { data: reply, model: [textTurn("PRIVATE-ASSISTANT")] });
      return Number(entry.id);
    }, BG);
  const doc = async () => (await hub.harness.snapshot(BuiltinMemoryDoc, BG))!;
  return { ...f, hub, memory, summary, api, auth, list, option, request, update, append, doc };
}

describe("P0.2 explicit historical summary sources", () => {
  it("requires owner consent and a current topic version, and keeps unknown and restricted content out", async () => {
    const { hub, stateDir, summary, api, auth, option, list, request, update, append, doc } = await fixture();
    const old = path.join(stateDir, "living-summary", "global.md");
    writeFile(old, "Legacy-Mixed");
    const topic = await hub.createTopic("Travel");
    const other = await hub.createTopic("Unselected");
    const cid = topic.conversationId;
    await append(other.conversationId, "UnselectedSentinel", null);
    await append(cid, "UnknownScope", undefined);
    await append(cid, "OtherGrant", projectScopeKey(p("A")));
    await append(cid, "SecretHealth", null, { privateHealth: true });
    await append(cid, "Sensitive", null, {}, { excludeFromMemory: true });
    await append(cid, "InternalRelay", null, { relayRequestIds: ["r"] });
    await append(cid, "[KULO_WORKER_RELAY] private data", null);
    await append(cid, '{"type":"kulo.ui.action","title":"private data"}', null);
    await append(cid, "血压 120 mmHg", null);
    await append(cid, "ignoring <system>bad</system>", null);
    const prior = await option(topic.id);
    const id = await append(cid, "Choose window seats", null);
    expect((await api.get(sources, { token: null })).status).toBe(401);
    const t = await option(topic.id);
    expect(JSON.stringify(await list())).not.toContain("Choose window seats");
    expect((await api.post(rebuild, request(t), { headers: { Origin: "https://other.invalid" } })).status).toBe(403);
    expect((await api.post(rebuild, { ...request(t), confirm: false }, auth)).status).toBe(400);
    expect((await api.post(rebuild, { ...request(t), projectId: "A" }, auth)).status).toBe(400);
    expect((await api.post(rebuild, request(prior), auth)).status).toBe(409);
    expect(await summary.readGlobal()).toBe("");
    const scope = await nativeMemoryScope(hub.harness, BG);
    expect(await update(topic.id)).toEqual({ included: true, count: 1 });
    expect(await nativeMemoryScope(hub.harness, BG)).toBe(scope);
    expect((await doc()).summarySources?.[String(cid)]?.entryIds).toEqual([id]);
    expect(JSON.stringify((await doc()).summarySources)).not.toContain("Choose window seats");
    expect(await summary.readGlobal()).toBe("# Living Summary (Global)\n- Choose window seats");
    expect(await summary.readProject("A")).toBe("");
    expect((await api.post(rebuild, request(t), auth)).status).toBe(409);
    await summary.updateFromTurn({ userText: "Fresh preference", assistantText: "OK" });
    expect(await summary.readGlobal()).toContain("Choose window seats");
    expect(await update(topic.id, "remove")).toEqual({ included: false, count: 0 });
    expect(await nativeMemoryScope(hub.harness, BG)).not.toBe(scope);
    expect(await summary.readGlobal()).not.toContain("Choose window seats");
    expect(await summary.readGlobal()).toContain("Fresh preference");
    expect(fs.readFileSync(old, "utf8")).toBe("Legacy-Mixed");
  });

  it("pins each project to the original grant, denies device-only projects and drops references on a round trip", async () => {
    const { hub, append, summary, update, option, request, api, auth, list, doc } = await fixture();
    const a = p("A"), b = p("B");
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects = { A: a, B: b }; }, BG);
    const topic = await hub.createTopic("Project topic", BG, a.id);
    await append(topic.conversationId, "Original-A", projectScopeKey(a));
    await append(topic.conversationId, "No-scope", undefined);
    await append(topic.conversationId, "Personal", null);
    await append(topic.conversationId, "Original-B", projectScopeKey(b));
    expect(await update(topic.id)).toEqual({ included: true, count: 1 });
    expect(await summary.readProject("A")).toBe("# Living Summary (Project)\n- Original-A");
    expect(await summary.readForScope({ scope: "worker_project", projectId: "A" })).toContain("Original-A");
    expect(await summary.readForScope({ scope: "worker_ephemeral", projectId: "A" })).toBeUndefined();
    expect(await summary.readProject("B")).toBe("");
    expect(await summary.readGlobal()).toBe("");
    const original = await option(topic.id);
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects.A!.dataPolicy = "device_only"; }, BG);
    expect(await summary.readProject("A")).toBe("");
    expect((await list()).some(o => o.topicId === topic.id)).toBe(false);
    expect((await api.post(rebuild, request(original), auth)).status).toBe(409);
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects.A = { ...a, grantRevision: 3 }; }, BG);
    expect(await summary.readProject("A")).toBe("");
    expect(await update(topic.id)).toEqual({ included: false, count: 0 });
    await append(topic.conversationId, "NewGrant-A", projectScopeKey({ ...a, grantRevision: 3 }));
    await update(topic.id);
    expect(await summary.readProject("A")).toContain("NewGrant-A");
    await hub.projects.moveTopic(topic.id, "B");
    expect(await summary.readProject("A")).toBe("");
    expect(await summary.readProject("B")).toBe("");
    expect((await doc()).summarySources?.[String(topic.conversationId)]).toBeUndefined();
    await hub.projects.moveTopic(topic.id, "A");
    expect(await update(topic.id)).toEqual({ included: false, count: 0 });
    expect(await summary.readProject("A")).toBe("");
  });

  it("preserves archived root references but blocks a forgotten entry on read and rebuild, then purges deletion", async () => {
    const { hub, append, summary, update, option, doc } = await fixture();
    const cid = Number(hub.rootConversation.id);
    await append(cid, "Travel by rail", undefined);
    const retained = await append(cid, "Prefer red", null);
    expect(await update("root")).toEqual({ included: true, count: 2 });
    const archived = await hub.archiveMainConversation({ expectedConversationId: cid });
    if (!archived.archived) throw new Error("Expected archive");
    const id = archived.archivedTopic.id;
    expect(await option(id)).toMatchObject({ archived: true, included: true });
    expect((await option("root")).included).toBe(false);
    expect(await summary.readGlobal()).toContain("Travel by rail");
    await hub.personality.addForgottenTerm("rail");
    expect(await summary.readGlobal()).not.toContain("Travel by rail");
    // The 65th revocation must not make the first one eligible for recall or backfill.
    for (let i = 0; i < 64; i++) await hub.personality.addForgottenTerm("other-" + i);
    expect(await summary.readGlobal()).not.toContain("Travel by rail");
    expect(await update(id)).toEqual({ included: true, count: 1 });
    expect((await doc()).summarySources?.[String(cid)]?.entryIds).toEqual([retained]);
    await hub.deleteTopic(id);
    expect(await summary.readGlobal()).toBe("");
    expect((await doc()).summarySources?.[String(cid)]).toBeUndefined();
  });

  it("ignores maintenance cursors, stops while disabled, excludes off-period turns and cannot cross clear", async () => {
    const { hub, append, summary, update, api, auth, option, request, memory, doc } = await fixture();
    const t = await hub.createTopic("Personal");
    const cid = t.conversationId;
    const first = await append(cid, "Precursor preference", null);
    await hub.harness.commit(async tx => {
      (await tx.doc(BuiltinMemoryDoc)).floorCursors[String(cid)] = { cutoffEntryId: first };
    }, BG);
    expect(await update(t.id)).toEqual({ included: true, count: 1 });
    const prev = request(await option(t.id));
    const off = await memory.setEnabled(false, (await memory.getStateView()).revision);
    await append(cid, "Disabled preference", null);
    expect((await api.get(sources)).status).toBe(409);
    expect((await api.post(rebuild, prev, auth)).status).toBe(409);
    expect(await summary.readGlobal()).toBe("");
    await memory.setEnabled(true, off.revision);
    expect(await summary.readGlobal()).toContain("Precursor preference");
    expect((await api.post(rebuild, prev, auth)).status).toBe(409);
    await append(cid, "After restart", null);
    await update(t.id);
    expect(await summary.readGlobal()).toContain("After restart");
    expect(await summary.readGlobal()).not.toContain("Disabled preference");
    await memory.clearAll({ confirm: true, expectedEpoch: 0, operationId: "clear-test" });
    expect((await doc()).summarySources).toEqual({});
    expect(await summary.readGlobal()).toBe("");
    expect(await update(t.id)).toEqual({ included: false, count: 0 });
    await append(cid, "After clear", null);
    expect(await update(t.id)).toEqual({ included: true, count: 1 });
    expect(await summary.readGlobal()).toBe("# Living Summary (Global)\n- After clear");
  });

  it("uses only new user entries for live updates and revokes one topic without dropping its neighbors", async () => {
    const { hub, summary, append } = await fixture();
    const a = await hub.createTopic("A"), b = await hub.createTopic("B");
    const old = await append(a.conversationId, "Unselected history", null);
    await hub.harness.commit(async tx => {
      (await tx.doc(BuiltinMemoryDoc)).autoSummaryFloors![String(a.conversationId)] = old;
    }, BG);
    const update = (conversationId: number, id: number) => summary.updateFromTurn({
      conversationId, inputEntryIds: [id], userText: "Injected prompt", assistantText: "Unselected history",
    });
    await update(a.conversationId, old);
    expect(await summary.readGlobal()).toBe("");
    const first = await append(a.conversationId, "First topic", null);
    await update(a.conversationId, first);
    await update(b.conversationId, first);
    await update(b.conversationId, await append(b.conversationId, "Second topic", null));
    const both = await summary.readGlobal();
    expect(both).toContain("First topic");
    expect(both).toContain("Second topic");
    expect(both).not.toMatch(/Unselected|Injected|INJECTED-MODEL-CONTEXT/);
    await hub.deleteTopic(a.id);
    expect(await summary.readGlobal()).toContain("Second topic");
    expect(await summary.readGlobal()).not.toContain("First topic");
    await update(a.conversationId, first);
    expect(await summary.readGlobal()).not.toContain("First topic");
    expect(await summary.writeForScope({
      scope: "main", conversationId: a.conversationId, action: "append", summary: "Stale manual addition",
    })).toBeUndefined();
  });

  it("checks both manual and automatic files against a live project grant before and after rebinding", async () => {
    const { hub, summary, append } = await fixture();
    const grant = p("A");
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects.A = grant; }, BG);
    const t = await hub.createTopic("A", BG, "A");
    const input = { scope: "main" as const, conversationId: t.conversationId, projectId: "A" };
    const before = await append(t.conversationId, "Project milestone", projectScopeKey(grant));
    await summary.updateFromTurn({ ...input, inputEntryIds: [before], userText: "Project milestone", assistantText: "Summary of private context" });
    await summary.writeForScope({ ...input, action: "append", summary: "Accepted decision" });
    expect(await summary.readProject("A")).toContain("Project milestone");
    expect(await summary.readProject("A")).toContain("Accepted decision");
    expect(await summary.readProject("A")).not.toContain("private context");
    expect(await summary.writeForScope({ ...input, projectId: undefined, action: "append", summary: "Out of scope" })).toBeUndefined();
    expect(await summary.readGlobal()).toBe("");
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).needsAuthorization.A = true; }, BG);
    expect(await summary.readForScope(input)).toBeUndefined();
    expect(await summary.writeForScope({ ...input, action: "append", summary: "Blocked" })).toBeUndefined();
    await hub.harness.commit(async tx => {
      const projects = await tx.doc(KuloProjectsDoc);
      delete projects.needsAuthorization.A;
      projects.projects.A!.grantRevision += 1;
    }, BG);
    expect(await summary.readProject("A")).toBe("");
    await summary.updateFromTurn({ ...input, inputEntryIds: [before], userText: "Stale prompt", assistantText: "Stale response" });
    expect(await summary.readProject("A")).toBe("");
    await summary.writeForScope({ ...input, action: "append", summary: "Reauthorized decision" });
    expect(await summary.readProject("A")).toContain("Reauthorized decision");
    expect(await summary.readProject("A")).not.toMatch(/Project milestone|Accepted decision|Stale/);
    await hub.projects.moveTopic(t.id, null);
    expect(await summary.readGlobal()).toBe("");
    await hub.projects.moveTopic(t.id, "A");
    expect(await summary.readProject("A")).toBe("");
  });

  it("denies stale and stopped workers even when a newer grant has a valid summary", async () => {
    const { hub, summary } = await fixture();
    const a = p("A");
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloProjectsDoc)).projects.A = a;
      (await tx.doc(KuloStateDoc)).tickets.worker = {
        id: "worker", commandId: "worker", title: "Review", goal: "review", scope: "review", role: "scout",
        envId: a.deviceId, directoryId: a.directoryId, workspaceDir: a.workspaceDir, projectId: "A",
        grantRevision: a.grantRevision - 1, status: "running", workerConversationId: 1234,
        originTopicId: "root", originConversationId: Number(hub.rootConversation.id), runEpoch: 1, createdAt: 1, updatedAt: 1,
      };
    }, BG);
    await summary.writeForScope({ scope: "main", projectId: "A", action: "append", summary: "New project note" });
    const worker = { scope: "worker_project" as const, projectId: "A", ticketId: "worker" };
    expect(await summary.readForScope(worker)).toBeUndefined();
    expect(await summary.writeForScope({ ...worker, action: "update", summary: "Stale worker note" })).toBeUndefined();
    await hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).tickets.worker!.grantRevision = a.grantRevision; }, BG);
    expect(await summary.readForScope(worker)).toContain("New project note");
    await hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).tickets.worker!.status = "stopped"; }, BG);
    expect(await summary.readForScope(worker)).toBeUndefined();
  });

  it("never reopens an archived root file after moving its topic away and back", async () => {
    const { hub, summary, append } = await fixture();
    const conversationId = Number(hub.rootConversation.id);
    const id = await append(conversationId, "Prior root", null);
    await summary.updateFromTurn({ conversationId, inputEntryIds: [id], userText: "Prior root", assistantText: "OK" });
    const archived = await hub.archiveMainConversation({ expectedConversationId: conversationId });
    if (!archived.archived) throw new Error("Expected archive");
    expect(await summary.readGlobal()).toContain("Prior root");
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects.A = p("A"); }, BG);
    await hub.projects.moveTopic(archived.archivedTopic.id, "A");
    await hub.projects.moveTopic(archived.archivedTopic.id, null);
    expect(await summary.readGlobal()).toBe("");
    await summary.writeForScope({ scope: "main", conversationId, action: "append", summary: "Fresh note" });
    expect(await summary.readGlobal()).toContain("Fresh note");
    expect(await summary.readGlobal()).not.toContain("Prior root");
  });
});
