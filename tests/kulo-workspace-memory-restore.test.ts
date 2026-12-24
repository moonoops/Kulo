import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TicketRecord } from "@kulo/protocol";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { workspaceAssignmentRules } from "../packages/hub/src/workspace-assignment.js";
import { workspaceMemoryForExecution } from "../packages/hub/src/workspace-memory-grant.js";
import { createHubFixture, sendAndWait } from "./helpers/hub-harness.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

const models = [{ id: "test-model" }, { id: "test-coder" }];
const assistant = { defaultProvider: "openai", defaultModel: "test-coder", thinkingLevel: "off" as const };
const rule = "以后写报告用中文。";
const order = "以后编程实现都交给 Coder。";
const legacy = (id: string, status: TicketRecord["status"]): TicketRecord => ({
  id, role: "coder", title: "old", goal: "verify", scope: "read only", commandId: id, originTopicId: "root",
  originConversationId: 1, runEpoch: 2, createdAt: 1, updatedAt: 1, workerConversationId: 100, envId: "local",
  readOnly: true, status, workspaceDir: "unused",
});

describe("restoring workspace authorization", () => {
  it("does not resume an in-flight native run from another installation or guess an older member's model", async () => {
    const keyStore = new MemoryKeyStore(), dir = useTempDir("kulo-archive-"), other = useTempDir("kulo-restore-");
    const start = (stateDir: string) => createHubFixture({
      config: { stateDir, roles: {}, identityDir: path.join(stateDir, "identity") },
      hubInit: { dataProtection: { keyStore } }, enableLocalEnv: true, fallback: "收到",
    });
    const mock = installMockExternalWorker({ confirmSelectedModel: true, onRun: ({ emitText }) => { emitText("尚未完成"); } });
    const source = await start(dir);
    const data = source.hub.dataProtection!;
    const key = data.beginKey("owner", false, data.status().version);
    const { version } = await data.confirmKey("owner", key);
    const coder = await saveFixtureMember(source.hub, "Coder", "codex");
    const { id } = await source.hub.dispatchTicket({
      title: "只读", goal: "核实步骤", scope: "不要修改", commandId: "before-restore", memberId: coder.id,
    });
    const snapshot = async (fx: typeof source) => (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    await waitFor(async () => !!(await snapshot(source)).tickets[id]!.externalExecution?.sessionId);
    // Old builds kept the selected assistant only on the direct topic.
    await source.hub.harness.commit(async tx => {
      const state = await tx.doc(KuloStateDoc);
      delete state.workspaceModelsMigrated;
      delete state.workspaceAgents![coder.id]!.assistant;
    }, BG);
    const prior = await snapshot(source);
    expect(prior.topics![coder.topicId]!.assistant?.mainBrain?.clientId).toBe(coder.assistant?.mainBrain?.clientId);
    // Model an older backup made before active-work checks were required.
    const file = await data.backup(version, new AbortController().signal);
    const receiver = await start(other);
    const target = receiver.hub.dataProtection!;
    const { ticket } = await target.verify("owner", async dest => {
      fs.copyFileSync(file.file, dest);
      return key;
    });
    file.dispose();
    await source.hub.stopTicket(id, "原机器已停止");
    await source.close();
    mock.spy.mockClear();
    let restored: typeof source | undefined;
    await target.restart(target.takeRestore("owner", ticket), {
      close: receiver.close, start: async () => { restored = await start(other); }, onFailure: e => { throw e; },
    });
    for (let i = 0; i < 2; ++i) {
      const fx = i ? await start(other) : restored!;
      const state = await snapshot(fx);
      expect(fx.hub.memoryRuntime.builtinMemory.replicaPaused).toBe(true);
      expect(state.workspaceModelsMigrated).toBe(true);
      expect(Object.values(state.workspaceAgents!).filter(m => m.name === "Coder")).toHaveLength(1);
      expect(state.workspaceAgents![coder.id]?.assistant?.mainBrain).toEqual(coder.assistant!.mainBrain);
      const job = state.tickets[id]!;
      expect(job.status).toBe("stopped");
      expect(job.externalExecution?.sessionId).toBe(prior.tickets[id]!.externalExecution!.sessionId);
      expect(job.memberExecution).toEqual(prior.tickets[id]!.memberExecution);
      expect(job.runEpoch).toBe(prior.tickets[id]!.runEpoch + 1);
      expect(job.activeTaskId).toBeUndefined();
      expect(state.slots.holders).not.toContain(id);
      await fx.close();
    }
    expect(mock.spy.mock.calls.filter(([, request]) => "runId" in request || request.operation === "run")).toEqual([]);
  }, 25_000);

  it.each([false, true])("keeps the member and original chat while checking whether grants changed after backup (%s)", async stale => {
    const stateDir = useTempDir("kulo-review-"), keyStore = new MemoryKeyStore();
    const prompts: string[] = [];
    const start = () => createHubFixture({
      config: { stateDir, identityDir: path.join(stateDir, "identity"), model: { subscriptionModels: { openai: models } } },
      hubInit: { dataProtection: { keyStore } }, scripted: { models },
      respond: ctx => { prompts.push(JSON.stringify(ctx.messages)); return "收到"; },
    });
    const source = await start();
    const data = source.hub.dataProtection!;
    const key = data.beginKey("owner", false, data.status().version);
    const { version } = await data.confirmKey("owner", key);
    const coder = await source.hub.collaboration.saveAgent({ name: "Coder", assistant, instructions: "", memory: "旧的本人笔记" });
    const evolver = (await source.hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    const disabled = await source.hub.collaboration.saveAgent({ ...evolver, enabled: false, name: "小结" });
    await source.hub.collaboration.savePreferences({ text: "写报告用表格", revision: 0 });
    await sendAndWait(source.hub, order, { topicId: "root" });
    await sendAndWait(source.hub, "旧记录合成样本紫色灯塔", { topicId: "root" });
    await sendAndWait(source.hub, rule, { topicId: coder.topicId });
    const snapshot = async (fx: typeof source) => (await fx.hub.harness.snapshot(KuloStateDoc, BG))!;
    const original = await snapshot(source);
    expect(original.workspaceMemory?.entries[0]?.owner).toBe(coder.id);
    expect(workspaceAssignmentRules(original, 1)).toHaveLength(1);
    if (stale) await source.hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.tickets.old = { ...legacy("old", "waiting"), wakePending: true, waiting: { reason: "env", since: 1 } };
      st.tickets.done = { ...legacy("done", "ready"), finalRelayPending: true, finalRelay: {
        runEpoch: 2, taskId: 4, key: "old-key", state: "pending",
      } };
      st.tickets.failed = { ...legacy("failed", "failed"), recovery: {
        rootTicketId: "failed", attempts: 0, startedAt: 1, deadlineAt: 2, nextAttemptAt: 1, state: "recovering",
      } };
    }, BG);
    const file = await data.backup(version, new AbortController().signal);
    const { ticket } = await data.verify("owner", async target => {
      fs.copyFileSync(file.file, target);
      return key;
    });
    file.dispose();
    // Revoke only *after* archive validation, before the final shutdown.
    if (stale) {
      await sendAndWait(source.hub, "忘掉写报告用中文的约定。", { topicId: coder.topicId });
      expect((await snapshot(source)).workspaceMemory?.entries).toHaveLength(0);
    }
    let restored: typeof source | undefined;
    await data.restart(data.takeRestore("owner", ticket), {
      close: source.close, start: async () => { restored = await start(); }, onFailure: e => { throw e; },
    });
    for (let i = 0; i < 2; i++) {
      const fx = i ? await start() : restored!;
      expect(fx.hub.dataProtection!.status().restored === ticket).toBe(true);
      const state = await snapshot(fx);
      const memory = await fx.hub.harness.snapshot(BuiltinMemoryDoc, BG);
      expect(state.workspaceAgents?.evolver).toEqual(disabled);
      expect(state.topics![disabled.topicId]!.conversationId).toBe(original.topics![disabled.topicId]!.conversationId);
      expect(Object.values(state.topics!).filter(t => t.collaboration?.kind === "direct" && t.collaboration.members[0] === "evolver")).toHaveLength(1);
      await expect(fx.hub.sendUserMessage("旧客户端", { topicId: disabled.topicId })).rejects.toMatchObject({ code: "workspace_agent_disabled" });
      expect(!!memory?.unverifiedReplica).toBe(stale);
      expect(fx.hub.memoryRuntime.builtinMemory.replicaPaused).toBe(stale);
      expect((await fx.hub.collaboration.listAgents()).filter(a => a.name === "Coder")).toMatchObject([
        { id: coder.id, assistant: { defaultModel: "test-coder" }, memory: expect.stringContaining("写报告用中文") },
      ]);
      expect((await fx.hub.getTopicView(coder.topicId, BG)).messages.some(m => m.text === rule)).toBe(true);
      expect(workspaceAssignmentRules(state, 1)).toHaveLength(stale ? 0 : 1);
      expect(state.workspaceAssignments?.rules).toHaveLength(1);
      const profile = workspaceMemoryForExecution(state, coder.id, "写报告", !memory?.unverifiedReplica);
      if (stale) {
        expect(profile.text).toBe("");
        expect(state.tickets.old).toMatchObject({ status: "stopped", autoRecoverySuppressed: true, runEpoch: 3 });
        expect(state.tickets.old?.memberExecution).toBeUndefined();
        expect(state.tickets.failed?.recovery).toBeUndefined();
        expect(state.tickets.done).toMatchObject({ status: "ready", finalRelay: { state: "withheld" } });
      } else {
        expect(profile.text).toContain("写报告用中文");
        expect(profile.text).toContain("写报告用表格");
      }
      await sendAndWait(fx.hub, "写报告", { topicId: coder.topicId });
      if (stale) expect(prompts.at(-1)).not.toMatch(/旧的本人笔记|写报告用中文|写报告用表格/);
      else expect(prompts.at(-1)).toContain("写报告用中文");
      await sendAndWait(fx.hub, "前面说了什么？", { topicId: "root" });
      if (stale) expect(prompts.at(-1)).not.toContain("紫色灯塔");
      if (i && stale) {
        await sendAndWait(fx.hub, order, { topicId: "root" });
        expect(workspaceAssignmentRules(await snapshot(fx), 1)).toMatchObject([{ memberId: coder.id, version: 2 }]);
        await fx.hub.collaboration.savePreferences(await fx.hub.collaboration.getPreferences());
        expect(workspaceMemoryForExecution(await snapshot(fx), coder.id, "写报告", false).text).toBe("写报告用表格");
      }
      await fx.close();
    }
  }, 25_000);
});
