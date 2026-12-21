import { useRef } from "react";
import { Button, Input, Label, Spinner, TextField } from "@heroui/react";
import type { KuloSettingsView } from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { UserAvatar, UserAvatarPicker } from "../../components/user-avatar";
import { saveUserProfilePreferences, useUserProfilePreferences } from "../../components/user-profile-preferences";
import { kuloRest } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useDirtyEffect, useSettingsBlockDraft } from "../../lib/async-hooks";
import { SettingsList, SettingsSection } from "./settings-layout";
import { useSettingsPending } from "./settings-save-activity";
import { actionBtn } from "./settings-shared-utils";
import "./chat-display-settings.css";

const EMPTY_PRES: KuloSettingsView["blocks"]["presentation"]["value"] = { agentName: "Kulo", workbenchName: "Kulo" };
const conflictMsg = () => t("约定称呼已被其他会话更新，本地修改已保留。", "Preferred name changed in another window. Your draft is preserved.");

export function UserProfileSection({
  settings,
  connected = true,
  onSettingsUpdated,
  onDirtyChange,
  onPreviewNameChange,
}: {
  settings?: KuloSettingsView | null;
  connected?: boolean;
  onSettingsUpdated?: (next: KuloSettingsView) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPreviewNameChange?: (name: string | undefined) => void;
}) {
  useI18n();
  const profile = useUserProfilePreferences();
  const presBlock = settings?.blocks.presentation;
  const serverValue = presBlock?.value ?? EMPTY_PRES;
  const serverRevision = presBlock?.revision ?? 0;

  const pres = useSettingsBlockDraft({
    block: "presentation",
    serverRevision,
    serverValue,
    onSettingsUpdated: (next) => {
      saveUserProfilePreferences({ userName: next.blocks.presentation.value.userName ?? "" });
      onPreviewNameChange?.(undefined);
      onSettingsUpdated?.(next);
    },
    markConflictOnExternalChange: true,
    equals: (a, b) => (a.userName ?? "").trim() === (b.userName ?? "").trim(),
    conflictMessage: conflictMsg(),
    fallbackError: t("保存失败", "Failed to save"),
  });
  const presRef = useRef(pres);
  presRef.current = pres;
  const serverRef = useRef({ value: serverValue, revision: serverRevision });
  serverRef.current = { value: serverValue, revision: serverRevision };
  useSettingsPending(pres.busy);
  useDirtyEffect(pres.dirty, onDirtyChange);

  const saveUserName = async (retry = false) => {
    const cur = presRef.current;
    if (cur.busy || !cur.dirty) return;
    const raw = cur.draft.userName ?? "";
    const trimmed = raw.trim();
    if (trimmed.length > 80 || /[\r\n\0]/.test(trimmed)) {
      cur.setError(t("约定称呼不能超过 80 个字符。", "Preferred name must be 80 characters or fewer."));
      return;
    }
    if (!connected || !settings) {
      saveUserProfilePreferences({ userName: trimmed });
      if (!connected) cur.setError(t("当前未连接到主机，已暂存本地，连接后请重试同步。", "Not connected to Hub. Retry once reconnected."));
      return;
    }
    const latestServer = serverRef.current;
    const stale = cur.conflict || cur.baseRevision !== latestServer.revision;
    if (stale && !retry) {
      cur.setConflict(true);
      return;
    }
    const nextPatch = trimmed ? { userName: trimmed } : { userName: "" };
    if (stale) {
      const latest = await kuloRest.getSettings().catch((e) => {
        cur.setError(e instanceof Error && e.message ? e.message : t("保存失败", "Failed to save"));
        return undefined;
      });
      if (!latest) return;
      const b = latest.blocks.presentation;
      if (trimmed === (b.value.userName ?? "")) {
        cur.syncBase(b.revision, b.value);
        saveUserProfilePreferences({ userName: trimmed });
        onSettingsUpdated?.(latest);
        return;
      }
      await cur.saveDraft({ ...b.value, ...nextPatch }, b.revision);
      return;
    }
    await cur.saveDraft({ ...latestServer.value, ...nextPatch }, latestServer.revision);
  };

  return (
    <SettingsSection title={t("我的资料", "My profile")}>
      <SettingsList label={t("我的资料偏好", "My profile preferences")}>
        <div className="kulo-settings-row">
          <span className="kulo-field-label text-sm text-foreground">{t("我的头像", "My avatar")}</span>
          <div className="kulo-field-control kulo-user-profile-avatar-control">
            <UserAvatar avatar={profile.userAvatar} name={profile.userName || t("我", "Me")} size={40} />
            <UserAvatarPicker
              connected={connected}
              settings={settings}
              onSettingsUpdated={onSettingsUpdated}
              triggerVariant="secondary"
              triggerIsIconOnly={false}
              triggerClassName=""
              triggerAriaLabel={t("更换我的头像", "Change my avatar")}
            >
              {t("更换头像", "Change avatar")}
            </UserAvatarPicker>
          </div>
        </div>
        <TextField
          maxLength={80}
          value={pres.draft.userName ?? ""}
          isReadOnly={pres.busy}
          fullWidth
          className="kulo-settings-row"
          isInvalid={Boolean(pres.error && !pres.conflict)}
          onChange={(userName) => {
            pres.setDraft((c) => ({ ...c, userName }));
            onPreviewNameChange?.(userName);
          }}
        >
          <Label className="kulo-field-label">
            {t("约定称呼", "Preferred name")}
            {pres.busy && <Spinner size="sm" aria-label={t("正在保存", "Saving")} />}
          </Label>
          <Input
            variant="secondary"
            placeholder={t("希望 Kulo 怎么称呼你", "How Kulo should address you")}
            onBlur={() => void saveUserName()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void saveUserName();
              }
            }}
          />
        </TextField>
      </SettingsList>
      {(pres.error || pres.conflict) && (
        <StatusAlert
          status={pres.conflict ? "warning" : "danger"}
          action={
            <div className="flex items-center gap-2">
              {actionBtn(t("重试", "Retry"), () => void saveUserName(true), { variant: "secondary", isDisabled: pres.busy })}
              {pres.conflict && (
                <Button
                  size="sm"
                  variant="tertiary"
                  isDisabled={pres.busy}
                  onPress={() => {
                    onPreviewNameChange?.(undefined);
                    void pres.reloadLatest();
                  }}
                >
                  {t("使用最新值", "Use latest")}
                </Button>
              )}
            </div>
          }
        >
          {pres.error ?? conflictMsg()}
        </StatusAlert>
      )}
    </SettingsSection>
  );
}
