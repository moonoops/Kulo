import { useState, type ComponentProps, type ReactNode } from "react";
import { Button, Disclosure } from "@heroui/react";
import type { KuloSettingsView } from "@kulo/protocol";
import { syncPresentationAvatar } from "../../components/avatar-sync";
import { isCatAppearance } from "../../components/cat-catalog";
import { saveCatPreferences, useCatPreferences } from "../../components/cat-preferences";
import { SelectField, StatusAlert, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { CHAT_FONT_SIZE_OPTIONS, useKuloAppearance } from "../../kulo-appearance";
import { LANGUAGE_OPTIONS, translate as t, useI18n, type KuloLanguage } from "../../kulo-i18n";
import { useDirtyEffect, useSettingsBlockDraft } from "../../lib/async-hooks";
import { useChatDisplayPreferences, type ChatDisplayStyle } from "../chat/chat-display-preferences";
import { useNotificationPreferences } from "../notifications/notification-preferences";
import { ThemeColorRow } from "./appearance-color-row";
import { AssistantBubbleColorRow, ChatDisplayPreview, UserBubbleColorRow } from "./chat-bubble-settings";
import { useDesktopPreferences } from "./desktop-preferences";
import { formatDesktopUpdateSummary, useDesktopUpdater } from "./desktop-updater";
import { syncDesktopLocale, syncPresentationLanguage } from "./language-sync";
import { SettingsList, SettingsSection } from "./settings-layout";
import { biOpts } from "./settings-shared-utils";
import { UserProfileFields } from "./user-profile-section";
import { QuietHoursSettings } from "./quiet-hours-settings";

const sw = (label: string, p: Omit<ComponentProps<typeof SwitchRow>, "label" | "ariaLabel">) =>
  <SwitchRow key={label} ariaLabel={label} label={label} {...p} />;
const sel = <T extends string>(label: string, value: T, options: readonly SelectOption<T>[], onChange: (v: T) => void) =>
  <SelectField layout="settings" choice label={label} value={value} options={options} onChange={onChange} />;
const group = (zh: string, en: string, children: ReactNode, extra?: ReactNode) => (
  <SettingsSection title={t(zh, en)}>
    <SettingsList label={t(`${zh}偏好`, `${en} preferences`)}>{children}</SettingsList>
    {extra}
  </SettingsSection>
);
const EMPTY_PRES: KuloSettingsView["blocks"]["presentation"]["value"] = { agentName: "Kulo", workbenchName: "Kulo" };
const CHAT_STYLES: ReadonlyArray<readonly [ChatDisplayStyle, string, string]> = [
  ["bubble", "气泡", "Bubble"],
  ["document", "文档", "Document"],
];
const FONT_LBL = [["小", "Small"], ["中", "Medium"], ["大", "Large"], ["超大", "Extra large"]] as const;

export function AppearanceModule({ settings, connected = true, deliveryScope, onSettingsUpdated, onDirtyChange }: {
  settings?: KuloSettingsView | null; connected?: boolean; deliveryScope?: string;
  onSettingsUpdated?: (next: KuloSettingsView) => void; onDirtyChange?: (dirty: boolean) => void;
} = {}) {
  const {
    mode, resolved, preset, setTheme, chatFontSize, setChatFontSize, customization: cust, resetCustomization, appearanceError,
  } = useKuloAppearance();
  const {
    chatStyle, userBubbleColor, assistantBubbleColor,
    setChatStyle, setUserBubbleColor, setAssistantBubbleColor, error: chatDisplayError,
  } = useChatDisplayPreferences();
  const followsTheme = userBubbleColor === "theme" && (chatStyle === "document" || assistantBubbleColor === "theme");
  const [previewUserName, setPreviewUserName] = useState<string | undefined>();
  const [profileDirty, setProfileDirty] = useState(false);
  const [quietDirty, setQuietDirty] = useState(false);
  useDirtyEffect(profileDirty || quietDirty, onDirtyChange);
  const { language, setLanguage } = useI18n();
  const cat = useCatPreferences();
  const desktop = useDesktopPreferences();
  const updater = useDesktopUpdater();
  const pres = useSettingsBlockDraft({
    block: "presentation",
    serverRevision: settings?.blocks.presentation.revision ?? 0,
    serverValue: settings?.blocks.presentation.value ?? EMPTY_PRES,
    save: async (_rev, val) => ({
      settings: (await syncPresentationLanguage(settings, val.language ?? language, onSettingsUpdated)) ?? settings!,
    }),
  });
  const {
    preferences: np, loading: nl, saving: ns, ready: nr, isDesktop, browserPermission,
    error: ne, setEnabled, setSound, setBadge,
  } = useNotificationPreferences({ desktop });
  const { supported, preferences: dp, loading: dl, saving: ds, error: de, setBackgroundRunning, setAutoUpdate, retry } = desktop;
  const updStatus = updater.status;
  const updBusy = updater.busy || updStatus?.state === "checking" || updStatus?.state === "downloading" || updStatus?.state === "verifying" || updStatus?.state === "applying";
  const updError = updater.actionError ?? (updStatus?.state === "error" ? updStatus.error : undefined);

  const onLang = (next: KuloLanguage) => {
    setLanguage(next);
    if (connected && settings) void pres.saveDraft({ ...settings.blocks.presentation.value, language: next });
    else void syncDesktopLocale(next);
  };
  const setAutoCat = (auto: boolean) => {
    let next = auto ? ("auto" as const) : cat.appearance;
    if (!auto && cat.appearance === "auto") {
      const shown = typeof document === "undefined" ? null
        : document.querySelector(".kulo-agent-profile-avatar[data-appearance]")?.getAttribute("data-appearance");
      next = isCatAppearance(shown) && shown !== "auto" ? shown : "sunglasses";
    }
    if (!saveCatPreferences({ appearance: next })) return;
    if (connected && settings) {
      void syncPresentationAvatar(settings, { avatar: next }, onSettingsUpdated).catch((err) => {
        console.warn("[Kulo] Failed to sync avatar preference:", err);
      });
    }
  };
  const fontOpts = CHAT_FONT_SIZE_OPTIONS.map((o, i) => ({
    value: String(o.value), label: `${t(FONT_LBL[i]![0], FONT_LBL[i]![1])} · ${o.value} px`,
  }));
  const nOff = nl || !nr;
  const agentName = settings?.blocks.presentation.value.agentName ?? "Kulo";

  return (
    <>
      {group("外观", "Appearance", <>
        {sel(t("语言", "Language"), language, LANGUAGE_OPTIONS, onLang)}
        {sel(t("对话字号", "Chat font size"), String(chatFontSize), fontOpts, (v) => setChatFontSize(Number(v)))}
        {sel(t("对话样式", "Chat style"), chatStyle, biOpts(CHAT_STYLES), setChatStyle)}
        <ThemeColorRow mode={mode} resolved={resolved} preset={preset} customization={cust} onChange={setTheme} />
        <Disclosure>
          <Disclosure.Heading>
            <Disclosure.Trigger aria-label={t("气泡配色", "Bubble colors")} className="kulo-settings-list-row w-full cursor-pointer justify-between text-sm font-normal">
              {t("气泡配色", "Bubble colors")}
              <span className="flex items-center gap-2 text-muted">
                {followsTheme ? t("跟随主题", "Follow theme") : t("自定义", "Custom")}
                <Disclosure.Indicator />
              </span>
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Disclosure.Content>
            <Disclosure.Body>
              <UserBubbleColorRow value={userBubbleColor} resolvedTheme={resolved} onChange={setUserBubbleColor} />
              {chatStyle === "bubble" && (
                <AssistantBubbleColorRow value={assistantBubbleColor} resolvedTheme={resolved} onChange={setAssistantBubbleColor} />
              )}
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>
      </>, <>
        <ChatDisplayPreview chatStyle={chatStyle} agentName={agentName} userNameOverride={previewUserName} />
        {appearanceError && <p className="text-sm text-danger" role="alert">{appearanceError}</p>}
        {chatDisplayError && (
          <p className="text-sm text-danger" role="alert">
            {t(`无法${chatDisplayError === "read" ? "读取" : "保存"}对话样式偏好，请检查浏览器存储权限。`,
              `Cannot ${chatDisplayError === "read" ? "read" : "save"} chat style preferences.`)}
          </p>
        )}
      </>)}
      <SettingsSection title={t("我的资料", "My profile")}>
        <UserProfileFields
          settings={settings}
          connected={connected}
          onSettingsUpdated={onSettingsUpdated}
          onDirtyChange={setProfileDirty}
          onPreviewNameChange={setPreviewUserName}
        />
      </SettingsSection>
      {group("Kulo 形象", "Kulo appearance", <>
        {sw(t("自动切换形象", "Automatically switch appearance"), { isSelected: cat.appearance === "auto", onChange: setAutoCat })}
        {sw(t("动态", "Animate"), { isSelected: cat.animated, onChange: (animated) => saveCatPreferences({ animated }) })}
      </>, cat.error && (
        <p className="text-sm text-danger" role="alert">
          {t(`无法${cat.error === "read" ? "读取" : "保存"}形象偏好，请检查浏览器存储权限。`,
            `Cannot ${cat.error === "read" ? "read" : "save"} appearance preferences.`)}
        </p>
      ))}
      {group("通知", "Notifications",
        <>{([
          [t("系统通知", "System notifications"), np.enabled, nOff, nl || ns, setEnabled],
          [t("提示音", "Sound"), np.sound, nOff || !np.enabled, false, setSound],
          [t("应用角标", "App badge"), np.badge, nOff, false, setBadge],
        ] as const).map(([label, isSelected, isDisabled, isPending, set]) => sw(label, {
          isSelected, isDisabled, isReadOnly: ns, isPending: isPending || undefined, onChange: (on) => void set(on),
        }))}
          <QuietHoursSettings key={deliveryScope} connected={connected} onDirtyChange={setQuietDirty} />
        </>,
        <>
          {!isDesktop && np.enabled && browserPermission === "denied" && (
            <StatusAlert status="warning" role="status">
              {t("浏览器已阻止通知权限，请在网站设置中重新允许。", "Notifications blocked in browser site settings.")}
            </StatusAlert>
          )}
          {!isDesktop && ne && <StatusAlert status="danger">{ne}</StatusAlert>}
        </>,
      )}
      {supported && group("桌面客户端", "Desktop app",
        <>
          {sw(t("后台运行", "Run in background"), {
            isSelected: dp?.backgroundRunning ?? false, isDisabled: dl || dp === null,
            isReadOnly: ds, isPending: dl || ds, onChange: (on) => void setBackgroundRunning(on),
          })}
          {sw(t("自动下载更新", "Automatically download updates"), {
            isSelected: dp?.autoUpdate ?? true, isDisabled: dl || dp === null,
            isReadOnly: ds, isPending: dl || ds, onChange: (on) => void setAutoUpdate(on),
          })}
          {updater.supported && updStatus && updStatus.state !== "unconfigured" && (
            <div className="kulo-settings-row">
              <div className="min-w-0">
                <p className="kulo-item-title">{t("软件版本", "Version")}</p>
                <p className="kulo-item-description">{formatDesktopUpdateSummary(updStatus)}</p>
              </div>
              <div className="flex shrink-0 items-center justify-end">
                {updStatus.state === "ready" ? (
                  <Button size="sm" variant="primary" isPending={updBusy} isDisabled={updBusy} onPress={() => void updater.applyAndRestart()}>
                    {t("重启并更新", "Restart & update")}
                  </Button>
                ) : updStatus.state === "available" && updStatus.availableVersion ? (
                  <Button size="sm" variant="secondary" isPending={updBusy} isDisabled={updBusy} onPress={() => void updater.download()}>
                    {t(`下载 v${updStatus.availableVersion}`, `Download v${updStatus.availableVersion}`)}
                  </Button>
                ) : (
                  <Button size="sm" variant="secondary" isPending={updBusy} isDisabled={updBusy} onPress={() => void updater.check()}>
                    {t("检查更新", "Check for updates")}
                  </Button>
                )}
              </div>
            </div>
          )}
        </>,
        <>
          {de && (
            <StatusAlert
              status="danger"
              action={<Button size="sm" variant="tertiary" onPress={() => void retry()}>{t("重试", "Retry")}</Button>}
            >
              {de}
            </StatusAlert>
          )}
          {updError && (
            <StatusAlert status="danger">{updError}</StatusAlert>
          )}
        </>,
      )}
      {cust && (
        <SettingsSection
          title={t("个人外观", "Personal appearance")}
          action={<Button size="sm" variant="ghost" onPress={resetCustomization}>{t("恢复默认", "Restore defaults")}</Button>}
        >
          <div className="flex min-w-0 flex-col gap-2 text-sm">
            <p className="font-medium">{cust.name}</p>
            <p className="text-xs text-muted">{[cust.fonts.ui, cust.fonts.chat, cust.fonts.code].join(" · ")}</p>
          </div>
        </SettingsSection>
      )}
    </>
  );
}
