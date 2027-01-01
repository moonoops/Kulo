import type { Context } from "@earendil-works/chord/context";
import { defineTask } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { isInternalAssignment } from "./execution-wait-guard.js";
import * as S from "./state.js";

export const RECOVERY_WINDOW_MS = 10 * 60_000;
export const RECOVERY_REVIEW_INTERVAL_MS = 60_000;
export const MAX_RECOVERY_ATTEMPTS = 2;
const WAIT_LABELS = {
  user: "等待用户确认", coordinator: "主脑研判中", members: "等待成员回复", env: "等待设备", time: "等待约定时间",
  external: "等待外部结果", project: "等待目录可用", connection: "等待连接授权", quota: "额度暂停",
} as const;
const DONE = new Set(["closed", "stopped", "ready"]);
const TERM_DONE = { status: "terminal", outcome: { status: "completed", result: null } } as const;

export function appendTicketOutwardAction(t: P.TicketRecord, entry: Omit<P.TicketOutwardAction, "at"> & { at?: number }) {
  const label = P.redactSecrets(entry.label).trim().slice(0, 160);
  if (!label) return false;
  const ex = t.outwardActions ?? [];
  if (ex.some((i) => i.runEpoch === entry.runEpoch && i.kind === entry.kind && i.label === label)) return false;
  t.outwardActions = [...ex, { runEpoch: entry.runEpoch, kind: entry.kind, label, at: entry.at ?? Date.now() }].slice(-16);
  return true;
}

export const epochOutwardActions = (t: Pick<P.TicketRecord, "outwardActions">, epoch: number) =>
  (t.outwardActions ?? []).filter((i) => i.runEpoch === epoch);

export function formatOutwardActionsSummary(actions: readonly P.TicketOutwardAction[]) {
  const labels = [...new Set(actions.map((i) => i.label))].slice(0, 6);
  const sfx = actions.length > labels.length ? ` 等共 ${actions.length} 项` : "";
  return `本轮执行在失败前已发起不可自动重放的外部动作（${labels.join("、")}${sfx}），系统已阻止后台自动重试。请先核实外部实际状态，再决定继续还是重新操作。`;
}

export function beginTicketRecovery(t: P.TicketRecord, now: number): P.TicketRecoveryRecord {
  t.recovery ??= { state: "recovering", attempts: 0, startedAt: now, deadlineAt: now + RECOVERY_WINDOW_MS, nextAttemptAt: now, rootTicketId: t.id };
  return t.recovery;
}

export const sameRecoveryScope = (a: Pick<P.TicketRecord, "originTopicId" | "projectId">, b: Pick<P.TicketRecord, "originTopicId" | "projectId">) =>
  (a.originTopicId ?? "root") === (b.originTopicId ?? "root") && a.projectId === b.projectId;

export function planLegacyFailureRecovery(st: S.KuloDurableState, isTopicDeleted: (tid: string | undefined) => boolean, now: number) {
  const all = Object.values(st.tickets).filter(t => !isInternalAssignment(t));
  for (const t of all) if (t.status === "ready") resolveSupersededTickets(st, t, now);
  const out: Array<{ ticketId: string; startedAt: number; originConversationId?: number }> = [];
  for (const t of all.filter((x) => x.status === "failed" && !x.recovery).sort((a, b) => a.createdAt - b.createdAt)) {
    if (t.status !== "failed" || t.recovery || t.autoRecoverySuppressed || isTopicDeleted(t.originTopicId) || st.topics?.[t.originTopicId ?? "root"]?.deletedAt) continue;
    const ex = recoveryLeaf(st, t).recovery;
    if (ex) { t.recovery = { ...ex }; continue; }
    const rec = beginTicketRecovery(t, now), seen = new Set([t.id]), q = [t.id];
    while (q.length) {
      const id = q.pop()!;
      for (const rel of all) {
        if (!seen.has(rel.id) && rel.supersedes?.includes(id) && sameRecoveryScope(t, rel) && rel.status !== "closed" && rel.status !== "stopped") {
          seen.add(rel.id);
          q.push(rel.id);
          if (!rel.recovery && !rel.autoRecoverySuppressed) rel.recovery = { ...rec };
        }
      }
    }
    out.push(compact({ ticketId: t.id, startedAt: rec.startedAt, originConversationId: t.originConversationId }));
  }
  return out;
}

export function resolveSupersededTickets(st: S.KuloDurableState, done: P.TicketRecord, now: number) {
  if (done.status !== "ready" || isInternalAssignment(done)) return;
  const seen = new Set([done.id]), pending = [...(done.supersedes ?? [])];
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const old = st.tickets[id];
    if (!old || isInternalAssignment(old) || !sameRecoveryScope(old, done)) continue;
    pending.push(...(old.supersedes ?? []));
    if (old.status !== "failed" && old.status !== "ready") continue;
    S.transitionTicketStatus(old, "closed", now);
    const ws = old.workspaceStaging, ext = old.externalExecution;
    if (ws && !ws.appliedAt && !ws.discardedAt) {
      ws.discardedAt = now;
      delete ws.stagedCwd;
      delete ws.stagedDiff;
    }
    if (ext && !ext.stagedAppliedAt) {
      delete ext.stagedCwd;
      delete ext.stagedDiff;
    }
    S.releaseProjectWrite(st, old.id, { force: true });
    old.closure = { kind: "superseded", replacementTicketId: done.id, reason: "替代方案已完成", at: now };
    old.recovery = undefined;
    old.updatedAt = now;
  }
  done.recovery = undefined;
}

type Lookup = (ticketId: string) => P.TicketRecord[];

export function recoveryLeaf(st: Readonly<S.KuloDurableState>, root: P.TicketRecord, lookup?: Lookup): P.TicketRecord {
  let cur = root;
  const seen = new Set([root.id]);
  for (;;) {
    const cands = lookup ? lookup(cur.id) : Object.values(st.tickets).filter((t) => t.supersedes?.includes(cur.id));
    const next = cands
      .filter((t) => !isInternalAssignment(t) && sameRecoveryScope(root, t) && t.status !== "closed" && t.status !== "stopped" && !seen.has(t.id))
      .sort((a, b) => Number(b.status !== "failed") - Number(a.status !== "failed") || b.createdAt - a.createdAt)[0];
    if (!next) return cur;
    cur = next;
    seen.add(next.id);
  }
}

export function recoveryWaitSummary(t: P.TicketRecord) {
  if (t.status === "queued") return "替代方案仍在排队，目标尚未完成。";
  const label = t.waiting ? WAIT_LABELS[t.waiting.reason] : "等待继续执行", detail = t.waiting?.detail?.trim();
  return `替代方案仍在${label}${detail ? `：${detail}` : ""}，目标尚未完成。`;
}

export function isSilentRecoveryFailure(st: Readonly<S.KuloDurableState>, t: P.TicketRecord, lookup?: Lookup) {
  if (t.status !== "failed" || !t.recovery) return false;
  if (t.recovery.state === "recovering") return true;
  const target = recoveryLeaf(st, t, lookup);
  return target.status === "blocked" || (target.status === "waiting" && ["user", "coordinator", "quota"].includes(target.waiting?.reason ?? ""));
}

export function assertRecoveryGuard(st: Readonly<S.KuloDurableState>, g: S.WorkerRecoveryEntryData | undefined) {
  if (!g) return;
  const root = st.tickets[g.rootTicketId], t = st.tickets[g.ticketId];
  if (
    !root?.recovery || DONE.has(root.status) || root.recovery.state !== "recovering" ||
    root.recovery.startedAt !== g.startedAt || root.recovery.attempts !== g.attempt ||
    !t || t.runEpoch !== g.runEpoch || t.status !== "failed" || recoveryLeaf(st, root).id !== t.id
  ) throw new Error("自动恢复请求已过期，任务已由其他操作接手。");
}

export function createFailureRecoveryTask(deps: {
  review: (ticketId: string, startedAt: number, ctx: Context) => Promise<number | null>;
  onChanged?: (ctx: Context) => Promise<void>;
}) {
  return defineTask<{ ticketId: string; startedAt: number }, { phase: "review" }, null>({
    name: "kulo.failure_recovery", version: 1, initial: () => ({ phase: "review" }),
    abort: async (_task, rt, ctx) => { await rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); },
    phases: {
      review: async (task, rt, ctx) => {
        const { ticketId, startedAt } = task.input;
        const t = (await rt.snapshot(S.KuloStateDoc, ctx))?.tickets[ticketId];
        if (!t?.recovery || isInternalAssignment(t) || t.recovery.startedAt !== startedAt || DONE.has(t.status)) {
          await rt.commit(async () => TERM_DONE, ctx);
          return;
        }
        let nextAt: number | null;
        try { nextAt = await deps.review(ticketId, startedAt, ctx); }
        catch (err) {
          const msg = P.redactSecrets(err instanceof Error ? err.message : String(err));
          console.error("[KuloTaskRecovery]", msg);
          nextAt = rt.now() + RECOVERY_REVIEW_INTERVAL_MS;
          await rt.commit(async (tx) => {
            const cur = (await tx.doc(S.KuloStateDoc)).tickets[ticketId];
            if (cur?.recovery?.startedAt !== startedAt || DONE.has(cur.status)) {
              nextAt = null;
              return undefined;
            }
            cur.recovery.lastError = msg.slice(0, 1000);
            cur.recovery.attempts = Math.min(MAX_RECOVERY_ATTEMPTS, cur.recovery.attempts + 1);
            cur.recovery.nextAttemptAt = nextAt!;
            if (rt.now() >= cur.recovery.deadlineAt) {
              cur.recovery.state = "exhausted";
              cur.recovery.nextAttemptAt = undefined;
              nextAt = null;
            }
            cur.updatedAt = rt.now();
            return undefined;
          }, ctx);
          await deps.onChanged?.(ctx);
        }
        await rt.commit(async () => (nextAt === null ? TERM_DONE : { status: "sleeping", until: Math.max(rt.now() + 100, nextAt), checkpoint: { phase: "review" } }), ctx);
      },
    },
  });
}
