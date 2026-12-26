import { useRef, useState } from "react";
import type { MemoryHistoryOptions, TopicSummary } from "@kulo/protocol";
import { AppModal, SelectField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { rest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAbortableResource, useKeyedAction, usePolling } from "../../lib/async-hooks";
import { Note, actionBtn, checkItem, is409 } from "./settings-shared-utils";

const path = "/api/builtin-memory/history";

export function MemoryHistoryRow({ disabled, topics: currentTopics }: { disabled: boolean; topics?: readonly TopicSummary[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("all");
  const [draft, setDraft] = useState<Set<string>>();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useAbortableResource(signal => rest.get<MemoryHistoryOptions>(path, { signal }), [], {
    fallbackError: t("读取旧对话失败", "Could not load past chats"),
  });
  const change = useKeyedAction(t("更新原话检索失败", "Could not update chat search"));
  const data = list.error ? null : list.data;
  const locked = disabled || list.loading || !!change.busy;
  usePolling(list.reload, 1500, { enabled: !!data?.pending && !data.error && !open && !locked });
  const topics = data?.topics ?? [];
  const selected = draft ?? new Set(topics.filter(s => s.included).map(s => s.topicId));
  const dirty = topics.some(s => s.included !== selected.has(s.topicId));
  // The current tree supplies parent titles only. The history response owns eligibility and directory scope.
  const tree = new Map(open ? currentTopics?.filter(x => !x.deletedAt).map(x => [x.id, x]) : []);
  const folders = new Map<string, string>();
  for (const { projectId, projectName } of topics) {
    if (projectId) folders.set(projectId, projectName ? t("目录 " + projectName, "Folder " + projectName) : t("已授权目录", "Authorized folder"));
  }
  const visible = topics.filter(s => filter === "all" || (filter === "personal" && !s.projectId)
    || (filter === "archived" && s.archived) || (s.projectId && filter === "folder-" + s.projectId));
  const mark = (ids: string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of ids) if (on) next.add(id); else next.delete(id);
    setDraft(next);
  };
  const close = () => {
    setOpen(false);
    setDraft(undefined);
    setFilter("all");
    change.setError(undefined);
  };
  const submit = (action: "select" | "skip" | "toggle" | "retry", nextEnabled?: boolean) => {
    if (!data || locked) return;
    const body = action === "retry" ? {} : {
      revision: data.revision, action, ...(action === "toggle" ? { enabled: nextEnabled ?? !data.enabled }
        : { topicIds: action === "skip" ? [] : [...selected] }),
    };
    void change.run(action, () => rest.post<MemoryHistoryOptions>(path + (action === "retry" ? "/retry" : ""), body), {
      onSuccess: result => {
        list.setData(result);
        if (action !== "toggle") close();
      },
      onError: (message, error) => {
        change.setError(message);
        if (is409(error)) {
          setDraft(undefined);
          setFilter("all");
          void list.reload();
        }
      },
    });
  };
  const choose = t("选择旧对话", "Choose past chats");
  const archived = t("已归档", "Archived");
  const retry = t("重试", "Retry");
  const prompt = !!data?.prompt;
  const hasLegacyTopics = !!data?.enabled && topics.length > 0;
  const status = data?.cleaning ? t("正在清理", "Cleaning up")
    : data?.error ? t("暂时无法更新原话检索", "Chat search could not be updated")
      : undefined;
  const needsRetry = Boolean(data?.error || (data?.cleaning && !data.pending));
  const allVisible = visible.every(s => selected.has(s.topicId));
  return <>
    <SwitchRow
      label={t("跨话题检索历史对话", "Search past conversations")}
      ariaLabel={t("跨话题检索历史对话", "Search past conversations")}
      isSelected={Boolean(data?.enabled)}
      isDisabled={locked || !data}
      isPending={change.busy === "toggle"}
      description={status}
      onChange={(enabled) => submit("toggle", enabled)}
    />
    {(needsRetry || (!open && (change.error || list.error))) && (
      <div className="kulo-settings-row kulo-settings-row--toggle">
        <div className="flex min-w-0 flex-col gap-1">
          {!open && (change.error || list.error) && <Note tone="danger" alert>{change.error ?? list.error}</Note>}
        </div>
        <div className="justify-self-end">
          {(needsRetry || list.error) && actionBtn(retry, () => (list.error ? void list.reload() : submit("retry")), { isDisabled: locked, isPending: change.busy === "retry" })}
        </div>
      </div>
    )}
    {hasLegacyTopics && (
      <div className={prompt ? "kulo-settings-row" : "kulo-settings-row kulo-settings-row--toggle"}>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="kulo-field-label text-sm font-normal text-foreground">{prompt
            ? t("是否将升级前的旧对话纳入检索？", "Include chats from before the upgrade in search?")
            : t("升级前的旧对话", "Chats from before upgrade")}</span>
          {prompt && <Note>{t("只查你选的内容，以后随时可改。", "Only chats you choose. Change this anytime.")}</Note>}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {prompt && actionBtn(t("暂时跳过", "Skip for now"), () => submit("skip"), { isDisabled: locked, isPending: change.busy === "skip" })}
          {actionBtn(choose, () => {
            change.setError(undefined);
            setOpen(true);
            if (!list.loading) void list.reload();
          }, { btnRef: trigger, variant: "secondary", isDisabled: disabled || !!change.busy })}
        </div>
        <AppModal open={open} title={choose} size="sm" busy={!!change.busy} returnFocusTo={trigger} onClose={close}
          isDirty={dirty} confirmDiscardWhenDirty bodyClassName="kulo-form-stack"
          footer={list.error ? actionBtn(retry, () => void list.reload(), { variant: "secondary" })
            : topics.length > 0 && !list.loading ? actionBtn(t("保存选择", "Save selection"), () => submit("select"), {
              variant: "primary", isDisabled: locked || !dirty, isPending: change.busy === "select",
            }) : null}>
          {list.error ? <StatusAlert status="danger">{list.error}</StatusAlert>
            : list.loading || !data ? <div role="status">{t("正在读取旧对话…", "Loading past chats…")}</div>
              : !topics.length ? <Note>{t("暂无可选的旧对话", "No past chats available")}</Note> : <>
                <SelectField label={t("筛选", "Filter")} value={filter} onChange={setFilter} variant="primary"
                  isDisabled={locked} options={[
                    { value: "all", label: t("全部", "All") },
                    { value: "personal", label: t("个人话题", "Personal") },
                    { value: "archived", label: archived },
                    ...Array.from(folders, ([id, label]) => ({ value: "folder-" + id, label })),
                  ]} description={t("检索时仍会检查原对话的访问权限。", "Search still checks access to each conversation.")} />
                {!visible.length ? <Note>{t("没有符合条件的对话", "No matching chats")}</Note>
                  : <>
                    {checkItem({ isSelected: allVisible, isDisabled: locked, onChange: on => mark(visible.map(s => s.topicId), on),
                      children: filter === "all" ? t("全选", "Select all") : t("全选筛选结果", "Select all shown") })}
                    {visible.map(s => {
                      const parentId = tree.get(s.topicId)?.collaboration?.parentId;
                      const parent = parentId && tree.get(parentId)?.title;
                      const label = [parent ? parent + " › " + s.title : s.title, s.projectId && folders.get(s.projectId),
                        s.archived && archived].filter(Boolean).join(" · ");
                      return checkItem({
                        key: s.topicId, ariaLabel: label, isSelected: selected.has(s.topicId), isDisabled: locked,
                        onChange: on => mark([s.topicId], on), children: <span className="min-w-0 break-words">{label}</span>,
                      });
                    })}
                  </>}
              </>}
          {!list.error && change.error && <StatusAlert status="danger">{change.error}</StatusAlert>}
        </AppModal>
      </div>
    )}
  </>;
}
