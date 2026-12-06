import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { validateUiCardInput as validCard, type EnvNodeDescriptor as EnvDesc } from "@kulo/protocol";
import { EnvManager, defaultProtectedPaths as defPriv, validateHostMaintenanceCommands as checkCmds } from "@kulo/env";
import { HostActionService } from "../packages/env/src/host-actions.js";
import { buildHostMaintenanceSandboxProfile as hostProf } from "../packages/env/src/isolation.js";
import type { KuloHub } from "@kulo/hub";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { buildHostActionConfirmCard as mkCard, type PendingActionConfirmation as PendingConf } from "../packages/hub/src/action-confirmations.js";
import { resolveHostActionTargetEnv as resolveTarget } from "../packages/hub/src/env-routing-policy.js";
import { executeApprovedHostAction as execApproved } from "../packages/hub/src/hub-host-actions.js";
import { makeEnvDescriptor as mkEnv } from "./helpers/domain-fixtures.js";
import {
  allUserText, collectContextTools as ctxTools, createHubFixture as openHub, lastUserText, reportTurn,
  sendAndWait, textTurn, toolResults, toolResultText, toolTurn, waitForTicketStatus as waitStatus,
  type ScriptedFn,
} from "./helpers/hub-harness.js";
import { createEnvWsHost as wsHost, startEnvAgent as startAgent } from "./helpers/net-ws-harness.js";
import { registerCleanup as onClean, stubEnv, useTempDir as tmpDir, waitFor, writeTree } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const j = path.join;
const exists = (p: string) => fs.existsSync(p);
const [HA, HAD, HAR] = ["kulo_host_action", "kulo_host_action_decide", "[KULO_HOST_ACTION_REQUEST]"];

type WorkerCfg = {
  summary: string; commands: string[]; cwd?: string; resumeMatch: string;
  onResumed?: () => void; onToolError?: (text: string) => void;
};

function haWorker(o: WorkerCfg): ScriptedFn {
  return (tctx) => {
    if (toolResults(tctx, "kulo_report").length > 0) return textTurn("Done");
    if (!ctxTools(tctx).has(HA)) return toolTurn("tool_search", { query: HA, limit: 3 });
    if (allUserText(tctx).includes(o.resumeMatch)) {
      o.onResumed?.();
      return reportTurn("Done");
    }
    const ex = toolResults(tctx, HA);
    if (o.onToolError && ex.length > 0) {
      const err = toolResultText(ex[0]);
      o.onToolError(err);
      return toolTurn("kulo_report", { state: "failed", summary: err });
    }
    return toolTurn(HA, { action: "run", summary: o.summary, commands: o.commands, ...(o.cwd ? { cwd: o.cwd } : {}) });
  };
}

const makeSvc = (root: string, protectedPaths: string[] = []) =>
  new HostActionService({ controlRoot: j(root, "ctrl"), getProtectedPaths: () => protectedPaths });

const waitCard = (hub: KuloHub, ticketId: string) =>
  waitFor(async () => {
    const t = (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[ticketId];
    return t?.status === "waiting" && t.waiting?.reason === "user" && t.waiting.cardId ? t.waiting : undefined;
  }, 15_000);

describe("Worker sandbox & HostActionService", () => {
  it("narrows ~/.config & blocks sudo/catastrophic commands", () => {
    const home = "/tmp/fake-home";
    const list = defPriv(home);
    expect(list).not.toContain(j(home, ".config"));
    for (const rel of [".config/gh", ".config/gcloud", ".config/anthropic", ".ssh", ".aws"]) {
      expect(list).toContain(j(home, rel));
    }
    expect(() => checkCmds(["brew uninstall hindsight"])).not.toThrow();
    for (const [cmd, pat] of [
      ["sudo brew uninstall hindsight", /sudo/],
      ["echo hi && doas rm -rf /tmp/x", /sudo/],
      ["osascript -e 'do shell script \"id\" with administrator privileges'", /sudo/],
      ["rm -rf /", /高危/],
      ["mkfs.ext4 /dev/sda1", /高危/],
    ] as const) expect(() => checkCmds([cmd])).toThrow(pat);
  });

  it.skipIf(process.platform !== "darwin")("exposes KULO_HOST_HOME & runs diagnostics", async () => {
    const stateDir = tmpDir();
    const rootDir = j(stateDir, "ws");
    fs.mkdirSync(rootDir, { recursive: true });
    const mgr = new EnvManager({ localRootDir: rootDir, getProtectedPaths: () => [stateDir] });
    await mgr.start();
    onClean(() => mgr.close());
    const env = mgr.createWorkerExecutionEnv("local", j(rootDir, "t", "T-1"));
    let out = "";
    const res = await env.exec(
      ["/bin/bash", "-c", 'printf "HOME=%s\\nHOST=%s\\n" "$HOME" "$KULO_HOST_HOME"'],
      { onOutput: (c) => (out += c) }, ctx,
    );
    expect([res.ok && res.value.exitCode === 0, out.includes(`HOST=${os.homedir()}`), out.includes(`HOME=${os.homedir()}\n`)])
      .toEqual([true, true, false]);

    const root = tmpDir();
    const [sec, pub] = [j(root, "sec"), j(root, "pub")];
    writeTree(root, { "sec/tok.txt": "canary", "pub/m.txt": "ok" });
    const diag = await makeSvc(root, [sec]).execute({
      kind: "inspect", scope: "summary", filter: String(process.pid), limit: 20,
      paths: [pub, sec, j(root, "miss"), "~/.ssh"],
    });
    expect([diag.ok, diag.homeDir, diag.processes?.some((p) => p.pid === process.pid)]).toEqual([true, os.homedir(), true]);
    expect(diag.paths).toEqual([
      expect.objectContaining({ path: pub, status: "directory", entries: ["m.txt"] }),
      { path: sec, status: "denied" },
      { path: j(root, "miss"), status: "missing" },
      { path: "~/.ssh", status: "denied" },
    ]);
  });

  it.skipIf(process.platform !== "darwin")("runs Seatbelt maintenance denying secrets & renames", async () => {
    stubEnv({ KULO_AUTH_TOKEN: "hub-leak", KULO_HINDSIGHT_ROUTER_API_KEY: "rt-leak", SSH_AUTH_SOCK: "/tmp/s.sock" });
    const root = tmpDir();
    const [tgt, sec] = [j(root, "inst"), j(root, "priv")];
    writeTree(root, { "inst/old.txt": "del", "priv/credentials.json": "top-secret" });
    const svc = makeSvc(root, [sec]);
    const run = (commands: string[]) => svc.execute({ kind: "run", cwd: root, commands });
    const ok = await run([`rm -rf ${JSON.stringify(tgt)}`, `echo "cleaned" > ${JSON.stringify(j(root, "r.txt"))}`, "/usr/bin/env"]);
    expect([ok.ok, ok.exitCode, ok.steps?.length, exists(tgt), fs.readFileSync(j(root, "r.txt"), "utf8").trim()])
      .toEqual([true, 0, 3, false, "cleaned"]);
    expect(ok.stdout).not.toMatch(/hub-leak|rt-leak|SSH_AUTH_SOCK/);
    expect(ok.stdout).toContain(`HOME=${os.homedir()}`);
    const sRead = await run([`cat ${JSON.stringify(j(sec, "credentials.json"))}`]);
    const sWrite = await run([`echo pwn > ${JSON.stringify(j(sec, "pwn.txt"))}`]);
    expect([sRead.ok, sRead.stdout.includes("top-secret"), sWrite.ok, exists(j(sec, "pwn.txt"))]).toEqual([false, false, false, false]);
    const prof = hostProf({ protectedPaths: [sec] });
    const mv = spawnSync("/usr/bin/sandbox-exec", ["-p", prof, "/bin/mv", sec, j(root, "mv")], { encoding: "utf8" });
    expect([mv.status !== 0, exists(sec)]).toEqual([true, true]);
  });

  it("survives stdin EOF & relays host actions over WS", async () => {
    const root = tmpDir();
    const res = await makeSvc(root).execute({
      kind: "run", cwd: root, timeoutMs: 15_000,
      commands: [`${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('survived-300ms'), 300)"`],
    });
    expect([res.ok, res.steps?.[0]?.exitCode, res.stdout.includes("survived-300ms")]).toEqual([true, 0, true]);
    if (process.platform !== "darwin") return;
    const envRoot = j(tmpDir(), "env");
    fs.mkdirSync(envRoot, { recursive: true });
    const host = await wsHost({ "mac-mini": "tok" });
    await startAgent({ hubUrl: host.url, envId: "mac-mini", rootDir: envRoot, authToken: "tok", reconnect: false });
    expect(host.manager.getEnvDescriptor("mac-mini")?.capabilities).toContain("host-actions");
    const insp = await host.manager.requestHostAction("mac-mini", { kind: "inspect", scope: "processes", filter: "node", limit: 10 });
    expect([insp.ok, (insp.processes?.length ?? 0) > 0]).toEqual([true, true]);
  }, 20_000);
});

describe("Host action authority, cards, settlement & routing", () => {
  it("builds a GenUI-valid confirm card", () => {
    const built = mkCard({
      envName: "Mac", summary: "Uninstall",
      commands: ["brew uninstall hindsight", "rm -rf ~/.hindsight"], cwd: "/Users/d", reason: "Deletes data",
    });
    expect(() => validCard(built.input)).not.toThrow();
    expect(built.logicalIds).toEqual(["confirm", "cancel", "manual"]);
  });

  it.skipIf(process.platform !== "darwin")("handles direct, silent, read-only, card & denial flows", async () => {
    const dir = tmpDir();
    const [mMain, mSmart, mChat, mDeny] = ["main", "smart", "chat", "deny"].map((n) => j(dir, `${n}.txt`)) as [string, string, string, string];
    type Mode = "smart" | "ro" | "chat" | "deny";
    let mode: Mode = "smart";
    let [roErr, sawReq, reqId, sawDenial] = ["", false, "", false];
    const cfgs = (): Record<Mode, WorkerCfg> => ({
      smart: { summary: "w", commands: [`echo ok > ${JSON.stringify(mSmart)}`], cwd: dir, resumeMatch: "主智能体已批准" },
      ro: { summary: "r", commands: ["echo no"], resumeMatch: "主智能体已批准", onToolError: (e) => (roErr = e) },
      chat: { summary: "c", commands: [`echo ok > ${JSON.stringify(mChat)}`], cwd: dir, resumeMatch: "已批准" },
      deny: { summary: "d", commands: [`echo no > ${JSON.stringify(mDeny)}`], cwd: dir, resumeMatch: "用户拒绝了", onResumed: () => (sawDenial = true) },
    });
    const { hub } = await openHub({
      enableLocalEnv: true,
      worker: (tctx, call) => haWorker(cfgs()[mode])(tctx, call),
      orchestrator: (tctx) => {
        const text = lastUserText(tctx);
        const decided = toolResults(tctx, HAD).length > 0;
        if (text.includes(HAR)) {
          sawReq = true;
          reqId = /Request ID:\s*(\S+)/.exec(text)![1]!;
          if (decided) return textTurn(mode === "smart" ? "[COORDINATOR_OK]" : "confirm");
          return toolTurn(HAD, mode === "smart" ? { request_id: reqId, decision: "approve" } : { request_id: reqId, decision: "ask_user", reason: "r" });
        }
        if (text.includes("主脑直接本机运维")) {
          if (toolResults(tctx, HA).length > 0) return textTurn("ok");
          if (!ctxTools(tctx).has(HA)) return toolTurn("tool_search", { query: HA, limit: 3 });
          return toolTurn(HA, { action: "run", summary: "m", commands: [`echo main > ${JSON.stringify(mMain)}`], cwd: dir });
        }
        if (text.includes("允许执行吧")) return decided ? textTurn("ok") : toolTurn(HAD, { request_id: reqId, decision: "approve" });
        return textTurn("ok");
      },
    });
    const disp = (commandId: string, role = "coder") =>
      hub.dispatchTicket({ commandId, title: commandId, goal: "g", scope: dir, role, envId: "local" });
    const cardsLen = async () => (await hub.uiCards.snapshot(Number(hub.rootConversation.id))).length;

    await sendAndWait(hub, "主脑直接本机运维");
    expect([exists(mMain), await cardsLen()]).toEqual([true, 0]);
    const t1 = await disp("ha-smart");
    await waitStatus(hub, t1.id, "ready");
    expect([sawReq, exists(mSmart), await cardsLen()]).toEqual([true, true, 0]);
    const view = await hub.getTopicView("root");
    expect([
      view.messages.some((m) => m.text.includes(HAR) || m.text.includes("[COORDINATOR_OK]")),
      (await hub.rootConversation.entries({}, 100, undefined, ctx)).items.some((e) => e.kind === "kulo.coordinator_event"),
      ((await hub.harness.snapshot(KuloStateDoc, ctx))?.topics?.root?.lastMessagePreview ?? "").includes(HAR),
    ]).toEqual([false, true, false]);

    mode = "ro";
    await waitStatus(hub, (await disp("ha-ro", "scout")).id, "failed");
    expect(roErr).toContain("只读");

    mode = "chat";
    const t3 = await disp("ha-chat");
    const w3 = await waitCard(hub, t3.id);
    expect([w3.reason, w3.options?.map((o) => o.label), exists(mChat), (await hub.uiCards.get(w3.cardId!))?.status])
      .toEqual(["user", ["允许", "拒绝"], false, "ready"]);
    await sendAndWait(hub, "允许执行吧");
    await waitStatus(hub, t3.id, "ready");
    expect(exists(mChat)).toBe(true);
    expect(await hub.uiCards.get(w3.cardId!)).toMatchObject({ status: "submitted", resultSummary: "已通过对话允许" });

    mode = "deny";
    const t4 = await disp("ha-deny");
    const card = (await hub.uiCards.get((await waitCard(hub, t4.id)).cardId!))!;
    const cancel = card.actions.find((a) => a.label === "拒绝");
    expect(cancel).toBeTruthy();
    await hub.submitUiAction({ cardId: card.cardId, revision: card.revision, actionId: cancel!.id, values: {}, commandId: "d1" });
    await waitStatus(hub, t4.id, "ready");
    expect([sawDenial, exists(mDeny)]).toEqual([true, false]);
  }, 45_000);

  it("enforces durable markDispatched -> markOutcome & abortSignal", async () => {
    const rec: PendingConf = {
      id: "ha-1", fingerprint: "fp", status: "approved", effect: "none", actionMap: {}, createdAt: 1, updatedAt: 1,
      payload: { kind: "host_action", ticketId: "T-99", envId: "local", envName: "Mac", summary: "restart", commands: ["echo ok"] },
    };
    const run = (
      markDispatched: (id: string) => Promise<boolean>,
      reqHost: (e: string, r: unknown, s?: AbortSignal) => Promise<unknown>,
      o: { markOutcome?: (id: string, out: string) => Promise<boolean>; recOut?: (t: string, s: string) => Promise<void>; signal?: AbortSignal } = {},
    ) => execApproved(
      {
        actionConfirmations: { markDispatched, markOutcome: o.markOutcome ?? (async () => true) },
        envManager: { requestHostAction: reqHost as never },
        redact: (s) => s, recordOutwardAction: o.recOut ?? (async () => {}),
      },
      rec,
      { actorLabel: "用户", ...(o.signal ? { context: { ...ctx, abortSignal: o.signal } } : {}) },
    );
    const evs: string[] = [];
    const ctrl = new AbortController();
    let seenSig: AbortSignal | undefined;
    const okRes = await run(
      async (id) => (evs.push(`d:${id}`), true),
      async (_e, _r, sig) => {
        seenSig = sig;
        evs.push("exec");
        return { ok: true, kind: "run", steps: [] };
      },
      {
        signal: ctrl.signal,
        markOutcome: async (id, out) => (evs.push(`o:${id}:${out}`), true),
        recOut: async (t, s) => { evs.push(`w:${t}:${s}`); },
      },
    );
    expect([okRes.status, seenSig, evs]).toEqual(["executed", ctrl.signal, ["d:ha-1", "w:T-99:host_action:restart", "exec", "o:ha-1:confirmed"]]);

    const dup = vi.fn();
    expect([(await run(async () => false, dup)).status, dup.mock.calls.length]).toEqual(["already_dispatched", 0]);

    const outs: string[] = [];
    const failRes = await run(
      async () => true,
      async () => { throw new Error("reset"); },
      { markOutcome: async (_id, o) => (outs.push(o), true) },
    );
    expect([failRes.status, outs]).toEqual(["failed", ["unknown"]]);
  });

  it("enforces six-tier host-action routing", () => {
    const caps = ["fs", "bash", "host-actions"];
    const hub = mkEnv({ id: "local", name: "MacMini", rootDir: "/h", platform: "darwin", arch: "arm64", capabilities: caps });
    const mb = mkEnv({ id: "macbook", name: "MacBook", kind: "reverse-ws", rootDir: "/m", platform: "darwin", arch: "arm64", capabilities: caps });
    const mbOff: EnvDesc = { ...mb, online: false };
    const ph = mkEnv({ id: "pixel", name: "K90", kind: "reverse-ws", rootDir: "", platform: "android", arch: "arm64", executionKind: "native-device", capabilities: ["android-native-v1"] });
    const prior = [{ text: "帮我查一下 MacBook 上的 Node 进程", sourceDeviceId: "pixel" }];
    const ok = (envId: string, extra = {}) => ({ ok: true, envId, ...extra });
    const cases: Array<[EnvDesc[], string, string, Partial<Parameters<typeof resolveTarget>[0]>, Record<string, unknown>]> = [
      [[hub, mb], "macbook", "检查主机服务", { requestedEnvId: "local" }, ok("local")],
      [[hub, mb], "local", "检查进程", { projectDeviceId: "macbook" }, ok("macbook")],
      [[hub, mb], "local", "检查 MacMini 进程", { projectDeviceId: "macbook" }, { ok: false }],
      [[hub, mb, ph], "pixel", "再看下内存", { priorUserTurns: prior }, ok("macbook")],
      [[hub, mbOff, ph], "pixel", "再看下内存", { priorUserTurns: prior }, { ok: false, message: expect.stringContaining("当前离线") }],
      [[hub, mb], "macbook", "查一下本机端口", {}, ok("macbook")],
      [[hub, mbOff], "macbook", "查一下本机端口", {}, { ok: false, message: expect.stringContaining("执行通道离线") }],
      [[hub, mb, ph], "pixel", "查一下后台服务", {}, ok("local", { routedToHubFallback: true })],
    ];
    for (const [envs, sourceDeviceId, currentText, over, exp] of cases) {
      expect(resolveTarget({
        envs, getEnvDescriptor: (id) => envs.find((e) => e.id === id),
        localEnvId: "local", pickDefaultEnvId: () => "local", sourceDeviceId, currentText, ...over,
      })).toMatchObject(exp);
    }
  });
});
