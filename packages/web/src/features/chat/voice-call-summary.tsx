import type { ChatDisplayItem, VoiceCallSummaryView, VoiceCallUsage } from "@kulo/protocol";
import { translate as tr } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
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
  summary: Pick<VoiceCallSummaryView, "turnCount" | "delegatedTicketIds" | "hasActivity" | "turns" | "brief">,
): boolean {
  return !summary.hasActivity && clampTurns(summary.turnCount) === 0
    && !(summary.turns?.length)
    && summary.delegatedTicketIds.length === 0
    && !summary.brief?.trim();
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

interface PendingCluster<T extends ChatDisplayItem> {
  items: T[];
  absorbedIds: number[];
  groupId?: string;
  lastActivityAt?: number;
}

interface PendingBridge {
  targetAgentId?: string;
  ids: number[];
  lastAt?: number;
  groupId?: string;
}

function finalizeCluster<T extends ChatDisplayItem>(cluster: PendingCluster<T>): VoiceMergedDisplayItem<T> {
  const { items, absorbedIds } = cluster;
  const first = items[0]!;
  if (items.length === 1 && absorbedIds.length <= 1) return first;

  const firstSummary = first.voiceSummary!;
  const callIds: string[] = [];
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
      turnCount = Math.max(turnCount, itemTurns);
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
  }

  const anchorCallId = callIds[0] ?? firstSummary.callId;
  const segmentCount = Math.max(callIds.length, sumSegments);

  const mergedSummary: VoiceCallSummaryView = {
    callId: anchorCallId,
    ...(firstSummary.targetAgentId ? { targetAgentId: firstSummary.targetAgentId, targetAgentName: firstSummary.targetAgentName } : {}),
    durationMs,
    turnCount,
    delegatedTicketIds: [...ticketSet],
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(turnCount === 0 && ticketSet.size === 0 ? { hasActivity: true } : {}),
    ...(video ? { video: true } : {}),
    ...(resumed ? { resumed: true } : {}),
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

    // A time gap or shared callGroupId must never attribute legacy or unrelated calls to this member.
    if ((cluster && cluster.items[0]!.voiceSummary!.targetAgentId !== summary.targetAgentId)
      || (bridge && bridge.targetAgentId !== summary.targetAgentId)) flush();

    if (isEmptyVoiceCallSummary(summary)) {
      if (cluster) {
        const distinctGroups = Boolean(cluster.groupId && groupId && cluster.groupId !== groupId);
        const withinGap = withinMergeGap(cluster.lastActivityAt, start);
        if (!distinctGroups && (withinGap || (cluster.groupId && groupId === cluster.groupId) || summary.resumed)) {
          cluster.absorbedIds.push(...itemIds);
          if (end !== undefined) cluster.lastActivityAt = cluster.lastActivityAt === undefined ? end : Math.max(cluster.lastActivityAt, end);
        }
      } else {
        if (!bridge) bridge = { targetAgentId: summary.targetAgentId, ids: [...itemIds], lastAt: end, groupId };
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
  summary: Pick<VoiceCallSummaryView, "durationMs" | "video"> & Partial<VoiceCallSummaryView>,
): string {
  return [
    ...(summary.targetAgentId ? [summary.targetAgentName || summary.targetAgentId] : []),
    summary.video ? tr("视频通话", "Video call") : tr("语音通话", "Voice call"),
    formatVoiceCallSummaryDuration(summary.durationMs),
  ].join(" · ");
}

export interface VoiceCallSummaryCardProps {
  summary: VoiceCallSummaryView;
  createdAt?: number;
}

export function VoiceCallSummaryCard({ summary, createdAt }: VoiceCallSummaryCardProps) {
  const callTime = formatMessageTime(posEpochMs(summary.endedAt) ?? posEpochMs(summary.startedAt) ?? posEpochMs(createdAt));
  return (
    <div className="kulo-voice-summary-note-row">
      <div className="kulo-voice-summary-note" data-voice-call-id={summary.callId}>
        <KuloIcon name={summary.video ? "video" : "phone"} size={14} />
        <span>{formatVoiceCallSummaryHeadline(summary)}</span>
        {callTime && <time className="kulo-voice-summary-time" dateTime={callTime.dateTime} title={callTime.title}>{callTime.label}</time>}
      </div>
    </div>
  );
}
