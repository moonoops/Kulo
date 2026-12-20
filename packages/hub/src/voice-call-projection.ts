import {
  AssistantEntry, CompactionEntry, ToolResultEntry, UserEntry, defineEntry,
  type EntryRecord, type JsonObject,
} from "@earendil-works/pi-durable";
import {
  isInternalCoordinatorPromptText, isSilentCoordinatorReplyText, redactSensitiveText,
  type ChatDisplayItem, type VoiceCallSummaryView, type VoiceCallTranscriptTurn, type VoiceCallUsage,
} from "@kulo/protocol";
import { MemoryContextRevocationEntry } from "./builtin-memory-entries.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import { RunHealthEscalationEntry } from "./run-health-policy.js";
import {
  CoordinatorEventEntry, MediaRelayEntry, WorkerRecoveryEntry, WorkerRelayEntry, WorkerWatchdogEntry,
  isRecoveryInputBoundary,
} from "./state.js";
import { isContextSyncEntry } from "./task-boards.js";
import { TurnAbortedEntry } from "./turn-aborted.js";
import { ContentPublicationEntry, KuloUserEntry, UiActionEntry } from "./ui-cards.js";
import {
  buildVoiceCallBrief, isLowSignalVoiceUserSentence, splitVoiceBriefSentences, voiceBriefFields, type VoiceBrief,
} from "./voice-brief.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

export const VOICE_CALL_MERGE_GAP_MS = 15 * 60_000;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

export interface VoiceCallSummaryData extends VoiceBrief {
  callId: string;
  callGroupId?: string;
  durationMs: number;
  turnCount: number;
  delegatedTicketIds: string[];
  startedAt: number;
  endedAt: number;
  projectScope?: string | null;
}

export const VoiceCallSummaryEntry = defineEntry<VoiceCallSummaryData & JsonObject>("kulo.voice.summary");

export interface OrderedVoiceTurn {
  entryId?: number;
  turn: VoiceCallTranscriptTurn;
}

export interface ConsolidateVoiceCallOptions {
  vTurns?: ReadonlyMap<string, readonly OrderedVoiceTurn[]>;
  scopes?: ReadonlyMap<number, string | null>;
  redact?: (text: string) => string;
}

export interface ResolvedVoiceCallGroup {
  callGroupId?: string;
  resumeMatchIds?: Set<string>;
  explicitMatched?: boolean;
}

const SILENT_TOOLS = new Set([
  "kulo_dispatch", "kulo_steer", "kulo_stop", "kulo_close",
  "kulo_task_board", "kulo_status", "kulo_inspect", "kulo_expression",
]);
const DISPATCH_TOOLS = new Set(["kulo_dispatch", "kulo_steer", "kulo_stop", "kulo_close"]);
const VOICE_FACT_KIND = "kulo.voice.fact";
const VOICE_DELEGATION_KIND = "kulo.voice.delegation";

const isStr = (v: unknown): v is string => typeof v === "string";
const clampInt = (v: number) => (!Number.isFinite(v) || v <= 0 ? 0 : Math.floor(v));
const posNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
const nonEmpty = (v: unknown) => (isStr(v) && v.trim() ? v.trim() : undefined);
const scopeOf = (v: unknown): string | null => (isStr(v) && v ? v : null);

function withinMergeGap(prevLastActivityAt: number, nextStartAt: number): boolean {
  if (prevLastActivityAt <= 0 || nextStartAt <= 0) return false;
  const delta = nextStartAt - prevLastActivityAt;
  return delta >= -CLOCK_SKEW_TOLERANCE_MS && delta <= VOICE_CALL_MERGE_GAP_MS;
}

export function formatVoiceCallSummaryText(
  s: Pick<VoiceCallSummaryData, "durationMs" | "turnCount" | "delegatedTicketIds"> & VoiceBrief,
): string {
  const sec = Math.max(0, Math.round(clampInt(s.durationMs) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const dur = sec < 60
    ? `${sec}秒`
    : h > 0
      ? (m > 0 ? `${h}小时${m}分` : `${h}小时`)
      : (sec % 60 > 0 ? `${m}分${sec % 60}秒` : `${m}分`);
  const title = [
    s.video ? "视频通话" : "语音通话",
    s.resumed && "已续接",
    dur,
    `${clampInt(s.turnCount)} 句交流`,
    s.delegatedTicketIds.length > 0 && `${s.delegatedTicketIds.length} 项任务`,
    s.usage && `Live 预估 $${s.usage.estimatedUsd.toFixed(4)}`,
  ].filter(Boolean).join(" · ");
  return s.brief ? `${title}\n${s.brief}` : title;
}

export function isEmptyVoiceCallSummary(s: {
  turnCount?: number;
  delegatedTicketIds?: readonly string[];
  brief?: string;
  turns?: readonly unknown[];
}): boolean {
  const turnCount = typeof s.turnCount === "number" ? clampInt(s.turnCount) : 0;
  const tickets = Array.isArray(s.delegatedTicketIds)
    ? s.delegatedTicketIds.filter((x) => isStr(x) && x.trim().length > 0).length
    : 0;
  const hasBrief = isStr(s.brief) && s.brief.trim().length > 0;
  const hasTurns = Array.isArray(s.turns) && s.turns.length > 0;
  return turnCount === 0 && tickets === 0 && !hasBrief && !hasTurns;
}

function entryUserText(e: EntryRecord): string {
  const d = asRecord(e.data);
  if (KuloUserEntry.is(e) && d?.kuloContentVersion === 1 && isStr(d.text)) return d.text;
  const c = e.model?.[0]?.role === "user" ? e.model[0].content : undefined;
  if (isStr(c)) return c;
  if (Array.isArray(c)) {
    return c.flatMap((p) => (isRecord(p) && p.type === "text" && isStr(p.text) ? [p.text] : [])).join("\n");
  }
  return "";
}

function isVisibleNonVoiceEntry(e: EntryRecord, recov: boolean): boolean {
  if (
    VoiceTranscriptEntry.is(e)
    || VoiceCallSummaryEntry.is(e)
    || e.kind === VOICE_FACT_KIND
    || e.kind === VOICE_DELEGATION_KIND
    || e.kind === "kulo.memory-context"
    || e.kind === MemoryContextRevocationEntry.kind
    || isContextSyncEntry(e)
    || WorkerWatchdogEntry.is(e)
    || MediaRelayEntry.is(e)
    || WorkerRelayEntry.is(e)
    || WorkerRecoveryEntry.is(e)
    || CoordinatorEventEntry.is(e)
    || UiActionEntry.is(e)
  ) return false;
  if (recov && (AssistantEntry.is(e) || ToolResultEntry.is(e))) return false;
  if (
    ContentPublicationEntry.is(e)
    || CompactionEntry.is(e)
    || RunHealthEscalationEntry.is(e)
    || TurnAbortedEntry.is(e)
  ) return true;
  if (UserEntry.is(e) || KuloUserEntry.is(e)) {
    const isKu = KuloUserEntry.is(e);
    const d = asRecord(e.data);
    const hasV1 = isKu && d?.kuloContentVersion === 1 && isStr(d.text) && Array.isArray(d.attachments);
    if (e.model?.[0]?.role !== "user" && !hasV1) return false;
    const text = entryUserText(e);
    const hasReqId = isStr(d?.requestId) && d.requestId.trim().length > 0;
    if ((!isKu && isInternalCoordinatorPromptText(text)) || (isKu && !hasReqId && text.trimStart().startsWith("[KULO_WORKER_WATCHDOG]"))) {
      return false;
    }
    return true;
  }
  if (AssistantEntry.is(e)) {
    const m = e.model?.[0];
    if (!m || m.role !== "assistant") return false;
    const txts: string[] = [];
    let hasVisible = false;
    for (const b of m.content) {
      if (b.type === "text" && b.text.trim()) txts.push(b.text);
      else if (b.type === "thinking" && b.thinking.trim()) hasVisible = true;
      else if (b.type === "toolCall" && !SILENT_TOOLS.has(b.name)) hasVisible = true;
    }
    if (hasVisible) return true;
    const joined = txts.join("\n").trim();
    return joined.length > 0 && !isSilentCoordinatorReplyText(joined);
  }
  if (ToolResultEntry.is(e)) {
    const m = e.model?.[0] as { role?: string; isError?: boolean; toolName?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
    if (m?.role !== "toolResult" || m.isError || !m.toolName || !DISPATCH_TOOLS.has(m.toolName)) return false;
    const tp = Array.isArray(m.content) ? m.content.find((x) => x.type === "text" && isStr(x.text)) : undefined;
    if (!tp?.text) return false;
    try {
      const p = JSON.parse(tp.text) as { ticket?: { id?: string; title?: string }; inline_delivery?: unknown };
      return Boolean(!p.inline_delivery && p.ticket?.id && p.ticket?.title);
    } catch {
      return false;
    }
  }
  return false;
}

interface SummaryMeta {
  callId: string;
  callGroupId?: string;
  projectScope: string | null;
  startedAt: number;
  endedAt: number;
  resumed: boolean;
  empty: boolean;
}

function readSummaryMeta(d: VoiceCallSummaryData): SummaryMeta {
  const callId = nonEmpty(d.callId) ?? "";
  const callGroupId = nonEmpty(d.callGroupId);
  const durationMs = clampInt(d.durationMs);
  const rawStart = posNum(d.startedAt);
  const rawEnd = posNum(d.endedAt);
  const startedAt = rawStart ?? rawEnd ?? 0;
  const endedAt = rawEnd !== undefined
    ? (startedAt > 0 ? Math.max(startedAt, rawEnd) : rawEnd)
    : (startedAt > 0 ? startedAt + durationMs : 0);
  return {
    callId,
    callGroupId,
    projectScope: scopeOf(d.projectScope),
    startedAt,
    endedAt,
    resumed: d.resumed === true,
    empty: isEmptyVoiceCallSummary(d),
  };
}

interface TrackedCluster {
  anchorCallId: string;
  callIds: Set<string>;
  callGroupId?: string;
  projectScope: string | null;
  lastActivityAt: number;
}

function matchesGroup(
  cluster: { callIds: ReadonlySet<string>; callGroupId?: string },
  callId: string,
  callGroupId?: string,
): boolean {
  if (callGroupId && ((cluster.callGroupId && callGroupId === cluster.callGroupId) || cluster.callIds.has(callGroupId))) {
    return true;
  }
  if (cluster.callGroupId && callId && callId === cluster.callGroupId) return true;
  return false;
}

function hasConflictingGroup(
  cluster: { callIds: ReadonlySet<string>; callGroupId?: string },
  callId: string,
  callGroupId?: string,
): boolean {
  return Boolean(cluster.callGroupId && callGroupId && !matchesGroup(cluster, callId, callGroupId));
}

function shouldMergeMeta(
  cluster: { callIds: ReadonlySet<string>; callGroupId?: string; projectScope: string | null; lastActivityAt: number },
  next: { callId: string; callGroupId?: string; projectScope: string | null; startedAt: number; resumed: boolean },
): boolean {
  if (cluster.projectScope !== next.projectScope) return false;
  if (matchesGroup(cluster, next.callId, next.callGroupId)) return true;
  if (hasConflictingGroup(cluster, next.callId, next.callGroupId)) return false;
  if (next.resumed) return true;
  return withinMergeGap(cluster.lastActivityAt, next.startedAt);
}

export class VoiceCallClusterTracker {
  #recov = false;
  #active?: TrackedCluster;
  readonly #clusters: TrackedCluster[] = [];
  readonly #txGroups = new Map<string, Set<string>>();
  readonly #txCallToGroup = new Map<string, string>();
  readonly #txScopes = new Map<string, string | null>();
  readonly #summaryByCallId = new Map<string, { callGroupId?: string; projectScope: string | null }>();

  get active(): Readonly<TrackedCluster> | undefined { return this.#active; }

  #flush() {
    if (!this.#active) return;
    this.#clusters.push(this.#active);
    this.#active = undefined;
  }

  push(e: EntryRecord) {
    if (WorkerRecoveryEntry.is(e) || (CoordinatorEventEntry.is(e) && e.data?.sourceEntryKind === WorkerRecoveryEntry.kind)) {
      this.#recov = true;
      return;
    }
    if (isRecoveryInputBoundary(e)) this.#recov = false;

    if (VoiceTranscriptEntry.is(e)) {
      const cid = nonEmpty(e.data.callId);
      const gid = nonEmpty(e.data.callGroupId);
      const scope = scopeOf(asRecord(e.data)?.projectScope);
      if (cid) {
        this.#txScopes.set(cid, scope);
        if (gid) {
          this.#txCallToGroup.set(cid, gid);
          const groupKey = `${scope ?? ""}\0${gid}`;
          let set = this.#txGroups.get(groupKey);
          if (!set) { set = new Set(); this.#txGroups.set(groupKey, set); }
          set.add(cid);
        }
      }
      return;
    }

    if (VoiceCallSummaryEntry.is(e)) {
      const meta = readSummaryMeta(e.data);
      if (meta.callId) {
        this.#summaryByCallId.set(meta.callId, { callGroupId: meta.callGroupId, projectScope: meta.projectScope });
      }
      if (meta.empty) {
        if (this.#active && this.#active.projectScope === meta.projectScope && !hasConflictingGroup(this.#active, meta.callId, meta.callGroupId)) {
          if (matchesGroup(this.#active, meta.callId, meta.callGroupId) || withinMergeGap(this.#active.lastActivityAt, meta.startedAt)) {
            this.#active.lastActivityAt = Math.max(this.#active.lastActivityAt, meta.endedAt);
          }
        }
        return;
      }
      if (this.#active && shouldMergeMeta(this.#active, meta)) {
        if (meta.callId) this.#active.callIds.add(meta.callId);
        if (!this.#active.callGroupId && meta.callGroupId) this.#active.callGroupId = meta.callGroupId;
        this.#active.lastActivityAt = Math.max(this.#active.lastActivityAt, meta.endedAt);
        return;
      }
      this.#flush();
      this.#active = {
        anchorCallId: meta.callId,
        callIds: new Set(meta.callId ? [meta.callId] : []),
        callGroupId: meta.callGroupId,
        projectScope: meta.projectScope,
        lastActivityAt: meta.endedAt,
      };
      return;
    }

    if (isVisibleNonVoiceEntry(e, this.#recov)) this.#flush();
  }

  #allClusters(): readonly TrackedCluster[] {
    return this.#active ? [...this.#clusters, this.#active] : this.#clusters;
  }

  #groupTranscriptIds(groupId: string, projectScope: string | null): ReadonlySet<string> | undefined {
    return this.#txGroups.get(`${projectScope ?? ""}\0${groupId}`);
  }

  resolveClusterIds(
    targetCallId: string,
    opts: { projectScope?: string | null; matchGroupAcrossBreaks?: boolean } = {},
  ): Set<string> {
    const clean = targetCallId.trim();
    if (!clean) return new Set();
    const expectedScope = opts.projectScope;
    const out = new Set<string>([clean]);
    const clusters = this.#allClusters();
    const scoped = clusters.filter((c) => expectedScope === undefined || c.projectScope === expectedScope);
    const direct = scoped.filter((c) => c.callIds.has(clean));
    const matches = opts.matchGroupAcrossBreaks
      ? (() => {
          const groupIds = new Set<string>();
          for (const c of direct) if (c.callGroupId) groupIds.add(c.callGroupId);
          const sumGroup = this.#summaryByCallId.get(clean)?.callGroupId;
          if (sumGroup) groupIds.add(sumGroup);
          const txGroup = this.#txCallToGroup.get(clean);
          if (txGroup) groupIds.add(txGroup);
          groupIds.add(clean);
          return scoped.filter((c) => c.callIds.has(clean) || (c.callGroupId !== undefined && groupIds.has(c.callGroupId)));
        })()
      : (direct.length ? direct : scoped.filter((c) => c.callGroupId === clean));

    if (matches.length) {
      for (const c of matches) {
        for (const id of c.callIds) out.add(id);
        if (opts.matchGroupAcrossBreaks) {
          const gid = c.callGroupId ?? c.anchorCallId;
          if (gid) {
            const txIds = this.#groupTranscriptIds(gid, c.projectScope);
            if (txIds) for (const id of txIds) out.add(id);
          }
        }
      }
      return out;
    }

    const txScope = this.#txScopes.get(clean);
    if (expectedScope === undefined || txScope === expectedScope) {
      const txGroup = this.#txCallToGroup.get(clean);
      const gid = txGroup ?? clean;
      const scope = expectedScope !== undefined ? expectedScope : (txScope ?? null);
      const txIds = this.#groupTranscriptIds(gid, scope);
      if (txIds) {
        out.add(gid);
        for (const id of txIds) out.add(id);
        if (opts.matchGroupAcrossBreaks) {
          for (const c of scoped) {
            if (c.projectScope === scope && (c.callGroupId === gid || c.callIds.has(gid))) {
              for (const id of c.callIds) out.add(id);
            }
          }
        }
      }
    }
    return out;
  }

  resolveGroup(opts: {
    projectScope: string | null;
    resumeCallId?: string;
    callGroupId?: string;
    now: number;
  }): ResolvedVoiceCallGroup {
    const scope = opts.projectScope;
    const clusters = this.#allClusters();
    const lookup = (token: string | undefined): string | undefined => {
      const clean = nonEmpty(token);
      if (!clean) return undefined;
      for (let i = clusters.length - 1; i >= 0; i--) {
        const c = clusters[i]!;
        if (c.projectScope !== scope) continue;
        if (c.callIds.has(clean) || c.callGroupId === clean) return c.callGroupId ?? c.anchorCallId;
      }
      const sum = this.#summaryByCallId.get(clean);
      if (sum && sum.projectScope === scope) return sum.callGroupId ?? clean;
      if (this.#txScopes.get(clean) === scope) return this.#txCallToGroup.get(clean) ?? clean;
      if (this.#groupTranscriptIds(clean, scope)?.size) return clean;
      return undefined;
    };

    const byResume = lookup(opts.resumeCallId);
    const byGroup = lookup(opts.callGroupId);
    const explicit = byResume ?? byGroup;
    if (explicit) {
      const resumeMatchIds = this.resolveClusterIds(explicit, { projectScope: scope, matchGroupAcrossBreaks: true });
      if (opts.resumeCallId) {
        for (const id of this.resolveClusterIds(opts.resumeCallId, { projectScope: scope, matchGroupAcrossBreaks: true })) {
          resumeMatchIds.add(id);
        }
      }
      if (opts.callGroupId) {
        for (const id of this.resolveClusterIds(opts.callGroupId, { projectScope: scope, matchGroupAcrossBreaks: true })) {
          resumeMatchIds.add(id);
        }
      }
      return { callGroupId: explicit, resumeMatchIds, explicitMatched: true };
    }

    if (this.#active && this.#active.projectScope === scope && withinMergeGap(this.#active.lastActivityAt, opts.now)) {
      return {
        callGroupId: this.#active.callGroupId ?? this.#active.anchorCallId,
        explicitMatched: false,
      };
    }

    return {};
  }
}

export function resolveVoiceCallClusterIds(
  entries: readonly EntryRecord[],
  targetCallId: string,
  opts: { projectScope?: string | null; matchGroupAcrossBreaks?: boolean } = {},
): Set<string> {
  const tracker = new VoiceCallClusterTracker();
  for (const e of entries) tracker.push(e);
  return tracker.resolveClusterIds(targetCallId, opts);
}

export function resolveVoiceCallGroupFromEntries(
  entries: readonly EntryRecord[],
  opts: { projectScope: string | null; resumeCallId?: string; callGroupId?: string; now: number },
): ResolvedVoiceCallGroup {
  const tracker = new VoiceCallClusterTracker();
  for (const e of entries) tracker.push(e);
  return tracker.resolveGroup(opts);
}

function extractBriefMetaLines(briefs: readonly (string | undefined)[]): { requests: string[]; facts: string[] } {
  const requests = new Set<string>();
  const facts = new Set<string>();
  for (const b of briefs) {
    if (!b) continue;
    for (const raw of b.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("已委派 ")) {
        const v = line.slice("已委派 ".length).trim();
        if (v) requests.add(v);
      } else if (line.startsWith("已确认 ")) {
        const v = line.slice("已确认 ".length).trim();
        if (v) facts.add(v);
      }
    }
  }
  return { requests: [...requests].slice(-2), facts: [...facts].slice(-2) };
}

function combineSegmentBriefs(briefs: readonly (string | undefined)[], redact: (t: string) => string): string | undefined {
  let userLine: { label: string; text: string; lowSignal: boolean } | undefined;
  let replyLine: string | undefined;
  let followUpLine: string | undefined;
  const requests = new Set<string>();
  const facts = new Set<string>();

  for (const b of briefs) {
    if (!b) continue;
    for (const raw of b.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith("需求 ") || line.startsWith("用户提到 ")) {
        const label = line.startsWith("需求 ") ? "需求" : "用户提到";
        const rawText = line.slice(label.length + 1).trim();
        const deduped = splitVoiceBriefSentences(rawText);
        const text = deduped.length ? deduped.join(" ") : rawText;
        if (!text) continue;
        const low = isLowSignalVoiceUserSentence(text);
        if (!userLine || !low || userLine.lowSignal) {
          userLine = { label: low ? "用户提到" : label, text, lowSignal: low };
        }
      } else if (line.startsWith("Kulo 回复 ")) {
        const text = line.slice("Kulo 回复 ".length).trim();
        if (text) replyLine = text;
      } else if (line.startsWith("后续建议 ")) {
        const text = line.slice("后续建议 ".length).trim();
        if (text) followUpLine = text;
      } else if (line.startsWith("已委派 ")) {
        const text = line.slice("已委派 ".length).trim();
        if (text) requests.add(text);
      } else if (line.startsWith("已确认 ")) {
        const text = line.slice("已确认 ".length).trim();
        if (text) facts.add(text);
      }
    }
  }

  const lines = new Map<string, string>();
  const add = (label: string, text?: string) => {
    const key = text?.replace(/[。！？.!?]+$/, "");
    if (text && key) lines.set(key, `${label} ${text}`);
  };
  if (userLine) add(userLine.label, userLine.text);
  add("Kulo 回复", replyLine);
  if (followUpLine && followUpLine !== replyLine) add("后续建议", followUpLine);
  for (const r of [...requests].slice(-2)) add("已委派", r);
  for (const f of [...facts].slice(-2)) add("已确认", f);
  const combined = [...lines.values()].join("\n") || undefined;
  return voiceBriefFields({ brief: combined }, redact).brief;
}

interface ItemCluster {
  items: ChatDisplayItem[];
  callIds: Set<string>;
  callGroupId?: string;
  projectScope: string | null;
  lastActivityAt: number;
}

function collectClusterTurns(
  callIds: readonly string[],
  items: readonly ChatDisplayItem[],
  vTurns?: ReadonlyMap<string, readonly OrderedVoiceTurn[]>,
): VoiceCallTranscriptTurn[] {
  if (vTurns) {
    const collected: OrderedVoiceTurn[] = [];
    for (const cid of callIds) {
      const list = vTurns.get(cid);
      if (list) collected.push(...list);
    }
    if (collected.length) {
      collected.sort((a, b) => (a.entryId ?? 0) - (b.entryId ?? 0));
      return collected.map((x) => x.turn);
    }
  }
  return items.flatMap((it) => it.voiceSummary?.turns ?? []);
}

function mergeItemCluster(cluster: ItemCluster, opts: ConsolidateVoiceCallOptions): ChatDisplayItem {
  const red = opts.redact ?? redactSensitiveText;
  const items = cluster.items;
  const anchor = items[0]!;
  const anchorSummary = anchor.voiceSummary!;

  const callIdList: string[] = [];
  const callIdSet = new Set<string>();
  let explicitGroupId: string | undefined;
  let durationMs = 0;
  let turnCount = 0;
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  let video: true | undefined;
  let resumed: true | undefined;
  const tickets = new Set<string>();
  let hasUsage = false;
  let usageSeconds = 0;
  let usageUsd = 0;

  for (const item of items) {
    const s = item.voiceSummary!;
    const memberIds = s.callIds?.length ? s.callIds : (s.callId ? [s.callId] : []);
    for (const cid of memberIds) {
      if (cid && !callIdSet.has(cid)) {
        callIdSet.add(cid);
        callIdList.push(cid);
      }
    }
    if (!explicitGroupId && nonEmpty(s.callGroupId)) explicitGroupId = nonEmpty(s.callGroupId);
    durationMs += clampInt(s.durationMs);
    turnCount += clampInt(s.turnCount);
    const segStart = posNum(s.startedAt);
    const segEndRaw = posNum(s.endedAt);
    const segEnd = segEndRaw !== undefined && segStart !== undefined ? Math.max(segStart, segEndRaw) : segEndRaw;
    if (segStart !== undefined) {
      startedAt = startedAt === undefined ? segStart : Math.min(startedAt, segStart);
    }
    if (segEnd !== undefined) {
      endedAt = endedAt === undefined ? segEnd : Math.max(endedAt, segEnd);
    }
    if (s.video === true) video = true;
    if (s.resumed === true) resumed = true;
    for (const t of s.delegatedTicketIds ?? []) {
      if (isStr(t) && t.trim()) tickets.add(t.trim());
    }
    if (s.usage && Number.isSafeInteger(s.usage.seconds) && s.usage.seconds >= 0 && Number.isFinite(s.usage.estimatedUsd) && s.usage.estimatedUsd >= 0) {
      hasUsage = true;
      usageSeconds += s.usage.seconds;
      usageUsd += s.usage.estimatedUsd;
    }
  }

  if (startedAt !== undefined && endedAt !== undefined && endedAt < startedAt) endedAt = startedAt;
  const delegatedTicketIds = [...tickets].slice(0, 64);
  const usage: VoiceCallUsage | undefined = hasUsage
    ? { seconds: usageSeconds, estimatedUsd: Number(usageUsd.toFixed(6)) }
    : undefined;
  const anchorCallId = callIdList[0] ?? anchorSummary.callId ?? "";
  const consolidated = callIdList.length > 1;
  const callGroupId = explicitGroupId ?? (consolidated ? anchorCallId || undefined : undefined);

  const allTurns = collectClusterTurns(callIdList, items, opts.vTurns);
  const hasCompleteTurns = allTurns.length > 0 && allTurns.length >= turnCount;
  const turns = hasCompleteTurns && allTurns.length <= 32 ? allTurns : undefined;

  let brief: string | undefined;
  if (items.length === 1) {
    brief = voiceBriefFields({ brief: anchorSummary.brief }, red).brief;
  } else if (hasCompleteTurns) {
    const completeHighlights = allTurns.filter((t) => !t.incomplete).map((t) => ({ role: t.role, text: t.text }));
    const metaLines = extractBriefMetaLines(items.map((it) => it.voiceSummary?.brief));
    brief = buildVoiceCallBrief(completeHighlights, red, metaLines)
      ?? combineSegmentBriefs(items.map((it) => it.voiceSummary?.brief), red);
  } else {
    brief = combineSegmentBriefs(items.map((it) => it.voiceSummary?.brief), red);
  }

  const summaryView: VoiceCallSummaryView = compact({
    callId: anchorCallId,
    callGroupId,
    callIds: consolidated ? callIdList : undefined,
    segmentCount: consolidated ? callIdList.length : undefined,
    durationMs,
    turnCount,
    delegatedTicketIds,
    startedAt,
    endedAt,
    turns,
    video,
    resumed,
    usage,
    brief,
  });

  const text = formatVoiceCallSummaryText({
    durationMs,
    turnCount,
    delegatedTicketIds,
    video,
    resumed,
    usage,
    brief,
  });

  return compact({
    ...anchor,
    id: anchor.id,
    role: "system_note" as const,
    text,
    voiceCallId: anchorCallId || undefined,
    createdAt: endedAt ?? anchor.createdAt,
    voiceSummary: summaryView,
  }) as ChatDisplayItem;
}

export function consolidateVoiceCallSummaries(
  items: readonly ChatDisplayItem[],
  opts: ConsolidateVoiceCallOptions = {},
): ChatDisplayItem[] {
  const out: ChatDisplayItem[] = [];
  let cluster: ItemCluster | undefined;

  const flush = () => {
    if (!cluster) return;
    out.push(mergeItemCluster(cluster, opts));
    cluster = undefined;
  };

  for (const item of items) {
    if (item.role !== "system_note" || !item.voiceSummary) {
      flush();
      out.push(item);
      continue;
    }
    const s = item.voiceSummary;
    const scope = opts.scopes?.get(item.id) ?? null;
    const cid = nonEmpty(s.callId) ?? "";
    const gid = nonEmpty(s.callGroupId);
    const dur = clampInt(s.durationMs);
    const rawStart = posNum(s.startedAt);
    const rawEnd = posNum(s.endedAt);
    const start = rawStart ?? rawEnd ?? posNum(item.createdAt) ?? 0;
    const end = rawEnd !== undefined
      ? (start > 0 ? Math.max(start, rawEnd) : rawEnd)
      : (start > 0 ? start + dur : posNum(item.createdAt) ?? 0);
    const knownTurns = (cid ? opts.vTurns?.get(cid) : undefined) ?? s.turns;
    const empty = isEmptyVoiceCallSummary({ ...s, turns: knownTurns });

    if (empty) {
      if (cluster && cluster.projectScope === scope && !hasConflictingGroup(cluster, cid, gid)) {
        if (matchesGroup(cluster, cid, gid) || withinMergeGap(cluster.lastActivityAt, start)) {
          cluster.lastActivityAt = Math.max(cluster.lastActivityAt, end);
        }
      }
      continue;
    }

    const meta = { callId: cid, callGroupId: gid, projectScope: scope, startedAt: start, resumed: s.resumed === true };
    if (cluster && shouldMergeMeta(cluster, meta)) {
      cluster.items.push(item);
      for (const id of s.callIds?.length ? s.callIds : (cid ? [cid] : [])) if (id) cluster.callIds.add(id);
      if (!cluster.callGroupId && gid) cluster.callGroupId = gid;
      cluster.lastActivityAt = Math.max(cluster.lastActivityAt, end);
      continue;
    }

    flush();
    const initialIds = new Set<string>(s.callIds?.length ? s.callIds.filter(Boolean) : (cid ? [cid] : []));
    cluster = {
      items: [item],
      callIds: initialIds,
      callGroupId: gid,
      projectScope: scope,
      lastActivityAt: end,
    };
  }

  flush();
  return out;
}
