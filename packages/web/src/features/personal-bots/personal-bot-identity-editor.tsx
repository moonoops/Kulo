import { cloneElement, useState, type ReactElement } from "react";
import { Button, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { AppModal, FormField, StatusAlert } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { useKeyedAction } from "../../lib/async-hooks";
import { WorkspaceAvatarPicker } from "../settings/workspace-avatar";
import {
  PERSONAL_BOT_ICON_PRESETS, PersonalBotAvatar, personalAvatarUrl, personalAvatarValue, personalBotPresetIconUrl,
} from "./personal-bot-avatar";
import { personalBotCatalogItem, personalBotDisplayName } from "./personal-bot-catalog";
import "./personal-bots.css";

export function PersonalBotIconPicker({ kind, name, value, onChange, disabled, settings }: {
  kind: P.PersonalExternalAgentKind;
  name: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  settings?: P.KuloSettingsView;
}) {
  const { t } = useI18n();
  return (
    <div className="flex justify-center">
      <WorkspaceAvatarPicker name={name} size={64} avatar={personalAvatarValue(value)}
        settings={settings} resetLabel={t("恢复默认", "Reset")} disabled={disabled}
        onChange={(avatar) => onChange(personalAvatarUrl(avatar))}
        extraChoices={PERSONAL_BOT_ICON_PRESETS.map((preset) => ({
          id: personalBotPresetIconUrl(preset.id), label: t(preset.labelZh, preset.labelEn),
          preview: <PersonalBotAvatar kind={kind} avatarUrl={personalBotPresetIconUrl(preset.id)} size={60} />,
        }))}>
        <PersonalBotAvatar kind={kind} name={name} avatarUrl={value} size={64} />
      </WorkspaceAvatarPicker>
    </div>
  );
}

interface IdentityProps {
  bot: P.PersonalBridgeAccountView;
  connected: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (patch: { displayName?: string; avatarUrl?: string }) => Promise<unknown>;
}

export function PersonalBotIdentityPopover({ trigger, open, ...props }: IdentityProps & {
  open: boolean;
  placement?: "right top" | "bottom end" | "bottom start";
  trigger: ReactElement<{ onPress?: () => void; "aria-haspopup"?: "dialog" }>;
}) {
  return (
    <>
      {cloneElement(trigger, { onPress: () => props.onOpenChange(true), "aria-haspopup": "dialog" })}
      {open && <PersonalBotIdentityEditor key={props.bot.accountId} {...props} />}
    </>
  );
}

function PersonalBotIdentityEditor({ bot, connected, onOpenChange, onSave }: IdentityProps) {
  const { t } = useI18n();
  const [current] = useState(() => ({ name: personalBotDisplayName(bot), avatar: bot.avatarUrl ?? "" }));
  const [draftName, setDraftName] = useState(current.name);
  const [draftAvatar, setDraftAvatar] = useState(current.avatar);
  const save = useKeyedAction(t("保存失败，请重试", "Could not save changes"));
  const name = draftName.trim();
  const dirty = name !== current.name || draftAvatar !== current.avatar;
  const busy = Boolean(save.busy);
  const canSubmit = connected && !busy && Boolean(name) && dirty;

  function submit() {
    if (!canSubmit) return;
    void save.run("save", () => onSave({
      ...(name !== current.name && { displayName: name }),
      ...(draftAvatar !== current.avatar && { avatarUrl: draftAvatar }),
    }), { onSuccess: () => {
      onOpenChange(false);
      toast.success(t("已更新头像和名称", "Updated avatar and name"));
    } });
  }

  return (
    <AppModal open title={t("Agent 设置", "Agent settings")} size="sm"
      onClose={() => onOpenChange(false)} busy={busy} isDirty={dirty} confirmDiscardWhenDirty
      footer={<>
        <Button variant="ghost" isDisabled={busy} onPress={() => onOpenChange(false)}>{t("取消", "Cancel")}</Button>
        <Button variant="primary" isPending={busy} isDisabled={!canSubmit} onPress={submit}>{t("保存", "Save")}</Button>
      </>}>
      <div className="kulo-form-stack">
        <PersonalBotIconPicker kind={bot.agentKind} name={name || current.name} value={draftAvatar}
          onChange={setDraftAvatar} disabled={!connected || busy} />
        <FormField label={t("名称", "Name")} value={draftName} onChange={setDraftName} autoFocus maxLength={80}
          placeholder={personalBotCatalogItem(bot.agentKind).name} isDisabled={!connected || busy} onEnter={submit} />
        {save.error && <StatusAlert status="danger">{save.error}</StatusAlert>}
      </div>
    </AppModal>
  );
}
