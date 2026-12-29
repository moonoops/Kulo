import { useMemo, useRef, useState, type RefObject } from "react";
import { Button, Menu, Popover } from "@heroui/react";
import type { EnvNodeDescriptor, KuloSettingsView } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal } from "../../components/ui-primitives";
import { UserAvatar } from "../../components/user-avatar";
import { useUserProfilePreferences } from "../../components/user-profile-preferences";
import { useI18n } from "../../kulo-i18n";
import { pageIcon, pageTitle } from "../settings/settings-pages";
import { useSettingsNavigation } from "../settings/use-settings-navigation";
import { UserProfileFields } from "../settings/user-profile-section";
import { quotaBinding, QuotaPanel } from "./external-agent-quota-popover";
import { icon, navMenuItem } from "./topic-row";
import { useExternalAgentQuotas } from "./use-external-agent-quotas";

interface UserMenuProps {
  settings: KuloSettingsView | null;
  envs: EnvNodeDescriptor[];
  connected: boolean;
  onSettingsUpdated: (settings: KuloSettingsView) => void;
  onPlans: () => void;
}

function UserPopover({ binding, trigger, onProfile, onPlans }: {
  binding: ReturnType<typeof quotaBinding>;
  trigger: RefObject<HTMLButtonElement | null>;
  onProfile: () => void;
  onPlans: () => void;
}) {
  const { t } = useI18n();
  const profile = useUserProfilePreferences();
  const name = profile.userName || t("我", "Me");
  const label = t(`${name}，用户菜单`, `${name}, user menu`);
  const quotaLabel = t("剩余额度", "Remaining quota");
  const [view, setView] = useState<"closed" | "menu" | "quota">("closed");
  const showQuota = view === "quota";
  const quota = useExternalAgentQuotas(showQuota);
  return <Popover isOpen={view !== "closed"} onOpenChange={open => setView(open ? "menu" : "closed")}>
    <Button ref={trigger} variant="ghost" aria-label={label}
      className="kulo-sidebar-user min-w-0 flex-1 justify-start gap-2.5 ps-[calc(var(--kulo-nav-leading)+3px)] pe-2.5">
      <UserAvatar avatar={profile.userAvatar} size={26} />
      <span className="min-w-0 flex-1 truncate text-left font-normal" title={name}>{name}</span>
      {icon("chevron-up", 16, true)}
    </Button>
    <Popover.Content placement="top start" className={showQuota ? "w-[340px] max-w-[calc(100vw-24px)]" : "w-[184px]"}>
      {showQuota && binding ? (
        <Popover.Dialog aria-label={quotaLabel} className="flex flex-col gap-3 outline-none">
          <QuotaPanel {...quota} showDevice={binding.showDevice} />
        </Popover.Dialog>
      ) : (
        <Menu aria-label={label} shouldCloseOnSelect={false} autoFocus="first" className="kulo-navigation-menu" onAction={key => {
          if (key === "quota") return setView("quota");
          setView("closed");
          if (key === "profile") onProfile();
          if (key === "plans") onPlans();
        }}>
          {navMenuItem("profile", t("我的资料", "My profile"), <UserAvatar avatar={profile.userAvatar} size={16} />)}
          {navMenuItem("plans", pageTitle("schedules"), icon(pageIcon("schedules")))}
          {binding && navMenuItem("quota", quotaLabel, icon("gauge", 16, "translate-y-px"))}
        </Menu>
      )}
    </Popover.Content>
  </Popover>;
}

export function SidebarUserMenu({ settings, envs, connected, onSettingsUpdated, onPlans }: UserMenuProps) {
  const { t } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const nav = useSettingsNavigation(dirty, editing);
  const binding = useMemo(() => quotaBinding(settings, envs), [settings, envs]);
  return <>
    <UserPopover key={binding?.key} binding={binding} trigger={trigger} onProfile={() => setEditing(true)} onPlans={onPlans} />
    <AppModal open={editing} title={t("我的资料", "My profile")} size="sm" returnFocusTo={trigger}
      onClose={() => nav.navigate(() => setEditing(false))} bodyClassName="flex flex-col gap-3">
      <UserProfileFields settings={settings} connected={connected} onSettingsUpdated={onSettingsUpdated} onDirtyChange={setDirty} />
    </AppModal>
    <ConfirmDialog open={nav.needsConfirmation} title={t("放弃未保存的修改？", "Discard unsaved changes?")}
      confirmLabel={t("放弃修改", "Discard changes")} cancelLabel={t("继续编辑", "Keep editing")}
      status="warning" onCancel={nav.cancel} onConfirm={nav.discard} />
  </>;
}
