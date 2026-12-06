import { useLayoutEffect, useRef } from "react";

export function createSettingsSaveActivity() {
  const pending = new Set<symbol>();
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => pending.size > 0,
    getServerSnapshot: () => false,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    setPending(key: symbol, active: boolean) {
      const was = pending.size > 0;
      pending[active ? "add" : "delete"](key);
      if (was !== (pending.size > 0)) listeners.forEach((fn) => fn());
    },
  };
}
export const settingsSaveActivity = createSettingsSaveActivity();
export function useSettingsPending(pending: boolean) {
  const key = useRef(Symbol("settings-save"));
  useLayoutEffect(() => {
    settingsSaveActivity.setPending(key.current, pending);
    return () => settingsSaveActivity.setPending(key.current, false);
  }, [pending]);
}
