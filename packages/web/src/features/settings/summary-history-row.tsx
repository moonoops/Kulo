import { useRef, useState } from "react";
import type { SummaryRebuildRequest, SummaryRebuildResult, SummaryTopicOption } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, SelectField, StatusAlert } from "../../components/ui-primitives";
import { rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAbortableResource, useKeyedAction } from "../../lib/async-hooks";
import { actionBtn, is409 } from "./settings-shared-utils";

export function SummaryHistoryRow({ disabled }: { disabled: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [topicId, select] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const topics = useAbortableResource(
    signal => rest.get<SummaryTopicOption[]>("/api/builtin-memory/summary-sources", { signal }), [],
    { enabled: open, keepPreviousOnReload: false, fallbackError: t("读取话题失败", "Could not load topics") },
  );
  const change = useKeyedAction(t("更新摘要失败", "Could not update the summary"));
  const selected = topics.data?.find(topic => topic.topicId === topicId);
  const busy = Boolean(change.busy);
  const close = () => {
    if (busy) return;
    setOpen(false);
    topics.setData(null);
    topics.setError(null);
    select(null);
    setRemoving(false);
    change.setError(undefined);
    setFeedback(undefined);
  };
  const submit = (action: SummaryRebuildRequest["action"]) => {
    if (disabled || busy || !selected || topics.loading) return;
    const body: SummaryRebuildRequest = { action, topicId: selected.topicId, expectedRevision: selected.revision, confirm: true };
    void change.run(action, () => rest.post<SummaryRebuildResult>("/api/builtin-memory/summary-rebuild", body), {
      onSuccess: result => {
        setRemoving(false);
        if (action === "remove") setFeedback(t("已移除这个话题的历史摘要", "Historical excerpts removed"));
        else if (result.count) setFeedback(t(`已从这个话题摘取 ${result.count} 条原话`, `Added ${result.count} excerpts from this topic`));
        else change.setError(t("近期没有可用于摘要的原话，请选择其他话题。", "No eligible recent messages. Choose another topic."));
      },
      onError: (message, error) => {
        setRemoving(false);
        change.setError(message);
        if (is409(error)) {
          select(null);
          void topics.reload();
        }
      },
    });
  };
  const choose = t("选择话题", "Choose topic");
  const remove = t("移除来源", "Remove source");
  const label = (topic: SummaryTopicOption) => [
    topic.projectName ?? t("个人", "Personal"), topic.title,
    topic.archived && t("已归档", "Archived"), topic.included && t("已纳入", "Included"),
  ].filter(Boolean).join(" · ");
  return (
    <div className="kulo-settings-row kulo-settings-row--toggle">
      <span className="kulo-field-label text-sm font-normal text-foreground">{t("历史摘要", "Past summaries")}</span>
      <div className="justify-self-end">
        {actionBtn(choose, () => setOpen(true), { btnRef: trigger, variant: "secondary", isDisabled: disabled })}
      </div>
      <AppModal open={open} title={t("从话题补充摘要", "Add to summary from a topic")} size="sm"
        returnFocusTo={trigger} busy={busy} onClose={close} bodyClassName="kulo-form-stack"
        footer={feedback ? actionBtn(t("完成", "Done"), close, { variant: "primary" }) : topics.error
          ? actionBtn(t("重试", "Retry"), () => void topics.reload(), { variant: "secondary" })
          : topics.data?.length ? <>
            {selected?.included && actionBtn(remove, () => setRemoving(true), { isDisabled: busy || disabled })}
            {actionBtn(selected?.included ? t("更新摘要", "Refresh summary") : t("补充摘要", "Add to summary"),
              () => submit("rebuild"), { variant: "primary", isDisabled: !selected || busy || disabled, isPending: change.busy === "rebuild" })}
          </> : null}>
        {feedback ? <StatusAlert status="success" role="status">{feedback}</StatusAlert>
          : topics.error ? <StatusAlert status="danger">{topics.error}</StatusAlert>
            : !topics.data || topics.loading ? <div role="status">{t("正在读取话题…", "Loading topics…")}</div>
              : !topics.data.length ? <div role="status">{t("暂无可选话题", "No topics available")}</div>
                : <SelectField label={t("话题", "Topic")} value={topicId} placeholder={choose} variant="primary"
                  isDisabled={busy || disabled} options={topics.data.map(topic => ({ value: topic.topicId, label: label(topic) }))}
                  onChange={id => { select(id); change.setError(undefined); }}
                  description={t("最多摘取你近期说过的 8 条原话。项目话题的摘要仅在该项目内使用。", "Uses up to 8 of your recent messages. Project summaries stay in that project.")} />}
        {change.error && !topics.error && <StatusAlert status="danger">{change.error}</StatusAlert>}
      </AppModal>
      <ConfirmDialog open={removing} title={t("移除这个话题的历史摘要？", "Remove historical excerpts from this topic?")}
        description={t("聊天记录和其他记忆会保留。", "Chat history and other memories will be kept.")}
        confirmLabel={remove} isPending={change.busy === "remove"} isConfirmDisabled={disabled || !selected}
        onCancel={() => setRemoving(false)} onConfirm={() => submit("remove")} />
    </div>
  );
}
