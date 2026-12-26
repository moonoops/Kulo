import { useEffect, useRef, useState, type ReactNode } from "react";
import { Table, toast } from "@heroui/react";
import { redactSensitiveText, type ProjectView, type TopicSummary } from "@kulo/protocol";
import { SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { DeleteConfirmDialog } from "../topics/topic-row";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useAsyncAction, useKeyedAction } from "../../lib/async-hooks";
import { SettingsList } from "./settings-layout";
import { actionBtn, bindMapRef, cellCls, focusLater, loadingRow, TableCols } from "./settings-shared-utils";

const td = (k: string, c: ReactNode) => <Table.Cell className={cellCls(k)}>{c}</Table.Cell>;

export function ListStatusBanners({ connected, loaded, loadError, onRefresh, autoRefresh = false }: {
  connected: boolean; loaded: boolean; loadError?: string | null; onRefresh?: () => Promise<void> | void; autoRefresh?: boolean;
}) {
  const reload = useAsyncAction(async () => { if (connected && onRefresh) await onRefresh(); });
  useEffect(() => {
    if (!autoRefresh || !connected || loaded || loadError || !onRefresh) return;
    const timer = setTimeout(() => void reload.run(), 800);
    return () => clearTimeout(timer);
  }, [autoRefresh, connected, loaded, loadError, onRefresh, reload.run]);
  const retry = onRefresh && actionBtn(t("重试", "Retry"), () => void reload.run(), { variant: "secondary", isDisabled: !connected || reload.busy, isPending: reload.busy });
  return <>
    {!connected && <StatusAlert status="warning">{t("与中枢连接已断开", "Disconnected from the hub")}</StatusAlert>}
    {!loaded && loadError && <StatusAlert status="danger" action={retry}>{redactSensitiveText(loadError)}</StatusAlert>}
    {!loaded && connected && !loadError && loadingRow(t("加载中…", "Loading…"))}
  </>;
}

export function ArchivedConversationsModule({ topics, projects, loaded, connected, loadError, onRefresh, onRestored, onOpen, onDelete, onBusyChange }: {
  topics: readonly TopicSummary[]; projects: readonly Pick<ProjectView, "id" | "name">[];
  loaded: boolean; connected: boolean; loadError?: string | null;
  onOpen?: (id: string) => void; onDelete?: (id: string, stopTasks: boolean) => Promise<void>; onBusyChange?: (busy: boolean) => void;
  onRefresh?: () => Promise<void> | void; onRestored?: (topic: TopicSummary) => void;
}) {
  useI18n();
  const archived = topics.filter((x) => x.archived && !x.deletedAt && !x.master && x.id !== "root")
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const parentTitles = new Map(topics.filter(x => !x.deletedAt).map(x => [x.id, x.title]));
  const directoryNames = new Map(projects.map((p) => [p.id, p.name]));
  const act = useKeyedAction(t("还原失败，请重试。", "Could not restore conversation."));
  const listRef = useRef<HTMLElement>(null);
  const btns = useRef(new Map<string, HTMLButtonElement>());
  const restore = (topic: TopicSummary) => {
    if (!connected) return;
    let focusId: string | undefined = topic.id;
    void act.run(topic.id, async () => {
      onRestored?.(await kuloRest.patchTopic(topic.id, { archived: false }));
      focusId = archived.find((i) => i.id !== topic.id)?.id;
      toast.success(t("会话已还原", "Conversation restored"));
    }, {
      onFinally: () => focusLater(() => {
        const el = listRef.current;
        if (!el || (document.activeElement !== document.body && !el.contains(document.activeElement))) return;
        const btn = focusId ? btns.current.get(focusId) : undefined;
        (btn && !btn.disabled ? btn : el).focus();
      }),
    });
  };
  const [removing, setRemoving] = useState<{ id: string; stop: boolean }>();
  const target = archived.find((x) => x.id === removing?.id);
  const del = useKeyedAction(t("删除会话失败", "Could not delete conversation"));
  useEffect(() => {
    onBusyChange?.(!!(act.busy || del.busy));
    return () => onBusyChange?.(false);
  }, [act.busy, del.busy, onBusyChange]);
  const remove = () => {
    if (!target || !connected || !onDelete || !removing || act.busy) return;
    void del.run(target.id, () => onDelete(target.id, removing.stop), {
      onSuccess: () => setRemoving(undefined),
      onError: (msg, error) => {
        if (error instanceof KuloApiError && error.code === "topic_tasks_running") setRemoving({ id: target.id, stop: true });
        else del.setError(msg);
      },
    });
  };
  const location = (x: TopicSummary) => {
    if (x.archivedFromRoot) return t("主对话归档", "Main chat archive");
    if (x.collaboration?.kind === "item") return parentTitles.get(x.collaboration.parentId ?? "") || t("事项", "Item");
    if (!x.collaboration && x.projectId) return directoryNames.get(x.projectId) || t("话题", "Topic");
    return t("话题", "Topic");
  };
  const restoreButton = (x: TopicSummary) => actionBtn(t("还原", "Restore"), () => restore(x), {
    btnRef: bindMapRef(btns, x.id), variant: "secondary", ariaLabel: t(`还原“${x.title}”`, `Restore “${x.title}”`),
    isDisabled: !connected || !!del.busy || (act.busy !== undefined && act.busy !== x.id), isPending: act.busy === x.id,
  });
  const locked = !connected || !!act.busy || !!del.busy;
  const label = t("已归档会话列表", "Archived conversation list");
  const empty = <div className="kulo-table-empty-state">{t("暂无已归档会话", "No archived conversations")}</div>;
  const cols = [["title", t("标题", "Title"), "primary", true], ["scope", t("所属", "Location"), "detail"], ["actions", t("操作", "Actions"), "actions"]] as const;
  return (
    <section ref={listRef} tabIndex={-1} className="flex min-w-0 flex-col gap-4" aria-label={t("已归档会话", "Archived conversations")}>
      <ListStatusBanners connected={connected} loaded={loaded} loadError={loadError} onRefresh={onRefresh} autoRefresh />
      {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
      {loaded && (onOpen || onDelete ? (
        archived.length === 0 ? empty : <SettingsList label={label}>
          {archived.map((x) => (
            <div key={x.id} className="kulo-settings-list-row flex-wrap justify-between">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <p className="kulo-item-title">{x.title}</p>
                <p className="kulo-item-description">{location(x)}</p>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {onOpen && actionBtn(t("查看", "View"), () => onOpen(x.id), {
                  ariaLabel: t(`查看“${x.title}”`, `View “${x.title}”`), isDisabled: locked,
                })}
                {restoreButton(x)}
                {onDelete && actionBtn(t("删除", "Delete"), () => { del.setError(undefined); setRemoving({ id: x.id, stop: false }); }, {
                  ariaLabel: t(`删除“${x.title}”`, `Delete “${x.title}”`), isDisabled: locked,
                })}
              </div>
            </div>
          ))}
        </SettingsList>
      ) : (
        <SettingsTable ariaLabel={label} columns={<TableCols cols={cols} />} emptyState={empty}>
          {archived.map((x) => (
            <Table.Row key={x.id} id={x.id}>
              {td("primary", <div className="kulo-settings-table-stack"><span className="kulo-item-title">{x.title}</span></div>)}
              {td("detail", <span className="break-words text-sm">{location(x)}</span>)}
              {td("actions", restoreButton(x))}
            </Table.Row>
          ))}
        </SettingsTable>
      ))}
      {onDelete && <DeleteConfirmDialog open={!!target} title={t("删除会话？", "Delete conversation?")} stop={!!removing?.stop}
        body={target ? t(`删除「${target.title}」。依赖此会话的计划将暂停。`, `Delete “${target.title}”. Plans relying on it will pause.`) : ""}
        busy={!!del.busy} error={del.error} confirmLabel={t("删除会话", "Delete conversation")} onConfirm={remove} onCancel={() => setRemoving(undefined)} />}
    </section>
  );
}
