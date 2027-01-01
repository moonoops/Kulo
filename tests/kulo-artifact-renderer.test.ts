import { existsSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ARTIFACT_PREVIEW_MAX_IMAGE_DATA, htmlArtifactBrowserDocument, isArtifactPreviewResult,
  isKuloMcpImageBlock, type ArtifactPreviewRequest,
} from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { artifactPreviewAvailable, renderArtifactPreview } from "../packages/env/src/artifact-preview.js";
import { withPreviewBrowser } from "../packages/env/src/artifact-preview-browser.js";
import { resolveManagedBrowserExecutable } from "../packages/env/src/computer-browser-host.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

const preview = (html: string, options: Partial<ArtifactPreviewRequest> = {}, signal?: AbortSignal) =>
  renderArtifactPreview({ html, widths: [1024], motion: false, images: true, ...options }, signal);

afterEach(() => vi.unstubAllEnvs());

describe("offline HTML preview", () => {
  it("does not advertise an unavailable browser or use a personal profile instead", async () => {
    vi.stubEnv("KULO_BROWSER_EXECUTABLE_PATH", join(tmpdir(), "kulo-missing-browser", "chrome"));
    expect(artifactPreviewAvailable()).toBe(false);
    await expect(preview("<b>no browser</b>")).rejects.toThrow("artifact_preview_unavailable");
  });

  it.runIf(process.platform !== "win32")("uses a private pipe, minimal environment and fresh profile on startup failure", async () => {
    const dir = useTempDir("kulo-preview-probe-");
    const binary = join(dir, "probe");
    const report = join(dir, "report");
    writeFileSync(binary, `#!/bin/sh
      printf '%s\\n' "$@" > "${report}"
      test -z "$KULO_SHOULD_NOT_INHERIT" || echo leaked >> "${report}"
      exit 1`, { mode:0o700 });
    vi.stubEnv("KULO_BROWSER_EXECUTABLE_PATH", binary);
    vi.stubEnv("KULO_SHOULD_NOT_INHERIT", "test-only");
    await expect(preview("unused")).rejects.toThrow("artifact_preview_unavailable");
    const args = readFileSync(report, "utf-8").split("\n");
    expect(args).toContain("--remote-debugging-pipe");
    expect(args).toContain("--host-resolver-rules=MAP * ~NOTFOUND");
    expect(args).toContain("--proxy-bypass-list=<-loopback>");
    expect(args.join(" ")).not.toMatch(/leaked|--no-sandbox|--remote-debugging-port|--disable-web-security/);
    const profile = args.find(arg => arg.startsWith("--user-data-dir="))?.split("=")[1];
    expect(profile).toBeTruthy();
    expect(existsSync(profile!)).toBe(false);
  });

  it("rejects invalid inputs and cancellation before launch", async () => {
    vi.stubEnv("KULO_BROWSER_EXECUTABLE_PATH", join(tmpdir(), "kulo-missing-browser", "chrome"));
    await expect(preview("<b>no browser</b>", { widths: [100_000] })).rejects.toThrow("invalid");
    await expect(preview("a".repeat(1024 * 1024 + 1))).rejects.toThrow("invalid");
    await expect(preview("unused", {}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe.runIf(artifactPreviewAvailable())("managed Chrome offline renderer", () => {
  it("captures the same static chart pixels as the built-in standalone chat preview", async () => {
    const html = '<svg width="240" height="140"><rect x="15" y="30" width="80" height="110" fill="#048"/><rect x="120" y="60" width="80" height="80" fill="#08a"/></svg>';
    const req = { html, widths:[1024], motion:false, images:true };
    const result = await renderArtifactPreview(req);
    expect(isArtifactPreviewResult(result, req)).toBe(true);
    const view = result.views[0]!;
    expect(view.missing).toBeUndefined();
    // Render only this fixed, self-contained test fixture using the separate chat wrapper.
    const expected = await withPreviewBrowser(resolveManagedBrowserExecutable().executablePath!, AbortSignal.timeout(8000),
      async browser => {
        const { targetId } = await browser.send("Target.createTarget", { url:"about:blank" });
        const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten:true });
        const call = (method: string, params: Record<string, unknown>) => browser.send(method, params, String(sessionId));
        await call("Network.emulateNetworkConditions", { offline:true, latency:0, downloadThroughput:-1, uploadThroughput:-1 });
        await call("Emulation.setDeviceMetricsOverride", { width:view.width, height:view.height, deviceScaleFactor:1, mobile:false });
        await call("Page.setDocumentContent", { frameId:targetId, html:htmlArtifactBrowserDocument(html) });
        await call("Runtime.evaluate", { expression:`(async () => {
          if(document.readyState !== "complete") await new Promise(r => addEventListener("load", r, {once:true}));
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        })()`, awaitPromise:true });
        return (await call("Page.captureScreenshot", { format:"jpeg", quality:78, fromSurface:true })).data;
      });
    expect(typeof expected).toBe("string");
    expect(view.image?.data === expected).toBe(true);
  });

  it("matches the chat iframe layout and records responsive widths and JPEGs, without inventing motion", async () => {
    const result = await preview(`
      <style>body { margin:0 } table { width:900px }</style>
      <table><tr><td>Q1</td><td>Q2</td></tr></table>
      <script>
        if (parent === window || !document.querySelector("[data-kulo-artifact]") ||
            !document.querySelector("[data-kulo-layout]") || origin !== "null" ||
            typeof process !== "undefined" || typeof require !== "undefined" || navigator.onLine ||
            typeof RTCPeerConnection !== "undefined" || typeof webkitRTCPeerConnection !== "undefined") throw Error("wrong frame");
        try { parent.document; throw Error("host access"); } catch(e) { if(e.name !== "SecurityError") throw e; }
        try { localStorage; throw Error("storage"); } catch(e) { if(e.name !== "SecurityError") throw e; }
        addEventListener("message", event => {
          if(event.source === parent && event.data.type === "kulo:artifact-view" &&
             event.data.dark === false && event.data.zoom === 1) document.querySelector("table").style.width = "907px";
        });
      </script>`, { widths:[1024, 360] });
    expect(result.version).toBe(1);
    expect(result.views).toHaveLength(2);
    expect(result.views.map(v => v.contentWidth)).toEqual([1024, 907]);
    for (const view of result.views) {
      expect(view).toMatchObject({ pageErrors: 0, blocked: 0, image: { type: "image", mimeType: "image/jpeg" } });
      expect(isKuloMcpImageBlock(view.image)).toBe(true);
      expect(view.missing).toBeUndefined();
      expect(view.frames).toBeUndefined();
      expect(view.changed).toBeUndefined();
    }
  });

  it("allows embedded data and blob resources without exposing a network", async () => {
    const { views: [view] } = await preview(`
      <body style="margin:0"><div id="item">embedded</div>
      <script src="data:text/javascript,document.getElementById('item').style.width='661px'"></script>
      <script>
        const script = document.createElement("script");
        script.src = URL.createObjectURL(new Blob(["document.getElementById('item').style.width=(parseInt(document.getElementById('item').style.width) + 10)+'px'"], {type:"text/javascript"}));
        document.body.appendChild(script);
      </script>`, { widths:[360], images:false });
    expect(view).toMatchObject({ contentWidth:671, pageErrors:0, blocked:0 });
    expect(view!.missing).toBeUndefined();
  });

  it("counts real frame callbacks and compares actual pixels in a separate world even without image output", async () => {
    const { views: [view] } = await preview(`
      <style>button{animation:move 2s infinite alternate}@keyframes move{to{transform:translateX(160px)}}</style>
      <button>1</button>
      <script>
        window.requestAnimationFrame = () => { throw Error("page rAF"); };
        Object.defineProperty(document.documentElement, "scrollWidth", { get: () => 424242 });
        parent.postMessage({pageErrors:500, frames:88888, width:55, changed:false}, "*");
      </script>`, { widths:[360], motion:true, images:false });
    expect(view).toMatchObject({ width:360, contentWidth:360, changed:true, pageErrors:0 });
    expect(view!.frames).toBeGreaterThan(1);
    expect(view!.elapsedMs).toBeGreaterThan(0);
    expect(view!.image).toBeUndefined();
    expect(view!.missing).toBeUndefined();
  });

  it("reports paused CSS animations separately from sampled pixels", async () => {
    const { views: [view] } = await preview(`
      <style>div{animation:a 1s infinite paused}@keyframes a{to{transform:translateY(20px)}}</style>
      <div>Paused</div>`, { motion:true });
    expect(view).toMatchObject({ changed:false, pausedAnimations:1, pageErrors:0, blocked:0 });
    expect(view!.frames).toBeGreaterThan(1);
    expect(view!.image).toBeDefined();
  });

  it("keeps page errors and blocked resources as counts only, without losing the captured page", async () => {
    const result = await preview(`
      <img src="https://asset.invalid/forbidden">
      <script>
        fetch("https://asset.invalid/network").catch(() => {});
        console.log("private-page-data");
        throw new Error("private-page-data");
      </script>`, { images:false });
    expect(result.views[0]).toMatchObject({ pageErrors:1, width:1024, contentWidth:1024 });
    expect(result.views[0]!.blocked).toBeGreaterThanOrEqual(2);
    expect(result.views[0]!.image).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/private-page-data|asset\.invalid/);
  });

  it.each([0, 250])("discards captures if the frame tries to leave the preview after %i ms", async wait => {
    const { views: [view] } = await preview(`
      <style>body { margin:0 } div { width:676px }</style><div>stay</div>
      <script>setTimeout(() => location.replace("https://navigation.invalid/forbidden"), ${wait})</script>`,
    { widths:[360], motion:true });
    expect(view!.blocked).toBeGreaterThan(0);
    expect(view!.missing).toBe("navigation_blocked");
    expect(view!.image).toBeUndefined();
  });

  it("shares the image budget across widths and preserves measurements for omitted pictures", async () => {
    const req = { widths:[1022, 1023, 1024], motion:false, images:true, html:`
      <style>body{margin:0}</style><canvas id="c" width="1024" height="768"></canvas>
      <script>
        const ctx = c.getContext("2d"), pixels = ctx.createImageData(1024,768);
        let seed = 17;
        const noise = () => (seed = (seed * 1664525 + 1013904223) >>> 0) >>> 31 ? 255 : 0;
        for (let i=0; i<pixels.data.length; i+=4) {
          const v = noise();
          pixels.data.set([v, v, noise(), 255], i);
        }
        ctx.putImageData(pixels, 0, 0);
      </script>` };
    const result = await renderArtifactPreview(req);
    expect(isArtifactPreviewResult(result, req)).toBe(true);
    const total = result.views.reduce((n, v) => n + (v.image?.data.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(ARTIFACT_PREVIEW_MAX_IMAGE_DATA);
    for (const view of result.views) {
      expect(view.contentWidth).toBe(1024);
      if (!view.image) expect(view.missing).toBe("image_too_large");
    }
    expect(result.views[0]!.image).toBeDefined();
  });

  it("keeps a completed view and the last good screenshot when later motion sampling times out", async () => {
    const req = { html:`<div>ready</div><script>if(innerWidth < 400) setTimeout(() => {while(true){}}, 650)</script>`,
      widths:[1024, 360], images:true, motion:true };
    const result = await renderArtifactPreview(req);
    const { views } = result;
    expect(isArtifactPreviewResult(result, req)).toBe(true);
    expect(views[0]).toMatchObject({ width:1024, contentWidth:1024, blocked:0, pageErrors:0 });
    expect(views[0]!.missing).toBeUndefined();
    expect(views[1]).toMatchObject({ width:360, contentWidth:360, missing:"timeout" });
    expect(isKuloMcpImageBlock(views[1]!.image)).toBe(true);
    expect(views[1]!.changed).toBeUndefined();
  });

  it("cancels unresponsive work and removes the isolated profile before returning", async () => {
    const root = useTempDir("kulo-artifact-cancel-");
    vi.stubEnv("TMPDIR", root);
    vi.stubEnv("TEMP", root);
    const controller = new AbortController();
    const running = preview("<script>while(true){}</script>", {}, controller.signal);
    const cancellation = expect(running).rejects.toMatchObject({ name:"AbortError" });
    await waitFor(() => readdirSync(root).some(dir => existsSync(join(root, dir, "Default"))), { timeoutMs:4000 });
    controller.abort();
    await cancellation;
    expect(readdirSync(root)).toEqual([]);
  });
});
