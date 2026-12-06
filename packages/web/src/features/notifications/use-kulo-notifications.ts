import { useEffect, useRef } from "react";
import type { MainSessionNotificationEvent, TopicSummary } from "@kulo/protocol";
import { useNotificationPreferences } from "./notification-preferences";
import { formatMainSessionNotification } from "./session-notification-format";

const TITLE_BADGE_PREFIX = /^(?:\((?:\d+|99\+)\)|•)\s+/;
export interface BrowserBadgeController { set(count: number | boolean): void; getCount(): number; isActive(): boolean; dispose(): void }

function rememberBounded(set: Set<string>, id: string): boolean {
  if (set.has(id)) return false;
  set.add(id);
  if (set.size > 200) set.delete(set.values().next().value!);
  return true;
}

export function createBrowserBadgeController(): BrowserBadgeController {
  let count = 0;
  let originalHref: string | null = null;
  let badgedHref: string | null = null;
  let rendering = false;
  const findIcon = () => (typeof document === "undefined" ? null : document.querySelector<HTMLLinkElement>('link[rel="icon"], link[rel="shortcut icon"]'));
  const applyFavicon = (show: boolean) => {
    const link = findIcon();
    if (!link) return;
    if (originalHref === null) originalHref = link.getAttribute("href") ?? "/favicon-32.png";
    if (!show) return void (link.getAttribute("href") !== originalHref && link.setAttribute("href", originalHref));
    if (badgedHref) return link.setAttribute("href", badgedHref);
    if (rendering || typeof Image === "undefined" || typeof document === "undefined") return;
    rendering = true;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      rendering = false;
      try {
        const canvas = Object.assign(document.createElement("canvas"), { width: 32, height: 32 });
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, 32, 32);
        const dot = (r: number, op: GlobalCompositeOperation, fill?: string) => {
          ctx.save();
          ctx.globalCompositeOperation = op;
          if (fill) ctx.fillStyle = fill;
          ctx.beginPath();
          ctx.arc(25, 7, r, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        };
        dot(7.2, "destination-out");
        dot(5.5, "source-over", "#FF3B30");
        badgedHref = canvas.toDataURL("image/png");
        if (count > 0) findIcon()?.setAttribute("href", badgedHref);
      } catch { /* restricted canvas */ }
    };
    img.onerror = () => { rendering = false; };
    img.src = originalHref;
  };
  const apply = (n: number) => {
    count = n;
    if (typeof document !== "undefined") {
      const base = (document.title || "Kulo").replace(TITLE_BADGE_PREFIX, "");
      const next = n > 0 ? `(${n > 99 ? "99+" : n}) ${base}` : base;
      if (document.title !== next) document.title = next;
    }
    applyFavicon(n > 0);
  };
  return {
    set(next) {
      const normalized = typeof next === "boolean" ? (next ? 1 : 0) : Number.isFinite(next) && next > 0 ? Math.min(9999, Math.floor(next)) : 0;
      if (normalized !== count) apply(normalized);
    },
    getCount: () => count,
    isActive: () => count > 0,
    dispose: () => apply(0),
  };
}

let sharedChannel: BroadcastChannel | null | undefined;
const claimedEvents = new Set<string>();
let lastChimeAt = -Infinity;

function getChannel(): BroadcastChannel | null {
  if (sharedChannel !== undefined) return sharedChannel;
  if (typeof BroadcastChannel === "undefined") return (sharedChannel = null);
  try {
    const ch = new BroadcastChannel("kulo:notifications");
    ch.addEventListener("message", (e: MessageEvent<unknown>) => {
      if (e.data && typeof e.data === "object" && !Array.isArray(e.data) && typeof (e.data as { eventId?: unknown }).eventId === "string") {
        rememberBounded(claimedEvents, (e.data as { eventId: string }).eventId);
      }
    });
    return (sharedChannel = ch);
  } catch { return (sharedChannel = null); }
}

function playChime() {
  const now = Date.now();
  if (now - lastChimeAt < 3_000 || typeof AudioContext === "undefined") return;
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.09);
    gain.gain.setValueAtTime(0.001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.08, ctx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.2);
    osc.onended = () => { void ctx.close().catch(() => {}); };
    lastChimeAt = now;
  } catch { /* autoplay blocked */ }
}

function deliverBrowserNotification(
  payload: { title: string; body?: string; topicId?: string; eventId?: string; dedupeKey?: string },
  options: { sound: boolean; force?: boolean; onOpen?: (topicId: string) => void },
): boolean {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
  if (!options.force && payload.eventId) {
    if (!rememberBounded(claimedEvents, payload.eventId)) return false;
    getChannel()?.postMessage({ eventId: payload.eventId });
  }
  try {
    const n = new Notification(payload.title, { ...(payload.body ? { body: payload.body } : {}), ...(payload.dedupeKey ? { tag: payload.dedupeKey } : {}), silent: !options.sound });
    n.onclick = () => {
      window.focus();
      if (payload.topicId) options.onOpen?.(payload.topicId);
      n.close();
    };
    if (options.sound) playChime();
    return true;
  } catch { return false; }
}

const isWindowBackgrounded = () => typeof document !== "undefined" && (document.hidden || !document.hasFocus());

export function useKuloNotifications({ subscribeNotification, topics, agentName, onOpenTopic }: {
  subscribeNotification: (listener: (event: MainSessionNotificationEvent) => void) => () => void;
  topics: readonly TopicSummary[]; agentName: string; onOpenTopic: (topicId: string) => void;
}): void {
  const { preferences, isDesktop } = useNotificationPreferences();
  const latestRef = useRef({ preferences, topics, agentName, onOpenTopic });
  latestRef.current = { preferences, topics, agentName, onOpenTopic };
  const stateRef = useRef({ badge: null as BrowserBadgeController | null, unread: 0, counted: new Set<string>() });

  useEffect(() => {
    const browserBadge = isDesktop ? null : createBrowserBadgeController();
    stateRef.current.badge = browserBadge;
    const pushBadge = (n: number) => (isDesktop ? void window.kuloDesktop?.setBadge?.(n).catch((e: unknown) => { if (n > 0) console.warn("[KuloNotify] Desktop badge update failed", e); }) : browserBadge?.set(n));
    const clearBadge = () => {
      stateRef.current.unread = 0;
      pushBadge(0);
    };
    const openTopic = (topicId: string) => {
      clearBadge();
      latestRef.current.onOpenTopic(topicId);
    };
    const onActive = () => { if (!isWindowBackgrounded()) clearBadge(); };
    window.addEventListener("focus", onActive);
    document.addEventListener("visibilitychange", onActive);
    const unsubDesktop = window.kuloDesktop?.onNotificationOpen?.(({ topicId }) => openTopic(topicId));
    const unsubHub = subscribeNotification((event) => {
      const bg = isWindowBackgrounded();
      const breakthrough = event.breakthroughForeground === true;
      if (!bg && !breakthrough) return;
      const { preferences: prefs, topics: curTopics, agentName: name } = latestRef.current;
      const formatted = formatMainSessionNotification(event, { topics: curTopics, agentName: name });
      if (bg && prefs.badge && rememberBounded(stateRef.current.counted, event.id)) pushBadge(++stateRef.current.unread);
      if (!prefs.enabled && !breakthrough) return;
      if (isDesktop) void window.kuloDesktop?.notify?.(formatted).catch((err: unknown) => console.warn("[KuloNotify] Desktop notification failed", err));
      else deliverBrowserNotification(formatted, { sound: prefs.sound || formatted.soundOverride === true, force: breakthrough, onOpen: openTopic });
    });
    return () => {
      unsubHub();
      unsubDesktop?.();
      window.removeEventListener("focus", onActive);
      document.removeEventListener("visibilitychange", onActive);
      browserBadge?.dispose();
      stateRef.current.badge = null;
      stateRef.current.unread = 0;
    };
  }, [isDesktop, subscribeNotification]);

  useEffect(() => {
    if (preferences.badge) return;
    stateRef.current.unread = 0;
    if (isDesktop) void window.kuloDesktop?.setBadge?.(0).catch(() => {});
    else stateRef.current.badge?.set(0);
  }, [isDesktop, preferences.badge]);
}
