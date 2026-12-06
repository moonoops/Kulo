import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Spinner, Switch, TextArea } from "@heroui/react";
import type { PersonalitySnapshot, RecentWorkSnapshot, RelationshipUpdateSettings } from "@kulo/protocol";
import { StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { SettingsList, SettingsNumberField, SettingsSection } from "./settings-layout";
import { actionBtn } from "./settings-shared-utils";

type Change = { field: "enabled"; value: boolean } | { field: "intervalDays"; value: number } | { field: "recentWorkEnabled"; value: boolean };
type Scope = { topicId?: string; enabled?: boolean };
type RelState = { loading: boolean; error?: string; conflict: boolean; savingField: Change["field"] | null };
type RecState = { result: { scope: Scope; snapshot: RecentWorkSnapshot } | null; loading: boolean; error?: string; saveErr?: string; failed: boolean | null };
const isVis = () => document.visibilityState === "visible";
const errMsg = (err: unknown, fb: string) => (err instanceof Error ? err.message : fb);
const retryBtn = (fn: () => unknown, isDisabled?: boolean) => actionBtn(t("重试", "Retry"), () => void fn(), { variant: "secondary", isDisabled });

export function usePersonalityControls(topicId?: string, recentActive = false, recentUpdateKey?: string) {
  useI18n();
  const [snapshot, setSnapshot] = useState<PersonalitySnapshot | null>(null);
  const [schedule, setScheduleState] = useState<RelationshipUpdateSettings>({ enabled: false, intervalDays: 1 });
  const [rel, setRel] = useState<RelState>({ loading: true, conflict: false, savingField: null });
  const [rec, setRec] = useState<RecState>({ result: null, loading: false, failed: null });
  const patchRel = useCallback((p: Partial<RelState>) => setRel((s) => ({ ...s, ...p })), []);
  const patchRec = useCallback((p: Partial<RecState>) => setRec((s) => ({ ...s, ...p })), []);
  const refs = useRef({
    saving: false, failedRel: null as Change | null, alive: true, scope: { topicId } as Scope,
    inFlight: null as Promise<void> | null, req: null as { controller: AbortController; scope: Scope } | null,
    recentActive, upd: { key: recentUpdateKey }, snapshot, schedule,
  });
  const r = refs.current;
  if (r.scope.topicId !== topicId) r.scope = { ...r.scope, topicId };
  if (r.upd.key !== recentUpdateKey) r.upd = { key: recentUpdateKey };
  Object.assign(r, { recentActive, snapshot, schedule });
  const setSched = (next: RelationshipUpdateSettings) => {
    refs.current.schedule = next;
    setScheduleState(next);
  };
  const recent = rec.result?.scope === r.scope ? rec.result.snapshot : null;
  const dirty = Boolean(snapshot?.settings.relationshipUpdate.enabled && schedule.intervalDays !== snapshot.settings.relationshipUpdate.intervalDays);

  const accept = useCallback((next: PersonalitySnapshot, force = false) => {
    const cr = refs.current;
    const cur = cr.snapshot;
    if (cur && next.revision < cur.revision) return;
    if (cr.scope.enabled !== next.settings.recentWorkEnabled) cr.scope = { ...cr.scope, enabled: next.settings.recentWorkEnabled };
    const nextRu = next.settings.relationshipUpdate;
    const curRu = cur?.settings.relationshipUpdate;
    if (force || !curRu || cr.schedule.intervalDays === curRu.intervalDays) {
      setSched(nextRu);
      setRel((s) => (s.conflict ? { ...s, conflict: false } : s));
    } else {
      const draft = { ...cr.schedule, enabled: nextRu.enabled };
      setSched(draft);
      if (cur!.revision !== next.revision && curRu.intervalDays !== nextRu.intervalDays) {
        cr.failedRel = { field: "intervalDays", value: draft.intervalDays };
        patchRel({ conflict: true, error: t("更新间隔已在其他会话修改，当前输入已保留。", "The interval changed in another window. Your input is preserved.") });
      }
    }
    cr.snapshot = next;
    setSnapshot(next);
  }, [patchRel]);

  const refresh = useCallback(async (force = false) => {
    const cr = refs.current;
    try {
      const next = await kuloRest.getPersonality();
      if (!cr.alive) return;
      accept(next, force);
      if (force) cr.failedRel = null;
      if (force || !cr.failedRel) patchRel({ error: undefined });
    } catch (err) {
      if (cr.alive) patchRel({ error: errMsg(err, t("读取个性设置失败", "Failed to load personality settings")) });
    } finally {
      if (cr.alive) setRel((s) => (s.loading ? { ...s, loading: false } : s));
    }
  }, [accept, patchRel]);

  const loadRecent = useCallback((force = false): Promise<void> => {
    const cr = refs.current;
    const { scope, upd } = cr;
    if (!cr.alive || !cr.recentActive || !scope.enabled || !isVis()) return Promise.resolve();
    if (cr.inFlight) return cr.inFlight;
    const controller = new AbortController();
    cr.req = { controller, scope };
    let timedOut = false;
    const timeoutMsg = () => t("读取近期工作超时，请重试。", "Loading recent work timed out. Try again.");
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort();
    }, 8_000);
    patchRec({ loading: true, error: undefined });
    return (cr.inFlight = (async () => {
      const same = () => cr.alive && cr.scope === scope && cr.upd === upd;
      try {
        const next = await (force ? kuloRest.refreshRecentWork(scope.topicId, controller.signal) : kuloRest.getRecentWork(scope.topicId, controller.signal));
        if (timedOut) throw new Error(timeoutMsg());
        if (!controller.signal.aborted && same()) patchRec({ result: { scope, snapshot: next } });
      } catch (err) {
        const aborted = !timedOut && controller.signal.aborted && err instanceof Error && err.name === "AbortError";
        if (!aborted && same()) patchRec({ error: timedOut ? timeoutMsg() : errMsg(err, t("读取近期工作失败", "Failed to load recent work")) });
      } finally {
        window.clearTimeout(timer);
        cr.inFlight = null;
        cr.req = null;
        if (cr.alive) {
          patchRec({ loading: false });
          if ((!timedOut && controller.signal.aborted) || cr.scope !== scope || cr.upd !== upd) void loadRecent();
        }
      }
    })());
  }, [patchRec]);

  useEffect(() => {
    const cr = refs.current;
    cr.alive = true;
    void refresh();
    const onVis = () => {
      if (!isVis()) return cr.req?.controller.abort();
      void refresh();
      void loadRecent();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cr.alive = false;
      cr.req?.controller.abort();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refresh, loadRecent]);
  useEffect(() => { if (recentActive && refs.current.snapshot && isVis()) void refresh(); }, [recentActive, refresh]);
  useEffect(() => {
    const cr = refs.current;
    const on = Boolean(recentActive && snapshot?.settings.recentWorkEnabled);
    if (!on || cr.req?.scope !== cr.scope) cr.req?.controller.abort();
    patchRec({ error: undefined, loading: on && Boolean(cr.inFlight) });
    void loadRecent();
  }, [topicId, recentActive, snapshot?.settings.recentWorkEnabled, loadRecent, patchRec]);
  useEffect(() => { void loadRecent(); }, [recentUpdateKey, loadRecent]);

  const clearOutcome = (isRecent: boolean) => {
    if (isRecent) return patchRec({ failed: null, saveErr: undefined });
    r.failedRel = null;
    patchRel({ conflict: false, error: undefined });
  };
  const commit = async (change: Change, retry = false): Promise<boolean> => {
    const cur = r.snapshot;
    if (!cur || r.saving || (change.field === "intervalDays" && rel.conflict && !retry)) return false;
    if (change.field === "intervalDays" && (!Number.isInteger(change.value) || change.value < 1 || change.value > 365)) {
      r.failedRel = change;
      patchRel({ error: t("更新间隔须为1至365天的整数。", "The interval must be a whole number from 1 to 365 days.") });
      return false;
    }
    const isRecent = change.field === "recentWorkEnabled";
    const ru = cur.settings.relationshipUpdate;
    if ((isRecent ? cur.settings.recentWorkEnabled : ru[change.field]) === change.value) {
      if (!isRecent && (change.field === "intervalDays" || !change.value)) accept(cur, true);
      clearOutcome(isRecent);
      return true;
    }
    r.saving = true;
    patchRel({ savingField: change.field, ...(isRecent ? {} : { error: undefined }) });
    if (isRecent) patchRec({ saveErr: undefined });
    try {
      const next = await kuloRest.savePersonalitySettings({
        expectedRevision: cur.revision, ...cur.settings,
        ...(isRecent ? { recentWorkEnabled: change.value } : { relationshipUpdate: { ...ru, [change.field]: change.value } }),
      });
      accept(next, change.field === "intervalDays" || (change.field === "enabled" && !change.value));
      clearOutcome(isRecent);
      if (isRecent) void loadRecent();
      return true;
    } catch (err) {
      const isConflict = err instanceof KuloApiError && err.status === 409;
      if (isConflict) await refresh();
      const message = errMsg(err, t("保存失败", "Failed to save"));
      if (isRecent) patchRec({ failed: change.value, saveErr: message });
      else {
        r.failedRel = change;
        patchRel({ conflict: isConflict, error: message });
      }
      return false;
    } finally {
      r.saving = false;
      patchRel({ savingField: null });
    }
  };

  return {
    snapshot, schedule, loading: rel.loading, error: rel.error, conflict: rel.conflict, saving: rel.savingField !== null, savingField: rel.savingField,
    dirty, recent, recentLoading: rec.loading, recentError: rec.saveErr ?? rec.error, refresh, setSchedule: setSched,
    loadRecent: async (force = false) => {
      if (!r.alive || !r.recentActive || !isVis()) return;
      if (force) await refresh();
      await loadRecent(force);
    },
    saveSchedule: (value = r.schedule.intervalDays) => commit({ field: "intervalDays", value }),
    setRelationshipEnabled: (value: boolean) => commit({ field: "enabled", value }),
    setRecentEnabled: (value: boolean) => commit({ field: "recentWorkEnabled", value }),
    retryRelationship: () => {
      const f = r.failedRel;
      return f ? commit(f.field === "intervalDays" ? { ...f, value: r.schedule.intervalDays } : f, true) : refresh();
    },
    retryRecent: () => (rec.failed !== null ? commit({ field: "recentWorkEnabled", value: rec.failed }, true) : loadRecent(true)),
    dismissProposal: async () => {
      if (!snapshot?.identityProposal) return;
      await kuloRest.dismissIdentityProposal(snapshot.identityProposal.id);
      await refresh();
    },
    discard: (): void => {
      if (rel.conflict) {
        void refresh(true);
        return;
      }
      if (!snapshot) return;
      setSched(snapshot.settings.relationshipUpdate);
      clearOutcome(false);
    },
    reload: () => refresh(true),
  };
}

export type PersonalityControls = ReturnType<typeof usePersonalityControls>;

export function RelationshipUpdateControls({ controls: c }: { controls: PersonalityControls }) {
  useI18n();
  const { snapshot, schedule, setSchedule, loading, saving, conflict, error } = c;
  const ruOn = snapshot?.settings.relationshipUpdate.enabled ?? false;
  return (
    <div className="kulo-form-stack">
      <SettingsList label={t("自动更新设置", "Auto-update settings")}>
        <SwitchRow
          label={t("自动更新", "Auto-update")} ariaLabel={t("自动更新协作关系", "Automatically update collaboration")} isSelected={ruOn}
          isDisabled={loading || !snapshot} isReadOnly={saving} isPending={c.savingField === "enabled"} onChange={(e) => void c.setRelationshipEnabled(e)}
        />
        {ruOn && (
          <SettingsNumberField
            label={t("更新间隔", "Update interval")} unit={t("天", "days")} value={schedule.intervalDays} minValue={1} maxValue={365} step={1}
            isDisabled={loading} isPending={saving} onChange={(intervalDays) => setSchedule({ ...schedule, intervalDays })} onCommit={(d) => c.saveSchedule(d)}
          />
        )}
      </SettingsList>
      {error && (
        <StatusAlert status={conflict ? "warning" : "danger"} action={
          <div className="flex items-center gap-2">
            {retryBtn(() => (snapshot ? c.retryRelationship() : c.refresh()), saving)}
            {conflict && <Button size="sm" variant="tertiary" isDisabled={saving} onPress={() => void c.reload()}>{t("使用最新值", "Use latest")}</Button>}
          </div>
        }>{error}</StatusAlert>
      )}
      {snapshot?.relationshipStatus.lastError && <StatusAlert status="danger">{snapshot.relationshipStatus.lastError}</StatusAlert>}
    </div>
  );
}

export function RecentWorkPanel({ controls: c }: { controls: PersonalityControls }) {
  useI18n();
  const { snapshot, recent, recentLoading, recentError, loading, saving } = c;
  return (
    <div className="kulo-settings-form gap-4">
      <SettingsSection
        title={t("近期工作", "Recent work")}
        status={c.savingField === "recentWorkEnabled" ? <Spinner size="sm" aria-label={t("正在保存", "Saving")} /> : undefined}
        action={
          <Switch
            aria-label={t("启用近期工作", "Enable recent work")} isSelected={snapshot?.settings.recentWorkEnabled ?? true}
            isDisabled={loading || !snapshot} isReadOnly={saving} onChange={(e) => void c.setRecentEnabled(e)}
          ><Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content></Switch>
        }
      >
        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-4">
          {recentLoading && !recent ? (
            <div className="flex min-h-48 items-center justify-center"><Spinner size="sm" aria-label={t("正在读取近期工作", "Loading recent work")} /></div>
          ) : (
            <TextArea
              aria-label={t("近期工作摘要", "Recent work summary")} readOnly value={recent?.content ?? ""} placeholder={t("暂无近期工作", "No recent work")}
              rows={14} variant="secondary" fullWidth className="scrollbar min-h-72 resize-y text-sm"
            />
          )}
          <div className="flex justify-end">
            <Button
              variant="secondary" isPending={recentLoading}
              isDisabled={saving || !snapshot || !snapshot.settings.recentWorkEnabled} onPress={() => void c.loadRecent(true)}
            >
              {t("立即刷新", "Refresh now")}
            </Button>
          </div>
        </div>
      </SettingsSection>
      {recentError && <StatusAlert status="danger" action={retryBtn(c.retryRecent, saving)}>{recentError}</StatusAlert>}
      {!snapshot && c.error && <StatusAlert status="danger" action={retryBtn(c.refresh)}>{c.error}</StatusAlert>}
    </div>
  );
}
