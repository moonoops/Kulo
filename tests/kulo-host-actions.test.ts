import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { validateUiCardInput, type EnvNodeDescriptor } from "@kulo/protocol";
import {
  EnvManager, HostActionService, KuloEnvAgent,
  buildHostMaintenanceSandboxProfile, defaultProtectedPaths, validateHostMaintenanceCommands,
} from "@kulo/env";
import { KuloStateDoc } from "@kulo/hub";
import { WebSocketServer } from "ws";
import { buildHostActionConfirmCard, type PendingActionConfirmation } from "../packages/hub/src/action-confirmations.js";
import { resolveHostActionTargetEnv } from "../packages/hub/src/env-routing-policy.js";
import { executeApprovedHostAction } from "../packages/hub/src/host-action-execution.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  allUserText, collectContextTools, createHubFixture, lastUserText,
  reportTurn, textTurn, toolResults, toolResultText, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;

function hostActionWorker(opts: {
  summary: string; commands: string[]; cwd?: string; resumeMatch: string;
  resumeSummary: string; onResumed?: () => void; onToolError?: (text: string) => void;
}): ScriptedFn {
  return (tctx) => {
    if (toolResults(tctx, "kulo_report").length > 0) return textTurn("Done");
    if (!collectContextTools(tctx).has("kulo_host_action")) {
      return toolTurn("tool_search", { query: "kulo_host_action", limit: 3 });
    }
    if (allUserText(tctx).includes(opts.resumeMatch)) {
      opts.onResumed?.();
      return reportTurn(opts.resumeSummary);
    }
    const existing = toolResults(tctx, "kulo_host_action");
    if (opts.onToolError && existing.length > 0) {
      const errText = toolResultText(existing[0]);
      opts.onToolError(errText);
      return toolTurn("kulo_report", { state: "failed", summary: errText });
    }
    return toolTurn("kulo_host_action", {
      action: "run", summary: opts.summary, commands: opts.commands, ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
  };
}

function makeHostService(root: string, protectedPaths: string[] = []) {
  return new HostActionService({
    controlRoot: path.join(root, "control"),
    getProtectedPaths: () => protectedPaths,
  });
}

describe("Worker sandbox refinements & HostActionService", () => {
  it("narrows ~/.config protection and blocks sudo/root/catastrophic maintenance commands", () => {
    const fakeHome = "/tmp/kulo-fake-home-check";
    const list = defaultProtectedPaths(fakeHome);
    expect(list).not.toContain(path.join(fakeHome, ".config"));
    for (const rel of [".config/gh", ".config/gcloud", ".config/anthropic", ".ssh", ".aws"]) {
      expect(list).toContain(path.join(fakeHome, rel));
    }
    expect(() => validateHostMaintenanceCommands(["brew uninstall hindsight"])).not.toThrow();
    const blocked: Array<[string, RegExp]> = [
      ["sudo brew uninstall hindsight", /sudo/],
      ["echo hi && doas rm -rf /tmp/x", /sudo/],
      ["osascript -e 'do shell script \"id\" with administrator privileges'", /sudo/],
      ["rm -rf /", /高危/],
      ["mkfs.ext4 /dev/sda1", /高危/],
    ];
    for (const [cmd, pattern] of blocked) {
      expect(() => validateHostMaintenanceCommands([cmd])).toThrow(pattern);
    }
  });

  it.skipIf(process.platform !== "darwin")("exposes KULO_HOST_HOME while keeping HOME ephemeral and runs read-only diagnostics", async () => {
    const stateDir = useTempDir("kulo-host-home-");
    const rootDir = path.join(stateDir, "workspace");
    fs.mkdirSync(rootDir, { recursive: true });
    const manager = new EnvManager({ localRootDir: rootDir, getProtectedPaths: () => [stateDir] });
    await manager.start();
    registerCleanup(() => manager.close());
    const env = manager.createWorkerExecutionEnv("local", path.join(rootDir, "table", "T-0001"));
    let output = "";
    const res = await env.exec(
      ["/bin/bash", "-c", 'printf "HOME=%s\\nHOST=%s\\n" "$HOME" "$KULO_HOST_HOME"'],
      { onOutput: (chunk) => { output += chunk; } },
      ctx,
    );
    expect(res.ok && res.value.exitCode === 0, output).toBe(true);
    expect(output).toContain(`HOST=${os.homedir()}`);
    expect(output).not.toContain(`HOME=${os.homedir()}\n`);

    const root = useTempDir("kulo-host-inspect-");
    const secretDir = path.join(root, "secret-vault");
    const publicDir = path.join(root, "public-app");
    fs.mkdirSync(secretDir, { recursive: true });
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(secretDir, "token.txt"), "secret-canary");
    fs.writeFileSync(path.join(publicDir, "marker.txt"), "public-ok");

    const diag = await makeHostService(root, [secretDir]).execute({
      kind: "inspect", scope: "summary", filter: String(process.pid), limit: 20,
      paths: [publicDir, secretDir, path.join(root, "missing-dir"), "~/.ssh"],
    });
    expect(diag.ok).toBe(true);
    expect(diag.homeDir).toBe(os.homedir());
    expect(diag.processes?.some((p) => p.pid === process.pid)).toBe(true);
    expect(diag.paths).toEqual([
      expect.objectContaining({ path: publicDir, status: "directory", entries: ["marker.txt"] }),
      { path: secretDir, status: "denied" },
      { path: path.join(root, "missing-dir"), status: "missing" },
      { path: "~/.ssh", status: "denied" },
    ]);
  });

  it.skipIf(process.platform !== "darwin")("runs host maintenance in Seatbelt sandbox: writes ordinary paths while denying secrets, renames, and env vars", async () => {
    stubEnv({
      KULO_AUTH_TOKEN: "hub-token-must-not-leak",
      KULO_HINDSIGHT_ROUTER_API_KEY: "router-secret-must-not-leak",
      SSH_AUTH_SOCK: "/tmp/kulo-test-ssh-agent.sock",
    });
    const root = useTempDir("kulo-host-maint-");
    const targetDir = path.join(root, "hindsight-install");
    const secretDir = path.join(root, "kulo-private-state");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, "old.txt"), "to-delete");
    fs.writeFileSync(path.join(secretDir, "credentials.json"), "top-secret-sentinel");
    const service = makeHostService(root, [secretDir]);

    const okRun = await service.execute({
      kind: "run", cwd: root,
      commands: [`rm -rf ${JSON.stringify(targetDir)}`, `echo "cleaned" > ${JSON.stringify(path.join(root, "receipt.txt"))}`, "/usr/bin/env"],
    });
    expect(okRun.ok, JSON.stringify(okRun)).toBe(true);
    expect(okRun.exitCode).toBe(0);
    expect(okRun.steps).toHaveLength(3);
    expect(fs.existsSync(targetDir)).toBe(false);
    expect(fs.readFileSync(path.join(root, "receipt.txt"), "utf8").trim()).toBe("cleaned");
    expect(okRun.stdout).not.toMatch(/hub-token-must-not-leak|router-secret-must-not-leak|SSH_AUTH_SOCK/);
    expect(okRun.stdout).toContain(`HOME=${os.homedir()}`);

    const secretRead = await service.execute({ kind: "run", cwd: root, commands: [`cat ${JSON.stringify(path.join(secretDir, "credentials.json"))}`] });
    expect(secretRead.ok).toBe(false);
    expect(secretRead.stdout).not.toContain("top-secret-sentinel");

    const secretWrite = await service.execute({ kind: "run", cwd: root, commands: [`echo pwn > ${JSON.stringify(path.join(secretDir, "pwn.txt"))}`] });
    expect(secretWrite.ok).toBe(false);
    expect(fs.existsSync(path.join(secretDir, "pwn.txt"))).toBe(false);

    const profile = buildHostMaintenanceSandboxProfile({ protectedPaths: [secretDir] });
    const rename = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/mv", secretDir, path.join(root, "moved-secret")], { encoding: "utf8" });
    expect(rename.status).not.toBe(0);
    expect(fs.existsSync(secretDir)).toBe(true);
  });

  it("keeps supervised commands alive past stdin EOF and relays host actions over WebSocket", async () => {
    const root = useTempDir("kulo-host-eof-");
    const res = await makeHostService(root).execute({
      kind: "run", cwd: root, timeoutMs: 15_000,
      commands: [`${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('survived-300ms'), 300)"`],
    });
    expect(res.ok).toBe(true);
    expect(res.steps?.[0]?.exitCode).toBe(0);
    expect(res.stdout).toContain("survived-300ms");

    if (process.platform !== "darwin") return;
    const envRoot = path.join(useTempDir("kulo-host-ws-"), "env");
    fs.mkdirSync(envRoot, { recursive: true });
    const manager = new EnvManager({ enableLocal: false, envTokens: { "mac-mini": "mac-mini-node-token" }, workerEnvIds: ["mac-mini"] });
    await manager.start();
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (socket) => manager.handleEnvWebSocket(socket));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
    const agent = new KuloEnvAgent({ hubUrl: url, envId: "mac-mini", rootDir: envRoot, authToken: "mac-mini-node-token", reconnect: false });
    registerCleanup(async () => {
      await agent.stop();
      await manager.close();
      await new Promise<void>((r) => wss.close(() => server.close(() => r())));
    });
    await agent.start();
    expect(manager.getEnvDescriptor("mac-mini")?.capabilities).toContain("host-actions");
    const inspect = await manager.requestHostAction("mac-mini", { kind: "inspect", scope: "processes", filter: "node", limit: 10 });
    expect(inspect.ok).toBe(true);
    expect(inspect.processes?.length).toBeGreaterThan(0);
  }, 20_000);
});

describe("Host action Main-Agent authority, smart judgment, escalation cards & chat settlement", () => {
  it("builds a GenUI-valid host action confirmation card with Allow, Reject, and Manual Input", () => {
    const built = buildHostActionConfirmCard({
      envName: "Macmini.local", summary: "卸载并清理 hindsight",
      commands: ["brew uninstall hindsight", "rm -rf ~/.hindsight"], cwd: "/Users/demo", reason: "涉及删除本地数据目录",
    });
    expect(() => validateUiCardInput(built.input)).not.toThrow();
    expect(built.logicalIds).toEqual(["confirm", "cancel", "manual"]);
  });

  it.skipIf(process.platform !== "darwin")("lets Main Agent run directly, silently approve Workers, and blocks read-only roles", async () => {
    const outsideDir = useTempDir("kulo-outside-target-");
    const markerMain = path.join(outsideDir, "main-direct.txt");
    const markerWorker = path.join(outsideDir, "worker-smart-approved.txt");
    let scenario: "worker-approve" | "scout-readonly" = "worker-approve";
    let readOnlyToolError = "";
    let orchestratorSawRequest = false;

    const { hub } = await createHubFixture({
      prefix: "kulo-host-smart-", provider: "host-action-test", modelId: "host-model", enableLocalEnv: true,
      worker: (tctx, call) => {
        const cfg = scenario === "scout-readonly"
          ? { summary: "试图写入", commands: ["echo nope"], resumeMatch: "主智能体已批准", resumeSummary: "done", onToolError: (e: string) => { readOnlyToolError = e; } }
          : { summary: "写入外部测试标记", commands: [`echo ok > ${JSON.stringify(markerWorker)}`], cwd: outsideDir, resumeMatch: "主智能体已批准", resumeSummary: "Host maintenance completed after smart approval." };
        return hostActionWorker(cfg)(tctx, call);
      },
      orchestrator: (tctx) => {
        const text = lastUserText(tctx);
        if (text.includes("[KULO_HOST_ACTION_REQUEST]")) {
          orchestratorSawRequest = true;
          if (toolResults(tctx, "kulo_host_action_decide").length > 0) return textTurn("[COORDINATOR_OK]");
          return toolTurn("kulo_host_action_decide", { request_id: /Request ID:\s*(\S+)/.exec(text)![1]!, decision: "approve" });
        }
        if (text.includes("主脑直接本机运维")) {
          if (toolResults(tctx, "kulo_host_action").length > 0) return textTurn("主脑已直接完成本机操作。");
          if (!collectContextTools(tctx).has("kulo_host_action")) return toolTurn("tool_search", { query: "kulo_host_action", limit: 3 });
          return toolTurn("kulo_host_action", { action: "run", summary: "主脑直接创建测试文件", commands: [`echo main > ${JSON.stringify(markerMain)}`], cwd: outsideDir });
        }
        return textTurn("已收到更新。");
      },
    });

    await (await hub.sendUserMessage("主脑直接本机运维")).wait(ctx);
    expect(fs.existsSync(markerMain)).toBe(true);
    expect(await hub.uiCards.snapshot(Number(hub.rootConversation.id))).toHaveLength(0);

    const t1 = await hub.dispatchTicket({ commandId: "host-smart-1", title: "外部目录运维", goal: "在工作区外创建标记文件", scope: outsideDir, role: "coder", envId: "local" });
    await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[t1.id]?.status === "ready", 15_000);
    expect(orchestratorSawRequest).toBe(true);
    expect(fs.existsSync(markerWorker)).toBe(true);
    expect(await hub.uiCards.snapshot(Number(hub.rootConversation.id))).toHaveLength(0);
    const rootView = await hub.getTopicView("root");
    expect(rootView.messages.some((m) => m.text.includes("[KULO_HOST_ACTION_REQUEST]") || m.text.includes("[COORDINATOR_OK]"))).toBe(false);
    expect((await hub.rootConversation.entries({}, 100, undefined, ctx)).items.some((e) => e.kind === "kulo.coordinator_event")).toBe(true);
    expect((await hub.harness.snapshot(KuloStateDoc, ctx))?.topics?.root?.lastMessagePreview ?? "").not.toContain("[KULO_HOST_ACTION_REQUEST]");

    scenario = "scout-readonly";
    const t2 = await hub.dispatchTicket({ commandId: "host-scout-ro-1", title: "只读侦察测试", goal: "尝试只读角色执行 run", scope: outsideDir, role: "scout", envId: "local" });
    await waitFor(async () => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[t2.id]?.status === "failed", 15_000);
    expect(readOnlyToolError).toContain("只读");
  }, 30_000);

  it.skipIf(process.platform !== "darwin")("escalates risky Worker host action to card and settles on chat approval or card denial", async () => {
    const outsideDir = useTempDir("kulo-outside-settle-");
    const markerSettled = path.join(outsideDir, "settled-by-chat.txt");
    let capturedRequestId = "";

    const settleHub = (await createHubFixture({
      prefix: "kulo-host-settle-", provider: "host-settle-test", modelId: "host-model", enableLocalEnv: true,
      worker: hostActionWorker({
        summary: "高风险清理操作", commands: [`echo chat-ok > ${JSON.stringify(markerSettled)}`],
        cwd: outsideDir, resumeMatch: "已批准", resumeSummary: "Completed after chat settlement.",
      }),
      orchestrator: (tctx) => {
        const text = lastUserText(tctx);
        const decided = toolResults(tctx, "kulo_host_action_decide").length > 0;
        if (text.includes("[KULO_HOST_ACTION_REQUEST]")) {
          capturedRequestId = /Request ID:\s*(\S+)/.exec(text)![1]!;
          return decided
            ? textTurn("这项操作有一定风险，请在卡片确认或直接回复我。")
            : toolTurn("kulo_host_action_decide", { request_id: capturedRequestId, decision: "ask_user", reason: "涉及外部目录写入" });
        }
        if (text.includes("允许执行吧")) {
          return decided
            ? textTurn("好的，已替你执行并恢复任务。")
            : toolTurn("kulo_host_action_decide", { request_id: capturedRequestId, decision: "approve" });
        }
        return textTurn("任务已完成。");
      },
    })).hub;

    const ticket = await settleHub.dispatchTicket({ commandId: "host-escalate-1", title: "风险清理任务", goal: "测试升级弹卡与对话收口", scope: outsideDir, role: "coder", envId: "local" });
    const waiting = await waitFor(async () => {
      const t = (await settleHub.harness.snapshot(KuloStateDoc, ctx))?.tickets[ticket.id];
      return t?.status === "waiting" && t.waiting?.cardId ? t.waiting : undefined;
    }, 15_000);
    expect(waiting.reason).toBe("user");
    expect(waiting.options?.map((o) => o.label)).toEqual(["允许", "拒绝"]);
    expect(fs.existsSync(markerSettled)).toBe(false);
    expect((await settleHub.uiCards.get(waiting.cardId!))?.status).toBe("ready");

    await (await settleHub.sendUserMessage("允许执行吧")).wait(ctx);
    await waitFor(async () => fs.existsSync(markerSettled) && (await settleHub.harness.snapshot(KuloStateDoc, ctx))?.tickets[ticket.id]?.status === "ready", 15_000);
    const settledCard = await settleHub.uiCards.get(waiting.cardId!);
    expect(settledCard?.status).toBe("submitted");
    expect(settledCard?.resultSummary).toBe("已通过对话允许");

    const denyDir = useTempDir("kulo-outside-deny-");
    const markerDenied = path.join(denyDir, "must-not-exist.txt");
    let workerSawDenial = false;
    const denyHub = (await createHubFixture({
      prefix: "kulo-host-deny-", provider: "host-deny-test", modelId: "host-model", enableLocalEnv: true,
      worker: hostActionWorker({
        summary: "清理测试文件", commands: [`echo bad > ${JSON.stringify(markerDenied)}`],
        cwd: denyDir, resumeMatch: "用户拒绝了", resumeSummary: "User rejected host maintenance.",
        onResumed: () => { workerSawDenial = true; },
      }),
      orchestrator: (tctx) => {
        const text = lastUserText(tctx);
        if (text.includes("[KULO_HOST_ACTION_REQUEST]") && toolResults(tctx, "kulo_host_action_decide").length === 0) {
          return toolTurn("kulo_host_action_decide", { request_id: /Request ID:\s*(\S+)/.exec(text)![1]!, decision: "ask_user", reason: "请确认是否清理" });
        }
        return textTurn("已了解。");
      },
    })).hub;

    const denyTicket = await denyHub.dispatchTicket({ commandId: "host-deny-1", title: "取消测试", goal: "测试用户拒绝本机操作", scope: denyDir, role: "coder", envId: "local" });
    const denyCardId = await waitFor(async () => {
      const t = (await denyHub.harness.snapshot(KuloStateDoc, ctx))?.tickets[denyTicket.id];
      return t?.status === "waiting" && t.waiting?.reason === "user" ? t.waiting.cardId : undefined;
    }, 15_000);
    const denyCard = await denyHub.uiCards.get(denyCardId);
    const cancelAction = denyCard!.actions.find((a) => a.label === "拒绝");
    expect(cancelAction).toBeTruthy();
    await denyHub.submitUiAction({ cardId: denyCard!.cardId, revision: denyCard!.revision, actionId: cancelAction!.id, values: {}, commandId: "deny-host-1" });
    await waitFor(async () => (await denyHub.harness.snapshot(KuloStateDoc, ctx))?.tickets[denyTicket.id]?.status === "ready", 15_000);
    expect(workerSawDenial).toBe(true);
    expect(fs.existsSync(markerDenied)).toBe(false);
  }, 45_000);

  it("enforces durable markDispatched -> markOutcome and abortSignal forwarding in executeApprovedHostAction", async () => {
    const baseRecord: PendingActionConfirmation = {
      id: "confirm-ha-1", fingerprint: "fp-1", status: "approved", effect: "none", actionMap: {}, createdAt: 1, updatedAt: 1,
      payload: { kind: "host_action", ticketId: "T-0099", envId: "local", envName: "Local Mac", summary: "重启服务", commands: ["echo ok"] },
    };
    const runApproved = (opts: {
      markDispatched: (id: string) => Promise<boolean>;
      markOutcome?: (id: string, outcome: string) => Promise<boolean>;
      requestHostAction: (envId: string, req: unknown, signal?: AbortSignal) => Promise<unknown>;
      recordOutwardAction?: (tid: string, summary: string) => Promise<void>;
      signal?: AbortSignal;
    }) => executeApprovedHostAction(
      {
        actionConfirmations: { markDispatched: opts.markDispatched, markOutcome: opts.markOutcome ?? (async () => true) },
        envManager: { requestHostAction: opts.requestHostAction as never },
        redact: (s) => s,
        recordOutwardAction: opts.recordOutwardAction ?? (async () => {}),
      },
      baseRecord,
      { actorLabel: "用户", ...(opts.signal ? { context: { ...ctx, abortSignal: opts.signal } } : {}) },
    );

    const events: string[] = [];
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const okRes = await runApproved({
      signal: controller.signal,
      markDispatched: async (id) => {
        events.push(`dispatched:${id}`);
        return true;
      },
      markOutcome: async (id, o) => {
        events.push(`outcome:${id}:${o}`);
        return true;
      },
      recordOutwardAction: async (tid, s) => {
        events.push(`outward:${tid}:${s}`);
      },
      requestHostAction: async (_e, _r, sig) => {
        seenSignal = sig;
        events.push("exec");
        return { ok: true, kind: "run", steps: [] };
      },
    });
    expect(okRes.status).toBe("executed");
    expect(seenSignal).toBe(controller.signal);
    expect(events).toEqual(["dispatched:confirm-ha-1", "outward:T-0099:host_action:重启服务", "exec", "outcome:confirm-ha-1:confirmed"]);

    const dupExec = vi.fn();
    expect((await runApproved({ markDispatched: async () => false, requestHostAction: dupExec })).status).toBe("already_dispatched");
    expect(dupExec).not.toHaveBeenCalled();

    const outcomes: string[] = [];
    const failRes = await runApproved({
      markDispatched: async () => true,
      markOutcome: async (_id, o) => {
        outcomes.push(o);
        return true;
      },
      requestHostAction: async () => { throw new Error("socket reset"); },
    });
    expect(failRes.status).toBe("failed");
    expect(outcomes).toEqual(["unknown"]);
  });

  it("enforces six-tier host-action routing: explicit, project lock, multi-turn context, sender computer, offline guard, and phone fallback", () => {
    const hubEnv = makeEnvDescriptor({ id: "local", name: "MacMini", rootDir: "/hub", platform: "darwin", arch: "arm64", capabilities: ["fs", "bash", "host-actions"] });
    const mbOnline = makeEnvDescriptor({ id: "macbook", name: "MacBook", kind: "reverse-ws", rootDir: "/mb", platform: "darwin", arch: "arm64", capabilities: ["fs", "bash", "host-actions"] });
    const mbOffline: EnvNodeDescriptor = { ...mbOnline, online: false };
    const phoneEnv = makeEnvDescriptor({ id: "pixel", name: "K90Ultra", kind: "reverse-ws", rootDir: "", platform: "android", arch: "arm64", executionKind: "native-device", capabilities: ["android-native-v1"] });
    const resolve = (envs: EnvNodeDescriptor[], overrides: Partial<Parameters<typeof resolveHostActionTargetEnv>[0]>) =>
      resolveHostActionTargetEnv({ envs, getEnvDescriptor: (id) => envs.find((e) => e.id === id), localEnvId: "local", pickDefaultEnvId: () => "local", ...overrides });

    const cases: Array<[EnvNodeDescriptor[], Partial<Parameters<typeof resolveHostActionTargetEnv>[0]>, Record<string, unknown>]> = [
      [[hubEnv, mbOnline], { requestedEnvId: "local", sourceDeviceId: "macbook", currentText: "检查主机上的服务" }, { ok: true, envId: "local" }],
      [[hubEnv, mbOnline], { projectDeviceId: "macbook", sourceDeviceId: "local", currentText: "检查进程" }, { ok: true, envId: "macbook" }],
      [[hubEnv, mbOnline], { projectDeviceId: "macbook", sourceDeviceId: "local", currentText: "检查 MacMini 上的进程" }, { ok: false }],
      [[hubEnv, mbOnline, phoneEnv], { sourceDeviceId: "pixel", currentText: "再看下内存占用", priorUserTurns: [{ text: "帮我查一下 MacBook 上的 Node 进程", sourceDeviceId: "pixel" }] }, { ok: true, envId: "macbook" }],
      [[hubEnv, mbOffline, phoneEnv], { sourceDeviceId: "pixel", currentText: "再看下内存占用", priorUserTurns: [{ text: "帮我查一下 MacBook 上的 Node 进程", sourceDeviceId: "pixel" }] }, { ok: false, message: expect.stringContaining("当前离线") }],
      [[hubEnv, mbOnline], { sourceDeviceId: "macbook", currentText: "查一下本机端口占用" }, { ok: true, envId: "macbook" }],
      [[hubEnv, mbOffline], { sourceDeviceId: "macbook", currentText: "查一下本机端口占用" }, { ok: false, message: expect.stringContaining("执行通道离线") }],
      [[hubEnv, mbOnline, phoneEnv], { sourceDeviceId: "pixel", currentText: "查一下后台服务运行状态" }, { ok: true, envId: "local", routedToHubFallback: true }],
    ];
    for (const [envs, overrides, expected] of cases) expect(resolve(envs, overrides)).toMatchObject(expected);
  });
});
