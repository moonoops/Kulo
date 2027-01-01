import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context as Ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import { redactSecrets, type TicketRecord, type TicketWaitOption } from "@kulo/protocol";
import { errCode, isRegularFile, kset, vals } from "./capability-helpers.js";
import { isAcpMainBrainConversationInTx, submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch, type AutomaticChatEntryKind } from "./chat-control.js";
import { PROTECTED_ROOT_SYSTEM_TASK_KINDS, abortConversationSafely } from "./conversation-abort.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { canSwitchEnvDuringRecovery } from "./env-routing-policy.js";
import * as PR from "./prompts/events-and-jobs.js";
import { SettingsAssistantDoc as SetDoc, isSettingsTopicDeleted as isSetDel } from "./settings-assistant.js";
import * as S from "./state.js";
import * as TR from "./task-recovery.js";
import { injectEventToolsInTx as injTools } from "./tool-surface.js";
import { workspaceActor } from "./workspace-executor.js";
import { groupTaskStatus } from "./workspace-task-status.js";

export const BOOT_GATE_FILENAME = "boot-gate.json";
export const CRASH_LOOP_WINDOW_MS = 5 * 60_000;
export const CRASH_LOOP_THRESHOLD = 2;
export const RESTART_GATE_WAIT_TOKEN_PREFIX = "restart-gate:";
export const RESTART_GATE_CONTINUE_OPTION_ID = "restart-continue";
export const RESTART_GATE_STOP_OPTION_ID = "restart-stop";
export const DECLARED_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  ..."read tool_search web_fetch web_search kulo_skill_read kulo_connections kulo_media_capabilities kulo_memory_recall".split(" "),
]);
export const isDeclaredReadOnlyTool = (n: string) => DECLARED_READ_ONLY_TOOLS.has(n);

type Cid = D.ConversationId;
export interface BootGateDiskState { version: 1; kind: "running" | "graceful"; localNodeId: string; bootId: string; startedAt: number; at: number; recentUnexpectedBoots: number[] }
export interface BootGateStartResult { localNodeId: string; bootId: string; startedAt: number; wasGracefulRestart: boolean; crashLoopTripped: boolean; recentUnexpectedBoots: number[] }
export type RestartGateBlockReason =
  | "failover" | "crash_loop" | "unexpected_restart" | "not_read_only" | "device_state_touched"
  | "outward_actions" | "non_read_only_tools" | "unverified_history" | "active_subagents";
export interface TicketRestartAutoResumeInput {
  ticket: Pick<TicketRecord, "id" | "readOnly" | "deviceStateTouched" | "executionDomain" | "androidDeviceIds" | "outwardActions" | "workspaceStaging">;
  oldEpoch: number; wasGracefulRestart: boolean; bootWasFailover: boolean; crashLoopTripped: boolean;
  executedTools: readonly string[] | undefined; historyVerified?: boolean; hasActiveSubagents?: boolean; redact?: (text: string) => string;
}
export type TicketRestartDecision =
  | { action: "auto_resume"; reasons: []; waitingDetail: string }
  | { action: "require_user_review"; reasons: RestartGateBlockReason[]; waitingDetail: string; waitingOptions: TicketWaitOption[]; waitToken: string };
export interface WorkerEpochInspection { executedTools: string[] | undefined; historyVerified: boolean; hasActiveSubagents: boolean; liveRunTaskId?: number }

type ROSt = Readonly<S.KuloDurableState> | undefined;
type Unf = Awaited<ReturnType<D.Harness["inspect"]>>;
const isS = (v: unknown): v is string => typeof v === "string";
const isFin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const nodeId = (s: string) => s.trim() || "local";
const gPath = (d: string) => path.join(d, BOOT_GATE_FILENAME);
function safe(fn: () => void) {
  try {
    fn();
  } catch {
    // best-effort filesystem hardening
  }
}
function wG(f: string, v: BootGateDiskState) {
  writeJsonFileAtomic(f, v, { pretty: true, fsync: true });
  if (process.platform === "win32") return;
  safe(() => fs.chmodSync(f, 0o600));
  safe(() => {
    const fd = fs.openSync(path.dirname(f), "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  });
}
function rG(f: string): { exists: boolean; state?: Partial<BootGateDiskState> } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(f);
  } catch (e) {
    return { exists: errCode(e) !== "ENOENT" };
  }
  if (!isRegularFile(st)) return { exists: true };
  const raw = readJsonFile<unknown>(f, { onCorrupt: () => undefined });
  return isRecord(raw) ? { exists: true, state: raw as Partial<BootGateDiskState> } : { exists: true };
}
export function resolveBootGateLocalNodeId(dir: string, explicit?: string) {
  const exp = explicit?.trim();
  if (exp && exp !== "local") return exp;
  const raw = rG(path.join(dir, "devices.json")).state as { localNodeId?: unknown } | undefined;
  const id = isS(raw?.localNodeId) ? raw.localNodeId.trim() : "";
  return id && id !== "local" ? id : "local";
}
export function recordBootStart(dir: string, nid0: string, now = Date.now()): BootGateStartResult {
  const nid = nodeId(nid0);
  const f = gPath(dir);
  const { exists, state: prev } = rG(f);
  const ok = !!(prev?.kind === "graceful" && prev.localNodeId === nid && isS(prev.bootId) && prev.bootId.trim() && isFin(prev.at));
  let bs: number[] = [];
  if (!ok && exists) {
    const prior = prev?.localNodeId === nid && Array.isArray(prev.recentUnexpectedBoots)
      ? prev.recentUnexpectedBoots.filter((ts): ts is number => isFin(ts) && ts <= now && now - ts <= CRASH_LOOP_WINDOW_MS) : [];
    bs = [...prior, now].slice(-16);
  } else if (!ok && fs.existsSync(path.join(dir, "kulo.sqlite"))) bs = [now];
  const bid = randomUUID();
  wG(f, { version: 1, kind: "running", localNodeId: nid, bootId: bid, startedAt: now, at: now, recentUnexpectedBoots: bs });
  return { localNodeId: nid, bootId: bid, startedAt: now, wasGracefulRestart: ok, crashLoopTripped: bs.length >= CRASH_LOOP_THRESHOLD, recentUnexpectedBoots: bs };
}
export function recordGracefulShutdown(dir: string, nid0: string, bid: string, now = Date.now()) {
  const nid = nodeId(nid0);
  const f = gPath(dir);
  const { state: prev } = rG(f);
  wG(f, { version: 1, kind: "graceful", localNodeId: nid, bootId: bid, startedAt: prev?.bootId === bid && isFin(prev.startedAt) ? prev.startedAt : now, at: now, recentUnexpectedBoots: [] });
}
const san = (raw: string, red?: (t: string) => string) =>
  redactSecrets(red ? red(redactSecrets(raw)) : redactSecrets(raw)).replace(/\s+/g, " ").trim().slice(0, 280);
const rOpts = (): TicketWaitOption[] => [
  { id: RESTART_GATE_CONTINUE_OPTION_ID, label: "继续执行", tone: "primary", action: "reply", value: "已核实状态，请先检查当前工作区与外部状态后继续原任务，不要重复已完成的副作用。" },
  { id: RESTART_GATE_STOP_OPTION_ID, label: "停止任务", tone: "secondary", action: "stop", value: "重启后由用户取消继续执行" },
];
const DEC = "决定继续或停止。";
const NO_AUTO = "重启后不会自动续跑。请核实";
const PAUSED = "，系统已暂停自动续跑。请";
export function evaluateTicketRestartAutoResume(i: TicketRestartAutoResumeInput): TicketRestartDecision {
  const { ticket: t, oldEpoch: ep, executedTools: ts } = i;
  const out = TR.epochOutwardActions(t, ep);
  const bad = Array.isArray(ts) ? [...new Set(ts.filter((n) => !isDeclaredReadOnlyTool(n)))] : [];
  const unv = ts == null || i.historyVerified === false;
  const checks: [unknown, RestartGateBlockReason, string][] = [
    [i.bootWasFailover, "failover", `发生主备故障接管${PAUSED}先核实当前设备与外部状态，再${DEC}`],
    [i.crashLoopTripped, "crash_loop", `检测到 5 分钟内多次异常重启，已触发安全熔断并暂停自动续跑。请排查原因后${DEC}`],
    [out.length, "outward_actions", `中断前本轮已发起外部动作（${[...new Set(out.map((x) => x.label))].slice(0, 4).join("、")}），系统已阻止重启自动续跑。请先核实外部实际状态，再${DEC}`],
    [!i.wasGracefulRestart, "unexpected_restart", `上次退出非优雅重启或本机重启标记无效${PAUSED}核实任务状态后${DEC}`],
    [t.deviceStateTouched === true || t.executionDomain === "android" || t.androidDeviceIds?.length, "device_state_touched", `该任务已触碰浏览器或桌面交互状态，${NO_AUTO}页面与应用状态后${DEC}`],
    [!unv && bad.length, "non_read_only_tools", `本轮已调用非只读工具（${bad.slice(0, 4).join("、")}），${NO_AUTO}执行状态后${DEC}`],
    [t.readOnly !== true || t.workspaceStaging?.stagedDiff?.hasChanges, "not_read_only", `该任务包含写入或执行权限，${NO_AUTO}工作区状态后${DEC}`],
    [i.hasActiveSubagents, "active_subagents", `该任务包含子任务协作执行，${NO_AUTO}进度后${DEC}`],
    [unv, "unverified_history", `无法完整核验本轮工具执行记录，按安全默认暂停自动续跑。请核实状态后${DEC}`],
  ];
  const hits = checks.filter(([hit]) => !!hit);
  if (!hits.length) return { action: "auto_resume", reasons: [], waitingDetail: "优雅重启后核对并恢复只读任务" };
  return {
    action: "require_user_review", reasons: hits.map(([, r]) => r),
    waitingDetail: san(hits[0]![2], i.redact), waitingOptions: rOpts(), waitToken: `${RESTART_GATE_WAIT_TOKEN_PREFIX}${ep}`,
  };
}
export function applyTicketRestartDecision(t: TicketRecord, d: TicketRestartDecision, now: number, red?: (text: string) => string) {
  if (!t.providerOverride && !t.modelOverride && t.modelEscalation?.runEpoch === t.runEpoch - 1) t.modelEscalation = { ...t.modelEscalation, runEpoch: t.runEpoch };
  if (d.action === "auto_resume") {
    t.waiting ??= { reason: "env", since: now, detail: d.waitingDetail };
    return;
  }
  t.wakePending = undefined;
  if (t.waiting?.reason === "user") {
    if (t.waiting.detail) t.waiting.detail = san(t.waiting.detail, red);
    return;
  }
  t.waiting = { reason: "user", since: now, detail: d.waitingDetail, waitToken: d.waitToken, options: d.waitingOptions };
}
function cCalls(c: unknown, out: Set<string>) {
  if (Array.isArray(c)) for (const b of c) if (isRecord(b) && b.type === "toolCall" && isS(b.name)) out.add(b.name);
}
async function abT(h: D.Harness, ids: Iterable<number>, x: Ctx) {
  for (const id of ids) await h.abortTask(id as never, x).catch(() => {});
}
const SUB_DONE = kset("ready failed stopped");
export async function inspectBuiltInTicketsForRestartGate(h: D.Harness, st: ROSt, x: Ctx) {
  const res = new Map<string, WorkerEpochInspection>();
  if (!st) return res;
  for (const t of vals(st.tickets)) {
    if ((t.status !== "running" && t.status !== "pausing") || t.externalExecution) continue;
    const subs = vals(st.subagents).some((s) => s.ticketId === t.id && !SUB_DONE.has(s.state ?? ""));
    const cid = t.workerConversationId as Cid;
    const cv = await h.conversation(cid, x);
    if (!cv) {
      res.set(t.id, { executedTools: undefined, historyVerified: false, hasActiveSubagents: subs });
      continue;
    }
    const [lv, sub] = await Promise.all([h.snapshot(D.LiveDoc, cid, x), h.commit((tx) => tx.submissionByRequest(cid, `kulo:worker-run:${t.id}:${t.runEpoch}`), x)]);
    const ts = new Set<string>();
    for (const s of [...(lv?.tools ?? []), ...(lv?.nestedTools ?? [])]) if (isS(s.name)) ts.add(s.name);
    cCalls(lv?.generation?.message?.content, ts);
    let ok = true;
    if (!(sub?.type === "input" && sub.status === "queued")) {
      const minId = (sub?.type === "input" && "entry" in sub && sub.entry != null ? sub.entry : lv?.run?.first) as D.EntryId | undefined;
      let n = 0;
      let cur: D.Cursor | undefined;
      for (;;) {
        const pg = await cv.entries(compact({ order: "ascending" as const, minEntryId: minId }), 200, cur, x);
        for (const e of pg.items) {
          for (const m of e.model ?? []) {
            if (D.AssistantEntry.is(e) && m?.role === "assistant") cCalls(m.content, ts);
            else if (D.ToolResultEntry.is(e) && m?.role === "toolResult" && isS(m.toolName)) ts.add(m.toolName);
          }
        }
        if (!pg.next) break;
        if (++n >= 20) {
          ok = false;
          break;
        }
        cur = pg.next;
      }
    }
    res.set(t.id, { executedTools: ok ? [...ts] : undefined, historyVerified: ok, hasActiveSubagents: subs, ...(lv?.run?.taskId != null ? { liveRunTaskId: +lv.run.taskId } : {}) });
  }
  return res;
}
export async function preAbortFencedWorkerTasks(h: D.Harness, st: ROSt, unf: Unf, ins: ReadonlyMap<string, WorkerEpochInspection>, x: Ctx) {
  if (!ins.size) return;
  const convs = new Set<number>();
  const tids = new Set<number>();
  for (const [id, v] of ins) {
    if (v.liveRunTaskId != null) tids.add(v.liveRunTaskId);
    const t = st?.tickets[id];
    if (!t) continue;
    convs.add(t.workerConversationId);
    if (t.activeTaskId != null) tids.add(t.activeTaskId);
  }
  for (const s of vals(st?.subagents)) if (ins.has(s.ticketId)) convs.add(s.conversationId);
  for (const { record: r } of unf.tasks) if (convs.has(+r.conversationId)) tids.add(+r.id);
  await abT(h, tids, x);
}
export async function abortActiveOrchestratorConversationsBeforeResume(h: D.Harness, st: ROSt, unf: Unf, rootCid: number, x: Ctx) {
  const cands = new Set<number>([rootCid]);
  for (const t of vals(st?.topics)) if (!t.deletedAt) cands.add(t.conversationId);
  for (const id of [...unf.submissions.map((s) => +s.conversationId), ...unf.tasks.map((t) => +t.record.conversationId)]) {
    if (S.isOrchestratorConversation(id, st)) cands.add(id);
  }
  const active: number[] = [];
  const tids = new Set<number>();
  for (const id of cands) {
    const lv = await h.snapshot(D.LiveDoc, id as Cid, x);
    const fg = unf.tasks.filter(({ record: r }) => +r.conversationId === id && !r.background && !PROTECTED_ROOT_SYSTEM_TASK_KINDS.has(r.kind));
    if (!lv?.run && !unf.submissions.some((s) => +s.conversationId === id) && !fg.length) continue;
    active.push(id);
    if (lv?.run?.taskId != null) tids.add(+lv.run.taskId);
    for (const { record: r } of fg) tids.add(+r.id);
  }
  await abT(h, tids, x);
  for (const id of active) {
    const cv = await h.conversation(id as Cid, x);
    if (cv) await abortConversationSafely(h, cv, x);
  }
  return active;
}

const { max, min, round } = Math;
type Conv = D.Conversation;
const ROOT = +D.ROOT_CONVERSATION_ID;
const DONE = kset("closed stopped ready");
const SD = S.KuloStateDoc;
const orgC = async (d: { harness: D.Harness; getRootConversation: () => Conv }, id: number | undefined, x: Ctx) =>
  (await d.harness.conversation((id ?? ROOT) as Cid, x)) ?? d.getRootConversation();
const subMeta = (tx: D.Tx, c: Conv, requestId: string, content: string, kind: AutomaticChatEntryKind, data: D.JsonObject, now: number) =>
  submitAutomaticChatInputWithMeta(tx, c, { type: "input", whenBusy: "followUp", requestId, content, entry: { kind, data } }, now);

export interface TrackedWorkerRuntime { ticketId: string; workerConversationId: number; runEpoch: number; lastActivityAt: number; detachObserver?: () => void }
export interface HubWatchdogDeps {
  harness: D.Harness; getRootConversation: () => Conv; revokeTicketConnections: (ticketId: string) => void;
  isClosed: () => boolean; isHandoverBarrierActive: () => boolean; getWatchdogMinutes: () => number; checkIntervalMs: number; stallMsOverride?: number;
  onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, context: Ctx) => Promise<unknown> | void;
}
export class HubWatchdog {
  #tr = new Map<string, TrackedWorkerRuntime>();
  #al = new Map<string, number>();
  #tm: ReturnType<typeof setInterval> | null = null;
  #busy = false;
  constructor(private d: HubWatchdogDeps) {}
  start() {
    if (this.#tm || this.d.isClosed()) return;
    this.#tm = setInterval(() => void (!this.d.isHandoverBarrierActive() && void this.checkNow()), this.d.checkIntervalMs);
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
  touchActivity(id: string) { if (this.#tr.has(id)) this.#tr.get(id)!.lastActivityAt = Date.now(); }
  getLastActivityAt(id: string) { return this.#tr.get(id)?.lastActivityAt; }
  async trackRunning(id: string, w: number, ep: number) {
    const d = this.d;
    if (d.isClosed()) return;
    const t = (await d.harness.snapshot(SD, BG))?.tickets[id];
    if (d.isClosed() || !t || t.runEpoch !== ep || t.status !== "running") return;
    const p = this.#tr.get(id);
    if (!t.externalExecution && p?.runEpoch === ep && p.workerConversationId === w) {
      p.lastActivityAt = Date.now();
      return;
    }
    p?.detachObserver?.();
    this.#tr.delete(id);
    if (t.externalExecution) return;
    const r: TrackedWorkerRuntime = { ticketId: id, workerConversationId: w, runEpoch: ep, lastActivityAt: Date.now() };
    this.#tr.set(id, r);
    void d.harness.observeConversation(w as Cid, { advance: () => void (r.lastActivityAt = Date.now()), end: () => {} }, BG, { min: 1, max: 1 })
      .then((o) => (d.isClosed() || this.#tr.get(id) !== r ? o.detach() : (r.detachObserver = () => o.detach()))).catch(() => {});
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
    const m = d.getWatchdogMinutes();
    if (d.isClosed() || this.#busy || (m <= 0 && d.stallMsOverride == null)) return;
    this.#busy = true;
    try {
      const sm = d.stallMsOverride ?? max(1, m) * 60_000;
      const st = await d.harness.snapshot(SD, BG);
      if (!st || d.isClosed()) return;
      const lm = max(sm * 3, 15 * 60_000);
      const now = Date.now();
      for (const id of [...this.#tr.keys()]) if (st.tickets[id]?.status !== "running") this.untrack(id);
      for (const t of vals(st.tickets)) {
        const ext = t.externalExecution;
        if (t.status !== "running" || ext?.pendingPermissions?.length || ext?.pendingClarifications?.length) continue;
        if (!ext && this.#tr.get(t.id)?.runEpoch !== t.runEpoch) await this.trackRunning(t.id, t.workerConversationId, t.runEpoch);
        const start = t.startedRunningAt ?? t.updatedAt ?? t.createdAt;
        const idle = max(0, now - max(ext ? (ext.lastActivityAt ?? 0) : (this.#tr.get(t.id)?.lastActivityAt ?? 0), start, t.latestReport?.at ?? 0));
        const run = max(0, now - start);
        const why = idle >= sm ? "stalled" : run >= lm ? "long_running" : null;
        const k = `${t.id}:${t.runEpoch}:${why}`;
        if (!why || now - (this.#al.get(k) ?? 0) < (why === "stalled" ? sm : lm)) continue;
        const org = await orgC(d, t.originConversationId, BG);
        const submitted = await d.harness.commit(async (tx) => {
          const state = await tx.doc(SD), live = state.tickets[t.id];
          if (!live || live.status !== "running" || live.runEpoch !== t.runEpoch || live.originConversationId !== t.originConversationId) return;
          const member = live.memberExecution;
          if (member && +org.id !== live.originConversationId) return;
          const observer = member && member.scope !== "private" && workspaceActor(state, +org.id) !== member.authorId;
          // A later speaker can own the foreground when an earlier worker
          // trips the watchdog. Only Kulo (group SuperAgent) may supervise it.
          const row = observer ? (await groupTaskStatus(tx, +org.id, live.id))?.[0] : undefined;
          if (observer && !row?.canControl) return;
          const base = { ticketId: t.id, title: row?.executor ?? t.title, role: t.role, reason: why,
            idleSec: round(idle / 1000), runningSec: round(run / 1000) } as const;
          const isAcp = await isAcpMainBrainConversationInTx(tx, Number(org.id));
          if (!isAcp) await injTools(tx, org.id, ["kulo_inspect"]);
          const prompt = PR.formatWorkerWatchdogMessage(compact({ ...base, externalKind: ext?.binding.kind, acpMainBrain: isAcp }));
          return subMeta(tx, org, `kulo:watchdog:${t.id}:${t.runEpoch}:${why}:${now}`, prompt, S.WorkerWatchdogEntry.kind, { ...base, runEpoch: t.runEpoch }, now);
        }, BG);
        if (!submitted) continue;
        this.#al.set(k, now);
        if (submitted.acpRelay && d.onAcpMainBrainRelay) {
          await Promise.resolve(d.onAcpMainBrainRelay(submitted.acpRelay, BG)).catch(() => {});
        }
      }
    } catch {
      // ignore transient watchdog tick errors
    } finally {
      this.#busy = false;
    }
  }
}

export interface HubFailureRecoveryDeps {
  harness: D.Harness; getRootConversation: () => Conv; failureRecoveryTask: ReturnType<typeof TR.createFailureRecoveryTask>;
  isClosed: () => boolean; isRecovering: () => boolean; isExecutorPaused: () => boolean; broadcastTickets: (context: Ctx) => Promise<void>;
  onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, context: Ctx) => Promise<unknown> | void;
}
const done = (t: { status: string; recovery?: { startedAt: number } } | undefined, at: number) => !t?.recovery || t.recovery.startedAt !== at || DONE.has(t.status);
async function reviewTx(tx: D.Tx, org: Conv, id: string, at: number): Promise<{ next: number | null; acpRelay?: AcpMainBrainRelayDispatch }> {
  const st = await tx.doc(SD);
  const cur = st.tickets[id];
  if (done(cur, at)) return { next: null };
  const rec = cur!.recovery!;
  const tg = TR.recoveryLeaf(st, cur!);
  const now = Date.now();
  const ts = tg.status;
  if (ts === "ready") {
    TR.resolveSupersededTickets(st, tg, now);
    return { next: null };
  }
  if (ts === "running" || ts === "pausing") return { next: now + 30_000 };
  const blk = ts === "blocked" || (ts === "waiting" && (tg.waiting?.reason === "user" || tg.waiting?.reason === "coordinator"));
  let nx: number | null = null;
  let acpRelay: AcpMainBrainRelayDispatch | undefined;
  if (blk || now >= rec.deadlineAt) {
    rec.state = "exhausted";
    rec.nextAttemptAt = undefined;
    if (blk) rec.notifiedAt ??= tg.latestReport?.at ?? now;
    else if (rec.notifiedAt) return { next: null };
    else {
      const fl = ts === "failed";
      const rep = fl ? tg : cur!;
      const sum = fl ? (tg.latestReport?.summary ?? "自动恢复未能完成任务。") : TR.recoveryWaitSummary(tg);
      const msg = PR.formatRecoveryExhaustedRelayMessage(compact({ title: rep.title, summary: sum, replacementStatus: fl ? undefined : ts }));
      acpRelay = (await submitAutomaticChatInputWithMeta(tx, org, {
        type: "input", whenBusy: "followUp", requestId: `kulo:recovery-exhausted:${id}:${at}`, content: msg,
        entry: { kind: S.WorkerRelayEntry.kind, data: { ticketId: rep.id, title: rep.title, role: rep.role, state: "failed", summary: sum, deliverable: null, question: null } },
      }, now)).acpRelay;
      rec.notifiedAt = now;
    }
  } else {
    const w = ts !== "failed" ? min(now + 30_000, rec.deadlineAt) : rec.attempts >= TR.MAX_RECOVERY_ATTEMPTS ? rec.deadlineAt : rec.nextAttemptAt != null && now < rec.nextAttemptAt ? min(rec.nextAttemptAt, rec.deadlineAt) : undefined;
    if (w != null) return { next: w };
    rec.attempts++;
    rec.nextAttemptAt = min(now + TR.RECOVERY_REVIEW_INTERVAL_MS, rec.deadlineAt);
    const isAcp = await isAcpMainBrainConversationInTx(tx, Number(org.id));
    if (!isAcp) await injTools(tx, org.id, ["kulo_inspect"]);
    const msg = PR.formatWorkerRecoveryMessage({
      ticketId: tg.id, title: tg.title, summary: tg.latestReport?.summary ?? "execution incomplete",
      attempt: rec.attempts, maxAttempts: TR.MAX_RECOVERY_ATTEMPTS, envId: tg.envId,
      deviceLocked: !canSwitchEnvDuringRecovery(tg, st.topics?.[tg.originTopicId ?? "root"]?.targetDeviceId),
      acpMainBrain: isAcp,
    });
    acpRelay = (await subMeta(tx, org, `kulo:recovery:${id}:${at}:${rec.attempts}`, msg, S.WorkerRecoveryEntry.kind, { ticketId: tg.id, rootTicketId: id, startedAt: at, attempt: rec.attempts, runEpoch: tg.runEpoch }, now)).acpRelay;
    nx = rec.nextAttemptAt;
  }
  cur!.updatedAt = now;
  for (const r of vals(st.tickets)) if (r.id !== cur!.id && r.recovery?.rootTicketId === id && r.recovery.startedAt === at) {
    r.recovery = { ...rec };
    r.updatedAt = now;
  }
  return compact({ next: nx, acpRelay });
}
export class HubFailureRecovery {
  constructor(private d: HubFailureRecoveryDeps) {}
  async startLegacyRecovery(x: Ctx) {
    await this.d.harness.commit(async (tx) => {
      const [st, ss] = await Promise.all([tx.doc(SD), tx.doc(SetDoc)]);
      for (const i of TR.planLegacyFailureRecovery(st, (id) => isSetDel(id, ss), Date.now())) {
        await tx.createTask(this.d.failureRecoveryTask, { ticketId: i.ticketId, startedAt: i.startedAt }, {
          ownership: { kind: "conversation" }, conversationId: (i.originConversationId ?? ROOT) as Cid, background: true,
        });
      }
    }, x);
  }
  async review(id: string, at: number, x: Ctx) {
    const d = this.d;
    if (d.isClosed()) return null;
    if (d.isRecovering() || d.isExecutorPaused()) return Date.now() + 30_000;
    const [sn, ss] = await Promise.all([d.harness.snapshot(SD, x), d.harness.snapshot(SetDoc, x)]);
    const root = sn?.tickets[id];
    if (done(root, at) || isSetDel(root!.originTopicId, ss) || sn?.topics?.[root!.originTopicId ?? "root"]?.deletedAt) return null;
    const org = await orgC(d, root!.originConversationId, x);
    const { next: nx, acpRelay } = await org.commit((tx) => reviewTx(tx, org, id, at), x);
    await d.broadcastTickets(x);
    if (acpRelay && d.onAcpMainBrainRelay) {
      await Promise.resolve(d.onAcpMainBrainRelay(acpRelay, x)).catch(() => {});
    }
    return nx;
  }
}
