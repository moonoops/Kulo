import { BACKGROUND_CONTEXT as BG, type Context as Ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import { kset, vals } from "./capability-helpers.js";
import { submitAutomaticChatInput, type AutomaticChatEntryKind } from "./chat-control.js";
import { compact } from "./core/validation.js";
import { canSwitchEnvDuringRecovery } from "./env-routing-policy.js";
import * as PR from "./prompts.js";
import { SettingsAssistantDoc as SetDoc, isSettingsTopicDeleted as isSetDel } from "./settings-assistant.js";
import * as S from "./state.js";
import * as TR from "./task-recovery.js";
import { injectEventToolsInTx as injTools } from "./tool-surface.js";

const { max, min, round } = Math;
type Conv = D.Conversation;
type Cid = D.ConversationId;
const ROOT = +D.ROOT_CONVERSATION_ID;
const DONE = kset("closed stopped ready");
const SD = S.KuloStateDoc;
const MAX_A = TR.MAX_RECOVERY_ATTEMPTS;
const nowMs = () => Date.now();
const orgC = async (d: { harness: D.Harness; getRootConversation: () => Conv }, id: number | undefined, x: Ctx) =>
  (await d.harness.conversation((id ?? ROOT) as Cid, x)) ?? d.getRootConversation();
const sub = (tx: D.Tx, c: Conv, requestId: string, content: string, kind: AutomaticChatEntryKind, data: D.JsonObject) =>
  submitAutomaticChatInput(tx, c, { type: "input", whenBusy: "followUp", requestId, content, entry: { kind, data } });

export interface TrackedWorkerRuntime { ticketId: string; workerConversationId: number; runEpoch: number; lastActivityAt: number; detachObserver?: () => void }
export interface HubWatchdogDeps {
  harness: D.Harness; getRootConversation: () => Conv; revokeTicketConnections: (ticketId: string) => void;
  isClosed: () => boolean; isHandoverBarrierActive: () => boolean; getWatchdogMinutes: () => number; checkIntervalMs: number; stallMsOverride?: number;
}
export class HubWatchdog {
  #tr = new Map<string, TrackedWorkerRuntime>();
  #al = new Map<string, number>();
  #tm: ReturnType<typeof setInterval> | null = null;
  #busy = false;
  constructor(private d: HubWatchdogDeps) {}
  get #h() { return this.d.harness; }
  start() {
    if (this.#tm || this.d.isClosed()) return;
    this.#tm = setInterval(() => { if (!this.d.isHandoverBarrierActive()) void this.checkNow(); }, this.d.checkIntervalMs);
    this.#tm.unref?.();
  }
  stopTimer() {
    if (this.#tm) clearInterval(this.#tm);
    this.#tm = null;
  }
  drainDetachers() {
    const out = [...this.#tr.values()].flatMap((r) => (r.detachObserver ? [r.detachObserver] : []));
    this.#tr.clear();
    this.#al.clear();
    return out;
  }
  touchActivity(id: string) { if (this.#tr.has(id)) this.#tr.get(id)!.lastActivityAt = nowMs(); }
  getLastActivityAt(id: string) { return this.#tr.get(id)?.lastActivityAt; }
  async trackRunning(id: string, w: number, ep: number) {
    const d = this.d;
    const tr = this.#tr;
    if (d.isClosed()) return;
    const t = (await this.#h.snapshot(SD, BG))?.tickets[id];
    if (d.isClosed() || !t || t.runEpoch !== ep || t.status !== "running") return;
    const p = tr.get(id);
    const ext = t.externalExecution;
    if (!ext && p?.runEpoch === ep && p.workerConversationId === w) {
      p.lastActivityAt = nowMs();
      return;
    }
    p?.detachObserver?.();
    tr.delete(id);
    if (ext) return;
    const r: TrackedWorkerRuntime = { ticketId: id, workerConversationId: w, runEpoch: ep, lastActivityAt: nowMs() };
    tr.set(id, r);
    void this.#h.observeConversation(w as Cid, { advance: () => { r.lastActivityAt = nowMs(); }, end: () => {} }, BG, { min: 1, max: 1 })
      .then((o) => (d.isClosed() || tr.get(id) !== r ? o.detach() : (r.detachObserver = () => o.detach()))).catch(() => {});
  }
  untrack(id: string, ep?: number) {
    const p = this.#tr.get(id);
    if (p && ep != null && p.runEpoch > ep) return;
    this.d.revokeTicketConnections(id);
    p?.detachObserver?.();
    this.#tr.delete(id);
  }
  async checkNow() {
    const d = this.d;
    const tr = this.#tr;
    const m = d.getWatchdogMinutes();
    if (d.isClosed() || this.#busy || (m <= 0 && d.stallMsOverride == null)) return;
    this.#busy = true;
    try {
      const sm = d.stallMsOverride ?? max(1, m) * 60_000;
      const st = await this.#h.snapshot(SD, BG);
      if (!st || d.isClosed()) return;
      const lm = max(sm * 3, 15 * 60_000);
      const now = nowMs();
      for (const id of [...tr.keys()]) if (st.tickets[id]?.status !== "running") this.untrack(id);
      for (const t of vals(st.tickets)) {
        const ext = t.externalExecution;
        const ep = t.runEpoch;
        if (t.status !== "running" || (ext?.pendingPermissions?.length ?? 0) > 0) continue;
        if (!ext && tr.get(t.id)?.runEpoch !== ep) await this.trackRunning(t.id, t.workerConversationId, ep);
        const start = t.startedRunningAt ?? t.updatedAt ?? t.createdAt;
        const last = max(ext ? (ext.lastActivityAt ?? 0) : (tr.get(t.id)?.lastActivityAt ?? 0), start, t.latestReport?.at ?? 0);
        const idle = max(0, now - last);
        const run = max(0, now - start);
        const why = idle >= sm ? "stalled" : run >= lm ? "long_running" : null;
        const k = `${t.id}:${ep}:${why}`;
        if (!why || now - (this.#al.get(k) ?? 0) < (why === "stalled" ? sm : lm)) continue;
        this.#al.set(k, now);
        const org = await orgC(d, t.originConversationId, BG);
        const base = { ticketId: t.id, title: t.title, role: t.role, reason: why, idleSec: round(idle / 1000), runningSec: round(run / 1000) } as const;
        await this.#h.commit(async (tx) => {
          await injTools(tx, org.id, ["kulo_inspect"]);
          const msg = PR.formatWorkerWatchdogMessage(compact({ ...base, externalKind: ext?.binding.kind }));
          await sub(tx, org, `kulo:watchdog:${t.id}:${ep}:${why}:${now}`, msg, S.WorkerWatchdogEntry.kind, { ...base, runEpoch: ep });
        }, BG);
      }
    } catch {} finally { this.#busy = false; }
  }
}

export interface HubFailureRecoveryDeps {
  harness: D.Harness; getRootConversation: () => Conv; failureRecoveryTask: ReturnType<typeof TR.createFailureRecoveryTask>;
  isClosed: () => boolean; isRecovering: () => boolean; isExecutorPaused: () => boolean; broadcastTickets: (context: Ctx) => Promise<void>;
}
const done = (t: { status: string; recovery?: { startedAt: number } } | undefined, at: number) => !t?.recovery || t.recovery.startedAt !== at || DONE.has(t.status);
async function reviewTx(tx: D.Tx, org: Conv, id: string, at: number) {
  const st = await tx.doc(SD);
  const cur = st.tickets[id];
  if (done(cur, at)) return null;
  const rec = cur!.recovery!;
  const tg = TR.recoveryLeaf(st, cur!);
  const now = nowMs();
  const ts = tg.status;
  const dl = rec.deadlineAt;
  const lr = tg.latestReport;
  if (ts === "ready") {
    TR.resolveSupersededTickets(st, tg, now);
    return null;
  }
  if (ts === "running" || ts === "pausing") return now + 30_000;
  const blk = ts === "blocked" || (ts === "waiting" && (tg.waiting?.reason === "user" || tg.waiting?.reason === "coordinator"));
  let nx: number | null = null;
  if (blk || now >= dl) {
    rec.state = "exhausted";
    rec.nextAttemptAt = undefined;
    if (blk) rec.notifiedAt ??= lr?.at ?? now;
    else if (rec.notifiedAt) return null;
    else {
      const fl = ts === "failed";
      const rep = fl ? tg : cur!;
      const sum = fl ? (lr?.summary ?? "自动恢复未能完成任务。") : TR.recoveryWaitSummary(tg);
      const msg = PR.formatRecoveryExhaustedRelayMessage(compact({ title: rep.title, summary: sum, replacementStatus: fl ? undefined : ts }));
      const data = { ticketId: rep.id, title: rep.title, role: rep.role, state: "failed", summary: sum, deliverable: null, question: null };
      await sub(tx, org, `kulo:recovery-exhausted:${id}:${at}`, msg, S.WorkerRelayEntry.kind, data);
      rec.notifiedAt = now;
    }
  } else {
    const w = ts !== "failed" ? min(now + 30_000, dl) : rec.attempts >= MAX_A ? dl : rec.nextAttemptAt != null && now < rec.nextAttemptAt ? min(rec.nextAttemptAt, dl) : undefined;
    if (w != null) return w;
    rec.attempts++;
    rec.nextAttemptAt = min(now + TR.RECOVERY_REVIEW_INTERVAL_MS, dl);
    await injTools(tx, org.id, ["kulo_inspect"]);
    const deviceLocked = !canSwitchEnvDuringRecovery(tg, st.topics?.[tg.originTopicId ?? "root"]?.targetDeviceId);
    const msg = PR.formatWorkerRecoveryMessage({
      ticketId: tg.id, title: tg.title, summary: lr?.summary ?? "execution incomplete",
      attempt: rec.attempts, maxAttempts: MAX_A, deviceLocked, envId: tg.envId,
    });
    const data = { ticketId: tg.id, rootTicketId: id, startedAt: at, attempt: rec.attempts, runEpoch: tg.runEpoch };
    await sub(tx, org, `kulo:recovery:${id}:${at}:${rec.attempts}`, msg, S.WorkerRecoveryEntry.kind, data);
    nx = rec.nextAttemptAt;
  }
  cur!.updatedAt = now;
  for (const r of vals(st.tickets)) if (r.id !== cur!.id && r.recovery?.rootTicketId === id && r.recovery.startedAt === at) {
    r.recovery = { ...rec };
    r.updatedAt = now;
  }
  return nx;
}
export class HubFailureRecovery {
  constructor(private d: HubFailureRecoveryDeps) {}
  get #h() { return this.d.harness; }
  async startLegacyRecovery(x: Ctx) {
    await this.#h.commit(async (tx) => {
      const st = await tx.doc(SD);
      const ss = await tx.doc(SetDoc);
      for (const i of TR.planLegacyFailureRecovery(st, (id) => isSetDel(id, ss), nowMs())) {
        await tx.createTask(this.d.failureRecoveryTask, { ticketId: i.ticketId, startedAt: i.startedAt }, {
          ownership: { kind: "conversation" }, conversationId: (i.originConversationId ?? ROOT) as Cid, background: true,
        });
      }
    }, x);
  }
  async review(id: string, at: number, x: Ctx) {
    const d = this.d;
    if (d.isClosed()) return null;
    if (d.isRecovering() || d.isExecutorPaused()) return nowMs() + 30_000;
    const [sn, ss] = await Promise.all([this.#h.snapshot(SD, x), this.#h.snapshot(SetDoc, x)]);
    const root = sn?.tickets[id];
    if (done(root, at) || isSetDel(root!.originTopicId, ss) || sn?.topics?.[root!.originTopicId ?? "root"]?.deletedAt) return null;
    const org = await orgC(d, root!.originConversationId, x);
    const nx = await org.commit((tx) => reviewTx(tx, org, id, at), x);
    await d.broadcastTickets(x);
    return nx;
  }
}
