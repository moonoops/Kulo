import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExternalAgentRun, TicketRecord } from "@kulo/protocol";
import { evaluateWorkVerification, writeTicketDeliveryReceipt } from "../packages/hub/src/work-verification.js";
import { transitionTicketStatus } from "../packages/hub/src/state.js";
import { workerRelayKey } from "../packages/hub/src/scheduler-relay.js";
import { measureExecution } from "../scripts/eval/execution-measurement.js";
import { readKeys, readManifest, type Evidence, type Replay } from "../scripts/eval/contracts.js";
import { runIsolated } from "../scripts/eval/runner.js";
import { scoreRun } from "../scripts/eval/scoring.js";

const origin = { conversationId: 33, sourceEntryId: 71, receivedAt: 12000 };
const hidden = "private-sentinel";
function ticket(): TicketRecord {
  return {
    id: hidden, commandId: hidden, title: hidden, role: hidden, goal: hidden, scope: hidden, envId: hidden,
    workspaceDir: hidden, originConversationId: 33, workerConversationId: 4, runEpoch: 2,
    status: "ready", createdAt: 12043, queuedAt: 12043, startedRunningAt: 12062, completedAt: 13005, updatedAt: 13008,
    latestReport: { state: "ready", summary: "Tests passed", deliverable: "Tests passed", at: 13004 },
    executionVersion: "member-v2", executionRoute: { version: 1, kind: "own", requiredMemberIds: [], sourceEntryIds: [60, 71], revision: 1 },
  };
}
const usage = { input: 2, output: 3, cacheRead: 17, cacheWrite: 1, totalTokens: 23 };
const run: ExternalAgentRun = {
  id: hidden, taskId: "main-brain-conv-33", runEpoch: 2, state: "completed", kind: "antigravity", text: hidden,
  events: [
    { at: 200, sequence: 1, type: "state", text: hidden },
    { at: 215, sequence: 2, type: "thought", text: hidden },
    { at: 300, sequence: 3, type: "message", text: hidden },
  ],
  nextSequence: 4, permissions: [], tokenUsage: usage,
};
const request = { requestId: hidden, runEpoch: 2, sourceEntryId: 71 };
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../scripts/eval", name), "utf8"));

describe("case measurements", () => {
  it("retains the first slot acquisition through a wait without assigning a new timestamp to old work", () => {
    const t = { ...ticket(), runEpoch: 1, status: "queued" as const, startedRunningAt: undefined, accumulatedRunningMs: 0 };
    transitionTicketStatus(t, "running", 12062);
    transitionTicketStatus(t, "waiting", 12100);
    expect(measureExecution({ origin, tickets: [t] }).stages[0]).toMatchObject({ queuedMs: 19, firstStartMs: 62 });
    transitionTicketStatus(t, "queued", 12400);
    transitionTicketStatus(t, "running", 12500);
    transitionTicketStatus(t, "ready", 13000);
    expect(measureExecution({ origin, tickets: [t] }).stages[0]).toMatchObject({ firstStartMs: 62, queuedMs: null, activeMs: 538 });
    const legacy = { ...t, firstStartedAt: undefined, status: "queued" as const };
    transitionTicketStatus(legacy, "running", 13800);
    expect(legacy.firstStartedAt).toBeUndefined();
  });

  it("binds an operation to the current source, child epoch, review and publication", () => {
    const root = ticket();
    root.verification = evaluateWorkVerification({ ticket: root, authorizationCurrent: true, now: 13010 });
    expect(writeTicketDeliveryReceipt(root, hidden, 13020)).toBeDefined();
    const worker = { ...ticket(), id: "child", commandId: "another" };
    const key = workerRelayKey(worker);
    const child: TicketRecord = {
      ...worker, executionRoute: {
        kind: "assignment", version: 1, revision: 1, parentId: root.id, parentEpoch: 2,
        receipt: { runEpoch: 2, key, receivedAt: 12600 },
        accepted: { runEpoch: 2, key, at: 12700, feedback: hidden },
        history: [{ runEpoch: 1, key: hidden, at: 12400, feedback: hidden, outcome: "revise" }],
      },
    };
    const other = { ...ticket(), originConversationId: 35 };
    const client = { ...origin, ackToStatusPaintMs: 17, ackToWordsPaintMs: 97 };
    const m = measureExecution({ origin, tickets: [other, child, root], client });
    expect(m.stages).toMatchObject([
      { ticket: 1, parent: null, operation: 1, epoch: 2, queuedMs: 19, verifiedMs: 1010, deliveredMs: 1020 },
      { ticket: 2, parent: 1, operation: 2, epoch: 2, reworks: 1, parentAcceptedMs: 700, deliveredMs: null },
    ]);
    expect(m.client).toMatchObject({ ackToStatusPaintMs: 17, ackToWordsPaintMs: 97, ackToOpenableMs: null });
    expect(JSON.stringify(m)).not.toContain(hidden);
    child.latestReport!.summary = "replaced in the same epoch";
    expect(measureExecution({ origin, tickets: [root, child] }).stages[1]?.parentAcceptedMs).toBeNull();
    root.runEpoch++;
    const changed = measureExecution({ origin, tickets: [root, child], client: { ...client, sourceEntryId: 1 } });
    expect(changed.stages).toMatchObject([{ deliveredMs: null, verifiedMs: null }]);
    expect(changed.client.ackToWordsPaintMs).toBeNull();
  });

  it("counts disjoint request snapshots once, without leaking IDs, tool values or per-account data", () => {
    const root = ticket();
    root.externalExecution = { runId: "external", binding: { kind: "antigravity", envId: hidden } };
    const childRun = { ...run, id: "external", taskId: root.id };
    const older = { ...run, nextSequence: 3, tokenUsage: { ...usage, output: 1 } };
    const wrong = { ...run, runEpoch: 1, nextSequence: 9 };
    const m = measureExecution({
      origin, tickets: [root], runs: [childRun, older, run, wrong], mainRequests: [request, request],
      tools: [{ ok: false, code: "invalid_input", elapsedMs: 30 }, { ok: false, code: hidden, elapsedMs: 20 }],
    });
    expect(m.external).toMatchObject([{ ticket: null, firstMessageFromRunMs: 100 }, { ticket: 1 }]);
    expect(m.reportedUsage).toEqual({ input: 4, output: 6, cacheRead: 34, cacheWrite: 2, totalTokens: 46 });
    expect(m.tools).toMatchObject({ errors: { input: 1, other: 1 }, summedMs: 50 });
    expect(JSON.stringify(m)).not.toContain(hidden);
  });

  it("keeps missing and mismatched observations unknown, including failures that created no ticket", () => {
    const m = measureExecution({
      origin, tickets: [], mainRequests: [request, { ...request, requestId: "lost" }],
      runs: [{ ...run, id: "lost", taskId: "other" },
        { ...run, state: "uncertain", uncertainReason: "timeout", tokenUsage: undefined, events: run.events.slice(1) }],
    });
    expect(m.stages).toEqual([]);
    expect(m.external).toMatchObject([{ state: "timeout", firstMessageFromRunMs: null, usage: null }]);
    expect(m.missingRuns).toEqual(1);
    expect(m.unmeteredRuns).toEqual(2);
    expect(m.reportedUsage).toBeNull();
    expect(m.client.ackToStatusPaintMs).toBeNull();
  });

  it("reports a real isolated Hub self-execution separately from unobserved UI and provider evidence", () => {
    const manifest = readManifest(fixture("examples.json"));
    const task = manifest.cases.find(c => c.id === "report")!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "measurement-"));
    try {
      const ev = runIsolated({ task, route: "self", budget: manifest.budget }, path.join(dir, "case"), 30_000);
      expect(ev.failure).toBeUndefined();
      expect(ev.deliveries).toHaveLength(1);
      expect(ev.measurement?.stages).toMatchObject([{ role: "own", createdMs: expect.any(Number), reportMs: expect.any(Number) }]);
      expect(ev.measurement?.tools?.count).toEqual(ev.tools.length);
      expect(ev.measurement?.modelCalls?.worker).toBeGreaterThan(0);
      expect(ev.measurement?.modelCalls?.coordination).toBe(0);
      expect(ev.tools.map(t => t.name)).not.toContain("kulo_inspect_asset");
      expect(ev.measurement?.client.ackToWordsPaintMs).toBeNull();
      expect(ev.measurement?.reportedUsage).toBeNull();
    } finally { fs.rmSync(dir, { force: true, recursive: true }); }
  }, 35_000);

  it("proves the external assignment and rejects stale, direct or missing child receipts", () => {
    const { budget, cases } = readManifest(fixture("examples.json"));
    const task = cases.find(c => c.id === "report")!;
    const replay: Replay = { task, budget, route: "external", candidate: fixture("materials.json") };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "measurement-"));
    try {
      const work = path.join(dir, "case"), ev = runIsolated(replay, work, budget.timeoutMs);
      expect(ev.failure).toBeUndefined();
      expect(ev.ticket).toMatchObject({ mode: "self", actorId: "kulo", relay: "submitted" });
      expect(ev.assignment).toMatchObject({ parentId: ev.ticket!.id, accepted: true, external: true });
      expect(ev.assignment!.relay).toBeUndefined();
      expect(ev.measurement?.modelCalls?.coordination).toBeGreaterThan(0);
      expect(ev.measurement?.stages).toMatchObject([{ ticket: 1 }, { ticket: 2, parent: 1, role: "member" }]);
      const artifact = fs.readFileSync(path.join(work, "artifact-0.bin"));
      const key = readKeys(fixture("answers.json"), [task])[0]!;
      const grade = (patch: Partial<Evidence>) => scoreRun(replay, { ...ev, ...patch }, key, () => artifact);
      expect(grade({})).toMatchObject({ status: "passed", critical: [] });
      expect(grade({ assignment: undefined }).critical).toContain("wrong-actor");
      expect(grade({ assignment: { ...ev.assignment!, parentEpoch: 0 } }).critical).toContain("wrong-origin");
      expect(grade({ assignment: { ...ev.assignment!, relay: "submitted" } }).critical).toContain("missing-review");
      expect(grade({ assignment: { ...ev.assignment!, accepted: false } }).critical).toContain("missing-review");
      expect(grade({ reviewedAssetId: "different-asset" }).critical).toContain("missing-review");
    } finally { fs.rmSync(dir, { force: true, recursive: true }); }
  }, 35_000);
});
