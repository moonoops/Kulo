import { useCallback, useSyncExternalStore } from "react";
import { normalizeKuloLanguage, type KuloLanguage } from "@kulo/protocol";

export type { KuloLanguage };
export type Translate = (chinese: string, english: string) => string;
export const LANGUAGE_STORAGE_KEY = "kulo:language";
export const LANGUAGE_OPTIONS = [{ value: "zh-CN", label: "中文" }, { value: "en", label: "English" }] as const;
export const parseLanguage = (value: unknown): KuloLanguage => (value === "en" ? "en" : "zh-CN");

const readRaw = (): string | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(LANGUAGE_STORAGE_KEY);
  } catch {
    return null;
  }
};
export const hasStoredLanguage = (): boolean => normalizeKuloLanguage(readRaw()) !== undefined;

let cached: KuloLanguage | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

export function getLanguage(): KuloLanguage {
  return (cached ??= parseLanguage(readRaw()));
}
export function setLanguage(value: KuloLanguage): void {
  cached = parseLanguage(value);
  try {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, cached);
  } catch {
    // ignore storage errors
  }
  notify();
}
function onStorage(event: StorageEvent) {
  if (event.key !== LANGUAGE_STORAGE_KEY && event.key !== null) return;
  cached = parseLanguage(event.key === null ? null : event.newValue);
  notify();
}
function subscribe(fn: () => void) {
  if (!listeners.size && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}
export const translate: Translate = (zh, en) => (getLanguage() === "en" ? en : zh);
export function useI18n() {
  const language = useSyncExternalStore(subscribe, getLanguage, getLanguage);
  const t = useCallback<Translate>((zh, en) => (language === "en" ? en : zh), [language]);
  return { language, locale: language, setLanguage, t };
}
