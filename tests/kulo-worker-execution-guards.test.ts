import { saveFixtureMember } from "./helpers/fixture-member.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type ToolRegistration } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { openTestHub } from "./helpers/secure-hub.js";
import { defaultMockRolesAndClients, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { KuloStateDoc, WorkerWatchdogEntry } from "../packages/hub/src/state.js";
import { createOrchestratorCodingGuardExtension } from "../packages/hub/src/orchestrator-coding-guard.js";

function validMockRolesAndClients() {
  const { roles, externalClients } = defaultMockRolesAndClients();
  roles.coder = { ...roles.coder!, dispatchPolicy: undefined };
  return { roles, externalClients };
}

function orchestratorGuard(opts: { trusted?: boolean; locked?: boolean } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-orch-guard-"));
  const stateDir = path.join(tmp, "state");
  const mainWs = path.join(tmp, "main-ws");
  const activeWs = path.join(tmp, "active-ws");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(mainWs, { recursive: true });
  fs.mkdirSync(activeWs, { recursive: true });
  const state = {
    topics: { root: { id: "root", title: "Root" } },
    conversationToTopic: { [String(ROOT_CONVERSATION_ID)]: "root" },
    conversationToTicket: {},
    tickets: opts.locked ? { "T-1": { id: "T-1", title: "Active", status: "running", envId: "local", workspaceDir: activeWs, readOnly: false } } : {},
  };
  const ext = createOrchestratorCodingGuardExtension({
    stateDir,
    mainWorkspaceDir: mainWs,
    defaultIdentityDir: "/private/kulo/identity",
    getLiveIdentityDir: () => "/private/kulo/identity",
    getExecutionTrustMode: () => (opts.trusted ? "trusted" : "sandboxed"),
    envManager: { localEnvId: "local", isLocalEnv: (id: string) => id === "local" },
    redact: (t: string) => t,
    assertChatReadTarget: async () => undefined,
    getProject: async () => { throw new Error("unexpected project lookup"); },
  });
  const executed: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const wrapped = new Map<string, ToolRegistration>();
  for (const w of ext.wraps ?? []) {
    wrapped.set(w.tool, w.wrap({
      name: w.tool,
      description: w.tool,
      parameters: {} as never,
      execute: async (args) => {
        executed.push({ tool: w.tool, args: args as Record<string, unknown> });
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as ToolRegistration));
  }
  const invoke = (tool: "read" | "write" | "edit" | "bash", args: Record<string, unknown>) =>
    wrapped.get(tool)!.execute(args as never, {
      conversationId: ROOT_CONVERSATION_ID,
      taskId: 1,
      env: { id: "node:local", cwd: activeWs, absolutePath: async (p: string) => ({ ok: true as const, value: path.resolve(activeWs, p) }) },
      snapshot: async () => state,
    } as never, BACKGROUND_CONTEXT);
  return { invoke, executed, state, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

describe("Worker execution guards", () => {
  it("bounds orchestrator shell commands and clamps oversized timeouts in sandboxed and trusted modes", async () => {
    const sb = orchestratorGuard();
    try {
      await sb.invoke("bash", { command: "ping -c 1 127.0.0.1" });
      await sb.invoke("bash", { command: "quick", timeout: 0.1 });
      await sb.invoke("bash", { command: "oversized", timeout: 1800 });
      expect(sb.executed.map((e) => e.args)).toEqual([
        { command: "ping -c 1 127.0.0.1", timeout: 60 },
        { command: "quick", timeout: 0.1 },
        { command: "oversized", timeout: 300 },
      ]);
    } finally { sb.cleanup(); }

    const tr = orchestratorGuard({ trusted: true });
    try {
      await tr.invoke("bash", { command: "build" });
      await tr.invoke("bash", { command: "very-long", timeout: 1800 });
      expect(tr.executed.map((e) => e.args)).toEqual([
        { command: "build", timeout: 120 },
        { command: "very-long", timeout: 600 },
      ]);
    } finally { tr.cleanup(); }
  });

  it("enforces protected paths and holds write locks without any configured external workers", async () => {
    const g = orchestratorGuard({ locked: true });
    try {
      const priv = await g.invoke("bash", { command: "cat /private/kulo/identity/identity-agreement.md" });
      expect(JSON.stringify(priv)).toContain("私有身份目录");
      const locked = await g.invoke("write", { path: "app.ts", content: "x" });
      expect(JSON.stringify(locked)).toContain("写锁");
      expect(JSON.stringify(locked)).not.toMatch(/Active|T-1|active-ws/);
      expect((await g.invoke("bash", { command: "echo test > app.ts" })).isError).toBe(true);
      expect(g.executed).toHaveLength(0);
      g.state.tickets["T-1"]!.status = "closed";
      const direct = await g.invoke("write", { path: "app.ts", content: "x" });
      expect(direct).toEqual({ content: [{ type: "text", text: "ok" }] });
      const stillProtected = await g.invoke("read", { path: "/private/kulo/identity/identity-agreement.md" });
      expect(JSON.stringify(stillProtected)).toContain("私有身份目录");
    } finally { g.cleanup(); }
  });

  it("rejects a watchdog's stop attempt but accepts the following explicit user stop", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-watchdog-stop-"));
    const faux = fauxProvider({ provider: "guard-test", models: [{ id: "test" }] });
    const models = createModels(); models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 10 }, () => (ctx) => {
      const lastUser = ctx.messages.findLastIndex((entry) => entry.role === "user");
      if (ctx.messages.slice(lastUser + 1).some((entry) => entry.role === "toolResult")) return fauxAssistantMessage("已核对任务状态。");
      return fauxAssistantMessage([fauxToolCall("kulo_stop", { ticket_id: "T-0001", reason: "停止检查" })], { stopReason: "toolUse" });
    }));
    const { roles, externalClients } = validMockRolesAndClients();
    const hub = await openTestHub({ models, providerId: "guard-test", config: { stateDir, watchdogMinutes: 0,
      roles, externalClients,
      model: { defaultProvider: "guard-test", defaultModel: "test", thinkingLevel: "off" }, memory: { enabled: false } } });
    const mockWorker = installMockExternalWorker(hub);
    try {
      const ticket = await hub.dispatchTicket({ commandId: "scheduled-guard", title: "稍后检查", goal: "只用于停止语义验证", scope: "测试目录", memberId: (await saveFixtureMember(hub)).id, executeAt: new Date(Date.now() + 60_000).toISOString() });
      const automatic = await hub.rootConversation.submit({ type: "input", content: "[KULO_WORKER_WATCHDOG] 请检查任务异常。",
        entry: { kind: WorkerWatchdogEntry.kind, data: { ticketId: ticket.id, title: ticket.title, role: ticket.role,
          reason: "stalled", idleSec: 5, runningSec: 5, runEpoch: 1 } } }, BACKGROUND_CONTEXT);
      await automatic.wait(BACKGROUND_CONTEXT);
      expect((await hub.harness.snapshot(KuloStateDoc))?.tickets[ticket.id]?.status).not.toBe("stopped");
      const page = await hub.rootConversation.entries({}, 30, undefined, BACKGROUND_CONTEXT);
      expect(JSON.stringify(page.items)).toContain("后台巡检和回报不能代替用户停止任务");
      const explicit = await hub.sendUserMessage("停止这个后台任务");
      await explicit.wait(BACKGROUND_CONTEXT);
      expect((await hub.harness.snapshot(KuloStateDoc))?.tickets[ticket.id]?.status).toBe("stopped");
    } finally { mockWorker.spy.mockRestore(); await hub.close(); fs.rmSync(stateDir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== "darwin")("ends a timed-out worker command and reports a blocker without marking a user stop", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-command-timeout-"));
    const faux = fauxProvider({ provider: "timeout-test", models: [{ id: "test" }] });
    const models = createModels(); models.setProvider(faux.provider);
    let timeoutObserved = false;
    faux.setResponses(Array.from({ length: 12 }, () => () => fauxAssistantMessage("命令超时，需要调整执行时限。")));
    const { roles, externalClients } = validMockRolesAndClients();
    const mockWorker = installMockExternalWorker({
      onRun: async (run) => {
        const timedOut = await new Promise<boolean>((resolve) => {
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
          const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(true); }, 60);
          child.once("exit", () => { clearTimeout(timer); });
        });
        timeoutObserved = timedOut;
        await run.callHubTool(hub, "kulo_task_report", {
          state: "blocked", summary: "命令达到执行时限。", question: "是否调整执行时限？",
        });
        run.finish("completed");
      },
    });
    const hub = await openTestHub({ models, providerId: "timeout-test", config: { stateDir, watchdogMinutes: 0,
      roles, externalClients,
      model: { defaultProvider: "timeout-test", defaultModel: "test", thinkingLevel: "off" }, memory: { enabled: false } } });
    try {
      const ticket = await hub.dispatchTicket({ commandId: "timeout-command", title: "执行时限验证", goal: "运行受限时长的本地测试命令", scope: "测试目录", memberId: (await saveFixtureMember(hub)).id });
      const deadline = Date.now() + 10_000;
      while ((await hub.getBoardSnapshot()).tickets.find((entry) => entry.id === ticket.id)?.status !== "waiting") {
        if (Date.now() > deadline) throw new Error("Command did not reach a bounded waiting state");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const current = (await hub.harness.snapshot(KuloStateDoc))?.tickets[ticket.id];
      expect(timeoutObserved).toBe(true);
      expect(current).toMatchObject({ status: "waiting", latestReport: { state: "blocked" } });
      expect(current?.stoppedReason).toBeUndefined();
    } finally { mockWorker.spy.mockRestore(); await hub.close(); fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
});
