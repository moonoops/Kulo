import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ChatAttachment, TicketRecord, WorkerReportRecord } from "@kulo/protocol";
import { expect, it } from "vitest";
import { evaluateInlineClaim } from "../packages/hub/src/android-delivery.js";
import { InlineDispatchWaiters } from "../packages/hub/src/hub-kernel-ports.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { enrichInspectResult, sumTicket } from "../packages/hub/src/ticket-inspection.js";
import { allToolResults, createHubFixture, reportTurn, sendAndWait, toolResultText, toolTurn } from "./helpers/hub-harness.js";

it("requires every live ACP receiver to fit and forgets each after abort, settlement or shutdown", async () => {
  const waiters = new InlineDispatchWaiters();
  const ticket = { id: "one", runEpoch: 3 } as TicketRecord;
  const result = { state: "ready", summary: "x" } as const;
  const subscribe = (ticketId: string, fits: boolean, abortSignal?: AbortSignal) => waiters.wait({
    ticketId, timeoutMs: 2000, abortSignal, isClosed: () => false, shouldWakeImmediately: async () => false,
    accept: t => t.runEpoch === ticket.runEpoch && fits,
  });
  expect(waiters.canReceive(ticket, result)).toBe(false);
  const cancel = new AbortController();
  const ready = subscribe(ticket.id, true), small = subscribe(ticket.id, false, cancel.signal);
  const other = subscribe("two", true);
  expect(waiters.canReceive(ticket, result)).toBe(false);
  expect(waiters.canReceive({ ...ticket, id: "two" }, result)).toBe(true);
  cancel.abort();
  await small;
  expect(waiters.canReceive(ticket, result)).toBe(true);
  expect(waiters.canReceive({ ...ticket, runEpoch: ticket.runEpoch + 1 }, result)).toBe(false);
  waiters.notify(ticket.id);
  await ready;
  expect(waiters.canReceive(ticket, result)).toBe(false);
  waiters.notifyAll();
  await other;
  expect(waiters.canReceive({ ...ticket, id: "two" }, result)).toBe(false);
});

it("returns only one inline claim with current checks and the original body, without persisting a second report", async () => {
  const request = "请整理三项开馆时间。", summary = "开馆时间有三种。", body = "周一 8 点、周六 9 点、周日 10 点。节假日未核实。";
  let receipt = "", step = 0;
  const { hub } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {} },
    orchestrator: ctx => {
      if (!step++) return toolTurn("kulo_dispatch", { inline_wait_ms: 4_000 });
      receipt = toolResultText(allToolResults(ctx, "kulo_dispatch").at(-1));
      return body;
    },
    worker: [reportTurn(summary, { deliverable: body })],
  });
  await sendAndWait(hub, request);
  const t = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)[0]!;
  expect(t).toMatchObject({ deliveryClaim: "claimed_inline", finalRelay: { state: "inline" }, inlineResult: { summary, deliverable: body } });
  expect(t.inlineResult).not.toHaveProperty("brief");
  expect(t.latestReport).not.toHaveProperty("brief");
  const entries = (await hub.rootConversation.entries({}, 100, undefined, BG)).items;
  expect(entries.filter(e => WorkerRelayEntry.is(e) && e.data.ticketId === t.id)).toHaveLength(0);
  const result = JSON.parse(receipt).inline_delivery;
  expect(result).toMatchObject({ summary, deliverable: body });
  expect(result.brief).toContain("Hub verification accepted");
  expect(result.brief).toContain(request);
});

it("keeps the Android image, ordinary file, overflow and blocker claim rules unchanged", () => {
  const image = { id: "one", kind: "image", mimeType: "image/png", name: "one.png" } as ChatAttachment;
  const ready = {state: "ready", summary: "ok", at: 1} as const;
  const claim = (report: WorkerReportRecord, android = true) => evaluateInlineClaim({
    ticket: (android ? {executionDomain: "android"} : {}) as TicketRecord, report, sources: [],
  }).canClaimInline;
  const pair = [image, {...image, id: "two"}];
  expect(claim({ ...ready, attachments: pair })).toBe(true);
  expect(claim({ ...ready, attachments: pair }, false)).toBe(false);
  expect(claim({ ...ready, attachments: [...pair, {...image, id: "three"}] })).toBe(false);
  expect(claim({ ...ready, attachments: [{ ...image, kind: "file" }] })).toBe(false);
  expect(claim({ ...ready, overflowAsset: { id: "internal", name: "report.md", size: 1, totalChars: 1 } })).toBe(false);
  expect(claim({ ...ready, state: "blocked" })).toBe(false);
});

it("keeps an empty workspace and a ready status distinct from staged changes and verified delivery", () => {
  const t = {
    id: "T-2", executionVersion: "member-v2", executionRoute: { kind: "own" }, status: "ready", title: "核对",
    workspaceStaging: { mode: "staged", stagedCwd: "/isolated", stagedDiff: { hasChanges: false } },
  } as TicketRecord;
  const summary = sumTicket(t, text => text);
  expect(summary.has_pending_staged_diff).toBe(false);
  expect(summary.state_label).not.toContain("ready for delivery");
  expect(summary.next_action).not.toContain("diff");
  const inspect = enrichInspectResult({status:"ready", pendingWorkspaceApply:false}, t.id);
  expect(inspect).not.toMatchObject({ state_label: "completed (ready for delivery)" });
});
