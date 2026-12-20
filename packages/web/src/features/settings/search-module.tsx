import { useMemo, useState } from "react";
import { Button } from "@heroui/react";
import { DropIndicator, GridList, GridListItem, useDragAndDrop } from "react-aria-components";
import { redactSecrets, type SearchAdapterId, type SearchPlanInput, type SearchPlanView, type SearchSnapshot } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FormField, SecretField, SelectField, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useKeyedAction, useRemoteSnapshot, useSettingsBlockDraft } from "../../lib/async-hooks";
import { SettingsList, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn, is409, loadingRow, modalFooter, onSubmitForm, runSnap, srSwitch, statusChip } from "./settings-shared-utils";

const DRAG_TYPE = "application/x-kulo-search-plan";
const P = "kulo-search-plan-";
const ADAPTERS: Record<SearchAdapterId, { label: string; url: string; fixed?: boolean; reqKey?: boolean }> = {
  exa: { label: "Exa", url: "https://mcp.exa.ai/mcp" },
  tavily: { label: "Tavily", url: "https://mcp.tavily.com/mcp", reqKey: true },
  brave: { label: "Brave", url: "https://api.search.brave.com", fixed: true, reqKey: true },
  duckduckgo: { label: "DuckDuckGo", url: "https://duckduckgo.com", fixed: true },
};
const ADAPTER_OPTS = (Object.entries(ADAPTERS) as [SearchAdapterId, { label: string }][]).map(([value, { label }]) => ({ value, label }));
const STATES: Record<string, readonly [string, string]> = {
  unverified: ["未测试", "Not tested"], ready: ["可用", "Ready"], needs_auth: ["待连接", "Not connected"], disabled: ["已停用", "Disabled"],
  quota: ["额度不足", "Quota exceeded"], rate_limit: ["已限流", "Rate limited"], unsupported_tool: ["工具不支持", "Unsupported tool"],
  invalid_request: ["请求错误", "Invalid request"], network: ["连接失败", "Connection failed"], timeout: ["请求超时", "Request timed out"],
  no_results: ["未找到结果", "No results"], ungrounded: ["缺少来源", "Missing sources"], upstream: ["服务异常", "Service error"],
};
const stateText = (k: string) => {
  const pair = STATES[k === "auth" ? "needs_auth" : k];
  return pair ? t(pair[0], pair[1]) : t("测试失败", "Test failed");
};
const sameOrigin = (a: string | undefined, b: string) => {
  try { return new URL(a ?? "").origin === new URL(b).origin; }
  catch { return false; }
};

export const acceptSearchSnapshot = (prev: SearchSnapshot | undefined, next: SearchSnapshot): SearchSnapshot =>
  !prev || next.revision > prev.revision || (next.revision === prev.revision && (next.healthRevision ?? 0) >= (prev.healthRevision ?? 0)) ? next : prev;

export function reorderedSearchIds(ids: string[], moving: Set<string>, target: string, pos: "before" | "after"): string[] {
  const moved = ids.includes(target) && !moving.has(target) ? ids.filter((id) => moving.has(id)) : [];
  if (!moved.length) return ids;
  const rest = ids.filter((id) => !moving.has(id));
  const idx = rest.indexOf(target) + (pos === "after" ? 1 : 0);
  return [...rest.slice(0, idx), ...moved, ...rest.slice(idx)];
}

export interface SearchPlanDraft {
  original?: SearchPlanView; name: string; adapter: SearchAdapterId; baseUrl: string; apiKey: string; enabled: boolean;
}

export function searchPlanDraft(plan?: SearchPlanView): SearchPlanDraft {
  const adapter = plan?.adapter ?? "tavily";
  const m = ADAPTERS[adapter];
  return { original: plan, name: plan?.name ?? m.label, adapter, apiKey: "", enabled: plan?.enabled ?? true, baseUrl: m.fixed ? m.url : (plan?.baseUrl ?? m.url) };
}

export const searchPlanDraftDirty = (draft?: SearchPlanDraft): boolean => Boolean(
  draft && (["name", "adapter", "baseUrl", "apiKey", "enabled"] as const).some((k) => draft[k] !== searchPlanDraft(draft.original)[k]),
);

export function searchPlanInput(draft: SearchPlanDraft): SearchPlanInput {
  const m = ADAPTERS[draft.adapter];
  const key = draft.adapter !== "duckduckgo" ? draft.apiKey.trim() : "";
  return {
    ...(draft.original ? { id: draft.original.id, expectedRevision: draft.original.revision } : {}),
    name: draft.name.trim(), adapter: draft.adapter, enabled: draft.enabled,
    baseUrl: m.fixed ? m.url : draft.baseUrl.trim(), ...(key ? { apiKey: key } : {}),
  };
}

export function SearchPlanFields({ draft, onChange, disabled = false }: {
  draft: SearchPlanDraft; onChange: (draft: SearchPlanDraft) => void; disabled?: boolean;
}) {
  useI18n();
  const m = ADAPTERS[draft.adapter];
  const isExa = draft.adapter === "exa";
  const upd = (p: Partial<SearchPlanDraft>) => onChange({ ...draft, ...p });
  const keepsKey = Boolean(draft.original?.adapter === draft.adapter && draft.original.hasCredential && sameOrigin(draft.original.baseUrl, draft.baseUrl));
  return (
    <div className="kulo-form-stack">
      <FormField label={t("方案名称", "Plan name")} value={draft.name} onChange={(name) => upd({ name })} isDisabled={disabled} isRequired autoFocus maxLength={100} />
      <SelectField
        label={t("搜索服务", "Search service")} value={draft.adapter} options={ADAPTER_OPTS} isDisabled={disabled}
        onChange={(adapter) => upd({
          adapter, baseUrl: ADAPTERS[adapter].url, apiKey: "",
          name: !draft.name || draft.name === m.label ? ADAPTERS[adapter].label : draft.name,
        })}
      />
      {!m.fixed && <FormField label={t("MCP 地址", "MCP URL")} type="url" value={draft.baseUrl} onChange={(baseUrl) => upd({ baseUrl })} isDisabled={disabled} isRequired />}
      {draft.adapter !== "duckduckgo" && (
        <SecretField
          label={isExa ? t("API Key（可选）", "API key (optional)") : "API Key"} value={draft.apiKey} onChange={(apiKey) => upd({ apiKey })}
          hasSaved={keepsKey} autoComplete="new-password" isDisabled={disabled} isRequired={Boolean(m.reqKey) && !keepsKey}
          placeholder={isExa ? t("免费搜索可留空", "Leave blank for free search") : t("输入 API Key", "Enter an API key")}
        />
      )}
      <SwitchRow layout="form" label={t("启用", "Enable")} isSelected={draft.enabled} isDisabled={disabled} onChange={(enabled) => upd({ enabled })} />
    </div>
  );
}

export function SearchModule({ simple, snapshot: incoming, connected, disabled = false, onRefresh, onDirtyChange }: {
  simple?: boolean; snapshot?: SearchSnapshot; connected: boolean; disabled?: boolean; onRefresh: () => void; onDirtyChange?: (dirty: boolean) => void;
}) {
  useI18n();
  const { snapshot, accept, loading, error: loadError, refresh } = useRemoteSnapshot(
    incoming, connected, kuloRest.getSearch, acceptSearchSnapshot, t("搜索配置加载失败。", "Failed to load search settings."),
  );
  const act = useKeyedAction();
  const [testError, setTestError] = useState<{ planId: string; revision?: number; message: string }>();
  const [remove, setRemove] = useState<SearchPlanView>();
  const ed = useSettingsBlockDraft<SearchPlanDraft | null, SearchSnapshot>({
    serverRevision: snapshot?.revision ?? 0, serverValue: null, onDirtyChange,
    equals: (a) => !searchPlanDraftDirty(a ?? undefined), extract: (next) => ({ revision: next.revision, value: null }),
    reload: () => kuloRest.getSearch(), save: async (_rev, d) => ({ settings: await kuloRest.saveSearchPlan(searchPlanInput(d!)) }),
    onSettingsUpdated: (next) => {
      accept(next);
      setTestError(undefined);
      onRefresh();
    },
  });
  const draft = ed.draft, draftDirty = searchPlanDraftDirty(draft ?? undefined);
  const anyBusy = Boolean(act.busy) || ed.busy, blocked = !connected || disabled || anyBusy;
  useSettingsPending(ed.saving || Boolean(act.busy?.startsWith("toggle:")));
  const resetEd = (next: SearchPlanDraft | null) => {
    ed.setDraft(next);
    ed.setError(null);
    ed.setConflict(false);
  };
  const closeEd = () => resetEd(null);
  const openEd = (plan?: SearchPlanView) => resetEd(searchPlanDraft(plan));
  const mutate = (op: string, work: () => Promise<SearchSnapshot>, onDone?: () => void, onErr?: (m: string, c: unknown) => void) => {
    if (blocked) return;
    runSnap(act, accept, onRefresh, op, work, {
      keep: Boolean(onErr),
      onDone: () => {
        setTestError(undefined);
        onDone?.();
      },
      onErr: onErr ?? ((msg) => {
        act.setError(msg);
        onDone?.();
        void refresh();
      }),
    });
  };
  const save = () => {
    if (!draft || blocked) return;
    if (!draft.name.trim()) return ed.setError(t("请输入方案名称。", "Enter a plan name."));
    void ed.saveDraft(draft);
  };
  const reloadDraft = async () => {
    if (!draft?.original) return;
    const latestSnap = await ed.reloadLatest();
    if (!latestSnap) return;
    const latest = latestSnap.plans.find((p) => p.id === draft.original!.id);
    if (latest) openEd(latest);
    else ed.setError(t("此搜索方案已被移除。", "This search plan has been removed."));
  };
  const test = (plan: SearchPlanView) => {
    const latest = snapshot?.plans.find((i) => i.id === plan.id);
    if (!latest) return;
    mutate(`test:${latest.id}`, async () => (await kuloRest.testSearchPlan(latest.id, latest.revision)).snapshot, undefined, (message, c) => {
      setTestError({ planId: latest.id, ...(is409(c) ? {} : { revision: latest.revision }), message });
      void refresh();
      onRefresh();
    });
  };

  const plans = snapshot?.plans ?? [];
  const { dragAndDropHooks } = useDragAndDrop<SearchPlanView>({
    isDisabled: blocked,
    getItems: (keys) => [...keys].map((k) => ({ [DRAG_TYPE]: String(k), "text/plain": plans.find((p) => p.id === k)?.name ?? String(k) })),
    acceptedDragTypes: [DRAG_TYPE],
    getAllowedDropOperations: () => ["move"],
    onReorder: (e) => {
      const pos = e.target.dropPosition;
      if (pos !== "before" && pos !== "after") return;
      const curIds = plans.map((p) => p.id);
      const ids = reorderedSearchIds(curIds, new Set([...e.keys].map(String)), String(e.target.key), pos);
      if (snapshot && ids.join("\0") !== curIds.join("\0")) mutate("order", () => kuloRest.reorderSearchPlans(ids, snapshot.revision));
    },
    renderDropIndicator: (target) => (
      <DropIndicator target={target} className={({ isDropTarget }) => `h-0.5 rounded-full ${isDropTarget ? "bg-accent" : "bg-transparent"}`} />
    ),
  });
  const rowItems = useMemo(() => (snapshot?.plans ?? []).map((p, i) => ({ ...p, priority: i + 1 })), [snapshot?.plans]);
  const cols: ReadonlyArray<string | readonly [string, string]> = [
    "", [t("优先级", "Priority"), "text-center"], t("方案名称", "Plan name"), t("搜索服务", "Search service"),
    t("状态", "Status"), [t("启用", "Enable"), "text-center"], [t("操作", "Actions"), "text-center"],
  ];

  const toggle = (plan: SearchPlanView, enabled: boolean) => mutate(`toggle:${plan.id}`, () => kuloRest.saveSearchPlan({
    id: plan.id, expectedRevision: plan.revision, name: plan.name, adapter: plan.adapter, baseUrl: plan.baseUrl, enabled,
  }));
  const renderPlan = (plan: SearchPlanView & { priority: number }) => {
    const localErr = testError?.planId === plan.id && (testError.revision === undefined || testError.revision === plan.revision) ? testError.message : undefined;
    const message = localErr ?? plan.failure?.message ?? plan.error;
    const failed = Boolean(message) && plan.enabled;
    const testing = act.busy === `test:${plan.id}`;
    const status = !plan.enabled ? t("已停用", "Disabled") : localErr ? t("测试失败", "Test failed") : stateText(plan.failure?.kind ?? plan.status);
    const free = (plan.adapter === "exa" && !plan.hasCredential) || plan.adapter === "duckduckgo";
    const testAria = `${testing ? t("正在测试", "Testing ") : failed || plan.status === "ready" ? t("重新测试", "Retest ") : t("测试", "Test ")}${plan.name}`;
    const rowBtn = (zh: string, en: string, onPress: () => void, o?: Parameters<typeof actionBtn>[2]) =>
      actionBtn(t(zh, en), onPress, { ariaLabel: t(`${zh}${plan.name}`, `${en} ${plan.name}`), isDisabled: blocked, ...o });
    return (
      <GridListItem id={plan.id} textValue={plan.name} className={`${P}item min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-focus`}>
        <div className={`${P}row`}>
          <Button
            slot="drag" variant="ghost" size="sm" isIconOnly isDisabled={blocked}
            aria-label={t(`调整${plan.name}的优先级`, `Reorder ${plan.name}`)} className="shrink-0 justify-self-center cursor-grab touch-none active:cursor-grabbing"
          >
            <KuloIcon name="grip" size={16} />
          </Button>
          <span className="text-center text-sm tabular-nums text-muted" aria-label={t(`优先级 ${plan.priority}`, `Priority ${plan.priority}`)}>{plan.priority}</span>
          <div className={`${P}name min-w-0`}><span className="kulo-item-title">{plan.name}</span></div>
          <div className={`${P}service text-sm`}>{ADAPTERS[plan.adapter].label}{free && <span className="text-muted"> {t("· 免费", "· Free")}</span>}</div>
          <div className={`${P}status`}>{statusChip(testing ? t("测试中", "Testing") : status, failed ? "danger" : plan.status === "ready" && plan.enabled ? "success" : "default")}</div>
          {srSwitch({
            className: `${P}switch justify-self-center`, label: `${t("启用", "Enable")}${plan.name}`, isSelected: plan.enabled, isDisabled: blocked,
            onChange: (enabled) => toggle(plan, enabled),
          })}
          <div className={`${P}actions flex w-full items-center justify-center gap-1`}>
            {rowBtn("测试", "Test", () => test(plan), { ariaLabel: testAria, isDisabled: !connected || disabled || Boolean(act.busy && !testing), isPending: testing })}
            {rowBtn("编辑", "Edit", () => openEd(plan))}
            {rowBtn("删除", "Delete", () => setRemove(plan))}
          </div>
        </div>
        {message && <div className={`${P}error mt-2 break-words text-xs text-danger`} role={localErr ? "alert" : undefined}>{redactSecrets(message)}</div>}
      </GridListItem>
    );
  };

  return (
    <SettingsSection
      title={t("搜索方案", "Search plans")} className="kulo-search-plans"
      action={
        <div className="flex flex-wrap items-center gap-2">
          {actionBtn(t("刷新", "Refresh"), () => void refresh(), { ariaLabel: t("刷新搜索配置", "Refresh search settings"), isDisabled: !connected || anyBusy, isPending: loading })}
          {!simple && actionBtn(t("添加搜索方案", "Add search plan"), () => openEd(), { variant: "secondary", isDisabled: blocked || !snapshot })}
        </div>
      }
    >
      {loadError && (
        <StatusAlert status="danger" title={t("搜索配置加载失败", "Failed to load search settings")}
          action={actionBtn(t("重新加载", "Reload"), () => void refresh(), { variant: "secondary", isDisabled: blocked || loading })}>
          {loadError}
        </StatusAlert>
      )}
      {act.error && <StatusAlert status="danger" title={t("操作未完成", "Action failed")}>{act.error}</StatusAlert>}
      {loading && !snapshot && loadingRow(t("加载搜索配置…", "Loading search settings…"))}
      {snapshot && (simple ? (
        rowItems.length === 0 ? <p className="kulo-settings-empty">{t("尚未添加搜索方案", "No search plans added")}</p>
          : <SettingsList label={t("搜索方案", "Search plans")}>
            {rowItems.map((plan) => (
              <SwitchRow key={plan.id} label={plan.name} description={stateText(plan.failure?.kind ?? plan.status)}
                isSelected={plan.enabled} isDisabled={blocked} onChange={(enabled) => toggle(plan, enabled)} />
            ))}
          </SettingsList>
      ) : (
        <div className="kulo-search-plan-scroll scrollbar" aria-busy={anyBusy || loading || undefined}>
          <div className={`${P}list`}>
            <div className={`${P}head kulo-table-header`} aria-hidden="true">
              {cols.map((c, i) => <span key={i} className={typeof c === "string" ? undefined : c[1]}>{typeof c === "string" ? c : c[0]}</span>)}
            </div>
            <GridList
              aria-label={t("搜索调用优先级", "Search priority")} items={rowItems} selectionMode="none"
              dragAndDropHooks={dragAndDropHooks} dependencies={[act.busy, ed.busy, connected, disabled, testError]} className="flex min-w-0 flex-col outline-none"
              renderEmptyState={() => <div className="kulo-table-empty-state">{t("尚未添加搜索方案", "No search plans added")}</div>}
            >
              {renderPlan}
            </GridList>
          </div>
        </div>
      ))}
      {act.busy === "order" && <span className="text-xs text-muted" role="status">{t("正在保存优先级…", "Saving priority…")}</span>}
      <AppModal
        open={Boolean(draft)} onClose={closeEd} size="sm" busy={anyBusy} isDirty={draftDirty} confirmDiscardWhenDirty
        title={draft?.original ? t("编辑搜索方案", "Edit search plan") : t("添加搜索方案", "Add search plan")} bodyClassName="kulo-form-stack"
        footer={modalFooter({
          formId: "kulo-search-plan-form", confirmLabel: t("保存", "Save"), busy: anyBusy, pending: ed.saving,
          confirmDisabled: !connected || disabled || Boolean(act.busy) || ed.reloading, onCancel: closeEd,
        })}
      >
        <form id="kulo-search-plan-form" className="kulo-form-stack" inert={anyBusy || undefined} onSubmit={onSubmitForm(save)}>
          {draft && <SearchPlanFields draft={draft} onChange={ed.setDraft} disabled={!connected || disabled} />}
          {ed.error && (
            <StatusAlert status="danger" action={ed.conflict && actionBtn(t("载入最新配置", "Load latest settings"), () => void reloadDraft(), { variant: "secondary", isDisabled: anyBusy })}>
              {ed.error}
            </StatusAlert>
          )}
        </form>
      </AppModal>
      <ConfirmDialog
        open={Boolean(remove)} title={t(`删除“${remove?.name ?? ""}”？`, `Delete “${remove?.name ?? ""}”?`)}
        confirmLabel={t("删除", "Delete")} isPending={act.busy === "delete"}
        onConfirm={() => { if (remove) mutate("delete", () => kuloRest.deleteSearchPlan(remove.id, remove.revision), () => setRemove(undefined)); }}
        onCancel={() => setRemove(undefined)}
      />
    </SettingsSection>
  );
}
