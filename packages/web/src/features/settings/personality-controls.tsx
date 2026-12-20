import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Spinner, TextArea } from "@heroui/react";
import type { PersonalitySnapshot, RecentWorkSnapshot } from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { SettingsSection } from "./settings-layout";
import { actionBtn, is409, srSwitch } from "./settings-shared-utils";

type Scope = { topicId?: string; enabled?: boolean };
type RecState = { result: { scope: Scope; snapshot: RecentWorkSnapshot } | null; loading: boolean; error?: string; saveErr?: string; failed: boolean | null };
const isVis = () => document.visibilityState === "visible";
const errMsg = (err: unknown, fb: string) => (err instanceof Error ? err.message : fb);
const retryBtn = (fn: () => unknown, isDisabled?: boolean) => actionBtn(t("重试", "Retry"), () => void fn(), { variant: "secondary", isDisabled });

export function usePersonalityControls(topicId?: string, recentActive = false, recentUpdateKey?: string) {
  useI18n();
  const [snapshot, setSnapshot] = useState<PersonalitySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [rec, setRec] = useState<RecState>({ result: null, loading: false, failed: null });
  const patchRec = useCallback((p: Partial<RecState>) => setRec((s) => ({ ...s, ...p })), []);
  const r = useRef({
    saving: false, alive: true, scope: { topicId } as Scope,
    inFlight: null as Promise<void> | null, req: null as { controller: AbortController; scope: Scope } | null,
    recentActive, upd: { key: recentUpdateKey }, snapshot,
  }).current;
  if (r.scope.topicId !== topicId) r.scope = { ...r.scope, topicId };
  if (r.upd.key !== recentUpdateKey) r.upd = { key: recentUpdateKey };
  Object.assign(r, { recentActive, snapshot });
  const recent = rec.result?.scope === r.scope ? rec.result.snapshot : null;

  const accept = useCallback((next: PersonalitySnapshot) => {
    const cur = r.snapshot;
    if (cur && next.revision < cur.revision) return;
    if (r.scope.enabled !== next.settings.recentWorkEnabled) r.scope = { ...r.scope, enabled: next.settings.recentWorkEnabled };
    r.snapshot = next;
    setSnapshot(next);
  }, [r]);

  const refresh = useCallback(async () => {
    try {
      const next = await kuloRest.getPersonality();
      if (!r.alive) return;
      accept(next);
      setError(undefined);
    } catch (err) { if (r.alive) setError(errMsg(err, t("读取个性设置失败", "Failed to load personality settings"))); }
    finally { if (r.alive) setLoading(false); }
  }, [r, accept]);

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

  const setRecentEnabled = async (value: boolean): Promise<boolean> => {
    const cur = r.snapshot;
    if (!cur || r.saving) return false;
    patchRec({ failed: null, saveErr: undefined });
    if (cur.settings.recentWorkEnabled === value) return true;
    r.saving = true;
    setSaving(true);
    try {
      const next = await kuloRest.savePersonalitySettings({
        expectedRevision: cur.revision, recentWorkEnabled: value,
        relationshipUpdate: { ...cur.settings.relationshipUpdate, enabled: false },
      });
      accept(next);
      void loadRecent();
      return true;
    } catch (err) {
      if (is409(err)) await refresh();
      patchRec({ failed: value, saveErr: errMsg(err, t("保存失败", "Failed to save")) });
      return false;
    } finally {
      r.saving = false;
      setSaving(false);
    }
  };

  return {
    snapshot, loading, error, saving, recent, recentLoading: rec.loading,
    recentError: rec.saveErr ?? rec.error, refresh, setRecentEnabled,
    loadRecent: async (force = false) => {
      if (!r.alive || !r.recentActive || !isVis()) return;
      if (force) await refresh();
      await loadRecent(force);
    },
    retryRecent: () => rec.failed !== null ? setRecentEnabled(rec.failed) : loadRecent(true),
    dismissProposal: async () => {
      if (!snapshot?.identityProposal) return;
      await kuloRest.dismissIdentityProposal(snapshot.identityProposal.id);
      await refresh();
    },
  };
}

type PersonalityControls = ReturnType<typeof usePersonalityControls>;

export function RecentWorkPanel({ controls: c }: { controls: PersonalityControls }) {
  useI18n();
  const { snapshot, recent, recentLoading, recentError, loading, saving } = c;
  return (
    <div className="kulo-settings-form gap-4">
      <SettingsSection
        title={t("近期工作", "Recent work")}
        status={saving ? <Spinner size="sm" aria-label={t("正在保存", "Saving")} /> : undefined}
        action={srSwitch({ label: t("启用近期工作", "Enable recent work"), isSelected: snapshot?.settings.recentWorkEnabled ?? true, isDisabled: loading || !snapshot, isReadOnly: saving, onChange: (e) => void c.setRecentEnabled(e) })}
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
