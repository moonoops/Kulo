import { parseMainBrainProviderId, redactSecrets, redactSensitiveText, type VoiceCallEvent, type VoiceCallUsage, type VoiceUiContext } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import { captureLiveFrame, usableShare } from "./live-frame";
import type { CallVideo, VideoSource } from "./voice-webrtc";

export interface CallUiSelection {
  topicId: string; projectId?: string | null; settings?: string;
  model?: string; client?: string; task?: { topicId?: string; status?: string };
}

function safeLabel(value?: string) {
  const text = value?.trim();
  if (!text || text.length > 80 || !/^[\p{L}\p{N}][\p{L}\p{N} _.()+-]*$/u.test(text)) return;
  if (/^(?:sk-|pk-|sess-|eyJ|gh[pousr]_|github_pat_|xox[baprs]-)|(?:bearer|token|secret|password|api[ _-]?key)|[a-z0-9-]+\.[a-z]{2,}\b|(?:\d+\.){3}\d+|localhost|[a-z0-9_-]{40,}/i.test(text)) return;
  return redactSecrets(text) === text && redactSensitiveText(text) === text ? text : undefined;
}

// Build a fresh allowlist. No topic titles, prompts, draft contents or task details.
export function voiceUiContext(target: string, ui?: CallUiSelection): VoiceUiContext {
  const platform = window.kuloDesktop ? "desktop" : "web";
  if (!ui) return { platform, page: "chat" };
  if (ui.settings) {
    const page = ["defaultAI", "apps", "api", "models", "background", "voice"].includes(ui.settings) ? "models"
      : ui.settings === "projects" ? "project" : ["home", "archives", "schedules"].includes(ui.settings) ? "home" : "settings";
    return { platform, page };
  }
  if (ui.task) {
    const task = ui.task.topicId === target ? safeLabel(ui.task.status) : undefined;
    return { platform, page: "tasks", ...(task ? { task } : {}) };
  }
  if (ui.topicId !== target) return { platform, page: "other" };
  const model = safeLabel(ui.model), client = safeLabel(parseMainBrainProviderId(ui.client) ?? ui.client);
  return { platform, page: ui.projectId ? "project" : "chat", ...(model ? { model } : {}), ...(client ? { client } : {}) };
}

export const liveCostLabel = (usage?: VoiceCallUsage) =>
  usage && Number.isFinite(usage.estimatedUsd) && usage.estimatedUsd >= 0
    ? t("Live 预估", "Live est.") + " $" + usage.estimatedUsd.toFixed(4) : undefined;

type FrameRequest = Extract<VoiceCallEvent, { type: "frame.request" }>;
type Reply = "cancel" | "text" | "send";
export type FrameReview = Readonly<{ id: string; text: string; source: VideoSource; loading: boolean; jpeg?: string }>;
export interface LiveState {
  mode: "voice" | "video";
  standby?: boolean; goal?: string; pendingGoal?: string; usage?: VoiceCallUsage; notice?: string; frame?: FrameReview;
  watch: (stream: MediaStream, goal: string) => boolean;
  remember: (stream: MediaStream, text: string) => boolean;
  reply: (frame: FrameReview, action: Reply) => void;
}
type LiveCommand =
  | ({ type: "ui" } & VoiceUiContext)
  | { type: "watch"; goal: string; id: string }
  | { type: "remember"; text: string }
  | { type: "frame.reply"; id: string; action: Reply; jpeg?: string };

export class LiveTools {
  #state: LiveState;
  #share?: { stream: MediaStream; source: VideoSource };
  #pending?: {
    id: string;
    source: VideoSource;
    autoSend: boolean;
    controller: AbortController;
    timer: ReturnType<typeof setTimeout>;
    expires: number;
  };
  #lastUi?: string;
  #requestedGoal?: { id: string; goal: string };
  #closed = false;
  #messageTimer?: ReturnType<typeof setTimeout>;

  constructor(
    mode: LiveState["mode"], private readonly send: (command: LiveCommand) => boolean,
    private readonly update: (next: LiveState) => void,
  ) {
    this.#state = { mode, watch: this.#watch, remember: this.#remember, reply: this.#reply };
    this.update(this.#state);
  }

  #patch(change: Partial<LiveState>) {
    if (!this.#closed) this.update(this.#state = { ...this.#state, ...change });
  }

  #notice(message: string) {
    clearTimeout(this.#messageTimer);
    this.#patch({ notice: message });
    this.#messageTimer = setTimeout(() => this.#patch({ notice: undefined }), 6000);
  }

  ui(next: VoiceUiContext) {
    const key = JSON.stringify(next);
    if (!this.#closed && key !== this.#lastUi && this.send({ type: "ui", ...next })) this.#lastUi = key;
  }

  video({ source, stream }: CallVideo) {
    if (this.#closed || (this.#share?.source === source && this.#share?.stream === stream)) return;
    this.clearFrame();
    this.#share = source && stream ? { source, stream } : undefined;
    this.#requestedGoal = undefined;
    this.#patch({ goal: undefined, pendingGoal: undefined });
  }

  #sharing(stream: MediaStream) {
    return !this.#closed && stream === this.#share?.stream && !window.document.hidden && usableShare(stream);
  }

  #canCaptureForAutoSend(stream: MediaStream, source: VideoSource) {
    return !this.#closed
      && stream === this.#share?.stream
      && source === this.#share?.source
      && usableShare(stream)
      && (source === "screen" || !window.document.hidden);
  }

  #watch = (stream: MediaStream, value: string) => {
    const goal = value.trim().replace(/\s+/gu, " ");
    if (this.#closed || stream !== this.#share?.stream || this.#state.mode !== "video") return false;
    if (value && (this.#state.goal || this.#state.pendingGoal || !goal || goal.length > 120 || !this.#sharing(stream))) return false;
    if (!goal && !(this.#state.goal || this.#state.pendingGoal)) return false;
    const id = crypto.randomUUID();
    if (!this.send({ type: "watch", goal, id })) return false;
    this.#requestedGoal = goal ? { id, goal } : undefined;
    this.#patch({ goal: undefined, pendingGoal: goal || undefined });
    return true;
  };

  #remember = (stream: MediaStream, text: string) => {
    text = text.trim();
    return this.#sharing(stream) && text.length > 0 && text.length <= 240 && this.send({ type: "remember", text });
  };

  receive(msg: VoiceCallEvent) {
    if (this.#closed) return;
    switch (msg.type) {
      case "watch":
        // Even identical goals on the same source can belong to different requests.
        if (!this.#requestedGoal || (msg.id !== undefined && msg.id !== this.#requestedGoal.id)) break;
        if (msg.goal === "" || msg.goal === this.#requestedGoal.goal) {
          if (!msg.goal) this.#requestedGoal = undefined;
          this.#patch({ goal: msg.goal || undefined, pendingGoal: undefined });
        }
        break;
      case "frame.request": this.#review(msg); break;
      case "frame.closed": if (this.#pending?.id === msg.id) this.clearFrame(); break;
      case "standby": if (typeof msg.active === "boolean") this.#patch({ standby: msg.active }); break;
      case "usage":
        if (Number.isFinite(msg.seconds) && msg.seconds >= 0 && Number.isFinite(msg.estimatedUsd) && msg.estimatedUsd >= 0) {
          this.#patch({ usage: { seconds: msg.seconds, estimatedUsd: msg.estimatedUsd } });
        }
        break;
      case "notice":
        if (typeof msg.message === "string" && msg.message.trim()) this.#notice(redactSecrets(msg.message).slice(0, 400));
        break;
    }
  }

  #review({ id, text, source, expiresInMs, autoSend }: FrameRequest) {
    const share = this.#share;
    if (!share || this.#pending || source !== share.source ||
        typeof id !== "string" || !id || typeof text !== "string" || !text.trim() ||
        !Number.isFinite(expiresInMs) || expiresInMs <= 0) return;
    if (autoSend) {
      if (!this.#canCaptureForAutoSend(share.stream, source)) {
        this.send({ type: "frame.reply", id, action: "text" });
        return;
      }
      const delay = Math.min(30_000, expiresInMs);
      const controller = new AbortController();
      this.#pending = {
        id, source, autoSend: true, controller, expires: Date.now() + delay,
        timer: setTimeout(() => this.clearFrame(), delay),
      };
      const finishAuto = (jpeg?: string) => {
        if (this.#pending?.controller !== controller) return;
        const stillValid = !this.#closed && Date.now() < this.#pending.expires && this.#share === share;
        this.clearFrame();
        if (!stillValid) return;
        if (jpeg && this.#canCaptureForAutoSend(share.stream, source)) {
          if (this.send({ type: "frame.reply", id, action: "send", jpeg })) {
            this.#notice(t("已附带当前画面", "Attached current frame"));
          }
        } else {
          this.send({ type: "frame.reply", id, action: "text" });
        }
      };
      void captureLiveFrame(share.stream, controller.signal).then(finishAuto, () => finishAuto());
      return;
    }
    if (window.document.hidden) {
      this.send({ type: "frame.reply", id, action: "cancel" });
      return;
    }
    const delay = Math.min(30_000, expiresInMs);
    const controller = new AbortController();
    this.#pending = {
      id, source, autoSend: false, controller, expires: Date.now() + delay,
      timer: setTimeout(() => this.clearFrame(), delay),
    };
    // A display capture can include Kulo itself. Snapshot before opening its dialog.
    if (source !== "screen") this.#patch({ frame: { id, text, source, loading: true } });
    const ready = (jpeg?: string) => {
      if (this.#pending?.controller !== controller) return;
      if (Date.now() >= this.#pending.expires) return this.clearFrame();
      if (window.document.hidden) {
        this.clearFrame();
        this.send({ type: "frame.reply", id, action: "cancel" });
        return;
      }
      this.#patch({ frame: { id, text, source, loading: false, jpeg } });
    };
    // A denied or unreadable frame still permits a text-only decision.
    void captureLiveFrame(share.stream, controller.signal).then(ready, () => ready());
  }

  #reply = (frame: FrameReview, action: Reply) => {
    if (this.#closed || !this.#pending || !this.#share || this.#state.frame !== frame) return;
    if (window.document.hidden || Date.now() >= this.#pending.expires) return this.clearFrame();
    if (action === "send" && (!frame.jpeg || !this.#sharing(this.#share.stream))) return;
    this.clearFrame();
    this.send({ type: "frame.reply", id: frame.id, action, ...(action === "send" ? { jpeg: frame.jpeg } : {}) });
  };

  handleVisibilityHidden() {
    const pending = this.#pending;
    if (this.#closed || !pending) return;
    if (pending.autoSend && pending.source === "screen") return;
    const expired = Date.now() >= pending.expires;
    const action: Reply = pending.autoSend ? "text" : "cancel";
    this.clearFrame();
    if (!expired) this.send({ type: "frame.reply", id: pending.id, action });
  }

  clearFrame() {
    if (!this.#pending) return;
    clearTimeout(this.#pending.timer);
    this.#pending.controller.abort();
    this.#pending = undefined;
    this.#patch({ frame: undefined });
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#messageTimer);
    this.clearFrame();
    this.#share = undefined;
    this.#state = { ...this.#state, frame: undefined };
  }
}
