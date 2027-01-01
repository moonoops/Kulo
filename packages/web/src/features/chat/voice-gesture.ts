import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

export type VoiceGestureMode = "idle" | "pressing" | "holding" | "locked";

export const VOICE_HOLD_THRESHOLD_MS = 260;
export const VOICE_CHARGE_GRACE_MS = 70;
export const VOICE_MIN_HOLD_SECONDS = 1.0;
export const VOICE_CHARGE_RING_RADIUS = 19.5;
export const VOICE_CHARGE_RING_CIRC = 2 * Math.PI * VOICE_CHARGE_RING_RADIUS;

const CANCEL_ENTER = 0.85;
const CANCEL_EXIT = 0.62;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

export interface VoiceDragCancelMetrics {
  progress: number;
  pLeft: number;
  pUp: number;
  armed: boolean;
  showUpFloat: boolean;
  dampedX: number;
  dampedY: number;
}

export function computeVoiceDragCancel(input: {
  dx: number;
  dy: number;
  composerWidth: number;
  overCancelTarget: boolean;
  prevArmed: boolean;
}): VoiceDragCancelMetrics {
  const { dx, dy, composerWidth, overCancelTarget, prevArmed } = input;
  const leftDist = Math.min(112, Math.max(72, composerWidth * 0.28));
  const pLeft = clamp(-dx / leftDist, 0, 1);
  const pUp = clamp((-dy - 18) / 62, 0, 1);
  const progress = overCancelTarget ? 1 : Math.max(pLeft, pUp);
  const armed = prevArmed ? progress > CANCEL_EXIT : progress >= CANCEL_ENTER;
  const showUpFloat = pUp > 0.24 && pUp >= pLeft;
  return {
    progress,
    pLeft,
    pUp,
    armed,
    showUpFloat,
    dampedX: clamp(dx * 0.24, -26, 6),
    dampedY: clamp(dy * 0.14, -14, 6),
  };
}

export const isHoldTooShort = (durationSec: number): boolean => !Number.isFinite(durationSec) || durationSec < VOICE_MIN_HOLD_SECONDS;

export interface VoiceGestureRefs {
  composerRef: RefObject<HTMLDivElement | null>;
  cancelWrapRef: RefObject<HTMLSpanElement | null>;
  micWrapRef: RefObject<HTMLSpanElement | null>;
  micHaloRef: RefObject<HTMLSpanElement | null>;
  chargeArcRef: RefObject<SVGCircleElement | null>;
  slideCueRef: RefObject<HTMLSpanElement | null>;
  timerGroupRef?: RefObject<HTMLSpanElement | null>;
  beaconWrapRef: RefObject<HTMLSpanElement | null>;
}

export interface UseVoiceGestureOptions {
  disabled: boolean;
  voiceActive: boolean;
  voiceError?: boolean;
  canHoldSend: boolean;
  levelRef: Readonly<{ current: number }>;
  refs: VoiceGestureRefs;
  onStartRecording: () => void;
  onHoldSend: () => void;
  onCancel: () => void;
}

export function useVoiceGesture(opts: UseVoiceGestureOptions) {
  const [mode, setModeState] = useState<VoiceGestureMode>("idle");
  const [charging, setCharging] = useState(false);
  const [cancelArmed, setCancelArmed] = useState(false);
  const [showUpCancel, setShowUpCancel] = useState(false);

  const cancelProgressRef = useRef(0);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const rt = useRef({
    mode: "idle" as VoiceGestureMode,
    pointerId: null as number | null,
    originX: 0,
    originY: 0,
    downAt: 0,
    armed: false,
    showUp: false,
    charging: false,
    holdTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    handledPointer: false,
    handledTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    raf: 0,
  });

  const resetVisuals = useCallback(() => {
    const { micWrapRef, micHaloRef, cancelWrapRef, slideCueRef, timerGroupRef, beaconWrapRef, chargeArcRef } = optsRef.current.refs;
    if (micWrapRef.current) micWrapRef.current.style.transform = "";
    if (micHaloRef.current) micHaloRef.current.style.transform = "";
    if (cancelWrapRef.current) cancelWrapRef.current.style.transform = "";
    if (slideCueRef.current) slideCueRef.current.style.transform = "";
    if (timerGroupRef?.current) timerGroupRef.current.style.opacity = "";
    if (beaconWrapRef.current) {
      beaconWrapRef.current.style.opacity = "";
      beaconWrapRef.current.style.transform = "";
    }
    if (chargeArcRef.current) chargeArcRef.current.style.strokeDashoffset = String(VOICE_CHARGE_RING_CIRC);
    cancelProgressRef.current = 0;
  }, []);

  const setMode = useCallback((next: VoiceGestureMode) => {
    const r = rt.current;
    r.mode = next;
    setModeState(next);
    if (next !== "pressing") {
      r.charging = false;
      setCharging(false);
    }
    if (next !== "holding") {
      r.armed = false;
      r.showUp = false;
      setCancelArmed(false);
      setShowUpCancel(false);
      resetVisuals();
    }
  }, [resetVisuals]);

  const stopRaf = useCallback(() => {
    if (rt.current.raf) {
      cancelAnimationFrame(rt.current.raf);
      rt.current.raf = 0;
    }
  }, []);

  const reset = useCallback(() => {
    clearTimeout(rt.current.holdTimer);
    rt.current.holdTimer = undefined;
    rt.current.pointerId = null;
    stopRaf();
    setMode("idle");
  }, [setMode, stopRaf]);

  // Sync back to idle when recorder finishes, errors, or discards externally.
  useEffect(() => {
    if (opts.voiceError && rt.current.mode !== "idle") {
      reset();
    } else if (!opts.voiceActive && rt.current.mode === "locked") {
      reset();
    }
  }, [opts.voiceActive, opts.voiceError, reset]);

  // Charge ring + amplitude-reactive mic halo loop (no React re-renders per frame).
  useEffect(() => {
    if (mode !== "pressing" && mode !== "holding") {
      stopRaf();
      return;
    }
    const tick = (now: number) => {
      const r = rt.current;
      const { refs, levelRef } = optsRef.current;
      if (r.mode === "pressing") {
        const elapsed = now - r.downAt;
        if (elapsed >= VOICE_CHARGE_GRACE_MS) {
          if (!r.charging) {
            r.charging = true;
            setCharging(true);
          }
          const p = clamp((elapsed - VOICE_CHARGE_GRACE_MS) / Math.max(40, VOICE_HOLD_THRESHOLD_MS - VOICE_CHARGE_GRACE_MS), 0, 1);
          if (refs.chargeArcRef.current) {
            refs.chargeArcRef.current.style.strokeDashoffset = String(VOICE_CHARGE_RING_CIRC * (1 - p));
          }
        }
      } else if (r.mode === "holding" && refs.micHaloRef.current) {
        const energy = clamp(levelRef.current, 0, 1);
        const haloScale = r.armed ? 0.9 : 1.06 + energy * 0.42;
        refs.micHaloRef.current.style.transform = `scale(${haloScale.toFixed(3)})`;
      }
      r.raf = requestAnimationFrame(tick);
    };
    rt.current.raf = requestAnimationFrame(tick);
    return stopRaf;
  }, [mode, stopRaf]);

  const applyDrag = useCallback((clientX: number, clientY: number) => {
    const r = rt.current;
    const { refs } = optsRef.current;
    const compRect = refs.composerRef.current?.getBoundingClientRect();
    const cancelRect = refs.cancelWrapRef.current?.getBoundingClientRect();
    const overCancel = Boolean(
      cancelRect && compRect && clientX <= cancelRect.right + 10 && clientY >= compRect.top - 24 && clientY <= compRect.bottom + 24,
    );
    const metrics = computeVoiceDragCancel({
      dx: clientX - r.originX,
      dy: clientY - r.originY,
      composerWidth: compRect?.width ?? 420,
      overCancelTarget: overCancel,
      prevArmed: r.armed,
    });
    cancelProgressRef.current = metrics.progress;

    if (metrics.armed !== r.armed) {
      r.armed = metrics.armed;
      setCancelArmed(metrics.armed);
    }
    if (metrics.showUpFloat !== r.showUp) {
      r.showUp = metrics.showUpFloat;
      setShowUpCancel(metrics.showUpFloat);
    }

    const orbScale = metrics.armed ? 0.94 : 1.12 - metrics.progress * 0.1;
    if (refs.micWrapRef.current) {
      refs.micWrapRef.current.style.transform = `translate3d(${metrics.dampedX.toFixed(1)}px, ${metrics.dampedY.toFixed(1)}px, 0) scale(${orbScale.toFixed(3)})`;
    }
    if (refs.cancelWrapRef.current) {
      const cancelScale = metrics.armed ? 1.14 : 1 + metrics.pLeft * 0.16;
      refs.cancelWrapRef.current.style.transform = `scale(${cancelScale.toFixed(3)})`;
    }
    if (refs.slideCueRef.current) {
      const cueX = clamp((clientX - r.originX) * 0.08, -10, 4);
      refs.slideCueRef.current.style.transform = `translate3d(${cueX.toFixed(1)}px, 0, 0)`;
    }
    if (refs.timerGroupRef?.current) {
      refs.timerGroupRef.current.style.opacity = String((1 - metrics.pLeft * 0.85).toFixed(2));
    }
    if (refs.beaconWrapRef.current) {
      refs.beaconWrapRef.current.style.opacity = String((1 - metrics.progress * 0.85).toFixed(2));
      refs.beaconWrapRef.current.style.transform = `scale(${(1 - metrics.progress * 0.22).toFixed(3)})`;
    }
  }, []);

  // Guard against stuck gesture if browser loses focus mid-hold.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onBlur = () => {
      const r = rt.current;
      if (r.mode !== "pressing" && r.mode !== "holding") return;
      clearTimeout(r.holdTimer);
      r.holdTimer = undefined;
      r.pointerId = null;
      setMode("idle");
      optsRef.current.onCancel();
    };
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      clearTimeout(rt.current.holdTimer);
      clearTimeout(rt.current.handledTimer);
    };
  }, [setMode]);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const o = optsRef.current;
    if (o.disabled || e.button !== 0 || rt.current.mode !== "idle") return;
    // Intercept in capture phase before React Aria Button's usePress stops propagation.
    e.stopPropagation();
    const r = rt.current;
    r.handledPointer = true;
    clearTimeout(r.handledTimer);
    r.pointerId = e.pointerId;
    r.originX = e.clientX;
    r.originY = e.clientY;
    r.downAt = performance.now();

    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic events may not support capture */ }

    // Pre-buffer audio immediately on pointerdown so neither quick click nor hold drops the first syllable.
    o.onStartRecording();

    if (!o.canHoldSend) {
      setMode("locked");
      return;
    }

    setMode("pressing");
    clearTimeout(r.holdTimer);
    r.holdTimer = setTimeout(() => {
      if (rt.current.mode === "pressing") setMode("holding");
    }, VOICE_HOLD_THRESHOLD_MS);
  }, [setMode]);

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const r = rt.current;
    if (r.pointerId === null || e.pointerId !== r.pointerId) return;
    if (r.mode === "pressing") {
      const dist = Math.hypot(e.clientX - r.originX, e.clientY - r.originY);
      if (dist > 18 && performance.now() - r.downAt > 110) {
        clearTimeout(r.holdTimer);
        r.holdTimer = undefined;
        setMode("holding");
        applyDrag(e.clientX, e.clientY);
      }
      return;
    }
    if (r.mode === "holding") {
      applyDrag(e.clientX, e.clientY);
    }
  }, [applyDrag, setMode]);

  const finishPointer = useCallback((e: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const r = rt.current;
    if (r.pointerId === null || e.pointerId !== r.pointerId) return;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    r.pointerId = null;
    clearTimeout(r.holdTimer);
    r.holdTimer = undefined;
    clearTimeout(r.handledTimer);
    r.handledTimer = setTimeout(() => { rt.current.handledPointer = false; }, 60);

    if (cancelled) {
      if (r.mode === "pressing" || r.mode === "holding") {
        setMode("idle");
        optsRef.current.onCancel();
      }
      return;
    }

    if (r.mode === "pressing") {
      setMode("locked");
      return;
    }
    if (r.mode === "holding") {
      const shouldCancel = r.armed;
      setMode("idle");
      if (shouldCancel) optsRef.current.onCancel();
      else optsRef.current.onHoldSend();
    }
  }, [setMode]);

  const onPointerUp = useCallback((e: ReactPointerEvent<HTMLElement>) => finishPointer(e, false), [finishPointer]);
  const onPointerCancel = useCallback((e: ReactPointerEvent<HTMLElement>) => finishPointer(e, true), [finishPointer]);

  const onPressFallback = useCallback(() => {
    if (rt.current.handledPointer || optsRef.current.disabled || rt.current.mode !== "idle") return;
    setMode("locked");
    optsRef.current.onStartRecording();
  }, [setMode]);

  return {
    mode,
    charging,
    cancelArmed,
    showUpCancel,
    cancelProgressRef,
    reset,
    handlers: { onPointerDownCapture: onPointerDown, onPointerMove, onPointerUp, onPointerCancel },
    onPressFallback,
  };
}
