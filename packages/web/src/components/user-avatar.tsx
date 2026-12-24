import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Button, Popover } from "@heroui/react";
import { type KuloSettingsView } from "@kulo/protocol";
import { errMsg, kuloRest, ensureMediaSession, resolveAssetUrl } from "../kulo-api";
import { useI18n } from "../kulo-i18n";
import { KuloIcon } from "../kulo-icon";
import { syncPresentationAvatar } from "./avatar-sync";
import { CatAvatar } from "./cat-avatar";
import {
  getAnimalAvatar, isCatSpriteAppearance, isCustomAvatarUrl,
  resolveCanonicalAvatarId, syncAvatarCatalogFromHub, useAvatarCatalog,
} from "./cat-catalog";
import {
  DEFAULT_USER_AVATAR, saveUserProfilePreferences, useUserProfilePreferences,
  type UserAvatarValue,
} from "./user-profile-preferences";
import { StatusAlert } from "./ui-primitives";
import "./cat-picker.css";
import "./user-avatar.css";

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);

export function UserAvatar({
  avatar,
  name,
  size = 32,
  className = "",
}: {
  avatar?: UserAvatarValue;
  name?: string;
  size?: number;
  className?: string;
}) {
  const catalog = useAvatarCatalog();
  const effective = avatar ?? catalog.defaultUserAvatar ?? DEFAULT_USER_AVATAR;
  const animal = getAnimalAvatar(effective);
  const custom = isCustomAvatarUrl(effective);
  const fallbackDefault = getAnimalAvatar(catalog.defaultUserAvatar)?.src ?? `/mascots/animals/${DEFAULT_USER_AVATAR}.webp`;
  const src = animal ? resolveAssetUrl(animal.src) : custom ? resolveAssetUrl(effective) : "";
  const fallbackSrc = animal?.fallbackSrc ? resolveAssetUrl(animal.fallbackSrc) : resolveAssetUrl(fallbackDefault);
  const [loadState, setLoadState] = useState<{ src: string; activeSrc: string; retried: boolean; retryKey: number; failed: boolean }>({
    src,
    activeSrc: src,
    retried: false,
    retryKey: 0,
    failed: false,
  });
  const cur = loadState.src === src ? loadState : { src, activeSrc: src, retried: false, retryKey: 0, failed: false };

  useEffect(() => {
    if (custom && effective.startsWith("/api/uploads/")) {
      void ensureMediaSession().catch(() => undefined);
    }
  }, [custom, effective]);

  if (!animal && !custom && isCatSpriteAppearance(effective)) {
    return (
      <span
        className={`kulo-user-avatar ${className}`.trim()}
        style={{ width: size, height: size }}
        title={name || undefined}
        aria-hidden="true"
      >
        <CatAvatar appearance={effective} animated={false} className="h-full w-full" />
      </span>
    );
  }

  const displaySrc = cur.failed || !cur.activeSrc ? resolveAssetUrl(fallbackDefault) : cur.activeSrc;
  const handleError = () => {
    if (!custom && fallbackSrc && cur.activeSrc !== fallbackSrc) {
      setLoadState({ src, activeSrc: fallbackSrc, retried: true, retryKey: cur.retryKey + 1, failed: false });
      return;
    }
    if (custom && effective.startsWith("/api/uploads/") && !cur.retried) {
      void ensureMediaSession(true)
        .then(() => setLoadState({ src, activeSrc: src, retried: true, retryKey: cur.retryKey + 1, failed: false }))
        .catch(() => setLoadState({ src, activeSrc: src, retried: true, retryKey: cur.retryKey, failed: true }));
      return;
    }
    if (!cur.failed) setLoadState({ src, activeSrc: cur.activeSrc, retried: true, retryKey: cur.retryKey, failed: true });
  };

  return (
    <span
      className={`kulo-user-avatar ${className}`.trim()}
      data-avatar={animal ? animal.id : effective}
      data-avatar-kind={custom ? "custom" : "animal"}
      style={{ width: size, height: size }}
      title={name || undefined}
      aria-hidden="true"
    >
      <img
        key={`${displaySrc}:${cur.retryKey}`}
        src={displaySrc}
        alt=""
        className="kulo-user-avatar-image"
        draggable={false}
        onError={handleError}
      />
    </span>
  );
}

export function UserAvatarPicker({
  children,
  connected = true,
  settings = null,
  onSettingsUpdated,
  placement = "bottom end",
  triggerClassName = "kulo-cat-picker-trigger kulo-user-avatar-picker-trigger",
  triggerAriaLabel,
  triggerVariant = "ghost",
  triggerIsIconOnly = true,
}: {
  children: ReactNode;
  connected?: boolean;
  settings?: KuloSettingsView | null;
  onSettingsUpdated?: (next: KuloSettingsView) => void;
  placement?: "bottom start" | "bottom end" | "right top";
  triggerClassName?: string;
  triggerAriaLabel?: string;
  triggerVariant?: "ghost" | "secondary";
  triggerIsIconOnly?: boolean;
}) {
  const { t } = useI18n();
  const profile = useUserProfilePreferences();
  const catalog = useAvatarCatalog();
  const fileRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (connected) void syncAvatarCatalogFromHub();
  }, [connected]);

  const activeAvatar = resolveCanonicalAvatarId(profile.userAvatar);
  const defaultAvatar = catalog.defaultUserAvatar || DEFAULT_USER_AVATAR;

  const customAvatars = useMemo(() => {
    const saved = (settings?.blocks.presentation.value.userCustomAvatars ?? []).filter(isCustomAvatarUrl);
    if (isCustomAvatarUrl(profile.userAvatar) && !saved.includes(profile.userAvatar)) {
      return [profile.userAvatar, ...saved];
    }
    return saved;
  }, [settings?.blocks.presentation.value.userCustomAvatars, profile.userAvatar]);

  const handleOpenChange = (next: boolean) => {
    if (!next && (uploading || busy)) return;
    if (next) {
      setActionError(null);
      if (connected) void syncAvatarCatalogFromHub();
    }
    setOpen(next);
  };

  const choose = async (nextAvatar: UserAvatarValue) => {
    setActionError(null);
    if (!saveUserProfilePreferences({ userAvatar: nextAvatar })) return;
    setOpen(false);
    if (connected && settings) {
      try {
        await syncPresentationAvatar(settings, { userAvatar: nextAvatar }, onSettingsUpdated);
      } catch (err) {
        setActionError(errMsg(err, "同步头像失败，请重试", "Could not sync avatar. Please retry"));
      }
    }
  };

  const handleReset = async () => {
    await choose(defaultAvatar);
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
        { userAvatar: uploaded.url, addUserCustomAvatar: uploaded.url },
        onSettingsUpdated,
      );
      if (saveUserProfilePreferences({ userAvatar: uploaded.url })) setOpen(false);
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
      const removingActive = profile.userAvatar === url;
      await syncPresentationAvatar(
        settings,
        { removeUserCustomAvatar: url, ...(removingActive ? { userAvatar: defaultAvatar } : {}) },
        onSettingsUpdated,
      );
      if (removingActive) saveUserProfilePreferences({ userAvatar: defaultAvatar });
    } catch (err) {
      setActionError(errMsg(err, "删除头像失败，请重试", "Could not remove avatar. Please retry"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover isOpen={open} onOpenChange={handleOpenChange}>
      <Button
        size={triggerIsIconOnly ? undefined : "sm"}
        isIconOnly={triggerIsIconOnly}
        variant={triggerVariant}
        className={triggerClassName}
        aria-label={triggerAriaLabel ?? t("更换我的头像", "Change my avatar")}
      >
        {children}
      </Button>
      <Popover.Content placement={placement} className="kulo-cat-picker-popover">
        <Popover.Dialog className="kulo-cat-picker-dialog" aria-label={t("选择我的头像", "Choose my avatar")}>
          {profile.error && (
            <StatusAlert status="danger">
              {profile.error === "read"
                ? t("无法读取头像偏好，请检查浏览器存储权限。", "Cannot read avatar preferences.")
                : t("无法保存头像偏好，请检查浏览器存储权限。", "Cannot save avatar preferences.")}
            </StatusAlert>
          )}
          {actionError && <StatusAlert status="danger">{actionError}</StatusAlert>}

          <div className="kulo-cat-picker-gallery scrollbar" role="group" aria-label={t("选择头像", "Choose avatar")}>
            {catalog.avatars.map((a) => {
              const selected = activeAvatar === a.id;
              const label = t(a.labelZh, a.labelEn);
              return (
                <Button
                  key={a.id}
                  size="sm"
                  variant="ghost"
                  className="kulo-cat-picker-choice"
                  aria-label={label}
                  aria-pressed={selected}
                  autoFocus={selected}
                  isDisabled={uploading || busy}
                  onPress={() => void choose(a.id)}
                >
                  <UserAvatar avatar={a.id} size={60} className="kulo-cat-picker-thumbnail" />
                  {selected && <span className="kulo-cat-picker-check"><KuloIcon name="check" size={14} /></span>}
                </Button>
              );
            })}
          </div>

          <div className="kulo-cat-picker-custom">
            {customAvatars.length > 0 && (
              <div className="kulo-cat-picker-custom-list" role="group" aria-label={t("已上传头像", "Uploaded avatars")}>
                {customAvatars.map((url, index) => {
                  const selected = profile.userAvatar === url;
                  return (
                    <div key={url} className="kulo-cat-picker-custom-item">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="kulo-cat-picker-choice kulo-cat-picker-choice--custom"
                        aria-label={t(`自定义头像 ${index + 1}`, `Custom avatar ${index + 1}`)}
                        aria-pressed={selected}
                        isDisabled={uploading || busy}
                        onPress={() => void choose(url)}
                      >
                        <UserAvatar avatar={url} size={52} className="kulo-cat-picker-thumbnail kulo-cat-picker-thumbnail--custom" />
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
            <div className="kulo-user-avatar-picker-footer">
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
              {activeAvatar !== defaultAvatar && (
                <Button
                  size="sm"
                  variant="ghost"
                  isDisabled={uploading || busy}
                  onPress={() => void handleReset()}
                >
                  {t("恢复默认", "Reset")}
                </Button>
              )}
            </div>
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
