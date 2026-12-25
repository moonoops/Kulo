import type { AssistantQuietHours } from "@kulo/protocol";
import { extractProactivePreferenceQuietWindows, onGlobalProactivePreferencesChanged } from "./identity-files.js";

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_QUIET_SCAN_MINUTES = 2_880;

const parseHhMm = (s: string): number | null => {
  const m = HHMM_RE.exec(s.trim());
  return m ? +m[1]! * 60 + +m[2]! : null;
};

function makeClockFormatter(timezone?: string): Intl.DateTimeFormat {
  const base: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  try {
    return new Intl.DateTimeFormat("en-GB", { ...base, timeZone: timezone?.trim() || undefined });
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return new Intl.DateTimeFormat("en-GB", base);
  }
}

function windowPred(startMin: number, endMin: number, fmt: Intl.DateTimeFormat): (atMs: number) => boolean {
  return (atMs) => {
    const parts = fmt.formatToParts(atMs);
    const cur = +parts.find((p) => p.type === "hour")!.value * 60 + +parts.find((p) => p.type === "minute")!.value;
    return startMin < endMin ? cur >= startMin && cur < endMin : cur >= startMin || cur < endMin;
  };
}

function quietHoursPred(qh?: AssistantQuietHours): ((at: number) => boolean) | undefined {
  if (!qh?.enabled) return undefined;
  const s = parseHhMm(qh.start), e = parseHhMm(qh.end);
  if (s === null || e === null || s === e) return undefined;
  return windowPred(s, e, makeClockFormatter(qh.timezone));
}

function findNextWakeTimestamp(isQuiet: (atMs: number) => boolean, nowMs: number): number | null {
  if (!isQuiet(nowMs)) return null;
  let lo = nowMs, hi = (Math.floor(nowMs / 60_000) + 1) * 60_000, steps = 0;
  while (isQuiet(hi) && steps < MAX_QUIET_SCAN_MINUTES) {
    lo = hi;
    hi += 60_000;
    steps += 1;
  }
  if (isQuiet(hi)) return null;
  if (isQuiet(hi - 1)) return hi;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (isQuiet(mid)) lo = mid; else hi = mid;
  }
  return hi;
}

export const isWithinQuietHours = (qh: AssistantQuietHours | undefined, now = Date.now()): boolean =>
  quietHoursPred(qh)?.(now) ?? false;

export function computeQuietHoursEndAfter(qh: AssistantQuietHours | undefined, nowMs: number): number | null {
  const pred = quietHoursPred(qh);
  return pred ? findNextWakeTimestamp(pred, nowMs) : null;
}

export interface EffectiveQuietEvaluation {
  quiet: boolean;
  systemQuiet: boolean;
  preferenceQuiet: boolean;
  nextEffectiveWakeAt: number | null;
}

export function evaluateEffectiveQuietWindow(input: {
  nowMs: number;
  quietHours?: AssistantQuietHours;
  proactivePreferencesText?: string | null;
  isCritical?: boolean;
  isWatchRule?: boolean;
  timezone?: string;
}): EffectiveQuietEvaluation {
  if (input.isCritical) return { quiet: false, systemQuiet: false, preferenceQuiet: false, nextEffectiveWakeAt: null };
  const tz = input.timezone?.trim() || input.quietHours?.timezone?.trim() || undefined;
  const sysBypassed = Boolean(input.isWatchRule && input.quietHours?.allowWatchRules === true);
  const sysPred = sysBypassed ? undefined : quietHoursPred(input.quietHours);
  const prefWindows = extractProactivePreferenceQuietWindows(input.proactivePreferencesText);
  const fmt = prefWindows.length ? makeClockFormatter(tz) : undefined;
  const prefPreds = prefWindows.map((w) => windowPred(w.startMin, w.endMin, fmt!));
  const systemQuiet = Boolean(sysPred?.(input.nowMs));
  const preferenceQuiet = prefPreds.some((p) => p(input.nowMs));
  if (!systemQuiet && !preferenceQuiet) {
    return { quiet: false, systemQuiet: false, preferenceQuiet: false, nextEffectiveWakeAt: null };
  }
  const unionPred = (atMs: number) => Boolean(sysPred?.(atMs)) || prefPreds.some((p) => p(atMs));
  return { quiet: true, systemQuiet, preferenceQuiet, nextEffectiveWakeAt: findNextWakeTimestamp(unionPred, input.nowMs) };
}

export interface QuietResumeScheduler {
  sync(forceFlushIfDue?: boolean): Promise<number | null>;
  hintWakeAt?(wakeAt: number): void;
  close(): void;
}

export function createQuietResumeScheduler(opts: {
  now: () => number;
  isBlocked: () => boolean;
  computeNextWakeAt: (nowMs: number) => Promise<{ hasDue: boolean; nextWakeAt: number | null }>;
  onWakeDue: () => Promise<void>;
  setTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}): QuietResumeScheduler {
  const setT = opts.setTimer ?? ((fn, ms) => { const h = setTimeout(fn, ms); (h as { unref?: () => void }).unref?.(); return h; });
  const clrT = opts.clearTimer ?? ((h) => clearTimeout(h));
  let handle: ReturnType<typeof setTimeout> | undefined, armedAt: number | null = null, closed = false;
  let inFlight: Promise<number | null> | null = null, dirty = false, dirtyForceFlush = false, wakeDueDepth = 0;
  const clear = () => { if (handle !== undefined) { clrT(handle); handle = undefined; } armedAt = null; };
  const runWakeDue = async () => {
    wakeDueDepth += 1;
    try { await opts.onWakeDue().catch(() => {}); }
    finally { wakeDueDepth -= 1; }
  };
  const arm = (wakeAt: number) => {
    if (closed || (handle !== undefined && armedAt === wakeAt)) return;
    clear();
    armedAt = wakeAt;
    const delay = Math.min(Math.max(0, wakeAt - opts.now()), MAX_TIMEOUT_MS);
    handle = setT(() => {
      clear();
      if (closed) return;
      if (opts.now() < wakeAt) { arm(wakeAt); return; }
      if (opts.isBlocked()) { arm(opts.now() + 1_000); return; }
      void syncImpl(true, false);
    }, delay);
  };
  const scheduleNext = (res: { hasDue: boolean; nextWakeAt: number | null }, justFlushed: boolean) => {
    if (res.hasDue) {
      const dueWakeAt = opts.isBlocked() || justFlushed ? opts.now() + 1_000 : opts.now();
      arm(res.nextWakeAt !== null ? Math.min(dueWakeAt, res.nextWakeAt) : dueWakeAt);
      return;
    }
    if (res.nextWakeAt !== null) arm(res.nextWakeAt); else clear();
  };
  const runSync = async (initialForce: boolean, initialJustFlushed: boolean): Promise<number | null> => {
    let force = initialForce, justFlushed = initialJustFlushed;
    while (!closed) {
      dirty = false;
      dirtyForceFlush = false;
      const res = await opts.computeNextWakeAt(opts.now()).catch(() => ({ hasDue: false, nextWakeAt: null }));
      if (closed) return null;
      if (res.hasDue && force && !opts.isBlocked()) {
        clear();
        await runWakeDue();
        if (closed) return null;
        const post = await opts.computeNextWakeAt(opts.now()).catch(() => ({ hasDue: false, nextWakeAt: null }));
        if (closed) return null;
        scheduleNext(post, true);
      } else {
        scheduleNext(res, justFlushed);
      }
      if (!dirty || closed) break;
      force = dirtyForceFlush;
      justFlushed = false;
    }
    return armedAt;
  };
  const syncImpl = (forceFlushIfDue = true, justFlushed = false): Promise<number | null> => {
    if (closed) return Promise.resolve(null);
    if (inFlight) {
      if (wakeDueDepth > 0) {
        if (forceFlushIfDue) { dirty = true; dirtyForceFlush = true; }
        return Promise.resolve(armedAt);
      }
      dirty = true;
      if (forceFlushIfDue) dirtyForceFlush = true;
      return inFlight;
    }
    const p = runSync(forceFlushIfDue, justFlushed).finally(() => { if (inFlight === p) inFlight = null; });
    inFlight = p;
    return p;
  };
  const sync = (forceFlushIfDue = true): Promise<number | null> => syncImpl(forceFlushIfDue, false);
  const hintWakeAt = (wakeAt: number) => {
    if (closed || !Number.isFinite(wakeAt)) return;
    if (handle === undefined || armedAt === null || wakeAt < armedAt) arm(wakeAt);
  };
  const unsub = onGlobalProactivePreferencesChanged(() => { void sync(true); });
  return { sync, hintWakeAt, close: () => { closed = true; unsub(); clear(); } };
}
