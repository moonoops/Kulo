import { memo, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button, Dropdown, Input, Label, Separator, Tooltip } from "@heroui/react";
import type { TopicSummary } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import type { KuloIconName } from "../../kulo-icons";
import { KuloThinkingIndicator } from "../chat/thinking-indicator";
import { localizeNeutralHealthSummary } from "../notifications/session-notification-format";
import { focusEl, raf, type TopicActivityState, type TopicNotificationCounts } from "./use-topic-activity";

export { focusEl, raf };
export const localizeTopicPreview = localizeNeutralHealthSummary;
export const icon = (name: KuloIconName, size = 16, cls?: string | true, filled?: boolean) => (
  <KuloIcon name={name} size={size} className={cls === true ? "shrink-0 text-muted" : cls} filled={filled} />
);
export const navMenuItem = (id: string, label: string, lead?: ReactNode, text = label) => (
  <Dropdown.Item id={id} textValue={text} className="kulo-navigation-menu-item">{lead}<Label className="kulo-navigation-menu-label">{label}</Label></Dropdown.Item>
);
export function ErrAlert(p: { msg?: ReactNode; title?: ReactNode; cls?: string; retry?: () => void; v?: "ghost" | "secondary" | "tertiary" }) {
  const { t } = useI18n();
  const act = p.retry && <Button size="sm" variant={p.v ?? "ghost"} onPress={p.retry}>{t("重试", "Retry")}</Button>;
  return <StatusAlert status="danger" title={p.title} className={p.cls} action={act}>{p.msg}</StatusAlert>;
}
export function ModalActions(p: { busy: boolean; pending?: boolean; ok: boolean; label: string; onCancel: () => void; onSubmit: () => void }) {
  const { t } = useI18n();
  return <><Button variant="tertiary" isDisabled={p.busy} onPress={p.onCancel}>{t("取消", "Cancel")}</Button>
    <Button isPending={p.pending ?? p.busy} isDisabled={!p.ok} onPress={p.onSubmit}>{p.label}</Button></>;
}
export function DeleteConfirmDialog(p: {
  open: boolean; title: string; body: string; stop: boolean; confirmLabel: string;
  busy: boolean; error?: string | null; onCancel: () => void; onConfirm: () => void; onCloseComplete?: () => void;
}) {
  const { t } = useI18n();
  const extra = p.stop ? t("关联的未结束任务将取消。", "Unfinished tasks will be cancelled.") : "";
  const desc = p.open ? <div className="flex flex-col gap-2"><span>{p.body}{extra}</span>{p.error && <span role="alert" className="text-danger">{p.error}</span>}</div> : undefined;
  return (
    <ConfirmDialog open={p.open} title={p.title} status="danger" isPending={p.busy} description={desc}
      confirmLabel={p.stop ? t("停止任务并删除", "Stop tasks and delete") : p.confirmLabel} onCancel={p.onCancel} onConfirm={p.onConfirm} onCloseComplete={p.onCloseComplete} />
  );
}
export type TopicRowActivity = TopicActivityState;
export type TopicPatch = { title?: string; pinned?: boolean; archived?: boolean };
export interface TopicRowProps {
  topic: TopicSummary; selected: boolean; attentionCount: number; failureCount?: number;
  onSelect: (topicId: string) => void; onPatch: (patch: TopicPatch, topic: TopicSummary) => void;
  onRequestDelete: (topic: TopicSummary) => void; layout?: "topic" | "project"; activity?: TopicRowActivity;
  control?: ReactNode; portrait?: ReactNode; onEdit?: () => void; onAddItem?: () => void;
}
export const topicRows = (
  items: readonly TopicSummary[], notices: ReadonlyMap<string, TopicNotificationCounts>, act: Readonly<Record<string, TopicRowActivity>>,
  selId: string, cbs: Pick<TopicRowProps, "onSelect" | "onPatch" | "onRequestDelete">, layout?: "topic" | "project",
) => items.map((tp) => (
  <TopicRow key={tp.id} layout={layout} topic={tp} selected={tp.id === selId} activity={act[tp.id]}
    attentionCount={notices.get(tp.id)?.attentionCount ?? 0} failureCount={notices.get(tp.id)?.failureCount ?? 0} {...cbs} />
));
const QuickBtn = (p: { l: string; tip: string; ic: KuloIconName; pr?: boolean; off: boolean; on: () => void }) => (
  <Tooltip delay={350} closeDelay={0} isDisabled={p.off}>
    <Button isIconOnly size="sm" variant="ghost" className="kulo-topic-action kulo-topic-quick-action" aria-label={p.l} aria-pressed={p.pr} onPress={p.on}>{icon(p.ic)}</Button>
    <Tooltip.Content placement="top">{p.tip}</Tooltip.Content>
  </Tooltip>
);
const areTopicRowPropsEqual = (a: TopicRowProps, b: TopicRowProps) =>
  a.control === b.control && a.portrait === b.portrait && a.onEdit === b.onEdit && a.onAddItem === b.onAddItem &&
  a.topic === b.topic && a.selected === b.selected && a.attentionCount === b.attentionCount && (a.failureCount ?? 0) === (b.failureCount ?? 0)
  && (a.layout ?? "topic") === (b.layout ?? "topic") && a.onSelect === b.onSelect && a.onPatch === b.onPatch && a.onRequestDelete === b.onRequestDelete
  && (a.activity === b.activity || (!!a.activity?.running === !!b.activity?.running && !!a.activity?.queued === !!b.activity?.queued && !!a.activity?.unread === !!b.activity?.unread));

export const TopicRow = memo(function TopicRow({
  topic, selected, attentionCount: attn, failureCount: fail = 0, onSelect, onPatch, onRequestDelete, layout = "topic", activity: a,
  control, portrait, onEdit, onAddItem,
}: TopicRowProps) {
  const { t } = useI18n();
  const statusId = useId();
  const [ren, setRen] = useState(false);
  const [open, setOpen] = useState(false);
  const [txt, setTxt] = useState(topic.title);
  const inRef = useRef<HTMLInputElement>(null);
  const selRef = useRef<HTMLButtonElement>(null);
  const refoc = useRef(false);
  const comp = useRef(false);

  const loc = localizeTopicPreview(topic.title, t);
  const ttl = loc || t("新对话", "New conversation");
  const pin = topic.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin");
  const arch = topic.archived ? t("恢复话题", "Restore topic") : t("归档", "Archive");
  const mLbl = t(`${loc || "话题"}操作`, `${loc || "Topic"} actions`);
  useLayoutEffect(() => {
    if (!ren) return;
    setTxt(topic.title);
    return raf(() => {
      inRef.current?.focus();
      inRef.current?.select();
    });
  }, [ren, topic.title]);
  useLayoutEffect(() => {
    if (ren || !refoc.current) return;
    refoc.current = false;
    return raf(() => focusEl(selRef.current));
  }, [ren]);
  const done = (ok: boolean, focus = false) => {
    comp.current = false;
    const v = txt.trim();
    if (focus) refoc.current = true;
    setRen(false);
    if (ok && v && v !== topic.title) onPatch({ title: v }, topic);
  };
  const st = [
    a?.running ? t("正在处理", "Processing") : a?.queued ? t("排队中", "Queued") : "",
    fail > 0 ? t(`${fail} 项执行失败`, `${fail} failed`) : "",
    a?.unread ? t("有新进度", "New progress") : "",
    attn > 0 ? t(`${attn} 项待处理`, `${attn} need attention`) : "",
  ].filter(Boolean).join("，");
  const nt = fail > 0 ? "failed" : attn > 0 ? "attention" : a?.unread ? "unread" : undefined;
  const archIc: KuloIconName = topic.archived ? "unarchive" : "archive";
  const acts: Record<string, () => void> = {
    settings: () => onEdit?.(), addItem: () => onAddItem?.(),
    rename: () => setRen(true), pin: () => onPatch({ pinned: !topic.pinned }, topic),
    archive: () => onPatch({ archived: !topic.archived }, topic), delete: () => onRequestDelete(topic),
  };
  const notice = nt === "failed" ? icon("error", 12, "kulo-topic-failure")
    : nt === "attention" ? <span className="kulo-topic-attention">{attn > 9 ? "9+" : attn}</span>
    : nt === "unread" ? <span className="kulo-topic-unread" /> : null;
  const menu = (
    <Dropdown isOpen={open} onOpenChange={setOpen}>
      <Button isIconOnly size="sm" variant="ghost" aria-label={mLbl} className="kulo-topic-action kulo-topic-actions">{icon("more")}</Button>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu className="kulo-navigation-menu" aria-label={mLbl} onAction={(k) => acts[String(k)]?.()}>
          {onAddItem && navMenuItem("addItem", t("新建事项", "New item"), icon("add"))}
          {onEdit && navMenuItem("settings", topic.collaboration?.kind === "item" ? t("事项设置", "Item settings") : t("话题设置", "Topic settings"), icon("settings"))}
          {navMenuItem("rename", t("重命名", "Rename"), icon("edit"))}
          {navMenuItem("pin", pin, icon("pin"))}
          {!topic.master && navMenuItem("archive", arch, icon(archIc))}
          {!topic.master && <Separator />}
          {!topic.master && navMenuItem("delete", t("删除", "Delete"), <KuloIcon name="delete" size={16} />)}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
  const body = ren ? (
    <div className="flex min-w-0 flex-1 items-center px-1">
      <Input variant="primary" ref={inRef} value={txt} maxLength={120} className="kulo-topic-rename min-w-0 flex-1"
        aria-label={layout === "project" ? t("重命名会话", "Rename conversation") : t("重命名话题", "Rename topic")}
        onChange={(e) => setTxt(e.target.value)} onClick={(e) => e.stopPropagation()} onBlur={() => done(true)}
        onCompositionStart={() => { comp.current = true; }} onCompositionEnd={() => { comp.current = false; }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing || comp.current || e.keyCode === 229) return;
          if (e.key === "Enter" || e.key === "Escape") {
            e.preventDefault();
            done(e.key === "Enter", true);
          }
        }} />
    </div>
  ) : (
    <>
      <Button ref={selRef} variant="ghost" className="kulo-topic-select" aria-label={ttl} aria-describedby={st ? statusId : undefined}
        aria-current={selected ? "page" : undefined} onPress={() => onSelect(topic.id)}>
        <span className="kulo-topic-label">{portrait}<span className="min-w-0 truncate" title={ttl}>{ttl}</span>{topic.pinned && icon("pin", 12, "kulo-topic-pinned shrink-0 text-muted")}</span>
        <span id={st ? statusId : undefined} role={st ? "img" : undefined} aria-label={st || undefined} title={st || undefined} aria-hidden={!st || undefined} className="kulo-topic-state">
          <span className="kulo-topic-state-slot" data-state-slot="execution" aria-hidden="true">
            {a?.running ? <KuloThinkingIndicator size="compact" decorative /> : a?.queued ? icon("schedule", 12) : null}
          </span>
          <span className="kulo-topic-state-slot" data-state-slot="notice" data-notice={nt} aria-hidden="true">{notice}</span>
        </span>
      </Button>
      <div className="kulo-topic-action-bar">
        <QuickBtn ic="pin" tip={pin} pr={!!topic.pinned} off={open} l={t(`${pin}：${ttl}`, `${pin}: ${ttl}`)} on={acts.pin!} />
        {!topic.master && <QuickBtn ic={archIc} tip={arch} off={open} l={t(`${arch}：${ttl}`, `${arch}: ${ttl}`)} on={acts.archive!} />}
        {menu}
      </div>
    </>
  );
  return (
    <div data-topic-layout={layout} data-topic-id={topic.id} data-selected={selected || undefined} data-renaming={ren || undefined}
      data-tree={control ? topic.collaboration?.kind ?? "topic" : undefined} data-done={topic.collaboration?.done || undefined}
      data-menu-open={open || undefined} data-pinned={topic.pinned || undefined} data-action-count={topic.master ? 2 : 3}
      className="kulo-navigation-row kulo-topic-row"
      onDoubleClick={(e) => { if (!ren && e.target instanceof Element && e.target.closest(".kulo-topic-select")) setRen(true); }}
      onContextMenu={(e) => {
        if (ren) return;
        e.preventDefault();
        setOpen(true);
      }}>{!ren && control}{body}</div>
  );
}, areTopicRowPropsEqual);
