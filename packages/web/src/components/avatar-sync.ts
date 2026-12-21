import {
  isKuloUploadedAvatarUrl,
  MAX_KULO_CUSTOM_AVATARS,
  type KuloSettingsView,
} from "@kulo/protocol";
import { KuloApiError, kuloRest } from "../kulo-api";
import type { CatAppearance } from "./cat-catalog";
import type { UserAvatarValue } from "./user-profile-preferences";

type Pres = KuloSettingsView["blocks"]["presentation"];

export interface PresentationAvatarSyncApi {
  getSettings: () => Promise<KuloSettingsView>;
  saveSettingsBlock: (b: "presentation", rev: number, v: Pres["value"]) => Promise<{ settings: KuloSettingsView }>;
}

export interface PresentationAvatarPatch {
  avatar?: CatAppearance;
  addCustomAvatar?: string;
  removeCustomAvatar?: string;
  userName?: string | null;
  userAvatar?: UserAvatarValue | null;
  addUserCustomAvatar?: string;
  removeUserCustomAvatar?: string;
}

function updateCustomAvatarList(
  existing: readonly string[] | undefined,
  addUrl?: string,
  removeUrl?: string,
): string[] {
  let list = (existing ?? []).filter(isKuloUploadedAvatarUrl);
  if (removeUrl) list = list.filter((url) => url !== removeUrl);
  if (addUrl && isKuloUploadedAvatarUrl(addUrl)) {
    list = [addUrl, ...list.filter((url) => url !== addUrl)].slice(0, MAX_KULO_CUSTOM_AVATARS);
  }
  return list;
}

function buildNextPresentation(current: Pres["value"], patch: PresentationAvatarPatch): Pres["value"] {
  const customAvatars = updateCustomAvatarList(current.customAvatars, patch.addCustomAvatar, patch.removeCustomAvatar);
  let avatar = patch.avatar !== undefined ? patch.avatar : current.avatar;
  if (patch.removeCustomAvatar && avatar === patch.removeCustomAvatar) {
    avatar = "auto";
  }

  const userCustomAvatars = updateCustomAvatarList(
    current.userCustomAvatars,
    patch.addUserCustomAvatar,
    patch.removeUserCustomAvatar,
  );
  let userAvatar = patch.userAvatar !== undefined ? (patch.userAvatar ?? undefined) : current.userAvatar;
  if (patch.removeUserCustomAvatar && userAvatar === patch.removeUserCustomAvatar) {
    userAvatar = undefined;
  }

  const userName = patch.userName !== undefined
    ? (patch.userName?.trim() || undefined)
    : current.userName;

  const hasCustomChange = patch.addCustomAvatar !== undefined || patch.removeCustomAvatar !== undefined || current.customAvatars !== undefined;
  const hasUserCustomChange = patch.addUserCustomAvatar !== undefined || patch.removeUserCustomAvatar !== undefined || current.userCustomAvatars !== undefined;

  return {
    agentName: current.agentName,
    workbenchName: current.workbenchName,
    ...(current.language ? { language: current.language } : {}),
    ...(avatar ? { avatar } : {}),
    ...(hasCustomChange ? { customAvatars } : {}),
    ...(userName !== undefined ? { userName } : patch.userName === null ? { userName: "" } : {}),
    ...(userAvatar !== undefined ? { userAvatar } : patch.userAvatar === null ? { userAvatar: "" } : {}),
    ...(hasUserCustomChange ? { userCustomAvatars } : {}),
  };
}

export async function syncPresentationAvatar(
  settings: KuloSettingsView | null | undefined,
  patch: PresentationAvatarPatch,
  onSettingsUpdated?: (next: KuloSettingsView) => void,
  api: PresentationAvatarSyncApi = kuloRest,
): Promise<KuloSettingsView | null> {
  const block = settings?.blocks.presentation ?? (await api.getSettings()).blocks.presentation;
  const save = async (target: Pres) => {
    const nextValue = buildNextPresentation(target.value, patch);
    const res = await api.saveSettingsBlock("presentation", target.revision, nextValue);
    onSettingsUpdated?.(res.settings);
    return res.settings;
  };
  try {
    return await save(block);
  } catch (err) {
    if (!(err instanceof KuloApiError && err.status === 409)) throw err;
    const latest = await api.getSettings();
    return await save(latest.blocks.presentation);
  }
}
