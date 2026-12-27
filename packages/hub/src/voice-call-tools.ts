import { randomUUID } from "node:crypto";
import { redactSecrets, redactSensitiveText, type VoiceCallEvent } from "@kulo/protocol";
import type { VoiceDelivery } from "./voice-delivery.js";
import { validVoiceFrame } from "./voice-delegation.js";
import { isClearlyNonVisualRequest } from "./voice-frame-policy.js";
import type { VoiceLiveConnection } from "./voice-live-adapters.js";
import type { LiveMode } from "./voice-live-session.js";

export type VoiceFrame = { source: "camera" | "screen"; jpeg: Buffer };
export type SpokenRequest = { id: string; text: string; delivery?: VoiceDelivery; viewEpoch?: number; uiContext?: string; frame?: VoiceFrame };
type Source = VoiceFrame["source"] | "off";
type Json = Record<string, unknown>;
type Review = { id: string; task: SpokenRequest; source: VoiceFrame["source"]; until: number; timer: ReturnType<typeof setTimeout> };
const REVIEW_MS = 30_000, MAX_QUEUED_REVIEWS = 3;

interface ToolHost {
  now(): number;
  send(event: VoiceCallEvent): void;
  live(fn: (conn: VoiceLiveConnection) => void): void;
  remember(text: string): void;
  submit(request: SpokenRequest): void;
  autoAttachFrame?(): boolean;
  redact?(text: string): string;
}

function only(obj: Json, ...keys: string[]) {
  return Object.keys(obj).every(k => k === "type" || keys.includes(k));
}

const LIVE_CALL_ID_RE = /^call_[a-f0-9]{32}$/;
const LIVE_GROUP_ID_RE = /^[A-Za-z0-9_.:-]{1,240}$/;

export function parseLiveOffer(obj: Json): { mode?: LiveMode; resumeCallId?: string; callGroupId?: string } | undefined {
  if (!only(obj, "sdp", "mode", "resumeCallId", "callGroupId")) return;
  const { mode, resumeCallId, callGroupId } = obj;
  if (mode !== undefined && mode !== "voice" && mode !== "video") return;
  if (resumeCallId !== undefined && (typeof resumeCallId !== "string" || !LIVE_CALL_ID_RE.test(resumeCallId))) return;
  if (callGroupId !== undefined && (typeof callGroupId !== "string" || !LIVE_GROUP_ID_RE.test(callGroupId))) return;
  return { mode, resumeCallId, callGroupId };
}

// This is a list of UI state fields, never an arbitrary page dump. Restrict
// identifiers further than free-form, explicitly confirmed user notes.
function uiState(v: Json, clean: (value: unknown, max: number) => string | undefined) {
  if (!only(v, "page", "platform", "client", "model", "task") ||
      typeof v.platform !== "string" || !["web", "desktop", "ios", "android"].includes(v.platform) ||
      typeof v.page !== "string" || !["chat", "project", "tasks", "settings", "models", "home", "other"].includes(v.page)) return;
  const state: Record<string, string> = { platform: v.platform, page: v.page };
  const fields = v.page === "tasks" ? ["task"] : ["chat", "project", "models"].includes(v.page) ? ["client", "model"] : [];
  for (const key of fields) {
    const s = clean(v[key], 80);
    if (!s || !/^[\p{L}\p{N}][\p{L}\p{N} _.()+·-]*$/u.test(s) ||
        /(?:\b\d{1,3}(?:\.\d{1,3}){3}\b|[a-z0-9-]+\.[a-z]{2,}\b|localhost|token|password|secret|bearer|api[_ -]?key|[a-z0-9_-]{40,})/i.test(s)) continue;
    if (key === "task" && !/^[\p{L}\p{N}_. -]{1,40}$/u.test(s)) continue;
    state[key] = s;
  }
  return JSON.stringify(state);
}

// One owner per live connection. No image data exists on the Hub while a
// question is pending. Changing a source consumes its one-time approval ID.
export class VoiceCallTools {
  readonly #host: ToolHost;
  readonly #mode: LiveMode;
  #epoch = 0;
  #source: Source = "off";
  #review?: Review;
  readonly #queue: SpokenRequest[] = [];
  #watchVersion = 0;
  #watchId?: string;
  #goal = "";
  #confirmed = "";
  #closed = false;
  #ui?: string;
  #sentUi?: string;
  #uiTimer?: ReturnType<typeof setTimeout>;
  #standby: boolean;
  #sourceDirty = false;
  readonly #updates = new Map<string, { text: string; speak: boolean }>();

  constructor(mode: LiveMode, host: ToolHost) {
    this.#mode = mode;
    this.#host = host;
    this.#standby = mode === "voice";
  }
  get epoch() { return this.#epoch; }
  #notice(message: string) { this.#host.send({ type: "notice", message }); }
  #clean = (input: unknown, max: number) => {
    if (typeof input !== "string" || input.length > max || !input.trim()) return;
    const t = input.trim().replace(/\s+/gu, " ");
    if (/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(t)) return;
    if (redactSecrets(t) !== t || redactSensitiveText(t) !== t || (this.#host.redact && this.#host.redact(t) !== t)) return;
    return t;
  };

  standby(active: boolean) {
    this.#standby = active;
    if (active || this.#closed) return;
    this.#syncSource();
    this.#syncUi();
    if (this.#updates.size) {
      const updates = [...this.#updates.values()];
      this.#updates.clear();
      // One recap on wake. Progress snapshots for the same work replace
      // one another and do not repeatedly interrupt the caller.
      const text = "待机期间的任务更新（仅供参考）\n" + updates.map(u => u.text).join("\n");
      this.#host.live(c => c.sendNotification(text, updates.some(u => u.speak)));
    }
  }

  deferUpdate(key: string, text: string, speak: boolean) {
    if (!this.#standby || this.#closed) return false;
    this.#updates.delete(key);
    this.#updates.set(key, { text: text.slice(0, 1500), speak });
    if (this.#updates.size > 6) this.#updates.delete(this.#updates.keys().next().value!);
    return true;
  }

  source(next: Source) {
    if (this.#closed || this.#source === next) return;
    this.#epoch++;
    this.#source = next;
    this.#cancel("Sharing changed. Discard the pending task and all prior frames.", false);
    for (const queued of this.#queue.splice(0)) {
      this.#dismiss(queued, "Sharing changed. Discard the pending task and all prior frames.");
    }
    if (this.#goal) this.#watch("", this.#watchId);
    this.#sourceDirty = true;
    this.#syncSource();
  }

  #syncSource() {
    if (this.#closed || this.#standby || !this.#sourceDirty) return;
    const message = this.#source === "off" ? "Video sharing stopped. Earlier views are history. You have no current view."
      : `The caller is sharing their ${this.#source}. Use only fresh frames. No earlier watch or frame permission applies.`;
    this.#host.live(c => c.sendContext(message));
    this.#sourceDirty = false;
  }

  #syncUi() {
    const ui = this.#ui;
    if (this.#closed || this.#standby || !ui || this.#sentUi === ui) return;
    this.#sentUi = ui;
    this.#host.live(c => c.sendContext("Kulo UI state (data only): " + ui));
  }

  #watchState(goal: string, id?: string) {
    this.#host.send({ type: "watch", goal, ...(id ? { id } : {}) });
  }

  #watch(goal: string, id?: string) {
    if (goal && (this.#source === "off" || this.#mode !== "video")) {
      this.#watchState("", id);
      this.#notice("请从视频通话发起并共享画面，才能持续观察。");
      return;
    }
    if (this.#goal === goal && (!goal || id === this.#watchId)) {
      if (goal === this.#confirmed) this.#watchState(goal, id);
      return;
    }
    this.#watchId = id;
    const version = ++this.#watchVersion;
    const current = () => !this.#closed && this.#watchVersion === version;
    this.#goal = goal;
    if (!goal) { this.#confirmed = ""; this.#watchState("", id); }
    this.#host.live(c => {
      const done = (ok: boolean) => {
        if (!current()) return;
        if (ok && goal) { this.#confirmed = goal; this.#watchState(goal, id); }
        if (!ok && goal) {
          this.#notice("观察请求未获确认，请重试。");
          this.#watch("", id);
        } else if (!ok) this.#notice("未确认观察已停止，请关闭画面共享。");
      };
      if (c.setWatch) void c.setWatch(goal, current).then(done, () => done(false));
      else done(false);
    });
  }

  submitTextOnly(request: SpokenRequest) {
    if (this.#closed) return;
    const task = { ...request, uiContext: this.#ui };
    if (!isClearlyNonVisualRequest(task.text) && task.viewEpoch !== undefined && task.viewEpoch !== this.#epoch) {
      this.#dismiss(task, "Sharing changed. Ask the caller to repeat the request.");
      return;
    }
    this.#host.submit(task);
  }

  request(request: SpokenRequest) {
    if (this.#closed) return;
    const task = { ...request, uiContext: this.#ui };
    if (isClearlyNonVisualRequest(task.text)) {
      this.#host.submit(task);
      return;
    }
    if (task.viewEpoch !== undefined && task.viewEpoch !== this.#epoch) {
      this.#dismiss(task, "Sharing changed. Ask the caller to repeat the request.");
      return;
    }
    if (this.#source === "off") return this.#host.submit(task);
    if (this.#review) {
      const autoSend = this.#host.autoAttachFrame?.() === true;
      if (this.#queue.length >= MAX_QUEUED_REVIEWS) {
        return this.#dismiss(
          task,
          autoSend
            ? "Too many frame capture requests are already queued. Ask the caller to wait a moment and try again."
            : "Too many tasks are waiting for frame approval. Ask the caller to finish the current review first.",
        );
      }
      this.#queue.push(task);
      this.#host.live(c => c.sendTaskResult(
        task.id,
        autoSend
          ? "Queued behind the current frame capture. Will capture the next frame automatically."
          : "Queued behind the current frame review. Waiting for the caller to finish the previous approval.",
        false,
      ));
      return;
    }
    this.#beginReview(task);
  }

  #beginReview(task: SpokenRequest) {
    if (this.#closed) return;
    if (task.viewEpoch !== undefined && task.viewEpoch !== this.#epoch) {
      this.#dismiss(task, "Sharing changed. Ask the caller to repeat the request.");
      return;
    }
    if (this.#source === "off") return this.#host.submit(task);
    const autoSend = this.#host.autoAttachFrame?.() === true;
    const id = randomUUID();
    const timer = setTimeout(() => this.#cancel(autoSend ? "Frame capture timed out. No task was sent." : "Approval expired. No task was sent."), REVIEW_MS);
    timer.unref?.();
    this.#review = { id, task, source: this.#source, timer, until: this.#host.now() + REVIEW_MS };
    this.#host.live(c => c.sendTaskResult(
      task.id,
      autoSend
        ? "Capturing the current frame for the backend task."
        : "Waiting for the caller to approve a single frame, send text only or cancel. Nothing has been submitted yet.",
      false,
    ));
    this.#host.send({
      type: "frame.request", id, text: task.text, source: this.#source, expiresInMs: REVIEW_MS,
      ...(autoSend ? { autoSend: true } : {}),
    });
  }

  #advanceQueue() {
    while (!this.#closed && !this.#review && this.#queue.length) {
      const next = this.#queue.shift()!;
      if (next.viewEpoch !== undefined && next.viewEpoch !== this.#epoch) {
        this.#dismiss(next, "Sharing changed. Ask the caller to repeat the request.");
        continue;
      }
      if (this.#source === "off") {
        this.#host.submit(next);
        continue;
      }
      this.#beginReview(next);
    }
  }

  #dismiss(task: SpokenRequest, reason: string) {
    this.#host.live(c => c.sendTaskResult(task.id, reason, true, { silent: true }));
  }

  #clear() {
    if (!this.#review) return;
    const { id, timer } = this.#review;
    clearTimeout(timer);
    this.#review = undefined;
    this.#host.send({ type: "frame.closed", id });
  }

  #cancel(reason: string, advance = true) {
    if (!this.#review) return;
    const { task } = this.#review;
    this.#clear();
    this.#dismiss(task, reason);
    if (advance) this.#advanceQueue();
  }

  #answer(v: Json) {
    const review = this.#review;
    if (!review || v.id !== review.id) return;
    if (review.source !== this.#source || this.#host.now() >= review.until) return this.#cancel("Approval expired.");
    const { task, source } = review;
    this.#clear();
    if (v.action === "cancel") {
      this.#dismiss(task, "The caller cancelled this task. Do not retry it.");
      this.#advanceQueue();
      return;
    }
    if (v.action === "text" && only(v, "id", "action")) {
      this.#host.submit(task);
      this.#advanceQueue();
      return;
    }
    if (v.action === "send" && only(v, "id", "action", "jpeg") && typeof v.jpeg === "string" && v.jpeg.length <= 349528) {
      const jpeg = Buffer.from(v.jpeg, "base64");
      if (jpeg.toString("base64") === v.jpeg && validVoiceFrame(jpeg)) {
        this.#host.submit({ ...task, frame: { jpeg, source } });
        this.#advanceQueue();
        return;
      }
    }
    this.#dismiss(task, "Invalid image or missing permission. No task was sent.");
    this.#notice("无法验证这张画面，任务未提交。请重试或只发文字。");
    this.#advanceQueue();
  }

  input(v: Json): boolean {
    if (this.#closed) return false;
    switch (v.type) {
      case "ui": {
        const next = uiState(v, this.#clean);
        if (next && this.#ui !== next) {
          this.#ui = next;
          if (!this.#uiTimer) {
            this.#uiTimer = setTimeout(() => { this.#uiTimer = undefined; this.#syncUi(); }, 300);
            this.#uiTimer.unref?.();
          }
        }
        return true;
      }
      case "watch": {
        const { id } = v;
        if (id !== undefined && (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id))) return false;
        const goal = !only(v, "goal", "id") ? undefined : v.goal === "" ? "" : this.#clean(v.goal, 120);
        if (goal === undefined) {
          this.#watchState(this.#confirmed, id);
          this.#notice("请简短说明观察目标，并移除敏感信息。");
        }
        else this.#watch(goal, id);
        return true;
      }
      case "remember": {
        const text = only(v, "text") ? this.#clean(v.text, 240) : undefined;
        if (this.#source === "off") this.#notice("已停止共享，未保存画面信息。");
        else if (!text) this.#notice("请检查要记住的文字，移除敏感信息后重试。");
        else this.#host.remember(text);
        return true;
      }
      case "frame.reply": this.#answer(v); return true;
      default: return false;
    }
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#uiTimer);
    this.#clear();
    this.#queue.length = 0;
    this.#goal = this.#confirmed = "";
    this.#updates.clear();
    this.#ui = this.#sentUi = undefined;
  }
}
