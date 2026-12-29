import type { CSSProperties, KeyboardEvent } from "react";
import { Radio, RadioGroup } from "@heroui/react";
import type { AppearanceCustomization } from "@kulo/protocol";
import { APPEARANCE_PRESETS, themeBubbles, type AppearancePresetId } from "../../appearance-presets";
import type { KuloModePreference } from "../../kulo-appearance";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";

interface ColorChoice {
  id: string;
  name: string;
  color: string;
  ink: string;
  selected: boolean;
  choose: () => void;
}

function moveSelection(event: KeyboardEvent<HTMLButtonElement>, index: number, count: number) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const next = {
    ArrowRight: (index + 1) % count, ArrowDown: (index + 1) % count,
    ArrowLeft: (index + count - 1) % count, ArrowUp: (index + count - 1) % count,
    Home: 0, End: count - 1,
  }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  const button = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next];
  button?.focus();
  button?.click();
}

export function AppearanceColorRow({ label, choices }: { label: string; choices: ColorChoice[] }) {
  return (
    <div className="kulo-settings-row">
      <span className="kulo-field-label text-sm text-foreground">
        <span className="kulo-appearance-color-label">{label}</span>
        <span className="truncate text-xs text-muted">{choices.find((item) => item.selected)?.name}</span>
      </span>
      <div className="kulo-field-control kulo-bubble-swatch-group" role="radiogroup" aria-label={label}>
        {choices.map((item, i) => (
          <button key={item.id} type="button" role="radio" aria-checked={item.selected}
            aria-label={item.name} title={item.name} tabIndex={item.selected ? 0 : -1}
            className="kulo-bubble-swatch"
            style={{
              "--kulo-swatch-color": item.color, "--kulo-swatch-check": item.ink,
            } as CSSProperties}
            onKeyDown={(event) => moveSelection(event, i, choices.length)}
            onClick={item.choose}
          >
            {item.id === "theme" ? <KuloIcon name="palette" size={16} /> : item.selected && <KuloIcon name="check" size={14} />}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ThemeColorRow({ mode, resolved, preset, customization, onChange }: {
  mode: KuloModePreference;
  resolved: "light" | "dark";
  preset: AppearancePresetId;
  customization: AppearanceCustomization | null;
  onChange: (preset: AppearancePresetId | "personal", mode: KuloModePreference) => void;
}) {
  const { t } = useI18n();
  const modes = [
    { id: "system", icon: "desktop", label: t("跟随系统", "System") },
    { id: "light", icon: "sun", label: t("浅色", "Light") },
    { id: "dark", icon: "moon", label: t("深色", "Dark") },
  ] as const;
  const palettes = APPEARANCE_PRESETS.map(({ id, zh, en, ...colors }) => ({
    id, name: t(zh, en), colors: colors[resolved], bubbles: themeBubbles(id, resolved),
  }));
  const all = customization ? [...palettes, {
    id: "personal" as const, name: customization.name, colors: customization.palettes[resolved],
    bubbles: themeBubbles(preset, resolved, { ...customization, useDefaultColors: false }),
  }] : palettes;
  const active = customization && !customization.useDefaultColors ? "personal" : preset;
  const modeLabel = t("外观模式", "Appearance mode");
  const themeLabel = t("主题", "Theme");
  return (
    <>
      <div className="kulo-settings-row">
        <span className="kulo-field-label text-sm text-foreground">{modeLabel}</span>
        <div className="kulo-field-control kulo-mode-options">
          <RadioGroup aria-label={modeLabel} orientation="horizontal" value={mode} className="kulo-mode-group"
            onChange={(id) => onChange(active, modes.find((choice) => choice.id === id)!.id)}>
            {modes.map(({ id, icon, label }) => (
              <Radio key={id} value={id} className="kulo-mode-option">
                <Radio.Content><KuloIcon name={icon} size={16} />{label}</Radio.Content>
              </Radio>
            ))}
          </RadioGroup>
        </div>
      </div>
      <div className="kulo-settings-row kulo-settings-row--palette">
        <span className="kulo-field-label text-sm text-foreground">{themeLabel}</span>
        <RadioGroup aria-label={themeLabel} orientation="horizontal" value={active} className="kulo-field-control kulo-theme-options"
          onChange={(id) => onChange(all.find((choice) => choice.id === id)!.id, mode)}>
          {all.map(({ id, name, colors, bubbles }) => (
            <Radio key={id} value={id} aria-label={name} className="kulo-theme-option">
              <Radio.Content>
                <span className="kulo-theme-tile" aria-hidden="true" style={{
                  "--rail": colors.surfaceTertiary, "--panel": colors.surface,
                  "--chip": id === "personal" ? customization?.palettes[resolved].accent : "#FF903E",
                  "--mine": bubbles.user.bg, "--theirs": bubbles.assistant.bg,
                } as CSSProperties}><span /></span>
              </Radio.Content>
            </Radio>
          ))}
        </RadioGroup>
      </div>
    </>
  );
}
