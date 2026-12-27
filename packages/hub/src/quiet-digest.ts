import { createHash, randomUUID } from "node:crypto";
import { defineDoc, type JsonObject, type Tx } from "@earendil-works/pi-durable";

type Recipient = { hubId: string; recipientId: string };
type EventKey = Recipient & { eventId: string; eventVersion: string | number };
type BusinessRef = EventKey & {
  scope: string;
  kind: "result" | "decision" | "progress" | "followup" | "other";
  topicId?: string;
  ticketId?: string;
  entryId?: number | string;
  policyRevision?: number;
  expiresAt?: number;
};
type Receipt = {
  attemptedAt?: number;
  deliveryTarget?: string;
  acceptedAt?: number;
  unknownAt?: number;
  failedAt?: number;
  deliveryExpiresAt?: number;
  displayedAt?: number;
  readAt?: number;
  resolvedAt?: number;
  revokedAt?: number;
};
export type QuietDigestMember = BusinessRef & Receipt & {
  createdAt: number;
  dueAt: number;
  digestId?: string;
  closedAt?: number;
  closedReason?: "expired" | "superseded" | "ineligible" | "unconfirmed" | "digest" | "observed";
};
type DigestLease = { digestId: string; leaseId: string };
export type QuietDigestClaim = DigestLease & { scope: string; members: QuietDigestMember[] };
type Digest = Recipient & DigestLease & {
  scope: string;
  keys: string[];
  phase: "pending" | "leased" | "sending" | "accepted" | "unknown" | "cancelled";
  createdAt: number;
  dueAt: number;
  leaseUntil: number;
  attemptedAt?: number;
  failedAt?: number;
  acceptedAt?: number;
  unknownAt?: number;
  closedAt?: number;
};
type Review = { now: number; eligible: (member: QuietDigestMember) => boolean | Promise<boolean> };
type Ledger = {
  members: Record<string, QuietDigestMember>;
  digests: Record<string, Digest>;
  retired: Record<string, true>;
};

export const QuietDigestDoc = defineDoc<Ledger & JsonObject>({
  kind: "kulo.quiet_digest", version: 1, scope: "session",
  initial: () => ({ members: {}, digests: {}, retired: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

const PREFIX = "quiet-digest:";
const LEASE_MS = 30_000;
const sameRecipient = (a: Recipient, b: Recipient) => a.hubId === b.hubId && a.recipientId === b.recipientId;
const validTime = (time: number) => Number.isSafeInteger(time) && time >= 0;
const validId = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 1024 && !/[\u0000-\u001f]/.test(value);
const validReference = (value: unknown) => validId(value) || (typeof value === "number" && validTime(value));
const keyFor = (e: EventKey) => createHash("sha256")
  .update(JSON.stringify([e.hubId, e.recipientId, e.eventId, String(e.eventVersion)])).digest("hex");

export async function findQuietMemberInTx(tx: Tx, key: EventKey) {
  return (await tx.doc(QuietDigestDoc)).members[keyFor(key)];
}

function finish(member: QuietDigestMember, now: number, reason: QuietDigestMember["closedReason"]) {
  if (member.closedAt !== undefined) return;
  member.closedAt = now;
  member.closedReason = reason;
}

// Keep the identity tombstone beyond the detailed audit window: replaying a
// previously closed event after a policy edit or a long outage cannot revive it.
function compact(ledger: Ledger, now: number) {
  const before = now - 30 * 86_400_000;
  for (const [id, digest] of Object.entries(ledger.digests)) {
    if (digest.closedAt !== undefined && digest.closedAt < before) delete ledger.digests[id];
  }
  for (const [key, member] of Object.entries(ledger.members)) {
    if (!member.digestId && member.expiresAt !== undefined && now >= member.expiresAt) finish(member, now, "expired");
    if (member.closedAt === undefined || member.closedAt >= before || (member.digestId && ledger.digests[member.digestId])) continue;
    ledger.retired[key] = true;
    delete ledger.members[key];
  }
}

/** Persist references only. Device, notification channel and policy revision never enter the identity. */
export async function enqueueInTx(tx: Tx, input: BusinessRef & { now: number; dueAt?: number }): Promise<boolean> {
  if (!validId(input.hubId) || !validId(input.recipientId) || !validId(input.eventId) || !validId(input.scope) ||
      !validReference(input.eventVersion) || input.eventId.startsWith(PREFIX) ||
      !["result", "decision", "progress", "followup", "other"].includes(input.kind) ||
      (input.topicId !== undefined && !validId(input.topicId)) ||
      (input.ticketId !== undefined && !validId(input.ticketId)) ||
      (input.entryId !== undefined && !validReference(input.entryId)) ||
      ![input.now, input.dueAt ?? input.now].every(validTime) ||
      (input.policyRevision !== undefined && !validTime(input.policyRevision)) ||
      (input.expiresAt !== undefined && !validTime(input.expiresAt))) return false;
  const ledger = await tx.doc(QuietDigestDoc);
  const key = keyFor(input);
  if (ledger.retired[key] || ledger.members[key]) return false;
  compact(ledger, input.now);
  const { hubId, recipientId, eventId, eventVersion, scope, kind, topicId, ticketId, entryId, policyRevision, expiresAt } = input;
  const member: QuietDigestMember = {
    hubId, recipientId, eventId, eventVersion, scope, kind, createdAt: input.now, dueAt: input.dueAt ?? input.now,
    ...(topicId !== undefined && { topicId }), ...(ticketId !== undefined && { ticketId }),
    ...(entryId !== undefined && { entryId }), ...(policyRevision !== undefined && { policyRevision }),
    ...(expiresAt !== undefined && { expiresAt }),
  };
  for (const previous of Object.values(ledger.members)) {
    if (!sameRecipient(previous, input) || previous.eventId !== eventId) continue;
    if (typeof previous.eventVersion === "number" && typeof eventVersion === "number" && previous.eventVersion > eventVersion) {
      finish(member, input.now, "superseded");
      break;
    }
    if (previous.closedAt === undefined) finish(previous, input.now, "superseded");
  }
  if (expiresAt !== undefined && expiresAt <= input.now) finish(member, input.now, "expired");
  ledger.members[key] = member;
  return member.closedAt === undefined;
}

export async function recordOutcomeInTx(tx: Tx, input: EventKey & {
  now: number; deliveryTarget?: string;
  outcome: "attempted" | "accepted" | "unknown" | "failed" | "displayed" | "read" | "resolved" | "revoked";
  deliveryExpiresAt?: number;
}): Promise<boolean> {
  const member = (await tx.doc(QuietDigestDoc)).members[keyFor(input)];
  if (!member || !validTime(input.now) || (input.deliveryExpiresAt !== undefined && !validTime(input.deliveryExpiresAt))) return false;
  const { now, outcome } = input;
  switch (outcome) {
    case "attempted": case "unknown": case "accepted":
      member.attemptedAt ??= now;
      if (input.deliveryTarget) member.deliveryTarget ??= input.deliveryTarget;
      if (outcome === "accepted") member.acceptedAt ??= now;
      if (outcome === "unknown") member.unknownAt ??= now;
      if (input.deliveryExpiresAt !== undefined) {
        member.deliveryExpiresAt = Math.max(member.deliveryExpiresAt ?? 0, input.deliveryExpiresAt);
      }
      break;
    case "failed": member.failedAt ??= now; break;
    case "displayed": member.displayedAt ??= now; break;
    case "read": member.readAt ??= now; break;
    case "resolved": member.resolvedAt ??= now; break;
    case "revoked": member.revokedAt ??= now; break;
    default: return false;
  }
  if (member.readAt !== undefined || member.resolvedAt !== undefined ||
      member.displayedAt !== undefined || member.revokedAt !== undefined) finish(member, now, "observed");
  return true;
}

// The original transport's lifetime is independent of the underlying fact.
// A missing remote deadline on a possibly successful delivery forbids replay.
function readyAt(member: QuietDigestMember): number {
  // A failed secondary channel cannot erase an acceptance or uncertain
  // receipt from another channel of the same business event.
  const inFlight = member.acceptedAt !== undefined || member.unknownAt !== undefined ||
    (member.attemptedAt !== undefined && member.failedAt === undefined);
  return Math.max(member.dueAt, inFlight ? (member.deliveryExpiresAt ?? Infinity) : 0);
}

function pendingAt(member: QuietDigestMember, now: number): number | undefined {
  if (member.closedAt !== undefined) return;
  if (member.expiresAt !== undefined && now >= member.expiresAt) {
    finish(member, now, "expired");
    return;
  }
  const due = readyAt(member);
  return Number.isFinite(due) ? due : undefined;
}

function finishDigest(ledger: Ledger, digest: Digest, outcome: "unknown" | "accepted", now: number) {
  digest.phase = outcome;
  digest.closedAt = now;
  if (outcome === "accepted") digest.acceptedAt = now;
  else digest.unknownAt = now;
  for (const key of digest.keys) {
    const member = ledger.members[key];
    if (member) finish(member, now, "digest");
  }
}

export async function nextDigestDueInTx(tx: Tx, input: Recipient & { now: number }): Promise<number | null> {
  const ledger = await tx.doc(QuietDigestDoc);
  let next = Infinity;
  for (const member of Object.values(ledger.members)) {
    if (member.digestId || !sameRecipient(input, member)) continue;
    const due = pendingAt(member, input.now);
    if (member.closedAt === undefined) next = Math.min(next, due ?? Infinity, member.expiresAt ?? Infinity);
  }
  for (const digest of Object.values(ledger.digests)) {
    if (!sameRecipient(input, digest)) continue;
    if (digest.phase === "sending" && digest.leaseUntil <= input.now) finishDigest(ledger, digest, "unknown", input.now);
    if (digest.phase === "leased") next = Math.min(next, digest.leaseUntil);
    if (digest.phase === "pending") next = Math.min(next, digest.dueAt);
  }
  return Number.isFinite(next) ? Math.max(input.now, next) : null;
}

async function survivors(ledger: Ledger, digest: Digest, review: Review): Promise<QuietDigestMember[]> {
  const members: QuietDigestMember[] = [];
  const keys: string[] = [];
  let deferredUntil = review.now;
  for (const key of digest.keys) {
    const member = ledger.members[key];
    if (!member || member.digestId !== digest.digestId || member.scope !== digest.scope ||
        !sameRecipient(member, digest) || member.closedAt !== undefined) continue;
    const due = pendingAt(member, review.now);
    if (due === undefined) {
      finish(member, review.now, "unconfirmed");
      continue;
    }
    if (await review.eligible({ ...member }) !== true) {
      finish(member, review.now, "ineligible");
      continue;
    }
    keys.push(key);
    members.push({ ...member });
    deferredUntil = Math.max(deferredUntil, due);
  }
  digest.keys = keys;
  if (!members.length) {
    digest.phase = "cancelled";
    digest.closedAt = review.now;
  } else if (deferredUntil > review.now) {
    digest.phase = "pending";
    digest.dueAt = deferredUntil;
    return [];
  }
  return members;
}

function lease(digest: Digest, members: QuietDigestMember[], now: number, duration: number): QuietDigestClaim {
  digest.phase = "leased";
  digest.leaseId = randomUUID();
  digest.leaseUntil = now + duration;
  return { digestId: digest.digestId, leaseId: digest.leaseId, scope: digest.scope, members };
}

/** Call only after rechecking the effective policy and repairing overdue formal results. */
export async function claimDigestInTx(tx: Tx, input: Recipient & Review & {
  scope?: string; leaseMs?: number;
}): Promise<QuietDigestClaim | undefined> {
  const duration = input.leaseMs ?? LEASE_MS;
  if (!validTime(input.now) || !validTime(duration) || !duration || !validTime(input.now + duration)) return;
  const ledger = await tx.doc(QuietDigestDoc);
  const matches = (entry: { scope: string } & Recipient) =>
    sameRecipient(input, entry) && (input.scope === undefined || input.scope === entry.scope);
  for (const digest of Object.values(ledger.digests)) {
    if (!matches(digest) || !(digest.phase === "leased" && digest.leaseUntil <= input.now ||
        digest.phase === "pending" && digest.dueAt <= input.now)) continue;
    const members = await survivors(ledger, digest, input);
    if (members.length) return lease(digest, members, input.now, duration);
  }
  const keys: string[] = [];
  const members: QuietDigestMember[] = [];
  let scope = input.scope;
  for (const [key, member] of Object.entries(ledger.members)) {
    if (member.digestId || !matches(member) || (scope !== undefined && member.scope !== scope)) continue;
    const due = pendingAt(member, input.now);
    if (due === undefined || due > input.now) continue;
    if (await input.eligible({ ...member }) !== true) {
      finish(member, input.now, "ineligible");
      continue;
    }
    scope = member.scope;
    keys.push(key);
    members.push(member);
  }
  if (!scope || !members.length) return;
  const digestId = PREFIX + randomUUID();
  const digest: Digest = {
    digestId, hubId: input.hubId, recipientId: input.recipientId, scope, keys, phase: "pending",
    leaseId: "", leaseUntil: 0, createdAt: input.now, dueAt: input.now,
  };
  for (const member of members) member.digestId = digestId;
  const claim = lease(digest, members.map((member) => ({ ...member })), input.now, duration);
  ledger.digests[digestId] = digest;
  return claim;
}

/** The sending fence must commit before transport starts. A crash after this point is not proof of failure. */
export async function validateDigestInTx(tx: Tx, input: DigestLease & Review): Promise<QuietDigestClaim | undefined> {
  const ledger = await tx.doc(QuietDigestDoc);
  const digest = ledger.digests[input.digestId];
  if (!validTime(input.now) || !digest || digest.phase !== "leased" || digest.leaseId !== input.leaseId ||
      digest.leaseUntil <= input.now) return;
  const members = await survivors(ledger, digest, input);
  if (!members.length) return;
  digest.phase = "sending";
  digest.attemptedAt = input.now;
  return { digestId: digest.digestId, leaseId: digest.leaseId, scope: digest.scope, members };
}

export async function settleDigestInTx(tx: Tx, input: DigestLease & {
  now: number; outcome: "accepted" | "unknown" | "failed" | "deferred"; dueAt?: number;
}): Promise<boolean> {
  const ledger = await tx.doc(QuietDigestDoc);
  const digest = ledger.digests[input.digestId];
  if (!validTime(input.now) || !digest || digest.leaseId !== input.leaseId ||
      !(digest.phase === "sending" || (digest.phase === "unknown" && input.outcome === "accepted") ||
        (digest.phase === "leased" && digest.leaseUntil > input.now && input.outcome === "deferred"))) return false;
  if (input.outcome === "failed" || input.outcome === "deferred") {
    const dueAt = input.dueAt ?? input.now + LEASE_MS;
    if (!validTime(dueAt) || dueAt < input.now) return false;
    if (input.outcome === "failed") digest.failedAt = input.now;
    digest.phase = "pending";
    digest.dueAt = dueAt;
    return true;
  }
  if (input.outcome !== "accepted" && input.outcome !== "unknown") return false;
  finishDigest(ledger, digest, input.outcome, input.now);
  return true;
}
