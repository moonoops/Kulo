import { useEffect, useMemo, useState, type RefObject } from "react";
import { Button, Card, Dropdown, Label, Spinner, Tooltip } from "@heroui/react";
import { compareAssistantItems, isAssistantDecisionItem, isAssistantItemExpired } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { apiRequest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { localizeNeutralHealthSummary } from "../notifications/session-notification-format";
import { hoverFocusProps, updateIdSet } from "./task-model";

export const DEFAULT_VISIBLE_ASSISTANT_ITEMS = 3;
export type DismissAssistantItemsResult = { dismissedIds: string[]; skippedIds: string[]; assistantRevision: number; items: P.AssistantItemView[] };
export type AssistantDismissAllHandler = (items: readonly P.AssistantItemView[]) => Promise<Pick<DismissAssistantItemsResult, "dismissedIds"> | void> | Pick<DismissAssistantItemsResult, "dismissedIds"> | void;

export const dismissAssistantItems = (items: readonly P.AssistantItemView[]) =>
  apiRequest<DismissAssistantItemsResult>("/api/assistant/items/dismiss", {
    method: "POST",
    body: { items: items.map((i) => ({ id: i.id, expectedRevision: i.revision, expectedUpdatedAt: i.updatedAt })) },
  });

export function assistantItemAgeLabel(timestamp: number, now: number, t: (zh: string, en: string) => string): string {
  const sec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (sec < 60) return t("刚刚", "Just now");
  const min = Math.floor(sec / 60);
  if (min < 60) return t(`${min} 分钟前`, `${min}m ago`);
  const hr = Math.floor(min / 60);
  return hr < 24 ? t(`${hr} 小时前`, `${hr}h ago`) : t(`${Math.floor(hr / 24)} 天前`, `${Math.floor(hr / 24)}d ago`);
}

export const visibleAssistantItems = (
  items: readonly P.AssistantItemView[], now: number,
  protectedIds: ReadonlySet<string> = new Set(), optimisticDismissed: ReadonlyMap<string, number> = new Map(),
) => items.filter((i) => optimisticDismissed.get(i.id) !== i.revision && (!isAssistantItemExpired(i, now) || protectedIds.has(i.id))).sort(compareAssistantItems);

export function partitionAssistantItems(sortedVisible: readonly P.AssistantItemView[], expanded: boolean, busyIds: ReadonlySet<string> = new Set()) {
  const limit = Math.max(DEFAULT_VISIBLE_ASSISTANT_ITEMS, sortedVisible.filter(isAssistantDecisionItem).length);
  const displayed = expanded ? [...sortedVisible] : sortedVisible.slice(0, limit);
  return {
    displayed,
    hiddenCount: Math.max(0, sortedVisible.length - displayed.length),
    overflowCount: Math.max(0, sortedVisible.length - limit),
    dismissibleItems: sortedVisible.filter((i) => !isAssistantDecisionItem(i) && !busyIds.has(i.id)),
  };
}
export type PartitionedAssistantItems = ReturnType<typeof partitionAssistantItems>;

export function useAssistantRailState(assistantItems: readonly P.AssistantItemView[], now: number) {
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [hoveredId, setHoveredId] = useState<string>();
  const [focusedId, setFocusedId] = useState<string>();
  const [openMenuId, setOpenMenuId] = useState<string>();
  const [optimisticDismissed, setOptimisticDismissed] = useState<ReadonlyMap<string, number>>(new Map());

  useEffect(() => {
    setOptimisticDismissed((cur) => {
      if (cur.size === 0) return cur;
      const live = new Map(assistantItems.map((i) => [i.id, i.revision]));
      const next = new Map<string, number>();
      let changed = false;
      for (const [id, rev] of cur) {
        const liveRev = live.get(id);
        if (liveRev === undefined || liveRev > rev) changed = true;
        else next.set(id, rev);
      }
      return changed ? next : cur;
    });
  }, [assistantItems]);

  const protectedIds = useMemo(() => new Set([hoveredId, focusedId, openMenuId, ...busyIds].filter((id): id is string => Boolean(id))), [hoveredId, focusedId, openMenuId, busyIds]);
  const visibleItems = useMemo(() => visibleAssistantItems(assistantItems, now, protectedIds, optimisticDismissed), [assistantItems, now, protectedIds, optimisticDismissed]);
  return { visibleItems, busyIds, setBusyIds, hoveredId, setHoveredId, focusedId, setFocusedId, openMenuId, setOpenMenuId, optimisticDismissed, setOptimisticDismissed };
}
export type AssistantRailState = ReturnType<typeof useAssistantRailState>;

const MENU_ACTIONS: Record<string, P.AssistantItemAction> = { promote: "promote_to_topic", mute: "mute_app" };

export function AssistantRailSection(p: {
  state: AssistantRailState; now: number; hasTasks: boolean; connected: boolean;
  onAssistantItemAction?: (item: P.AssistantItemView, action: P.AssistantItemAction) => Promise<void> | void;
  onAssistantDismissAll?: AssistantDismissAllHandler;
  onActionError: (message: string | null) => void;
  scrollRef: RefObject<HTMLDivElement | null>; listRef: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const { displayed, hiddenCount, overflowCount, dismissibleItems } = useMemo(
    () => partitionAssistantItems(p.state.visibleItems, expanded, p.state.busyIds),
    [p.state.visibleItems, expanded, p.state.busyIds],
  );

  useEffect(() => { if (overflowCount === 0 && expanded) setExpanded(false); }, [overflowCount, expanded]);
  if (p.state.visibleItems.length === 0) return null;

  const focusAfter = (idx: number) => {
    requestAnimationFrame(() => {
      const cards = Array.from(p.scrollRef.current?.querySelectorAll<HTMLButtonElement>('[data-assistant-open="true"]') ?? []);
      const next = cards[Math.min(Math.max(0, idx), Math.max(0, cards.length - 1))]
        ?? p.listRef.current?.querySelector<HTMLButtonElement>(".kulo-task-card-button")
        ?? p.scrollRef.current;
      next?.focus({ preventScroll: true });
    });
  };

  const runAction = async (item: P.AssistantItemView, action: P.AssistantItemAction) => {
    if (!p.onAssistantItemAction || !p.connected || clearingAll || p.state.busyIds.has(item.id)) return;
    const idx = displayed.findIndex((x) => x.id === item.id);
    p.onActionError(null);
    updateIdSet(p.state.setBusyIds, item.id, true);
    try {
      await p.onAssistantItemAction(item, action);
      if (action === "acknowledge" || action === "mute_app" || action === "confirm_action") focusAfter(Math.max(0, idx));
    } catch (error) {
      p.onActionError(error instanceof Error ? error.message : t("处理事项失败，请重试。", "Failed to update item. Try again."));
    } finally {
      updateIdSet(p.state.setBusyIds, item.id, false);
    }
  };

  const runDismissAll = async () => {
    if (!p.onAssistantItemAction || !p.connected || clearingAll || p.state.busyIds.size > 0 || !dismissibleItems.length) return;
    const targets = [...dismissibleItems];
    p.onActionError(null);
    setClearingAll(true);
    try {
      const res = p.onAssistantDismissAll ? await p.onAssistantDismissAll(targets) : await dismissAssistantItems(targets);
      const dismissed = new Set(res && Array.isArray(res.dismissedIds) ? res.dismissedIds : targets.map((x) => x.id));
      p.state.setOptimisticDismissed((cur) => {
        const next = new Map(cur);
        for (const item of targets) if (dismissed.has(item.id)) next.set(item.id, item.revision);
        return next;
      });
      focusAfter(0);
    } catch (error) {
      p.onActionError(error instanceof Error ? error.message : t("清空提醒失败，请重试。", "Failed to dismiss reminders. Try again."));
    } finally {
      setClearingAll(false);
    }
  };

  const onMenuAction = (item: P.AssistantItemView, key: unknown) => {
    const act = MENU_ACTIONS[String(key)];
    if (act) void runAction(item, act);
  };
  const onPrimaryPress = (item: P.AssistantItemView, isUnk: boolean, isDisp: boolean) => {
    if (isUnk) void runAction(item, "acknowledge");
    else if (!isDisp) void runAction(item, item.pendingAction ? "confirm_action" : "promote_to_topic");
  };

  const showDismissAll = Boolean(p.onAssistantItemAction && dismissibleItems.length >= 2);
  return (
    <section className="kulo-assistant-rail-section" aria-label={t("待关注事项", "Items to review")} data-has-tasks={p.hasTasks || undefined}>
      {displayed.map((item) => {
        const execState = item.pendingAction?.executionState ?? "none";
        const isDisp = execState === "dispatched";
        const isUnk = execState === "unknown";
        const busy = (clearingAll && !isAssistantDecisionItem(item)) || p.state.busyIds.has(item.id) || isDisp;
        const src = item.envName ? `${item.sourceLabel} · ${item.envName}` : item.sourceLabel;
        const notice = isUnk
          ? (item.pendingAction?.lastError || t("操作已发出但未确认结果，请核对目标应用后再收起。", "Action was sent without confirmation. Verify in the target app before dismissing."))
          : item.pendingAction?.lastError;
        return (
          <div className="kulo-task-space" key={item.id} data-assistant-item-id={item.id} {...hoverFocusProps(item.id, p.state.setHoveredId, p.state.setFocusedId)}>
            <Card variant="secondary" className="kulo-task-card kulo-assistant-card" data-kind={item.kind}>
              <Card.Content className="kulo-task-card-content">
                <div className="kulo-task-card-main">
                  <Button type="button" variant="ghost" className="kulo-task-card-button" data-assistant-open="true" isDisabled={!p.connected || !p.onAssistantItemAction || busy} aria-label={t(`展开讨论：${item.title}`, `Open in topic: ${item.title}`)} onPress={() => void runAction(item, "promote_to_topic")}>
                    <strong className="kulo-task-title" title={item.title}>{item.title}</strong>
                    {item.summary && <span className="kulo-assistant-summary">{localizeNeutralHealthSummary(item.summary, t)}</span>}
                    {item.pendingAction?.previewText && <span className="kulo-assistant-preview" title={item.pendingAction.previewText}>{item.pendingAction.previewText}</span>}
                    {notice && <span className="kulo-assistant-preview" role="status" title={notice}>{notice}</span>}
                    <span className="kulo-task-card-foot">
                      <span className="kulo-assistant-source" title={src}>
                        <KuloIcon name={item.kind === "alert" || isUnk ? "error" : item.kind === "decision" ? "help" : "bulb"} size={13} />
                        <span className="kulo-task-status-label">{src}</span>
                      </span>
                      <span className="kulo-task-time">{assistantItemAgeLabel(item.updatedAt, p.now, t)}</span>
                    </span>
                  </Button>
                  {p.onAssistantItemAction && (
                    <div className="kulo-assistant-card-controls">
                      <Tooltip delay={350}>
                        <Button type="button" isIconOnly size="sm" variant="ghost" aria-label={t(`知道了：${item.title}`, `Dismiss: ${item.title}`)} isDisabled={!p.connected || busy} isPending={busy} onPress={() => void runAction(item, "acknowledge")}>
                          {busy ? <Spinner size="sm" color="current" /> : <KuloIcon name="check" size={16} />}
                        </Button>
                        <Tooltip.Content placement="top">{t("知道了", "Got it")}</Tooltip.Content>
                      </Tooltip>
                      <Dropdown onOpenChange={(o) => p.state.setOpenMenuId((cur) => (o ? item.id : cur === item.id ? undefined : cur))}>
                        <Button type="button" isIconOnly size="sm" variant="ghost" aria-label={t(`更多操作：${item.title}`, `More actions: ${item.title}`)} isDisabled={!p.connected || busy}>
                          <KuloIcon name="more" size={16} />
                        </Button>
                        <Dropdown.Popover placement="bottom end">
                          <Dropdown.Menu aria-label={t("事项操作", "Item actions")} onAction={(k) => onMenuAction(item, k)}>
                            <Dropdown.Item id="promote" textValue={t("在话题中展开", "Open in topic")}><Label>{t("在话题中展开", "Open in topic")}</Label></Dropdown.Item>
                            <Dropdown.Item id="mute" textValue={t(`不再提醒「${item.sourceLabel}」`, `Mute ${item.sourceLabel}`)}><Label>{t(`不再提醒「${item.sourceLabel}」`, `Mute ${item.sourceLabel}`)}</Label></Dropdown.Item>
                          </Dropdown.Menu>
                        </Dropdown.Popover>
                      </Dropdown>
                    </div>
                  )}
                </div>
                {(item.pendingAction || item.primaryActionLabel) && p.onAssistantItemAction && (
                  <div className="kulo-task-card-actions">
                    <Button size="sm" variant="secondary" isDisabled={!p.connected || busy} isPending={busy} onPress={() => onPrimaryPress(item, isUnk, isDisp)}>
                      {isDisp ? t("执行中…", "Running…") : isUnk ? t("已核对，收起", "Verified, dismiss") : item.pendingAction ? item.pendingAction.label : item.primaryActionLabel}
                    </Button>
                  </div>
                )}
              </Card.Content>
            </Card>
          </div>
        );
      })}
      {(overflowCount > 0 || showDismissAll) && (
        <div className="kulo-assistant-rail-footer">
          {overflowCount > 0 && (
            <Button type="button" size="sm" variant="ghost" className="kulo-task-clear-all" aria-expanded={expanded} onPress={() => setExpanded((c) => !c)}>
              <KuloIcon name={expanded ? "chevron-up" : "chevron-down"} size={16} />
              {expanded ? t("收起", "Show less") : t(`还有 ${hiddenCount} 条提醒`, `${hiddenCount} more`)}
            </Button>
          )}
          {showDismissAll && (
            <Button type="button" size="sm" variant="ghost" className="kulo-task-clear-all ms-auto" aria-label={t("全部知道了", "Dismiss all reminders")} isDisabled={!p.connected || clearingAll || p.state.busyIds.size > 0} isPending={clearingAll} onPress={() => void runDismissAll()}>
              {clearingAll ? <Spinner size="sm" color="current" /> : <KuloIcon name="check" size={16} />}
              {t("全部知道了", "Dismiss all")}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
