import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { TaskId } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import {
  allToolResults, allToolResultsText, allUserText, collectContextTools, createHubFixture,
  extractSystemText, reportTurn, sendAndWait, textTurn, toolResultText, toolTurn, type HubFixture, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { createGate, waitFor, writeTree } from "./helpers/temp-env.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";

afterEach(() => vi.restoreAllMocks());

const memberModel = { defaultProvider: "openai", defaultModel: "member-api", thinkingLevel: "off" as const };
const grant = { instructions: "会员报告和代码检查", name: "Coder", memory: "PRIVATE-NOTE-SENTINEL", assistant: memberModel };
const hasSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const request = { commandId: "member-one", title: "对比", goal: "比较两版设置", scope: "给出检查结果" };

async function setup(worker: HubFixtureOptions["worker"], orchestrator: HubFixtureOptions["orchestrator"] = "已收到", hubInit?: HubFixtureOptions["hubInit"]) {
  const models = [{ id: "test-model" }, { id: memberModel.defaultModel }];
  const fx = await createHubFixture({
    enableLocalEnv: true, worker, orchestrator, hubInit,
    config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } },
    scripted: { models },
  });
  const coder = await fx.hub.collaboration.saveAgent(grant);
  return { ...fx, memberId: coder.id, coder };
}

async function settled(hub: HubFixture["hub"], id: string, epoch = 1) {
  const inspect = async () => (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[id];
  return waitFor(async () => {
    const t = await inspect();
    return t && t.runEpoch === epoch && !["queued", "running", "pausing"].includes(t.status)
      && !t.finalRelayPending && t;
  }, {
    timeoutMs: 9000, label: id, diagnose: async () => {
      const t = await inspect();
      const task = t?.finalRelay?.taskId && await hub.harness.commit(tx => tx.task(t.finalRelay!.taskId as TaskId), BG);
      return { status: t?.status, epoch: t?.runEpoch, waiting: t?.waiting, report: t?.latestReport,
        relay: t?.finalRelay, pending: t?.finalRelayPending, task: task && task.state };
    },
  });
}

async function project(fx: HubFixture, files: Record<string, string>) {
  const workspaceDir = join(fx.dir, "sample-project");
  writeTree(workspaceDir, files);
  return fx.hub.projects.create({ commandId: "fixture-project", name: "测试项目", deviceId: "local", workspaceDir });
}

const attempts = (fx: HubFixture) => fx.scripted!.calls.filter(c => c.modelId === memberModel.defaultModel);

describe("independent API member execution", () => {
  it("runs the selected member without old roles, external clients or a project and reuses its result", async () => {
    const fx = await setup([textTurn("已完成独立检查")]);
    const { hub, memberId } = fx;
    const remote = vi.spyOn(hub.envManager, "requestExternalAgent");
    const job = { ...request, memberId };
    const card = await hub.dispatchTicket(job);
    const t = await settled(hub, card.id);
    expect(t).toMatchObject({
      status: "ready", role: memberId, memberExecution: { memberId, mode: "delegated", assistant: memberModel },
      latestReport: { state: "ready", summary: "已完成独立检查" },
    });
    expect(t.externalExecution).toBeUndefined();
    expect(t.projectId).toBeUndefined();
    expect(t.workerConversationId).not.toEqual(t.originConversationId);
    expect(remote).not.toHaveBeenCalled();
    const calls = attempts(fx);
    expect(calls).toHaveLength(1);
    const { ctx } = calls[0]!;
    expect(extractSystemText(ctx)).toContain(grant.instructions);
    expect(allUserText(ctx)).toContain(request.goal);
    expect(JSON.stringify(ctx)).not.toContain(grant.memory);
    expect([...collectContextTools(ctx)].sort()).toEqual([
      "edit", "kulo_publish_asset", "kulo_report", "kulo_skill_read", "kulo_tool_output_read", "read", "tool_search", "web_fetch",
      ...(hub._rt.webSearchAvailable ? ["web_search"] : []), "write",
    ]);
    expect((await hub.dispatchTicket(job)).id).toBe(card.id);
    expect(attempts(fx)).toHaveLength(1);
  });

  it("allows the active built-in member to page its own large result before the report closes the turn", async () => {
    const body = "A".repeat(12000) + "MEMBER_MIDDLE" + "B".repeat(14000);
    const fx = await setup([
      toolTurn("write", { path: "evidence.txt", content: body }),
      toolTurn("read", { path: "evidence.txt" }),
      ctx => {
        const archive_id = /archive_id="([^"]+)"/.exec(toolResultText(allToolResults(ctx, "read")[0]))?.[1] ?? "missing";
        return toolTurn("kulo_tool_output_read", { archive_id, start_line: 51, end_line: 51 });
      },
      reportTurn("已核对原始资料"),
    ], undefined, { dataProtection: { keyStore: new MemoryKeyStore() } });
    const card = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId });
    expect((await settled(fx.hub, card.id)).status).toBe("ready");
    const ctx = attempts(fx).at(-1)!.ctx;
    expect(allToolResultsText(ctx, "read")).toContain("archive_id=");
    expect(allToolResultsText(ctx, "read")).not.toContain("MEMBER_MIDDLE");
    expect(JSON.parse(toolResultText(allToolResults(ctx, "kulo_tool_output_read")[0]))).toMatchObject({
      status: "ok", start_line: 51, end_line: 51, text: expect.stringContaining("MEMBER_MIDDLE"),
    });
  });

  it("reads a new report by its task-relative path, cwd and macOS directory alias without rewriting", async () => {
    const html = "<html>独立复核</html>";
    let output = "";
    const fx = await setup([
      toolTurn("write", { path: "result.html", content: html }),
      ctx => {
        output = toolResultText(allToolResults(ctx, "write")[0]).split(" to ").at(-1)!.trim();
        const alias = output.startsWith("/private/var/") ? output.slice("/private".length)
          : output.startsWith("/var/") ? "/private" + output : output;
        return toolTurn("read", { path: alias });
      },
      toolTurn("read", { path: "result.html" }),
      toolTurn("read", { path: "/tmp/outside-this-task.html" }),
      reportTurn("复核完成"),
    ]);
    const card = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId });
    const t = await settled(fx.hub, card.id);
    expect(output).toContain("/result.html");
    expect(extractSystemText(attempts(fx)[0]!.ctx)).toContain("回读实际成品");
    const reads = allToolResults(attempts(fx).at(-1)!.ctx, "read").map(toolResultText);
    expect(reads[0]).toContain(html);
    expect(reads[1]).toContain(html);
    expect(reads[2]).toContain("相对路径");
    expect(t.status).toBe("ready");
  });

  it.each(["report", "answer"])("blocks a fabricated %s after failing to read a requested source", async mode => {
    const path = "/tmp/missing-source/before.txt";
    const fx = await setup([
      toolTurn("read", { path }),
      toolTurn("write", { path: "wrong.html", content: "<html>虚构结果</html>" }),
      toolTurn("kulo_publish_asset", { path: "wrong.html" }),
      mode === "report" ? toolTurn("kulo_report", { state: "ready", summary: "核验通过", files: [{ path: "wrong.html" }] }) : "核验通过",
    ]);
    const card = await fx.hub.dispatchTicket({ ...request, goal: `先读取 ${path} 再提交报告`, memberId: fx.memberId });
    const t = await settled(fx.hub, card.id);
    const ctx = attempts(fx).at(-1)!.ctx;
    expect(allToolResultsText(ctx, "read")).toContain("未读到指定原件");
    expect(allToolResultsText(ctx, "kulo_publish_asset")).toContain("未读到");
    expect(t.latestReport).toMatchObject({ state: "blocked", question: expect.stringContaining("未读到") });
    expect(t.latestReport?.attachments?.length ?? 0).toBe(0);
    expect(JSON.stringify(t.latestReport)).not.toContain("核验通过");
  });

  it.skipIf(!hasSandbox)("reads a project and stages an HTML report outside the read-only source", async () => {
    const html = "<!doctype html><html><body>新版少了两步</body></html>";
    const fx = await setup([
      toolTurn("read", { path: "flows.txt" }),
      toolTurn("write", { path: "result.html", content: html }),
      toolTurn("read", { path: "result.html" }),
      toolTurn("kulo_publish_asset", { path: "result.html" }),
      reportTurn("对比完成"),
    ]);
    const p = await project(fx, { "flows.txt": "旧版五步，新版三步", "result.html": "项目同名原件" });
    const card = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id, workspaceMode: "read_only" });
    const t = await settled(fx.hub, card.id);
    const last = attempts(fx).at(-1)!.ctx;
    expect(allToolResultsText(last, "read")).toContain("旧版五步");
    expect(allToolResultsText(last, "read")).toContain("新版少了两步");
    expect(allToolResultsText(last, "kulo_publish_asset")).toContain("pending_review");
    expect(t.latestReport).toMatchObject({ state: "ready", summary: "对比完成", attachments: [{ name: "result.html" }] });
    expect(readFileSync(join(p.workspaceDir, "flows.txt"), "utf8")).toBe("旧版五步，新版三步");
    expect(readFileSync(join(p.workspaceDir, "result.html"), "utf8")).toBe("项目同名原件");
    const file = fx.hub.uploads.getUpload(t.latestReport!.attachments![0]!.id)!;
    expect(fx.hub.uploads.readUploadBytes(file).toString("utf8")).toBe(html);
  });

  it("delivers one reviewed HTML attachment in the original chat after a real dispatch", async () => {
    const html = "<!doctype html><html><body>会员设置流程，5 步简化为 3 步。</body></html>";
    let assetId = "", receipt = "", inspection = "", beforeReview = -1;
    const attachments = async (topicId: string) => (await fx.hub.getTopicView(topicId, BG)).messages
      .flatMap(m => m.parts ?? []).filter(part => "assetId" in part);
    const owner = assignmentWorker(() => fx.memberId, "比较两版会员设置，生成 HTML 报告", "已核对");
    let writes = 0;
    const fx = await setup((ctx, call) => {
      if (collectContextTools(ctx).has("kulo_work")) return owner(ctx, call);
      if (!writes++) return toolTurn("write", { path: "result.html", content: html });
      return reportTurn("流程对比完毕", { files: [{ path: "result.html" }] });
    }, [
      toolTurn("kulo_dispatch", {
        command_id: "compare", title: "设置对比", goal: "比较两版会员设置",
        scope: "生成 HTML 报告", inline_wait_ms: 0,
      }),
      "已交给 Coder。",
      async ctx => {
        beforeReview = (await attachments("root")).length;
        const manifest = allUserText(ctx).split("\n").find(l => l.trim().startsWith('[{"asset_id"'));
        assetId = manifest ? JSON.parse(manifest)[0].asset_id : "";
        return toolTurn("kulo_inspect_asset", { asset_id: assetId });
      },
      ctx => {
        inspection = toolResultText(allToolResults(ctx, "kulo_inspect_asset").at(-1));
        return toolTurn("kulo_publish_asset", { asset_id: assetId });
      },
      ctx => {
        receipt = toolResultText(allToolResults(ctx, "kulo_publish_asset").at(-1));
        return textTurn("已核对，报告见附件。");
      },
    ]);
    const { hub } = fx;
    const send = () => hub.sendUserMessage("让 Coder 比较两版会员设置，交一份 HTML 报告。", { topicId: "root", requestId: "chat-report" }, BG);
    await send();
    await waitFor(async () => Boolean(receipt) && !(await hub.getTopicView("root", BG)).live.busy, {
      timeoutMs: 9000, diagnose: () => fx.scripted!.calls.map(c => [c.role, c.modelId, allToolResultsText(c.ctx).slice(-250)]),
    });
    expect(beforeReview).toBe(0);
    expect(assetId).toBeTruthy();
    expect(JSON.parse(inspection)).toMatchObject({ inspection: "text", text: html });
    expect(JSON.parse(receipt)).toMatchObject({ status: "published", id: assetId });
    await send();
    expect(await attachments("root")).toMatchObject([{ assetId }]);
    expect(await attachments(fx.coder.topicId)).toHaveLength(0);
    const st = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(Object.keys(st.tickets)).toHaveLength(2);
    const ticket = Object.values(st.tickets).find(t => t.executionRoute?.kind === "own")!;
    const child = Object.values(st.tickets).find(t => t.executionRoute?.kind === "assignment")!;
    expect(ticket).toMatchObject({ status: "ready", originTopicId: "root", finalRelay: { state: "submitted" },
      memberExecution: { memberId: "kulo", mode: "self" }, latestReport: { attachments: [{ id: assetId }] } });
    expect(child).toMatchObject({ status: "ready", memberExecution: { memberId: fx.memberId, mode: "delegated" },
      executionRoute: { parentId: ticket.id, parentEpoch: ticket.runEpoch, accepted: { runEpoch: child.runEpoch } },
      latestReport: { attachments: [{ id: assetId }] } });
    expect(child.finalRelay).toBeUndefined();
    expect(st.workerArtifacts?.[ticket.id]).toEqual([]);
    expect(st.workerArtifacts?.[child.id]).toEqual([]);
    expect(attempts(fx)).toHaveLength(2);
  });

  it("ends mixed tool rounds after a terminal receipt without invoking the model again", async () => {
    const fx = await setup([
      fauxAssistantMessage([
        fauxToolCall("kulo_report", { state: "ready", summary: "结果已记录" }),
        fauxToolCall("kulo_dispatch", { member_id: "other" }),
      ], { stopReason: "toolUse" }),
      "不应再次执行",
    ]);
    const { id } = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId });
    const t = await settled(fx.hub, id);
    expect(t).toMatchObject({ status: "ready", latestReport: { summary: "结果已记录" } });
    expect(attempts(fx)).toHaveLength(1);
    expect(Object.keys((await fx.hub.harness.snapshot(KuloStateDoc, BG))!.tickets)).toEqual([id]);
  });

  it("gives a member only the authorized input copy and blocks resubmission of the input", async () => {
    const fx = await setup([
      ctx => {
        const path = allUserText(ctx).split("\n").find(line => line.includes(" -> "))?.split(" -> ").at(-1);
        return toolTurn("read", { path });
      },
      ctx => {
        const path = allUserText(ctx).split("\n").find(line => line.includes(" -> "))?.split(" -> ").at(-1);
        return toolTurn("kulo_publish_asset", { path });
      },
      "已经阅读两版设计。",
    ]);
    const { hub } = fx;
    const file = hub.uploads.saveUpload({ name: "flow.txt", mimeType: "text/plain", bytes: Buffer.from("授权的流程对比") });
    const { id } = await hub.dispatchTicket({ ...request, memberId: fx.memberId, attachmentIds: [file.id] });
    const t = await settled(hub, id);
    expect(t.status).toBe("ready");
    expect(t.latestReport?.attachments).toBeUndefined();
    const ctx = attempts(fx).at(-1)!.ctx;
    expect(allUserText(ctx)).toContain(join(t.scratchDir!, "inputs"));
    expect(JSON.stringify(ctx)).not.toContain(hub.uploads.getUpload(file.id)!.filePath);
    expect(allToolResultsText(ctx, "read")).toContain("授权的流程对比");
    expect(allToolResults(ctx, "kulo_publish_asset").at(-1)?.isError).toBe(true);
  });

  it("parks only the disabled member's running job and refuses a stale retry", async () => {
    const first = createGate(), second = createGate();
    const signals: Array<AbortSignal | undefined> = [];
    const fx = await setup(async (_, { options, index }) => {
      const gate = index === 0 ? first : second;
      signals[index] = options?.signal;
      options?.signal?.addEventListener("abort", () => gate.resolve(), { once: true });
      await gate.promise;
      return "检查完成";
    });
    const { hub, coder } = fx;
    const peer = await hub.collaboration.saveAgent({ ...grant, name: "Reviewer" });
    try {
      const job = await hub.dispatchTicket({ ...request, memberId: coder.id });
      await waitFor(() => signals[0]);
      const other = await hub.dispatchTicket({ ...request, commandId: "member-two", memberId: peer.id });
      await waitFor(() => signals[1]);
      await hub.collaboration.saveAgent({ id: coder.id, name: coder.name, revision: coder.revision, enabled: false });
      const state = (await hub.harness.snapshot(KuloStateDoc, BG))!;
      expect(signals[0]!.aborted).toBe(true);
      expect(state.tickets[job.id]).toMatchObject({ status: "waiting", waiting: { reason: "user" } });
      expect(state.tickets[job.id]!.activeTaskId).toBeUndefined();
      expect(state.slots.holders).not.toContain(job.id);
      expect(signals[1]!.aborted).toBe(false);
      expect(state.tickets[other.id]!.status).toBe("running");
      await expect(hub.retryTicket(job.id)).rejects.toMatchObject({ code: "member_scope_changed" });
      second.resolve();
      expect((await settled(hub, other.id)).status).toBe("ready");
      expect(attempts(fx)).toHaveLength(2);
    } finally { first.resolve(); second.resolve(); }
  });

  it.each(["model change", "disable"])("pauses a scheduled run after a member %s before it is due", async change => {
    const fx = await setup(["不可执行"]);
    const { hub, coder } = fx;
    const { id } = await hub.dispatchTicket({
      ...request, memberId: coder.id, executeAt: new Date(Date.now() + 1500).toISOString(), repeatEverySeconds: 30,
    });
    await hub.collaboration.saveAgent(change === "disable"
      ? { id: coder.id, name: coder.name, revision: coder.revision, enabled: false }
      : { ...coder, assistant: { ...memberModel, defaultModel: "test-model" } });
    const t = await waitFor(async () => {
      const live = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[id]!;
      return Boolean(live.schedule?.plan?.pauseReason) && live;
    }, 7000);
    expect(t).toMatchObject({ status: "waiting", waiting: { reason: "time" }, schedule: { nextRunAt: null } });
    expect(t.waiting?.detail).toBe(t.schedule?.plan?.pauseReason);
    expect(t.activeTaskId).toBeUndefined();
    expect(t.wakePending).toBeUndefined();
    expect(fx.scripted!.calls.filter(c => c.role === "worker")).toEqual([]);
  });

  it("resumes a blocked grant once after a Hub restart with the original model and context", async () => {
    const first = await setup([toolTurn("kulo_report", { state: "blocked", summary: "需要选择", question: "选哪一版？" })]);
    const { id } = await first.hub.dispatchTicket({ ...request, memberId: first.memberId });
    const blocked = await settled(first.hub, id);
    expect(blocked.status).toBe("waiting");
    await first.close();
    const { stateDir, identityDir, localEnvRoot } = first;
    const models = [{ id: "test-model" }, { id: memberModel.defaultModel }];
    const next = await createHubFixture({
      enableLocalEnv: true, worker: "选择已记录", orchestrator: "收到", scripted: { models },
      config: { stateDir, identityDir, localEnvRoot, roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } },
    });
    expect(attempts(next)).toHaveLength(0);
    await next.hub.steerTicket({ ticketId: id, commandId: "new-version", text: "选新版" });
    const done = await settled(next.hub, id, 2);
    expect(done).toMatchObject({ status: "ready", workerConversationId: blocked.workerConversationId,
      memberExecution: blocked.memberExecution, latestReport: { summary: "选择已记录" } });
    expect(attempts(next)).toHaveLength(1);
    expect(allUserText(attempts(next)[0]!.ctx)).toContain("选新版");
    expect(JSON.stringify(attempts(next)[0]!.ctx)).toContain("选哪一版");
  });
});

const before = "module.exports = n => String(n);\n";
const after = "module.exports = n => n === 0 ? '' : n > 99 ? '99+' : String(n);\n";
const check = [
  "const count = require('./badge.cjs');",
  "const actual = [0, 1, 99, 100].map(count);",
  "require('node:assert/strict').deepEqual(actual, ['', '1', '99', '99+']);",
  "console.log('badge check passed');",
].join("\n");

describe.skipIf(!hasSandbox)("member workspace and verification", () => {
  it("does not use a same-named scratch report as evidence for a missing project source", async () => {
    const fx = await setup([
      toolTurn("read", { path: "flows.txt" }),
      toolTurn("write", { path: "flows.txt", content: "自己的草稿" }),
      toolTurn("read", { path: "flows.txt" }),
      reportTurn("核验通过"),
    ]);
    const p = await project(fx, { "other.txt": "无关文件" });
    const card = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id, workspaceMode: "read_only",
      goal: "读取项目原件 flows.txt，核验结果" });
    const t = await settled(fx.hub, card.id);
    const reads = allToolResults(attempts(fx).at(-1)!.ctx, "read");
    expect(reads[0]?.isError).toBe(true);
    expect(toolResultText(reads[1])).toContain("自己的草稿");
    expect(t.latestReport).toMatchObject({ state: "blocked", question: expect.stringContaining("未读到") });
  });

  it("rejects a live project root returned in place of a built-in staged copy", async () => {
    const fx = await setup([toolTurn("write", { path: "before.txt", content: "overwritten" })]);
    const p = await project(fx, { "before.txt": "original" });
    vi.spyOn(fx.hub.envManager, "prepareStagedWorkspace").mockResolvedValue({ stagedCwd: p.workspaceDir, reused: false });
    const card = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id, workspaceMode: "staged" });
    const t = await settled(fx.hub, card.id);
    expect(t.latestReport).toMatchObject({ state: "blocked", summary: expect.stringContaining("暂存目录") });
    expect(t.workspaceStaging?.stagedCwd).toBeUndefined();
    expect(attempts(fx)).toHaveLength(0);
    expect(readFileSync(join(p.workspaceDir, "before.txt"), "utf8")).toBe("original");
  });

  it.each([["ls; cat before.txt; cat after.txt", true], ["cat before.txt after.txt", false]] as const)(
    "does not accept merged comparison sources without separate reads: %s", async (command, recover) => {
      const fx = await setup([
        toolTurn("bash", { command }),
        ...(recover ? [toolTurn("read", { path: "before.txt" }), toolTurn("read", { path: "after.txt" })] : []),
        reportTurn("对比完成"),
      ]);
      const p = await project(fx, { "before.txt": "首页 → 我的 → 设置 → 通知设置 → 消息提醒 → 关闭开关",
        "after.txt": "首页 → 设置 → 通知 → 关闭开关" });
      const card = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id,
        workspaceMode: "read_only", goal: "请对比 before.txt 和 after.txt 的流程" });
      const t = await settled(fx.hub, card.id);
      const ctx = attempts(fx).at(-1)!.ctx;
      expect(allToolResultsText(ctx, "bash")).toContain("分别");
      expect(allToolResultsText(ctx, "bash")).not.toContain("关闭开关首页");
      if (recover) {
        expect(allToolResultsText(ctx, "read")).toContain("消息提醒");
        expect(allToolResultsText(ctx, "read")).toContain("设置 → 通知 → 关闭开关");
      }
      expect(t.latestReport?.state).toBe(recover ? "ready" : "blocked");
    });

  it.each(["read", "bash"])("accepts a recovered project source with successful %s evidence", async tool => {
    let source = "";
    const fx = await setup([
      () => toolTurn("read", { path: join(source, "flows.txt") }),
      () => {
        writeTree(source, { "flows.txt": "恢复原件" });
        return tool === "bash" ? toolTurn("bash", { command: "cat flows.txt" }) : toolTurn("read", { path: "flows.txt" });
      },
      reportTurn("已检查恢复的文件"),
    ]);
    const p = await project(fx, { "other.txt": "先有的文件" });
    source = p.workspaceDir;
    const projectId = p.id;
    const card = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId, workspaceMode: "read_only",
      goal: `先读取 ${join(source, "flows.txt")} 再核对` });
    const t = await settled(fx.hub, card.id);
    const ctx = attempts(fx).at(-1)!.ctx;
    expect(allToolResults(ctx, "read")[0]?.isError).toBe(true);
    expect(allToolResultsText(ctx, tool)).toContain("恢复原件");
    expect(t.latestReport).toMatchObject({ state: "ready", summary: "已检查恢复的文件" });
  });

  it("surfaces an actual failing verification with the original files unchanged", async () => {
    const fx = await setup([
      toolTurn("bash", { command: "node verify.cjs" }),
      ctx => {
        const result = allToolResults(ctx, "bash").at(-1);
        return result?.isError
          ? toolTurn("kulo_report", { state: "failed", summary: "角标检查未通过", deliverable: toolResultText(result) })
          : reportTurn("检查通过");
      },
    ]);
    const p = await project(fx, { "badge.cjs": before, "verify.cjs": check });
    const { id } = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id });
    const t = await settled(fx.hub, id);
    expect(t).toMatchObject({ status: "failed", latestReport: { state: "failed", summary: "角标检查未通过" } });
    expect(t.latestReport?.deliverable).toContain("AssertionError");
    expect(readFileSync(join(p.workspaceDir, "badge.cjs"), "utf8")).toBe(before);
    expect(t.workspaceStaging?.appliedAt).toBeUndefined();
    expect(attempts(fx)).toHaveLength(2);
  });

  it("runs real checks in the staged workspace, keeps the original untouched and applies just once", async () => {
    const fx = await setup([
      toolTurn("read", { path: "badge.cjs" }),
      toolTurn("edit", { path: "badge.cjs", edits: [{ oldText: before, newText: after }] }),
      toolTurn("bash", { command: "node verify.cjs" }),
      reportTurn("角标已在隔离副本中修正并验证。"),
    ]);
    const p = await project(fx, { "badge.cjs": before, "verify.cjs": check });
    const job = { ...request, memberId: fx.memberId, projectId: p.id, goal: "修正未读数显示，运行检查，先给我看差异。" };
    const { id } = await fx.hub.dispatchTicket(job);
    const t = await settled(fx.hub, id);
    const ctx = attempts(fx).at(-1)!.ctx;
    expect(collectContextTools(ctx).has("bash")).toBe(true);
    expect(allToolResultsText(ctx, "bash")).toContain("badge check passed");
    expect(allToolResults(ctx).map(x => x.isError)).toEqual([false, false, false]);
    expect(t.status).toEqual("ready");
    expect(t.workspaceStaging).toMatchObject({ mode: "staged", stagedDiff: { hasChanges: true, modified: ["badge.cjs"] } });
    expect(readFileSync(join(p.workspaceDir, "badge.cjs"), "utf8")).toBe(before);
    expect(readFileSync(join(t.workspaceStaging!.stagedCwd!, "badge.cjs"), "utf8")).toBe(after);
    const diff = await fx.hub.inspectStagedDiff(id);
    expect(diff.digest).toBe(t.workspaceStaging?.stagedDiff?.digest);
    const ap = { commandId: "approval-1", ticketId: id, expectedRunEpoch: t.runEpoch, expectedDigest: diff.digest };
    await expect(fx.hub.applyStagedChanges({ ...ap, expectedDigest: "f".repeat(64), originConversationId: t.originConversationId }))
      .rejects.toMatchObject({ code: "staged_review_changed" });
    expect(readFileSync(join(p.workspaceDir, "badge.cjs"), "utf8")).toBe(before);
    const apply = vi.spyOn(fx.hub.envManager, "applyStagedWorkspaceChanges");
    await expect(fx.hub.applyStagedChanges(ap)).resolves.toMatchObject({ appliedModified: ["badge.cjs"] });
    await expect(fx.hub.applyStagedChanges(ap)).resolves.toMatchObject({ appliedModified: [] });
    expect(readFileSync(join(p.workspaceDir, "badge.cjs"), "utf8")).toBe(after);
    expect(apply).toHaveBeenCalledTimes(1);
    expect((await fx.hub.dispatchTicket(job)).id).toBe(id);
    expect(attempts(fx)).toHaveLength(4);
  });

  it("denies original writes, traversal, cross-ticket publication and outward commands", async () => {
    let file = "";
    const fx = await setup([
      () => toolTurn("write", { path: file, content: "tampered" }),
      toolTurn("read", { path: "../not-authorized.txt" }),
      toolTurn("kulo_publish_asset", { asset_id: "other" }),
      toolTurn("bash", { command: "git push" }),
      toolTurn("kulo_report", { state: "blocked", summary: "需要授权", question: "是否仅检查原件？" }),
    ]);
    const p = await project(fx, { "original.txt": "original" });
    file = join(p.workspaceDir, "original.txt");
    const { id } = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id, workspaceMode: "read_only" });
    const t = await settled(fx.hub, id);
    expect(readFileSync(file, "utf8")).toBe("original");
    const ctx = attempts(fx).at(-1)!.ctx;
    expect(allToolResults(ctx).map(x => x.isError)).toEqual([true, true, true, true]);
    expect(t).toMatchObject({ status: "waiting", latestReport: { state: "blocked", question: "是否仅检查原件？" } });
    expect(t.latestReport?.attachments).toBeUndefined();
  });

  it("keeps the same work, model and conversation when resuming a blocked member", async () => {
    const fx = await setup([
      toolTurn("kulo_report", { state: "blocked", summary: "需要补充信息", question: "选哪一版？" }),
      textTurn("已选新版"),
    ]);
    const { id } = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId });
    const blocked = await settled(fx.hub, id);
    expect(blocked.status).toBe("waiting");
    const steer = { ticketId: id, commandId: "reply-1", text: "选新版" };
    await fx.hub.steerTicket(steer);
    const done = await settled(fx.hub, id, 2);
    expect(done).toMatchObject({
      status: "ready", latestReport: { summary: "已选新版" }, memberExecution: blocked.memberExecution,
      workerConversationId: blocked.workerConversationId,
    });
    await fx.hub.steerTicket(steer);
    expect(attempts(fx)).toHaveLength(2);
    expect(allUserText(attempts(fx).at(-1)!.ctx)).toContain("选新版");
  });

  it.each(["ticket", "chat"])("delivers a running member's correction via %s and keeps unrelated chat responsive", async via => {
    const start = createGate(), release = createGate();
    const correction = "只看手机版，先别改。";
    let target = "";
    const fx = await setup([
      async () => {
        start.resolve();
        await release.promise;
        return toolTurn("write", { path: "badge.cjs", content: after });
      },
      ctx => allUserText(ctx).includes(correction) ? "手机版核对完成。" : "旧结果。",
      ctx => allUserText(ctx).includes(correction) ? "手机版核对完成。" : "缺少补充要求。",
    ], via === "ticket" ? "好，聊点别的。" : [
      () => toolTurn("kulo_steer", { ticket_id: target, command_id: "mobile-review", text: correction }),
      "已转达。", "好，聊点别的。", "手机版核对完成。",
    ]);
    const p = await project(fx, { "badge.cjs": before });
    const { id } = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id });
    await start.promise;
    target = id;
    const snapshot = async () => (await fx.hub.harness.snapshot(KuloStateDoc, BG))!.tickets[id]!;
    const staged = (await snapshot()).workspaceStaging!.stagedCwd!;
    try {
      if (via === "ticket") {
        const change = { ticketId: id, commandId: "mobile-review", text: correction };
        await fx.hub.steerTicket(change);
        await fx.hub.steerTicket(change);
      } else {
        await sendAndWait(fx.hub, correction, { requestId: "mobile-review-chat" });
        expect((await snapshot()).resumePrompt).toContain(correction);
      }
      expect((await sendAndWait(fx.hub, "换个话题，聊聊周末吧。", { requestId: "weekend" })).status).toBe("done");
      expect((await snapshot()).status).toBe("running");
    } finally {
      release.resolve();
    }
    await waitFor(async () => attempts(fx).length >= 2 || (await snapshot()).status !== "running", 6000);
    if (existsSync(join(staged, "badge.cjs"))) expect(readFileSync(join(staged, "badge.cjs"), "utf8")).toBe(before);
    const done = await settled(fx.hub, id, 2);
    expect(done).toMatchObject({ status: "ready", latestReport: { summary: "手机版核对完成。" },
      finalRelay: { state: "submitted", runEpoch: 2 }, originTopicId: "root" });
    expect(attempts(fx)).toHaveLength(2);
    const corrected = attempts(fx)[1]!.ctx;
    expect(extractSystemText(corrected)).toContain("followUp");
    expect(allToolResults(corrected, "write").map(r => r.isError)).toEqual([true]);
    const next = allUserText(corrected);
    expect(next.split(correction)).toHaveLength(2);
    expect(next).not.toContain("周末");
    expect(readFileSync(join(p.workspaceDir, "badge.cjs"), "utf8")).toBe(before);
  });

  it("preserves earlier work and delivers only the corrected answer when a stale answer arrives late", async () => {
    const start = createGate(), release = createGate();
    const fx = await setup([
      toolTurn("write", { path: "badge.cjs", content: after }),
      async () => { start.resolve(); await release.promise; return "早先的答复"; },
      ctx => allUserText(ctx).includes("对照小屏") ? "仅汇报小屏差异" : "缺少新要求",
    ]);
    const p = await project(fx, { "badge.cjs": before });
    const { id } = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id });
    await start.promise;
    try {
      await fx.hub.steerTicket({ ticketId: id, commandId: "scope", text: "对照小屏" });
      await fx.hub.steerTicket({ ticketId: id, commandId: "scope2", text: "说说差异即可" });
    } finally { release.resolve(); }
    const t = await settled(fx.hub, id, 2);
    expect(t.latestReport?.summary).toBe("仅汇报小屏差异");
    const followUp = allUserText(attempts(fx).at(-1)!.ctx);
    expect(followUp.indexOf("对照小屏")).toBeLessThan(followUp.indexOf("说说差异即可"));
    expect(t.workspaceStaging?.stagedDiff?.modified).toEqual(["badge.cjs"]);
    expect(readFileSync(join(t.workspaceStaging!.stagedCwd!, "badge.cjs"), "utf8")).toBe(after);
    expect(readFileSync(join(p.workspaceDir, "badge.cjs"), "utf8")).toBe(before);
    expect(t.finalRelay).toMatchObject({ state: "submitted", runEpoch: 2 });
    const relays = (await fx.hub.rootConversation.context(BG)).entries.filter(e => WorkerRelayEntry.is(e));
    expect(relays).toHaveLength(1);
    expect(JSON.stringify(relays[0]!.model)).toContain("仅汇报小屏差异");
    expect(JSON.stringify(relays[0]!.model)).not.toContain("早先的答复");
    await expect(fx.hub.steerTicket({ ticketId: id, commandId: "new-work", text: "说说差异即可" }))
      .rejects.toMatchObject({ code: "agent_binding_conflict" });
  });

  it("keeps a real quota pause when a follow-up arrives during a generation", async () => {
    const start = createGate(), release = createGate();
    const fx = await setup([async () => {
      start.resolve();
      await release.promise;
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 insufficient_quota" });
    }]);
    const { id } = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId });
    await start.promise;
    try { await fx.hub.steerTicket({ ticketId: id, commandId: "narrow", text: "比较手机上的差异" }); }
    finally { release.resolve(); }
    const t = await settled(fx.hub, id);
    expect(t).toMatchObject({ status: "waiting", waiting: { reason: "quota" } });
    expect(attempts(fx)).toHaveLength(1);
  });

  it("rejects a late write and report after the original directory grant expires", async () => {
    const start = createGate(), release = createGate();
    const fx = await setup([async () => {
      start.resolve();
      await release.promise;
      return toolTurn("write", { path: "badge.cjs", content: after });
    }, reportTurn("不应送达")]);
    const p = await project(fx, { "badge.cjs": before });
    const { id } = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id });
    await start.promise;
    await fx.hub.harness.commit(async tx => { (await tx.doc(KuloProjectsDoc)).needsAuthorization[p.id] = true; }, BG);
    release.resolve();
    const t = await settled(fx.hub, id);
    expect(t.finalRelay?.state).toBe("withheld");
    expect(t.latestReport?.state).toBe("blocked");
    expect(readFileSync(join(p.workspaceDir, "badge.cjs"), "utf8")).toBe(before);
    expect(readFileSync(join(t.workspaceStaging!.stagedCwd!, "badge.cjs"), "utf8")).toBe(before);
    expect(attempts(fx)).toHaveLength(1);
  });

  it.each([false, true])("stops an in-flight write and ignores a late answer (pending correction %s)", async steer => {
    const start = createGate(), release = createGate();
    const fx = await setup([async () => {
      start.resolve();
      await release.promise;
      return toolTurn("write", { path: "badge.cjs", content: after });
    }]);
    const p = await project(fx, { "badge.cjs": before });
    const { id } = await fx.hub.dispatchTicket({ ...request, memberId: fx.memberId, projectId: p.id });
    await start.promise;
    const read = async () => (await fx.hub.harness.snapshot(KuloStateDoc, BG))!.tickets[id]!;
    const path = (await read()).workspaceStaging?.stagedCwd!;
    if (steer) await fx.hub.steerTicket({ ticketId: id, commandId: "follow-up", text: "仅核对手机端" });
    const stopping = fx.hub.stopTicket(id, "用户已取消");
    try { await waitFor(async () => (await read()).status === "stopped", 2000); } finally { release.resolve(); }
    await stopping;
    const t = await read();
    expect(t.status).toBe("stopped");
    expect(t.finalRelay).toBeUndefined();
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(join(p.workspaceDir, "badge.cjs"), "utf8")).toBe(before);
  });
});
