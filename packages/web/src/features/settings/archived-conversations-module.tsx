import { useEffect, useRef, type ReactNode } from "react";
import { Table, toast } from "@heroui/react";
import { redactSensitiveText, type ProjectView, type TopicSummary } from "@kulo/protocol";
import { SettingsTable, StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useAsyncAction, useKeyedAction } from "../../lib/async-hooks";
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

export function ArchivedConversationsModule({ topics, projects, loaded, connected, loadError, onRefresh, onRestored }: {
  topics: readonly TopicSummary[]; projects: readonly Pick<ProjectView, "id" | "name">[];
  loaded: boolean; connected: boolean; loadError?: string | null;
  onRefresh?: () => Promise<void> | void; onRestored?: (topic: TopicSummary) => void;
}) {
  useI18n();
  const archived = topics.filter((x) => x.archived && !x.deletedAt && !x.master && x.id !== "root")
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const names = new Map(projects.map((p) => [p.id, p.name]));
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
  const cols = [["title", t("标题", "Title"), "primary", true], ["scope", t("所属", "Location"), "detail"], ["actions", t("操作", "Actions"), "actions"]] as const;
  return (
    <section ref={listRef} tabIndex={-1} className="flex min-w-0 flex-col gap-4" aria-label={t("已归档会话", "Archived conversations")}>
      <ListStatusBanners connected={connected} loaded={loaded} loadError={loadError} onRefresh={onRefresh} autoRefresh />
      {act.error && <StatusAlert status="danger">{act.error}</StatusAlert>}
      {loaded && (
        <SettingsTable
          ariaLabel={t("已归档会话列表", "Archived conversation list")} columns={<TableCols cols={cols} />}
          emptyState={<div className="kulo-table-empty-state">{t("暂无已归档会话", "No archived conversations")}</div>}
        >
          {archived.map((x) => {
            const loc = x.archivedFromRoot ? t("主对话归档", "Main chat archive") : x.projectId ? (names.get(x.projectId) ?? t("项目话题", "Project topic")) : t("话题", "Topic");
            return (
              <Table.Row key={x.id} id={x.id}>
                {td("primary", <div className="kulo-settings-table-stack"><span className="kulo-item-title">{x.title}</span></div>)}
                {td("detail", <span className="break-words text-sm">{loc}</span>)}
                {td("actions", actionBtn(t("还原", "Restore"), () => restore(x), {
                  btnRef: bindMapRef(btns, x.id), variant: "secondary", ariaLabel: t(`还原“${x.title}”`, `Restore “${x.title}”`),
                  isDisabled: !connected || (act.busy !== undefined && act.busy !== x.id), isPending: act.busy === x.id,
                }))}
              </Table.Row>
            );
          })}
        </SettingsTable>
      )}
    </section>
  );
}
