import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExternalAgentRequest } from "@kulo/protocol";
import { initialEvidence, matchesChatThread } from "./external-agent-evidence.js";
import { isTermState, type StoredRun } from "./external-agent-persist.js";
import { sha256 } from "./external-agent-rpc.js";
import { canonicalExecutionPath as canon } from "./isolation.js";
import { isWithinCanonicalDir as within } from "./platform-fs.js";
import type { ProjectDirectoryRegistry } from "./project-directories.js";

type Request = Extract<ExternalAgentRequest, { operation: "run" }>;

function sameSession(req: Request, run: StoredRun["run"]) {
  return run.sessionId === req.sessionId && run.taskId === req.taskId && run.kind === req.binding.kind;
}

// A relay can arrive during cleanup or after a failed verification. Share an
// in-flight check. A later request may recheck its own completed turn once.
export async function waitForMainBrainSession<L extends { stored: StoredRun; settling?: Promise<boolean> }>(
  req: Request, live: Iterable<L>, recheck: (entry: L) => Promise<boolean> | false,
) {
  if (!req.mainBrain || !req.sessionId) return;
  for (const entry of live) {
    const { stored, settling } = entry;
    const { run, evidence } = stored;
    if (!sameSession(req, run) || run.id === req.requestId) continue;
    if (settling) { await settling; continue; }
    if (run.state !== "completed" || run.quiescent !== false || !stored.managedProcesses || !evidence ||
        stored.projectId !== req.projectId || stored.directoryId !== req.directoryId || stored.grantRevision !== req.grantRevision ||
        (run.workspaceEpoch ?? 0) !== (req.workspaceEpoch ?? 0) ||
        evidence.conversationId !== req.mainBrain.conversationId || !matchesChatThread(stored, req, stored.executable)) continue;
    const next = initialEvidence(req, stored.executable);
    if (evidence.clientFingerprint === next.clientFingerprint && evidence.mode === next.mode) await recheck(entry);
  }
}

// JSON object order is not part of the command. Do not persist a bearer or
// turn token to recognize a retry. The authenticated scope is checked separately.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => [k, canonical(v)]));
}

export function runAdmissionFingerprint(req: Request, cwd: string, executable: string, previous?: StoredRun) {
  const input = { ...req, binding: { ...req.binding, verifiedAt: undefined, capabilities: undefined }, cwd, executable };
  // Existing receipts predate canonical JSON. Preserve their original comparison.
  if (previous && !previous.fingerprint.startsWith("v2:")) return sha256(JSON.stringify(input));
  const mainBrain = req.mainBrain && { ...req.mainBrain, turnToken: undefined };
  return "v2:" + sha256(JSON.stringify(canonical({ ...input, mainBrain })));
}

export function checkRunAdmission(req: Request, runs: ReadonlyMap<string, StoredRun>, cwd: string, executable: string) {
  const existing = runs.get(req.requestId);
  const fingerprint = runAdmissionFingerprint(req, cwd, executable, existing);
  if (existing) {
    if (existing.run.taskId !== req.taskId || existing.run.runEpoch !== req.runEpoch || existing.fingerprint !== fingerprint) {
      throw new Error("Request ID was reused with a different task");
    }
  } else if (req.mainBrain && req.sessionId) {
    // Two relays can unblock together. Recheck synchronously at admission.
    for (const { run } of runs.values()) {
      if (sameSession(req, run) && run.quiescent === false) throw new Error("Previous native session cleanup is pending");
    }
  } else if (!req.mainBrain) {
    for (const { run } of runs.values()) {
      if (run.taskId === req.taskId && run.runEpoch === req.runEpoch) throw new Error("Task epoch already has a receipt");
    }
  }
  return fingerprint;
}

export function overlapsProtectedWorkspace(reg: ProjectDirectoryRegistry, rootDir: string, cand: string): boolean {
  const root = canon(rootDir);
  return reg.protectedPaths().map(canon).some((p) => within(cand, p) && !(p !== root && within(root, p) && within(cand, root)));
}

export function resolveRunWorkspace(
  req: Request, reg: ProjectDirectoryRegistry, rootDir: string, expected?: string,
): string {
  const actual = canon(req.cwd);
  if (expected && (expected !== actual || !fs.existsSync(actual))) throw new Error("Workspace changed");
  if (req.projectId) {
    const g = reg.validate(req.projectId, actual, req.grantRevision);
    if (req.directoryId && g.directoryId !== req.directoryId) throw new Error("Directory grant changed");
  } else {
    if (!within(actual, canon(rootDir))) throw new Error("Workspace requires a current project directory grant");
    reg.assertUnregistered(actual);
  }
  if (actual === path.parse(actual).root || actual === canon(os.homedir()) || overlapsProtectedWorkspace(reg, rootDir, actual)) throw new Error("Workspace overlaps protected data");
  if (!fs.existsSync(actual)) fs.mkdirSync(actual, { recursive: true, mode: 0o700 });
  if (canon(req.cwd) !== actual || !fs.statSync(actual).isDirectory()) throw new Error("Workspace changed");
  if (req.projectId) reg.validate(req.projectId, actual, req.grantRevision);
  return actual;
}

function conflicts(entry: StoredRun, cwd: string, req: Request, mbRuns: ReadonlySet<string>): boolean {
  if (mbRuns.has(entry.run.id) || entry.run.taskId.startsWith("main-brain-conv-")) return false;
  if (!within(cwd, entry.cwd) && !within(entry.cwd, cwd)) return false;
  const reqIso = Boolean(req.projectId) && req.workspaceMode === "read_only" && req.runEpoch > 0;
  const entIso = entry.workspaceMode === "read_only" && Boolean(entry.executionCwd) && entry.executionCwd !== entry.cwd;
  return !(reqIso && entIso && entry.run.taskId !== req.taskId);
}

export function checkWorkspaceAdmission(
  req: Request, cwd: string, executable: string, startupErr: Error | undefined,
  runs: readonly StoredRun[], live: Iterable<{ stored: StoredRun }>, mbRuns: ReadonlySet<string>,
): void {
  const { binding, taskId, projectId, directoryId, grantRevision, sessionId } = req;
  const isMb = req.mainBrain?.mode === "main_brain";
  if (!isMb && runs.some((s) => s.run.quiescent !== true && conflicts(s, cwd, req, mbRuns))) throw new Error("Previous execution cleanup is pending for this workspace");
  if (!isMb && [...live].some((l) => !isTermState(l.stored.run.state) && conflicts(l.stored, cwd, req, mbRuns))) throw new Error("Another task owns write access");
  if (sessionId && !startupErr) {
    const previous = runs.filter((i) => i.run.sessionId === sessionId && i.run.kind === binding.kind);
    const requireOwner = !isMb || binding.kind === "codex" || req.mainBrain?.memberId || projectId || req.workspaceEpoch
      || previous.some((i) => i.evidence?.memberId || i.projectId || i.run.workspaceEpoch);
    if (requireOwner && !previous.some((i) =>
      matchesChatThread(i, req, executable) && i.run.taskId === taskId && i.run.quiescent === true && isTermState(i.run.state) && i.cwd === cwd && i.executable === executable &&
      i.projectId === projectId && i.directoryId === directoryId && i.grantRevision === grantRevision &&
      (i.run.workspaceEpoch ?? 0) === (req.workspaceEpoch ?? 0))) {
      throw new Error("Native session does not belong to this task and workspace");
    }
  }
}
