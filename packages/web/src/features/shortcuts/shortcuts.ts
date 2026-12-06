import { createContext, createElement, useContext, useEffect, useRef, type ReactNode, type RefObject } from "react";

export const APP_SHORTCUT_COMMANDS = [
  "new-topic", "open-settings", "search-conversations", "find-in-conversation",
  "toggle-left-panel", "toggle-right-panel", "open-main-chat", "stop-generation", "copy-last-reply", "save-active",
] as const;
export type AppShortcutCommand = (typeof APP_SHORTCUT_COMMANDS)[number];

export interface ShortcutKeyLike {
  key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean;
  defaultPrevented?: boolean; isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean };
}

const PRIMARY_KEY_MAP: Record<string, AppShortcutCommand> = { k: "search-conversations", f: "find-in-conversation", s: "save-active" };
const OVERLAY_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="popover"], .react-aria-Popover';
const NON_TEXT_INPUTS = new Set(["button", "checkbox", "radio", "submit", "reset"]);

export const isMacShortcutPlatform = (platform: string) => /Mac|iPhone|iPad|iPod/i.test(platform);
export const isComposingKeyboardEvent = (event: Pick<ShortcutKeyLike, "isComposing" | "keyCode" | "nativeEvent">) =>
  Boolean(event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229);

export function resolveKeyboardShortcut(event: ShortcutKeyLike, options: { platform: string; desktopManaged: boolean }): AppShortcutCommand | "escape-layer" | undefined {
  if (event.defaultPrevented || isComposingKeyboardEvent(event)) return undefined;
  if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) return "escape-layer";
  if (options.desktopManaged) return undefined;
  const primary = isMacShortcutPlatform(options.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary || event.altKey) return undefined;
  const key = event.key.toLowerCase();
  const isBackslash = event.code === "Backslash" || event.key === "\\" || event.key === "|";
  if (!event.shiftKey) return isBackslash ? "toggle-left-panel" : event.code === "Period" || event.key === "." ? "stop-generation" : PRIMARY_KEY_MAP[key];
  return isBackslash ? "toggle-right-panel" : key === "c" ? "copy-last-reply" : undefined;
}

export function isElementHiddenOrInert(element: Element): boolean {
  if (element.closest('[inert], [data-inert="true"], [hidden], [aria-hidden="true"]')) return true;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return true;
  }
  return false;
}

export function hasBlockingOverlay(doc: Document | null | undefined = typeof document === "undefined" ? null : document, options?: { allowSelector?: string }): boolean {
  if (!doc) return false;
  for (const node of doc.querySelectorAll(OVERLAY_SELECTOR)) {
    if (isElementHiddenOrInert(node)) continue;
    if (options?.allowSelector && (node.matches(options.allowSelector) || node.closest(options.allowSelector))) continue;
    return true;
  }
  return false;
}

export function isEditableKeyboardTarget(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement) return !target.readOnly && !target.disabled && !NON_TEXT_INPUTS.has(target.type);
  const role = target.getAttribute("role");
  return role === "textbox" || role === "combobox";
}

export function hasNonEmptyTextSelection(
  win: Window | null | undefined = typeof window === "undefined" ? null : window,
  doc: Document | null | undefined = typeof document === "undefined" ? null : document,
): boolean {
  const active = doc?.activeElement;
  if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && typeof active.selectionStart === "number" && typeof active.selectionEnd === "number" && active.selectionEnd > active.selectionStart) return true;
  return (win?.getSelection?.()?.toString() ?? "").trim().length > 0;
}

type ShortcutSaveEntry = { id: number; isActive(): boolean; save(): void };
type ShortcutSaveRegistry = { register(entry: ShortcutSaveEntry): () => void; trigger(): boolean };
const ShortcutSaveContext = createContext<ShortcutSaveRegistry>({ register: () => () => {}, trigger: () => false });

export function ShortcutSaveProvider({ children }: { children: ReactNode }) {
  const entriesRef = useRef<ShortcutSaveEntry[]>([]);
  const registryRef = useRef<ShortcutSaveRegistry | null>(null);
  if (!registryRef.current) {
    registryRef.current = {
      register(entry) {
        entriesRef.current = [...entriesRef.current.filter((item) => item.id !== entry.id), entry];
        return () => { entriesRef.current = entriesRef.current.filter((item) => item.id !== entry.id); };
      },
      trigger() {
        for (let i = entriesRef.current.length - 1; i >= 0; i--) {
          const entry = entriesRef.current[i]!;
          if (entry.isActive()) {
            entry.save();
            return true;
          }
        }
        return false;
      },
    };
  }
  return createElement(ShortcutSaveContext.Provider, { value: registryRef.current }, children);
}

let nextSaveEntryId = 1;
export function useRegisterShortcutSave(containerRef: RefObject<HTMLElement | null>, enabled: boolean, onSave: () => void): void {
  const registry = useContext(ShortcutSaveContext);
  const idRef = useRef(0);
  if (!idRef.current) idRef.current = nextSaveEntryId++;
  const latestRef = useRef({ enabled, onSave });
  latestRef.current = { enabled, onSave };
  useEffect(() => registry.register({
    id: idRef.current,
    isActive: () => Boolean(latestRef.current.enabled && containerRef.current && !isElementHiddenOrInert(containerRef.current)),
    save: () => latestRef.current.onSave(),
  }), [registry, containerRef]);
}

export const useShortcutSaveTrigger = (): (() => boolean) => useContext(ShortcutSaveContext).trigger;
