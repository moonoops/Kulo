import { useEffect, useState } from "react";

const focused = () => typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();

export function useConversationFocus() {
  const [visible, setVisible] = useState(focused);
  useEffect(() => {
    const update = () => setVisible(focused());
    const events: Array<[EventTarget, string]> = [[document, "visibilitychange"], [window, "focus"], [window, "blur"]];
    for (const [target, name] of events) target.addEventListener(name, update);
    update();
    return () => { for (const [target, name] of events) target.removeEventListener(name, update); };
  }, []);
  return visible;
}
