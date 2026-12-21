import { isCatSpriteAppearance, type CatAppearance, type CatAppearanceId } from "./cat-catalog";

export type CatState = "idle" | "thinking" | "working" | "listening" | "speaking" | "waiting" | "success" | "error" | "offline";
export type CatFrame = 0 | 1 | 2 | 3;
export interface CatMotionStep { frame: CatFrame; nextIn: number | null }
type Pose = readonly [frame: CatFrame, duration: number];
export const CAT_SUCCESS_MS = 1500;
export const CAT_REACTION_MS = 900;
export const CAT_REACTION_COOLDOWN_MS = 3000;

const POSES = {
  idle: [[0, 5200], [1, 110], [0, 190]], sleeping: [[0, 2100], [1, 650], [0, 1500], [2, 550], [0, 2900]],
  thinking: [[2, 900], [0, 650]], working: [[0, 480], [2, 350], [0, 650]], listening: [[0, 700], [2, 450], [0, 950]],
  speaking: [[0, 230], [2, 190], [0, 260], [2, 180], [0, 440]], success: [[0, 140], [3, 440], [2, 280], [0, 640]],
  reaction: [[3, 460], [2, 220], [0, 220]], waiting: [[0, 160], [2, 620]], error: [[2, 700]],
} satisfies Record<string, readonly Pose[]>;
const STILL_FRAME: Record<CatState, CatFrame> = { idle: 0, thinking: 2, working: 2, listening: 2, speaking: 2, waiting: 2, success: 3, error: 2, offline: 0 };
const STATE_APP: Partial<Record<CatState, CatAppearanceId>> = { working: "programmer", thinking: "thinking", speaking: "headphones", waiting: "waiting", error: "waiting", success: "celebrate" };

function sequence(poses: readonly Pose[], elapsed: number, loop: boolean): CatMotionStep {
  let phase = Math.max(0, elapsed);
  if (loop) phase %= poses.reduce((total, [, ms]) => total + ms, 0);
  for (const [frame, ms] of poses) {
    if (phase < ms) return { frame, nextIn: ms - phase };
    phase -= ms;
  }
  return { frame: 0, nextIn: null };
}

export const catCanReact = (state: CatState) => state === "idle" || state === "listening";
export const catIsSleeping = (appearance: CatAppearanceId) => appearance.startsWith("sleep-") || appearance === "dozing";
export const catAppearanceForState = (appearance: CatAppearance, state: CatState, composerAttention = false): CatAppearanceId =>
  isCatSpriteAppearance(appearance) ? appearance
    : appearance !== "auto" ? "sunglasses"
      : state === "listening" ? (composerAttention ? "closeup" : "headphones") : STATE_APP[state] ?? "sunglasses";

export function catMotion(state: CatState, elapsed: number, opts: { reduced?: boolean; sleeping?: boolean; reactionElapsed?: number } = {}): CatMotionStep {
  if (state === "offline") return { frame: 0, nextIn: null };
  if (opts.reduced) return { frame: STILL_FRAME[state === "success" && elapsed >= CAT_SUCCESS_MS ? "idle" : state], nextIn: null };
  const rx = opts.reactionElapsed;
  const rest = opts.sleeping ? POSES.sleeping : POSES.idle;
  if (catCanReact(state) && rx !== undefined && rx >= 0 && rx < CAT_REACTION_MS) return sequence(POSES.reaction, rx, false);
  if (state === "success") return elapsed < CAT_SUCCESS_MS ? sequence(POSES.success, elapsed, false) : sequence(rest, elapsed - CAT_SUCCESS_MS, true);
  if (state === "waiting") return elapsed < 780 ? sequence(POSES.waiting, elapsed, false) : sequence(POSES.idle, elapsed - 780, true);
  if (state === "error") return sequence(POSES.error, elapsed, false);
  if (state === "thinking" || state === "working" || state === "listening" || state === "speaking") return sequence(POSES[state], elapsed, true);
  return sequence(rest, elapsed, true);
}

export function createCatAnimationLoop(render: () => CatMotionStep) {
  let active = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const wake = () => {
    cancel();
    if (!active || disposed) return;
    const { nextIn } = render();
    if (nextIn !== null) timer = setTimeout(wake, Math.max(1, nextIn));
  };
  return {
    wake,
    setActive(next: boolean) {
      active = next;
      wake();
    },
    dispose() {
      disposed = true;
      active = false;
      cancel();
    },
  };
}
