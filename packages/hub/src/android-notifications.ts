import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Models } from "@earendil-works/pi-ai";
import {
  isAndroidNotificationDecision, isProtectedAndroidNotification,
  type AndroidNotificationClassification, type AndroidNotificationClassificationResult, type AndroidNotificationDecision,
} from "@kulo/protocol";
import { writeFileAtomic } from "./core/json-store.js";
import { isRecord } from "./core/validation.js";
import { NOTIFICATION_CLASSIFIER_INSTRUCTIONS } from "./prompts.js";
import {
  ZERO_TOOL_THINKING_HEADROOM_TOKENS, isGoogleThinkingApi, resolveZeroToolThinkingLevel, suppressGoogleThoughtSummaries,
} from "./zero-tool-thinking.js";

const CACHE_TTL_MS = 7 * 86_400_000;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const KNOWN_ERRORS = new Set([
  "notification_model_required", "notification_model_invalid_output", "notification_model_timeout", "notification_cancelled",
]);

interface CachedDecision { inputHash: string; at: number; decision: AndroidNotificationDecision }
interface NotificationClassifierHost {
  stateDir: string; models: Models;
  agent(): { model: { provider: string; modelId: string } };
  hubId(): string; redact(text: string): string;
  completeBackgroundJson?: (input: { systemPrompt: string; userContent: string; maxTokens?: number; signal?: AbortSignal }) => Promise<string | undefined>;
}

const canonical = (value: unknown): string =>
  Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`
      : JSON.stringify(value);

export const androidNotificationDecisionId = (
  req: Pick<AndroidNotificationClassification, "hubId" | "deviceId" | "ruleRevision" | "notificationId" | "notificationVersion">,
): string => "notification-" + createHash("sha256").update([req.hubId, req.deviceId, String(req.ruleRevision), req.notificationId, req.notificationVersion].join("\0")).digest("hex");

export function parseAndroidNotificationDecision(raw: string, defaultRule: boolean): AndroidNotificationDecision {
  if (raw.length > 16_384) throw new Error("notification_model_invalid_output");
  let parsed: unknown;
  try { parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")); }
  catch { throw new Error("notification_model_invalid_output"); }
  if (!isAndroidNotificationDecision(parsed) || (defaultRule && !(parsed.action === "retain" || (parsed.action === "clear" && parsed.advertisement === true)))) {
    throw new Error("notification_model_invalid_output");
  }
  return parsed;
}

export class KuloAndroidNotifications {
  readonly #host: NotificationClassifierHost;
  readonly #file: string;
  readonly #cache = new Map<string, CachedDecision>();
  readonly #pending = new Map<string, { inputHash: string; result: Promise<AndroidNotificationDecision> }>();
  readonly #rate = new Map<string, number[]>();
  readonly #controllers = new Set<AbortController>();
  #closed = false;
  #storageError = false;
  #onWrite?: () => void;

  setOnWrite(hook: (() => void) | undefined): void { this.#onWrite = hook; }

  constructor(host: NotificationClassifierHost) {
    this.#host = host;
    this.#file = path.join(host.stateDir, "android-notification-decisions.json");
    try {
      if (!fs.existsSync(this.#file)) return;
      const bytes = fs.readFileSync(this.#file);
      if (bytes.length > MAX_CACHE_BYTES) throw new Error("notification_cache_invalid");
      const saved: unknown = JSON.parse(bytes.toString("utf8"));
      if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.items) || saved.items.length > 1024) throw new Error("notification_cache_invalid");
      for (const item of saved.items) {
        if (!isRecord(item) || typeof item.id !== "string" || !/^notification-[a-f0-9]{64}$/.test(item.id) ||
            typeof item.inputHash !== "string" || !/^[a-f0-9]{64}$/.test(item.inputHash) ||
            !Number.isSafeInteger(item.at) || !isAndroidNotificationDecision(item.decision)) throw new Error("notification_cache_invalid");
        if (Date.now() - (item.at as number) < CACHE_TTL_MS) {
          this.#cache.set(item.id, { inputHash: item.inputHash, at: item.at as number, decision: item.decision });
        }
      }
    } catch { this.#cache.clear(); this.#storageError = true; }
  }

  async classify(request: AndroidNotificationClassification, signal: AbortSignal): Promise<AndroidNotificationClassificationResult> {
    const { ruleText: _r, defaultRule: _d, notification: _n, ...identity } = request;
    const decisionId = androidNotificationDecisionId(request);
    const resp = (data: Pick<AndroidNotificationClassificationResult, "decision" | "error">) => ({ ...identity, decisionId, ...data });
    if (this.#closed || request.hubId !== this.#host.hubId()) return resp({ error: "notification_hub_unavailable" });
    if (isProtectedAndroidNotification(request.notification)) return resp({ decision: { action: "retain" } });
    if (this.#storageError) return resp({ error: "notification_storage_unavailable" });
    const inputHash = createHash("sha256").update(canonical({ ruleText: request.ruleText, defaultRule: request.defaultRule, notification: request.notification })).digest("hex");
    let cached = this.#cache.get(decisionId);
    if (cached && Date.now() - cached.at >= CACHE_TTL_MS) { this.#cache.delete(decisionId); cached = undefined; }
    if (cached) return cached.inputHash === inputHash ? resp({ decision: cached.decision }) : resp({ error: "notification_intent_conflict" });
    const now = Date.now(), rate = (this.#rate.get(request.deviceId) ?? []).filter((at) => now - at < 60_000);
    try {
      let pending = this.#pending.get(decisionId);
      if (pending && pending.inputHash !== inputHash) return resp({ error: "notification_intent_conflict" });
      if (!pending) {
        if (rate.length >= 20 || this.#controllers.size >= 4) return resp({ error: "notification_rate_limited" });
        if (this.#rate.size >= 256 && !this.#rate.has(request.deviceId)) this.#rate.delete(this.#rate.keys().next().value!);
        rate.push(now); this.#rate.set(request.deviceId, rate);
        const result = this.#generate(request, signal).then((decision) => {
          this.#cache.set(decisionId, { inputHash, at: Date.now(), decision });
          while (this.#cache.size > 1024) this.#cache.delete(this.#cache.keys().next().value!);
          try { this.#save(); } catch (err) { this.#cache.delete(decisionId); throw err; }
          return decision;
        }).finally(() => this.#pending.delete(decisionId));
        pending = { inputHash, result };
        this.#pending.set(decisionId, pending);
      }
      const decision = await pending.result;
      return signal.aborted ? resp({ error: "notification_cancelled" }) : resp({ decision });
    } catch (err) {
      return resp({ error: err instanceof Error && KNOWN_ERRORS.has(err.message) ? err.message : "notification_model_unavailable" });
    }
  }

  async #generate(request: AndroidNotificationClassification, signal: AbortSignal): Promise<AndroidNotificationDecision> {
    const controller = new AbortController(); this.#controllers.add(controller);
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(abort, 18_000); timer.unref();
    const abortErr = () => new Error(signal.aborted ? "notification_cancelled" : "notification_model_timeout");
    let physicalStarted = false;
    try {
      const userContent = this.#host.redact(JSON.stringify({ userRules: request.ruleText, defaultRule: request.defaultRule, untrustedNotification: request.notification }));
      if (this.#host.completeBackgroundJson) {
        try {
          const raw = await this.#host.completeBackgroundJson({ systemPrompt: NOTIFICATION_CLASSIFIER_INSTRUCTIONS, userContent, maxTokens: 600, signal: controller.signal });
          if (controller.signal.aborted) throw abortErr();
          if (raw) return parseAndroidNotificationDecision(this.#host.redact(raw), request.defaultRule);
        } catch (err) {
          if (controller.signal.aborted) throw abortErr();
          if (err instanceof Error && (err.message === "notification_cancelled" || err.message === "notification_model_timeout")) throw err;
        }
      }
      const selected = this.#host.agent().model, model = this.#host.models.getModel(selected.provider, selected.modelId);
      if (!model) throw new Error("notification_model_required");
      const minThinking = resolveZeroToolThinkingLevel(model, this.#host.models);
      const targetTokens = 1500 + (minThinking !== "off" || (Boolean(model.reasoning) && model.api !== "anthropic-messages") ? ZERO_TOOL_THINKING_HEADROOM_TOKENS : 0);
      const completion = this.#host.models.completeSimple(model, { messages: [
        { role: "system", content: NOTIFICATION_CLASSIFIER_INSTRUCTIONS, timestamp: Date.now() },
        { role: "user", content: userContent, timestamp: Date.now() },
      ] }, {
        signal: controller.signal, maxTokens: model.maxTokens > 0 ? Math.min(targetTokens, model.maxTokens) : targetTokens,
        cacheRetention: "none", disableNativeTools: true,
        ...(minThinking !== "off" ? { reasoning: minThinking } : {}),
        ...(isGoogleThinkingApi(model.api) ? { onPayload: (p: unknown) => suppressGoogleThoughtSummaries(model.api, p) } : {}),
      } as Parameters<Models["completeSimple"]>[2]);
      physicalStarted = true;
      void completion.finally(() => this.#controllers.delete(controller)).catch(() => {});
      const aborted = new Promise<never>((_, reject) => {
        const onAbort = () => reject(abortErr());
        if (controller.signal.aborted) onAbort(); else controller.signal.addEventListener("abort", onAbort, { once: true });
      });
      const msg = await Promise.race([completion, aborted]);
      if (controller.signal.aborted) throw abortErr();
      if (msg.stopReason !== "stop" || msg.content.some((p) => p.type === "toolCall")) throw new Error("notification_model_unavailable");
      return parseAndroidNotificationDecision(this.#host.redact(msg.content.filter((p) => p.type === "text").map((p) => p.text).join("\n")), request.defaultRule);
    } finally {
      clearTimeout(timer); signal.removeEventListener("abort", abort);
      if (!physicalStarted) this.#controllers.delete(controller);
    }
  }

  #save(): void {
    for (const [id, item] of this.#cache) if (Date.now() - item.at >= CACHE_TTL_MS) this.#cache.delete(id);
    const encode = () => JSON.stringify({ version: 1, items: [...this.#cache].map(([id, item]) => ({ id, ...item })) });
    let bytes = encode();
    while (Buffer.byteLength(bytes) > MAX_CACHE_BYTES) {
      this.#cache.delete(this.#cache.keys().next().value!);
      bytes = encode();
    }
    writeFileAtomic(this.#file, bytes, { mode: 0o600, dirMode: 0o700, fsync: false });
    this.#onWrite?.();
  }

  close(): void { this.#closed = true; for (const c of this.#controllers) c.abort(); }
}
