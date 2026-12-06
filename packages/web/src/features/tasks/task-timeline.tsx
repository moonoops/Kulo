import type { ReactNode } from "react";
import { Chip, Disclosure, Spinner } from "@heroui/react";
import type { ChatDisplayItem, ChatReplyReference, LiveStreamState } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { KuloMarkdown } from "../../kulo-markdown";
import type { PreviewableImage } from "../chat/asset-preview";
import { ConnectedMessageContent } from "../chat/connected-message-content";
import { formatMessageTime } from "../chat/message-time";

export type TaskToolCall = NonNullable<ChatDisplayItem["toolCalls"]>[number];
export type TaskToolEvent = { id: string; call: TaskToolCall; createdAt?: number };
export type TaskTimelineEntry =
  | { kind: "message"; id: string; item: ChatDisplayItem }
  | { kind: "tools"; id: string; name: string; calls: TaskToolEvent[] };

export function taskTimeline(transcript: readonly ChatDisplayItem[]): TaskTimelineEntry[] {
  const entries: TaskTimelineEntry[] = [];
  for (const item of transcript) {
    if (item.text.trim() || item.parts?.length || item.attachments?.length || item.thinking?.trim()) {
      entries.push({ kind: "message", id: `message:${item.id}`, item });
    }
    for (const call of item.toolCalls ?? []) {
      const ev = { id: `${item.id}:${call.id}`, call, createdAt: item.createdAt };
      const prev = entries.at(-1);
      if (prev?.kind === "tools" && prev.name === call.name) prev.calls.push(ev);
      else entries.push({ kind: "tools", id: `tool:${ev.id}`, name: call.name, calls: [ev] });
    }
  }
  return entries;
}

export function toolActionSummary(call: TaskToolCall): string {
  if (call.actionSummary) return call.actionSummary;
  try {
    const args = JSON.parse(call.argsSummary) as Record<string, unknown>;
    for (const k of ["command", "path", "file_path", "query", "url", "action"]) {
      if (typeof args[k] === "string" && args[k].trim()) return args[k].trim().split("\n")[0]!;
    }
  } catch { /* truncated summary */ }
  return call.argsSummary;
}

function Fold(p: { level?: 3 | 4; className?: string; bodyClassName?: string; trigger: ReactNode; children: ReactNode }) {
  return (
    <Disclosure className={p.className}>
      <Disclosure.Heading level={p.level ?? 3}>
        <Disclosure.Trigger className="kulo-task-event-trigger">{p.trigger}<Disclosure.Indicator /></Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content><Disclosure.Body className={p.bodyClassName}>{p.children}</Disclosure.Body></Disclosure.Content>
    </Disclosure>
  );
}

function TimelineTime({ at }: { at?: number }) {
  useI18n();
  const time = formatMessageTime(at);
  return <span className="kulo-task-event-time">{time && <time dateTime={time.dateTime} title={time.title}>{time.label}</time>}</span>;
}

function ToolEvent({ event, active, level = 3 }: { event: TaskToolEvent; active: boolean; level?: 3 | 4 }) {
  const { t } = useI18n();
  const { call } = event;
  return (
    <Fold
      level={level} className="kulo-task-tool-event" bodyClassName="kulo-task-event-body"
      trigger={<><span className="kulo-task-tool-name">{call.name}</span><span className="kulo-task-event-preview">{toolActionSummary(call)}</span>{active ? <Spinner size="sm" /> : call.result && <Chip size="sm" variant="soft" color={call.result.isError ? "danger" : "default"}>{call.result.isError ? t("失败", "Failed") : t("已返回", "Returned")}</Chip>}</>}
    >
      <span className="kulo-item-description">{t("参数", "Arguments")}</span>
      <pre className="scrollbar kulo-task-event-code">{call.argsSummary}</pre>
      {call.result && (
        <>
          <span className="kulo-item-description">{t("输出", "Output")}{call.result.truncated ? t("（已截断）", "(truncated)") : ""}</span>
          <pre className="scrollbar kulo-task-event-code" data-error={call.result.isError || undefined}>{call.result.text || t("（无文本输出）", "(no text output)")}</pre>
        </>
      )}
    </Fold>
  );
}

export function TaskTimeline(p: {
  transcript: ChatDisplayItem[]; live: LiveStreamState; ticketId: string; roleLabel: string;
  onPreviewImage?: (image: PreviewableImage) => void; onReply?: (reply: ChatReplyReference) => void;
}) {
  const { t } = useI18n();
  const active = new Set(p.live.activeTools.map((tool) => tool.callId));
  return (
    <ol className="kulo-task-timeline" aria-label={t("任务执行时间线", "Task execution timeline")}>
      {taskTimeline(p.transcript).map((entry) => {
        if (entry.kind === "tools") {
          const first = entry.calls[0]!;
          const hasErr = entry.calls.some((e) => e.call.result?.isError);
          return (
            <li key={entry.id} className="kulo-task-event" data-error={hasErr || undefined}>
              <TimelineTime at={first.createdAt} />
              <div className="kulo-task-event-main">
                {entry.calls.length === 1 ? <ToolEvent event={first} active={active.has(first.call.id)} /> : (
                  <Fold bodyClassName="kulo-task-tool-group" trigger={<><span className="kulo-task-tool-name">{entry.name}</span><span className="kulo-task-event-preview">{entry.calls.length} {t("次调用", "calls")}</span>{hasErr && <Chip size="sm" variant="soft" color="danger">{t("有失败", "With failures")}</Chip>}</>}>
                    {entry.calls.map((ev) => <ToolEvent key={ev.id} event={ev} level={4} active={active.has(ev.call.id)} />)}
                  </Fold>
                )}
              </div>
            </li>
          );
        }
        const { item } = entry;
        const hasContent = Boolean(item.text.trim() || item.parts?.length || item.attachments?.length);
        const label = item.role === "user" ? t("任务要求", "Task request") : item.role === "system_note" ? t("上下文记录", "Context") : !hasContent && item.thinking ? t("思考过程", "Thinking") : p.roleLabel;
        const preview = item.text.trim().split("\n")[0] || (item.attachments?.length ? t(`${item.attachments.length} 个附件`, `${item.attachments.length} attachments`) : "");
        return (
          <li key={entry.id} className="kulo-task-event">
            <TimelineTime at={item.createdAt} />
            <Fold className="kulo-task-event-main" bodyClassName="kulo-task-event-body" trigger={<><span className="kulo-task-event-label">{label}</span><span className="kulo-task-event-preview">{preview}</span></>}>
              {hasContent && <ConnectedMessageContent contentOnly item={{ ...item, role: "assistant" }} conversationKey={`ticket:${p.ticketId}`} onPreviewImage={p.onPreviewImage} onReply={p.onReply} />}
              {item.thinking && <Fold level={4} trigger={<span>{t("思考过程", "Thinking")}</span>}><pre className="scrollbar kulo-task-event-code">{item.thinking}</pre></Fold>}
            </Fold>
          </li>
        );
      })}
      {p.live.busy && (
        <li className="kulo-task-event" aria-live="polite">
          <span className="kulo-task-event-time"><Spinner size="sm" /></span>
          <div className="kulo-task-event-main kulo-task-live-event">
            <div className="kulo-task-live-heading"><span>{p.live.activeTools.map((tool) => tool.name).join(" · ") || t("执行中", "Executing")}</span></div>
            {p.live.streamingText && <KuloMarkdown text={p.live.streamingText} />}
          </div>
        </li>
      )}
    </ol>
  );
}
