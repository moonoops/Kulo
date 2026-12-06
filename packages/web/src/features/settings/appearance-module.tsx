import type { ComponentProps, ReactNode } from "react";
import { Button } from "@heroui/react";
import type { KuloSettingsView } from "@kulo/protocol";
import { isCatAppearance } from "../../components/cat-catalog";
import { saveCatPreferences, useCatPreferences } from "../../components/cat-preferences";
import { SelectField, StatusAlert, SwitchRow, type SelectOption } from "../../components/ui-primitives";
import { CHAT_FONT_SIZE_OPTIONS, useKuloAppearance, type KuloModePreference } from "../../kulo-appearance";
import { LANGUAGE_OPTIONS, translate as t, useI18n, type KuloLanguage } from "../../kulo-i18n";
import { useSettingsBlockDraft } from "../../lib/async-hooks";
import { useNotificationPreferences } from "../notifications/notification-preferences";
import { useDesktopPreferences } from "./desktop-preferences";
import { syncDesktopLocale, syncPresentationLanguage } from "./language-sync";
import { SettingsList, SettingsSection } from "./settings-layout";
import { biOpts } from "./settings-shared-utils";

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
const MODES: ReadonlyArray<readonly [KuloModePreference, string, string]> = [
  ["system", "跟随系统", "System"],
  ["light", "浅色", "Light"],
  ["dark", "深色", "Dark"],
];
const FONT_LBL = [["小", "Small"], ["中", "Medium"], ["大", "Large"], ["超大", "Extra large"]] as const;

export function AppearanceModule({ settings, connected = true, onSettingsUpdated }: {
  settings?: KuloSettingsView | null; connected?: boolean; onSettingsUpdated?: (next: KuloSettingsView) => void;
} = {}) {
  const {
    mode, setMode, chatFontSize, setChatFontSize, customization: cust, resetCustomization, appearanceError,
  } = useKuloAppearance();
  const { language, setLanguage } = useI18n();
  const cat = useCatPreferences();
  const desktop = useDesktopPreferences();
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
  const { supported, preferences: dp, loading: dl, saving: ds, error: de, setBackgroundRunning, retry } = desktop;

  const onLang = (next: KuloLanguage) => {
    setLanguage(next);
    if (connected && settings) void pres.saveDraft({ ...settings.blocks.presentation.value, language: next });
    else void syncDesktopLocale(next);
  };
  const setAutoCat = (auto: boolean) => {
    if (auto || cat.appearance !== "auto") return saveCatPreferences({ appearance: auto ? "auto" : cat.appearance });
    const shown = typeof document === "undefined" ? null
      : document.querySelector(".kulo-agent-profile-avatar[data-appearance]")?.getAttribute("data-appearance");
    saveCatPreferences({ appearance: isCatAppearance(shown) && shown !== "auto" ? shown : "sunglasses" });
  };
  const fontOpts = CHAT_FONT_SIZE_OPTIONS.map((o, i) => ({
    value: String(o.value), label: `${t(FONT_LBL[i]![0], FONT_LBL[i]![1])} · ${o.value} px`,
  }));
  const nOff = nl || !nr;

  return (
    <>
      {group("外观", "Appearance", <>
        {sel(t("明暗模式", "Theme"), mode, biOpts(MODES), setMode)}
        {sel(t("语言", "Language"), language, LANGUAGE_OPTIONS, onLang)}
        {sel(t("对话字号", "Chat font size"), String(chatFontSize), fontOpts, (v) => setChatFontSize(Number(v)))}
      </>)}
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
        ([
          [t("系统通知", "System notifications"), np.enabled, nOff, nl || ns, setEnabled],
          [t("提示音", "Sound"), np.sound, nOff || !np.enabled, false, setSound],
          [t("应用角标", "App badge"), np.badge, nOff, false, setBadge],
        ] as const).map(([label, isSelected, isDisabled, isPending, set]) => sw(label, {
          isSelected, isDisabled, isReadOnly: ns, isPending: isPending || undefined, onChange: (on) => void set(on),
        })),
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
        sw(t("后台运行", "Run in background"), {
          isSelected: dp?.backgroundRunning ?? false, isDisabled: dl || dp === null,
          isReadOnly: ds, isPending: dl || ds, onChange: (on) => void setBackgroundRunning(on),
        }),
        de && (
          <StatusAlert
            status="danger"
            action={<Button size="sm" variant="tertiary" onPress={() => void retry()}>{t("重试", "Retry")}</Button>}
          >
            {de}
          </StatusAlert>
        ),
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
      {appearanceError && <p className="text-sm text-danger" role="alert">{appearanceError}</p>}
    </>
  );
}
