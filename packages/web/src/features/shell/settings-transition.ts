import { flushSync } from "react-dom";

let activeTransition: ViewTransition | null = null;
let transitionSeq = 0;

export type SettingsLayoutDirection = "enter" | "exit";
export type SettingsPageDirection = "page-down" | "page-up";
export type SettingsTransitionDirection = SettingsLayoutDirection | SettingsPageDirection;

export interface SettingsTransitionOptions {
  /** Awaited briefly inside startViewTransition before committing DOM so lazy settings chunks never flash a spinner. */
  prepare?: () => Promise<void>;
  prepareTimeoutMs?: number;
}

export function interruptSettingsTransition(): void {
  transitionSeq += 1;
  activeTransition?.skipTransition();
  activeTransition = null;
  delete document.documentElement.dataset.kuloTransition;
  delete document.documentElement.dataset.kuloTitleSlot;
}

function settleBeforeCommit(prepare: () => Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(finish, timeoutMs);
    void prepare().then(finish, finish);
  });
}

function runSettingsTransition(
  direction: SettingsTransitionDirection,
  update: () => void,
  options?: SettingsTransitionOptions,
): void {
  const root = document.documentElement;
  interruptSettingsTransition();
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches || root.dataset.reduceMotion === "true";
  if (reduceMotion || !window.matchMedia("(min-width: 840px)").matches || typeof document.startViewTransition !== "function") {
    return flushSync(update);
  }
  const seq = transitionSeq;
  const isPage = direction === "page-down" || direction === "page-up";
  root.dataset.kuloTransition = direction;
  if (isPage) root.dataset.kuloTitleSlot = "a";
  const commit = () => {
    if (isPage) root.dataset.kuloTitleSlot = "b";
    flushSync(update);
  };
  const prepare = options?.prepare;
  const transition = document.startViewTransition(
    prepare
      ? async () => {
          await settleBeforeCommit(prepare, options?.prepareTimeoutMs ?? 180);
          if (seq !== transitionSeq) return;
          commit();
        }
      : commit,
  );
  activeTransition = transition;
  const finish = () => {
    if (activeTransition !== transition) return;
    activeTransition = null;
    delete root.dataset.kuloTransition;
    delete root.dataset.kuloTitleSlot;
  };
  void transition.ready.catch((error: unknown) => {
    if (!(error instanceof DOMException && error.name === "AbortError")) console.error("无法播放设置页面过渡。", error);
  });
  void transition.finished.then(finish, (error: unknown) => {
    finish();
    console.error("设置页面过渡未完成。", error);
  });
}

export function transitionSettingsLayout(
  direction: SettingsLayoutDirection,
  update: () => void,
  options?: SettingsTransitionOptions,
): void {
  runSettingsTransition(direction, update, options);
}

export function transitionSettingsPage(
  direction: SettingsPageDirection,
  update: () => void,
  options?: SettingsTransitionOptions,
): void {
  runSettingsTransition(direction, update, options);
}
