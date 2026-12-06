import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import {
  BOOT_GATE_FILENAME, CRASH_LOOP_WINDOW_MS, KuloStateDoc, RESTART_GATE_CONTINUE_OPTION_ID,
  RESTART_GATE_WAIT_TOKEN_PREFIX, evaluateTicketRestartAutoResume, isDeclaredReadOnlyTool,
  recordBootStart, recordGracefulShutdown, resolveBootGateLocalNodeId,
  type KuloHub, type KuloHubConfigOverrides,
} from "@kulo/hub";
import { isSafeSyncRelativePath, TIER3_FIXED_FILES } from "../packages/hub/src/cluster-sync-paths.js";
import { hasFailoverTrustGuard } from "../packages/hub/src/hub-kernel-ports.js";
import { appendTicketOutwardAction } from "../packages/hub/src/task-recovery.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import {
  createScriptedModels, isOrchestratorContext, reportTurn, textTurn, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const j = path.join;
const td = () => useTempDir("kulo-rg-");
const rj = (p: string) => JSON.parse(fs.readFileSync(p, "utf8"));
const wj = (p: string, v: unknown) => fs.writeFileSync(p, JSON.stringify(v));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
afterEach(() => vi.restoreAllMocks());

const makeTicket = (over: Partial<TicketRecord> = {}): TicketRecord => ({
  id: "T-0001", commandId: "cmd-1", title: "测试工单", goal: "检查文件状态", scope: "/tmp/project",
  role: "scout", status: "running", envId: "local", workspaceDir: "/tmp/project", readOnly: true,
  workerConversationId: 2, runEpoch: 1, createdAt: 1_000, updatedAt: 1_000, ...over,
});

const makeCfg = (root: string, over: KuloHubConfigOverrides = {}): KuloHubConfigOverrides => ({
  stateDir: j(root, "hub-state"), localEnvRoot: j(root, "local-runtime"),
  identityDir: j(root, "private-identity"), authToken: HUB_TEST_ADMIN_TOKEN,
  maxConcurrentWorkers: 2, watchdogMinutes: 0, memory: { enabled: false } as KuloHubConfigOverrides["memory"],
  model: { baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-completions", defaultModel: "gpt-4o", thinkingLevel: "off" },
  ...over,
});

async function openHub(config: KuloHubConfigOverrides, respond: ScriptedFn): Promise<KuloHub> {
  const { models } = createScriptedModels({ modelId: "gpt-4o", respond });
  const hub = await openTestHub({ config, models });
  registerCleanup(() => hub.close().catch(() => {}));
  return hub;
}

const waitAbort = (sig?: AbortSignal) => new Promise<void>((res) => {
  if (sig?.aborted) res();
  else sig?.addEventListener("abort", () => res(), { once: true });
});

type TicketSpec = {
  commandId: string;
  title: string;
  role: string;
  readOnly: boolean;
};

async function dispatchAndClose(
  cfg: KuloHubConfigOverrides,
  spec: TicketSpec,
  mutate?: (hub: KuloHub, id: string) => Promise<void>,
): Promise<string> {
  let started!: () => void;
  const ready = new Promise<void>((r) => (started = r));
  const hub = await openHub(cfg, async (req, call) => {
    if (isOrchestratorContext(req)) return textTurn("ok");
    started();
    await waitAbort(call.options?.signal);
    return textTurn("aborted");
  });
  const card = await hub.dispatchTicket({ ...spec, goal: spec.title, scope: "工作区" });
  await ready;
  if (mutate) await mutate(hub, card.id);
  await hub.close();
  return card.id;
}

const waitTicket = (hub: KuloHub, id: string, pred: (t: TicketRecord) => boolean) =>
  waitFor(async () => {
    const t = (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];
    return t && pred(t) ? t : false;
  }, 10_000);

const isWait = (t: TicketRecord) => t.status === "waiting" && !t.cleanupPending;

describe("boot-gate persistence and read-only auto-resume proof", () => {
  it("persists graceful markers, rejects cross-node copies/symlinks, and enforces crash-loop window", () => {
    expect([isSafeSyncRelativePath(BOOT_GATE_FILENAME), (TIER3_FIXED_FILES as readonly string[]).includes(BOOT_GATE_FILENAME)])
      .toEqual([false, false]);
    const dir = td();
    const t0 = 1_700_000_000_000;
    const readGate = (d: string) => rj(j(d, BOOT_GATE_FILENAME));
    const b1 = recordBootStart(dir, "node-a", t0);
    expect(b1).toMatchObject({ wasGracefulRestart: false, crashLoopTripped: false, recentUnexpectedBoots: [] });
    recordGracefulShutdown(dir, "node-a", b1.bootId, t0 + 1_000);
    expect(readGate(dir)).toMatchObject({ kind: "graceful", localNodeId: "node-a", bootId: b1.bootId });
    const b2 = recordBootStart(dir, "node-a", t0 + 2_000);
    expect(b2).toMatchObject({ wasGracefulRestart: true, crashLoopTripped: false });
    expect(b2.bootId).not.toBe(b1.bootId);
    expect(readGate(dir)).toMatchObject({ kind: "running", localNodeId: "node-a", bootId: b2.bootId });
    expect(recordBootStart(dir, "node-a", t0 + 3_000)).toMatchObject({
      wasGracefulRestart: false, crashLoopTripped: false, recentUnexpectedBoots: [t0 + 3_000],
    });
    const standby = td();
    recordGracefulShutdown(dir, "node-primary-1", b2.bootId, t0 + 3_500);
    fs.copyFileSync(j(dir, BOOT_GATE_FILENAME), j(standby, BOOT_GATE_FILENAME));
    expect(recordBootStart(standby, "node-standby-2", t0 + 4_000)).toMatchObject({
      wasGracefulRestart: false, localNodeId: "node-standby-2", crashLoopTripped: false,
    });
    wj(j(standby, "devices.json"), { version: 1, hubId: "h1", enabled: true, localNodeId: "node-standby-2", devices: [] });
    expect([resolveBootGateLocalNodeId(standby), resolveBootGateLocalNodeId(standby, "node-explicit")])
      .toEqual(["node-standby-2", "node-explicit"]);
    const loop = td();
    recordBootStart(loop, "node-a", t0);
    expect(recordBootStart(loop, "node-a", t0 + 10_000)).toMatchObject({ wasGracefulRestart: false, crashLoopTripped: false });
    const u2 = recordBootStart(loop, "node-a", t0 + 60_000);
    expect(u2).toMatchObject({ wasGracefulRestart: false, crashLoopTripped: true });
    expect(u2.recentUnexpectedBoots).toHaveLength(2);
    const u3 = recordBootStart(loop, "node-a", t0 + 60_000 + CRASH_LOOP_WINDOW_MS + 1_000);
    expect([u3.crashLoopTripped, u3.recentUnexpectedBoots.length]).toEqual([false, 1]);
    const out = j(td(), "fake.json");
    wj(out, { version: 1, kind: "graceful", localNodeId: "node-a", bootId: "b", at: t0 });
    fs.rmSync(j(loop, BOOT_GATE_FILENAME), { force: true });
    fs.symlinkSync(out, j(loop, BOOT_GATE_FILENAME));
    expect(recordBootStart(loop, "node-a", t0 + 60_000 + CRASH_LOOP_WINDOW_MS + 5_000).wasGracefulRestart).toBe(false);
  });

  it("enforces read-only tool whitelist and fails closed on every negative condition", () => {
    const base = {
      ticket: makeTicket(), oldEpoch: 1, wasGracefulRestart: true, bootWasFailover: false, crashLoopTripped: false,
      executedTools: ["read", "web_search", "kulo_skill_read"] as readonly string[], historyVerified: true, hasActiveSubagents: false,
    };
    expect(evaluateTicketRestartAutoResume(base)).toMatchObject({ action: "auto_resume", reasons: [] });
    for (const ro of ["read", "web_fetch"]) expect(isDeclaredReadOnlyTool(ro)).toBe(true);
    const unsafe = ["write", "edit", "bash", "kulo_browser", "kulo_desktop", "kulo_connection_use", "kulo_subagent"];
    for (const t of unsafe) expect(isDeclaredReadOnlyTool(t)).toBe(false);
    const negatives: Array<[Partial<typeof base>, string]> = [
      [{ bootWasFailover: true }, "failover"], [{ crashLoopTripped: true }, "crash_loop"],
      [{ wasGracefulRestart: false }, "unexpected_restart"], [{ ticket: makeTicket({ readOnly: false }) }, "not_read_only"],
      [{ ticket: makeTicket({ deviceStateTouched: true }) }, "device_state_touched"],
      [{ ticket: makeTicket({ outwardActions: [{ runEpoch: 1, kind: "connection", label: "http:POST api/send", at: 100 }] }) }, "outward_actions"],
      [{ executedTools: undefined }, "unverified_history"], [{ hasActiveSubagents: true }, "active_subagents"],
      ...unsafe.map((t): [Partial<typeof base>, string] => [{ executedTools: ["read", t] }, "non_read_only_tools"]),
    ];
    for (const [patch, reason] of negatives) {
      expect(evaluateTicketRestartAutoResume({ ...base, ...patch })).toMatchObject({
        action: "require_user_review", reasons: expect.arrayContaining([reason]),
      });
    }
  });
});

describe("Hub restart auto-resume safety gate integration", () => {
  it("auto-resumes pure read-only tickets and blocks failover, outwardActions, and cross-node copies", async () => {
    const posCfg = makeCfg(td());
    const posId = await dispatchAndClose(posCfg, { commandId: "rg-pos", title: "只读检查", role: "scout", readOnly: true });
    let posOut = 0;
    const posHub = await openHub(posCfg, async (req) => {
      if (isOrchestratorContext(req)) return textTurn("ok");
      posOut += 1;
      return reportTurn("自动完成");
    });
    expect(posHub.bootGate).toMatchObject({ wasGracefulRestart: true, bootWasFailover: false, crashLoopTripped: false });
    await waitTicket(posHub, posId, (t) => t.status === "ready");
    expect(posOut).toBe(1);
    const verifyBlocked = async (cfg: KuloHubConfigOverrides, id: string, checkBoot: (h: KuloHub) => void) => {
      let calls = 0;
      const hub = await openHub(cfg, async () => {
        calls += 1;
        return textTurn("NO");
      });
      checkBoot(hub);
      const t = await waitTicket(hub, id, isWait);
      await pause(200);
      expect(calls).toBe(0);
      expect(t).toMatchObject({ status: "waiting", cleanupPending: false, waiting: { reason: "user" } });
      return t;
    };
    const fCfg = makeCfg(td());
    const fId = await dispatchAndClose(fCfg, { commandId: "rg-c1", title: "热备只读", role: "scout", readOnly: true });
    wj(j(fCfg.stateDir!, "failover-trust-guard.json"), { reason: "failover", promotedAt: Date.now() });
    expect(hasFailoverTrustGuard(fCfg.stateDir!)).toBe(true);
    const ft = await verifyBlocked(fCfg, fId, (h) => {
      expect([hasFailoverTrustGuard(fCfg.stateDir!), h.bootGate.bootWasFailover]).toEqual([false, true]);
    });
    expect(ft.waiting?.detail).toContain("故障接管");
    const oCfg = makeCfg(td());
    let oldEpoch = 0;
    const oId = await dispatchAndClose(oCfg, { commandId: "rg-c2", title: "外部动作", role: "scout", readOnly: true }, async (h, tid) =>
      h.harness.commit(async (tx) => {
        const t = (await tx.doc(KuloStateDoc)).tickets[tid]!;
        oldEpoch = t.runEpoch;
        appendTicketOutwardAction(t, { runEpoch: oldEpoch, kind: "connection", label: "http:POST webhook/dispatch", at: Date.now() });
      }, ctx),
    );
    const ot = await verifyBlocked(oCfg, oId, (h) => expect(h.bootGate.wasGracefulRestart).toBe(true));
    expect(ot.runEpoch).toBeGreaterThan(oldEpoch);
    expect(ot.waiting?.waitToken).toBe(`${RESTART_GATE_WAIT_TOKEN_PREFIX}${oldEpoch}`);
    expect(ot.waiting?.detail).toContain("http:POST webhook/dispatch");
    const nRoot = td();
    const pCfg = makeCfg(nRoot, { localEnvId: "node-primary-alpha" });
    const nId = await dispatchAndClose(pCfg, { commandId: "rg-c4", title: "跨节点", role: "scout", readOnly: true }, async (h, tid) =>
      h.harness.commit(async (tx) => {
        (await tx.doc(KuloStateDoc)).tickets[tid]!.envId = "node-standby-beta";
      }, ctx),
    );
    expect(rj(j(pCfg.stateDir!, BOOT_GATE_FILENAME))).toMatchObject({ kind: "graceful", localNodeId: "node-primary-alpha" });
    await verifyBlocked(makeCfg(nRoot, { localEnvId: "node-standby-beta" }), nId, (h) =>
      expect(h.bootGate).toMatchObject({ localNodeId: "node-standby-beta", wasGracefulRestart: false }),
    );
  });

  it("blocks writable/browser tickets and deduplicates concurrent Continue clicks", async () => {
    const cfg = makeCfg(td());
    const seen = new Set<string>();
    let both!: () => void;
    const ready = new Promise<void>((r) => (both = r));
    let hub = await openHub(cfg, async (req, call) => {
      if (isOrchestratorContext(req)) return textTurn("ok");
      const text = JSON.stringify(req.messages);
      if (text.includes("写任务工单")) seen.add("w");
      if (text.includes("浏览器工单")) seen.add("b");
      if (seen.size === 2) both();
      await waitAbort(call.options?.signal);
      return textTurn("aborted");
    });
    const wCard = await hub.dispatchTicket({ commandId: "rg-w", title: "写任务工单", goal: "改代码", scope: "工作区", role: "coder", readOnly: false });
    const bCard = await hub.dispatchTicket({ commandId: "rg-b", title: "浏览器工单", goal: "浏览器", scope: "工作区", role: "scout", readOnly: true });
    await ready;
    const convId = (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[bCard.id]!.workerConversationId as ConversationId;
    await hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets[bCard.id]!.deviceStateTouched = true;
      await tx.appendEntry(AssistantEntry, convId, { model: [toolTurn("kulo_browser", { action: "click", ref: "@e1" })] });
    }, ctx);
    await hub.close();
    let workerCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    registerCleanup(() => release());
    hub = await openHub(cfg, async (req) => {
      if (isOrchestratorContext(req)) return textTurn("ok");
      workerCalls += 1;
      await gate;
      return reportTurn("幂等继续完成");
    });
    expect(hub.bootGate.wasGracefulRestart).toBe(true);
    const [w, b] = await Promise.all([waitTicket(hub, wCard.id, isWait), waitTicket(hub, bCard.id, isWait)]);
    await pause(200);
    expect([workerCalls, b.waiting?.reason]).toEqual([0, "user"]);
    expect(b.waiting?.detail).toContain("浏览器");
    expect(w.waiting?.waitToken?.startsWith(RESTART_GATE_WAIT_TOKEN_PREFIX)).toBe(true);
    const opt = w.waiting?.options?.find((o) => o.id === RESTART_GATE_CONTINUE_OPTION_ID);
    expect(opt).toBeDefined();
    const steer = (commandId: string) =>
      hub.deliverClientMessage({ type: "ticket.steer", ticketId: wCard.id, commandId, text: opt!.value!, decisionOptionId: RESTART_GATE_CONTINUE_OPTION_ID });
    await Promise.all([steer("c-1"), steer("c-1"), steer("c-2")]);
    await waitFor(() => workerCalls === 1, 10_000);
    await steer("c-3");
    release();
    await waitTicket(hub, wCard.id, (t) => t.status === "ready");
    await pause(150);
    expect(workerCalls).toBe(1);
  });

  it("trips crash-loop fuse on main conversation, redacts sentinel secrets, and preserves externalExecution", async () => {
    const cfg = makeCfg(td());
    let started!: () => void;
    const runStarted = new Promise<void>((r) => (started = r));
    let hub = await openHub(cfg, async (_req, call) => {
      started();
      await waitAbort(call.options?.signal);
      return textTurn("interrupted");
    });
    void hub.sendUserMessage("请帮我分析日志", { requestId: "crash-loop-turn" });
    await runStarted;
    expect((await hub.harness.snapshot(LiveDoc, hub.rootConversation.id, ctx))?.run).toBeDefined();
    const openaiSecret = "sk-test-sentinel-1234567890abcdefghijklmnop";
    const vaultSecret = "kulo-vault-sentinel-secret-9988776655";
    await hub.connectionManager.save({ kind: "api-key", name: "SentinelAPI", url: "https://api.example.com", authType: "bearer", secrets: { apiKey: vaultSecret } });
    const dirty = makeTicket({
      id: "T-SENTINEL",
      outwardActions: [{ runEpoch: 1, kind: "connection", label: `http:POST api/send key=${openaiSecret} tok=${vaultSecret}`, at: Date.now() }],
    });
    const dec = evaluateTicketRestartAutoResume({
      ticket: dirty, oldEpoch: 1, wasGracefulRestart: true, bootWasFailover: false, crashLoopTripped: false,
      executedTools: ["read"], historyVerified: true, redact: (t) => hub.connectionManager.redact(t),
    });
    expect(dec.action).toBe("require_user_review");
    expect(dec.waitingDetail).not.toContain(openaiSecret);
    expect(dec.waitingDetail).not.toContain(vaultSecret);
    await expect(hub.harness.commit(async (tx) => {
      const state = await tx.doc(KuloStateDoc);
      state.tickets["T-SENTINEL"] = {
        ...dirty, outwardActions: [], status: "waiting",
        waiting: {
          reason: "user", since: Date.now(), detail: dec.waitingDetail,
          waitToken: dec.action === "require_user_review" ? dec.waitToken : undefined,
          options: dec.action === "require_user_review" ? dec.waitingOptions : undefined,
        },
      };
      state.tickets["T-EXT-1"] = makeTicket({
        id: "T-EXT-1", status: "running", readOnly: false, runEpoch: 3,
        externalExecution: {
          binding: { kind: "codex", envId: "local", capabilities: { resume: true, streaming: true } },
          instructions: "check repo", runId: "kulo:external:T-EXT-1:3", sessionId: "sess-ext-1", allowSubagents: false,
        },
      });
    }, ctx)).resolves.toBeUndefined();
    expect((await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets["T-SENTINEL"]?.waiting?.detail).toBe(dec.waitingDetail);
    await hub.close();
    const now = Date.now();
    wj(j(cfg.stateDir!, BOOT_GATE_FILENAME), {
      version: 1, kind: "running", localNodeId: "local", bootId: "crashed-1",
      startedAt: now - 30_000, at: now - 30_000, recentUnexpectedBoots: [now - 30_000],
    });
    let outbound = 0;
    hub = await openHub(cfg, async () => {
      outbound += 1;
      return textTurn("手动重试后恢复");
    });
    expect(hub.bootGate).toMatchObject({ wasGracefulRestart: false, crashLoopTripped: true });
    expect(hub.bootGate.recentUnexpectedBoots).toHaveLength(2);
    await pause(200);
    expect(outbound).toBe(0);
    const live = await hub.harness.snapshot(LiveDoc, hub.rootConversation.id, ctx);
    expect([live?.run, live?.runFailure?.reason]).toEqual([undefined, "aborted"]);
    const after = (await hub.harness.snapshot(KuloStateDoc, ctx))!;
    expect(after.tickets["T-EXT-1"]).toMatchObject({ status: "running", runEpoch: 3 });
    expect(after.tickets["T-EXT-1"]?.waiting).toBeUndefined();
    expect(after.slots.holders).toContain("T-EXT-1");
    expect((await hub.retryTurn("root", "manual-retry")).retried).toBe(true);
    await hub.rootConversation.waitForIdle(ctx);
    expect(outbound).toBe(1);
  });
});
