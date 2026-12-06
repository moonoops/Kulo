export interface DesktopNotificationPayload {
  title: string; body?: string; topicId?: string; eventId?: string; dedupeKey?: string; force?: boolean; soundOverride?: boolean;
}
export interface RenderedDesktopNotificationPayload extends DesktopNotificationPayload { silent: boolean }

export const normalizeDesktopBadgeCount = (raw: unknown): number | null =>
  typeof raw === "boolean" ? (raw ? 1 : 0) : (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.min(9999, Math.floor(raw)) : null);

export const formatDockBadgeText = (count: number): string => {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return n <= 0 ? "" : n > 99 ? "99+" : String(n);
};

function sanitizeText(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return !s ? undefined : s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

const sanitizeToken = (v: unknown, re: RegExp): string | undefined => (typeof v === "string" && re.test(v) ? v : undefined);

export function normalizeDesktopNotificationPayload(raw: unknown): DesktopNotificationPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const i = raw as Record<string, unknown>;
  const title = sanitizeText(i.title, 120);
  if (!title) return null;
  const body = sanitizeText(i.body, 300);
  const topicId = sanitizeToken(i.topicId, /^[a-zA-Z0-9_-]{1,120}$/);
  const eventId = sanitizeToken(i.eventId, /^[a-zA-Z0-9_.:-]{1,160}$/);
  const dedupeKey = sanitizeToken(i.dedupeKey, /^[a-zA-Z0-9_.:-]{1,160}$/);
  return {
    title, ...(body ? { body } : {}), ...(topicId ? { topicId } : {}), ...(eventId ? { eventId } : {}),
    ...(dedupeKey ? { dedupeKey } : {}), ...(i.force === true ? { force: true } : {}), ...(i.soundOverride === true ? { soundOverride: true } : {}),
  };
}

export function createDesktopNotifications(opts: {
  isSupported: () => boolean; isWindowFocused: () => boolean; getPreferences?: () => { enabled: boolean; sound: boolean };
  coalesceMs?: number; soundCooldownMs?: number; now?: () => number;
  showNotification: (payload: RenderedDesktopNotificationPayload, onClick: () => void) => void;
  onFocusWindow: (topicId?: string) => void;
}) {
  const seen = new Set<string>();
  const pending = new Map<string, { payload: DesktopNotificationPayload; timer: ReturnType<typeof setTimeout> }>();
  const coalesceMs = opts.coalesceMs ?? 1_200, cooldownMs = opts.soundCooldownMs ?? 3_000, now = opts.now ?? Date.now;
  let lastSoundAt = -Infinity, disposed = false;

  const canDeliver = (p: DesktopNotificationPayload) => {
    if (disposed || !opts.isSupported()) return undefined;
    const prefs = opts.getPreferences?.() ?? { enabled: true, sound: false };
    return p.force || (prefs.enabled && !opts.isWindowFocused()) ? prefs : undefined;
  };
  const deliver = (p: DesktopNotificationPayload): boolean => {
    const prefs = canDeliver(p);
    if (!prefs) return false;
    const ts = now();
    const wantsSound = prefs.sound || (p.soundOverride === true && (prefs.enabled || p.force === true));
    const silent = !wantsSound || (!p.force && ts - lastSoundAt < cooldownMs);
    if (!silent) lastSoundAt = ts;
    opts.showNotification({ ...p, silent }, () => opts.onFocusWindow(p.topicId));
    return true;
  };

  return {
    notify(raw: unknown): boolean {
      const p = disposed ? null : normalizeDesktopNotificationPayload(raw);
      if (!p || !canDeliver(p)) return false;
      if (p.eventId) {
        if (seen.has(p.eventId)) return false;
        seen.add(p.eventId);
        if (seen.size > 200) seen.delete(seen.values().next().value!);
      }
      if (!p.force && p.dedupeKey && coalesceMs > 0) {
        const key = p.dedupeKey, existing = pending.get(key);
        if (existing) clearTimeout(existing.timer);
        const timer = setTimeout(() => { pending.delete(key); deliver(p); }, coalesceMs);
        timer.unref?.();
        pending.set(key, { payload: p, timer });
        return true;
      }
      return deliver(p);
    },
    dispose(): void { disposed = true; for (const e of pending.values()) clearTimeout(e.timer); pending.clear(); },
  };
}
