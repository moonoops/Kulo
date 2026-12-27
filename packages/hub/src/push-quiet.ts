import { isSensitiveNotificationPayload, redactSensitiveText, type ApnsPushCategory, type ApnsPushDestination } from "@kulo/protocol";

/** Internal policy input. Metadata is copied explicitly so sender credentials,
 * callbacks and raw channel configuration never enter a review. Times are ms. */
export type PushQuietEvent = {
  eventId: string;
  /** Outer opaque APNs UUID. Only supplied with that device's final write. */
  notificationId?: string;
  category: ApnsPushCategory;
  createdAt: number;
  destination?: ApnsPushDestination;
  test?: boolean;
  expiresAt?: number;
  title?: string;
  subtitle?: string;
  summary?: string;
  messageAt?: number;
  privateContext?: boolean;
  dedupeKey?: string;
  urgent?: boolean;
  breakthrough?: boolean;
};
export type PushQuietLease = {
  event: PushQuietEvent; expiresAt: number; version?: number; singleUse?: boolean; consumed?: boolean;
  /** Enabled destinations as of review start. No recipient URLs or credentials. */
  targets?: ReadonlyMap<string, number>;
};
export type AuthorizePushQuiet = (
  event: PushQuietEvent, target: string, consume?: boolean,
) => Promise<{ allowed: boolean; expiresAt?: number; version: number; singleUse?: boolean }>;
export type PushQuietOutcome = "accepted" | "unknown" | "failed";
export type OnQuietOutcome = (event: PushQuietEvent, outcome: PushQuietOutcome, deliveryExpiresAt?: number) => Promise<void>;
export const PUSH_TTL = 300_000;

function reviewEvent(input: PushQuietEvent, redact: (s: string) => string): PushQuietEvent {
  const { eventId, createdAt, destination, test, category, messageAt, dedupeKey, urgent, breakthrough } = input;
  const sensitive = input.privateContext || isSensitiveNotificationPayload({
    appId: "kulo", title: input.title, subtitle: input.subtitle, body: input.summary,
  });
  const safe = (s?: string) => s && redactSensitiveText(redact(s)).trim().slice(0, 500);
  return {
    eventId, category, createdAt, destination, test, messageAt, dedupeKey, urgent, breakthrough,
    expiresAt: Math.min(createdAt + PUSH_TTL, input.expiresAt ?? Infinity),
    ...(sensitive ? { privateContext: true } : {}),
    ...(!sensitive && !test ? { title: safe(input.title), subtitle: safe(input.subtitle), summary: safe(input.summary) } : {}),
  };
}

export class PushPermit {
  readonly event: PushQuietEvent;
  #expiresAt: number;
  #version?: number;
  #denied = false;
  get expiresAt() { return this.#expiresAt; }
  get denied() { return this.#denied; }
  readonly lease: PushQuietLease;
  get consumed() { return this.lease.consumed === true; }
  get singleUse() { return this.lease.singleUse === true; }

  constructor(input: PushQuietEvent & { quietLease?: PushQuietLease }, private readonly target: string, private readonly now: () => number,
    private readonly authorize?: AuthorizePushQuiet, redact: (s: string) => string = s => s) {
    this.event = input.quietLease?.event ?? reviewEvent(input, redact);
    this.lease = input.quietLease ?? { event: this.event, expiresAt: this.event.expiresAt! };
    this.#version = this.lease.version;
    this.#expiresAt = this.lease.expiresAt;
  }

  valid() { return !this.#denied && this.now() < this.#expiresAt; }
  stillRegistered(revision: number) {
    return !this.lease.targets || this.lease.targets.get(this.target) === revision;
  }

  /** Re-read policy on every attempt. An old delivery lease may get shorter,
   * never longer. Invalidate a queued job after a settings revision changes. */
  async check(consume = false, notificationId?: string) {
    if (!this.consumed && this.valid()) {
      if (!this.authorize) return true;
      try {
        const event = consume && notificationId ? { ...this.event, notificationId } : this.event;
        const result = await this.authorize(event, this.target, consume);
        if (!this.consumed && result.allowed === true && Number.isSafeInteger(result.version)
          && (this.#version === undefined || result.version === this.#version)) {
          this.#version = result.version;
          this.#expiresAt = Math.min(this.#expiresAt, result.expiresAt ?? Infinity);
          if (this.target === "push") {
            this.lease.version = this.#version;
            this.lease.expiresAt = this.#expiresAt;
          }
          if (result.singleUse) this.lease.singleUse = true;
          if (this.valid()) {
            // The Hub atomically binds a single-use decision to one real
            // destination. Also stop local siblings and transport retries.
            if (consume && this.singleUse) this.lease.consumed = true;
            return true;
          }
        }
      } catch {
        // Failure to read the current policy is a veto, never a transport error.
        console.warn("Push quiet-hours policy could not be verified.");
      }
    }
    this.#denied = true;
    return false;
  }
}

/** One ledger result for all devices and channels of the same event. */
export class PushOutcome {
  #result?: PushQuietOutcome;
  constructor(readonly permit: PushPermit, private readonly report?: OnQuietOutcome) {}
  record(result: PushQuietOutcome) {
    if (!this.#result || result === "accepted" || (result === "unknown" && this.#result === "failed")) this.#result = result;
  }
  async finish() {
    if (this.permit.consumed && !this.#result) this.#result = "unknown";
    if (!this.#result || !this.report || this.permit.event.test) return;
    try { await this.report(this.permit.event, this.#result, this.permit.expiresAt); }
    catch { console.warn("Push dispatch outcome could not be recorded."); }
  }
}
