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
import { isOnDeviceModelEndpoint } from "./local-model-endpoint.js";
import { NOTIFICATION_CLASSIFIER_INSTRUCTIONS } from "./prompts/events-and-jobs.js";
import {
  ZERO_TOOL_THINKING_HEADROOM_TOKENS, isGoogleThinkingApi, resolveZeroToolThinkingLevel, suppressGoogleThoughtSummaries,
} from "./zero-tool-thinking.js";

const TTL = 7 * 86_400_000, MAX_BYTES = 4 * 1024 * 1024;
const KNOWN = new Set(["notification_model_required", "notification_model_invalid_output", "notification_model_timeout", "notification_cancelled"]);
interface ClassifierHost {
  stateDir: string; models: Models; agent(): { model: { provider: string; modelId: string } };
  hubId(): string; redact(text: string): string;
  completeBackgroundJson?: (input: { systemPrompt: string; userContent: string; maxTokens?: number; signal?: AbortSignal }) => Promise<string | undefined>;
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
  readonly #pending = new Map<string, { inputHash: string; result: Promise<AndroidNotificationDecision> }>();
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
        this.#pending.set(id, (pend = { inputHash: hash, result }));
      }
      const decision = await pend.result;
      return signal.aborted ? resp({ error: "notification_cancelled" }) : resp({ decision });
    } catch (e) { return resp({ error: e instanceof Error && KNOWN.has(e.message) ? e.message : "notification_model_unavailable" }); }
  }

  async #generate(req: AndroidNotificationClassification, signal: AbortSignal): Promise<AndroidNotificationDecision> {
    const ctl = new AbortController(); this.#ctls.add(ctl);
    const abort = () => ctl.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(abort, 18_000).unref();
    const abortErr = () => new Error(signal.aborted ? "notification_cancelled" : "notification_model_timeout");
    let started = false;
    try {
      const userContent = this.#host.redact(JSON.stringify({ userRules: req.ruleText, defaultRule: req.defaultRule, untrustedNotification: req.notification }));
      if (this.#host.completeBackgroundJson) {
        try {
          const raw = await this.#host.completeBackgroundJson({ systemPrompt: NOTIFICATION_CLASSIFIER_INSTRUCTIONS, userContent, maxTokens: 600, signal: ctl.signal });
          if (ctl.signal.aborted) throw abortErr();
          if (raw) return parseAndroidNotificationDecision(this.#host.redact(raw), req.defaultRule);
        } catch (e) {
          if (ctl.signal.aborted) throw abortErr();
          if (e instanceof Error && (e.message === "notification_cancelled" || e.message === "notification_model_timeout")) throw e;
        }
      }
      const sel = this.#host.agent().model, model = this.#host.models.getModel(sel.provider, sel.modelId);
      if (!model || !isOnDeviceModelEndpoint(model.baseUrl)) throw new Error("notification_model_required");
      const think = resolveZeroToolThinkingLevel(model, this.#host.models);
      const target = 1500 + (think !== "off" || (Boolean(model.reasoning) && model.api !== "anthropic-messages") ? ZERO_TOOL_THINKING_HEADROOM_TOKENS : 0);
      const comp = this.#host.models.completeSimple(model, { messages: [
        { role: "system", content: NOTIFICATION_CLASSIFIER_INSTRUCTIONS, timestamp: Date.now() },
        { role: "user", content: userContent, timestamp: Date.now() },
      ] }, {
        signal: ctl.signal, maxTokens: model.maxTokens > 0 ? Math.min(target, model.maxTokens) : target, cacheRetention: "none", disableNativeTools: true,
        ...(think !== "off" ? { reasoning: think } : {}),
        ...(isGoogleThinkingApi(model.api) ? { onPayload: (p: unknown) => suppressGoogleThoughtSummaries(model.api, p) } : {}),
      } as Parameters<Models["completeSimple"]>[2]);
      started = true;
      void comp.finally(() => this.#ctls.delete(ctl)).catch(() => {});
      const aborted = new Promise<never>((_, rej) => { if (ctl.signal.aborted) rej(abortErr()); else ctl.signal.addEventListener("abort", () => rej(abortErr()), { once: true }); });
      const msg = await Promise.race([comp, aborted]);
      if (ctl.signal.aborted) throw abortErr();
      if (msg.stopReason !== "stop" || msg.content.some((p) => p.type === "toolCall")) throw new Error("notification_model_unavailable");
      return parseAndroidNotificationDecision(this.#host.redact(msg.content.filter((p) => p.type === "text").map((p) => p.text).join("\n")), req.defaultRule);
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

  close() { this.#closed = true; for (const c of this.#ctls) c.abort(); }
}
