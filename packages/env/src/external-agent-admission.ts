import type { ExternalAgentRequest } from "@kulo/protocol";
import { initialEvidence, matchesChatThread } from "./external-agent-evidence.js";
import type { StoredRun } from "./external-agent-persist.js";
import { sha256 } from "./external-agent-rpc.js";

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
