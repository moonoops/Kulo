import { SILENT_COORDINATOR_REPLY_TOKENS } from "@kulo/protocol";
import type { MainBrainLiveOverlay } from "./main-brain-delta-sync.js";

export const isSilentAckPrefix = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length >= 2 && SILENT_COORDINATOR_REPLY_TOKENS.some((a) => a.startsWith(trimmed));
};

type Pending = { topic: string; overlay?: MainBrainLiveOverlay; check?: () => Promise<void> };
const THROTTLE_MS = 100;

/** Validate a batch immediately before publishing it to the Hub, including voice and notification readers.
 * An outstanding check cannot restore an overlay that was cleared by a cancellation or a later turn. */
export class MainBrainLiveUpdates {
  readonly #visible = new Map<number, MainBrainLiveOverlay>();
  readonly #pending = new Map<number, Pending>();
  readonly #lastEmit = new Map<number, number>();
  readonly #timers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #checking = new Map<number, Pending>();
  constructor(private readonly notify: (topic: string, cid: number) => void) {}

  get(cid: number) { return this.#visible.get(cid); }

  delete(cid: number) {
    this.#pending.delete(cid);
    this.#checking.delete(cid);
    this.#visible.delete(cid);
    this.#lastEmit.delete(cid);
    clearTimeout(this.#timers.get(cid));
    this.#timers.delete(cid);
  }

  close() {
    this.#timers.forEach((timer) => clearTimeout(timer));
    this.#timers.clear();
    this.#pending.clear();
    this.#checking.clear();
    this.#visible.clear();
    this.#lastEmit.clear();
  }

  publish(cid: number, update: Pending, immediate: boolean) {
    this.#pending.set(cid, update);
    const wait = THROTTLE_MS - (Date.now() - (this.#lastEmit.get(cid) ?? 0));
    if (!immediate && wait > 0) {
      if (!this.#timers.has(cid)) this.#timers.set(cid, setTimeout(() => this.#fire(cid), wait).unref());
      return;
    }
    clearTimeout(this.#timers.get(cid));
    this.#fire(cid);
  }

  #fire(cid: number) {
    this.#timers.delete(cid);
    const item = this.#pending.get(cid);
    if (!item) return;
    this.#pending.delete(cid);
    this.#lastEmit.set(cid, Date.now());
    this.#checking.set(cid, item);
    const finish = (overlay?: MainBrainLiveOverlay) => {
      if (this.#checking.get(cid) !== item) return;
      this.#checking.delete(cid);
      if (overlay) this.#visible.set(cid, overlay);
      else this.#visible.delete(cid);
      this.notify(item.topic, cid);
    };
    const { overlay, check } = item;
    if (check && overlay && (overlay.streamingText || overlay.streamingThinking || overlay.activeTools.length)) {
      void check().then(() => finish(overlay), () => finish({ ...overlay, streamingText: "", streamingThinking: "", activeTools: [] }));
    } else finish(overlay);
  }
}
