import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatAttachment } from "@kulo/protocol";
import { constrainPreviewPan, constrainPreviewScale, fitPreviewScale, previewPanLimits, zoomPreviewAtPoint } from "./asset-preview";
import {
  BinaryPreviewLimitError, downloadFileAsset, extractUploadAssetId, fileAssetUrl, filePreviewKind, isOfficePreviewKind,
  isOversizedOfficeFile, isPreviewableFile, MAX_OFFICE_PREVIEW_BYTES, MAX_TEXT_PREVIEW_BYTES,
  openFileInDefaultApp, openHtmlInBrowser, prepareHtmlPreview, readBinaryPreview, readFileAsset, readTextPreview,
  resolveImageFileName, saveBlobAs, saveImageAsset,
} from "./file-actions";
import { resetPdfPageScroll } from "./office-preview-shell";
import { PdfBinaryDataFactory } from "./pdf-preview";

const api = vi.hoisted(() => ({ ensureMediaSession: vi.fn(), getAuthTokenFromUrl: vi.fn(() => "qa-tok") }));
vi.mock("../../kulo-api", () => api);
const OCT = "application/octet-stream";
const asset: ChatAttachment = { id: "att_1", kind: "file", name: "方案.pptx", mimeType: OCT, size: 3, url: "https://x.test/d" };
const pull = (chunk: () => Uint8Array, onCancel: () => void) =>
  new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(chunk()); }, cancel: onCancel });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("chat file actions, classification & preview utilities", () => {
  it("reads local endpoints, validates IDs, and handles desktop/browser open & download flows", async () => {
    const req = vi.fn().mockResolvedValue(new Response("file"));
    vi.stubGlobal("fetch", req);
    await readFileAsset(asset.id);
    expect(req).toHaveBeenCalledWith("/api/uploads/att_1",
      expect.objectContaining({ headers: { Authorization: "Bearer qa-tok" }, credentials: "same-origin", redirect: "error" }));
    for (const bad of ["../settings", "a?token=x", "a/b", "https://host/a"]) expect(() => fileAssetUrl(bad)).toThrow();
    api.ensureMediaSession.mockResolvedValue({});
    req.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(prepareHtmlPreview(asset.id)).resolves.toBe("/api/uploads/att_1/preview");
    req.mockResolvedValueOnce(new Response(JSON.stringify({ error: "无权读取此文件" }), { status: 403 }));
    await expect(readFileAsset(asset.id)).rejects.toThrow("无权读取此文件");
    req.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(prepareHtmlPreview(asset.id)).rejects.toThrow("404");

    const [saveFile, openFile] = [vi.fn().mockResolvedValue("canceled"), vi.fn().mockResolvedValue(undefined)];
    req.mockClear();
    vi.stubGlobal("window", { kuloDesktop: { saveFile, openFile } });
    await Promise.all([downloadFileAsset(asset), openHtmlInBrowser(asset.id), openFileInDefaultApp(asset.id)]);
    expect([saveFile.mock.calls, openFile.mock.calls, req.mock.calls.length]).toEqual([[[asset.id]],
      [[asset.id, "browser"], [asset.id, "default"]], 0]);
    await expect(openFileInDefaultApp("../invalid")).rejects.toThrow("文件编号无效");

    vi.useFakeTimers();
    const [anchor, revoke] = [{ href: "", download: "", click: vi.fn() }, vi.fn()];
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { createElement: () => anchor });
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:dl"), revokeObjectURL: revoke });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("ppt")));
    await downloadFileAsset(asset);
    vi.runAllTimers();
    expect([anchor.download, revoke.mock.calls[0]]).toEqual(["方案.pptx", ["blob:dl"]]);
    await expect(openFileInDefaultApp(asset.id)).rejects.toThrow("请先另存为");

    const tab = { opener: {}, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
    vi.stubGlobal("window", { open: vi.fn(() => tab) });
    const p = openHtmlInBrowser(asset.id);
    expect(tab.opener).toBeNull();
    await p;
    expect(tab.location.replace).toHaveBeenCalledWith("/api/uploads/att_1/view");
    api.ensureMediaSession.mockRejectedValueOnce(new Error("会话已失效"));
    await expect(openHtmlInBrowser(asset.id)).rejects.toThrow("会话已失效");
    expect(tab.close).toHaveBeenCalledOnce();
    vi.stubGlobal("window", { open: () => null });
    await expect(openHtmlInBrowser(asset.id)).rejects.toThrow("弹出窗口");
  });

  it("classifies file types, enforces 15 MiB and 256 KB stream bounds, and respects abort", async () => {
    const kinds: [string, string, string | undefined][] = [
      ["a.html", "text/html", "html"], ["a.txt", "text/html", "text"], ["a.html", OCT, undefined],
      ["a.PDF", OCT, "pdf"], ["a", "application/pdf", "pdf"], ["a.docx", OCT, "docx"],
      ["a.XLSX", OCT, "xlsx"], ["a.pptx", OCT, "pptx"], ["a.md", OCT, "markdown"],
      ["a.svg", OCT, "svg"], ["a", "image/svg+xml", "svg"], ["a.csv", "text/csv", "csv"], ["a.tsv", OCT, "csv"],
      ["a.json", "application/json", "text"], ["a.py", OCT, "text"], ["a.doc", OCT, undefined], ["a.zip", OCT, undefined],
    ];
    for (const [name, mimeType, exp] of kinds) expect([filePreviewKind({ name, mimeType }),
      isPreviewableFile({ name, mimeType })]).toEqual([exp, exp !== undefined]);
    const over: [string, string, number, boolean][] = [
      ["a.pptx", OCT, MAX_OFFICE_PREVIEW_BYTES + 1, true], ["a.xlsx", OCT, MAX_OFFICE_PREVIEW_BYTES,
        false], ["a.pdf", "application/pdf", MAX_OFFICE_PREVIEW_BYTES + 1, false],
    ];
    expect([isOfficePreviewKind("docx"), isOfficePreviewKind("pdf")]).toEqual([true, false]);
    for (const [name, mimeType, size, exp] of over) expect(isOversizedOfficeFile({ name, mimeType, size })).toBe(exp);

    const utf8 = new TextEncoder().encode("客厅灯光\n原始文件");
    const split = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(utf8.subarray(0, 4));
        c.enqueue(utf8.subarray(4));
        c.close();
      },
    });
    await expect(readTextPreview(new Response(split))).resolves.toEqual({ text: "客厅灯光\n原始文件", truncated: false });

    let [tCan, bCan, clCan, pushed] = [false, false, false, 0];
    const hugeT = pull(() => new Uint8Array(MAX_TEXT_PREVIEW_BYTES + 10).fill(65), () => {
      tCan = true; });
    expect([(await readTextPreview(new Response(hugeT))).truncated, tCan]).toEqual([true, true]);
    const hugeB = pull(() => {
      pushed += 60;
      return new Uint8Array(60).fill(1);
    }, () => { bCan = true; });
    await expect(readBinaryPreview(new Response(hugeB), 100)).rejects.toBeInstanceOf(BinaryPreviewLimitError);
    expect([bCan, pushed <= 120]).toEqual([true, true]);
    const cl = pull(() => new Uint8Array(64), () => {
      clCan = true; });
    await expect(readBinaryPreview(new Response(cl, { headers: { "content-length": "200" } }),
      100)).rejects.toBeInstanceOf(BinaryPreviewLimitError);
    expect(clCan).toBe(true);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(readTextPreview(new Response("text"), ctrl.signal)).rejects.toThrow();
    await expect(readBinaryPreview(new Response(Uint8Array.from([1, 2])), 10, ctrl.signal)).rejects.toThrow();
  });

  it("fits/bounds zoom & pan, loads local PDF CMaps safely, and resets PDF scroll on page change", async () => {
    const vp = { width: 1000, height: 700 };
    expect(fitPreviewScale({ width: 4000, height: 1000 }, vp)).toBeCloseTo(952 / 4000);
    expect(fitPreviewScale({ width: 1000, height: 4000 }, vp)).toBeCloseTo(652 / 4000);
    expect([fitPreviewScale({ width: 200, height: 100 }, vp), constrainPreviewScale(10, 0.2),
      constrainPreviewScale(0.01, 0.2), constrainPreviewScale(0.001, 0.02)]).toEqual([1, 8, 0.1, 0.02]);
    expect([
      previewPanLimits({ width: 4000, height: 1000 }, vp, 952 / 4000),
      constrainPreviewPan({ x: 1000, y: -1000 }, { width: 1600, height: 400 }, vp, 1),
      constrainPreviewPan({ x: 500, y: 300 }, { width: 1600, height: 1200 }, { width: 2000, height: 1600 }, 1),
    ]).toEqual([{ x: 0, y: 0 }, { x: 324, y: 0 }, { x: 0, y: 0 }]);

    const req = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", req);
    const factory = new PdfBinaryDataFactory();
    await expect(factory.fetch({ kind: "cMapUrl", filename: "UniGB-UCS2-H.bcmap" })).resolves.toEqual(new Uint8Array([1,
      2, 3]));
    expect(req).toHaveBeenCalledWith(expect.stringContaining("UniGB-UCS2-H"), { credentials: "same-origin", redirect: "error" });
    req.mockClear();
    for (const bad of [{ kind: "remote", filename: "a.ttf" }, { kind: "cMapUrl", filename: "../x" },
      { kind: "cMapUrl", filename: "missing.bcmap" }]) {
      await expect(factory.fetch(bad)).rejects.toThrow();
    }
    expect(req).not.toHaveBeenCalled();

    const preview = { scrollTop: 480, scrollLeft: 30 };
    const closest = vi.fn(() => preview);
    const page = { scrollTop: 10, scrollLeft: 360, closest };
    resetPdfPageScroll(page as unknown as HTMLElement, 2, 2);
    expect([page.scrollTop, closest.mock.calls.length]).toEqual([10, 0]);
    resetPdfPageScroll(page as unknown as HTMLElement, 1, 2);
    expect([page.scrollTop, page.scrollLeft, preview.scrollTop, preview.scrollLeft]).toEqual([0, 0, 0, 0]);
    expect(closest).toHaveBeenCalledExactlyOnceWith(".kulo-artifact-live-preview");
    expect(() => resetPdfPageScroll(null, 3, 2)).not.toThrow();
    expect(zoomPreviewAtPoint({ x: 0, y: 0 }, { width: 1000, height: 2000 }, { width: 1000, height: 800 }, 0.35, 1, { x: 0, y: -250 })).toEqual({
      x: 0, y: expect.closeTo(464.2857, 3),
    });
  });

  it("saves images across desktop uploads, file picker, blob URLs, and external URLs", async () => {
    expect([
      extractUploadAssetId("/api/uploads/img_1?variant=thumb"),
      extractUploadAssetId("https://example.test/api/uploads/img_1"),
      resolveImageFileName("客厅截图", "image/jpeg"),
      resolveImageFileName("diagram.png", "image/jpeg"),
      resolveImageFileName("photo", undefined, "https://cdn.test/a/b.webp?v=1"),
    ]).toEqual(["img_1", undefined, "客厅截图.jpg", "diagram.png", "photo.webp"]);

    // Desktop upload URL without explicit ChatAttachment still routes through native saveFile.
    const saveFile = vi.fn().mockResolvedValue("saved");
    vi.stubGlobal("window", { kuloDesktop: { saveFile } });
    await expect(saveImageAsset({ src: "/api/uploads/pic_9", name: "photo.png" })).resolves.toBe("saved");
    expect(saveFile).toHaveBeenCalledExactlyOnceWith("pic_9");

    // Browser Save As picker writes the blob and treats user cancellation cleanly.
    const write = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const showSaveFilePicker = vi.fn()
      .mockResolvedValueOnce({ createWritable: async () => ({ write, close }) })
      .mockRejectedValueOnce(Object.assign(new Error("canceled"), { name: "AbortError" }));
    vi.stubGlobal("window", { showSaveFilePicker });
    const png = new Blob(["png"], { type: "image/png" });
    await expect(saveBlobAs(png, "shot.png")).resolves.toBe("saved");
    expect(showSaveFilePicker).toHaveBeenCalledWith({ suggestedName: "shot.png", types: [{ accept: { "image/png": [".png"] } }] });
    expect([write.mock.calls.length, close.mock.calls.length]).toEqual([1, 1]);
    await expect(saveBlobAs(png, "shot.png")).resolves.toBe("canceled");

    // Blob URL (Office embedded image) and CORS-blocked external URL fall back cleanly.
    vi.useFakeTimers();
    const anchor = { href: "", download: "", target: "", rel: "", click: vi.fn(), remove: vi.fn() };
    const revoke = vi.fn();
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { createElement: () => anchor, body: { append: vi.fn() } });
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:saved"), revokeObjectURL: revoke });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("img", { headers: { "content-type": "image/webp" } }))
      .mockRejectedValueOnce(new TypeError("CORS")));
    await expect(saveImageAsset({ src: "blob:https://kulo.test/embedded", name: "插图" })).resolves.toBe("saved");
    expect([anchor.download, anchor.click.mock.calls.length]).toEqual(["插图.webp", 1]);
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith("blob:saved");

    await expect(saveImageAsset({ src: "https://cdn.example.test/pic.jpg", name: "外链图" })).resolves.toBe("saved");
    expect([anchor.href, anchor.download, anchor.target, anchor.click.mock.calls.length]).toEqual([
      "https://cdn.example.test/pic.jpg", "外链图.jpg", "_blank", 2,
    ]);
  });
});
