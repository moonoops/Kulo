import { useEffect, useState } from "react";
import { listenAll } from "../features/chat/use-content-motion";

export function useComposerAttention(): HTMLTextAreaElement | null {
  const [target, setTarget] = useState<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const accept = (el: EventTarget | null) => setTarget(el instanceof HTMLTextAreaElement && el.hasAttribute("data-kulo-companion-input") && !el.disabled ? el : null);
    accept(document.activeElement);
    return listenAll([
      [document, "focusin", (e) => accept(e.target)],
      [document, "focusout", (e) => accept((e as FocusEvent).relatedTarget)],
    ]);
  }, []);
  return target?.isConnected ? target : null;
}
