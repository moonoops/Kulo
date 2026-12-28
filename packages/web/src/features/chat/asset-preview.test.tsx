import { act, StrictMode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { deferred } from "../../../test/helpers/react-harness";
import { resetMediaSession } from "../../kulo-api-rest";
import { AssetImage, AssetImageGallery } from "./asset-preview";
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
