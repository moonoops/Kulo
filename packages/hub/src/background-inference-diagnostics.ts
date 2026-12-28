import { randomUUID } from "node:crypto";
import fs, { constants } from "node:fs";
import path from "node:path";
import type { ModelTimeoutReason } from "@kulo/protocol";
import { isOwnedByCurrentUser, sha256 } from "./capability-helpers.js";
import { writeFileAtomic } from "./core/json-store.js";
import { asRecord } from "./core/validation.js";
import { KuloModelMetadataRegistry } from "./model-metadata-registry.js";
import { oauthAccountBase } from "./subscription-accounts.js";

export interface InferenceDiagnosticOptions {
  diagnosticPurpose?: string;
  diagnosticRequestId?: string;
  diagnosticResult?: (text: string) => "ok" | "needs_selection" | "invalid_response";
  signal?: AbortSignal;
}

const purposes = new Set([
  "group_routing", "android_notification", "assistant_sorter", "assistant_coordinator", "backstage_review",
  "memory_dedup", "ha_snapshot", "living_summary", "memory_flush", "compaction_audit", "personal_followup",
  "topic_title", "settings_title", "health_training", "main_brain_failure", "quiet_urgency", "recurring_handoff",
  "plan_review", "plan_step", "evolver", "subconscious_tending", "vision",
]);
const knownProviders = new Set([
  "acp:pi", "acp:antigravity", "local-managed", "kulo-gateway", "openai-codex", "google-ai-ultra",
  "github-copilot", "kimi-coding", "meta", "radius",
]);
const efforts = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
// No network refresh, user-configured aliases, device names or account-specific provider IDs.
const bundled = new KuloModelMetadataRegistry();
const fingerprint = (value: string) => sha256(value).slice(0, 16);
function modelLabels(provider: string, id: string, effort?: string) {
  const { models, providers } = bundled.getCatalog();
  const base = oauthAccountBase(provider) ?? provider;
  const known = (p: string) => knownProviders.has(p) || Object.hasOwn(providers, p);
  const [prefix, leaf, extra] = id.split("/");
  const publicId = Object.hasOwn(models, id) || (extra === undefined && !!prefix && !!leaf &&
    known(prefix) && Object.hasOwn(models, leaf));
  return {
    provider: known(base) ? base : "custom",
    model: publicId ? id : `custom#${fingerprint(id)}`,
    effort: effort && efforts.has(effort) ? effort : undefined,
  };
}

type Timeout = "connect_timeout" | "cold_start_timeout" | ModelTimeoutReason;
function failureResult(error: unknown, signal?: AbortSignal, timeout?: Timeout) {
  const cause = asRecord(signal?.aborted ? signal.reason : error);
  const code = timeout ?? cause?.code;
  switch (code) {
    case "first_response_timeout": case "idle_timeout": case "total_timeout": case "connect_timeout": case "cold_start_timeout": return code;
    case "assistant_model_disabled": return "disabled";
    case "assistant_model_unavailable": case "assistant_vision_model_unavailable": return "unavailable";
    case "ambient_cloud_fallback_disallowed": return "not_authorized";
    case "assistant_model_thinking_configuration": return "invalid_effort";
    case "assistant_model_invalid_response": case "assistant_multimodal_invalid_response": return "invalid_response";
    case "ambient_model_closed": case "ABORT_ERR": return "cancelled";
    case "ETIMEDOUT": return "transport_timeout";
    case "ENOTFOUND": case "ECONNRESET": case "ECONNREFUSED": return "connection_failed";
  }
  if (cause?.name === "TimeoutError") return "deadline_exceeded";
  if (signal?.aborted || cause?.name === "AbortError") return "cancelled";
  if (cause?.status === 401 || cause?.status === 403) return "not_authorized";
  if (cause?.status === 429) return "rate_limited";
  return "request_failed";
}

const maxBytes = 512 * 1024;
const plainFile = (st: fs.Stats) => st.isFile() && st.nlink === 1 && isOwnedByCurrentUser(st);
function appendPrivate(file: string, line: string) {
  const current = fs.lstatSync(file, { throwIfNoEntry: false });
  if (current && !plainFile(current)) throw new Error("Unsafe diagnostic file");
  const flags = constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(file, current ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    const opened = fs.fstatSync(fd);
    if (!plainFile(opened) || (current && (current.dev !== opened.dev || current.ino !== opened.ino))) {
      throw new Error("Diagnostic file changed");
    }
    if (process.platform !== "win32" && (opened.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    if (opened.size + Buffer.byteLength(line) <= maxBytes) return fs.writeFileSync(fd, line);
  } finally { fs.closeSync(fd); }
  const previous = fs.lstatSync(file + ".1", { throwIfNoEntry: false });
  if (previous && !plainFile(previous)) throw new Error("Unsafe diagnostic archive");
  fs.renameSync(file, file + ".1");
  writeFileAtomic(file, line, { mode: 0o600, fsync: false });
}

/** Local-only, bounded event log. A start without a matching result may indicate an interrupted Hub. */
export class BackgroundInferenceDiagnostics {
  readonly #file: string;
  #warned = false;

  constructor(stateDir: string) {
    this.#file = path.resolve(stateDir, "background-inference.jsonl");
  }

  #write(event: object) {
    try {
      appendPrivate(this.#file, JSON.stringify(event) + "\n");
      this.#warned = false;
    } catch {
      // Neither filesystem exceptions (which contain paths) nor provider messages may enter the log.
      if (!this.#warned) console.warn("[Kulo] Could not write background inference diagnostics.");
      this.#warned = true;
    }
  }

  start({ diagnosticPurpose, diagnosticRequestId, diagnosticResult, signal }: InferenceDiagnosticOptions) {
    const call = {
      id: randomUUID(), startedAt: Date.now(),
      purpose: diagnosticPurpose && purposes.has(diagnosticPurpose) ? diagnosticPurpose : "other",
      requestFingerprint: diagnosticRequestId ? fingerprint(diagnosticRequestId) : undefined,
    };
    this.#write({ ...call, result: "started" });
    let labels: ReturnType<typeof modelLabels> | undefined;
    let dispatchedAt: number | undefined, firstResponseMs: number | undefined;
    let done = false;
    const finish = (result: string) => {
      if (done) return;
      done = true;
      const finishedAt = Date.now();
      this.#write({ ...call, ...labels, dispatchedAt, firstResponseMs, finishedAt,
        durationMs: Math.max(0, finishedAt - call.startedAt), result });
    };
    return {
      model(provider: string, modelId: string, effort?: string) { labels = modelLabels(provider, modelId, effort); },
      dispatched() { dispatchedAt ??= Date.now(); },
      firstResponse(ms = Date.now() - call.startedAt) {
        if (Number.isFinite(ms) && ms >= 0) firstResponseMs ??= Math.round(ms);
      },
      success(text: string | undefined) {
        if (done) return;
        if (signal?.aborted) return finish(failureResult(undefined, signal));
        if (!text?.trim()) return finish("invalid_response");
        try {
          const result = diagnosticResult ? diagnosticResult(text) : "ok";
          finish(result === "ok" || result === "needs_selection" ? result : "invalid_response");
        } catch { finish("invalid_response"); }
      },
      failure(error: unknown, timeout?: Timeout) { finish(failureResult(error, signal, timeout)); },
    };
  }
}

export type InferenceDiagnostic = ReturnType<BackgroundInferenceDiagnostics["start"]>;
