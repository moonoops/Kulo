import { existsSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ChatAttachment } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isMemberTextPreview, memberFileBoundary } from "../packages/hub/src/member-preview.js";
import { MAX_INLINE_TEXT_BYTES } from "../packages/hub/src/uploads.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import {
  allToolResults, allToolResultsText, allUserText, collectContextTools, createHubFixture, extractSystemText,
  reportTurn, sendAndWait, toolResultText, toolTurn, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { waitFor, writeTree } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const sandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const original = "export const size = 15;";
const assistant = { defaultProvider: "openai", defaultModel: "member-api", thinkingLevel: "off" as const };
const models = [{ id: "test-model" }, { id: assistant.defaultModel }];

async function setup(worker: HubFixtureOptions["worker"]) {
  const fx = await createHubFixture({
    enableLocalEnv: true, worker, orchestrator: "收到",
    config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } },
    scripted: { models },
  });
  const { hub, scripted } = fx;
  const member = await hub.collaboration.saveAgent({ name: "Dev", instructions: "负责代码检查", memory: "", assistant });
  const workspaceDir = join(fx.dir, "project");
  writeTree(workspaceDir, { "src/size.ts": original, "src/other.ts": "other", "src/.env": "hidden", "src/credentials.json": "{}" });
  const project = await hub.projects.create({ commandId: "fixture", name: "示例项目", deviceId: "local", workspaceDir });
  const uploads = vi.spyOn(hub.uploads, "saveUpload");
  const dispatch = {
    command_id: "dev-work", project_id: project.id,
    title: "调整字号", goal: "请修改 src/size.ts 并保存报告", scope: "修改副本", inline_wait_ms: 0,
  };
  const tickets = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  const calls = () => scripted!.calls.filter(c => c.role === "worker");
  const run = async (text: string, changes: Record<string, unknown> = {},
    attachments?: ChatAttachment[]) => {
    scripted!.setHandlers({ worker, orchestrator: [
      toolTurn("kulo_dispatch", { ...dispatch, ...changes }), "已安排", "已核对",
    ] });
    // In a member's own chat a project must be named explicitly by the user.
    const request = { ...dispatch, ...changes }.project_id ? `项目 ${project.id}\n${text}` : text;
    await sendAndWait(hub, request, { topicId: member.topicId, attachments });
    return waitFor(async () => {
      const t = (await tickets()).find(t => t.commandId === dispatch.command_id);
      return t?.finalRelay?.state === "submitted" && t;
    }, { timeoutMs: 7000, diagnose: async () => ({
      tickets: (await tickets()).map(t => [t.status, t.latestReport?.summary, t.waiting?.reason]),
      results: scripted!.calls.map(c => allToolResultsText(c.ctx).slice(-250)),
    }) });
  };
  return { ...fx, member, project, workspaceDir, dispatch, run, tickets, calls, uploads };
}

describe("member text previews", () => {
  it.each(["text", "tool"])("retains the exact preview separately from progress via %s", async via => {
    const original = "Saturday  09:00\nSunday  10:00";
    const fx = await setup([via === "text" ? original : reportTurn("排班已核对", { deliverable: original })]);
    const t = await fx.run("请让 Dev 给一份排班原稿，只看预览，禁止写文件。");
    expect(t.latestReport).toMatchObject({ state: "ready", deliverable: original });
    const worker = fx.calls()[0]!.ctx;
    const spec = worker.messages.flatMap(m => m.role === "system" ? m.toolsAdded ?? [] : []).find(t => t.name === "kulo_report");
    expect(spec).toBeDefined();
    expect(JSON.stringify(spec?.parameters)).not.toContain('"files"');
    expect(JSON.stringify(spec?.parameters)).not.toContain('"ready"');
    const relay = await waitFor(() => fx.scripted!.calls.find(c => c.role === "orchestrator" &&
      JSON.stringify(c.ctx.messages).includes("Member preview")));
    expect(JSON.stringify(relay.ctx.messages)).toContain(JSON.stringify(original).slice(1, -1));
  });

  it.each([
    "仅展示差异，等我确认再动手。",
    "别创建任何文件，包括临时文件。",
    "只给我看 diff，不要生成附件。",
    "请帮我检查布局，先看差异。",
    "先在回复中预览，不要落盘。",
    "修改建议只用纯文本回复。",
    "请直接在对话中展示完整 diff，禁止写入文件。",
    "只预览这份文档，不输出文件。",
    "暂时不允许在任何地方写入文件。",
    "不写文件，直接贴在聊天里。",
    "不要执行命令，也不要新建或修改任何文件。",
    "任何文件都不要改。",
    "Please only show me the diff.",
    "Don't create any files, even temporary ones.",
    "No file writes. Reply inline.",
    "Show the changes without writing to disk.",
    "Preview only, please.",
  ])("recognizes a direct limit in %s", text => expect(isMemberTextPreview(text)).toBe(true));

  it.each([
    "不是只预览，现在请实际修改副本。",
    "不是不要写任何文件，我只说别改原件。",
    "不要只给我看差异，直接开始实施。",
    "请解释为什么不要写文件。",
    "是否应该只预览？我们讨论下。",
    "他说不要写任何文件。现在请修改隔离副本。",
    "“只预览，不写任何文件”是文档的一段。请更新副本。",
    "示例：请不要写文件。\n请把这段文字保存到文档里。",
    "> 只给我看 diff\n请实现修改。",
    "将 `不要写文件` 翻译成英文。",
    "先改隔离副本，然后只给我看差异。",
    "在隔离副本中修改，先给我预览，等确认再应用到原件。",
    "只读原目录，给我生成报告附件。",
    "原文件不要改，请生成一份 HTML 附件。",
    "不要修改原件，生成一个 HTML 预览文件发给我。",
    "不要写入原文件，在临时目录生成报告并发附件。",
    "Do not just show me the diff, edit the staged copy.",
    "Please leave the original files untouched and send an HTML attachment.",
  ])("does not infer a global file ban from %s", text => expect(isMemberTextPreview(text)).toBe(false));

  it.each([
    "不要改项目里的任何文件，请另外给我一份 HTML 报告。",
    "原文件不要改，附件发给我。",
    "不要修改原件，生成对比报告作为附件。",
    "别动源文件，请生成一个可下载的 HTML 文件。",
    "Please leave the original files untouched and send an HTML attachment.",
  ])("protects the source and permits a separate deliverable in %s", text => expect(memberFileBoundary(text)).toBe("read_only"));

  it.skipIf(!sandbox)("keeps the original user limit even when the dispatch asks for a staged write", async () => {
    const fx = await setup([
      toolTurn("read", { path: "." }),
      toolTurn("read", { path: "src", filter: "size" }),
      toolTurn("read", { path: "src" }),
      toolTurn("read", { path: ".." }),
      toolTurn("read", { path: "escape" }),
      toolTurn("read", { path: "src/size.ts" }),
      toolTurn("write", { path: "result.txt", content: "unexpected" }),
      toolTurn("edit", { path: "src/size.ts", edits: [{ oldText: "15", newText: "16" }] }),
      toolTurn("bash", { command: "echo wrong > command.txt" }),
      toolTurn("kulo_publish_asset", { path: "src/size.ts" }),
      toolTurn("kulo_report", { state: "ready", summary: "发生了提交", files: [{ path: "src/size.ts" }] }),
      reportTurn("字号从 15 变为 16"),
    ]);
    symlinkSync(fx.dir, join(fx.workspaceDir, "escape"));
    const t = await fx.run("让 Dev 看下字号如何调整，等我确认再改，暂时不要写任何文件。", { workspace_mode: "staged" });
    const { ctx } = fx.calls().at(-1)!;
    expect([...collectContextTools(ctx)].sort()).toEqual(["kulo_report", "read"]);
    expect(t).toMatchObject({ status: "ready", readOnly: true, memberExecution: { memberId: fx.member.id, previewOnly: true },
      latestReport: { summary: "字号从 15 变为 16" } });
    expect(t.scratchDir).toBeUndefined();
    expect(t.workspaceStaging).toBeUndefined();
    expect(t.latestReport?.attachments).toBeUndefined();
    expect(fx.uploads).not.toHaveBeenCalled();
    expect(extractSystemText(ctx)).toContain("只在回复中");
    expect(extractSystemText(ctx)).not.toMatch(/kulo_publish_asset|需要交付文件时/);
    const reads = allToolResults(ctx, "read");
    expect(toolResultText(reads[0])).toContain("src/");
    expect(toolResultText(reads[1])).toContain("size.ts");
    expect(toolResultText(reads[1])).not.toContain("other.ts");
    expect(toolResultText(reads[2])).toContain("other.ts");
    expect(toolResultText(reads[2])).not.toMatch(/\.env|credentials/);
    expect(reads[3]?.isError).toBe(true);
    expect(reads[4]?.isError).toBe(true);
    expect(toolResultText(reads[5])).toContain(original);
    for (const name of ["write", "edit", "bash", "kulo_publish_asset", "kulo_report"]) {
      expect(allToolResults(ctx, name)[0]?.isError, name).toBe(true);
    }
    expect(readdirSync(fx.workspaceDir).sort()).toEqual(["escape", "src"]);
    expect(readFileSync(join(fx.workspaceDir, "src/size.ts"), "utf8")).toBe(original);
  });

  it.each(["answer", "report"])("never persists an oversized %s as an upload", async kind => {
    const full = "line\n".repeat(1800);
    const fx = await setup([kind === "answer" ? full : reportTurn("完成预览", { deliverable: full })]);
    const t = await fx.run("让 Dev 只在回复里给我文字预览。", { project_id: undefined });
    expect(fx.uploads).not.toHaveBeenCalled();
    expect(t.latestReport?.overflowAsset).toBeUndefined();
    expect(t.latestReport).toMatchObject({ state: "blocked", summary: expect.stringContaining("部分"), question: expect.stringContaining("拆分") });
    expect(t.latestReport?.deliverable).toContain("line");
    expect([...collectContextTools(fx.calls()[0]!.ctx)]).toEqual(["kulo_report"]);
  });

  it("keeps authorized input text inline without a scratch copy or exposing its Hub path", async () => {
    const fx = await setup(["收到输入材料"]);
    const file = fx.hub.uploads.saveUpload({ name: "source.txt", mimeType: "text/plain", bytes: Buffer.from("本轮输入材料") });
    fx.uploads.mockClear();
    const t = await fx.run("请让 Dev 只提供文字预览。", { project_id: undefined, attachment_ids: [file.id] }, [file]);
    expect(t.status).toBe("ready");
    expect(t.scratchDir).toBeUndefined();
    expect(fx.uploads).not.toHaveBeenCalled();
    const text = allUserText(fx.calls()[0]!.ctx);
    expect(text).toContain("本轮输入材料");
    expect(text).not.toContain(fx.hub.uploads.getUpload(file.id)!.filePath);
  });

  it("asks for smaller input instead of writing a large attachment into scratch", async () => {
    const fx = await setup(["不应执行"]);
    const file = fx.hub.uploads.saveUpload({ name: "large.txt", mimeType: "text/plain", bytes: Buffer.alloc(MAX_INLINE_TEXT_BYTES + 1, 65) });
    fx.uploads.mockClear();
    const t = await fx.run("让 Dev 只预览，不写文件。", { project_id: undefined, attachment_ids: [file.id] }, [file]);
    expect(t.latestReport).toMatchObject({ state: "blocked", question: expect.stringContaining("只预览") });
    expect(t.scratchDir).toBeUndefined();
    expect(fx.uploads).not.toHaveBeenCalled();
    expect(fx.calls()).toHaveLength(0);
  });

  it("rejects a client that cannot enforce the requested boundary before it starts", async () => {
    const fx = await setup(["不应执行"]);
    const remote = await saveFixtureMember(fx.hub, "Editor");
    const launch = vi.spyOn(fx.hub.envManager, "requestExternalAgent");
    const { conversationId } = (await fx.hub.getTopicView(remote.topicId));
    const text = `检查项目 ${fx.project.id}，不要写任何文件。`;
    const entry = await fx.hub.harness.commit(tx => tx.appendEntry(conversationId as ConversationId, {
      kind: "kulo.user", data: { kuloContentVersion: 1, text, attachments: [], createdAt: Date.now() },
    }), BG);
    await expect(fx.hub.dispatchTicketForModel({
      commandId: "preview", title: "检查项目", goal: text, scope: "项目", projectId: fx.project.id,
      originTurn: { conversationId, inputEntryIds: [+entry.id] },
    })).rejects.toMatchObject({ code: "member_preview_unsupported", message: expect.stringContaining("无法保证只预览") });
    expect(await fx.tickets()).toHaveLength(0);
    expect(launch).not.toHaveBeenCalled();
  });

  it.skipIf(!sandbox)("does not turn a request for an independent report into a text-only preview", async () => {
    const fx = await setup([
      toolTurn("write", { path: "result.txt", content: "独立报告" }),
      reportTurn("报告", { files: [{ path: "result.txt" }] }),
    ]);
    const t = await fx.run("请让 Dev 比较两版内容，别动原件，给我一份报告附件。", {
      workspace_mode: "staged", goal: "不要写任何文件", scope: "只预览",
    });
    expect(t.readOnly).toBe(true);
    expect(t.memberExecution?.previewOnly).toBeUndefined();
    expect(t.latestReport?.attachments).toMatchObject([{ name: "result.txt" }]);
    expect(t.scratchDir).toBeTruthy();
    expect(existsSync(join(fx.workspaceDir, "result.txt"))).toBe(false);
    await expect(fx.hub.steerTicket({ ticketId: t.id, commandId: "preview-steer", text: "现在只预览，不写文件。" }))
      .rejects.toMatchObject({ code: "member_preview_required", message: expect.stringContaining("此操作不会停止原任务") });
  });

  it.skipIf(!sandbox)("can still modify a staged copy and submit a file when both were requested", async () => {
    const fx = await setup([
      toolTurn("write", { path: "src/size.ts", content: "export const size = 16;" }),
      toolTurn("write", { path: "changes.txt", content: "字号从 15 变为 16" }),
      reportTurn("修改完成", { files: [{ path: "changes.txt" }] }),
    ]);
    const t = await fx.run("让 Dev 在隔离副本中修改字号，别动原件。同时提供一份报告附件。", {
      workspace_mode: "staged", goal: "只预览，不要写任何文件",
    });
    expect(t.readOnly).toBe(false);
    expect(t.memberExecution?.previewOnly).toBeUndefined();
    expect(t.workspaceStaging?.mode).toBe("staged");
    expect(t.workspaceStaging?.stagedDiff?.modified).toContain("src/size.ts");
    expect(t.latestReport?.attachments).toMatchObject([{ name: "changes.txt" }]);
    expect(readFileSync(join(fx.workspaceDir, "src/size.ts"), "utf8")).toBe(original);
  });

  it("reads authorized review material inline without a second workspace or a file", async () => {
    const fx = await setup(["初版检查结果", "已复核"]);
    const { conversationId } = await fx.hub.getTopicView(fx.member.topicId);
    const first = await fx.hub.dispatchTicket({
      commandId: "first", originConversationId: conversationId, title: "初版", goal: "检查", scope: "核对",
    });
    await waitFor(async () => (await fx.tickets()).find(t => t.id === first.id)?.finalRelay?.state === "submitted");
    await waitFor(async () => !(await fx.hub.getTopicView(fx.member.topicId, BG)).live.busy);
    const t = await fx.run("请让 Dev 复核上次的结果，不要写任何文件。", { project_id: undefined, review_ticket_id: first.id });
    expect(t.status).toBe("ready");
    expect(t.scratchDir).toBeUndefined();
    expect(fx.uploads).not.toHaveBeenCalled();
    expect(allUserText(fx.calls().at(-1)!.ctx)).toContain("初版检查结果");
  });

  it("retains the user's limit on a new attempt when a model dispatches only after ‘continue’", async () => {
    const fx = await setup(["预览已准备"]);
    await sendAndWait(fx.hub, "请让 Dev 调整字号，先只预览，不要写任何文件。", { topicId: fx.member.topicId });
    const t = await fx.run("继续", { project_id: undefined, workspace_mode: "direct" });
    expect(t.memberExecution).toMatchObject({ previewOnly: true, memberId: fx.member.id });
    expect(t.scratchDir).toBeUndefined();
    expect(fx.uploads).not.toHaveBeenCalled();
  });
});

describe("direct workspace text previews", () => {
  it("offers only usable file tools during a preview and restores normal tools on the next turn", async () => {
    const fx = await createHubFixture({
      enableLocalEnv: true, orchestrator: [
        toolTurn("read", { path: "hours.txt" }), "周末九点开门。", "可以开始修改。",
      ],
    });
    writeTree(fx.localEnvRoot, { "hours.txt": "Saturday 09:00" });
    await sendAndWait(fx.hub, "读 hours.txt，给我一版公告。只看预览，不要创建或改动任何文件。");
    const calls = () => fx.scripted!.calls.filter(c => c.role === "orchestrator");
    expect(calls()).toHaveLength(2);
    for (const { ctx } of calls()) {
      const available = collectContextTools(ctx);
      expect(available.has("read")).toBe(true);
      expect(available.has("kulo_dispatch")).toBe(true);
      expect([...available].filter(name =>
        ["write", "edit", "bash", "kulo_apply_staged_changes", "kulo_publish_asset"].includes(name))).toEqual([]);
    }
    await sendAndWait(fx.hub, "现在可以编辑工作目录中的营业时间了。");
    expect([...collectContextTools(calls().at(-1)!.ctx)]).toEqual(expect.arrayContaining(["write", "edit", "bash"]));
  });

  it("allows a read but stops file mutations and shell calls, then accepts a new instruction", async () => {
    const fx = await createHubFixture({
      enableLocalEnv: true, orchestrator: [
        toolTurn("read", { path: "stock.txt" }),
        toolTurn("write", { path: "new.csv", content: "denied" }),
        toolTurn("edit", { path: "stock.txt", oldText: "item", newText: "changed" }),
        toolTurn("bash", { command: "echo test > shell.txt" }), "已预览。",
        toolTurn("write", { path: "new.csv", content: "authorized" }), "已保存。",
      ],
    });
    writeTree(fx.localEnvRoot, { "stock.txt": "item" });
    await sendAndWait(fx.hub, "核对库存清单，任何文件都不要写，只用文本回答。");
    expect(existsSync(join(fx.localEnvRoot, "new.csv"))).toBe(false);
    expect(existsSync(join(fx.localEnvRoot, "shell.txt"))).toBe(false);
    expect(readFileSync(join(fx.localEnvRoot, "stock.txt"), "utf8")).toBe("item");
    const results = allToolResults(fx.scripted!.calls.at(-1)!.ctx);
    expect(toolResultText(results[0])).toContain("item");
    expect(results.slice(1).map(r => r.isError)).toEqual([true, true, true]);
    await sendAndWait(fx.hub, "现在把核对结果另存为 new.csv。");
    expect(readFileSync(join(fx.localEnvRoot, "new.csv"), "utf8")).toBe("authorized");
  });

  it("does not create an internal file for large preview results", async () => {
    const fx = await createHubFixture({ enableLocalEnv: true, orchestrator: [
      toolTurn("read", { path: "ledger.txt" }), "只展示部分内容。",
    ] });
    writeTree(fx.localEnvRoot, { "ledger.txt": "inventory ledger entry 12345\n".repeat(1200) });
    await sendAndWait(fx.hub, "仅展示差异，不要创建任何文件。");
    const output = toolResultText(allToolResults(fx.scripted!.calls.at(-1)!.ctx).at(-1));
    expect(output).toContain('reason="preview_only"');
    expect(output).not.toContain("asset_id=");
  });
});
