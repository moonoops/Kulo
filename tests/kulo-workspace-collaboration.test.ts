import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type * as P from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { legacyPlanTopic } from "./helpers/legacy-plan-topic.js";

const base = "/api/collaboration";
const agents = base + "/agents";
const topics = base + "/topics";
const preferences = base + "/preferences";
const coder = {
  name: "Coder", avatar: "gameboy-bot", instructions: "Review the code", memory: "Private example", assistant: null,
};
const code = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code });
const update = (t: P.TopicSummary) => ({ id: t.id, revision: t.collaboration?.revision ?? 0 });

describe("workspace collaboration", () => {
  it("keeps a custom Agent's documents, identity and memberships across toggles, edits and restart", async () => {
    const fx = await createHubFixture();
    const { hub, stateDir, identityDir, localEnvRoot } = fx;
    const { api } = await fx.startHttpServer();
    const ws = hub.collaboration;
    const a = await ws.saveAgent(coder);
    const members = [a.id, "kulo"];
    const group = await ws.saveTopic({ title: "Team", members });
    const item = await ws.saveTopic({ title: "Work", parentId: group.id });
    const toggle = { id: a.id, name: a.name, revision: a.revision, enabled: false };
    const off = await api.post<P.WorkspaceAgent>(agents, toggle);
    expect(off.status).toBe(200);
    expect(off.data).toEqual({ ...a, revision: a.revision + 1, enabled: false });
    expect((await api.post(agents, toggle)).data).toMatchObject({ code: "collaboration_changed" });
    await code(ws.saveAgent({ ...toggle, revision: off.data.revision, enabled: "false" }), "invalid_collaboration");
    await code(ws.saveAgent({ id: "kulo", name: "Kulo", enabled: false }), "invalid_collaboration");
    await code(ws.saveTopic({ title: "New", members }), "workspace_agent_disabled");
    expect((await ws.getEfforts(group.id)).members.map(m => m.id)).toEqual(["kulo"]);
    const edited = await ws.saveAgent({ ...coder, id: a.id, revision: off.data.revision, name: "Dev" });
    expect(edited.enabled).toBe(false);
    await fx.close();
    const next = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot } });
    const restored = next.hub.collaboration;
    expect(await restored.listAgents()).toContainEqual(edited);
    const list = await next.hub.listTopics();
    expect(list.find(t => t.id === a.topicId)?.collaboration?.enabled).toBe(false);
    for (const topic of [group, item]) {
      const current = list.find(t => t.id === topic.id)!;
      expect(current.collaboration).toMatchObject({ members });
      const renamed = await restored.saveTopic({ ...update(current), title: current.title + " 2" });
      expect(renamed.collaboration).toMatchObject({ members });
    }
    const on = await restored.saveAgent({ id: a.id, name: edited.name, revision: edited.revision, enabled: true });
    expect(on).toMatchObject({ ...edited, enabled: true, revision: edited.revision + 1 });
    expect((await restored.getEfforts(item.id)).members.map(m => m.id)).toEqual(members);
  });

  it("round-trips a specialist effort without pinning its followed model through the HTTP editor", async () => {
    const fx = await createHubFixture({ scripted: { models: [{ id: "test-model", reasoning: true }] } });
    const { api } = await fx.startHttpServer();
    const reviewer = async () => (await api.get<P.WorkspaceAgent[]>(agents)).data.find(a => a.id === "evolver")!;
    const edit = async (thinkingLevelOverride: string | null) => {
      const { id, name, revision } = await reviewer();
      const saved = await api.post(agents, { id, name, revision, thinkingLevelOverride });
      expect(saved.status).toBe(200);
      const agent = await reviewer();
      expect(agent.assistant).toBeUndefined();
      expect(agent.thinkingLevelOverride).toBe(thinkingLevelOverride ?? undefined);
    };
    await edit("high");
    await edit(null);
  });

  it("requires owner access, guards revisions and persists separate private documents across restart", async () => {
    const fx = await createHubFixture();
    const { api } = await fx.startHttpServer();
    const { hub, stateDir, identityDir, localEnvRoot } = fx;
    expect((await api.get(agents, { token: null })).status).toBe(401);
    expect((await api.get(agents, { headers: { "x-forwarded-for": "127.0.0.1" } })).status).toBe(403);
    const first = await api.get<P.WorkspaceAgent[]>(agents);
    expect(first.headers.get("cache-control")).toContain("no-store");
    expect(first.data).toMatchObject([{ id: "kulo", topicId: "root" }, { id: "orchestrator" }, { id: "evolver" }]);
    const primary = first.data[0]!;
    const created = await api.post<P.WorkspaceAgent>(agents, coder);
    expect(created.data).toMatchObject({ name: "Coder", revision: 1, memory: coder.memory });
    const agent = created.data;
    const direct = (await hub.listTopics()).find(t => t.id === agent.topicId)!;
    expect(direct.collaboration).toMatchObject({ kind: "direct", members: [agent.id] });
    expect((await hub.getTopicView(direct.id)).conversationId).toBe(direct.conversationId);
    expect((await api.get("/api/topics")).text).not.toContain(coder.memory);
    expect((await api.post(agents, { ...coder, name: "  CODER " })).data).toMatchObject({ code: "agent_name_in_use" });
    expect((await api.post(agents, { ...coder, name: "Bad", avatar: "https://not.local/avatar" })).status).toBe(400);
    expect((await api.post(agents, { ...coder, name: "Bad", assistant: { defaultModel: "unknown", thinkingLevel: "off" } })).status).toBe(400);
    const updated = await api.post<P.WorkspaceAgent>(agents, { ...coder, id: agent.id, revision: agent.revision, name: "Dev" });
    expect(updated.data).toMatchObject({ topicId: direct.id, revision: 2 });
    expect((await api.post(agents, { ...coder, id: agent.id, revision: agent.revision })).data).toMatchObject({ code: "collaboration_changed" });
    expect((await api.del(agents + "/kulo", { revision: primary.revision })).status).toBe(409);
    expect((await api.patch("/api/topics/" + direct.id, { archived: true })).status).toBe(409);
    await code(hub.deleteTopic(direct.id), "workspace_direct_managed");
    const main = await api.post<P.WorkspaceAgent>(agents, {
      ...coder, id: "kulo", revision: primary.revision, name: "Assistant", avatar: "shiba",
    });
    expect(main.data).toMatchObject({ name: "Assistant", topicId: "root", avatar: "shiba" });
    expect((await hub.harness.snapshot(KuloSettingsDoc, BG))?.presentation).toMatchObject({ agentName: "Assistant", avatar: "shiba" });
    expect((await api.get(preferences)).data).toEqual({ revision: 0, text: "" });
    expect((await api.put(preferences, { revision: 0, text: "concise" })).data).toEqual({ revision: 1, text: "concise" });
    expect((await api.put(preferences, { revision: 0, text: "stale" })).status).toBe(409);
    expect((await api.put(preferences, { revision: 1, text: "x".repeat(16_001) })).status).toBe(400);
    await fx.close();
    const next = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot } });
    expect(await next.hub.collaboration.listAgents()).toEqual([main.data, ...first.data.slice(1), updated.data]);
    expect(await next.hub.collaboration.getPreferences()).toEqual({ revision: 1, text: "concise" });
    expect((await next.hub.getTopicView(direct.id)).conversationId).toBe(direct.conversationId);
    const mem = next.hub.memoryRuntime.builtinMemory;
    const clear = { confirm: true as const, expectedEpoch: mem.getCurrentEpochs().clearTargetEpoch, operationId: "workspace-clear" };
    await mem.clearAll(clear);
    const cleared = await next.hub.collaboration.listAgents();
    expect(cleared.map(a => [a.memory, a.instructions])).toEqual([["", coder.instructions], ["", ""], ["", ""], ["", coder.instructions]]);
    expect(await next.hub.collaboration.getPreferences()).toEqual({ revision: 1, text: "concise" });
    await code(next.hub.collaboration.saveAgent({ ...coder, id: agent.id, revision: updated.data.revision }), "collaboration_changed");
  });

  it("preserves existing plan memberships while excluding the service from new groups, invitations and admin promotions", async () => {
    const { hub } = await createHubFixture();
    const ws = hub.collaboration;
    const main = await ws.saveTopic({ title: "New" });
    expect(main.collaboration?.members).toEqual(["kulo"]);
    const members = ["orchestrator", "kulo"];
    for (const source of ["desktop", "mobile"] as const) {
      await code(ws.saveTopic({ title: "Invalid", members }, undefined, BG, source), "invalid_collaboration");
      await code(ws.saveTopic({ ...update(main), members }, undefined, BG, source), "invalid_collaboration");
    }
    const legacy = await legacyPlanTopic(hub, "Legacy", members, "orchestrator");
    const renamed = await ws.saveTopic({ ...update(legacy), title: "Renamed", members });
    expect(renamed.collaboration).toMatchObject({ members });
    expect((await ws.getEfforts(legacy.id)).members.map(m => m.id)).toEqual(["kulo"]);
    const item = await ws.saveTopic({ title: "New item", parentId: legacy.id }, undefined, BG, "mobile");
    expect(item.collaboration?.members).toEqual(["kulo"]);
    expect(item.collaboration?.adminId).toBeUndefined();
    await code(ws.saveTopic({ title: "New", parentId: legacy.id, members }), "invalid_collaboration");
    const explicit = await legacyPlanTopic(hub, "Explicit", ["orchestrator"], "orchestrator", legacy.id);
    const updated = await ws.saveTopic({ ...update(explicit), title: "Renamed item" });
    expect(updated.collaboration).toMatchObject({ members: ["orchestrator"] });
    expect(updated.collaboration).not.toHaveProperty("adminId");
    expect(renamed.collaboration).not.toHaveProperty("adminId");
    await code(ws.saveTopic({ ...update(renamed), adminId: "kulo" }), "invalid_collaboration");
    const solo = await legacyPlanTopic(hub, "Legacy solo", ["orchestrator"]);
    await code(ws.saveTopic({ title: "Solo item", parentId: solo.id }), "invalid_collaboration");
    expect((await ws.saveTopic({ ...update(solo), title: "Still here" })).collaboration?.members).toEqual(["orchestrator"]);
  });

  it("keeps membership, inherited permissions and parent archival consistent across old and new routes", async () => {
    const { hub, startHttpServer } = await createHubFixture();
    const { api } = await startHttpServer();
    const ws = hub.collaboration;
    const who = await ws.saveAgent(coder);
    const members = ["kulo", who.id];
    const group = (await api.post<P.TopicSummary>(topics, { title: "Build", members, note: "Deadline", avatar: "shiba" })).data;
    expect(group.collaboration).toMatchObject({ kind: "topic", members, revision: 1 });
    expect(group.collaboration).not.toHaveProperty("adminId");
    await code(ws.saveTopic({ ...update(group), adminId: who.id, title: "Bad rename" }), "invalid_collaboration");
    const item = await ws.saveTopic({ title: "Check", parentId: group.id });
    expect(item.collaboration).toMatchObject({ kind: "item", members, done: false });
    expect(item.conversationId).not.toBe(group.conversationId);
    const done = await ws.saveTopic({ ...update(item), done: true });
    expect(done.collaboration).toMatchObject({ done: true, revision: 2 });
    await code(ws.saveTopic({ ...update(item), done: false }), "collaboration_changed");
    for (const bad of [
      { title: "duplicate", members: ["kulo", "kulo"] }, { title: "empty", members: [] },
      { title: "bad", members: ["__proto__"] }, { title: "wrong", adminId: who.id, members: ["kulo"] },
      { title: "deep", parentId: item.id }, { ...update(group), parentId: item.id }, { ...update(done), adminId: "kulo" },
      { title: "Direct", parentId: who.topicId }, { ...update(group), done: true }, { title: "Brief", note: "x".repeat(32001) },
    ]) await code(ws.saveTopic(bad), "invalid_collaboration");
    const solo = await ws.saveTopic({ title: "Solo", parentId: group.id, members: [who.id] });
    await code(ws.deleteAgent(who.id, who.revision), "last_member");
    await code(ws.saveTopic({ ...update(group), members: ["kulo"], adminId: null }), "last_member");
    await code(hub.deleteTopic(group.id), "topic_has_items");
    await hub.patchTopic(solo.id, { archived: true });
    await hub.patchTopic(group.id, { archived: true });
    await code(hub.patchTopic(done.id, { archived: false }), "parent_archived");
    await hub.patchTopic(group.id, { archived: false });
    const listed = async (id: string) => (await hub.listTopics()).find(t => t.id === id)!;
    expect((await listed(done.id)).archived).toBe(false);
    expect((await listed(solo.id)).archived).toBe(true);
    await hub.deleteTopic(solo.id);
    expect((await api.del(agents + "/" + who.id, { revision: who.revision })).ok).toBe(true);
    expect((await listed(who.topicId)).archived).toBe(true);
    expect((await listed(group.id)).collaboration?.members).toEqual(["kulo"]);
    expect((await listed(done.id)).collaboration).toMatchObject({ members: ["kulo"], done: true });
    expect((await listed(done.id)).collaboration?.adminId).toBeUndefined();
  });

  it("rejects stale or duplicate grants and keeps existing project ownership and model choices", async () => {
    const fx = await createHubFixture({ enableLocalEnv: true });
    const { hub } = fx;
    const ws = hub.collaboration;
    const create = async (name: string) => {
      const workspaceDir = join(fx.dir, name);
      mkdirSync(workspaceDir);
      return hub.projects.create({ commandId: "new-" + name, name, deviceId: "local", workspaceDir });
    };
    const p = await create("one"), q = await create("two");
    const dirs = [p, q].map(({ id: projectId, grantRevision }) => ({ projectId, grantRevision }));
    const group = await ws.saveTopic({ title: "Group", directories: dirs });
    const item = await ws.saveTopic({ title: "First", parentId: group.id });
    expect(item.collaboration?.directories).toEqual(dirs);
    await code(ws.saveTopic({ title: "Duplicate", directories: [...dirs, dirs[0]] }), "invalid_collaboration");
    await code(ws.saveTopic({ title: "Old", directories: [{ ...dirs[0], grantRevision: p.grantRevision + 1 }] }), "project_binding_changed");
    await code(hub.projects.moveTopic(group.id, p.id), "workspace_topic_managed");
    const classic = await hub.createTopic("Classic", BG, p.id);
    const child = await ws.saveTopic({ title: "Child", parentId: classic.id });
    expect(child.projectId).toBe(p.id);
    await code(hub.projects.moveTopic(classic.id, null), "workspace_topic_managed");
    const changed = await ws.saveTopic({ ...update(classic), directories: dirs, note: "Keep project" });
    expect(changed.projectId).toBe(p.id);
    expect(changed.assistant).toEqual(classic.assistant);
    expect(changed.collaboration?.legacyAssistant).toEqual(classic.assistant);
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).needsAuthorization[q.id] = true; }, BG);
    await code(ws.saveTopic({ title: "Revoked", directories: dirs }), "project_directory_unavailable");
    expect((await ws.saveTopic({ ...update(item), done: true })).collaboration).toMatchObject({ done: true, directories: dirs });
    await ws.saveTopic({ ...update(group), directories: [dirs[0]] });
    expect((await hub.listTopics()).find(t => t.id === item.id)?.collaboration?.directories).toEqual([dirs[0]]);
  });

  it("automatically archives only completed items and keeps their active siblings and parent visible", async () => {
    const { hub } = await createHubFixture();
    const ws = hub.collaboration;
    const who = await ws.saveAgent(coder);
    const group = await ws.saveTopic({ title: "Project", members: [who.id] });
    const open = await ws.saveTopic({ title: "Review", parentId: group.id });
    const done = await ws.saveTopic({ title: "Setup", parentId: group.id, done: true });
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      for (const id of [open.id, done.id, group.id, who.topicId]) st.topics![id]!.updatedAt = 1;
    }, BG);
    expect(await hub.archiveInactiveTopics()).toMatchObject([{ id: done.id, collaboration: { revision: 2 } }]);
    expect(await hub.archiveInactiveTopics()).toEqual([]);
  });

  it("prevents an edit from replacing a participant in an active turn", async () => {
    const { hub } = await createHubFixture();
    const ws = hub.collaboration;
    const who = await ws.saveAgent(coder);
    const group = await ws.saveTopic({ title: "Group", members: [who.id, "kulo"] });
    const cid = String(group.conversationId);
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.pausedChats ??= {};
      st.pausedChats[cid] = [{ type: "input", requestId: "pending", content: "question", whenBusy: "followUp" }];
    }, BG);
    await code(ws.saveAgent({ ...coder, id: who.id, revision: who.revision }), "collaboration_busy");
    await code(ws.saveTopic({ ...update(group), members: ["kulo"] }), "collaboration_busy");
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      delete st.pausedChats![cid];
      st.workspaceReplies ??= {};
      st.workspaceReplies[cid] = {
        author: { id: "kulo", name: "Kulo" }, remaining: [who.id], revision: 0, sourceSubmissionId: 1, cursor: 0,
      };
    }, BG);
    await code(ws.saveAgent({ ...coder, id: who.id, revision: who.revision }), "collaboration_busy");
    await code(ws.saveTopic({ ...update(group), members: ["kulo"] }), "collaboration_busy");
    expect((await ws.listAgents()).find(a => a.id === who.id)?.revision).toBe(who.revision);
  });
});
