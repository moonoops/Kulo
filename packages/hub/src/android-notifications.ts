import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  isAndroidNotificationDecision, isProtectedAndroidNotification, MODEL_TIMEOUTS, redactSecrets, redactSensitiveText,
  type AndroidNotificationClassification, type AndroidNotificationClassificationResult, type AndroidNotificationDecision,
} from "@kulo/protocol";
import { modelTimedOut } from "./ambient-inference.js";
import type { DeviceAlertInput } from "./device-alert.js";
import { PUSH_TTL } from "./push-quiet.js";
import { writeFileAtomic } from "./core/json-store.js";
import { isRecord } from "./core/validation.js";
import { NOTIFICATION_CLASSIFIER_INSTRUCTIONS } from "./prompts/events-and-jobs.js";

const TTL = 7 * 86_400_000, MAX_BYTES = 4 * 1024 * 1024;
const KNOWN = new Set(["notification_model_required", "notification_model_invalid_output", "notification_model_timeout", "notification_cancelled"]);
interface ClassifierHost {
  stateDir: string; hubId(): string; redact(text: string): string;
  completeBackgroundJson: (input: { diagnosticPurpose: string; throwOnFailure: true; systemPrompt: string; userContent: string; maxTokens?: number; signal?: AbortSignal }) => Promise<string | undefined>;
}

const canonical = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`
    : JSON.stringify(v);

export const androidNotificationDecisionId = (
  r: Pick<AndroidNotificationClassification, "hubId" | "deviceId" | "ruleRevision" | "notificationId" | "notificationVersion">,
) => "notification-" + createHash("sha256").update([r.hubId, r.deviceId, String(r.ruleRevision), r.notificationId, r.notificationVersion].join("\0")).digest("hex");

export function parseAndroidNotificationDecision(raw: string, defaultRule: boolean): AndroidNotificationDecision {
  let parsed: unknown;
  if (raw.length <= 16_384) {
    try { parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")); } catch { /* Invalid JSON. */ }
  }
  if (!isAndroidNotificationDecision(parsed) || (defaultRule && !(parsed.action === "retain" || (parsed.action === "clear" && parsed.advertisement === true)))) {
    throw new Error("notification_model_invalid_output");
  }
  return parsed;
}

export class KuloAndroidNotifications {
  readonly #host: ClassifierHost;
  readonly #file: string;
  readonly #cache = new Map<string, { inputHash: string; at: number; decision: AndroidNotificationDecision }>();
  readonly #pending = new Map<string, {
    inputHash: string; result: Promise<AndroidNotificationDecision>; device: string; source: string; superseded?: boolean;
  }>();
  // Only live sources may justify an interruption. Never persist their body with the classifier cache.
  readonly #notices = new Map<string, {
    device: string; source: string; hub: string; postedAt: number; text: string; timer: ReturnType<typeof setTimeout>;
  }>();
  readonly #rate = new Map<string, number[]>();
  readonly #ctls = new Set<AbortController>();
  #closed = false; #storageErr = false; #onWrite?: () => void;

  setOnWrite(hook: (() => void) | undefined) { this.#onWrite = hook; }

  constructor(host: ClassifierHost) {
    this.#host = host; this.#file = path.join(host.stateDir, "android-notification-decisions.json");
    try {
      if (!fs.existsSync(this.#file)) return;
      const bytes = fs.readFileSync(this.#file);
      if (bytes.length > MAX_BYTES) throw new Error();
      const saved: unknown = JSON.parse(bytes.toString("utf8"));
      if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.items) || saved.items.length > 1024) throw new Error();
      for (const it of saved.items) {
        if (!isRecord(it) || typeof it.id !== "string" || !/^notification-[a-f0-9]{64}$/.test(it.id) ||
            typeof it.inputHash !== "string" || !/^[a-f0-9]{64}$/.test(it.inputHash) ||
            !Number.isSafeInteger(it.at) || !isAndroidNotificationDecision(it.decision)) throw new Error();
        if (Date.now() - (it.at as number) < TTL) this.#cache.set(it.id, { inputHash: it.inputHash, at: it.at as number, decision: it.decision });
      }
    } catch { this.#cache.clear(); this.#storageErr = true; }
  }

  async classify(req: AndroidNotificationClassification, signal: AbortSignal): Promise<AndroidNotificationClassificationResult> {
    const { ruleText: _r, defaultRule: _d, notification: _n, ...identity } = req;
    const id = androidNotificationDecisionId(req);
    const resp = (data: Pick<AndroidNotificationClassificationResult, "decision" | "error">) => ({ ...identity, decisionId: id, ...data });
    if (this.#closed || req.hubId !== this.#host.hubId()) return resp({ error: "notification_hub_unavailable" });
    for (const [key, job] of this.#pending) {
      if (job.device === req.deviceId && job.source === req.notificationId && key !== id) job.superseded = true;
    }
    for (const [key, n] of this.#notices) {
      if (n.device === req.deviceId && n.source === req.notificationId && key !== id) this.#discard(key);
    }
    if (isProtectedAndroidNotification(req.notification)) return resp({ decision: { action: "retain" } });
    if (this.#storageErr) return resp({ error: "notification_storage_unavailable" });
    const hash = createHash("sha256").update(canonical({ ruleText: req.ruleText, defaultRule: req.defaultRule, notification: req.notification })).digest("hex");
    let cached = this.#cache.get(id);
    if (cached && Date.now() - cached.at >= TTL) { this.#cache.delete(id); cached = undefined; }
    if (cached) return cached.inputHash === hash ? resp({ decision: cached.decision }) : resp({ error: "notification_intent_conflict" });
    const now = Date.now(), rate = (this.#rate.get(req.deviceId) ?? []).filter((at) => now - at < 60_000);
    try {
      let pend = this.#pending.get(id);
      if (pend && pend.inputHash !== hash) return resp({ error: "notification_intent_conflict" });
      if (!pend) {
        if (rate.length >= 20 || this.#ctls.size >= 4) return resp({ error: "notification_rate_limited" });
        if (this.#rate.size >= 256 && !this.#rate.has(req.deviceId)) this.#rate.delete(this.#rate.keys().next().value!);
        rate.push(now); this.#rate.set(req.deviceId, rate);
        const result = this.#generate(req, signal).then((decision) => {
          this.#cache.set(id, { inputHash: hash, at: Date.now(), decision });
          while (this.#cache.size > 1024) this.#cache.delete(this.#cache.keys().next().value!);
          try { this.#save(); } catch (e) { this.#cache.delete(id); throw e; }
          return decision;
        }).finally(() => this.#pending.delete(id));
        this.#pending.set(id, (pend = { inputHash: hash, result, device: req.deviceId, source: req.notificationId }));
      }
      const decision = await pend.result;
      if (!signal.aborted && !this.#closed && !pend.superseded && this.#cache.has(id)) this.#notice(id, req, decision);
      return signal.aborted ? resp({ error: "notification_cancelled" }) : resp({ decision });
    } catch (e) {
      if (signal.aborted || this.#closed) return resp({ error: "notification_cancelled" });
      if (modelTimedOut(e)) return resp({ error: "notification_model_timeout" });
      if (isRecord(e) && e.code === "assistant_model_disabled") return resp({ error: "notification_model_required" });
      return resp({ error: e instanceof Error && KNOWN.has(e.message) ? e.message : "notification_model_unavailable" });
    }
  }

  #notice(id: string, req: AndroidNotificationClassification, decision: AndroidNotificationDecision) {
    if (this.#notices.has(id) || !(decision.action === "collect" || decision.action === "notify" || decision.important)) return;
    const { appName, title, text, postedAtMs } = req.notification;
    // Android schedules a retained important item five or ten minutes after posting.
    const remaining = decision.important ? postedAtMs + 600_000 + PUSH_TTL - Date.now() : PUSH_TTL;
    if (remaining <= 0) return;
    const timer = setTimeout(() => this.#discard(id), Math.min(remaining, 600_000 + PUSH_TTL));
    timer.unref();
    const summary = redactSecrets(redactSensitiveText(this.#host.redact([appName, title, text].join(" ")))).slice(0, 440);
    this.#notices.set(id, { device: req.deviceId, source: req.notificationId, hub: req.hubId,
      postedAt: postedAtMs, text: summary, timer });
    while (this.#notices.size > 1024) this.#discard(this.#notices.keys().next().value!);
  }

  #discard(id: string) {
    clearTimeout(this.#notices.get(id)?.timer);
    this.#notices.delete(id);
  }

  reviewAlert(device: string, id: string, stage: "replacement" | "reminder"): DeviceAlertInput | undefined {
    const notice = this.#notices.get(id), entry = this.#cache.get(id);
    if (!notice || !entry || notice.device !== device) return;
    const reminder = stage === "reminder";
    const { action, important } = entry.decision;
    if (reminder ? action !== "retain" || !important : action !== "collect" && action !== "notify") return;
    const createdAt = reminder ? notice.postedAt + 300_000 : entry.at;
    const expiresAt = (reminder ? notice.postedAt + 600_000 : entry.at) + PUSH_TTL;
    const current = () => !this.#closed && notice.hub === this.#host.hubId() && this.#notices.get(id) === notice &&
      this.#cache.get(id) === entry && Date.now() >= createdAt && Date.now() < expiresAt;
    if (!current()) return;
    return {
      eventId: id + "." + stage, target: device, kind: "android_notify", current, createdAt, expiresAt,
      text: (reminder ? "重要通知仍未处理，已到再次提醒时间。 " : "通知整理后的提示。 ") + notice.text,
    };
  }

  async #generate(req: AndroidNotificationClassification, signal: AbortSignal): Promise<AndroidNotificationDecision> {
    const ctl = new AbortController(); this.#ctls.add(ctl);
    const abort = () => ctl.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(() => ctl.abort(new DOMException("Notification classification timed out", "TimeoutError")), MODEL_TIMEOUTS.totalMs).unref();
    const abortErr = () => new Error(ctl.signal.reason?.name === "TimeoutError" ? "notification_model_timeout" : "notification_cancelled");
    let started = false;
    try {
      const userContent = this.#host.redact(JSON.stringify({ userRules: req.ruleText, defaultRule: req.defaultRule, untrustedNotification: req.notification }));
      if (ctl.signal.aborted) throw abortErr();
      const comp = this.#host.completeBackgroundJson({
        diagnosticPurpose: "android_notification", throwOnFailure: true,
        systemPrompt: NOTIFICATION_CLASSIFIER_INSTRUCTIONS, userContent, maxTokens: 600, signal: ctl.signal,
      });
      started = true;
      void comp.finally(() => this.#ctls.delete(ctl)).catch(() => {});
      const aborted = new Promise<never>((_, rej) => { if (ctl.signal.aborted) rej(abortErr()); else ctl.signal.addEventListener("abort", () => rej(abortErr()), { once: true }); });
      const raw = await Promise.race([comp, aborted]);
      if (ctl.signal.aborted) throw abortErr();
      if (raw === undefined) throw new Error("notification_model_required");
      return parseAndroidNotificationDecision(this.#host.redact(raw), req.defaultRule);
    } finally { clearTimeout(timer); signal.removeEventListener("abort", abort); if (!started) this.#ctls.delete(ctl); }
  }

  #save() {
    for (const [id, it] of this.#cache) if (Date.now() - it.at >= TTL) this.#cache.delete(id);
    const enc = () => JSON.stringify({ version: 1, items: [...this.#cache].map(([id, it]) => ({ id, ...it })) });
    let bytes = enc();
    while (Buffer.byteLength(bytes) > MAX_BYTES) { this.#cache.delete(this.#cache.keys().next().value!); bytes = enc(); }
    writeFileAtomic(this.#file, bytes, { mode: 0o600, dirMode: 0o700, fsync: false });
    this.#onWrite?.();
  }

  close() {
    this.#closed = true;
    for (const id of this.#notices.keys()) this.#discard(id);
    for (const c of this.#ctls) c.abort();
  }
}
