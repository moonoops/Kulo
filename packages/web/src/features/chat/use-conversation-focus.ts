import { useEffect, useState } from "react";

const focused = () => {
  if (typeof document === "undefined" || document.visibilityState !== "visible" || !document.hasFocus()) return false;
  const root = document.getElementById?.("root");
  return !root?.inert && root?.getAttribute("aria-hidden") !== "true";
};

export function useConversationFocus() {
  const [visible, setVisible] = useState(focused);
  useEffect(() => {
    const update = () => setVisible(focused());
    const events: Array<[EventTarget, string]> = [[document, "visibilitychange"], [window, "focus"], [window, "blur"]];
    for (const [target, name] of events) target.addEventListener(name, update);
    // A portal can obscure the chat without blurring the window. Observe only
    // the application root so streaming text never triggers this check.
    const root = document.getElementById?.("root");
    const observer = root && typeof MutationObserver !== "undefined" ? new MutationObserver(update) : undefined;
    if (root) observer?.observe(root, { attributes: true, attributeFilter: ["inert", "aria-hidden"] });
    update();
    return () => {
      observer?.disconnect();
      for (const [target, name] of events) target.removeEventListener(name, update);
    };
  }, []);
  return visible;
}
