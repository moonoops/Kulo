import { isEffectiveQuietHours, isQuietAt, type EffectiveQuietHours } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api-rest";

type Routes = () => { connected: boolean; subscriptionsReady: boolean; deliveryScope?: string };

/** Only a fresh successful Hub read can authorize delivery. A WS update may
 * revoke an in-flight read, but a cached update cannot grant permission. */
export function createNotificationPermission(read: Routes, onResume: () => void) {
  let generation = 0, revision = -1, broadcastRevision = -1;
  let request: Promise<EffectiveQuietHours> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const onlineScope = () => {
    const routes = read();
    return !disposed && routes.connected && routes.subscriptionsReady && routes.deliveryScope || undefined;
  };
  // Only recompute the current unread badge after quiet hours. Never queue a
  // browser notification for later. Re-evaluate local wall time across DST.
  const watchClock = (policy: EffectiveQuietHours) => {
    clearTimeout(timer);
    if (!policy.enabled) return;
    let quiet = isQuietAt(policy);
    const tick = () => {
      if (!onlineScope()) return;
      const wasQuiet = quiet;
      quiet = isQuietAt(policy);
      if (wasQuiet && !quiet) onResume();
      timer = setTimeout(tick, 60_000 - Date.now() % 60_000);
    };
    tick();
  };
  const invalidate = (policy?: unknown) => {
    if (isEffectiveQuietHours(policy) && (policy.revision < revision || policy.revision <= broadcastRevision)) return false;
    generation++;
    request = undefined;
    clearTimeout(timer);
    if (isEffectiveQuietHours(policy)) {
      revision = broadcastRevision = policy.revision;
      watchClock(policy);
    } else if (policy === undefined) revision = broadcastRevision = -1;
    return true;
  };
  return {
    invalidate,
    async check(urgent?: { eventId: string; topicId: string; desktop: boolean; eligible: () => boolean }) {
      const scope = onlineScope(), version = generation, start = Date.now();
      if (!scope) return;
      // Share simultaneous checks only. Never reuse a completed GET.
      const pending = request ??= kuloRest.getQuietHours(AbortSignal.timeout(3000));
      try {
        const policy = await pending;
        const valid = () => generation === version && scope === onlineScope() && policy.revision >= revision &&
          Date.now() >= start && Date.now() - start < 3000 &&
          (urgent ? policy.mode === "smart" && isQuietAt(policy) && urgent.eligible() : !isQuietAt(policy));
        if (generation !== version || scope !== onlineScope() || !isEffectiveQuietHours(policy) || policy.revision < revision) return;
        if (revision !== policy.revision) watchClock(policy);
        revision = policy.revision;
        if (!valid()) return;
        // The native process consumes its own grant immediately before showing.
        if (!urgent || urgent.desktop) return valid;
        if (request === pending) request = undefined;
        const claim = await kuloRest.claimQuietNotification(urgent.eventId, urgent.topicId, AbortSignal.timeout(3000));
        if (claim?.allowed !== true || claim.revision !== policy.revision || !Number.isSafeInteger(claim.expiresAt)) return;
        return () => valid() && Date.now() < claim.expiresAt;
      } catch {
        // Fail closed on an offline, expired or malformed response.
        return;
      } finally {
        if (request === pending) request = undefined;
      }
    },
    dispose() { disposed = true; invalidate(); },
  };
}
