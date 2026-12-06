import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { validateUiCardInput } from "@kulo/protocol";
import { KuloStateDoc } from "@kulo/hub";
import {
  ActionConfirmationsDoc, KuloActionConfirmations, buildCustomizationConfirmCard, buildExternalPermissionCard,
  buildHostActionConfirmCard, buildMemoryServiceConfirmCard, buildStagedApplyConfirmCard, buildTicketDecisionCard,
  customizationValidateFingerprint, effectiveConfirmationEffect, ticketDecisionFingerprint,
} from "../packages/hub/src/action-confirmations.js";
import { AssistantCoordinator } from "../packages/hub/src/assistant-coordinator.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { isHomeAssistantPreDispatchError } from "../packages/hub/src/connectors/home-assistant.js";
import { DeliveryReceiptDoc, clientDeliveryIntent, deliveryReceiptKey } from "../packages/hub/src/delivery-receipts.js";
import { HindsightLocalService } from "../packages/hub/src/hindsight-service.js";
import { MemoryServiceDoc } from "../packages/hub/src/memory-service.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { injectEventToolsInTx } from "../packages/hub/src/tool-surface.js";
import { KuloUiCards } from "../packages/hub/src/ui-cards.js";
import {
  allToolResults, createHubFixture, lastUserText, reportTurn, toolResultText, toolResults, toolTurn,
} from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
});

type Hub = Awaited<ReturnType<typeof createHubFixture>>["hub"];
const tkt = async (hub: Hub, id: string) => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];
const rootCards = (hub: Hub) => hub.uiCards.snapshot(Number(hub.rootConversation.id));
const say = async (hub: Hub, text: string) => (await hub.sendUserMessage(text)).wait(ctx);
const waitCardId = (hub: Hub, id: string) =>
  waitFor(async () => {
    const t = await tkt(hub, id);
    return t?.status === "waiting" && t.waiting?.cardId ? t.waiting.cardId : undefined;
  }, 15_000);
const clickCard = async (hub: Hub, cardId: string, label: string, commandId: string) => {
  const c = (await hub.uiCards.get(cardId))!;
  const btn = c.actions.find((a) => a.label === label)!;
  const res = await hub.submitUiAction({ cardId: c.cardId, revision: c.revision, actionId: btn.id, values: {}, commandId });
  return { btn, res };
};

describe("Action Confirmations, Smart Judgment & Interactive Cards", () => {
  it("produces GenUI-valid confirmation cards and binds decision/customization fingerprints", () => {
    const defIds = ["confirm", "cancel", "manual"];
    const cards = [
      { built: buildCustomizationConfirmCard("spacing", ["packages/web/src/App.tsx"]), ids: defIds },
      {
        built: buildExternalPermissionCard("Run test?", [{ id: "allow-once", label: "Allow" }, { id: "deny", label: "Deny" }], "ext"),
        ids: ["allow-once", "deny", "manual"],
      },
      {
        built: buildStagedApplyConfirmCard({
          ticketId: "T-0001", sensitivePaths: [".github/workflows/ci.yml"], conflictFiles: ["src/index.ts"], allowConflicts: true,
        }),
        ids: defIds,
      },
      {
        built: buildMemoryServiceConfirmCard({ operation: "uninstall", title: "Uninstall", deviceName: "Mac", changes: ["del"] }),
        ids: defIds,
      },
      {
        built: buildHostActionConfirmCard({ envName: "Mac", summary: "uv", commands: ["brew install uv"], cwd: "/Users/demo" }),
        ids: defIds,
      },
    ];
    for (const c of cards) {
      expect(() => validateUiCardInput(c.built.input)).not.toThrow();
      expect(c.built.logicalIds).toEqual(c.ids);
    }

    const dec = buildTicketDecisionCard({
      title: "Install",
      question: "Port 8888 busy?",
      options: [
        { id: "reuse", label: "Reuse", tone: "primary" }, { id: "new_port", label: "New", tone: "secondary" },
        { id: "abort_task", label: "Stop", tone: "secondary", action: "stop" },
      ],
    });
    expect(() => validateUiCardInput(dec.input)).not.toThrow();
    expect(dec.logicalIds).toEqual(["reuse", "new_port", "abort_task", "manual"]);
    expect(dec.input.actions.map((a) => [a.id, a.kind])).toEqual([
      ["choice_0", "submit"], ["choice_1", "submit"], ["choice_2", "cancel"], ["manual", "submit"],
    ]);

    const fpR = ticketDecisionFingerprint({
      ticketId: "T-0001", runEpoch: 1, question: "Go?", options: [{ id: "end", label: "End", action: "reply" }],
    });
    const fpS = ticketDecisionFingerprint({
      ticketId: "T-0001", runEpoch: 1, question: "Go?", options: [{ id: "end", label: "End", action: "stop" }],
    });
    expect(fpR).not.toBe(fpS);
    const cfp = customizationValidateFingerprint("custom-1", 2, ["packages/web/src/App.tsx"]);
    expect(cfp).not.toBe(customizationValidateFingerprint("custom-1", 3, ["packages/web/src/App.tsx"]));
    expect(cfp).not.toBe(customizationValidateFingerprint("custom-1", 2, ["packages/web/src/App.tsx", "packages/web/src/evil.ts"]));
  });

  it("merges sensitive staged changes directly by default and escalates on ask_user", async () => {
    const pDir = useTempDir("kulo-cfm-p-");
    fs.writeFileSync(path.join(pDir, "README.md"), "# D\n");
    let mode: "direct" | "ask_user" = "direct";
    let lastApply = "";
    let pid = "";
    const fx = await createHubFixture({
      enableLocalEnv: true,
      orchestrator: (c) => {
        const res = toolResults(c, "kulo_apply_staged_changes")[0];
        if (res) {
          lastApply = toolResultText(res);
          return "done";
        }
        const user = lastUserText(c);
        if (user.includes("[KULO_WORKER_RELAY]")) {
          const tid = /(T-\d{4})/.exec(user)?.[1] ?? "T-0001";
          return toolTurn("kulo_apply_staged_changes", {
            command_id: `ap-${mode}-${tid}`, ticket_id: tid, ...(mode === "ask_user" ? { ask_user: true } : {}),
          });
        }
        if (user.includes("kulo.ui.action")) return "merged";
        if (toolResults(c).length === 0) {
          return toolTurn("kulo_dispatch", {
            command_id: `d-${mode}`, title: "wf", goal: "wf", scope: ".github/workflows/", role: "coder", project_id: pid,
            workspace_mode: "staged",
          });
        }
        return "dispatched";
      },
      worker: (c) => {
        if (allToolResults(c, "kulo_report").length > 0) return "Done";
        if (allToolResults(c, "write").length === 0) {
          return toolTurn(
            "write",
            mode === "direct"
              ? { path: ".github/workflows/ci.yml", content: "name: DirectCI\n" }
              : { path: ".github/workflows/release.yml", content: "name: ReleaseCI\n" },
          );
        }
        return reportTurn("Added");
      },
    });

    pid = (await fx.hub.projects.create({ commandId: "p-cfm", name: "Cfm", deviceId: "local", workspaceDir: pDir })).id;
    await fx.hub.sendUserMessage("ci");
    await waitFor(() => fs.existsSync(path.join(pDir, ".github/workflows/ci.yml")), 12_000);
    expect(await rootCards(fx.hub)).toHaveLength(0);

    mode = "ask_user";
    lastApply = "";
    await fx.hub.sendUserMessage("release");
    await waitFor(() => lastApply.includes("awaiting_user_confirmation"), 12_000);
    expect(fs.existsSync(path.join(pDir, ".github/workflows/release.yml"))).toBe(false);

    const card = (await rootCards(fx.hub))[0]!;
    expect((await clickCard(fx.hub, card.cardId, "允许", "cfm-sens")).res.status).toBe("submitted");
    expect(fs.readFileSync(path.join(pDir, ".github/workflows/release.yml"), "utf8")).toBe("name: ReleaseCI\n");
  });

  it("handles external permissions, customization validate, and Hindsight uninstall/disable", async () => {
    let extStep: "direct" | "ask_user" | "chat_settle" = "direct";
    let customAsk = false;
    let memFlow: "uninstall" | "disable" = "uninstall";
    let memStep = 0;
    let lastTxt = "";
    let installed = true;

    vi.spyOn(HindsightLocalService.prototype, "inspect").mockImplementation(async () => ({
      installed,
      running: installed,
      platform: "darwin",
      deviceName: "Macmini.local",
      ...(installed ? { endpoint: "http://127.0.0.1:18888", phase: "running" } : { phase: "absent" }),
    }));
    const unSpy = vi.spyOn(HindsightLocalService.prototype, "uninstall").mockImplementation(async () => {
      installed = false;
      return { installed: false, running: false, platform: "darwin", deviceName: "Macmini.local", phase: "absent" };
    });

    const fx = await createHubFixture({
      enableLocalEnv: true,
      config: { customization: { dataDir: useTempDir("kulo-cd-"), sourceRoot: useTempDir("kulo-cs-"), nodePath: process.execPath } },
      orchestrator: (c) => {
        const user = lastUserText(c);
        const last = c.messages.at(-1);
        if (last?.role === "toolResult") {
          lastTxt = toolResultText(last);
          if (last.toolName === "kulo_settings_read") return toolTurn("kulo_memory_service_read", {});
          if (last.toolName === "kulo_memory_service_read") {
            return toolTurn(
              "kulo_memory_service_prepare",
              memFlow === "uninstall"
                ? { operation: "uninstall", config: JSON.stringify({ deleteData: true }) }
                : { operation: "disable" },
            );
          }
          if (last.toolName === "tool_search") return toolTurn("kulo_settings_read", { section: "identity" });
          return lastTxt.includes("awaiting_user_confirmation") ? "confirm" : "[COORDINATOR_OK]";
        }
        if (user.includes("ext") || user.includes("deny")) {
          if (extStep === "direct") {
            return toolTurn("kulo_external_permission", {
              ticket_id: "T-EXT1", run_epoch: 1, permission_id: "perm-1", mode: "decide", choice_id: "allow-once",
            });
          }
          if (extStep === "ask_user") {
            return toolTurn("kulo_external_permission", {
              ticket_id: "T-EXT1", run_epoch: 1, permission_id: "perm-2", mode: "ask_user", reason: "push",
            });
          }
          return toolTurn("kulo_external_permission", {
            ticket_id: "T-EXT1", run_epoch: 1, permission_id: "perm-2", mode: "decide", choice_id: "deny",
          });
        }
        if (user.includes("custom")) {
          const req = customAsk ? { session_id: "cs-1", ask_user: true } : { session_id: "cs-1" };
          return toolTurn("kulo_customization", { action: "validate", request: JSON.stringify(req) });
        }
        memStep += 1;
        if (memFlow === "uninstall" && memStep === 1) return toolTurn("tool_search", { query: "读取设置 identity 长期记忆", limit: 3 });
        if (memFlow === "uninstall" && memStep === 2) return toolTurn("kulo_settings_read", { section: "identity" });
        return toolTurn("kulo_memory_service_read", {});
      },
    });

    const choices = [{ id: "allow-once", label: "Allow" }, { id: "deny", label: "Deny" }];
    const reqSpy = vi.spyOn(fx.hub.envManager, "requestExternalAgent").mockResolvedValue({
      type: "run",
      run: {
        id: "run-1", taskId: "T-EXT1", runEpoch: 1, kind: "codex", state: "running", text: "", events: [],
        permissions: [{ id: "perm-2", title: "git push?", choices }], nextSequence: 2,
      },
    });
    const valSpy = vi.fn(async () => ({ id: "cs-1", status: "pending", result: "ok" }));
    vi.spyOn(fx.hub, "customizationService").mockResolvedValue({
      status: vi.fn(async () => ({
        currentVersion: "0.1.0", currentReleaseId: "r1", pendingReleaseId: null, hasPendingUpdate: false,
        sourceCustomizationAvailable: true, officialUpdatesAvailable: false,
        session: { id: "cs-1", summary: "css", status: "prepared", revision: 2, changedFiles: ["packages/web/src/kulo.css"] },
      })),
      validateAndStage: valSpy,
      close: vi.fn(async () => {}),
    } as never);

    await fx.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets["T-EXT1"] = {
        id: "T-EXT1",
        title: "Codex",
        goal: "g",
        scope: "r",
        role: "coder",
        envId: "local",
        workspaceDir: fx.localEnvRoot,
        workerConversationId: 999,
        originConversationId: Number(fx.hub.rootConversation.id),
        originTopicId: "root",
        status: "running",
        runEpoch: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        externalExecution: {
          binding: { kind: "codex", envId: "local" }, runId: "run-1",
          pendingPermissions: [{ id: "perm-1", title: "test?", choices }, { id: "perm-2", title: "push?", choices }],
        },
      } as never;
      await injectEventToolsInTx(tx, fx.hub.rootConversation.id, ["kulo_external_permission", "kulo_customization"]);
    }, ctx);

    await say(fx.hub, "ext 1");
    expect(reqSpy).toHaveBeenCalledWith("local", { operation: "respond", runId: "run-1", permissionId: "perm-1", choiceId: "allow-once" });
    expect(await rootCards(fx.hub)).toHaveLength(0);

    extStep = "ask_user";
    await say(fx.hub, "ext 2");
    expect(lastTxt).toContain("awaiting_user_confirmation");
    const pCard = (await rootCards(fx.hub))[0]!;
    expect(pCard.status).toBe("ready");

    extStep = "chat_settle";
    await say(fx.hub, "deny push");
    expect(reqSpy).toHaveBeenCalledWith("local", { operation: "respond", runId: "run-1", permissionId: "perm-2", choiceId: "deny" });
    expect(await fx.hub.uiCards.get(pCard.cardId)).toMatchObject({ status: "submitted", resultSummary: "已通过对话处理" });

    await say(fx.hub, "custom direct");
    expect(valSpy).toHaveBeenCalledTimes(1);
    customAsk = true;
    await say(fx.hub, "custom ask");
    expect(valSpy).toHaveBeenCalledTimes(1);
    expect(lastTxt).toContain("awaiting_user_confirmation");

    await say(fx.hub, "uninstall");
    await waitFor(() => unSpy.mock.calls.length === 1 && !installed, 6_000);
    expect(unSpy.mock.calls[0]?.[0]?.deleteData).toBe(true);
    const mDoc = await fx.hub.harness.snapshot(MemoryServiceDoc, ctx);
    expect(Object.values(mDoc?.jobs ?? {}).some((j) => j.view.operation === "uninstall" && j.view.status === "succeeded")).toBe(true);

    memFlow = "disable";
    await say(fx.hub, "disable");
    expect(lastTxt).toContain('"status":"disabled"');
  });

  it("enforces coordinator-first blocked judgment, kulo_ticket_ask_user, atomic stop, P0-1/2/4", async () => {
    let mode: "coord_solve" | "ask_user" | "stop_card" | "p04" = "coord_solve";
    let workerRuns = 0;
    let activeTid = "";
    let rawUiAct = "";
    let waitReason = "";

    const fx = await createHubFixture({
      enableLocalEnv: true,
      orchestrator: (c) => {
        const user = lastUserText(c);
        const tools = toolResults(c);
        if (user.includes("[KULO_WORKER_RELAY]") && user.includes("State: blocked")) {
          activeTid = /(T-\d{4})/.exec(user)![1]!;
          if (mode === "coord_solve") {
            return tools.some((m) => m.toolName === "kulo_steer")
              ? "[COORDINATOR_OK]"
              : toolTurn("kulo_steer", { command_id: `co-${activeTid}`, ticket_id: activeTid, text: "reuse 8888" });
          }
          if (tools.some((m) => m.toolName === "kulo_ticket_ask_user")) return "confirm";
          return toolTurn("kulo_ticket_ask_user", {
            ticket_id: activeTid,
            question: "Port 8888?",
            options: [
              { id: "reuse", label: "Reuse 8888", tone: "primary", action: "reply" },
              { id: "stop_now", label: "Stop Task", tone: "secondary", action: "stop" },
            ],
          });
        }
        if (mode === "p04" && user.includes("[KULO_WORKER_RELAY]") && user.includes("State: ready")) {
          const tid = /(T-\d{4})/.exec(user)![1]!;
          return tools.some((m) => m.toolName === "kulo_apply_staged_changes")
            ? "confirm"
            : toolTurn("kulo_apply_staged_changes", { command_id: `ap-${tid}`, ticket_id: tid, ask_user: true });
        }
        if (user.includes("new-port")) {
          return tools.some((m) => m.toolName === "kulo_steer")
            ? "ok"
            : toolTurn("kulo_steer", { command_id: `cs-${activeTid}`, ticket_id: activeTid, text: "new port" });
        }
        if (user.includes("stop-chat")) {
          return tools.some((m) => m.toolName === "kulo_stop")
            ? "ok"
            : toolTurn("kulo_stop", { ticket_id: activeTid, reason: "chat stop" });
        }
        if (user.includes("kulo.ui.action")) {
          rawUiAct = user;
          return "stopped";
        }
        return "ok";
      },
      worker: (c) => {
        const steered = c.messages.some(
          (m) =>
            m.role === "user" &&
            typeof m.content === "string" &&
            (m.content.includes("主控补充引导") || m.content.includes("Follow-Up / Resume Instructions")),
        );
        const reps = allToolResults(c, "kulo_report").length;
        if (steered) {
          if (reps >= 2) return "Done";
          if (mode === "p04" && allToolResults(c, "write").length === 0) {
            return toolTurn("write", { path: ".github/workflows/p04.yml", content: "name: P04\n" });
          }
          return reportTurn("Done");
        }
        if (reps >= 1) return "Parked";
        workerRuns += 1;
        return toolTurn("kulo_report", { state: "blocked", summary: "need input", question: "go?", options: ["go", "stop"] });
      },
    });
    const disp = (commandId: string, extra: Record<string, unknown> = {}) =>
      fx.hub.dispatchTicket({ commandId, title: commandId, goal: "g", scope: "local", role: "coder", ...extra });

    const t1 = await disp("coord-1");
    await waitFor(async () => {
      const t = await tkt(fx.hub, t1.id);
      if (t?.status === "waiting" && t.waiting?.reason && !waitReason) waitReason = t.waiting.reason;
      return t?.status === "ready";
    }, 15_000);
    expect(waitReason === "" || waitReason === "coordinator").toBe(true);
    expect(await rootCards(fx.hub)).toHaveLength(0);

    mode = "ask_user";
    const t2 = await disp("coord-2");
    const c2Id = await waitCardId(fx.hub, t2.id);
    const s2 = await tkt(fx.hub, t2.id);
    expect(s2?.waiting?.reason).toBe("user");
    expect(s2?.waiting?.options?.map((o) => o.label)).toEqual(["Reuse 8888", "Stop Task"]);
    await say(fx.hub, "new-port");
    await waitFor(async () => (await tkt(fx.hub, t2.id))?.status === "ready", 15_000);
    expect(await fx.hub.uiCards.get(c2Id)).toMatchObject({ status: "submitted", resultSummary: "已通过对话处理" });

    mode = "stop_card";
    const r0 = workerRuns;
    const t3 = await disp("stop-1");
    const { btn: b3, res: r3 } = await clickCard(fx.hub, await waitCardId(fx.hub, t3.id), "Stop Task", "c-stop-1");
    expect(b3.kind).toBe("cancel");
    expect(r3).toMatchObject({ status: "cancelled", card: { resultSummary: "已停止任务" } });
    await waitFor(() => rawUiAct.includes("kulo.ui.action"), 10_000);
    expect(rawUiAct.startsWith('{"type":"kulo.ui.action"')).toBe(true);
    expect(JSON.parse(rawUiAct)).toMatchObject({
      type: "kulo.ui.action", systemEffect: { kind: "ticket_stopped", ticketId: t3.id, reason: "Stop Task" },
    });
    expect(await tkt(fx.hub, t3.id)).toMatchObject({ status: "stopped", stoppedReason: "Stop Task", cleanupPending: false });
    expect(workerRuns).toBe(r0 + 1);

    const t4 = await disp("stop-2");
    const c4 = (await fx.hub.uiCards.get(await waitCardId(fx.hub, t4.id)))!;
    const b4 = c4.actions.find((a) => a.label === "Stop Task")!;
    const sub4 = () =>
      fx.hub.submitUiAction({ cardId: c4.cardId, revision: c4.revision, actionId: b4.id, values: {}, commandId: "c-stop-2" });
    const sp4 = vi.spyOn(fx.hub.mediaJobs, "list").mockRejectedValueOnce(new Error("p2 err"));
    await expect(sub4()).rejects.toThrow("p2 err");
    sp4.mockRestore();
    expect((await fx.hub.harness.snapshot(KuloProjectsDoc, ctx))?.cancellations?.[t4.id]).toBeDefined();
    expect((await sub4()).deduplicated).toBe(true);
    expect((await fx.hub.harness.snapshot(KuloProjectsDoc, ctx))?.cancellations?.[t4.id]).toBeUndefined();
    expect(await tkt(fx.hub, t4.id)).toMatchObject({ status: "stopped", cleanupPending: false });

    const t5 = await disp("leg-stop");
    const c5Id = await waitCardId(fx.hub, t5.id);
    const sp5 = vi.spyOn(fx.hub.mediaJobs, "list").mockRejectedValueOnce(new Error("p1 crash"));
    const stArgs = { ticketId: t5.id, commandId: "cmd-leg-s", text: "End", decisionOptionId: "stop_now" };
    await expect(fx.hub.steerTicket(stArgs)).rejects.toThrow("p1 crash");
    sp5.mockRestore();
    expect((await fx.hub.harness.snapshot(DeliveryReceiptDoc, deliveryReceiptKey("cmd-leg-s"), ctx))?.phase).toBe("admitted");
    const d5 = await fx.hub.steerTicket(stArgs);
    expect(d5).toMatchObject({ status: "stopped", stoppedReason: "End" });
    expect(d5.cleanupPending).toBeFalsy();
    expect((await fx.hub.harness.snapshot(DeliveryReceiptDoc, deliveryReceiptKey("cmd-leg-s"), ctx))?.phase).toBe("complete");
    expect((await fx.hub.uiCards.get(c5Id))?.status).toBe("cancelled");
    expect((await fx.hub.steerTicket(stArgs)).status).toBe("stopped");

    const t6 = await disp("chat-stop");
    const c6Id = await waitCardId(fx.hub, t6.id);
    await say(fx.hub, "stop-chat");
    expect((await tkt(fx.hub, t6.id))?.status).toBe("stopped");
    expect(await fx.hub.uiCards.get(c6Id)).toMatchObject({ status: "cancelled", resultSummary: "任务已停止" });

    mode = "p04";
    const pDir = useTempDir("kulo-p04-");
    fs.writeFileSync(path.join(pDir, "README.md"), "# P04\n");
    const proj = await fx.hub.projects.create({ commandId: "p04-p", name: "P04", deviceId: "local", workspaceDir: pDir });
    const t7 = await disp("p04-1", { scope: ".github/workflows/", projectId: proj.id, workspaceMode: "staged" });
    const dc7 = await waitCardId(fx.hub, t7.id);
    const mkExtra = async (callId: string, fp: string, runEpoch: number, label: string, action?: "stop") => {
      const opts = [{ id: callId, label, ...(action ? { action } : {}) }];
      const built = buildTicketDecisionCard({ title: t7.title, question: label, options: opts });
      return fx.hub.actionConfirmations.ensurePendingCard({
        conversationId: Number(fx.hub.rootConversation.id), ticketId: t7.id, callId, kind: "ticket_decision", fingerprint: fp,
        cardInput: built.input, logicalIds: built.logicalIds,
        payload: { kind: "ticket_decision", ticketId: t7.id, runEpoch, question: label, options: opts },
      });
    };
    const { confirmation: staleC } = await mkExtra("stale", "stale-fp", 1, "End", "stop");
    await fx.hub.steerTicket({ ticketId: t7.id, commandId: "p04-go", text: "go" });
    const stagedId = await waitFor(async () => {
      const t = await tkt(fx.hub, t7.id);
      if (t?.status !== "ready" || !t.workspaceStaging?.stagedDiff?.hasChanges) return undefined;
      return (await rootCards(fx.hub)).find((c) => c.title === "确认合并高风险改动" && c.status === "ready")?.cardId;
    }, 15_000);
    expect((await fx.hub.uiCards.get(dc7))?.status).toBe("submitted");
    expect((await fx.hub.uiCards.get(staleC.cardId!))?.status).toBe("cancelled");
    expect((await fx.hub.uiCards.get(stagedId))?.status).toBe("ready");

    const { confirmation: lateC } = await mkExtra("late", "late-fp", 2, "End", "stop");
    expect((await clickCard(fx.hub, lateC.cardId!, "End", "late-click")).res.card?.resultSummary).toBe("任务已完成");
    const afterL = await tkt(fx.hub, t7.id);
    expect(afterL?.status).toBe("ready");
    expect(fs.existsSync(afterL!.workspaceStaging!.stagedCwd!)).toBe(true);

    const { confirmation: manC } = await mkExtra("man", "man-fp", 2, "Ok");
    const manAct = Object.entries(manC.actionMap).find(([, l]) => l === "manual")![0]!;
    await fx.hub.actionConfirmations.resolveFromUiSubmit(manC.cardId!, manAct, { instruction: "alt" });

    const dispC = await fx.hub.actionConfirmations.createPendingOrchestratorRequest({
      conversationId: Number(fx.hub.rootConversation.id),
      kind: "host_action",
      fingerprint: "disp-fp",
      payload: {
        kind: "host_action", envId: "local", envName: "local", summary: "cmd", commands: ["echo hi"], ticketId: t7.id, runEpoch: 2,
      },
    });
    await fx.hub.actionConfirmations.resolveProgrammatically(dispC.id, {
      status: "approved", selectedChoiceId: "confirm", resultSummary: "ok", markExecuted: false,
    });
    expect(await fx.hub.actionConfirmations.markDispatched(dispC.id)).toBe(true);

    await fx.hub.closeTicket({ ticketId: t7.id, commandId: "cls-p04", kind: "obsolete", reason: "drop" });
    expect(await fx.hub.uiCards.get(stagedId)).toMatchObject({ status: "cancelled", resultSummary: "任务已关闭" });
    const cDoc = await fx.hub.harness.snapshot(ActionConfirmationsDoc, ctx);
    expect(cDoc?.byId?.[manC.id]).toMatchObject({ status: "denied", executed: true, effect: "confirmed" });
    expect(cDoc?.byId?.[dispC.id]).toMatchObject({ status: "approved", effect: "dispatched" });
    expect(cDoc?.byId?.[dispC.id]?.executed).not.toBe(true);
  }, 45_000);
});

describe("External Action Anti-Replay, Error Classification & Startup Reconciliation", () => {
  it("prevents double execution, rolls back preDispatch, locks unknown outcomes", async () => {
    const ledger = new AssistantLedger({ stateDir: useTempDir("kulo-l2-") });
    registerCleanup(() => ledger.close());
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, ctx);
    registerCleanup(() => harness.close(ctx));

    let execCount = 0;
    const gate = Promise.withResolvers<{ ok: boolean; preDispatch?: boolean; error?: string }>();
    let nextRes = () => gate.promise;
    const coord = new AssistantCoordinator({
      harness,
      ledger,
      ambientModel: {} as never,
      agentName: () => "Kulo",
      envDisplayName: () => "Mac",
      isForegroundBusy: () => false,
      redact: (t) => t,
      createDetachedOrchestratorConversation: async () => harness.create(ctx),
      onItemsChanged: () => {},
      onTopicsChanged: () => {},
      executePendingAction: async () => {
        execCount += 1;
        return nextRes();
      },
    });
    const find = async (id: string) => ((await harness.snapshot(AssistantDoc, ctx))?.items ?? []).find((i) => i.id === id);
    const confirm = (itemId: string, expectedRevision: number, commandId: string) =>
      coord.performItemAction({
        itemId, expectedRevision, action: "confirm_action",
        intent: clientDeliveryIntent({ type: "assistant.item_action", itemId, expectedRevision, action: "confirm_action", commandId }),
      });
    const propose = (key: string, extra: Record<string, unknown> = {}) =>
      coord.proposeDecisionCard({
        situationKey: key,
        sourceApp: "com.readdle.SparkDesktop",
        sourceLabel: "Spark",
        title: key,
        summary: "draft",
        pendingAction: {
          actionId: `act-${key}`, kind: "spark_create_draft", label: "OK", targetLabel: "a@b.com", previewText: "body",
          driverId: "spark-mail", operation: "create_draft", params: { body: "b" }, ...extra,
        },
      });

    const c1 = await propose("mail:1");
    const p1 = confirm(c1.id, c1.revision, "cmd-a");
    await waitFor(() => execCount === 1);
    await expect(confirm(c1.id, c1.revision, "cmd-b")).rejects.toMatchObject({ status: 409 });
    gate.resolve({ ok: true });
    await p1;
    expect(execCount).toBe(1);

    const c2 = await propose("mail:2");
    nextRes = async () => ({ ok: false, preDispatch: true, error: "Spark offline" });
    await expect(confirm(c2.id, c2.revision, "pre-1")).rejects.toMatchObject({ code: "assistant_action_failed" });
    const rb = (await find(c2.id))!;
    expect(rb.pendingAction?.executionState).toBe("none");
    expect(rb.revision).toBeGreaterThan(c2.revision);
    expect(rb.pendingAction?.lastError).toContain("Spark offline");
    nextRes = async () => ({ ok: true });
    await confirm(rb.id, rb.revision, "pre-2");
    expect(await find(c2.id)).toBeUndefined();

    const c3 = await propose("lark:3");
    nextRes = async () => ({ ok: false, preDispatch: false, error: "timeout" });
    await expect(confirm(c3.id, c3.revision, "unk-1")).rejects.toMatchObject({ code: "assistant_action_unknown" });
    const unk = (await find(c3.id))!;
    expect(unk.pendingAction?.executionState).toBe("unknown");
    await expect(confirm(unk.id, unk.revision, "unk-2")).rejects.toMatchObject({ code: "action_outcome_unknown", status: 409 });
    await coord.performItemAction({ itemId: unk.id, expectedRevision: unk.revision, action: "acknowledge" });
    expect(await find(c3.id)).toBeUndefined();

    const c4 = await propose("ha:4", { executionState: "dispatched", dispatchedAt: Date.now() - 5_000 });
    expect(await coord.reconcileDispatchedActions()).toBe(1);
    expect((await find(c4.id))?.pendingAction?.executionState).toBe("unknown");

    const errCases: Array<[Error, boolean]> = [
      [Object.assign(new Error("b"), { code: "ha_physical_security_blocked" }), true],
      [Object.assign(new Error("r"), { code: "ECONNREFUSED" }), true], [Object.assign(new Error("403"), { status: 403 }), true],
      [Object.assign(new Error("t"), { code: "ETIMEDOUT" }), false], [Object.assign(new Error("502"), { status: 502 }), false],
      [new Error("socket drop"), false],
    ];
    for (const [err, exp] of errCases) {
      expect(isHomeAssistantPreDispatchError(err)).toBe(exp);
    }

    const cfms = new KuloActionConfirmations({ harness, uiCards: new KuloUiCards({ harness }) });
    const cr = await cfms.createPendingOrchestratorRequest({
      conversationId: 1, kind: "host_action", fingerprint: "fp-h1",
      payload: { kind: "host_action", envId: "local", envName: "Mac", summary: "r", commands: ["echo hi"], ticketId: "t-w" },
    });
    expect(effectiveConfirmationEffect(cr)).toBe("none");
    expect(await cfms.markDispatched(cr.id)).toBe(true);
    expect(await cfms.markDispatched(cr.id)).toBe(false);
    expect(await cfms.reconcileDispatchedOnStartup()).toMatchObject([{ id: cr.id, effect: "unknown" }]);
    expect(await cfms.reconcileDispatchedOnStartup()).toHaveLength(0);
  });
});
