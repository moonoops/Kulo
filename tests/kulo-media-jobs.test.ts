import http from "node:http";
import https from "node:https";
import { Socket } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { KuloStateDoc, MediaRelayEntry, type KuloHub } from "@kulo/hub";
import {
  escapeUntrustedText,
  type BrowserRequest, type BrowserResult, type CapabilityRecord,
  type CustomImageAdapter, type MainSessionNotificationEvent,
  type MediaConnectionView, type MediaJobRequest, type SettingsAssistantContext,
} from "@kulo/protocol";
import {
  getHubScope, PeerMediaSessionStore, proxyPeerHttpRequest,
} from "../packages/env/src/peer-media-session.js";
import { KuloCapabilities } from "../packages/hub/src/capabilities.js";
import { MediaNoticesDoc } from "../packages/hub/src/hub-media-delivery.js";
import {
  KuloMediaJobs, KuloMediaJobsDoc, MediaJobError,
  type MediaCapabilities, type MediaJobsOptions,
} from "../packages/hub/src/media-jobs.js";
import {
  enqueuePendingMediaRelay, pruneMediaNotices, type MediaNoticesState,
} from "../packages/hub/src/media-relay-policy.js";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  collectContextTools, createHubFixture, isOrchestratorContext, lastUserText,
  reportTurn, textTurn, toolResults, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const CTX = BACKGROUND_CONTEXT;
const KEY = "synthetic-provider-key";
const IMG_O = "https://images.example";
const GEM_U = "https://generativelanguage.googleapis.com/v1beta";
const VTX_O = "https://aiplatform.googleapis.com";
const VTX_P = `${VTX_O}/v1/projects/demo-proj/locations/global`;
const FLARE = "gpt-image-2.6-flare";
const SUN = "gpt-image-2.6-sunburst";
const BAN = "gemini-nano-banana-2.1";
const PNG64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";
const JPG64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/" +
  "2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/" +
  "8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/" +
  "EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z";
const PNG = Buffer.from(PNG64, "base64");
const JPG = Buffer.from(JPG64, "base64");
const MP4 = Buffer.from("000000186674797069736F6D0000020069736F6D6D703432", "hex");
const SET_CTX: SettingsAssistantContext = {
  module: "capabilities", appearance: "light", hasUnsavedChanges: false, clientId: "relay-client",
};
const jRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const gemRes = (content: unknown[], status = "completed", extra: unknown[] = []) =>
  jRes({ id: "ix", object: "interaction", status, steps: [...extra, { type: "model_output", content }] });
const vtxRes = (parts: unknown[]) =>
  jRes({ candidates: [{ content: { role: "model", parts } }] });
const mkReq = (extra: Partial<MediaJobRequest> = {}): MediaJobRequest => ({
  operationId: "hero-v1", kind: "image", prompt: "A clean product photo",
  source: { conversationId: 1, topicId: "root" }, ...extra,
});
const flowPrep = (req: Extract<BrowserRequest, { action: "prepare" }>): BrowserResult => ({
  status: "ready", prepared: true, submitted: false, profileRef: req.profileRef, jobId: req.jobId,
  quote: {
    credits: 5, outputs: 1,
    ...(req.durationSeconds !== undefined ? { durationSeconds: req.durationSeconds } : {}),
    ...(req.modelId ? { modelId: req.modelId } : {}),
  },
});
const flowReply = (req: BrowserRequest, poll: "running" | "completed" = "completed"): BrowserResult => {
  const base = { profileRef: req.profileRef, ...("jobId" in req ? { jobId: req.jobId } : {}) };
  if (req.action === "prepare") return flowPrep(req);
  if (req.action === "download") {
    return { ...base, status: "completed", file: { name: "clip.mp4", mimeType: "video/mp4", size: MP4.length } };
  }
  if (req.action === "read") {
    return {
      ...base, status: "completed", offset: req.offset,
      data: MP4.subarray(req.offset, req.offset + req.length).toString("base64"),
    };
  }
  if (req.action === "submit") return { ...base, status: "running", submitted: true, remoteId: "flow-remote-1" };
  if (req.action === "poll") return { ...base, status: poll, submitted: true, remoteId: "flow-remote-1" };
  return { ...base, status: "ready" };
};
const defer = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

function makeCfg(adapter: MediaConnectionView["adapter"] = "openai-image") {
  const isG = adapter === "gemini-image" || adapter === "vertex-image";
  const capability: CapabilityRecord = {
    id: "cap-image", name: "图片", connectionId: "media-connection",
    kind: adapter === "flow-browser" ? "video" : "image",
    modelId: adapter === "openai-image" ? FLARE : isG ? BAN : "flow-default",
    formats: adapter === "flow-browser" ? ["mp4"]
      : adapter === "vertex-image" ? ["jpeg", "png"]
        : adapter === "gemini-image" ? ["jpeg"] : ["png", "gif"],
    supportsEdit: true, enabled: true, isDefault: true, allowTaskGeneration: true,
    maxOutputs: adapter === "openai-image" ? 4 : 1, revision: 1,
    status: "unverified", createdAt: 1, updatedAt: 1,
  };
  const origin = adapter === "openai-image" ? IMG_O
    : adapter === "vertex-image" ? VTX_O : "https://generativelanguage.googleapis.com";
  const baseUrl = adapter === "openai-image" ? `${IMG_O}/v1`
    : adapter === "vertex-image" ? VTX_P : GEM_U;
  const connection: MediaConnectionView = {
    id: "media-connection", name: "图片连接", adapter,
    ...(adapter === "flow-browser" ? { browserEnvId: "browser-mac", profileRef: "profile-test" } : { baseUrl, origin }),
    hasCredential: adapter !== "flow-browser", revision: 1,
  };
  const capabilities: MediaCapabilities = {
    async resolve(id, kind, format) {
      if ((id && id !== capability.id) || kind !== capability.kind || !capability.enabled ||
        (format && !capability.formats.includes(format))) {
        throw new Error("capability unavailable");
      }
      return { capability: structuredClone(capability), connection: structuredClone(connection) };
    },
    async connection(id) {
      if (id !== connection.id) throw new Error("missing connection");
      return structuredClone(connection);
    },
    async apiKey(id) {
      if (id !== connection.id || connection.origin !== origin) throw new Error("credential origin mismatch");
      return KEY;
    },
  };
  return { capability, connection, capabilities };
}

async function openJobs(
  opts: Partial<MediaJobsOptions> & {
    dir?: string; adapter?: MediaConnectionView["adapter"]; autoStart?: boolean;
  } = {},
) {
  const dir = opts.dir ?? useTempDir("kulo-media-jobs-");
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "media-test", models: [{ id: "test" }] }).provider);
  const harness = await Harness.open(
    await openNodeSqliteStorage(path.join(dir, "state.sqlite")),
    { models, registry: createRegistry() }, CTX,
  );
  await harness.root(CTX, { agent: { model: { provider: "media-test", modelId: "test" } } });
  const cfg = makeCfg(opts.adapter);
  const uploads = opts.uploads ?? new KuloUploadStore(path.join(dir, "uploads"));
  const fetcher = opts.fetcher ?? (vi.fn(async () => jRes({ data: [{ b64_json: PNG64 }] })) as typeof fetch);
  const browser = opts.browser ?? vi.fn(async (_env: string, req: BrowserRequest) => flowReply(req, "running"));
  const jobs = new KuloMediaJobs({
    harness, uploads, capabilities: opts.capabilities ?? cfg.capabilities, browser, fetcher, pollIntervalMs: 60_000,
    ...(opts.onCompleted ? { onCompleted: opts.onCompleted } : {}),
    ...(opts.validateInput ? { validateInput: opts.validateInput } : {}),
    ...(opts.onSettled ? { onSettled: opts.onSettled } : {}),
    ...(opts.validateSource ? { validateSource: opts.validateSource } : {}),
  });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await jobs.close();
      await harness.close(CTX);
    }
  };
  registerCleanup(close);
  if (opts.autoStart) await jobs.start();
  const run = async (req: Partial<MediaJobRequest> = {}) => {
    const j = await jobs.create(mkReq(req));
    await jobs.drain();
    return jobs.get(j.id);
  };
  const body = (idx = 0) =>
    JSON.parse(String(((fetcher as ReturnType<typeof vi.fn>).mock.calls[idx] as [URL, RequestInit])[1].body));
  return { ...cfg, dir, harness, uploads, jobs, fetcher, browser, close, run, body };
}

afterEach(() => vi.restoreAllMocks());

describe("durable media jobs", () => {
  it("applies OpenAI/custom parameters, expanded quality, scoped refs, and async restart", async () => {
    const f = await openJobs({ autoStart: true });
    f.capability.formats.push("jpeg");
    f.capability.defaults = { format: "png", size: "auto", quality: "medium", background: "auto" };
    const j1 = await f.run({
      parameters: { quality: "high", background: "transparent", complexity: "high", size: "1536x864" },
    });
    expect(f.body(0)).toMatchObject({ quality: "high", background: "transparent", complexity: "high", size: "1536x864", n: 1 });
    expect(j1.parameters).toMatchObject({ quality: "high", background: "transparent" });
    expect(f.capability.defaults).toEqual({ format: "png", size: "auto", quality: "medium", background: "auto" });
    await expect(f.jobs.create(mkReq({ operationId: "bad-tr", parameters: { format: "jpeg", background: "transparent" } })))
      .rejects.toMatchObject({ code: "invalid_image_parameters" });

    f.capability.modelId = "new-compatible";
    f.capability.imageProfile = {
      formats: ["png"], supportsEdit: false, maxReferences: 0,
      parameters: [
        { key: "steps", label: "步数", type: "number", required: true, minimum: 1, maximum: 30 },
        { key: "seed", label: "种子", type: "number" },
      ],
    };
    f.capability.defaults = { format: "png", custom: { steps: 18, seed: 1 } };
    const j2 = await f.run({ operationId: "custom-ov", parameters: { custom: { seed: 7 } } });
    expect(f.body(1)).toMatchObject({ steps: 18, seed: 7 });
    expect([j2.parameters?.custom, f.capability.defaults.custom]).toEqual([{ steps: 18, seed: 7 }, { steps: 18, seed: 1 }]);

    const fq = await openJobs({ autoStart: true });
    let qi = 0;
    for (const [mId, q] of [["gpt-image-2.5-sunburst", "xhigh"], ["gpt-image-2.6-flare-2026-11-01", "max"]] as const) {
      fq.capability.modelId = mId;
      const done = await fq.run({ operationId: `q-${qi}`, quality: q, aspectRatio: "16:9" });
      expect(fq.body(qi++)).toMatchObject({ model: mId, quality: q, size: "1536x864" });
      expect(done.status).toBe("completed");
    }
    const callsBefore = (fq.fetcher as ReturnType<typeof vi.fn>).mock.calls.length;
    for (const badModel of ["gpt-image-1", "gpt-image-1.5", "gpt-image-2", "gpt-image-2.6"]) {
      fq.capability.modelId = badModel;
      await expect(fq.jobs.create(mkReq({ operationId: `bq-${badModel}`, quality: "max" })))
        .rejects.toMatchObject({ code: "invalid_quality" });
    }
    expect(fq.fetcher).toHaveBeenCalledTimes(callsBefore);

    const cfg = makeCfg();
    cfg.connection.adapter = "custom-image";
    cfg.connection.customAdapter = {
      auth: { type: "api-key", header: "X-Image-Key" },
      generate: {
        path: "render",
        body: { model: "{{model}}", prompt: "{{prompt}}", steps: "{{parameters.custom.steps}}", opt: "{{parameters.custom.opt}}" },
      },
      edit: { path: "render", body: { model: "{{model}}", prompt: "{{prompt}}", refs: "{{references}}" } },
      referenceTemplate: { type: "image_url", image_url: { url: "{{reference.dataUrl}}" } },
      response: { imagesPath: "images", base64Path: "encoded" },
    };
    cfg.capability.modelId = "custom-m";
    cfg.capability.imageProfile = {
      formats: ["png"], supportsEdit: true, maxReferences: 1,
      parameters: [{ key: "steps", label: "步数", type: "number", minimum: 1, maximum: 40 }],
    };
    const cFetch = vi.fn(async () => jRes({ images: [{ encoded: PNG64 }] }));
    const fc = await openJobs({ capabilities: cfg.capabilities, fetcher: cFetch as typeof fetch, autoStart: true });
    const jc = await fc.run({ parameters: { custom: { steps: 12 } } });
    const [cUrl, cInit] = cFetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect([cUrl.pathname, jc.status]).toEqual(["/v1/render", "completed"]);
    expect(cInit.headers).toMatchObject({ "X-Image-Key": KEY });
    expect(fc.body(0)).toEqual({ model: "custom-m", prompt: "A clean product photo", steps: 12 });
    expect(JSON.stringify(await fc.harness.snapshot(KuloMediaJobsDoc, CTX))).not.toContain(KEY);

    const badRef = fc.uploads.saveUpload({ bytes: Buffer.from('{"secret":"no"}'), name: "r.png", mimeType: "image/png", ownerId: "c1" });
    fc.uploads.bindAttachments([badRef], "conversation:1", "c1");
    await expect(fc.jobs.create(mkReq({ operationId: "bad-ref", inputAssetIds: [badRef.id] })))
      .rejects.toMatchObject({ code: "media_reference_type" });
    const okRef = fc.uploads.saveUpload({ bytes: PNG, name: "r.png", mimeType: "image/png", ownerId: "c1" });
    fc.uploads.bindAttachments([okRef], "conversation:1", "c1");
    const je = await fc.run({ operationId: "ok-ref", inputAssetIds: [okRef.id], intent: "edit" });
    expect(je.status).toBe("completed");
    expect(fc.body(1)).toMatchObject({ refs: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG64}` } }] });

    const aCfg = makeCfg();
    const asyncAdapter: CustomImageAdapter = {
      auth: { type: "bearer" }, generate: { path: "tasks", body: { prompt: "{{prompt}}" } },
      response: { imagesPath: "result.images", urlPath: "url" },
      poll: {
        path: "tasks/{{jobId}}", idPath: "id", statusPath: "status",
        completeValues: ["completed"], failedValues: ["failed"], intervalMs: 60_000,
      },
      outputOrigins: ["https://cdn.example"],
    };
    aCfg.connection.adapter = "custom-image";
    aCfg.connection.customAdapter = asyncAdapter;
    aCfg.capability.modelId = "async-m";
    aCfg.capability.supportsEdit = false;
    aCfg.capability.imageProfile = { formats: ["png"], supportsEdit: false, maxReferences: 0 };
    const fa = await openJobs({
      capabilities: aCfg.capabilities,
      fetcher: vi.fn(async () => jRes({ id: "task-1", status: "pending" }, 202)) as typeof fetch,
      autoStart: true,
    });
    const ja = await fa.run();
    expect(ja).toMatchObject({ status: "running", remoteId: "task-1" });
    await fa.close();
    const pollReqs: Array<[string, RequestInit | undefined]> = [];
    const pollFetch = vi.fn(async (u: string | URL | Request, i?: RequestInit) => {
      pollReqs.push([String(u), i]);
      return String(u).startsWith("https://cdn.example")
        ? new Response(PNG)
        : jRes({ id: "task-1", status: "completed", result: { images: [{ url: "https://cdn.example/r.png" }] } });
    });
    const fa2 = await openJobs({ dir: fa.dir, capabilities: aCfg.capabilities, fetcher: pollFetch as typeof fetch, autoStart: true });
    await fa2.jobs.drain();
    expect(await fa2.jobs.get(ja.id)).toMatchObject({ status: "completed", remoteId: "task-1" });
    expect([pollReqs[0]?.[0], pollReqs[0]?.[1]?.method, new Headers(pollReqs[1]?.[1]?.headers).has("Authorization")])
      .toEqual([`${IMG_O}/v1/tasks/task-1`, "GET", false]);
    expect(pollReqs.every(([, i]) => i?.method !== "POST")).toBe(true);
  });

  it("enforces Gemini Interactions & Vertex generateContent wire contracts without paid retries", async () => {
    const gFetch = vi.fn(async () => gemRes(
      [{ type: "text", text: "ok" }, { type: "image", mime_type: "image/jpeg", data: JPG64 }],
      "completed",
      [{ type: "thought", content: [{ type: "image", mime_type: "image/png", data: "ignored" }] }],
    ));
    const fg = await openJobs({ adapter: "gemini-image", fetcher: gFetch as typeof fetch, autoStart: true });
    const gRef = fg.uploads.saveUpload({ bytes: PNG, name: "ref.png", mimeType: "image/png", ownerId: "c1" });
    fg.uploads.bindAttachments([gRef], "conversation:1", "c1");
    const jg = await fg.run({ inputAssetIds: [gRef.id], aspectRatio: "16:9", quality: "2K" });
    const [gUrl, gInit] = gFetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(gUrl.toString()).toBe(`${GEM_U}/interactions`);
    expect(gInit.headers).toMatchObject({ "x-goog-api-key": KEY, "Api-Revision": "2026-05-20" });
    expect(gInit.headers).not.toHaveProperty("Authorization");
    expect(fg.body(0)).toEqual({
      model: BAN,
      input: [{ type: "text", text: "A clean product photo" }, { type: "image", mime_type: "image/png", data: PNG64 }],
      background: false,
      response_format: { type: "image", mime_type: "image/jpeg", delivery: "inline", aspect_ratio: "16:9", image_size: "2K" },
    });
    expect(fg.uploads.readUploadBytes(fg.uploads.getUpload(jg.assets[0]!.id)!)).toEqual(JPG);

    fg.capability.formats = ["jpeg", "png"];
    gFetch.mockResolvedValueOnce(gemRes([{ type: "image", mime_type: "image/png", data: PNG64 }]));
    await fg.run({ operationId: "g-png", parameters: { format: "png", size: "2K", thinkingLevel: "medium", grounding: true } });
    expect(fg.body(1)).toMatchObject({
      response_format: { mime_type: "image/png", image_size: "2K" },
      generation_config: { thinking_level: "medium" },
      tools: [{ type: "google_search" }],
    });

    const gBadBodies: Response[] = [
      vtxRes([{ inlineData: { mimeType: "image/png", data: PNG64 } }]),
      jRes({ id: "i1", status: "completed", output_image: { mime_type: "image/png", data: PNG64 } }),
      gemRes([{ type: "image", mime_type: "image/jpeg", data: JPG64 }], "in_progress"),
      gemRes([{ type: "image", mime_type: "image/png", data: PNG64 }]),
      gemRes([{ type: "image", mime_type: "image/jpeg", uri: "https://foreign.example/i.jpg" }]),
    ];
    let gBi = 0;
    const gBadF = vi.fn(async () => gBadBodies[gBi++]!);
    const fgb = await openJobs({ adapter: "gemini-image", fetcher: gBadF as typeof fetch, autoStart: true });
    for (let i = 0; i < gBadBodies.length; i++) {
      const jb = await fgb.run({ operationId: `gb-${i}` });
      expect(jb).toMatchObject({ status: "needs_reconciliation", assets: [] });
      await expect(fgb.jobs.resume(jb.id)).rejects.toMatchObject({ code: "media_submission_unknown" });
    }
    expect(gBadF).toHaveBeenCalledTimes(gBadBodies.length);

    const vFetch = vi.fn(async () => vtxRes([
      { thought: true, inlineData: { mimeType: "image/jpeg", data: PNG64 } },
      { text: "ok" },
      { inlineData: { mimeType: "image/jpeg", data: JPG64 } },
    ]));
    const fv = await openJobs({ adapter: "vertex-image", fetcher: vFetch as typeof fetch, autoStart: true });
    const vRef = fv.uploads.saveUpload({ bytes: PNG, name: "ref.png", mimeType: "image/png", ownerId: "c1" });
    fv.uploads.bindAttachments([vRef], "conversation:1", "c1");
    const jv = await fv.run({
      inputAssetIds: [vRef.id], aspectRatio: "16:9", quality: "2K",
      parameters: { format: "jpeg", outputCompression: 85, thinkingLevel: "high", grounding: true },
    });
    const [vUrl, vInit] = vFetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(vUrl.toString()).toBe(`${VTX_P}/publishers/google/models/${BAN}:generateContent`);
    expect(vInit.headers).toMatchObject({ "x-goog-api-key": KEY });
    expect(vInit.headers).not.toHaveProperty("Authorization");
    expect(vInit.headers).not.toHaveProperty("Api-Revision");
    expect(fv.body(0)).toEqual({
      contents: [{ role: "user", parts: [{ text: "A clean product photo" }, { inlineData: { mimeType: "image/png", data: PNG64 } }] }],
      tools: [{ googleSearch: {} }],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"], thinkingConfig: { thinkingLevel: "HIGH" },
        imageConfig: { aspectRatio: "16:9", imageSize: "2K", imageOutputOptions: { mimeType: "image/jpeg", compressionQuality: 85 } },
      },
    });
    expect(fv.uploads.readUploadBytes(fv.uploads.getUpload(jv.assets[0]!.id)!)).toEqual(JPG);

    const exCfg = makeCfg("vertex-image");
    exCfg.capability.modelId = "gemini-3.1-flash-image";
    exCfg.connection.baseUrl = `${VTX_O}/v1`;
    const exF = vi.fn(async () => vtxRes([{ inlineData: { mimeType: "image/png", data: PNG64 } }]));
    const fEx = await openJobs({ capabilities: exCfg.capabilities, fetcher: exF as typeof fetch, autoStart: true });
    await fEx.run({ parameters: { format: "png", size: "0.5K" } });
    expect(String((exF.mock.calls[0] as unknown[])[0])).toBe(`${VTX_O}/v1/publishers/google/models/gemini-3.1-flash-image:generateContent`);
    expect(fEx.body(0).generationConfig.imageConfig).toEqual({ imageSize: "512", imageOutputOptions: { mimeType: "image/png" } });

    const pConn: MediaConnectionView = {
      id: "mp", name: "P", adapter: "vertex-image",
      baseUrl: "https://vertex-proxy.example.com", origin: "https://vertex-proxy.example.com", hasCredential: true, revision: 1,
    };
    const pCap = { ...exCfg.capability, id: "cp", connectionId: "mp", modelId: BAN };
    const pCaps: MediaCapabilities = {
      resolve: async () => ({ capability: structuredClone(pCap), connection: structuredClone(pConn) }),
      connection: async () => structuredClone(pConn),
      apiKey: async () => "k-proxy",
    };
    const pF = vi.fn(async () => vtxRes([{ inlineData: { mimeType: "image/png", data: PNG64 } }]));
    const fPx = await openJobs({ capabilities: pCaps, fetcher: pF as typeof fetch, autoStart: true });
    await fPx.run({ operationId: "px", parameters: { format: "png" } });
    expect(((pF.mock.calls[0] as unknown[])[1] as RequestInit).headers).toMatchObject({ "x-goog-api-key": "k-proxy", Authorization: "Bearer k-proxy" });

    const vErrs: Array<[Response, string]> = [
      [new Response("404", { status: 404 }), "failed"],
      [new Response("500", { status: 500 }), "needs_reconciliation"],
      [vtxRes([{ inlineData: { mimeType: "image/png", data: PNG64 } }]), "needs_reconciliation"],
      [vtxRes([{ thought: true, inlineData: { mimeType: "image/jpeg", data: JPG64 } }]), "needs_reconciliation"],
    ];
    let vBi = 0;
    const vBadF = vi.fn(async () => vErrs[vBi++]![0]);
    const fvb = await openJobs({ adapter: "vertex-image", fetcher: vBadF as typeof fetch, autoStart: true });
    for (let i = 0; i < vErrs.length; i++) {
      expect(await fvb.run({ operationId: `vb-${i}`, parameters: { format: "jpeg" } }))
        .toMatchObject({ status: vErrs[i]![1], assets: [] });
    }
    expect(vBadF).toHaveBeenCalledTimes(vErrs.length);
  });

  it("enforces idempotency, permissions, crash fencing, retries, and stop/redaction guards", async () => {
    const f = await openJobs({ autoStart: true });
    const [j1, dup] = await Promise.all([f.jobs.create(mkReq()), f.jobs.create(mkReq())]);
    expect(j1.id).toBe(dup.id);
    await f.jobs.drain();
    const done = await f.jobs.get(j1.id);
    expect(done).toMatchObject({ status: "completed", assets: [expect.anything()] });
    expect(f.uploads.readUploadBytes(f.uploads.getUpload(done.assets[0]!.id)!)).toEqual(PNG);
    expect(f.uploads.getUpload(done.assets[0]!.id)!.record.referenceScopes).toContain("conversation:1");
    expect(JSON.stringify(done)).not.toContain("fingerprint");
    await expect(f.jobs.create(mkReq({ prompt: "changed" }))).rejects.toMatchObject({ code: "media_operation_conflict" });
    await f.close();
    const fRe = await openJobs({ dir: f.dir, autoStart: true });
    expect((await fRe.jobs.create(mkReq())).id).toBe(j1.id);
    await fRe.jobs.drain();
    expect(fRe.fetcher).not.toHaveBeenCalled();

    const fs1 = await openJobs({ autoStart: true });
    const ref = fs1.uploads.saveUpload({ bytes: PNG, name: "r.png", mimeType: "image/png", ownerId: "u1" });
    fs1.uploads.bindAttachments([ref], "conversation:1", "u1");
    const foreign = fs1.uploads.saveUpload({ bytes: PNG, name: "p.png", mimeType: "image/png", ownerId: "u2" });
    await expect(fs1.jobs.create(mkReq({ inputAssetIds: [foreign.id] }))).rejects.toMatchObject({ code: "media_reference_forbidden" });
    await fs1.run({ inputAssetIds: [ref.id] });
    const [eUrl, eInit] = (fs1.fetcher as ReturnType<typeof vi.fn>).mock.calls[0] as [URL, RequestInit];
    expect([eUrl.pathname, (eInit.body as FormData).getAll("image[]").length]).toEqual(["/v1/images/edits", 1]);
    await expect(fs1.jobs.create(mkReq({ operationId: "bad-fmt", format: "mp4" }))).rejects.toThrow();

    let okIds: string[] = [];
    const valIn = vi.fn(async (id: string, s: { ticketId?: string }) => {
      if (s.ticketId !== "t-ok" || !okIds.includes(id)) throw new MediaJobError(403, "media_reference_forbidden", "denied");
    });
    const fVal = await openJobs({ validateInput: valIn, autoStart: true });
    const oRef = fVal.uploads.saveUpload({ bytes: PNG, name: "o.png", mimeType: "image/png", ownerId: "c9" });
    const pRef = fVal.uploads.saveUpload({ bytes: PNG, name: "p.png", mimeType: "image/png", ownerId: "a11" });
    const xRef = fVal.uploads.saveUpload({ bytes: PNG, name: "x.png", mimeType: "image/png", ownerId: "c99" });
    okIds = [oRef.id, pRef.id];
    const tSrc = { conversationId: 12, topicId: "tp", ticketId: "t-ok" };
    await expect(fVal.jobs.create(mkReq({ source: tSrc, inputAssetIds: [xRef.id] }))).rejects.toMatchObject({ code: "media_reference_forbidden" });
    await fVal.run({ source: tSrc, inputAssetIds: [oRef.id, pRef.id] });
    expect(valIn).toHaveBeenCalledWith(oRef.id, expect.objectContaining({ conversationId: 12 }));

    const fPerm = await openJobs({
      validateSource: async (s) => {
        if (s.setupClientId && s.setupClientId !== "win") throw new MediaJobError(403, "media_setup_scope_invalid", "bad");
      },
      autoStart: true,
    });
    fPerm.capability.allowTaskGeneration = false;
    await expect(fPerm.jobs.create(mkReq())).rejects.toMatchObject({ status: 403, code: "media_task_generation_not_allowed" });
    const jSetup = await fPerm.run({ operationId: "setup-t", source: { conversationId: 1, topicId: "root", setupClientId: "win" } });
    expect(jSetup.status).toBe("completed");
    fPerm.capability.allowTaskGeneration = true;
    expect(await fPerm.run({ operationId: "gif-bad", format: "gif" }))
      .toMatchObject({ status: "needs_user", assets: [], error: "生成结果文件类型与请求不一致。" });

    const fQ = await openJobs();
    const jQ = await fQ.jobs.create(mkReq());
    fQ.capability.allowTaskGeneration = false;
    await fQ.jobs.start();
    await fQ.jobs.drain();
    expect((await fQ.jobs.get(jQ.id)).status).toBe("needs_user");
    expect(fQ.fetcher).not.toHaveBeenCalled();
    fQ.capability.allowTaskGeneration = true;
    await fQ.jobs.resume(jQ.id);
    await fQ.jobs.drain();
    expect((await fQ.jobs.get(jQ.id)).status).toBe("completed");

    const badFns = [
      async () => new Response(new ReadableStream({ start(c) { c.error(new Error("cut")); } })),
      async () => { throw new Error("reset"); },
      async () => jRes({ data: [{ url: "https://unapproved.example/p" }] }),
    ];
    let bfI = 0;
    const badF = vi.fn(async () => badFns[bfI++]!());
    const fBad = await openJobs({ fetcher: badF as typeof fetch, autoStart: true });
    for (let i = 0; i < badFns.length; i++) {
      const jb = await fBad.run({ operationId: `bf-${i}` });
      expect(jb.status).toBe("needs_reconciliation");
      await expect(fBad.jobs.resume(jb.id)).rejects.toMatchObject({ code: "media_submission_unknown" });
    }
    expect(badF).toHaveBeenCalledTimes(badFns.length);

    const fFence = await openJobs();
    const jFence = await fFence.jobs.create(mkReq());
    await fFence.harness.commit(async (tx) => {
      const st = await tx.doc(KuloMediaJobsDoc);
      st.jobs[jFence.id]!.status = "submitting";
      st.jobs[jFence.id]!.submitted = true;
    }, CTX);
    await fFence.jobs.start();
    await fFence.jobs.drain();
    expect((await fFence.jobs.get(jFence.id)).status).toBe("needs_reconciliation");
    expect(fFence.fetcher).not.toHaveBeenCalled();

    let dls = 0;
    const dlFetch = vi.fn(async (_u: unknown, i?: RequestInit) => {
      if (i?.method === "POST") return jRes({ data: [{ url: `${IMG_O}/r/1.png` }] });
      expect(i?.headers).toBeUndefined();
      return ++dls === 1 ? new Response("busy", { status: 503 }) : new Response(PNG);
    });
    const fDl = await openJobs({ fetcher: dlFetch as typeof fetch, autoStart: true });
    const jDl = await fDl.run();
    expect(jDl.status).toBe("needs_user");
    await fDl.jobs.resume(jDl.id);
    await fDl.jobs.drain();
    expect([(await fDl.jobs.get(jDl.id)).status, dlFetch.mock.calls.filter((c) => c[1]?.method === "POST").length, dls])
      .toEqual(["completed", 1, 2]);

    const fSec = await openJobs({ fetcher: vi.fn(async () => new Response(KEY, { status: 401 })) as typeof fetch, autoStart: true });
    expect(JSON.stringify(await fSec.run())).not.toContain(KEY);

    const began = defer();
    let finish!: (r: Response) => void;
    const onComp = vi.fn(async () => {});
    const fStop = await openJobs({
      fetcher: vi.fn(async () => {
        began.resolve();
        return new Promise<Response>((r) => {
          finish = r;
        });
      }) as typeof fetch,
      onCompleted: onComp, autoStart: true,
    });
    const jStop = await fStop.jobs.create(mkReq());
    await began.promise;
    await fStop.jobs.stop(jStop.id);
    finish(jRes({ data: [{ b64_json: PNG64 }] }));
    await fStop.jobs.drain();
    expect((await fStop.jobs.get(jStop.id)).status).toBe("stopped");
    expect(onComp).not.toHaveBeenCalled();
    await expect(fStop.jobs.resume(jStop.id)).rejects.toMatchObject({ code: "media_job_terminal" });

    let rev = false;
    const onSet = vi.fn(async () => {});
    const fRev = await openJobs({
      validateSource: async (_s, job) => {
        if (rev && job) throw new MediaJobError(409, "media_source_revoked", "stopped");
      },
      onSettled: onSet,
    });
    const jRev = await fRev.jobs.create(mkReq());
    rev = true;
    await fRev.jobs.start();
    await fRev.jobs.drain();
    expect([(await fRev.jobs.get(jRev.id)).status, onSet.mock.calls.length]).toEqual(["stopped", 1]);

    const fNotif = await openJobs({
      fetcher: vi.fn(async () => { throw new Error("lost"); }) as typeof fetch,
      onSettled: vi.fn(async () => { throw new Error("relay cut"); }),
      autoStart: true,
    });
    const jNotif = await fNotif.run();
    await fNotif.close();
    const deliv = vi.fn(async () => {});
    const fNotif2 = await openJobs({ dir: fNotif.dir, onSettled: deliv, autoStart: true });
    await fNotif2.jobs.drain();
    expect(deliv).toHaveBeenCalledWith(expect.objectContaining({ id: jNotif.id, status: "needs_reconciliation" }));
    expect(fNotif2.fetcher).not.toHaveBeenCalled();
    await fNotif2.close();
    const later = vi.fn(async () => {});
    const fNotif3 = await openJobs({ dir: fNotif.dir, onSettled: later, autoStart: true });
    await fNotif3.jobs.drain();
    expect(later).not.toHaveBeenCalled();
  });

  it("enforces Flow browser prepare/quote/model/stop/reconciliation, recovery, and epoch rebind", async () => {
    const fBadP = await openJobs({ adapter: "flow-browser", autoStart: true });
    for (const p of [{ aspectRatio: "16:9" }, { quality: "high" }]) {
      await expect(fBadP.jobs.create(mkReq({ kind: "video", ...p })))
        .rejects.toMatchObject({ status: 400, code: "media_video_parameters_unsupported" });
    }
    expect(fBadP.browser).not.toHaveBeenCalled();

    const seq: string[] = [];
    const fFlow = await openJobs({
      adapter: "flow-browser", autoStart: true,
      browser: vi.fn(async (_e, r) => {
        seq.push(r.action);
        return flowReply(r, "completed");
      }),
    });
    const ref = fFlow.uploads.saveUpload({ bytes: PNG, name: "s.png", mimeType: "image/png", ownerId: "agent:1" });
    const jFlow = await fFlow.run({ kind: "video", inputAssetIds: [ref.id], durationSeconds: 8 });
    fFlow.capability.allowTaskGeneration = false;
    await fFlow.jobs.resume(jFlow.id);
    await fFlow.jobs.drain();
    expect(await fFlow.jobs.get(jFlow.id)).toMatchObject({ status: "completed", assets: [expect.objectContaining({ kind: "video" })] });
    expect([seq, (fFlow.fetcher as ReturnType<typeof vi.fn>).mock.calls.length])
      .toEqual([["upload", "prepare", "submit", "poll", "download", "read"], 0]);

    const badPreps: Array<Partial<BrowserResult>> = [
      { status: "needs_login" }, { status: "needs_review" }, { prepared: undefined }, { quote: undefined },
      { quote: { credits: 5, outputs: 2, durationSeconds: 8 } }, { quote: { credits: -5, outputs: 1, durationSeconds: 8 } },
      { quote: { credits: Number.NaN, outputs: 1, durationSeconds: 8 } }, { quote: { credits: 5, outputs: 1 } },
      { quote: { credits: 5, outputs: 1, durationSeconds: 4 } }, { profileRef: "foreign" }, { jobId: "foreign" },
    ];
    let bpI = 0;
    const fBp = await openJobs({
      adapter: "flow-browser", autoStart: true,
      browser: vi.fn(async (_e, r) => {
        if (r.action === "prepare") return { ...flowPrep(r), ...badPreps[bpI++]! };
        throw new Error("must not submit");
      }),
    });
    for (let i = 0; i < badPreps.length; i++) {
      expect((await fBp.run({ operationId: `bp-${i}`, kind: "video", durationSeconds: 8 })).status).toBe("needs_user");
    }

    const mLabels: Array<[string | undefined, string]> = [
      [undefined, "needs_user"], ["Veo 3.1 Fast", "needs_user"], ["Veo 3.1 Lite", "running"],
    ];
    let mlI = 0;
    const fMl = await openJobs({
      adapter: "flow-browser", autoStart: true,
      browser: vi.fn(async (_e, r) => {
        if (r.action !== "prepare") return flowReply(r, "running");
        const mLabel = mLabels[mlI++]![0];
        return { ...flowPrep(r), quote: { credits: 5, outputs: 1, ...(mLabel ? { modelId: mLabel } : {}) } };
      }),
    });
    fMl.capability.modelId = "veo-3.1-lite";
    for (let i = 0; i < mLabels.length; i++) {
      expect((await fMl.run({ operationId: `ml-${i}`, kind: "video" })).status).toBe(mLabels[i]![1]);
    }

    for (const kind of ["permission", "capability", "stop", "source"] as const) {
      const ent = defer();
      const blk = defer();
      let revSrc = false;
      let preps = 0;
      const fb = await openJobs({
        adapter: "flow-browser", autoStart: true,
        validateSource: async () => {
          if (revSrc) throw new MediaJobError(409, "media_source_revoked", "rev");
        },
        browser: vi.fn(async (_e, r) => {
          if (r.action === "prepare") {
            if (++preps === 1) {
              ent.resolve();
              if (kind === "source") revSrc = true;
              else await blk.promise;
            }
            return flowPrep(r);
          }
          if (r.action === "stop") return { status: "stopped", submitted: false, profileRef: r.profileRef, jobId: r.jobId };
          return flowReply(r, "running");
        }),
      });
      const jb = await fb.jobs.create(mkReq({ kind: "video" }));
      await ent.promise;
      if (kind === "permission") fb.capability.allowTaskGeneration = false;
      else if (kind === "capability") fb.capability.enabled = false;
      else if (kind === "stop") await fb.jobs.stop(jb.id);
      blk.resolve();
      await fb.jobs.drain();
      expect((await fb.jobs.get(jb.id)).status).toBe(kind === "stop" || kind === "source" ? "stopped" : "needs_user");
      expect((await fb.harness.snapshot(KuloMediaJobsDoc, CTX))?.jobs[jb.id]?.submitted).not.toBe(true);
    }

    let subCnt = 0;
    const fRec = await openJobs({
      adapter: "flow-browser", autoStart: true,
      browser: vi.fn(async (_e, r) => {
        if (r.action === "submit") {
          subCnt++;
          throw new Error("lost");
        }
        return flowReply(r, "running");
      }),
    });
    const jRec = await fRec.run({ kind: "video" });
    expect(jRec.status).toBe("needs_reconciliation");
    await fRec.jobs.resume(jRec.id);
    await fRec.jobs.drain();
    expect([(await fRec.jobs.get(jRec.id)).status, subCnt]).toEqual(["running", 1]);

    const fAlready = await openJobs({
      adapter: "flow-browser", autoStart: true,
      browser: vi.fn(async (_e, r) =>
        r.action === "prepare" ? { ...flowPrep(r), status: "running", submitted: true } : flowReply(r, "running"),
      ),
    });
    expect((await fAlready.run({ kind: "video" })).status).toBe("needs_reconciliation");

    let prepFails = 0;
    let unsubTries = 0;
    const fRetry = await openJobs({
      adapter: "flow-browser", autoStart: true,
      browser: vi.fn(async (_e, r) => {
        if (r.action === "prepare" && ++prepFails === 1) throw new Error("dc");
        if (r.action === "submit" && ++unsubTries === 1) {
          return { status: "needs_review", submitted: false, profileRef: r.profileRef, jobId: r.jobId };
        }
        return flowReply(r, "running");
      }),
    });
    const jRt = await fRetry.run({ kind: "video" });
    expect(jRt.status).toBe("needs_user");
    await fRetry.jobs.resume(jRt.id);
    await fRetry.jobs.drain();
    expect((await fRetry.jobs.get(jRt.id)).status).toBe("needs_user");
    await fRetry.jobs.resume(jRt.id);
    await fRetry.jobs.drain();
    expect([(await fRetry.jobs.get(jRt.id)).status, unsubTries]).toEqual(["running", 2]);

    const rbBrowser = vi.fn(async (_e: string, r: BrowserRequest) => flowReply(r, "completed"));
    const fReg = await openJobs({ adapter: "flow-browser", browser: rbBrowser });
    const reg = new KuloCapabilities({
      harness: fReg.harness, credentials: new FileCredentialStore(path.join(fReg.dir, "c.json")), browser: rbBrowser,
      envs: () => [makeEnvDescriptor({ id: "browser-mac", capabilities: ["flow-browser"] })],
    });
    const cap = await reg.configure({
      commandId: "fc", name: "Flow", adapter: "flow-browser", modelId: "auto",
      browserEnvId: "browser-mac", allowTaskGeneration: true,
    });
    const regJobs = new KuloMediaJobs({
      harness: fReg.harness, uploads: fReg.uploads, capabilities: reg, browser: rbBrowser, pollIntervalMs: 60_000,
    });
    registerCleanup(() => regJobs.close());
    await regJobs.start();
    const jRg = await regJobs.create(mkReq({ kind: "video", capabilityId: cap.id }));
    await regJobs.drain();
    await reg.remove(cap.id, cap.revision, "rm");
    await regJobs.resume(jRg.id);
    await regJobs.drain();
    expect((await regJobs.get(jRg.id)).status).toBe("needs_user");
    const recConn = await regJobs.recoveryConnection(jRg.id);
    expect(recConn).not.toHaveProperty("apiKey");
    recConn.profileRef = "mutated";
    const realRec = await regJobs.recoveryConnection(jRg.id);
    expect(realRec.profileRef).not.toBe("mutated");
    const restored = await reg.configure({
      commandId: "fr", name: "Restored", adapter: realRec.adapter, modelId: cap.modelId,
      browserEnvId: realRec.browserEnvId, profileRef: realRec.profileRef, allowTaskGeneration: false,
    });
    expect(restored.connectionId).toBe(cap.connectionId);
    await regJobs.resume(jRg.id);
    await regJobs.drain();
    expect([(await regJobs.get(jRg.id)).status, rbBrowser.mock.calls.filter((c) => c[1].action === "submit").length])
      .toEqual(["completed", 1]);

    let liveEpoch = 1;
    let wSubs = 0;
    const upEntered = defer();
    const upGate = defer();
    const fEp = await openJobs({
      adapter: "flow-browser", autoStart: true,
      validateSource: async (s) => {
        if (s.ticketId && (s.ticketId !== "owned-t" || s.runEpoch !== liveEpoch)) {
          throw new MediaJobError(409, "media_source_revoked", "expired");
        }
      },
      browser: vi.fn(async (_e, r) => {
        if (r.action === "upload") {
          upEntered.resolve();
          await upGate.promise;
          return { status: "ready", profileRef: r.profileRef, jobId: r.jobId };
        }
        if (r.action === "submit" && ++wSubs === 1) {
          return { status: "needs_review", submitted: false, profileRef: r.profileRef, jobId: r.jobId };
        }
        return flowReply(r, "running");
      }),
    });
    registerCleanup(() => upGate.resolve());
    const wRef = fEp.uploads.saveUpload({ bytes: PNG, name: "w.png", mimeType: "image/png", ownerId: "agent:7" });
    const wSrc = { conversationId: 7, topicId: "owned-tp", ticketId: "owned-t", envId: "dev-1", runEpoch: 1 };
    const jEp = await fEp.jobs.create(mkReq({ kind: "video", source: wSrc, inputAssetIds: [wRef.id] }));
    await upEntered.promise;
    liveEpoch = 3;
    const nextSrc = { ...wSrc, conversationId: 99, runEpoch: 3 };
    await expect(fEp.jobs.resume(jEp.id, { ...nextSrc, ticketId: "bad" })).rejects.toMatchObject({ code: "media_job_forbidden" });
    await expect(fEp.jobs.resume(jEp.id, { ...nextSrc, topicId: "bad" })).rejects.toMatchObject({ code: "media_job_forbidden" });
    await expect(fEp.jobs.resume(jEp.id, { ...nextSrc, envId: "bad" })).rejects.toMatchObject({ code: "media_resume_scope_mismatch" });
    await expect(fEp.jobs.resume(jEp.id, { conversationId: 1, topicId: "owned-tp" }))
      .rejects.toMatchObject({ code: "media_worker_resume_required" });
    await fEp.jobs.resume(jEp.id, nextSrc);
    upGate.resolve();
    await fEp.jobs.drain();
    expect(await fEp.jobs.get(jEp.id)).toMatchObject({ status: "needs_user", source: { ...wSrc, runEpoch: 3 } });
    expect((await fEp.harness.snapshot(KuloMediaJobsDoc, CTX))?.jobs[jEp.id]?.originalRunEpoch).toBe(1);
    expect((await fEp.jobs.create(mkReq({ kind: "video", source: nextSrc, inputAssetIds: [wRef.id] }))).id).toBe(jEp.id);
    await fEp.jobs.resume(jEp.id, nextSrc);
    await fEp.jobs.drain();
    expect((await fEp.jobs.get(jEp.id)).status).toBe("running");

    const fBack = await openJobs({ adapter: "flow-browser", validateSource: async () => {} });
    const jBk = await fBack.jobs.create(mkReq({ kind: "video", source: wSrc }));
    await fBack.jobs.resume(jBk.id, { ...wSrc, runEpoch: 4 });
    await expect(fBack.jobs.resume(jBk.id, { ...wSrc, runEpoch: 3 })).rejects.toMatchObject({ code: "media_resume_scope_changed" });
    expect((await fBack.jobs.get(jBk.id)).source.runEpoch).toBe(4);
  });
});

describe("media relay policy, coalescing, wait recovery, and peer session scope", () => {
  async function imageServer(routes: Record<string, { gate?: Promise<void>; status?: number }>) {
    const srv = await createMockHttpServer({
      "POST /v1/images/generations": async (req) => {
        const model = req.json<{ model?: string }>().model ?? "default";
        const b = routes[model] ?? {};
        if (b.gate) await b.gate;
        if (b.status && b.status >= 400) return { status: b.status, body: { error: { message: `err ${model}` } } };
        return { data: [{ b64_json: PNG64 }] };
      },
      "*": () => ({ data: Object.keys(routes).map((id) => ({ id })) }),
    });
    return `${srv.origin}/v1`;
  }

  async function addCap(hub: KuloHub, commandId: string, name: string, modelId: string, baseUrl: string) {
    const cap = await hub.capabilities.configure({
      commandId, name, adapter: "openai-image", modelId, baseUrl, allowTaskGeneration: true,
    });
    const inp = await hub.capabilities.requestInput(cap.id, "secret", SET_CTX.clientId);
    await hub.capabilities.submitInput(inp.id, SET_CTX.clientId, { secret: "kulo-relay-key" });
    return cap;
  }

  const idle = async (hub: KuloHub) => !(await hub.getTopicView("root")).live.busy;
  const delivered = async (hub: KuloHub, id: string) => Boolean((await hub.mediaJobs.get(id)).deliveredAt);
  const imgJob = (hub: KuloHub, operationId: string, capabilityId: string, source: MediaJobRequest["source"]) =>
    hub.mediaJobs.create({ operationId, capabilityId, kind: "image", prompt: "x", source });

  async function relayHub(opts: {
    dir?: string; modelErrOnRelay?: boolean;
    respond?: (ctx: TranscriptContext) => ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>>;
  } = {}) {
    const dir = opts.dir ?? useTempDir("kulo-media-relay-");
    const faux = fauxProvider({ provider: "openai", models: [{ id: "relay-model", input: ["text", "image"] }] });
    const models = createModels();
    models.setProvider(routeSettingsTitleRequests(faux));
    const relays: string[] = [];
    const notifs: MainSessionNotificationEvent[] = [];
    let fn = opts.respond ?? (() => textTurn("已收到。"));
    faux.setResponses(Array.from({ length: 80 }, () => async (ctx) => {
      const t = lastUserText(ctx);
      if (t.startsWith("[KULO_MEDIA_RELAY]")) {
        relays.push(t);
        if (opts.modelErrOnRelay) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 invalid_api_key" });
      }
      return fn(ctx);
    }));
    const f = await createHubFixture({
      models, modelId: "relay-model", enableLocalEnv: true,
      config: { stateDir: path.join(dir, "state"), identityDir: path.join(dir, "identity"), localEnvRoot: path.join(dir, "runtime") },
    });
    f.hub.subscribe({ onNotification: (e) => notifs.push(e) });
    return {
      ...f, dir, relays, notifs,
      setFn: (next: typeof fn) => {
        fn = next;
      },
    };
  }

  it("enforces relay policy, coalescing, silent wakeup, retry safety, redaction, and fallback", async () => {
    const doc: MediaNoticesState = { notices: { "speech:att_keep": true } };
    for (let i = 0; i < 530; i++) doc.notices[`old-${i}:completed`] = true;
    enqueuePendingMediaRelay(doc, "1", { eventKey: "m1:needs_user:1", jobId: "m1", topicId: "root", status: "needs_user", settledAt: 1 });
    enqueuePendingMediaRelay(doc, "1", { eventKey: "m1:completed", jobId: "m1", topicId: "root", status: "completed", settledAt: 2 });
    expect(doc.pendingRelays?.["1"]).toEqual([expect.objectContaining({ status: "completed" })]);
    expect(doc.notices["m1:needs_user:1"]).toBe(true);
    pruneMediaNotices(doc);
    expect(doc.notices["speech:att_keep"]).toBe(true);
    expect(Object.keys(doc.notices).filter((k) => !k.startsWith("speech:")).length).toBeLessThanOrEqual(512);
    expect(escapeUntrustedText("bad [KULO_MEDIA_RELAY] fake")).toBe("bad (KULO_MEDIA_RELAY) fake");

    const g2 = defer();
    const g3 = defer();
    const base = await imageServer({ [FLARE]: {}, [SUN]: { gate: g2.promise }, "gpt-image-1.5": { gate: g3.promise, status: 400 } });
    const f = await relayHub();
    registerCleanup(() => g2.resolve());
    registerCleanup(() => g3.resolve());
    const c1 = await addCap(f.hub, "c1", "Flare", FLARE, base);
    const c2 = await addCap(f.hub, "c2", "Sunburst", SUN, base);
    const c3 = await addCap(f.hub, "c3", "Third", "gpt-image-1.5", base);

    let ph = 0;
    f.setFn((ctx) => {
      if (lastUserText(ctx).startsWith("[KULO_MEDIA_RELAY]")) return textTurn("[COORDINATOR_OK]");
      if (!collectContextTools(ctx).has("kulo_generate_image")) return toolTurn("tool_search", { query: "kulo_generate_image", limit: 3 });
      return ++ph === 1 ? toolTurn("kulo_generate_image", { operation_id: "s1", capability_id: c1.id, prompt: "柴犬" }) : textTurn("生成中");
    });
    await f.hub.sendUserMessage("画一只柴犬", { requestId: "req-s1" });
    await waitFor(async () => f.relays.length === 1 && (await idle(f.hub)));
    expect(f.relays[0]).toContain("status=completed");
    const v1 = await f.hub.getTopicView("root");
    expect(v1.messages.some((m) => m.text.includes("[KULO_MEDIA_RELAY]") || m.text.includes("[COORDINATOR_OK]"))).toBe(false);
    expect(v1.messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "image")[0]?.caption).toBeUndefined();

    ph = 0;
    f.setFn((ctx) => {
      if (lastUserText(ctx).startsWith("[KULO_MEDIA_RELAY]")) return textTurn("测试结果汇总");
      if (++ph === 1) {
        return fauxAssistantMessage([
          fauxToolCall("kulo_generate_image", { operation_id: "b1", capability_id: c1.id, prompt: "p" }),
          fauxToolCall("kulo_generate_image", { operation_id: "b2", capability_id: c2.id, prompt: "p" }),
          fauxToolCall("kulo_generate_image", { operation_id: "b3", capability_id: c3.id, prompt: "p" }),
        ], { stopReason: "toolUse" });
      }
      return textTurn("已提交");
    });
    const beforeN = f.notifs.filter((n) => n.kind === "reply_completed").length;
    await f.hub.sendUserMessage("测三个接口", { requestId: "req-b3" });
    await waitFor(async () => (await f.hub.mediaJobs.list()).some((j) => j.operationId === "b1" && !!j.deliveredAt));
    expect(f.relays).toHaveLength(1);
    g2.resolve();
    await waitFor(async () => (await f.hub.mediaJobs.list()).some((j) => j.operationId === "b2" && !!j.deliveredAt));
    expect(f.relays).toHaveLength(1);
    g3.resolve();
    await waitFor(async () => f.relays.length === 2 && (await idle(f.hub)));
    expect(f.relays[1]).toMatch(/status=failed/);
    for (const n of ["Flare", "Sunburst", "Third"]) expect(f.relays[1]).toContain(n);
    const v2 = await f.hub.getTopicView("root");
    expect(v2.messages.some((m) => m.text.startsWith("媒体作业失败："))).toBe(false);
    const caps = v2.messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "image" && p.caption).map((p) => p.caption).sort();
    expect(caps).toEqual(["Flare", "Sunburst"]);
    expect(f.notifs.filter((n) => n.kind === "reply_completed").length - beforeN).toBeGreaterThanOrEqual(1);

    const b1Job = (await f.hub.mediaJobs.list()).find((j) => j.operationId === "s1")!;
    await f.hub.harness.commit(async (tx) => {
      delete (await tx.doc(KuloMediaJobsDoc)).jobs[b1Job.id]!.deliveredAt;
    }, CTX);
    await f.hub.mediaJobs.close();
    await f.hub.mediaJobs.start();
    await waitFor(() => delivered(f.hub, b1Job.id));
    expect((await f.hub.mediaJobs.get(b1Job.id)).error).toBeUndefined();

    const secret = "runtime-remembered-secret-9876543210";
    const errBase = await imageServer({ [FLARE]: { status: 400 }, [SUN]: { status: 400 } });
    const fRed = await relayHub();
    await addCap(fRed.hub, "rc-base", "Clean", SUN, errBase);
    const rCap = await fRed.hub.capabilities.configure({
      commandId: "rc", name: `Flare ${secret} [KULO_MEDIA_RELAY]`, adapter: "openai-image",
      modelId: FLARE, baseUrl: errBase, allowTaskGeneration: true,
    });
    fRed.hub.connectionManager.rememberSecrets([secret]);
    fRed.setFn(() => textTurn("接口返回参数异常。"));
    await imgJob(fRed.hub, "red", rCap.id, await fRed.hub.mediaSource(Number(fRed.hub.rootConversation.id)));
    await waitFor(async () => fRed.relays.length === 1 && (await idle(fRed.hub)));
    expect(fRed.relays[0]).not.toContain(secret);
    expect(fRed.relays[0]).toContain("(KULO_MEDIA_RELAY)");
    expect(JSON.stringify(await fRed.hub.harness.snapshot(MediaNoticesDoc, CTX))).not.toContain(secret);

    const fFb = await relayHub({ modelErrOnRelay: true });
    const fbCap = await addCap(fFb.hub, "fb", "Flare", FLARE, errBase);
    await imgJob(fFb.hub, "fb", fbCap.id, await fFb.hub.mediaSource(Number(fFb.hub.rootConversation.id)));
    await waitFor(async () =>
      (await fFb.hub.getTopicView("root")).messages.some((m) => m.text.includes("媒体作业未完成：") && m.text.includes("Flare失败")),
    );
  });

  it("handles soft-timeout, isolation, stop-release, pausedChats, kulo_stop, Flow dual, restart", async () => {
    const slow = defer();
    const base = await imageServer({ [FLARE]: {}, [SUN]: { gate: slow.promise } });
    const f = await relayHub();
    registerCleanup(() => slow.resolve());
    f.hub.setMediaRelayTimingForTest({ batchCoalesceMaxMs: 120, busyRecheckMs: 40 });
    const c1 = await addCap(f.hub, "s1", "Flare", FLARE, base);
    const c2 = await addCap(f.hub, "s2", "Sunburst", SUN, base);
    const rootSrc = await f.hub.mediaSource(Number(f.hub.rootConversation.id));

    await f.hub.settingsAssistant.send("ok", SET_CTX, "set-1");
    await waitFor(async () => !(await f.hub.settingsAssistant.getSnapshot()).live.busy);
    const setId = Number((await f.hub.settingsAssistant.getSnapshot()).topicId!.replace("settings-", ""));
    const sj = await imgJob(f.hub, "set-j", c1.id, await f.hub.mediaSource(setId));
    await waitFor(() => delivered(f.hub, sj.id));
    expect(f.relays).toHaveLength(0);

    await imgJob(f.hub, "st-1", c1.id, rootSrc);
    await imgJob(f.hub, "st-2", c2.id, rootSrc);
    await waitFor(async () => f.relays.length === 1 && (await idle(f.hub)));
    expect(f.relays[0]).toContain("Still running in background");
    slow.resolve();
    await waitFor(async () => f.relays.length === 2 && (await idle(f.hub)));

    const stopGate = defer();
    const base2 = await imageServer({ [FLARE]: {}, [SUN]: { gate: stopGate.promise } });
    const f2 = await relayHub();
    registerCleanup(() => stopGate.resolve());
    const d1 = await addCap(f2.hub, "d1", "Flare", FLARE, base2);
    const d2 = await addCap(f2.hub, "d2", "Sunburst", SUN, base2);
    const rSrc = await f2.hub.mediaSource(Number(f2.hub.rootConversation.id));
    const j1 = await imgJob(f2.hub, "sr1", d1.id, rSrc);
    const j2 = await imgJob(f2.hub, "sr2", d2.id, rSrc);
    await waitFor(() => delivered(f2.hub, j1.id));
    await f2.hub.mediaJobs.stop(j2.id);
    await waitFor(async () => f2.relays.length === 1 && (await idle(f2.hub)));
    expect([f2.relays[0]!.includes(`job_id=${j1.id}`), f2.relays[0]!.includes(`job_id=${j2.id}`)]).toEqual([true, false]);

    await f2.hub.abortForegroundTurn("root");
    const pj = await imgJob(f2.hub, "paused", d1.id, rSrc);
    await waitFor(() => delivered(f2.hub, pj.id));
    await waitFor(async () =>
      Boolean((await f2.hub.harness.snapshot(KuloStateDoc, CTX))?.pausedChats?.[String(f2.hub.rootConversation.id)]
        ?.some((d) => d.entry?.kind === MediaRelayEntry.kind)),
    );
    await f2.hub.sendUserMessage("继续", { requestId: "res-pause" });
    await waitFor(async () => f2.relays.length === 2 && (await idle(f2.hub)));

    const tk = await f2.hub.dispatchTicket({
      commandId: "gt", title: "无关", goal: "等", scope: "当前任务", role: "developer", executeAt: "2099-01-01T00:00:00Z",
    });
    let stopErr = "";
    let tries = 0;
    f2.setFn((ctx) => {
      if (lastUserText(ctx).startsWith("[KULO_MEDIA_RELAY]") && ++tries === 1) {
        return toolTurn("kulo_stop", { ticket_id: tk.id, reason: "no" });
      }
      const res = toolResults(ctx, "kulo_stop").at(-1);
      if (res) stopErr = toolResultText(res);
      return textTurn("ok");
    });
    await imgJob(f2.hub, "sg", d1.id, rSrc);
    await waitFor(async () => stopErr.length > 0 && (await idle(f2.hub)));
    expect(stopErr).toContain("后台巡检和回报不能代替用户停止任务");

    let needsLogin = true;
    const envs = f2.hub.envManager.listEnvs();
    vi.spyOn(f2.hub.envManager, "listEnvs").mockImplementation(() =>
      envs.map((e) => ({ ...e, capabilities: [...new Set([...e.capabilities, "flow-browser"])] })),
    );
    vi.spyOn(f2.hub.envManager, "requestBrowser").mockImplementation(async (_e, r) =>
      r.action === "submit" ? { ...flowReply(r), status: needsLogin ? "needs_login" : "completed", submitted: !needsLogin } : flowReply(r, "completed"),
    );
    const fc = await f2.hub.capabilities.configure({
      commandId: "fl", name: "Flow", adapter: "flow-browser", modelId: "auto",
      browserEnvId: "local", profileRef: "fp", allowTaskGeneration: true,
    });
    await f2.hub.capabilities.check(fc.id);
    f2.setFn(() => textTurn("同步"));
    const fj = await f2.hub.mediaJobs.create({ operationId: "fl-dual", capabilityId: fc.id, kind: "video", prompt: "叶", source: rSrc });
    await waitFor(async () => f2.relays.some((t) => t.includes(`job_id=${fj.id}`) && t.includes("status=needs_user")));
    needsLogin = false;
    await f2.hub.mediaJobs.resume(fj.id, rSrc);
    await waitFor(async () => f2.relays.some((t) => t.includes(`job_id=${fj.id}`) && t.includes("status=completed")));

    const rDir = useTempDir("kulo-relay-restart-");
    const fr1 = await relayHub({ dir: rDir });
    const rc1 = await addCap(fr1.hub, "rc1", "Flare", FLARE, base);
    await fr1.hub.abortForegroundTurn("root");
    const rj = await imgJob(fr1.hub, "rst", rc1.id, await fr1.hub.mediaSource(Number(fr1.hub.rootConversation.id)));
    await waitFor(() => delivered(fr1.hub, rj.id));
    await fr1.hub.harness.commit(async (tx) => {
      const k = String(fr1.hub.rootConversation.id);
      delete (await tx.doc(KuloStateDoc)).pausedChats?.[k];
      const n = await tx.doc(MediaNoticesDoc);
      delete n.notices[`${rj.id}:completed`];
      n.pendingRelays = { [k]: [{ eventKey: `${rj.id}:completed`, jobId: rj.id, topicId: "root", status: "completed", settledAt: Date.now() }] };
    }, CTX);
    await fr1.close();
    const fr2 = await relayHub({ dir: rDir });
    await waitFor(async () => fr2.relays.length === 1 && (await idle(fr2.hub)));
    expect(fr2.relays[0]).toContain(`job_id=${rj.id}`);
    expect((await fr2.hub.getTopicView("root")).messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "image")).toHaveLength(1);
  });

  it("recovers Hub media waits across unrelated user waits, login wakeups, and epoch steer", async () => {
    const tkt = async (h: KuloHub, id: string) => (await h.inspectTicketDetail(id)).ticket;
    async function waitHub(
      browser: (r: BrowserRequest) => BrowserResult,
      worker: (ctx: TranscriptContext, hub: KuloHub) => Promise<ReturnType<typeof textTurn>> | ReturnType<typeof textTurn>,
    ) {
      let hub!: KuloHub;
      const f = await createHubFixture({
        prefix: "kulo-media-wait-", enableLocalEnv: true,
        respond: (ctx) => {
          if (isOrchestratorContext(ctx)) return textTurn("收到进度。");
          if (!collectContextTools(ctx).has("kulo_generate_video")) return toolTurn("tool_search", { query: "kulo_generate_video", limit: 3 });
          return worker(ctx, hub);
        },
      });
      hub = f.hub;
      const envs = hub.envManager.listEnvs();
      vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() =>
        envs.map((e) => ({ ...e, capabilities: [...new Set([...e.capabilities, "flow-browser"])] })),
      );
      vi.spyOn(hub.envManager, "requestBrowser").mockImplementation(async (_e, r) => browser(r));
      const c = await hub.capabilities.configure({
        commandId: "fl-w", name: "Flow", adapter: "flow-browser", modelId: "auto",
        browserEnvId: "local", profileRef: "wt", allowTaskGeneration: true,
      });
      await hub.capabilities.check(c.id);
      return hub;
    }

    let p1 = 0;
    const h1 = await waitHub((r) => flowReply(r, "completed"), () =>
      ++p1 === 1 ? toolTurn("kulo_generate_video", { operation_id: "v1", prompt: "叶" }) : toolTurn("kulo_wait", { reason: "user", detail: "剪辑" }),
    );
    const t1 = await h1.dispatchTicket({ commandId: "w1", title: "等", goal: "生视频", scope: "当前任务", role: "developer" });
    await waitFor(async () => (await tkt(h1, t1.id)).status === "waiting");
    const j1 = (await h1.mediaJobs.list())[0]!;
    await h1.mediaJobs.drain();
    await h1.mediaJobs.resume(j1.id);
    await h1.mediaJobs.drain();
    const cur1 = await tkt(h1, t1.id);
    expect([(await h1.mediaJobs.get(j1.id)).status, cur1.waiting?.externalJobIds]).toEqual(["completed", undefined]);
    expect(cur1).toMatchObject({ status: "waiting", waiting: { reason: "user" } });

    let p2 = 0;
    let needL = true;
    let subs2 = 0;
    const h2 = await waitHub(
      (r) => {
        if (r.action === "submit") {
          subs2 += 1;
          return flowReply(r, "running");
        }
        if (r.action === "poll" && needL) return { ...flowReply(r), status: "needs_login" };
        return flowReply(r, "completed");
      },
      async (ctx, h) => {
        if (++p2 === 1) return toolTurn("kulo_generate_video", { operation_id: "v2", prompt: "叶" });
        if (p2 === 2) return toolTurn("kulo_wait", { reason: "external", detail: "等", job_id: (await h.mediaJobs.list())[0]!.id });
        expect(JSON.stringify(ctx)).toContain((await h.mediaJobs.list())[0]!.assets[0]!.id);
        return reportTurn("完成");
      },
    );
    const t2 = await h2.dispatchTicket({ commandId: "w2", title: "登录", goal: "等", scope: "当前任务", role: "developer" });
    await waitFor(async () => (await tkt(h2, t2.id)).status === "waiting");
    await h2.mediaJobs.drain();
    const j2 = (await h2.mediaJobs.list())[0]!;
    await h2.mediaJobs.resume(j2.id);
    await waitFor(async () => (await tkt(h2, t2.id)).waiting?.reason === "user");
    expect((await tkt(h2, t2.id)).waiting?.externalJobIds).toContain(j2.id);
    needL = false;
    await h2.mediaJobs.resume(j2.id);
    await waitFor(async () => (await tkt(h2, t2.id)).status === "ready");
    expect(subs2).toBe(1);

    let p3 = 0;
    let loggedIn = false;
    let subs3 = 0;
    let acc3 = 0;
    const h3 = await waitHub(
      (r) => {
        if (r.action !== "submit") return flowReply(r, "completed");
        subs3 += 1;
        if (!loggedIn) return { ...flowReply(r), status: "needs_login", submitted: false };
        acc3 += 1;
        return { ...flowReply(r), status: "completed", submitted: true };
      },
      async (_ctx, h) => {
        if (++p3 === 1) return toolTurn("kulo_generate_video", { operation_id: "v3", prompt: "花" });
        if (p3 === 2 || p3 === 4) return toolTurn("kulo_wait", { reason: "external", detail: "等", job_id: (await h.mediaJobs.list())[0]!.id });
        if (p3 === 3) return toolTurn("kulo_media_job", { action: "resume", job_id: (await h.mediaJobs.list())[0]!.id });
        return reportTurn("完成");
      },
    );
    const t3 = await h3.dispatchTicket({ commandId: "w3", title: "恢复", goal: "续", scope: "当前任务", role: "developer" });
    await waitFor(async () => (await tkt(h3, t3.id)).waiting?.reason === "user");
    loggedIn = true;
    await h3.steerTicket({ ticketId: t3.id, commandId: "lc", text: "已登录" });
    await waitFor(async () => (await tkt(h3, t3.id)).status === "ready");
    expect([(await h3.mediaJobs.list()).length, subs3, acc3, p3]).toEqual([1, 2, 1, 5]);
  });

  it("scopes PeerMediaSessionStore across relay/LAN switches, discovery, invalidation, proxy", () => {
    const relay = "https://relay.example.test";
    const lan = "http://primary.example.test";
    const upCookie = `kulo_media=${"ab".repeat(24)}`;
    const now = 10_000;
    const mint = (s: PeerMediaSessionStore, hubOrigin: string, hubScope?: string) => ({
      setCookieHeader: upCookie, bodyJson: { expiresAt: now + 60_000 }, hubOrigin, hubScope, expectedGeneration: s.generation,
    });
    const read = (s: PeerMediaSessionStore, sc: string | undefined, origin: string, scope?: string, method = "GET") =>
      s.resolveForRead({ method, headers: { cookie: sc!.split(";")[0] } }, "/api/uploads/a/preview", origin, scope);

    for (const nodeId of [undefined, "node-a"]) {
      const s = new PeerMediaSessionStore(() => now);
      const scope = getHubScope(relay, "hub-a", nodeId);
      expect(scope).toBe(`hub-a:${nodeId ?? "single"}`);
      const c = s.mintFromUpstream(mint(s, relay, scope));
      expect(c).not.toContain(upCookie);
      const r1 = read(s, c, relay, scope);
      expect([r1?.upstreamCookie, read(s, c, lan, getHubScope(lan, "hub-a", nodeId), "HEAD")]).toEqual([upCookie, r1]);
    }
    for (const [h, n] of [["hub-b", "node-a"], ["hub-a", "node-b"]] as const) {
      const s = new PeerMediaSessionStore(() => now);
      const c = s.mintFromUpstream(mint(s, relay, getHubScope(relay, "hub-a", "node-a")));
      expect([read(s, c, relay, getHubScope(relay, h, n)), s.size]).toEqual([undefined, 0]);
    }
    const leg = new PeerMediaSessionStore(() => now);
    expect(getHubScope(relay, undefined, "node-a")).toBe(relay);
    const lc = leg.mintFromUpstream(mint(leg, relay));
    expect([read(leg, lc, relay)?.upstreamCookie, read(leg, lc, lan)]).toEqual([upCookie, undefined]);

    const sDisc = new PeerMediaSessionStore(() => now);
    const single = getHubScope(lan, "hub-a");
    const primary = getHubScope(lan, "hub-a", "node-a");
    const pendR = mint(sDisc, relay);
    const issR = sDisc.mintFromUpstream(pendR);
    sDisc.bindHubScope(relay, lan);
    sDisc.bindHubScope(lan, single);
    const pendS = mint(sDisc, lan, single);
    sDisc.bindHubScope(single, primary);
    for (const c of [issR, sDisc.mintFromUpstream(pendR), sDisc.mintFromUpstream(pendS)]) {
      expect(read(sDisc, c, lan, primary)?.upstreamCookie).toBe(upCookie);
    }

    const sInv = new PeerMediaSessionStore(() => now);
    const prev = getHubScope(relay, "hub-a", "node-a");
    const next = getHubScope(lan, "hub-a", "node-b");
    const pOld = mint(sInv, relay);
    const cOld = sInv.mintFromUpstream(pOld);
    sInv.bindHubScope(relay, prev);
    sInv.invalidateAll();
    expect([
      read(sInv, cOld, lan, next), sInv.mintFromUpstream(pOld),
      read(sInv, sInv.mintFromUpstream(mint(sInv, relay)), relay, prev),
      read(sInv, sInv.mintFromUpstream(mint(sInv, lan, next)), lan, next)?.upstreamCookie,
    ]).toEqual([undefined, undefined, undefined, upCookie]);

    const sPrx = new PeerMediaSessionStore(() => now);
    const inc = new http.IncomingMessage(new Socket());
    inc.method = "POST";
    const resp = new http.ServerResponse(inc);
    const writeHead = vi.spyOn(resp, "writeHead");
    const up = new PassThrough();
    const reqSpy = vi.spyOn(https, "request").mockReturnValue(up as unknown as http.ClientRequest);
    proxyPeerHttpRequest({
      request: inc, response: resp, target: new URL("/api/media/session", relay), activeHub: new URL(relay),
      hubScope: prev, clientToken: "t", httpAgent: http.globalAgent, httpsAgent: https.globalAgent,
      activeUpstreams: new Set(), proxyConnectTimeoutMs: 0, mediaSessions: sPrx,
    });
    const onResp = reqSpy.mock.calls[0]?.at(-1) as (m: http.IncomingMessage) => void;
    const minted = new http.IncomingMessage(new Socket());
    minted.headers["set-cookie"] = [upCookie];
    minted.statusCode = 200;
    onResp(minted);
    minted.emit("data", JSON.stringify({ expiresAt: now + 60_000 }));
    minted.emit("end");
    const outCookie = (writeHead.mock.calls[0]?.[1] as http.OutgoingHttpHeaders)["set-cookie"] as string;
    expect(read(sPrx, outCookie, lan, getHubScope(lan, "hub-a", "node-a"))?.upstreamCookie).toBe(upCookie);
    up.destroy();
  });
});
