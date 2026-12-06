import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { settingsSaveActivity as act } from "./settings-save-activity";

type Intent = { action: () => void; onCancelled?: () => void };

export function useSettingsNavigation(dirty: boolean, active = true) {
  const saving = useSyncExternalStore(act.subscribe, act.getSnapshot, act.getServerSnapshot);
  const [waiting, setWaiting] = useState<Intent | null>(null);
  const [confirm, setConfirm] = useState<Intent | null>(null);
  const ref = useRef({ waiting, confirm, dirty, active });
  Object.assign(ref.current, { dirty, active });
  const resolve = useCallback((run: boolean) => {
    const cur = ref.current.confirm;
    ref.current.confirm = null;
    setConfirm(null);
    (run ? cur?.action : cur?.onCancelled)?.();
  }, []);
  const navigate = useCallback((action: () => void, onCancelled?: () => void) => {
    ref.current.waiting?.onCancelled?.();
    resolve(false);
    const intent = { action, onCancelled };
    ref.current.waiting = intent;
    setWaiting(intent);
  }, [resolve]);
  useEffect(() => {
    if (!waiting || saving) return;
    const timer = setTimeout(() => {
      if (ref.current.waiting !== waiting || act.getSnapshot()) return;
      ref.current.waiting = null;
      setWaiting(null);
      if (!ref.current.active || !ref.current.dirty) return waiting.action();
      ref.current.confirm = waiting;
      setConfirm(waiting);
    }, 0);
    return () => clearTimeout(timer);
  }, [waiting, saving, dirty, active]);
  return {
    navigate, needsConfirmation: Boolean(confirm), saving,
    cancel: useCallback(() => resolve(false), [resolve]), discard: useCallback(() => resolve(true), [resolve]),
  };
}
