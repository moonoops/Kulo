import fs from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { alive, dataDirectory, fail, HASH_RE, isPlainFile, privateDirectory, sha256 } from "./manifest.js";

export interface CandidatePermitScope {
  decisionId: string;
  purpose: "trial" | "activation";
  ownerId: string;
  sessionId: string;
  roundId: string;
  contentHash: string;
  audienceHash: string;
  targetHash: string;
  sourceHash: string;
  expiresAt: number;
  policyVersion: string;
  recoveryEpoch: string;
}
export type CandidatePermitDecision = "approved" | "rejected";
export type CandidatePermitOutcome = "not_started" | "succeeded" | "failed" | "unknown";
type DurableStatus = CandidatePermitDecision | CandidatePermitOutcome | "running" | "revoked" | "expired";
export interface CandidatePermitReceipt {
  readonly status: DurableStatus | "missing" | "stale";
  readonly outcome: CandidatePermitOutcome | "running";
  readonly decidedAt?: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly revokedAt?: number;
}
export type CandidatePermitClaim =
  | { granted: false; receipt: CandidatePermitReceipt }
  | {
      granted: true; receipt: CandidatePermitReceipt; signal: AbortSignal;
      finish: (outcome: CandidatePermitOutcome) => CandidatePermitReceipt;
    };

interface Row {
  decision: string; subject: string; deadline: number;
  status: DurableStatus; outcome: CandidatePermitReceipt["outcome"];
  decided: number; started: number | null; finished: number | null; revoked: number | null;
  pid: number | null; lease: string | null;
}

const hold = new Map<string, () => void>();
const executors = new WeakSet<object>();
export type CandidatePermitExecutor = ReturnType<typeof openCandidatePermits>["executor"];
export const trustedExecutor = (executor: CandidatePermitExecutor) => executors.has(executor);
const validId = (s: string) => typeof s === "string" && s.length > 0 && s.length <= 512 && s.trim() === s && !/[\x00-\x1f\x7f]/.test(s);
const digest = (...fields: (string | number)[]) => sha256(JSON.stringify(fields));

function binding(scope: CandidatePermitScope) {
  const { decisionId, purpose, ownerId, sessionId, roundId, contentHash, audienceHash, targetHash, sourceHash,
    expiresAt, policyVersion, recoveryEpoch } = scope;
  if (!["trial", "activation"].includes(purpose) ||
      ![decisionId, ownerId, sessionId, roundId, policyVersion, recoveryEpoch].every(validId) ||
      ![contentHash, audienceHash, targetHash, sourceHash].every(s => typeof s === "string" && HASH_RE.test(s)) ||
      !Number.isSafeInteger(expiresAt) || expiresAt < 1) fail("invalid_permit", "许可范围不完整。");
  const decision = digest("decision", decisionId);
  const round = digest("round", ownerId, sessionId, roundId);
  const operation = digest("operation", round, purpose, contentHash, audienceHash, targetHash, sourceHash);
  const subject = digest("subject", operation, decision, policyVersion, recoveryEpoch, expiresAt);
  return { decision, subject, round, operation, expiresAt };
}

type Key = ReturnType<typeof binding>;
const no = (status: "missing" | "stale" | "expired" | "rejected"): CandidatePermitReceipt =>
  ({ status, outcome: status === "stale" ? "unknown" : "not_started" });
function receipt(row: Row): CandidatePermitReceipt {
  return {
    status: row.status, outcome: row.outcome, decidedAt: row.decided,
    ...(row.started !== null && { startedAt: row.started }),
    ...(row.finished !== null && { finishedAt: row.finished }),
    ...(row.revoked !== null && { revokedAt: row.revoked }),
  };
}

// This ledger stays outside Hub backups. It records no account, card, input, output, or bearer credential.
const schema = `
  CREATE TABLE IF NOT EXISTS permits (
    decision TEXT PRIMARY KEY, subject TEXT NOT NULL, round TEXT NOT NULL, operation TEXT UNIQUE NOT NULL,
    deadline INTEGER NOT NULL, status TEXT NOT NULL, outcome TEXT NOT NULL,
    decided INTEGER NOT NULL, started INTEGER, finished INTEGER, revoked INTEGER, pid INTEGER, lease TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS permits_round ON permits(round, status);
`;

function transact<T>(file: string, action: (db: DatabaseSync) => T): T {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const dir = dirname(file);
  privateDirectory(dir);
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!isPlainFile(st) || st.nlink !== 1 || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0))) {
      fail("unsafe_ledger", "许可账本归属或访问权限无效。");
    }
  } finally { fs.closeSync(fd); }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;");
    db.exec(schema);
    const result = action(db);
    db.exec("COMMIT");
    return result;
  } finally { db.close(); }
}

const get = (db: DatabaseSync, key: Key) => db.prepare("SELECT * FROM permits WHERE decision=?").get(key.decision) as unknown as Row | undefined;
function refresh(db: DatabaseSync, key: Key, now: number): Row | undefined {
  const row = get(db, key);
  if (!row || row.subject !== key.subject) return row;
  if (row.status === "running" && (!row.pid || !alive(row.pid))) {
    // The previous owner may have performed the operation before losing its receipt.
    db.prepare("UPDATE permits SET status='unknown', outcome='unknown', lease=NULL, pid=NULL WHERE decision=?").run(key.decision);
  } else if (row.deadline <= now && (row.status === "approved" || row.status === "running")) {
    db.prepare("UPDATE permits SET status='expired', outcome=? WHERE decision=?")
      .run(row.status === "running" ? "unknown" : "not_started", key.decision);
  } else return row;
  return get(db, key);
}

/**
 * Only the trusted local confirmation handler may hold authority. It verifies the
 * actual owner action, derives the complete scope from current state and decides.
 * The executor independently re-derives that scope at execution, never from a model.
 */
export function openCandidatePermits(dataDir: string) {
  const file = join(dataDirectory(dataDir), "recovery", "candidate-permits.sqlite");
  const watchKey = (key: Key) => file + ":" + key.subject;
  function apply(key: Key, action: (db: DatabaseSync, row: Row | undefined, now: number) => CandidatePermitReceipt) {
    const result = transact(file, db => {
      const now = Date.now(), row = refresh(db, key, now);
      if (row && row.subject !== key.subject) return no("stale");
      return action(db, row, now);
    });
    if (result.status === "revoked" || result.status === "expired" || result.status === "unknown") hold.get(watchKey(key))?.();
    return result;
  }
  const inspect = (key: Key) => fs.existsSync(file)
    ? apply(key, (_db, row) => row ? receipt(row) : no("missing")) : no("missing");

  function decide(scope: CandidatePermitScope, choice: CandidatePermitDecision): CandidatePermitReceipt {
    if (choice !== "approved" && choice !== "rejected") fail("invalid_decision", "需要明确的本人决定。");
    const key = binding(scope);
    return apply(key, (db, row, now) => {
      if (row) return receipt(row);
      if (key.expiresAt <= now) return no("expired");
      if (db.prepare("SELECT 1 FROM permits WHERE round=? AND status='rejected'").get(key.round)) return no("rejected");
      if (db.prepare("SELECT 1 FROM permits WHERE operation=?").get(key.operation)) return no("stale");
      db.prepare(`INSERT INTO permits(decision,subject,round,operation,deadline,status,outcome,decided)
        VALUES (?,?,?,?,?,?,'not_started',?)`).run(key.decision, key.subject, key.round, key.operation, key.expiresAt, choice, now);
      return receipt(get(db, key)!);
    });
  }
  function revoke(scope: CandidatePermitScope): CandidatePermitReceipt {
    const key = binding(scope);
    return apply(key, (db, row, now) => {
      if (!row) return no("missing");
      if (row.status === "rejected" || row.status === "revoked" || row.status === "expired") return receipt(row);
      db.prepare("UPDATE permits SET status='revoked', outcome=?, revoked=? WHERE decision=?")
        .run(row.status === "running" ? "unknown" : row.outcome, now, key.decision);
      return receipt(get(db, key)!);
    });
  }
  function claim(scope: CandidatePermitScope): CandidatePermitClaim {
    const key = binding(scope), lease = sha256(randomUUID());
    if (!fs.existsSync(file)) return { granted: false, receipt: no("missing") };
    let granted = false;
    const initial = apply(key, (db, row, now) => {
      if (!row) return no("missing");
      if (row.status !== "approved") return receipt(row);
      db.prepare("UPDATE permits SET status='running', outcome='running', started=?, pid=?, lease=? WHERE decision=?")
        .run(now, process.pid, lease, key.decision);
      granted = true;
      return receipt(get(db, key)!);
    });
    if (!granted) return { granted: false, receipt: initial };

    const controller = new AbortController(), id = watchKey(key);
    let timer: NodeJS.Timeout | undefined;
    const clear = () => {
      if (timer) clearTimeout(timer);
      hold.delete(id);
    };
    const stop = () => { clear(); controller.abort(); };
    hold.set(id, stop);
    const watch = () => {
      timer = setTimeout(() => {
        try {
          if (inspect(key).status !== "running") stop();
          else watch();
        } catch { stop(); }
      }, Math.max(1, Math.min(250, key.expiresAt - Date.now())));
      timer.unref();
    };
    watch();
    const finish = (outcome: CandidatePermitOutcome) => {
      if (!["not_started", "unknown", "failed", "succeeded"].includes(outcome)) fail("invalid_outcome", "无法确认执行结果。");
      const result = apply(key, (db, row, now) => {
        if (!row) return no("missing");
        if (row.lease !== lease || row.pid !== process.pid) return receipt(row);
        const status = row.status === "running" ? outcome : row.status;
        db.prepare("UPDATE permits SET status=?, outcome=?, finished=?, pid=NULL, lease=NULL WHERE decision=?")
          .run(status, outcome, now, key.decision);
        return receipt(get(db, key)!);
      });
      clear();
      return result;
    };
    return { granted: true, receipt: initial, signal: controller.signal, finish };
  }
  const executor = Object.freeze({ claim, inspect: (scope: CandidatePermitScope) => inspect(binding(scope)) });
  executors.add(executor);
  return { authority: Object.freeze({ decide, revoke }), executor };

}
