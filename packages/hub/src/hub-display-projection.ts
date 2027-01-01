import { visibleWorkspaceText } from "./workspace-memory-replay.js";
import { holdsSpeechPrefix, readSpeech } from "./speech-format.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as BG, type Context as Ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { KuloActionConfirmations } from "./action-confirmations.js";
import { BUILTIN_MEMORY_DISPLAY_REDACTED_TOOLS as RED_TOOLS, MemoryContextRevocationEntry } from "./builtin-memory-entries.js";
import { kset, safeInt, vals } from "./capability-helpers.js";
import { repairHistoricalChatAttachments } from "./chat-attachment-deliveries.js";
import { collectVoiceReplies, finalVoiceReply, isPrivateVoicePublication, isReplyBoundary, voiceRouteForEntry, VoiceReplyTracker } from "./voice-delivery.js";
import { chatReceiptData, chatRoutingData, chatWorkspaceMentions, queuedChatEntries } from "./chat-submissions.js";
import type { KuloConnections } from "./connections.js";
import type { HubContextGuard } from "./context-compaction.js";
import { asRecord, compact, isRecord, readNonEmptyString as nonBlank } from "./core/validation.js";
import { redactCredentialData as redactData } from "./credential-redaction.js";
import { mergeMainBrainLiveOverlay, type MainBrainLiveOverlay } from "./main-brain-delta-sync.js";
import { containsToolOverflowMarker } from "./orchestrator-tool-overflow.js";
import { isContextSyncEntry } from "./task-boards.js";
import { resolveResponseContext } from "./response-context.js";
import { RunHealthEscalationEntry } from "./run-health-policy.js";
import { failureEvidence, failureText, RunFailureEntry } from "./run-failure-stage.js";
import { failureSignal, RecoveryInput } from "./run-failure-entry.js";
import { InterruptionNotice, interruptionDisplay } from "./conversation-interruptions.js";
import { MemoryFlushNotice, memoryFlushNoticeText } from "./memory-flush-notice.js";
import { SearchEvidenceHistory, loadSearchEvidencePrefix } from "./search.js";
import { nativeSearchEvidence, sanitizeSearchSources as cleanSrcs, selectCitedSources } from "./search-sources.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "./settings-doc.js";
import * as S from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { buildLiveToolActionMeta, classifyToolAction, finalizeToolActionMeta } from "./tool-surface.js";
import { pruneIdleDeferredToolsInTx, resolveSettingsPreloadedTools, type ToolSurfaceRuntimeState } from "./tool-surface.js";
import { workspacePreloads, workspaceTopic } from "./workspace-context.js";
import { TurnAbortedEntry, formatTurnAbortedDisplayText } from "./turn-aborted.js";
import { ContentPublicationEntry, KuloUserEntry, UiActionEntry, type KuloUiCards } from "./ui-cards.js";
import { parseUserEntryContent, type KuloUploadStore } from "./uploads.js";
import {
  VoiceCallSummaryEntry, consolidateVoiceCallSummaries, formatVoiceCallSummaryText,
} from "./voice-call-projection.js";
import { WorkspaceReceived } from "./chat-submissions.js";
import { readWorkspaceAuthor, WORKSPACE_INTERRUPTED, WORKSPACE_REPLY, workspaceControlAnchor, workspaceTurnId } from "./workspace-context.js";
import { voiceBriefFields } from "./voice-brief.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

type Entry = D.EntryRecord;
type View = D.ConversationView;
type Msg = P.ChatDisplayItem;
type Live = P.LiveStreamState;

export interface ProjectedThread {
  projection: P.ThreadProjectionVersion & {
    streamEpoch: string; runCursor: P.LiveRunCursor | null; tombstones?: P.ThreadTombstone[];
  };
  messages: Msg[]; live: Live; historyBefore?: number; runFirst?: D.EntryId | string;
  lastEntriesRef: readonly Entry[]; lastInboxRef?: unknown;
  lastPrivacyRevision: number; lastUploadRevision: number;
}

interface ThreadPrivacySource {
  connectionManager: Pick<KuloConnections, "redactionRevision">;
  uploads: Pick<KuloUploadStore, "revision" | "chatRevocations">;
}
export const threadPrivacyRevision = (source: ThreadPrivacySource) =>
  source.connectionManager.redactionRevision + (source.uploads.chatRevocations ?? 0);

// A queued entry has a negative display id. Durable placement preserves its request id
// but stores the submission separately. Retain that exact alias for subsequent views.
function carrySubmissions(messages: Msg[], previous?: Msg[]) {
  if (!previous?.some(m => m.submissionId && m.requestId)) return messages;
  const sent = new Map<string, number>();
  for (const m of previous) if (m.role === "user" && m.requestId && m.submissionId) sent.set(m.requestId, m.submissionId);
  return messages.map(m => {
    const submissionId = m.role === "user" && m.requestId && !m.submissionId && sent.get(m.requestId);
    return submissionId ? { ...m, submissionId } : m;
  });
}

/** One per active Hub. Only projection creation advances either lane, never a read or a transport. */
export class ThreadProjectionClock {
  readonly streamEpoch = randomUUID();
  #messages = 0;
  #live = 0;
  // A dropped watch can be opened again in this incarnation. Keep only removed ids, never their content.
  readonly #removed = new Map<number, P.ThreadTombstone[]>();

  page<T extends { conversationId?: number; messages: Msg[] }>(page: T, redaction: number, stamp?: ProjectedThread["projection"]) {
    // Search can open a cold topic. It has no current-window watermark until watched.
    const tombstones = page.conversationId === undefined ? undefined : this.#removed.get(page.conversationId);
    const projection = stamp ?? {
      streamEpoch: this.streamEpoch, privacyRevision: redaction + (tombstones?.length ?? 0), tombstones,
      messagesRevision: 0, liveRevision: 0, runCursor: null, maxCommittedEntryId: page.messages.reduce((max, m) => Math.max(max, m.id), 0),
    };
    const hidden = new Set(tombstones?.map(t => t.entryId));
    return { ...page, ...projection, messages: hidden.size ? page.messages.filter(m => !hidden.has(m.id)) : page.messages };
  }

  project(v: View, source: ThreadPrivacySource & {
    messages: () => Msg[]; live: () => Live; external?: { turnId?: string; cancelled?: boolean };
  }, prev?: ProjectedThread, memoize = false): ProjectedThread {
    const { uploads, external } = source;
    const cid = Number(v.conversation.id);
    const inbox = v.docs["pi.inbox"];
    const runFirst = external?.turnId ?? (v.docs["pi.live"] as D.LiveState | undefined)?.run?.first;
    const historyBefore = v.before != null && v.entries[0] ? Number(v.entries[0].id) : undefined;
    // Redacting a newly discovered invitation can itself extend the redaction set.
    let redaction: number, messages: Msg[], live: Live;
    do {
      redaction = threadPrivacyRevision(source);
      live = source.live();
      const reuse = memoize && prev && prev.lastEntriesRef === v.entries && prev.lastInboxRef === inbox
        && prev.lastPrivacyRevision === redaction && prev.lastUploadRevision === uploads.revision
        && (live.busy === prev.live.busy || !live.queuedCount);
      messages = reuse ? prev.messages : source.messages();
    } while (redaction !== threadPrivacyRevision(source));

    const prior = prev?.projection;
    let tombstones = this.#removed.get(cid);
    if (messages !== prev?.messages) {
      if (tombstones) {
        const hidden = new Set(tombstones.map(t => t.entryId));
        messages = messages.filter(m => !hidden.has(m.id));
      }
      messages = carrySubmissions(messages, prev?.messages);
    }
    const changed = !prev || prev.historyBefore !== historyBefore || !isDeepStrictEqual(prev.messages, messages);
    if (prev && changed) {
      const visible = new Set(messages.map(m => m.id));
      // Losing the head of a bounded watch is paging, not deletion. Queued ids are aliases.
      const removed = prev.messages.filter(m => m.id > 0 && m.id >= (historyBefore ?? 1) && !visible.has(m.id));
      if (removed.length) {
        const present = new Set(v.entries.map(e => Number(e.id)));
        const revision = redaction + (tombstones?.length ?? 0) + removed.length;
        tombstones = [...(tombstones ?? []), ...removed.map(({ id }): P.ThreadTombstone => ({
          entryId: id, revision, reason: prev.lastPrivacyRevision !== redaction ? "revoked" : present.has(id) ? "replaced" : "deleted",
        }))];
        this.#removed.set(cid, tombstones);
      }
    }
    const privacyRevision = redaction + (tombstones?.length ?? 0);
    const privacyChanged = prior?.privacyRevision !== privacyRevision;
    const messagesRevision = !prior || changed || privacyChanged ? ++this.#messages : prior.messagesRevision;
    const maxCommittedEntryId = prior && !changed ? prior.maxCommittedEntryId
      : messages.reduce((max, m) => Math.max(max, m.id), prior?.maxCommittedEntryId ?? 0);

    // A follow-up can start in the same durable commit as the preceding answer.
    // Its first entry is stable across tool rounds, unlike the generation task id.
    let runCursor = prior?.runCursor ?? null;
    const starting = live.busy && (runCursor?.phase !== "running" ||
      (prev?.runFirst != null && runFirst != null && prev.runFirst !== runFirst));
    const liveChanged = !prev || starting || privacyChanged || !isDeepStrictEqual(prev.live, live);
    if (liveChanged) {
      if (starting) runCursor = { runId: randomUUID(), runSeq: 1, phase: "running" };
      else if (runCursor) {
        let phase = runCursor.phase;
        if (!live.busy && phase === "running") {
          const aborted = external?.cancelled || live.runFailure?.reason === "aborted";
          phase = aborted ? "aborted" : live.runFailure ? "failed" : "completed";
        }
        runCursor = { ...runCursor, runSeq: runCursor.runSeq + 1, phase };
      }
    }
    const liveRevision = !prior || liveChanged ? ++this.#live : prior.liveRevision;
    return {
      live, messages, historyBefore, runFirst, lastEntriesRef: v.entries, lastInboxRef: inbox,
      lastUploadRevision: uploads.revision, lastPrivacyRevision: redaction,
      projection: { streamEpoch: this.streamEpoch, messagesRevision, liveRevision, privacyRevision, maxCommittedEntryId, runCursor, tombstones },
    };
  }
}

type ToolMsg = {
  role?: string; toolCallId?: string; toolName?: string; isError?: boolean;
  details?: { sources?: unknown; searchSuggestions?: unknown; mcpApp?: unknown }; content?: Array<{ type?: string; text?: string }>;
};
const DISPATCH: Readonly<Record<string, string>> = { kulo_dispatch: "派发任务", kulo_steer: "推进任务", kulo_stop: "停止任务", kulo_close: "收口任务" };
const SILENT = kset("kulo_watch kulo_dispatch kulo_steer kulo_stop kulo_close kulo_task_board kulo_status kulo_inspect kulo_expression");
const SUM_KEYS = "command path file_path target_path query url action summary title".split(" ");
const CONF_TOOLS: Readonly<Record<string, string>> = { host_action: "kulo_host_action_decide", external_permission: "kulo_external_permission", ticket_decision: "kulo_ticket_ask_user" };
const isApprovalTool = (name: string) => Object.values(CONF_TOOLS).includes(name);
const isAutomaticInput = (e: Entry) => S.isAutomaticSystemInputEntry(e) ||
  (S.isLegacyAutonomousUserEntry(e) && !chatReceiptData(e.data).requestId);
const isStr = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const nonNeg = (v: unknown) => Math.max(0, Math.floor(num(v) ?? 0));
const trunc = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}...` : s);
const nonEmpty = (v: unknown) => (isStr(v) && v ? v : undefined);
const joinText = (bs: unknown, reqType = false) =>
  Array.isArray(bs) ? bs.map((b) => (isRecord(b) && (!reqType || b.type === "text") && isStr(b.text) ? b.text : "")).filter(Boolean).join(" ").replace(/\s+/g, " ").trim() : "";

export function entryTimestamp(e: Entry): number | undefined {
  const r = e as unknown as { createdAt?: unknown; at?: unknown };
  const d = num(r.createdAt) ?? num(r.at) ?? num((e.model?.[0] as { timestamp?: unknown } | undefined)?.timestamp);
  if (d != null) return d;
  if (ContentPublicationEntry.is(e)) return num(e.data.createdAt);
  if (VoiceCallSummaryEntry.is(e)) return num(e.data.endedAt);
  if (RunHealthEscalationEntry.is(e)) return num(e.data.at);
  if (RunFailureEntry.is(e)) return num(e.data.at ?? e.data.noticeAt);
  if (InterruptionNotice.is(e)) return num(e.data.at);
  if (MemoryFlushNotice.is(e)) return num(e.data.at);
  return TurnAbortedEntry.is(e) ? num(e.data.abortedAt) : undefined;
}
export function summarizeEntryForInspect(e: Entry): P.WorkerInspectEntrySummary {
  const out = (kind: P.WorkerInspectEntrySummary["kind"], summary: string) => compact({ id: Number(e.id), kind, summary, createdAt: entryTimestamp(e) });
  if (D.UserEntry.is(e) || KuloUserEntry.is(e)) {
    const raw = (e.model?.[0] as { content?: unknown } | undefined)?.content;
    return out("user", trunc((isStr(raw) ? raw.replace(/\s+/g, " ").trim() : joinText(raw)) || "(用户消息)", 200));
  }
  if (D.AssistantEntry.is(e)) {
    const bs = (e.model?.[0] as { content?: Array<{ type?: string; text?: string; name?: string }> } | undefined)?.content ?? [];
    const tx = bs.filter((b) => isRecord(b) && b.type === "text" && isStr(b.text) && b.text.trim()).map((b) => b.text!.trim());
    const cs = bs.filter((b) => isRecord(b) && b.type === "toolCall" && isStr(b.name)).map((b) => b.name!);
    const ps = [...(cs.length ? [`[调用: ${cs.join(", ")}]`] : []), ...(tx.length ? [tx.join(" ").replace(/\s+/g, " ")] : [])];
    return out("assistant", trunc(ps.join(" ").trim() || "(助手响应)", 240));
  }
  if (D.ToolResultEntry.is(e)) {
    const raw = e.model?.[0] as ToolMsg | undefined;
    const name = raw?.toolName ?? "tool";
    if (RED_TOOLS.has(name)) return out("tool_result", `${name}: ${raw?.isError ? "error" : "ok"}`);
    const snip = joinText(raw?.content, true);
    return out("tool_result", trunc(`${name}${raw?.isError ? " (ERROR)" : ""}${snip ? `: ${snip}` : ""}`, 220));
  }
  if (D.CompactionEntry.is(e)) return out("compaction", "已压缩早期上下文");
  if (RunHealthEscalationEntry.is(e)) return out("other", nonBlank(e.data.text) ?? "已自动升级模型");
  if (TurnAbortedEntry.is(e)) return out("other", formatTurnAbortedDisplayText(e.data));
  return out("other", isStr((e as { kind?: unknown }).kind) ? (e as { kind: string }).kind : "entry");
}
export interface DisplayMessageOptions {
  includeToolResults?: boolean; redactToolText?: (t: string) => string; resolveConnectionLabel?: (id: string) => string | undefined;
}
type Opts = DisplayMessageOptions;
function parseMcpApp(raw: unknown, red: (t: string) => string): P.McpAppInlineMeta | undefined {
  const r = asRecord(raw);
  const cid = nonEmpty(r?.connectionId);
  const name = nonEmpty(r?.connectionName);
  const tool = nonEmpty(r?.toolName);
  if (!r || !cid || !name || !tool || !safeInt(r.connectionRevision, -Infinity) || !P.isValidMcpAppResourceUri(r.resourceUri) || r.readOnly !== true) return;
  const t = nonBlank(r.title);
  return compact({
    connectionId: cid, connectionName: red(name).slice(0, 120), connectionRevision: r.connectionRevision, toolName: tool,
    resourceUri: red(r.resourceUri).slice(0, 512), title: t ? red(t).slice(0, 120) : undefined,
    resultRef: nonBlank(r.resultRef)?.slice(0, 128), readOnly: true as const,
  });
}
function formatUiAction(raw: string, cmds: ReadonlyMap<string, P.UiActionReceipt>) {
  if (!raw.startsWith('{"type":"kulo.ui.action"')) return raw;
  try {
    const a = JSON.parse(raw) as { commandId: string; title: string; action: { label: string }; values: Record<string, unknown> };
    const card = cmds.get(a.commandId)?.card;
    if (!card) return raw;
    const fs = P.getUiSpecFields(card.spec);
    const els = vals(card.spec.elements);
    const lines = Object.entries(a.values).map(([k, v]) => {
      const el = els.find((i) => i.props.field === k);
      const os = el && Array.isArray(el.props.options) ? (el.props.options as Array<{ value: string; label: string }>) : [];
      const fmt = (x: unknown) => (typeof x === "boolean" ? (x ? "开启" : "关闭") : (os.find((o) => o.value === x)?.label ?? String(x)));
      return `${fs.find((f) => f.name === k)?.label ?? k}：${Array.isArray(v) ? v.map(fmt).join("、") : fmt(v)}`;
    });
    return `${a.title} · ${a.action.label}${lines.length ? `\n${lines.join("\n")}` : ""}`;
  } catch { return raw; }
}
export function extractDisplayMessages(es: readonly Entry[], opts: Opts = {}): Msg[] {
  const recovered = new Set(es.flatMap(e => RecoveryInput.is(e) ? [e.data.failureTaskId] : []));
  const items: Msg[] = [];
  let author: P.WorkspaceAuthor | undefined, sourceId: number | undefined;
  let retryReference: Msg["replyTo"];
  const pend = new Map<string, NonNullable<Msg["toolCalls"]>[number]>();
  const red = opts.redactToolText ?? P.redactSensitiveText;
  let budget = 32_768;
  let srcs: P.WebSource[] = [];
  let sugs: string[] = [];
  let mcps: P.McpAppInlineMeta[] = [];
  let recov = false, automatic: boolean | undefined;
  const cmds = new Map(es.filter(UiActionEntry.is).map((e) => [String(e.data.commandId), e.data.receipt as unknown as P.UiActionReceipt]));
  const vScopes = new Map<number, string | null>();
  const addSrc = (s: unknown) => { srcs = cleanSrcs([...srcs, ...cleanSrcs(s)]); };
  const addSug = (s: readonly string[]) => { sugs = [...new Set([...sugs, ...s])].slice(-4); };
  const cite = (c: P.WebSource[]) => ({ sources: c.length ? c : undefined, searchSuggestions: c.length && sugs.length ? sugs : undefined });

  const routes = new VoiceReplyTracker();
  for (const e of es) {
    const voice = routes.advance(e);
    if (S.isRecoveryInputBoundary(e)) retryReference = undefined;
    if (RecoveryInput.is(e)) {
      sourceId = e.data.sourceMessageId;
      const visible = items.findLast(item => item.role === "user" && item.id === sourceId);
      const text = visible && red(visible.text).trim();
      if (text) retryReference = { messageId: sourceId, role: "user", text: text.slice(0, 240), ...(text.length > 240 && { excerpt: true }) };
      srcs.length = sugs.length = mcps.length = 0;
      automatic = recov = false;
      continue;
    }
    if (voice && S.isRecoveryInputBoundary(e)) srcs.length = sugs.length = mcps.length = 0;
    if (!asRecord(e.data)?.workspaceParallel && (KuloUserEntry.is(e) || D.UserEntry.is(e) || e.kind === "kulo.voice.delegation" || e.kind === WORKSPACE_REPLY)) {
      author = readWorkspaceAuthor(e.data);
      sourceId = author ? Number(asRecord(e.data)?.workspaceReceivedId ?? asRecord(e.data)?.sourceEntryId ?? e.id) : undefined;
      if (e.kind === WORKSPACE_REPLY) {
        srcs.length = sugs.length = mcps.length = 0;
        continue;
      }
    }
    if (e.kind === S.WorkerRelayEntry.kind || (e.kind === S.CoordinatorEventEntry.kind && asRecord(e.data)?.sourceEntryKind === S.WorkerRelayEntry.kind)) {
      author = readWorkspaceAuthor(e.data) ?? author;
      sourceId = Number(asRecord(e.data)?.workspaceSourceEntryId) || sourceId;
    }
    if (S.isRecoveryInputBoundary(e)) automatic = isAutomaticInput(e);
    if (S.WorkerRecoveryEntry.is(e) || (S.CoordinatorEventEntry.is(e) && e.data?.sourceEntryKind === S.WorkerRecoveryEntry.kind)) {
      recov = true;
      continue;
    }
    if (S.isRecoveryInputBoundary(e)) recov = false;
    if (recov && (D.AssistantEntry.is(e) || D.ToolResultEntry.is(e))) continue;
    if (e.kind === "kulo.memory-context" || e.kind === MemoryContextRevocationEntry.kind || isContextSyncEntry(e)) continue;
    if (S.WorkerWatchdogEntry.is(e) || S.MediaRelayEntry.is(e)) continue;
    if (S.CoordinatorEventEntry.is(e)) {
      if (isRecord(e.data) && e.data.sourceEntryKind === S.WorkerRelayEntry.kind) {
        addSrc(e.data.sources);
        if (e.data.searchSuggestions) addSug(e.data.searchSuggestions.filter((v) => isStr(v) && v.length <= 24_000));
      }
      continue;
    }
    const at = entryTimestamp(e);
    const id = Number(e.id);
    const metadata = asRecord(e.data);
    const push = (role: Msg["role"], data: Record<string, unknown>) => items.push(compact({
      id, role, createdAt: at, author: role === "assistant" ? readWorkspaceAuthor(e.data) ?? author : undefined,
      workspaceSourceMessageId: role === "assistant" ? metadata?.workspaceSourceEntryId ?? sourceId : undefined,
      workspaceTurnId: metadata?.workspaceTurnId, ...data,
    }) as Msg);
    const note = (text: string, extra?: Record<string, unknown>) => { if (text) push("system_note", { text, ...extra }); };

    if (D.AssistantEntry.is(e) && metadata?.workspaceParallel && typeof metadata.workspaceText === "string") {
      push("assistant", { text: P.sanitizeMarkdownTrackingLinks(red(metadata.workspaceText)), createdAt: metadata.createdAt });
      continue;
    }
    if (e.kind === WORKSPACE_INTERRUPTED && isRecord(e.data)) {
      note(red(String(e.data.text ?? "")), { createdAt: e.data.createdAt });
      continue;
    }
    if (VoiceTranscriptEntry.is(e)) continue;
    if (VoiceCallSummaryEntry.is(e)) {
      const d = e.data;
      const callId = isStr(d.callId) ? d.callId : "";
      const callGroupId = nonEmpty(d.callGroupId);
      const durationMs = nonNeg(d.durationMs);
      const turnCount = nonNeg(d.turnCount);
      const delegatedTicketIds = Array.isArray(d.delegatedTicketIds) ? d.delegatedTicketIds.filter((x): x is string => isStr(x) && x.trim().length > 0) : [];
      const fields = voiceBriefFields({ video: d.video, resumed: d.resumed, usage: d.usage }, red);
      const hasActivity = d.hasActivity || (!turnCount && !delegatedTicketIds.length && nonBlank(d.brief) ? true : undefined);
      vScopes.set(id, isStr(d.projectScope) && d.projectScope ? d.projectScope : null);
      note(formatVoiceCallSummaryText({ durationMs, video: fields.video }), {
        voiceCallId: callId || undefined, createdAt: at ?? num(d.endedAt),
        voiceSummary: compact({ callId, callGroupId, targetAgentId: d.targetAgentId, targetAgentName: d.targetAgentName,
          durationMs, turnCount, hasActivity, delegatedTicketIds, startedAt: num(d.startedAt), endedAt: num(d.endedAt), ...fields }),
      });
    } else if (ContentPublicationEntry.is(e)) {
      if (isPrivateVoicePublication(voice)) continue;
      const md = e.data.parts.filter((p) => p.type === "markdown").map((p) => p.text).join("\n");
      push("assistant", { text: e.data.fallbackText, parts: e.data.parts, speech: readSpeech(e.data), responseId: e.data.responseId, ...cite(selectCitedSources(md || e.data.fallbackText, srcs)) });
    } else if (S.WorkerRelayEntry.is(e)) {
      addSrc(e.data.sources);
      if (e.data.searchSuggestions) addSug(e.data.searchSuggestions.filter((v) => isStr(v) && v.length <= 24_000));
    } else if (D.CompactionEntry.is(e)) note("已压缩早期上下文");
    else if (MemoryFlushNotice.is(e)) note(memoryFlushNoticeText(e.data));
    else if (RunHealthEscalationEntry.is(e)) note(red(String(e.data.text ?? "")).trim());
    else if (InterruptionNotice.is(e)) {
      const { text, meta } = interruptionDisplay(e.data);
      note(text, { meta });
    }
    else if (RunFailureEntry.is(e)) {
      const { sourceMessageId, failureTaskId, failureStage, timeout: timeoutCategory, version: hubVersion } = e.data;
      note(failureText(e.data), { meta: compact({ sourceMessageId, failureTaskId, failureStage, timeoutCategory, hubVersion, path: "builtin",
        failureSignal: failureSignal(e.data.signal),
        retryable: e.data.recovery && !recovered.has(failureTaskId) ? true : undefined }) });
    }
    else if (TurnAbortedEntry.is(e)) note(formatTurnAbortedDisplayText(e.data, red));
    else if (D.ToolResultEntry.is(e)) {
      const m = e.model?.[0] as ToolMsg | undefined;
      if (m?.role !== "toolResult") continue;
      const c = isStr(m.toolCallId) ? pend.get(m.toolCallId) : undefined;
      if (c && c.name === m.toolName) {
        const isError = Boolean(m.isError);
        if (c.actionMeta) c.actionMeta = finalizeToolActionMeta(c.actionMeta, { name: c.name, isError, content: m.content, details: m.details, redactText: red });
        if (opts.includeToolResults) {
          if (RED_TOOLS.has(c.name)) c.result = compact({ text: isError ? "error" : "ok", isError, createdAt: at });
          else {
            const out = Array.isArray(m.content) ? m.content.filter((p) => p.type === "text" && isStr(p.text)) : [];
            const lim = Math.min(4096, budget);
            let text = "";
            let truncated = false;
            for (const [i, p] of out.entries()) {
              const safe = red(`${i ? "\n" : ""}${p.text!}`);
              const rem = lim - text.length;
              text += safe.slice(0, rem);
              if (safe.length > rem) {
                truncated = true;
                break;
              }
            }
            budget -= text.length;
            c.result = compact({ text, isError, createdAt: at, truncated: truncated || undefined });
          }
        }
        pend.delete(m.toolCallId!);
      }
      if (!m.isError && m.toolName) {
        if (m.toolName === "web_search" || m.toolName === "web_fetch") {
          addSrc(m.details?.sources);
          if (isStr(m.details?.searchSuggestions) && m.details.searchSuggestions.length <= 64_000) addSug([m.details.searchSuggestions]);
        }
        if (!voice && m.toolName === "kulo_connection_use" && m.details?.mcpApp) {
          const mcp = parseMcpApp(m.details.mcpApp, red);
          if (mcp) mcps.push(mcp);
        }
        const label = DISPATCH[m.toolName];
        const tp = label && Array.isArray(m.content) ? m.content.find((x) => x.type === "text" && isStr(x.text)) : undefined;
        if (label && tp?.text) {
          try {
            const p = JSON.parse(tp.text) as { ticket?: { id?: string; title?: string; userSummary?: string }; inline_delivery?: { sources?: P.WebSource[] } };
            if (p.inline_delivery?.sources?.length) addSrc(p.inline_delivery.sources);
            else if (!voice && !p.inline_delivery && p.ticket?.id && p.ticket.title) {
              push("dispatch", { text: p.ticket.title, dispatch: compact({ actionLabel: label, ticketId: p.ticket.id, title: p.ticket.title, userSummary: p.ticket.userSummary }) });
            }
          } catch { /* ignore */ }
        }
      }
    } else if (D.UserEntry.is(e) || KuloUserEntry.is(e) || WorkspaceReceived.is(e)) {
      if (KuloUserEntry.is(e) && typeof e.data?.workspaceReceivedId === "number") {
        srcs.length = sugs.length = mcps.length = 0;
        continue;
      }
      const isKu = KuloUserEntry.is(e) || WorkspaceReceived.is(e);
      const m = e.model?.[0];
      const d = (e.data ?? {}) as unknown as { kuloContentVersion?: unknown; text?: unknown; attachments?: unknown; replyTo?: P.ChatReplyReference };
      const v1 = d.kuloContentVersion === 1 && isStr(d.text) && Array.isArray(d.attachments);
      if (m?.role !== "user" && !(isKu && v1)) continue;
      const p = v1 ? { text: d.text as string, attachments: d.attachments as P.ChatAttachment[] } : parseUserEntryContent(m?.role === "user" ? m.content : "");
      const rc = chatReceiptData(e.data);
      if ((!isKu && P.isInternalCoordinatorPromptText(p.text)) || (isKu && !rc.requestId && p.text.trimStart().startsWith("[KULO_WORKER_WATCHDOG]"))) continue;
      if (!WorkspaceReceived.is(e)) srcs.length = sugs.length = mcps.length = 0;
      const text = formatUiAction(p.text, cmds);
      push("user", {
        text, workspaceMentions: isKu && v1 && text === p.text ? chatWorkspaceMentions(e.data, text) : undefined,
        sourceDeviceKind: chatRoutingData(e).source?.kind,
        replyTo: d.replyTo ? clone(d.replyTo) : undefined, attachments: p.attachments.length ? p.attachments : undefined, ...rc,
      });
    } else if (D.AssistantEntry.is(e)) {
      const m = e.model?.[0];
      // Provider error drafts also precede automatic retries. They were
      // never published as an answer and can contain private diagnostics.
      if (!m || m.role !== "assistant" || m.stopReason === "error") continue;
      const nat = nativeSearchEvidence(m);
      addSrc(nat.sources);
      addSug(nat.searchSuggestions);
      if (voice) {
        const final = finalVoiceReply(e, voice);
        if (final?.delivery === "chat") {
          const cited = cleanSrcs([...nat.sources, ...selectCitedSources(final.text, srcs)]);
          push("assistant", { text: final.text, ...cite(cited) });
        }
        continue;
      }
      const txts: string[] = [];
      const thk: string[] = [];
      const calls: NonNullable<Msg["toolCalls"]> = [];
      for (const b of m.content) {
        if (b.type === "text" && b.text.trim()) txts.push(b.text);
        else if (b.type === "thinking" && b.thinking.trim()) thk.push(b.thinking);
        else if (b.type === "toolCall" && !SILENT.has(b.name)) {
          const actionMeta = classifyToolAction({ name: b.name, args: b.arguments, redactText: red, resolveConnectionLabel: opts.resolveConnectionLabel });
          const r = RED_TOOLS.has(b.name);
          const args = r ? "" : JSON.stringify(opts.includeToolResults ? redactData(b.arguments ?? {}, red) : (b.arguments ?? {}));
          const sv = !r && opts.includeToolResults ? SUM_KEYS.map((k) => b.arguments?.[k]).find((v): v is string => isStr(v) && v.trim().length > 0) : undefined;
          const actionSummary = sv == null ? undefined : red(sv).trim().split(/[\r\n]/, 1)[0]!.slice(0, 140);
          const call = r ? { id: b.id, name: b.name, argsSummary: "", actionMeta } : compact({ id: b.id, name: b.name, argsSummary: trunc(args, 140), actionSummary, actionMeta });
          calls.push(call);
          pend.set(call.id, call);
        }
      }
      const silent = (automatic ?? calls.some((c) => isApprovalTool(c.name))) && P.isSilentCoordinatorReplyText(txts.join("\n"));
      const visible = visibleWorkspaceText(txts.join("\n"));
      if ((silent || (txts.length && !visible.trim())) && !calls.length) continue;
      const text = silent ? "" : P.sanitizeMarkdownTrackingLinks(visible);
      const hasText = text.trim().length > 0;
      const cited = hasText ? cleanSrcs([...nat.sources, ...selectCitedSources(text, srcs)]) : [];
      const att = hasText && mcps.length ? mcps.splice(0) : [];
      const parts: P.MessagePart[] | undefined = att.length ? [
        { partId: `${id}:text`, type: "markdown", text },
        ...att.map((mp, i): P.MessagePart => ({
          partId: `${id}:mcp-app:${i}:${mp.resultRef ?? mp.toolName}`, type: "mcp-app", mcpApp: mp, fallbackText: `${mp.connectionName} · ${mp.title ?? mp.toolName}`,
        })),
      ] : undefined;
      if (hasText || calls.length || thk.length || parts?.length) {
        push("assistant", {
          replyTo: hasText && !calls.length ? retryReference : undefined,
          text, parts, speech: readSpeech(e.data) ?? readSpeech(m), ...cite(cited), thinking: thk.length ? thk.join("\n") : undefined, toolCalls: calls.length ? calls : undefined,
        });
      }
    }
  }
  const consolidated = consolidateVoiceCallSummaries(items, { scopes: vScopes });
  const { responseIds } = resolveResponseContext(es);
  return consolidated.map((it) => (responseIds.has(it.id) ? { ...it, responseId: responseIds.get(it.id) } : it));
}
function resolveCurrentResponseId(es: readonly Entry[], lastIdx: number) {
  let cur = lastIdx >= 0 ? Number(es[lastIdx]!.id) : undefined;
  for (let i = lastIdx + 1; i < es.length; i++) {
    const e = es[i]!;
    if (TurnAbortedEntry.is(e)) cur = undefined;
    else if (D.AssistantEntry.is(e)) {
      const m = e.model?.[0];
      if (m?.role === "assistant") {
        cur ??= Number(e.id);
        if (m.stopReason !== "toolUse" && !m.content.some((p) => p.type === "toolCall")) cur = undefined;
      }
    }
  }
  return cur;
}
export function extractLiveState(v: View, respEs: readonly Entry[] = v.entries): Live {
  const live = v.docs["pi.live"] as D.LiveState | undefined;
  const inbox = v.docs["pi.inbox"] as { items?: unknown[] } | undefined;
  const queuedCount = Array.isArray(inbox?.items) ? inbox.items.length : 0;
  let lastIdx = respEs.length - 1;
  while (lastIdx >= 0 && !isReplyBoundary(respEs[lastIdx]!)) lastIdx--;
  if (lastIdx >= 0 && S.WorkerRecoveryEntry.is(respEs[lastIdx]!)) return { busy: Boolean(live?.run), activeTools: [], queuedCount };
  const voice = lastIdx >= 0 && voiceRouteForEntry(respEs[lastIdx]!);
  const tx: string[] = [];
  const th: string[] = [];
  for (const b of Array.isArray(live?.generation?.message?.content) ? live.generation.message.content : []) {
    if (isRecord(b) && b.type === "text" && isStr(b.text)) tx.push(b.text);
    else if (isRecord(b) && b.type === "thinking" && isStr(b.thinking)) th.push(b.thinking);
  }
  const raw = tx.length ? visibleWorkspaceText(tx.join(""), true) : undefined;
  const trim = raw?.trim() ?? "";
  const automatic = lastIdx >= 0 ? isAutomaticInput(respEs[lastIdx]!) : live?.tools?.some((t) => isApprovalTool(t.name));
  const isAck = automatic && trim.length >= 2 && P.SILENT_COORDINATOR_REPLY_TOKENS.some((a) => a.startsWith(trim));
  const activeTools = (live?.tools ?? []).filter((t) => t.status !== "done" && !SILENT.has(t.name)).map((t) => compact({
    callId: t.callId, name: t.name, actionMeta: buildLiveToolActionMeta(t.name), outputTail: t.output && !RED_TOOLS.has(t.name) ? t.output.slice(-400) : undefined,
  }));
  const busy = Boolean(live?.run);
  const rf = live?.runFailure;
  // Search prefixes retain boundaries without the original input data.
  const evidence = rf && failureEvidence(rf, v.entries);
  const detail = !evidence ? rf?.detail
    : evidence.failureStage === "context" ? P.CONTEXT_AUTHORITY_CHANGED
    : evidence.failureStage === "model_start" ? "模型请求失败。" + failureText(evidence) : failureText(evidence);
  return compact({
    voiceDelegation: busy && voice ? true as const : undefined,
    busy, responseId: busy ? resolveCurrentResponseId(respEs, lastIdx) : undefined,
    streamingText: !voice && raw && !isAck && !holdsSpeechPrefix(raw) ? P.sanitizeMarkdownTrackingLinks(raw) : undefined,
    streamingThinking: !voice && th.length ? th.join("") : undefined, activeTools: voice ? [] : activeTools, queuedCount,
    retrying: busy && live?.generation?.retry ? { attempt: live.generation.attempt, at: live.generation.retry.at } : undefined,
    runFailure: rf ? compact({
      stage: evidence?.failureStage, sourceMessageId: evidence?.sourceMessageId,
      taskId: typeof rf.taskId === "number" ? Number(rf.taskId) : undefined, reason: rf.reason, detail,
      provider: isRecord(rf) && isStr((rf as Record<string, unknown>).provider) ? String((rf as Record<string, unknown>).provider) : undefined,
    }) : undefined,
  });
}
export interface HubMessageProjectionDeps {
  harness: D.Harness; uploads: KuloUploadStore; uiCards: Pick<KuloUiCards, "snapshot">;
  connectionManager: Pick<KuloConnections, "redact" | "snapshot"> & Partial<Pick<KuloConnections, "getConnectionRecord">>;
  actionConfirmations: Pick<KuloActionConfirmations, "listPendingForConversation">;
  getContextGuard: () => Pick<HubContextGuard, "projectLiveContext">;
  hasPendingMediaRelay: (cid: number) => boolean; getMainBrainLiveOverlay?: (cid: number) => MainBrainLiveOverlay | undefined;
  getSettingsSurfaceState: (c?: P.SettingsAssistantContext | null) => ToolSurfaceRuntimeState;
}
export class HubMessageProjection {
  readonly #d: HubMessageProjectionDeps;
  readonly #cards = new Map<string, P.UiCardSnapshot>();
  readonly #hist = new Map<number, SearchEvidenceHistory>();
  readonly #cache = new Map<number, { ref: readonly Entry[]; res: readonly Entry[]; replies?: ReturnType<typeof collectVoiceReplies> }>();
  constructor(deps: HubMessageProjectionDeps) { this.#d = deps; }
  #red = (t: string) => this.#d.connectionManager.redact(t);
  rememberCard(c: P.UiCardSnapshot) { this.#cards.set(c.cardId, c); }
  async hydrateCards(cid: number) {
    for (const c of await this.#d.uiCards.snapshot(cid)) if ((this.#cards.get(c.cardId)?.revision ?? 0) <= c.revision) this.#cards.set(c.cardId, c);
  }
  async hydrateMessages(es: readonly Entry[], cid: number, opts?: Opts, ctx: Ctx = BG): Promise<Msg[]> {
    await repairHistoricalChatAttachments(this.#d.harness, this.#d.uploads, es, cid, ctx);
    if (es[0]) {
      const conv = await this.#d.harness.conversation(cid as D.ConversationId, ctx);
      if (conv) {
        this.#histOf(cid).remember(await loadSearchEvidencePrefix(conv, es[0], ctx));
        this.#cache.delete(cid);
      }
    }
    await this.hydrateCards(cid);
    return this.projectMessages(es, cid, opts);
  }
  projectMessages(es: readonly Entry[], cid: number, opts?: Opts): Msg[] {
    const vis = new Set(es.map((e) => Number(e.id)));
    return this.decorateChatMessages(extractDisplayMessages(this.#proj(cid, es), this.#opts(opts)).filter((it) => vis.has(it.id)), cid);
  }
  decorateChatMessages(msgs: Msg[], cid: number): Msg[] {
    const scope = `conversation:${cid}`;
    const up = this.#d.uploads;
    return redactData(msgs.map((it) => {
      const parts = P.getMessageParts(it).map((p, index) => {
        if (p.type === "ui") return { ...p, card: this.#cards.get(p.cardId) };
        if (!("assetId" in p)) return p;
        const r = up.getUpload(p.assetId)?.record;
        if (!r) return p;
        if (r.ownerId != null && !r.referenceScopes?.includes(scope)) return { partId: `${it.id}:unavailable:${index}`, type: "markdown" as const, text: "附件不可用" };
        return { ...p, asset: compact({ ...up.toChatAttachment(r), transcript: p.asset?.transcript, captions: p.asset?.captions }) };
      });
      return compact({ ...it, parts, attachments: it.attachments ? parts.flatMap((p) => ("asset" in p && p.asset ? [p.asset] : [])) : undefined });
    }), this.#red);
  }
  projectSettingsDisplay(v: View, cid?: number) {
    const messages = cid != null ? this.projectMessages(v.entries, cid) : redactData(extractDisplayMessages(v.entries, this.#opts()), this.#red);
    return { messages, live: redactData(extractLiveState(v), this.#red) };
  }
  voiceReplies(v: View, cid: number) {
    const entries = this.#proj(cid, v.entries);
    return this.#cache.get(cid)!.replies ??= collectVoiceReplies(entries, this.#red);
  }
  projectTopicMessages(v: View, cid: number): Msg[] {
    const q = queuedChatEntries(v);
    const base = this.projectMessages(v.entries, cid);
    if (!q.entries.length) return base;
    return [...base, ...this.decorateChatMessages(extractDisplayMessages(q.entries, this.#opts()), cid).map((it) => ({ ...it, ...q.deliveries.get(it.id) }))];
  }
  projectTopicLiveState(v: View, cid: number, conv?: D.Conversation): Live {
    const entries = this.#proj(cid, v.entries);
    const live = extractLiveState(v, entries);
    const anchor = entries.findLast(workspaceControlAnchor);
    const author = readWorkspaceAuthor(anchor?.data);
    const overlay = this.#d.getMainBrainLiveOverlay?.(cid);
    if (anchor && author) {
      live.author = author;
      live.workspaceTurnId = workspaceTurnId(cid, Number(anchor.id), v.docs["pi.live"] as D.LiveState, overlay?.responseId);
    }
    const result = mergeMainBrainLiveOverlay({ ...live, context: this.#d.getContextGuard().projectLiveContext(v, cid, conv) }, overlay);
    if (anchor?.kind === WORKSPACE_INTERRUPTED && !result.busy) delete result.runFailure;
    return result;
  }
  async pruneCompactedConversationTools(cid: D.ConversationId, minId: number, ctx: Ctx) {
    const d = this.#d;
    const conv = await d.harness.conversation(cid, ctx);
    if (!conv) return;
    const [view, st, cfg, cs] = await Promise.all([
      conv.context(ctx), d.harness.snapshot(S.KuloStateDoc, ctx), d.harness.snapshot(SettingsAssistantDoc, ctx), d.connectionManager.snapshot(),
    ]);
    const ret = new Set<string>();
    const keep = (...ns: string[]) => ns.forEach((n) => ret.add(n));
    for (const [idx, e] of view.entries.entries()) {
      if (Number(e.id) < minId) continue;
      for (const m of view.contributions[idx] ?? []) {
        if (m.role === "assistant") {
          for (const p of m.content) if (p.type === "toolCall") ret.add(p.name);
        } else if (m.role === "toolResult") {
          ret.add(m.toolName);
          for (const p of m.content) if (p.type === "text" && containsToolOverflowMarker(p.text)) {
            ret.add(p.text.includes("[KULO_TOOL_OVERFLOW archive_id=") ? "kulo_tool_output_read" : "kulo_inspect_asset");
          }
        }
      }
    }
    const cNum = Number(cid);
    const isCfg = isActiveSettingsConversation(cNum, cfg);
    keep(...workspacePreloads(workspaceTopic(st, cNum)));
    if (isCfg) keep(...resolveSettingsPreloadedTools(d.getSettingsSurfaceState(cfg?.conversationId === cNum ? cfg.turnContext : cfg?.conversations?.[String(cNum)]?.turnContext)));
    if (S.isOrchestratorConversation(cid, st) || isCfg) {
      const root = Number(D.ROOT_CONVERSATION_ID);
      for (const t of vals(st?.tickets)) {
        if ((t.originConversationId ?? root) !== cNum) continue;
        if (t.boardId && (S.isTicketUnfinished(t) || t.status === "ready")) ret.add("kulo_task_board");
        if (st?.workerArtifacts?.[t.id]?.length) keep("kulo_inspect_asset", "kulo_publish_asset");
        if ([t.externalExecution, t.workspaceStaging].some((x) => x?.stagedDiff || x?.stagedCwd)) keep("kulo_inspect_staged_diff", "kulo_apply_staged_changes");
        if (t.externalExecution?.pendingPermissions?.length) keep("kulo_inspect", "kulo_external_permission");
        const w = t.waiting;
        if (t.status === "waiting" && (w?.reason === "coordinator" || w?.reason === "user")) {
          if (w.waitToken?.startsWith("host-action")) ret.add("kulo_host_action_decide");
          else if (t.latestReport?.state === "blocked" || w.reason === "coordinator") ret.add("kulo_ticket_ask_user");
        }
      }
      for (const p of await d.actionConfirmations.listPendingForConversation(cNum, ctx)) if (CONF_TOOLS[p.kind]) ret.add(CONF_TOOLS[p.kind]!);
      if (d.hasPendingMediaRelay(cNum)) keep("kulo_media_job", "kulo_inspect_asset");
      if (cs.requests.some((r) => r.status === "pending" && (st?.tickets[r.ticketId]?.originConversationId ?? root) === cNum)) ret.add("kulo_connection_decide");
    }
    await d.harness.commit((tx) => pruneIdleDeferredToolsInTx(tx, cid, ret), ctx);
  }
  #opts(o?: Opts): Opts {
    const cm = this.#d.connectionManager;
    return { ...o, redactToolText: o?.redactToolText ?? this.#red, resolveConnectionLabel: o?.resolveConnectionLabel ?? ((id) => cm.getConnectionRecord?.(id)?.name) };
  }
  #proj(cid: number, es: readonly Entry[]) {
    const c = this.#cache.get(cid);
    if (c?.ref === es) return c.res;
    const res = this.#histOf(cid).projectionEntries(es);
    this.#cache.set(cid, { ref: es, res });
    return res;
  }
  #histOf(cid: number) {
    if (!this.#hist.has(cid)) this.#hist.set(cid, new SearchEvidenceHistory());
    return this.#hist.get(cid)!;
  }
}
