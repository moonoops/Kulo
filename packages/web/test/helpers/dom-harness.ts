import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { expect, vi } from "vitest";

const hubRequire = createRequire(new URL("../../../hub/package.json", import.meta.url));
const { parseHTML } = hubRequire("linkedom") as {
  parseHTML(html: string): { document: Document; window: Window & typeof globalThis };
};

export interface MockHttpCall { key: string; route: string; method: string; path: string; body?: Record<string, unknown> }
export type MockHttpReply = unknown | ((body?: Record<string, unknown>, init?: RequestInit) => unknown | Promise<unknown>);

export function createDomHarness(options: { html?: string; url?: string; language?: string } = {}) {
  const { html = '<!doctype html><html><body class="kulo-ui"></body></html>', url = "http://localhost/", language = "zh-CN" } = options;
  let createRootFn: typeof import("react-dom/client").createRoot | undefined;
  let root: Root | undefined;
  let domWindow: (Window & typeof globalThis) | undefined;
  let domDocument: Document | undefined;
  const restoreDOM: Array<() => void> = [];
  const clipboardWrites: string[] = [];
  const unexpectedRequests: string[] = [];

  function defineMissing(target: object, key: string, value: unknown) {
    if (key in target) return;
    Object.defineProperty(target, key, { configurable: true, value, writable: true });
    restoreDOM.push(() => { Reflect.deleteProperty(target, key); });
  }

  async function setup() {
    const dom = parseHTML(html);
    domWindow = dom.window;
    domDocument = dom.document;
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    Object.defineProperty(dom.document, "oninput", { value: null, configurable: true });
    for (const k of [
      "Node", "DocumentFragment", "Element", "HTMLElement", "SVGElement",
      "HTMLInputElement", "HTMLButtonElement", "HTMLSelectElement", "HTMLTextAreaElement",
      "Event", "CustomEvent", "MutationObserver",
    ] as const) vi.stubGlobal(k, dom.window[k]);
    vi.stubGlobal("location", new URL(url));
    vi.stubGlobal("navigator", {
      userAgent: "Node.js", language, platform: "MacIntel",
      clipboard: { writeText: async (v: string) => { clipboardWrites.push(v); } },
    });
    vi.stubGlobal("screen", { width: 1024, height: 768 });
    vi.stubGlobal("visualViewport", Object.assign(new EventTarget(), {
      width: 1024, height: 768, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1,
    }));
    vi.stubGlobal("CSS", { escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`), supports: () => false });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("NodeFilter", { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 });
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("getComputedStyle", (el: HTMLElement) => el.style);
    defineMissing(Object.getPrototypeOf(dom.document.body.style), "getPropertyPriority", () => "");
    defineMissing(dom.window.Element.prototype, "getAnimations", () => []);
    for (const k of [
      "scrollTop", "scrollLeft", "scrollWidth", "scrollHeight",
      "clientTop", "clientLeft", "clientWidth", "clientHeight", "offsetWidth", "offsetHeight",
    ]) defineMissing(dom.window.HTMLElement.prototype, k, 0);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    ({ createRoot: createRootFn } = await import("react-dom/client"));
    return { window: dom.window, document: dom.document, createRoot: createRootFn };
  }

  async function unmount() {
    if (root) await act(async () => root!.unmount());
    root = undefined;
  }

  async function cleanup() {
    await unmount();
    vi.useRealTimers();
    domDocument?.body.replaceChildren();
    clipboardWrites.length = 0;
    expect(unexpectedRequests.splice(0)).toEqual([]);
  }

  function teardown() {
    restoreDOM.splice(0).forEach((fn) => fn());
    vi.unstubAllGlobals();
  }

  async function mount(content: ReactNode) {
    if (!createRootFn) throw new Error("Call harness.setup() in beforeAll before mount()");
    root ??= createRootFn(document.body.appendChild(document.createElement("div")));
    await act(async () => root!.render(content));
  }

  const find = (text: string, selector: string, scope: ParentNode = document) =>
    Array.from(scope.querySelectorAll<HTMLElement>(selector)).find((el) =>
      el.getAttribute("aria-label") === text || el.textContent?.trim() === text);

  function named(text: string, selector = "button", scope: ParentNode = document): HTMLElement {
    const el = find(text, selector, scope);
    expect(el, `${selector} named ${text}`).toBeDefined();
    return el!;
  }

  async function press(target: HTMLElement) {
    expect(target.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      target.dispatchEvent(Object.assign(new Event("click", { bubbles: true, cancelable: true }), { button: 0, detail: 0 }));
    });
  }

  function field(labelText: string, scope: ParentNode = document): HTMLInputElement {
    const id = named(labelText, "label", scope).getAttribute("for");
    const input = id ? document.getElementById(id) : null;
    expect(input).toBeInstanceOf(HTMLInputElement);
    return input as HTMLInputElement;
  }

  async function fill(labelText: string, value: string, scope: ParentNode = document) {
    const input = field(labelText, scope);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function toggleInput(input: HTMLInputElement) {
    input.checked = !input.checked;
    await press(input);
  }

  async function toggleSwitch(label: string, scope: ParentNode = document) {
    await toggleInput(named(label, "label", scope).querySelector<HTMLInputElement>('input[role="switch"]')!);
  }

  function expectImeEnterGuard(input: HTMLElement) {
    for (const [isComposing, keyCode, prevented] of [[true, 13, true], [false, 229, true], [false, 13, false]] as const) {
      const enter = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", isComposing, keyCode });
      input.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(prevented);
    }
  }

  async function submitForm(buttonLabel = "保存") {
    const save = named(buttonLabel);
    expect(save.getAttribute("type")).toBe("submit");
    expect(save.hasAttribute("disabled")).toBe(false);
    const form = save.getAttribute("form") ? document.getElementById(save.getAttribute("form")!) : save.closest("form");
    expect(form?.tagName).toBe("FORM");
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  }

  function mockHttp(routes: Record<string, MockHttpReply>, opts: { requireNoRedirect?: boolean } = {}) {
    const calls: MockHttpCall[] = [];
    vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const key = `${method} ${path}`;
      if (opts.requireNoRedirect && init.redirect !== "error") unexpectedRequests.push(`Redirects permitted on ${key}`);
      const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({ key, route: key, method, path, body });
      if (!Object.hasOwn(routes, key)) {
        unexpectedRequests.push(key);
        throw new Error(`Unexpected request: ${key}`);
      }
      const reply = routes[key];
      const res = typeof reply === "function"
        ? await (reply as (b?: Record<string, unknown>, i?: RequestInit) => unknown)(body, init)
        : reply;
      return res instanceof Response ? res : Response.json(res ?? {});
    });
    return calls;
  }

  const q = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = document) => scope.querySelector<T>(sel)!;
  const qa = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = document) => Array.from(scope.querySelectorAll<T>(sel));
  const click = (text: string, selector = "button", scope: ParentNode = document) => press(named(text, selector, scope));

  return {
    setup, cleanup, teardown, mount, unmount, find, named, press, click, q, qa, field, fill,
    toggleInput, toggleSwitch, expectImeEnterGuard, submitForm, mockHttp,
    clipboardWrites, unexpectedRequests,
    get window() { return domWindow; },
    get document() { return domDocument; },
  };
}
