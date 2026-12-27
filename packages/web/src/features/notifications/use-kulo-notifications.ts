import { useEffect, useRef } from "react";
import { isEffectiveQuietHours } from "@kulo/protocol";
import { QUIET_HOURS_CHANGED } from "../../kulo-api-rest";
import { translate as t } from "../../kulo-i18n";
import { chatProjectBinding, type ChatRoutes } from "../chat/project-delivery";
import type { HubConnection } from "../shell/use-workbench-state";
import { createNotificationBadges, replyPosition } from "./notification-badges";
import { createNotificationPermission } from "./notification-permission";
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

export function createBrowserBadgeController(canShowIcon: () => boolean = () => true): BrowserBadgeController {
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
        if (count > 0 && canShowIcon()) icon()?.setAttribute("href", badgedHref);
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
  opts: { sound: boolean; permit: () => boolean; onOpen?: (topicId: string, eventId?: string) => void },
): boolean {
  if (!opts.permit() || typeof Notification === "undefined" || Notification.permission !== "granted") return false;
  if (p.eventId) {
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
    if (opts.sound && opts.permit()) playChime();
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

export function useKuloNotifications(hub: HubConnection, { agentName, onOpenTopic }: {
  agentName: string; onOpenTopic: (topicId: string, current: () => boolean) => void;
}): void {
  const { subscribeNotification, readChatRoutes } = hub;
  const { preferences, isDesktop, ready } = useNotificationPreferences();
  const latest = useRef({ preferences, agentName, onOpenTopic, ready });
  latest.current = { preferences, agentName, onOpenTopic, ready };
  const sync = useRef<(() => void) | null>(null);
  useEffect(() => {
    let iconPermission: (() => boolean) | undefined;
    let badgeVersion = 0;
    const browser = isDesktop ? null : createBrowserBadgeController(() => !!iconPermission?.());
    const invalidateNative = (change: number | string | null) => {
      void window.kuloDesktop?.invalidateNotifications?.(change).catch((e: unknown) => console.warn("[KuloNotify] Cancel failed", e));
    };
    const refreshUnread = () => {
      const routes = readChatRoutes();
      badge.sync(routes, false);
      badge.sync(routes, latest.current.preferences.badge);
    };
    const permission = createNotificationPermission(readChatRoutes, refreshUnread);
    const publishBadge = (count: number) => {
      if (browser) browser.set(count);
      else void window.kuloDesktop?.setBadge?.(count).catch((e: unknown) => console.warn("[KuloNotify] Desktop badge update failed", e));
    };
    const badge = createNotificationBadges((count) => {
      const version = ++badgeVersion;
      if (!count) { publishBadge(0); return; }
      void permission.check().then(permit => {
        if (badgeVersion !== version || !permit?.() || !latest.current.preferences.badge) return;
        iconPermission = permit;
        publishBadge(count);
      });
    });
    const destinations = notificationDestinations(readChatRoutes);
    const queued = new Map<string, { topicId: string; at?: number }>();
    let scope = readChatRoutes().deliveryScope;
    let watching = false;
    const changed = (event: Event) => {
      const policy: unknown = (event as CustomEvent).detail;
      if (!permission.invalidate(policy)) return;
      queued.clear();
      invalidateNative(isEffectiveQuietHours(policy) ? policy.revision : null);
      refreshUnread();
    };
    window.addEventListener(QUIET_HOURS_CHANGED, changed);
    sync.current = () => {
      const routes = readChatRoutes();
      if (scope !== routes.deliveryScope || !routes.connected || !routes.subscriptionsReady) {
        permission.invalidate();
        queued.clear();
        destinations.clear();
        invalidateNative(null);
        scope = routes.deliveryScope;
        watching = false;
      }
      if (!watching && routes.connected && routes.subscriptionsReady && scope) {
        // Hub may suppress all notification frames overnight. Still re-evaluate
        // the true unread badge at the end of the quiet period.
        watching = true;
        void permission.check();
      }
      for (const [id, { topicId, at }] of queued) {
        if (!destinations.current(topicId, id) || (at !== undefined && (routes.topicReadAt?.[topicId] ?? 0) >= at)) {
          queued.delete(id);
          invalidateNative(id);
        }
      }
      badge.sync(routes, latest.current.preferences.badge);
    };
    const open = (id: string, eventId?: string) => {
      latest.current.onOpenTopic(id, () => destinations.current(id, eventId));
    };
    const onActive = () => { if (!isBg()) badge.activate(); };
    window.addEventListener("focus", onActive);
    document.addEventListener("visibilitychange", onActive);
    const unsubDesk = window.kuloDesktop?.onNotificationOpen?.(({ topicId, eventId }) => open(topicId, eventId));
    const unsubHub = subscribeNotification((ev) => {
      if (typeof ev.id !== "string" || !ev.id) return;
      const bg = isBg();
      const force = ev.breakthroughForeground === true;
      // The cursor frame may precede this event in the same render batch.
      const routes = readChatRoutes();
      const { topicReadAt, topics, deliveryScope } = routes;
      if (ev.id.startsWith("quiet-urgent:")) {
        const eventId = ev.id, topicId = ev.topicId, at = ev.messageAt ?? ev.createdAt;
        if (!/^quiet-urgent:[a-f0-9]{64}$/.test(eventId) || ev.kind !== "assistant_alert" || (!isDesktop && claimed.has(eventId)) ||
          ev.privateContext !== true || ev.urgency !== "critical" || !Number.isSafeInteger(at) || at <= 0 ||
          !destinations.capture(topicId, eventId)) return;
        const eligible = () => {
          const current = readChatRoutes();
          const topic = current.topics.find(item => item.id === topicId);
          return !!topic && !topic.deletedAt && !topic.archived && !topic.draft && !!current.topicReadAt &&
            (current.topicReadAt[topicId] ?? 0) < at && destinations.current(topicId, eventId) &&
            latest.current.ready && latest.current.preferences.enabled && isBg() &&
            (isDesktop ? !!window.kuloDesktop?.notify : typeof Notification !== "undefined" &&
              Notification.permission === "granted");
        };
        if (!eligible()) return;
        void permission.check({ eventId, topicId, desktop: isDesktop, eligible }).then(permit => {
          if (!permit?.()) return;
          const msg = { title: "Kulo", body: t("有一件需要尽快处理的事。", "Something needs your attention soon."), eventId, topicId };
          if (isDesktop) {
            queued.set(eventId, { topicId, at });
            if (queued.size > 200) queued.delete(queued.keys().next().value!);
            void window.kuloDesktop?.notify?.(msg).catch((e: unknown) => console.warn("[KuloNotify] Desktop notification failed", e));
          } else deliverBrowserNotification(msg, { permit, sound: latest.current.preferences.sound, onOpen: open });
        });
        return;
      }
      const at = replyPosition(ev, routes);
      if (at !== undefined && (topicReadAt?.[ev.topicId] ?? 0) >= at) return;
      if (!bg && !force && at === undefined) return;
      if (!destinations.capture(ev.topicId, ev.id)) return;
      const topic = topics.find((t) => t.id === ev.topicId);
      void permission.check().then(permit => {
        if (!permit?.() || !destinations.current(ev.topicId, ev.id)) return;
        if (at !== undefined && (readChatRoutes().topicReadAt?.[ev.topicId] ?? 0) >= at) return;
        const { preferences: prefs, agentName: name } = latest.current;
        const background = bg && isBg();
        if (topic && prefs.badge && (background || at !== undefined)) badge.receive(deliveryScope, topic, at);
        if (!prefs.enabled || (!background && !force) || !permit()) return;
        const msg = formatMainSessionNotification(ev, { topics, agentName: name });
        if (isDesktop) {
          queued.set(ev.id, { topicId: ev.topicId, at });
          if (queued.size > 200) queued.delete(queued.keys().next().value!);
          void window.kuloDesktop?.notify?.(msg).catch((e: unknown) => console.warn("[KuloNotify] Desktop notification failed", e));
        } else deliverBrowserNotification(msg, { permit, sound: prefs.sound, onOpen: open });
      });
    });
    return () => {
      destinations.clear();
      permission.dispose();
      invalidateNative(null);
      unsubHub();
      unsubDesk?.();
      window.removeEventListener("focus", onActive);
      window.removeEventListener(QUIET_HOURS_CHANGED, changed);
      document.removeEventListener("visibilitychange", onActive);
      browser?.dispose();
      sync.current = null;
    };
  }, [isDesktop, subscribeNotification, readChatRoutes]);
  useEffect(() => {
    sync.current?.();
  }, [isDesktop, subscribeNotification, readChatRoutes, preferences.badge, hub.connected, hub.deliveryScope, hub.subscriptionsReady, hub.topics, hub.topicReadAt]);
}
