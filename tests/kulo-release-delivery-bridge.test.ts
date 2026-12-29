import { describe, expect, it } from "vitest";
import { createReleaseFollowup } from "../packages/desktop/src/runtime-health.js";

const msg = (type: unknown, requestId: unknown, result?: unknown) => ({ type, requestId, result });

describe("createReleaseFollowup", () => {
  it("stores delivery then retryDelivery independently and ignores duplicates", () => {
    const followup = createReleaseFollowup("rel-1");
    const pub = { status: "published", publicationCount: 2 };
    const first = followup(msg("release-delivery", "rel-1", pub));
    expect(first).toEqual({ reset: false, delivery: pub });
    if (!first || first.reset) throw new Error("expected delivery snapshot");
    expect(first.retryDelivery).toBeUndefined();
    expect(followup(msg("release-delivery", "rel-1", { status: "failed" }))).toBeUndefined();
    expect(followup(msg("release-retry-delivery", "rel-1", { status: "inspect" }))).toStrictEqual({ reset: false, delivery: pub, retryDelivery: { status: "inspect" } });
    expect(followup(msg("release-retry-delivery", "rel-1", { status: "stopped" }))).toBeUndefined();
  });

  it("stores retryDelivery before delivery and returns a complete snapshot", () => {
    const followup = createReleaseFollowup("rel-2");
    const pub = { status: "published", publicationCount: 1 };
    const first = followup(msg("release-retry-delivery", "rel-2", { status: "partial" }));
    expect(first).toEqual({ reset: false, retryDelivery: { status: "inspect" } });
    if (!first || first.reset) throw new Error("expected retry snapshot");
    expect(first.delivery).toBeUndefined();
    expect(followup(msg("release-retry-delivery", "rel-2", { status: "published", publicationCount: 4 }))).toBeUndefined();
    expect(followup(msg("release-delivery", "rel-2", pub))).toStrictEqual({ reset: false, delivery: pub, retryDelivery: { status: "inspect" } });
    expect(followup(msg("release-delivery", "rel-2", { status: "failed" }))).toBeUndefined();
  });

  it("clears both on matching reset and permanently ignores late messages", () => {
    const followup = createReleaseFollowup("rel-3");
    const pub = { status: "published", publicationCount: 1 };
    expect(followup(msg("release-delivery", "rel-3", pub))).toEqual({ reset: false, delivery: pub });
    expect(followup({ type: "release-delivery-reset", requestId: "rel-other" })).toBeUndefined();
    expect(followup(msg("release-retry-delivery", "rel-3", { status: "inspect" }))).toStrictEqual({ reset: false, delivery: pub, retryDelivery: { status: "inspect" } });
    expect(followup({ type: "release-delivery-reset", requestId: "rel-3", extra: "ignored" })).toStrictEqual({ reset: true });
    expect(followup(msg("release-delivery", "rel-3", { status: "inspect" }))).toBeUndefined();
    expect(followup(msg("release-retry-delivery", "rel-3", { status: "inspect" }))).toBeUndefined();
    expect(followup({ type: "release-delivery-reset", requestId: "rel-3" })).toBeUndefined();
    const earlyReset = createReleaseFollowup("rel-3b");
    expect(earlyReset({ type: "release-delivery-reset", requestId: "rel-3b" })).toStrictEqual({ reset: true });
    expect(earlyReset(msg("release-delivery", "rel-3b", pub))).toBeUndefined();
    expect(earlyReset(msg("release-retry-delivery", "rel-3b", { status: "inspect" }))).toBeUndefined();
  });

  it("classifies interruptions, stopped fallback, inspect, and published precedence", () => {
    const cases: ReadonlyArray<readonly [unknown, Record<string, unknown>]> = [
      [{ status: "stopped" }, { status: "interrupted", interruption: "user_abort" }],
      [{ status: "stopped", interruption: "bogus" }, { status: "interrupted", interruption: "user_abort" }],
      [{ status: "failed", interruption: "rate_limit" }, { status: "interrupted", interruption: "rate_limit" }],
      [{ interruption: "idle_timeout" }, { status: "interrupted", interruption: "idle_timeout" }],
      [{ status: "stopped", interruption: "offline" }, { status: "interrupted", interruption: "offline" }],
      [{ status: "failed", interruption: "bogus", publicationCount: 3 }, { status: "inspect" }],
      [{ status: "published", publicationCount: 3, interruption: "offline" }, { status: "published", publicationCount: 3 }],
    ];
    for (const [result, expected] of cases) {
      const followup = createReleaseFollowup("rel-4");
      const first = followup(msg("release-delivery", "rel-4", result));
      const second = followup(msg("release-retry-delivery", "rel-4", result));
      if (!first || first.reset || !second || second.reset) throw new Error("expected delivery snapshots");
      expect(first.delivery).toStrictEqual(expected);
      expect(second.retryDelivery).toStrictEqual(expected);
    }
  });

  it("rejects corrupted payloads, wrong ids, unknown types, and unverified results", () => {
    const followup = createReleaseFollowup("rel-5");
    const badCounts: unknown[] = [undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "2"];
    const badResults: unknown[] = [
      null, undefined, "published", 42, [], {}, { status: "unverified" }, { status: "published" }, { status: "other", interruption: "bogus" },
      ...badCounts.map((publicationCount) => ({ status: "published", publicationCount })),
    ];
    const invalid: unknown[] = [
      null, undefined, "release-delivery", 42, [], {}, { type: "release-delivery", requestId: "rel-5" },
      msg("unknown", "rel-5", { status: "inspect" }), msg("release-delivery", "rel-other", { status: "inspect" }),
      msg("release-delivery", 5, { status: "inspect" }),
      msg("release-retry-delivery", "rel-5", { status: "published", publicationCount: 0 }),
      ...badResults.map((result) => msg("release-delivery", "rel-5", result)),
    ];
    for (const item of invalid) expect(followup(item)).toBeUndefined();
    const ok = { status: "published", publicationCount: 1 };
    expect(createReleaseFollowup("")(msg("release-delivery", "", ok))).toBeUndefined();
    expect(followup(msg("release-delivery", "rel-5", ok))).toEqual({ reset: false, delivery: ok });
  });

  it("strips untrusted fields and prevents stale cross-attempt mutation", () => {
    const attempt1 = createReleaseFollowup("rel-a");
    const attempt2 = createReleaseFollowup("rel-b");
    const snap1 = attempt1({
      ...msg("release-delivery", "rel-a", { status: "published", publicationCount: 2, error: "model trace", raw: { x: 1 } }),
      error: "ipc secret", channel: "desktop:ipc", retryDelivery: { status: "inspect" },
    });
    if (!snap1 || snap1.reset) throw new Error("expected delivery snapshot");
    expect(snap1.delivery).toStrictEqual({ status: "published", publicationCount: 2 });
    expect(Object.keys(snap1).every((k) => k === "reset" || k === "delivery" || k === "retryDelivery")).toBe(true);
    expect(snap1.retryDelivery).toBeUndefined();
    expect(attempt1({ type: "release-delivery-reset", requestId: "rel-a" })).toStrictEqual({ reset: true });
    expect(attempt2(msg("release-delivery", "rel-a", { status: "inspect" }))).toBeUndefined();
    expect(attempt2({ type: "release-delivery-reset", requestId: "rel-a" })).toBeUndefined();
    const mutableResult = { status: "published", publicationCount: 3, error: "leak" };
    const mutableMsg = { ...msg("release-delivery", "rel-b", mutableResult), extra: "ipc" };
    expect(attempt2(mutableMsg)).toEqual({ reset: false, delivery: { status: "published", publicationCount: 3 } });
    Object.assign(mutableResult, { status: "failed", publicationCount: 99 });
    mutableMsg.requestId = "rel-a";
    const snap2 = attempt2({ ...msg("release-retry-delivery", "rel-b", { status: "failed", error: "stack", publicationCount: 7 }), extra: "ipc" });
    expect(snap2).toStrictEqual({ reset: false, delivery: { status: "published", publicationCount: 3 }, retryDelivery: { status: "inspect" } });
    expect(attempt1(msg("release-retry-delivery", "rel-b", { status: "inspect" }))).toBeUndefined();
  });
});
