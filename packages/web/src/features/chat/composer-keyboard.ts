interface ComposerKey { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }

export const isMacComposerPlatform = (platform: string): boolean => /Mac|iPhone|iPad|iPod/i.test(platform);

export function composerEnterAction(e: ComposerKey, platform: string): "send" | "newline" | undefined {
  if (e.key !== "Enter" || e.metaKey) return undefined;
  if (e.shiftKey) return !e.ctrlKey && !e.altKey ? "newline" : undefined;
  if (isMacComposerPlatform(platform) ? e.altKey && !e.ctrlKey : e.ctrlKey && !e.altKey) return "newline";
  return !e.ctrlKey && !e.altKey ? "send" : undefined;
}

export const insertComposerNewline = (text: string, start: number, end: number): { text: string; caret: number } =>
  ({ text: `${text.slice(0, start)}\n${text.slice(end)}`, caret: start + 1 });

export function handleComposerEnter(
  e: ComposerKey & { currentTarget: HTMLTextAreaElement; preventDefault(): void },
  fallbackValue: string,
  onNewline: (text: string) => void,
  onSend: () => void,
): boolean {
  const action = composerEnterAction(e, typeof navigator !== "undefined" ? navigator.platform : "");
  if (!action) return false;
  e.preventDefault();
  if (action === "send") {
    onSend();
    return true;
  }
  const el = e.currentTarget;
  const val = typeof el.value === "string" ? el.value : fallbackValue;
  const next = insertComposerNewline(val, el.selectionStart ?? val.length, el.selectionEnd ?? val.length);
  onNewline(next.text);
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => { if (el.isConnected && el.value === next.text) el.setSelectionRange(next.caret, next.caret); });
  }
  return true;
}
