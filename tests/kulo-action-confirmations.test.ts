import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { validateUiCardInput, type EnvNodeDescriptor as EnvDesc } from "@kulo/protocol";
import { EnvManager, defaultProtectedPaths as defPriv, validateHostMaintenanceCommands as checkCmds } from "@kulo/env";
import { HostActionService } from "../packages/env/src/host-actions.js";
import { buildHostMaintenanceSandboxProfile as hostProf } from "../packages/env/src/isolation.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  ActionConfirmationsDoc, KuloActionConfirmations, buildCustomizationConfirmCard, buildExternalPermissionCard,
  buildHostActionConfirmCard, buildStagedApplyConfirmCard, buildTicketDecisionCard,
  customizationValidateFingerprint, effectiveConfirmationEffect, ticketDecisionFingerprint,
  type PendingActionConfirmation as PendingConf,
} from "../packages/hub/src/action-confirmations.js";
import { AssistantCoordinator } from "../packages/hub/src/assistant-engine.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { isHomeAssistantPreDispatchError } from "../packages/hub/src/connectors/home-assistant.js";
import { DeliveryReceiptDoc, clientDeliveryIntent, deliveryReceiptKey } from "../packages/hub/src/delivery-receipts.js";
import { planChatDevice as resolveTarget } from "../packages/hub/src/env-routing-policy.js";
import { executeApprovedHostAction as execApproved } from "../packages/hub/src/hub-host-actions.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { injectEventToolsInTx } from "../packages/hub/src/tool-surface.js";
import { askUserForTicket } from "../packages/hub/src/core/hub-confirmations.js";
import { KuloUiCards } from "../packages/hub/src/ui-cards.js";
import { makeEnvDescriptor as mkEnv } from "./helpers/domain-fixtures.js";
import {
  allToolResults, allUserText, collectContextTools as ctxTools, createHubFixture, lastUserText, reportTurn,
  seedKuloTicket, sendAndWait, textTurn, toolResultText, toolResults, toolTurn, waitForTicketStatus,
  type ScriptedFn,
} from "./helpers/hub-harness.js";
import { saveFixtureMember, fixtureStagedDir } from "./helpers/fixture-member.js";
import { defaultMockRolesAndClients, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { createEnvWsHost as wsHost, startEnvAgent as startAgent } from "./helpers/net-ws-harness.js";
import { createDeferred, registerCleanup, stubEnv, useTempDir, waitFor, writeFile, writeTree } from "./helpers/temp-env.js";

const mockExtRoles = (includeReadOnly = false) =>
  Object.fromEntries(Object.entries(defaultMockRolesAndClients({ includeReadOnly }).roles).map(([k, r]) => [k, { ...r, dispatchPolicy: undefined }]));

afterEach(() => {
  vi.restoreAllMocks();
});

type Hub = Awaited<ReturnType<typeof createHubFixture>>["hub"];
const AWAIT = "awaiting_user_confirmation";
const CHAT_DONE = { status: "submitted", resultSummary: "已通过对话处理" };
const APP = "packages/web/src/App.tsx";
const WF = ".github/workflows";
const UI_ACT = "kulo.ui.action";
const APPLY_T = "kulo_apply_staged_changes";
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const failCode = (p: Promise<unknown>, code: string, extra: Record<string, unknown> = {}) =>
  expect(p).rejects.toMatchObject({ code, ...extra });
const tkt = async (hub: Hub, id: string) => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];
const rootCards = (hub: Hub) => hub.uiCards.snapshot(Number(hub.rootConversation.id));
const waitCardId = (hub: Hub, id: string) =>
  waitFor(async () => {
    const t = await tkt(hub, id);
    return t?.status === "waiting" && t.waiting?.cardId ? t.waiting.cardId : undefined;
  }, 15_000);
const clickCard = async (hub: Hub, cardId: string, label: string, commandId: string) => {
  const c = (await hub.uiCards.get(cardId))!;
  const btn = c.actions.find((a) => a.label === label)!;
  return { btn, res: await hub.submitUiAction({ cardId: c.cardId, revision: c.revision, actionId: btn.id, values: {}, commandId }) };
};

describe("Action Confirmations, Smart Judgment & Interactive Cards", () => {
  it("produces GenUI-valid confirmation cards and binds decision/customization fingerprints", () => {
    const defIds = ["confirm", "cancel", "manual"];
    for (const [built, ids] of [
      [buildCustomizationConfirmCard("spacing", [APP]), ["confirm", "cancel"]],
      [buildExternalPermissionCard("Run test?", [{ id: "allow-once", label: "Allow" }, { id: "deny", label: "Deny" }], "ext"), ["allow-once", "deny", "manual"]],
      [buildStagedApplyConfirmCard({ ticketId: "T-0001", sensitivePaths: [`${WF}/ci.yml`], conflictFiles: ["src/index.ts"], allowConflicts: true }), defIds],
      [buildHostActionConfirmCard({ envName: "Mac", summary: "Uninstall", commands: ["brew uninstall demo-pkg", "rm -rf ~/.demo-pkg"], cwd: "/Users/d", reason: "Deletes data" }), defIds],
    ] as const) {
      expect(() => validateUiCardInput(built.input)).not.toThrow();
      eq(built.logicalIds, ids);
    }
    const dec = buildTicketDecisionCard({
      title: "Install", question: "Port 8888 busy?",
      options: [
        { id: "reuse", label: "Reuse", tone: "primary" },
        { id: "new_port", label: "New", tone: "secondary" },
        { id: "abort_task", label: "Stop", tone: "secondary", action: "stop" },
      ],
    });
    expect(() => validateUiCardInput(dec.input)).not.toThrow();
    eq(dec.logicalIds, ["reuse", "new_port", "abort_task", "manual"]);
    eq(dec.input.actions.map((a) => [a.id, a.kind]), [["choice_0", "submit"], ["choice_1", "submit"], ["choice_2", "cancel"], ["manual", "submit"]]);
    const fp = (action: "reply" | "stop") =>
      ticketDecisionFingerprint({ ticketId: "T-0001", runEpoch: 1, question: "Go?", options: [{ id: "end", label: "End", action }] });
    expect(fp("reply")).not.toBe(fp("stop"));
    const cfp = customizationValidateFingerprint("custom-1", 2, [APP]);
    expect(cfp).not.toBe(customizationValidateFingerprint("custom-1", 3, [APP]));
    expect(cfp).not.toBe(customizationValidateFingerprint("custom-1", 2, [APP, "packages/web/src/evil.ts"]));
  });

  it("requires explicit confirmation for sensitive staged changes with or without ask_user", async () => {
    const pDir = useTempDir("kulo-cfm-p-");
    writeFile(path.join(pDir, "README.md"), "# D\n");
    let mode: "direct" | "ask_user" = "direct";
    let lastApply = "";
    let pid = "";
    const h = (await createHubFixture({
      enableLocalEnv: true,
      config: { roles: {}, externalClients: {} },
      worker: (c) => {
        const last = toolResults(c, "write").at(-1);
        if (last) return last.isError ? toolTurn("kulo_report", { state: "failed", summary: toolResultText(last) }) : reportTurn("Added");
        const file = mode === "direct" ? "ci" : "release";
        return toolTurn("write", { path: `${WF}/${file}.yml`, content: mode === "direct" ? "name: DirectCI\n" : "name: ReleaseCI\n" });
      },
      orchestrator: (c) => {
        const res = toolResults(c, APPLY_T)[0];
        if (res) {
          lastApply = toolResultText(res);
          return "done";
        }
        const user = lastUserText(c);
        if (user.includes("[KULO_WORKER_RELAY]")) {
          const tid = /(T-\d{4})/.exec(user)?.[1] ?? "T-0001";
          return toolTurn(APPLY_T, { command_id: `ap-${mode}-${tid}`, ticket_id: tid, ...(mode === "ask_user" ? { ask_user: true } : {}) });
        }
        if (user.includes(UI_ACT)) return "merged";
        return toolResults(c).length
          ? "dispatched"
          : toolTurn("kulo_dispatch", { command_id: `d-${mode}`, title: "wf", goal: "wf", scope: `${WF}/`, member_id: coder.id, project_id: pid, workspace_mode: "staged" });
      },
    })).hub;
    const coder = await h.collaboration.saveAgent({ name: "Coder", instructions: "", memory: "" });
    pid = (await h.projects.create({ commandId: "p-cfm", name: "Cfm", deviceId: "local", workspaceDir: pDir })).id;
    await h.sendUserMessage("ci");
    await waitFor(() => lastApply.includes(AWAIT), 12_000);
    eq(fs.existsSync(path.join(pDir, `${WF}/ci.yml`)), false);
    const directCard = (await rootCards(h))[0]!;
    eq((await clickCard(h, directCard.cardId, "允许", "cfm-direct")).res.status, "submitted");
    eq(fs.readFileSync(path.join(pDir, `${WF}/ci.yml`), "utf8"), "name: DirectCI\n");
    mode = "ask_user";
    lastApply = "";
    await h.sendUserMessage("release");
    await waitFor(() => lastApply.includes(AWAIT), 12_000);
    const relPath = path.join(pDir, `${WF}/release.yml`);
    eq(fs.existsSync(relPath), false);
    const card = (await rootCards(h)).find(c => c.status === "ready" && c.cardId !== directCard.cardId)!;
    eq((await clickCard(h, card.cardId, "允许", "cfm-sens")).res.status, "submitted");
    eq(fs.readFileSync(relPath, "utf8"), "name: ReleaseCI\n");
  });

  it("handles external permissions & customization validate", async () => {
    const st = { ext: "direct" as "direct" | "ask_user" | "chat_settle", customAsk: false, last: "" };
    const fx = await createHubFixture({
      enableLocalEnv: true,
      config: { customization: { dataDir: useTempDir("kulo-cd-"), sourceRoot: useTempDir("kulo-cs-"), nodePath: process.execPath } },
      orchestrator: (c) => {
        const user = lastUserText(c);
        const last = c.messages.at(-1);
        if (last?.role === "toolResult") {
          st.last = toolResultText(last);
          return st.last.includes(AWAIT) ? "confirm" : "[COORDINATOR_OK]";
        }
        if (user.includes("ext") || user.includes("deny")) {
          const permArgs = st.ext === "direct" ? { permission_id: "perm-1", mode: "decide", choice_id: "allow-once" }
            : st.ext === "ask_user" ? { permission_id: "perm-2", mode: "ask_user", reason: "push" }
              : { permission_id: "perm-2", mode: "decide", choice_id: "deny" };
          return toolTurn("kulo_external_permission", { ticket_id: "T-EXT1", run_epoch: 1, ...permArgs });
        }
        return toolTurn("kulo_customization", { action: "validate", request: JSON.stringify(st.customAsk ? { session_id: "cs-1", ask_user: true } : { session_id: "cs-1" }) });
      },
    });
    const h = fx.hub;
    const choices = [{ id: "allow-once", label: "Allow" }, { id: "deny", label: "Deny" }];
    const reqSpy = vi.spyOn(h.envManager, "requestExternalAgent").mockResolvedValue({
      type: "run",
      run: {
        id: "run-1", taskId: "T-EXT1", runEpoch: 1, kind: "codex", state: "running", text: "", events: [],
        permissions: [{ id: "perm-2", title: "git push?", choices }], nextSequence: 2,
      },
    });
    const valSpy = vi.fn(async () => ({ id: "cs-1", status: "validated" }));
    const scope = { operation: "validate", sourceDigest: "source", baseReleaseId: "r1", baseHash: "old" };
    vi.spyOn(h, "customizationService").mockResolvedValue({
      review: vi.fn(async () => ({
        id: "cs-1", summary: "css", status: "prepared", revision: 2,
        changedFiles: ["packages/web/src/kulo.css"], diff: "-old\n+new",
        scope: valSpy.mock.calls.length ? { ...scope, operation: "apply", artifact: { hash: "built", checks: ["test"] } } : scope,
      })),
      executeReview: valSpy, close: vi.fn(async () => {}),
    } as never);
    await seedKuloTicket(h, "local", "T-EXT1", {
      title: "Codex", workspaceDir: fx.localEnvRoot, workerConversationId: 999,
      originConversationId: Number(h.rootConversation.id), originTopicId: "root", status: "running",
      externalExecution: {
        binding: { kind: "codex", envId: "local" }, runId: "run-1",
        pendingPermissions: [{ id: "perm-1", title: "test?", choices }, { id: "perm-2", title: "push?", choices }],
      },
    });
    await h.harness.commit((tx) => injectEventToolsInTx(tx, h.rootConversation.id, ["kulo_external_permission", "kulo_customization"]), ctx);

    await sendAndWait(h, "ext 1");
    expect(reqSpy).toHaveBeenCalledWith("local", { operation: "respond", runId: "run-1", permissionId: "perm-1", choiceId: "allow-once" });
    eq(await rootCards(h), []);
    st.ext = "ask_user";
    await sendAndWait(h, "ext 2");
    expect(st.last).toContain(AWAIT);
    const pCard = (await rootCards(h))[0]!;
    eq(pCard.status, "ready");
    st.ext = "chat_settle";
    await sendAndWait(h, "deny push");
    expect(reqSpy).toHaveBeenCalledWith("local", { operation: "respond", runId: "run-1", permissionId: "perm-2", choiceId: "deny" });
    mo(await h.uiCards.get(pCard.cardId), CHAT_DONE);

    await sendAndWait(h, "custom direct");
    expect(valSpy).not.toHaveBeenCalled();
    expect(st.last).toContain(AWAIT);
    st.customAsk = true;
    await sendAndWait(h, "custom ask");
    eq([valSpy.mock.calls.length, st.last.includes(AWAIT)], [0, true]);
    const cards = (await rootCards(h)).filter(c => c.status === "ready");
    expect(cards).toHaveLength(1);
    const first = cards[0]!;
    expect(JSON.stringify(first)).toContain("+new");
    scope.sourceDigest = "changed";
    await expect(clickCard(h, first.cardId, "仅验证", "changed")).rejects.toMatchObject({ code: "customization_review_changed" });
    expect(valSpy).not.toHaveBeenCalled();
    scope.sourceDigest = "source";
    await clickCard(h, first.cardId, "仅验证", "approve-build");
    expect(valSpy).toHaveBeenCalledTimes(1);
    const stage = (await rootCards(h)).find(c => c.status === "ready")!;
    expect(stage.cardId).not.toBe(first.cardId);
    expect(JSON.stringify(stage)).toContain("built");
    await clickCard(h, stage.cardId, "拒绝", "reject-stage");
    await sendAndWait(h, "custom ask");
    expect(valSpy).toHaveBeenCalledTimes(1);
    expect((await rootCards(h)).filter(c => c.status === "ready")).toHaveLength(0);
  });

  it("enforces coordinator-first blocked judgment, kulo_ticket_ask_user, atomic stop & P0-1/2/4", async () => {
    let mode: "coord_solve" | "ask_user" | "stop_card" | "p04" = "coord_solve";
    let workerRuns = 0;
    let activeTid = "";
    let rawUiAct = "";
    let waitReason = "";
    const h = (await createHubFixture({
      enableLocalEnv: true,
      config: { roles: mockExtRoles() },
      orchestrator: (c) => {
        const user = lastUserText(c);
        const hasT = (name: string) => toolResults(c).some((m) => m.toolName === name);
        if (user.includes("[KULO_WORKER_RELAY]") && user.includes("State: blocked")) {
          activeTid = /(T-\d{4})/.exec(user)![1]!;
          if (mode === "coord_solve") {
            return hasT("kulo_steer") ? "[COORDINATOR_OK]" : toolTurn("kulo_steer", { command_id: `co-${activeTid}`, ticket_id: activeTid, text: "reuse 8888" });
          }
          return hasT("kulo_ticket_ask_user") ? "confirm" : toolTurn("kulo_ticket_ask_user", {
            ticket_id: activeTid, question: "Port 8888?",
            options: [
              { id: "reuse", label: "Reuse 8888", tone: "primary", action: "reply" },
              { id: "stop_now", label: "Stop Task", tone: "secondary", action: "stop" },
            ],
          });
        }
        if (mode === "p04" && user.includes("[KULO_WORKER_RELAY]") && user.includes("State: ready")) {
          const tid = /(T-\d{4})/.exec(user)![1]!;
          return hasT(APPLY_T) ? "confirm" : toolTurn(APPLY_T, { command_id: `ap-${tid}`, ticket_id: tid, ask_user: true });
        }
        if (user.includes("new-port")) return hasT("kulo_steer") ? "ok" : toolTurn("kulo_steer", { command_id: `cs-${activeTid}`, ticket_id: activeTid, text: "new port" });
        if (user.includes("stop-chat")) return hasT("kulo_stop") ? "ok" : toolTurn("kulo_stop", { ticket_id: activeTid, reason: "chat stop" });
        if (user.includes(UI_ACT)) {
          rawUiAct = user;
          return "stopped";
        }
        return "ok";
      },
    })).hub;
    const blockedOnce = new Set<string>();
    installMockExternalWorker(h, {
      onRun: async (x) => {
        if (!blockedOnce.has(x.req.taskId)) {
          blockedOnce.add(x.req.taskId);
          workerRuns += 1;
          await x.callHubTool(h, "kulo_task_report", { state: "blocked", summary: "need input", question: "go?" });
          x.finish("completed");
          return;
        }
        if (mode === "p04") {
          const stagedDir = await fixtureStagedDir(h, x.req.taskId);
          writeFile(path.join(stagedDir, `${WF}/p04.yml`), "name: P04\n");
          x.setStagedDiff({
            digest: "a".repeat(64),
            hasChanges: true, added: [`${WF}/p04.yml`], modified: [], deleted: [], conflictFiles: [],
            sensitivePaths: [`${WF}/p04.yml`], unifiedPreview: "+ name: P04\n", truncated: false,
          }, stagedDir);
        }
        await x.callHubTool(h, "kulo_task_report", { state: "ready", summary: "Done" });
        x.finish("completed");
      },
    });
    const ac = h.actionConfirmations;
    const rId = Number(h.rootConversation.id);
    const getCard = (id: string) => h.uiCards.get(id);
    const canc = async (id: string) => (await h.harness.snapshot(KuloProjectsDoc, ctx))?.cancellations?.[id];
    const disp = (commandId: string, extra: Record<string, unknown> = {}) =>
      h.dispatchTicket({ commandId, title: commandId, goal: "g", scope: "local", memberId: coder.id, ...extra });
    const coder = await saveFixtureMember(h);
    const failListOnce = async (msg: string, fn: () => Promise<unknown>) => {
      const sp = vi.spyOn(h.mediaJobs, "list").mockRejectedValueOnce(new Error(msg));
      await expect(fn()).rejects.toThrow(msg);
      sp.mockRestore();
    };

    const t1 = await disp("coord-1");
    await waitFor(async () => {
      const t = await tkt(h, t1.id);
      if (t?.status === "waiting" && t.waiting?.reason && !waitReason) waitReason = t.waiting.reason;
      return t?.status === "ready";
    }, 15_000);
    eq([waitReason === "" || waitReason === "coordinator", (await rootCards(h)).length], [true, 0]);

    mode = "ask_user";
    const t2 = await disp("coord-2");
    const c2Id = await waitCardId(h, t2.id);
    const s2 = await tkt(h, t2.id);
    eq([s2?.waiting?.reason, s2?.waiting?.options?.map((o) => o.label)], ["user", ["Reuse 8888", "Stop Task"]]);
    await sendAndWait(h, "new-port");
    await waitForTicketStatus(h, t2.id);
    mo(await getCard(c2Id), CHAT_DONE);

    mode = "stop_card";
    const r0 = workerRuns;
    const t3 = await disp("stop-1");
    const { btn: b3, res: r3 } = await clickCard(h, await waitCardId(h, t3.id), "Stop Task", "c-stop-1");
    eq(b3.kind, "cancel");
    mo(r3, { status: "cancelled", card: { resultSummary: "已停止任务" } });
    await waitFor(() => rawUiAct.includes(UI_ACT), 10_000);
    eq(rawUiAct.startsWith(`{"type":"${UI_ACT}"`), true);
    mo(JSON.parse(rawUiAct), { type: UI_ACT, systemEffect: { kind: "ticket_stopped", ticketId: t3.id, reason: "Stop Task" } });
    mo(await tkt(h, t3.id), { status: "stopped", stoppedReason: "Stop Task", cleanupPending: false });
    eq(workerRuns, r0 + 1);

    const t4 = await disp("stop-2");
    const c4 = (await getCard(await waitCardId(h, t4.id)))!;
    const b4 = c4.actions.find((a) => a.label === "Stop Task")!;
    const sub4 = () => h.submitUiAction({ cardId: c4.cardId, revision: c4.revision, actionId: b4.id, values: {}, commandId: "c-stop-2" });
    await failListOnce("p2 err", sub4);
    expect(await canc(t4.id)).toBeDefined();
    eq([(await sub4()).deduplicated, await canc(t4.id)], [true, undefined]);
    mo(await tkt(h, t4.id), { status: "stopped", cleanupPending: false });

    const t5 = await disp("leg-stop");
    const c5Id = await waitCardId(h, t5.id);
    const stArgs = { ticketId: t5.id, commandId: "cmd-leg-s", text: "End", decisionOptionId: "stop_now" };
    await failListOnce("p1 crash", () => h.steerTicket(stArgs));
    const rcptPhase = async () => (await h.harness.snapshot(DeliveryReceiptDoc, deliveryReceiptKey("cmd-leg-s"), ctx))?.phase;
    eq(await rcptPhase(), "admitted");
    const d5 = await h.steerTicket(stArgs);
    mo(d5, { status: "stopped", stoppedReason: "End" });
    eq([Boolean(d5.cleanupPending), await rcptPhase(), (await getCard(c5Id))?.status, (await h.steerTicket(stArgs)).status], [false, "complete", "cancelled", "stopped"]);

    const t6 = await disp("chat-stop");
    const c6Id = await waitCardId(h, t6.id);
    await sendAndWait(h, "stop-chat");
    eq((await tkt(h, t6.id))?.status, "stopped");
    mo(await getCard(c6Id), { status: "cancelled", resultSummary: "任务已停止" });

    mode = "p04";
    const pDir = useTempDir("kulo-p04-");
    writeFile(path.join(pDir, "README.md"), "# P04\n");
    const proj = await h.projects.create({ commandId: "p04-p", name: "P04", deviceId: "local", workspaceDir: pDir });
    const t7 = await disp("p04-1", { scope: `${WF}/`, projectId: proj.id, workspaceMode: "staged" });
    const dc7 = await waitCardId(h, t7.id);
    const mkExtra = async (callId: string, fp: string, runEpoch: number, label: string, action?: "stop") => {
      const opts = [{ id: callId, label, ...(action ? { action } : {}) }];
      const built = buildTicketDecisionCard({ title: t7.title, question: label, options: opts });
      return ac.ensurePendingCard({
        conversationId: rId, ticketId: t7.id, callId, kind: "ticket_decision", fingerprint: fp,
        cardInput: built.input, logicalIds: built.logicalIds,
        payload: { kind: "ticket_decision", ticketId: t7.id, runEpoch, question: label, options: opts },
      });
    };
    const { confirmation: staleC } = await mkExtra("stale", "stale-fp", 1, "End", "stop");
    await h.steerTicket({ ticketId: t7.id, commandId: "p04-go", text: "go" });
    const stagedId = await waitFor(async () => {
      const t = await tkt(h, t7.id);
      if (t?.status !== "ready" || !t.externalExecution?.stagedDiff?.hasChanges) return undefined;
      return (await rootCards(h)).find((c) => c.title === "确认合并高风险改动" && c.status === "ready")?.cardId;
    }, 15_000);
    eq([(await getCard(dc7))?.status, (await getCard(staleC.cardId!))?.status, (await getCard(stagedId))?.status], ["submitted", "cancelled", "ready"]);
    const { confirmation: lateC } = await mkExtra("late", "late-fp", 2, "End", "stop");
    eq((await clickCard(h, lateC.cardId!, "End", "late-click")).res.card?.resultSummary, "任务已完成");
    const afterL = await tkt(h, t7.id);
    eq([afterL?.status, fs.existsSync(afterL!.externalExecution!.stagedCwd!)], ["ready", true]);
    const { confirmation: manC } = await mkExtra("man", "man-fp", 2, "Ok");
    const manAct = Object.entries(manC.actionMap).find(([, l]) => l === "manual")![0]!;
    await ac.resolveFromUiSubmit(manC.cardId!, manAct, { instruction: "alt" });
    const dispC = await ac.createPendingOrchestratorRequest({
      conversationId: rId, kind: "host_action", fingerprint: "disp-fp",
      payload: { kind: "host_action", envId: "local", envName: "local", summary: "cmd", commands: ["echo hi"], ticketId: t7.id, runEpoch: 2 },
    });
    await ac.resolveProgrammatically(dispC.id, { status: "approved", selectedChoiceId: "confirm", resultSummary: "ok", markExecuted: false });
    eq(await ac.markDispatched(dispC.id), true);
    await h.closeTicket({ ticketId: t7.id, commandId: "cls-p04", kind: "obsolete", reason: "drop" });
    mo(await getCard(stagedId), { status: "cancelled", resultSummary: "任务已关闭" });
    const cDoc = await h.harness.snapshot(ActionConfirmationsDoc, ctx);
    mo(cDoc?.byId?.[manC.id], { status: "denied", executed: true, effect: "confirmed" });
    mo(cDoc?.byId?.[dispC.id], { status: "approved", effect: "dispatched" });
    expect(cDoc?.byId?.[dispC.id]?.executed).not.toBe(true);
  }, 45_000);
});

describe("External Action Anti-Replay, Error Classification & Startup Reconciliation", () => {
  it("prevents double execution, rolls back preDispatch & locks unknown outcomes", async () => {
    const ledger = new AssistantLedger({ stateDir: useTempDir("kulo-l2-") });
    registerCleanup(() => ledger.close());
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, ctx);
    registerCleanup(() => harness.close(ctx));
    let execCount = 0;
    const gate = createDeferred<{ ok: boolean; preDispatch?: boolean; error?: string }>();
    let nextRes = () => gate.promise;
    const coord = new AssistantCoordinator({
      harness, ledger, ambientModel: {} as never,
      agentName: () => "Kulo", envDisplayName: () => "Mac", isForegroundBusy: () => false, redact: (t) => t,
      createDetachedOrchestratorConversation: async () => harness.create(ctx),
      onItemsChanged: () => {}, onTopicsChanged: () => {},
      executePendingAction: async () => {
        execCount += 1;
        return nextRes();
      },
    });
    const find = async (id: string) => ((await harness.snapshot(AssistantDoc, ctx))?.items ?? []).find((i) => i.id === id);
    const confirm = (c: { id: string; revision: number }, commandId: string) =>
      coord.performItemAction({
        itemId: c.id, expectedRevision: c.revision, action: "confirm_action",
        intent: clientDeliveryIntent({ type: "assistant.item_action", itemId: c.id, expectedRevision: c.revision, action: "confirm_action", commandId }),
      });
    const propose = (key: string, extra: Record<string, unknown> = {}) =>
      coord.proposeDecisionCard({
        situationKey: key, sourceApp: "com.readdle.SparkDesktop", sourceLabel: "Spark", title: key, summary: "draft",
        pendingAction: {
          actionId: `act-${key}`, kind: "spark_create_draft", label: "OK", targetLabel: "a@b.com", previewText: "body",
          driverId: "spark-mail", operation: "create_draft", params: { body: "b" }, ...extra,
        },
      });
    const c1 = await propose("mail:1");
    const p1 = confirm(c1, "cmd-a");
    await waitFor(() => execCount === 1);
    await expect(confirm(c1, "cmd-b")).rejects.toMatchObject({ status: 409 });
    gate.resolve({ ok: true });
    await p1;
    eq(execCount, 1);

    const c2 = await propose("mail:2");
    nextRes = async () => ({ ok: false, preDispatch: true, error: "Spark offline" });
    await failCode(confirm(c2, "pre-1"), "assistant_action_failed");
    const rb = (await find(c2.id))!;
    eq([rb.pendingAction?.executionState, rb.revision > c2.revision], ["none", true]);
    expect(rb.pendingAction?.lastError).toContain("Spark offline");
    nextRes = async () => ({ ok: true });
    await confirm(rb, "pre-2");
    eq(await find(c2.id), undefined);

    const c3 = await propose("lark:3");
    nextRes = async () => ({ ok: false, preDispatch: false, error: "timeout" });
    await failCode(confirm(c3, "unk-1"), "assistant_action_unknown");
    const unk = (await find(c3.id))!;
    eq(unk.pendingAction?.executionState, "unknown");
    await failCode(confirm(unk, "unk-2"), "action_outcome_unknown", { status: 409 });
    await coord.performItemAction({ itemId: unk.id, expectedRevision: unk.revision, action: "acknowledge" });
    eq(await find(c3.id), undefined);

    const c4 = await propose("ha:4", { executionState: "dispatched", dispatchedAt: Date.now() - 5_000 });
    eq([await coord.reconcileDispatchedActions(), (await find(c4.id))?.pendingAction?.executionState], [1, "unknown"]);
    const mkErr = (m: string, o?: object) => Object.assign(new Error(m), o);
    for (const [err, exp] of [
      [mkErr("b", { code: "ha_physical_security_blocked" }), true], [mkErr("r", { code: "ECONNREFUSED" }), true],
      [mkErr("403", { status: 403 }), true], [mkErr("t", { code: "ETIMEDOUT" }), false],
      [mkErr("502", { status: 502 }), false], [mkErr("socket drop"), false],
    ] as const) eq(isHomeAssistantPreDispatchError(err), exp);

    const cfms = new KuloActionConfirmations({ harness, uiCards: new KuloUiCards({ harness }) });
    const cr = await cfms.createPendingOrchestratorRequest({
      conversationId: 1, kind: "host_action", fingerprint: "fp-h1",
      payload: { kind: "host_action", envId: "local", envName: "Mac", summary: "r", commands: ["echo hi"], ticketId: "t-w" },
    });
    eq([effectiveConfirmationEffect(cr), await cfms.markDispatched(cr.id), await cfms.markDispatched(cr.id)], ["none", true, false]);
    mo(await cfms.reconcileDispatchedOnStartup(), [{ id: cr.id, effect: "unknown" }]);
    eq(await cfms.reconcileDispatchedOnStartup(), []);
  });
});

const j = path.join;
const exists = (p: string) => fs.existsSync(p);
const [HA, HAD, HAR] = ["kulo_host_action", "kulo_host_action_decide", "[KULO_HOST_ACTION_REQUEST]"];
type HaWorkerCfg = {
  summary: string; commands: string[]; cwd?: string; resumeMatch: string;
  onResumed?: () => void; onToolError?: (text: string) => void;
};
function haWorker(o: HaWorkerCfg): ScriptedFn {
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
const makeHaSvc = (root: string, protectedPaths: string[] = []) =>
  new HostActionService({ controlRoot: j(root, "ctrl"), getProtectedPaths: () => protectedPaths });

describe("Worker sandbox & HostActionService", () => {
  it("narrows ~/.config & blocks sudo/catastrophic commands", () => {
    const home = "/tmp/fake-home";
    const list = defPriv(home);
    expect(list).not.toContain(j(home, ".config"));
    for (const rel of [".config/gh", ".config/gcloud", ".config/anthropic", ".ssh", ".aws"]) expect(list).toContain(j(home, rel));
    expect(() => checkCmds(["brew uninstall demo-pkg"])).not.toThrow();
    for (const [cmd, pat] of [
      ["sudo brew uninstall demo-pkg", /sudo/], ["echo hi && doas rm -rf /tmp/x", /sudo/],
      ["osascript -e 'do shell script \"id\" with administrator privileges'", /sudo/],
      ["rm -rf /", /高危/], ["mkfs.ext4 /dev/sda1", /高危/],
    ] as const) expect(() => checkCmds([cmd])).toThrow(pat);
  });

  it.skipIf(process.platform !== "darwin")("exposes KULO_HOST_HOME & runs diagnostics", async () => {
    const stateDir = useTempDir();
    const rootDir = j(stateDir, "ws");
    fs.mkdirSync(rootDir, { recursive: true });
    const mgr = new EnvManager({ localRootDir: rootDir, getProtectedPaths: () => [stateDir] });
    await mgr.start();
    registerCleanup(() => mgr.close());
    const env = mgr.createWorkerExecutionEnv("local", j(rootDir, "t", "T-1"));
    let out = "";
    const res = await env.exec(
      ["/bin/bash", "-c", 'printf "HOME=%s\\nHOST=%s\\n" "$HOME" "$KULO_HOST_HOME"'],
      { onOutput: (c) => (out += c) }, ctx,
    );
    eq([res.ok && res.value.exitCode === 0, out.includes(`HOST=${os.homedir()}`), out.includes(`HOME=${os.homedir()}\n`)], [true, true, false]);

    const root = useTempDir();
    const [sec, pub] = [j(root, "sec"), j(root, "pub")];
    writeTree(root, { "sec/tok.txt": "canary", "pub/m.txt": "ok" });
    const diag = await makeHaSvc(root, [sec]).execute({
      kind: "inspect", scope: "summary", filter: String(process.pid), limit: 20,
      paths: [pub, sec, j(root, "miss"), "~/.ssh"],
    });
    eq([diag.ok, diag.homeDir, diag.processes?.some((p) => p.pid === process.pid)], [true, os.homedir(), true]);
    eq(diag.paths, [
      expect.objectContaining({ path: pub, status: "directory", entries: ["m.txt"] }),
      { path: sec, status: "denied" }, { path: j(root, "miss"), status: "missing" }, { path: "~/.ssh", status: "denied" },
    ]);
  });

  it.skipIf(process.platform !== "darwin")("runs Seatbelt maintenance denying secrets & renames", async () => {
    stubEnv({ KULO_AUTH_TOKEN: "hub-leak", KULO_API_KEY: "rt-leak", SSH_AUTH_SOCK: "/tmp/s.sock" });
    const root = useTempDir();
    const [tgt, sec] = [j(root, "inst"), j(root, "priv")];
    writeTree(root, { "inst/old.txt": "del", "priv/credentials.json": "top-secret" });
    const run = (commands: string[]) => makeHaSvc(root, [sec]).execute({ kind: "run", cwd: root, commands });
    const ok = await run([`rm -rf ${JSON.stringify(tgt)}`, `echo "cleaned" > ${JSON.stringify(j(root, "r.txt"))}`, "/usr/bin/env"]);
    eq([ok.ok, ok.exitCode, ok.steps?.length, exists(tgt), fs.readFileSync(j(root, "r.txt"), "utf8").trim()], [true, 0, 3, false, "cleaned"]);
    expect(ok.stdout).not.toMatch(/hub-leak|rt-leak|SSH_AUTH_SOCK/);
    expect(ok.stdout).toContain(`HOME=${os.homedir()}`);
    const sRead = await run([`cat ${JSON.stringify(j(sec, "credentials.json"))}`]);
    const sWrite = await run([`echo pwn > ${JSON.stringify(j(sec, "pwn.txt"))}`]);
    eq([sRead.ok, sRead.stdout.includes("top-secret"), sWrite.ok, exists(j(sec, "pwn.txt"))], [false, false, false, false]);
    const prof = hostProf({ protectedPaths: [sec] });
    expect(prof).toContain("/Library/LaunchAgents");
    expect(prof).toContain(".zshrc");
    expect(prof).toContain(".bash_profile");
    const mv = spawnSync("/usr/bin/sandbox-exec", ["-p", prof, "/bin/mv", sec, j(root, "mv")], { encoding: "utf8" });
    eq([mv.status !== 0, exists(sec)], [true, true]);
  });

  it("survives stdin EOF & relays host actions over WS", async () => {
    const root = useTempDir();
    const res = await makeHaSvc(root).execute({
      kind: "run", cwd: root, timeoutMs: 15_000,
      commands: [`${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('survived-300ms'), 300)"`],
    });
    eq([res.ok, res.steps?.[0]?.exitCode, res.stdout.includes("survived-300ms")], [true, 0, true]);
    if (process.platform !== "darwin") return;
    const envRoot = j(useTempDir(), "env");
    fs.mkdirSync(envRoot, { recursive: true });
    const host = await wsHost({ "mac-mini": "tok" });
    await startAgent({ hubUrl: host.url, envId: "mac-mini", rootDir: envRoot, authToken: "tok", reconnect: false });
    expect(host.manager.getEnvDescriptor("mac-mini")?.capabilities).toContain("host-actions");
    const insp = await host.manager.requestHostAction("mac-mini", { kind: "inspect", scope: "processes", filter: "node", limit: 10 });
    eq([insp.ok, (insp.processes?.length ?? 0) > 0], [true, true]);
  }, 20_000);
});

describe("Host action authority, settlement & routing", () => {
  it.skipIf(process.platform !== "darwin")("handles direct, silent, read-only, card & denial flows", async () => {
    const dir = useTempDir();
    const [mMain, mSmart, mChat, mDeny] = ["main", "smart", "chat", "deny"].map((n) => j(dir, `${n}.txt`)) as [string, string, string, string];
    type Mode = "smart" | "ro" | "chat" | "deny";
    let mode: Mode = "smart";
    let [roErr, sawReq, reqId, sawDenial] = ["", false, "", false];
    const cfgs = (): Record<Mode, HaWorkerCfg> => ({
      smart: { summary: "w", commands: [`echo ok > ${JSON.stringify(mSmart)}`], cwd: dir, resumeMatch: "主智能体已批准" },
      ro: { summary: "r", commands: ["echo no"], resumeMatch: "主智能体已批准", onToolError: (e) => (roErr = e) },
      chat: { summary: "c", commands: [`echo ok > ${JSON.stringify(mChat)}`], cwd: dir, resumeMatch: "已批准" },
      deny: { summary: "d", commands: [`echo no > ${JSON.stringify(mDeny)}`], cwd: dir, resumeMatch: "用户拒绝了", onResumed: () => (sawDenial = true) },
    });
    const { hub } = await createHubFixture({
      enableLocalEnv: true,
      config: { roles: mockExtRoles(true) },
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
    const haSubmitted = new Set<string>();
    installMockExternalWorker(hub, {
      onRun: async (x) => {
        const cfg = cfgs()[mode];
        if (!haSubmitted.has(x.req.taskId) && !x.req.prompt.includes(cfg.resumeMatch)) {
          haSubmitted.add(x.req.taskId);
          try {
            await hub._rt.hostActions.run({
              kind: "worker", conversationId: Number(hub.rootConversation.id), callId: `ha-${x.req.taskId}-${x.req.runEpoch}`,
              ticketId: x.req.taskId, runEpoch: x.req.runEpoch, envId: x.req.binding.envId, readOnly: x.req.readOnly, isSubagent: false,
              originConversationId: Number(hub.rootConversation.id),
            }, { envId: x.req.binding.envId, summary: cfg.summary, commands: cfg.commands, ...(cfg.cwd ? { cwd: cfg.cwd } : {}) }, ctx);
            x.finish("completed");
            return;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            cfg.onToolError?.(msg);
            await x.callHubTool(hub, "kulo_task_report", { state: "failed", summary: msg });
            x.finish("completed");
            return;
          }
        }
        if (x.req.prompt.includes(cfg.resumeMatch)) cfg.onResumed?.();
        await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "Done" });
        x.finish("completed");
      },
    });
    const coder = await saveFixtureMember(hub);
    const scout = await saveFixtureMember(hub, "Scout");
    const disp = (commandId: string, readOnly = false) =>
      hub.dispatchTicket({ commandId, title: commandId, goal: "g", scope: dir, envId: "local",
        memberId: readOnly ? scout.id : coder.id, workspaceMode: readOnly ? "read_only" : undefined });
    const cardsLen = async () => (await rootCards(hub)).length;

    await sendAndWait(hub, "主脑直接本机运维");
    eq([exists(mMain), await cardsLen()], [true, 0]);
    const t1 = await disp("ha-smart");
    await waitForTicketStatus(hub, t1.id, "ready");
    eq([sawReq, exists(mSmart), await cardsLen()], [true, true, 0]);
    const view = await hub.getTopicView("root");
    eq([
      view.messages.some((m) => m.text.includes(HAR) || m.text.includes("[COORDINATOR_OK]")),
      (await hub.rootConversation.entries({}, 100, undefined, ctx)).items.some((e) => e.kind === "kulo.coordinator_event"),
      ((await hub.harness.snapshot(KuloStateDoc, ctx))?.topics?.root?.lastMessagePreview ?? "").includes(HAR),
    ], [false, true, false]);

    mode = "ro";
    await waitForTicketStatus(hub, (await disp("ha-ro", true)).id, "failed");
    expect(roErr).toContain("只读");

    mode = "chat";
    const t3 = await disp("ha-chat");
    const cid3 = await waitCardId(hub, t3.id);
    const w3 = (await tkt(hub, t3.id))!.waiting!;
    eq([w3.reason, w3.options?.map((o) => o.label), exists(mChat), (await hub.uiCards.get(cid3))?.status], ["user", ["允许", "拒绝"], false, "ready"]);
    await sendAndWait(hub, "允许执行吧");
    await waitForTicketStatus(hub, t3.id, "ready");
    expect(exists(mChat)).toBe(true);
    mo(await hub.uiCards.get(cid3), { status: "submitted", resultSummary: "已通过对话允许" });

    mode = "deny";
    const t4 = await disp("ha-deny");
    await clickCard(hub, await waitCardId(hub, t4.id), "拒绝", "d1");
    await waitForTicketStatus(hub, t4.id, "ready");
    eq([sawDenial, exists(mDeny)], [true, false]);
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
      { signal: ctrl.signal, markOutcome: async (id, out) => (evs.push(`o:${id}:${out}`), true), recOut: async (t, s) => { evs.push(`w:${t}:${s}`); } },
    );
    eq([okRes.status, seenSig, evs], ["executed", ctrl.signal, ["d:ha-1", "w:T-99:host_action:restart", "exec", "o:ha-1:confirmed"]]);

    const dup = vi.fn();
    eq([(await run(async () => false, dup)).status, dup.mock.calls.length], ["already_dispatched", 0]);

    const outs: string[] = [];
    const failRes = await run(async () => true, async () => { throw new Error("reset"); }, { markOutcome: async (_id, o) => (outs.push(o), true) });
    eq([failRes.status, outs], ["failed", ["unknown"]]);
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
      [[hub, mb], "local", "在 MacMini 上检查端口，然后重启 MacMini 服务", { projectDeviceId: "macbook" }, { ok: false }],
      [[hub, mb], "local", "在 MacBook 上检查端口，然后重启 MacBook 服务", {}, ok("macbook")],
      [[hub, mb], "local", "检查 MacMini 的端口，再检查 MacBook 的端口", {}, { ok: false, code: "target_device_conflict" }],
      [[hub, mb], "local", "检查 MacMini 的端口，再检查 MacBook 的端口", { requestedEnvId: "macbook" }, ok("macbook")],
      [[hub, mb], "local", "检查两个设备", { requestedEnvId: "macbook" }, ok("macbook", { via: "model" })],
      [[hub, mb], "local", "检查两个设备", { requestedEnvId: "macbook", projectDeviceId: "local" }, { ok: false }],
      [[hub, mb], "macbook", "检查这台电脑", { requestedEnvId: "local" }, { ok: false }],
      [[hub, mb], "macbook", "检查 MacMini 的端口", { requestedEnvId: "macbook" }, { ok: false }],
      [[hub, mb, ph], "pixel", "再看下内存", { priorUserTurns: prior }, ok("macbook")],
      [[hub, mbOff, ph], "pixel", "再看下内存", { priorUserTurns: prior }, { ok: false, message: expect.stringContaining("当前离线") }],
      [[hub, mb], "macbook", "查一下本机端口", {}, ok("macbook")],
      [[hub, mbOff], "macbook", "查一下本机端口", {}, { ok: false, message: expect.stringContaining("执行通道离线") }],
      [[hub, mb, ph], "pixel", "查一下后台服务", {}, ok("local", { via: "hub" })],
    ];
    for (const [envs, sourceDeviceId, currentText, over, exp] of cases) {
      mo(resolveTarget({
        envs, localEnvId: "local", routings: [{ sourceDeviceId, text: currentText }], ...over,
      }), exp);
    }
  });

  it("seals R4-18 cardless wait identity (showCard: false) and monotonic cardRevision + cardInstanceId CAS across re-mounts", async () => {
    const fx = await createHubFixture({
      enableLocalEnv: true,
      config: { roles: mockExtRoles() },
      orchestrator: "ok",
    });
    const h = fx.hub;
    const rootCid = Number(h.rootConversation.id);

    // --- 1. Card A followed by cardless Wait B (`showCard: false`) in SAME `runEpoch = 1` -> clicking Stop on Card A MUST throw 409 and leave ticket `waiting/1`! ---
    await seedKuloTicket(h, "local", "T-R7-WAIT", {
      title: "Cardless Wait Isolation", workspaceDir: fx.localEnvRoot, workerConversationId: 981,
      originConversationId: rootCid, originTopicId: "root", status: "waiting", runEpoch: 1,
      waiting: { reason: "user", since: 1, detail: "init" },
    });
    const askA = await askUserForTicket(h as never, {
      ticketId: "T-R7-WAIT",
      question: "Question A: stop or continue?",
      options: [
        { id: "go_a", label: "Continue A", tone: "primary" },
        { id: "stop_a", label: "Stop A", tone: "danger", action: "stop" },
      ],
      showCard: true,
    }, { conversationId: rootCid, callId: "call-r7-wait-a" }, ctx);
    expect(askA.cardId).toBeTruthy();
    expect(askA.requestId).toBeTruthy();

    // Second wait B in the SAME `runEpoch = 1` with `showCard: false`:
    const askB = await askUserForTicket(h as never, {
      ticketId: "T-R7-WAIT",
      question: "Question B (cardless): choose migration mode?",
      showCard: false,
    }, { conversationId: rootCid, callId: "call-r7-wait-b" }, ctx);
    expect(askB.cardId).toBeUndefined();
    expect(askB.requestId).toBeTruthy();
    expect(askB.requestId).not.toBe(askA.requestId);
    const tkBeforeStopA = (await tkt(h, "T-R7-WAIT"))!;
    expect(tkBeforeStopA.runEpoch).toBe(1);
    expect(tkBeforeStopA.status).toBe("waiting");
    expect(tkBeforeStopA.waiting?.requestId).toBe(askB.requestId);
    expect(tkBeforeStopA.waiting?.cardId).toBeUndefined();

    const cardA = (await h.uiCards.get(askA.cardId!))!;
    const stopBtnA = cardA.actions.find((a) => a.label === "Stop A")!;
    await failCode(
      h.submitUiAction({ cardId: cardA.cardId, revision: cardA.revision, actionId: stopBtnA.id, values: {}, commandId: "cmd-r7-stop-stale-a" }),
      "ticket_authority_changed",
      { status: 409 },
    );
    const tkAfterStopA = (await tkt(h, "T-R7-WAIT"))!;
    expect(tkAfterStopA.status).toBe("waiting");
    expect(tkAfterStopA.runEpoch).toBe(1);
    expect(tkAfterStopA.waiting?.detail).toBe("Question B (cardless): choose migration mode?");
    expect(tkAfterStopA.waiting?.requestId).toBe(askB.requestId);

    // Even if an external transition left `waiting.requestId` missing (`undefined`), `directStop` on another old card MUST still fail closed (409):
    const askA2 = await askUserForTicket(h as never, {
      ticketId: "T-R7-WAIT",
      question: "Question A2",
      options: [{ id: "stop_a2", label: "Stop A2", tone: "danger", action: "stop" }],
      showCard: true,
    }, { conversationId: rootCid, callId: "call-r7-wait-a2" }, ctx);
    await h.harness.commit(async (tx) => {
      const live = (await tx.doc(KuloStateDoc)).tickets["T-R7-WAIT"]!;
      live.waiting = { reason: "user", since: Date.now(), detail: "Synthetic requestId-less wait" };
    }, ctx);
    const cardA2 = (await h.uiCards.get(askA2.cardId!))!;
    const stopBtnA2 = cardA2.actions.find((a) => a.label === "Stop A2")!;
    await failCode(
      h.submitUiAction({ cardId: cardA2.cardId, revision: cardA2.revision, actionId: stopBtnA2.id, values: {}, commandId: "cmd-r7-stop-missing-reqid" }),
      "ticket_authority_changed",
      { status: 409 },
    );
    expect((await tkt(h, "T-R7-WAIT"))?.status).toBe("waiting");
    expect((await tkt(h, "T-R7-WAIT"))?.runEpoch).toBe(1);

    // --- 2. Re-mounted Card B on SAME `requestId` -> monotonic `cardRevision > 1`, unique `cardInstanceId`, and old Card A `markPreDispatchRejected` CAS isolation ---
    const fpRemount = ticketDecisionFingerprint({
      ticketId: "T-R7-WAIT", runEpoch: 1, question: "Remountable question?",
      options: [{ id: "yes", label: "Yes", tone: "primary" }, { id: "no", label: "No", tone: "danger", action: "stop" }],
    });
    const builtRemount = buildTicketDecisionCard({
      title: "Remount Test", question: "Remountable question?",
      options: [{ id: "yes", label: "Yes", tone: "primary" }, { id: "no", label: "No", tone: "danger", action: "stop" }],
    });
    const mount1 = await h.actionConfirmations.ensurePendingCard({
      conversationId: rootCid, topicId: "root", ticketId: "T-R7-WAIT", callId: "call-r7-remount-1",
      kind: "ticket_decision", fingerprint: fpRemount, cardInput: builtRemount.input, logicalIds: builtRemount.logicalIds,
      payload: {
        kind: "ticket_decision", ticketId: "T-R7-WAIT", runEpoch: 1, question: "Remountable question?",
        options: [{ id: "yes", label: "Yes", tone: "primary" }, { id: "no", label: "No", tone: "danger", action: "stop" }],
      },
    }, ctx);
    expect(mount1.card?.revision).toBe(1);
    expect(mount1.confirmation.cardRevision).toBe(1);
    expect(mount1.confirmation.cardInstanceId).toBeTruthy();

    // Escalate via manual instruction -> transitions same `requestId` to `pending_orchestrator`, then re-mount Card B on the SAME `requestId`:
    await h.harness.commit(async (tx) => {
      await h.actionConfirmations.resolveManualByIdInTx(tx, mount1.confirmation.id, "Need updated context");
      if (mount1.card) await h.uiCards.settleInTx(tx, mount1.card.cardId, { status: "submitted", resultSummary: "已提交补充说明" });
    }, ctx);
    const mount2 = await h.actionConfirmations.ensurePendingCard({
      conversationId: rootCid, topicId: "root", ticketId: "T-R7-WAIT", callId: "call-r7-remount-2",
      kind: "ticket_decision", fingerprint: fpRemount, cardInput: builtRemount.input, logicalIds: builtRemount.logicalIds,
      payload: {
        kind: "ticket_decision", ticketId: "T-R7-WAIT", runEpoch: 1, question: "Remountable question?",
        options: [{ id: "yes", label: "Yes", tone: "primary" }, { id: "no", label: "No", tone: "danger", action: "stop" }],
      },
    }, ctx);
    expect(mount2.confirmation.id).toBe(mount1.confirmation.id);
    expect(mount2.card?.cardId).not.toBe(mount1.card?.cardId);
    expect(mount2.confirmation.cardInstanceId).toBeTruthy();
    expect(mount2.confirmation.cardInstanceId).not.toBe(mount1.confirmation.cardInstanceId);
    expect(mount2.card!.revision).toBeGreaterThan(1);
    expect(mount2.confirmation.cardRevision).toBe(mount2.card!.revision);

    // Old Card A's `markPreDispatchRejected` (whether passing `{ expectedCardRevision: 1 }`, stale `cardId`/`cardInstanceId`, old `cardId`, or bare `requestId`) MUST NEVER touch Card B!
    expect(await h.actionConfirmations.markPreDispatchRejected(mount1.confirmation.id, "stale-rev-1", ctx, {
      expectedCardRevision: 1,
    })).toBe(false);
    expect(await h.actionConfirmations.markPreDispatchRejected(mount1.confirmation.id, "stale-instance-a", ctx, {
      requestId: mount1.confirmation.id,
      cardId: mount1.card!.cardId,
      expectedCardRevision: mount2.card!.revision,
      expectedCardInstanceId: mount1.confirmation.cardInstanceId,
    })).toBe(false);
    expect(await h.actionConfirmations.markPreDispatchRejected(mount1.card!.cardId, "stale-card-id", ctx)).toBe(false);
    expect(await h.actionConfirmations.markPreDispatchRejected(mount1.confirmation.id, "missing-cas", ctx)).toBe(false);

    expect((await h.uiCards.get(mount2.card!.cardId))?.status).toBe("ready");
    expect((await h.actionConfirmations.getById(mount2.confirmation.id, ctx))?.status).toBe("pending");

    // Omitting mandatory `expectedWaitingRequestId` on a ticket-bound confirmation MUST fail closed (`false`):
    expect(await h.actionConfirmations.markPreDispatchRejected(mount2.confirmation.id, "missing-expected-wait-id", ctx, {
      requestId: mount2.confirmation.id,
      cardId: mount2.card!.cardId,
      expectedCardRevision: mount2.card!.revision,
      expectedCardInstanceId: mount2.confirmation.cardInstanceId,
    })).toBe(false);

    // Exact CAS matching Card B (including mandatory `expectedWaitingRequestId`) succeeds:
    expect(await h.actionConfirmations.markPreDispatchRejected(mount2.confirmation.id, "valid-b-reject", ctx, {
      requestId: mount2.confirmation.id,
      cardId: mount2.card!.cardId,
      expectedCardRevision: mount2.card!.revision,
      expectedCardInstanceId: mount2.confirmation.cardInstanceId,
      expectedWaitingRequestId: mount2.confirmation.id,
    })).toBe(true);
    expect((await h.uiCards.get(mount2.card!.cardId))?.status).toBe("cancelled");
    expect(await h.actionConfirmations.getById(mount2.confirmation.id, ctx)).toMatchObject({
      status: "denied", executed: false, effect: "failed_pre_dispatch",
    });

    // --- 3. Exact Astra R7 counterexample: `A -> cardless B -> A'` (different `callId`s, `A'` has SAME question & options as `A` on `waiting/1` ticket) ---
    await seedKuloTicket(h, "local", "T-R8-ABA", {
      title: "ABA Wait Isolation", workspaceDir: fx.localEnvRoot, workerConversationId: 982,
      originConversationId: rootCid, originTopicId: "root", status: "waiting", runEpoch: 1,
      waiting: { reason: "user", since: 1, detail: "init" },
    });
    const sameQuestion = "Port 8888 busy: reuse or stop?";
    const sameOptions = [
      { id: "reuse_8888", label: "Reuse 8888", tone: "primary" as const },
      { id: "stop_8888", label: "Stop Task", tone: "danger" as const, action: "stop" as const },
    ];
    const waitA = await askUserForTicket(h as never, {
      ticketId: "T-R8-ABA", question: sameQuestion, options: sameOptions, showCard: true,
    }, { conversationId: rootCid, callId: "call-r8-wait-a" }, ctx);
    const savedCardA = (await h.uiCards.get(waitA.cardId!))!;
    const savedStopBtnA = savedCardA.actions.find((a) => a.label === "Stop Task")!;
    const savedCfmA = (await h.actionConfirmations.getById(waitA.requestId, ctx))!;
    expect(savedCardA.revision).toBe(1);

    // Same `callId` idempotent retry while `waitA` is STILL the active wait reuses `waitA`:
    const waitARetry = await askUserForTicket(h as never, {
      ticketId: "T-R8-ABA", question: sameQuestion, options: sameOptions, showCard: true,
    }, { conversationId: rootCid, callId: "call-r8-wait-a" }, ctx);
    expect(waitARetry.requestId).toBe(waitA.requestId);
    expect(waitARetry.cardId).toBe(waitA.cardId);

    // Intervening cardless wait `B` (`showCard: false`) atomically invalidates `waitA`:
    const waitB = await askUserForTicket(h as never, {
      ticketId: "T-R8-ABA", question: "Cardless Wait B: confirm target schema?", showCard: false,
    }, { conversationId: rootCid, callId: "call-r8-wait-b" }, ctx);
    expect(waitB.requestId).not.toBe(waitA.requestId);
    expect((await h.uiCards.get(waitA.cardId!))?.status).toBe("cancelled");
    expect((await h.actionConfirmations.getById(waitA.requestId, ctx))?.status).toBe("denied");

    // Card wait `A'` with DIFFERENT `callId` (`call-r8-wait-a-prime`) and IDENTICAL question + options as `A`:
    const waitAPrime = await askUserForTicket(h as never, {
      ticketId: "T-R8-ABA", question: sameQuestion, options: sameOptions, showCard: true,
    }, { conversationId: rootCid, callId: "call-r8-wait-a-prime" }, ctx);
    expect(waitAPrime.requestId).not.toBe(waitA.requestId);
    expect(waitAPrime.cardId).not.toBe(waitA.cardId);
    const cardAPrime = (await h.uiCards.get(waitAPrime.cardId!))!;
    const cfmAPrime = (await h.actionConfirmations.getById(waitAPrime.requestId, ctx))!;
    expect(cardAPrime.revision).toBeGreaterThan(savedCardA.revision);
    expect(cfmAPrime.cardInstanceId).not.toBe(savedCfmA.cardInstanceId);

    // Submitting saved `A` Stop action (`revision: 1`, `cardId: savedCardA.cardId`) MUST fail 409 `ticket_authority_changed` and NEVER stop `A'`!
    await failCode(
      h.submitUiAction({ cardId: savedCardA.cardId, revision: savedCardA.revision, actionId: savedStopBtnA.id, values: {}, commandId: "cmd-r8-saved-a-stop" }),
      "ticket_authority_changed",
      { status: 409 },
    );
    const tkAfterSavedAStop = (await tkt(h, "T-R8-ABA"))!;
    expect(tkAfterSavedAStop.status).toBe("waiting");
    expect(tkAfterSavedAStop.runEpoch).toBe(1);
    expect(tkAfterSavedAStop.waiting?.requestId).toBe(waitAPrime.requestId);
    expect(tkAfterSavedAStop.waiting?.cardId).toBe(waitAPrime.cardId);
    expect((await h.uiCards.get(waitAPrime.cardId!))?.status).toBe("ready");

    // Stale `markPreDispatchRejected` carrying `A`'s CAS or wrong `expectedWaitingRequestId` / `rejectedWhileNotActiveWait` MUST NEVER cancel `A'`:
    expect(await h.actionConfirmations.markPreDispatchRejected(waitAPrime.requestId, "stale-a-cas", ctx, {
      requestId: waitA.requestId, cardId: savedCardA.cardId, expectedCardRevision: savedCardA.revision, expectedCardInstanceId: savedCfmA.cardInstanceId,
    })).toBe(false);
    expect(await h.actionConfirmations.markPreDispatchRejected(waitAPrime.requestId, "wrong-wait-cas", ctx, {
      requestId: waitAPrime.requestId, cardId: cardAPrime.cardId, expectedCardRevision: cardAPrime.revision,
      expectedCardInstanceId: cfmAPrime.cardInstanceId, expectedWaitingRequestId: waitB.requestId,
    })).toBe(false);
    expect(await h.actionConfirmations.markPreDispatchRejected(waitAPrime.requestId, "not-active-guard", ctx, {
      requestId: waitAPrime.requestId, cardId: cardAPrime.cardId, expectedCardRevision: cardAPrime.revision,
      expectedCardInstanceId: cfmAPrime.cardInstanceId, rejectedWhileNotActiveWait: true,
    })).toBe(false);
    expect((await h.uiCards.get(waitAPrime.cardId!))?.status).toBe("ready");

    // Clicking `A'`'s genuine Stop button stops `T-R8-ABA` (`stopped/2`):
    const stopBtnAPrime = cardAPrime.actions.find((a) => a.label === "Stop Task")!;
    const stopReceiptAPrime = await h.submitUiAction({
      cardId: cardAPrime.cardId, revision: cardAPrime.revision, actionId: stopBtnAPrime.id, values: {}, commandId: "cmd-r8-valid-aprime-stop",
    });
    expect(stopReceiptAPrime.status).toBe("cancelled");
    expect((await tkt(h, "T-R8-ABA"))?.status).toBe("stopped");
    expect((await tkt(h, "T-R8-ABA"))?.runEpoch).toBe(2);

    // --- 4. Astra R8 Bug 1: Concurrent first-time waits with SAME question & DIFFERENT `callId`s NEVER share requestId/cardId/revision ---
    await seedKuloTicket(h, "local", "T-R9-CONC", {
      title: "Concurrent First-Time Waits", workspaceDir: fx.localEnvRoot, workerConversationId: 983,
      originConversationId: rootCid, originTopicId: "root", status: "waiting", runEpoch: 1,
      waiting: { reason: "user", since: 1, detail: "init" },
    });
    const [concA, concB] = await Promise.all([
      askUserForTicket(h as never, {
        ticketId: "T-R9-CONC", question: sameQuestion, options: sameOptions, showCard: true,
      }, { conversationId: rootCid, callId: "call-r9-conc-first-a" }, ctx),
      askUserForTicket(h as never, {
        ticketId: "T-R9-CONC", question: sameQuestion, options: sameOptions, showCard: true,
      }, { conversationId: rootCid, callId: "call-r9-conc-first-b" }, ctx),
    ]);
    expect(concA.requestId).not.toBe(concB.requestId);
    expect(concA.cardId).not.toBe(concB.cardId);
    const concCardA = (await h.uiCards.get(concA.cardId!))!;
    const concCardB = (await h.uiCards.get(concB.cardId!))!;
    expect(concCardA.revision).not.toBe(concCardB.revision);
    const liveConcTk = (await tkt(h, "T-R9-CONC"))!;
    const [loser, winner, loserCard, winnerCard] = liveConcTk.waiting?.requestId === concB.requestId
      ? [concA, concB, concCardA, concCardB]
      : [concB, concA, concCardB, concCardA];
    expect(liveConcTk.waiting?.requestId).toBe(winner.requestId);
    expect(liveConcTk.waiting?.cardId).toBe(winner.cardId);
    expect(winnerCard.status).toBe("ready");
    expect(loserCard.status).toBe("cancelled");

    // Loser's Stop button MUST fail 409 and NEVER stop winner's active wait:
    const loserStopBtn = loserCard.actions.find((a) => a.label === "Stop Task")!;
    await failCode(
      h.submitUiAction({ cardId: loserCard.cardId, revision: 1, actionId: loserStopBtn.id, values: {}, commandId: "cmd-r9-conc-loser-stop" }),
      "ticket_authority_changed",
      { status: 409 },
    );
    expect((await tkt(h, "T-R9-CONC"))?.status).toBe("waiting");
    expect((await tkt(h, "T-R9-CONC"))?.waiting?.requestId).toBe(winner.requestId);

    // Winner's Stop button legitimately stops the ticket:
    const winnerStopBtn = winnerCard.actions.find((a) => a.label === "Stop Task")!;
    await h.submitUiAction({
      cardId: winnerCard.cardId, revision: winnerCard.revision, actionId: winnerStopBtn.id, values: {}, commandId: "cmd-r9-conc-winner-stop",
    });
    expect((await tkt(h, "T-R9-CONC"))?.status).toBe("stopped");

    // --- 5. Astra R8 Bug 2 & Bug 3: Delayed Gen-1 card presentation released AFTER Gen-2 commits NEVER clobbers Gen-2, and production `markPreDispatchRejected` passes mandatory `expectedWaitingRequestId` ---
    await seedKuloTicket(h, "local", "T-R9-DELAY", {
      title: "Delayed Gen-1 Presentation Fence", workspaceDir: fx.localEnvRoot, workerConversationId: 984,
      originConversationId: rootCid, originTopicId: "root", status: "waiting", runEpoch: 1,
      waiting: { reason: "user", since: 1, detail: "init" },
    });
    const origShow = h.uiCards.show.bind(h.uiCards);
    const gen1EnteredShow = createDeferred<void>();
    const releaseGen1Show = createDeferred<void>();
    const showSpy = vi.spyOn(h.uiCards, "show").mockImplementation(async (raw, s, assertOrigin) => {
      if (s.toolCallId === "call-r9-delayed-gen1") {
        gen1EnteredShow.resolve();
        await releaseGen1Show.promise;
      }
      return origShow(raw, s, assertOrigin);
    });

    const gen1Promise = askUserForTicket(h as never, {
      ticketId: "T-R9-DELAY", question: "Gen-1 delayed question?", options: sameOptions, showCard: true,
    }, { conversationId: rootCid, callId: "call-r9-delayed-gen1" }, ctx);
    await gen1EnteredShow.promise;

    // Commit Gen-2 while Gen-1's card presentation is suspended:
    const gen2 = await askUserForTicket(h as never, {
      ticketId: "T-R9-DELAY", question: "Gen-2 active question?", options: sameOptions, showCard: true,
    }, { conversationId: rootCid, callId: "call-r9-active-gen2" }, ctx);
    expect((await tkt(h, "T-R9-DELAY"))?.waiting).toMatchObject({ requestId: gen2.requestId, cardId: gen2.cardId });
    expect((await h.uiCards.get(gen2.cardId!))?.status).toBe("ready");

    // Release delayed Gen-1 presentation:
    releaseGen1Show.resolve();
    const gen1 = await gen1Promise;
    showSpy.mockRestore();

    // Gen-2 MUST remain untouched (`ready` / `pending` / active `waiting`), while Gen-1 self-cancelled ONLY itself:
    const tkAfterGen1Release = (await tkt(h, "T-R9-DELAY"))!;
    expect(tkAfterGen1Release.status).toBe("waiting");
    expect(tkAfterGen1Release.runEpoch).toBe(1);
    expect(tkAfterGen1Release.waiting?.requestId).toBe(gen2.requestId);
    expect(tkAfterGen1Release.waiting?.cardId).toBe(gen2.cardId);
    expect((await h.uiCards.get(gen2.cardId!))?.status).toBe("ready");
    expect((await h.actionConfirmations.getById(gen2.requestId, ctx))?.status).toBe("pending");
    expect((await h.uiCards.get(gen1.cardId!))?.status).toBe("cancelled");
    expect((await h.actionConfirmations.getById(gen1.requestId, ctx))?.status).toBe("denied");

    // Production `submitUiAction` pre-dispatch rejection passes mandatory `expectedWaitingRequestId`:
    const gen2Card = (await h.uiCards.get(gen2.cardId!))!;
    const gen2ReuseBtn = gen2Card.actions.find((a) => a.label === "Reuse 8888")!;
    const rejectSpy = vi.spyOn(h.actionConfirmations, "markPreDispatchRejected");
    const steerSpy = vi.spyOn(h._rt.ticketControl, "steerTicket").mockRejectedValueOnce(
      Object.assign(new (await import("../packages/hub/src/projects.js")).ProjectError(409, "worker_session_resume_unsupported", "不支持恢复会话"), {}),
    );
    await failCode(
      h.submitUiAction({ cardId: gen2Card.cardId, revision: gen2Card.revision, actionId: gen2ReuseBtn.id, values: {}, commandId: "cmd-r9-predispatch-cas" }),
      "worker_session_resume_unsupported",
      { status: 409 },
    );
    steerSpy.mockRestore();
    expect(rejectSpy).toHaveBeenCalledTimes(1);
    expect(rejectSpy.mock.calls[0]?.[3]).toMatchObject({
      requestId: gen2.requestId,
      cardId: gen2Card.cardId,
      expectedCardRevision: gen2Card.revision,
      expectedWaitingRequestId: gen2.requestId,
    });
    rejectSpy.mockRestore();
    expect((await h.uiCards.get(gen2Card.cardId))?.status).toBe("cancelled");
    expect(await h.actionConfirmations.getById(gen2.requestId, ctx)).toMatchObject({
      status: "denied", executed: false, effect: "failed_pre_dispatch",
    });

    // --- 6. Astra R9 R4-18 Race 1: Entrant A captures `epoch 1` and pauses -> ticket moves to `epoch 2` and B mounts card -> A resumes and rejects 409 without cancelling B ---
    for (const showCardA of [true, false] as const) {
      const tid = showCardA ? "T-R10-EPOCH-CARD" : "T-R10-EPOCH-NOCARD";
      await seedKuloTicket(h, "local", tid, {
        title: "Epoch 1 vs Epoch 2 Wait Fence", workspaceDir: fx.localEnvRoot, workerConversationId: showCardA ? 985 : 986,
        originConversationId: rootCid, originTopicId: "root", status: "waiting", runEpoch: 1,
        waiting: { reason: "coordinator", since: 1, detail: "epoch-1-blocked" },
      });
      const origSnap = h.harness.snapshot.bind(h.harness);
      const aCapturedEpoch1 = createDeferred<void>();
      const releaseStaleA = createDeferred<void>();
      let interceptOnce = true;
      const snapSpy = vi.spyOn(h.harness, "snapshot").mockImplementation((async (...args: Parameters<typeof origSnap>) => {
        const res = await origSnap(...args);
        if (interceptOnce && args[0] === KuloStateDoc) {
          interceptOnce = false;
          aCapturedEpoch1.resolve();
          await releaseStaleA.promise;
        }
        return res;
      }) as typeof origSnap);

      const staleAPromise = askUserForTicket(h as never, {
        ticketId: tid, question: "Epoch 1 stale question?", options: sameOptions, showCard: showCardA,
      }, { conversationId: rootCid, callId: `call-r10-e1-a-${String(showCardA)}` }, ctx);
      await aCapturedEpoch1.promise;

      await h.harness.commit(async (tx) => {
        const live = (await tx.doc(KuloStateDoc)).tickets[tid]!;
        live.runEpoch = 2;
        live.status = "waiting";
        live.waiting = { reason: "coordinator", since: 2, detail: "epoch-2-blocked" };
      }, ctx);
      const activeB = await askUserForTicket(h as never, {
        ticketId: tid, question: "Epoch 2 active question?", options: sameOptions, showCard: true,
      }, { conversationId: rootCid, callId: `call-r10-e2-b-${String(showCardA)}` }, ctx);

      releaseStaleA.resolve();
      await failCode(staleAPromise, "ticket_epoch_changed", { status: 409 });
      snapSpy.mockRestore();

      const tkAfterEpochRace = (await tkt(h, tid))!;
      expect(tkAfterEpochRace.runEpoch).toBe(2);
      expect(tkAfterEpochRace.status).toBe("waiting");
      expect(tkAfterEpochRace.waiting?.requestId).toBe(activeB.requestId);
      expect(tkAfterEpochRace.waiting?.cardId).toBe(activeB.cardId);
      expect((await h.uiCards.get(activeB.cardId!))?.status).toBe("ready");
      const cfmB = (await h.actionConfirmations.getById(activeB.requestId, ctx))!;
      expect(cfmB.status).toBe("pending");
      expect(cfmB.payload).toMatchObject({ kind: "ticket_decision", runEpoch: 2, expectedControl: { expectedRunEpoch: 2 } });
    }

    // --- 7. Astra R9 R4-18 Race 2: Paused `host_action` A card presentation released AFTER B mounted new ticket wait NEVER overwrites `ticket.waiting` back to cancelled A ---
    await seedKuloTicket(h, "local", "T-R10-HOST-RACE", {
      title: "Host Action Delayed Card Fence", workspaceDir: fx.localEnvRoot, workerConversationId: 987,
      originConversationId: rootCid, originTopicId: "root", status: "running", runEpoch: 1,
    });
    const haRunOut = await h._rt.hostActions.run({
      kind: "worker", conversationId: 987, callId: "call-r10-ha-worker-a",
      ticketId: "T-R10-HOST-RACE", runEpoch: 1, envId: "local", readOnly: false, isSubagent: false, originConversationId: rootCid,
    }, { envId: "local", summary: "Clean temp build cache", commands: ["echo clean"] }, ctx);
    expect(haRunOut.status).toBe("awaiting_orchestrator_decision");
    const haReqIdA = (haRunOut as { requestId: string }).requestId;
    await h.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets["T-R10-HOST-RACE"]!.status = "waiting";
    }, ctx);

    const haEnteredShow = createDeferred<void>();
    const releaseHaShow = createDeferred<void>();
    const haShowSpy = vi.spyOn(h.uiCards, "show").mockImplementation(async (raw, s, assertOrigin) => {
      if (s.toolCallId === "call-r10-ha-decide-a") {
        haEnteredShow.resolve();
        await releaseHaShow.promise;
      }
      return origShow(raw, s, assertOrigin);
    });

    const haDecidePromise = h._rt.hostActions.decide(
      { kind: "orchestrator", conversationId: rootCid, callId: "call-r10-ha-decide-a" },
      { requestId: haReqIdA, decision: "ask_user", reason: "Verify cache path" },
      ctx,
    );
    await haEnteredShow.promise;

    const newWaitB = await askUserForTicket(h as never, {
      ticketId: "T-R10-HOST-RACE", question: "New wait B supersedes host_action A?", options: sameOptions, showCard: true,
    }, { conversationId: rootCid, callId: "call-r10-ha-new-wait-b" }, ctx);

    releaseHaShow.resolve();
    const haDecideOut = await haDecidePromise;
    haShowSpy.mockRestore();

    expect(haDecideOut.status).toBe("already_resolved");
    const tkAfterHaRace = (await tkt(h, "T-R10-HOST-RACE"))!;
    expect(tkAfterHaRace.status).toBe("waiting");
    expect(tkAfterHaRace.waiting?.requestId).toBe(newWaitB.requestId);
    expect(tkAfterHaRace.waiting?.cardId).toBe(newWaitB.cardId);
    expect((await h.uiCards.get(newWaitB.cardId!))?.status).toBe("ready");
    expect((await h.actionConfirmations.getById(newWaitB.requestId, ctx))?.status).toBe("pending");
    expect((await h.actionConfirmations.getById(haReqIdA, ctx))?.status).toBe("denied");

    // --- 8. Astra R9 R4-18 Race 3: Concurrent same-`callId` & same-question invocations where 2nd mounts first -> 1st reuses UI deduplication WITHOUT cancelling active card ---
    await seedKuloTicket(h, "local", "T-R10-SAME-CALL", {
      title: "Same CallId Concurrent Replay", workspaceDir: fx.localEnvRoot, workerConversationId: 988,
      originConversationId: rootCid, originTopicId: "root", status: "waiting", runEpoch: 1,
      waiting: { reason: "coordinator", since: 1, detail: "init" },
    });
    const firstEnteredDupShow = createDeferred<void>();
    const releaseFirstDupShow = createDeferred<void>();
    let sameCallShowEntries = 0;
    const dupShowSpy = vi.spyOn(h.uiCards, "show").mockImplementation(async (raw, s, assertOrigin) => {
      if (s.toolCallId === "call-r10-dup-same") {
        sameCallShowEntries += 1;
        if (sameCallShowEntries === 1) {
          firstEnteredDupShow.resolve();
          await releaseFirstDupShow.promise;
        }
      }
      return origShow(raw, s, assertOrigin);
    });

    const dupFirstPromise = askUserForTicket(h as never, {
      ticketId: "T-R10-SAME-CALL", question: sameQuestion, options: sameOptions, showCard: true,
    }, { conversationId: rootCid, callId: "call-r10-dup-same" }, ctx);
    await firstEnteredDupShow.promise;

    const dupSecond = await askUserForTicket(h as never, {
      ticketId: "T-R10-SAME-CALL", question: sameQuestion, options: sameOptions, showCard: true,
    }, { conversationId: rootCid, callId: "call-r10-dup-same" }, ctx);
    expect((await h.uiCards.get(dupSecond.cardId!))?.status).toBe("ready");

    releaseFirstDupShow.resolve();
    const dupFirst = await dupFirstPromise;
    dupShowSpy.mockRestore();

    expect(dupFirst.requestId).toBe(dupSecond.requestId);
    expect(dupFirst.cardId).toBe(dupSecond.cardId);
    const tkAfterSameCall = (await tkt(h, "T-R10-SAME-CALL"))!;
    expect(tkAfterSameCall.status).toBe("waiting");
    expect(tkAfterSameCall.waiting?.requestId).toBe(dupSecond.requestId);
    expect(tkAfterSameCall.waiting?.cardId).toBe(dupSecond.cardId);
    expect((await h.actionConfirmations.getById(dupSecond.requestId, ctx))?.status).toBe("pending");
    const activeDupCard = (await h.uiCards.get(dupSecond.cardId!))!;
    expect(activeDupCard.status).toBe("ready");
    const dupStopBtn = activeDupCard.actions.find((a) => a.label === "Stop Task")!;
    await h.submitUiAction({
      cardId: activeDupCard.cardId, revision: activeDupCard.revision, actionId: dupStopBtn.id, values: {}, commandId: "cmd-r10-dup-same-stop",
    });
    expect((await tkt(h, "T-R10-SAME-CALL"))?.status).toBe("stopped");
  });
});
