import { useEffect, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FormField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAbortSlot, useDirtyEffect, useKeyedAction } from "../../lib/async-hooks";
import { SettingsSaveBar, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";

export function UserPreferencesModule({ connected = true, onDirtyChange }: {
  settings: P.KuloSettingsView;
  connected?: boolean;
  onSettingsUpdated: (next: P.KuloSettingsView) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const [base, setBase] = useState<P.WorkspacePreferences>();
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [stale, setStale] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const slot = useAbortSlot();
  const save = useKeyedAction(t("保存用户偏好失败。", "Could not save preferences."));
  const dirty = Boolean(base && draft !== base.text);
  const saving = Boolean(save.busy);
  useSettingsPending(saving);
  useDirtyEffect(dirty, onDirtyChange);

  function sync(next: P.WorkspacePreferences) {
    setBase(next);
    setDraft(next.text);
    setStale(false);
    save.setError(undefined);
  }
  function load() {
    if (!connected || saving) return;
    setLoading(true);
    setLoadError("");
    void slot.runGuarded(collaborationApi.getPreferences, sync, setLoadError,
      t("加载用户偏好失败。", "Could not load preferences."), () => setLoading(false));
  }
  useEffect(() => {
    if (connected && !base) load();
    if (!connected) setLoading(false);
    return slot.abort;
  }, [connected, base, slot]);

  function submit() {
    if (!dirty || !base || !connected || saving || loading || stale) return;
    void save.run("save", () => collaborationApi.savePreferences({ revision: base.revision, text: draft }), {
      onSuccess: sync,
      onError: (message, cause) => {
        if (cause instanceof KuloApiError && cause.code === "collaboration_changed") {
          setStale(true);
          save.setError(t("其他窗口已更新用户偏好。你的草稿已保留。", "Preferences changed elsewhere. Your draft is preserved."));
        } else save.setError(message);
      },
    });
  }

  return (
    <SettingsSection title="USER.md" status={loading && <Spinner size="sm" aria-label={t("加载中", "Loading")} />}>
      {(!connected || loadError || save.error) && (
        <StatusAlert status="danger" action={connected && (loadError || stale) && (
          <Button variant="ghost" size="sm" isDisabled={saving || loading} onPress={() => dirty ? setConfirm(true) : load()}>
            {t("重新加载", "Reload")}
          </Button>
        )}>
          {!connected ? t("连接已断开。", "Disconnected.") : loadError || save.error}
        </StatusAlert>
      )}
      {base && (
        <FormField ariaLabel="USER.md" value={draft} multiline rows={18} maxLength={16_000} isReadOnly={loading || saving}
          onChange={(text) => { setDraft(text); if (!stale) save.setError(undefined); }} />
      )}
      <SettingsSaveBar dirty={dirty} busy={saving || loading} saving={saving} disabled={!connected || loading || stale}
        onDiscard={() => { if (base) setDraft(base.text); if (!stale) save.setError(undefined); }}
        onSave={submit} />
      <ConfirmDialog open={confirm} title={t("放弃草稿并加载最新偏好？", "Discard your draft and reload preferences?")}
        status="warning" confirmLabel={t("重新加载", "Reload")} isConfirmDisabled={!connected}
        onConfirm={() => { setConfirm(false); load(); }} onCancel={() => setConfirm(false)} />
    </SettingsSection>
  );
}
