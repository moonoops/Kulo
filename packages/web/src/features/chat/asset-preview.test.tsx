import { act, StrictMode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
});
