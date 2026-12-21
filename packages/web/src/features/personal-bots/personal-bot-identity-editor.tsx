import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode } from "react";
import { Button, Input, Label, Popover, TextField, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { errMsg, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { isComposingKeyboardEvent } from "../shortcuts/shortcuts";
import {
  PERSONAL_BOT_ICON_PRESETS,
  PersonalBotAvatar,
  parsePersonalBotPresetIcon,
  personalBotPresetIconUrl,
} from "./personal-bot-avatar";
import { personalBotCatalogItem, personalBotDisplayName } from "./personal-bot-catalog";
import "./personal-bots.css";

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);

export function PersonalBotIconPicker({
  kind,
  name,
  value,
  onChange,
  disabled = false,
  onUploadingChange,
}: {
  kind: P.PersonalExternalAgentKind;
  name?: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const { t } = useI18n();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const catalog = personalBotCatalogItem(kind);
  const cleanValue = value.trim();
  const hasCustomImage = Boolean(cleanValue && !parsePersonalBotPresetIcon(cleanValue));

  const setUploadingState = (next: boolean) => {
    setUploading(next);
    onUploadingChange?.(next);
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (!file) return;
    const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
    if ((mime && !ALLOWED_IMAGE_MIME.has(mime)) || (!mime && !/\.(png|jpe?g|webp|gif)$/i.test(file.name))) {
      setUploadError(t("仅支持 PNG、JPG、WebP 或 GIF 图片。", "Only PNG, JPG, WebP, or GIF images are supported."));
      return;
    }
    if (!file.size || file.size > MAX_AVATAR_BYTES) {
      setUploadError(t("图片大小不能超过 5 MB。", "Image size must be 5 MB or less."));
      return;
    }
    setUploadError(null);
    setUploadingState(true);
    try {
      const uploaded = await kuloRest.uploadFile(file);
      onChange(uploaded.url);
    } catch (err) {
      setUploadError(errMsg(err, "图片上传失败，请重试", "Could not upload image. Please retry"));
    } finally {
      setUploadingState(false);
    }
  };

  return (
    <div className="kulo-personal-bot-icon-picker">
      <div className="kulo-personal-bot-icon-upload-row">
        <PersonalBotAvatar kind={kind} name={name || catalog.name} avatarUrl={cleanValue || undefined} size={36} />
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          hidden
          tabIndex={-1}
          onChange={(e) => void handleFileChange(e)}
        />
        <Button
          size="sm"
          variant="secondary"
          isPending={uploading}
          isDisabled={disabled}
          onPress={() => fileRef.current?.click()}
        >
          <KuloIcon name="image" size={16} />
          {hasCustomImage ? t("更换图片", "Change image") : t("上传图片", "Upload image")}
        </Button>
        {cleanValue && (
          <Button
            size="sm"
            variant="ghost"
            isDisabled={disabled || uploading}
            onPress={() => {
              setUploadError(null);
              onChange("");
            }}
          >
            {t("恢复默认", "Reset")}
          </Button>
        )}
      </div>

      {uploadError && (
        <span role="alert" className="text-xs text-danger">{uploadError}</span>
      )}

      <div className="kulo-personal-bot-icon-grid" role="group" aria-label={t("选择图标", "Choose icon")}>
        <Button
          size="sm"
          isIconOnly
          variant="ghost"
          className="kulo-personal-bot-icon-choice"
          aria-label={t(`默认图标（${catalog.name}）`, `Default icon (${catalog.name})`)}
          aria-pressed={!cleanValue}
          isDisabled={disabled || uploading}
          onPress={() => {
            setUploadError(null);
            onChange("");
          }}
        >
          <PersonalBotAvatar kind={kind} name={catalog.name} size={24} />
        </Button>
        {PERSONAL_BOT_ICON_PRESETS.map((preset) => {
          const iconUrl = personalBotPresetIconUrl(preset.id);
          const selected = cleanValue === iconUrl;
          return (
            <Button
              key={preset.id}
              size="sm"
              isIconOnly
              variant="ghost"
              className="kulo-personal-bot-icon-choice"
              aria-label={t(preset.labelZh, preset.labelEn)}
              aria-pressed={selected}
              isDisabled={disabled || uploading}
              onPress={() => {
                setUploadError(null);
                onChange(iconUrl);
              }}
            >
              <PersonalBotAvatar kind={kind} name={t(preset.labelZh, preset.labelEn)} avatarUrl={iconUrl} size={24} />
            </Button>
          );
        })}
      </div>
    </div>
  );
}

export function PersonalBotIdentityPopover({
  bot,
  connected,
  open,
  onOpenChange,
  onSave,
  placement = "right top",
  trigger,
}: {
  bot: P.PersonalBridgeAccountView;
  connected: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (patch: { displayName?: string; avatarUrl?: string }) => Promise<unknown>;
  placement?: "right top" | "bottom end" | "bottom start";
  trigger: ReactNode;
}) {
  const { t } = useI18n();
  const currentName = personalBotDisplayName(bot);
  const currentAvatar = bot.avatarUrl ?? "";
  const [draftName, setDraftName] = useState(currentName);
  const [draftAvatar, setDraftAvatar] = useState(currentAvatar);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setDraftName(currentName);
    setDraftAvatar(currentAvatar);
    setError(null);
    const frame = requestAnimationFrame(() => {
      nameRef.current?.focus();
      nameRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, bot.accountId, currentName, currentAvatar]);

  const trimmedName = draftName.trim();
  const trimmedAvatar = draftAvatar.trim();
  const dirty = trimmedName !== currentName || trimmedAvatar !== currentAvatar;
  const canSubmit = connected && !busy && !uploading && Boolean(trimmedName) && dirty;

  const handleOpenChange = (next: boolean) => {
    if (!next && (busy || uploading)) return;
    onOpenChange(next);
  };

  const handleSave = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const patch: { displayName?: string; avatarUrl?: string } = {};
      if (trimmedName !== currentName) patch.displayName = trimmedName;
      if (trimmedAvatar !== currentAvatar) patch.avatarUrl = trimmedAvatar;
      await onSave(patch);
      onOpenChange(false);
      toast.success(t("已更新图标和名称", "Updated icon and name"));
    } catch (err) {
      setError(errMsg(err, "保存失败，请重试", "Could not save changes"));
    } finally {
      setBusy(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isComposingKeyboardEvent(e) || composingRef.current) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void handleSave();
    }
  };

  return (
    <Popover isOpen={open} onOpenChange={handleOpenChange}>
      {trigger}
      <Popover.Content placement={placement} className="kulo-personal-bot-identity-popover">
        <Popover.Dialog
          className="kulo-personal-bot-identity-dialog"
          aria-label={t(`设置 ${currentName} 的图标和名称`, `Customize ${currentName} icon and name`)}
        >
          <div className="kulo-form-stack">
            <TextField
              className="kulo-form-field"
              variant="secondary"
              fullWidth
              value={draftName}
              onChange={setDraftName}
              isDisabled={!connected || busy}
            >
              <Label>{t("名称", "Name")}</Label>
              <Input
                ref={nameRef}
                maxLength={80}
                placeholder={personalBotCatalogItem(bot.agentKind).name}
                onKeyDown={handleKeyDown}
                onCompositionStart={() => void (composingRef.current = true)}
                onCompositionEnd={() => void (composingRef.current = false)}
              />
            </TextField>

            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium text-foreground">{t("图标", "Icon")}</span>
              <PersonalBotIconPicker
                kind={bot.agentKind}
                name={trimmedName || currentName}
                value={draftAvatar}
                onChange={setDraftAvatar}
                disabled={!connected || busy}
                onUploadingChange={setUploading}
              />
            </div>

            {error && <StatusAlert status="danger">{error}</StatusAlert>}

            <div className="flex items-center justify-end gap-2">
              <Button
                size="sm"
                variant="tertiary"
                isDisabled={busy || uploading}
                onPress={() => onOpenChange(false)}
              >
                {t("取消", "Cancel")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                isPending={busy}
                isDisabled={!canSubmit}
                onPress={() => void handleSave()}
              >
                {t("保存", "Save")}
              </Button>
            </div>
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
