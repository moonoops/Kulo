type Presentation = {
  principal: string;
  topicId: string;
  until: number;
  revision: number;
  revalidate?: () => Promise<boolean>;
};

/** Foreground presentation confirms the APNs send that already consumed the
 * channel grant. A fresh Hub process cannot confirm a prior process's push. */
export class QuietPresentation {
  readonly #pending = new Map<string, Presentation>();

  track(notificationId: string, principal: string, topicId: string, until: number, revision: number,
    revalidate: () => Promise<boolean>): void {
    const now = Date.now();
    for (const [id, row] of this.#pending) if (row.until <= now) this.#pending.delete(id);
    const id = notificationId.toLowerCase();
    if (!id || !principal || !topicId || !Number.isSafeInteger(until) || until <= now ||
        !Number.isSafeInteger(revision) || revision < 0 || this.#pending.has(id)) return;
    this.#pending.set(id, { principal, topicId, until, revision, revalidate });
  }

  clear() { this.#pending.clear(); }
  revoke(notificationId: string) { this.#pending.delete(notificationId.toLowerCase()); }

  async take(notificationId: string, topicId: string | undefined, principal: string) {
    const denied = { allowed: false, revision: -1, expiresAt: 0 };
    const id = notificationId.toLowerCase();
    const row = this.#pending.get(id);
    if (!row?.revalidate || row.until <= Date.now() || principal !== row.principal ||
        (topicId !== undefined && topicId !== row.topicId)) return denied;
    // Reserve synchronously. Keep a tombstone until expiry to reject replays.
    const check = row.revalidate;
    delete row.revalidate;
    try {
      if (await check() !== true) return denied;
    } catch {
      console.warn("APNs foreground presentation could not be verified.");
      return denied;
    }
    const now = Date.now();
    if (this.#pending.get(id) !== row || row.until <= now) return denied;
    return { allowed: true, revision: row.revision, expiresAt: Math.min(row.until, now + 3_000) };
  }
}
