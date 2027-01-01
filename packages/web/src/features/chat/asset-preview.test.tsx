import { act, StrictMode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { deferred } from "../../../test/helpers/react-harness";
import { DEFAULT_PRESET } from "../../appearance-presets";
import { resetMediaSession } from "../../kulo-api-rest";
import { setAppearanceTheme } from "../../kulo-appearance";
import { AssetImage, AssetImageGallery, FileMessage } from "./asset-preview";
import { InlineDiagram } from "./inline-diagram";

describe("chat image and diagram previews", () => {
  const dom = createDomHarness();
  beforeAll(() => dom.setup());
  afterEach(async () => {
    await dom.cleanup();
    resetMediaSession();
  });
  afterAll(() => dom.teardown());

  const mountImage = (src = "/api/uploads/photo") =>
    dom.mount(<StrictMode><AssetImage image={{ src, name: "photo.png" }} /></StrictMode>);
  const session = () => Response.json({ expiresAt: Date.now() + 600_000 });
  const thumbnail = () => dom.q<HTMLImageElement>(".kulo-chat-image-trigger img");
  const preview = () => dom.q<HTMLImageElement>(".kulo-chat-preview-image");
  const fail = (image: HTMLImageElement) => act(async () => { image.dispatchEvent(new Event("error")); });

  it("uses the original image dimensions when the load update runs after event dispatch", async () => {
    await mountImage();
    await dom.click("预览图片：photo.png");
    const image = preview();
    expect(image.getAttribute("src")).toBe("/api/uploads/photo");
    Object.defineProperties(image, { naturalWidth: { value: 1280 }, naturalHeight: { value: 720 } });
    await act(async () => { image.dispatchEvent(new Event("load")); });
    expect(image.style.width).toBe("1280px");
    expect(image.style.height).toBe("720px");
    expect(thumbnail().getAttribute("src")).toBe("/api/uploads/photo?variant=thumb");
  });

  it("keeps the thumbnail available while retrying a failed original in the preview", async () => {
    dom.mockHttp({ "POST /api/media/session": session });
    await mountImage();
    await dom.click("预览图片：photo.png");
    const original = preview();
    await fail(original);
    expect(dom.q('[role="dialog"]').textContent).toContain("图片无法显示");
    expect(thumbnail().getAttribute("src")).toBe("/api/uploads/photo?variant=thumb");
    await dom.click("重试");
    expect(preview()).not.toBe(original);
    expect(preview().getAttribute("src")).toBe("/api/uploads/photo");
  });

  it("falls back to the original and lets the user retry in place if both requests fail", async () => {
    dom.mockHttp({ "POST /api/media/session": session });
    await mountImage();
    await fail(thumbnail());
    expect(thumbnail().getAttribute("src")).toBe("/api/uploads/photo");
    await fail(thumbnail());
    expect(dom.q(".kulo-chat-image-error").textContent).toContain("图片无法显示");
    await dom.click("重试");
    expect(thumbnail().getAttribute("src")).toBe("/api/uploads/photo?variant=thumb");
    await dom.click("预览图片：photo.png");
    expect(preview().getAttribute("src")).toBe("/api/uploads/photo");
  });

  it("waits for a fresh media session before falling back and ignores a superseded thumbnail", async () => {
    const refresh = deferred<Response>();
    dom.mockHttp({ "POST /api/media/session": () => refresh.promise });
    await mountImage();
    await fail(thumbnail());
    expect(thumbnail().getAttribute("src")).toBe("/api/uploads/photo?variant=thumb");
    await mountImage("/api/uploads/next");
    await mountImage();
    await act(async () => refresh.resolve(session()));
    expect(thumbnail().getAttribute("src")).toBe("/api/uploads/photo?variant=thumb");
  });

  it("keeps the retry action available if media renewal fails, without looping", async () => {
    const calls = dom.mockHttp({ "POST /api/media/session": () => new Response(null, { status: 403 }) });
    await mountImage();
    await fail(thumbnail());
    await fail(thumbnail());
    expect(dom.named("重试")).toBeDefined();
    expect(calls).toHaveLength(1);
  });

  it("does not refresh the Hub session for an external image", async () => {
    const calls = dom.mockHttp({});
    const url = "https://example.test/photo.png";
    await mountImage(url);
    await fail(thumbnail());
    await dom.click("重试");
    expect(thumbnail().getAttribute("src")).toBe(url);
    expect(calls).toHaveLength(0);
  });

  it("does not replace the next image when an earlier retry completes", async () => {
    const assets = ["first", "second"].map(id => ({
      id, name: id, kind: "image" as const, mimeType: "image/png", size: 12, url: `/api/uploads/${id}`,
    }));
    await dom.mount(<AssetImageGallery assets={assets} />);
    await dom.click("预览图片：first");
    await fail(preview());
    const refresh = deferred<Response>();
    dom.mockHttp({ "POST /api/media/session": () => refresh.promise });
    await dom.click("重试");
    await dom.click("下一张图片");
    const second = preview();
    expect(second.getAttribute("src")).toBe("/api/uploads/second");
    await act(async () => refresh.resolve(session()));
    expect(preview() === second).toBe(true);
  });

  it("renders a single image directly without a file card header and preserves data-asset-id", async () => {
    const photo = { id: "shot1", name: "手机设置截图.jpg", kind: "image" as const, mimeType: "image/jpeg", size: 93892, url: "/api/uploads/shot1", width: 1220, height: 2712 };
    await dom.mount(<AssetImageGallery assets={[photo]} />);
    expect(dom.document!.querySelector(".kulo-chat-artifact")).toBeNull();
    expect(dom.document!.querySelector(".kulo-artifact-header")).toBeNull();
    expect(dom.q(".kulo-chat-image-gallery").getAttribute("data-count")).toBe("1");
    expect(dom.q('[data-asset-id="shot1"]')).toBeTruthy();
    expect(thumbnail().getAttribute("width")).toBe("1220");
    expect(thumbnail().getAttribute("height")).toBe("2712");
  });

  it("follows system and app theme in image lightbox and file previews while preserving manual toggle", async () => {
    dom.mockHttp({ "GET /api/uploads/s1": () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }) });
    const store = new Map<string, string>();
    const origStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } },
    });
    let sysDark = true;
    const listeners = new Set<() => void>();
    const origMatchMedia = window.matchMedia;
    window.matchMedia = (() => ({
      get matches() { return sysDark; },
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    })) as unknown as typeof window.matchMedia;
    try {
      await act(async () => setAppearanceTheme(DEFAULT_PRESET, "system"));
      const photo = { id: "p1", name: "手机截图.jpg", kind: "image" as const, mimeType: "image/jpeg", size: 1024, url: "/api/uploads/p1" };
      const svg = { id: "s1", name: "图标.svg", kind: "file" as const, mimeType: "image/svg+xml", size: 512, url: "/api/uploads/s1" };
      await dom.mount(<><AssetImageGallery assets={[photo]} /><FileMessage asset={svg} /></>);
      // File header paper toggle follows system dark mode initially.
      expect(dom.named("切换到浅色底：图标.svg")).toBeDefined();
      // System theme changing to light updates file preview to light.
      await act(async () => {
        sysDark = false;
        listeners.forEach(fn => fn());
      });
      expect(dom.named("切换到深色底：图标.svg")).toBeDefined();
      // Explicit app dark theme switches file preview back to dark.
      await act(async () => setAppearanceTheme(DEFAULT_PRESET, "dark"));
      expect(dom.named("切换到浅色底：图标.svg")).toBeDefined();
      // Opening image lightbox follows app dark mode, supports manual toggle, and re-syncs when theme changes.
      await dom.click("预览图片：手机截图.jpg");
      const stage = dom.q(".kulo-chat-preview-stage");
      expect(stage.getAttribute("data-paper")).toBe("dark");
      expect(dom.named("切换到浅色底：手机截图.jpg")).toBeDefined();
      await dom.click("切换到浅色底：手机截图.jpg");
      expect(stage.getAttribute("data-paper")).toBe("light");
      await act(async () => setAppearanceTheme(DEFAULT_PRESET, "light"));
      expect(stage.getAttribute("data-paper")).toBe("light");
      await act(async () => setAppearanceTheme(DEFAULT_PRESET, "dark"));
      expect(stage.getAttribute("data-paper")).toBe("dark");
    } finally {
      window.matchMedia = origMatchMedia;
      await act(async () => setAppearanceTheme(DEFAULT_PRESET, "dark"));
      if (origStorage === undefined) Reflect.deleteProperty(globalThis, "localStorage");
      else Object.defineProperty(globalThis, "localStorage", { configurable: true, value: origStorage });
    }
  });

  it("offers recovery inside an expanded diagram when the preview fails after opening", async () => {
    const response = deferred<Response>();
    let attempts = 0;
    dom.mockHttp({
      "POST /api/media/session": session,
      "HEAD /api/uploads/diagram/preview": () => ++attempts === 1 ? response.promise : new Response(null),
    });
    await dom.mount(<InlineDiagram asset={{
      id: "diagram", name: "流程.html", kind: "file", mimeType: "text/html", size: 12, url: "/api/uploads/diagram",
    }} fallbackText="A → B" />);
    await dom.click("放大查看：流程");
    await act(async () => response.resolve(new Response(null, { status: 404 })));
    const dialog = dom.q('[role="dialog"]');
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("A → B");
    await dom.click("重试", "button", dialog);
    expect(dialog.querySelector("iframe")?.getAttribute("src")).toBe("/api/uploads/diagram/preview");
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
  });

  it("dismisses on empty backdrop click, supports double-click/wheel/toggle zoom, and saves images with error recovery", async () => {
    const photo = { id: "shot2", name: "客厅温控.jpeg", kind: "image" as const, mimeType: "image/jpeg", size: 226300, url: "/api/uploads/shot2", width: 1264, height: 2728 };
    const saveFile = vi.fn().mockRejectedValueOnce(new Error("磁盘空间不足")).mockResolvedValueOnce("saved");
    const origRO = globalThis.ResizeObserver;
    const observers: Array<() => void> = [];
    globalThis.ResizeObserver = class {
      constructor(private cb: () => void) { observers.push(cb); }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    window.kuloDesktop = { openFile: vi.fn(), revealFile: vi.fn(), saveFile };
    const ev = (type: string, props: Record<string, unknown>) => Object.assign(new Event(type, { bubbles: true, cancelable: true }), props);
    try {
      await dom.mount(<AssetImageGallery assets={[photo]} />);
      await dom.click("预览图片：客厅温控.jpeg");
      const stage = dom.q<HTMLDivElement>(".kulo-chat-preview-stage");
      const image = preview();
      Object.defineProperties(stage, { clientWidth: { value: 1200, configurable: true }, clientHeight: { value: 800, configurable: true } });
      stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
      Object.defineProperties(image, { naturalWidth: { value: 1264 }, naturalHeight: { value: 2728 } });
      await act(async () => {
        observers.forEach((cb) => cb());
        image.dispatchEvent(new Event("load"));
      });
      const scaleBtn = dom.q<HTMLButtonElement>(".kulo-chat-preview-scale-btn");
      expect(scaleBtn.textContent).toBe("24%");
      const initialTransform = image.style.transform;

      // Single-clicking on the image itself must not dismiss the lightbox.
      await act(async () => {
        image.dispatchEvent(ev("click", { button: 0, clientX: 600, clientY: 400 }));
      });
      const backdrop = dom.q<HTMLDivElement>(".kulo-chat-preview-backdrop");
      expect(backdrop.getAttribute("data-exiting")).toBeNull();

      // Double-clicking the image toggles zoom (fit -> 100% -> fit).
      await act(async () => {
        image.dispatchEvent(ev("dblclick", { clientX: 600, clientY: 250 }));
      });
      expect(scaleBtn.textContent).toBe("100%");
      expect(image.style.transform).not.toBe(initialTransform);
      await act(async () => {
        image.dispatchEvent(ev("dblclick", { clientX: 600, clientY: 250 }));
      });
      expect(scaleBtn.textContent).toBe("24%");
      expect(image.style.transform).toBe(initialTransform);

      // Scale button in the floating dock toggles fit <-> 100%.
      await dom.click(scaleBtn.getAttribute("aria-label")!);
      expect(scaleBtn.textContent).toBe("100%");
      await dom.click(scaleBtn.getAttribute("aria-label")!);
      expect(scaleBtn.textContent).toBe("24%");

      // Mouse wheel zooms smoothly anchored at pointer.
      await act(async () => {
        stage.dispatchEvent(ev("wheel", { deltaY: -120, deltaMode: 0, ctrlKey: false, metaKey: false, clientX: 600, clientY: 400 }));
      });
      expect(scaleBtn.textContent).not.toBe("24%");

      // Keyboard "0" resets to fit and "1" jumps to 100%.
      await act(async () => { stage.dispatchEvent(ev("keydown", { key: "0" })); });
      expect(scaleBtn.textContent).toBe("24%");
      await act(async () => { stage.dispatchEvent(ev("keydown", { key: "1" })); });
      expect(scaleBtn.textContent).toBe("100%");

      // Save As surfaces failures cleanly and succeeds on retry.
      await dom.click("另存为：客厅温控.jpeg");
      expect(dom.q('[role="alert"]').textContent).toContain("磁盘空间不足");
      await dom.click("另存为：客厅温控.jpeg");
      expect(saveFile).toHaveBeenCalledTimes(2);
      expect(saveFile).toHaveBeenLastCalledWith("shot2");
      expect(dom.document!.querySelector(".kulo-chat-preview-error")).toBeNull();

      // Clicking the empty backdrop outside the image dismisses the lightbox.
      await act(async () => {
        stage.dispatchEvent(ev("click", { button: 0, detail: 0, clientX: 40, clientY: 400 }));
      });
      expect(backdrop.getAttribute("data-exiting")).toBe("true");
    } finally {
      globalThis.ResizeObserver = origRO;
      delete window.kuloDesktop;
    }
  });

  it("toggles small images between 100% and 200% and shows Save As for non-asset images", async () => {
    const origRO = globalThis.ResizeObserver;
    const observers: Array<() => void> = [];
    globalThis.ResizeObserver = class {
      constructor(private cb: () => void) { observers.push(cb); }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      await dom.mount(<AssetImage image={{ src: "blob:https://kulo.test/icon", name: "小图标.png" }} />);
      await dom.click("预览图片：小图标.png");
      const stage = dom.q<HTMLDivElement>(".kulo-chat-preview-stage");
      const image = preview();
      Object.defineProperties(stage, { clientWidth: { value: 1200, configurable: true }, clientHeight: { value: 800, configurable: true } });
      Object.defineProperties(image, { naturalWidth: { value: 200 }, naturalHeight: { value: 200 } });
      await act(async () => {
        observers.forEach((cb) => cb());
        image.dispatchEvent(new Event("load"));
      });
      const scaleBtn = dom.q<HTMLButtonElement>(".kulo-chat-preview-scale-btn");
      expect(scaleBtn.textContent).toBe("100%");
      await dom.click(scaleBtn.getAttribute("aria-label")!);
      expect(scaleBtn.textContent).toBe("200%");
      await dom.click(scaleBtn.getAttribute("aria-label")!);
      expect(scaleBtn.textContent).toBe("100%");
      expect(dom.named("另存为：小图标.png")).toBeDefined();
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });
});
