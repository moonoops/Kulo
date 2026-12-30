import type { ReactNode } from "react";
import { Chip, Disclosure, Spinner } from "@heroui/react";
import type { ChatDisplayItem as Item, ChatReplyReference, LiveStreamState } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import type { PreviewableImage } from "../chat/asset-preview";
import { ConnectedMessageContent } from "../chat/connected-message-content";
import { formatMessageTime } from "../chat/message-actions";
import { StreamingMessage } from "../chat/message-motion";

type Call = NonNullable<Item["toolCalls"]>[number];
type Entry = { kind: "message"; id: string; item: Item } | { kind: "tools"; id: string; name: string; calls: { id: string; call: Call; createdAt?: number }[] };
const BODY = "flex min-w-0 flex-col gap-2 pt-2 pb-3";

export function taskTimeline(tx: readonly Item[]) {
  const out: Entry[] = [];
  for (const item of tx) {
    if (item.text.trim() || item.parts?.length || item.attachments?.length || item.thinking?.trim()) out.push({ kind: "message", id: `message:${item.id}`, item });
    for (const call of item.toolCalls ?? []) {
      const ev = { id: `${item.id}:${call.id}`, call, createdAt: item.createdAt };
      const prev = out.at(-1);
      if (prev?.kind === "tools" && prev.name === call.name) prev.calls.push(ev);
      else out.push({ kind: "tools", id: `tool:${ev.id}`, name: call.name, calls: [ev] });
    }
  }
  return out;
}

export function toolActionSummary(call: Call) {
  if (call.actionSummary) return call.actionSummary;
  try {
    const args = JSON.parse(call.argsSummary) as Record<string, unknown>;
    for (const k of ["command", "path", "file_path", "query", "url", "action"]) {
      if (typeof args[k] === "string" && args[k].trim()) return args[k].trim().split("\n")[0]!;
    }
  } catch { /* truncated */ }
  return call.argsSummary;
}

export const TaskFold = (p: {
  level?: 2 | 3 | 4; open?: boolean; cls?: string; tCls?: string; bCls?: string;
  trigger: ReactNode; trailing?: ReactNode; children: ReactNode;
}) => (
  <Disclosure defaultExpanded={p.open} className={p.cls}>
    <Disclosure.Heading level={p.level ?? 3}>
      <Disclosure.Trigger className={p.tCls ?? "kulo-task-event-trigger"}>
        {p.trigger}{p.trailing}<Disclosure.Indicator />
      </Disclosure.Trigger>
    </Disclosure.Heading>
    <Disclosure.Content><Disclosure.Body className={p.bCls}>{p.children}</Disclosure.Body></Disclosure.Content>
  </Disclosure>
);

const head = (title: string, preview?: string, badge?: ReactNode, mono?: boolean) => (
  <><span className={`shrink-0 font-medium${mono ? " font-mono" : ""}`}>{title}</span><span className="min-w-0 truncate text-xs text-muted">{preview}</span>{badge}</>
);
const code = (text: string, label?: string, err?: boolean) => (
  <>{label && <span className="kulo-item-description">{label}</span>}<pre className="kulo-task-event-code" data-error={err || undefined}>{text}</pre></>
);

function Tool({ call, active, level = 3 }: { call: Call; active: boolean; level?: 3 | 4 }) {
  const { t } = useI18n();
  const res = call.result;
  const badge = active ? <Spinner size="sm" /> : res && <Chip size="sm" variant="soft" color={res.isError ? "danger" : "default"}>{res.isError ? t("失败", "Failed") : t("已返回", "Returned")}</Chip>;
  return (
    <TaskFold level={level} bCls={BODY} trigger={head(call.name, toolActionSummary(call), badge, true)}>
      {code(call.argsSummary, t("参数", "Arguments"))}
      {res && code(res.text || t("（无文本输出）", "(no text output)"), `${t("输出", "Output")}${res.truncated ? t("（已截断）", "(truncated)") : ""}`, res.isError)}
    </TaskFold>
  );
}

export function TaskTimeline({ transcript: tx, live, ticketId: tid, roleLabel: role, onPreviewImage: onImg, onReply }: {
  transcript: Item[]; live: LiveStreamState; ticketId: string; roleLabel: string;
  onPreviewImage?: (image: PreviewableImage) => void; onReply?: (reply: ChatReplyReference) => void;
}) {
  const { t } = useI18n();
  const isAct = (id: string) => live.activeTools.some((x) => x.callId === id);
  const row = (key: string, at: number | undefined, body: ReactNode, err?: boolean) => {
    const tm = formatMessageTime(at);
    return (
      <li key={key} className="kulo-task-event" data-error={err || undefined}>
        <span className="kulo-task-event-time">{tm && <time dateTime={tm.dateTime} title={tm.title}>{tm.label}</time>}</span>
        {body}
      </li>
    );
  };
  return (
    <ol className="flex min-w-0 flex-col" aria-label={t("任务执行时间线", "Task execution timeline")}>
      {taskTimeline(tx).map((e) => {
        if (e.kind === "tools") {
          const first = e.calls[0]!;
          const err = e.calls.some((c) => c.call.result?.isError);
          const group = (
            <TaskFold bCls="divide-y divide-separator border-s border-separator ps-3 pb-2"
              trigger={head(e.name, `${e.calls.length} ${t("次调用", "calls")}`, err && <Chip size="sm" variant="soft" color="danger">{t("有失败", "With failures")}</Chip>, true)}>
              {e.calls.map((ev) => <Tool key={ev.id} call={ev.call} level={4} active={isAct(ev.call.id)} />)}
            </TaskFold>
          );
          return row(e.id, first.createdAt, <div className="kulo-task-event-main">{e.calls.length === 1 ? <Tool call={first.call} active={isAct(first.call.id)} /> : group}</div>, err);
        }
        const { item } = e;
        const txt = item.text.trim();
        const hasBody = Boolean(txt || item.parts?.length || item.attachments?.length);
        const label = item.role === "user" ? t("任务要求", "Task request") : item.role === "system_note" ? t("上下文记录", "Context") : !hasBody && item.thinking ? t("思考过程", "Thinking") : role;
        const preview = txt.split("\n")[0] || (item.attachments?.length ? t(`${item.attachments.length} 个附件`, `${item.attachments.length} attachments`) : "");
        return row(e.id, item.createdAt, (
          <TaskFold cls="kulo-task-event-main" bCls={BODY} trigger={head(label, preview)}>
            {hasBody && <ConnectedMessageContent contentOnly item={{ ...item, role: "assistant" }} conversationKey={`ticket:${tid}`} onPreviewImage={onImg} onReply={onReply} />}
            {item.thinking && <TaskFold level={4} trigger={<span>{t("思考过程", "Thinking")}</span>}>{code(item.thinking)}</TaskFold>}
          </TaskFold>
        ));
      })}
      {live.busy && (
        <li className="kulo-task-event" aria-live="polite">
          <span className="kulo-task-event-time"><Spinner size="sm" /></span>
          <div className="kulo-task-event-main py-2">
            <div className="text-sm text-foreground">{live.activeTools.map((x) => x.name).join(" · ") || t("执行中", "Executing")}</div>
            {live.streamingText && <StreamingMessage key={tid} text={live.streamingText} />}
          </div>
        </li>
      )}
    </ol>
  );
}
