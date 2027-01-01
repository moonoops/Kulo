import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AmbientModelService } from "../packages/hub/src/ambient-model-service.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { syncContinuityHighwaterAfterCommit } from "../packages/hub/src/goal-convergence-helpers.js";
import { computeWorkTargetAuthEpoch, type WorkAuthorityGrant } from "../packages/hub/src/schedule-authority.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createGoalInDoc, scheduleCheckBackInDoc, WorkContinuityDoc } from "../packages/hub/src/work-continuity-doc.js";
import { isGoalWorkAuthorityLiveInDocs, isWorkGrantLiveInDocs, WorkHandoffDoc } from "../packages/hub/src/work-handoff-mailbox.js";
import { migrateGroupRoles } from "../packages/hub/src/workspace-group-migration.js";
import { workspaceInboxBinding } from "../packages/hub/src/workspace-inbox-binding.js";
import { workspaceRoute } from "../packages/hub/src/workspace-routing.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const f = await createHubFixture({ fallback: "ok" });
  const watcher = await f.hub.collaboration.saveAgent({ name: "Rae", instructions: "", memory: "" });
  const topic = await f.hub.collaboration.saveTopic({ title: "Review", members: ["kulo", watcher.id] });
  const config = { stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot };
  return { ...f, topic, watcher, config };
}

describe("removing legacy group roles", () => {
  it("retains live transfers and check-backs across an actual restart without reviving stale authority or freezing a valid goal", async () => {
    const { hub, watcher, topic, config, close } = await setup();
    const old = await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), cont = await tx.doc(WorkContinuityDoc);
      const handoff = await tx.doc(WorkHandoffDoc), asst = await tx.doc(AssistantDoc);
      const grants = handoff.grants;
      const grant = (key: string, kind: WorkAuthorityGrant["kind"]) => {
        const g: WorkAuthorityGrant = { targetKey: key, kind, topicId: topic.id, ownerId: watcher.id, supervisors: [],
          generation: 1, ownerSource: "self", ownerTransferred: true, revision: 1, authEpoch: "", updatedAt: 1 };
        g.authEpoch = computeWorkTargetAuthEpoch(st, asst, g);
        grants[key] = g;
        return g;
      };
      // A stale pre-role signature would otherwise become valid when the field disappears.
      grant("ticket:stale", "ticket");
      st.topics![topic.id]!.collaboration!.adminId = "kulo";
      const g = grant("topic:" + topic.id, "topic");
      handoff.grantRevisionSeq = 1;
      handoff.transferReceipts = { "1": { entryId: 1, mode: "owner", normalizedTargetKey: g.targetKey, targetKind: "topic",
        targetAgentId: watcher.id, grant: { ...g }, at: 1 } };
      const inferred = grant("ticket:no-author", "ticket");
      inferred.ownerTransferred = false; inferred.ownerSource = "native";
      grants[inferred.targetKey] = inferred;
      const target = { topicId: topic.id, conversationId: topic.conversationId, deliveryTarget: "reply", stopCondition: "done" };
      const goal = createGoalInDoc(cont, st, asst, { ...target, id: "g", userWords: "verify", assistantDistillation: "inspect", owner: watcher.id });
      scheduleCheckBackInDoc(cont, { ...target, id: "cb", title: "check", goalId: goal.id, dueAt: Date.now() + 86400000 });
      return { grantEpoch: g.authEpoch, goalEpoch: goal.authEpoch };
    }, BG);
    await close();
    const next = await createHubFixture({ config });
    const inspect = () => next.hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), cont = await tx.doc(WorkContinuityDoc), asst = await tx.doc(AssistantDoc);
      const handoff = await tx.doc(WorkHandoffDoc), g = handoff.grants["topic:" + topic.id]!;
      const goal = cont.goals.g!;
      expect(st.topics![topic.id]!.collaboration).not.toHaveProperty("adminId");
      expect(st.topics![topic.id]!.collaboration!.revision).toBe(topic.collaboration!.revision);
      expect(isWorkGrantLiveInDocs(handoff, st, asst, g)).toBe(true);
      expect(g.ownerId).toBe(watcher.id);
      expect(g.authEpoch).not.toBe(old.grantEpoch);
      expect(handoff.transferReceipts?.["1"]?.grant.authEpoch).toBe(g.authEpoch);
      for (const id of ["ticket:stale", "ticket:no-author"]) expect(isWorkGrantLiveInDocs(handoff, st, asst, handoff.grants[id])).toBe(false);
      expect(isGoalWorkAuthorityLiveInDocs(handoff, st, asst, goal, cont)).toBe(true);
      expect(goal.backupFrozen).not.toBe(true);
      expect(goal.authEpoch).not.toBe(old.goalEpoch);
      expect(cont.checkBacks.cb).toMatchObject({ status: "pending", goalAuthEpoch: goal.authEpoch });
      const before = cont.mutationEpoch;
      await migrateGroupRoles(tx, st, await tx.doc(KuloSettingsDoc), config.stateDir);
      expect(cont.mutationEpoch).toBe(before);
    }, BG);
    await inspect();
  });

  it("does not sign a divergent snapshot or advance its continuity counter", async () => {
    const { hub, watcher, topic, stateDir } = await setup();
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![topic.id]!.collaboration!.adminId = "kulo";
      createGoalInDoc(await tx.doc(WorkContinuityDoc), st, await tx.doc(AssistantDoc), {
        id: "g", topicId: topic.id, conversationId: topic.conversationId, deliveryTarget: "reply", stopCondition: "done",
        userWords: "verify", assistantDistillation: "inspect", owner: watcher.id,
      });
    }, BG);
    await syncContinuityHighwaterAfterCommit(hub.harness, stateDir, Date.now(), BG);
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), cont = await tx.doc(WorkContinuityDoc), goal = cont.goals.g!;
      const before = cont.mutationEpoch, auth = goal.authEpoch;
      goal.revision++;
      await migrateGroupRoles(tx, st, await tx.doc(KuloSettingsDoc), stateDir);
      expect(st.topics![topic.id]!.collaboration).not.toHaveProperty("adminId");
      expect(cont.mutationEpoch).toBe(before);
      expect(goal.authEpoch).toBe(auth);
      expect(isGoalWorkAuthorityLiveInDocs(await tx.doc(WorkHandoffDoc), st, await tx.doc(AssistantDoc), goal, cont)).toBe(false);
    }, BG);
  });

  it("migrates an unselected and a selected queued message, preserving the exact original selections on restart", async () => {
    const { hub, watcher, topic, config, close } = await setup();
    const gate = createGate();
    const router = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson").mockImplementation(async () => { await gate.promise; return '{"id":"kulo"}'; });
    const base = { type: "chat.send" as const, topicId: topic.id };
    try {
      await hub.deliverClientMessage({ ...base, content: "谁能看看？", requestId: "m1" });
      await waitFor(() => router.mock.calls.length);
      const content = "@Rae 也看看";
      await hub.deliverClientMessage({ ...base, content, requestId: "m2", ...picked(content, watcher) });
      await hub.harness.commit(async tx => {
        const st = await tx.doc(KuloStateDoc), cfg = await tx.doc(KuloSettingsDoc);
        const t = st.topics![topic.id]!;
        t.collaboration!.adminId = watcher.id;
        const route = workspaceRoute(st, t, cfg.presentation.agentName, cfg.model, cfg.externalClients)!;
        const rows = st.workspaceInbox![String(t.conversationId)]!;
        expect(rows.map(r => r.selected)).toEqual([[], [watcher.id]]);
        for (const row of rows) row.binding = workspaceInboxBinding(st, route, cfg, watcher.id);
      }, BG);
      await close();
    } finally { gate.resolve(); }
    const recovered = vi.spyOn(AmbientModelService.prototype, "completeDedicatedBackgroundJson").mockResolvedValue('{"id":"kulo"}');
    const next = await createHubFixture({ config, fallback: "ok" });
    const view = () => next.hub.getTopicView(topic.id, BG);
    await waitFor(async () => (await view()).messages.length === 4, 5000);
    const messages = (await view()).messages;
    expect(messages.slice(2)).toEqual(expect.arrayContaining([
      expect.objectContaining({ author: expect.objectContaining({ id: "kulo" }), workspaceSourceMessageId: messages[0]?.id }),
      expect.objectContaining({ author: expect.objectContaining({ id: watcher.id }), workspaceSourceMessageId: messages[1]?.id }),
    ]));
    expect(recovered.mock.calls.filter(([p]) => p.diagnosticPurpose === "group_routing")).toHaveLength(1);
  });
});
