import http from "node:http";
import https from "node:https";
import { Socket } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { KuloHub } from "@kulo/hub";
import { KuloStateDoc, MediaRelayEntry } from "../packages/hub/src/state.js";
import {
  escapeUntrustedText,
  type BrowserRequest, type BrowserResult, type CapabilityRecord, type CustomImageAdapter,
  type MainSessionNotificationEvent, type MediaConnectionView, type MediaJobRequest,
  type SettingsAssistantContext,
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
} from "../packages/hub/src/hub-media-delivery.js";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  collectContextTools, createHubFixture, isOrchestratorContext, lastUserText,
  reportTurn, textTurn, toolResults, toolResultText, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import {
  createDeferred, createGate, registerCleanup, TINY_PNG as PNG,
  TINY_PNG_B64 as PNG64, useTempDir, waitFor,
} from "./helpers/temp-env.js";

const KEY = "synthetic-provider-key";
const IMG_O = "https://images.example";
const GEM_U = "https://generativelanguage.googleapis.com/v1beta";
const VTX_O = "https://aiplatform.googleapis.com";
const VTX_P = `${VTX_O}/v1/projects/demo-proj/locations/global`;
const FLARE = "gpt-image-2.6-flare";
const SUN = "gpt-image-2.6-sunburst";
const BAN = "gemini-nano-banana-2.1";
const CMP = "completed";
const NU = "needs_user";
const NR = "needs_reconciliation";
const RUN = "running";
const FB = "flow-browser";
const IPNG = "image/png";
const IJPG = "image/jpeg";
const MR = "[KULO_MEDIA_RELAY]";
const P0 = "A clean product photo";
const JPG64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/" +
  "2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/" +
  "8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/" +
  "EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z";
const JPG = Buffer.from(JPG64, "base64");
const MP4 = Buffer.from("000000186674797069736F6D0000020069736F6D6D703432", "hex");
const SET_CTX: SettingsAssistantContext = {
  module: "capabilities", appearance: "light", hasUnsavedChanges: false, clientId: "relay-client",
};
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const rej = (p: Promise<unknown>, code: string, extra: Record<string, unknown> = {}) =>
  expect(p).rejects.toMatchObject({ code, ...extra });
const jRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const gemRes = (content: unknown[], status = CMP, extra: unknown[] = []) =>
  jRes({ id: "ix", object: "interaction", status, steps: [...extra, { type: "model_output", content }] });
const vtxRes = (parts: unknown[]) => jRes({ candidates: [{ content: { role: "model", parts } }] });
const mkReq = (extra: Partial<MediaJobRequest> = {}): MediaJobRequest =>
  ({ operationId: "hero-v1", kind: "image", prompt: P0, source: { conversationId: 1, topicId: "root" }, ...extra });
const flowPrep = (r: Extract<BrowserRequest, { action: "prepare" }>): BrowserResult => ({
  status: "ready", prepared: true, submitted: false, profileRef: r.profileRef, jobId: r.jobId,
  quote: {
    credits: 5, outputs: 1,
    ...(r.durationSeconds !== undefined ? { durationSeconds: r.durationSeconds } : {}),
    ...(r.modelId ? { modelId: r.modelId } : {}),
  },
});
const flowReply = (r: BrowserRequest, poll: "running" | "completed" = CMP): BrowserResult => {
  const base = { profileRef: r.profileRef, ...("jobId" in r ? { jobId: r.jobId } : {}) };
  if (r.action === "prepare") return flowPrep(r);
  if (r.action === "download") return { ...base, status: CMP, file: { name: "clip.mp4", mimeType: "video/mp4", size: MP4.length } };
  if (r.action === "read") {
    return { ...base, status: CMP, offset: r.offset, data: MP4.subarray(r.offset, r.offset + r.length).toString("base64") };
  }
  if (r.action === "submit") return { ...base, status: RUN, submitted: true, remoteId: "flow-remote-1" };
  return r.action === "poll" ? { ...base, status: poll, submitted: true, remoteId: "flow-remote-1" } : { ...base, status: "ready" };
};
const ADAPTERS = {
  "openai-image": { kind: "image", modelId: FLARE, formats: ["png", "gif"], maxOutputs: 4, origin: IMG_O, baseUrl: `${IMG_O}/v1` },
  "custom-image": { kind: "image", modelId: FLARE, formats: ["png", "gif"], maxOutputs: 4, origin: IMG_O, baseUrl: `${IMG_O}/v1` },
  "gemini-image": { kind: "image", modelId: BAN, formats: ["jpeg"], maxOutputs: 1, origin: "https://generativelanguage.googleapis.com", baseUrl: GEM_U },
  "vertex-image": { kind: "image", modelId: BAN, formats: ["jpeg", "png"], maxOutputs: 1, origin: VTX_O, baseUrl: VTX_P },
  "flow-browser": { kind: "video", modelId: "flow-default", formats: ["mp4"], maxOutputs: 1, origin: "", baseUrl: "" },
} as const;

function makeCfg(adapter: MediaConnectionView["adapter"] = "openai-image") {
  const a = ADAPTERS[adapter];
  const capability: CapabilityRecord = {
    id: "cap-image", name: "图片", connectionId: "media-connection", kind: a.kind, modelId: a.modelId,
    formats: [...a.formats], supportsEdit: true, enabled: true, isDefault: true, allowTaskGeneration: true,
    maxOutputs: a.maxOutputs, revision: 1, status: "unverified", createdAt: 1, updatedAt: 1,
  };
  const connection: MediaConnectionView = {
    id: "media-connection", name: "图片连接", adapter,
    ...(adapter === FB ? { browserEnvId: "browser-mac", profileRef: "profile-test" } : { baseUrl: a.baseUrl, origin: a.origin }),
    hasCredential: adapter !== FB, revision: 1,
  };
  const capabilities: MediaCapabilities = {
    resolve: async (id, kind, fmt) => {
      if ((id && id !== capability.id) || kind !== capability.kind || !capability.enabled
        || (fmt && !capability.formats.includes(fmt))) throw new Error("capability unavailable");
      return { capability: structuredClone(capability), connection: structuredClone(connection) };
    },
    connection: async (id) => {
      if (id !== connection.id) throw new Error("missing connection");
      return structuredClone(connection);
    },
    apiKey: async (id) => {
      if (id !== connection.id || connection.origin !== a.origin) throw new Error("credential origin mismatch");
      return KEY;
    },
  };
  return { capability, connection, capabilities };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LooseFetch = (...args: any[]) => Promise<Response>;
type OpenOpts = Omit<Partial<MediaJobsOptions>, "fetcher"> & {
  dir?: string; adapter?: MediaConnectionView["adapter"]; autoStart?: boolean; fetcher?: LooseFetch;
};

async function openJobs(opts: OpenOpts = {}) {
  const dir = opts.dir ?? useTempDir("kulo-media-jobs-");
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "media-test", models: [{ id: "test" }] }).provider);
  const harness = await Harness.open(
    await openNodeSqliteStorage(path.join(dir, "state.sqlite")), { models, registry: createRegistry() }, CTX,
  );
  await harness.root(CTX, { agent: { model: { provider: "media-test", modelId: "test" } } });
  const cfg = makeCfg(opts.adapter);
  const uploads = opts.uploads ?? new KuloUploadStore(path.join(dir, "uploads"));
  const fetcher = (opts.fetcher ?? vi.fn(async () => jRes({ data: [{ b64_json: PNG64 }] }))) as ReturnType<typeof vi.fn>;
  const browser = opts.browser ?? vi.fn(async (_env: string, req: BrowserRequest) => flowReply(req, RUN));
  const jobs = new KuloMediaJobs({
    harness, uploads, capabilities: opts.capabilities ?? cfg.capabilities, browser,
    fetcher: fetcher as unknown as typeof fetch, pollIntervalMs: 60_000,
    onCompleted: opts.onCompleted, validateInput: opts.validateInput,
    onSettled: opts.onSettled, validateSource: opts.validateSource,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await jobs.close();
    await harness.close(CTX);
  };
  registerCleanup(close);
  if (opts.autoStart) await jobs.start();
  const settled = (id: string) => jobs.drain().then(() => jobs.get(id));
  const run = (req: Partial<MediaJobRequest> = {}) => jobs.create(mkReq(req)).then((j) => settled(j.id));
  const runV = (req: Partial<MediaJobRequest> = {}) => run({ kind: "video", ...req });
  const resume = (id: string, src?: MediaJobRequest["source"]) => jobs.resume(id, src).then(() => settled(id));
  const addRef = (name = "r.png", o: { bytes?: Buffer; owner?: string; scope?: string | null } = {}) => {
    const owner = o.owner ?? "c1";
    const ref = uploads.saveUpload({ bytes: o.bytes ?? PNG, name, mimeType: IPNG, ownerId: owner });
    if (o.scope !== null) uploads.bindAttachments([ref], o.scope ?? "conversation:1", owner);
    return ref;
  };
  const call = (idx = 0) => fetcher.mock.calls[idx] as [URL, RequestInit];
  const body = (idx = 0) => JSON.parse(String(call(idx)[1].body));
  return { ...cfg, dir, harness, uploads, jobs, fetcher, browser, close, settled, run, runV, resume, addRef, call, body };
}
const openFlow = (opts: OpenOpts = {}) => openJobs({ adapter: FB, autoStart: true, ...opts });

async function attachFlowEnv(
  hub: KuloHub,
  handler: (req: BrowserRequest) => BrowserResult | Promise<BrowserResult>,
  commandId: string,
  profileRef: string,
) {
  const envs = hub.envManager.listEnvs();
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() =>
    envs.map((e) => ({ ...e, capabilities: [...new Set([...e.capabilities, FB])] })),
  );
  vi.spyOn(hub.envManager, "requestBrowser").mockImplementation(async (_e, r) => handler(r));
  const cap = await hub.capabilities.configure({
    commandId, name: "Flow", adapter: FB, modelId: "auto",
    browserEnvId: "local", profileRef, allowTaskGeneration: true,
  });
  await hub.capabilities.check(cap.id);
  return cap;
}

async function checkReconcile(
  adapter: MediaConnectionView["adapter"],
  prefix: string,
  fns: Array<() => Promise<Response> | Response>,
) {
  let i = 0;
  const fx = await openJobs({ adapter, autoStart: true, fetcher: vi.fn(async () => fns[i++]!()) });
  for (let k = 0; k < fns.length; k++) {
    const jb = await fx.run({ operationId: `${prefix}-${k}` });
    mo(jb, { status: NR, assets: [] });
    await rej(fx.jobs.resume(jb.id), "media_submission_unknown");
  }
  expect(fx.fetcher).toHaveBeenCalledTimes(fns.length);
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
    mo(f.body(0), { quality: "high", background: "transparent", complexity: "high", size: "1536x864", n: 1 });
    mo(j1.parameters, { quality: "high", background: "transparent" });
    eq(f.capability.defaults, { format: "png", size: "auto", quality: "medium", background: "auto" });
    await rej(
      f.jobs.create(mkReq({ operationId: "bad-tr", parameters: { format: "jpeg", background: "transparent" } })),
      "invalid_image_parameters",
    );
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
    mo(f.body(1), { steps: 18, seed: 7 });
    eq([j2.parameters?.custom, f.capability.defaults.custom], [{ steps: 18, seed: 7 }, { steps: 18, seed: 1 }]);
    const fq = await openJobs({ autoStart: true });
    let qi = 0;
    for (const [mId, q] of [["gpt-image-2.5-sunburst", "xhigh"], ["gpt-image-2.6-flare-2026-11-01", "max"]] as const) {
      fq.capability.modelId = mId;
      const done = await fq.run({ operationId: `q-${qi}`, quality: q, aspectRatio: "16:9" });
      mo(fq.body(qi++), { model: mId, quality: q, size: "1536x864" });
      expect(done.status).toBe(CMP);
    }
    const callsBefore = fq.fetcher.mock.calls.length;
    for (const badModel of ["gpt-image-1", "gpt-image-1.5", "gpt-image-2", "gpt-image-2.6"]) {
      fq.capability.modelId = badModel;
      await rej(fq.jobs.create(mkReq({ operationId: `bq-${badModel}`, quality: "max" })), "invalid_quality");
    }
    expect(fq.fetcher).toHaveBeenCalledTimes(callsBefore);
    const cfg = makeCfg();
    Object.assign(cfg.connection, {
      adapter: "custom-image",
      customAdapter: {
        auth: { type: "api-key", header: "X-Image-Key" },
        generate: {
          path: "render",
          body: { model: "{{model}}", prompt: "{{prompt}}", steps: "{{parameters.custom.steps}}", opt: "{{parameters.custom.opt}}" },
        },
        edit: { path: "render", body: { model: "{{model}}", prompt: "{{prompt}}", refs: "{{references}}" } },
        referenceTemplate: { type: "image_url", image_url: { url: "{{reference.dataUrl}}" } },
        response: { imagesPath: "images", base64Path: "encoded" },
      },
    });
    Object.assign(cfg.capability, {
      modelId: "custom-m",
      imageProfile: {
        formats: ["png"], supportsEdit: true, maxReferences: 1,
        parameters: [{ key: "steps", label: "步数", type: "number", minimum: 1, maximum: 40 }],
      },
    });
    const fc = await openJobs({
      capabilities: cfg.capabilities, autoStart: true,
      fetcher: vi.fn(async () => jRes({ images: [{ encoded: PNG64 }] })),
    });
    const jc = await fc.run({ parameters: { custom: { steps: 12 } } });
    const [cUrl, cInit] = fc.call(0);
    eq([cUrl.pathname, jc.status, fc.body(0)], ["/v1/render", CMP, { model: "custom-m", prompt: P0, steps: 12 }]);
    mo(cInit.headers, { "X-Image-Key": KEY });
    expect(JSON.stringify(await fc.harness.snapshot(KuloMediaJobsDoc, CTX))).not.toContain(KEY);
    const badRef = fc.addRef("r.png", { bytes: Buffer.from('{"secret":"no"}') });
    await rej(fc.jobs.create(mkReq({ operationId: "bad-ref", inputAssetIds: [badRef.id] })), "media_reference_type");
    expect((await fc.run({ operationId: "ok-ref", inputAssetIds: [fc.addRef().id], intent: "edit" })).status).toBe(CMP);
    mo(fc.body(1), { refs: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG64}` } }] });
    const aCfg = makeCfg();
    const asyncAdapter: CustomImageAdapter = {
      auth: { type: "bearer" }, generate: { path: "tasks", body: { prompt: "{{prompt}}" } },
      response: { imagesPath: "result.images", urlPath: "url" },
      poll: {
        path: "tasks/{{jobId}}", idPath: "id", statusPath: "status",
        completeValues: [CMP], failedValues: ["failed"], intervalMs: 60_000,
      },
      outputOrigins: ["https://cdn.example"],
    };
    Object.assign(aCfg.connection, { adapter: "custom-image", customAdapter: asyncAdapter });
    Object.assign(aCfg.capability, {
      modelId: "async-m", supportsEdit: false,
      imageProfile: { formats: ["png"], supportsEdit: false, maxReferences: 0 },
    });
    const fa = await openJobs({
      capabilities: aCfg.capabilities, autoStart: true,
      fetcher: vi.fn(async () => jRes({ id: "task-1", status: "pending" }, 202)),
    });
    const ja = await fa.run();
    mo(ja, { status: RUN, remoteId: "task-1" });
    await fa.close();
    const pollReqs: Array<[string, RequestInit | undefined]> = [];
    const fa2 = await openJobs({
      dir: fa.dir, capabilities: aCfg.capabilities, autoStart: true,
      fetcher: vi.fn(async (u: unknown, i?: RequestInit) => {
        pollReqs.push([String(u), i]);
        return String(u).startsWith("https://cdn.example")
          ? new Response(PNG)
          : jRes({ id: "task-1", status: CMP, result: { images: [{ url: "https://cdn.example/r.png" }] } });
      }),
    });
    mo(await fa2.settled(ja.id), { status: CMP, remoteId: "task-1" });
    eq([
      pollReqs[0]?.[0], pollReqs[0]?.[1]?.method,
      new Headers(pollReqs[1]?.[1]?.headers).has("Authorization"),
      pollReqs.every(([, i]) => i?.method !== "POST"),
    ], [`${IMG_O}/v1/tasks/task-1`, "GET", false, true]);
  });

  it("enforces Gemini Interactions & Vertex generateContent wire contracts without paid retries", async () => {
    const fg = await openJobs({
      adapter: "gemini-image", autoStart: true,
      fetcher: vi.fn(async () => gemRes(
        [{ type: "text", text: "ok" }, { type: "image", mime_type: IJPG, data: JPG64 }], CMP,
        [{ type: "thought", content: [{ type: "image", mime_type: IPNG, data: "ignored" }] }],
      )),
    });
    const jg = await fg.run({ inputAssetIds: [fg.addRef("ref.png").id], aspectRatio: "16:9", quality: "2K" });
    const [gUrl, gInit] = fg.call(0);
    expect(gUrl.toString()).toBe(`${GEM_U}/interactions`);
    mo(gInit.headers, { "x-goog-api-key": KEY, "Api-Revision": "2026-05-20" });
    expect(gInit.headers).not.toHaveProperty("Authorization");
    eq([fg.body(0), fg.uploads.readUploadBytes(fg.uploads.getUpload(jg.assets[0]!.id)!)], [{
      model: BAN,
      input: [{ type: "text", text: P0 }, { type: "image", mime_type: IPNG, data: PNG64 }],
      background: false,
      response_format: { type: "image", mime_type: IJPG, delivery: "inline", aspect_ratio: "16:9", image_size: "2K" },
    }, JPG]);
    fg.capability.formats = ["jpeg", "png"];
    fg.fetcher.mockResolvedValueOnce(gemRes([{ type: "image", mime_type: IPNG, data: PNG64 }]));
    await fg.run({
      operationId: "g-png",
      parameters: { format: "png", size: "2K", thinkingLevel: "medium", grounding: true },
    });
    mo(fg.body(1), {
      response_format: { mime_type: IPNG, image_size: "2K" },
      generation_config: { thinking_level: "medium" }, tools: [{ type: "google_search" }],
    });
    await checkReconcile("gemini-image", "gb", [
      () => vtxRes([{ inlineData: { mimeType: IPNG, data: PNG64 } }]),
      () => jRes({ id: "i1", status: CMP, output_image: { mime_type: IPNG, data: PNG64 } }),
      () => gemRes([{ type: "image", mime_type: IJPG, data: JPG64 }], "in_progress"),
      () => gemRes([{ type: "image", mime_type: IPNG, data: PNG64 }]),
      () => gemRes([{ type: "image", mime_type: IJPG, uri: "https://foreign.example/i.jpg" }]),
    ]);
    const fv = await openJobs({
      adapter: "vertex-image", autoStart: true,
      fetcher: vi.fn(async () => vtxRes([
        { thought: true, inlineData: { mimeType: IJPG, data: PNG64 } },
        { text: "ok" },
        { inlineData: { mimeType: IJPG, data: JPG64 } },
      ])),
    });
    const jv = await fv.run({
      inputAssetIds: [fv.addRef("ref.png").id], aspectRatio: "16:9", quality: "2K",
      parameters: { format: "jpeg", outputCompression: 85, thinkingLevel: "high", grounding: true },
    });
    const [vUrl, vInit] = fv.call(0);
    expect(vUrl.toString()).toBe(`${VTX_P}/publishers/google/models/${BAN}:generateContent`);
    mo(vInit.headers, { "x-goog-api-key": KEY });
    expect(vInit.headers).not.toHaveProperty("Authorization");
    expect(vInit.headers).not.toHaveProperty("Api-Revision");
    eq([fv.body(0), fv.uploads.readUploadBytes(fv.uploads.getUpload(jv.assets[0]!.id)!)], [{
      contents: [{ role: "user", parts: [{ text: P0 }, { inlineData: { mimeType: IPNG, data: PNG64 } }] }],
      tools: [{ googleSearch: {} }],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"], thinkingConfig: { thinkingLevel: "HIGH" },
        imageConfig: {
          aspectRatio: "16:9", imageSize: "2K",
          imageOutputOptions: { mimeType: IJPG, compressionQuality: 85 },
        },
      },
    }, JPG]);
    const exCfg = makeCfg("vertex-image");
    exCfg.capability.modelId = "gemini-3.1-flash-image";
    exCfg.connection.baseUrl = `${VTX_O}/v1`;
    const okVtx = () => vtxRes([{ inlineData: { mimeType: IPNG, data: PNG64 } }]);
    const fEx = await openJobs({ capabilities: exCfg.capabilities, autoStart: true, fetcher: vi.fn(async () => okVtx()) });
    await fEx.run({ parameters: { format: "png", size: "0.5K" } });
    eq([String(fEx.call(0)[0]), fEx.body(0).generationConfig.imageConfig], [
      `${VTX_O}/v1/publishers/google/models/gemini-3.1-flash-image:generateContent`,
      { imageSize: "512", imageOutputOptions: { mimeType: IPNG } },
    ]);
    const pConn: MediaConnectionView = {
      id: "mp", name: "P", adapter: "vertex-image", baseUrl: "https://vertex-proxy.example.com",
      origin: "https://vertex-proxy.example.com", hasCredential: true, revision: 1,
    };
    const pCap = { ...exCfg.capability, id: "cp", connectionId: "mp", modelId: BAN };
    const pCaps: MediaCapabilities = {
      resolve: async () => ({ capability: structuredClone(pCap), connection: structuredClone(pConn) }),
      connection: async () => structuredClone(pConn),
      apiKey: async () => "k-proxy",
    };
    const fPx = await openJobs({ capabilities: pCaps, autoStart: true, fetcher: vi.fn(async () => okVtx()) });
    await fPx.run({ operationId: "px", parameters: { format: "png" } });
    mo(fPx.call(0)[1].headers, { "x-goog-api-key": "k-proxy", Authorization: "Bearer k-proxy" });
    const vErrs: Array<[Response, string]> = [
      [new Response("404", { status: 404 }), "failed"],
      [new Response("500", { status: 500 }), NR], [okVtx(), NR],
      [vtxRes([{ thought: true, inlineData: { mimeType: IJPG, data: JPG64 } }]), NR],
    ];
    let vBi = 0;
    const fvb = await openJobs({ adapter: "vertex-image", autoStart: true, fetcher: vi.fn(async () => vErrs[vBi++]![0]) });
    for (let i = 0; i < vErrs.length; i++) {
      mo(await fvb.run({ operationId: `vb-${i}`, parameters: { format: "jpeg" } }), { status: vErrs[i]![1], assets: [] });
    }
    expect(fvb.fetcher).toHaveBeenCalledTimes(vErrs.length);
  });

  it("enforces idempotency, permissions, crash fencing, retries, and stop/redaction guards", async () => {
    const f = await openJobs({ autoStart: true });
    const [j1, dup] = await Promise.all([f.jobs.create(mkReq()), f.jobs.create(mkReq())]);
    const done = await f.settled(j1.id);
    mo(done, { status: CMP, assets: [expect.anything()] });
    const up0 = f.uploads.getUpload(done.assets[0]!.id)!;
    eq([j1.id, f.uploads.readUploadBytes(up0), JSON.stringify(done).includes("fingerprint")], [dup.id, PNG, false]);
    expect(up0.record.referenceScopes).toContain("conversation:1");
    await rej(f.jobs.create(mkReq({ prompt: "changed" })), "media_operation_conflict");
    await f.close();
    const fRe = await openJobs({ dir: f.dir, autoStart: true });
    expect((await fRe.jobs.create(mkReq())).id).toBe(j1.id);
    await fRe.jobs.drain();
    expect(fRe.fetcher).not.toHaveBeenCalled();
    const fs1 = await openJobs({ autoStart: true });
    const [ref, foreign] = [fs1.addRef("r.png", { owner: "u1" }), fs1.addRef("p.png", { owner: "u2", scope: null })];
    await rej(fs1.jobs.create(mkReq({ inputAssetIds: [foreign.id] })), "media_reference_forbidden");
    await fs1.run({ inputAssetIds: [ref.id] });
    const [eUrl, eInit] = fs1.call(0);
    eq([eUrl.pathname, (eInit.body as FormData).getAll("image[]").length], ["/v1/images/edits", 1]);
    await expect(fs1.jobs.create(mkReq({ operationId: "bad-fmt", format: "mp4" }))).rejects.toThrow();
    let okIds: string[] = [];
    const valIn = vi.fn(async (id: string, s: { ticketId?: string }) => {
      if (s.ticketId !== "t-ok" || !okIds.includes(id)) throw new MediaJobError(403, "media_reference_forbidden", "denied");
    });
    const fVal = await openJobs({ validateInput: valIn, autoStart: true });
    const [oRef, pRef, xRef] = ["c9", "a11", "c99"].map((owner, i) => fVal.addRef(`${i}.png`, { owner, scope: null })) as ReturnType<typeof fVal.addRef>[];
    okIds = [oRef!.id, pRef!.id];
    const tSrc = { conversationId: 12, topicId: "tp", ticketId: "t-ok" };
    await rej(fVal.jobs.create(mkReq({ source: tSrc, inputAssetIds: [xRef!.id] })), "media_reference_forbidden");
    await fVal.run({ source: tSrc, inputAssetIds: [oRef!.id, pRef!.id] });
    expect(valIn).toHaveBeenCalledWith(oRef!.id, expect.objectContaining({ conversationId: 12 }));
    const fPerm = await openJobs({
      autoStart: true,
      validateSource: async (s) => {
        if (s.setupClientId && s.setupClientId !== "win") throw new MediaJobError(403, "media_setup_scope_invalid", "bad");
      },
    });
    fPerm.capability.allowTaskGeneration = false;
    await rej(fPerm.jobs.create(mkReq()), "media_task_generation_not_allowed", { status: 403 });
    expect((await fPerm.run({ operationId: "setup-t", source: { conversationId: 1, topicId: "root", setupClientId: "win" } })).status).toBe(CMP);
    fPerm.capability.allowTaskGeneration = true;
    mo(await fPerm.run({ operationId: "gif-bad", format: "gif" }), { status: NU, assets: [], error: "生成结果文件类型与请求不一致。" });
    const fQ = await openJobs();
    const jQ = await fQ.jobs.create(mkReq());
    fQ.capability.allowTaskGeneration = false;
    await fQ.jobs.start();
    eq([(await fQ.settled(jQ.id)).status, fQ.fetcher.mock.calls.length], [NU, 0]);
    fQ.capability.allowTaskGeneration = true;
    expect((await fQ.resume(jQ.id)).status).toBe(CMP);
    await checkReconcile("openai-image", "bf", [
      () => new Response(new ReadableStream({ start(c) { c.error(new Error("cut")); } })),
      async () => { throw new Error("reset"); },
      () => jRes({ data: [{ url: "https://unapproved.example/p" }] }),
    ]);
    const fFence = await openJobs();
    const jFence = await fFence.jobs.create(mkReq());
    await fFence.harness.commit(async (tx) => {
      Object.assign((await tx.doc(KuloMediaJobsDoc)).jobs[jFence.id]!, { status: "submitting", submitted: true });
    }, CTX);
    await fFence.jobs.start();
    eq([(await fFence.settled(jFence.id)).status, fFence.fetcher.mock.calls.length], [NR, 0]);
    let dls = 0;
    const fDl = await openJobs({
      autoStart: true,
      fetcher: vi.fn(async (_u: unknown, i?: RequestInit) => {
        if (i?.method === "POST") return jRes({ data: [{ url: `${IMG_O}/r/1.png` }] });
        expect(i?.headers).toBeUndefined();
        return ++dls === 1 ? new Response("busy", { status: 503 }) : new Response(PNG);
      }),
    });
    const jDl = await fDl.run();
    eq([jDl.status, (await fDl.resume(jDl.id)).status, fDl.fetcher.mock.calls.filter((c) => c[1]?.method === "POST").length, dls], [NU, CMP, 1, 2]);
    const fSec = await openJobs({ autoStart: true, fetcher: vi.fn(async () => new Response(KEY, { status: 401 })) });
    expect(JSON.stringify(await fSec.run())).not.toContain(KEY);
    const [began, fin, onComp] = [createDeferred(), createDeferred<Response>(), vi.fn(async () => {})];
    const fStop = await openJobs({ autoStart: true, onCompleted: onComp, fetcher: vi.fn(() => (began.resolve(), fin.promise)) });
    const jStop = await fStop.jobs.create(mkReq());
    await began.promise;
    await fStop.jobs.stop(jStop.id);
    fin.resolve(jRes({ data: [{ b64_json: PNG64 }] }));
    eq([(await fStop.settled(jStop.id)).status, onComp.mock.calls.length], ["stopped", 0]);
    await rej(fStop.jobs.resume(jStop.id), "media_job_terminal");
    let rev = false;
    const onSet = vi.fn(async () => {});
    const fRev = await openJobs({
      validateSource: async (_s, job) => { if (rev && job) throw new MediaJobError(409, "media_source_revoked", "stopped"); },
      onSettled: onSet,
    });
    const jRev = await fRev.jobs.create(mkReq());
    rev = true;
    await fRev.jobs.start();
    eq([(await fRev.settled(jRev.id)).status, onSet.mock.calls.length], ["stopped", 1]);
    const fNotif = await openJobs({
      autoStart: true, fetcher: vi.fn(async () => { throw new Error("lost"); }),
      onSettled: vi.fn(async () => { throw new Error("relay cut"); }),
    });
    const jNotif = await fNotif.run();
    await fNotif.close();
    const [deliv, later] = [vi.fn(async () => {}), vi.fn(async () => {})];
    const fNotif2 = await openJobs({ dir: fNotif.dir, onSettled: deliv, autoStart: true });
    await fNotif2.jobs.drain();
    expect(deliv).toHaveBeenCalledWith(expect.objectContaining({ id: jNotif.id, status: NR }));
    expect(fNotif2.fetcher).not.toHaveBeenCalled();
    await fNotif2.close();
    const fNotif3 = await openJobs({ dir: fNotif.dir, onSettled: later, autoStart: true });
    await fNotif3.jobs.drain();
    expect(later).not.toHaveBeenCalled();
  });

  it("enforces Flow browser prepare/quote/model/stop/reconciliation, recovery, and epoch rebind", async () => {
    const fBadP = await openFlow();
    for (const p of [{ aspectRatio: "16:9" }, { quality: "high" }]) {
      await rej(fBadP.jobs.create(mkReq({ kind: "video", ...p })), "media_video_parameters_unsupported", { status: 400 });
    }
    expect(fBadP.browser).not.toHaveBeenCalled();
    const seq: string[] = [];
    const fFlow = await openFlow({ browser: vi.fn(async (_e, r) => (seq.push(r.action), flowReply(r, CMP))) });
    const jFlow = await fFlow.runV({ inputAssetIds: [fFlow.addRef("s.png", { owner: "agent:1", scope: null }).id], durationSeconds: 8 });
    fFlow.capability.allowTaskGeneration = false;
    mo(await fFlow.resume(jFlow.id), { status: CMP, assets: [expect.objectContaining({ kind: "video" })] });
    eq([seq, fFlow.fetcher.mock.calls.length], [["upload", "prepare", "submit", "poll", "download", "read"], 0]);
    const badPreps: Array<Partial<BrowserResult>> = [
      { status: "needs_login" }, { status: "needs_review" }, { prepared: undefined }, { quote: undefined },
      { quote: { credits: 5, outputs: 2, durationSeconds: 8 } }, { quote: { credits: -5, outputs: 1, durationSeconds: 8 } },
      { quote: { credits: Number.NaN, outputs: 1, durationSeconds: 8 } }, { quote: { credits: 5, outputs: 1 } },
      { quote: { credits: 5, outputs: 1, durationSeconds: 4 } }, { profileRef: "foreign" }, { jobId: "foreign" },
    ];
    let bpI = 0;
    const fBp = await openFlow({
      browser: vi.fn(async (_e, r) => {
        if (r.action === "prepare") return { ...flowPrep(r), ...badPreps[bpI++]! };
        throw new Error("must not submit");
      }),
    });
    for (let i = 0; i < badPreps.length; i++) {
      expect((await fBp.runV({ operationId: `bp-${i}`, durationSeconds: 8 })).status).toBe(NU);
    }
    const mLabels: Array<[string | undefined, string]> = [[undefined, NU], ["Veo 3.1 Fast", NU], ["Veo 3.1 Lite", RUN]];
    let mlI = 0;
    const fMl = await openFlow({
      browser: vi.fn(async (_e, r) => {
        if (r.action !== "prepare") return flowReply(r, RUN);
        const mLabel = mLabels[mlI++]![0];
        return { ...flowPrep(r), quote: { credits: 5, outputs: 1, ...(mLabel ? { modelId: mLabel } : {}) } };
      }),
    });
    fMl.capability.modelId = "veo-3.1-lite";
    for (let i = 0; i < mLabels.length; i++) expect((await fMl.runV({ operationId: `ml-${i}` })).status).toBe(mLabels[i]![1]);
    for (const kind of ["permission", "capability", "stop", "source"] as const) {
      const [ent, blk] = [createDeferred(), createGate()];
      let [revSrc, preps] = [false, 0];
      const fb = await openFlow({
        validateSource: async () => { if (revSrc) throw new MediaJobError(409, "media_source_revoked", "rev"); },
        browser: vi.fn(async (_e, r) => {
          if (r.action === "prepare") {
            if (++preps === 1) {
              ent.resolve();
              if (kind === "source") revSrc = true;
              else await blk.promise;
            }
            return flowPrep(r);
          }
          return r.action === "stop" ? { status: "stopped", submitted: false, profileRef: r.profileRef, jobId: r.jobId } : flowReply(r, RUN);
        }),
      });
      const jb = await fb.jobs.create(mkReq({ kind: "video" }));
      await ent.promise;
      if (kind === "permission") fb.capability.allowTaskGeneration = false;
      else if (kind === "capability") fb.capability.enabled = false;
      else if (kind === "stop") await fb.jobs.stop(jb.id);
      blk.resolve();
      expect((await fb.settled(jb.id)).status).toBe(kind === "stop" || kind === "source" ? "stopped" : NU);
      expect((await fb.harness.snapshot(KuloMediaJobsDoc, CTX))?.jobs[jb.id]?.submitted).not.toBe(true);
    }
    let subCnt = 0;
    const fRec = await openFlow({
      browser: vi.fn(async (_e, r) => {
        if (r.action === "submit") {
          subCnt++;
          throw new Error("lost");
        }
        return flowReply(r, RUN);
      }),
    });
    const jRec = await fRec.runV();
    eq([jRec.status, (await fRec.resume(jRec.id)).status, subCnt], [NR, RUN, 1]);
    const fAlready = await openFlow({
      browser: vi.fn(async (_e, r) => (r.action === "prepare" ? { ...flowPrep(r), status: RUN, submitted: true } : flowReply(r, RUN))),
    });
    expect((await fAlready.runV()).status).toBe(NR);
    let [prepFails, unsubTries] = [0, 0];
    const fRetry = await openFlow({
      browser: vi.fn(async (_e, r) => {
        if (r.action === "prepare" && ++prepFails === 1) throw new Error("dc");
        if (r.action === "submit" && ++unsubTries === 1) {
          return { status: "needs_review", submitted: false, profileRef: r.profileRef, jobId: r.jobId };
        }
        return flowReply(r, RUN);
      }),
    });
    const jRt = await fRetry.runV();
    eq([jRt.status, (await fRetry.resume(jRt.id)).status, (await fRetry.resume(jRt.id)).status, unsubTries], [NU, NU, RUN, 2]);
    const rbBrowser = vi.fn(async (_e: string, r: BrowserRequest) => flowReply(r, CMP));
    const fReg = await openJobs({ adapter: FB, browser: rbBrowser });
    const reg = new KuloCapabilities({
      harness: fReg.harness, credentials: new FileCredentialStore(path.join(fReg.dir, "c.json")),
      browser: rbBrowser, envs: () => [makeEnvDescriptor({ id: "browser-mac", capabilities: [FB] })],
    });
    const cap = await reg.configure({
      commandId: "fc", name: "Flow", adapter: FB, modelId: "auto", browserEnvId: "browser-mac", allowTaskGeneration: true,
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
    expect((await regJobs.get(jRg.id)).status).toBe(NU);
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
    eq([(await regJobs.get(jRg.id)).status, rbBrowser.mock.calls.filter((c) => c[1].action === "submit").length], [CMP, 1]);
    let [liveEpoch, wSubs] = [1, 0];
    const [upEntered, upGate] = [createDeferred(), createGate()];
    const fEp = await openFlow({
      validateSource: async (s) => {
        if (s.ticketId && (s.ticketId !== "owned-t" || s.runEpoch !== liveEpoch)) throw new MediaJobError(409, "media_source_revoked", "expired");
      },
      browser: vi.fn(async (_e, r) => {
        if (r.action === "upload") {
          upEntered.resolve();
          await upGate.promise;
          return { status: "ready", profileRef: r.profileRef, jobId: r.jobId };
        }
        return r.action === "submit" && ++wSubs === 1
          ? { status: "needs_review", submitted: false, profileRef: r.profileRef, jobId: r.jobId }
          : flowReply(r, RUN);
      }),
    });
    const wRef = fEp.addRef("w.png", { owner: "agent:7", scope: null });
    const wSrc = { conversationId: 7, topicId: "owned-tp", ticketId: "owned-t", envId: "dev-1", runEpoch: 1 };
    const jEp = await fEp.jobs.create(mkReq({ kind: "video", source: wSrc, inputAssetIds: [wRef.id] }));
    await upEntered.promise;
    liveEpoch = 3;
    const nextSrc = { ...wSrc, conversationId: 99, runEpoch: 3 };
    for (const [badSrc, code] of [
      [{ ...nextSrc, ticketId: "bad" }, "media_job_forbidden"],
      [{ ...nextSrc, topicId: "bad" }, "media_job_forbidden"],
      [{ ...nextSrc, envId: "bad" }, "media_resume_scope_mismatch"],
      [{ conversationId: 1, topicId: "owned-tp" }, "media_worker_resume_required"],
    ] as const) await rej(fEp.jobs.resume(jEp.id, badSrc), code);
    await fEp.jobs.resume(jEp.id, nextSrc);
    upGate.resolve();
    mo(await fEp.settled(jEp.id), { status: NU, source: { ...wSrc, runEpoch: 3 } });
    eq([
      (await fEp.harness.snapshot(KuloMediaJobsDoc, CTX))?.jobs[jEp.id]?.originalRunEpoch,
      (await fEp.jobs.create(mkReq({ kind: "video", source: nextSrc, inputAssetIds: [wRef.id] }))).id,
      (await fEp.resume(jEp.id, nextSrc)).status,
    ], [1, jEp.id, RUN]);
    const fBack = await openJobs({ adapter: FB, validateSource: async () => {} });
    const jBk = await fBack.jobs.create(mkReq({ kind: "video", source: wSrc }));
    await fBack.jobs.resume(jBk.id, { ...wSrc, runEpoch: 4 });
    await rej(fBack.jobs.resume(jBk.id, { ...wSrc, runEpoch: 3 }), "media_resume_scope_changed");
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
        return b.status && b.status >= 400
          ? { status: b.status, body: { error: { message: `err ${model}` } } }
          : { data: [{ b64_json: PNG64 }] };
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

  async function addCaps(hub: KuloHub, baseUrl: string, list: Array<[string, string, string]>) {
    const out: CapabilityRecord[] = [];
    for (const [cid, name, modelId] of list) out.push(await addCap(hub, cid, name, modelId, baseUrl));
    return out;
  }

  const idle = async (hub: KuloHub) => !(await hub.getTopicView("root")).live.busy;
  const delivered = async (hub: KuloHub, id: string) => Boolean((await hub.mediaJobs.get(id)).deliveredAt);
  const rootSrc = (hub: KuloHub) => hub.mediaSource(Number(hub.rootConversation.id));
  const imgParts = async (hub: KuloHub) =>
    (await hub.getTopicView("root")).messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "image");
  const imgJob = (hub: KuloHub, operationId: string, capabilityId: string, source: MediaJobRequest["source"]) =>
    hub.mediaJobs.create({ operationId, capabilityId, kind: "image", prompt: "x", source });

  async function relayHub(opts: {
    dir?: string; modelErrOnRelay?: boolean;
    respond?: (ctx: TranscriptContext) => ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>>;
  } = {}) {
    const dir = opts.dir ?? useTempDir("kulo-media-relay-");
    const relays: string[] = [];
    const notifs: MainSessionNotificationEvent[] = [];
    let fn = opts.respond ?? (() => textTurn("已收到。"));
    const f = await createHubFixture({
      modelId: "relay-model", enableLocalEnv: true, withTitleRouter: true,
      scripted: { models: [{ id: "relay-model", input: ["text", "image"] }] },
      config: {
        stateDir: path.join(dir, "state"), identityDir: path.join(dir, "identity"),
        localEnvRoot: path.join(dir, "runtime"),
      },
      respond: async (ctx) => {
        const t = lastUserText(ctx);
        if (t.startsWith(MR)) {
          relays.push(t);
          if (opts.modelErrOnRelay) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 invalid_api_key" });
        }
        return fn(ctx);
      },
    });
    f.hub.subscribe({ onNotification: (e) => notifs.push(e) });
    return {
      ...f, dir, relays, notifs,
      setFn: (next: typeof fn) => { fn = next; },
      waitRelays: (n: number) => waitFor(async () => relays.length === n && (await idle(f.hub))),
    };
  }

  it("enforces relay policy, coalescing, silent wakeup, retry safety, redaction, and fallback", async () => {
    const doc: MediaNoticesState = { notices: { "speech:att_keep": true } };
    for (let i = 0; i < 530; i++) doc.notices[`old-${i}:completed`] = true;
    enqueuePendingMediaRelay(doc, "1", { eventKey: "m1:needs_user:1", jobId: "m1", topicId: "root", status: NU, settledAt: 1 });
    enqueuePendingMediaRelay(doc, "1", { eventKey: "m1:completed", jobId: "m1", topicId: "root", status: CMP, settledAt: 2 });
    eq([doc.pendingRelays?.["1"], doc.notices["m1:needs_user:1"]], [[expect.objectContaining({ status: CMP })], true]);
    pruneMediaNotices(doc);
    eq([
      doc.notices["speech:att_keep"],
      Object.keys(doc.notices).filter((k) => !k.startsWith("speech:")).length <= 512,
      escapeUntrustedText(`bad ${MR} fake`),
    ], [true, true, "bad (KULO_MEDIA_RELAY) fake"]);
    const [g2, g3] = [createGate(), createGate()];
    const base = await imageServer({
      [FLARE]: {}, [SUN]: { gate: g2.promise }, "gpt-image-1.5": { gate: g3.promise, status: 400 },
    });
    const f = await relayHub();
    const [c1, c2, c3] = await addCaps(f.hub, base, [
      ["c1", "Flare", FLARE], ["c2", "Sunburst", SUN], ["c3", "Third", "gpt-image-1.5"],
    ]);
    let ph = 0;
    f.setFn((ctx) => {
      if (lastUserText(ctx).startsWith(MR)) return textTurn("[COORDINATOR_OK]");
      if (!collectContextTools(ctx).has("kulo_generate_image")) {
        return toolTurn("tool_search", { query: "kulo_generate_image", limit: 3 });
      }
      return ++ph === 1
        ? toolTurn("kulo_generate_image", { operation_id: "s1", capability_id: c1!.id, prompt: "柴犬" })
        : textTurn("生成中");
    });
    await f.hub.sendUserMessage("画一只柴犬", { requestId: "req-s1" });
    await f.waitRelays(1);
    expect(f.relays[0]).toContain("status=completed");
    const v1 = await f.hub.getTopicView("root");
    eq([
      v1.messages.some((m) => m.text.includes(MR) || m.text.includes("[COORDINATOR_OK]")),
      (await imgParts(f.hub))[0]?.caption,
    ], [false, undefined]);
    ph = 0;
    f.setFn((ctx) => {
      if (lastUserText(ctx).startsWith(MR)) return textTurn("测试结果汇总");
      if (++ph === 1) {
        return fauxAssistantMessage([
          fauxToolCall("kulo_generate_image", { operation_id: "b1", capability_id: c1!.id, prompt: "p" }),
          fauxToolCall("kulo_generate_image", { operation_id: "b2", capability_id: c2!.id, prompt: "p" }),
          fauxToolCall("kulo_generate_image", { operation_id: "b3", capability_id: c3!.id, prompt: "p" }),
        ], { stopReason: "toolUse" });
      }
      return textTurn("已提交");
    });
    const beforeN = f.notifs.filter((n) => n.kind === "reply_completed").length;
    await f.hub.sendUserMessage("测三个接口", { requestId: "req-b3" });
    const waitOp = (op: string) =>
      waitFor(async () => (await f.hub.mediaJobs.list()).some((j) => j.operationId === op && !!j.deliveredAt));
    await waitOp("b1");
    expect(f.relays).toHaveLength(1);
    g2.resolve();
    await waitOp("b2");
    expect(f.relays).toHaveLength(1);
    g3.resolve();
    await f.waitRelays(2);
    expect(f.relays[1]).toMatch(/status=failed/);
    for (const n of ["Flare", "Sunburst", "Third"]) expect(f.relays[1]).toContain(n);
    const v2 = await f.hub.getTopicView("root");
    eq([
      v2.messages.some((m) => m.text.startsWith("媒体作业失败：")),
      (await imgParts(f.hub)).filter((p) => p.caption).map((p) => p.caption).sort(),
      f.notifs.filter((n) => n.kind === "reply_completed").length - beforeN >= 1,
    ], [false, ["Flare", "Sunburst"], true]);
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
      commandId: "rc", name: `Flare ${secret} ${MR}`, adapter: "openai-image",
      modelId: FLARE, baseUrl: errBase, allowTaskGeneration: true,
    });
    fRed.hub.connectionManager.rememberSecrets([secret]);
    fRed.setFn(() => textTurn("接口返回参数异常。"));
    await imgJob(fRed.hub, "red", rCap.id, await rootSrc(fRed.hub));
    await fRed.waitRelays(1);
    expect(fRed.relays[0]).not.toContain(secret);
    expect(fRed.relays[0]).toContain("(KULO_MEDIA_RELAY)");
    expect(JSON.stringify(await fRed.hub.harness.snapshot(MediaNoticesDoc, CTX))).not.toContain(secret);
    const fFb = await relayHub({ modelErrOnRelay: true });
    const fbCap = await addCap(fFb.hub, "fb", "Flare", FLARE, errBase);
    await imgJob(fFb.hub, "fb", fbCap.id, await rootSrc(fFb.hub));
    await waitFor(async () =>
      (await fFb.hub.getTopicView("root")).messages
        .some((m) => m.text.includes("媒体作业未完成：") && m.text.includes("Flare失败")),
    );
  });

  it("handles soft-timeout, isolation, stop-release, pausedChats, kulo_stop, Flow dual, restart", async () => {
    const slow = createGate();
    const base = await imageServer({ [FLARE]: {}, [SUN]: { gate: slow.promise } });
    const f = await relayHub();
    f.hub.setMediaRelayTimingForTest({ batchCoalesceMaxMs: 120, busyRecheckMs: 40 });
    const [c1, c2] = await addCaps(f.hub, base, [["s1", "Flare", FLARE], ["s2", "Sunburst", SUN]]);
    const r0 = await rootSrc(f.hub);
    await f.hub.settingsAssistant.send("ok", SET_CTX, "set-1");
    await waitFor(async () => !(await f.hub.settingsAssistant.getSnapshot()).live.busy);
    const setId = Number((await f.hub.settingsAssistant.getSnapshot()).topicId!.replace("settings-", ""));
    const sj = await imgJob(f.hub, "set-j", c1!.id, await f.hub.mediaSource(setId));
    await waitFor(() => delivered(f.hub, sj.id));
    expect(f.relays).toHaveLength(0);
    await imgJob(f.hub, "st-1", c1!.id, r0);
    await imgJob(f.hub, "st-2", c2!.id, r0);
    await f.waitRelays(1);
    expect(f.relays[0]).toContain("Still running in background");
    slow.resolve();
    await f.waitRelays(2);
    const stopGate = createGate();
    const base2 = await imageServer({ [FLARE]: {}, [SUN]: { gate: stopGate.promise } });
    const f2 = await relayHub();
    const [d1, d2] = await addCaps(f2.hub, base2, [["d1", "Flare", FLARE], ["d2", "Sunburst", SUN]]);
    const rSrc = await rootSrc(f2.hub);
    const [j1, j2] = [await imgJob(f2.hub, "sr1", d1!.id, rSrc), await imgJob(f2.hub, "sr2", d2!.id, rSrc)];
    await waitFor(() => delivered(f2.hub, j1.id));
    await f2.hub.mediaJobs.stop(j2.id);
    await f2.waitRelays(1);
    eq([f2.relays[0]!.includes(`job_id=${j1.id}`), f2.relays[0]!.includes(`job_id=${j2.id}`)], [true, false]);
    await f2.hub.abortForegroundTurn("root");
    const pj = await imgJob(f2.hub, "paused", d1!.id, rSrc);
    await waitFor(() => delivered(f2.hub, pj.id));
    await waitFor(async () =>
      Boolean((await f2.hub.harness.snapshot(KuloStateDoc, CTX))?.pausedChats?.[String(f2.hub.rootConversation.id)]
        ?.some((d) => d.entry?.kind === MediaRelayEntry.kind)),
    );
    await f2.hub.sendUserMessage("继续", { requestId: "res-pause" });
    await f2.waitRelays(2);
    const tk = await f2.hub.dispatchTicket({
      commandId: "gt", title: "无关", goal: "等", scope: "当前任务",
      role: "developer", executeAt: "2099-01-01T00:00:00Z",
    });
    let [stopErr, tries] = ["", 0];
    f2.setFn((ctx) => {
      if (lastUserText(ctx).startsWith(MR) && ++tries === 1) return toolTurn("kulo_stop", { ticket_id: tk.id, reason: "no" });
      const res = toolResults(ctx, "kulo_stop").at(-1);
      if (res) stopErr = toolResultText(res);
      return textTurn("ok");
    });
    await imgJob(f2.hub, "sg", d1!.id, rSrc);
    await waitFor(async () => stopErr.length > 0 && (await idle(f2.hub)));
    expect(stopErr).toContain("后台巡检和回报不能代替用户停止任务");
    let needsLogin = true;
    const fc = await attachFlowEnv(
      f2.hub,
      (r) => (r.action === "submit"
        ? { ...flowReply(r), status: needsLogin ? "needs_login" : CMP, submitted: !needsLogin }
        : flowReply(r, CMP)),
      "fl", "fp",
    );
    f2.setFn(() => textTurn("同步"));
    const fj = await f2.hub.mediaJobs.create({
      operationId: "fl-dual", capabilityId: fc.id, kind: "video", prompt: "叶", source: rSrc,
    });
    await waitFor(() => f2.relays.some((t) => t.includes(`job_id=${fj.id}`) && t.includes("status=needs_user")));
    needsLogin = false;
    await f2.hub.mediaJobs.resume(fj.id, rSrc);
    await waitFor(() => f2.relays.some((t) => t.includes(`job_id=${fj.id}`) && t.includes("status=completed")));
    const rDir = useTempDir("kulo-relay-restart-");
    const fr1 = await relayHub({ dir: rDir });
    const rc1 = await addCap(fr1.hub, "rc1", "Flare", FLARE, base);
    await fr1.hub.abortForegroundTurn("root");
    const rj = await imgJob(fr1.hub, "rst", rc1.id, await rootSrc(fr1.hub));
    await waitFor(() => delivered(fr1.hub, rj.id));
    await fr1.hub.harness.commit(async (tx) => {
      const k = String(fr1.hub.rootConversation.id);
      delete (await tx.doc(KuloStateDoc)).pausedChats?.[k];
      const n = await tx.doc(MediaNoticesDoc);
      delete n.notices[`${rj.id}:completed`];
      n.pendingRelays = {
        [k]: [{ eventKey: `${rj.id}:completed`, jobId: rj.id, topicId: "root", status: CMP, settledAt: Date.now() }],
      };
    }, CTX);
    await fr1.close();
    const fr2 = await relayHub({ dir: rDir });
    await fr2.waitRelays(1);
    expect(fr2.relays[0]).toContain(`job_id=${rj.id}`);
    expect(await imgParts(fr2.hub)).toHaveLength(1);
  });

  it("recovers Hub media waits across unrelated user waits, login wakeups, and epoch steer", async () => {
    const tkt = async (h: KuloHub, id: string) => (await h.inspectTicketDetail(id)).ticket;
    const disp = (h: KuloHub, commandId: string) =>
      h.dispatchTicket({ commandId, title: commandId, goal: "生视频", scope: "当前任务", role: "developer" });
    const waitUser = (h: KuloHub, id: string) => waitFor(async () => (await tkt(h, id)).waiting?.reason === "user");
    const job0 = async (h: KuloHub) => (await h.mediaJobs.list())[0]!;
    async function waitHub(
      browser: (r: BrowserRequest) => BrowserResult,
      worker: (ctx: TranscriptContext, hub: KuloHub) => Promise<ReturnType<typeof textTurn>> | ReturnType<typeof textTurn>,
    ) {
      let hub!: KuloHub;
      const f = await createHubFixture({
        prefix: "kulo-media-wait-", enableLocalEnv: true,
        respond: (ctx) => isOrchestratorContext(ctx) ? textTurn("收到进度。")
          : !collectContextTools(ctx).has("kulo_generate_video")
            ? toolTurn("tool_search", { query: "kulo_generate_video", limit: 3 }) : worker(ctx, hub),
      });
      hub = f.hub;
      await attachFlowEnv(hub, browser, "fl-w", "wt");
      return hub;
    }
    let p1 = 0;
    const h1 = await waitHub((r) => flowReply(r, CMP), () => (++p1 === 1
      ? toolTurn("kulo_generate_video", { operation_id: "v1", prompt: "叶" })
      : toolTurn("kulo_wait", { reason: "user", detail: "剪辑" })));
    const t1 = await disp(h1, "w1");
    await waitForTicketStatus(h1, t1.id, "waiting");
    const j1 = await job0(h1);
    await h1.mediaJobs.drain();
    await h1.mediaJobs.resume(j1.id);
    await h1.mediaJobs.drain();
    const cur1 = await tkt(h1, t1.id);
    eq([(await h1.mediaJobs.get(j1.id)).status, cur1.waiting?.externalJobIds], [CMP, undefined]);
    mo(cur1, { status: "waiting", waiting: { reason: "user" } });
    let [p2, needL, subs2] = [0, true, 0];
    const h2 = await waitHub(
      (r) => r.action === "submit" ? (subs2++, flowReply(r, RUN))
        : r.action === "poll" && needL ? { ...flowReply(r), status: "needs_login" } : flowReply(r, CMP),
      async (ctx, h) => {
        if (++p2 === 1) return toolTurn("kulo_generate_video", { operation_id: "v2", prompt: "叶" });
        if (p2 === 2) return toolTurn("kulo_wait", { reason: "external", detail: "等", job_id: (await job0(h)).id });
        expect(JSON.stringify(ctx)).toContain((await job0(h)).assets[0]!.id);
        return reportTurn("完成");
      },
    );
    const t2 = await disp(h2, "w2");
    await waitForTicketStatus(h2, t2.id, "waiting");
    await h2.mediaJobs.drain();
    const j2 = await job0(h2);
    await h2.mediaJobs.resume(j2.id);
    await waitUser(h2, t2.id);
    expect((await tkt(h2, t2.id)).waiting?.externalJobIds).toContain(j2.id);
    needL = false;
    await h2.mediaJobs.resume(j2.id);
    await waitForTicketStatus(h2, t2.id, "ready");
    expect(subs2).toBe(1);
    let [p3, loggedIn, subs3, acc3] = [0, false, 0, 0];
    const h3 = await waitHub(
      (r) => {
        if (r.action !== "submit") return flowReply(r, CMP);
        subs3 += 1;
        return loggedIn ? (acc3++, { ...flowReply(r), status: CMP, submitted: true })
          : { ...flowReply(r), status: "needs_login", submitted: false };
      },
      async (_ctx, h) => {
        if (++p3 === 1) return toolTurn("kulo_generate_video", { operation_id: "v3", prompt: "花" });
        const id = (await job0(h)).id;
        if (p3 === 2 || p3 === 4) return toolTurn("kulo_wait", { reason: "external", detail: "等", job_id: id });
        return p3 === 3 ? toolTurn("kulo_media_job", { action: "resume", job_id: id }) : reportTurn("完成");
      },
    );
    const t3 = await disp(h3, "w3");
    await waitUser(h3, t3.id);
    loggedIn = true;
    await h3.steerTicket({ ticketId: t3.id, commandId: "lc", text: "已登录" });
    await waitForTicketStatus(h3, t3.id, "ready");
    eq([(await h3.mediaJobs.list()).length, subs3, acc3, p3], [1, 2, 1, 5]);
  });

  it("scopes PeerMediaSessionStore across relay/LAN switches, discovery, invalidation, proxy", () => {
    const [relay, lan, upCookie, now] = [
      "https://relay.example.test", "http://primary.example.test", `kulo_media=${"ab".repeat(24)}`, 10_000,
    ];
    const mkS = () => new PeerMediaSessionStore(() => now);
    const sc = (o: string, h?: string, n?: string) => getHubScope(o, h, n);
    const mint = (s: PeerMediaSessionStore, hubOrigin: string, hubScope?: string) => ({
      setCookieHeader: upCookie, bodyJson: { expiresAt: now + 60_000 },
      hubOrigin, hubScope, expectedGeneration: s.generation,
    });
    const read = (s: PeerMediaSessionStore, c: string | undefined, o: string, scope?: string, method = "GET") =>
      s.resolveForRead({ method, headers: { cookie: c!.split(";")[0] } }, "/api/uploads/a/preview", o, scope);
    for (const nodeId of [undefined, "node-a"]) {
      const s = mkS();
      const scope = sc(relay, "hub-a", nodeId);
      const c = s.mintFromUpstream(mint(s, relay, scope));
      const r1 = read(s, c, relay, scope);
      eq([scope, c?.includes(upCookie), r1?.upstreamCookie, read(s, c, lan, sc(lan, "hub-a", nodeId), "HEAD")],
        [`hub-a:${nodeId ?? "single"}`, false, upCookie, r1]);
    }
    for (const [h, n] of [["hub-b", "node-a"], ["hub-a", "node-b"]] as const) {
      const s = mkS();
      const c = s.mintFromUpstream(mint(s, relay, sc(relay, "hub-a", "node-a")));
      eq([read(s, c, relay, sc(relay, h, n)), s.size], [undefined, 0]);
    }
    const leg = mkS();
    const lc = leg.mintFromUpstream(mint(leg, relay));
    eq([sc(relay, undefined, "node-a"), read(leg, lc, relay)?.upstreamCookie, read(leg, lc, lan)], [relay, upCookie, undefined]);
    const sDisc = mkS();
    const [single, primary] = [sc(lan, "hub-a"), sc(lan, "hub-a", "node-a")];
    const pendR = mint(sDisc, relay);
    const issR = sDisc.mintFromUpstream(pendR);
    sDisc.bindHubScope(relay, lan);
    sDisc.bindHubScope(lan, single);
    const pendS = mint(sDisc, lan, single);
    sDisc.bindHubScope(single, primary);
    for (const c of [issR, sDisc.mintFromUpstream(pendR), sDisc.mintFromUpstream(pendS)]) {
      expect(read(sDisc, c, lan, primary)?.upstreamCookie).toBe(upCookie);
    }
    const sInv = mkS();
    const [prev, next] = [sc(relay, "hub-a", "node-a"), sc(lan, "hub-a", "node-b")];
    const pOld = mint(sInv, relay);
    const cOld = sInv.mintFromUpstream(pOld);
    sInv.bindHubScope(relay, prev);
    sInv.invalidateAll();
    eq([
      read(sInv, cOld, lan, next), sInv.mintFromUpstream(pOld),
      read(sInv, sInv.mintFromUpstream(mint(sInv, relay)), relay, prev),
      read(sInv, sInv.mintFromUpstream(mint(sInv, lan, next)), lan, next)?.upstreamCookie,
    ], [undefined, undefined, undefined, upCookie]);
    const sPrx = mkS();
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
    expect(read(sPrx, outCookie, lan, sc(lan, "hub-a", "node-a"))?.upstreamCookie).toBe(upCookie);
    up.destroy();
  });
});
