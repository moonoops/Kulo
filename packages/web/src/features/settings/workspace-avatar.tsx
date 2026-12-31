import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Button } from "@heroui/react";
import type { KuloSettingsView } from "@kulo/protocol";
import { CatAvatar } from "../../components/cat-avatar";
import { useCatPreferences } from "../../components/cat-preferences";
import {
  isCatAppearance, isCustomAvatarUrl, resolveCanonicalAvatarId, syncAvatarCatalogFromHub, useAvatarCatalog,
} from "../../components/cat-catalog";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { errMsg, kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import "../../components/cat-picker.css";
import "./workspace-avatar.css";

interface AvatarProps {
  avatar?: string;
  agentId?: string;
  name: string;
  size: number;
}

function AgentFallback({ id }: { id: string }) {
  const { appearance } = useCatPreferences();
  return <CatAvatar animated={false} appearance={id === "kulo" ? appearance : "gameboy-bot"} />;
}

export function WorkspaceAvatar({ avatar, agentId, name, size }: AvatarProps) {
  useAvatarCatalog();
  return (
    <span className="kulo-workspace-avatar" style={{ width: size, height: size }} aria-hidden="true">
      {isCatAppearance(avatar)
        ? <CatAvatar animated={false} appearance={avatar} />
        : agentId ? <AgentFallback id={agentId} />
        : Array.from(name.trim())[0]?.toUpperCase() || <KuloIcon name="team" size={Math.round(size / 2)} />}
    </span>
  );
}

interface AvatarPickerProps extends AvatarProps {
  onChange: (avatar: string | undefined) => void;
  disabled?: boolean;
  settings?: KuloSettingsView | null;
  children?: ReactNode;
  resetLabel?: string;
  defaultAvatar?: string;
  extraChoices?: { id: string; label: string; preview: ReactNode }[];
}

// Keep this picker independent of the active Kulo/user avatar. A selection is
// first applied to the parent's draft and only becomes active on its own save.
export function WorkspaceAvatarPicker({
  avatar, agentId, name, size, onChange, disabled, settings, children, resetLabel, defaultAvatar, extraChoices,
}: AvatarPickerProps) {
  const { t } = useI18n();
  const catalog = useAvatarCatalog();
  const fileRef = useRef<HTMLInputElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uploads, setUploads] = useState<string[]>([]);
  const canonicalDefault = defaultAvatar ? resolveCanonicalAvatarId(defaultAvatar) : undefined;
  const custom = [...new Set([avatar, ...uploads, ...settings?.blocks.presentation.value.customAvatars ?? []].filter(isCustomAvatarUrl))];

  useEffect(() => {
    if (open && selected) selectedRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [open, selected, catalog]);

  function start() {
    setError("");
    setSelected(avatar && resolveCanonicalAvatarId(avatar));
    setOpen(true);
    void syncAvatarCatalogFromHub();
  }

  async function upload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (!file || busy || disabled) return;
    if (!(file.type ? /^image\/(png|jpe?g|webp|gif)$/i.test(file.type) : /\.(png|jpe?g|webp|gif)$/i.test(file.name))) {
      return setError(t("仅支持 PNG、JPG、WebP 或 GIF 图片。", "Only PNG, JPG, WebP, or GIF images are supported."));
    }
    if (!file.size || file.size > 5 * 1024 * 1024) {
      return setError(t("请选择 5 MB 以内的图片。", "Choose an image up to 5 MB."));
    }
    setBusy(true);
    setError("");
    try {
      const { url } = await kuloRest.uploadFile(file);
      if (!isCustomAvatarUrl(url)) throw new Error(t("上传返回了无效的图片地址。", "Upload returned an invalid image URL."));
      setUploads((prev) => [url, ...prev]);
      setSelected(url);
    } catch (err) {
      setError(errMsg(err, "头像上传失败，请重试", "Could not upload avatar. Please retry"));
    } finally {
      setBusy(false);
    }
  }

  function choice(id: string, label: string, preview?: ReactNode) {
    return (
      <Button key={id} variant="ghost" size="sm" className="kulo-cat-picker-choice"
        ref={id === selected ? selectedRef : undefined} autoFocus={id === selected}
        aria-label={label} aria-pressed={id === selected} isDisabled={busy}
        onPress={() => { setSelected(id); setError(""); }}>
        {preview ?? <CatAvatar appearance={id} animated={false} className="kulo-cat-picker-thumbnail" />}
        {id === selected && <span className="kulo-cat-picker-check"><KuloIcon name="check" size={14} /></span>}
      </Button>
    );
  }

  return (
    <>
      <Button variant="ghost" isIconOnly className="kulo-cat-picker-trigger relative"
        aria-label={t("更换头像", "Change avatar")} isDisabled={disabled} onPress={start}>
        {children ?? <WorkspaceAvatar avatar={avatar} name={name} size={size} agentId={agentId} />}
        <span className="kulo-cat-picker-check"><KuloIcon name="edit" size={13} /></span>
      </Button>
      {open && (
        <AppModal open size="lg" title={t("选择头像", "Choose avatar")} busy={busy} onClose={() => setOpen(false)}
          footer={<>
            <div className="flex flex-wrap items-center gap-2 me-auto">
              <Button variant="secondary" isPending={busy} isDisabled={busy || disabled}
                onPress={() => fileRef.current?.click()}>{t("上传图片", "Upload image")}</Button>
              {resetLabel && <Button variant="ghost" isDisabled={busy || disabled || (canonicalDefault ? selected === canonicalDefault : !selected)}
                onPress={() => { setSelected(canonicalDefault); setError(""); }}>{resetLabel}</Button>}
            </div>
            <Button variant="ghost" isDisabled={busy} onPress={() => setOpen(false)}>{t("取消", "Cancel")}</Button>
            <Button variant="primary" isDisabled={busy || disabled || (!selected && !resetLabel)}
              onPress={() => { onChange(selected); setOpen(false); }}>{t("确定", "Confirm")}</Button>
          </>}>
          <input type="file" hidden ref={fileRef} accept="image/png,image/jpeg,image/webp,image/gif" onChange={upload} />
          {error && <StatusAlert status="danger">{error}</StatusAlert>}
          <div className="kulo-workspace-avatar-grid scrollbar" role="group" aria-label={t("头像", "Avatars")}>
            {catalog.pickerCats.map((a) => choice(a.id, t(a.labelZh, a.labelEn)))}
            {custom.map((url, i) => choice(url, t(`自定义头像 ${i + 1}`, `Custom avatar ${i + 1}`)))}
            {catalog.avatars.map((a) => choice(a.id, t(a.labelZh, a.labelEn)))}
            {extraChoices?.map((a) => choice(a.id, a.label, a.preview))}
          </div>
        </AppModal>
      )}
    </>
  );
}
