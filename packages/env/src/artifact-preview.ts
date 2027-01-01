import { setTimeout as delay } from "node:timers/promises";
import {
  ARTIFACT_PREVIEW_MAX_IMAGE_DATA, HTML_ARTIFACT_CSP, htmlArtifactDocument, isArtifactPreviewRequest,
  isKuloMcpImageBlock, type ArtifactPreviewRequest, type ArtifactPreviewResult, type ArtifactPreviewView,
} from "@kulo/protocol";
import { asRecord, check } from "./computer-browser-host.js";
import { previewExecutable, withPreviewBrowser, type PreviewBrowser } from "./artifact-preview-browser.js";

const SHELL = "https://preview.invalid/view";
const DOCUMENT = "https://preview.invalid/artifact";
const WORLD = "kulo-preview-observer";
const HEIGHT = 768;
const SHELL_CSP = `default-src 'none'; frame-src ${DOCUMENT}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
const FRAME = `<!doctype html><meta charset="utf-8">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block;color-scheme:light;background:Canvas}</style>
<iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" src="${DOCUMENT}"></iframe>`;

// CSP and offline emulation cover URL loads. Peer connections also have non-HTTP transports.
const OFFLINE = `for (const name of ["RTCPeerConnection","webkitRTCPeerConnection"]) {
  Object.defineProperty(window,name,{value:undefined,configurable:false,writable:false});
}`;

// Runs before the artifact, in an isolated world. No page bindings, console messages, or
// postMessage payloads are used as measurements. Count callbacks, never infer a frame rate.
const OBSERVER = `(() => {
  const stats = globalThis.stats = {};
  globalThis.contentWidth = () => Reflect.get(Element.prototype, "scrollWidth",
    Reflect.get(Document.prototype, "documentElement", document));
  globalThis.startSample = () => {
    let first;
    stats.frames = 0;
    const tick = t => {
      first ??= t;
      stats.elapsedMs = Math.round(t - first);
      stats.frames++;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
})()`;

function requiredString(value: unknown): string {
  check(typeof value === "string" && value.length > 0, "preview_command_failed");
  return value;
}

async function configure(browser: PreviewBrowser, session: string): Promise<void> {
  await browser.send("Network.emulateNetworkConditions", {
    offline:true, latency:0, downloadThroughput:-1, uploadThroughput:-1,
  }, session);
  await browser.send("Fetch.enable", {}, session);
  await browser.send("Page.enable", {}, session);
  await browser.send("Runtime.enable", {}, session);
  await browser.send("Audits.enable", {}, session);
  await browser.send("Page.addScriptToEvaluateOnNewDocument", { source:OFFLINE }, session);
  await browser.send("Page.addScriptToEvaluateOnNewDocument", { source:OBSERVER, worldName:WORLD }, session);
}

async function mount(browser: PreviewBrowser, view: ArtifactPreviewView, html: string) {
  const target = await browser.send("Target.createTarget", { url:"about:blank" });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId:target.targetId, flatten:true });
  const session = requiredString(sessionId);
  let servedShell = false, frame: string | undefined, frameSession = session, observer: string | undefined;
  browser.onEvent = async (method, params, source) => {
    // Main-world exceptions are not delivered to isolated-world error listeners.
    if (method === "Runtime.exceptionThrown") view.pageErrors++;
    if (method === "Audits.issueAdded" && asRecord(params.issue)?.code === "ContentSecurityPolicyIssue") view.blocked++;
    if (method === "Runtime.executionContextCreated" && frame && source === frameSession) {
      const context = asRecord(params.context);
      const aux = asRecord(context?.auxData);
      if (context?.name === WORLD && aux?.type === "isolated" && aux.frameId === frame) {
        observer = requiredString(context.uniqueId);
      }
    }
    if (method === "Page.frameRequestedNavigation" && frame && params.frameId === frame) {
      view.missing = "navigation_blocked";
      await browser.send("Page.stopLoading", {}, source);
    }
    // Chromium may put a sandboxed same-site iframe in a separate renderer process.
    if (method === "Target.attachedToTarget" && asRecord(params.targetInfo)?.type === "iframe") {
      frameSession = requiredString(params.sessionId);
      await configure(browser, frameSession);
      await browser.send("Runtime.runIfWaitingForDebugger", {}, frameSession);
    }
    if (method !== "Fetch.requestPaused") return;
    const { requestId, resourceType, frameId } = params;
    const request = asRecord(params.request);
    const document = request?.method === "GET" && resourceType === "Document";
    const shell = document && !servedShell && request.url === SHELL;
    const artifact = document && servedShell && !frame && request.url === DOCUMENT;
    if (!shell && !artifact) {
      view.blocked++;
      await browser.send("Fetch.failRequest", { requestId, errorReason:"BlockedByClient" }, source);
      return;
    }
    if (shell) servedShell = true;
    if (artifact) frame = requiredString(frameId);
    await browser.send("Fetch.fulfillRequest", {
      requestId, responseCode:200,
      responseHeaders:[
        { name:"Content-Type", value:"text/html; charset=utf-8" },
        { name:"Content-Security-Policy", value:shell ? SHELL_CSP : HTML_ARTIFACT_CSP },
        { name:"X-Content-Type-Options", value:"nosniff" },
        { name:"Referrer-Policy", value:"no-referrer" },
        { name:"Cache-Control", value:"private, no-store" },
      ],
      body:Buffer.from(shell ? FRAME : htmlArtifactDocument(html)).toString("base64"),
    }, source);
  };
  await configure(browser, session);
  await browser.send("Target.setAutoAttach", {
    autoAttach:true, waitForDebuggerOnStart:true, flatten:true, filter:[{ type:"iframe" }],
  }, session);
  await browser.send("Emulation.setDeviceMetricsOverride", {
    width:view.width, height:view.height, deviceScaleFactor:1, mobile:false,
  }, session);
  const nav = await browser.send("Page.navigate", { url:SHELL }, session);
  check(!nav.errorText, "preview_command_failed");
  const ready = await browser.send("Runtime.evaluate", {
    expression:`(async () => {
      if (document.readyState !== "complete") await new Promise(r => addEventListener("load", r, { once:true }));
      document.querySelector("iframe").contentWindow.postMessage({ type:"kulo:artifact-view",dark:false,zoom:1 }, "*");
    })()`, awaitPromise:true,
  }, session);
  check(!ready.exceptionDetails && frame, "preview_command_failed");
  // Pin the context created by our preload. Never fall back to the document's default
  // world, or to a numeric context id which another renderer process can reuse.
  const uniqueContextId = requiredString(observer);
  const observe = async (expression: string) => {
    const reply = await browser.send("Runtime.evaluate", {
      uniqueContextId, expression, awaitPromise:true, returnByValue:true, silent:true,
    }, frameSession);
    check(!reply.exceptionDetails, "preview_command_failed");
    return asRecord(asRecord(reply.result)?.value);
  };
  const capture = async () => {
    const shot = await browser.send("Page.captureScreenshot", {
      format:"jpeg", quality:78, fromSurface:true,
      clip:{ x:0, y:0, width:view.width, height:view.height, scale:Math.min(1, 1024 / view.width) },
    }, session);
    return requiredString(shot.data);
  };
  return { observe, capture };
}

function count(value: unknown): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0x7fffffff, "invalid_measurement");
  return value;
}

async function measure(
  page: Awaited<ReturnType<typeof mount>>, view: ArtifactPreviewView, req: ArtifactPreviewRequest, signal: AbortSignal, imageBudget: number,
): Promise<void> {
  const { observe, capture } = page;
  const ready = await observe(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() =>
    r({ url:location.href.split("#")[0], origin, width:innerWidth, height:innerHeight, contentWidth:contentWidth() }))))`);
  check(ready?.url === DOCUMENT && ready.origin === "null" && ready.width === view.width && ready.height === view.height,
    "preview_frame_unavailable");
  view.contentWidth = count(ready.contentWidth);
  if (req.motion) await observe("startSample()");
  let previous: string | undefined, changed = false, imageIssue: string | undefined;
  // Keep the latest usable picture even if a later sample stalls. Comparing multiple
  // nonuniformly spaced captures also sees changes that reverse before the final one.
  const samples = req.motion ? [0, 320, 510] : req.images ? [0] : [];
  for (const wait of samples) {
    if (wait) await delay(wait, undefined, { signal });
    const data = await capture();
    if (previous && data !== previous) changed = true;
    previous = data;
    if (req.images) {
      const block = { type:"image", mimeType:"image/jpeg", data } as const;
      if (data.length > imageBudget) imageIssue = "image_too_large";
      else if (isKuloMcpImageBlock(block)) { view.image = block; imageIssue = undefined; }
      else imageIssue = "image_unavailable";
    }
  }
  if (imageIssue) view.missing ??= imageIssue;
  if (!req.motion) return;
  const stats = await observe(`({
    ...stats, contentWidth:contentWidth(),
    paused:Document.prototype.getAnimations.call(document).filter(a => a.playState === "paused").length,
  })`);
  view.contentWidth = count(stats?.contentWidth);
  view.frames = count(stats?.frames);
  view.elapsedMs = count(stats?.elapsedMs);
  const paused = count(stats?.paused);
  if (paused > 0) view.pausedAnimations = paused;
  if (view.frames >= 2 && view.elapsedMs > 0) view.changed = changed;
  else view.missing ??= "motion_unavailable";
}

export function artifactPreviewAvailable(): boolean {
  return !!previewExecutable();
}

export async function renderArtifactPreview(req: ArtifactPreviewRequest, signal?: AbortSignal): Promise<ArtifactPreviewResult> {
  signal?.throwIfAborted();
  check(isArtifactPreviewRequest(req), "artifact_preview_invalid");
  const executable = previewExecutable();
  check(executable, "artifact_preview_unavailable");
  const views: ArtifactPreviewView[] = [];
  let remaining = ARTIFACT_PREVIEW_MAX_IMAGE_DATA;
  // Separate profiles keep a hung script, redirects or storage from affecting the next width.
  const deadline = AbortSignal.timeout(13_500);
  for (const width of req.widths) {
    signal?.throwIfAborted();
    const view: ArtifactPreviewView = { width, height:HEIGHT, pageErrors:0, blocked:0 };
    views.push(view);
    const timeout = AbortSignal.timeout(Math.floor(12_600 / req.widths.length));
    const stop = AbortSignal.any(signal ? [signal, deadline, timeout] : [deadline, timeout]);
    let started = false;
    try {
      if (!stop.aborted) await withPreviewBrowser(executable, stop, async browser => {
        const page = await mount(browser, view, req.html);
        started = true;
        await measure(page, view, req, stop, remaining);
      });
      if (stop.aborted) view.missing ??= "timeout";
    } catch {
      signal?.throwIfAborted();
      if (stop.aborted) view.missing ??= "timeout";
      else if (!started && !view.missing && views.length === 1) throw new Error("artifact_preview_unavailable");
      else view.missing ??= "render_failed";
    }
    if (view.missing === "navigation_blocked") {
      view.blocked ||= 1;
      delete view.image;
    }
    if (view.image) remaining -= view.image.data.length;
  }
  signal?.throwIfAborted();
  return { version:1, views };
}
