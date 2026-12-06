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
const rej = (p: Promise<unknown>, m: object) => expect(p).rejects.toMatchObject(m);
const rejC = (p: Promise<unknown>, code: string) => rej(p, { code });
const rejS = (p: Promise<unknown>, status: number) => rej(p, { status });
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
    expect(cus).toMatchObject({ modelId: "fut", formats: ["webp"], supportsEdit: false, defaults: { custom: { steps: 20 } } });

    const inv = { code: "invalid_image_configuration" };
    const bads: Array<[string, Partial<CapIn>, object]> = [
      ["hi", { modelId: "fut", imageProfile: cus.imageProfile, defaults: { format: "webp", custom: { steps: 90 } } }, inv],
      ["sec", { defaults: { custom: { api_key: "priv-k" } } }, inv],
      ["jpg", { defaults: { format: "jpeg", background: "transparent" } }, { status: 400 }],
      ["png", { defaults: { format: "png", outputCompression: 80 } }, { status: 400 }],
      ["gif", { defaults: { format: "gif", frameCount: 20 } }, { status: 400 }],
      ["sz", { modelId: "gpt-image-1.5", defaults: { size: "1536x864" } }, inv],
      ["4k", { adapter: "gemini-image", modelId: "gemini-3.1-flash-lite-image", defaults: { size: "4K" } }, inv],
      ["al", { modelId: "gpt-image-2.6" }, { code: "image_profile_required" }],
      ["dl", { modelId: "dall-e-3" }, { code: "unsupported_media_model" }],
    ];
    for (const [id, x, m] of bads) await rej(cfg(id, x), m);
    expect(str(await caps.snapshot())).not.toContain("priv-k");

    const def = await cfg("def", { defaults: { format: "png", quality: "high", background: "transparent", complexity: "high" } });
    expect(def.defaults).toMatchObject({ quality: "high", background: "transparent", complexity: "high" });
    const [old, sun, goo] = [
      await cfg("old", { modelId: "gpt-image-1.5" }),
      await cfg("sun", { modelId: SUN }),
      await cfg("goo", { adapter: "gemini-image", modelId: NANO }),
    ];
    expect([old.formats.includes("gif"), sun.formats.includes("gif"), sun.formats.includes("svg"), goo.formats, goo.supportsEdit])
      .toEqual([false, true, true, ["jpeg", "png"], true]);
    await rejC(caps.resolve(goo.id, "image", "gif"), "unsupported_media_format");
    await expect(caps.configure({ ...img("f"), formats: ["gif"] } as CapIn)).rejects.toThrow("不支持的字段");
    await expect(caps.configure({ ...img("k"), apiKey: KEY } as CapIn)).rejects.toThrow("保密输入");
    for (const baseUrl of ["file:///t", "https://u:p@e.com/v1", "https://e.com/v1?k=s", "https://e.com/v1#s", "bad"]) {
      await rejS(cfg(`u-${baseUrl}`, { baseUrl }), 400);
    }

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
    expect([await caps.apiKey(free.connectionId), await chk(free.id), vi.mocked(http).mock.calls.length])
      .toEqual(["", "unverified", 0]);
    for (const [id, gen] of [["xo", { path: "https://x.ex/g", body: {} }], ["xs", { path: "g", body: { api_key: "s" } }]] as const) {
      await rej(caps.configure({ ...freeIn, commandId: id, customAdapter: { ...ca, generate: gen } }), inv);
    }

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
    expect(rest).toMatchObject({ connectionId: leg.connectionId, allowTaskGeneration: true, defaults: { format: "png", quality: "auto" } });
    expect([rest.formats.includes("gif"), await f2.caps.apiKey(rest.connectionId)]).toEqual([true, KEY]);
  });

  it("routes by preferences, params, rules & required defaults, sharing connections", async () => {
    let t = 1000;
    const { caps, cfg, auth, rev, resId } = await fx({ now: () => ++t });
    const tg = { allowTaskGeneration: true };
    const det = await cfg("det", { modelId: SUN, isDefault: true, ...tg });
    const fast = await cfg("fast", tg);
    const goo = await cfg("goo", { adapter: "gemini-image", modelId: NANO, ...tg });
    expect([det.connectionId === fast.connectionId, (await caps.snapshot()).connections.length]).toEqual([true, 2]);
    await auth(det.id);
    await auth(goo.id);
    const routes: Array<[Parameters<typeof resId>, string]> = [
      [[undefined, "image", undefined, { preference: "speed" }], fast.id],
      [[undefined, "image", undefined, { parameters: { size: "4K" } }], goo.id],
      [[undefined, "image", undefined, { preference: "quality", parameters: { background: "transparent" } }], det.id],
      [[undefined, "image", "gif"], det.id],
    ];
    for (const [args, want] of routes) expect(await resId(...args)).toBe(want);

    const b = await caps.routingSettings();
    const rule = { id: "p", name: "海报", capabilityId: goo.id, enabled: true, keywords: ["海报"] };
    const cmd = { commandId: "p", expectedRevision: b.revision, settings: { ...b.settings, rules: [rule] } };
    const saved = await caps.configureRouting(cmd);
    expect([
      await resId(undefined, "image", undefined, { prompt: "做海报" }),
      await resId(det.id, "image", undefined, { prompt: "做海报" }),
      (await caps.configureRouting(cmd)).settings,
    ]).toEqual([goo.id, det.id, saved.settings]);
    await rejC(caps.configureRouting({ ...cmd, commandId: "stale" }), "capability_revision_conflict");

    const rDet = await rev(det.id);
    expect([
      (await caps.setEnabled(det.id, false, rDet, "dis")).status,
      (await caps.setEnabled(det.id, false, rDet, "dis")).status,
      await resId(undefined, "image"),
    ]).toEqual(["disabled", "disabled", fast.id]);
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
    expect([
      await fR.resId(undefined, "image", undefined, { parameters: { custom: { seed: 7 } } }),
      await fR.resId(undefined, "image", undefined, {}),
    ]).toEqual([rc.id, rc.id]);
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
    expect([await c.apiKey(ref.connectionId), (await f.creds.list()).length]).toEqual([KEY, 1]);
    await rej(f.reqIn(ref.id), { status: 409, code: "capability_credential_source_conflict" });

    const sib = await f.cfg("sib", { baseUrl: o1 });
    await f.auth(sib.id, "c-a", "sib-k");
    const ind = await f.cfg("nk", { id: ref.id, expectedRevision: await f.rev(ref.id), baseUrl: o1, credentialProviderId: null });
    expect([ind.connectionId !== sib.connectionId, ind.status]).toEqual([true, "needs_auth"]);
    await f.auth(ind.id, "c-a", "own-k");
    const ren = await f.cfg("ren", { id: ind.id, expectedRevision: await f.rev(ind.id), name: "R", baseUrl: o1 });
    expect([ren.connectionId, await c.apiKey(ren.connectionId), await c.apiKey(sib.connectionId)]).toEqual([ind.connectionId, "own-k", "sib-k"]);
    expect(str(await f.h.snapshot(KuloCapabilitiesDoc, BG))).not.toMatch(new RegExp(`${KEY}|own-k`));

    const unav = "capability_provider_credential_unavailable";
    const ref2 = await f.cfg("r2", { baseUrl: o1, ...cp });
    mgr.syncProviders(mCfg(o2), {});
    await rejC(c.apiKey(ref2.connectionId), "media_credential_missing");
    for (const [id, baseUrl] of [["d1", o1], ["d2", o2]] as const) await rejC(f.cfg(id, { baseUrl, ...cp }), unav);
    mgr.syncProviders(mCfg(o1), {});
    await f.creds.modify("api-img", async () => makeOAuthCred("a", "r", Date.now() + 60_000));
    await rejC(c.apiKey(ref2.connectionId), "media_credential_missing");
    await rejC(f.cfg("oa", { baseUrl: o1, ...cp }), unav);
    await c.remove(ref2.id, await f.rev(ref2.id), "rm-r2");
    expect((await f.creds.read("api-img"))?.type).toBe("oauth");

    let now = 1000;
    const fd = await fx({ sqlite: true, now: () => now });
    const cd = fd.caps;
    const inp = img("once");
    const [a, b] = await Promise.all([cd.configure(inp), cd.configure(inp)]);
    expect(b.id).toBe(a.id);
    const req = await fd.reqIn(a.id);
    expect([(await fd.reqIn(a.id)).id, await cd.listInputs(), await cd.listInputs("c-b")]).toEqual([req.id, [], []]);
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
    expect([await cr.snapshot(), await cr.apiKey(a.connectionId), (await cr.configure(inp)).id]).toEqual([snap0, KEY, a.id]);
    await rej(cr.configure({ ...inp, name: "diff" }), { status: 409, code: "capability_command_conflict" });

    const c2 = await re.cfg("s2", { modelId: "gpt-image-1.5" });
    const oldIn = await re.reqIn(a.id);
    await rejS(re.cfg("st", { id: a.id, expectedRevision: a.revision, baseUrl: o2 }), 409);
    const chg = await re.cfg("co", { id: a.id, expectedRevision: await re.rev(a.id), baseUrl: o2 });
    expect([chg.status, await cr.apiKey(c2.connectionId)]).toEqual(["needs_auth", KEY]);
    await rejS(re.subIn(oldIn.id, "c-a", { secret: "s" }), 409);
    await cr.remove(chg.id, chg.revision, "rm-c");
    const c2r = await re.rev(c2.id);
    const del = re.creds.delete.bind(re.creds);
    vi.spyOn(re.creds, "delete").mockRejectedValueOnce(new Error("fail")).mockImplementation(del);
    await rejC(cr.remove(c2.id, c2r, "rm-l"), "capability_cleanup_pending");
    await expect(cr.remove(c2.id, c2r, "rm-l")).resolves.toMatchObject({ capabilities: [], connections: [] });
    expect(await re.creds.list()).toEqual([]);
  });

  it("checks metadata, origin binding, Flow browser sessions, Vertex healing & direct HTTP", async () => {
    const f = await fx();
    const { caps: c, chk } = f;
    const mockHttp = (b: string, status = 200) => vi.mocked(f.http).mockResolvedValueOnce(new Response(b, { status }));
    const cap = await f.cfg("meta");
    await f.auth(cap.id);
    expect(await chk(cap.id)).toBe("ready");
    expect(f.http).toHaveBeenCalledWith(
      `https://api.openai.com/v1/models/${FLARE}`,
      expect.objectContaining({ method: "GET", headers: { Authorization: `Bearer ${KEY}` }, redirect: "error" }),
    );

    const goo = await f.cfg("mg", { adapter: "gemini-image", modelId: NANO });
    await f.auth(goo.id);
    mockHttp(str({ name: `models/${NANO}` }));
    expect(await chk(goo.id)).toBe("ready");
    expect(f.http).toHaveBeenLastCalledWith(
      `https://generativelanguage.googleapis.com/v1beta/models/${NANO}`,
      expect.objectContaining({ headers: { "x-goog-api-key": KEY } }),
    );

    mockHttp("no", 404);
    expect([await chk(cap.id), await f.resId(cap.id, "image")]).toEqual(["unverified", cap.id]);
    vi.mocked(f.http).mockRejectedValueOnce(new Error(`leak ${KEY}`));
    const err = await c.check(cap.id);
    expect([err.status, str(err).includes(KEY)]).toEqual(["error", false]);
    await rejC(c.resolve(cap.id, "image"), "media_capability_error");
    mockHttp("no", 401);
    expect(await chk(cap.id)).toBe("needs_auth");

    await rejC(c.apiKey(cap.connectionId, "https://other.example"), "media_connection_changed");
    const cRef = (await f.h.snapshot(KuloCapabilitiesDoc, BG))!.connections[cap.connectionId]!.credentialRef!;
    await f.creds.modify(cRef, async () => makeApiKeyCred(KEY, { KULO_API_KEY_ORIGIN: "https://other.example" }));
    await rejC(c.apiKey(cap.connectionId), "media_credential_missing");
    expect(await chk(cap.id)).toBe("needs_auth");

    let loggedIn = false;
    let now = 1000;
    const brw = vi.fn(async (_e: string, r: BrowserRequest): Promise<BrowserResult> => ({
      status: r.action === "open" || !loggedIn ? "needs_login" : "ready", profileRef: r.profileRef,
    }));
    const ff = await fx({ browser: brw, now: () => now });
    const fc = ff.caps;
    const flowErrs: Array<[() => void, CapIn, string]> = [
      [() => {}, flowIn("fm", { browserEnvId: "miss" }), "browser_device_offline"],
      [() => { ff.envs[0]!.capabilities = []; }, flowIn("fi"), "browser_dependency_missing"],
      [() => { ff.envs[0]!.capabilities = ["flow-browser"]; }, flowIn("fo"), "browser_device_offline"],
    ];
    for (const [prep, req, code] of flowErrs) {
      prep();
      if (req.commandId === "fo") ff.envs[0]!.online = false;
      await rejC(fc.configure(req), code);
    }
    ff.envs[0]!.online = true;

    const fl = await fc.configure(flowIn("flow", { allowTaskGeneration: true }));
    expect(fl).toMatchObject({ kind: "video", formats: ["mp4"], status: "unverified" });
    await rejC(fc.apiKey(fl.connectionId), "browser_has_no_api_key");
    await rejS(ff.reqIn(fl.id, "secret"), 400);
    const bi = await ff.reqIn(fl.id, "browser");
    await rejC(ff.subIn(bi.id, "c-b", {}), "capability_input_forbidden");
    await rejC(ff.subIn(bi.id, "c-a", {}), "browser_login_pending");
    loggedIn = true;
    await ff.subIn(bi.id, "c-a", {});
    expect((await fc.resolve(fl.id, "video")).capability.status).toBe("ready");
    const bx = await ff.reqIn(fl.id, "browser");
    now = bx.expiresAt + 1;
    await rejC(ff.subIn(bx.id, "c-a", {}), "capability_input_expired");

    for (const cached of ["needs_auth", "offline"] as const) {
      loggedIn = cached === "offline";
      ff.envs[0]!.online = cached !== "offline";
      expect(await ff.chk(fl.id)).toBe(cached);
      loggedIn = true;
      ff.envs[0]!.online = true;
      expect((await fc.resolve(undefined, "video", "mp4", { prompt: "v" })).capability.status).toBe("ready");
    }
    ff.envs[0]!.online = false;
    await rejC(fc.resolve(fl.id, "video"), "media_capability_offline");
    expect((await fc.setEnabled(fl.id, false, await ff.rev(fl.id), "do")).status).toBe("disabled");

    const fR = await fx({ browser: vi.fn(async (_e, r) => ({ status: "needs_review" as const, profileRef: r.profileRef })) });
    const rv = await fR.caps.configure(flowIn("fr", { modelId: "Veo 3.1 - Quality" }));
    await rejC(fR.caps.resolve(rv.id, "video"), "media_capability_unverified");

    const fv = await fx({
      resolveProviderApiKey: async (id, u) => (id === "api-v" && new URL(u).origin === VTX ? KEY : undefined),
    });
    const vUrl = `${VTX}/v1/projects/demo-proj/locations/global`;
    const vc = await fv.cfg("v", { adapter: "vertex-image", modelId: `publishers/google/models/${NANO}`, baseUrl: vUrl, credentialProviderId: "api-v" });
    expect([vc.modelId, await fv.chk(vc.id), vi.mocked(fv.http).mock.calls.length]).toEqual([NANO, "unverified", 0]);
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
    expect(vs.connections.find((x) => x.id === vId)).toMatchObject({ adapter: "vertex-image", baseUrl: vUrl });
    expect(vs.capabilities.find((x) => x.id === "cv")).toMatchObject({ modelId: NANO, status: "unverified" });
    expect(vs.connections.find((x) => x.id === "cus-v")?.baseUrl).toBe(`${VTX}/v1beta`);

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
    expect([r.status, r.data.capability.allowTaskGeneration, bSpy.mock.calls.length > 0]).toEqual([200, true, true]);
    expect(r.data.input).toMatchObject({ kind: "browser", envId: "mac-local" });
  });
});
