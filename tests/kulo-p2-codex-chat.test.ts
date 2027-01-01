import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId } from "@earendil-works/pi-durable";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { EnvManager } from "@kulo/env";
import { defaultMockExternalClient, defaultMockExternalRole } from "./helpers/mock-external-worker.js";
import {
  EXTERNAL_AGENT_NODE_CAPABILITIES, ExternalAgentService, isExternalAgentRequest, isExternalAgentResponse,
} from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { isValidExternalStreamDelta } from "../packages/env/src/external-agent-validation.js";
import { clearNativeInputs, syncNativeInputs } from "../packages/hub/src/native-input-cards.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { generateMainBrainFallback } from "../packages/hub/src/main-brain-delta-sync.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { callMcpJsonRpc, createFakeAcpPipe, createCodexHubFixture } from "./helpers/acp-harness.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { stubCleanHubEnv } from "./helpers/push-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

type Run = Extract<P.ExternalAgentRequest, { operation: "run" }>;
const modelId = "fixture-model", threadId = "codex-thread", envId = "local";
const questions = [
  { id: "format", header: "报告格式", question: "需要哪种格式？", isOther: true, isSecret: false,
    options: [{ label: "文档", description: "便于存档" }, { label: "网页", description: "可直接分享" }] },
  { id: "topic", header: "报告主题", question: "请填写主题", isOther: false, isSecret: false, options: null },
];

beforeEach(stubCleanHubEnv);
async function fixture(rootDir = useTempDir("kulo-p2-codex-")) {
  stubEnv({ OPENAI_API_KEY: "", CODEX_API_KEY: "" });
  const native = { model: modelId, userId: "fixture-user", threadId, resumeError: "" };
  const thread = () => ({ thread: { id: native.threadId }, model: native.model });
  const fake = createFakeAcpPipe({
    onTurn: (t) => { t.emitText("Agy reviewed."); t.finish(); },
    handlers: {
      "account/read": () => ({ account: { type: "chatgpt" }, userId: native.userId }),
      "model/list": () => ({ data: [{ id: modelId, model: modelId, supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }] }),
      "thread/start": thread,
      "thread/resume": (msg, pipe) => native.resumeError ? pipe.replyError(msg.id!, -32602, native.resumeError) : thread(),
    },
  });
  const calls: Array<{ name: string; conversationId: number; runId: string }> = [];
  const service = new ExternalAgentService({
    envId, rootDir, pipeFactory: fake.pipeFactory,
    mainBrainToolHandler: async (inv) => {
      calls.push({ name: inv.name, conversationId: inv.conversationId, runId: inv.runId });
      return { ticket: { id: "test-ticket" } };
    },
    projectRegistry: new ProjectDirectoryRegistry({
      deviceId: envId, filePath: join(rootDir, "private", "grants.json"), scratchRoot: join(rootDir, "scratch"),
    }),
  });
  registerCleanup(() => service.close());
  const binding = { kind: "codex", envId, executable: process.execPath } as const;
  const probe = await service.request({ operation: "probe", binding });
  if (probe.type !== "detection") throw new Error("Missing Codex detection");
  const { version, accountRef, capabilities } = probe.detection;
  expect(capabilities.mainBrain).toBe(true);
  if (!accountRef || !version) throw new Error("Missing fixture identity");
  fake.sent.length = 0;
  const read = async (req: P.ExternalAgentRequest) => {
    const res = await service.request(req);
    if (res.type !== "run" || !isExternalAgentResponse(res)) throw new Error("Invalid run response");
    return res.run;
  };
  const base: Run = {
    operation: "run", binding, modelId, modelRequirement: { modelId, version, accountRef },
    cwd: rootDir, taskId: "mc-1", requestId: "mb-first", runEpoch: 1,
    readOnly: true, allowSubagents: false, prompt: "当日气温", timeoutMs: 10_000,
    mainBrain: {
      mode: "main_brain", conversationId: 1, turnToken: "fixture-turn", agentName: "kulo-main",
      posture: "isolated_brain", enabledMcpTools: ["kulo_dispatch"], warmSession: true,
      staticPrompt: "本地规则", sessionSeed: "开场信息", contextDelta: "最近消息",
    },
  };
  const inspect = (runId = base.requestId) => read({ operation: "inspect", compact: true, runId });
  const start = async (req: Run = base) => {
    await read(req);
    const active = await waitFor(async () => {
      const run = await inspect(req.requestId);
      return run.state !== "starting" && run;
    });
    if (active.state !== "running") throw new Error("Codex failed to start: " + active.error);
    return active;
  };
  const ask = (id: number, extra: Record<string, unknown> = {}) => fake.emit({
    id, method: "item/tool/requestUserInput", params: { threadId, turnId: "native-turn-1", itemId: "input-1", questions, ...extra },
  });
  const waiting = () => waitFor(async () => {
    const r = await inspect();
    return r.state === "waiting" && r;
  });
  const reply = (id: number) => waitFor(() => fake.sent.find((m) => m.id === id && !m.method));
  const finish = async (runId: string, turnId = "native-turn-1") => {
    fake.emit({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    return waitFor(async () => { const r = await inspect(runId); return r.quiescent && r; });
  };
  return { fake, detection: probe.detection, base, ask, waiting, read, inspect, start, reply, finish, calls, native, service };
}

it.each([
  ["no rollout found for thread id codex-thread", "session_not_found", 1],
  ["invalid params: model not found", "exact model verification failed", 2],
] as const)("classifies a failed resume before submitting a turn (%s)", async (reason, expected, attempts) => {
  const f = await fixture();
  const first = await f.start();
  await f.finish(first.id);
  f.native.resumeError = reason;
  const requestId = "resume-failed";
  await f.read({ ...f.base, requestId, runEpoch: 2, sessionId: threadId });
  const failed = await waitFor(async () => {
    const run = await f.inspect(requestId);
    return run.quiescent && run;
  });
  expect(failed.error).toContain(expected);
  expect(f.fake.sent.filter(m => m.method === "thread/resume")).toHaveLength(attempts);
  expect(f.fake.sent.filter(m => m.method === "turn/start")).toHaveLength(1);
});

it.each([true, false])("keeps Codex commentary out of chat and delivers one final message (streamed = %s)", async streamed => {
  const f = await fixture();
  const run = await f.start();
  const emit = (method: string, params: Record<string, unknown>) =>
    f.fake.emit({ method, params: { threadId, turnId: "native-turn-1", ...params } });
  const progress = { type: "agentMessage", id: "progress", phase: "commentary" };
  const answer = { type: "agentMessage", id: "answer", phase: "final_answer" };
  emit("item/started", { item: progress });
  emit("item/agentMessage/delta", { itemId: progress.id, delta: "正在查数据。" });
  emit("item/completed", { item: { ...progress, text: "正在查数据。" } });
  emit("item/started", { item: answer });
  if (streamed) emit("item/agentMessage/delta", { itemId: answer.id, delta: "还有 114 GB。" });
  emit("item/completed", { item: { ...answer, text: "还有 114 GB。" } });
  await f.finish(run.id);
  expect((await f.read({ operation: "inspect", runId: run.id })).text).toBe("还有 114 GB。");
});

it("keeps Codex per-call usage distinct from repeated snapshots and native thread totals", async () => {
  const f = await fixture();
  const deltas: P.ExternalAgentStreamDelta[] = [];
  f.service.setStreamDeltaHandler(d => deltas.push(d));
  const emit = (totalTokens: number, turnId = "native-turn-1", tid = threadId) =>
    f.fake.emit({ method: "thread/tokenUsage/updated", params: {
      threadId: tid, turnId, tokenUsage: {
        total: { totalTokens },
        last: { inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 10, outputTokens: 15, reasoningOutputTokens: 5, totalTokens: 115 },
      },
    } });
  const run = await f.start();
  emit(10115);
  emit(10115);
  emit(10230);
  emit(10345, "other-turn");
  emit(10345, "native-turn-1", "other-thread");
  const expected = { input: 100, output: 30, cacheRead: 80, cacheWrite: 20, totalTokens: 230 };
  expect((await f.finish(run.id)).tokenUsage).toEqual(expected);
  const terminal = deltas.find(d => d.state === "completed");
  expect(terminal?.tokenUsage).toEqual(expected);
  expect(isValidExternalStreamDelta(terminal)).toBe(true);
  expect(isValidExternalStreamDelta({ ...terminal, tokenUsage: { ...expected, totalTokens: 4 } })).toBe(false);
  expect(isValidExternalStreamDelta({ ...terminal, tokenUsage: { ...expected, email: "untrusted" } })).toBe(false);
  const next = await f.start({ ...f.base, runEpoch: 2, requestId: "mb-next", sessionId: threadId });
  emit(10230);
  f.fake.emit({ method: "thread/tokenUsage/updated", params: {
    threadId, turnId: "native-turn-2", tokenUsage: { total: { totalTokens: 40000 } },
  } });
  expect((await f.finish(next.id, "native-turn-2")).tokenUsage).toBeUndefined();
});

it("uses Codex native chat, isolated MCP delegation, read-only sandbox, and resumes only a confirmed thread", async () => {
  const f = await fixture();
  expect(EXTERNAL_AGENT_NODE_CAPABILITIES).toContain(P.EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY);
  expect(EXTERNAL_AGENT_NODE_CAPABILITIES).toContain(P.EXTERNAL_AGENT_CLARIFICATION_CAPABILITY);
  expect(isExternalAgentRequest({ ...f.base, mainBrain: { ...f.base.mainBrain, posture: "federated_os" } })).toBe(false);
  const run = await f.start();
  expect(run).toMatchObject({ sessionId: threadId, confirmedModelId: modelId });
  expect(f.fake.latestPipe?.options.args).toEqual(expect.arrayContaining([
    "memories.use_memories=false", "memories.generate_memories=false", 'personality="none"', "project_doc_max_bytes=0", 'sandbox_mode="read-only"',
  ]));
  const turn = f.fake.sent.find((m) => m.method === "turn/start")!.params!;
  expect(turn.sandboxPolicy).toEqual({ type: "readOnly" });
  const contents = JSON.stringify(turn.input);
  for (const value of ["当日气温", "本地规则", "开场信息"]) expect(contents).toContain(value);
  const started = f.fake.sent.find((m) => m.method === "thread/start")!.params!;
  expect(started.baseInstructions).toContain("current name and profile");
  expect(started.baseInstructions).not.toMatch(/Kulo|Codex|本地规则/);
  const config = started.config as Record<string, unknown>;
  const mcp = config["mcp_servers.kulo-brain"] as { url: string; http_headers: Record<string, string> };
  if (!mcp) throw new Error("Missing loopback server");
  expect(mcp).toMatchObject({ tools: { kulo_dispatch: { approval_mode: "approve" } } });
  expect(mcp).not.toHaveProperty("default_tools_approval_mode");
  expect(f.fake.sent.find(m => m.method === "thread/start")!.params).not.toHaveProperty("ephemeral");
  const res = await callMcpJsonRpc(mcp.url, Object.values(mcp.http_headers)[0]!, {
    jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "kulo_dispatch", arguments: { goal: "check" } },
  });
  expect(res.body.error).toBeUndefined();
  expect(f.calls).toEqual([{ name: "kulo_dispatch", conversationId: 1, runId: run.id }]);
  f.fake.emit({ method: "item/agentMessage/delta", params: { threadId, delta: "晴天" } });
  expect((await f.finish(run.id)).state).toBe("completed");
  expect((await f.read({ operation: "inspect", runId: run.id })).text).toBe("晴天");
  await expect(f.read({ ...f.base, runEpoch: 2, requestId: "wrong-conversation", sessionId: threadId,
    mainBrain: { ...f.base.mainBrain!, conversationId: 2 } })).rejects.toThrow("Native session does not belong");
  const next = await f.start({ ...f.base, runEpoch: 2, requestId: "mb-next", sessionId: threadId });
  const resume = f.fake.sent.find((m) => m.method === "thread/resume")!.params!;
  expect(resume.threadId).toBe(threadId);
  expect(resume.baseInstructions).toBe(started.baseInstructions);
  expect(resume).not.toHaveProperty("approvalPolicy");
  const nextServer = (resume.config as Record<string, typeof mcp & { tools: unknown }>)["mcp_servers.kulo-brain"]!;
  expect(nextServer.tools).toEqual({ kulo_dispatch: { approval_mode: "approve" } });
  expect(JSON.stringify(mcp.http_headers) === JSON.stringify(nextServer.http_headers)).toBe(false);
  const resumed = JSON.stringify(f.fake.sent.filter((m) => m.method === "turn/start").at(-1)?.params?.input);
  expect(resumed).toContain("最近消息");
  expect(resumed).not.toContain("开场信息");
  f.fake.emit({ id: 129, method: "item/fileChange/requestApproval", params: { threadId } });
  expect((await f.reply(129)).result).toEqual({ decision: "decline" });
  await f.finish(next.id, "native-turn-2");
  const history = async () => {
    const res = await f.service.request({ operation: "probe", binding: f.base.binding });
    if (res.type !== "detection" || !isExternalAgentResponse(res)) throw new Error("Invalid probe");
    return res.detection.models[0]?.observations;
  };
  expect(await history()).toEqual([{ mode: "isolated_brain", verified: {
    chat: expect.any(Number), resume: expect.any(Number), delegation: expect.any(Number),
  } }]);
  f.native.userId = "different-user";
  expect(await history()).toBeUndefined();
});

it("confines group subscriptions to the enabled tools of this isolated Codex loopback", async () => {
  for (const tools of [["kulo_watch"], ["kulo_watch", "kulo_dispatch", "kulo_tasks"]]) {
    const f = await fixture();
    const run = await f.start({ ...f.base, mainBrain: { ...f.base.mainBrain!, enabledMcpTools: tools } });
    const open = f.fake.sent.find(m => m.method === "thread/start")!.params!;
    const server = (open.config as Record<string, { tools?: unknown }>)["mcp_servers.kulo-brain"]!;
    expect(server.tools).toEqual({
      kulo_watch: { approval_mode: "approve" },
      ...(tools.includes("kulo_dispatch") && { kulo_dispatch: { approval_mode: "approve" } }),
    });
    expect(server).not.toHaveProperty("default_tools_approval_mode");
    expect(open).not.toHaveProperty("approvalPolicy");
    await f.finish(run.id);
  }
});

it("does not preapprove a disabled dispatch tool, a different tool, or a worker", async () => {
  for (const tools of [[], ["kulo_tasks"], ["kulo_memory", "kulo_tasks"]]) {
    const f = await fixture();
    const run = await f.start({ ...f.base, mainBrain: { ...f.base.mainBrain!, enabledMcpTools: tools } });
    const open = f.fake.sent.find(m => m.method === "thread/start")!.params!;
    expect(JSON.stringify(open).includes("approval_mode")).toBe(false);
    expect(open).not.toHaveProperty("approvalPolicy");
    if (!tools.length) expect(open.config).toBeUndefined();
    await f.finish(run.id);
  }
  const f = await fixture();
  f.service.setToolHandler(async () => ({}));
  const worker = await f.start({ ...f.base, taskId: "task", mainBrain: undefined, taskTools: true });
  const open = f.fake.sent.find(m => m.method === "thread/start")!.params!;
  expect(open).not.toHaveProperty("baseInstructions");
  expect(f.fake.latestPipe?.options.args).toEqual(["app-server"]);
  expect(Object.keys(open.config as object)).toContain("mcp_servers.kulo-task");
  expect(JSON.stringify(open).includes("approval_mode")).toBe(false);
  await f.finish(worker.id);
});

it("reports a native dispatch approval failure even when Codex completes the turn", async () => {
  const f = await fixture();
  const run = await f.start();
  f.fake.emit({ method: "item/completed", params: { threadId, turnId: "native-turn-1",
    item: { type: "mcpToolCall", server: "kulo-brain", tool: "kulo_dispatch", status: "failed",
      error: { message: "MCP tool call requires approval, but approval policy is never" } } } });
  const done = await f.finish(run.id);
  expect(done.state).toBe("failed");
  const input = { error: new Error(done.error), clientKind: "codex" as const,
    alternatives: { otherOnlineAntigravityDevices: [], otherExternalClients: [] } };
  expect((await generateMainBrainFallback(input)).message).toMatch(/Codex.*交办.*审批.*未发出/);
  expect((await generateMainBrainFallback({ ...input, language: "en" })).message).toContain("not sent");
  expect(f.calls).toHaveLength(0);
  expect(f.fake.sent.filter(m => m.method === "turn/start")).toHaveLength(1);
});

it("does not turn errors for another server, tool or turn into a failed handoff", async () => {
  const f = await fixture();
  const run = await f.start();
  for (const [server, tool, turnId] of [
    ["foreign", "kulo_dispatch", "native-turn-1"],
    ["kulo-brain", "kulo_tasks", "native-turn-1"],
    ["kulo-brain", "kulo_dispatch", "stale-turn"],
  ]) {
    f.fake.emit({ method: "item/completed", params: { threadId, turnId,
      item: { type: "mcpToolCall", server, tool, status: "failed",
        error: { message: "MCP tool call requires approval, but approval policy is never" } } } });
  }
  expect((await f.finish(run.id)).state).toBe("completed");
});

it("routes an entire clarification to the native request exactly once, without a new Hub chat turn", async () => {
  const f = await fixture();
  const { hub } = await createHubFixture({ enableLocalEnv: false, fallback: "ok" });
  const topic = await hub.createTopic("测试话题");
  const run = await f.start({ ...f.base, mainBrain: { ...f.base.mainBrain!, conversationId: topic.conversationId } });
  f.ask(141);
  const pending = await f.waiting();
  expect(pending.permissions).toEqual([]);
  const request = pending.clarifications![0]!;
  expect(request.requestId).toBe(141);
  await expect(f.service.request({ operation: "respond", runId: run.id, permissionId: request.id, choiceId: "0" })).rejects.toThrow();
  const origin = { conversationId: topic.conversationId, topicId: topic.id, envId, assertActive: async () => {} };
  const bridge = { requestExternalAgent: async (_e: string, req: P.ExternalAgentRequest) => f.service.request(req) };
  await syncNativeInputs(hub.uiCards, bridge, pending, origin);
  await syncNativeInputs(hub.uiCards, bridge, pending, origin);
  const cards = await hub.uiCards.snapshot(topic.conversationId);
  expect(cards).toHaveLength(1);
  const card = cards[0]!;
  const submit = (values: P.UiValues) => hub.submitUiAction({
    cardId: card.cardId, commandId: "question-1", revision: card.revision, actionId: card.actions[0]!.id, values,
  });
  await expect(submit({ choice0: "1" })).rejects.toMatchObject({ code: "invalid_ui_action" });
  await expect(submit({ choice0: "9", text1: "test" })).rejects.toMatchObject({ code: "invalid_ui_action" });
  const values = { choice0: "1", text0: "明天发布", text1: "最近一周" };
  const [a, b] = await Promise.allSettled([submit(values), submit(values)]);
  expect([a, b].filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect((await f.reply(141)).result).toEqual({ answers: {
    format: { answers: ["网页", "明天发布"] }, topic: { answers: ["最近一周"] },
  } });
  expect(f.fake.sent.filter((m) => m.id === 141 && !m.method)).toHaveLength(1);
  const submitted = (await hub.uiCards.get(card.cardId))!;
  expect(submitted.status).toBe("submitted");
  expect(JSON.stringify(submitted)).not.toContain("明天发布");
  await expect(submit(values)).rejects.toMatchObject({ code: "ui_revision_conflict" });
  expect(f.fake.sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
  await f.finish(run.id);
});

it("rejects stale or secret questions, invalid submissions and old request IDs without inventing answers", async () => {
  const f = await fixture();
  const run = await f.start();
  f.ask(145, { turnId: "old" });
  f.ask(146, { questions: [{ ...questions[1], isSecret: true }] });
  f.ask(147, { questions: [questions[0], questions[0]] });
  for (const id of [145, 146, 147]) expect((await f.reply(id)).error).toBeDefined();
  f.ask(148);
  const q = (await f.waiting()).clarifications![0]!;
  const req = { operation: "answer", runId: run.id, clarificationId: q.id, answers: [] } as const;
  await expect(f.read({ ...req, answers: [{ questionId: "format", optionIndex: 1 }] })).rejects.toThrow("Invalid clarification answers");
  await expect(f.read({ ...req, clarificationId: "missing", answers: [], cancel: true })).rejects.toThrow("expired");
  await f.read({ ...req, answers: [], cancel: true });
  expect((await f.reply(148)).error).toBeDefined();
  await expect(f.read({ ...req, answers: [], cancel: true })).rejects.toThrow("expired");
  f.ask(149);
  expect((await f.waiting()).clarifications![0]!.id).not.toBe(q.id);
  await f.finish(run.id);
  expect((await f.inspect()).clarifications).toBeUndefined();
  expect(f.fake.sent.find((m) => m.id === 149)?.result).toBeUndefined();
});

it("closes the input on changed authorization or terminal run without sending the posted response", async () => {
  const f = await fixture();
  const { hub } = await createHubFixture({ enableLocalEnv: false, fallback: "ok" });
  const topic = await hub.createTopic("授权测试");
  const run = await f.start();
  f.ask(151);
  const pending = await f.waiting();
  let authorized = true;
  const origin = { conversationId: topic.conversationId, topicId: topic.id, envId, assertActive: async () => {
    if (!authorized) throw new Error("Access revoked");
  } };
  const bridge = { requestExternalAgent: async (_e: string, req: P.ExternalAgentRequest) => {
    if (req.operation === "inspect") authorized = false;
    return f.service.request(req);
  } };
  await syncNativeInputs(hub.uiCards, bridge, pending, origin);
  const card = (await hub.uiCards.snapshot(topic.conversationId))[0]!;
  const action = { cardId: card.cardId, commandId: "question-2", revision: 1, actionId: card.actions[1]!.id, values: {} };
  await expect(hub.submitUiAction(action)).rejects.toThrow("Access revoked");
  expect(f.fake.sent.find((m) => m.id === 151)).toBeUndefined();
  await clearNativeInputs(hub.uiCards, run.id);
  expect((await hub.uiCards.get(card.cardId))!.status).toBe("cancelled");
  await expect(hub.submitUiAction(action)).rejects.toMatchObject({ code: "ui_revision_conflict" });
  f.fake.crash();
  const ended = await waitFor(async () => { const r = await f.inspect(); return r.quiescent && r; });
  expect(["uncertain", "failed"]).toContain(ended.state);
  expect(ended.clarifications).toBeUndefined();
  expect(f.fake.sent.find((m) => m.id === 151)?.result).toBeUndefined();
});

it("keeps a dispatched worker question separate from command approval and resumes the same run", async () => {
  const { fx: { hub }, project, acp, member } = await createCodexHubFixture({
    roleId: "codex-questions", projName: "Demo", files: { "src/index.ts": "let n = 0" },
    onCodexTurn: (_params, pipe, { acp }) => {
      const params = { threadId: acp.latestThreadId, turnId: acp.latestTurnId };
      pipe.emit({ id: 156, method: "item/tool/requestUserInput", params: { ...params, itemId: "ask", questions: [questions[1]] } });
      pipe.emit({ id: 157, method: "item/commandExecution/requestApproval", params: {
        ...params, command: "untrusted-command", availableDecisions: ["accept", "decline"],
      } });
    },
  });
  const ticket = await hub.dispatchTicket({
    commandId: "native-questions", title: "报告", goal: "写一份报告", scope: "src/**",
    memberId: member.id, projectId: project.id, workspaceMode: "staged",
  });
  const current = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[ticket.id]!;
  const q = await waitFor(async () => {
    const t = await current();
    const found = (await hub.uiCards.snapshot(t.originConversationId!)).find((c) => c.cardId.startsWith("uic_input_"));
    return found && t.externalExecution?.pendingPermissions?.length ? { found, t } : undefined;
  }, { timeoutMs: 6_000 });
  const execution = q.t.externalExecution!;
  expect(execution.pendingClarifications![0]!.requestId).toBe(156);
  const c = q.found;
  expect(c.ticketId).toBe(ticket.id);
  await hub.submitUiAction({ cardId: c.cardId, commandId: "topic-reply", revision: c.revision,
    actionId: c.actions[0]!.id, values: { text0: "海洋" } });
  const reply = await waitFor(() => acp.sent.find((m) => !m.method && m.id === 156));
  expect(reply.result).toEqual({ answers: { topic: { answers: ["海洋"] } } });
  expect(acp.sent.find((m) => !m.method && m.id === 157)).toBeUndefined();
  const perm = execution.pendingPermissions![0]!;
  await hub.respondExternalAgentPermission(ticket.id, perm.id, perm.choices[0]!.id, q.t.runEpoch);
  expect((await waitFor(() => acp.sent.find((m) => !m.method && m.id === 157))).result).toEqual({ decision: "accept" });
  acp.emit({ method: "item/agentMessage/delta", params: { threadId: acp.latestThreadId, delta: "报告完成" } });
  acp.completeCodexTurn("completed");
  await waitFor(async () => (await current()).latestReport?.deliverable === "报告完成", { timeoutMs: 6_000 });
  expect((await current()).externalExecution!.pendingClarifications ?? []).toEqual([]);
  expect(acp.sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
});

it("does not answer an expired or interrupted request, and does not continue on a mismatched model", async () => {
  const f = await fixture();
  const run = await f.start({ ...f.base, timeoutMs: 1000 });
  f.ask(160);
  const clarificationId = (await f.waiting()).clarifications![0]!.id;
  await waitFor(async () => (await f.inspect()).quiescent);
  await expect(f.read({ operation: "answer", runId: run.id, clarificationId, answers: [], cancel: true })).rejects.toThrow("expired");
  expect(f.fake.sent.find((m) => !m.method && m.id === 160)?.result).toBeUndefined();
  f.native.model = "other-model";
  const second = { ...f.base, requestId: "retry", runEpoch: 2, sessionId: threadId };
  await f.read(second);
  await waitFor(async () => (await f.inspect(second.requestId)).state === "failed");
  expect(f.fake.sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
});

it("interrupts only the running native turn and never chooses a response on behalf of the user", async () => {
  const f = await fixture();
  const run = await f.start();
  f.ask(162);
  await f.waiting();
  const cancellation = f.read({ operation: "cancel", runId: run.id });
  const interrupt = await waitFor(() => f.fake.sent.find((m) => m.method === "turn/interrupt"));
  expect(interrupt.params).toEqual({ threadId, turnId: "native-turn-1" });
  f.fake.emit({ method: "turn/completed", params: { threadId, turn: { id: "native-turn-1", status: "interrupted" } } });
  expect((await cancellation).state).toBe("cancelled");
  expect(f.fake.sent.find((m) => !m.method && m.id === 162)?.result).toBeUndefined();
});

it("rebuilds a pre-upgrade tool surface, routes a native question from an independent Codex member and never repeats accepted turns", async () => {
  const f = await fixture();
  const { hub, localEnvRoot } = await createHubFixture({ enableLocalEnv: false, respond: () => { throw new Error("Unexpected API fallback"); } });
  const id = "codex:local";
  const client: P.ExternalClientConnection = {
    ...f.base.binding, id, label: "Work", capabilities: f.detection.capabilities,
    version: f.detection.version, accountRef: f.detection.accountRef, verifiedAt: 123, updatedAt: 123,
    models: f.detection.models,
  };
  const node = makeEnvDescriptor({
    id: envId, name: "Studio", rootDir: localEnvRoot, kind: "local", capabilities: [...EXTERNAL_AGENT_NODE_CAPABILITIES],
  });
  const starts: Run[] = [];
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((which) => which === envId ? node : undefined);
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => [node]);
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_env, req, sig) => {
    if (req.operation === "run") starts.push(req);
    return f.service.request(req, sig);
  });
  await hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients = { [id]: client }; }, BG);
  await hub.refreshLiveSettings(BG);
  const coder = await hub.collaboration.saveAgent({ name: "Codex", instructions: "", memory: "", assistant: {
    defaultModel: "", thinkingLevel: "medium", mainBrain: { clientId: id, provider: "acp:codex", modelId, thinkingLevel: "medium" },
  } });
  const topic = (await hub.listTopics()).find(t => t.id === coder.topicId)!;
  const send = async (n: number) => {
    await hub.sendUserMessage("第" + n + "条", { topicId: topic.id, requestId: "unique-" + n }, BG);
    await waitFor(() => f.fake.sent.filter((m) => m.method === "turn/start").length === n, 3500);
  };
  const finish = async (n: number) => {
    f.fake.emit({ method: "item/agentMessage/delta", params: { threadId: f.native.threadId, delta: "回复" + n } });
    f.fake.emit({ method: "turn/completed", params: { threadId: f.native.threadId, turn: { id: "native-turn-" + n, status: "completed" } } });
    await waitFor(async () => {
      const v = await hub.getTopicView(topic.id, BG);
      return !v.live.busy && v.messages.some((m) => m.text === "回复" + n);
    }, 4000);
  };
  await send(1);
  f.ask(201);
  const c = await waitFor(async () => (await hub.uiCards.snapshot(topic.conversationId)).find(c => c.cardId.startsWith("uic_input_")), 3800);
  await hub.submitUiAction({ cardId: c.cardId, commandId: "native-main-answer", revision: c.revision, actionId: c.actions[0]!.id,
    values: { text0: "邮件", text1: "日程" } });
  expect((await f.reply(201)).result).toEqual({ answers: { format: { answers: ["邮件"] }, topic: { answers: ["日程"] } } });
  f.fake.emit({ method: "thread/tokenUsage/updated", params: { threadId, turnId: "native-turn-1", tokenUsage: {
    total: { totalTokens: 20300 }, last: { inputTokens: 240, cachedInputTokens: 90, outputTokens: 60, totalTokens: 300 },
  } } });
  await finish(1);
  const conv = (await hub.harness.conversation(topic.conversationId as ConversationId, BG))!;
  const reply = (await conv.entries({}, 20, undefined, BG)).items.find(e => AssistantEntry.is(e));
  expect(reply?.data).toMatchObject({ usageClientId: id, usageClientLabel: "Work · Studio", usageAccountRef: client.accountRef });
  expect(reply?.model?.[0]).toMatchObject({ provider: "acp:codex", model: modelId,
    usage: { input: 150, cacheRead: 90, output: 60, totalTokens: 300 } });
  expect(JSON.stringify(reply?.model)).not.toContain(client.accountRef);
  expect(JSON.stringify(await hub.getTopicView(topic.id, BG))).not.toContain(client.accountRef);
  expect(starts).toHaveLength(1);
  await send(2);
  expect(starts[1]!.sessionId).toBe(threadId);
  await finish(2);
  const second = (await conv.entries({ order: "descending" }, 20, undefined, BG)).items.find(e => AssistantEntry.is(e));
  expect(second?.model?.[0]).toMatchObject({ usage: { totalTokens: 0 } });
  expect(second?.data).toMatchObject({ usageClientId: id });
  await hub.harness.commit(async tx => {
    const d = await tx.doc(MainBrainStateDoc);
    const session = d.sessions[String(topic.conversationId)]!;
    expect(session.toolSurfaceVersion).toBe(P.MAIN_BRAIN_TOOL_SURFACE_VERSION);
    session.toolSurfaceVersion = P.MAIN_BRAIN_TOOL_SURFACE_VERSION - 1;
  }, BG);
  f.native.threadId = "upgraded-thread";
  await send(3);
  expect(starts[2]!.sessionId).toBeUndefined();
  expect(starts[2]!.mainBrain?.reanchorInstructions).toBe(true);
  await finish(3);
  const last = starts[2]!;
  const retry = await f.read({ ...last, mainBrain: { ...last.mainBrain!, turnToken: "new-route" } });
  expect(retry.state).toBe("completed");
  await expect(f.read({ ...last, mainBrain: { ...last.mainBrain!, enabledMcpTools: [] } })).rejects.toThrow("reused");
  expect(f.fake.sent.filter((m) => m.method === "turn/start")).toHaveLength(3);
  expect(f.fake.sent.filter((m) => m.method === "thread/resume")).toHaveLength(1);
});

it("blocks a native Codex member from delegating to agy through the actual Kulo MCP grant", async () => {
  const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  const { hub, localEnvRoot } = await createHubFixture({ enableLocalEnv: true, respond: () => { throw new Error("API fallback"); } });
  const main = capture.mock.calls.find(([h]) => h)?.[0];
  capture.mockRestore();
  if (!main) throw new Error("Missing MCP route");
  const f = await fixture(localEnvRoot);
  f.service.setMainBrainToolHandler(main);
  const c: P.ExternalClientConnection = {
    ...f.base.binding, id: "codex:local", version: f.detection.version, accountRef: f.detection.accountRef,
    capabilities: f.detection.capabilities, verifiedAt: 123, updatedAt: 123, models: f.detection.models,
  };
  const agyClient = defaultMockExternalClient({ kind: "antigravity" });
  const role = defaultMockExternalRole({ id: "agy-review", kind: "antigravity", readOnly: true, allowSubagents: false });
  const neon = "gemini-4-neon";
  agyClient.models[0]!.id = neon;
  role.modelId = neon;
  await hub.harness.commit(async tx => {
    const d = await tx.doc(KuloSettingsDoc);
    d.externalClients = { [c.id]: c, [agyClient.id]: agyClient };
    d.roles = { [role.id]: role };
  }, BG);
  await hub.refreshLiveSettings(BG);
  const runs: Run[] = [];
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req, sig) => {
    if (req.operation === "run") runs.push(req);
    return f.service.request(req, sig);
  });
  const block = hub.getSettingsView().blocks.model;
  const mainBrain = { clientId: c.id, provider: "acp:codex", modelId, thinkingLevel: "medium" } as const;
  await expect(hub.updateSettingsBlock("model", block.revision, { ...block.value, mainBrain }, BG)).rejects.toThrow("重新选择");
  const coder = await hub.collaboration.saveAgent({ name: "Codex", instructions: "", memory: "",
    assistant: { defaultModel: "", thinkingLevel: "medium", mainBrain },
  });
  const agy = await hub.collaboration.saveAgent({
    name: "agy", instructions: "Review code without edits.", memory: "",
    assistant: { defaultModel: "", thinkingLevel: "medium", mainBrain: {
      provider: "acp:antigravity", clientId: agyClient.id, modelId: neon, thinkingLevel: "medium",
    } },
  });
  const topic = (await hub.listTopics()).find(t => t.id === coder.topicId)!;
  await hub.sendUserMessage("请让 agy 只读复核", { topicId: topic.id, requestId: "reverse-mcp" }, BG);
  await waitFor(() => f.fake.sent.some((m) => m.method === "turn/start"), 5000);
  const codexPipe = f.fake.latestPipe!;
  try {
    const cfg = f.fake.sent.find((m) => m.method === "thread/start")!.params!.config as Record<string, unknown>;
    const mcp = cfg["mcp_servers.kulo-brain"] as { url: string; http_headers: Record<string, string> };
    expect((mcp as { tools?: unknown }).tools).toEqual({ kulo_dispatch: { approval_mode: "approve" } });
    const resp = await callMcpJsonRpc(mcp.url, Object.values(mcp.http_headers)[0]!, {
      jsonrpc: "2.0", id: 21, method: "tools/call", params: {
        name: "kulo_dispatch", arguments: { goal: "Review", member_id: agy.id, read_only: true, inline_wait_ms: 0 },
      },
    });
    const result = resp.body.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Only your own execution");
    expect(result).toMatchObject({ structuredContent: { code: "invalid_arguments", side_effect: false } });
    expect(Object.keys((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)).toEqual([]);
    expect(runs.filter(r => !r.mainBrain)).toHaveLength(0);
  } finally {
    codexPipe.emit({ method: "item/agentMessage/delta", params: { threadId, delta: "完成复核" } });
    codexPipe.emit({ method: "turn/completed", params: { threadId, turn: { id: "native-turn-1", status: "completed" } } });
  }
});
