import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_TIMEOUTS, type AndroidNotificationClassification } from "@kulo/protocol";
import { KuloAndroidNotifications } from "../packages/hub/src/android-notifications.js";
import {
  BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS, hasInFlightBackstageReview, type BackstageReviewTaskRecord,
} from "../packages/hub/src/backstage-review.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

afterEach(() => { vi.useRealTimers(); });

function classifier(completeBackgroundJson: ConstructorParameters<typeof KuloAndroidNotifications>[0]["completeBackgroundJson"]) {
  const service = new KuloAndroidNotifications({
    stateDir: useTempDir("kulo-notification-timeout-"),
    hubId: () => "hub", redact: text => text, completeBackgroundJson,
  });
  registerCleanup(() => service.close());
  const request: AndroidNotificationClassification = {
    version: 1, requestId: "r", bindingId: "b", hubId: "hub", deviceId: "phone",
    ruleRevision: 1, notificationId: "a".repeat(64), notificationVersion: "b".repeat(64),
    ruleText: "Retain useful items", defaultRule: true,
    notification: {
      packageName: "app.test", appName: "Test", title: "Delivery", text: "Parcel arrived",
      subtext: "", postedAtMs: Date.now(), channelId: "post", category: "msg",
      ongoing: false, clearable: true, groupSummary: false,
    },
  };
  return (signal = new AbortController().signal) => service.classify(request, signal);
}

describe("Background inference budgets", () => {
  it("accepts a slow notification decision past the old short deadline and tags its purpose", async () => {
    vi.useFakeTimers();
    const complete = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 35_000));
      return '{"action":"retain"}';
    });
    const run = classifier(complete);
    const pending = run();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await pending).toMatchObject({ decision: { action: "retain" } });
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ diagnosticPurpose: "android_notification", throwOnFailure: true }));
    expect(await run()).toMatchObject({ decision: { action: "retain" } });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("keeps provider timeouts distinct from missing configuration and permits a new attempt", async () => {
    const run = classifier(vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error(), { code: "first_response_timeout" }))
      .mockRejectedValueOnce(Object.assign(new Error(), { code: "idle_timeout" }))
      .mockRejectedValueOnce(Object.assign(new Error(), { code: "assistant_model_disabled" }))
      .mockResolvedValueOnce('{"action":"retain"}'));
    expect((await run()).error).toBe("notification_model_timeout");
    expect((await run()).error).toBe("notification_model_timeout");
    expect((await run()).error).toBe("notification_model_required");
    expect((await run()).decision).toEqual({ action: "retain" });
  });

  it("cancels on caller abort and fences a provider that ignores the total deadline", async () => {
    vi.useFakeTimers();
    let active: AbortSignal | undefined;
    const run = classifier(async ({ signal }) => {
      active = signal;
      return new Promise(() => {});
    });
    const caller = new AbortController();
    const cancelled = run(caller.signal);
    caller.abort();
    expect((await cancelled).error).toBe("notification_cancelled");
    const pending = run();
    await vi.advanceTimersByTimeAsync(MODEL_TIMEOUTS.totalMs - 1);
    expect(active?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(active?.reason.name).toBe("TimeoutError");
    expect((await pending).error).toBe("notification_model_timeout");
  });

  it("reserves the inference window only until a draft is persisted", () => {
    const task: BackstageReviewTaskRecord = {
      candidateKey: "reminder", fingerprint: "f", track: "requested", status: "in_flight",
      topicId: "root", conversationId: 1, retryable: true, attempts: 1, updatedAt: 1,
    };
    const doc = { reviewTasks: { reminder: task } };
    const afterRecoveryLease = task.updatedAt + BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS;
    expect(hasInFlightBackstageReview(doc, "reminder", afterRecoveryLease)).toBe(true);
    expect(hasInFlightBackstageReview(doc, "reminder", afterRecoveryLease + MODEL_TIMEOUTS.totalMs)).toBe(false);
    expect(hasInFlightBackstageReview(doc, "reminder", task.updatedAt + 10, 10)).toBe(false);
    task.lastOutcome = "prepared";
    expect(hasInFlightBackstageReview(doc, "reminder", afterRecoveryLease)).toBe(false);
  });
});
