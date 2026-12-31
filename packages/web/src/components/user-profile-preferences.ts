/** Persisted local cache for user display profile (preferred name & cute avatar), synced with Hub presentation settings. */
import { useSyncExternalStore } from "react";
import {
  isAnimalAvatarId, isCatSpriteAppearance, isCustomAvatarUrl, resolveCanonicalAvatarId,
  type AnimalAvatarId, type CatAppearanceId, type CustomAvatarUrl,
} from "./cat-catalog";

export type UserAvatarValue = AnimalAvatarId | CatAppearanceId | CustomAvatarUrl;

export const DEFAULT_USER_AVATAR: UserAvatarValue = "marmot";
export const USER_PROFILE_STORAGE_KEY = "kulo:user-profile";

export interface UserProfilePreferences {
  userName: string;
  userAvatar: UserAvatarValue;
}

export interface UserProfileSnapshot extends UserProfilePreferences {
  error: "read" | "save" | null;
}

export const isUserAvatarValue = (value: unknown): value is UserAvatarValue =>
  isAnimalAvatarId(value) || isCatSpriteAppearance(value) || isCustomAvatarUrl(value);

const DEFAULT_PROFILE: UserProfilePreferences = {
  userName: "",
  userAvatar: DEFAULT_USER_AVATAR,
};
const listeners = new Set<() => void>();
let cached: UserProfileSnapshot | undefined;

function emit(next: UserProfileSnapshot): void {
  cached = next;
  listeners.forEach((fn) => fn());
}

export function parseUserProfilePreferences(raw: unknown): UserProfilePreferences {
  let value = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw) as unknown; } catch { return { ...DEFAULT_PROFILE }; }
  }
  const o = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  const rawName = typeof o.userName === "string" ? o.userName.replace(/[\r\n\0]+/g, " ").trim().slice(0, 80) : "";
  const rawAvatar = typeof o.userAvatar === "string" ? resolveCanonicalAvatarId(o.userAvatar) : o.userAvatar;
  return {
    userName: rawName,
    userAvatar: isUserAvatarValue(rawAvatar) ? rawAvatar : DEFAULT_USER_AVATAR,
  };
}

export function getUserProfilePreferences(): UserProfileSnapshot {
  if (cached) return cached;
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(USER_PROFILE_STORAGE_KEY);
    return (cached = { ...parseUserProfilePreferences(raw), error: null });
  } catch {
    return (cached = { ...DEFAULT_PROFILE, error: "read" });
  }
}

export function saveUserProfilePreferences(patch: Partial<UserProfilePreferences>): boolean {
  const cur = getUserProfilePreferences();
  const nextName = patch.userName !== undefined
    ? patch.userName.replace(/[\r\n\0]+/g, " ").trim().slice(0, 80)
    : cur.userName;
  const nextAvatar = patch.userAvatar !== undefined ? resolveCanonicalAvatarId(patch.userAvatar) : cur.userAvatar;
  if (!isUserAvatarValue(nextAvatar)) throw new TypeError("Invalid user avatar preference");
  const next: UserProfilePreferences = { userName: nextName, userAvatar: nextAvatar };
  try {
    localStorage.setItem(USER_PROFILE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    emit({ ...cur, error: "save" });
    return false;
  }
  emit({ ...next, error: null });
  return true;
}

function onStorage(e: StorageEvent): void {
  if (e.key === USER_PROFILE_STORAGE_KEY || e.key === null) {
    emit({ ...parseUserProfilePreferences(e.key === null ? null : e.newValue), error: null });
  }
}

export function subscribeUserProfilePreferences(fn: () => void): () => void {
  if (!listeners.size && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export const useUserProfilePreferences = (): UserProfileSnapshot =>
  useSyncExternalStore(subscribeUserProfilePreferences, getUserProfilePreferences, getUserProfilePreferences);
