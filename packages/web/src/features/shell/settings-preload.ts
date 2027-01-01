import type { SettingsModuleId } from "../settings/settings-helpers";
import { preloadableLazy } from "../../lib/preloadable-lazy";

type SettingsBoardModule = typeof import("../../kulo-settings");

let boardModule: SettingsBoardModule | null = null;
let boardPromise: Promise<SettingsBoardModule> | null = null;

function loadSettingsBoardModule(): Promise<SettingsBoardModule> {
  if (boardModule) return Promise.resolve(boardModule);
  if (!boardPromise) {
    boardPromise = import("../../kulo-settings").then((mod) => {
      boardModule = mod;
      return mod;
    }, (err) => {
      boardPromise = null;
      throw err;
    });
  }
  return boardPromise;
}

export const KuloSettingsBoard = preloadableLazy(() =>
  loadSettingsBoardModule().then((mod) => ({ default: mod.KuloSettingsBoard })),
);
export const KuloSettingsRail = preloadableLazy(() =>
  import("../settings/settings-rail").then((mod) => ({ default: mod.KuloSettingsRail })),
);

export function isSettingsViewReady(module: SettingsModuleId = "appearance", includeRail = false): boolean {
  if (!KuloSettingsBoard.isReady() || !boardModule?.isSettingsModuleReady(module)) return false;
  return !includeRail || KuloSettingsRail.isReady();
}

export function preloadSettingsView(module: SettingsModuleId = "appearance", includeRail = false): Promise<void> {
  const tasks: Promise<unknown>[] = [
    KuloSettingsBoard.preload(),
    loadSettingsBoardModule().then((mod) => mod.preloadSettingsModule(module)).catch(() => undefined),
  ];
  if (includeRail) tasks.push(KuloSettingsRail.preload());
  return Promise.all(tasks).then(() => undefined);
}
