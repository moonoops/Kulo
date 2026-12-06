import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import type { KuloHub } from "@kulo/hub";
import type { KuloHubConfigOverrides } from "../packages/hub/src/config.js";
import { BOOT_GATE_FILENAME as BG_FILE, CRASH_LOOP_WINDOW_MS as CL_WIN, RESTART_GATE_CONTINUE_OPTION_ID as CONT_ID, RESTART_GATE_WAIT_TOKEN_PREFIX as WAIT_PFX, evaluateTicketRestartAutoResume as evalResume, isDeclaredReadOnlyTool as isRoTool, recordBootStart, recordGracefulShutdown, resolveBootGateLocalNodeId as resolveNodeId } from "../packages/hub/src/restart-gate.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { isSafeSyncRelativePath, TIER3_FIXED_FILES } from "../packages/hub/src/cluster-sync-extras.js";
import { hasFailoverTrustGuard } from "../packages/hub/src/hub-kernel-ports.js";
import { appendTicketOutwardAction } from "../packages/hub/src/task-recovery.js";
import {
  createHubFixture, isOrchestratorContext as isOrch, reportTurn, textTurn, toolTurn,
  waitForTicketStatus as waitStatus, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { createDeferred, createGate, readJson, useTempDir, waitFor, writeJson } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const j = path.join;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
afterEach(() => vi.restoreAllMocks());

const mkTicket = (over: Partial<TicketRecord> = {}): TicketRecord => ({
  id: "T-0001", commandId: "c1", title: "T", goal: "g", scope: "/tmp/p",
  role: "scout", status: "running", envId: "local", workspaceDir: "/tmp/p", readOnly: true,
  workerConversationId: 2, runEpoch: 1, createdAt: 1_000, updatedAt: 1_000, ...over,
});
const openHub = (root: string, respond: ScriptedFn, over: KuloHubConfigOverrides = {}) =>
  createHubFixture({
    modelId: "gpt-4o", enableLocalEnv: true, respond,
    config: { stateDir: j(root, "s"), localEnvRoot: j(root, "w"), identityDir: j(root, "i"), maxConcurrentWorkers: 2, ...over },
  });
const waitAbort = (sig?: AbortSignal) => new Promise<void>((r) =>
  (sig?.aborted ? r() : sig?.addEventListener("abort", () => r(), { once: true })),
);
const stateOf = async (hub: KuloHub) => (await hub.harness.snapshot(KuloStateDoc, ctx))!;
const waitWait = (hub: KuloHub, id: string) => waitStatus(hub, id, "waiting", { timeoutMs: 10_000, requireClean: true });
const bgFlags = (b: { wasGracefulRestart: boolean; crashLoopTripped: boolean; recentUnexpectedBoots: readonly number[] }) =>
  [b.wasGracefulRestart, b.crashLoopTripped, b.recentUnexpectedBoots.length];

async function dispatchAndClose(
  root: string, commandId: string,
  opts: { over?: KuloHubConfigOverrides; mutate?: (hub: KuloHub, id: string) => Promise<void> } = {},
) {
  const started = createDeferred();
  const fx = await openHub(root, async (req, call) => {
    if (isOrch(req)) return textTurn("ok");
    started.resolve();
    await waitAbort(call.options?.signal);
    return textTurn("aborted");
  }, opts.over);
  const card = await fx.hub.dispatchTicket({ commandId, title: commandId, goal: "g", scope: "ws", role: "scout", readOnly: true });
  await started.promise;
  if (opts.mutate) await opts.mutate(fx.hub, card.id);
  await fx.close();
  return card.id;
}

describe("boot-gate persistence & read-only auto-resume proof", () => {
  it("persists graceful markers, rejects cross-node/symlinks & enforces crash-loop", () => {
    expect([isSafeSyncRelativePath(BG_FILE), (TIER3_FIXED_FILES as readonly string[]).includes(BG_FILE)])
      .toEqual([false, false]);
    const [dir, standby, loop] = [useTempDir(), useTempDir(), useTempDir()];
    const t0 = 1_700_000_000_000;
    const gp = (d: string) => j(d, BG_FILE);
    const boot = (d: string, dt: number, node = "node-a") => recordBootStart(d, node, t0 + dt);

    const b1 = boot(dir, 0);
    expect(bgFlags(b1)).toEqual([false, false, 0]);
    recordGracefulShutdown(dir, "node-a", b1.bootId, t0 + 1_000);
    expect(readJson(gp(dir))).toMatchObject({ kind: "graceful", localNodeId: "node-a", bootId: b1.bootId });
    const b2 = boot(dir, 2_000);
    expect([bgFlags(b2), b2.bootId !== b1.bootId]).toEqual([[true, false, 0], true]);
    expect(readJson(gp(dir))).toMatchObject({ kind: "running", localNodeId: "node-a", bootId: b2.bootId });
    const b3 = boot(dir, 3_000);
    expect([b3.wasGracefulRestart, b3.crashLoopTripped, b3.recentUnexpectedBoots]).toEqual([false, false, [t0 + 3_000]]);

    recordGracefulShutdown(dir, "node-p1", b2.bootId, t0 + 3_500);
    fs.copyFileSync(gp(dir), gp(standby));
    const sb = boot(standby, 4_000, "node-s2");
    expect([sb.wasGracefulRestart, sb.localNodeId, sb.crashLoopTripped]).toEqual([false, "node-s2", false]);
    writeJson(j(standby, "devices.json"), { version: 1, hubId: "h1", enabled: true, localNodeId: "node-s2", devices: [] });
    expect([resolveNodeId(standby), resolveNodeId(standby, "explicit")]).toEqual(["node-s2", "explicit"]);

    boot(loop, 0);
    const [u1, u2, u3] = [boot(loop, 10_000), boot(loop, 60_000), boot(loop, 60_000 + CL_WIN + 1_000)];
    expect([bgFlags(u1), bgFlags(u2), bgFlags(u3)]).toEqual([[false, false, 1], [false, true, 2], [false, false, 1]]);

    const out = j(useTempDir(), "fake.json");
    writeJson(out, { version: 1, kind: "graceful", localNodeId: "node-a", bootId: "b", at: t0 });
    fs.rmSync(gp(loop), { force: true });
    fs.symlinkSync(out, gp(loop));
    expect(boot(loop, 60_000 + CL_WIN + 5_000).wasGracefulRestart).toBe(false);
  });

  it("enforces read-only whitelist & fails closed on every negative condition", () => {
    const base = {
      ticket: mkTicket(), oldEpoch: 1, wasGracefulRestart: true, bootWasFailover: false,
      crashLoopTripped: false, executedTools: ["read", "web_search", "kulo_skill_read"] as readonly string[],
      historyVerified: true, hasActiveSubagents: false,
    };
    expect(evalResume(base)).toMatchObject({ action: "auto_resume", reasons: [] });
    for (const ro of ["read", "web_fetch"]) expect(isRoTool(ro)).toBe(true);
    const unsafe = ["write", "edit", "bash", "kulo_browser", "kulo_desktop", "kulo_connection_use", "kulo_subagent"];
    for (const t of unsafe) expect(isRoTool(t)).toBe(false);
    const negs: Array<[Partial<typeof base>, string]> = [
      [{ bootWasFailover: true }, "failover"],
      [{ crashLoopTripped: true }, "crash_loop"],
      [{ wasGracefulRestart: false }, "unexpected_restart"],
      [{ ticket: mkTicket({ readOnly: false }) }, "not_read_only"],
      [{ ticket: mkTicket({ deviceStateTouched: true }) }, "device_state_touched"],
      [{ ticket: mkTicket({ outwardActions: [{ runEpoch: 1, kind: "connection", label: "POST", at: 1 }] }) }, "outward_actions"],
      [{ executedTools: undefined }, "unverified_history"],
      [{ hasActiveSubagents: true }, "active_subagents"],
      ...unsafe.map((t): [Partial<typeof base>, string] => [{ executedTools: ["read", t] }, "non_read_only_tools"]),
    ];
    for (const [patch, reason] of negs) {
      expect(evalResume({ ...base, ...patch })).toMatchObject({ action: "require_user_review", reasons: expect.arrayContaining([reason]) });
    }
  });
});

describe("Hub restart auto-resume gate integration", () => {
  it("auto-resumes read-only tickets & blocks failover, outwardActions & cross-node", async () => {
    const posRoot = useTempDir();
    const posId = await dispatchAndClose(posRoot, "rg-pos");
    let posOut = 0;
    const { hub: posHub } = await openHub(posRoot, async (req) => {
      if (isOrch(req)) return textTurn("ok");
      posOut += 1;
      return reportTurn("done");
    });
    expect([posHub.bootGate.wasGracefulRestart, posHub.bootGate.bootWasFailover, posHub.bootGate.crashLoopTripped])
      .toEqual([true, false, false]);
    await waitStatus(posHub, posId, "ready", { timeoutMs: 10_000 });
    expect(posOut).toBe(1);

    const verifyBlocked = async (root: string, id: string, checkBoot: (h: KuloHub) => void, over?: KuloHubConfigOverrides) => {
      let calls = 0;
      const { hub } = await openHub(root, async () => ((calls += 1), textTurn("NO")), over);
      checkBoot(hub);
      const t = await waitWait(hub, id);
      await pause(200);
      expect([calls, t.status, t.cleanupPending, t.waiting?.reason]).toEqual([0, "waiting", false, "user"]);
      return t;
    };

    const fRoot = useTempDir();
    const fId = await dispatchAndClose(fRoot, "rg-c1");
    writeJson(j(fRoot, "s", "failover-trust-guard.json"), { reason: "failover", promotedAt: Date.now() });
    expect(hasFailoverTrustGuard(j(fRoot, "s"))).toBe(true);
    const ft = await verifyBlocked(fRoot, fId, (h) =>
      expect([hasFailoverTrustGuard(j(fRoot, "s")), h.bootGate.bootWasFailover]).toEqual([false, true]),
    );
    expect(ft.waiting?.detail).toContain("故障接管");

    const oRoot = useTempDir();
    let oldEpoch = 0;
    const oId = await dispatchAndClose(oRoot, "rg-c2", {
      mutate: (h, tid) => h.harness.commit(async (tx) => {
        const t = (await tx.doc(KuloStateDoc)).tickets[tid]!;
        oldEpoch = t.runEpoch;
        appendTicketOutwardAction(t, { runEpoch: oldEpoch, kind: "connection", label: "http:POST webhook/dispatch", at: Date.now() });
      }, ctx),
    });
    const ot = await verifyBlocked(oRoot, oId, (h) => expect(h.bootGate.wasGracefulRestart).toBe(true));
    expect([ot.runEpoch > oldEpoch, ot.waiting?.waitToken, ot.waiting?.detail?.includes("http:POST webhook/dispatch")])
      .toEqual([true, `${WAIT_PFX}${oldEpoch}`, true]);

    const nRoot = useTempDir();
    const nId = await dispatchAndClose(nRoot, "rg-c4", {
      over: { localEnvId: "node-p1" },
      mutate: (h, tid) => h.harness.commit(async (tx) => { (await tx.doc(KuloStateDoc)).tickets[tid]!.envId = "node-s2"; }, ctx),
    });
    expect(readJson(nRoot, "s", BG_FILE)).toMatchObject({ kind: "graceful", localNodeId: "node-p1" });
    await verifyBlocked(nRoot, nId, (h) =>
      expect([h.bootGate.localNodeId, h.bootGate.wasGracefulRestart]).toEqual(["node-s2", false]),
    { localEnvId: "node-s2" });
  });

  it("blocks writable/browser tickets & deduplicates concurrent Continue clicks", async () => {
    const root = useTempDir();
    const seen = new Set<string>();
    const ready = createDeferred();
    const fx1 = await openHub(root, async (req, call) => {
      if (isOrch(req)) return textTurn("ok");
      const text = JSON.stringify(req.messages);
      if (text.includes("w-job")) seen.add("w");
      if (text.includes("b-job")) seen.add("b");
      if (seen.size === 2) ready.resolve();
      await waitAbort(call.options?.signal);
      return textTurn("aborted");
    });
    const wCard = await fx1.hub.dispatchTicket({ commandId: "rg-w", title: "w-job", goal: "g", scope: "ws", role: "coder", readOnly: false });
    const bCard = await fx1.hub.dispatchTicket({ commandId: "rg-b", title: "b-job", goal: "g", scope: "ws", role: "scout", readOnly: true });
    await ready.promise;
    const convId = (await stateOf(fx1.hub)).tickets[bCard.id]!.workerConversationId as ConversationId;
    await fx1.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets[bCard.id]!.deviceStateTouched = true;
      await tx.appendEntry(AssistantEntry, convId, { model: [toolTurn("kulo_browser", { action: "click", ref: "@e1" })] });
    }, ctx);
    await fx1.close();

    let workerCalls = 0;
    const gate = createGate();
    const { hub } = await openHub(root, async (req) => {
      if (isOrch(req)) return textTurn("ok");
      workerCalls += 1;
      await gate.promise;
      return reportTurn("done");
    });
    expect(hub.bootGate.wasGracefulRestart).toBe(true);
    const [w, b] = await Promise.all([waitWait(hub, wCard.id), waitWait(hub, bCard.id)]);
    await pause(200);
    expect([workerCalls, b.waiting?.reason, b.waiting?.detail?.includes("浏览器"), w.waiting?.waitToken?.startsWith(WAIT_PFX)])
      .toEqual([0, "user", true, true]);
    const opt = w.waiting?.options?.find((o) => o.id === CONT_ID);
    expect(opt).toBeDefined();
    const steer = (commandId: string) => hub.deliverClientMessage({
      type: "ticket.steer", ticketId: wCard.id, commandId, text: opt!.value!, decisionOptionId: CONT_ID,
    });
    await Promise.all([steer("c-1"), steer("c-1"), steer("c-2")]);
    await waitFor(() => workerCalls === 1, 10_000);
    await steer("c-3");
    gate.resolve();
    await waitStatus(hub, wCard.id, "ready", { timeoutMs: 10_000 });
    await pause(150);
    expect(workerCalls).toBe(1);
  });

  it("trips crash-loop fuse, redacts sentinel secrets & preserves externalExecution", async () => {
    const root = useTempDir();
    const runStarted = createDeferred();
    const fx1 = await openHub(root, async (_req, call) => {
      runStarted.resolve();
      await waitAbort(call.options?.signal);
      return textTurn("interrupted");
    });
    void fx1.hub.sendUserMessage("logs", { requestId: "cl-turn" });
    await runStarted.promise;
    expect((await fx1.hub.harness.snapshot(LiveDoc, fx1.hub.rootConversation.id, ctx))?.run).toBeDefined();

    const [oaSec, vSec] = ["sk-test-sentinel-1234567890abcdefghijklmnop", "kulo-vault-sentinel-secret-9988776655"];
    await fx1.hub.connectionManager.save({
      kind: "api-key", name: "API", url: "https://api.example.com", authType: "bearer", secrets: { apiKey: vSec },
    });
    const dirty = mkTicket({
      id: "T-SENTINEL",
      outwardActions: [{ runEpoch: 1, kind: "connection", label: `POST key=${oaSec} tok=${vSec}`, at: Date.now() }],
    });
    const dec = evalResume({
      ticket: dirty, oldEpoch: 1, wasGracefulRestart: true, bootWasFailover: false, crashLoopTripped: false,
      executedTools: ["read"], historyVerified: true, redact: (t) => fx1.hub.connectionManager.redact(t),
    });
    expect([dec.action, dec.waitingDetail?.includes(oaSec), dec.waitingDetail?.includes(vSec)])
      .toEqual(["require_user_review", false, false]);
    await expect(fx1.hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      s.tickets["T-SENTINEL"] = {
        ...dirty, outwardActions: [], status: "waiting",
        waiting: {
          reason: "user", since: Date.now(), detail: dec.waitingDetail,
          waitToken: dec.action === "require_user_review" ? dec.waitToken : undefined,
          options: dec.action === "require_user_review" ? dec.waitingOptions : undefined,
        },
      };
      s.tickets["T-EXT-1"] = mkTicket({
        id: "T-EXT-1", status: "running", readOnly: false, runEpoch: 3,
        externalExecution: {
          binding: { kind: "codex", envId: "local", capabilities: { resume: true, streaming: true } },
          instructions: "check", runId: "kulo:ext:T-EXT-1:3", sessionId: "sess-1", allowSubagents: false,
        },
      });
    }, ctx)).resolves.toBeUndefined();
    expect((await stateOf(fx1.hub)).tickets["T-SENTINEL"]?.waiting?.detail).toBe(dec.waitingDetail);
    await fx1.close();

    const now = Date.now();
    writeJson(j(root, "s", BG_FILE), {
      version: 1, kind: "running", localNodeId: "local", bootId: "c1",
      startedAt: now - 30_000, at: now - 30_000, recentUnexpectedBoots: [now - 30_000],
    });
    let outbound = 0;
    const { hub } = await openHub(root, async () => ((outbound += 1), textTurn("ok")));
    expect(bgFlags(hub.bootGate)).toEqual([false, true, 2]);
    await pause(200);
    expect(outbound).toBe(0);
    const live = await hub.harness.snapshot(LiveDoc, hub.rootConversation.id, ctx);
    expect([live?.run, live?.runFailure?.reason]).toEqual([undefined, "aborted"]);
    const after = await stateOf(hub);
    expect(after.tickets["T-EXT-1"]).toMatchObject({ status: "running", runEpoch: 3 });
    expect([after.tickets["T-EXT-1"]?.waiting, after.slots.holders.includes("T-EXT-1")]).toEqual([undefined, true]);
    expect((await hub.retryTurn("root", "manual-retry")).retried).toBe(true);
    await hub.rootConversation.waitForIdle(ctx);
    expect(outbound).toBe(1);
  });
});
