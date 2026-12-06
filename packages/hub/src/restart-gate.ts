import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context as Ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import { redactSecrets, type TicketRecord, type TicketWaitOption } from "@kulo/protocol";
import { errCode, isRegularFile, kset, vals } from "./capability-helpers.js";
import { PROTECTED_ROOT_SYSTEM_TASK_KINDS, abortConversationSafely } from "./conversation-abort.js";
import { writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { isOrchestratorConversation, type KuloDurableState } from "./state.js";
import { epochOutwardActions } from "./task-recovery.js";

export const BOOT_GATE_FILENAME = "boot-gate.json";
export const CRASH_LOOP_WINDOW_MS = 5 * 60_000;
export const CRASH_LOOP_THRESHOLD = 2;
export const RESTART_GATE_WAIT_TOKEN_PREFIX = "restart-gate:";
export const RESTART_GATE_CONTINUE_OPTION_ID = "restart-continue";
export const RESTART_GATE_STOP_OPTION_ID = "restart-stop";
export const DECLARED_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  ..."read tool_search web_fetch web_search kulo_skill_read kulo_connections kulo_media_capabilities kulo_memory_recall".split(" "),
  ..."recall list_mental_models get_mental_model get_page_tree search_pages get_page search_knowledge_pages list_knowledge_pages read_knowledge_page get_operation"
    .split(" ").map((s) => `hindsight_${s}`),
]);
export const isDeclaredReadOnlyTool = (n: string) => DECLARED_READ_ONLY_TOOLS.has(n);

type Cid = D.ConversationId;
export interface BootGateDiskState { version: 1; kind: "running" | "graceful"; localNodeId: string; bootId: string; startedAt: number; at: number; recentUnexpectedBoots: number[] }
export interface BootGateStartResult { localNodeId: string; bootId: string; startedAt: number; wasGracefulRestart: boolean; crashLoopTripped: boolean; recentUnexpectedBoots: number[] }
export type RestartGateBlockReason =
  | "failover" | "crash_loop" | "unexpected_restart" | "not_read_only" | "device_state_touched"
  | "outward_actions" | "non_read_only_tools" | "unverified_history" | "active_subagents";
export interface TicketRestartAutoResumeInput {
  ticket: Pick<TicketRecord, "id" | "readOnly" | "deviceStateTouched" | "inheritedBrowserSession" | "executionDomain" | "androidDeviceIds" | "outwardActions" | "workspaceStaging">;
  oldEpoch: number; wasGracefulRestart: boolean; bootWasFailover: boolean; crashLoopTripped: boolean;
  executedTools: readonly string[] | undefined; historyVerified?: boolean; hasActiveSubagents?: boolean; redact?: (text: string) => string;
}
export type TicketRestartDecision =
  | { action: "auto_resume"; reasons: []; waitingDetail: string }
  | { action: "require_user_review"; reasons: RestartGateBlockReason[]; waitingDetail: string; waitingOptions: TicketWaitOption[]; waitToken: string };
export interface WorkerEpochInspection { executedTools: string[] | undefined; historyVerified: boolean; hasActiveSubagents: boolean; liveRunTaskId?: number }

type Reason = RestartGateBlockReason;
type Disk = BootGateDiskState;
type Dec = TicketRestartDecision;
type Ins = WorkerEpochInspection;
type ROSt = Readonly<KuloDurableState> | undefined;
type Unf = Awaited<ReturnType<D.Harness["inspect"]>>;
const isS = (v: unknown): v is string => typeof v === "string";
const isFin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const nodeId = (s: string) => s.trim() || "local";
const gPath = (d: string) => path.join(d, BOOT_GATE_FILENAME);

function wG(f: string, v: Disk) {
  writeJsonFileAtomic(f, v, { pretty: true, fsync: true });
  if (process.platform === "win32") return;
  try { fs.chmodSync(f, 0o600); } catch {}
  try {
    const fd = fs.openSync(path.dirname(f), "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch {}
}
function rG(f: string): { exists: boolean; state?: Partial<Disk> } {
  let st: fs.Stats;
  try { st = fs.lstatSync(f); } catch (e) { return { exists: errCode(e) !== "ENOENT" }; }
  if (!isRegularFile(st)) return { exists: true };
  try {
    const raw = JSON.parse(fs.readFileSync(f, "utf8")) as unknown;
    return isRecord(raw) ? { exists: true, state: raw as Partial<Disk> } : { exists: true };
  } catch { return { exists: true }; }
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
  const stAt = prev?.bootId === bid && isFin(prev.startedAt) ? prev.startedAt : now;
  wG(f, { version: 1, kind: "graceful", localNodeId: nid, bootId: bid, startedAt: stAt, at: now, recentUnexpectedBoots: [] });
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

export function evaluateTicketRestartAutoResume(i: TicketRestartAutoResumeInput): Dec {
  const { ticket: t, oldEpoch: ep, executedTools: ts } = i;
  const out = epochOutwardActions(t, ep);
  const bad = Array.isArray(ts) ? [...new Set(ts.filter((n) => !isDeclaredReadOnlyTool(n)))] : [];
  const unv = ts == null || i.historyVerified === false;
  const checks: [unknown, Reason, string][] = [
    [i.bootWasFailover, "failover", `发生主备故障接管${PAUSED}先核实当前设备与外部状态，再${DEC}`],
    [i.crashLoopTripped, "crash_loop", `检测到 5 分钟内多次异常重启，已触发安全熔断并暂停自动续跑。请排查原因后${DEC}`],
    [
      out.length, "outward_actions",
      `中断前本轮已发起外部动作（${[...new Set(out.map((x) => x.label))].slice(0, 4).join("、")}），系统已阻止重启自动续跑。请先核实外部实际状态，再${DEC}`,
    ],
    [!i.wasGracefulRestart, "unexpected_restart", `上次退出非优雅重启或本机重启标记无效${PAUSED}核实任务状态后${DEC}`],
    [
      t.deviceStateTouched === true || t.inheritedBrowserSession || t.executionDomain === "android" || t.androidDeviceIds?.length,
      "device_state_touched", `该任务已触碰浏览器或桌面交互状态，${NO_AUTO}页面与应用状态后${DEC}`,
    ],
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
export function applyTicketRestartDecision(t: TicketRecord, d: Dec, now: number, red?: (text: string) => string) {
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
function cEnt(e: D.EntryRecord, out: Set<string>) {
  for (const m of e.model ?? []) {
    if (D.AssistantEntry.is(e) && m?.role === "assistant") cCalls(m.content, out);
    else if (D.ToolResultEntry.is(e) && m?.role === "toolResult" && isS(m.toolName)) out.add(m.toolName);
  }
}
async function abT(h: D.Harness, ids: Iterable<number>, x: Ctx) { for (const id of ids) await h.abortTask(id as never, x).catch(() => {}); }

const SUB_DONE = kset("ready failed stopped");
export async function inspectBuiltInTicketsForRestartGate(h: D.Harness, st: ROSt, x: Ctx) {
  const res = new Map<string, Ins>();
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
    const lv = await h.snapshot(D.LiveDoc, cid, x);
    const sub = await h.commit((tx) => tx.submissionByRequest(cid, `kulo:worker-run:${t.id}:${t.runEpoch}`), x);
    const ts = new Set<string>();
    for (const s of [...(lv?.tools ?? []), ...(lv?.nestedTools ?? [])]) if (isS(s.name)) ts.add(s.name);
    cCalls(lv?.generation?.message?.content, ts);
    let ok = true;
    if (!(sub?.type === "input" && sub.status === "queued")) {
      const minId = (sub?.type === "input" && "entry" in sub && sub.entry != null ? sub.entry : lv?.run?.first) as D.EntryId | undefined;
      for (let n = 0, cur: D.Cursor | undefined; ; ) {
        const pg = await cv.entries(compact({ order: "ascending" as const, minEntryId: minId }), 200, cur, x);
        for (const e of pg.items) cEnt(e, ts);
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
export async function preAbortFencedWorkerTasks(h: D.Harness, st: ROSt, unf: Unf, ins: ReadonlyMap<string, Ins>, x: Ctx) {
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
    if (isOrchestratorConversation(id, st)) cands.add(id);
  }
  const active: number[] = [];
  const tids = new Set<number>();
  for (const id of cands) {
    const lv = await h.snapshot(D.LiveDoc, id as Cid, x);
    const hasSub = unf.submissions.some((s) => +s.conversationId === id);
    const fg = unf.tasks.filter(({ record: r }) => +r.conversationId === id && !r.background && !PROTECTED_ROOT_SYSTEM_TASK_KINDS.has(r.kind));
    if (!lv?.run && !hasSub && !fg.length) continue;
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
