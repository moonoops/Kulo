import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as CTX, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { FileError, type BinaryReader, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { KuloHub } from "@kulo/hub";
import { KuloStateDoc, MediaRelayEntry } from "../packages/hub/src/state.js";
import {
  escapeUntrustedText,
  type BrowserRequest, type BrowserResult, type CapabilityRecord, type CustomImageAdapter,
  type MainSessionNotificationEvent, type MediaConnectionView, type MediaJobRequest,
    type SettingsAssistantContext,
} from "@kulo/protocol";
import { getHubScope, PeerMediaSessionStore, proxyPeerHttpRequest } from "../packages/env/src/peer-media-session.js";
import { inspectAssetContent } from "../packages/hub/src/asset-publication.js";
import { KuloCapabilities } from "../packages/hub/src/capabilities.js";
import { publishExecutionAsset, type ExecutionAssetOptions } from "../packages/hub/src/content-assets.js";
import { createMediaHttpHandler, parseMediaRange, type MediaHttpOptions } from "../packages/hub/src/http/media-routes.js";
import { enqueuePendingMediaRelay, MediaNoticesDoc, pruneMediaNotices, type MediaNoticesState } from "../packages/hub/src/hub-media-delivery.js";
import { KuloMediaJobs, KuloMediaJobsDoc, MediaJobError, type MediaCapabilities,
  type MediaJobsOptions } from "../packages/hub/src/media-jobs.js";
import { isValidWebp, isValidWebpHeader, MediaThumbnailCache, THUMBNAIL_VERSION as TV } from "../packages/hub/src/media-thumbnails.js";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import {
  inspectMediaPrefix, KuloUploadStore, MAX_AUDIO_UPLOAD_BYTES, MAX_MESSAGE_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_BYTES, MEDIA_UPLOAD_LIMITS, parseUserEntryContent,
  probeMediaFile, UploadError, uploadByteLimit,
} from "../packages/hub/src/uploads.js";
import { CAT_APPEARANCES, CAT_SHEET_URLS, getCatAppearanceCrop } from "../packages/web/src/components/cat-catalog";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { collectContextTools, createHubFixture, isOrchestratorContext, lastUserText,
  reportTurn, textTurn, toolResults, toolResultText, toolTurn, waitForTicketStatus } from "./helpers/hub-harness.js";
import { defaultMockRolesAndClients, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { createMockHttpServer, listenServer } from "./helpers/net-ws-harness.js";
import { createDeferred, createGate, makeExecutable, readJson, registerCleanup,
  stubEnv, TINY_PNG as PNG, TINY_PNG_B64 as PNG64, useTempDir, waitFor, writeFile,
  writeJson } from "./helpers/temp-env.js";

const KEY = "synthetic-provider-key";
const IMG_O = "https://images.example";
const GEM_U = "https://generativelanguage.googleapis.com/v1beta";
const VTX_O = "https://aiplatform.googleapis.com";
const VTX_P = `${VTX_O}/v1/projects/demo-proj/locations/global`;
const [FLARE, SUN, BAN] = ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gemini-nano-banana-2.1"];
const [CMP, NU, NR, RUN, FB] = ["completed", "needs_user", "needs_reconciliation",
  "running", "flow-browser"] as const;
const [IPNG, IJPG, IWEBP, AWAV, AJSON, RPT] = ["image/png", "image/jpeg", "image/webp",
  "audio/wav", "application/json", "report.txt"];
const MR = "[KULO_MEDIA_RELAY]";
const P0 = "A clean product photo";
const JPG64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/" +
  "2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/" +
  "8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/" +
  "EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z";
const JPG = Buffer.from(JPG64, "base64");
const MP4 = Buffer.from("000000186674797069736F6D0000020069736F6D6D703432", "hex");
const SET_CTX: SettingsAssistantContext = { module: "capabilities", appearance: "light",
  hasUnsavedChanges: false, clientId: "relay-client" };
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown, msg?: string) => expect(a, msg).toBe(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const strOf = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
const has = (v: unknown, s: string) => expect(strOf(v)).toContain(s);
const no = (v: unknown, s: string) => expect(strOf(v)).not.toContain(s);
const times = (fn: unknown, n: number) => expect(fn).toHaveBeenCalledTimes(n);
const len = (v: unknown, n: number) => expect(v).toHaveLength(n);
const mat = (v: string | null | undefined, re: RegExp) => expect(v).toMatch(re);
const rej = (p: Promise<unknown>, code: string, extra: Record<string, unknown> = {}) => expect(p).rejects.toMatchObject({ code, ...extra });
const rejSt = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });
const thr = (fn: () => unknown, err?: unknown) => (err !== undefined ? expect(fn).toThrow(err as never) : expect(fn).toThrow());
const errSt = (fn: () => unknown, status: number) => expect(fn).toThrowError(expect.objectContaining({ status }));
const hdrs = (r: Response, ...ks: string[]) => ks.map((k) => r.headers.get(k));
const each = async <T>(xs: readonly T[], fn: (x: T, i: number) => Promise<unknown>) => {
  for (let i = 0; i < xs.length; i++) await fn(xs[i]!, i);
};
const jRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status,
  headers: { "content-type": AJSON } });
const gemRes = (content: unknown[], status: string = CMP, extra: unknown[] = []) =>
  jRes({ id: "ix", object: "interaction", status, steps: [...extra, { type: "model_output", content }] });
const vtxRes = (parts: unknown[]) => jRes({ candidates: [{ content: { role: "model", parts } }] });
const mkReq = (extra: Partial<MediaJobRequest> = {}): MediaJobRequest =>
  ({ operationId: "hero-v1", kind: "image", prompt: P0, source: { conversationId: 1,
    topicId: "root" }, ...extra });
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
  if (r.action === "download") return { ...base, status: CMP, file: { name: "clip.mp4",
    mimeType: "video/mp4", size: MP4.length } };
  if (r.action === "read") return { ...base, status: CMP, offset: r.offset,
    data: MP4.subarray(r.offset, r.offset + r.length).toString("base64") };
  if (r.action === "submit") return { ...base, status: RUN, submitted: true, remoteId: "flow-remote-1" };
  return r.action === "poll" ? { ...base, status: poll, submitted: true, remoteId: "flow-remote-1" } : { ...base,
    status: "ready" };
};
const ADAPTERS = {
  "openai-image": { kind: "image", modelId: FLARE, formats: ["png", "gif"],
    maxOutputs: 4, origin: IMG_O, baseUrl: `${IMG_O}/v1` },
  "custom-image": { kind: "image", modelId: FLARE, formats: ["png", "gif"],
    maxOutputs: 4, origin: IMG_O, baseUrl: `${IMG_O}/v1` },
  "gemini-image": { kind: "image", modelId: BAN, formats: ["jpeg"], maxOutputs: 1,
    origin: "https://generativelanguage.googleapis.com", baseUrl: GEM_U },
  "vertex-image": { kind: "image", modelId: BAN, formats: ["jpeg", "png"], maxOutputs: 1,
    origin: VTX_O, baseUrl: VTX_P },
  "flow-browser": { kind: "video", modelId: "flow-default", formats: ["mp4"],
    maxOutputs: 1, origin: "", baseUrl: "" },
} as const;

function makeCfg(adapter: MediaConnectionView["adapter"] = "openai-image") {
  const a = ADAPTERS[adapter];
  const capability: CapabilityRecord = {
    id: "cap-image", name: "图片", connectionId: "media-connection", kind: a.kind, modelId: a.modelId,
    formats: [...a.formats], supportsEdit: true, enabled: true, isDefault: true,
      allowTaskGeneration: true,
    maxOutputs: a.maxOutputs, revision: 1, status: "unverified", createdAt: 1, updatedAt: 1,
  };
  const connection: MediaConnectionView = {
    id: "media-connection", name: "图片连接", adapter,
    ...(adapter === FB ? { browserEnvId: "browser-mac", profileRef: "profile-test" } : { baseUrl: a.baseUrl,
      origin: a.origin }),
    hasCredential: adapter !== FB, revision: 1,
  };
  const capabilities: MediaCapabilities = {
    resolve: async (id, kind, fmt) => {
      if ((id && id !== capability.id) || kind !== capability.kind || !capability.enabled || (fmt && !capability.formats.includes(fmt))) {
        throw new Error("capability unavailable");
      }
      return { capability: structuredClone(capability), connection: structuredClone(connection) };
    },
    connection: async (id) => (id !== connection.id ? Promise.reject(new Error("missing connection")) : structuredClone(connection)),
    apiKey: async (id) => (id !== connection.id || connection.origin !== a.origin ? Promise.reject(new Error("credential origin mismatch")) : KEY),
  };
  return { capability, connection, capabilities };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LooseFetch = (...args: any[]) => Promise<Response>;
type OpenOpts = Omit<Partial<MediaJobsOptions>, "fetcher"> & { dir?: string; adapter?: MediaConnectionView["adapter"]; autoStart?: boolean; fetcher?: LooseFetch };

async function openJobs(opts: OpenOpts = {}) {
  const dir = opts.dir ?? useTempDir("kulo-media-jobs-");
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "media-test", models: [{ id: "test" }] }).provider);
  const harness = await Harness.open(await openNodeSqliteStorage(path.join(dir,
    "state.sqlite")), { models, registry: createRegistry() }, CTX);
  await harness.root(CTX, { agent: { model: { provider: "media-test", modelId: "test" } } });
  const cfg = makeCfg(opts.adapter);
  const uploads = opts.uploads ?? new KuloUploadStore(path.join(dir, "uploads"));
  const fetcher = (opts.fetcher ?? vi.fn(async () => jRes({ data: [{ b64_json: PNG64 }] }))) as ReturnType<typeof vi.fn>;
  const browser = opts.browser ?? vi.fn(async (_env: string, req: BrowserRequest) => flowReply(req, RUN));
  const jobs = new KuloMediaJobs({
    harness, uploads, capabilities: opts.capabilities ?? cfg.capabilities, browser,
    fetcher: fetcher as unknown as typeof fetch, pollIntervalMs: 60_000,
    onCompleted: opts.onCompleted, validateInput: opts.validateInput, onSettled: opts.onSettled,
      validateSource: opts.validateSource,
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
  const mk = (req: Partial<MediaJobRequest> = {}) => jobs.create(mkReq(req));
  const settled = (id: string) => jobs.drain().then(() => jobs.get(id));
  const run = (req: Partial<MediaJobRequest> = {}) => mk(req).then((j) => settled(j.id));
  const runV = (req: Partial<MediaJobRequest> = {}) => run({ kind: "video", ...req });
  const bad = (req: Partial<MediaJobRequest>, code: string, extra?: Record<string, unknown>) => rej(mk(req), code, extra);
  const resume = (id: string, src?: MediaJobRequest["source"]) => jobs.resume(id,
    src).then(() => settled(id));
  const addRef = (name = "r.png", o: { bytes?: Buffer; owner?: string; scope?: string | null } = {}) => {
    const owner = o.owner ?? "c1";
    const ref = uploads.saveUpload({ bytes: o.bytes ?? PNG, name, mimeType: IPNG, ownerId: owner });
    if (o.scope !== null) uploads.bindAttachments([ref], o.scope ?? "conversation:1", owner);
    return ref;
  };
  const call = (idx = 0) => fetcher.mock.calls[idx] as [URL, RequestInit];
  const body = (idx = 0) => JSON.parse(String(call(idx)[1].body));
  const doc = () => harness.snapshot(KuloMediaJobsDoc, CTX);
  return { ...cfg, dir, harness, uploads, jobs, fetcher, browser, close, mk,
    settled, run, runV, bad, resume, addRef, call, body, doc };
}
const openFlow = (opts: OpenOpts = {}) => openJobs({ adapter: FB, autoStart: true, ...opts });

async function attachFlowEnv(hub: KuloHub, handler: (req: BrowserRequest) => BrowserResult | Promise<BrowserResult>, commandId: string, profileRef: string) {
  const envs = hub.envManager.listEnvs();
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => envs.map((e) => ({ ...e,
    capabilities: [...new Set([...e.capabilities, FB])] })));
  vi.spyOn(hub.envManager, "requestBrowser").mockImplementation(async (_e, r) => handler(r));
  const cap = await hub.capabilities.configure({ commandId, name: "Flow", adapter: FB,
    modelId: "auto", browserEnvId: "local", profileRef, allowTaskGeneration: true });
  await hub.capabilities.check(cap.id);
  return cap;
}

async function checkReconcile(adapter: MediaConnectionView["adapter"], prefix: string, fns: Array<() => Promise<Response> | Response>) {
  let i = 0;
  const fx = await openJobs({ adapter, autoStart: true, fetcher: vi.fn(async () => fns[i++]!()) });
  await each(fns, async (_fn, k) => {
    const jb = await fx.run({ operationId: `${prefix}-${k}` });
    mo(jb, { status: NR, assets: [] });
    await rej(fx.jobs.resume(jb.id), "media_submission_unknown");
  });
  times(fx.fetcher, fns.length);
}
afterEach(() => vi.restoreAllMocks());

describe("durable media jobs", () => {
  it("applies OpenAI/custom parameters, expanded quality, scoped refs, and async restart", async () => {
    const f = await openJobs({ autoStart: true });
    f.capability.formats.push("jpeg");
    f.capability.defaults = { format: "png", size: "auto", quality: "medium", background: "auto" };
    const j1 = await f.run({ parameters: { quality: "high", background: "transparent",
      complexity: "high", size: "1536x864" } });
    mo(f.body(0), { quality: "high", background: "transparent", complexity: "high",
      size: "1536x864", n: 1 });
    mo(j1.parameters, { quality: "high", background: "transparent" });
    eq(f.capability.defaults, { format: "png", size: "auto", quality: "medium", background: "auto" });
    await f.bad({ operationId: "bad-tr", parameters: { format: "jpeg", background: "transparent" } },
      "invalid_image_parameters");
    f.capability.modelId = "new-compatible";
    f.capability.imageProfile = {
      formats: ["png"], supportsEdit: false, maxReferences: 0,
      parameters: [{ key: "steps", label: "步数", type: "number", required: true,
        minimum: 1, maximum: 30 }, { key: "seed", label: "种子", type: "number" }],
    };
    f.capability.defaults = { format: "png", custom: { steps: 18, seed: 1 } };
    const j2 = await f.run({ operationId: "custom-ov", parameters: { custom: { seed: 7 } } });
    mo(f.body(1), { steps: 18, seed: 7 });
    eq([j2.parameters?.custom, f.capability.defaults.custom], [{ steps: 18,
      seed: 7 }, { steps: 18, seed: 1 }]);
    const fq = await openJobs({ autoStart: true });
    let qi = 0;
    await each([["gpt-image-2.5-sunburst", "xhigh"], ["gpt-image-2.6-flare-2026-11-01",
      "max"]] as const, async ([mId, q]) => {
      fq.capability.modelId = mId;
      is((await fq.run({ operationId: `q-${qi}`, quality: q, aspectRatio: "16:9" })).status, CMP);
      mo(fq.body(qi++), { model: mId, quality: q, size: "1536x864" });
    });
    const callsBefore = fq.fetcher.mock.calls.length;
    await each(["gpt-image-1", "gpt-image-1.5", "gpt-image-2", "gpt-image-2.6"], (badModel) => {
      fq.capability.modelId = badModel;
      return fq.bad({ operationId: `bq-${badModel}`, quality: "max" }, "invalid_quality");
    });
    times(fq.fetcher, callsBefore);
    const cfg = makeCfg();
    Object.assign(cfg.connection, {
      adapter: "custom-image",
      customAdapter: {
        auth: { type: "api-key", header: "X-Image-Key" },
        generate: { path: "render", body: { model: "{{model}}", prompt: "{{prompt}}",
          steps: "{{parameters.custom.steps}}", opt: "{{parameters.custom.opt}}" } },
        edit: { path: "render", body: { model: "{{model}}", prompt: "{{prompt}}",
          refs: "{{references}}" } },
        referenceTemplate: { type: "image_url", image_url: { url: "{{reference.dataUrl}}" } },
        response: { imagesPath: "images", base64Path: "encoded" },
      },
    });
    Object.assign(cfg.capability, { modelId: "custom-m", imageProfile: { formats: ["png"],
      supportsEdit: true, maxReferences: 1, parameters: [{ key: "steps", label: "步数",
      type: "number", minimum: 1, maximum: 40 }] } });
    const fc = await openJobs({ capabilities: cfg.capabilities, autoStart: true,
      fetcher: vi.fn(async () => jRes({ images: [{ encoded: PNG64 }] })) });
    const jc = await fc.run({ parameters: { custom: { steps: 12 } } });
    const [cUrl, cInit] = fc.call(0);
    eq([cUrl.pathname, jc.status, fc.body(0)], ["/v1/render", CMP, { model: "custom-m",
      prompt: P0, steps: 12 }]);
    mo(cInit.headers, { "X-Image-Key": KEY });
    no(await fc.doc(), KEY);
    const badRef = fc.addRef("r.png", { bytes: Buffer.from('{"secret":"no"}') });
    await fc.bad({ operationId: "bad-ref", inputAssetIds: [badRef.id] }, "media_reference_type");
    is((await fc.run({ operationId: "ok-ref", inputAssetIds: [fc.addRef().id],
      intent: "edit" })).status, CMP);
    mo(fc.body(1), { refs: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG64}` } }] });
    const aCfg = makeCfg();
    const asyncAdapter: CustomImageAdapter = {
      auth: { type: "bearer" }, generate: { path: "tasks", body: { prompt: "{{prompt}}" } },
        response: { imagesPath: "result.images", urlPath: "url" },
      poll: { path: "tasks/{{jobId}}", idPath: "id", statusPath: "status", completeValues: [CMP],
        failedValues: ["failed"], intervalMs: 60_000 },
      outputOrigins: ["https://cdn.example"],
    };
    Object.assign(aCfg.connection, { adapter: "custom-image", customAdapter: asyncAdapter });
    Object.assign(aCfg.capability, { modelId: "async-m", supportsEdit: false,
      imageProfile: { formats: ["png"], supportsEdit: false, maxReferences: 0 } });
    const fa = await openJobs({ capabilities: aCfg.capabilities, autoStart: true,
      fetcher: vi.fn(async () => jRes({ id: "task-1", status: "pending" }, 202)) });
    const ja = await fa.run();
    mo(ja, { status: RUN, remoteId: "task-1" });
    await fa.close();
    const pollReqs: Array<[string, RequestInit | undefined]> = [];
    const fa2 = await openJobs({
      dir: fa.dir, capabilities: aCfg.capabilities, autoStart: true,
      fetcher: vi.fn(async (u: unknown, i?: RequestInit) => {
        pollReqs.push([String(u), i]);
        return String(u).startsWith("https://cdn.example") ? new Response(PNG) : jRes({ id: "task-1",
          status: CMP, result: { images: [{ url: "https://cdn.example/r.png" }] } });
      }),
    });
    mo(await fa2.settled(ja.id), { status: CMP, remoteId: "task-1" });
    eq([pollReqs[0]?.[0], pollReqs[0]?.[1]?.method, new Headers(pollReqs[1]?.[1]?.headers).has("Authorization"),
      pollReqs.every(([, i]) => i?.method !== "POST")],
      [`${IMG_O}/v1/tasks/task-1`, "GET", false, true]);
  });

  it("enforces Gemini Interactions & Vertex generateContent wire contracts without paid retries", async () => {
    const fg = await openJobs({
      adapter: "gemini-image", autoStart: true,
      fetcher: vi.fn(async () => gemRes([{ type: "text", text: "ok" }, { type: "image",
        mime_type: IJPG, data: JPG64 }], CMP, [{ type: "thought", content: [{ type: "image",
        mime_type: IPNG, data: "ignored" }] }])),
    });
    const jg = await fg.run({ inputAssetIds: [fg.addRef("ref.png").id], aspectRatio: "16:9",
      quality: "2K" });
    const [gUrl, gInit] = fg.call(0);
    is(gUrl.toString(), `${GEM_U}/interactions`);
    mo(gInit.headers, { "x-goog-api-key": KEY, "Api-Revision": "2026-05-20" });
    expect(gInit.headers).not.toHaveProperty("Authorization");
    eq([fg.body(0), fg.uploads.readUploadBytes(fg.uploads.getUpload(jg.assets[0]!.id)!)], [{
      model: BAN, input: [{ type: "text", text: P0 }, { type: "image", mime_type: IPNG,
        data: PNG64 }], background: false,
      response_format: { type: "image", mime_type: IJPG, delivery: "inline",
        aspect_ratio: "16:9", image_size: "2K" },
    }, JPG]);
    fg.capability.formats = ["jpeg", "png"];
    fg.fetcher.mockResolvedValueOnce(gemRes([{ type: "image", mime_type: IPNG, data: PNG64 }]));
    await fg.run({ operationId: "g-png", parameters: { format: "png", size: "2K",
      thinkingLevel: "medium", grounding: true } });
    mo(fg.body(1), { response_format: { mime_type: IPNG, image_size: "2K" },
      generation_config: { thinking_level: "medium" }, tools: [{ type: "google_search" }] });
    await checkReconcile("gemini-image", "gb", [
      () => vtxRes([{ inlineData: { mimeType: IPNG, data: PNG64 } }]),
      () => jRes({ id: "i1", status: CMP, output_image: { mime_type: IPNG, data: PNG64 } }),
      () => gemRes([{ type: "image", mime_type: IJPG, data: JPG64 }], "in_progress"),
      () => gemRes([{ type: "image", mime_type: IPNG, data: PNG64 }]),
      () => gemRes([{ type: "image", mime_type: IJPG, uri: "https://foreign.example/i.jpg" }]),
    ]);
    const fv = await openJobs({
      adapter: "vertex-image", autoStart: true,
      fetcher: vi.fn(async () => vtxRes([{ thought: true, inlineData: { mimeType: IJPG,
        data: PNG64 } }, { text: "ok" }, { inlineData: { mimeType: IJPG, data: JPG64 } }])),
    });
    const jv = await fv.run({
      inputAssetIds: [fv.addRef("ref.png").id], aspectRatio: "16:9", quality: "2K",
      parameters: { format: "jpeg", outputCompression: 85, thinkingLevel: "high", grounding: true },
    });
    const [vUrl, vInit] = fv.call(0);
    is(vUrl.toString(), `${VTX_P}/publishers/google/models/${BAN}:generateContent`);
    mo(vInit.headers, { "x-goog-api-key": KEY });
    expect(vInit.headers).not.toHaveProperty("Authorization");
    expect(vInit.headers).not.toHaveProperty("Api-Revision");
    eq([fv.body(0), fv.uploads.readUploadBytes(fv.uploads.getUpload(jv.assets[0]!.id)!)], [{
      contents: [{ role: "user", parts: [{ text: P0 }, { inlineData: { mimeType: IPNG,
        data: PNG64 } }] }],
      tools: [{ googleSearch: {} }],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"], thinkingConfig: { thinkingLevel: "HIGH" },
        imageConfig: { aspectRatio: "16:9", imageSize: "2K", imageOutputOptions: { mimeType: IJPG,
          compressionQuality: 85 } },
      },
    }, JPG]);
    const exCfg = makeCfg("vertex-image");
    exCfg.capability.modelId = "gemini-3.1-flash-image";
    exCfg.connection.baseUrl = `${VTX_O}/v1`;
    const okVtx = () => vtxRes([{ inlineData: { mimeType: IPNG, data: PNG64 } }]);
    const fEx = await openJobs({ capabilities: exCfg.capabilities, autoStart: true,
      fetcher: vi.fn(async () => okVtx()) });
    await fEx.run({ parameters: { format: "png", size: "0.5K" } });
    eq([String(fEx.call(0)[0]), fEx.body(0).generationConfig.imageConfig], [`${VTX_O}/v1/publishers/google/models/gemini-3.1-flash-image:generateContent`,
      { imageSize: "512", imageOutputOptions: { mimeType: IPNG } }]);
    const pConn: MediaConnectionView = { id: "mp", name: "P", adapter: "vertex-image",
      baseUrl: "https://vertex-proxy.example.com", origin: "https://vertex-proxy.example.com",
      hasCredential: true, revision: 1 };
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
      [new Response("404", { status: 404 }), "failed"], [new Response("500", { status: 500 }), NR],
      [okVtx(), NR], [vtxRes([{ thought: true, inlineData: { mimeType: IJPG, data: JPG64 } }]), NR],
    ];
    let vBi = 0;
    const fvb = await openJobs({ adapter: "vertex-image", autoStart: true, fetcher: vi.fn(async () => vErrs[vBi++]![0]) });
    await each(vErrs, async ([, want], i) => mo(await fvb.run({ operationId: `vb-${i}`,
      parameters: { format: "jpeg" } }), { status: want, assets: [] }));
    times(fvb.fetcher, vErrs.length);
  });

  it("enforces idempotency, permissions, crash fencing, retries, and stop/redaction guards", async () => {
    const f = await openJobs({ autoStart: true });
    const [j1, dup] = await Promise.all([f.mk(), f.mk()]);
    const done = await f.settled(j1.id);
    mo(done, { status: CMP, assets: [expect.anything()] });
    const up0 = f.uploads.getUpload(done.assets[0]!.id)!;
    eq([j1.id, f.uploads.readUploadBytes(up0), JSON.stringify(done).includes("fingerprint")],
      [dup.id, PNG, false]);
    expect(up0.record.referenceScopes).toContain("conversation:1");
    await f.bad({ prompt: "changed" }, "media_operation_conflict");
    await f.close();
    const fRe = await openJobs({ dir: f.dir, autoStart: true });
    is((await fRe.mk()).id, j1.id);
    await fRe.jobs.drain();
    times(fRe.fetcher, 0);
    const fs1 = await openJobs({ autoStart: true });
    const [ref, foreign] = [fs1.addRef("r.png", { owner: "u1" }), fs1.addRef("p.png",
      { owner: "u2", scope: null })];
    await fs1.bad({ inputAssetIds: [foreign.id] }, "media_reference_forbidden");
    await fs1.run({ inputAssetIds: [ref.id] });
    const [eUrl, eInit] = fs1.call(0);
    eq([eUrl.pathname, (eInit.body as FormData).getAll("image[]").length], ["/v1/images/edits", 1]);
    await expect(fs1.mk({ operationId: "bad-fmt", format: "mp4" })).rejects.toThrow();
    let okIds: string[] = [];
    const valIn = vi.fn(async (id: string, s: { ticketId?: string }) => {
      if (s.ticketId !== "t-ok" || !okIds.includes(id)) throw new MediaJobError(403, "media_reference_forbidden", "denied");
    });
    const fVal = await openJobs({ validateInput: valIn, autoStart: true });
    const [oRef, pRef, xRef] = ["c9", "a11", "c99"].map((owner, i) => fVal.addRef(`${i}.png`,
      { owner, scope: null })) as ReturnType<typeof fVal.addRef>[];
    okIds = [oRef!.id, pRef!.id];
    const tSrc = { conversationId: 12, topicId: "tp", ticketId: "t-ok" };
    await fVal.bad({ source: tSrc, inputAssetIds: [xRef!.id] }, "media_reference_forbidden");
    await fVal.run({ source: tSrc, inputAssetIds: [oRef!.id, pRef!.id] });
    expect(valIn).toHaveBeenCalledWith(oRef!.id, expect.objectContaining({ conversationId: 12 }));
    const fPerm = await openJobs({
      autoStart: true,
      validateSource: async (s) => {
        if (s.setupClientId && s.setupClientId !== "win") throw new MediaJobError(403, "media_setup_scope_invalid", "bad");
      },
    });
    fPerm.capability.allowTaskGeneration = false;
    await fPerm.bad({}, "media_task_generation_not_allowed", { status: 403 });
    is((await fPerm.run({ operationId: "setup-t", source: { conversationId: 1,
      topicId: "root", setupClientId: "win" } })).status, CMP);
    fPerm.capability.allowTaskGeneration = true;
    mo(await fPerm.run({ operationId: "gif-bad", format: "gif" }), { status: NU,
      assets: [], error: "生成结果文件类型与请求不一致。" });
    const fQ = await openJobs();
    const jQ = await fQ.mk();
    fQ.capability.allowTaskGeneration = false;
    await fQ.jobs.start();
    eq([(await fQ.settled(jQ.id)).status, fQ.fetcher.mock.calls.length], [NU, 0]);
    fQ.capability.allowTaskGeneration = true;
    is((await fQ.resume(jQ.id)).status, CMP);
    await checkReconcile("openai-image", "bf", [
      () => new Response(new ReadableStream({ start(c) { c.error(new Error("cut")); } })),
      async () => { throw new Error("reset"); },
      () => jRes({ data: [{ url: "https://unapproved.example/p" }] }),
    ]);
    const fFence = await openJobs();
    const jFence = await fFence.mk();
    await fFence.harness.commit(async (tx) => {
      Object.assign((await tx.doc(KuloMediaJobsDoc)).jobs[jFence.id]!, { status: "submitting",
        submitted: true });
    }, CTX);
    await fFence.jobs.start();
    eq([(await fFence.settled(jFence.id)).status, fFence.fetcher.mock.calls.length], [NR, 0]);
    let dls = 0;
    const fDl = await openJobs({
      autoStart: true,
      fetcher: vi.fn(async (_u: unknown, i?: RequestInit) => {
        if (i?.method === "POST") return jRes({ data: [{ url: `${IMG_O}/r/1.png` }] });
        is(i?.headers, undefined);
        return ++dls === 1 ? new Response("busy", { status: 503 }) : new Response(PNG);
      }),
    });
    const jDl = await fDl.run();
    eq([jDl.status, (await fDl.resume(jDl.id)).status, fDl.fetcher.mock.calls.filter((c) => c[1]?.method === "POST").length,
      dls], [NU, CMP, 1, 2]);
    const fSec = await openJobs({ autoStart: true, fetcher: vi.fn(async () => new Response(KEY, { status: 401 })) });
    no(await fSec.run(), KEY);
    const [began, fin, onComp] = [createDeferred(), createDeferred<Response>(), vi.fn(async () => {})];
    const fStop = await openJobs({ autoStart: true, onCompleted: onComp, fetcher: vi.fn(() => (began.resolve(), fin.promise)) });
    const jStop = await fStop.mk();
    await began.promise;
    await fStop.jobs.stop(jStop.id);
    fin.resolve(jRes({ data: [{ b64_json: PNG64 }] }));
    eq([(await fStop.settled(jStop.id)).status, onComp.mock.calls.length], ["stopped", 0]);
    await rej(fStop.jobs.resume(jStop.id), "media_job_terminal");
    let rev = false;
    const onSet = vi.fn(async () => {});
    const fRev = await openJobs({
      validateSource: async (_s, job) => {
        if (rev && job) throw new MediaJobError(409, "media_source_revoked", "stopped");
      },
      onSettled: onSet,
    });
    const jRev = await fRev.mk();
    rev = true;
    await fRev.jobs.start();
    eq([(await fRev.settled(jRev.id)).status, onSet.mock.calls.length], ["stopped", 1]);
    const fNotif = await openJobs({
      autoStart: true,
      fetcher: vi.fn(async () => Promise.reject(new Error("lost"))),
      onSettled: vi.fn(async () => Promise.reject(new Error("relay cut"))),
    });
    const jNotif = await fNotif.run();
    await fNotif.close();
    const [deliv, later] = [vi.fn(async () => {}), vi.fn(async () => {})];
    const fNotif2 = await openJobs({ dir: fNotif.dir, onSettled: deliv, autoStart: true });
    await fNotif2.jobs.drain();
    expect(deliv).toHaveBeenCalledWith(expect.objectContaining({ id: jNotif.id, status: NR }));
    times(fNotif2.fetcher, 0);
    await fNotif2.close();
    const fNotif3 = await openJobs({ dir: fNotif.dir, onSettled: later, autoStart: true });
    await fNotif3.jobs.drain();
    times(later, 0);
  });

  it("enforces Flow browser prepare/quote/model/stop/reconciliation, recovery, and epoch rebind", async () => {
    const fBadP = await openFlow();
    await each([{ aspectRatio: "16:9" }, { quality: "high" }], (p) => fBadP.bad({ kind: "video",
      ...p }, "media_video_parameters_unsupported", { status: 400 }));
    times(fBadP.browser, 0);
    const seq: string[] = [];
    const fFlow = await openFlow({ browser: vi.fn(async (_e, r) => (seq.push(r.action), flowReply(r, CMP))) });
    const jFlow = await fFlow.runV({ inputAssetIds: [fFlow.addRef("s.png", { owner: "agent:1",
      scope: null }).id], durationSeconds: 8 });
    fFlow.capability.allowTaskGeneration = false;
    mo(await fFlow.resume(jFlow.id), { status: CMP, assets: [expect.objectContaining({ kind: "video" })] });
    eq([seq, fFlow.fetcher.mock.calls.length], [["upload", "prepare", "submit",
      "poll", "download", "read"], 0]);
    const badPreps: Array<Partial<BrowserResult>> = [
      { status: "needs_login" }, { status: "needs_review" }, { prepared: undefined },
        { quote: undefined },
      { quote: { credits: 5, outputs: 2, durationSeconds: 8 } }, { quote: { credits: -5,
        outputs: 1, durationSeconds: 8 } },
      { quote: { credits: Number.NaN, outputs: 1, durationSeconds: 8 } }, { quote: { credits: 5, outputs: 1 } },
      { quote: { credits: 5, outputs: 1, durationSeconds: 4 } }, { profileRef: "foreign" },
        { jobId: "foreign" },
    ];
    let bpI = 0;
    const fBp = await openFlow({
      browser: vi.fn(async (_e, r) => (r.action === "prepare" ? { ...flowPrep(r),
        ...badPreps[bpI++]! } : Promise.reject(new Error("must not submit")))),
    });
    await each(badPreps, async (_b, i) => is((await fBp.runV({ operationId: `bp-${i}`,
      durationSeconds: 8 })).status, NU));
    const mLabels: Array<[string | undefined, string]> = [[undefined, NU], ["Veo 3.1 Fast",
      NU], ["Veo 3.1 Lite", RUN]];
    let mlI = 0;
    const fMl = await openFlow({
      browser: vi.fn(async (_e, r) => (r.action === "prepare" ? { ...flowPrep(r),
        quote: { credits: 5, outputs: 1, ...(mLabels[mlI++]![0] ? { modelId: mLabels[mlI - 1]![0] } : {}) } } : flowReply(r, RUN))),
    });
    fMl.capability.modelId = "veo-3.1-lite";
    await each(mLabels, async ([, want], i) => is((await fMl.runV({ operationId: `ml-${i}` })).status, want));
    await each(["permission", "capability", "stop", "source"] as const, async (kind) => {
      const [ent, blk] = [createDeferred(), createGate()];
      let [revSrc, preps] = [false, 0];
      const fb = await openFlow({
        validateSource: () => (revSrc ? Promise.reject(new MediaJobError(409, "media_source_revoked", "rev")) : Promise.resolve()),
        browser: vi.fn(async (_e, r) => {
          if (r.action === "prepare") {
            if (++preps === 1) {
              ent.resolve();
              if (kind === "source") revSrc = true;
              else await blk.promise;
            }
            return flowPrep(r);
          }
          return r.action === "stop" ? { status: "stopped", submitted: false,
            profileRef: r.profileRef, jobId: r.jobId } : flowReply(r, RUN);
        }),
      });
      const jb = await fb.mk({ kind: "video" });
      await ent.promise;
      if (kind === "permission") fb.capability.allowTaskGeneration = false;
      else if (kind === "capability") fb.capability.enabled = false;
      else if (kind === "stop") await fb.jobs.stop(jb.id);
      blk.resolve();
      is((await fb.settled(jb.id)).status, kind === "stop" || kind === "source" ? "stopped" : NU);
      expect((await fb.doc())?.jobs[jb.id]?.submitted).not.toBe(true);
    });
    let subCnt = 0;
    const fRec = await openFlow({
      browser: vi.fn(async (_e, r) => (r.action === "submit" ? (subCnt++, Promise.reject(new Error("lost"))) : flowReply(r, RUN))),
    });
    const jRec = await fRec.runV();
    eq([jRec.status, (await fRec.resume(jRec.id)).status, subCnt], [NR, RUN, 1]);
    const fAlready = await openFlow({ browser: vi.fn(async (_e, r) => (r.action === "prepare" ? { ...flowPrep(r),
      status: RUN, submitted: true } : flowReply(r, RUN))) });
    is((await fAlready.runV()).status, NR);
    let [prepFails, unsubTries] = [0, 0];
    const fRetry = await openFlow({
      browser: vi.fn(async (_e, r) => {
        if (r.action === "prepare" && ++prepFails === 1) throw new Error("dc");
        if (r.action === "submit" && ++unsubTries === 1) return { status: "needs_review",
          submitted: false, profileRef: r.profileRef, jobId: r.jobId };
        return flowReply(r, RUN);
      }),
    });
    const jRt = await fRetry.runV();
    eq([jRt.status, (await fRetry.resume(jRt.id)).status, (await fRetry.resume(jRt.id)).status,
      unsubTries], [NU, NU, RUN, 2]);
    const rbBrowser = vi.fn(async (_e: string, r: BrowserRequest) => flowReply(r, CMP));
    const fReg = await openJobs({ adapter: FB, browser: rbBrowser });
    const reg = new KuloCapabilities({ harness: fReg.harness, credentials: new FileCredentialStore(path.join(fReg.dir,
      "c.json")), browser: rbBrowser, envs: () => [makeEnvDescriptor({ id: "browser-mac",
      capabilities: [FB] })] });
    const cap = await reg.configure({ commandId: "fc", name: "Flow", adapter: FB,
      modelId: "auto", browserEnvId: "browser-mac", allowTaskGeneration: true });
    const regJobs = new KuloMediaJobs({ harness: fReg.harness, uploads: fReg.uploads,
      capabilities: reg, browser: rbBrowser, pollIntervalMs: 60_000 });
    registerCleanup(() => regJobs.close());
    await regJobs.start();
    const jRg = await regJobs.create(mkReq({ kind: "video", capabilityId: cap.id }));
    await regJobs.drain();
    await reg.remove(cap.id, cap.revision, "rm");
    await regJobs.resume(jRg.id);
    await regJobs.drain();
    is((await regJobs.get(jRg.id)).status, NU);
    const recConn = await regJobs.recoveryConnection(jRg.id);
    expect(recConn).not.toHaveProperty("apiKey");
    recConn.profileRef = "mutated";
    const realRec = await regJobs.recoveryConnection(jRg.id);
    expect(realRec.profileRef).not.toBe("mutated");
    const restored = await reg.configure({ commandId: "fr", name: "Restored",
      adapter: realRec.adapter, modelId: cap.modelId, browserEnvId: realRec.browserEnvId,
      profileRef: realRec.profileRef, allowTaskGeneration: false });
    is(restored.connectionId, cap.connectionId);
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
        return r.action === "submit" && ++wSubs === 1 ? { status: "needs_review",
          submitted: false, profileRef: r.profileRef, jobId: r.jobId } : flowReply(r, RUN);
      }),
    });
    const wRef = fEp.addRef("w.png", { owner: "agent:7", scope: null });
    const wSrc = { conversationId: 7, topicId: "owned-tp", ticketId: "owned-t",
      envId: "dev-1", runEpoch: 1 };
    const jEp = await fEp.mk({ kind: "video", source: wSrc, inputAssetIds: [wRef.id] });
    await upEntered.promise;
    liveEpoch = 3;
    const nextSrc = { ...wSrc, conversationId: 99, runEpoch: 3 };
    await each([
      [{ ...nextSrc, ticketId: "bad" }, "media_job_forbidden"], [{ ...nextSrc,
        topicId: "bad" }, "media_job_forbidden"],
      [{ ...nextSrc, envId: "bad" }, "media_resume_scope_mismatch"], [{ conversationId: 1,
        topicId: "owned-tp" }, "media_worker_resume_required"],
    ] as const, ([badSrc, code]) => rej(fEp.jobs.resume(jEp.id, badSrc), code));
    await fEp.jobs.resume(jEp.id, nextSrc);
    upGate.resolve();
    mo(await fEp.settled(jEp.id), { status: NU, source: { ...wSrc, runEpoch: 3 } });
    eq([
      (await fEp.doc())?.jobs[jEp.id]?.originalRunEpoch,
      (await fEp.mk({ kind: "video", source: nextSrc, inputAssetIds: [wRef.id] })).id,
      (await fEp.resume(jEp.id, nextSrc)).status,
    ], [1, jEp.id, RUN]);
    const fBack = await openJobs({ adapter: FB, validateSource: async () => {} });
    const jBk = await fBack.mk({ kind: "video", source: wSrc });
    await fBack.jobs.resume(jBk.id, { ...wSrc, runEpoch: 4 });
    await rej(fBack.jobs.resume(jBk.id, { ...wSrc, runEpoch: 3 }), "media_resume_scope_changed");
    is((await fBack.jobs.get(jBk.id)).source.runEpoch, 4);
  });
});

describe("media relay policy, coalescing, wait recovery, and peer session scope", () => {
  async function imageServer(routes: Record<string, { gate?: Promise<void>; status?: number }>) {
    const srv = await createMockHttpServer({
      "POST /v1/images/generations": async (req) => {
        const model = req.json<{ model?: string }>().model ?? "default";
        const b = routes[model] ?? {};
        if (b.gate) {
          await b.gate;
        }
        return b.status && b.status >= 400 ? { status: b.status, body: { error: { message: `err ${model}` } } } : { data: [{ b64_json: PNG64 }] };
      },
      "*": () => ({ data: Object.keys(routes).map((id) => ({ id })) }),
    });
    return `${srv.origin}/v1`;
  }
  async function addCap(hub: KuloHub, commandId: string, name: string, modelId: string, baseUrl: string) {
    const cap = await hub.capabilities.configure({ commandId, name, adapter: "openai-image",
      modelId, baseUrl, allowTaskGeneration: true });
    const inp = await hub.capabilities.requestInput(cap.id, "secret", SET_CTX.clientId);
    await hub.capabilities.submitInput(inp.id, SET_CTX.clientId, { secret: "kulo-relay-key" });
    return cap;
  }
  async function addCaps(hub: KuloHub, baseUrl: string, list: Array<[string, string, string]>) {
    const out: CapabilityRecord[] = [];
    for (const [cid, name, modelId] of list) {
      out.push(await addCap(hub, cid, name, modelId, baseUrl));
    }
    return out;
  }
  const idle = async (hub: KuloHub) => !(await hub.getTopicView("root")).live.busy;
  const delivered = async (hub: KuloHub, id: string) => Boolean((await hub.mediaJobs.get(id)).deliveredAt);
  const rootSrc = (hub: KuloHub) => hub.mediaSource(Number(hub.rootConversation.id));
  const imgParts = async (hub: KuloHub) => (await hub.getTopicView("root")).messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "image");
  const imgJob = (hub: KuloHub, operationId: string, capabilityId: string, source: MediaJobRequest["source"]) =>
    hub.mediaJobs.create({ operationId, capabilityId, kind: "image", prompt: "x", source });

  async function relayHub(opts: { dir?: string; modelErrOnRelay?: boolean; respond?: (ctx: TranscriptContext) => ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>> } = {}) {
    const dir = opts.dir ?? useTempDir("kulo-media-relay-");
    const relays: string[] = [];
    const notifs: MainSessionNotificationEvent[] = [];
    let fn = opts.respond ?? (() => textTurn("已收到。"));
    const { roles } = defaultMockRolesAndClients();
    const extRoles = {
      coder: { ...roles.coder!, dispatchPolicy: undefined },
      developer: { ...roles.coder!, id: "developer", label: "External Developer", dispatchPolicy: undefined },
    };
    const f = await createHubFixture({
      modelId: "relay-model", enableLocalEnv: true, withTitleRouter: true,
      scripted: { models: [{ id: "relay-model", input: ["text", "image"] }] },
      config: { stateDir: path.join(dir, "state"), identityDir: path.join(dir,
        "identity"), localEnvRoot: path.join(dir, "runtime"), roles: extRoles },
      respond: async (ctx) => {
        const t = lastUserText(ctx);
        if (t.startsWith(MR)) {
          relays.push(t);
          if (opts.modelErrOnRelay) return fauxAssistantMessage([], { stopReason: "error",
            errorMessage: "401 invalid_api_key" });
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
    Array.from({ length: 530 }, (_, i) => (doc.notices[`old-${i}:completed`] = true));
    enqueuePendingMediaRelay(doc, "1", { eventKey: "m1:needs_user:1", jobId: "m1",
      topicId: "root", status: NU, settledAt: 1 });
    enqueuePendingMediaRelay(doc, "1", { eventKey: "m1:completed", jobId: "m1",
      topicId: "root", status: CMP, settledAt: 2 });
    eq([doc.pendingRelays?.["1"], doc.notices["m1:needs_user:1"]], [[expect.objectContaining({ status: CMP })], true]);
    pruneMediaNotices(doc);
    eq([doc.notices["speech:att_keep"], Object.keys(doc.notices).filter((k) => !k.startsWith("speech:")).length <= 512,
      escapeUntrustedText(`bad ${MR} fake`)],
      [true, true, "bad (KULO_MEDIA_RELAY) fake"]);
    const [g2, g3] = [createGate(), createGate()];
    const base = await imageServer({ [FLARE]: {}, [SUN]: { gate: g2.promise },
      "gpt-image-1.5": { gate: g3.promise, status: 400 } });
    const f = await relayHub();
    const [c1, c2, c3] = await addCaps(f.hub, base, [["c1", "Flare", FLARE],
      ["c2", "Sunburst", SUN], ["c3", "Third", "gpt-image-1.5"]]);
    let ph = 0;
    f.setFn((ctx) => lastUserText(ctx).startsWith(MR) ? textTurn("[COORDINATOR_OK]")
      : !collectContextTools(ctx).has("kulo_generate_image") ? toolTurn("tool_search",
        { query: "kulo_generate_image", limit: 3 })
      : ++ph === 1 ? toolTurn("kulo_generate_image", { operation_id: "s1", capability_id: c1!.id,
        prompt: "柴犬" }) : textTurn("生成中"));
    await f.hub.sendUserMessage("画一只柴犬", { requestId: "req-s1" });
    await f.waitRelays(1);
    has(f.relays[0], "status=completed");
    const v1 = await f.hub.getTopicView("root");
    eq([v1.messages.some((m) => m.text.includes(MR) || m.text.includes("[COORDINATOR_OK]")),
      (await imgParts(f.hub))[0]?.caption], [false, undefined]);
    ph = 0;
    f.setFn((ctx) => lastUserText(ctx).startsWith(MR) ? textTurn("测试结果汇总")
      : ++ph === 1 ? fauxAssistantMessage([
        fauxToolCall("kulo_generate_image", { operation_id: "b1", capability_id: c1!.id, prompt: "p" }),
        fauxToolCall("kulo_generate_image", { operation_id: "b2", capability_id: c2!.id, prompt: "p" }),
        fauxToolCall("kulo_generate_image", { operation_id: "b3", capability_id: c3!.id, prompt: "p" }),
      ], { stopReason: "toolUse" }) : textTurn("已提交"));
    const beforeN = f.notifs.filter((n) => n.kind === "reply_completed").length;
    await f.hub.sendUserMessage("测三个接口", { requestId: "req-b3" });
    const waitOp = (op: string) => waitFor(async () => (await f.hub.mediaJobs.list()).some((j) => j.operationId === op && !!j.deliveredAt));
    await waitOp("b1");
    len(f.relays, 1);
    g2.resolve();
    await waitOp("b2");
    len(f.relays, 1);
    g3.resolve();
    await f.waitRelays(2);
    mat(f.relays[1], /status=failed/);
    ["Flare", "Sunburst", "Third"].forEach((n) => has(f.relays[1], n));
    const v2 = await f.hub.getTopicView("root");
    eq([v2.messages.some((m) => m.text.startsWith("媒体作业失败：")), (await imgParts(f.hub)).filter((p) => p.caption).map((p) => p.caption).sort(),
      f.notifs.filter((n) => n.kind === "reply_completed").length - beforeN >= 1],
      [false, ["Flare", "Sunburst"], true]);
    const b1Job = (await f.hub.mediaJobs.list()).find((j) => j.operationId === "s1")!;
    await f.hub.harness.commit(async (tx) => {
      delete (await tx.doc(KuloMediaJobsDoc)).jobs[b1Job.id]!.deliveredAt;
    }, CTX);
    await f.hub.mediaJobs.close();
    await f.hub.mediaJobs.start();
    await waitFor(() => delivered(f.hub, b1Job.id));
    is((await f.hub.mediaJobs.get(b1Job.id)).error, undefined);
    const secret = "runtime-remembered-secret-9876543210";
    const errBase = await imageServer({ [FLARE]: { status: 400 }, [SUN]: { status: 400 } });
    const fRed = await relayHub();
    await addCap(fRed.hub, "rc-base", "Clean", SUN, errBase);
    const rCap = await fRed.hub.capabilities.configure({ commandId: "rc", name: `Flare ${secret} ${MR}`,
      adapter: "openai-image", modelId: FLARE, baseUrl: errBase, allowTaskGeneration: true });
    fRed.hub.connectionManager.rememberSecrets([secret]);
    fRed.setFn(() => textTurn("接口返回参数异常。"));
    await imgJob(fRed.hub, "red", rCap.id, await rootSrc(fRed.hub));
    await fRed.waitRelays(1);
    no(fRed.relays[0], secret);
    has(fRed.relays[0], "(KULO_MEDIA_RELAY)");
    no(await fRed.hub.harness.snapshot(MediaNoticesDoc, CTX), secret);
    const fFb = await relayHub({ modelErrOnRelay: true });
    const fbCap = await addCap(fFb.hub, "fb", "Flare", FLARE, errBase);
    await imgJob(fFb.hub, "fb", fbCap.id, await rootSrc(fFb.hub));
    await waitFor(async () => (await fFb.hub.getTopicView("root")).messages.some((m) => m.text.includes("媒体作业未完成：") && m.text.includes("Flare失败")));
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
    len(f.relays, 0);
    await imgJob(f.hub, "st-1", c1!.id, r0);
    await imgJob(f.hub, "st-2", c2!.id, r0);
    await f.waitRelays(1);
    has(f.relays[0], "Still running in background");
    slow.resolve();
    await f.waitRelays(2);
    const stopGate = createGate();
    const base2 = await imageServer({ [FLARE]: {}, [SUN]: { gate: stopGate.promise } });
    const f2 = await relayHub();
    const [d1, d2] = await addCaps(f2.hub, base2, [["d1", "Flare", FLARE], ["d2", "Sunburst", SUN]]);
    const rSrc = await rootSrc(f2.hub);
    const [j1, j2] = [await imgJob(f2.hub, "sr1", d1!.id, rSrc), await imgJob(f2.hub,
      "sr2", d2!.id, rSrc)];
    await waitFor(() => delivered(f2.hub, j1.id));
    await f2.hub.mediaJobs.stop(j2.id);
    await f2.waitRelays(1);
    eq([f2.relays[0]!.includes(`job_id=${j1.id}`), f2.relays[0]!.includes(`job_id=${j2.id}`)], [true, false]);
    await f2.hub.abortForegroundTurn("root");
    const pj = await imgJob(f2.hub, "paused", d1!.id, rSrc);
    await waitFor(() => delivered(f2.hub, pj.id));
    await waitFor(async () => Boolean((await f2.hub.harness.snapshot(KuloStateDoc,
      CTX))?.pausedChats?.[String(f2.hub.rootConversation.id)]?.some((d) => d.entry?.kind === MediaRelayEntry.kind)));
    await f2.hub.sendUserMessage("继续", { requestId: "res-pause" });
    await f2.waitRelays(2);
    const tk = await f2.hub.dispatchTicket({ commandId: "gt", title: "无关", goal: "等",
      scope: "当前任务", role: "developer", executeAt: "2099-01-01T00:00:00Z" });
    let [stopErr, tries] = ["", 0];
    f2.setFn((ctx) => {
      if (lastUserText(ctx).startsWith(MR) && ++tries === 1) {
        return toolTurn("kulo_stop", { ticket_id: tk.id, reason: "no" });
      }
      const res = toolResults(ctx, "kulo_stop").at(-1);
      stopErr = res ? toolResultText(res) : stopErr;
      return textTurn("ok");
    });
    await imgJob(f2.hub, "sg", d1!.id, rSrc);
    await waitFor(async () => stopErr.length > 0 && (await idle(f2.hub)));
    has(stopErr, "后台巡检和回报不能代替用户停止任务");
    let needsLogin = true;
    const fc = await attachFlowEnv(f2.hub, (r) => (r.action === "submit" ? { ...flowReply(r),
      status: needsLogin ? "needs_login" : CMP, submitted: !needsLogin } : flowReply(r,
      CMP)), "fl", "fp");
    f2.setFn(() => textTurn("同步"));
    const fj = await f2.hub.mediaJobs.create({ operationId: "fl-dual", capabilityId: fc.id,
      kind: "video", prompt: "叶", source: rSrc });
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
      n.pendingRelays = { [k]: [{ eventKey: `${rj.id}:completed`, jobId: rj.id,
        topicId: "root", status: CMP, settledAt: Date.now() }] };
    }, CTX);
    await fr1.close();
    const fr2 = await relayHub({ dir: rDir });
    await fr2.waitRelays(1);
    has(fr2.relays[0], `job_id=${rj.id}`);
    len(await imgParts(fr2.hub), 1);
  });

  it("recovers Hub media waits across unrelated user waits, login wakeups, and epoch steer", async () => {
    const tkt = async (h: KuloHub, id: string) => (await h.inspectTicketDetail(id)).ticket;
    const disp = (h: KuloHub, commandId: string) => h.dispatchTicket({ commandId,
      title: commandId, goal: "生视频", scope: "当前任务", role: "developer" });
    const waitUser = (h: KuloHub, id: string) => waitFor(async () => (await tkt(h,
      id)).waiting?.reason === "user");
    const job0 = async (h: KuloHub) => (await h.mediaJobs.list())[0]!;
    async function waitHub(
      browser: (r: BrowserRequest) => BrowserResult,
      onRun: (x: Parameters<NonNullable<Parameters<typeof installMockExternalWorker>[1]["onRun"]>>[0], hub: KuloHub, capId: string) => Promise<void>,
    ) {
      const { roles } = defaultMockRolesAndClients();
      const extRoles = {
        coder: { ...roles.coder!, dispatchPolicy: undefined },
        developer: { ...roles.coder!, id: "developer", label: "External Developer", dispatchPolicy: undefined },
      };
      let hub!: KuloHub;
      let capId = "";
      const f = await createHubFixture({
        prefix: "kulo-media-wait-", enableLocalEnv: true, config: { roles: extRoles },
        orchestrator: () => textTurn("收到进度。"),
      });
      hub = f.hub;
      capId = (await attachFlowEnv(hub, browser, "fl-w", "wt")).id;
      installMockExternalWorker(hub, { onRun: (x) => onRun(x, hub, capId) });
      return hub;
    }
    const parkWaiting = async (h: KuloHub, tid: string, wait: { reason: "user" | "external"; detail: string; externalJobIds?: string[] }) => {
      await h.harness.commit(async (tx) => {
        const t = (await tx.doc(KuloStateDoc)).tickets[tid]!;
        t.waiting = { ...wait, since: Date.now() };
      }, CTX);
    };
    const h1 = await waitHub((r) => flowReply(r, CMP), async (x, h, capId) => {
      const tk = (await h.inspectTicketDetail(x.req.taskId)).ticket;
      await h.mediaJobs.create({ operationId: "v1", capabilityId: capId, kind: "video", prompt: "叶", source: await h.mediaSource(tk.workerConversationId!) });
      await parkWaiting(h, x.req.taskId, { reason: "user", detail: "剪辑" });
      x.finish("completed");
    });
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
      (r) => (r.action === "submit" ? (subs2++, flowReply(r, RUN)) : r.action === "poll" && needL ? { ...flowReply(r),
        status: "needs_login" } : flowReply(r, CMP)),
      async (x, h, capId) => {
        if (++p2 === 1) {
          const tk = (await h.inspectTicketDetail(x.req.taskId)).ticket;
          const jb = await h.mediaJobs.create({ operationId: "v2", capabilityId: capId, kind: "video", prompt: "叶", source: await h.mediaSource(tk.workerConversationId!) });
          await parkWaiting(h, x.req.taskId, { reason: "external", detail: "等", externalJobIds: [jb.id] });
          x.finish("completed");
          return;
        }
        const job = await job0(h);
        const assetId = job.assets[0]!.id;
        expect(x.req.prompt).toContain(job.id);
        expect(x.req.prompt).toContain(assetId);
        await x.callHubTool(h, "kulo_task_report", { state: "ready", summary: "完成" });
        x.finish("completed");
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
    is(subs2, 1);
    let [p3, loggedIn, subs3, acc3] = [0, false, 0, 0];
    const h3 = await waitHub(
      (r) => (r.action !== "submit" ? flowReply(r, CMP) : (subs3++, loggedIn ? (acc3++, { ...flowReply(r),
        status: CMP, submitted: true }) : { ...flowReply(r), status: "needs_login",
        submitted: false })),
      async (x, h, capId) => {
        if (++p3 === 1) {
          const tk = (await h.inspectTicketDetail(x.req.taskId)).ticket;
          const jb = await h.mediaJobs.create({ operationId: "v3", capabilityId: capId, kind: "video", prompt: "花", source: await h.mediaSource(tk.workerConversationId!) });
          await parkWaiting(h, x.req.taskId, { reason: "external", detail: "等", externalJobIds: [jb.id] });
          x.finish("completed");
          return;
        }
        if (p3 === 2) {
          const jb = await h.mediaJobs.resume((await job0(h)).id, await h.mediaSource((await h.inspectTicketDetail(x.req.taskId)).ticket.workerConversationId!));
          await parkWaiting(h, x.req.taskId, { reason: "external", detail: "等", externalJobIds: [jb.id] });
          x.finish("completed");
          return;
        }
        await x.callHubTool(h, "kulo_task_report", { state: "ready", summary: "完成" });
        x.finish("completed");
      },
    );
    const t3 = await disp(h3, "w3");
    await waitUser(h3, t3.id);
    loggedIn = true;
    await h3.steerTicket({ ticketId: t3.id, commandId: "lc", text: "已登录" });
    await waitForTicketStatus(h3, t3.id, "ready");
    eq([(await h3.mediaJobs.list()).length, subs3, acc3, p3], [1, 2, 1, 3]);
  });

  it("scopes PeerMediaSessionStore across relay/LAN switches, discovery, invalidation, proxy", () => {
    const [relay, lan, upCookie, now] = ["https://relay.example.test", "http://primary.example.test",
      `kulo_media=${"ab".repeat(24)}`, 10_000];
    const mkS = () => new PeerMediaSessionStore(() => now);
    const sc = (o: string, h?: string, n?: string) => getHubScope(o, h, n);
    const mint = (s: PeerMediaSessionStore, hubOrigin: string, hubScope?: string) => ({ setCookieHeader: upCookie,
      bodyJson: { expiresAt: now + 60_000 }, hubOrigin, hubScope, expectedGeneration: s.generation });
    const read = (s: PeerMediaSessionStore, c: string | undefined, o: string, scope?: string, method = "GET") =>
      s.resolveForRead({ method, headers: { cookie: c!.split(";")[0] } }, "/api/uploads/a/preview", o, scope);
    [undefined, "node-a"].forEach((nodeId) => {
      const s = mkS();
      const scope = sc(relay, "hub-a", nodeId);
      const c = s.mintFromUpstream(mint(s, relay, scope));
      const r1 = read(s, c, relay, scope);
      eq([scope, c?.includes(upCookie), r1?.upstreamCookie, read(s, c, lan,
        sc(lan, "hub-a", nodeId), "HEAD")], [`hub-a:${nodeId ?? "single"}`, false, upCookie, r1]);
    });
    [["hub-b", "node-a"], ["hub-a", "node-b"]].forEach(([h, n]) => {
      const s = mkS();
      const c = s.mintFromUpstream(mint(s, relay, sc(relay, "hub-a", "node-a")));
      eq([read(s, c, relay, sc(relay, h, n)), s.size], [undefined, 0]);
    });
    const leg = mkS();
    const lc = leg.mintFromUpstream(mint(leg, relay));
    eq([sc(relay, undefined, "node-a"), read(leg, lc, relay)?.upstreamCookie,
      read(leg, lc, lan)], [relay, upCookie, undefined]);
    const sDisc = mkS();
    const [single, primary] = [sc(lan, "hub-a"), sc(lan, "hub-a", "node-a")];
    const pendR = mint(sDisc, relay);
    const issR = sDisc.mintFromUpstream(pendR);
    sDisc.bindHubScope(relay, lan);
    sDisc.bindHubScope(lan, single);
    const pendS = mint(sDisc, lan, single);
    sDisc.bindHubScope(single, primary);
    [issR, sDisc.mintFromUpstream(pendR), sDisc.mintFromUpstream(pendS)].forEach((c) => is(read(sDisc,
      c, lan, primary)?.upstreamCookie, upCookie));
    const sInv = mkS();
    const [prev, next] = [sc(relay, "hub-a", "node-a"), sc(lan, "hub-a", "node-b")];
    const pOld = mint(sInv, relay);
    const cOld = sInv.mintFromUpstream(pOld);
    sInv.bindHubScope(relay, prev);
    sInv.invalidateAll();
    eq([read(sInv, cOld, lan, next), sInv.mintFromUpstream(pOld), read(sInv,
      sInv.mintFromUpstream(mint(sInv, relay)), relay, prev), read(sInv, sInv.mintFromUpstream(mint(sInv,
      lan, next)), lan, next)?.upstreamCookie],
      [undefined, undefined, undefined, upCookie]);
    const sPrx = mkS();
    const inc = new http.IncomingMessage(new Socket());
    inc.method = "POST";
    const resp = new http.ServerResponse(inc);
    const writeHead = vi.spyOn(resp, "writeHead");
    const up = new PassThrough();
    const reqSpy = vi.spyOn(https, "request").mockReturnValue(up as unknown as http.ClientRequest);
    proxyPeerHttpRequest({
      request: inc, response: resp, target: new URL("/api/media/session", relay),
        activeHub: new URL(relay),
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
    is(read(sPrx, outCookie, lan, sc(lan, "hub-a", "node-a"))?.upstreamCookie, upCookie);
    up.destroy();
  });
});

const FFMPEG = path.join(path.dirname(createRequire(import.meta.url).resolve("../packages/hub/node_modules/ffmpeg-static/package.json")),
  process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
const [U, SESS, CT, CL, CC, CD, INM] = ["/api/uploads", "/api/media/session",
  "content-type", "content-length", "cache-control", "content-disposition", "if-none-match"];
const OWN = { authorization: "Bearer synthetic-media-owner" };
const PEER = { authorization: "Bearer synthetic-media-peer" };
const WAV_HDR = Buffer.from("RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data", "binary");
const mkStore = () => new KuloUploadStore(useTempDir("kulo-media-"));
type SaveEx = Omit<Parameters<KuloUploadStore["saveUpload"]>[0], "bytes">;
const save = (s: KuloUploadStore, bytes: Buffer | string, ex: string | SaveEx = {}) =>
  s.saveUpload({ bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
    ...(typeof ex === "string" ? { name: ex } : ex) });
function wav(sec = 1): Buffer {
  const n = 16_000 * sec;
  const b = Buffer.alloc(44 + n);
  WAV_HDR.copy(b);
  b.writeUInt32LE(b.length - 8, 4);
  b.writeUInt32LE(n, 40);
  return b;
}
async function* pieces(bytes: Buffer, sz = 127) {
  for (let o = 0; o < bytes.length; o += sz) {
    yield bytes.subarray(o, o + sz);
  }
}
function lavfi(src: string, outName: string, extra: string[] = ["-frames:v", "1"]): Buffer {
  const out = path.join(useTempDir("kulo-img-"), outName);
  execFileSync(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
    "-i", src, ...extra, out], { stdio: "pipe" });
  return fs.readFileSync(out);
}
const vp8lAt = (b: Buffer, off: number) => {
  const bits = b.readUInt32LE(off);
  return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1, a: Boolean(bits & (1 << 28)) };
};
function checkWebp(b: Buffer) {
  eq([isValidWebp(b), b.readUInt32LE(4)], [true, b.length - 8]);
  execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "webp_pipe",
    "-i", "pipe:0", "-f", "null", "-"], { input: b, stdio: "pipe" });
  const f = b.toString("ascii", 12, 16);
  return f === "VP8 " ? { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff, a: false }
    : f === "VP8L" ? vp8lAt(b, 21) : { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27,
      3) + 1, a: Boolean(b[20]! & 0x10) };
}

async function mediaSrv(opts: Partial<MediaHttpOptions> & { thumbs?: boolean } = {}) {
  const root = useTempDir("kulo-mhttp-");
  const uploadsDir = path.join(root, "uploads");
  const store = new KuloUploadStore(uploadsDir);
  const thumbsDir = opts.thumbs ? path.join(root, "cache", "thumbnails") : opts.thumbnailsDir;
  const auth = (req: http.IncomingMessage, url: URL) => {
    const t = req.headers.authorization?.replace(/^Bearer /, "") ?? url.searchParams.get("token");
    return t === "synthetic-media-owner" ? "owner" : t === "synthetic-media-peer" ? "peer" : undefined;
  };
  const handler = createMediaHttpHandler({
    uploads: store, authenticate: auth, sessionTtlMs: 1000,
    ...(opts.resolveScopeChecker ? {} : { canReadScope: (p, s) => p === "owner" || s === "shared" }),
    ...opts, ...(thumbsDir ? { thumbnailsDir: thumbsDir } : {}),
  });
  registerCleanup(() => handler.close());
  const errors: unknown[] = [];
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    try {
      if (await handler(req, res, url)) return;
      res.writeHead(auth(req, url) ? 200 : 401);
      res.end();
    } catch (e) {
      errors.push(e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  const origin = `http://127.0.0.1:${await listenServer(srv)}`;
  const req = (p: string, init?: RequestInit) => fetch(`${origin}${p}`, init);
  const get = (p: string, headers: Record<string, string> = OWN) => req(p, { headers });
  const post = (p: string, headers: Record<string, string>, body?: BodyInit) => req(p,
    { method: "POST", headers, body });
  const st = async (p: string, headers: Record<string, string> = OWN, method = "GET") => (await req(p,
    { method, headers })).status;
  const session = async () => {
    const res = await post(SESS, { ...OWN, origin });
    is(res.status, 200);
    return { res, cookie: res.headers.get("set-cookie")!.split(";")[0]! };
  };
  const own = (name: string, bytes: Buffer | string, ex?: SaveEx) => save(store,
    bytes, { name, ownerId: "owner", ...ex });
  return { root, uploadsDir, thumbsDir, store, handler, origin, errors, req,
    get, post, st, session, own };
}

describe("media signature, upload storage, and HTTP auth/ranges/caching", () => {
  it("sniffs headers, stores streams atomically, protects voice metadata, and enforces limits", async () => {
    ([
      [PNG, "video/mp4", undefined, { kind: "image", mimeType: IPNG, width: 1,
        height: 1, metadataStatus: "ready" }],
      [wav(2), "application/octet-stream", wav(2).length, { kind: "audio", mimeType: AWAV,
        duration: 2, metadataStatus: "ready" }],
      [MP4, IPNG, undefined, { kind: "video", mimeType: "video/mp4", metadataStatus: "unavailable" }],
      [Buffer.from("<svg onload='alert(1)'></svg>"), IPNG, undefined, { kind: "file",
        mimeType: "image/svg+xml" }],
      [Buffer.from("<!doctype html><html></html>"), IPNG, undefined, { kind: "file",
        mimeType: "text/html" }],
      [Buffer.from("plain"), "audio/mpeg", undefined, { kind: "file", mimeType: "application/octet-stream" }],
      [Buffer.from("GIF89a\0\0\0\0", "binary"), undefined, undefined, { kind: "image",
        metadataStatus: "unavailable" }],
    ] as const).forEach(([b, m, l, want]) => mo(inspectMediaPrefix(b, m, l), want));
    const s = mkStore();
    const aud = await s.saveUploadStream({ name: "../../录音.wav", stream: pieces(wav(2)),
      ownerId: "owner" });
    mo(aud, { name: "录音.wav", kind: "audio", duration: 2, metadataStatus: "ready" });
    const lAud = s.getUpload(aud.id)!;
    is(s.readUploadBytes(lAud).equals(wav(2)), true);
    mat(lAud.record.sha256, /^[a-f0-9]{64}$/);
    const badV = save(s, MP4, "inc.mp4");
    const vMeta = await probeMediaFile(s.getUpload(badV.id)!.filePath, inspectMediaPrefix(MP4));
    eq([vMeta.kind, vMeta.metadataStatus, vMeta.duration, vMeta.width], ["video",
      "unavailable", undefined, undefined]);
    const voice = await s.saveUploadStream({ name: "r.wav", stream: pieces(wav(2)),
      ownerId: "owner", presentation: "voice", recordedDuration: 2.7, idempotencyKey: "v:1" });
    mo(voice, { presentation: "voice", recordedDuration: 2.7, duration: 2, metadataStatus: "ready" });
    const fb = save(s, "ID3x", { name: "r.mp3", presentation: "voice", recordedDuration: 3.4 });
    eq([fb.presentation, fb.recordedDuration, fb.metadataStatus, fb.duration],
      ["voice", 3.4, "unavailable", undefined]);
    const re = new KuloUploadStore(s.dir);
    eq([
      re.toChatAttachment(re.getUpload(voice.id)!.record),
      parseUserEntryContent(re.buildMultimodalContent("", [voice]).content).attachments,
      save(re, wav(), { presentation: "voice", recordedDuration: 0 }).recordedDuration,
      await re.saveUploadStream({ stream: pieces(wav(2)), presentation: "voice",
        recordedDuration: 99, ownerId: "owner", idempotencyKey: "v:1" }),
    ], [voice, [voice], 0, voice]);
    await rejSt(re.saveUploadStream({ stream: pieces(wav()), presentation: "voice",
      recordedDuration: 1, ownerId: "peer", idempotencyKey: "v:1" }), 409);
    thr(() => save(re, wav(), { ownerId: "peer", idempotencyKey: "v:1" }), /归属不匹配/);
    const plain = save(s, wav(), { name: "语音.wav", mimeType: AWAV });
    eq([plain.presentation, s.buildMultimodalContent("", [{ ...plain, presentation: "voice",
      recordedDuration: 999 }]).attachments, s.buildMultimodalContent("", [{ ...voice,
      recordedDuration: 999 }]).attachments],
      [undefined, [plain], [voice]]);
    const sErr = mkStore();
    [
      { presentation: "other", recordedDuration: 1 }, { presentation: "voice",
        recordedDuration: NaN }, { presentation: "voice", recordedDuration: Infinity },
      { presentation: "voice", recordedDuration: -1 }, { presentation: "voice",
        recordedDuration: 86400.001 }, { presentation: "voice", recordedDuration: "1" },
        { recordedDuration: 1 },
    ].forEach((bad) => thr(() => save(sErr, wav(), bad as never), UploadError));
    await rejSt(sErr.saveUploadStream({ stream: pieces(wav()), presentation: "voice",
      recordedDuration: -1 }), 400);
    await each([PNG, MP4, Buffer.from("no")], async (b) => {
      const vOpts = { mimeType: AWAV, presentation: "voice" as const, recordedDuration: 1 };
      thr(() => save(sErr, b, vOpts), /必须上传音频/);
      await rejSt(sErr.saveUploadStream({ stream: pieces(b), ...vOpts }), 400);
    });
    const ac = new AbortController();
    async function* hookS(fail?: boolean) {
      yield Buffer.from("p");
      if (fail) {
        throw new Error("boom");
      }
      yield Buffer.from("q");
    }
    const hookAbort = async function* () {
      yield Buffer.from("p");
      ac.abort();
      yield Buffer.from("q");
    };
    await rejSt(sErr.saveUploadStream({ stream: hookAbort(), signal: ac.signal }), 499);
    await expect(sErr.saveUploadStream({ stream: hookS(true) })).rejects.toThrow("boom");
    await rejSt(sErr.saveUploadStream({ stream: pieces(Buffer.alloc(0)) }), 400);
    const ren = fs.renameSync.bind(fs);
    vi.spyOn(fs, "renameSync").mockImplementation((a, b) => {
      if (String(b).endsWith(".meta.json")) {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }
      ren(a, b);
    });
    thr(() => save(sErr, PNG), "ENOSPC");
    vi.restoreAllMocks();
    const mb = Buffer.alloc(1 << 20);
    await each([
      ["file", Buffer.from("a"), MAX_UPLOAD_BYTES], ["image", PNG, MAX_UPLOAD_BYTES],
      ["audio", Buffer.from("ID3"), MAX_AUDIO_UPLOAD_BYTES], ["video", MP4, MAX_VIDEO_UPLOAD_BYTES],
    ] as const, async ([kind, hdr, limit]) => {
      async function* over() {
        yield hdr;
        for (let i = 0; i <= limit / mb.length; i++) {
          yield mb;
        }
      }
      await rejSt(sErr.saveUploadStream({ stream: over() }), 413);
      is(uploadByteLimit(kind), limit);
    });
    eq(fs.readdirSync(sErr.dir), []);
    const sId = mkStore();
    const gate = createDeferred();
    let used = false;
    async function* origS() {
      yield Buffer.from("ok");
      await gate.promise;
    }
    async function* retS() {
      used = true;
      yield Buffer.from("x");
    }
    const p1 = sId.saveUploadStream({ name: "r.txt", stream: origS(), ownerId: "owner",
      idempotencyKey: "k1" });
    const p2 = sId.saveUploadStream({ stream: retS(), ownerId: "owner", idempotencyKey: "k1" });
    await rejSt(sId.saveUploadStream({ stream: retS(), ownerId: "peer", idempotencyKey: "k1" }), 409);
    gate.resolve();
    const [a1, a2] = await Promise.all([p1, p2]);
    const a3 = await new KuloUploadStore(sId.dir).saveUploadStream({ stream: retS(),
      ownerId: "owner", idempotencyKey: "k1" });
    eq([a2, a3, used], [a1, a1, false]);
    const sOwn = mkStore();
    const own = save(sOwn, PNG, { ownerId: "owner" });
    eq([sOwn.canReadUpload(own.id, "owner", () => false), sOwn.canReadUpload(own.id,
      "peer", () => true)], [true, false]);
    thr(() => sOwn.bindAttachments([own], "shared", "peer"), UploadError);
    sOwn.bindAttachments([own], "shared", "owner");
    sOwn.bindAttachments([own], "shared", "owner");
    eq([sOwn.getUpload(own.id)!.record.referenceScopes, sOwn.canReadUpload(own.id,
      "peer", (sc) => sc === "shared")], [["shared"], true]);
    const dr = save(sOwn, "d", { ownerId: "owner" });
    eq([sOwn.cleanupDrafts(Date.now() + 1), sOwn.getUpload(dr.id)], [1, null]);
    const leg = save(sOwn, "<html>x</html>", { name: "l.png", mimeType: IPNG });
    const { version: _v, metadataStatus: _m, referenceScopes: _r, ...old } = sOwn.getUpload(leg.id)!.record;
    writeJson(path.join(sOwn.dir, `${leg.id}.meta.json`), { ...old, kind: "image", mimeType: IPNG });
    const mig = sOwn.getUpload(leg.id)!;
    mo(mig.record, { kind: "file", mimeType: "text/html", version: 2 });
    eq([sOwn.canReadUpload(leg.id, "peer", () => false), sOwn.canReadUpload(leg.id,
      "", () => false), sOwn.isUploadOwner(mig.record, "")], [true, false, false]);
    sOwn.bindAttachments([leg.id], "historic");
    is(sOwn.cleanupDrafts(Date.now() + 1), 0);
    const sBnd = mkStore();
    const [va, vb] = [save(sBnd, MP4, "a.mp4"), save(sBnd, MP4, "b.mp4")];
    ([[va.id, MAX_MESSAGE_UPLOAD_BYTES / 2], [vb.id, MAX_MESSAGE_UPLOAD_BYTES / 2 + 1]] as const).forEach(([id, size]) => {
      const l = sBnd.getUpload(id)!;
      fs.truncateSync(l.filePath, size);
      writeJson(path.join(sBnd.dir, `${id}.meta.json`), { ...l.record, size });
    });
    thr(() => sBnd.resolveAttachments([va, vb]), /300 MiB/);
    thr(() => sBnd.resolveAttachments(Array.from({ length: 17 }, () => va)), /16/);
    len(sBnd.resolveAttachments([va, va]), 1);
    const [note, vAud] = [save(sBnd, "# text", "n.md"), save(sBnd, wav(2), "v.wav")];
    const oRd = sBnd.readUploadBytes.bind(sBnd);
    let rds = 0;
    sBnd.readUploadBytes = (l) => (rds++, oRd(l));
    const mm = sBnd.buildMultimodalContent("读", [note, vAud]);
    eq([rds, JSON.stringify(mm.content).includes("不代表模型已读取媒体内容")], [1, true]);
    const out = path.join(mkStore().dir, "out.txt");
    writeFile(out, "out");
    ([[sBnd.getUpload(note.id)!.filePath, /资源文件不可用/], [path.join(sBnd.dir, `${note.id}.meta.json`),
      /资源索引不可用/]] as const).forEach(([fp, err]) => {
      fs.rmSync(fp);
      fs.symlinkSync(out, fp);
      thr(() => sBnd.getUpload(note.id), err);
    });
    const [stale, fresh] = [path.join(sOwn.dir, ".att_stale123.partial"), path.join(sOwn.dir,
      ".att_recent12.partial")];
    writeFile(stale, "x");
    writeFile(fresh, "x");
    fs.utimesSync(stale, new Date(0), new Date(0));
    eq([sOwn.cleanupIncompleteUploads(Date.now() - 1000), fs.existsSync(stale),
      fs.existsSync(fresh)], [1, false, true]);
  });

  it("enforces HTTP uploads, HttpOnly cookies, HTTPS origins, sessions, ranges, 304, 413 & cut", async () => {
    let [time, active] = [1000, true];
    const scopeSnap = vi.fn(async () => (sc: string) => sc === "shared");
    const f = await mediaSrv({ now: () => time, isPrincipalActive: () => active,
      resolveScopeChecker: scopeSnap, isMobileConnector: (r) => r.headers["x-kulo-connector"] === "conn" });
    const postV = async (dur: number, h = OWN) => {
      const r = await f.post(`${U}?name=v.wav&presentation=voice&recordedDuration=${dur}`,
        { ...h, [CT]: AWAV, "x-upload-id": "v_01" }, wav());
      is(r.status, 201);
      return (await r.json()).attachment;
    };
    const v1 = await postV(1.25);
    mo(v1, { presentation: "voice", recordedDuration: 1.25, duration: 1 });
    eq([await postV(99), (await postV(2, PEER)).id !== v1.id, await f.st(`${U}/${v1.id}/meta`,
      PEER)], [v1, true, 403]);
    const ordH = { ...OWN, [CT]: AWAV, "x-upload-id": "ord" };
    const ord = (await (await f.post(`${U}?name=a.wav`, ordH, wav())).json()).attachment;
    eq((await (await f.post(`${U}?name=a.wav&presentation=voice&recordedDuration=1`,
      ordH, wav())).json()).attachment, ord);
    is((await f.post(U, { ...OWN, [CT]: AJSON }, JSON.stringify({ name: "p.png",
      dataBase64: `data:image/png;base64,${PNG64}` }))).status, 201);
    const jFile = await f.post(`${U}?name=d.json`, { ...OWN, [CT]: AJSON, "x-file-name": "d.json" }, '{"a":1}');
    mo((await jFile.json()).attachment, { kind: "file", mimeType: AJSON });
    const metaTxt = await (await f.get(`${U}/${v1.id}/meta`)).text();
    ["ownerId", "filePath", "fileName", "sha256", "referenceScopes", f.store.dir].forEach((sec) => no(metaTxt, sec));
    const sBad = await mediaSrv();
    const [wavH, jsH] = [{ ...OWN, [CT]: AWAV }, { ...OWN, [CT]: AJSON }];
    await each([
      [`${U}?presentation=voice&recordedDuration=NaN`, wavH, wav()], [`${U}?presentation=other&recordedDuration=1`, wavH, wav()],
      [`${U}?presentation=voice&recordedDuration=1`, wavH, PNG], [`${U}?name=v.wav`,
        { ...OWN, "x-upload-id": "unsafe/id" }, wav()],
      [`${U}?name=v.wav`, { ...OWN, "x-upload-id": "a".repeat(161) }, wav()], [U, jsH, "{"],
      [U, jsH, JSON.stringify({ dataBase64: "bad!" })], [U, { ...OWN, "x-file-name": "%bad" }, "x"],
    ] as const, async ([p, h, body]) => is((await sBad.post(p, h, body)).status, 400));
    eq(fs.readdirSync(sBad.store.dir), []);
    const { res: sr, cookie } = await f.session();
    eq(sr.headers.get("set-cookie")!.split(";").slice(1).map((x) => x.trim()),
      expect.arrayContaining(["Path=/api/uploads/", "HttpOnly", "SameSite=Strict", "Max-Age=1"]));
    mo(await sr.json(), { limits: MEDIA_UPLOAD_LIMITS });
    const ck = { cookie };
    await each([
      [`${U}/${v1.id}`, "GET", {}, 401], [`${U}/${v1.id}`, "GET", ck, 200],
        [`${U}/${v1.id}/meta`, "GET", ck, 200],
      [`${U}/${v1.id}`, "HEAD", ck, 200], [U, "POST", ck, 401], ["/api/projects", "GET", ck, 401],
      ["/ws/client", "GET", ck, 401], [SESS, "POST", ck, 401], [`${SESS}?token=synthetic-media-owner`,
        "POST", {}, 401],
    ] as const, async ([p, m, h, code]) => is(await f.st(p, h, m), code, `${m} ${p}`));
    const httpsO = f.origin.replace("http:", "https:");
    const httpsH = { ...OWN, origin: httpsO, "x-forwarded-proto": "https" };
    await each([{ ...OWN, origin: "https://e.invalid" }, { ...OWN, origin: httpsO },
      { ...OWN, origin: "null" }, httpsH], async (h) => is(await f.st(SESS, h, "POST"), 403));
    has((await f.post(SESS, { ...httpsH, "x-kulo-connector": "conn" })).headers.get("set-cookie"), "Secure");
    const tu = `${U}/${f.own("十字节.txt", "0123456789").id}`;
    const full = await f.get(tu);
    eq(hdrs(full, "accept-ranges", CC, "x-content-type-options"), ["bytes",
      "private, no-store", "nosniff"]);
    mat(full.headers.get(CD), /^attachment;.*filename\*=UTF-8''/);
    const etag = full.headers.get("etag")!;
    await each([
      ["bytes=2-5", "2345", "bytes 2-5/10"], ["bytes=6-", "6789", "bytes 6-9/10"],
        ["bytes=-3", "789", "bytes 7-9/10"], ["bytes=8-999", "89", "bytes 8-9/10"],
    ] as const, async ([range, body, cr]) => {
      const r = await f.get(tu, { ...OWN, range });
      eq([r.status, r.headers.get("content-range"), await r.text()], [206, cr, body]);
    });
    await each(["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=0-1,3-4", "bytes=NaN-1"], async (range) => {
      const r = await f.get(tu, { ...OWN, range });
      eq([r.status, r.headers.get("content-range")], [416, "bytes */10"]);
    });
    const hd = await f.req(tu, { method: "HEAD", headers: { ...OWN, range: "bytes=2-5" } });
    eq([hd.status, hd.headers.get(CL), await hd.text()], [200, "10", ""]);
    const nm = await f.get(tu, { ...OWN, [INM]: `"o", W/${etag}` });
    eq([nm.status, ...hdrs(nm, CL, CT), await f.st(tu, { ...OWN, range: "bytes=2-5",
      "if-range": '"old"' })], [304, null, null, 200]);
    const img = f.own("p.png", PNG);
    f.store.bindAttachments([img], "private", "owner");
    f.store.bindAttachments([img], "shared", "owner");
    const iRes = await f.get(`${U}/${img.id}`);
    eq([...hdrs(iRes, CC, "vary"), scopeSnap.mock.calls.length], ["private, no-cache", null, 0]);
    const dl = await f.get(`${U}/${img.id}?download=1`);
    eq(hdrs(dl, CC, "vary"), ["private, no-store", "Authorization, Cookie"]);
    mat(dl.headers.get(CD), /^attachment;/);
    const p304 = await f.get(`${U}/${img.id}`, { ...PEER, [INM]: iRes.headers.get("etag")! });
    eq([p304.status, ...hdrs(p304, CL, CT), scopeSnap.mock.calls.length], [304, null, null, 1]);
    const priv = f.own("s.png", PNG);
    f.store.bindAttachments([priv], "private", "owner");
    const pTag = (await f.get(`${U}/${priv.id}`)).headers.get("etag")!;
    eq([await f.st(`${U}/${priv.id}`, { ...PEER, [INM]: pTag }), await f.st(`${U}/${img.id}`,
      { ...PEER, range: "bytes=0-3" })], [403, 206]);
    const [html, svg] = [save(f.store, "<html><script>x</script></html>", { name: "sp.png",
      mimeType: IPNG }), save(f.store, "<svg></svg>", "v.svg")];
    is(save(f.store, PNG, "bad\uD800.png").name, "bad\uFFFD.png");
    await each([html, svg], async (a) => {
      const r = await f.get(`${U}/${a.id}`);
      mat(r.headers.get(CD), /^attachment;/);
      has(r.headers.get("content-security-policy"), "sandbox");
    });
    time = 2000;
    is(await f.st(`${U}/${v1.id}`, ck), 401);
    await each([() => f.handler.revoke("owner"), () => (active = false), () => f.handler.close()], async (inv) => {
      active = true;
      const { cookie: c } = await f.session();
      inv();
      is(await f.st(`${U}/${v1.id}`, { cookie: c }), 401);
    });
    eq(parseMediaRange("bytes=-999", 10), { start: 0, end: 9 });
    ([
      ["bytes=9007199254740992-", 10], ["bytes=0-9007199254740992", 10], ["items=0-1", 10],
      ["bytes=-", 10], [`bytes=${"1".repeat(130)}-`, 10], ["bytes=0-1", 0],
    ] as const).forEach(([v, sz]) => is(parseMediaRange(v, sz), null));
    const s413 = await mediaSrv();
    const res413 = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const rq = http.request(`${s413.origin}${U}?name=l.txt`, { method: "POST",
        headers: { ...OWN, [CT]: "text/plain" } }, (inc) => {
        const cs: Buffer[] = [];
        inc.on("data", (c) => cs.push(c));
        inc.on("end", () => resolve({ status: inc.statusCode!, body: Buffer.concat(cs).toString() }));
      });
      rq.on("error", reject);
      const blk = Buffer.alloc(1 << 20, 65);
      Array.from({ length: 26 }, () => rq.write(blk));
      rq.end();
    });
    eq([res413.status, JSON.parse(res413.body).error.includes("25 MiB")], [413, true]);
    const ab = http.request(`${s413.origin}${U}?name=cut.txt`, { method: "POST", headers: OWN });
    ab.on("error", () => {});
    ab.write(Buffer.from("unfinished"));
    await waitFor(() => fs.readdirSync(s413.store.dir).some((n) => n.endsWith(".partial")), 2000);
    ab.destroy();
    await waitFor(() => fs.readdirSync(s413.store.dir).length === 0, 2000);
    eq(f.errors, []);
  });
});

describe("media thumbnails, execution publication, inspection, and cat artwork", () => {
  it("handles WebP thumbnails, bypasses, env isolation, single-flight, pruning, and RIFF heal", async () => {
    const f = await mediaSrv({ thumbs: true });
    const th = (id: string, h: Record<string, string> = OWN) => f.get(`${U}/${id}?variant=thumb`, h);
    const thBuf = async (id: string) => Buffer.from(await (await th(id)).arrayBuffer());
    const alphaPng = lavfi("testsrc2=s=1400x1050:d=1", "a.png", ["-vf", "format=rgba,geq=r=r(X\\,Y):g=g(X\\,Y):b=b(X\\,Y):a=128",
      "-frames:v", "1"]);
    const alpha = f.own("d.png", alphaPng);
    const r1 = await th(alpha.id);
    eq([r1.status, ...hdrs(r1, CT, CC, "vary")], [200, IWEBP, "private, no-cache", null]);
    const tag = r1.headers.get("etag")!;
    mat(tag, new RegExp(`^"thumb-v${TV}-[a-f0-9]{64}"$`));
    const tBytes = Buffer.from(await r1.arrayBuffer());
    expect(tBytes.length).toBeLessThan(alphaPng.length * 0.5);
    eq([checkWebp(tBytes), fs.readdirSync(f.uploadsDir).some((n) => n.endsWith(".webp"))],
      [{ w: 960, h: 720, a: true }, false]);
    fs.readdirSync(f.thumbsDir!).forEach((fn) => fs.rmSync(path.join(f.thumbsDir!, fn)));
    const r304 = await th(alpha.id, { ...OWN, [INM]: tag });
    eq([r304.status, ...hdrs(r304, CL, CT), fs.readdirSync(f.thumbsDir!)], [304, null, null, []]);
    const [hd, rng, dl] = await Promise.all([
      f.req(`${U}/${alpha.id}?variant=thumb`, { method: "HEAD", headers: OWN }),
      th(alpha.id, { ...OWN, range: "bytes=0-15" }),
      f.get(`${U}/${alpha.id}?variant=thumb&download=1`),
    ]);
    eq([hd.status, Number(hd.headers.get(CL)), rng.status, rng.headers.get("content-range"),
      Buffer.from(await rng.arrayBuffer()).equals(tBytes.subarray(0, 16)), ...hdrs(dl, CT, CC)],
      [200, tBytes.length, 206, `bytes 0-15/${tBytes.length}`, true, IPNG, "private, no-store"]);
    const oInfo = checkWebp(await thBuf(f.own("photo %02d.txt", lavfi("testsrc2=s=1200x675:d=1", "o.png")).id));
    eq([oInfo.w, oInfo.h <= 540], [960, true]);
    const jpg = lavfi("testsrc2=s=1200x600:d=1", "j.jpg", ["-frames:v", "1", "-q:v", "2"]);
    const exif = Buffer.from("ffe100224578696600004d4d002a00000008000101120003000000010006000000000000", "hex");
    mo(checkWebp(await thBuf(f.own("p.jpg", Buffer.concat([jpg.subarray(0, 2),
      exif, jpg.subarray(2)])).id)), { w: 480, h: 960 });
    const bigPng = lavfi("testsrc2=s=1100x800:d=1", "b.png");
    const animW = lavfi("testsrc=s=1000x600:d=0.4:r=5", "a.webp", ["-c:v", "libwebp_anim",
      "-method", "0", "-quality", "50"]);
    const exifW = Buffer.from(animW);
    exifW[20] = (exifW[20]! & ~0x02) | 0x08;
    const chunk = (t: string, d: Buffer) => {
      const l = Buffer.alloc(4);
      l.writeUInt32BE(d.length, 0);
      return Buffer.concat([l, Buffer.from(t, "ascii"), d, Buffer.alloc(4)]);
    };
    const apng = Buffer.concat([bigPng.subarray(0, 33), chunk("tEXt", Buffer.alloc(72 << 10,
      65)), chunk("acTL", Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])), bigPng.subarray(33)]);
    const bomb = Buffer.from(bigPng);
    bomb.writeUInt32BE(20_000, 16);
    bomb.writeUInt32BE(20_000, 20);
    await each([
      ["s.png", lavfi("color=c=blue:s=320x240:d=1", "s.png"), IPNG, false],
      ["a.gif", lavfi("testsrc=s=1000x600:d=0.4:r=5", "a.gif", []), "image/gif", false],
      ["a.webp", animW, IWEBP, true], ["e.webp", exifW, IWEBP, true], ["ap.png", apng, IPNG, false],
      ["bm.png", bomb, IPNG, false], ["bd.png", Buffer.concat([bigPng.subarray(0,
        33), Buffer.alloc(160 << 10, 0xff)]), IPNG, false],
    ] as const, async ([name, bytes, mime, exact]) => {
      const r = await th(f.own(name, bytes).id);
      is(r.headers.get(CT), mime);
      if (exact) is(Buffer.from(await r.arrayBuffer()).equals(bytes), true);
    });
    const dis = await mediaSrv({ thumbnailsDir: "" });
    eq([(await dis.get(`${U}/${dis.own("b.png", bigPng).id}?variant=thumb`)).headers.get(CT),
      fs.existsSync(path.join(dis.root, "cache"))], [IPNG, false]);
    const secDir = useTempDir("kulo-tsec-");
    const upDir = path.join(secDir, "uploads");
    const st = new KuloUploadStore(upDir);
    const [aA, aB, aC] = [
      save(st, bigPng, { name: "a.png", ownerId: "owner" }),
      save(st, Buffer.concat([bigPng, Buffer.from("b")]), { name: "b.png", ownerId: "owner" }),
      save(st, Buffer.concat([bigPng, Buffer.from("c")]), { name: "c.png", ownerId: "owner" }),
    ];
    const [log, started, gate] = ["c.jsonl", "st", "gt"].map((n) => path.join(secDir,
      n)) as [string, string, string];
    const mkBin = (code: string) => makeExecutable(useTempDir("kulo-bin-"),
      "ff.mjs", `#!${process.execPath}\n${code}\n`);
    const mkCache = (sub: string, extra: Partial<ConstructorParameters<typeof MediaThumbnailCache>[0]>) => {
      const c = new MediaThumbnailCache({ dir: path.join(secDir, sub), uploadsDir: upDir, ...extra });
      registerCleanup(() => c.close());
      return c;
    };
    const wrap = mkBin([
      'import fs from "node:fs";import {spawnSync} from "node:child_process";',
      `fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(Object.keys(process.env))+"\\n");`,
      `const cs=[];for await(const c of process.stdin)cs.push(c);`,
      `if(fs.existsSync(${JSON.stringify(gate)})){fs.writeFileSync(${JSON.stringify(started)},"1");`
        + `while(fs.existsSync(${JSON.stringify(gate)}))await new Promise(r=>setTimeout(r,15));}`,
      `const r=spawnSync(${JSON.stringify(FFMPEG)},process.argv.slice(2),{input:Buffer.concat(cs),maxBuffer:8<<20});`,
      `if(r.stdout?.length)process.stdout.write(r.stdout);process.exit(r.status??1);`,
    ].join("\n"));
    stubEnv({ OPENAI_API_KEY: "sk-no", KULO_AUTH_TOKEN: "tok-no" });
    writeFile(gate, "1");
    const cache = mkCache("t", { ffmpegPath: wrap, maxConcurrency: 1, maxQueued: 0 });
    const [lA, lB] = [st.getUpload(aA.id)!, st.getUpload(aB.id)!];
    const gA = Promise.all([cache.getOrCreate(lA), cache.getOrCreate(lA), cache.getOrCreate(lA),
      cache.getOrCreate(lA)]);
    await waitFor(() => fs.existsSync(started), 4000);
    is(await cache.getOrCreate(lB), null);
    fs.rmSync(gate, { force: true });
    const resA = await gA;
    eq([resA[0]?.mimeType, new Set(resA.map((r) => r?.filePath)).size, (await cache.getOrCreate(lB))?.mimeType],
      [IWEBP, 1, IWEBP]);
    const envCalls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    len(envCalls, 2);
    envCalls.forEach((ks) => expect(ks).not.toEqual(expect.arrayContaining(["OPENAI_API_KEY",
      "KULO_AUTH_TOKEN"])));
    const slowC = mkCache("to", { ffmpegPath: mkBin("setTimeout(() => process.exit(0), 5000);"),
      timeoutMs: 250 });
    const missC = mkCache("ms", { ffmpegPath: path.join(secDir, "nope") });
    eq([await slowC.getOrCreate(lA), slowC.isDeterministicBypass(lA.record),
      await missC.getOrCreate(lA), await missC.getOrCreate(lB)], [null, false, null, null]);
    const [pDir, now] = [path.join(secDir, "pr"), 1_700_000_000_000];
    const files = ([
      [".att_x.a.tmp", 64, 600_000], [".att_y.b.tmp", 64, 10_000], [`att_missing01-0123456789abcdef.v${TV}.webp`, 2048, 120_000],
      [`${aA.id}-0123456789abcdef.v1.webp`, 2048, 120_000], [`${aA.id}-aaaaaaaaaaaaaaaa.v${TV}.webp`, 4000, 300_000],
      [`${aB.id}-bbbbbbbbbbbbbbbb.v${TV}.webp`, 4000, 200_000], [`${aC.id}-cccccccccccccccc.v${TV}.webp`, 4000, 10_000],
    ] as const).map(([n, sz, age]) => {
      const p = path.join(pDir, n);
      writeFile(p, Buffer.alloc(sz, 0x57));
      fs.utimesSync(p, (now - age) / 1000, (now - age) / 1000);
      return p;
    });
    await mkCache("pr", { maxCacheBytes: 9000, targetCacheBytes: 6000, now: () => now }).prune();
    eq(files.map((p) => fs.existsSync(p)), [false, true, false, false, false, false, true]);
    const mkRiff = (len: number, riffSz: number, four: string, cLen: number, extra?: string) => {
      const b = Buffer.alloc(len);
      b.write("RIFF", 0);
      b.writeUInt32LE(riffSz, 4);
      b.write(`WEBP${four}`, 8);
      b.writeUInt32LE(cLen, 16);
      if (extra) b.write(extra, 30);
      return b;
    };
    const [oddV, zeroR, noPx] = [mkRiff(268, 260, "VP8L", 247), mkRiff(268,
      0, "VP8L", 247), mkRiff(38, 30, "VP8X", 10, "EXIF")];
    eq([isValidWebpHeader(oddV.subarray(0, 20), oddV.length), isValidWebp(oddV),
      isValidWebpHeader(zeroR.subarray(0, 20), zeroR.length), isValidWebp(zeroR),
      isValidWebp(noPx)],
      [true, true, false, false, false]);
    const rgb = f.own("rgb.png", lavfi("nullsrc=s=1400x1050:d=1", "r.png", ["-vf",
      "geq=r='random(1)*255':g='random(2)*255':b='random(3)*255'", "-frames:v", "1"]));
    const rgba = f.own("rgba.png", lavfi("nullsrc=s=1200x900:d=1", "ra.png",
      ["-vf", "format=rgba,geq=r='random(1)*255':g='random(2)*255':b='random(3)*255':a='if(lt(X,600),128,255)'",
      "-frames:v", "1"]));
    const sha = f.store.getUpload(rgb.id)!.record.sha256!;
    writeFile(path.join(f.thumbsDir!, `${rgb.id}-${sha.slice(0, 16)}.v1.webp`), zeroR);
    const up = await th(rgb.id, { ...OWN, [INM]: `"thumb-v1-${sha}"` });
    eq([up.status, up.headers.get("etag")], [200, `"thumb-v${TV}-${sha}"`]);
    const rgbB = Buffer.from(await up.arrayBuffer());
    expect(rgbB.length).toBeGreaterThan(64 << 10);
    checkWebp(rgbB);
    eq([await f.st(`${U}/${rgb.id}?variant=thumb`, { ...OWN, [INM]: up.headers.get("etag")! }),
      checkWebp(await thBuf(rgba.id))], [304, { w: 960, h: 720, a: true }]);
    writeFile(path.join(f.thumbsDir!, `${rgb.id}-${sha.slice(0, 16)}.v${TV}.webp`), zeroR);
    const healed = await thBuf(rgb.id);
    expect(healed.length).toBeGreaterThan(64 << 10);
    checkWebp(healed);
  });

  it("publishes execution-node assets safely and blocks traversal/symlink/protected/abort/mut", async () => {
    const ok = <T>(value: T) => ({ ok: true as const, value });
    function exFix(bytes = Buffer.from("remote")) {
      const dir = useTempDir("kulo-ex-");
      const root = path.join(dir, "ws");
      const target = path.join(root, RPT);
      writeFile(target, "hub-local");
      const uploads = new KuloUploadStore(path.join(dir, "up"));
      const kinds = new Map<string, FileInfo["kind"]>([[root, "directory"], [target, "file"]]);
      const links = new Map<string, string>();
      const cErr = new Map<string, FileError>();
      const metaR: string[] = [];
      const reads: Array<{ offset: number; length: number }> = [];
      const closes: Context[] = [];
      const opens: Array<{ target: string; noFollow?: boolean }> = [];
      const st = { failAt: -1, mtimeMs: 10, onRead: undefined as (() => void) | undefined };
      const abs = (v: string) => path.posix.resolve(root, v);
      const canon = (v: string) => {
        let r = abs(v);
        links.forEach((to, k) => {
          r = r === k || r.startsWith(`${k}/`) ? `${to}${r.slice(k.length)}` : r;
        });
        return r;
      };
      const info = (v: string): FileInfo => ({ name: path.posix.basename(v),
        path: v, kind: kinds.get(v) ?? "file", size: bytes.length, mtimeMs: st.mtimeMs });
      const reader = {
        info: async () => ok(info(target)),
        read: async (offset: number, length: number) => {
          reads.push({ offset, length });
          if (reads.length === st.failAt) return { ok: false as const, error: new FileError("unknown", "read fail") };
          st.onRead?.();
          return ok(bytes.subarray(offset, offset + length));
        },
        close: async (c: Context) => { closes.push(c); },
      } as BinaryReader;
      const env = {
        id: "remote:1", cwd: root, absolutePath: async (v: string) => ok(abs(v)),
          joinPath: async (ps: string[]) => ok(path.posix.join(...ps)),
        canonicalPath: async (v: string) => (cErr.has(abs(v)) ? { ok: false as const,
          error: cErr.get(abs(v))! } : ok(canon(v))),
        fileInfo: async (v: string) => (metaR.push(v), ok(info(v))),
        openBinaryReader: async (v: string, o?: { noFollow?: boolean }) => (opens.push({ target: v,
          noFollow: o?.noFollow }), ok(reader)),
      } as unknown as ExecutionEnv;
      const api = { env, conversationId: 12, callId: "pub-1" } as Pick<ToolExecutionApi, "env" | "conversationId" | "callId">;
      const options: ExecutionAssetOptions = { allowedRoot: root, protectedPaths: [],
        trustedSandbox: true, ownerId: "local", scopeId: "conversation:12" };
      const pub = (v = RPT, c = CTX) => publishExecutionAsset({ path: v }, api, c, uploads, options);
      const deny = (v = RPT, ex: Record<string, unknown> = {}) => rej(pub(v),
        "asset_publication_denied", ex);
      return { dir, root, target, uploads, api, options, kinds, links, cErr,
        metaR, reads, opens, closes, st, pub, deny };
    }
    const f1 = exFix(Buffer.from("actual remote"));
    const a1 = await f1.pub();
    is(fs.readFileSync(f1.uploads.getUpload(a1.id)!.filePath, "utf8"), "actual remote");
    mo(f1.uploads.getUpload(a1.id)!.record, { referenceScopes: ["conversation:12"], ownerId: "local" });
    eq(f1.opens, [{ target: f1.target, noFollow: true }]);
    eq([(await f1.pub()).id, f1.reads.length, f1.closes.length], [a1.id, 1, 2]);
    const f2 = exFix(Buffer.alloc(700_000, "a"));
    await f2.pub();
    eq(f2.reads, [{ offset: 0, length: 262_144 }, { offset: 262_144, length: 262_144 },
      { offset: 524_288, length: 175_712 }]);
    const fd = exFix();
    await each(["../x", ".env", ".config/t", "credentials.json", "auth.json",
      "secrets.txt", "id_ed25519", "private.key", path.join(fd.dir, "out.txt")], (p) => fd.deny(p));
    fd.options.trustedSandbox = false;
    await fd.deny(RPT, { status: 403 });
    fd.options.trustedSandbox = true;
    await rej(publishExecutionAsset({ path: RPT }, { ...fd.api, env: undefined },
      CTX, fd.uploads, fd.options), "asset_publication_denied");
    const lnk = path.join(fd.root, "lnk");
    await each([
      [() => fd.kinds.set(fd.target, "directory"), RPT],
      [() => (fd.kinds.set(fd.target, "symlink"), fd.links.set(fd.target, path.join(fd.root,
        "o.txt"))), RPT],
      [() => (fd.kinds.set(fd.target, "file"), fd.links.set(fd.target, path.join(fd.dir,
        "priv.txt"))), RPT],
      [() => (fd.links.delete(fd.target), fd.kinds.set(lnk, "symlink"), fd.links.set(lnk,
        fd.root)), "lnk/report.txt"],
      [() => (fd.options.protectedPaths = [fd.target]), RPT],
    ] as const, ([mut, p]) => {
      mut();
      return fd.deny(p);
    });
    len(fd.opens, 0);
    const fP = exFix();
    const [idIn, idOut] = [path.join(fP.root, "identity"), path.join(fP.dir, "identity")];
    fP.options.protectedPaths = [idIn];
    fP.cErr.set(idIn, new FileError("permission_denied", "prot", idIn));
    await fP.deny("identity/a.md", { status: 403 });
    eq(fP.metaR, []);
    fP.options.protectedPaths = [idOut];
    fP.cErr.set(idOut, new FileError("permission_denied", "prot", idOut));
    is((await fP.pub()).name, RPT);
    fP.cErr.set(idOut, new FileError("unknown", "node lost"));
    await expect(fP.pub()).rejects.toThrow("node lost");
    fP.cErr.delete(idOut);
    fP.cErr.set(fP.target, new FileError("permission_denied", "cand denied"));
    await expect(fP.pub()).rejects.toThrow("cand denied");
    const ac1 = new AbortController();
    ac1.abort();
    await rej(exFix().pub(RPT, withAbortSignal(ac1.signal, CTX)), "asset_publication_aborted");
    const fMid = exFix(Buffer.alloc(700_000, "a"));
    const ac2 = new AbortController();
    fMid.st.onRead = () => ac2.abort();
    await rejSt(fMid.pub(RPT, withAbortSignal(ac2.signal, CTX)), 499);
    eq([fs.readdirSync(fMid.uploads.dir), fMid.closes[0]!.abortSignal], [[], undefined]);
    const fRd = exFix(Buffer.alloc(700_000, "a"));
    fRd.st.failAt = 2;
    await expect(fRd.pub()).rejects.toThrow("read fail");
    const fMut = exFix();
    fMut.st.onRead = () => (fMut.st.mtimeMs += 1);
    await rej(fMut.pub(), "asset_changed", { status: 409 });
    eq([fs.readdirSync(fRd.uploads.dir), fs.readdirSync(fMut.uploads.dir)], [[], []]);
  });

  it("inspects managed assets (image/HTML/text/transcript/OOXML/errors) and cat manifest", () => {
    const dir = useTempDir("kulo-insp-");
    const up = new KuloUploadStore(path.join(dir, "up"));
    const insp = (assetId: string, o: { offset?: number; limit?: number } = {}) => inspectAssetContent({ assetId, ...o }, up);
    const img = save(up, PNG, { name: "r.png", mimeType: IPNG, ownerId: "agent:7" });
    const iRes = insp(img.id);
    mo(iRes.details, { asset: img, inspection: "image", contentProvided: true });
    eq(iRes.output?.[1], { type: "image", mimeType: IPNG, data: PNG64 });
    expect(JSON.stringify(iRes)).not.toMatch(new RegExp(`${dir}|agent:7`));
    errSt(() => insp(img.id, { offset: 1 }), 400);
    errSt(() => insp(img.id, { limit: 4 }), 400);
    const html = `<!DOCTYPE html><body>${"待审核的正文".repeat(9000)}</body>`;
    const hA = save(up, html, { name: "i.html", mimeType: "text/html" });
    let [off, joined, pages] = [0, "", 0];
    while (true) {
      const d = insp(hA.id, { offset: off }).details as { text: string; nextOffset: number | null; truncated: boolean };
      expect(d.text.length).toBeLessThanOrEqual(12_000);
      joined += d.text;
      pages += 1;
      if (d.nextOffset === null) {
        is(d.truncated, false);
        break;
      }
      off = d.nextOffset;
    }
    eq([pages > 1, joined === html], [true, true]);
    const js = save(up, "const answer = 42;", { name: "c.js", mimeType: "application/javascript" });
    mo(insp(js.id, { offset: 6, limit: 6 }).details, { text: "answer", nextOffset: 12, truncated: true });
    mo(insp(js.id, { offset: 18 }).details, { text: "", nextOffset: null, truncated: false });
    errSt(() => insp(js.id, { offset: 19 }), 416);
    const pk = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3]);
    ([
      ["a.zip", "application/zip"], ["a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["a.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
        ["a.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ] as const).forEach(([name, mime]) => {
      const a = save(up, pk, { name, mimeType: name.endsWith(".zip") ? mime : "application/octet-stream" });
      mo(a, { kind: "file", mimeType: mime });
      const r = insp(a.id);
      mo(r.details, { inspection: "metadata", contentProvided: false });
      has(r, "未解码");
    });
    const sp = save(up, wav(), { name: "s.wav", mimeType: AWAV });
    const bigTr = "转写内容".repeat(10_000);
    up.saveTranscript(sp.id, { text: bigTr, status: "ready" });
    const tr = insp(sp.id, { offset: 0, limit: 4 });
    mo(tr.details, { inspection: "transcript", contentProvided: false, transcriptProvided: true,
      text: "转写内容", nextOffset: 4 });
    eq([(tr.details as { asset: Record<string, unknown> }).asset.transcript,
      JSON.stringify(tr).includes("音视频内容未解码"), JSON.stringify(tr).includes(bigTr)],
      [undefined, true, false]);
    const rdSpy = vi.spyOn(up, "readUploadBytes");
    [{ offset: -1 }, { offset: 0.5 }, { offset: NaN }, { offset: Number.MAX_SAFE_INTEGER + 1 },
      { limit: 0 }, { limit: -1 }, { limit: 0.5 }, { limit: 24_001 }, { limit: Infinity }]
      .forEach((bad) => errSt(() => insp("att_miss", bad), 400));
    times(rdSpy, 0);
    const del = save(up, "x", "d.txt");
    fs.unlinkSync(up.getUpload(del.id)!.filePath);
    const mut = save(up, "expected", "m.txt");
    fs.writeFileSync(up.getUpload(mut.id)!.filePath, Buffer.alloc(mut.size, "x"));
    const badU = save(up, Buffer.from([0xc3, 0x28]), { name: "b.txt", mimeType: "text/plain" });
    ([["att_miss", 404], [del.id, 404], [mut.id, 409], [badU.id, 422]] as const).forEach(([id, code]) => errSt(() => insp(id), code));
    const nt = save(up, "hi", "n.txt");
    rdSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error(`EACCES: ${dir}/p`), { code: "EACCES" });
    });
    let err: unknown;
    try {
      insp(nt.id);
    } catch (e) {
      err = e;
    }
    mo(err, { status: 403 });
    no(String(err), dir);
    const boom = new Error("unexpected");
    rdSpy.mockImplementationOnce(() => {
      throw boom;
    });
    thr(() => insp(nt.id), boom);
    const catDir = fileURLToPath(new URL("../packages/web/public/mascots/cat/", import.meta.url));
    const man = readJson<{
      displaySize: number; runtimeImageBytes: number; paper: { file: string };
      appearanceCrops: Array<{ id: string; crop: number[]; pixelRatio: number }>;
      sheets: Array<{ file: string; width: number; height: number; sha256: string; cellSize: number }>;
    }>(catDir, "manifest.json");
    const cssSz = (rel: string, sel: string) => {
      const b = fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)),
        "utf8").match(new RegExp(`\\.${sel}\\s*\\{([^}]+)\\}`))![1]!;
      const w = Number(b.match(/\bwidth:\s*(\d+)px/)![1]);
      is(w, Number(b.match(/\bheight:\s*(\d+)px/)![1]));
      return w;
    };
    const vp8l = (b: Buffer) => {
      for (let o = 12; o + 8 <= b.length;) {
        const [t, sz] = [b.toString("ascii", o, o + 4), b.readUInt32LE(o + 4)];
        if (t === "VP8L") {
          const { w, h } = vp8lAt(b, o + 9);
          return { width: w, height: h };
        }
        expect(t).not.toBe("VP8 ");
        o += 8 + sz + (sz & 1);
      }
      throw new Error("Missing VP8L");
    };
    eq([
      CAT_APPEARANCES.length, new Set(CAT_APPEARANCES.map((a) => a.id)).size,
        new Set(CAT_APPEARANCES.map((a) => `${a.sheet}:${a.row}`)).size, CAT_SHEET_URLS.length,
      man.displaySize, cssSz("../packages/web/src/features/topics/agent-terminal.css",
        "kulo-agent-profile-avatar"),
      cssSz("../packages/web/src/components/cat-picker.css", "kulo-cat-picker-thumbnail"),
        Math.min(...CAT_APPEARANCES.map(({ id }) => getCatAppearanceCrop(id)[2])),
    ], [24, 24, 24, 6, 64, 64, 64, 276]);
    CAT_APPEARANCES.forEach((a, i) => {
      const crop = getCatAppearanceCrop(a.id);
      eq(man.appearanceCrops[i], { id: a.id, crop, pixelRatio: crop[2] / 64 });
      expect(crop[2]).toBeGreaterThanOrEqual(256);
      if (a.sheet === 5) eq(crop, [0, 0, man.sheets[5]!.cellSize]);
    });
    let total = 0;
    man.sheets.forEach((sh, i) => {
      is(CAT_SHEET_URLS[i], `/mascots/cat/${sh.file}`);
      const bytes = fs.readFileSync(path.join(catDir, sh.file));
      eq([vp8l(bytes), createHash("sha256").update(bytes).digest("hex")], [{ width: sh.width,
        height: sh.height }, sh.sha256]);
      total += bytes.length;
    });
    const paper = fs.readFileSync(path.join(catDir, man.paper.file));
    eq([vp8l(paper), total + paper.length, total + paper.length < (6 << 20)],
      [{ width: 192, height: 192 }, man.runtimeImageBytes, true]);
  });
});
