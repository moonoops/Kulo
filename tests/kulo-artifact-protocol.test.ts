import { describe, expect, it } from "vitest";
import * as P from "../packages/protocol/src/index.js";

describe("draft preview has separate model and transport contracts", () => {
  const args = { action: "preview", path: "./报告/index.HTML" };
  const req = { html: "<h1>Hi</h1>", widths: [1024, 360], motion: false, images: false };
  const view = { width: 1024, height: 680, contentWidth: 1100, pageErrors: 1, blocked: 1 };
  const later = { width: 360, height: 680, pageErrors: 0, blocked: 0, missing: "timeout" };
  it("only accepts relative draft paths and optional sampling conditions", () => {
    expect(P.isArtifactPreviewArgs(args)).toBe(true);
    expect(P.isArtifactPreviewArgs({ ...args, widths: [360, 1024], motion: true })).toBe(true);
    for (const path of ["../a.html", "/a.html", "\\a.html", "D:\\a.htm", "Z:index.html", "a/..\\x.html", "file:///a.html",
      "https://local/a.html", "a.txt", "a\u0000.html", "a\n.html", "a.html:secret.html", "x".repeat(4096) + ".htm"]) {
      expect(P.isArtifactPreviewArgs({ ...args, path }), path).toBe(false);
    }
    for (const extra of [{ action: "publish" }, { html: "" }, { motion: 1 }, { images: false }, { widths: [] },
      { widths: [100] }, { widths: [360, 360] }, { widths: [360.5] }, { widths: [1921] }, { widths: [300, 400, 500, 600] }]) {
      expect(P.isArtifactPreviewArgs({ ...args, ...extra })).toBe(false);
    }
  });
  it("the device only receives bounded HTML snapshots, never file handles or model instructions", () => {
    expect(P.isArtifactPreviewRequest(req)).toBe(true);
    for (const extra of [{ html: "" }, { html: "字".repeat(360000) }, { path: "file.html" }, { url: "/a" }, { widths: [10] }]) {
      expect(P.isArtifactPreviewRequest({ ...req, ...extra })).toBe(false);
    }
  });
  it("binds each observation to its requested viewport and output type, allowing explicit gaps", () => {
    const valid = (views: unknown[]) => P.isArtifactPreviewResult({ version: 1, views }, req);
    expect(valid([view, later])).toBe(true);
    expect(valid([later, view])).toBe(false);
    expect(valid([view])).toBe(false);
    for (const extra of [{ image: { type: "image", data: "AA==", mimeType: "image/jpeg" } }, { pageErrors: -1 },
      { missing: "scroll down and click" }, { approved: true }, { frames: 0, changed: true }, { contentWidth: NaN }]) {
      expect(valid([{ ...view, ...extra }, later])).toBe(false);
    }
  });
});
