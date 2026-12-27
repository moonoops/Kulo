import type { CSSProperties, KeyboardEvent } from "react";
import type { AppearanceCustomization } from "@kulo/protocol";
import { APPEARANCE_PRESETS, type AppearancePresetId } from "../../appearance-presets";
import type { KuloModePreference } from "../../kulo-appearance";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";

interface ColorChoice {
  id: string;
  name: string;
  color: string;
  ink: string;
  secondColor?: string;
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
              "--kulo-swatch-second": item.secondColor,
            } as CSSProperties}
            onKeyDown={(event) => moveSelection(event, i, choices.length)}
            onClick={item.choose}
          >
            {item.secondColor && <span className="kulo-swatch-split" aria-hidden="true" />}
            {item.selected && <KuloIcon name="check" size={14} />}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ThemeColorRow({ mode, preset, customization, onChange }: {
  mode: KuloModePreference;
  preset: AppearancePresetId;
  customization: AppearanceCustomization | null;
  onChange: (preset: AppearancePresetId | "personal", mode: KuloModePreference) => void;
}) {
  const { t } = useI18n();
  const palettes = APPEARANCE_PRESETS.map(({ id, zh, en, light, dark }) => ({ id, name: t(zh, en), light, dark }));
  const all = customization
    ? [...palettes, { id: "personal" as const, name: customization.name, ...customization.palettes }]
    : palettes;
  const active = customization && !customization.useDefaultColors ? "personal" : preset;
  const current = all.find((entry) => entry.id === active) ?? palettes[0]!;
  const choices: ColorChoice[] = [{
    id: "system", name: `${current.name} · ${t("跟随系统", "System")}`,
    color: current.light.surfaceTertiary, secondColor: current.dark.surfaceTertiary, ink: "#fff",
    selected: mode === "system", choose: () => onChange(current.id, "system"),
  }];
  for (const palette of all) {
    for (const tone of ["light", "dark"] as const) {
      const suffix = tone === "light" ? t("浅色", "Light") : t("深色", "Dark");
      choices.push({
        id: `${palette.id}-${tone}`, name: `${palette.name} · ${suffix}`,
        color: palette[tone].surfaceTertiary, ink: palette[tone].foreground,
        selected: current.id === palette.id && mode === tone, choose: () => onChange(palette.id, tone),
      });
    }
  }
  return <AppearanceColorRow label={t("主题", "Theme")} choices={choices} />;
}
