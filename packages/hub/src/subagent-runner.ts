import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { AssistantEntry, UserEntry, type AgentChange, type Conversation, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { SerialQueue } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import { ProjectError } from "./projects.js";
import { SUBAGENT_MAX_TURNS } from "./run-health-policy.js";
import * as S from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";
import { createTicketWorkerEnv } from "./ticket-dispatch.js";
import type { RunSubagentsRequest, SubagentTaskOutcome } from "./tools-worker.js";

const BG = BACKGROUND_CONTEXT;
const PARTIAL_WARN = "[PARTIAL WRITE WARNING] This writable teammate did not finish cleanly; the ticket staged workspace may contain partial edits. Inspect actual files / git diff before continuing or reporting ready.";
const STATE_RANK: Record<NonNullable<P.SubagentRecord["state"]>, number> = {
  running: 0, queued: 1, waiting: 2, failed: 3, ready: 4, stopped: 5,
};

export const clampSubagentTimeoutSeconds = (req: number | undefined, ro: boolean) =>
  typeof req !== "number" || !Number.isFinite(req) ? (ro ? 180 : 300) : Math.max(30, Math.min(900, Math.floor(req)));

function fnv1a32(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export function aggregateTicketSubagentSummaries(st: Readonly<S.KuloDurableState> | undefined): Map<string, P.TicketSubagentSummary> {
  const grouped = new Map<string, P.SubagentRecord[]>();
  for (const sub of Object.values(st?.subagents ?? {})) {
    const list = grouped.get(sub.ticketId);
    if (list) list.push(sub);
    else grouped.set(sub.ticketId, [sub]);
  }
  const out = new Map<string, P.TicketSubagentSummary>();
  for (const [tid, list] of grouped) {
    const p = st?.tickets?.[tid], active = Boolean(p && (p.status === "running" || p.status === "pausing"));
    list.sort((a, b) => a.id.localeCompare(b.id));
    let running = 0;
    const parts = list.map((s) => {
      const ss = s.state ?? "ready";
      if (active && ss === "running") running++;
      return `${s.id}:${ss}:${s.runs}:${s.updatedAt}:${s.lastSummary?.length ?? 0}`;
    });
    out.set(tid, { running, total: list.length, revision: fnv1a32(`${active ? 1 : 0}|${parts.join("|")}`) });
  }
  return out;
}

export function buildTicketSubagentViews(st: Readonly<S.KuloDurableState> | undefined, tid: string, redact: (v: string) => string): P.SubagentCardView[] {
  return Object.values(st?.subagents ?? {})
    .filter((s) => s.ticketId === tid)
    .sort((a, b) => STATE_RANK[a.state ?? "ready"] - STATE_RANK[b.state ?? "ready"] || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .map((s) => {
      const raw = s.lastSummary?.trim(), lastSummary = raw && raw.length > 400 ? `${raw.slice(0, 399)}…` : raw || undefined;
      return redactCredentialData(compact({
        id: s.id, name: s.name, role: s.role, roleLabel: s.roleLabel, readOnly: s.readOnly,
        runs: s.runs, state: s.state ?? "ready", lastSummary, updatedAt: s.updatedAt,
      }) as P.SubagentCardView, redact);
    });
}

export function settlePendingSubagentsInTx(st: S.KuloDurableState, tid: string, now: number) {
  for (const s of Object.values(st.subagents ?? {})) {
    if (s.ticketId === tid && (s.state === "queued" || s.state === "waiting")) {
      s.state = "stopped";
      s.updatedAt = now;
    }
  }
}

export function pruneClosedSubagentsInTx(st: S.KuloDurableState, maxClosed = 512) {
  const all = Object.values(st.subagents ?? {});
  if (all.length <= maxClosed) return;
  const byP = new Map<string, { sortAt: number; items: P.SubagentRecord[] }>();
  let total = 0;
  for (const s of all) {
    const p = st.tickets?.[s.ticketId];
    if (p && p.status !== "closed") continue;
    total++;
    const b = byP.get(s.ticketId) ?? { sortAt: p?.updatedAt ?? s.updatedAt, items: [] };
    b.sortAt = Math.max(b.sortAt, s.updatedAt);
    b.items.push(s);
    byP.set(s.ticketId, b);
  }
  if (total <= maxClosed) return;
  for (const b of [...byP.values()].sort((a, c) => a.sortAt - c.sortAt)) {
    if (total <= maxClosed) break;
    for (const s of b.items) {
      delete st.subagents?.[s.id];
      delete st.conversationToSubagent?.[String(s.conversationId)];
      total--;
    }
  }
}

export function extractAssistantText(entries: readonly unknown[], opts: { stopAtUser?: boolean; reverse?: boolean } = {}): string {
  const seq = opts.reverse ? [...entries].reverse() : entries;
  for (const e of seq) {
    if (opts.stopAtUser && UserEntry.is(e as never)) break;
    if (!AssistantEntry.is(e as never)) continue;
    const msg = (e as { model?: ReadonlyArray<{ role?: string; content?: unknown[] }> }).model?.[0];
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const texts = msg.content
      .filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
      .map((b) => b.text.trim()).filter(Boolean);
    if (texts.length) return texts.join("\n");
  }
  return "";
}
export const extractCurrentTurnAssistantText = (entries: readonly unknown[]): string => extractAssistantText(entries, { stopAtUser: true });

export interface SubagentRunnerHost {
  harness: Harness; envManager: EnvManager; isClosed: () => boolean;
  getRoles: () => Record<string, P.RolePreset>; getMaxSubagentsPerTicket: () => number;
  getDefaultTimeoutOverrideMs?: () => number | undefined;
  resolveSubagentAgent: (subPreset: P.RolePreset | undefined, requestedThinking: P.ThinkingEffort | undefined) => {
    model: NonNullable<AgentChange["model"]>; thinkingLevel: NonNullable<AgentChange["thinkingLevel"]>;
  };
  buildSubagentTools: (ticket: Readonly<P.TicketRecord>, readOnly: boolean) => Pick<AgentChange, "extensions" | "tools">;
  syncSubagentConversation: (conv: Conversation, ticket: Readonly<P.TicketRecord>, sub: Readonly<P.SubagentRecord>, context: Context) => Promise<void>;
  touchParentActivity: (ticketId: string) => void;
}

interface Job { record: P.SubagentRecord; conv: Conversation; reused: boolean; runNumber: number; promptText: string; timeoutMs: number; }
const outcome = (j: Job, status: SubagentTaskOutcome["status"], summary: string): SubagentTaskOutcome => ({
  agentId: j.record.id, name: j.record.name, role: j.record.role, roleLabel: j.record.roleLabel,
  readOnly: j.record.readOnly, reused: j.reused, status, summary,
});

function assertParentRunning(st: Readonly<S.KuloDurableState>, t: Readonly<P.TicketRecord>, requireSlot = false) {
  const p = st.tickets[t.id];
  if (!p || p.status !== "running" || p.runEpoch !== t.runEpoch || (requireSlot && !st.slots.holders.includes(t.id))) {
    throw new ProjectError(409, "worker_not_running", "所属工单尚未取得执行资格。");
  }
}

export class KuloSubagentRunner {
  readonly #queues = new Map<number, SerialQueue>();
  readonly #draining = new Set<string>();

  constructor(private readonly h: SubagentRunnerHost) {}
  isDraining(id: string) { return this.#draining.has(id); }

  async runSubagents(req: RunSubagentsRequest, ctx: Context = BG): Promise<SubagentTaskOutcome[]> {
    let q = this.#queues.get(req.callerConversationId);
    if (!q) {
      q = new SerialQueue();
      this.#queues.set(req.callerConversationId, q);
    }
    try {
      return await q.run(() => this.#runBatch(req, ctx));
    } finally {
      if (!q.pending && this.#queues.get(req.callerConversationId) === q) this.#queues.delete(req.callerConversationId);
    }
  }

  async #patchSub(t: Readonly<P.TicketRecord>, subId: string, fn: (cur: P.SubagentRecord) => void, ctx: Context) {
    await this.h.harness.commit(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc), cur = st.subagents?.[subId];
      if (cur && st.tickets[t.id]?.runEpoch === t.runEpoch) {
        fn(cur);
        cur.updatedAt = Date.now();
      }
    }, ctx);
  }

  async #finishJob(
    j: Job, t: Readonly<P.TicketRecord>, req: RunSubagentsRequest,
    status: SubagentTaskOutcome["status"], summary: string, progress: string, ctx: Context,
  ) {
    await this.#patchSub(t, j.record.id, (cur) => {
      cur.state = status === "done" ? "ready" : "failed";
      cur.lastSummary = summary.slice(0, 1000);
    }, ctx);
    req.onProgress?.(progress);
    return outcome(j, status, summary);
  }

  async #runBatch(req: RunSubagentsRequest, ctx: Context) {
    const snap = await this.h.harness.snapshot(S.KuloStateDoc, ctx), key = String(req.callerConversationId);
    if (snap?.conversationToSubagent?.[key]) throw new Error("Forbidden: Subagents cannot spawn nested subagents (max depth = 1).");
    const t = snap?.conversationToTicket[key] ? snap.tickets[snap.conversationToTicket[key]!] : undefined;
    if (!t) throw new Error("kulo_subagent can only be called inside an active Worker Ticket conversation.");
    if (t.status !== "running") throw new ProjectError(409, "worker_not_running", "所属工单尚未取得执行资格。");
    const roles = this.h.getRoles();
    if (!P.resolveRolePresetFromPool(roles, t.role).preset?.allowSubagents) {
      throw new Error(`Role '${t.role}' is not authorized to spawn subagents (allowSubagents=false).`);
    }
    const maxBatch = Math.max(1, Math.min(8, this.h.getMaxSubagentsPerTicket()));
    if (req.tasks.length > maxBatch) {
      throw new Error(`Subagent batch size (${req.tasks.length}) exceeds maxSubagentsPerTicket (${maxBatch}). Split into batches of at most ${maxBatch}.`);
    }
    const existing = Object.values(snap?.subagents ?? {}).filter((s) => s.ticketId === t.id), maxRuns = Math.max(16, maxBatch * 4);
    const newRuns = req.tasks.filter((_, i) => !req.invocationId || !existing.some((s) => s.invocationId === `${req.invocationId}:${i}`)).length;
    if (existing.reduce((s, x) => s + x.runs, 0) + newRuns > maxRuns) {
      throw new Error(`Ticket '${t.id}' reached its subagent invocation limit (${maxRuns} runs). Please synthesize existing findings and report.`);
    }

    const jobs = await this.#prepareJobs(req, t, roles, existing, ctx);
    if (t.executionDomain !== "android" && t.scratchDir) {
      const staged = S.getActiveStagedCwd(t), frozen = (await this.h.harness.snapshot(S.KuloStateDoc, ctx))?.ticketExecutionModes?.[t.id];
      const env = createTicketWorkerEnv(this.h.envManager, t, {
        dir: staged ?? t.workspaceDir, executionKey: t.id,
        executionMode: frozen?.runEpoch === t.runEpoch ? frozen.mode : undefined, stagedTaskId: staged && !t.externalExecution ? t.id : undefined,
      });
      const r = await env.createDir(t.scratchDir, { recursive: true }, ctx);
      if (!r.ok) throw new Error(r.error.message);
    }
    const touch = () => this.h.touchParentActivity(t.id);
    const onAbort = () => {
      if (this.h.isClosed()) return;
      for (const j of jobs) void j.conv.abort(BG, { background: true }).catch((e) => console.error(`[KuloSubagent:abort:${j.record.id}]`, e));
    };
    ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });
    try {
      touch();
      const wq = new SerialQueue();
      let broken = false;
      return await Promise.all(jobs.map((j) =>
        j.record.readOnly ? this.#runJob(j, t, req, touch, ctx) : wq.run(async () => {
          if (broken) {
            await this.#patchSub(t, j.record.id, (cur) => {
              cur.state = "stopped";
              if (j.reused && cur.runs > 1) cur.runs--;
              cur.lastSummary = "前序可写队友未正常完成，已熔断跳过";
            }, BG);
            req.onProgress?.(`[子智能体跳过] ${j.record.name}: 前序可写队友未正常完成`);
            return outcome(j, "error", "Skipped because an earlier writable teammate timed out or aborted in the shared workspace.");
          }
          const res = await this.#runJob(j, t, req, touch, ctx);
          if (res.status !== "done") broken = true;
          return res;
        }),
      ));
    } finally {
      ctx.abortSignal?.removeEventListener("abort", onAbort);
    }
  }

  async #prepareJobs(req: RunSubagentsRequest, t: Readonly<P.TicketRecord>, roles: Record<string, P.RolePreset>, existing: P.SubagentRecord[], ctx: Context) {
    const jobs: Job[] = [], seen = new Set<string>();
    let nextSeq = existing.length + 1;
    const timeoutFor = (sec: number | undefined, ro: boolean) => {
      const ov = this.h.getDefaultTimeoutOverrideMs?.();
      return ov !== undefined && sec === undefined ? ov : clampSubagentTimeoutSeconds(sec, ro) * 1000;
    };
    for (const [idx, tr] of req.tasks.entries()) {
      const invId = req.invocationId ? `${req.invocationId}:${idx}` : undefined;
      if (!tr.goal) throw new Error("Each subagent task must include a non-empty `goal`.");
      const hit = existing.find((s) =>
        (invId && s.invocationId === invId) || (tr.agentId && s.id === tr.agentId)
        || (!tr.agentId && tr.name && s.name.toLowerCase() === tr.name.toLowerCase()),
      );
      if (hit) {
        if (this.#draining.has(hit.id)) throw new Error(`Teammate '${hit.name}' (${hit.id}) is still draining after an earlier timeout. Wait briefly or spawn a new teammate instead of reusing its agent_id.`);
        if (seen.has(hit.id)) throw new Error(`Cannot invoke the same teammate '${hit.name}' (${hit.id}) twice in one parallel batch. Combine the instructions or invoke sequentially.`);
        seen.add(hit.id);
        const conv = await this.h.harness.conversation(hit.conversationId as ConversationId, ctx);
        if (!conv) throw new Error(`Subagent conversation for '${hit.id}' was not found.`);
        const updated = await this.h.harness.commit(async (tx) => {
          const st = await tx.doc(S.KuloStateDoc);
          assertParentRunning(st, t);
          st.subagents ??= {};
          const cur = st.subagents[hit.id];
          if (!cur) throw new Error(`Subagent '${hit.id}' missing in state.`);
          if (!invId || cur.invocationId !== invId) cur.runs++;
          cur.invocationId = invId;
          if (tr.scope?.trim()) cur.narrowedScope = tr.scope.trim();
          cur.state = "queued";
          cur.updatedAt = Date.now();
          return cloneDurable(cur);
        }, ctx);
        await this.h.syncSubagentConversation(conv, t, updated, ctx);
        jobs.push({
          record: updated, conv, reused: true, runNumber: updated.runs,
          promptText: [`[Parent Worker Follow-Up — Round ${updated.runs}]`, tr.goal, ...(tr.scope ? ["", `[Updated Narrowed Scope]\n${tr.scope}`] : [])].join("\n"),
          timeoutMs: timeoutFor(tr.timeoutSeconds, updated.readOnly),
        });
        continue;
      }
      if (tr.agentId) throw new Error(`Subagent '${tr.agentId}' does not exist on ticket '${t.id}'. Omit agent_id to create a new subagent.`);
      const { roleId, preset } = P.resolveRolePresetFromPool(roles, tr.role, "scout");
      if (preset?.enabled === false) throw new Error(`子智能体角色 '${preset.label} (${roleId})' 当前已被停用，请改选其他启用中的角色。`);
      if (preset?.external) throw new Error("外部 Agent 通过 Hub 独立工单执行，请把协作需求交回主 Agent 使用 kulo_dispatch。");
      const seq = nextSeq++, name = tr.name || `${roleId}-${seq}`;
      if (seen.has(`name:${name.toLowerCase()}`)) throw new Error(`Duplicate teammate name '${name}' in the same parallel batch. Use distinct names.`);
      seen.add(`name:${name.toLowerCase()}`);
      const readOnly = Boolean(t.readOnly || preset?.readOnly), subAgent = this.h.resolveSubagentAgent(preset, tr.thinkingLevel);
      const subConv = await this.h.harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: compact({
          model: subAgent.model, thinkingLevel: subAgent.thinkingLevel, ...this.h.buildSubagentTools(t, readOnly),
          cwd: t.executionDomain !== "android" ? S.getEffectiveWorkspaceDir(t) : undefined, maxTurns: SUBAGENT_MAX_TURNS,
        }),
      }, ctx);
      const now = Date.now();
      const record: P.SubagentRecord = compact({
        id: `${t.id}:S-${String(seq).padStart(2, "0")}`, state: "queued" as const, invocationId: invId, name, role: roleId,
        roleLabel: preset?.label ?? roleId, narrowedScope: tr.scope?.trim() || undefined, ticketId: t.id,
        parentConversationId: req.callerConversationId, conversationId: subConv.id as number, readOnly, runs: 1, createdAt: now, updatedAt: now,
      });
      await this.h.harness.commit(async (tx) => {
        const st = await tx.doc(S.KuloStateDoc);
        assertParentRunning(st, t);
        st.subagents ??= {};
        st.conversationToSubagent ??= {};
        st.subagents[record.id] = record;
        st.conversationToSubagent[String(subConv.id)] = record.id;
      }, ctx);
      jobs.push({
        record, conv: subConv, reused: false, runNumber: 1,
        promptText: [
          `Execute sub-task (${name}):`, "", `[Sub-task Goal]\n${tr.goal}`, ...(tr.scope ? ["", `[Narrowed Scope]\n${tr.scope}`] : []), "",
          "Return concise findings, exact file/line references, and real command verification results directly in your response.",
        ].join("\n"),
        timeoutMs: timeoutFor(tr.timeoutSeconds, readOnly),
      });
    }
    return jobs;
  }

  async #runJob(j: Job, t: Readonly<P.TicketRecord>, req: RunSubagentsRequest, touch: () => void, ctx: Context) {
    req.onProgress?.(`[子智能体启动] ${j.record.name} (${j.record.roleLabel}/${j.record.role}${j.reused ? " · 续接" : ""})`);
    let obs: { detach(): void } | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.h.harness.commit(async (tx) => {
        const st = await tx.doc(S.KuloStateDoc);
        assertParentRunning(st, t, true);
        const sub = st.subagents?.[j.record.id];
        if (sub) {
          sub.state = "running";
          sub.updatedAt = Date.now();
        }
      }, ctx);
      obs = await this.h.harness.observeConversation(j.conv.id, { advance: () => touch(), end: () => {} }, ctx, { min: 1, max: 1 }).catch(() => undefined);
      const sub = await j.conv.submit({ type: "input", content: j.promptText, requestId: `kulo:subagent:${j.record.id}:${j.runNumber}` }, ctx);
      const sentinel = Symbol("timeout");
      const raced = await Promise.race([
        sub.wait(ctx),
        new Promise<typeof sentinel>((res) => { timer = setTimeout(() => res(sentinel), j.timeoutMs); }),
      ]);
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (raced === sentinel && !ctx.abortSignal?.aborted) return await this.#handleTimeout(j, t, req, touch, ctx);
      const settled = raced === sentinel ? await sub.wait(ctx) : raced;
      await j.conv.waitForIdle(ctx);
      touch();
      const isErr = settled.status === "unanswered";
      const detail = isErr && settled.detail !== undefined ? `: ${typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)}` : "";
      let summary = isErr
        ? `子智能体未完成（${settled.reason}${detail}）`
        : extractCurrentTurnAssistantText((await j.conv.entries({}, 12, undefined, ctx)).items) || "（子智能体已执行完毕，未输出文本正文）";
      if (isErr && !j.record.readOnly) summary = `${PARTIAL_WARN}\n\n${summary}`;
      return await this.#finishJob(j, t, req, isErr ? "error" : "done", summary, `[子智能体${isErr ? "异常" : "完成"}] ${j.record.name}`, ctx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const body = j.record.readOnly ? `执行异常：${msg}` : `${PARTIAL_WARN}\n\n执行异常：${msg}`;
      return await this.#finishJob(j, t, req, "error", body, `[子智能体异常] ${j.record.name}: ${msg}`, BG);
    } finally {
      if (timer) clearTimeout(timer);
      obs?.detach();
    }
  }

  async #handleTimeout(j: Job, t: Readonly<P.TicketRecord>, req: RunSubagentsRequest, touch: () => void, ctx: Context) {
    const ac = new AbortController(), onOuter = () => ac.abort();
    ctx.abortSignal?.addEventListener("abort", onOuter, { once: true });
    const dt = setTimeout(() => ac.abort(), 5_000);
    let drained = false;
    try {
      drained = await j.conv.abort(withAbortSignal(ac.signal, ctx), { background: true }).then(() => true, () => false);
    } finally {
      clearTimeout(dt);
      ctx.abortSignal?.removeEventListener("abort", onOuter);
    }
    if (!drained) {
      this.#draining.add(j.record.id);
      void j.conv.waitForIdle(BG).catch(() => undefined).finally(() => this.#draining.delete(j.record.id));
    }
    touch();
    const partial = drained ? await j.conv.entries({}, 12, undefined, ctx).then((p) => extractCurrentTurnAssistantText(p.items), () => "") : "";
    const sec = Math.max(1, Math.round(j.timeoutMs / 1000));
    const guidance = drained
      ? `Timed out after ${sec}s. You may synthesize completed teammates' findings, narrow the scope, or resume this teammate via agent_id="${j.record.id}".`
      : `Timed out after ${sec}s and background teardown is still draining; do NOT reuse agent_id="${j.record.id}" immediately.`;
    const summary = [...(!j.record.readOnly ? [PARTIAL_WARN] : []), `[TIMEOUT] ${guidance}`, ...(partial ? [`Partial output from this round:\n${partial.slice(0, 1200)}`] : [])].join("\n\n");
    return this.#finishJob(j, t, req, "timeout", summary, `[子智能体超时] ${j.record.name} (${sec}s)`, ctx);
  }
}
