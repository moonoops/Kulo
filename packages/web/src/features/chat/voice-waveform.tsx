import { useEffect, useRef } from "react";

export type WaveformMode = "recording" | "processing" | "cancel";

export interface RecordingWaveformProps {
  /** Live audio RMS level ref (0..1) sampled without triggering React re-renders. */
  levelRef?: Readonly<{ current: number }>;
  /** Optional level snapshot fallback for tests, SSR, or reduced motion. */
  levels?: readonly number[];
  mode?: WaveformMode;
  /** Drag-to-cancel progress in [0, 1] used to attenuate active bars smoothly. */
  cancelProgressRef?: Readonly<{ current: number }>;
}

const BAR_STEP = 5;
const BAR_WIDTH = 2.5;
const SCROLL_SPEED = 54;
const MAX_BARS = 240;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const smoothstep = (t: number) => t * t * (3 - 2 * t);

function isReducedMotion(): boolean {
  if (typeof window === "undefined") return true;
  if (document.documentElement.dataset.reduceMotion === "true") return true;
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface Palette { muted: string; accent: string; danger: string }

function readPalette(el: HTMLElement): Palette {
  const s = getComputedStyle(el);
  const pick = (names: readonly string[], fallback: string) => {
    for (const n of names) {
      const v = s.getPropertyValue(n).trim();
      if (v) return v;
    }
    return fallback;
  };
  return {
    muted: pick(["--muted", "--foreground"], "#888888"),
    accent: pick(["--kulo-action", "--accent", "--focus"], "#e8a87c"),
    danger: pick(["--danger"], "#ef4444"),
  };
}

export function RecordingWaveform({ levelRef, levels, mode = "recording", cancelProgressRef }: RecordingWaveformProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef({ levelRef, levels, mode, cancelProgressRef });
  propsRef.current = { levelRef, levels, mode, cancelProgressRef };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const targets = new Float32Array(MAX_BARS).fill(0.05);
    const currents = new Float32Array(MAX_BARS).fill(0.05);
    let head = 0;
    let scrollPx = 0;
    let peak = 0;
    let phase = 0;
    let lastTs = performance.now();
    let palette = readPalette(canvas);

    // Seed from any initial snapshot levels so immediate mount already reflects audio.
    const initial = propsRef.current.levels;
    if (initial?.length) {
      const start = Math.max(0, initial.length - MAX_BARS);
      for (let i = start; i < initial.length; i++) {
        head = (head + 1) % MAX_BARS;
        const v = clamp(initial[i] ?? 0, 0.05, 1);
        targets[head] = v;
        currents[head] = v;
      }
    }

    const syncSize = () => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(32, Math.round(rect.width || canvas.clientWidth || 240));
      const h = Math.max(24, Math.round(rect.height || canvas.clientHeight || 32));
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      return { w, h };
    };

    const obs = typeof MutationObserver === "function"
      ? new MutationObserver(() => { palette = readPalette(canvas); })
      : null;
    obs?.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "data-custom-appearance", "style"] });

    let raf = 0;
    const frame = (now: number) => {
      const dt = clamp((now - lastTs) / 1000, 0, 0.05);
      lastTs = now;
      const { w, h } = syncSize();
      const { levelRef: lRef, levels: snap, mode: curMode, cancelProgressRef: cRef } = propsRef.current;
      const reduced = isReducedMotion();
      const cancelP = clamp(cRef?.current ?? 0, 0, 1);

      const liveLevel = lRef
        ? clamp(lRef.current, 0, 1)
        : snap?.length ? clamp(snap[snap.length - 1] ?? 0, 0, 1) : 0;

      if (curMode === "recording") {
        peak = Math.max(peak, liveLevel);
        if (!reduced) {
          scrollPx += SCROLL_SPEED * dt;
          while (scrollPx >= BAR_STEP) {
            scrollPx -= BAR_STEP;
            head = (head + 1) % MAX_BARS;
            targets[head] = Math.max(0.05, peak);
            currents[head] = 0.05;
            peak = liveLevel * 0.55;
          }
        } else {
          targets[head] = Math.max(0.05, liveLevel);
        }
      } else {
        phase += dt * 4.8;
      }

      const visible = Math.min(MAX_BARS - 2, Math.ceil(w / BAR_STEP) + 2);
      const lerp = reduced ? 1 : 1 - Math.exp(-16 * dt);
      const midY = h / 2;
      const maxBarH = Math.max(12, h - 6);
      const rightEdge = w - 2;

      ctx!.clearRect(0, 0, w, h);
      ctx!.lineCap = "round";
      ctx!.lineWidth = BAR_WIDTH;

      for (let k = 0; k < visible; k++) {
        const x = rightEdge - (reduced ? 0 : scrollPx) - k * BAR_STEP;
        if (x < -BAR_STEP || x > w + BAR_STEP) continue;

        const idx = (head - k + MAX_BARS) % MAX_BARS;
        let amp: number;

        if (curMode === "processing") {
          const wave = reduced ? 0.45 : Math.sin(k * 0.36 + phase) * 0.5 + 0.5;
          amp = 0.1 + Math.pow(wave, 2.1) * 0.62;
          ctx!.strokeStyle = palette.accent;
          ctx!.globalAlpha = (0.34 + wave * 0.58) * smoothstep(clamp(x / 20, 0, 1)) * smoothstep(clamp((w - x) / 14, 0, 1));
        } else if (curMode === "cancel") {
          const goal = 0.06;
          currents[idx] = currents[idx]! + (goal - currents[idx]!) * lerp;
          amp = currents[idx]!;
          ctx!.strokeStyle = palette.danger;
          ctx!.globalAlpha = 0.46 * smoothstep(clamp(x / 20, 0, 1)) * smoothstep(clamp((w - x) / 14, 0, 1));
        } else {
          const goal = targets[idx]!;
          currents[idx] = currents[idx]! + (goal - currents[idx]!) * lerp;
          amp = currents[idx]!;
          const leftFade = smoothstep(clamp(x / 24, 0, 1));
          const rightFade = smoothstep(clamp((w - x) / 14, 0, 1));
          const attenuate = cancelP > 0.15 ? 1 - cancelP * 0.45 : 1;
          const isVoice = amp > 0.16;
          ctx!.strokeStyle = isVoice ? palette.accent : palette.muted;
          ctx!.globalAlpha = (isVoice ? 0.46 + amp * 0.52 : 0.44 + amp * 0.5) * leftFade * rightFade * attenuate;
        }

        const barH = Math.max(BAR_WIDTH, amp * maxBarH);
        ctx!.beginPath();
        ctx!.moveTo(x, midY - barH / 2);
        ctx!.lineTo(x, midY + barH / 2);
        ctx!.stroke();
      }
      ctx!.globalAlpha = 1;
      raf = requestAnimationFrame(frame);
    };

    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      obs?.disconnect();
    };
  }, []);

  return <canvas ref={canvasRef} className="kulo-composer-waveform" aria-hidden="true" />;
}
