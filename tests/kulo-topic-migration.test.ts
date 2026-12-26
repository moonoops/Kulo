import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ProjectView, TopicSummary } from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { historyAccess, historyView } from "../packages/hub/src/authorized-history-access.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { assertMediaTarget } from "../packages/hub/src/upload-access.js";
import { workspaceProjectAllowed } from "../packages/hub/src/workspace-context.js";
import { createHubFixture, seedKuloTicket, sendAndWait, waitForTopicSettled } from "./helpers/hub-harness.js";

const models = [{ id: "test-model" }, { id: "other" }];
const config = { model: { subscriptionModels: { openai: models } } };
const setup = { enableLocalEnv: true, scripted: { models }, config };
type Fixture = Awaited<ReturnType<typeof createHubFixture>>;
const ref = (p: ProjectView) => ({ projectId: p.id, grantRevision: p.grantRevision });
const edit = (t: TopicSummary) => ({ id: t.id, revision: t.collaboration!.revision });
const byId = (ts: TopicSummary[], id: string) => ts.find(t => t.id === id)!;
async function grant(fx: Fixture, subdir: string, name = subdir) {
  const workspaceDir = join(fx.dir, subdir);
  mkdirSync(workspaceDir);
  return fx.hub.projects.create({ name, workspaceDir, deviceId: "local", commandId: subdir });
}
async function reopen(fx: Fixture) {
  const { stateDir, localEnvRoot, identityDir } = fx;
  await fx.close();
  return createHubFixture({ ...setup, config: { ...config, stateDir, localEnvRoot, identityDir } });
}

describe("legacy chat navigation", () => {
  it("keeps separate identities, messages, attachments, original model and unmarked history across upgrades", async () => {
    const fx = await createHubFixture(setup);
    const a = await grant(fx, "alpha", "同名"), b = await grant(fx, "beta", "同名");
    const old = await fx.hub.createTopic("旧记录", BG, a.id);
    const other = await fx.hub.createTopic("旧记录", BG, b.id);
    const archived = await fx.hub.createTopic("已归档", BG, a.id);
    await fx.hub.patchTopic(archived.id, { archived: true });
    const attachment = fx.hub.uploads.saveUpload({ name: "plan.txt", bytes: Buffer.from("plan"), ownerId: "local" });
    await sendAndWait(fx.hub, "保留原文", { topicId: old.id, principalId: "local", attachments: [attachment] });
    await waitForTopicSettled(fx.hub, old.id);
    const messages = (await fx.hub.getTopicView(old.id)).messages;
    expect(JSON.stringify(messages)).toContain("plan.txt");
    const [main] = await fx.hub.collaboration.listAgents();
    await fx.hub.collaboration.saveAgent({ ...main, assistant: { ...main!.assistant!, defaultModel: "other" } });
    const next = await reopen(fx);
    const { hub } = next;
    const topics = await hub.listTopics();
    const parents = topics.filter(t => t.title === "同名");
    expect(parents).toHaveLength(2);
    const item = byId(topics, old.id);
    expect(item).toMatchObject({ conversationId: old.conversationId, projectId: a.id, assistant: old.assistant,
      collaboration: { kind: "item", members: ["kulo"], directories: [ref(a)], legacyAssistant: old.assistant } });
    const parent = byId(parents, item.collaboration!.parentId!);
    expect(parent.collaboration).toMatchObject({ kind: "topic", directories: [ref(a)] });
    expect(byId(topics, other.id).collaboration!.parentId).not.toBe(parent.id);
    expect(byId(topics, archived.id)).toMatchObject({ archived: true, collaboration: { parentId: parent.id } });
    expect((await hub.getTopicView(item.id)).messages).toEqual(messages);
    expect(item.collaboration).not.toHaveProperty("done");
    const renamed = await hub.collaboration.saveTopic({ ...edit(item), title: "改名" });
    expect(renamed.collaboration).not.toHaveProperty("done");
    await sendAndWait(hub, "继续", { topicId: old.id });
    await waitForTopicSettled(hub, old.id);
    expect(next.scripted!.calls.at(-1)?.modelId).toBe("test-model");
    const done = await hub.collaboration.saveTopic({ ...edit(renamed), done: true });
    expect(done.collaboration?.done).toBe(true);
    await hub.patchTopic(parent.id, { archived: true });
    await hub.patchTopic(parent.id, { archived: false });
    const again = await reopen(next);
    const all = await again.hub.listTopics();
    expect(all.filter(t => t.title === "同名").map(t => t.id).sort()).toEqual(parents.map(p => p.id).sort());
    expect(byId(all, archived.id).archived).toBe(true);
    expect(byId(all, item.id).collaboration).toMatchObject({ parentId: parent.id, done: true });
  });

  it("never turns a new, linked or subsequently unlinked folder into an extra topic", async () => {
    const fx = await createHubFixture(setup);
    const empty = await grant(fx, "empty"), linked = await grant(fx, "linked");
    await grant(fx, "pending");
    const topic = await fx.hub.collaboration.saveTopic({ title: "Modern", directories: [ref(linked)] });
    await fx.hub.harness.commit(async tx => {
      const db = await tx.doc(KuloProjectsDoc);
      delete db.projectTopics?.[empty.id];
      delete db.projectTopics?.[linked.id];
    }, BG);
    const next = await reopen(fx);
    const all = await next.hub.listTopics();
    const parent = all.find(t => t.title === "empty");
    expect(parent?.collaboration?.directories).toEqual([ref(empty)]);
    expect(all.some(t => ["pending", "linked"].includes(t.title))).toBe(false);
    await next.hub.collaboration.saveTopic({ ...edit(topic), directories: [] });
    await next.hub.deleteTopic(parent!.id);
    const again = await reopen(next);
    expect((await again.hub.listTopics()).some(t => ["empty", "pending", "linked"].includes(t.title))).toBe(false);
    expect(await again.hub.projects.list()).toHaveLength(3);
  });

  it("does not silently rebind history on unlink, reauthorization, or a change of directory", async () => {
    const fx = await createHubFixture(setup);
    const p = await grant(fx, "archive"), other = await grant(fx, "another");
    const old = await fx.hub.createTopic("Preserve", BG, p.id);
    const { hub, scripted } = await reopen(fx);
    const list = await hub.listTopics();
    const item = byId(list, old.id);
    expect(item.collaboration?.kind).toBe("item");
    const parent = byId(list, item.collaboration!.parentId!);
    await hub.deleteTopic(item.id);
    await hub.projects.restoreTopic(item.id);
    const current = async () => byId(await hub.listTopics(), old.id);
    const denied = async () => {
      await expect(hub.sendUserMessage("do not send", { topicId: old.id })).rejects.toMatchObject({ code: "project_binding_changed" });
      await expect(assertMediaTarget(hub.harness, { topicId: old.id }, BG)).rejects.toMatchObject({ code: "project_binding_changed" });
      expect(scripted!.calls).toHaveLength(0);
    };
    const replaced = await hub.collaboration.saveTopic({ ...edit(parent), directories: [ref(other)] });
    expect(workspaceProjectAllowed(await current(), p)).toBe(false);
    expect(workspaceProjectAllowed(await current(), other)).toBe(false);
    await denied();
    await hub.collaboration.saveTopic({ ...edit(replaced), directories: [ref(p), ref(other)] });
    expect(workspaceProjectAllowed(await current(), p)).toBe(true);
    expect(workspaceProjectAllowed(await current(), other)).toBe(false);
    await hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).projects[p.id]!.grantRevision++; }, BG);
    expect(workspaceProjectAllowed(await current(), await hub.projects.get(p.id))).toBe(false);
    await denied();
  });

  it("defers active work, approvals and existing parents without duplicating or reassigning them", async () => {
    const fx = await createHubFixture(setup);
    const { hub } = fx;
    const p = await grant(fx, "active");
    const chat = (title: string) => hub.createTopic(title, BG, p.id);
    const ready = await chat("Ready"), running = await chat("Busy"), waiting = await chat("Waiting");
    const managed = await chat("Own group"), deleted = await chat("Deleted");
    const child = await hub.collaboration.saveTopic({ title: "Existing", parentId: managed.id });
    await hub.deleteTopic(deleted.id);
    const approval = await hub.actionConfirmations.createPendingOrchestratorRequest({
      conversationId: waiting.conversationId, kind: "host_action", fingerprint: "review",
      payload: { kind: "host_action", envId: "local", envName: "Test", summary: "Review", commands: [] },
    });
    await seedKuloTicket(hub, "local", "running", { originTopicId: running.id, originConversationId: running.conversationId,
      role: "original", projectId: p.id, workspaceDir: p.workspaceDir, grantRevision: p.grantRevision });
    const before = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets.running;
    await hub.collaboration.migrateLegacyProjects();
    const topics = await hub.listTopics();
    const parentId = byId(topics, ready.id).collaboration?.parentId;
    expect(parentId).toBeTruthy();
    for (const t of [running, waiting, managed]) expect(byId(topics, t.id).collaboration).toBeUndefined();
    expect(byId(topics, child.id).collaboration).toEqual(child.collaboration);
    expect(byId(topics, deleted.id)).toBeUndefined();
    expect((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets.running).toEqual(before);
    expect(await hub.actionConfirmations.getById(approval.id)).toEqual(approval);
    await hub.actionConfirmations.resolveProgrammatically(approval.id, { status: "denied", resultSummary: "Cancelled" });
    await hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).tickets.running!.status = "stopped"; }, BG);
    await hub.collaboration.migrateLegacyProjects();
    const after = await hub.listTopics();
    for (const t of [ready, waiting, running]) expect(byId(after, t.id).collaboration?.parentId).toBe(parentId);
    expect(after.filter(t => t.title === p.name)).toHaveLength(1);
    expect(fx.scripted!.calls).toHaveLength(0);
  });

  it("keeps restored folders locked and preserves the personal-history boundary even after approval", async () => {
    const fx = await createHubFixture(setup);
    const { hub } = fx;
    const p = await grant(fx, "restored");
    const old = await hub.createTopic("Private", BG, p.id);
    await hub.harness.commit(async tx => {
      const db = await tx.doc(KuloProjectsDoc);
      db.projects[p.id]!.requiresAuthorization = true;
      db.needsAuthorization[p.id] = true;
      (await tx.doc(BuiltinMemoryDoc)).historyConsent = { revision: 1, grants: {} };
    }, BG);
    await hub.collaboration.migrateLegacyProjects();
    const item = byId(await hub.listTopics(), old.id);
    expect(item.collaboration?.legacyGrantRevision).toBe(p.grantRevision);
    await expect(assertMediaTarget(hub.harness, { topicId: old.id }, BG)).rejects.toMatchObject({ code: "project_directory_unavailable" });
    await expect(hub.sendUserMessage("Blocked", { topicId: item.id })).rejects.toMatchObject({ code: "project_directory_unavailable" });
    expect(fx.scripted!.calls).toHaveLength(0);
    await hub.projects.ensureAuthorized(p.id, BG, p);
    expect(await assertMediaTarget(hub.harness, { topicId: old.id }, BG)).toBe(p.id);
    await hub.harness.commit(async tx => {
      const access = await historyAccess(tx, { active: () => true, shared: () => true, redact: text => text });
      expect(access.allowed.has(item.conversationId)).toBe(true);
      const root = historyView(access, Number(hub.rootConversation.id), "personal", "search");
      expect(root.sources.map(s => s.cid)).not.toContain(item.conversationId);
      expect(historyView(access, item.conversationId, "project", "owner").sources.map(s => s.cid)).toEqual([old.conversationId]);
    }, BG);
  });
});
