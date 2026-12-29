import { useEffect, useRef, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FormField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAbortSlot, useDirtyEffect, useKeyedAction } from "../../lib/async-hooks";
import { useRegisterShortcutSave } from "../shortcuts/shortcuts";
import { useSettingsPending } from "./settings-save-activity";

export function UserMemoryRow({ connected, onDirtyChange }: {
  connected: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const title = t("用户全局偏好（USER.md）", "Global user preferences (USER.md)");
  const trigger = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [open, setOpen] = useState(false);
  const [base, setBase] = useState<P.WorkspacePreferences>();
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [stale, setStale] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const slot = useAbortSlot();
  const save = useKeyedAction(t("保存用户全局偏好失败。", "Could not save global user preferences."));
  const dirty = open && Boolean(base && draft !== base.text);
  const saving = Boolean(save.busy);
  const canSave = dirty && connected && !saving && !loading && !stale;
  useSettingsPending(saving);
  useDirtyEffect(dirty, onDirtyChange);
  useRegisterShortcutSave(editor, canSave, submit);

  function openEditor() {
    setBase(undefined);
    setDraft("");
    setLoadError("");
    setStale(false);
    save.setError(undefined);
    setOpen(true);
  }
  function load() {
    if (!open || !connected || saving) return;
    setLoading(true);
    setLoadError("");
    void slot.runGuarded(collaborationApi.getPreferences, next => {
      setBase(next);
      setDraft(next.text);
      setStale(false);
      save.setError(undefined);
    }, setLoadError, t("加载用户全局偏好失败。", "Could not load global user preferences."), () => setLoading(false));
  }
  useEffect(() => {
    if (!open || !connected) setLoading(false);
    else if (!base) load();
    return slot.abort;
  }, [open, connected, base, slot]);

  function submit() {
    if (!canSave || !base) return;
    void save.run("save", () => collaborationApi.savePreferences({ revision: base.revision, text: draft }), {
      onSuccess: () => setOpen(false),
      onError: (message, cause) => {
        if (cause instanceof KuloApiError && cause.code === "collaboration_changed") {
          setStale(true);
          save.setError(t("其他窗口已更新用户全局偏好。你的草稿已保留。", "Global user preferences changed elsewhere. Your draft is preserved."));
        } else save.setError(message);
      },
    });
  }

  return (
    <div className="kulo-settings-row kulo-settings-row--toggle">
      <span className="kulo-field-label text-sm font-normal text-foreground">{title}</span>
      <Button ref={trigger} size="sm" variant="secondary" className="justify-self-end" aria-haspopup="dialog"
        aria-label={t("编辑用户全局偏好", "Edit global user preferences")} isDisabled={!connected} onPress={openEditor}>
        {t("编辑", "Edit")}
      </Button>
      <AppModal open={open} title={title} size="lg" dialogOverlay="user-memory" returnFocusTo={trigger} onClose={() => setOpen(false)}
        isDirty={dirty} confirmDiscardWhenDirty busy={saving} dialogClassName="w-full max-w-[720px]" bodyClassName="kulo-form-stack"
        titleAddon={loading && <Spinner size="sm" aria-label={t("加载中", "Loading")} />}
        footer={<>
          <Button slot="close" variant="tertiary" isDisabled={saving}>{t("取消", "Cancel")}</Button>
          <Button variant="primary" isPending={saving} isDisabled={!canSave} onPress={submit}>{t("保存", "Save")}</Button>
        </>}>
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
          <FormField ariaLabel="USER.md" textAreaRef={editor} value={draft} multiline rows={18} maxLength={16_000}
            autoFocus isReadOnly={loading || saving} onChange={(text) => { setDraft(text); if (!stale) save.setError(undefined); }} />
        )}
      </AppModal>
      <ConfirmDialog open={confirm} title={t("放弃草稿并加载最新偏好？", "Discard your draft and reload global user preferences?")}
        status="warning" confirmLabel={t("重新加载", "Reload")} isConfirmDisabled={!connected}
        onConfirm={() => { setConfirm(false); load(); }} onCancel={() => setConfirm(false)}
        onCloseComplete={() => editor.current?.focus()} />
    </div>
  );
}
