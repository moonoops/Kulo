import { isEffectiveQuietHours, isQuietAt } from "@kulo/protocol";

export interface DesktopNotificationPayload {
  title: string; body?: string; topicId?: string; eventId?: string; dedupeKey?: string; force?: boolean; soundOverride?: boolean;
}
export interface RenderedDesktopNotificationPayload extends DesktopNotificationPayload { silent: boolean }
type NotificationHandle = { close(): void };
type UrgentClaim = { eventId: string; topicId: string; eligible: () => boolean };
const urgentId = /^quiet-urgent:[a-f0-9]{64}$/;

export const normalizeDesktopBadgeCount = (raw: unknown): number | null =>
  typeof raw === "boolean" ? (raw ? 1 : 0) : (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.min(9999, Math.floor(raw)) : null);
export const formatDockBadgeText = (count: number) => {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return n <= 0 ? "" : n > 99 ? "99+" : String(n);
};
const cleanText = (v: unknown, max: number) => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return !s ? undefined : s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};
const tok = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : undefined);

export function normalizeDesktopNotificationPayload(raw: unknown): DesktopNotificationPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const i = raw as Record<string, unknown>, title = cleanText(i.title, 120);
  if (!title) return null;
  const body = cleanText(i.body, 300), topicId = tok(i.topicId, /^[a-zA-Z0-9_-]{1,120}$/);
  const idRe = /^[a-zA-Z0-9_.:-]{1,160}$/, eventId = tok(i.eventId, idRe), dedupeKey = tok(i.dedupeKey, idRe);
  if (typeof i.eventId === "string" && i.eventId.startsWith("quiet-urgent:")) {
    if (!topicId || !eventId || !urgentId.test(eventId)) return null;
    // No forced foreground, sound override, or coalescing with routine messages.
    return { title, body, topicId, eventId };
  }
  return {
    title, ...(body ? { body } : {}), ...(topicId ? { topicId } : {}), ...(eventId ? { eventId } : {}),
    ...(dedupeKey ? { dedupeKey } : {}), ...(i.force === true ? { force: true } : {}), ...(i.soundOverride === true ? { soundOverride: true } : {}),
  };
}
// Fetch on the main process's own authenticated connection. Renderer flags, including
// force and soundOverride, never grant permission to cross the user's quiet hours.
export function createDesktopNotificationPermission(connection: () => { url: string; token: string } | undefined) {
  let generation = 0, revision = 0;
  return {
    invalidate(nextRevision?: number) {
      generation++;
      revision = nextRevision === undefined ? 0 : Math.max(revision, nextRevision);
    },
    async authorize(deliver: () => boolean, urgent?: UrgentClaim) {
      const hub = connection(), version = generation, start = Date.now();
      if (!hub) return false;
      const signal = AbortSignal.timeout(3000);
      try {
        const response = await fetch(new URL("/api/quiet-hours", hub.url), {
          signal, redirect: "error", cache: "no-store", headers: { Authorization: `Bearer ${hub.token}` },
        });
        if (!response.ok) return false;
        const policy: unknown = await response.json();
        const now = Date.now();
        if (signal.aborted || generation !== version || hub !== connection() || now < start || now - start >= 3000 ||
          !isEffectiveQuietHours(policy) || policy.revision < revision) return false;
        revision = policy.revision;
        if (!urgent) {
          if (isQuietAt(policy, now)) return false;
        } else {
          const eligible = () => !signal.aborted && generation === version && hub === connection() &&
            Date.now() >= start && Date.now() - start < 3000 && policy.revision === revision &&
            policy.mode === "smart" && isQuietAt(policy) && urgent.eligible();
          if (!urgentId.test(urgent.eventId) || !eligible()) return false;
          const endpoint = new URL("/api/quiet-hours/claim", hub.url);
          const claimed = await fetch(endpoint, {
            signal, method: "POST", redirect: "error", cache: "no-store",
            headers: { Authorization: `Bearer ${hub.token}`, "Content-Type": "application/json", Origin: endpoint.origin },
            body: JSON.stringify({ eventId: urgent.eventId, topicId: urgent.topicId }),
          });
          if (!claimed.ok) return false;
          const grant = await claimed.json() as { allowed?: boolean; revision?: number; expiresAt?: number } | null;
          if (!eligible() || grant?.allowed !== true || grant.revision !== policy.revision ||
            !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt! <= Date.now()) return false;
        }
      } catch {
        // Offline, timed out or malformed policy. No local notification may be sent.
        return false;
      }
      return deliver();
    },
  };
}

export function createDesktopNotifications(opts: {
  isSupported: () => boolean; isWindowFocused: () => boolean; getPreferences?: () => { enabled: boolean; sound: boolean };
  authorize: (deliver: () => boolean, urgent?: UrgentClaim) => boolean | Promise<boolean>;
  coalesceMs?: number; soundCooldownMs?: number; now?: () => number;
  showNotification: (payload: RenderedDesktopNotificationPayload, onClick: () => void,
    track: (notification: NotificationHandle) => () => void) => void;
  onFocusWindow: (topicId?: string, eventId?: string) => void;
}) {
  const seen = new Set<string>();
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; eventId?: string }>();
  const checking = new Set<DesktopNotificationPayload>();
  const displayed = new Map<NotificationHandle, string | undefined>();
  const coalesceMs = opts.coalesceMs ?? 1_200, cooldownMs = opts.soundCooldownMs ?? 3_000, now = opts.now ?? Date.now;
  let lastSoundAt = -Infinity, disposed = false;
  const canDeliver = (p: DesktopNotificationPayload) => {
    if (disposed || !opts.isSupported()) return undefined;
    const prefs = opts.getPreferences?.() ?? { enabled: true, sound: false };
    return p.force || (prefs.enabled && !opts.isWindowFocused()) ? prefs : undefined;
  };
  const deliver = (p: DesktopNotificationPayload) => {
    const prefs = canDeliver(p);
    if (!prefs) return false;
    const ts = now(), wantsSound = prefs.sound || (p.soundOverride === true && (prefs.enabled || p.force === true));
    const silent = !wantsSound || (!p.force && ts - lastSoundAt < cooldownMs);
    if (!silent) lastSoundAt = ts;
    opts.showNotification({ ...p, silent }, () => opts.onFocusWindow(p.topicId, p.eventId), notification => {
      displayed.set(notification, p.eventId);
      return () => displayed.delete(notification);
    });
    return true;
  };
  const request = (p: DesktopNotificationPayload) => {
    checking.add(p);
    const urgent = p.eventId && urgentId.test(p.eventId) && p.topicId ?
      { eventId: p.eventId, topicId: p.topicId, eligible: () => checking.has(p) && !!canDeliver(p) } : undefined;
    const result = opts.authorize(() => checking.delete(p) && deliver(p), urgent);
    if (typeof result !== "boolean") return result.finally(() => checking.delete(p));
    checking.delete(p);
    return result;
  };
  const cancel = (eventId?: string) => {
    for (const [key, p] of pending) if (!eventId || p.eventId === eventId) {
      clearTimeout(p.timer);
      pending.delete(key);
    }
    for (const p of checking) if (!eventId || p.eventId === eventId) checking.delete(p);
    // A reconnect or quiet-hours update only invalidates pending deliveries.
    // An explicit read can also retract an already displayed notification.
    if (eventId) for (const [notification, id] of displayed) if (id === eventId) {
      displayed.delete(notification);
      notification.close();
    }
  };
  return {
    notify(raw: unknown) {
      const p = disposed ? null : normalizeDesktopNotificationPayload(raw);
      if (!p || !canDeliver(p)) return false;
      if (p.eventId) { if (seen.has(p.eventId)) return false; seen.add(p.eventId); if (seen.size > 200) seen.delete(seen.values().next().value!); }
      if (!p.force && p.dedupeKey && coalesceMs > 0) {
        const key = p.dedupeKey; clearTimeout(pending.get(key)?.timer);
        for (const prior of checking) if (prior.dedupeKey === key && !prior.force) checking.delete(prior);
        const timer = setTimeout(() => { pending.delete(key); void request(p); }, coalesceMs);
        timer.unref?.(); pending.set(key, { timer, eventId: p.eventId }); return true;
      }
      return request(p);
    },
    cancel,
    reset() { cancel(); seen.clear(); },
    dispose() { disposed = true; cancel(); displayed.clear(); },
  };
}
