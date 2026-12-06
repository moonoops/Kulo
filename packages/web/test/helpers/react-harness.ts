import { isValidElement, type Context, type ReactElement, type ReactNode } from "react";

interface EffectRecord {
  deps?: readonly unknown[];
  cleanup?: () => void;
}

export interface ReactHookHarness {
  cells: unknown[];
  cursor: number;
  mounted: boolean;
  idCounter: number;
  pendingEffects: Array<() => void>;
  cleanups: Array<() => void>;
  contexts: Map<Context<unknown>, unknown>;
  reset(): void;
  beginRender(): void;
  flushEffects(): void;
  unmount(): void;
  render<T>(fn: () => T): T;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((value, i) => !Object.is(value, prev[i]));
}

export function createReactHookHarness(): ReactHookHarness {
  const h: ReactHookHarness = { cells: [], cursor: 0, mounted: false, idCounter: 0, pendingEffects: [], cleanups: [],
    contexts: new Map(), beginRender() {
      h.cursor = 0;
      h.pendingEffects = [];
    }, flushEffects() {
      for (const run of h.pendingEffects.splice(0)) run();
    }, unmount() {
      for (const cleanup of h.cleanups.splice(0)) cleanup();
      for (const cell of h.cells) {
        if (cell && typeof cell === "object" && "cleanup" in cell && typeof (cell as EffectRecord).cleanup === "function") {
          (cell as EffectRecord).cleanup!();
        }
      }
      h.cells.length = 0;
      h.cursor = 0;
      h.mounted = false;
      h.idCounter = 0;
      h.pendingEffects = [];
    }, reset() {
      h.unmount();
      h.contexts.clear();
    }, render<T>(fn: () => T): T {
      h.beginRender();
      const result = fn();
      h.mounted = true;
      h.flushEffects();
      return result;
    },
  };
  return h;
}

export const reactHarness = createReactHookHarness();
export const resetReactHarness = () => reactHarness.reset();
export const flushReactEffects = () => reactHarness.flushEffects();
export const unmountReactHarness = () => reactHarness.unmount();
export const renderWithHooks = <T>(fn: () => T): T => reactHarness.render(fn);

export function mockReactModule<T extends typeof import("react")>(actual: T, h: ReactHookHarness = reactHarness,): T {
  const scheduleEffect = (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = h.cursor++;
    const prev = h.cells[idx] as EffectRecord | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      h.pendingEffects.push(() => {
        prev?.cleanup?.();
        const cleanup = effect();
        h.cells[idx] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined } satisfies EffectRecord;
      });
    }
  };
  return { ...actual, useState(initial: unknown) {
      const idx = h.cursor++;
      if (!(idx in h.cells)) h.cells[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      const setState = (next: unknown) => {
        h.cells[idx] = typeof next === "function" ? (next as (prev: unknown) => unknown)(h.cells[idx]) : next;
      };
      return [h.cells[idx], setState];
    }, useReducer(reducer: (s: unknown, a: unknown) => unknown, initialArg: unknown, init?: (arg: unknown) => unknown) {
      const idx = h.cursor++;
      if (!(idx in h.cells)) h.cells[idx] = init ? init(initialArg) : initialArg;
      const dispatch = (action: unknown) => {
        h.cells[idx] = reducer(h.cells[idx], action);
      };
      return [h.cells[idx], dispatch];
    }, useRef(initial: unknown) {
      const idx = h.cursor++;
      if (!(idx in h.cells)) h.cells[idx] = { current: initial };
      return h.cells[idx];
    }, useEffect: scheduleEffect, useLayoutEffect: scheduleEffect, useCallback(fn: unknown, deps?: readonly unknown[]) {
      const idx = h.cursor++;
      const prev = h.cells[idx] as { fn: unknown; deps?: readonly unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) h.cells[idx] = { fn, deps };
      return (h.cells[idx] as { fn: unknown }).fn;
    }, useMemo(factory: () => unknown, deps?: readonly unknown[]) {
      const idx = h.cursor++;
      const prev = h.cells[idx] as { value: unknown; deps?: readonly unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) h.cells[idx] = { value: factory(), deps };
      return (h.cells[idx] as { value: unknown }).value;
    }, useContext(context: Context<unknown>) {
      if (h.contexts.has(context)) return h.contexts.get(context);
      return (context as unknown as { _currentValue?: unknown })._currentValue;
    }, useSyncExternalStore(_subscribe: unknown, getSnapshot: () => unknown) {
      return getSnapshot();
    }, useId() {
      const idx = h.cursor++;
      if (!(idx in h.cells)) h.cells[idx] = `:r${h.idCounter++}:`;
      return h.cells[idx];
    }, } as T;
}

export function findElementsWhere<P = Record<string, unknown>>(tree: ReactNode, predicate: (el: ReactElement<P>) => boolean,
): ReactElement<P>[] {
  const results: ReactElement<P>[] = [];
  const visit = (value: ReactNode) => {
    for (const node of Array.isArray(value) ? value : [value]) {
      if (Array.isArray(node)) {
        visit(node);
        continue;
      }
      if (!isValidElement<{ children?: ReactNode }>(node)) continue;
      if (predicate(node as ReactElement<P>)) results.push(node as ReactElement<P>);
      visit(node.props.children);
    }
  };
  visit(tree);
  return results;
}

export function findElements<P = Record<string, unknown>>(tree: ReactNode, type: unknown): ReactElement<P>[] {
  return findElementsWhere<P>(tree, (el) => el.type === type);
}

export function visibleText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(visibleText).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  if (isValidElement<{ children?: ReactNode }>(node)) return visibleText(node.props.children);
  return "";
}

function matchesLabel(text: string, label: string | RegExp): boolean {
  return typeof label === "string" ? text.trim() === label : label.test(text);
}

export function findButtonByLabel(tree: ReactNode, label: string | RegExp, buttonType?: unknown): ReactElement | undefined {
  return findElementsWhere<{ children?: ReactNode; "aria-label"?: string }>(tree, (el) => {
    if (buttonType !== undefined && el.type !== buttonType) return false;
    if (buttonType === undefined && el.type !== "button" && !(typeof el.type === "function" || typeof el.type === "object")) return false;
    const aria = el.props["aria-label"];
    return (typeof aria === "string" && matchesLabel(aria, label)) || matchesLabel(visibleText(el.props.children), label);
  })[0];
}

export function requireButtonByLabel(tree: ReactNode, label: string | RegExp, buttonType?: unknown): ReactElement {
  const found = findButtonByLabel(tree, label, buttonType);
  if (!found) throw new Error(`Missing button: ${String(label)}`);
  return found;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function collectProps<P>(tree: ReactNode, type: unknown): P[] {
  return findElements<P>(tree, type).map((el) => el.props);
}
