import type { KuloLanguage, KuloSettingsView } from "@kulo/protocol";
import { KuloApiError, kuloRest } from "../../kulo-api";
import { desktopPreferencesBridge, type DesktopPreferencesBridge } from "./desktop-preferences";

type Pres = KuloSettingsView["blocks"]["presentation"];
export interface PresentationLanguageSyncApi {
  getSettings: () => Promise<KuloSettingsView>;
  saveSettingsBlock: (b: "presentation", rev: number, v: Pres["value"]) => Promise<{ settings: KuloSettingsView }>;
}

export async function syncDesktopLocale(
  language: KuloLanguage, bridge: DesktopPreferencesBridge | undefined = desktopPreferencesBridge(),
): Promise<boolean> {
  if (!bridge) return false;
  try {
    await bridge.set({ locale: language });
    return true;
  } catch (err) {
    console.warn("[Kulo] Failed to sync desktop locale:", err);
    return false;
  }
}

export async function syncPresentationLanguage(
  settings: KuloSettingsView | null | undefined, language: KuloLanguage,
  onSettingsUpdated?: (next: KuloSettingsView) => void, api: PresentationLanguageSyncApi = kuloRest,
): Promise<KuloSettingsView | null> {
  void syncDesktopLocale(language);
  const block = settings?.blocks.presentation;
  if (!block || block.value.language === language) return null;
  const save = async (target: Pres) => {
    const res = await api.saveSettingsBlock("presentation", target.revision, { ...target.value, language });
    onSettingsUpdated?.(res.settings);
    return res.settings;
  };
  try {
    try { return await save(block); }
    catch (err) {
      if (!(err instanceof KuloApiError && err.status === 409)) throw err;
      const latest = await api.getSettings();
      if (latest.blocks.presentation.value.language !== language) return await save(latest.blocks.presentation);
      onSettingsUpdated?.(latest);
      return latest;
    }
  } catch (err) {
    console.warn("[Kulo] Failed to sync language:", err);
    return null;
  }
}
