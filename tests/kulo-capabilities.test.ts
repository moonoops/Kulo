import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { BrowserRequest, BrowserResult, CapabilityConfigurationInput as CapIn } from "@kulo/protocol";
import { KuloCapabilities, KuloCapabilitiesDoc, type KuloCapabilitiesOptions } from "../packages/hub/src/capabilities.js";
import type { KuloModelConfig } from "../packages/hub/src/config.js";
import { FileCredentialStore, KuloProviderManager } from "../packages/hub/src/providers.js";
import { makeApiKeyCred, makeEnvDescriptor, makeOAuthCred } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { autoCleanup, useTempDir } from "./helpers/temp-env.js";

const KEY = "media-key-1";
const FLARE = "gpt-image-2.6-flare";
const SUN = "gpt-image-2.6-sunburst";
const NANO = "gemini-nano-banana-2.1";
const VTX = "https://aiplatform.googleapis.com";
const PNG_PROF = { formats: ["png" as const], supportsEdit: false, maxReferences: 0 };
const str = (v: unknown) => JSON.stringify(v);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const rej = (p: Promise<unknown>, m: object) => expect(p).rejects.toMatchObject(m);
const rejC = (p: Promise<unknown>, code: string) => rej(p, { code });
const rejS = (p: Promise<unknown>, status: number) => rej(p, { status });
const runSeq = async <T>(xs: readonly T[], fn: (x: T) => Promise<unknown>) => {
  for (const x of xs) {
    await fn(x);
  }
};
const img = (commandId: string, x: Partial<CapIn> = {}): CapIn =>
  ({ commandId, name: "图", adapter: "openai-image", modelId: FLARE, ...x });
const flowIn = (commandId: string, x: Partial<CapIn> = {}): CapIn =>
  img(commandId, { adapter: "flow-browser", modelId: "default", browserEnvId: "b-mac", ...x });
const mCfg = (baseUrl: string): KuloModelConfig => ({
  baseUrl, apiMode: "openai-completions", defaultModel: "tm", thinkingLevel: "off", contextWindow: 64_000, gatewayDisabled: true,
  compaction: { enabled: false, reserveTokens: 1, keepRecentTokens: 1, backgroundTokens: 1 },
  customProviders: [{ id: "api-img", name: "C", api: "openai-completions", baseUrl, models: [{ id: "tm" }] }],
});
const models = createModels();
models.setProvider(fauxProvider({ provider: "cp", models: [{ id: "t" }] }).provider);

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
});
afterEach(() => vi.restoreAllMocks());

async function fx(o: {
  dir?: string; sqlite?: boolean; now?: () => number;
  browser?: (e: string, r: BrowserRequest) => Promise<BrowserResult>;
  fetch?: typeof fetch; resolveProviderApiKey?: KuloCapabilitiesOptions["resolveProviderApiKey"];
} = {}) {
  const dir = o.dir ?? useTempDir("kulo-cap-");
  const st = o.sqlite || o.dir ? await openNodeSqliteStorage(path.join(dir, "s.sqlite")) : new MemoryStorage();
  const h = await Harness.open(st, { models, registry: createRegistry() }, BG);
  const close = autoCleanup(() => h.close(BG));
  await h.root(BG, { agent: { model: { provider: "cp", modelId: "t" } } });
  const creds = new FileCredentialStore(path.join(dir, "creds.json"));
  const envs = [makeEnvDescriptor({ id: "b-mac", capabilities: ["flow-browser"] })];
  const browser = o.browser ?? vi.fn(async (_e, r) => ({ status: "ready" as const, profileRef: r.profileRef }));
  const http = (o.fetch ?? vi.fn(async (u) => {
    const id = decodeURIComponent(String(u).split("/").at(-1)!);
    return new Response(str({ id }), { headers: { "content-type": "application/json" } });
  })) as typeof fetch;
  const caps = new KuloCapabilities({
    harness: h, credentials: creds, envs: () => envs, browser, fetch: http, now: o.now, resolveProviderApiKey: o.resolveProviderApiKey,
  });
  const cfg = (cmd: string, x?: Partial<CapIn>) => caps.configure(img(cmd, x));
  const reqIn = (id: string, kind: "secret" | "browser" = "secret", c = "c-a") => caps.requestInput(id, kind, c);
  const subIn = (id: string, c = "c-a", pay: Record<string, unknown> = { secret: KEY }) => caps.submitInput(id, c, pay);
  const auth = async (id: string, client = "c-a", secret = KEY) => {
    const inp = await reqIn(id, "secret", client);
    await subIn(inp.id, client, { secret });
    return inp;
  };
  const rev = async (id: string) => (await caps.snapshot()).capabilities.find((c) => c.id === id)!.revision;
  const resId = async (...a: Parameters<KuloCapabilities["resolve"]>) => (await caps.resolve(...a)).capability.id;
  const chk = async (id: string) => (await caps.check(id)).status;
  return { dir, h, creds, envs, browser, http, caps, cfg, reqIn, subIn, auth, rev, resId, chk, close };
}

describe("media capability registry & direct Flow HTTP", () => {
  it("validates profiles, formats, defaults, custom adapters & legacy hydration", async () => {
    const { caps, cfg, http, chk } = await fx();
    await rejC(cfg("no", { modelId: "fut" }), "image_profile_required");
    const prof = {
      formats: ["webp" as const], supportsEdit: false, maxReferences: 0,
      parameters: [{ key: "steps", label: "s", type: "number" as const, minimum: 1, maximum: 30, default: 12 }],
    };
    const cus = await cfg("ok", { modelId: "fut", imageProfile: prof, defaults: { format: "webp", custom: { steps: 20 } } });
    mo(cus, { modelId: "fut", formats: ["webp"], supportsEdit: false, defaults: { custom: { steps: 20 } } });

    const inv = { code: "invalid_image_configuration" };
    await runSeq([
      ["hi", { modelId: "fut", imageProfile: cus.imageProfile, defaults: { format: "webp", custom: { steps: 90 } } }, inv],
      ["sec", { defaults: { custom: { api_key: "priv-k" } } }, inv],
      ["jpg", { defaults: { format: "jpeg", background: "transparent" } }, { status: 400 }],
      ["png", { defaults: { format: "png", outputCompression: 80 } }, { status: 400 }],
      ["gif", { defaults: { format: "gif", frameCount: 20 } }, { status: 400 }],
      ["sz", { modelId: "gpt-image-1.5", defaults: { size: "1536x864" } }, inv],
      ["4k", { adapter: "gemini-image", modelId: "gemini-3.1-flash-lite-image", defaults: { size: "4K" } }, inv],
      ["al", { modelId: "gpt-image-2.6" }, { code: "image_profile_required" }],
      ["dl", { modelId: "dall-e-3" }, { code: "unsupported_media_model" }],
    ] as Array<[string, Partial<CapIn>, object]>, ([id, x, m]) => rej(cfg(id, x), m));
    expect(str(await caps.snapshot())).not.toContain("priv-k");

    const def = await cfg("def", { defaults: { format: "png", quality: "high", background: "transparent", complexity: "high" } });
    mo(def.defaults, { quality: "high", background: "transparent", complexity: "high" });
    const [old, sun, goo] = await Promise.all([
      cfg("old", { modelId: "gpt-image-1.5" }), cfg("sun", { modelId: SUN }), cfg("goo", { adapter: "gemini-image", modelId: NANO }),
    ]);
    eq([old.formats.includes("gif"), sun.formats.includes("gif"), sun.formats.includes("svg"), goo.formats, goo.supportsEdit],
      [false, true, true, ["jpeg", "png"], true]);
    await rejC(caps.resolve(goo.id, "image", "gif"), "unsupported_media_format");
    await expect(caps.configure({ ...img("f"), formats: ["gif"] } as CapIn)).rejects.toThrow("不支持的字段");
    await expect(caps.configure({ ...img("k"), apiKey: KEY } as CapIn)).rejects.toThrow("保密输入");
    await runSeq(["file:///t", "https://u:p@e.com/v1", "https://e.com/v1?k=s", "https://e.com/v1#s", "bad"], (baseUrl) =>
      rejS(cfg(`u-${baseUrl}`, { baseUrl }), 400));

    const ca = {
      auth: { type: "none" as const },
      generate: { path: "gen", body: { model: "{{model}}", prompt: "{{prompt}}" } },
      response: { imagesPath: "images", base64Path: "data" },
    };
    const freeIn: CapIn = {
      commandId: "free", name: "C", adapter: "custom-image", baseUrl: "https://cus.example/api",
      modelId: "nm", imageProfile: PNG_PROF, customAdapter: ca,
    };
    const free = await caps.configure(freeIn);
    eq([await caps.apiKey(free.connectionId), await chk(free.id), vi.mocked(http).mock.calls.length], ["", "unverified", 0]);
    await runSeq([["xo", { path: "https://x.ex/g", body: {} }], ["xs", { path: "g", body: { api_key: "s" } }]] as const, ([id, gen]) =>
      rej(caps.configure({ ...freeIn, commandId: id, customAdapter: { ...ca, generate: gen } }), inv));

    const f2 = await fx();
    const leg = await f2.cfg("leg");
    await f2.auth(leg.id);
    await f2.h.commit(async (tx) => {
      const r = (await tx.doc(KuloCapabilitiesDoc)).capabilities[leg.id]!;
      delete r.imageProfile;
      delete r.defaults;
      r.formats = ["png"];
    }, BG);
    await f2.caps.initialize();
    const rest = (await f2.caps.snapshot()).capabilities[0]!;
    mo(rest, { connectionId: leg.connectionId, allowTaskGeneration: true, defaults: { format: "png", quality: "auto" } });
    eq([rest.formats.includes("gif"), await f2.caps.apiKey(rest.connectionId)], [true, KEY]);
  });

  it("routes by preferences, params, rules & required defaults, sharing connections", async () => {
    let t = 1000;
    const { caps, cfg, auth, rev, resId } = await fx({ now: () => ++t });
    const tg = { allowTaskGeneration: true };
    const det = await cfg("det", { modelId: SUN, isDefault: true, ...tg });
    const fast = await cfg("fast", tg);
    const goo = await cfg("goo", { adapter: "gemini-image", modelId: NANO, ...tg });
    eq([det.connectionId === fast.connectionId, (await caps.snapshot()).connections.length], [true, 2]);
    await auth(det.id);
    await auth(goo.id);
    await runSeq([
      [[undefined, "image", undefined, { preference: "speed" }], fast.id],
      [[undefined, "image", undefined, { parameters: { size: "4K" } }], goo.id],
      [[undefined, "image", undefined, { preference: "quality", parameters: { background: "transparent" } }], det.id],
      [[undefined, "image", "gif"], det.id],
    ] as Array<[Parameters<typeof resId>, string]>, async ([args, want]) => is(await resId(...args), want));

    const b = await caps.routingSettings();
    const rule = { id: "p", name: "海报", capabilityId: goo.id, enabled: true, keywords: ["海报"] };
    const cmd = { commandId: "p", expectedRevision: b.revision, settings: { ...b.settings, rules: [rule] } };
    const saved = await caps.configureRouting(cmd);
    eq([
      await resId(undefined, "image", undefined, { prompt: "做海报" }),
      await resId(det.id, "image", undefined, { prompt: "做海报" }),
      (await caps.configureRouting(cmd)).settings,
    ], [goo.id, det.id, saved.settings]);
    await rejC(caps.configureRouting({ ...cmd, commandId: "stale" }), "capability_revision_conflict");

    const rDet = await rev(det.id);
    eq([
      (await caps.setEnabled(det.id, false, rDet, "dis")).status,
      (await caps.setEnabled(det.id, false, rDet, "dis")).status,
      await resId(undefined, "image"),
    ], ["disabled", "disabled", fast.id]);
    await rejC(caps.resolve(det.id, "image"), "media_capability_disabled");

    const fR = await fx();
    const rc = await fR.cfg("req", {
      modelId: "nm", ...tg,
      imageProfile: {
        ...PNG_PROF,
        parameters: [
          { key: "steps", label: "s", type: "number", required: true, minimum: 1, maximum: 30 },
          { key: "seed", label: "z", type: "number" },
        ],
      },
      defaults: { format: "png", custom: { steps: 18, seed: 1 } },
    });
    await fR.auth(rc.id);
    eq([await fR.resId(undefined, "image", undefined, { parameters: { custom: { seed: 7 } } }), await fR.resId(undefined, "image", undefined, {})],
      [rc.id, rc.id]);
  });

  it("reuses provider keys, isolates origin/OAuth, dedups, persists & retries cleanup", async () => {
    let mgr!: KuloProviderManager;
    const f = await fx({ resolveProviderApiKey: (id, u) => mgr.resolveProbeApiKey(id, u) });
    const c = f.caps;
    mgr = new KuloProviderManager({ stateDir: f.dir, credentials: f.creds });
    const o1 = "https://one.example/v1";
    const o2 = "https://two.example/v1";
    const cp = { credentialProviderId: "api-img" };
    mgr.syncProviders(mCfg(o1), {});
    await f.creds.modify("api-img", async () => makeApiKeyCred(KEY, { KULO_API_KEY_ORIGIN: "https://one.example" }));

    const ref = await f.cfg("ref", { baseUrl: o1, ...cp });
    eq([await c.apiKey(ref.connectionId), (await f.creds.list()).length], [KEY, 1]);
    await rej(f.reqIn(ref.id), { status: 409, code: "capability_credential_source_conflict" });

    const sib = await f.cfg("sib", { baseUrl: o1 });
    await f.auth(sib.id, "c-a", "sib-k");
    const ind = await f.cfg("nk", { id: ref.id, expectedRevision: await f.rev(ref.id), baseUrl: o1, credentialProviderId: null });
    eq([ind.connectionId !== sib.connectionId, ind.status], [true, "needs_auth"]);
    await f.auth(ind.id, "c-a", "own-k");
    const ren = await f.cfg("ren", { id: ind.id, expectedRevision: await f.rev(ind.id), name: "R", baseUrl: o1 });
    eq([ren.connectionId, await c.apiKey(ren.connectionId), await c.apiKey(sib.connectionId)], [ind.connectionId, "own-k", "sib-k"]);
    expect(str(await f.h.snapshot(KuloCapabilitiesDoc, BG))).not.toMatch(new RegExp(`${KEY}|own-k`));

    const unav = "capability_provider_credential_unavailable";
    const ref2 = await f.cfg("r2", { baseUrl: o1, ...cp });
    mgr.syncProviders(mCfg(o2), {});
    await rejC(c.apiKey(ref2.connectionId), "media_credential_missing");
    await runSeq([["d1", o1], ["d2", o2]] as const, ([id, baseUrl]) => rejC(f.cfg(id, { baseUrl, ...cp }), unav));
    mgr.syncProviders(mCfg(o1), {});
    await f.creds.modify("api-img", async () => makeOAuthCred("a", "r", Date.now() + 60_000));
    await rejC(c.apiKey(ref2.connectionId), "media_credential_missing");
    await rejC(f.cfg("oa", { baseUrl: o1, ...cp }), unav);
    await c.remove(ref2.id, await f.rev(ref2.id), "rm-r2");
    is((await f.creds.read("api-img"))?.type, "oauth");

    let now = 1000;
    const fd = await fx({ sqlite: true, now: () => now });
    const cd = fd.caps;
    const inp = img("once");
    const [a, b] = await Promise.all([cd.configure(inp), cd.configure(inp)]);
    is(b.id, a.id);
    const req = await fd.reqIn(a.id);
    eq([(await fd.reqIn(a.id)).id, await cd.listInputs(), await cd.listInputs("c-b")], [req.id, [], []]);
    await rejS(fd.subIn(req.id, "c-b"), 403);
    await fd.subIn(req.id);
    await fd.subIn(req.id, "c-a", { secret: "replay" });
    const exp = await fd.reqIn(a.id);
    now = exp.expiresAt + 1;
    await rejC(fd.subIn(exp.id, "c-a", { secret: "late" }), "capability_input_expired");

    const snap0 = await cd.snapshot();
    await fd.close();
    const re = await fx({ dir: fd.dir });
    const cr = re.caps;
    eq([await cr.snapshot(), await cr.apiKey(a.connectionId), (await cr.configure(inp)).id], [snap0, KEY, a.id]);
    await rej(cr.configure({ ...inp, name: "diff" }), { status: 409, code: "capability_command_conflict" });

    const c2 = await re.cfg("s2", { modelId: "gpt-image-1.5" });
    const oldIn = await re.reqIn(a.id);
    await rejS(re.cfg("st", { id: a.id, expectedRevision: a.revision, baseUrl: o2 }), 409);
    const chg = await re.cfg("co", { id: a.id, expectedRevision: await re.rev(a.id), baseUrl: o2 });
    eq([chg.status, await cr.apiKey(c2.connectionId)], ["needs_auth", KEY]);
    await rejS(re.subIn(oldIn.id, "c-a", { secret: "s" }), 409);
    await cr.remove(chg.id, chg.revision, "rm-c");
    const c2r = await re.rev(c2.id);
    const del = re.creds.delete.bind(re.creds);
    vi.spyOn(re.creds, "delete").mockRejectedValueOnce(new Error("fail")).mockImplementation(del);
    await rejC(cr.remove(c2.id, c2r, "rm-l"), "capability_cleanup_pending");
    await expect(cr.remove(c2.id, c2r, "rm-l")).resolves.toMatchObject({ capabilities: [], connections: [] });
    eq(await re.creds.list(), []);
  });

  it("checks metadata, origin binding, Flow browser sessions, Vertex healing & direct HTTP", async () => {
    const f = await fx();
    const { caps: c, chk } = f;
    const mockHttp = (b: string, status = 200) => vi.mocked(f.http).mockResolvedValueOnce(new Response(b, { status }));
    const cap = await f.cfg("meta");
    await f.auth(cap.id);
    is(await chk(cap.id), "ready");
    expect(f.http).toHaveBeenCalledWith(
      `https://api.openai.com/v1/models/${FLARE}`,
      expect.objectContaining({ method: "GET", headers: { Authorization: `Bearer ${KEY}` }, redirect: "error" }),
    );

    const goo = await f.cfg("mg", { adapter: "gemini-image", modelId: NANO });
    await f.auth(goo.id);
    mockHttp(str({ name: `models/${NANO}` }));
    is(await chk(goo.id), "ready");
    expect(f.http).toHaveBeenLastCalledWith(
      `https://generativelanguage.googleapis.com/v1beta/models/${NANO}`,
      expect.objectContaining({ headers: { "x-goog-api-key": KEY } }),
    );

    mockHttp("no", 404);
    eq([await chk(cap.id), await f.resId(cap.id, "image")], ["unverified", cap.id]);
    vi.mocked(f.http).mockRejectedValueOnce(new Error(`leak ${KEY}`));
    const err = await c.check(cap.id);
    eq([err.status, str(err).includes(KEY)], ["error", false]);
    await rejC(c.resolve(cap.id, "image"), "media_capability_error");
    mockHttp("no", 401);
    is(await chk(cap.id), "needs_auth");

    await rejC(c.apiKey(cap.connectionId, "https://other.example"), "media_connection_changed");
    const cRef = (await f.h.snapshot(KuloCapabilitiesDoc, BG))!.connections[cap.connectionId]!.credentialRef!;
    await f.creds.modify(cRef, async () => makeApiKeyCred(KEY, { KULO_API_KEY_ORIGIN: "https://other.example" }));
    await rejC(c.apiKey(cap.connectionId), "media_credential_missing");
    is(await chk(cap.id), "needs_auth");

    let loggedIn = false;
    let now = 1000;
    const brw = vi.fn(async (_e: string, r: BrowserRequest): Promise<BrowserResult> => ({
      status: r.action === "open" || !loggedIn ? "needs_login" : "ready", profileRef: r.profileRef,
    }));
    const ff = await fx({ browser: brw, now: () => now });
    const fc = ff.caps;
    await runSeq([
      [() => {}, flowIn("fm", { browserEnvId: "miss" }), "browser_device_offline"],
      [() => void (ff.envs[0]!.capabilities = []), flowIn("fi"), "browser_dependency_missing"],
      [() => void (ff.envs[0]!.capabilities = ["flow-browser"]), flowIn("fo"), "browser_device_offline"],
    ] as Array<[() => void, CapIn, string]>, async ([prep, req, code]) => {
      prep();
      req.commandId === "fo" && (ff.envs[0]!.online = false);
      await rejC(fc.configure(req), code);
    });
    ff.envs[0]!.online = true;

    const fl = await fc.configure(flowIn("flow", { allowTaskGeneration: true }));
    mo(fl, { kind: "video", formats: ["mp4"], status: "unverified" });
    await rejC(fc.apiKey(fl.connectionId), "browser_has_no_api_key");
    await rejS(ff.reqIn(fl.id, "secret"), 400);
    const bi = await ff.reqIn(fl.id, "browser");
    await rejC(ff.subIn(bi.id, "c-b", {}), "capability_input_forbidden");
    await rejC(ff.subIn(bi.id, "c-a", {}), "browser_login_pending");
    loggedIn = true;
    await ff.subIn(bi.id, "c-a", {});
    is((await fc.resolve(fl.id, "video")).capability.status, "ready");
    const bx = await ff.reqIn(fl.id, "browser");
    now = bx.expiresAt + 1;
    await rejC(ff.subIn(bx.id, "c-a", {}), "capability_input_expired");

    await runSeq(["needs_auth", "offline"] as const, async (cached) => {
      loggedIn = cached === "offline";
      ff.envs[0]!.online = cached !== "offline";
      is(await ff.chk(fl.id), cached);
      loggedIn = true;
      ff.envs[0]!.online = true;
      is((await fc.resolve(undefined, "video", "mp4", { prompt: "v" })).capability.status, "ready");
    });
    ff.envs[0]!.online = false;
    await rejC(fc.resolve(fl.id, "video"), "media_capability_offline");
    is((await fc.setEnabled(fl.id, false, await ff.rev(fl.id), "do")).status, "disabled");

    const fR = await fx({ browser: vi.fn(async (_e, r) => ({ status: "needs_review" as const, profileRef: r.profileRef })) });
    const rv = await fR.caps.configure(flowIn("fr", { modelId: "Veo 3.1 - Quality" }));
    await rejC(fR.caps.resolve(rv.id, "video"), "media_capability_unverified");

    const fv = await fx({
      resolveProviderApiKey: async (id, u) => (id === "api-v" && new URL(u).origin === VTX ? KEY : undefined),
    });
    const vUrl = `${VTX}/v1/projects/demo-proj/locations/global`;
    const vc = await fv.cfg("v", { adapter: "vertex-image", modelId: `publishers/google/models/${NANO}`, baseUrl: vUrl, credentialProviderId: "api-v" });
    eq([vc.modelId, await fv.chk(vc.id), vi.mocked(fv.http).mock.calls.length], [NANO, "unverified", 0]);
    const baseCap = { kind: "image" as const, enabled: true, isDefault: false, allowTaskGeneration: true, maxOutputs: 1, revision: 1, createdAt: 1, updatedAt: 1 };
    const cusA = {
      auth: { type: "api-key" as const, header: "x-goog-api-key" },
      generate: { path: "c", body: { prompt: "{{prompt}}" } }, response: { imagesPath: "data", base64Path: "b64" },
    };
    const vId = "media-legacy-vertex";
    await fv.h.commit(async (tx) => {
      const s = await tx.doc(KuloCapabilitiesDoc);
      const baseC = { baseUrl: `${VTX}/v1beta`, origin: VTX, credentialProviderId: "api-v", revision: 1 };
      s.connections[vId] = { ...baseC, id: vId, name: "V", adapter: "gemini-image" };
      s.capabilities["cv"] = {
        ...baseCap, id: "cv", name: "N", connectionId: vId, modelId: `models/${NANO}`,
        formats: ["jpeg", "png"], supportsEdit: true, status: "error", error: "404",
      };
      s.connections["cus-v"] = { ...baseC, id: "cus-v", name: "C", adapter: "custom-image", customAdapter: cusA };
      s.capabilities["cc"] = {
        ...baseCap, id: "cc", name: "C", connectionId: "cus-v", modelId: "cm",
        formats: ["png"], supportsEdit: false, status: "unverified", imageProfile: PNG_PROF,
      };
      s.revision++;
    }, BG);
    await fv.caps.initialize();
    await fv.caps.syncProviderImageModels([{
      id: "api-v", name: "V", api: "google-vertex", preset: "google-vertex",
      baseUrl: VTX, vertexProject: "demo-proj", vertexLocation: "global", models: [],
    }]);
    const vs = await fv.caps.snapshot();
    mo(vs.connections.find((x) => x.id === vId), { adapter: "vertex-image", baseUrl: vUrl });
    mo(vs.capabilities.find((x) => x.id === "cv"), { modelId: NANO, status: "unverified" });
    is(vs.connections.find((x) => x.id === "cus-v")?.baseUrl, `${VTX}/v1beta`);

    const hf = await createHubFixture({
      prefix: "kulo-fl-", http: true,
      config: { enableLocalEnv: false, model: { defaultProvider: "openai", defaultModel: "", apiKey: "" } },
    });
    const dev = makeEnvDescriptor({ id: "mac-local", name: "Mac", capabilities: ["flow-browser"] });
    vi.spyOn(hf.hub.envManager, "listEnvs").mockImplementation(() => [structuredClone(dev)]);
    vi.spyOn(hf.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === dev.id ? structuredClone(dev) : undefined));
    const bSpy = vi.spyOn(hf.hub.envManager, "requestBrowser").mockResolvedValue({ status: "needs_login", profileRef: "f" });
    const r = await hf.api!.post<{ capability: { allowTaskGeneration: boolean }; input?: object }>(
      "/api/capabilities/flow", { clientId: "tab", envId: "mac-local", commandId: "df-1" },
    );
    eq([r.status, r.data.capability.allowTaskGeneration, bSpy.mock.calls.length > 0], [200, true, true]);
    mo(r.data.input, { kind: "browser", envId: "mac-local" });
  });
});
