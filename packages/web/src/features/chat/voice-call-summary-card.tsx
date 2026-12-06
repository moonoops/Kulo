import { useEffect, useState } from "react";
import { Button, Chip, Disclosure, Spinner } from "@heroui/react";
import type { VoiceCallSummaryView, VoiceCallTranscriptTurn } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { useAbortableResource } from "../../lib/async-hooks";
import { voiceApi } from "../voice/voice-api";
import { VoiceIcon } from "../voice/voice-icons";
import "./voice-call-summary-card.css";

export function formatVoiceCallSummaryDuration(durationMs: number): string {
  const s = Math.max(0, Math.round((Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0) / 1000));
  if (s < 60) return tr(`${s}秒`, `${s}s`);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? (m ? tr(`${h}小时${m}分`, `${h}h ${m}m`) : tr(`${h}小时`, `${h}h`)) : (r ? tr(`${m}分${r}秒`, `${m}m ${r}s`) : tr(`${m}分`, `${m}m`));
}

export function formatVoiceCallSummaryHeadline(summary: Pick<VoiceCallSummaryView, "durationMs" | "turnCount" | "delegatedTicketIds">): string {
  const turns = Math.max(0, Math.floor(summary.turnCount));
  const count = summary.delegatedTicketIds.length;
  return [
    tr("语音通话", "Voice call"), formatVoiceCallSummaryDuration(summary.durationMs),
    tr(`${turns} 句交流`, turns === 1 ? "1 turn" : `${turns} turns`),
    ...(count ? [tr(`${count} 项任务`, count === 1 ? "1 task" : `${count} tasks`)] : []),
  ].join(" · ");
}

export interface VoiceCallSummaryCardProps {
  summary: VoiceCallSummaryView; topicId: string; agentName?: string; defaultExpanded?: boolean;
  loadTranscript?: (callId: string, topicId: string, signal?: AbortSignal) => Promise<{ callId: string; turns: VoiceCallTranscriptTurn[] }>;
}

export function VoiceCallSummaryCard({ summary, topicId, agentName = "Kulo", defaultExpanded = false, loadTranscript = voiceApi.getCallTranscript }: VoiceCallSummaryCardProps) {
  useI18n();
  const hasCompleteInline = Boolean(summary.turns?.length && summary.turns.length >= summary.turnCount);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const res = useAbortableResource(
    async (signal) => (await loadTranscript(summary.callId, topicId, signal)).turns,
    [summary.callId, topicId, hasCompleteInline],
    { enabled: expanded && !hasCompleteInline && Boolean(summary.callId), initialData: hasCompleteInline ? (summary.turns ?? null) : null, keepPreviousOnReload: false, fallbackError: tr("无法加载通话记录", "Unable to load call transcript") },
  );
  useEffect(() => { if (hasCompleteInline) res.setData(summary.turns ?? null); }, [hasCompleteInline, summary.turns, res.setData]);

  const turns = res.data ?? summary.turns;
  return (
    <Disclosure className="kulo-voice-summary-card" data-voice-call-id={summary.callId} isExpanded={expanded} onExpandedChange={setExpanded}>
      <Disclosure.Heading>
        <Disclosure.Trigger className="kulo-voice-summary-trigger">
          <span className="kulo-voice-summary-heading"><VoiceIcon name="phone" size={14} /><span className="kulo-voice-summary-label">{formatVoiceCallSummaryHeadline(summary)}</span></span>
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="kulo-voice-summary-body">
          {res.loading && !turns?.length ? <div className="kulo-voice-summary-status" role="status"><Spinner size="sm" /><span>{tr("加载通话记录", "Loading transcript")}</span></div>
            : res.error && !turns?.length ? <div className="kulo-voice-summary-status" role="alert"><span>{tr("无法加载通话记录", "Unable to load call transcript")}</span><Button size="sm" variant="secondary" onPress={() => void res.reload()}>{tr("重试", "Retry")}</Button></div>
              : turns?.length ? (
                <div className="kulo-voice-summary-turns scrollbar">
                  {turns.map((turn, i) => (
                    <div key={turn.id ?? `${turn.role}-${i}`} className="kulo-voice-summary-turn" data-role={turn.role}>
                      <div className="kulo-voice-summary-turn-meta">
                        <span>{turn.role === "user" ? tr("我", "You") : agentName}</span>
                        {turn.incomplete ? <Chip size="sm" variant="soft">{tr("未说完", "Incomplete")}</Chip> : null}
                      </div>
                      <p className="kulo-voice-summary-turn-text">{turn.text}</p>
                    </div>
                  ))}
                </div>
              ) : null}
          {summary.delegatedTicketIds.length > 0 && (
            <div className="kulo-voice-summary-tickets">
              {summary.delegatedTicketIds.map((ticketId) => <Chip key={ticketId} size="sm" variant="soft" className="font-mono">{ticketId}</Chip>)}
            </div>
          )}
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}
