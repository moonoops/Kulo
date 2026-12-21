import { useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Button, Popover, Tabs } from "@heroui/react";
import { type KuloSettingsView } from "@kulo/protocol";
import { errMsg, kuloRest } from "../kulo-api";
import { useI18n } from "../kulo-i18n";
import { KuloIcon } from "../kulo-icon";
import { syncPresentationAvatar } from "./avatar-sync";
import { CatAvatar } from "./cat-avatar";
import {
  ANIMAL_AVATARS_BY_STYLE, AVATAR_STYLE_TABS, avatarStyleTabFor, CAT_APPEARANCES,
  isCustomAvatarUrl, type AvatarStyleTab, type CatAppearance,
} from "./cat-catalog";
import { saveCatPreferences, useCatPreferences } from "./cat-preferences";
import { StatusAlert } from "./ui-primitives";
import "./cat-picker.css";

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);

export function CatPicker({
  children,
  connected = true,
  settings = null,
  onSettingsUpdated,
}: {
  children: ReactNode;
  connected?: boolean;
  settings?: KuloSettingsView | null;
  onSettingsUpdated?: (next: KuloSettingsView) => void;
}) {
  const { t } = useI18n();
  const preferences = useCatPreferences();
  const fileRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [styleTab, setStyleTab] = useState<AvatarStyleTab>(() => avatarStyleTabFor(preferences.appearance));
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const customAvatars = useMemo(() => {
    const saved = (settings?.blocks.presentation.value.customAvatars ?? []).filter(isCustomAvatarUrl);
    if (isCustomAvatarUrl(preferences.appearance) && !saved.includes(preferences.appearance)) {
      return [preferences.appearance, ...saved];
    }
    return saved;
  }, [settings?.blocks.presentation.value.customAvatars, preferences.appearance]);

  const handleOpenChange = (next: boolean) => {
    if (!next && (uploading || busy)) return;
    if (next) {
      setStyleTab(avatarStyleTabFor(preferences.appearance));
      setActionError(null);
    }
    setOpen(next);
  };

  const choose = (appearance: CatAppearance) => {
    setActionError(null);
    if (!saveCatPreferences({ appearance })) return;
    setOpen(false);
    if (connected && settings) {
      void syncPresentationAvatar(settings, { avatar: appearance }, onSettingsUpdated).catch((err) => {
        console.warn("[Kulo] Failed to sync avatar preference:", err);
      });
    }
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (!file) return;
    const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
    if ((mime && !ALLOWED_IMAGE_MIME.has(mime)) || (!mime && !/\.(png|jpe?g|webp|gif)$/i.test(file.name))) {
      setActionError(t("仅支持 PNG、JPG、WebP 或 GIF 图片。", "Only PNG, JPG, WebP, or GIF images are supported."));
      return;
    }
    if (!file.size || file.size > MAX_AVATAR_BYTES) {
      setActionError(t("图片大小不能超过 5 MB。", "Image size must be 5 MB or less."));
      return;
    }
    setActionError(null);
    setUploading(true);
    try {
      const uploaded = await kuloRest.uploadFile(file);
      if (!isCustomAvatarUrl(uploaded.url)) {
        throw new Error(t("上传返回了无效的图片地址。", "Upload returned an invalid image URL."));
      }
      await syncPresentationAvatar(
        settings,
        { avatar: uploaded.url, addCustomAvatar: uploaded.url },
        onSettingsUpdated,
      );
      if (saveCatPreferences({ appearance: uploaded.url })) setOpen(false);
    } catch (err) {
      setActionError(errMsg(err, "头像上传失败，请重试", "Could not upload avatar. Please retry"));
    } finally {
      setUploading(false);
    }
  };

  const handleRemoveCustom = async (url: string) => {
    if (!connected || busy || uploading) return;
    setActionError(null);
    setBusy(true);
    try {
      const removingActive = preferences.appearance === url;
      await syncPresentationAvatar(
        settings,
        { removeCustomAvatar: url, ...(removingActive ? { avatar: "auto" } : {}) },
        onSettingsUpdated,
      );
      if (removingActive) saveCatPreferences({ appearance: "auto" });
    } catch (err) {
      setActionError(errMsg(err, "删除头像失败，请重试", "Could not remove avatar. Please retry"));
    } finally {
      setBusy(false);
    }
  };

  const items = styleTab === "cat" ? CAT_APPEARANCES : ANIMAL_AVATARS_BY_STYLE[styleTab];

  return (
    <Popover isOpen={open} onOpenChange={handleOpenChange}>
      <Button isIconOnly variant="ghost" className="kulo-cat-picker-trigger" aria-label={t("更换 Kulo 形象", "Change Kulo appearance")}>{children}</Button>
      <Popover.Content placement="bottom start" className="kulo-cat-picker-popover">
        <Popover.Dialog className="kulo-cat-picker-dialog" aria-label={t("Kulo 形象", "Kulo appearance")}>
          <Tabs
            selectedKey={styleTab}
            onSelectionChange={(key) => setStyleTab(String(key) as AvatarStyleTab)}
            className="w-full min-w-0"
          >
            <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
              <Tabs.List className="w-max" aria-label={t("头像风格", "Avatar style")}>
                {AVATAR_STYLE_TABS.map((tab) => (
                  <Tabs.Tab key={tab.id} id={tab.id} className="w-auto shrink-0 whitespace-nowrap">
                    {t(tab.labelZh, tab.labelEn)}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                ))}
              </Tabs.List>
            </Tabs.ListContainer>
          </Tabs>

          {preferences.error && (
            <StatusAlert status="danger">
              {preferences.error === "read"
                ? t("无法读取形象偏好，请检查浏览器存储权限。", "Cannot read appearance preferences. Check browser storage permissions.")
                : t("无法保存形象偏好，请检查浏览器存储权限。", "Cannot save appearance preferences. Check browser storage permissions.")}
            </StatusAlert>
          )}
          {actionError && <StatusAlert status="danger">{actionError}</StatusAlert>}

          <div className="kulo-cat-picker-gallery scrollbar" role="group" aria-label={t("选择形象", "Choose appearance")}>
            {items.map((a) => {
              const selected = preferences.appearance === a.id;
              const label = t(a.labelZh, a.labelEn);
              return (
                <Button
                  key={a.id}
                  size="sm"
                  variant="ghost"
                  className="kulo-cat-picker-choice"
                  aria-label={label}
                  aria-pressed={selected}
                  autoFocus={selected || (styleTab === "cat" && preferences.appearance === "auto" && a.id === "sunglasses")}
                  isDisabled={uploading || busy}
                  onPress={() => choose(a.id)}
                >
                  <CatAvatar appearance={a.id} animated={false} className="kulo-cat-picker-thumbnail" />
                  {selected && <span className="kulo-cat-picker-check"><KuloIcon name="check" size={14} /></span>}
                </Button>
              );
            })}
          </div>

          <div className="kulo-cat-picker-custom">
            {customAvatars.length > 0 && (
              <div className="kulo-cat-picker-custom-list" role="group" aria-label={t("已上传头像", "Uploaded avatars")}>
                {customAvatars.map((url, index) => {
                  const selected = preferences.appearance === url;
                  return (
                    <div key={url} className="kulo-cat-picker-custom-item">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="kulo-cat-picker-choice kulo-cat-picker-choice--custom"
                        aria-label={t(`自定义头像 ${index + 1}`, `Custom avatar ${index + 1}`)}
                        aria-pressed={selected}
                        isDisabled={uploading || busy}
                        onPress={() => choose(url)}
                      >
                        <CatAvatar appearance={url} animated={false} className="kulo-cat-picker-thumbnail kulo-cat-picker-thumbnail--custom" />
                        {selected && <span className="kulo-cat-picker-check"><KuloIcon name="check" size={14} /></span>}
                      </Button>
                      <Button
                        size="sm"
                        isIconOnly
                        variant="ghost"
                        className="kulo-cat-picker-remove"
                        aria-label={t(`删除自定义头像 ${index + 1}`, `Remove custom avatar ${index + 1}`)}
                        isDisabled={!connected || uploading || busy}
                        onPress={() => void handleRemoveCustom(url)}
                      >
                        <KuloIcon name="close" size={12} />
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="kulo-cat-picker-custom-actions">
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
                isDisabled={!connected || busy}
                onPress={() => fileRef.current?.click()}
              >
                <KuloIcon name="image" size={16} />
                {t("上传头像", "Upload avatar")}
              </Button>
            </div>
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
