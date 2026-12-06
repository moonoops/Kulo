import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Spinner, Switch, TextArea } from "@heroui/react";
import type { PersonalitySnapshot, RecentWorkSnapshot, RelationshipUpdateSettings } from "@kulo/protocol";
import { StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useSettingsBlockDraft } from "../../lib/async-hooks";
import { SettingsList, SettingsNumberField, SettingsSection } from "./settings-layout";
import { actionBtn, is409 } from "./settings-shared-utils";

type Change = { field: "enabled"; value: boolean } | { field: "intervalDays"; value: number } | { field: "recentWorkEnabled"; value: boolean };
type Scope = { topicId?: string; enabled?: boolean };
type RecState = { result: { scope: Scope; snapshot: RecentWorkSnapshot } | null; loading: boolean; error?: string; saveErr?: string; failed: boolean | null };
const DEF_SCHED: RelationshipUpdateSettings = { enabled: false, intervalDays: 1 };
const isVis = () => document.visibilityState === "visible";
const errMsg = (err: unknown, fb: string) => (err instanceof Error ? err.message : fb);
const retryBtn = (fn: () => unknown, isDisabled?: boolean) => actionBtn(t("重试", "Retry"), () => void fn(), { variant: "secondary", isDisabled });

export function usePersonalityControls(topicId?: string, recentActive = false, recentUpdateKey?: string) {
  useI18n();
  const [snapshot, setSnapshot] = useState<PersonalitySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingField, setSavingField] = useState<Change["field"] | null>(null);
  const [rec, setRec] = useState<RecState>({ result: null, loading: false, failed: null });
  const patchRec = useCallback((p: Partial<RecState>) => setRec((s) => ({ ...s, ...p })), []);
  const sched = useSettingsBlockDraft<RelationshipUpdateSettings, PersonalitySnapshot>({
    serverRevision: snapshot?.revision ?? 0, serverValue: snapshot?.settings.relationshipUpdate ?? DEF_SCHED,
    equals: (a, b) => a.intervalDays === b.intervalDays, reload: () => kuloRest.getPersonality(),
    extract: (s) => ({ revision: s.revision, value: s.settings.relationshipUpdate }), onSettingsUpdated: setSnapshot,
  });
  const schedule = sched.draft;
  const r = useRef({
    saving: false, failedRel: null as Change | null, alive: true, scope: { topicId } as Scope,
    inFlight: null as Promise<void> | null, req: null as { controller: AbortController; scope: Scope } | null,
    recentActive, upd: { key: recentUpdateKey }, snapshot, schedule,
  }).current;
  if (r.scope.topicId !== topicId) r.scope = { ...r.scope, topicId };
  if (r.upd.key !== recentUpdateKey) r.upd = { key: recentUpdateKey };
  Object.assign(r, { recentActive, snapshot, schedule });
  const setSched = (next: RelationshipUpdateSettings) => {
    r.schedule = next;
    sched.setDraft(next);
  };
  const recent = rec.result?.scope === r.scope ? rec.result.snapshot : null;
  const dirty = Boolean(snapshot?.settings.relationshipUpdate.enabled && schedule.intervalDays !== snapshot.settings.relationshipUpdate.intervalDays);

  const accept = useCallback((next: PersonalitySnapshot, force = false) => {
    const cur = r.snapshot;
    if (cur && next.revision < cur.revision) return;
    if (r.scope.enabled !== next.settings.recentWorkEnabled) r.scope = { ...r.scope, enabled: next.settings.recentWorkEnabled };
    const nextRu = next.settings.relationshipUpdate, curRu = cur?.settings.relationshipUpdate;
    if (force || !curRu || r.schedule.intervalDays === curRu.intervalDays) {
      r.schedule = nextRu;
      sched.syncBase(next.revision, nextRu);
    } else {
      const draft = { ...r.schedule, enabled: nextRu.enabled };
      r.schedule = draft;
      sched.setDraft(draft);
      if (cur!.revision !== next.revision && curRu.intervalDays !== nextRu.intervalDays) {
        r.failedRel = { field: "intervalDays", value: draft.intervalDays };
        sched.setConflict(true);
        sched.setError(t("更新间隔已在其他会话修改，当前输入已保留。", "The interval changed in another window. Your input is preserved."));
      }
    }
    r.snapshot = next;
    setSnapshot(next);
  }, [r, sched.setConflict, sched.setDraft, sched.setError, sched.syncBase]);

  const refresh = useCallback(async (force = false) => {
    try {
      const next = await kuloRest.getPersonality();
      if (!r.alive) return;
      accept(next, force);
      if (force) r.failedRel = null;
      if (force || !r.failedRel) sched.setError(null);
    } catch (err) { if (r.alive) sched.setError(errMsg(err, t("读取个性设置失败", "Failed to load personality settings"))); }
    finally { if (r.alive) setLoading(false); }
  }, [r, accept, sched.setError]);

  const loadRecent = useCallback((force = false): Promise<void> => {
    const { scope, upd } = r;
    if (!r.alive || !r.recentActive || !scope.enabled || !isVis()) return Promise.resolve();
    if (r.inFlight) return r.inFlight;
    const controller = new AbortController();
    r.req = { controller, scope };
    let timedOut = false;
    const timeoutMsg = () => t("读取近期工作超时，请重试。", "Loading recent work timed out. Try again.");
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort();
    }, 8_000);
    patchRec({ loading: true, error: undefined });
    return (r.inFlight = (async () => {
      const same = () => r.alive && r.scope === scope && r.upd === upd;
      try {
        const next = await (force ? kuloRest.refreshRecentWork(scope.topicId, controller.signal) : kuloRest.getRecentWork(scope.topicId, controller.signal));
        if (timedOut) throw new Error(timeoutMsg());
        if (!controller.signal.aborted && same()) patchRec({ result: { scope, snapshot: next } });
      } catch (err) {
        const aborted = !timedOut && controller.signal.aborted && err instanceof Error && err.name === "AbortError";
        if (!aborted && same()) patchRec({ error: timedOut ? timeoutMsg() : errMsg(err, t("读取近期工作失败", "Failed to load recent work")) });
      } finally {
        window.clearTimeout(timer);
        r.inFlight = null;
        r.req = null;
        if (r.alive) {
          patchRec({ loading: false });
          if ((!timedOut && controller.signal.aborted) || r.scope !== scope || r.upd !== upd) void loadRecent();
        }
      }
    })());
  }, [r, patchRec]);

  useEffect(() => {
    r.alive = true;
    void refresh();
    const onVis = () => {
      if (!isVis()) return r.req?.controller.abort();
      void refresh();
      void loadRecent();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      r.alive = false;
      r.req?.controller.abort();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [r, refresh, loadRecent]);
  useEffect(() => { if (recentActive && r.snapshot && isVis()) void refresh(); }, [r, recentActive, refresh]);
  useEffect(() => {
    const on = Boolean(recentActive && snapshot?.settings.recentWorkEnabled);
    if (!on || r.req?.scope !== r.scope) r.req?.controller.abort();
    patchRec({ error: undefined, loading: on && Boolean(r.inFlight) });
    void loadRecent();
  }, [r, topicId, recentActive, snapshot?.settings.recentWorkEnabled, loadRecent, patchRec]);
  useEffect(() => { void loadRecent(); }, [recentUpdateKey, loadRecent]);

  const clearOutcome = (isRecent: boolean) => {
    if (isRecent) return patchRec({ failed: null, saveErr: undefined });
    r.failedRel = null;
    sched.setConflict(false);
    sched.setError(null);
  };
  const commit = async (change: Change, retry = false): Promise<boolean> => {
    const cur = r.snapshot;
    if (!cur || r.saving || (change.field === "intervalDays" && sched.conflict && !retry)) return false;
    if (change.field === "intervalDays" && (!Number.isInteger(change.value) || change.value < 1 || change.value > 365)) {
      r.failedRel = change;
      sched.setError(t("更新间隔须为1至365天的整数。", "The interval must be a whole number from 1 to 365 days."));
      return false;
    }
    const isRecent = change.field === "recentWorkEnabled", ru = cur.settings.relationshipUpdate;
    if ((isRecent ? cur.settings.recentWorkEnabled : ru[change.field]) === change.value) {
      if (!isRecent && (change.field === "intervalDays" || !change.value)) accept(cur, true);
      clearOutcome(isRecent);
      return true;
    }
    r.saving = true;
    setSavingField(change.field);
    if (isRecent) patchRec({ saveErr: undefined });
    else sched.setError(null);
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
      const conflict = is409(err), message = errMsg(err, t("保存失败", "Failed to save"));
      if (conflict) await refresh();
      if (isRecent) patchRec({ failed: change.value, saveErr: message });
      else {
        r.failedRel = change;
        sched.setConflict(conflict);
        sched.setError(message);
      }
      return false;
    } finally {
      r.saving = false;
      setSavingField(null);
    }
  };

  return {
    snapshot, schedule, loading, error: sched.error ?? undefined, conflict: sched.conflict,
    saving: savingField !== null, savingField, dirty, recent, recentLoading: rec.loading,
    recentError: rec.saveErr ?? rec.error, refresh, setSchedule: setSched, reload: () => refresh(true),
    loadRecent: async (force = false) => {
      if (!r.alive || !r.recentActive || !isVis()) return;
      if (force) await refresh();
      await loadRecent(force);
    },
    saveSchedule: (value = r.schedule.intervalDays) => commit({ field: "intervalDays", value }),
    setRelationshipEnabled: (value: boolean) => commit({ field: "enabled", value }),
    setRecentEnabled: (value: boolean) => commit({ field: "recentWorkEnabled", value }),
    retryRelationship: () => (r.failedRel ? commit(r.failedRel.field === "intervalDays" ? { ...r.failedRel, value: r.schedule.intervalDays } : r.failedRel, true) : refresh()),
    retryRecent: () => (rec.failed !== null ? commit({ field: "recentWorkEnabled", value: rec.failed }, true) : loadRecent(true)),
    dismissProposal: async () => {
      if (!snapshot?.identityProposal) return;
      await kuloRest.dismissIdentityProposal(snapshot.identityProposal.id);
      await refresh();
    },
    discard: (): void => {
      if (sched.conflict) return void refresh(true);
      if (!snapshot) return;
      setSched(snapshot.settings.relationshipUpdate);
      clearOutcome(false);
    },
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
          <Switch aria-label={t("启用近期工作", "Enable recent work")} isSelected={snapshot?.settings.recentWorkEnabled ?? true} isDisabled={loading || !snapshot} isReadOnly={saving} onChange={(e) => void c.setRecentEnabled(e)}>
            <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
          </Switch>
        }
      >
        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-4">
          {recentLoading && !recent ? (
            <div className="flex min-h-48 items-center justify-center"><Spinner size="sm" aria-label={t("正在读取近期工作", "Loading recent work")} /></div>
          ) : (
            <TextArea aria-label={t("近期工作摘要", "Recent work summary")} readOnly value={recent?.content ?? ""} placeholder={t("暂无近期工作", "No recent work")} rows={14} variant="secondary" fullWidth className="scrollbar min-h-72 resize-y text-sm" />
          )}
          <div className="flex justify-end">
            <Button variant="secondary" isPending={recentLoading} isDisabled={saving || !snapshot || !snapshot.settings.recentWorkEnabled} onPress={() => void c.loadRecent(true)}>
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
