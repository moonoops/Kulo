import { readFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { ARTIFACT_PREVIEW_CAPABILITY, EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY, type TicketRecord } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memberExecutionInstructions } from "../packages/hub/src/member-execution.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { buildExternalAgentPrompt, buildExternalAgentRunRequest, formatExternalAgentFollowUpPrompt } from "../packages/hub/src/prompts/external-agent.js";
import { buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { buildPhilosophyPrompt } from "../packages/hub/src/prompts/orchestrator.js";
import { formatWorkerRelayMessage } from "../packages/hub/src/prompts/events-and-jobs.js";
import { KULO_DISPATCH_DESCRIPTION } from "../packages/hub/src/prompts/tool-descriptions.js";
import {
  allToolResults, collectContextTools, createHubFixture, extractSystemText, sendAndWait, toolTurn, waitForTopicSettled,
} from "./helpers/hub-harness.js";
import { TINY_PNG } from "./helpers/temp-env.js";

const skill = (name: string) => readFileSync(
  new URL(`../packages/hub/skills/${name}/SKILL.md`, import.meta.url), "utf8",
);

describe("foreground execution handoff", () => {
  it.each(["en", "zh-CN"] as const)("distinguishes runnable work from a source example before skill lookup (%s)", language => {
    const base = { language, kind: "antigravity", posture: "isolated_brain" } as const;
    for (const workspaceMemberId of ["kulo", "neon"]) {
      const chat = { ...base, workspaceMemberId, agentName: workspaceMemberId };
      const prompt = buildMainBrainStaticPrompt({ ...chat, enabledMcpTools: ["kulo_dispatch", "kulo_present"] });
      expect.soft(prompt).toMatch(/HTML/);
      expect.soft(prompt).toMatch(/code blocks show source|代码块只显示源码/i);
      expect.soft(prompt).toMatch(/runnable|可运行/);
      expect.soft(prompt).toMatch(/source only|只要源码/i);
      expect.soft(prompt).toMatch(/your own execution|本人执行会话/);
      expect.soft(prompt).not.toContain("kulo_artifact");
      expect.soft(prompt).toContain("kulo_dispatch({})");
      expect(buildMainBrainStaticPrompt({ ...chat, enabledMcpTools: [] })).not.toContain("kulo_dispatch");
    }
  });

  it("shows isolated chat a short HTML handoff and the real external staging tool", () => {
    const html = skill("interactive-html");
    expect(html).toContain("kulo_dispatch");
    expect(html).toContain("kulo_task_report");
    expect(html).toContain("kulo_present");
    expect(html).toContain("`{}`");
    expect(html).toContain('resource="references/build.md"');
    const build = readFileSync(new URL("../packages/hub/skills/interactive-html/references/build.md", import.meta.url), "utf8");
    for (const requirement of ["offline sandbox", "external CDNs", "360px", "prefers-reduced-motion", "representative frames"]) {
      expect(build).toContain(requirement);
    }
    expect(build).toContain("existing checks");
    expect(build).toContain("untested");
  });

  it("keeps the HTML skill optional and separates host requirements from suggested checks", () => {
    const html = skill("interactive-html");
    const build = readFileSync(new URL("../packages/hub/skills/interactive-html/references/build.md", import.meta.url), "utf8");
    expect(html).toMatch(/source only/i);
    expect(html).toMatch(/do not run/i);
    expect(html).toMatch(/optional.*references\/build\.md/i);
    expect(html).not.toContain("kulo_artifact");
    expect(build).toMatch(/if (?:offered|available).*kulo_artifact/i);
    expect(build).toMatch(/native tools.*script/i);
    expect(build).toMatch(/requested checks/i);
    expect(build).toMatch(/diagram-design.*dedicated diagram/i);
    expect(build).toContain("cannot assess animation or general HTML");
    expect(html.length + build.length).toBeLessThan(3_000);
  });

  it.each(["en", "zh-CN"] as const)("keeps member selection out of both foreground adapters (%s)", language => {
    const pi = buildPhilosophyPrompt("Kulo", language);
    const acp = buildMainBrainStaticPrompt({ agentName: "Kulo", language, kind: "antigravity", posture: "isolated_brain" });
    for (const prompt of [pi, acp]) {
      expect.soft(prompt).not.toMatch(/member_id|assignment_versions|action="members"|kulo_work/);
      expect.soft(prompt).toMatch(/original request|用户原话/);
      expect.soft(prompt).toContain("kulo_dispatch");
      expect.soft(prompt).toMatch(/end (?:the turn )?on background_running|background_running 即结束本轮/i);
    }
    expect(KULO_DISPATCH_DESCRIPTION).not.toMatch(/member_id|assignment_versions/);
  });
});

function execution(memberId: string, assigned = false): TicketRecord {
  return {
    id: "T-9", commandId: "C-9", title: "Animation", goal: "Make a demo", scope: "Offline",
    role: memberId, status: "running", envId: "local", workspaceDir: "/tmp/table/T-9",
    workerConversationId: 2, originConversationId: 1, originTopicId: "root", runEpoch: 1, createdAt: 1, updatedAt: 1,
    executionVersion: "member-v2",
    executionRoute: assigned
      ? { version: 1, kind: "assignment", parentId: "T-2", parentEpoch: 1, revision: 1 }
      : { version: 1, kind: "own", sourceEntryIds: [11], revision: 1, requiredMemberIds: [] },
    memberExecution: {
      version: 1, memberId, name: memberId, authorId: assigned ? "kulo" : memberId, sourceEntryId: 11,
      assistant: { defaultModel: "test", thinkingLevel: "high" }, grantKey: "test",
      instructions: "", mode: assigned ? "delegated" : "self", scope: "private",
    },
  };
}

describe("execution startup facts", () => {
  afterEach(() => vi.restoreAllMocks());
  const tools = ["kulo_task_context", "kulo_task_report", "kulo_context"];
  const preview = [...tools, "kulo_artifact"];

  it("keeps direct answers, CSV and PNG inputs free of implicit preview calls on a capable device", async () => {
    const { hub, scripted } = await createHubFixture({
      enableLocalEnv: true, config: { roles: {}, externalClients: {} }, orchestrator: "4",
    });
    hub._rt.computer.setInitialSettings({ browserEnabled: true, desktopEnabled: false });
    const device = hub.envManager.getEnvDescriptor.bind(hub.envManager);
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => {
      const env = device(id);
      return env && { ...env, capabilities: [...new Set([...env.capabilities, ARTIFACT_PREVIEW_CAPABILITY])] };
    });
    const render = vi.spyOn(hub.envManager, "requestArtifactPreview").mockRejectedValue(new Error("Unexpected preview"));
    const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    await sendAndWait(hub, "2 + 2 等于多少？");
    expect(await jobs()).toHaveLength(0);
    expect(scripted!.calls.filter(c => c.role === "orchestrator")).toHaveLength(1);

    for (const [name, mimeType, bytes, request, result] of [
      ["counts.csv", "text/csv", Buffer.from("count\n3\n4\n"), "汇总列中的数字。", "合计 7"],
      ["pixel.png", "image/png", TINY_PNG, "说明图片规格。", "1 × 1 像素"],
    ] as const) {
      const file = hub.uploads.saveUpload({ name, mimeType, bytes, ownerId: "local" });
      scripted!.setHandlers({
        orchestrator: [toolTurn("kulo_dispatch", { inline_wait_ms: 0 }), "已开始", result],
        worker: result,
      });
      await sendAndWait(hub, request, { attachments: [file], principalId: "local" });
      await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === result));
      expect((await jobs()).find(t => t.inputAttachmentIds?.includes(file.id))?.latestReport).toMatchObject({
        state: "ready", summary: result,
      });
    }
    const runs = scripted!.calls.filter(c => c.role === "worker");
    expect(runs).toHaveLength(2);
    for (const { ctx } of runs) {
      expect(extractSystemText(ctx)).toContain("kulo_artifact");
      expect(collectContextTools(ctx).has("kulo_artifact")).toBe(false);
      expect(allToolResults(ctx)).toHaveLength(0);
    }
    for (const { ctx } of scripted!.calls.filter(c => c.role === "orchestrator")) {
      expect(extractSystemText(ctx)).not.toContain("kulo_artifact");
    }
    expect(render).not.toHaveBeenCalled();
  });

  it("gives Pi the actual task directory and only its own granted discovery and staging tools", () => {
    const ticket = execution("neon");
    ticket.scratchDir = "/tmp/scratch/T-9";
    const names = new Set(["kulo_report", "kulo_publish_asset", "tool_search", "kulo_artifact", "read", "write"]);
    const initial = memberExecutionInstructions(ticket, "attachment", false, names);
    expect(initial).toContain(ticket.scratchDir);
    expect(initial).toMatch(/当前目录/);
    expect(initial).toContain("tool_search");
    expect(initial.match(/kulo_artifact/g)).toHaveLength(1);
    expect(initial).toMatch(/kulo_artifact.*preview.*相对路径/);
    expect(initial).toMatch(/kulo_report.*files/);
    expect(initial).not.toMatch(/kulo_task_report|kulo_task_context|kulo_present/);
    const staged = memberExecutionInstructions({
      ...ticket, projectId: "p", workspaceStaging: { mode: "staged", stagedCwd: "/tmp/staged" },
    }, "diff", false, names);
    expect(staged).toContain("/tmp/staged");
    expect(staged).not.toContain(ticket.workspaceDir);
    expect(staged).not.toContain("files=[");
    names.delete("kulo_artifact");
    const revised = memberExecutionInstructions(ticket, undefined, true, names);
    expect(revised).toContain("followUp");
    expect(revised).not.toContain("kulo_artifact");
    ticket.memberExecution!.previewOnly = true;
    const textOnly = memberExecutionInstructions(ticket, undefined, false, new Set(["kulo_report"]));
    expect(textOnly).toContain("不写文件");
    expect(textOnly).not.toMatch(/kulo_artifact|kulo_publish_asset|tool_search|kulo_report\(files|\bread\b|\/tmp\/scratch/);
  });

  it.each([false, true])("rechecks the tool list and device on ACP dispatch, resumed=%s", isResumingNativeSession => {
    const ticket = execution("neon");
    ticket.externalExecution = {
      binding: { kind: "codex", envId: "local" }, workspaceMode: "direct", sessionId: "session",
    };
    const run = (enabledMcpTools: string[], device = true) => buildExternalAgentRunRequest({
      ticket, runEpoch: 2, runId: "run", isResumingNativeSession, followUpText: "Use the new data.",
      materialized: [], hasConnections: false, memoryEnabled: false, enabledMcpTools,
      envCapabilities: [EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY, ...(device ? [ARTIFACT_PREVIEW_CAPABILITY] : [])],
    });
    const allowed = run(preview);
    const prompt = isResumingNativeSession ? allowed.prompt : allowed.developerInstructions!;
    expect(allowed.enabledMcpTools).toContain("kulo_artifact");
    expect(prompt.match(/kulo_artifact/g)).toHaveLength(1);
    expect(prompt).toMatch(/optional.*kulo_artifact.*preview.*relative path/i);
    expect(prompt).not.toMatch(/tool_search|kulo_report\b/);
    expect(prompt).toContain("kulo_task_report");
    expect(prompt.length).toBeLessThan(isResumingNativeSession ? 800 : 1_500);
    for (const denied of [run(tools), run(preview, false)]) {
      expect(denied.enabledMcpTools).not.toContain("kulo_artifact");
      expect(denied.prompt + denied.developerInstructions).not.toContain("kulo_artifact");
    }
    ticket.readOnly = true;
    expect(run(preview).enabledMcpTools).not.toContain("kulo_artifact");
  });

  it.each([false, true])("distinguishes project and scratch drafts only when both are available (assigned=%s)", assigned => {
    const base = execution("neon", assigned);
    const project = { ...base, projectId: "p", scratchDir: "/tmp/scratch/T-9" };
    const prompts = (ticket: TicketRecord, enabledMcpTools = preview) => [
      memberExecutionInstructions(ticket, undefined, false, new Set(["kulo_report", ...enabledMcpTools])),
      buildExternalAgentPrompt({ ticket, workspaceMode: "direct", materialized: [], enabledMcpTools }).developerInstructions,
      formatExternalAgentFollowUpPrompt({ ticket, followUp: "Continue", enabledMcpTools }),
    ];
    for (const p of prompts(project)) {
      expect(p).toMatch(/kulo_artifact.*(?:当前目录|current directory).*root="scratch"/i);
      expect(p).toMatch(/不回退|no fallback/i);
    }
    for (const p of [
      ...prompts({ ...base, scratchDir: project.scratchDir }), ...prompts({ ...base, projectId: "p" }),
      ...prompts(project, tools), ...prompts({ ...project, readOnly: true }),
    ]) expect(p).not.toContain('root="scratch"');
  });

  it("omits unavailable tools on initial and resumed jobs, including explicit empty grants", () => {
    const ticket = execution("neon");
    const input = { ticket, materialized: [], workspaceMode: "read_only" as const, followUp: "Continue." };
    for (const restrictions of [{ enabledMcpTools: [] }, { taskTools: false, enabledMcpTools: preview }]) {
      expect(buildExternalAgentPrompt({ ...input, ...restrictions }).developerInstructions).not.toMatch(/kulo_\w+/);
      expect(formatExternalAgentFollowUpPrompt({ ...input, ...restrictions })).not.toMatch(/kulo_\w+/);
    }
    expect(buildExternalAgentPrompt({ ...input, enabledMcpTools: preview }).developerInstructions).not.toContain("kulo_artifact");
    expect(buildExternalAgentPrompt(input).developerInstructions).not.toContain("kulo_artifact");
  });

  it("preserves special requests without choosing a workflow by task wording", () => {
    const ticket = execution("neon");
    const prompts = ["只给 HTML 源码，不运行。", "检查 411px 和 896px 两档排版，另测键盘。", "给 CSV 求和。", "说明图里有什么。"].map(goal => {
      const { developerInstructions, userPrompt } = buildExternalAgentPrompt({
        ticket: { ...ticket, goal, acceptance: goal }, workspaceMode: "direct", materialized: [], enabledMcpTools: tools,
      });
      expect(userPrompt).toContain(`Goal: ${goal}`);
      expect(userPrompt).toContain(`Acceptance Criteria: ${goal}`);
      expect(developerInstructions).toMatch(/execution limits/i);
      expect(developerInstructions).not.toMatch(/kulo_artifact|test the result offline/);
      return developerInstructions;
    });
    expect(new Set(prompts).size).toBe(1);
  });
});

describe("execution role authority", () => {
  const tools = ["kulo_work", "kulo_context", "kulo_task_report"];
  const instructions = (ticket: TicketRecord, enabledMcpTools = tools) => buildExternalAgentPrompt({
    ticket, bindingKind: "antigravity", workspaceMode: "read_only", materialized: [], enabledMcpTools,
  }).developerInstructions;

  it("retains coordination for authorized Kulo, even on read-only tasks and follow-ups", () => {
    const ticket = execution("kulo");
    const followUp = { ticket, followUp: "Review", enabledMcpTools: tools };
    for (const prompt of [instructions(ticket), formatExternalAgentFollowUpPrompt(followUp)]) {
      expect(prompt).toContain("kulo_work");
      expect(prompt).toContain("kulo_context");
      expect(prompt).toContain("history_read");
      expect(prompt).toContain("waiting=true");
      expect(prompt).toContain("asset_id");
      expect(prompt).toContain("accept automatically stages");
      expect(prompt).toContain("specific gaps");
      expect(prompt).not.toContain("Never delegate");
    }
    expect(instructions(ticket, [])).not.toMatch(/kulo_work|kulo_context/);
    if (ticket.executionRoute?.kind === "own") ticket.executionRoute.selfOnly = true;
    expect(instructions(ticket)).not.toContain("kulo_work");
  });

  it("does not grant ordinary members coordination or assignments source history", () => {
    const own = instructions(execution("neon"));
    expect(own).toContain("history_search");
    expect(own).not.toContain("kulo_work");
    const assignment = instructions(execution("neon", true), ["kulo_context_recall", "kulo_task_report"]);
    expect(assignment).not.toMatch(/kulo_work|kulo_context\(|history_search|history_read/);
    expect(assignment).toContain("kulo_context_recall(query)");
    expect(assignment).toContain("coordinating execution");
    const legacy = execution("kulo");
    delete legacy.executionRoute;
    legacy.executionVersion = "member-v1";
    expect(instructions(legacy)).not.toMatch(/kulo_work|kulo_context/);
  });

  it("keeps the complete original, references, supplement and correction on ACP, even with optional board/review context", () => {
    const ticket = execution("neon");
    ticket.goal = "用户原文" + "文".repeat(17000) + "保留原文结尾";
    ticket.contextSummary = "用户前文（仅作上下文）：" + "引".repeat(15000) + "\n补充勿漏末尾";
    const render = () => buildExternalAgentPrompt({
      ticket, bindingKind: "antigravity", workspaceMode: "read_only", materialized: [],
      boardContext: "B".repeat(3000), reviewContext: "R".repeat(6000), followUp: "纠正内容",
    }).userPrompt;
    const prompt = render();
    expect(prompt).toContain(ticket.goal);
    expect(prompt).toContain(ticket.contextSummary);
    expect(prompt).toContain("纠正内容");
    delete ticket.executionRoute;
    ticket.executionVersion = "member-v1";
    expect(render()).toContain("[Truncated]");
    expect(render()).not.toContain("补充勿漏末尾");
  });
});

const ready = {
  ticketId: "T-9", title: "Animation", role: "kulo", acceptance: "old full checklist",
  report: { state: "ready" as const, at: 1, summary: "Tested offline.", attachments: [
    { id: "example", name: "demo.html", kind: "file" as const, mimeType: "text/html", size: 1, url: "/demo" },
  ] },
};

describe("own result delivery", () => {
  it.each([true, false])("delivers from evidence without re-review, ACP=%s", acpMainBrain => {
    const params = { ...ready, acpMainBrain, ownExecution: true };
    const prompt = formatWorkerRelayMessage(params);
    expect(prompt).not.toMatch(/old full checklist|compare each requirement|verify completion and deliverables directly/i);
    expect(prompt).toContain("Tested offline.");
    expect(prompt).toContain("demo.html");
    expect(prompt).toContain(acpMainBrain ? 'kulo_present(action="publish_asset"' : "kulo_publish_asset");
    expect(prompt).toContain("published");
  });

  it("retains review for legacy work", () => {
    expect(formatWorkerRelayMessage(ready)).toContain("Compare each requirement");
  });

  it("never asks chat to publish retained files or review the full checklist on blocked own work", () => {
    const prompt = formatWorkerRelayMessage({
      ...ready, ownExecution: true, report: { ...ready.report, state: "blocked", question: "需要授权" },
    });
    expect(prompt).toContain("需要授权");
    expect(prompt).not.toMatch(/old full checklist|demo.html|publish_asset/);
  });
});
