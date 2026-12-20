import { useEffect, useRef } from "react";
import type { MainSessionNotificationEvent } from "@kulo/protocol";
import { chatProjectBinding, type ChatRoutes } from "../chat/project-delivery";
import { useNotificationPreferences } from "./notification-preferences";
import { formatMainSessionNotification } from "./session-notification-format";

const TITLE_BADGE_RE = /^(?:\((?:\d+|99\+)\)|•)\s+/;
export interface BrowserBadgeController { set(count: number | boolean): void; getCount(): number; isActive(): boolean; dispose(): void }

function remember(set: Set<string>, id: string): boolean {
  if (set.has(id)) return false;
  set.add(id);
  if (set.size > 200) set.delete(set.values().next().value!);
  return true;
}

export function createBrowserBadgeController(): BrowserBadgeController {
  let count = 0;
  let origHref: string | null = null;
  let badgedHref: string | null = null;
  let rendering = false;
  const icon = () => (typeof document === "undefined" ? null : document.querySelector<HTMLLinkElement>('link[rel="icon"], link[rel="shortcut icon"]'));
  const applyIcon = (show: boolean) => {
    const link = icon();
    if (!link) return;
    origHref ??= link.getAttribute("href") ?? "/favicon-32.png";
    if (!show) return void (link.getAttribute("href") !== origHref && link.setAttribute("href", origHref));
    if (badgedHref) return link.setAttribute("href", badgedHref);
    if (rendering || typeof Image === "undefined" || typeof document === "undefined") return;
    rendering = true;
    const img = Object.assign(new Image(), { crossOrigin: "anonymous" });
    img.onload = () => {
      rendering = false;
      try {
        const c = Object.assign(document.createElement("canvas"), { width: 32, height: 32 });
        const ctx = c.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, 32, 32);
        for (const [r, op, fill] of [[7.2, "destination-out"], [5.5, "source-over", "#FF3B30"]] as const) {
          ctx.save();
          ctx.globalCompositeOperation = op;
          if (fill) ctx.fillStyle = fill;
          ctx.beginPath();
          ctx.arc(25, 7, r, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
        badgedHref = c.toDataURL("image/png");
        if (count > 0) icon()?.setAttribute("href", badgedHref);
      } catch { /* restricted canvas */ }
    };
    img.onerror = () => { rendering = false; };
    img.src = origHref;
  };
  const apply = (n: number) => {
    count = n;
    if (typeof document !== "undefined") {
      const next = (n > 0 ? `(${n > 99 ? "99+" : n}) ` : "") + (document.title || "Kulo").replace(TITLE_BADGE_RE, "");
      if (document.title !== next) document.title = next;
    }
    applyIcon(n > 0);
  };
  return {
    set(next) {
      const n = typeof next === "boolean" ? (next ? 1 : 0) : Number.isFinite(next) && next > 0 ? Math.min(9999, Math.floor(next)) : 0;
      if (n !== count) apply(n);
    },
    getCount: () => count, isActive: () => count > 0, dispose: () => apply(0),
  };
}

let channel: BroadcastChannel | null | undefined;
const claimed = new Set<string>();
let lastChime = -Infinity;

function getChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  if (typeof BroadcastChannel === "undefined") return (channel = null);
  try {
    const ch = new BroadcastChannel("kulo:notifications");
    ch.addEventListener("message", (e: MessageEvent<unknown>) => {
      const id = e.data && typeof e.data === "object" && !Array.isArray(e.data) ? (e.data as { eventId?: unknown }).eventId : undefined;
      if (typeof id === "string") remember(claimed, id);
    });
    return (channel = ch);
  } catch { return (channel = null); }
}

function playChime() {
  const now = Date.now();
  if (now - lastChime < 3_000 || typeof AudioContext === "undefined") return;
  try {
    const ctx = new AudioContext();
    const t0 = ctx.currentTime;
    const osc = Object.assign(ctx.createOscillator(), { type: "sine" as OscillatorType });
    const g = ctx.createGain();
    osc.frequency.setValueAtTime(660, t0);
    osc.frequency.exponentialRampToValueAtTime(880, t0 + 0.09);
    g.gain.setValueAtTime(0.001, t0);
    g.gain.exponentialRampToValueAtTime(0.08, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
    osc.connect(g).connect(ctx.destination);
    osc.start();
    osc.stop(t0 + 0.2);
    osc.onended = () => { void ctx.close().catch(() => {}); };
    lastChime = now;
  } catch { /* autoplay blocked */ }
}

function deliverBrowserNotification(
  p: { title: string; body?: string; topicId?: string; eventId?: string; dedupeKey?: string },
  opts: { sound: boolean; force?: boolean; onOpen?: (topicId: string, eventId?: string) => void },
): boolean {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
  if (!opts.force && p.eventId) {
    if (!remember(claimed, p.eventId)) return false;
    getChannel()?.postMessage({ eventId: p.eventId });
  }
  try {
    const n = new Notification(p.title, { ...(p.body ? { body: p.body } : {}), ...(p.dedupeKey ? { tag: p.dedupeKey } : {}), silent: !opts.sound });
    n.onclick = () => {
      window.focus();
      if (p.topicId) opts.onOpen?.(p.topicId, p.eventId);
      n.close();
    };
    if (opts.sound) playChime();
    return true;
  } catch { return false; }
}

const isBg = () => typeof document !== "undefined" && (document.hidden || !document.hasFocus());

type ReadRoutes = () => ChatRoutes & { connected: boolean; subscriptionsReady: boolean };

// Keep a small, in-memory index of destinations only. A topic id alone cannot
// distinguish an old root conversation, another Hub or a reauthorized project.
export function notificationDestinations(read: ReadRoutes) {
  const seen = new Map<string, string>();
  const fingerprint = (id: string) => {
    const routes = read(), topic = routes.topics.find((tp) => tp.id === id);
    if (!routes.connected || !routes.subscriptionsReady || !routes.deliveryScope || !topic || !Number.isSafeInteger(topic.conversationId)) return;
    try {
      return JSON.stringify([routes.deliveryScope, id, topic.conversationId, topic.targetDeviceId, chatProjectBinding(routes, { topicId: id })]);
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error;
      return undefined;
    }
  };
  return {
    capture(id: string, eventId: string) {
      const stamp = fingerprint(id);
      if (!stamp || !eventId || seen.has(eventId)) return false;
      seen.set(eventId, stamp);
      if (seen.size > 200) seen.delete(seen.keys().next().value!);
      return true;
    },
    current(id: string, eventId?: string) {
      const stamp = eventId && seen.get(eventId);
      return Boolean(stamp && stamp === fingerprint(id));
    },
    clear: () => seen.clear(),
  };
}

export function useKuloNotifications({ subscribeNotification, readChatRoutes, agentName, onOpenTopic }: {
  subscribeNotification: (listener: (event: MainSessionNotificationEvent) => void) => () => void;
  readChatRoutes: ReadRoutes; agentName: string; onOpenTopic: (topicId: string, current: () => boolean) => void;
}): void {
  const { preferences, isDesktop } = useNotificationPreferences();
  const latest = useRef({ preferences, agentName, onOpenTopic });
  latest.current = { preferences, agentName, onOpenTopic };
  const st = useRef({ badge: null as BrowserBadgeController | null, unread: 0, counted: new Set<string>() });
  const pushBadge = (n: number) => (isDesktop ? void window.kuloDesktop?.setBadge?.(n).catch((e: unknown) => { if (n > 0) console.warn("[KuloNotify] Desktop badge update failed", e); }) : st.current.badge?.set(n));
  const clearBadge = () => {
    st.current.unread = 0;
    pushBadge(0);
  };
  useEffect(() => {
    const badge = isDesktop ? null : createBrowserBadgeController();
    st.current.badge = badge;
    const destinations = notificationDestinations(readChatRoutes);
    const open = (id: string, eventId?: string) => {
      clearBadge();
      latest.current.onOpenTopic(id, () => destinations.current(id, eventId));
    };
    const onActive = () => { if (!isBg()) clearBadge(); };
    window.addEventListener("focus", onActive);
    document.addEventListener("visibilitychange", onActive);
    const unsubDesk = window.kuloDesktop?.onNotificationOpen?.(({ topicId, eventId }) => open(topicId, eventId));
    const unsubHub = subscribeNotification((ev) => {
      const bg = isBg();
      const force = ev.breakthroughForeground === true;
      if (!bg && !force) return;
      if (!destinations.capture(ev.topicId, ev.id)) return;
      const { preferences: prefs, agentName: name } = latest.current;
      const msg = formatMainSessionNotification(ev, { topics: readChatRoutes().topics, agentName: name });
      if (bg && prefs.badge && remember(st.current.counted, ev.id)) pushBadge(++st.current.unread);
      if (!prefs.enabled && !force) return;
      if (isDesktop) void window.kuloDesktop?.notify?.(msg).catch((e: unknown) => console.warn("[KuloNotify] Desktop notification failed", e));
      else deliverBrowserNotification(msg, { sound: prefs.sound || msg.soundOverride === true, force, onOpen: open });
    });
    return () => {
      destinations.clear();
      unsubHub();
      unsubDesk?.();
      window.removeEventListener("focus", onActive);
      document.removeEventListener("visibilitychange", onActive);
      badge?.dispose();
      st.current.badge = null;
      st.current.unread = 0;
    };
  }, [isDesktop, subscribeNotification, readChatRoutes]);
  useEffect(() => { if (!preferences.badge) clearBadge(); }, [isDesktop, preferences.badge]);
}
