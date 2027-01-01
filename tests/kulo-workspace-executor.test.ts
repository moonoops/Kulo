import { join } from "node:path";
import { defaultRolePresets } from "@kulo/protocol";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { assertExactWorkerAccess, evaluateTicketAgentBlock } from "../packages/hub/src/agent-routing.js";
import { memberGrantKey } from "../packages/hub/src/workspace-binding.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { workspaceCandidates } from "../packages/hub/src/workspace-executor.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { allToolResultsText, collectContextTools, createHubFixture, extractSystemText, toolTurn, type HubFixture } from "./helpers/hub-harness.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { waitFor, writeTree } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const models = [{ id: "test-model" }, { id: "coder-api" }, { id: "designer-api" }];
const assistant = { defaultProvider: "openai", defaultModel: "coder-api", thinkingLevel: "off" as const };
const params = { command_id: "run1", title: "对比", goal: "核对两版操作流程", scope: "仅生成报告", inline_wait_ms: 0 };
const jobs = async (fx: HubFixture) => Object.values((await fx.hub.harness.snapshot(KuloStateDoc, BG))?.tickets ?? {});
const results = (fx: HubFixture) => fx.scripted!.calls.map(c => allToolResultsText(c.ctx)).join("").slice(-900);
const messages = async (fx: HubFixture, tid: string) => (await fx.hub.getTopicView(tid, BG)).messages;
const sent = async (fx: HubFixture, tid: string) => waitFor(async () => {
  const t = (await jobs(fx))[0];
  return t?.finalRelay?.state === "submitted" && (await messages(fx, tid)).some(m => m.text.includes("核对完毕")) && t;
}, { timeoutMs: 4500, diagnose: async () => ({ calls: fx.scripted!.calls.map(c => [c.modelId, c.role]),
  jobs: (await jobs(fx)).map(t => [t.status, t.latestReport, t.finalRelay?.state]), tools: results(fx) }) });

async function setup(withLegacy = false) {
  let target: string | undefined, selected = "";
  const fx = await createHubFixture({
    config: { roles: withLegacy ? { writer: {
      ...defaultRolePresets().writer!, label: "Coder", modelId: "designer-api", prompt: "LEGACY-PROMPT",
    } } : {}, externalClients: {}, model: { subscriptionModels: { openai: models } } },
    scripted: { models }, enableLocalEnv: true,
    worker: assignmentWorker(() => selected, params.goal, "实际完成 5 → 3"),
    orchestrator: [() => toolTurn("kulo_dispatch", target ? { ...params, member_id: target } : params), "已开始", "核对完毕"],
  });
  const coder = await fx.hub.collaboration.saveAgent({ name: "Coder", assistant, instructions: "只核对指定的版本", memory: "PRIVATE-CODER" });
  selected = coder.id;
  const designer = await fx.hub.collaboration.saveAgent({ name: "Designer", assistant: { ...assistant, defaultModel: "designer-api" }, instructions: "视觉", memory: "PRIVATE-DESIGN" });
  const topic = await fx.hub.collaboration.saveTopic({ title: "测试群", members: ["kulo", coder.id] });
  return { fx, coder, designer, topic, choose: (id: string) => { target = id; } };
}

describe("member dispatch from an actual chat turn", () => {
  it("removes a disabled custom member from discovery and refuses stale dispatches until re-enabled", async () => {
    const { fx, coder, designer, choose } = await setup();
    const { hub } = fx;
    const candidates = () => hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      return workspaceCandidates(st, st.topics!.root!.conversationId, await tx.doc(KuloSettingsDoc)).map(m => m.id);
    }, BG);
    choose(coder.id);
    const { id, name, revision } = coder;
    const disabled = await hub.collaboration.saveAgent({ id, name, revision, enabled: false });
    expect(await candidates()).toEqual([designer.id]);
    const request = { commandId: "manual", title: "对比", goal: "比较两版设置流程", scope: "报告", memberId: id };
    await expect(hub.dispatchTicket(request)).rejects.toMatchObject({ code: "workspace_agent_disabled" });
    await (await hub.sendUserMessage("比较两版设置流程，写一份报告", { topicId: "root", requestId: "stale" }, BG)).wait(BG);
    expect(await jobs(fx)).toHaveLength(0);
    expect(fx.scripted!.calls.filter(c => c.role === "worker")).toHaveLength(0);
    await hub.collaboration.saveAgent({ id, name, revision: disabled.revision, enabled: true });
    expect(await candidates()).toContain(id);
    await hub.dispatchTicket({ ...request, commandId: "reenabled" });
    await waitFor(() => fx.scripted!.calls.some(c => c.role === "worker" && c.modelId === "coder-api"));
  });

  it.each(["direct", "root", "group", "delegate", "autonomous"])("runs the same member and returns once via %s", async route => {
    const { fx, coder, topic } = await setup();
    const delegated = ["root", "delegate", "autonomous"].includes(route);
    const tid = route === "direct" ? coder.topicId : ["group", "delegate"].includes(route) ? topic.id : "root";
    const text = (route === "group" ? "@Coder " : route === "root" ? "让 Coder " : route === "delegate" ? "@Kulo 让 Coder " : "") + "比较两版设置流程，写一份报告";
    const selection = route === "group" ? picked(text, coder) : route === "delegate" ? picked(text, mainMember) : {};
    const opts = { topicId: tid, requestId: "send1", ...selection };
    await fx.hub.sendUserMessage(text, opts, BG);
    const own = await sent(fx, tid);
    expect(own.executionRoute?.kind).toBe("own");
    const t = delegated ? (await jobs(fx)).find(j => j.executionRoute?.kind === "assignment")! : own;
    if (delegated) {
      expect(own.memberExecution).toMatchObject({ memberId: "kulo", mode: "self" });
      expect(own.executionRoute).toMatchObject({ requiredMemberIds: route === "autonomous" ? [] : [coder.id] });
      expect(t.executionRoute).toMatchObject({ parentId: own.id, accepted: { runEpoch: t.runEpoch } });
      expect(t.finalRelay).toBeUndefined();
    }
    expect(t.memberExecution).toMatchObject({ memberId: coder.id, authorId: delegated ? "kulo" : coder.id, mode: delegated ? "delegated" : "self" });
    expect(t.originTopicId).toBe(tid);
    const cfg = (await fx.hub.harness.snapshot(KuloSettingsDoc, BG))!;
    expect(cfg.roles).toEqual({});
    expect(t.executionVersion).toBe("member-v2");
    const incomplete = { ...t, memberExecution: undefined };
    const old = new Proxy({}, { get: () => { throw new Error("legacy lookup"); } });
    expect(evaluateTicketAgentBlock(incomplete, old)).toContain("绑定");
    expect(() => assertExactWorkerAccess(incomplete, cfg, undefined)).toThrow(/绑定/);
    const calls = fx.scripted!.calls.filter(c => c.role === "worker");
    const workers = calls.filter(c => c.modelId === "coder-api");
    expect(workers).toHaveLength(1);
    expect(extractSystemText(workers[0]!.ctx)).toContain("只核对指定的版本");
    expect(collectContextTools(workers[0]!.ctx).has("kulo_work")).toBe(false);
    expect(JSON.stringify(calls)).not.toContain("PRIVATE-");
    const answers = (await messages(fx, tid)).filter(m => m.role === "assistant" && m.text.includes("核对完毕"));
    expect(answers).toHaveLength(1);
    expect(answers[0]?.author?.id).toBe(delegated ? "kulo" : coder.id);
    expect(fx.scripted!.calls.filter(c => c.role === "orchestrator").at(-1)?.modelId).toBe(delegated ? "test-model" : "coder-api");
    await fx.hub.sendUserMessage(text, opts, BG);
    expect(await jobs(fx)).toHaveLength(delegated ? 2 : 1);
  });

  it("ignores a namesake Worker in an upgraded store, and rejects a direct legacy request", async () => {
    const { fx, coder } = await setup(true);
    const old = (await fx.hub.harness.snapshot(KuloSettingsDoc, BG))!.roles.writer!;
    expect(old.label).toBe("Coder");
    const base = { commandId: "old", goal: "比较两版设置流程", title: "对比", scope: "报告" };
    await expect(fx.hub.dispatchTicket({ ...base, role: old.id })).rejects.toMatchObject({ code: "member_unavailable" });
    await expect(fx.hub.dispatchTicket({ ...base, role: old.label, memberId: coder.id })).rejects.toMatchObject({ code: "member_unavailable" });
    await expect(fx.hub.dispatchTicket({ ...base, parentTicketId: "T-0001", memberId: coder.id })).rejects.toMatchObject({ code: "member_delegation_denied" });
    expect(await jobs(fx)).toHaveLength(0);
    await fx.hub.sendUserMessage("请让 Coder 比较两版设置流程，写一份报告", { topicId: "root", requestId: "current" }, BG);
    const own = await sent(fx, "root");
    const ticket = (await jobs(fx)).find(t => t.executionRoute?.kind === "assignment")!;
    expect(ticket.executionRoute).toMatchObject({ parentId: own.id, accepted: { runEpoch: ticket.runEpoch } });
    expect(ticket.memberExecution?.memberId).toBe(coder.id);
    expect(ticket.role).not.toBe(old.id);
    expect(fx.scripted!.calls.filter(c => c.role === "worker" && c.modelId === "coder-api")).toHaveLength(1);
    expect(fx.scripted!.calls.some(c => c.modelId === "designer-api")).toBe(false);
    expect(JSON.stringify(fx.scripted!.calls)).not.toContain("LEGACY-PROMPT");
    expect(await jobs(fx)).toHaveLength(2);
  });

  it("binds the explicitly authorized directory during a direct chat even when dispatch omits project_id", async () => {
    const { fx, coder } = await setup();
    const workspaceDir = join(fx.dir, "old-new");
    writeTree(workspaceDir, { "before.txt": "旧版", "after.txt": "新版" });
    const project = await fx.hub.projects.create({ commandId: "direct-project", name: "设置交互", deviceId: "local", workspaceDir });
    await fx.hub.sendUserMessage("请比较目录（" + workspaceDir + "）里的两版流程，写一份对比报告", { topicId: coder.topicId, requestId: "direct" }, BG);
    const ticket = await sent(fx, coder.topicId);
    expect(ticket).toMatchObject({ projectId: project.id, grantRevision: project.grantRevision, role: coder.id });
  });

  it("keeps the same account and endpoint, independently of client labels", () => {
    const a = { ...assistant, defaultProvider: "api-a" };
    const source = (baseUrl: string, name: string) => ({ customProviders: [{ id: a.defaultProvider, baseUrl, name, api: "openai-completions" as const, models: [] }] });
    const key = memberGrantKey(a, undefined, source("https://a.invalid", "A"));
    expect(key).toBeTruthy();
    expect(memberGrantKey(a, undefined, source("https://a.invalid", "改名"))).toBe(key);
    expect(memberGrantKey(a, undefined, source("https://b.invalid", "A"))).not.toBe(key);
    expect(memberGrantKey(a, undefined, {})).not.toBe(key);
    expect(memberGrantKey({ ...a, defaultProvider: "api-b" }, undefined, source("https://a.invalid", "A"))).not.toBe(key);
  });

  it("rejects delegation by ordinary members and out-of-scope discovery before materializing work", async () => {
    const { fx, coder, designer, choose } = await setup();
    choose(designer.id);
    await (await fx.hub.sendUserMessage("做一份报告", { topicId: coder.topicId, requestId: "send1" }, BG)).wait(BG);
    expect(await jobs(fx)).toHaveLength(0);
    expect(fx.scripted!.calls.map(c => allToolResultsText(c.ctx, "kulo_dispatch")).join("")).toContain("Remove undeclared fields");
    const st = await fx.hub.harness.snapshot(KuloStateDoc, BG);
    const cfg = await fx.hub.harness.snapshot(KuloSettingsDoc, BG);
    expect(() => workspaceCandidates(st!, st!.topics![coder.topicId]!.conversationId, cfg!)).toThrow();
  });
});
