import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { HindsightMemoryConfig } from "@kulo/protocol";
import { MEMORY_LLM_BRIDGE_FILENAME, MEMORY_LLM_BRIDGE_OWNER, MEMORY_LLM_BRIDGE_PATH } from "@kulo/hub";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { executeHindsightTool, probeHindsightConnection, resolveHindsightToken } from "../packages/hub/src/hindsight.js";
import {
  applySettingsBlockUpdate, hydrateSettingsFromConfig, normalizeMemoryConfig,
  rollbackSettingsToSnapshot, toPublicSettingsView, type KuloDurableSettings,
} from "../packages/hub/src/settings.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { stubEnv } from "./helpers/temp-env.js";

const ROUTER = "kulo-router-test-00000000000000000001";
const WORKER = "kulo-worker-test-00000000000000000001";
const READER = "kulo-reader-test-00000000000000000001";
const WORKER_CALLER = { role: "worker" as const, conversationId: "worker", ticketId: "T-1" };
const ROUTER_CALLER = { role: "router" as const, conversationId: "root" };

function memory(patch: Partial<HindsightMemoryConfig> = {}): HindsightMemoryConfig {
  return {
    ...resolveHubConfig({}).memory,
    enabled: true, endpoint: "http://127.0.0.1:9", endpoints: [], caCertPem: "",
    routerApiKey: ROUTER, workerApiKey: WORKER,
    routerApiKeyEnv: "KULO_MEMORY_TEST_ROUTER", workerApiKeyEnv: "KULO_MEMORY_TEST_WORKER",
    authFile: "", autoAttachTopLevelRouters: false,
    banks: { private: "private-bank", shared: "shared-bank" },
    ...patch,
  };
}

function settings(value = memory()): KuloDurableSettings {
  return {
    initialized: true, rolesMigratedV2: true, rolesMigratedV3: true, globalRevision: 1,
    revisions: { presentation: 1, executor: 1, roles: 1, model: 1, identity: 1, memory: 1 },
    presentation: { agentName: "Kulo", workbenchName: "Table" },
    executor: { paused: false, maxConcurrentWorkers: 1, maxSubagentsPerTicket: 1, watchdogMinutes: 0 },
    roles: {},
    model: { baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-completions", defaultModel: "", thinkingLevel: "off", customProviders: [] },
    identity: { directory: "", directoryRevision: 1 },
    memory: value, expression: null, snapshots: [],
  };
}

function authRole(header?: string): string {
  if (header === `Bearer ${ROUTER}`) return "router";
  if (header === `Bearer ${WORKER}`) return "worker";
  if (header === `Bearer ${READER}`) return "reader";
  return "anonymous";
}

type UpstreamFailure = { status: number; path: string; role?: string; method?: string };
type PageEntry = { id: string; name: string; source_query: string; tags: string[]; body: string };

async function upstream(opts: {
  privateStatus?: number; policy?: boolean; scoped?: boolean; failure?: UpstreamFailure; step6?: boolean;
} = {}) {
  const requests: Array<{ path: string; role: string; method: string }> = [];
  const pages = new Map<string, PageEntry>();
  const invalidated: Array<{ memoryId: string; body: Record<string, unknown> }> = [];
  const recallBodies: Array<Record<string, unknown>> = [];
  const mentalModels = new Map([
    ["mm-alpha", { id: "mm-alpha", name: "Alpha Model", source_query: "Alpha", content: "Alpha summary", tags: ["project:proj-alpha"] }],
    ["mm-beta", { id: "mm-beta", name: "Beta Model", source_query: "Beta", content: "Beta summary", tags: ["project:proj-beta"] }],
  ]);

  const server = await createMockHttpServer((req) => {
    const role = authRole(req.headers.authorization);
    requests.push({ path: req.pathname, role, method: req.method });
    const f = opts.failure;
    if (f && req.pathname === f.path && (!f.role || role === f.role) && (!f.method || req.method === f.method)) {
      return { status: f.status, body: {} };
    }
    if (role === "anonymous") return { status: 401, body: {} };
    if (req.pathname === "/v1/kulo/access") {
      if (opts.policy === false) return { status: 404, body: {} };
      return {
        policyVersion: 1, role,
        banks: {
          private: { id: "private-bank", read: role === "router", write: role === "router" },
          shared: { id: "shared-bank", read: true, write: role === "worker" },
        },
      };
    }
    if (req.pathname === "/v1/version") return { version: "test" };
    const sharedPost = req.pathname.includes("/shared-bank/") && req.method === "POST";
    const isSharedWrite = sharedPost && !req.pathname.endsWith("/recall") && !req.pathname.endsWith("/reflect");
    if (opts.scoped && req.pathname.includes("/private-bank/") && role === "reader") return { status: 403, body: {} };
    if (opts.scoped && req.pathname.includes("/shared-bank/") && role === "router") return { status: 403, body: {} };
    if (opts.scoped && isSharedWrite && role === "reader") return { status: 403, body: {} };
    if (req.pathname.includes("/private-bank/") && role === "worker") return { status: opts.privateStatus ?? 403, body: {} };
    if (isSharedWrite && role === "router") return { status: 403, body: {} };
    if (req.pathname.endsWith("/documents")) return { items: [] };

    const body = req.text ? req.json<Record<string, unknown>>() : {};
    if (req.pathname.endsWith("/memories/recall")) {
      recallBodies.push(body);
      if (opts.step6) {
        return {
          results: [{ id: "m-1", text: "windowed fact", type: "world", document_id: "d-1", tags: body.tags ?? [], chunk_id: "c-1" }],
          chunks: { "c-1": { text: "verbatim source chunk" } },
        };
      }
      return { results: [{ text: role === "router" ? "private-canary" : "shared-fact" }] };
    }
    if (!opts.step6) return { status: 404, body: {} };

    const tail = decodeURIComponent(req.pathname.split("/").at(-1)!);
    if (req.pathname.endsWith("/memories") && req.method === "POST") {
      return { status: 202, body: { operation_id: body.operation_id, async: true, success: true } };
    }
    if (/\/private-bank\/memories\/[^/]+$/.test(req.pathname) && req.method === "PATCH") {
      invalidated.push({ memoryId: tail, body });
      return { id: tail, state: body.state };
    }
    if (req.pathname.endsWith("/pages") && req.method === "POST") {
      const id = `page-${pages.size + 1}`;
      const entry: PageEntry = {
        id, name: String(body.name), source_query: String(body.source_query),
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : [], body: `Synthesized ${String(body.name)}`,
      };
      pages.set(id, entry);
      return { status: 201, body: entry };
    }
    if (/\/pages\/nodes\/[^/]+$/.test(req.pathname) && req.method === "PATCH") {
      const existing = pages.get(tail);
      if (!existing) return { status: 404, body: {} };
      if (typeof body.name === "string") existing.name = body.name;
      if (Array.isArray(body.tags)) existing.tags = body.tags as string[];
      return { status: 200, body: existing };
    }
    if (/\/pages\/[^/]+$/.test(req.pathname) && req.method === "GET" && !req.pathname.endsWith("/pages/tree") && !req.pathname.endsWith("/pages/search")) {
      const existing = pages.get(tail);
      return existing ? { status: 200, body: existing } : { status: 404, body: {} };
    }
    if (req.pathname.endsWith("/mental-models") && req.method === "GET") return { items: [...mentalModels.values()] };
    if (req.pathname.endsWith("/mental-models") && req.method === "POST") {
      return { status: 201, body: { id: "mm-priv-1", name: body.name, source_query: body.source_query } };
    }
    if (/\/mental-models\/[^/]+$/.test(req.pathname) && req.method === "GET") {
      return mentalModels.get(tail) ?? { status: 404, body: {} };
    }
    return { status: 404, body: {} };
  });
  return { endpoint: server.origin, requests, pages, invalidated, recallBodies };
}

const recall = (
  config: HindsightMemoryConfig,
  caller: typeof WORKER_CALLER | typeof ROUTER_CALLER = WORKER_CALLER,
  bank: "private" | "shared" = "shared",
) => executeHindsightTool({ toolName: "hindsight_recall", args: { query: "fact" }, config, caller, bank });

const hasRecall = (reqs: Array<{ path: string }>) => reqs.some((r) => r.path.endsWith("/memories/recall"));

describe("separate memory credentials", () => {
  it("migrates legacy keys to Router only, clears identities cleanly, and rejects identical or cross-origin credentials", () => {
    stubEnv({ KULO_HINDSIGHT_API_KEY: ROUTER });
    const legacy = memory();
    delete legacy.routerApiKey;
    delete legacy.workerApiKey;
    const raw = { ...legacy, apiKey: ROUTER, apiKeyEnv: "KULO_LEGACY_TEST_MEMORY" };
    const normalized = normalizeMemoryConfig(raw);
    expect(resolveHindsightToken(normalized, "router")).toBe(ROUTER);
    expect(resolveHindsightToken(normalized, "worker")).toBeUndefined();
    const view = JSON.stringify(toPublicSettingsView(settings(raw), "/test/identity"));
    expect(view).not.toContain(ROUTER);
    expect(view).not.toContain(WORKER);
    expect(view).not.toContain('"apiKey"');

    stubEnv({ KULO_MEMORY_TEST_WORKER: WORKER });
    const doc1 = settings();
    applySettingsBlockUpdate(doc1, "memory", 1, {
      ...doc1.memory, enabled: false, routerApiKey: "", workerApiKey: "", clearWorkerApiKey: true,
    });
    expect(resolveHindsightToken(doc1.memory, "worker")).toBeUndefined();
    expect(resolveHindsightToken(doc1.memory, "router")).toBe(ROUTER);
    hydrateSettingsFromConfig(doc1, resolveHubConfig({ memory: memory() }));
    expect(resolveHindsightToken(doc1.memory, "worker")).toBeUndefined();
    expect(toPublicSettingsView(doc1, "/test/identity").blocks.memory.hasWorkerApiKey).toBe(false);

    const doc2 = settings();
    const pub2 = toPublicSettingsView(doc2, "/test/identity").blocks.memory.value;
    applySettingsBlockUpdate(doc2, "memory", 1, { ...pub2, banks: { private: "private-bank", shared: "shared-bank" } });
    expect(doc2.memory.routerApiKey).toBe(ROUTER);
    expect(doc2.memory.workerApiKey).toBe(WORKER);
    expect(() => applySettingsBlockUpdate(doc2, "memory", 2, { ...doc2.memory, workerApiKey: ROUTER })).toThrow("必须不同");
    expect(doc2.revisions.memory).toBe(2);
  });

  it("blocks cross-origin credential forwarding, startup hydration, and settings rollback revival", () => {
    stubEnv({ KULO_MEMORY_TEST_ROUTER: ROUTER, KULO_MEMORY_TEST_WORKER: WORKER });
    const doc1 = settings();
    const payload = toPublicSettingsView(doc1, "/test/identity").blocks.memory.value;
    expect(() => applySettingsBlockUpdate(doc1, "memory", 1, { ...payload, endpoint: "http://127.0.0.1:10" })).toThrow("重新填写");
    expect(doc1.memory.endpoint).toBe("http://127.0.0.1:9");
    applySettingsBlockUpdate(doc1, "memory", 1, { ...payload, enabled: false, endpoint: "http://127.0.0.1:10" });
    expect(resolveHindsightToken(doc1.memory, "router")).toBeUndefined();
    expect(resolveHindsightToken(doc1.memory, "worker")).toBeUndefined();

    const savedRouter = "saved-origin-router-key-00000000000001";
    const doc2 = settings(memory({ routerApiKey: savedRouter, workerApiKey: undefined }));
    hydrateSettingsFromConfig(
      doc2,
      resolveHubConfig({ memory: memory({ endpoint: "http://127.0.0.1:10", routerApiKey: undefined, workerApiKey: undefined }) }),
    );
    expect(resolveHindsightToken(doc2.memory, "router")).toBe(savedRouter);
    expect(resolveHindsightToken(doc2.memory, "worker")).toBeUndefined();
    expect(doc2.memory.endpoint).toBe("http://127.0.0.1:9");

    const doc3 = settings(memory({ routerApiKey: undefined, workerApiKey: undefined }));
    applySettingsBlockUpdate(doc3, "presentation", 1, { agentName: "Changed", workbenchName: "Table" });
    rollbackSettingsToSnapshot(doc3, 2, 2, memory({ endpoint: "http://127.0.0.1:10" }));
    expect(resolveHindsightToken(doc3.memory, "router")).toBeUndefined();
    expect(resolveHindsightToken(doc3.memory, "worker")).toBeUndefined();
  });
});

describe("verified Hindsight endpoints", () => {
  it.each([500, 503, 429])("falls back on a temporary policy response without weakening full probe (%i)", async (status) => {
    const primary = await upstream({ failure: { path: "/v1/kulo/access", status } });
    const backup = await upstream();
    const cfg = memory({ endpoint: primary.endpoint, endpoints: [backup.endpoint] });
    expect(await probeHindsightConnection(cfg)).toMatchObject({
      healthy: false, isolationVerified: false, activeEndpoint: backup.endpoint,
    });
    const read = await recall(cfg);
    expect(read.isError).toBeUndefined();
    expect(read.text).toContain("shared-fact");
    expect(hasRecall(primary.requests)).toBe(false);
    expect(hasRecall(backup.requests)).toBe(true);
  });

  it.each([
    ["kulo", "worker", "shared", "/v1/default/banks/private-bank/documents", "worker"],
    ["scoped", "worker", "shared", "/v1/default/banks/shared-bank/documents", "worker"],
    ["scoped", "worker", "shared", "/v1/default/banks/private-bank/documents", "worker"],
    ["scoped", "worker", "shared", "/v1/default/banks/private-bank/memories", "worker"],
    ["scoped", "router", "private", "/v1/default/banks/shared-bank/memories", "reader"],
    ["private-only", "router", "private", "/v1/default/banks/private-bank/documents", "router"],
    ["private-only", "router", "private", "/v1/default/banks/private-bank/documents", "anonymous"],
  ] as const)("falls back when %s/%s verification is 503 at %s", async (mode, role, bank, failPath, failRole) => {
    const primary = await upstream({ scoped: mode === "scoped", failure: { path: failPath, role: failRole, status: 503 } });
    const backup = await upstream({ scoped: mode === "scoped" });
    const cfg = memory({ accessMode: mode, endpoint: primary.endpoint, endpoints: [backup.endpoint], sharedReadApiKey: READER });
    const read = await recall(cfg, role === "worker" ? WORKER_CALLER : ROUTER_CALLER, bank);
    expect(read.isError).toBeUndefined();
    expect(read.text).toContain(role === "worker" ? "shared-fact" : "private-canary");
    expect(hasRecall(primary.requests)).toBe(false);
    expect(hasRecall(backup.requests)).toBe(true);
  });

  it.each([401, 403, 404, 200])("does not hide an invalid primary policy by falling back (%i)", async (status) => {
    const primary = await upstream({ failure: { path: "/v1/kulo/access", status } });
    const backup = await upstream();
    const res = await recall(memory({ endpoint: primary.endpoint, endpoints: [backup.endpoint] }));
    expect(res.isError).toBe(true);
    expect(res.text).toContain(status === 401 || status === 403 ? "AUTH" : "ISOLATION_UNVERIFIED");
    expect(backup.requests).toHaveLength(0);
  });

  it.each(["scoped", "private-only"] as const)("does not treat failed expected denial as outage in %s mode", async (mode) => {
    const role = mode === "scoped" ? "worker" : "anonymous";
    const primary = await upstream({ scoped: mode === "scoped", failure: { path: "/v1/default/banks/private-bank/documents", role, status: 200 } });
    const backup = await upstream({ scoped: mode === "scoped" });
    const cfg = memory({ accessMode: mode, endpoint: primary.endpoint, endpoints: [backup.endpoint], sharedReadApiKey: READER });
    const res = await recall(cfg, mode === "scoped" ? WORKER_CALLER : ROUTER_CALLER, mode === "scoped" ? "shared" : "private");
    expect(res.isError).toBe(true);
    expect(res.text).toContain("ISOLATION_UNVERIFIED");
    expect(backup.requests).toHaveLength(0);
  });

  it.each(["kulo", "scoped", "private-only"] as const)("keeps writes and operation receipts on primary in %s mode", async (mode) => {
    const bank = mode === "private-only" ? "private" : "shared";
    const caller = bank === "private" ? ROUTER_CALLER : WORKER_CALLER;
    for (const kind of ["write", "receipt"] as const) {
      const target = `/v1/default/banks/${bank}-bank/${kind === "write" ? "memories" : "operations/original-operation"}`;
      const primary = await upstream({ scoped: mode === "scoped", failure: { path: target, status: 503 } });
      const backup = await upstream({ scoped: mode === "scoped" });
      const cfg = memory({ accessMode: mode, endpoint: primary.endpoint, endpoints: [backup.endpoint], sharedReadApiKey: READER });
      const req = kind === "write"
        ? { toolName: "hindsight_ingest_document" as const, args: { title: "verified work", content: "The shared cache was verified." } }
        : { toolName: "hindsight_get_operation" as const, args: { operation_id: "original-operation" } };
      const res = await executeHindsightTool({ ...req, config: cfg, caller, bank });
      expect(res.isError).toBe(true);
      expect(res.text).toContain("UPSTREAM");
      expect(primary.requests.at(-1)?.path).toBe(target);
      expect(backup.requests).toHaveLength(0);
    }
  });

  it("verifies per-identity keys, blocks missing/forbidden/unverified servers, and rejects bad bank mappings", async () => {
    const api = await upstream();
    const cfg = memory({ endpoint: api.endpoint });
    expect(await probeHindsightConnection(cfg)).toMatchObject({
      healthy: true, isolationVerified: true, workerPrivateDenied: true, routerSharedWriteDenied: true,
    });
    const shared = await recall(cfg, WORKER_CALLER, "shared");
    expect(shared.isError).toBeUndefined();
    expect(shared.text).toContain("shared-fact");
    const priv = await recall(cfg, ROUTER_CALLER, "private");
    expect(priv.isError).toBeUndefined();
    expect(priv.text).toContain("private-canary");
    expect(api.requests.filter((r) => r.path.endsWith("/memories/recall"))).toEqual([
      { path: "/v1/default/banks/shared-bank/memories/recall", role: "worker", method: "POST" },
      { path: "/v1/default/banks/private-bank/memories/recall", role: "router", method: "POST" },
    ]);

    for (const privateStatus of [200, 404]) {
      const lax = await upstream({ privateStatus });
      const laxCfg = memory({ endpoint: lax.endpoint });
      expect(await probeHindsightConnection(laxCfg)).toMatchObject({ healthy: false, isolationVerified: false });
      const res = await recall(laxCfg);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("ISOLATION_UNVERIFIED");
      expect(hasRecall(lax.requests)).toBe(false);
    }

    const fresh = await upstream();
    expect((await recall(memory({ endpoint: fresh.endpoint, workerApiKey: undefined, workerApiKeyEnv: "" }))).text).toContain("AUTH");
    expect(fresh.requests).toHaveLength(0);
    expect((await recall(memory({ endpoint: fresh.endpoint }), WORKER_CALLER, "private")).text).toContain("FORBIDDEN");
    expect(fresh.requests).toHaveLength(0);

    const p503 = await upstream({ failure: { path: "/v1/kulo/access", status: 503 } });
    const unverified = await upstream({ policy: false });
    const failRes = await recall(memory({ endpoint: p503.endpoint, endpoints: [unverified.endpoint] }));
    expect(failRes.isError).toBe(true);
    expect(failRes.text).toContain("ISOLATION_UNVERIFIED");
    expect(hasRecall(unverified.requests)).toBe(false);

    expect(await probeHindsightConnection(memory({ endpoint: fresh.endpoint, endpoints: [unverified.endpoint] }))).toMatchObject({
      healthy: false, isolationVerified: false,
    });
    const swapped = await recall(memory({ endpoint: fresh.endpoint, banks: { private: "shared-bank", shared: "private-bank" } }));
    expect(swapped.text).toContain("ISOLATION_UNVERIFIED");
    expect(hasRecall(fresh.requests)).toBe(false);
    expect(hasRecall(unverified.requests)).toBe(false);
  });

  it("times out a server that sends policy headers but never finishes the JSON body", async () => {
    const stalled = await createMockHttpServer((req) => {
      req.res.writeHead(200, { "Content-Type": "application/json" });
      req.res.write('{"policyVersion":1,');
      return new Promise(() => {});
    });
    const startedAt = Date.now();
    const res = await probeHindsightConnection(memory({ endpoint: stalled.origin }));
    expect(res.healthy).toBe(false);
    expect(res.endpoints[0]?.detail).toContain("TIMEOUT");
    expect(Date.now() - startedAt).toBeLessThan(7_000);
  });

  it("enforces Step 6 Hindsight 1.2.1 retain/recall, project tag ownership on shared pages, and Router-only private curation", async () => {
    const srv = await upstream({ step6: true });
    const cfg = memory({ endpoint: srv.endpoint });
    const wAlpha = { role: "worker" as const, conversationId: "w-a", ticketId: "T-A", projectId: "proj-alpha", sourceId: "src-a" };
    const wBeta = { role: "worker" as const, conversationId: "w-b", ticketId: "T-B", projectId: "proj-beta", sourceId: "src-b" };
    type Tool = Parameters<typeof executeHindsightTool>[0]["toolName"];
    const run = (toolName: Tool, args: Record<string, unknown>, caller: typeof ROUTER_CALLER | typeof wAlpha, bank: "private" | "shared") =>
      executeHindsightTool({ toolName, args, config: cfg, caller, bank });

    const recalled = await run("hindsight_recall", {
      query: "windowed", temporal_window: { start: "2026-01-01T00:00:00Z", end: "2026-12-31T23:59:59Z" }, include_chunks: true,
    }, ROUTER_CALLER, "private");
    expect(recalled.isError).toBeUndefined();
    expect(srv.recallBodies[0]).toMatchObject({
      temporal_window: { start: "2026-01-01T00:00:00.000Z", end: "2026-12-31T23:59:59.000Z" }, include: { chunks: {} },
    });
    expect(JSON.parse(recalled.text).chunks).toMatchObject({ "c-1": { text: "verbatim source chunk" } });

    const retained = await run("hindsight_retain", { title: "Alpha Convention", content: "Use strict Zod validation." }, wAlpha, "shared");
    expect(retained.isError).toBeUndefined();
    expect(JSON.parse(retained.text)).toMatchObject({ accepted: true, bank: "shared" });

    const created = await run("hindsight_create_page", { name: "Alpha Spec", source_query: "Summarize Alpha architecture" }, wAlpha, "shared");
    expect(created.isError).toBeUndefined();
    const alphaPageId = (JSON.parse(created.text) as { page_id: string }).page_id;

    const denied: Array<[Tool, Record<string, unknown>, typeof ROUTER_CALLER | typeof wAlpha, "private" | "shared", string]> = [
      ["hindsight_get_page", { page_id: alphaPageId }, wBeta, "shared", "FORBIDDEN"],
      ["hindsight_update_page_node", { node_id: alphaPageId, name: "Hijacked by Beta" }, wBeta, "shared", "FORBIDDEN"],
      ["hindsight_get_page", { page_id: "export" }, wAlpha, "shared", "INVALID_ARGUMENTS"],
      ["hindsight_invalidate_memory", { memory_id: "m-1", reason: "wrong" }, wAlpha, "shared", "FORBIDDEN"],
      ["hindsight_invalidate_memory", { memory_id: "m-1", reason: "wrong" }, ROUTER_CALLER, "shared", "FORBIDDEN"],
      ["hindsight_create_mental_model", { name: "Illegal", source_query: "q" }, wAlpha, "shared", "FORBIDDEN"],
      ["hindsight_get_mental_model", { mental_model_id: "mm-beta" }, wAlpha, "shared", "FORBIDDEN"],
    ];
    for (const [tool, args, caller, bank, code] of denied) {
      const res = await run(tool, args, caller, bank);
      expect(res.isError).toBe(true);
      expect(res.text).toContain(code);
    }
    expect(srv.pages.get(alphaPageId)?.name).toBe("Alpha Spec");

    expect((await run("hindsight_update_page_node", { node_id: alphaPageId, name: "Alpha Spec v2" }, wAlpha, "shared")).isError).toBeUndefined();
    expect(srv.pages.get(alphaPageId)?.name).toBe("Alpha Spec v2");
    expect(srv.pages.get(alphaPageId)?.tags).toContain("project:proj-alpha");

    expect((await run("hindsight_invalidate_memory", { memory_id: "m-priv-1", reason: "Superseded preference" }, ROUTER_CALLER, "private")).isError).toBeUndefined();
    expect(srv.invalidated).toEqual([{ memoryId: "m-priv-1", body: { state: "invalidated", reason: "Superseded preference" } }]);

    const routerMm = await run("hindsight_create_mental_model", { name: "User Working Style", source_query: "Summarize collaboration preferences" }, ROUTER_CALLER, "private");
    expect(routerMm.isError).toBeUndefined();
    expect(JSON.parse(routerMm.text)).toMatchObject({ id: "mm-priv-1", bank: "private" });

    const alphaModels = JSON.parse((await run("hindsight_list_mental_models", {}, wAlpha, "shared")).text) as { items: Array<{ id: string }> };
    expect(alphaModels.items.map((i) => i.id)).toEqual(["mm-alpha"]);
  });
});

describe("Kulo Hub loopback memory LLM bridge", () => {
  const bridgeFixture = (reply: ReturnType<typeof fauxAssistantMessage>) => createHubFixture({
    prefix: "kulo-memory-bridge-", provider: "api-vertex", modelId: "gemini-3.8-flash", http: true,
    scripted: { models: [{ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", reasoning: true }], fallback: reply },
    config: {
      envTokens: { node: "node-bridge-token" }, workerEnvIds: ["node"], enableLocalEnv: false,
      model: { defaultProvider: "api-vertex", defaultModel: "gemini-3.8-flash", apiKey: "" },
    },
  });

  const postBridge = (url: string, body: unknown, headers: Record<string, string>) => fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });

  it("publishes private loopback descriptor, enforces token/proxy isolation, and returns structured errors", async () => {
    const { stateDir, server } = await bridgeFixture(
      fauxAssistantMessage([{ type: "thinking", thinking: "hidden" }, { type: "text", text: '{"facts":["hello"]}' }]),
    );
    const descPath = path.join(stateDir, MEMORY_LLM_BRIDGE_FILENAME);
    expect(fs.statSync(descPath).mode & 0o777).toBe(0o600);
    const desc = JSON.parse(fs.readFileSync(descPath, "utf8")) as { owner: string; url: string; token: string };
    expect(desc.owner).toBe(MEMORY_LLM_BRIDGE_OWNER);
    expect(desc.url).toBe(`http://127.0.0.1:${server!.port}${MEMORY_LLM_BRIDGE_PATH}`);
    expect(desc.token.length).toBeGreaterThanOrEqual(64);
    expect(desc.token).not.toBe(HUB_TEST_ADMIN_TOKEN);

    const payload = {
      providerId: "api-vertex", modelId: "gemini-3.8-flash", maxCompletionTokens: 512,
      messages: [{ role: "system", content: "Extract facts." }, { role: "user", content: "I use Vertex AI." }],
      responseSchema: {
        name: "Facts", strict: true,
        schema: { type: "object", properties: { facts: { type: "array", items: { type: "string" } } }, required: ["facts"] },
      },
    };
    const badHeaders: Array<Record<string, string>> = [
      {}, { Authorization: `Bearer ${HUB_TEST_ADMIN_TOKEN}` }, { Authorization: "Bearer node-bridge-token" },
      { Authorization: `Bearer ${desc.token}`, "x-kulo-connector": "spoof" },
      { Authorization: `Bearer ${desc.token}`, "x-moco-connector": "spoof" },
    ];
    for (const h of badHeaders) expect((await postBridge(desc.url, payload, h)).status).toBe(401);
    const auth = { Authorization: `Bearer ${desc.token}` };
    expect((await postBridge(desc.url, { ...payload, apiKey: "forbidden" }, auth)).status).toBe(400);

    const ok = await postBridge(desc.url, payload, auth);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      text: '{"facts":["hello"]}', stopReason: "stop", provider: "api-vertex", model: "gemini-3.8-flash",
    });
    await server!.close();
    expect(fs.existsSync(descPath)).toBe(false);

    const errFix = await bridgeFixture(
      fauxAssistantMessage("403 Unauthorized: API key not valid", { stopReason: "error", errorMessage: "403 Unauthorized: API key not valid" }),
    );
    const errDesc = JSON.parse(fs.readFileSync(path.join(errFix.stateDir, MEMORY_LLM_BRIDGE_FILENAME), "utf8")) as { url: string; token: string };
    const errAuth = { Authorization: `Bearer ${errDesc.token}` };
    const missing = await postBridge(errDesc.url, { providerId: "api-vertex", modelId: "no-such-model", messages: [{ role: "user", content: "hi" }] }, errAuth);
    expect(missing.status).toBe(404);
    expect((await missing.json() as { error: { code: string } }).error.code).toBe("model_not_found");
    const authErr = await postBridge(errDesc.url, { providerId: "api-vertex", modelId: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }, errAuth);
    expect(authErr.status).toBe(403);
    expect((await authErr.json() as { error: { code: string; retryable: boolean } }).error).toMatchObject({ code: "auth", retryable: false });
  });
});
