import { createElement, Fragment, isValidElement, type Context, type ReactElement, type ReactNode } from "react";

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

const depsChanged = (p?: readonly unknown[], n?: readonly unknown[]) =>
  !p || !n || p.length !== n.length || n.some((v, i) => !Object.is(v, p[i]));

export function createReactHookHarness(): ReactHookHarness {
  const h: ReactHookHarness = {
    cells: [], cursor: 0, mounted: false, idCounter: 0, pendingEffects: [], cleanups: [], contexts: new Map(),
    beginRender() {
      h.cursor = 0;
      h.pendingEffects = [];
    },
    flushEffects() {
      for (const run of h.pendingEffects.splice(0)) run();
    },
    unmount() {
      for (const cleanup of h.cleanups.splice(0)) cleanup();
      for (const cell of h.cells) {
        if (cell && typeof cell === "object" && "cleanup" in cell) (cell as EffectRecord).cleanup?.();
      }
      h.cells.length = 0;
      h.cursor = 0;
      h.mounted = false;
      h.idCounter = 0;
      h.pendingEffects = [];
    },
    reset() {
      h.unmount();
      h.contexts.clear();
    },
    render<T>(fn: () => T): T {
      h.beginRender();
      const out = fn();
      h.mounted = true;
      h.flushEffects();
      return out;
    },
  };
  return h;
}

export const reactHarness = createReactHookHarness();
export const resetReactHarness = () => reactHarness.reset();
export const flushReactEffects = () => reactHarness.flushEffects();
export const unmountReactHarness = () => reactHarness.unmount();
export const renderWithHooks = <T>(fn: () => T): T => reactHarness.render(fn);

export function mockReactModule<T extends typeof import("react")>(actual: T, h: ReactHookHarness = reactHarness): T {
  const schedule = (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = h.cursor++;
    const prev = h.cells[idx] as EffectRecord | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      h.pendingEffects.push(() => {
        prev?.cleanup?.();
        const cleanup = effect();
        h.cells[idx] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
      });
    }
  };
  return {
    ...actual,
    useState(init: unknown) {
      const idx = h.cursor++;
      if (!(idx in h.cells)) h.cells[idx] = typeof init === "function" ? (init as () => unknown)() : init;
      return [h.cells[idx], (n: unknown) => {
        h.cells[idx] = typeof n === "function" ? (n as (p: unknown) => unknown)(h.cells[idx]) : n;
      }];
    },
    useReducer(reducer: (s: unknown, a: unknown) => unknown, arg: unknown, init?: (a: unknown) => unknown) {
      const idx = h.cursor++;
      if (!(idx in h.cells)) h.cells[idx] = init ? init(arg) : arg;
      return [h.cells[idx], (a: unknown) => { h.cells[idx] = reducer(h.cells[idx], a); }];
    },
    useRef(init: unknown) {
      const idx = h.cursor++;
      if (!(idx in h.cells)) h.cells[idx] = { current: init };
      return h.cells[idx];
    },
    useEffect: schedule, useLayoutEffect: schedule,
    useCallback(fn: unknown, deps?: readonly unknown[]) {
      const idx = h.cursor++;
      const prev = h.cells[idx] as { fn: unknown; deps?: readonly unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) h.cells[idx] = { fn, deps };
      return (h.cells[idx] as { fn: unknown }).fn;
    },
    useMemo(factory: () => unknown, deps?: readonly unknown[]) {
      const idx = h.cursor++;
      const prev = h.cells[idx] as { value: unknown; deps?: readonly unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) h.cells[idx] = { value: factory(), deps };
      return (h.cells[idx] as { value: unknown }).value;
    },
    useContext: (ctx: Context<unknown>) =>
      h.contexts.has(ctx) ? h.contexts.get(ctx) : (ctx as unknown as { _currentValue?: unknown })._currentValue,
    useSyncExternalStore: (_s: unknown, snap: () => unknown) => snap(),
    useId() {
      const idx = h.cursor++;
      if (!(idx in h.cells)) h.cells[idx] = `:r${h.idCounter++}:`;
      return h.cells[idx];
    },
  } as T;
}

const HOOK_KEYS = [
  "useState", "useReducer", "useRef", "useEffect", "useLayoutEffect",
  "useCallback", "useMemo", "useContext", "useSyncExternalStore", "useId",
] as const;

export function createScopedReactHarness() {
  let active = false;
  let key = "";
  const instances = new Map<string, ReactHookHarness>();
  const mocks = new Map<string, typeof import("react")>();
  const getInst = (k = key) => instances.get(k) ?? instances.set(k, createReactHookHarness()).get(k)!;
  const mockReact = <T extends typeof import("react")>(actual: T): T => {
    const getMod = () => mocks.get(key) ?? mocks.set(key, mockReactModule(actual, getInst()) as typeof import("react")).get(key)!;
    const patched = Object.fromEntries(HOOK_KEYS.map((k) => [k, (...args: unknown[]) =>
      ((active ? getMod() : actual)[k] as (...a: unknown[]) => unknown)(...args)]));
    return { ...actual, ...patched } as T;
  };
  const renderTree = (
    el: ReactElement,
    shouldExpand: (fn: ((p: Record<string, unknown>) => ReactNode) & { name?: string }) => boolean,
  ): ReactNode => {
    const mounted = new Set<string>();
    const expand = (node: ReactNode, p = "root"): ReactNode => {
      if (Array.isArray(node)) return node.map((c, i) => expand(c, `${p}[${i}]`));
      if (!isValidElement<{ children?: ReactNode }>(node)) return node;
      if (typeof node.type === "function" && shouldExpand(node.type as never)) {
        const k = `${p}:${node.key ?? (node.type.name || "fn")}`;
        mounted.add(k);
        const prev = key;
        key = k;
        getInst(k).beginRender();
        const out = (node.type as (props: Record<string, unknown>) => ReactNode)(node.props as Record<string, unknown>);
        key = prev;
        return expand(out, k);
      }
      return node.props.children === undefined ? node : {
        ...node, props: { ...node.props, children: expand(node.props.children, `${p}/${typeof node.type === "string" ? node.type : "el"}`) },
      };
    };
    active = true;
    let tree: ReactNode;
    try { tree = expand(el); } finally { active = false; }
    for (const [k, inst] of instances) {
      if (!mounted.has(k)) {
        inst.unmount();
        instances.delete(k);
        mocks.delete(k);
      }
    }
    for (const [k, inst] of instances) {
      key = k;
      inst.flushEffects();
    }
    return tree;
  };
  const mount = <Args extends unknown[]>(fn: (...args: Args) => ReactNode) => {
    const id = `mount:${instances.size}`;
    const rerender = (...args: Args) => {
      const prev = key;
      key = id;
      active = true;
      getInst(id).beginRender();
      try { return fn(...args); } finally {
        active = false;
        key = prev;
        getInst(id).flushEffects();
      }
    };
    return Object.assign(rerender, { unmount: () => instances.get(id)?.unmount() });
  };
  const reset = () => {
    for (const [k, inst] of instances) {
      key = k;
      inst.reset();
    }
    instances.clear();
    mocks.clear();
    active = false;
    key = "";
  };
  return { mockReact, renderTree, mount, reset, setActive: (v: boolean) => { active = v; } };
}

export function mockHeroUiModule<T extends typeof import("@heroui/react")>(
  actual: T,
  store?: { presses?: Map<string, (() => void) | undefined>; switches?: Map<string, Record<string, unknown>> },
): T {
  const Pass = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children);
  const Modal = Object.assign(({ isOpen, children }: { isOpen?: boolean; children?: ReactNode }) =>
    isOpen ? createElement("div", { "data-modal-open": "true" }, children) : null, {
    Backdrop: Pass, Container: Pass, Header: Pass, Body: Pass, Footer: Pass, CloseTrigger: () => null,
    Dialog: ({ children, ...r }: { children?: ReactNode; "aria-label"?: string }) =>
      createElement("div", { role: "dialog", "aria-label": r["aria-label"] }, children),
    Heading: ({ children }: { children?: ReactNode }) => createElement("h2", null, children),
  });
  const Popover = Object.assign(Pass, { Content: Pass, Dialog: Pass });
  const Switch = Object.assign((props: Record<string, unknown>) => {
    store?.switches?.set(String(props["aria-label"] ?? ""), props);
    return createElement(actual.Switch as never, props);
  }, actual.Switch);
  const Button = (props: Record<string, unknown>) => {
    const name = typeof props["aria-label"] === "string"
      ? props["aria-label"] : typeof props.children === "string" ? props.children : undefined;
    if (name && store?.presses) {
      store.presses.set(name, typeof props.onPress === "function" ? () => (props.onPress as (e: unknown) => void)({}) : undefined);
    }
    return createElement(actual.Button as never, props);
  };
  return { ...actual, Modal, Popover, Switch, Button } as T;
}

type WalkProps = { children?: ReactNode | ((item: unknown) => ReactNode); items?: Iterable<unknown>; action?: ReactNode; footer?: ReactNode };

export function findElementsWhere<P = Record<string, unknown>>(
  tree: ReactNode,
  predicate: (el: ReactElement<P>) => boolean,
): ReactElement<P>[] {
  const results: ReactElement<P>[] = [];
  const visit = (value: ReactNode) => {
    for (const node of Array.isArray(value) ? value : [value]) {
      if (Array.isArray(node)) {
        visit(node);
        continue;
      }
      if (!isValidElement<WalkProps>(node)) continue;
      if (predicate(node as ReactElement<P>)) results.push(node as ReactElement<P>);
      const { children, items, action, footer } = node.props;
      visit(typeof children === "function" && items ? ([...items].map(children) as ReactNode) : (children as ReactNode));
      if (action !== undefined) visit(action);
      if (footer !== undefined) visit(footer);
    }
  };
  visit(tree);
  return results;
}

export const findElements = <P = Record<string, unknown>>(tree: ReactNode, type: unknown): ReactElement<P>[] =>
  findElementsWhere<P>(tree, (el) => el.type === type);

export function expandElements(
  node: ReactNode,
  shouldExpand: (type: ((props: Record<string, unknown>) => ReactNode) & { name?: string }) => boolean,
  custom?: (el: ReactElement<Record<string, unknown>>, recurse: (n: ReactNode) => ReactNode) => ReactNode | undefined,
): ReactNode {
  if (Array.isArray(node)) return node.map((n) => expandElements(n, shouldExpand, custom));
  if (!isValidElement<Record<string, unknown>>(node)) return node;
  if (custom) {
    const handled = custom(node, (n) => expandElements(n, shouldExpand, custom));
    if (handled !== undefined) return handled;
  }
  const fn = typeof node.type === "function" ? (node.type as ((p: Record<string, unknown>) => ReactNode) & { name?: string }) : null;
  if (fn && shouldExpand(fn)) return expandElements(fn(node.props), shouldExpand, custom);
  return { ...node, props: { ...node.props, children: expandElements(node.props.children as ReactNode, shouldExpand, custom) } };
}

export function visibleText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(visibleText).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  return isValidElement<{ children?: ReactNode }>(node) ? visibleText(node.props.children) : "";
}

const matchesLabel = (text: string, label: string | RegExp) =>
  typeof label === "string" ? text.trim() === label : label.test(text);

export function findButtonByLabel(tree: ReactNode, label: string | RegExp, buttonType?: unknown): ReactElement | undefined {
  return findElementsWhere<{ children?: ReactNode; "aria-label"?: string }>(tree, (el) => {
    if (buttonType !== undefined && el.type !== buttonType) return false;
    if (buttonType === undefined && el.type !== "button" && typeof el.type !== "function" && typeof el.type !== "object") return false;
    const aria = el.props["aria-label"];
    return (typeof aria === "string" && matchesLabel(aria, label)) || matchesLabel(visibleText(el.props.children), label);
  })[0];
}

export function requireButtonByLabel(tree: ReactNode, label: string | RegExp, buttonType?: unknown): ReactElement {
  const found = findButtonByLabel(tree, label, buttonType);
  if (!found) throw new Error(`Missing button: ${String(label)}`);
  return found;
}

export const pressButton = (tree: ReactNode, label: string | RegExp, buttonType?: unknown) =>
  (requireButtonByLabel(tree, label, buttonType) as ReactElement<{ onPress?: (e: unknown) => void }>).props.onPress?.({});

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const collectProps = <P>(tree: ReactNode, type: unknown): P[] => findElements<P>(tree, type).map((el) => el.props);
