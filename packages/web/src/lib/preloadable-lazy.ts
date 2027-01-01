import { createElement, lazy, type ComponentProps, type ComponentType, type ReactElement } from "react";

export interface PreloadableComponent<T extends ComponentType<any>> {
  (props: ComponentProps<T>): ReactElement;
  preload: () => Promise<void>;
  isReady: () => boolean;
}

/** Lazy component wrapper that renders synchronously once preloaded so view transitions never snapshot a spinner. */
export function preloadableLazy<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
): PreloadableComponent<T> {
  let resolved: T | null = null;
  let pending: Promise<void> | null = null;
  const load = () => loader().then((mod) => {
    resolved = mod.default;
    return mod;
  });
  const Lazy = lazy(load);
  const preload = () => {
    if (resolved) return Promise.resolve();
    if (!pending) {
      pending = load().then(() => undefined, () => {
        pending = null;
      });
    }
    return pending;
  };
  const Component = (props: ComponentProps<T>) =>
    resolved ? createElement(resolved, props) : createElement(Lazy, props);
  Component.preload = preload;
  Component.isReady = () => resolved !== null;
  return Component;
}
