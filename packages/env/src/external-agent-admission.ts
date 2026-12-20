import type { ExternalAgentRequest } from "@kulo/protocol";
import type { StoredRun } from "./external-agent-persist.js";
import { sha256 } from "./external-agent-rpc.js";

type Request = Extract<ExternalAgentRequest, { operation: "run" }>;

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
  } else if (!req.mainBrain) {
    for (const { run } of runs.values()) {
      if (run.taskId === req.taskId && run.runEpoch === req.runEpoch) throw new Error("Task epoch already has a receipt");
    }
  }
  return fingerprint;
}
