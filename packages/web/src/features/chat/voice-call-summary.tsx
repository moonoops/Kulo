import { useEffect, useMemo, useState } from "react";
import { Button, Chip, Disclosure, Spinner } from "@heroui/react";
import type { ChatDisplayItem, VoiceCallSummaryView, VoiceCallTranscriptTurn, VoiceCallUsage } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAbortableResource } from "../../lib/async-hooks";
import { liveCostLabel } from "../voice/live-tools";
import { voiceApi } from "../voice/voice-api";
import { formatMessageTime } from "./message-actions";
import "./chat-ui.css";

export const VOICE_CALL_MERGE_GAP_MS = 15 * 60_000;
export const VOICE_CALL_MERGE_BACKWARD_SKEW_MS = 60_000;

export type VoiceMergedDisplayItem<T extends ChatDisplayItem = ChatDisplayItem> = T & {
  mergedMessageIds?: readonly number[];
};

const nonNegMs = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const posEpochMs = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;

const withinMergeGap = (prevAt: number | undefined, nextStart: number | undefined): boolean => {
  if (prevAt === undefined || nextStart === undefined) return false;
  const delta = nextStart - prevAt;
  return delta >= -VOICE_CALL_MERGE_BACKWARD_SKEW_MS && delta <= VOICE_CALL_MERGE_GAP_MS;
};

const validUsage = (usage?: VoiceCallUsage): usage is VoiceCallUsage =>
  Boolean(usage && Number.isFinite(usage.seconds) && usage.seconds >= 0 && Number.isFinite(usage.estimatedUsd) && usage.estimatedUsd >= 0);

const clampTurns = (v: number): number => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

const roundUsd = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

export function isEmptyVoiceCallSummary(
  summary: Pick<VoiceCallSummaryView, "turnCount" | "delegatedTicketIds" | "turns" | "brief">,
): boolean {
  return clampTurns(summary.turnCount) === 0
    && !(summary.turns?.length)
    && summary.delegatedTicketIds.length === 0
    && !summary.brief?.trim();
}

export function isExpandableVoiceCallSummary(
  summary: Pick<VoiceCallSummaryView, "turnCount" | "delegatedTicketIds" | "turns">,
): boolean {
  return clampTurns(summary.turnCount) > 0
    || Boolean(summary.turns?.length)
    || summary.delegatedTicketIds.length > 0;
}

const summaryCallIds = (summary: VoiceCallSummaryView): string[] => {
  const raw = summary.callIds?.length ? summary.callIds : summary.callId ? [summary.callId] : [];
  return [...new Set(raw.map((id) => id.trim()).filter(Boolean))];
};

const summaryBounds = (item: ChatDisplayItem, summary: VoiceCallSummaryView) => {
  const start = posEpochMs(summary.startedAt) ?? posEpochMs(item.createdAt) ?? posEpochMs(summary.endedAt);
  const dur = nonNegMs(summary.durationMs) ?? 0;
  const rawEnd = posEpochMs(summary.endedAt);
  const end = rawEnd !== undefined
    ? (start !== undefined ? Math.max(start, rawEnd) : rawEnd)
    : (start !== undefined ? start + dur : undefined);
  return { start, end };
};

export function mergeVoiceTranscriptTurns(lists: ReadonlyArray<readonly VoiceCallTranscriptTurn[]>): VoiceCallTranscriptTurn[] {
  const seen = new Set<string>();
  const indexed: Array<{ turn: VoiceCallTranscriptTurn; order: number }> = [];
  let order = 0;
  for (const list of lists) {
    for (const turn of list) {
      const text = turn.text.trim();
      if (!text) continue;
      const key = turn.id
        ? `id:${turn.role}:${turn.id}`
        : `at:${turn.createdAt ?? ""}:${turn.role}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      indexed.push({ turn, order: order++ });
    }
  }
  indexed.sort((a, b) => {
    const ta = posEpochMs(a.turn.createdAt);
    const tb = posEpochMs(b.turn.createdAt);
    if (ta !== undefined && tb !== undefined && ta !== tb) return ta - tb;
    return a.order - b.order;
  });
  return indexed.map((entry) => entry.turn);
}

interface PendingCluster<T extends ChatDisplayItem> {
  items: T[];
  absorbedIds: number[];
  groupId?: string;
  lastActivityAt?: number;
}

interface PendingBridge {
  ids: number[];
  lastAt?: number;
  groupId?: string;
}

function finalizeCluster<T extends ChatDisplayItem>(cluster: PendingCluster<T>): VoiceMergedDisplayItem<T> {
  const { items, absorbedIds } = cluster;
  const first = items[0]!;
  if (items.length === 1 && absorbedIds.length <= 1) return first;

  const firstSummary = first.voiceSummary!;
  let callIds: string[] = [];
  const seenCallIds = new Set<string>();
  let sumSegments = 0;
  let durationMs = 0;
  let turnCount = 0;
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  let video = false;
  let resumed = false;
  const ticketSet = new Set<string>();
  let usageSeconds = 0;
  let usageUsd = 0;
  let hasUsage = false;
  let allInlineComplete = true;
  const inlineTurnLists: VoiceCallTranscriptTurn[][] = [];
  const briefs: string[] = [];
  let callGroupId = cluster.groupId;

  const addTickets = (ids: readonly string[]) => {
    for (const tid of ids) if (tid.trim()) ticketSet.add(tid);
  };
  const addUsage = (usage?: VoiceCallUsage) => {
    if (!validUsage(usage)) return;
    usageSeconds += usage.seconds;
    usageUsd += usage.estimatedUsd;
    hasUsage = true;
  };

  for (const item of items) {
    const s = item.voiceSummary!;
    const ids = summaryCallIds(s);
    const itemTurns = clampTurns(s.turnCount);
    const bounds = summaryBounds(item, s);
    if (bounds.start !== undefined) startedAt = startedAt === undefined ? bounds.start : Math.min(startedAt, bounds.start);
    if (bounds.end !== undefined) endedAt = endedAt === undefined ? bounds.end : Math.max(endedAt, bounds.end);
    if (s.video) video = true;
    if (s.resumed) resumed = true;
    if (!callGroupId && s.callGroupId?.trim()) callGroupId = s.callGroupId.trim();
    addTickets(s.delegatedTicketIds);
    if (s.brief?.trim()) briefs.push(s.brief.trim());

    const overlap = ids.length > 0 && ids.some((id) => seenCallIds.has(id));
    if (overlap) {
      const nextCoversAll = callIds.every((id) => ids.includes(id));
      const curCoversAll = ids.every((id) => seenCallIds.has(id));
      for (const id of ids) {
        if (!seenCallIds.has(id)) {
          seenCallIds.add(id);
          callIds.push(id);
        }
      }
      if (curCoversAll) continue;
      if (nextCoversAll) {
        sumSegments = Math.max(ids.length, s.segmentCount ?? 1);
        durationMs = nonNegMs(s.durationMs) ?? 0;
        turnCount = itemTurns;
        if (validUsage(s.usage)) {
          usageSeconds = s.usage.seconds;
          usageUsd = s.usage.estimatedUsd;
          hasUsage = true;
        } else {
          usageSeconds = 0;
          usageUsd = 0;
          hasUsage = false;
        }
        if (s.turns?.length && s.turns.length >= itemTurns) {
          inlineTurnLists.length = 0;
          inlineTurnLists.push(s.turns);
          allInlineComplete = true;
        } else {
          allInlineComplete = false;
        }
        continue;
      }
      // Partial overlap across pagination seams: avoid double-counting shared callIds.
      sumSegments = Math.max(sumSegments, callIds.length);
      durationMs = Math.max(durationMs, nonNegMs(s.durationMs) ?? 0);
      if (validUsage(s.usage)) {
        usageSeconds = Math.max(usageSeconds, s.usage.seconds);
        usageUsd = Math.max(usageUsd, s.usage.estimatedUsd);
        hasUsage = true;
      }
      if (allInlineComplete && s.turns?.length && s.turns.length >= itemTurns) {
        inlineTurnLists.push(s.turns);
        turnCount = Math.max(turnCount, itemTurns, mergeVoiceTranscriptTurns(inlineTurnLists).length);
      } else {
        allInlineComplete = false;
        turnCount = Math.max(turnCount, itemTurns);
      }
      continue;
    }

    for (const id of ids) {
      if (!seenCallIds.has(id)) {
        seenCallIds.add(id);
        callIds.push(id);
      }
    }
    sumSegments += Math.max(ids.length, s.segmentCount ?? 1);
    durationMs += nonNegMs(s.durationMs) ?? 0;
    turnCount += itemTurns;
    addUsage(s.usage);
    if (s.turns?.length && s.turns.length >= itemTurns) inlineTurnLists.push(s.turns);
    else if (itemTurns > 0) allInlineComplete = false;
  }

  const anchorCallId = callIds[0] ?? firstSummary.callId;
  const mergedTurns = allInlineComplete ? mergeVoiceTranscriptTurns(inlineTurnLists) : undefined;
  const inlineTurns = mergedTurns && mergedTurns.length > 0 && mergedTurns.length >= turnCount && mergedTurns.length <= 32
    ? mergedTurns : undefined;
  const brief = briefs.at(-1);
  const segmentCount = Math.max(callIds.length, sumSegments);

  const mergedSummary: VoiceCallSummaryView = {
    callId: anchorCallId,
    durationMs,
    turnCount,
    delegatedTicketIds: [...ticketSet],
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(inlineTurns ? { turns: inlineTurns } : {}),
    ...(video ? { video: true } : {}),
    ...(resumed ? { resumed: true } : {}),
    ...(brief ? { brief } : {}),
    ...(hasUsage ? { usage: { seconds: usageSeconds, estimatedUsd: roundUsd(usageUsd) } } : {}),
    ...(callGroupId || segmentCount > 1 ? { callGroupId: callGroupId ?? anchorCallId } : {}),
    ...(segmentCount > 1 ? { callIds, segmentCount } : {}),
  };

  const uniqueAbsorbed = [...new Set(absorbedIds)];
  return {
    ...first,
    voiceCallId: anchorCallId || first.voiceCallId,
    createdAt: endedAt ?? first.createdAt,
    voiceSummary: mergedSummary,
    ...(uniqueAbsorbed.length > 1 ? { mergedMessageIds: uniqueAbsorbed } : {}),
  };
}

export function consolidateVoiceCallSummaries<T extends ChatDisplayItem>(items: readonly T[]): VoiceMergedDisplayItem<T>[] {
  const out: VoiceMergedDisplayItem<T>[] = [];
  let cluster: PendingCluster<T> | null = null;
  let bridge: PendingBridge | null = null;

  const flush = () => {
    if (cluster) {
      out.push(finalizeCluster(cluster));
      cluster = null;
    }
    bridge = null;
  };

  for (const item of items) {
    if (item.role !== "system_note" || !item.voiceSummary) {
      flush();
      out.push(item);
      continue;
    }
    const summary = item.voiceSummary;
    const { start, end } = summaryBounds(item, summary);
    const groupId = summary.callGroupId?.trim() || undefined;
    const existingIds = (item as VoiceMergedDisplayItem<T>).mergedMessageIds;
    const itemIds = existingIds?.length ? [...existingIds] : [item.id];

    if (isEmptyVoiceCallSummary(summary)) {
      if (cluster) {
        const distinctGroups = Boolean(cluster.groupId && groupId && cluster.groupId !== groupId);
        const withinGap = withinMergeGap(cluster.lastActivityAt, start);
        if (!distinctGroups && (withinGap || (cluster.groupId && groupId === cluster.groupId) || summary.resumed)) {
          cluster.absorbedIds.push(...itemIds);
          if (end !== undefined) cluster.lastActivityAt = cluster.lastActivityAt === undefined ? end : Math.max(cluster.lastActivityAt, end);
        }
      } else {
        if (!bridge) bridge = { ids: [...itemIds], lastAt: end, groupId };
        else {
          bridge.ids.push(...itemIds);
          if (end !== undefined) bridge.lastAt = bridge.lastAt === undefined ? end : Math.max(bridge.lastAt, end);
          if (!bridge.groupId && groupId) bridge.groupId = groupId;
        }
      }
      continue;
    }

    if (!cluster) {
      const absorbed = [...itemIds];
      if (bridge) {
        const distinct = Boolean(bridge.groupId && groupId && bridge.groupId !== groupId);
        const within = withinMergeGap(bridge.lastAt, start);
        if (!distinct && (within || (bridge.groupId && bridge.groupId === groupId))) absorbed.unshift(...bridge.ids);
        bridge = null;
      }
      cluster = { items: [item], absorbedIds: absorbed, groupId, lastActivityAt: end ?? start };
      continue;
    }

    const sameGroup = Boolean(cluster.groupId && groupId && cluster.groupId === groupId);
    const distinctGroups = Boolean(cluster.groupId && groupId && cluster.groupId !== groupId);
    const withinGap = withinMergeGap(cluster.lastActivityAt, start);
    const canMerge = sameGroup || (!distinctGroups && (summary.resumed === true || withinGap));

    if (canMerge) {
      cluster.items.push(item);
      cluster.absorbedIds.push(...itemIds);
      if (!cluster.groupId && groupId) cluster.groupId = groupId;
      const latest = end ?? start;
      if (latest !== undefined) {
        cluster.lastActivityAt = cluster.lastActivityAt === undefined ? latest : Math.max(cluster.lastActivityAt, latest);
      }
    } else {
      flush();
      cluster = { items: [item], absorbedIds: [...itemIds], groupId, lastActivityAt: end ?? start };
    }
  }

  flush();
  return out;
}

export function formatVoiceCallSummaryDuration(durationMs: number): string {
  const s = Math.max(0, Math.round((Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0) / 1000));
  if (s < 60) return tr(`${s}秒`, `${s}s`);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? (m ? tr(`${h}小时${m}分`, `${h}h ${m}m`) : tr(`${h}小时`, `${h}h`)) : (r ? tr(`${m}分${r}秒`, `${m}m ${r}s`) : tr(`${m}分`, `${m}m`));
}

export function formatVoiceCallSummaryHeadline(
  summary: Pick<VoiceCallSummaryView, "durationMs" | "turnCount" | "delegatedTicketIds" | "video">,
): string {
  const turns = clampTurns(summary.turnCount);
  const count = summary.delegatedTicketIds.length;
  return [
    summary.video ? tr("视频通话", "Video call") : tr("语音通话", "Voice call"),
    formatVoiceCallSummaryDuration(summary.durationMs),
    ...(turns > 0 ? [tr(`${turns} 句交流`, turns === 1 ? "1 turn" : `${turns} turns`)] : []),
    ...(count > 0 ? [tr(`${count} 项任务`, count === 1 ? "1 task" : `${count} tasks`)] : []),
  ].join(" · ");
}

const BRIEF_PREFIXES: ReadonlyArray<readonly [RegExp, (agent: string) => string]> = [
  [/^需求\s+/, () => tr("需求：", "Request: ")],
  [/^用户提到\s+/, () => tr("你：", "You: ")],
  [/^Kulo\s*回复\s+/, (agent) => `${agent}${tr("：", ": ")}`],
  [/^后续建议\s+/, () => tr("后续：", "Next: ")],
  [/^已委派\s+/, () => tr("已委派：", "Delegated: ")],
  [/^已确认\s+/, () => tr("已确认：", "Noted: ")],
];

export function formatVoiceCallSummaryPreview(brief: string | undefined, agentName = "Kulo"): string | undefined {
  if (!brief?.trim()) return undefined;
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of brief.split("\n")) {
    let line = raw.trim();
    if (!line) continue;
    for (const [pattern, prefix] of BRIEF_PREFIXES) {
      if (pattern.test(line)) {
        line = line.replace(pattern, prefix(agentName));
        break;
      }
    }
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.length ? lines.join("\n") : undefined;
}

const pad2 = (v: number) => String(v).padStart(2, "0");

export function formatVoiceCallTimeRange(startedAt?: number, endedAt?: number, now = new Date()): string | undefined {
  const s = posEpochMs(startedAt);
  const rawE = posEpochMs(endedAt);
  const e = rawE !== undefined && s !== undefined ? Math.max(s, rawE) : rawE;
  const start = formatMessageTime(s, now);
  const end = formatMessageTime(e, now);
  if (!start || !end) return (end ?? start)?.label;
  if (start.label === end.label) return start.label;
  const sd = new Date(s!);
  const ed = new Date(e!);
  const sameDay = sd.getFullYear() === ed.getFullYear() && sd.getMonth() === ed.getMonth() && sd.getDate() === ed.getDate();
  return `${start.label} – ${sameDay ? `${pad2(ed.getHours())}:${pad2(ed.getMinutes())}` : end.label}`;
}

export interface VoiceCallSummaryCardProps {
  summary: VoiceCallSummaryView;
  topicId: string;
  agentName?: string;
  createdAt?: number;
  defaultExpanded?: boolean;
  loadTranscript?: (callId: string, topicId: string, signal?: AbortSignal) => Promise<{ callId: string; turns: VoiceCallTranscriptTurn[] }>;
}

async function loadConsolidatedTranscript(
  summary: VoiceCallSummaryView,
  topicId: string,
  loadTranscript: NonNullable<VoiceCallSummaryCardProps["loadTranscript"]>,
  signal?: AbortSignal,
): Promise<VoiceCallTranscriptTurn[]> {
  const first = (await loadTranscript(summary.callId, topicId, signal)).turns;
  const extras = (summary.callIds ?? []).filter((id) => id && id !== summary.callId);
  if (!extras.length || first.length >= clampTurns(summary.turnCount)) return first;
  const rest = await Promise.all(extras.map(async (id) => (await loadTranscript(id, topicId, signal)).turns));
  return mergeVoiceTranscriptTurns([first, ...rest]);
}

export function VoiceCallSummaryCard({
  summary, topicId, agentName = "Kulo", createdAt, defaultExpanded = false, loadTranscript = voiceApi.getCallTranscript,
}: VoiceCallSummaryCardProps) {
  const { language } = useI18n();
  const turnCount = clampTurns(summary.turnCount);
  const expandable = isExpandableVoiceCallSummary(summary);
  const hasCompleteInline = Boolean(summary.turns?.length && summary.turns.length >= turnCount);
  const callIdsKey = summaryCallIds(summary).join(",");
  const [expanded, setExpanded] = useState(defaultExpanded);

  const res = useAbortableResource(
    (signal) => loadConsolidatedTranscript(summary, topicId, loadTranscript, signal),
    [summary.callId, topicId, hasCompleteInline, turnCount, summary.endedAt ?? 0, callIdsKey],
    {
      enabled: expandable && expanded && turnCount > 0 && !hasCompleteInline && Boolean(summary.callId),
      initialData: hasCompleteInline ? (summary.turns ?? null) : null,
      keepPreviousOnReload: false,
      fallbackError: tr("无法加载通话记录", "Unable to load call transcript"),
    },
  );

  useEffect(() => {
    if (hasCompleteInline) res.setData(summary.turns ?? null);
    else if (!expanded || turnCount === 0) res.setData(null);
  }, [hasCompleteInline, expanded, turnCount, summary.turns, summary.endedAt, callIdsKey, res.setData]);

  const headline = formatVoiceCallSummaryHeadline(summary);
  const callTime = formatMessageTime(posEpochMs(summary.endedAt) ?? posEpochMs(summary.startedAt) ?? posEpochMs(createdAt));
  const preview = useMemo(() => formatVoiceCallSummaryPreview(summary.brief, agentName), [summary.brief, agentName, language]);

  if (!expandable) {
    if (preview) {
      return (
        <div className="kulo-voice-summary-card kulo-voice-summary-static" data-voice-call-id={summary.callId}>
          <div className="kulo-voice-summary-header">
            <span className="kulo-voice-summary-heading">
              <KuloIcon name={summary.video ? "video" : "phone"} size={14} />
              <span className="kulo-voice-summary-label">{headline}</span>
            </span>
            {callTime && (
              <time className="kulo-voice-summary-time" dateTime={callTime.dateTime} title={callTime.title}>
                {callTime.label}
              </time>
            )}
          </div>
          <p className="kulo-voice-summary-static-preview">{preview}</p>
        </div>
      );
    }
    return (
      <div className="kulo-voice-summary-note-row">
        <div className="kulo-voice-summary-note" data-voice-call-id={summary.callId}>
          <KuloIcon name={summary.video ? "video" : "phone"} size={14} />
          <span>{headline}</span>
          {callTime && <time className="kulo-voice-summary-time" dateTime={callTime.dateTime} title={callTime.title}>{callTime.label}</time>}
        </div>
      </div>
    );
  }

  const turns = res.data ?? summary.turns;
  const timeRange = formatVoiceCallTimeRange(summary.startedAt, summary.endedAt);
  const segments = Math.max(summary.segmentCount ?? 0, summary.callIds?.length ?? 0);
  const cost = liveCostLabel(summary.usage);
  const footerParts = [
    ...(timeRange ? [timeRange] : []),
    ...(segments > 1 ? [tr(`已合并 ${segments} 段通话`, `${segments} segments`)] : []),
    ...(cost ? [cost] : []),
  ];

  return (
    <Disclosure className="kulo-voice-summary-card" data-voice-call-id={summary.callId} isExpanded={expanded} onExpandedChange={setExpanded}>
      <Disclosure.Heading className="kulo-voice-summary-heading-wrap">
        <Disclosure.Trigger className="kulo-voice-summary-trigger">
          <span className="kulo-voice-summary-header">
            <span className="kulo-voice-summary-heading">
              <KuloIcon name={summary.video ? "video" : "phone"} size={14} />
              <span className="kulo-voice-summary-label">{headline}</span>
            </span>
            <span className="kulo-voice-summary-meta">
              {callTime && (
                <time className="kulo-voice-summary-time" dateTime={callTime.dateTime} title={callTime.title}>
                  {callTime.label}
                </time>
              )}
              <Disclosure.Indicator className="kulo-voice-summary-indicator" />
            </span>
          </span>
          {!expanded && preview && <span className="kulo-voice-summary-preview line-clamp-2">{preview}</span>}
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="kulo-voice-summary-body">
          {res.loading && !turns?.length ? (
            <div className="kulo-voice-summary-status" role="status">
              <Spinner size="sm" />
              <span>{tr("加载通话记录", "Loading transcript")}</span>
            </div>
          ) : res.error && !turns?.length ? (
            <div className="kulo-voice-summary-status" role="alert">
              <span>{tr("无法加载通话记录", "Unable to load call transcript")}</span>
              <Button size="sm" variant="secondary" onPress={() => void res.reload()}>{tr("重试", "Retry")}</Button>
            </div>
          ) : turns?.length ? (
            <div className="kulo-voice-summary-turns scrollbar">
              {turns.map((turn, i) => (
                <div key={turn.id ?? `${turn.role}-${i}`} className="kulo-voice-summary-turn" data-role={turn.role}>
                  <div className="kulo-voice-summary-turn-meta">
                    <span>{turn.role === "user" ? tr("你", "You") : agentName}</span>
                    {turn.incomplete ? <Chip size="sm" variant="soft">{tr("未说完", "Incomplete")}</Chip> : null}
                  </div>
                  <p className="kulo-voice-summary-turn-text">{turn.text}</p>
                </div>
              ))}
            </div>
          ) : null}
          {summary.delegatedTicketIds.length > 0 && (
            <div className="kulo-voice-summary-tickets">
              {summary.delegatedTicketIds.map((ticketId) => (
                <Chip key={ticketId} size="sm" variant="soft" className="font-mono">{ticketId}</Chip>
              ))}
            </div>
          )}
          {footerParts.length > 0 && (
            <div className="kulo-voice-summary-footer">{footerParts.join(" · ")}</div>
          )}
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}
